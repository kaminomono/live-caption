# -*- coding: utf-8 -*-
# 字幕存檔(v1.20.0):每場字幕依網址分資料夾存成 JSONL(+ SRT),由服務啟動器(native_host.py)呼叫
#   <存檔資料夾>\youtube\<影片ID>\2026-12-17_200000.jsonl
#   第一行是 {"type":"meta",...},之後每行一句;每次存檔整個檔案重寫(最多 3000 句,檔案不大)
import os, json, time, re, unicodedata

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_DIR = os.path.join(HERE, "history")
EXTS = (".jsonl", ".srt", ".summary.json")   # 清理時只刪這些副檔名
LOAD_LIMIT = 900_000                        # 回傳給擴充功能的上限(Chrome 限制 1MB)


def root(msg):
    d = (msg.get("dir") or "").strip().strip('"')
    return os.path.abspath(os.path.expandvars(d)) if d else DEFAULT_DIR


def safe_part(s):
    s = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", str(s)).strip(" .")
    return s[:80] or "_"


def folder(msg, create=False):
    r = root(msg)
    parts = [safe_part(p) for p in (msg.get("rel") or []) if str(p).strip()]
    d = os.path.abspath(os.path.join(r, *parts)) if parts else r
    if os.path.commonpath([d, r]) != r:
        raise ValueError("存檔路徑不正確")
    if create:
        os.makedirs(d, exist_ok=True)
    return d


def save(msg):
    d = folder(msg, create=True)
    name = safe_part(msg.get("name") or time.strftime("%Y-%m-%d_%H%M%S"))
    p = os.path.join(d, name + ".jsonl")
    tmp = p + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        f.write(msg.get("jsonl") or "")
    os.replace(tmp, p)
    if msg.get("srt"):
        with open(os.path.join(d, name + ".srt"), "w", encoding="utf-8-sig", newline="\r\n") as f:
            f.write(msg["srt"])
    return dict(ok=True, path=p)


def save_extra(msg):
    """整理結果等附加檔:跟該場字幕放在同一個資料夾,檔名 = 場次 + 副檔名(只允許 .summary.json)"""
    ext = msg.get("ext") or ".summary.json"
    if ext not in (".summary.json",):
        return dict(ok=False, error="不支援的副檔名")
    d = folder(msg, create=True)
    name = safe_part(msg.get("name") or time.strftime("%Y-%m-%d_%H%M%S"))
    p = os.path.join(d, name + ext)
    with open(p, "w", encoding="utf-8", newline="\n") as f:
        f.write(msg.get("text") or "")
    return dict(ok=True, path=p)


