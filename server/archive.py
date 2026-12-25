# -*- coding: utf-8 -*-
# 字幕存檔(v1.20.0):每場字幕依網址分資料夾存成 JSONL(+ SRT),由服務啟動器(native_host.py)呼叫
#   <存檔資料夾>\youtube\<影片ID>\2026-12-17_200000.jsonl
#   第一行是 {"type":"meta",...},之後每行一句;有新句子時接在檔案後面,改到已經寫好的句子才重寫(v1.31.0)
import os, json, time, re, unicodedata

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_DIR = os.path.join(HERE, "history")
EXTS = (".jsonl", ".srt", ".summary.json")   # 一場的檔案
NAME_RE = re.compile(r"^\d{4}-\d{2}-\d{2}_\d{6}$")   # 場次檔名(開始時間);清理時只認這種
INDEX = os.path.join(HERE, "archive_index.json")   # 存檔瀏覽的快取:每場的 meta 與句數(刪掉會自動重建)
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
    """整份寫入(v1.30 以前的擴充功能用;v1.31.0 起改用 put)"""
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


def srt_ts(s):
    ms = max(0, int(round(float(s or 0) * 1000)))
    return f"{ms // 3600000:02d}:{ms % 3600000 // 60000:02d}:{ms % 60000 // 1000:02d},{ms % 1000:03d}"


def srt_text(entries, first=1):
    return "\n".join(f"{i}\n{srt_ts(e.get('start'))} --> {srt_ts(e.get('end'))}\n{e.get('fix') or e.get('text') or ''}"
                     + ("\n" + e["tr"] if e.get("tr") else "") + "\n" for i, e in enumerate(entries, first))


def ekey(e):
    return f"{e.get('id')}|{e.get('t')}"


def put(msg):
    """把有變動的句子併進這一場的檔案(v1.31.0):put = 新增 / 修改的句子,drop = 要拿掉的句子(id|t)
    只有新句子時接在檔案後面;改到已經寫好的句子、標題或頻道時才重寫(先寫暫存檔再換掉,中途失敗不會弄壞原本的)"""
    d = folder(msg, create=True)
    name = safe_part(msg.get("name") or time.strftime("%Y-%m-%d_%H%M%S"))
    p, sp = os.path.join(d, name + ".jsonl"), os.path.join(d, name + ".srt")
    meta, news, drop = msg.get("meta") or {}, msg.get("put") or [], set(msg.get("drop") or [])
    dump = lambda o: json.dumps(o, ensure_ascii=False, separators=(",", ":"))
    old_meta, old = read_jsonl(p) if os.path.exists(p) else ({}, [])
    have = {ekey(e) for e in old}
    same_meta = {k: v for k, v in old_meta.items() if k != "savedAt"} == {k: v for k, v in meta.items() if k != "savedAt"}
    add = [e for e in news if ekey(e) not in have]
    vt = any(e.get("vt") for e in old + add)      # 字幕模式:依影片時間排序(拖動進度條時順序會亂)
    start = lambda e: e.get("start") or 0
    tail = not vt or not old or all(start(e) >= start(old[-1]) for e in add)
    if vt and tail:
        add.sort(key=start)
    if old and same_meta and tail and len(add) == len(news) and not (drop & have) and ends_nl(p):
        with open(p, "a", encoding="utf-8", newline="\n") as f:
            f.write("".join(dump(e) + "\n" for e in add))
        full, entries = False, old + add
    else:
        ch = {ekey(e): e for e in news}
        entries = [ch.get(ekey(e), e) for e in old if ekey(e) not in drop] + add
        if vt:
            entries.sort(key=start)
        write_atomic(p, "".join(dump(o) + "\n" for o in [meta] + entries), "utf-8", "\n")
        full = True
    if msg.get("srt"):
        if full or not os.path.exists(sp):
            write_atomic(sp, srt_text(entries), "utf-8-sig", "\r\n")
        elif add:
            with open(sp, "a", encoding="utf-8", newline="\r\n") as f:
                f.write("\n" + srt_text(add, len(old) + 1))
    return dict(ok=True, path=p, total=len(entries), full=full)


def ends_nl(p):
    # 上次寫到一半中斷時最後一行不完整:不能直接接在後面
    with open(p, "rb") as f:
        f.seek(0, os.SEEK_END)
        if not f.tell():
            return False
        f.seek(-1, os.SEEK_END)
        return f.read(1) == b"\n"


