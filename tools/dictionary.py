"""
ECDICT 离线词典（tools/build_ecdict.py 生成的 ecdict.db）。只依赖 Python 标准库。

Dictionary.lookup(q) 是插件使用的接口：判断 q 是否该查词、查英文还是中文，并把结果整理成可直接显示的结构：
    {"kind": "none"}                                   不是单词 / 短语 / 中文词，或词典里查不到（交给翻译）
    {"kind": "en", "entries": [...], "copy": "..."}    英文词：词条 + 原形词条（屈折形式时）
    {"kind": "zh", "term": "模型", "candidates": [...], "copy": "..."}   中文词：最多 8 个英文候选
lookup_en / lookup_zh 返回原始词条，供 tools/dict_server.py 使用。
"""

import re
import sqlite3
import threading
import unicodedata
from pathlib import Path

DICT_FORMAT = "ai-paper-ecdict-2"   # 与 build_ecdict.py 写入 meta 表的格式标识一致
FIELDS = ("word", "phonetic", "translation", "collins", "oxford", "tag", "exchange")
# 按小写匹配；大小写完全一致的词条优先，其次是全小写词条（如 US → us）
EN_SQL = ("SELECT word, phonetic, translation, collins, oxford, tag, exchange FROM ecdict "
          "WHERE sw = :sw ORDER BY (word = :w) DESC, (word = :sw) DESC LIMIT 1")
ZH_SQL = ("SELECT z.word, e.phonetic, e.translation, e.collins, e.oxford, e.tag, e.exchange FROM zh_index z "
          "JOIN ecdict e ON e.sw = z.word AND e.word = z.word WHERE z.term = :t ORDER BY z.score LIMIT 8")

# 单词或不超过 4 个词的短语（如 take off）才查英文词典
LOOKUP_RE = re.compile(r"^[A-Za-z]+(?:['-][A-Za-z]+)*(?: [A-Za-z]+(?:['-][A-Za-z]+)*){0,3}$")
# 1–8 个汉字查汉英反查索引
ZH_LOOKUP_RE = re.compile(r"^[一-鿿]{1,8}$")
TAGS = {"zk": "中考", "gk": "高考", "cet4": "四级", "cet6": "六级", "ky": "考研",
        "toefl": "托福", "ielts": "雅思", "gre": "GRE"}
FORMS = [("s", "复数"), ("p", "过去式"), ("d", "过去分词"), ("i", "现在分词"),
         ("3", "三单"), ("r", "比较级"), ("t", "最高级")]
SENSE_RE = re.compile(r"^((?:[a-z]+\.)+|\[[^\]]+\])\s*(.*)$")   # 行首的 "n." "vt." "[计]" 等


class Dictionary:
    """只读连接；多线程共用，查询加锁（单次查询在毫秒级）"""

    def __init__(self, path):
        uri = Path(path).resolve().as_uri() + "?mode=ro"
        self.conn = sqlite3.connect(uri, uri=True, check_same_thread=False)
        self.lock = threading.Lock()
        meta = dict(self.query("SELECT key, value FROM meta"))
        self.format = meta.get("format", "")
        self.rows = int(meta.get("rows", 0) or 0)

    @property
    def ok(self):
        return self.format == DICT_FORMAT

    def query(self, sql, params=()):
        with self.lock:
            return self.conn.execute(sql, params).fetchall()

    # ── 原始词条 ──

    def entry(self, word):
        rows = self.query(EN_SQL, {"w": word, "sw": word.lower()})
        return self.to_dict(rows[0]) if rows else None

    def lookup_en(self, word):
        entry = self.entry(word)
        if not entry:
            return {"entry": None, "lemma": None}
        lemma_word = parse_exchange(entry["exchange"])[0]
        lemma = (self.entry(lemma_word)
                 if lemma_word and lemma_word.lower() != entry["word"].lower() else None)
        if not entry["translation"] and not (lemma and lemma["translation"]):
            return {"entry": None, "lemma": None}
        return {"entry": entry, "lemma": lemma}

    def lookup_zh(self, term):
        return {"candidates": [self.to_dict(r) for r in self.query(ZH_SQL, {"t": term})]}

    @staticmethod
    def to_dict(row):
        d = dict(zip(FIELDS, row))
        for key in ("phonetic", "translation", "tag", "exchange"):
            d[key] = d[key] or ""
        for key in ("collins", "oxford"):
            d[key] = d[key] or 0
        return d

    # ── 插件接口 ──

    def lookup(self, q):
        if not self.ok:
            return {"kind": "none"}
        # 两端只去掉标点、数字等非字母字符；汉字也算字母，所以「你为什么不使用Antigravity?」不会被截成单词去查
        word = re.sub(r"\s+", " ", strip_non_letters(q.replace("’", "'").replace("‘", "'")))
        if LOOKUP_RE.match(word):
            hit = self.lookup_en(word)
            if hit["entry"]:
                return format_en(hit["entry"], hit["lemma"])
        term = "".join(ch for ch in q if not ch.isspace() and not unicodedata.category(ch).startswith("P"))
        if ZH_LOOKUP_RE.match(term):
            candidates = self.lookup_zh(term)["candidates"]
            if candidates:
                return format_zh(term, candidates)
        return {"kind": "none"}


