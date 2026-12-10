#!/usr/bin/env python3
"""
发音服务：用 Kokoro-82M（PyTorch 版 kokoro 包，默认在 GPU 上运行）把单词、短语或整段英文合成为 WAV。

    GET /health                       -> {"status": "ok", "device": "cuda"}
    GET /tts?text=model&accent=us     -> audio/wav（accent: us 美音 / uk 英音）

text 可以是插件卡片里的原文 / 译文：先去掉 LaTeX 公式和 Markdown 符号，长文本由 kokoro 自动分段合成。

用法：
    python3 tools/tts_server.py --model-dir <MODEL_DIR>/Kokoro-82M [--port 18003] [--device cuda]

模型目录结构（与 Hugging Face 上的 hexgrad/Kokoro-82M 相同）：
    config.json
    kokoro-v1_0.pth
    voices/af_heart.pt  voices/bf_emma.pt  ...

依赖：pip install kokoro（会带上 misaki、PyTorch 等），首次运行 misaki 可能联网下载 spaCy 的 en_core_web_sm。
"""

import argparse
import io
import json
import logging
import os
import re
import threading
import time
import wave
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import numpy as np

REPO_ID = "hexgrad/Kokoro-82M"   # 仅用于 kokoro 包内部标识，不会联网下载（模型与音色都从本地读取）
MODEL_FILE = "kokoro-v1_0.pth"
SAMPLE_RATE = 24000
# 口音 -> (音色, kokoro 语言代码)：af_heart 为 Kokoro 评分最高的美音，bf_emma 为英音
ACCENTS = {"us": ("af_heart", "a"), "uk": ("bf_emma", "b")}
MAX_TEXT = 6000   # 整理后的最大字符数（约一页论文）
MATH_RE = re.compile(r"(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$[^$\n]+?\$)")

log = logging.getLogger("tts")


def clean_text(text):
    """朗读前去掉 LaTeX 公式与 Markdown 符号，合并空白"""
    text = MATH_RE.sub(" ", text)
    text = re.sub(r"[*`#>|_~]", " ", text)
    return " ".join(text.split())


class Synth:
    """串行合成 + LRU 缓存（同一个词再次点击直接返回）"""

    def __init__(self, model_dir, device, cache_size):
        import torch
        from kokoro import KModel, KPipeline
        self.torch = torch
        self.device = device
        self.model_dir = model_dir

        t0 = time.time()
        log.info("加载 Kokoro 模型：%s（device=%s）", model_dir, device)
        self.model = KModel(repo_id=REPO_ID,
                            config=os.path.join(model_dir, "config.json"),
                            model=os.path.join(model_dir, MODEL_FILE)).to(device).eval()
        log.info("模型权重已加载，耗时 %.1f 秒", time.time() - t0)

        self.pipelines = {}
        for _, lang in ACCENTS.values():
            if lang not in self.pipelines:
                t1 = time.time()
                self.pipelines[lang] = KPipeline(lang_code=lang, repo_id=REPO_ID, model=self.model)
                log.info("语言管线 %s 就绪，耗时 %.1f 秒", lang, time.time() - t1)

        self.cache = OrderedDict()
        self.cache_size = cache_size
        self.lock = threading.Lock()

    def voice_path(self, voice):
        return os.path.join(self.model_dir, "voices", f"{voice}.pt")

    def wav(self, text, accent):
        """返回 (wav 字节, 是否命中缓存)"""
        key = (text.lower(), accent)
        with self.lock:
            if key in self.cache:
                self.cache.move_to_end(key)
                return self.cache[key], True
            voice, lang = ACCENTS[accent]
            chunks = []
            with self.torch.inference_mode():
                for result in self.pipelines[lang](text, voice=self.voice_path(voice), speed=1.0):
                    if result.audio is not None:
                        chunks.append(result.audio.detach().cpu().numpy())
            if not chunks:
                raise RuntimeError("没有合成出音频")
            samples = np.concatenate(chunks)
            buf = io.BytesIO()
            with wave.open(buf, "wb") as w:
                w.setnchannels(1)
                w.setsampwidth(2)
                w.setframerate(SAMPLE_RATE)
                w.writeframes((np.clip(samples, -1, 1) * 32767).astype(np.int16).tobytes())
            data = buf.getvalue()
            self.cache[key] = data
            if len(self.cache) > self.cache_size:
                self.cache.popitem(last=False)
            return data, False


def make_handler(synth):
    class Handler(BaseHTTPRequestHandler):
        def send(self, status, body, ctype):
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")   # 不让 Zotero 把音频写进磁盘缓存
            self.end_headers()
            self.wfile.write(body)

        def error(self, status, message):
            self.send(status, json.dumps({"error": message}, ensure_ascii=False).encode(), "application/json")

        def do_GET(self):
            url = urlparse(self.path)
            try:
                if url.path == "/health":
                    body = json.dumps({"status": "ok", "device": synth.device}).encode()
                    return self.send(200, body, "application/json")
                if url.path != "/tts":
                    return self.error(404, "not found")
                query = parse_qs(url.query)
                text = clean_text((query.get("text") or [""])[0])
                accent = (query.get("accent") or ["us"])[0]
                if not re.search(r"[A-Za-z]", text) or len(text) > MAX_TEXT:
                    log.warning("拒绝请求：text 长度 %d", len(text))
                    return self.error(400, f"text 需为 1-{MAX_TEXT} 个字符且包含英文")
                if accent not in ACCENTS:
                    return self.error(400, "accent 只能是 us 或 uk")
                t0 = time.time()
                data, cached = synth.wav(text, accent)
                log.info("合成 accent=%s cached=%s %.0fms %d 字节 %d 字符",
                         accent, cached, (time.time() - t0) * 1000, len(data), len(text))
                self.send(200, data, "audio/wav")
            except (BrokenPipeError, ConnectionResetError):
                pass
            except Exception as e:   # 合成失败时返回错误信息，服务继续运行
                log.exception("合成失败")
                self.error(500, str(e))

        def log_message(self, *args):
            pass

    return Handler


def main():
    ap = argparse.ArgumentParser(description="发音服务（Kokoro-82M，GPU）")
    ap.add_argument("--model-dir", required=True, help=f"包含 config.json、{MODEL_FILE} 与 voices/ 的目录")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=18003)
    ap.add_argument("--device", default="cuda", help="cuda / cuda:0 / cpu")
    ap.add_argument("--cache", type=int, default=512, help="缓存的发音条数")
    args = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    model_dir = os.path.expanduser(args.model_dir)
    for rel in ("config.json", MODEL_FILE, os.path.join("voices", "af_heart.pt"), os.path.join("voices", "bf_emma.pt")):
        if not os.path.isfile(os.path.join(model_dir, rel)):
            ap.error(f"模型目录缺少文件：{os.path.join(model_dir, rel)}")

    synth = Synth(model_dir, args.device, args.cache)
    t0 = time.time()
    synth.wav("hello", "us")   # 预热，第一次请求不必等待初始化
    synth.wav("hello", "uk")
    log.info("预热完成，耗时 %.1f 秒", time.time() - t0)
    server = ThreadingHTTPServer((args.host, args.port), make_handler(synth))
    log.info("TTS 服务已启动：http://%s:%d", args.host, args.port)
    server.serve_forever()


if __name__ == "__main__":
    main()
