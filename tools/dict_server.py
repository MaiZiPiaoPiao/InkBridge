#!/usr/bin/env python3
"""
独立的离线词典服务（浏览器版使用；Zotero 插件走网关的 /dict）。只依赖 Python 标准库。

    GET /health          -> {"status": "ok", "rows": 770000}；词典是旧版脚本生成的时 status 为 "outdated"
    GET /en?word=models  -> {"entry": {...}, "lemma": {...} | null}；查不到时 entry 为 null
    GET /zh?term=模型     -> {"candidates": [{...}, ...]}；最多 8 个英文候选

用法：
    python3 tools/dict_server.py --db <MODEL_DIR>/ecdict.db [--host 127.0.0.1] [--port 18004]
"""

import argparse
import json
import logging
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from dictionary import Dictionary

MAX_QUERY = 100
log = logging.getLogger("dict")


def make_handler(dictionary):
    class Handler(BaseHTTPRequestHandler):
        def send_json(self, status, data):
            body = json.dumps(data, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")   # 查词结果不写进浏览器缓存
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            url = urlparse(self.path)
            query = parse_qs(url.query)
            arg = lambda name: " ".join((query.get(name) or [""])[0].split())
            try:
                if url.path == "/health":
                    return self.send_json(200, {"status": "ok" if dictionary.ok else "outdated", "rows": dictionary.rows})
                if not dictionary.ok:
                    return self.send_json(503, {"error": "词典需要用 tools/build_ecdict.py 重新生成"})
                if url.path in ("/en", "/zh"):
                    name = "word" if url.path == "/en" else "term"
                    value = arg(name)
                    if not value or len(value) > MAX_QUERY:
                        return self.send_json(400, {"error": f"{name} 需为 1-{MAX_QUERY} 个字符"})
                    lookup = dictionary.lookup_en if url.path == "/en" else dictionary.lookup_zh
                    return self.send_json(200, lookup(value))
                return self.send_json(404, {"error": "not found"})
            except (BrokenPipeError, ConnectionResetError):
                pass
            except Exception as e:   # 查询失败时返回错误信息，服务继续运行
                log.exception("查询失败")
                self.send_json(500, {"error": str(e)})

        def log_message(self, *args):
            pass

    return Handler


def main():
    ap = argparse.ArgumentParser(description="离线词典服务（ECDICT）")
    ap.add_argument("--db", required=True, help="tools/build_ecdict.py 生成的 ecdict.db")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=18004)
    args = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

    path = os.path.expanduser(args.db)
    if not os.path.isfile(path):
        ap.error(f"找不到词典文件：{path}")
    dictionary = Dictionary(path)
    if not dictionary.ok:
        log.warning("%s 是旧版脚本生成的词典，请运行 tools/build_ecdict.py 重新生成", path)
    server = ThreadingHTTPServer((args.host, args.port), make_handler(dictionary))
    log.info("词典服务已启动：http://%s:%d（%d 条）", args.host, args.port, dictionary.rows)
    server.serve_forever()


if __name__ == "__main__":
    main()