def strip_non_letters(text):
    """去掉两端的非字母字符（标点、数字、空白）；字母按 Unicode 判断，汉字也算"""
    start, end = 0, len(text)
    while start < end and not text[start].isalpha():
        start += 1
    while end > start and not text[end - 1].isalpha():
        end -= 1
    return text[start:end]


def parse_exchange(exchange):
    """exchange 形如 "s:models/p:modelled/d:modelled/0:propose"：0 为原形，其余为词形变化。
    返回 (原形, [{"name": "过去式/过去分词", "value": "modelled"}, ...])，同一词形的多个类型合并标签"""
    lemma, by_type = "", {}
    for item in exchange.split("/"):
        kind, _, value = item.partition(":")
        if not value:
            continue
        if kind == "0":
            lemma = value
        else:
            by_type[kind] = value
    forms = {}
    for kind, name in FORMS:
        value = by_type.get(kind)
        if value:
            forms.setdefault(value, []).append(name)
    return lemma, [{"name": "/".join(names), "value": value} for value, names in forms.items()]


def badges(entry, oxford=True):
    out = [TAGS[t] for t in entry["tag"].split() if t in TAGS]
    if entry["collins"]:
        out.append("★" * int(entry["collins"]))
    if oxford and entry["oxford"]:
        out.append("牛津3000")
    return out


def format_entry(entry, is_lemma):
    senses = []
    for line in (l.strip() for l in entry["translation"].split("\n")):
        if line:
            m = SENSE_RE.match(line)
            senses.append({"pos": m.group(1), "text": m.group(2)} if m else {"pos": "", "text": line})
    return {
        "word": entry["word"],
        "phonetic": entry["phonetic"],
        "badges": badges(entry),
        "senses": senses,
        "forms": [] if is_lemma else parse_exchange(entry["exchange"])[1],
        "is_lemma": is_lemma,
    }


def format_en(entry, lemma):
    entries = []
    if entry["translation"] or entry["phonetic"]:
        entries.append(format_entry(entry, False))
    if lemma and lemma["translation"]:
        entries.append(format_entry(lemma, True))
    copy = "\n\n".join((f"原形 {e['word']}\n" if e is lemma else "") + e["translation"]
                       for e in (entry, lemma) if e and e["translation"])
    return {"kind": "en", "word": entry["word"], "entries": entries, "copy": copy}


def format_zh(term, candidates):
    rows = [{
        "word": c["word"],
        "phonetic": c["phonetic"],
        "badges": badges(c, oxford=False),
        "sense": next((l for l in c["translation"].split("\n") if term in l), ""),   # 包含查询词的那条释义
    } for c in candidates]
    return {"kind": "zh", "term": term, "candidates": rows, "copy": ", ".join(c["word"] for c in candidates)}
