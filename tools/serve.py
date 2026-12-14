#!/usr/bin/env python3
"""
一键启动全部后端：Hy-MT2-7B（vLLM）→ PaddleOCR-VL-1.6（vLLM）→ Kokoro 发音 → 网关（含词典）。
请在装有 vLLM 的 conda 环境里运行，所有服务默认共用一张 GPU。

    翻译端口 8001：文本翻译、截图识别 + 翻译、论文总结
    发音+查词端口 8002：Kokoro 发音、ECDICT 词典

各服务依次启动，前一个就绪后再启动下一个（vLLM 同时启动会互相干扰显存探测）。
任何一个服务退出，其余服务一并关闭；Ctrl+C 正常关闭。

日志（--log-dir，默认 <仓库>/logs；每次启动先清空上一次的日志，单个文件 20 MB × 5 份轮转）：
    server.log   启动器与全部服务的输出，每行带 [mt] [ocr] [tts] [gateway] 等前缀
    access.log   网关的每次请求：时间、路径、耗时、请求与结果文本（--no-log-text 只记长度）

用法：
    python3 tools/serve.py [--models <仓库>/models] [--gpu 0] [--mt-dir <models>/Hy-MT2-7B]
        [--mt-util 0.68] [--ocr-util 0.20] [--skip ocr,tts] [--tts-python /path/to/python]
"""

import argparse
import collections
import glob
import http.client
import logging
import os
import re
import signal
import subprocess
import sys
import threading
import time
from logging.handlers import RotatingFileHandler

TOOLS = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(TOOLS)
ERROR_RE = re.compile(r"ERROR|Error:|Exception|OOM|out of memory", re.I)
READY_TIMEOUT = 900   # vLLM 首次加载 + CUDA 图捕获可能较慢


class Service:
    def __init__(self, name, cmd, port, ready_path, env=None, accept=(200,)):
        self.name, self.cmd, self.port = name, cmd, port
        self.ready_path, self.env = ready_path, env or {}
        self.accept = accept                       # 视为就绪的 HTTP 状态码
        self.proc = None
        self.tail = collections.deque(maxlen=30)   # 最近输出，启动失败时打印
        self.errors = collections.deque(maxlen=6)  # 最近的错误行（根因通常在 traceback 之前）


def setup_logging(log_dir):
    """launcher：控制台 + server.log；child：只写 server.log（两者共用一个文件 handler）"""
    os.makedirs(log_dir, exist_ok=True)
    for pattern in ("*.log", "*.log.[0-9]*"):   # 每次启动先清掉上一次的日志（只删这两类）
        for path in glob.glob(os.path.join(log_dir, pattern)):
            try:
                os.remove(path)
            except OSError:
                pass
    file_handler = RotatingFileHandler(os.path.join(log_dir, "server.log"),
                                       maxBytes=20 * 1024 * 1024, backupCount=5, encoding="utf-8")
    file_handler.setFormatter(logging.Formatter("%(asctime)s %(message)s"))
    console = logging.StreamHandler()
    console.setFormatter(logging.Formatter("%(asctime)s %(message)s"))

    launcher = logging.getLogger("launcher")
    child = logging.getLogger("child")
    for logger, handlers in ((launcher, (file_handler, console)), (child, (file_handler,))):
        logger.setLevel(logging.INFO)
        logger.propagate = False
        for h in handlers:
            logger.addHandler(h)
    return launcher, child


def pump(service, child):
    """把子进程输出逐行写入 server.log，带服务名前缀"""
    for line in service.proc.stdout:
        line = line.rstrip()
        if line:
            service.tail.append(line)
            if ERROR_RE.search(line):
                service.errors.append(line)
            child.info("[%s] %s", service.name, line)


def failure_detail(svc):
    if not svc.tail:
        return "（无输出）"
    return "\n  ".join(["最近的错误行："] + list(svc.errors) + ["最近输出："] + list(svc.tail))


def is_ready(port, path, accept):
    try:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
        conn.request("GET", path)
        status = conn.getresponse().status
        conn.close()
        return status in accept
    except (OSError, http.client.HTTPException):
        return False