def read_jsonl(p):
    meta, entries = {}, []
    with open(p, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                o = json.loads(line)
            except ValueError:
                continue
            if o.get("type") == "meta":
                meta = o
            else:
                entries.append(o)
    return meta, entries


def load(msg):
    """讀回同一個網址上一場的紀錄(不含這一場 exclude)"""
    try:
        d = folder(msg)
    except ValueError as e:
        return dict(ok=False, error=str(e))
    if not os.path.isdir(d):
        return dict(ok=True, entries=[])
    ex = msg.get("exclude") or ""
    files = sorted((n for n in os.listdir(d) if n.endswith(".jsonl") and not n.endswith(".summary.jsonl")
                    and n[:-6] != ex), reverse=True)
    if not files:
        return dict(ok=True, entries=[])
    meta, entries = read_jsonl(os.path.join(d, files[0]))
    # 太大時只回傳最後面的部分
    size, keep = 0, []
    for e in reversed(entries):
        size += len(json.dumps(e, ensure_ascii=False).encode("utf-8"))
        if size > LOAD_LIMIT:
            break
        keep.append(e)
    keep.reverse()
    return dict(ok=True, meta=meta, entries=keep, file=files[0][:-6], total=len(entries), cut=len(entries) - len(keep))


def clean(msg):
    """刪除超過保留天數的存檔(只刪 .jsonl / .srt / .summary.json),並移除變空的資料夾;0 = 永久保留"""
    days = float(msg.get("days") or 0)
    r = root(msg)
    if days <= 0 or not os.path.isdir(r):
        return dict(ok=True, removed=0)
    limit = time.time() - days * 86400
    removed = 0
    for cur, dirs, files in os.walk(r, topdown=False):
        for n in files:
            if n.endswith(EXTS):
                p = os.path.join(cur, n)
                try:
                    if os.path.getmtime(p) < limit:
                        os.remove(p)
                        removed += 1
                except OSError:
                    pass
        if cur != r:
            try:
                os.rmdir(cur)   # 只有空資料夾才會成功
            except OSError:
                pass
    return dict(ok=True, removed=removed)


def open_folder(msg):
    try:
        d = folder(msg)
    except ValueError as e:
        return dict(ok=False, error=str(e))
    if not os.path.isdir(d):
        d = root(msg)
        os.makedirs(d, exist_ok=True)
    os.startfile(d)
    return dict(ok=True, path=d)


def info(msg):
    r = root(msg)
    n, size = 0, 0
    if os.path.isdir(r):
        for cur, dirs, files in os.walk(r):
            for f in files:
                if f.endswith(".jsonl"):
                    n += 1
                    try: size += os.path.getsize(os.path.join(cur, f))
                    except OSError: pass
    return dict(ok=True, path=r, exists=os.path.isdir(r), sessions=n, bytes=size)


# ---------- 搜尋 / 瀏覽(v1.21.0) ----------
SITES = {"youtube": "YouTube", "twitch": "Twitch", "twitcasting": "TwitCasting"}
SEARCH_LIMIT = 200          # 最多回傳幾場
HIT_FILES = 50              # 全文搜尋:最多幾場有符合
HIT_PER_FILE = 5            # 每場最多列出幾句


def norm(s):
    """搜尋用:全形 / 半形、大小寫、片假名 / 平假名視為相同"""
    s = unicodedata.normalize("NFKC", str(s or "")).lower()
    return "".join(chr(ord(c) - 0x60) if "\u30a1" <= c <= "\u30f6" else c for c in s)


def clean_title(t):
    t = re.sub(r"^\(\d+\)\s*", "", str(t or ""))                       # 通知數「(1) 」
    return re.sub(r"\s*[-|]\s*(YouTube|Twitch|TwitCasting|ツイキャス)\s*$", "", t).strip()


def first_line(p):
    try:
        with open(p, encoding="utf-8") as f:
            o = json.loads(f.readline() or "{}")
            return o if o.get("type") == "meta" else {}
    except (OSError, ValueError):
        return {}


def started_of(meta, name):
    if meta.get("startedAt"):
        return meta["startedAt"]
    try:
        return int(time.mktime(time.strptime(name[:17], "%Y-%m-%d_%H%M%S")) * 1000)
    except ValueError:
        return 0


def search(msg):
    """依關鍵字 / 網站 / 日期找存檔;full = 也搜尋字幕內容。只讀每場第一行(meta),全文搜尋才讀整個檔案"""
    r = root(msg)
    if not os.path.isdir(r):
        return dict(ok=True, items=[], root=r)
    toks = [norm(t) for t in str(msg.get("q") or "").split() if t.strip()]
    site = msg.get("site") or ""
    t_from, t_to = msg.get("from") or 0, msg.get("to") or 0
    want_rel = [safe_part(x) for x in (msg.get("rel") or [])]
    full = bool(msg.get("full")) and toks
    items, hit_files = [], 0
    for cur, dirs, files in os.walk(r):
        rel = os.path.relpath(cur, r)
        parts = [] if rel == "." else rel.split(os.sep)
        if want_rel and parts[:len(want_rel)] != want_rel:
            continue
        if site and (not parts or (parts[0] if site != "other" else ("other" if parts[0] not in SITES else "")) != site):
            continue
        for n in files:
            if not n.endswith(".jsonl"):
                continue
            name = n[:-6]
            p = os.path.join(cur, n)
            meta = first_line(p)
            st = started_of(meta, name)
            if (t_from and st < t_from) or (t_to and st > t_to):
                continue
            title = clean_title(meta.get("title"))
            channel = meta.get("channel") or ""
            hay = norm(" ".join([title, channel, meta.get("url") or "", "/".join(parts), name]))
            meta_ok = all(t in hay for t in toks)
            hits = []
            if full and not meta_ok and hit_files < HIT_FILES:
                # 全文:每個關鍵字都要出現在同一句(原文、校正或譯文)
                try:
                    with open(p, encoding="utf-8") as f:
                        f.readline()
                        for line in f:
                            try: e = json.loads(line)
                            except ValueError: continue
                            txt = " ".join(str(e.get(k) or "") for k in ("text", "fix", "tr"))
                            if all(t in norm(txt) for t in toks):
                                hits.append(dict(t=e.get("t"), start=e.get("start"), vt=e.get("vt"),
                                                 text=e.get("fix") or e.get("text") or "", tr=e.get("tr") or ""))
                                if len(hits) >= HIT_PER_FILE:
                                    break
                except OSError:
                    pass
                if hits:
                    hit_files += 1
            if toks and not meta_ok and not hits:
                continue
            try:
                size = os.path.getsize(p)
                with open(p, "rb") as f:
                    lines = f.read().count(b"\n") - 1
            except OSError:
                size, lines = 0, 0
            items.append(dict(rel=parts, name=name, site=parts[0] if parts and parts[0] in SITES else "other",
                              title=title, channel=channel, url=meta.get("url") or "", startedAt=st,
                              savedAt=meta.get("savedAt") or 0, mode=meta.get("mode") or "", lines=max(0, lines), size=size,
                              srt=os.path.exists(os.path.join(cur, name + ".srt")),
                              summary=os.path.exists(os.path.join(cur, name + ".summary.json")), hits=hits))
    items.sort(key=lambda x: x["startedAt"], reverse=True)
    more = len(items) > SEARCH_LIMIT
    return dict(ok=True, items=items[:SEARCH_LIMIT], more=more, total=len(items), root=r)


def session_path(msg, ext):
    d = folder(msg)
    return os.path.join(d, safe_part(msg.get("name") or "") + ext)


def read_one(msg):
    """讀某一場(整理頁用):.jsonl 回傳 meta + 句子(太大只回最後面);.summary.json 回傳內容"""
    ext = msg.get("ext") or ".jsonl"
    if ext not in (".jsonl", ".summary.json"):
        return dict(ok=False, error="不支援的副檔名")
    p = session_path(msg, ext)
    if not os.path.isfile(p):
        return dict(ok=False, error="找不到檔案:" + p)
    if ext == ".summary.json":
        with open(p, encoding="utf-8") as f:
            text = f.read()
        if len(text.encode("utf-8")) > LOAD_LIMIT:
            return dict(ok=False, error="整理結果檔案太大")
        return dict(ok=True, text=text)
    meta, entries = read_jsonl(p)
    size, keep = 0, []
    for e in reversed(entries):
        size += len(json.dumps(e, ensure_ascii=False).encode("utf-8"))
        if size > LOAD_LIMIT:
            break
        keep.append(e)
    keep.reverse()
    return dict(ok=True, meta=meta, entries=keep, total=len(entries), cut=len(entries) - len(keep), path=p)


def delete_session(msg):
    """刪除某一場的 .jsonl / .srt / .summary.json(瀏覽頁按「刪除」並確認後)"""
    removed = []
    for ext in (".jsonl", ".srt", ".summary.json"):
        p = session_path(msg, ext)
        if os.path.isfile(p):
            os.remove(p)
            removed.append(os.path.basename(p))
    try:
        os.rmdir(folder(msg))   # 資料夾空了就一起移除
    except OSError:
        pass
    return dict(ok=bool(removed), removed=removed, error="" if removed else "找不到這一場的檔案")


def open_file(msg):
    ext = msg.get("ext") or ".srt"
    if ext not in (".srt", ".jsonl", ".summary.json"):
        return dict(ok=False, error="不支援的副檔名")
    p = session_path(msg, ext)
    if not os.path.isfile(p):
        return dict(ok=False, error="找不到檔案:" + p)
    os.startfile(p)
    return dict(ok=True, path=p)
