#!/usr/bin/env python3
"""
网关：插件只和这里打交道。提示词、参数、翻译方向、长度控制、查词规则都在后端（pipeline.py / dictionary.py）。

后端（都只监听 127.0.0.1）：
    mt    Hy-MT2-7B 文本翻译 / 论文总结（vLLM）
    ocr   HunyuanOCR-1.5 截图识别（vLLM）
    tts   Kokoro 发音（tools/tts_server.py）
    词典直接在网关进程内读取 ecdict.db

对外两个端口：
    翻译端口（默认 8001）
        GET  /health      -> {"status": "ok", "model": "Hy-MT2-7B", "max_model_len": 4096, "backends": {...}}
        POST /translate   {"text": "..."}                 -> SSE 事件流（见 pipeline.py）
        POST /ocr         {"image": "data:image/...;base64,..."} -> SSE：识别原文，再翻译
        POST /summarize   {"text": "论文全文", "title": "..."} -> SSE
    发音+查词端口（默认 8002）
        GET  /health      -> {"status": "ok", "tts": true, "dict": "ok" | "outdated" | "missing", "rows": 770000}
        GET  /dict?q=...  -> 查词结果（见 dictionary.py），不需要查词时 {"kind": "none"}
        GET  /tts?text=...&accent=us|uk -> audio/wav

访问日志（--access-log）：每次请求一行 JSON，含请求与结果文本（--no-log-text 关闭）。
运行日志输出到标准输出，由 serve.py 写入 server.log。

用法：
    python3 tools/gateway.py --dict-db <MODEL_DIR>/ecdict.db [--access-log logs/access.log]
        [--translate-port 8001] [--aux-port 8002] [--host 0.0.0.0]
        [--mt 127.0.0.1:18001] [--ocr 127.0.0.1:18002] [--tts 127.0.0.1:18003]
"""

import argparse
import http.client
import json
import logging
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from logging.handlers import RotatingFileHandler
from urllib.parse import parse_qs, urlparse

from dictionary import Dictionary
from pipeline import Backend, Pipelines, TaskError

MAX_BODY = 64 * 1024 * 1024   # 原图截图与论文全文都在请求体里
MAX_QUERY = 100               # 查词输入的最大长度
TEXT_LOG_MAX = 20000          # 访问日志中单段文本最多记录的字符数

log = logging.getLogger("gateway")


def clip(value):
    if isinstance(value, str) and len(value) > TEXT_LOG_MAX:
        return value[:TEXT_LOG_MAX] + f"…（已截断，共 {len(value)} 字符）"
    return value