def stop_all(services, log):
    for svc in reversed(services):
        if svc.proc and svc.proc.poll() is None:
            log.info("[launcher] 停止 %s（pid %d）", svc.name, svc.proc.pid)
            try:
                os.killpg(svc.proc.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
    deadline = time.time() + 30
    for svc in services:
        if svc.proc:
            try:
                svc.proc.wait(max(0.1, deadline - time.time()))
            except subprocess.TimeoutExpired:
                log.warning("[launcher] %s 未在 30 秒内退出，强制结束", svc.name)
                try:
                    os.killpg(svc.proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass


def main():
    ap = argparse.ArgumentParser(description="一键启动 Hy-MT2 / PaddleOCR-VL / Kokoro / 网关")
    ap.add_argument("--models", default=os.path.join(REPO, "models"), help="模型根目录，默认 <仓库>/models")
    ap.add_argument("--mt-dir", help="默认 <models>/Hy-MT2-7B")
    ap.add_argument("--ocr-dir", help="默认 <models>/PaddleOCR-VL-1.6")
    ap.add_argument("--tts-dir", help="默认 <models>/Kokoro-82M")
    ap.add_argument("--dict-db", help="默认 <models>/ecdict.db，不存在时用 <仓库>/ecdict.db")
    ap.add_argument("--gpu", default="0", help="默认使用的 GPU 编号（CUDA_VISIBLE_DEVICES）")
    ap.add_argument("--mt-gpu", help="Hy-MT2 使用的 GPU，默认同 --gpu")
    ap.add_argument("--ocr-gpu", help="PaddleOCR-VL 使用的 GPU，默认同 --gpu")
    ap.add_argument("--tts-gpu", help="Kokoro 使用的 GPU，默认同 --gpu")
    ap.add_argument("--mt-util", default="0.68", help="Hy-MT2 的 --gpu-memory-utilization（bf16 权重约 14 GiB）")
    ap.add_argument("--ocr-util", default="0.20", help="PaddleOCR-VL 的 --gpu-memory-utilization（实际需要约 3.6 GiB，余下为 KV 缓存）")
    ap.add_argument("--mt-max-len", default="4096", help="Hy-MT2 的 --max-model-len；调大需要同时调高 --mt-util")
    ap.add_argument("--ocr-max-len", default="8192")
    ap.add_argument("--mt-eager", action="store_true", help="Hy-MT2 加 --enforce-eager（关闭 CUDA 图，较慢但更稳）")
    ap.add_argument("--ocr-eager", action="store_true", help="PaddleOCR-VL 加 --enforce-eager（关闭 CUDA 图）")
    ap.add_argument("--mt-extra", default="", help="追加给 Hy-MT2 vllm serve 的参数（一个字符串）")
    ap.add_argument("--ocr-extra", default="", help="追加给 PaddleOCR-VL vllm serve 的参数")
    ap.add_argument("--tts-python", default=sys.executable, help="运行发音服务的 Python（需装有 kokoro）")
    ap.add_argument("--tts-device", default="cuda")
    ap.add_argument("--host", default="0.0.0.0", help="网关监听地址；后端固定 127.0.0.1")
    ap.add_argument("--translate-port", type=int, default=8001)
    ap.add_argument("--aux-port", type=int, default=8002)
    ap.add_argument("--log-dir", default=os.path.join(REPO, "logs"))
    ap.add_argument("--no-log-text", action="store_true", help="访问日志不记录请求 / 结果文本")
    ap.add_argument("--skip", default="", help="跳过的服务，逗号分隔：mt,ocr,tts")
    args = ap.parse_args()

    log, child = setup_logging(args.log_dir)
    models = os.path.expanduser(args.models)
    mt_dir = args.mt_dir or os.path.join(models, "Hy-MT2-7B")
    ocr_dir = args.ocr_dir or os.path.join(models, "PaddleOCR-VL-1.6")
    tts_dir = args.tts_dir or os.path.join(models, "Kokoro-82M")
    dict_db = args.dict_db or next(
        (p for p in (os.path.join(models, "ecdict.db"), os.path.join(REPO, "ecdict.db")) if os.path.isfile(p)),
        os.path.join(models, "ecdict.db"))
    skip = {s.strip() for s in args.skip.split(",") if s.strip()}
    py = sys.executable

    def vllm(model_dir, name, port, util, max_len, extra, ocr=False, eager=False):
        cmd = [py, "-m", "vllm.entrypoints.cli.main", "serve", model_dir,
               "--served-model-name", name, "--host", "127.0.0.1", "--port", str(port),
               "--trust-remote-code", "--max-model-len", max_len, "--gpu-memory-utilization", util]
        if eager:   # 关闭 torch.compile 与 CUDA 图；两个模型都是 vLLM 原生实现，默认启用 CUDA 图
            cmd.append("--enforce-eager")
        if ocr:     # 每张截图都不同，前缀缓存与多模态预处理缓存没有收益（PaddleOCR-VL 官方 vLLM 配置）
            cmd += ["--limit-mm-per-prompt", '{"image":1,"video":0}', "--max-num-batched-tokens", max_len,
                    "--no-enable-prefix-caching", "--mm-processor-cache-gb", "0"]
        return cmd + extra.split()

    def gpu_env(own):
        return {"CUDA_VISIBLE_DEVICES": own or args.gpu}

    vllm_env = {"VLLM_USE_FLASHINFER_SAMPLER": "0"}
    services = [
        Service("mt", vllm(mt_dir, "hy-mt", 18001, args.mt_util, args.mt_max_len, args.mt_extra, eager=args.mt_eager),
                18001, "/v1/models", {**vllm_env, **gpu_env(args.mt_gpu)}),
        Service("ocr", vllm(ocr_dir, "ocr", 18002, args.ocr_util, args.ocr_max_len, args.ocr_extra,
                            ocr=True, eager=args.ocr_eager),
                18002, "/v1/models", {**vllm_env, **gpu_env(args.ocr_gpu)}),
        Service("tts", [args.tts_python, os.path.join(TOOLS, "tts_server.py"), "--model-dir", tts_dir,
                        "--port", "18003", "--device", args.tts_device],
                18003, "/health", gpu_env(args.tts_gpu)),
    ]
    services = [s for s in services if s.name not in skip]
    services.append(Service("gateway", [py, os.path.join(TOOLS, "gateway.py"), "--host", args.host,
                                        "--translate-port", str(args.translate_port), "--aux-port", str(args.aux_port),
                                        "--dict-db", dict_db, "--access-log", os.path.join(args.log_dir, "access.log")]
                            + (["--no-log-text"] if args.no_log_text else []),
                            args.translate_port, "/health"))

    stop = threading.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda *_: stop.set())

    log.info("[launcher] 模型目录 %s，GPU %s，日志 %s，跳过：%s", models, args.gpu, args.log_dir, sorted(skip) or "无")
    started = []
    t_all = time.time()
    try:
        for svc in services:
            if stop.is_set():
                break
            env = {**os.environ, **svc.env, "PYTHONUNBUFFERED": "1", "PYTHONPATH": TOOLS}
            log.info("[launcher] 启动 %s：%s", svc.name, " ".join(svc.cmd))
            svc.proc = subprocess.Popen(svc.cmd, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                        text=True, bufsize=1, start_new_session=True)
            started.append(svc)
            threading.Thread(target=pump, args=(svc, child), daemon=True).start()
            t0 = time.time()
            while not stop.is_set():
                if svc.proc.poll() is not None:
                    log.error("[launcher] %s 启动失败，退出码 %s。\n  %s", svc.name, svc.proc.returncode, failure_detail(svc))
                    raise SystemExit(1)
                if is_ready(svc.port, svc.ready_path, svc.accept):
                    log.info("[launcher] %s 就绪，耗时 %.1f 秒（pid %d）", svc.name, time.time() - t0, svc.proc.pid)
                    break
                if time.time() - t0 > READY_TIMEOUT:
                    log.error("[launcher] %s 在 %d 秒内未就绪。\n  %s", svc.name, READY_TIMEOUT, failure_detail(svc))
                    raise SystemExit(1)
                time.sleep(2)
        if not stop.is_set():
            log.info("[launcher] 全部服务就绪，共耗时 %.1f 秒。翻译 http://%s:%d，发音+查词 http://%s:%d",
                     time.time() - t_all, args.host, args.translate_port, args.host, args.aux_port)
        while not stop.is_set():
            for svc in started:
                if svc.proc.poll() is not None:
                    log.error("[launcher] %s 意外退出，退出码 %s。\n  %s", svc.name, svc.proc.returncode, failure_detail(svc))
                    stop.set()
                    break
            stop.wait(2)
    finally:
        log.info("[launcher] 正在关闭全部服务")
        stop_all(started, log)
        log.info("[launcher] 已关闭")


if __name__ == "__main__":
    main()