def write_atomic(p, text, enc, nl):
    tmp = p + ".tmp"
    with open(tmp, "w", encoding=enc, newline=nl) as f:
        f.write(text)
    os.replace(tmp, p)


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
    """刪除超過保留天數的存檔,並移除因此變空的資料夾;0 = 永久保留
    v1.31.0:只刪本程式產生的場次(檔名是開始時間,而且 .jsonl 第一行是本程式的 meta)與它的 .srt / .summary.json;
    存檔資料夾裡的其他檔案(例如影片的字幕檔)不動"""
    days = float(msg.get("days") or 0)
    r = root(msg)
    if days <= 0 or not os.path.isdir(r):
        return dict(ok=True, removed=0)
    limit = time.time() - days * 86400
    removed = 0
    for cur, dirs, files in os.walk(r, topdown=False):
        gone = 0
        for n in files:
            if not n.endswith(".jsonl") or not NAME_RE.match(n[:-6]):
                continue
            p = os.path.join(cur, n)
            try:
                if os.path.getmtime(p) >= limit or not first_line(p).get("startedAt"):
                    continue
            except OSError:
                continue
            for ext in reversed(EXTS):   # .jsonl 最後刪:前面的刪不掉時,下次還認得出是同一場
                q = p[:-6] + ext
                try:
                    if os.path.exists(q):
                        os.remove(q)
                        gone += 1
                except OSError:
                    break
        removed += gone
        while gone and cur != r:
            try:
                os.rmdir(cur)   # 只有空資料夾才會成功
            except OSError:
                break
            cur = os.path.dirname(cur)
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


def index_load():
    try:
        with open(INDEX, encoding="utf-8") as f:
            o = json.load(f)
        return o if isinstance(o, dict) else {}
    except (OSError, ValueError):
        return {}


def scan(p, idx, new):
    """(meta, 句數, 大小);檔案大小與修改時間沒變就用快取,不用再打開檔案(v1.31.2)"""
    try:
        s = os.stat(p)
        c = idx.get(p)
        if c and c[0] == s.st_mtime_ns and c[1] == s.st_size:
            new[p] = c
            return c[3], c[2], s.st_size
        with open(p, "rb") as f:
            head = f.readline()
            lines = sum(b.count(b"\n") for b in iter(lambda: f.read(1 << 20), b""))
    except (OSError, IndexError, TypeError):
        return {}, 0, 0
    try:
        meta = json.loads(head.decode("utf-8") or "{}")
        meta = meta if meta.get("type") == "meta" else {}
    except (ValueError, AttributeError):
        meta = {}
    new[p] = [s.st_mtime_ns, s.st_size, lines, meta]
    return meta, lines, s.st_size


def search(msg):
    """依關鍵字 / 網站 / 日期找存檔;full = 也搜尋字幕內容。每場的標題與句數有快取,全文搜尋才讀整個檔案"""
    r = root(msg)
    if not os.path.isdir(r):
        return dict(ok=True, items=[], root=r)
    toks = [norm(t) for t in str(msg.get("q") or "").split() if t.strip()]
    site = msg.get("site") or ""
    t_from, t_to = msg.get("from") or 0, msg.get("to") or 0
    want_rel = [safe_part(x) for x in (msg.get("rel") or [])]
    full = bool(msg.get("full")) and toks
    items, hit_files = [], 0
    idx, new = index_load(), {}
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
            meta, lines, size = scan(p, idx, new)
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
            items.append(dict(rel=parts, name=name, site=parts[0] if parts and parts[0] in SITES else "other",
                              title=title, channel=channel, url=meta.get("url") or "", startedAt=st,
                              savedAt=meta.get("savedAt") or 0, mode=meta.get("mode") or "", lines=max(0, lines), size=size,
                              srt=os.path.exists(os.path.join(cur, name + ".srt")),
                              summary=os.path.exists(os.path.join(cur, name + ".summary.json")), hits=hits))
    # 整個資料夾都看過時,順便清掉已經不在的場次;只看一部分時保留其他的
    keep = {k: v for k, v in idx.items() if k not in new and (site or want_rel or not k.startswith(os.path.join(r, "")))}
    keep.update(new)
    if keep != idx:
        try:
            write_atomic(INDEX, json.dumps(keep, ensure_ascii=False, separators=(",", ":")), "utf-8", "\n")
        except OSError:
            pass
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