def make_handler(app, role, port):
    tasks = {"/translate": app.pipelines.run_translate,
             "/ocr": app.pipelines.run_ocr,
             "/summarize": app.pipelines.run_summary}

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.0"   # 以关闭连接标记流结束，SSE 无需分块

        def log_message(self, *args):
            pass

        def send_response(self, code, message=None):
            self.rec["status"] = code
            super().send_response(code, message)

        def send_json(self, status, data):
            body = json.dumps(data, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def serve(self, fn):
            """记录每次请求的访问日志"""
            self.rec = {"port": port, "client": self.client_address[0], "method": self.command,
                        "path": urlparse(self.path).path, "status": 0}
            t0 = time.time()
            try:
                fn()
            except (BrokenPipeError, ConnectionResetError):
                self.rec["aborted"] = True
            except Exception as e:
                log.exception("处理请求出错：%s %s", self.command, self.path)
                self.rec["error"] = str(e)
                try:
                    self.send_json(500, {"error": f"网关内部错误：{e}"})
                except OSError:
                    pass
            finally:
                self.rec["ms"] = round((time.time() - t0) * 1000)
                app.access(self.rec)

        def do_GET(self):
            self.serve(self._get)

        def do_POST(self):
            self.serve(self._post)

        def _get(self):
            url = urlparse(self.path)
            query = parse_qs(url.query)
            if url.path == "/health":
                return self.send_json(200, app.health(role))
            if role == "aux" and url.path == "/dict":
                q = " ".join((query.get("q") or [""])[0].split())
                if not q or len(q) > MAX_QUERY:
                    return self.send_json(200, {"kind": "none"})
                result = app.dictionary.lookup(q) if app.dictionary else {"kind": "none"}
                self.rec.update(query=q if app.log_text else len(q), kind=result["kind"])
                return self.send_json(200, result)
            if role == "aux" and url.path == "/tts":
                text = (query.get("text") or [""])[0]
                self.rec.update(text=clip(text) if app.log_text else len(text),
                                accent=(query.get("accent") or ["us"])[0])
                return self.proxy_tts()
            self.send_json(404, {"error": "not found"})

        def _post(self):
            path = urlparse(self.path).path
            task = tasks.get(path) if role == "translate" else None
            if not task:
                return self.send_json(404, {"error": "not found"})
            try:
                length = int(self.headers.get("Content-Length") or 0)
                if length > MAX_BODY:
                    return self.send_json(413, {"error": "请求过大"})
                data = json.loads(self.rfile.read(length) or b"{}")
                if not isinstance(data, dict):
                    raise ValueError
            except ValueError:
                return self.send_json(400, {"error": "请求体不是合法 JSON"})

            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()

            def send(event):
                self.wfile.write(b"data: " + json.dumps(event, ensure_ascii=False).encode() + b"\n\n")
                self.wfile.flush()

            try:
                result = task(data, send) or {}
            except TaskError as e:
                self.rec["error"] = str(e)
                send({"type": "error", "message": str(e)})
                return
            except (BrokenPipeError, ConnectionResetError):
                raise
            except Exception as e:
                log.exception("任务 %s 出错", path)
                self.rec["error"] = str(e)
                send({"type": "error", "message": f"后端出错：{e}"})
                return
            if app.log_text:
                self.rec.update({k: clip(v) for k, v in result.items()})
            else:
                self.rec.update({k: (len(v) if isinstance(v, str) else v) for k, v in result.items()})

        def proxy_tts(self):
            host, tport = app.tts_addr.rsplit(":", 1)
            conn = http.client.HTTPConnection(host, int(tport), timeout=120)
            try:
                try:
                    conn.request("GET", self.path)
                    resp = conn.getresponse()
                    body = resp.read()
                except (OSError, http.client.HTTPException) as e:
                    self.rec["error"] = f"发音服务不可用：{e}"
                    return self.send_json(502, {"error": f"发音服务不可用：{e}"})
                self.rec["bytes"] = len(body)
                self.send_response(resp.status)
                self.send_header("Content-Type", resp.getheader("Content-Type") or "application/octet-stream")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")   # 不让 Zotero 把音频写进磁盘缓存
                self.end_headers()
                self.wfile.write(body)
            finally:
                conn.close()

    return Handler


class App:
    def __init__(self, args):
        self.pipelines = Pipelines(Backend("翻译模型", args.mt, args.mt_model),
                                   Backend("识别模型", args.ocr, args.ocr_model))
        self.tts_addr = args.tts
        self.log_text = not args.no_log_text
        self.dictionary = None
        self.dict_state = "missing"
        path = os.path.expanduser(args.dict_db) if args.dict_db else ""
        if path and os.path.isfile(path):
            self.dictionary = Dictionary(path)
            self.dict_state = "ok" if self.dictionary.ok else "outdated"
            if not self.dictionary.ok:
                log.warning("%s 是旧版脚本生成的词典，请运行 tools/build_ecdict.py 重新生成", path)
            log.info("词典：%s（%d 条）", path, self.dictionary.rows)
        else:
            log.warning("找不到词典文件 %s，查词不可用", path or "（未指定）")

        self.access_log = None
        if args.access_log:
            os.makedirs(os.path.dirname(os.path.abspath(args.access_log)), exist_ok=True)
            self.access_log = logging.getLogger("access")
            self.access_log.propagate = False
            handler = RotatingFileHandler(args.access_log, maxBytes=20 * 1024 * 1024, backupCount=5, encoding="utf-8")
            handler.setFormatter(logging.Formatter("%(asctime)s %(message)s"))
            self.access_log.addHandler(handler)
            self.access_log.setLevel(logging.INFO)

    def access(self, rec):
        if self.access_log:
            self.access_log.info(json.dumps(rec, ensure_ascii=False, default=str))

    def health(self, role):
        if role == "translate":
            mt, ocr = self.pipelines.mt, self.pipelines.ocr
            try:
                info = mt.info()
            except TaskError:
                info = None
            ocr_up = probe(ocr.host, ocr.port, "/v1/models")
            return {"status": "ok" if info else "unavailable",
                    "model": info["name"] if info else "", "max_model_len": info["max_len"] if info else 0,
                    "backends": {"mt": info is not None, "ocr": ocr_up}}
        host, port = self.tts_addr.rsplit(":", 1)
        tts_up = probe(host, int(port), "/health")
        return {"status": "ok" if tts_up and self.dict_state == "ok" else "degraded",
                "tts": tts_up, "dict": self.dict_state,
                "rows": self.dictionary.rows if self.dictionary else 0}


def probe(host, port, path):
    try:
        conn = http.client.HTTPConnection(host, port, timeout=2)
        conn.request("GET", path)
        ok = conn.getresponse().status == 200
        conn.close()
        return ok
    except (OSError, http.client.HTTPException):
        return False


def main():
    ap = argparse.ArgumentParser(description="网关：翻译端口 + 发音查词端口")
    ap.add_argument("--host", default="0.0.0.0")
    ap.add_argument("--translate-port", type=int, default=8001)
    ap.add_argument("--aux-port", type=int, default=8002)
    ap.add_argument("--mt", default="127.0.0.1:18001")
    ap.add_argument("--ocr", default="127.0.0.1:18002")
    ap.add_argument("--tts", default="127.0.0.1:18003")
    ap.add_argument("--mt-model", default="hy-mt", help="mt 后端的 --served-model-name")
    ap.add_argument("--ocr-model", default="hy-ocr", help="ocr 后端的 --served-model-name")
    ap.add_argument("--dict-db", help="tools/build_ecdict.py 生成的 ecdict.db")
    ap.add_argument("--access-log", help="访问日志文件；省略则不记录")
    ap.add_argument("--no-log-text", action="store_true", help="访问日志不记录请求 / 结果文本，只记长度")
    args = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")

    app = App(args)
    servers = []
    for role, port in (("translate", args.translate_port), ("aux", args.aux_port)):
        server = ThreadingHTTPServer((args.host, port), make_handler(app, role, port))
        server.daemon_threads = True
        servers.append(server)
        log.info("监听 http://%s:%d（%s）", args.host, port, "翻译" if role == "translate" else "发音+查词")
    log.info("后端：mt=%s ocr=%s tts=%s；访问日志记录文本：%s", args.mt, args.ocr, args.tts, "开" if app.log_text else "关")
    threading.Thread(target=servers[1].serve_forever, daemon=True).start()
    try:
        servers[0].serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
