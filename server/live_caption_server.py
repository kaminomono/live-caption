# -*- coding: utf-8 -*-
# 直播即時字幕 本機轉錄服務
# 使用 FWhisperGUI 已安裝的 faster-whisper 環境與模型 (%LOCALAPPDATA%\FWhisperGUI)
# 擴充功能經由 WebSocket 傳入 16kHz/mono/Int16 PCM,本服務以 VAD 斷句後轉錄並回傳文字
import os, sys, json, time, site, asyncio, threading, glob, argparse, subprocess, shutil, io, wave, uuid, faulthandler, collections
import urllib.request, urllib.error, unicodedata
from concurrent.futures import ThreadPoolExecutor
import procjob

os.environ["HF_HUB_DISABLE_SYMLINKS_WARNING"] = "1"
HERE = os.path.dirname(os.path.abspath(__file__))
FW_DIR = os.path.join(os.environ.get("LOCALAPPDATA", os.path.expanduser("~")), "FWhisperGUI")
MODEL_DIR = os.path.join(FW_DIR, "models")
DICT_DIR = os.path.join(FW_DIR, "dicts")
CONFIG_PATH = os.path.join(HERE, "server_config.json")
SERVER_VERSION = "1.15.0"   # 擴充功能比對此版本,不符時自動重啟服務(避免更新後仍跑舊程式)
SR = 16000

DEFAULT_CONFIG = {
    "host": "127.0.0.1",
    "port": 8765,
    "model": "large-v3-turbo",   # 擴充功能可在連線時指定其他模型
    "device": "auto",            # auto / cuda / cpu
    "compute_type": "auto",      # auto / float16 / int8_float16 / int8
    "beam_size": 5,
    "trad": True,                # 中文結果以 OpenCC 轉繁體
    "cpu_threads": 0,            # 推論用 CPU 執行緒,0 = 自動(GPU 時 4、純 CPU 時邏輯核心的一半)
    "low_priority": True,        # 服務與 Haas 以「低於正常」優先序執行,避免拖慢遊戲 / 瀏覽器
}


def log(*a):
    print(time.strftime("[%H:%M:%S]"), *a, flush=True)


def load_config():
    cfg = dict(DEFAULT_CONFIG)
    try:
        with open(CONFIG_PATH, encoding="utf-8-sig") as f:
            cfg.update(json.load(f))
    except FileNotFoundError:
        with open(CONFIG_PATH, "w", encoding="utf-8") as f:
            json.dump(DEFAULT_CONFIG, f, ensure_ascii=False, indent=2)
    except Exception as e:
        log(f"server_config.json 讀取失敗,使用預設值: {e}")
    return cfg


CFG = load_config()

# 由擴充功能(Native Messaging)啟動時會帶 --idle-exit,沒有連線超過指定分鐘數就自動結束以釋放 VRAM
ap = argparse.ArgumentParser()
ap.add_argument("--idle-exit", type=float, default=0, help="閒置幾分鐘後自動結束(0 = 不結束)")
ARGS, _ = ap.parse_known_args()

BELOW_NORMAL = 0x00004000
if os.name == "nt" and CFG.get("low_priority", True):
    # 降低整個服務的優先序:CPU 推論與 VAD 不會搶走遊戲、瀏覽器的 CPU 時間
    try:
        import ctypes
        ctypes.windll.kernel32.SetPriorityClass(ctypes.windll.kernel32.GetCurrentProcess(), BELOW_NORMAL)
    except Exception:
        pass


def infer_threads(dev):
    n = int(CFG.get("cpu_threads") or 0)
    if n > 0:
        return n
    cores = os.cpu_count() or 4
    return 4 if dev == "cuda" else max(2, cores // 2)

# ---------- 載入 faster-whisper(與 FWhisperGUI worker 相同的 CUDA DLL 路徑處理) ----------
log("載入 faster-whisper 函式庫中...")
for b in set(site.getsitepackages() + [site.getusersitepackages()]):
    nv = os.path.join(b, "nvidia")
    if os.path.isdir(nv):
        for d in os.listdir(nv):
            p = os.path.join(nv, d, "bin")
            if os.path.isdir(p):
                os.environ["PATH"] = p + os.pathsep + os.environ.get("PATH", "")
                try: os.add_dll_directory(p)
                except Exception: pass

import numpy as np
from faster_whisper import WhisperModel
from faster_whisper.utils import download_model
try:
    from faster_whisper.vad import get_speech_timestamps, VadOptions
except Exception:
    get_speech_timestamps = VadOptions = None
try:
    from websockets.asyncio.server import serve as ws_serve
    WS_NEW = True
except Exception:
    from websockets import serve as ws_serve
    WS_NEW = False
try:
    import ctranslate2
    CUDA_N = ctranslate2.get_cuda_device_count()
except Exception:
    CUDA_N = 0

try:
    from opencc import OpenCC
    CC = {"zh": OpenCC("s2twp"), "yue": OpenCC("s2hk")}
except Exception:
    CC = {}

# Cohere Transcribe 2(CrispASR 外部辨識服務,v1.16.0)
try:
    import asr_ext
except Exception as e:
    asr_ext = None
    log(f"Cohere 辨識引擎模組載入失敗: {e}")

# 人聲分離(v1.19.0,Kim_Vocal_2 ONNX;未安裝 onnxruntime 時停用)
try:
    import vocal_sep
except Exception as e:
    vocal_sep = None
    log(f"人聲分離模組載入失敗: {e}")
    VOCAL_SEP_IMPORT_ERR = str(e)

# 本次服務啟動後人聲分離處理過的句數(設定頁顯示「有沒有在運作」)
SEP_COUNT = {"n": 0, "last": 0.0}


def sep_status():
    """設定頁顯示用:有沒有安裝、模型載入了沒(GPU / CPU)、本次服務分離過幾句"""
    if vocal_sep is None:
        return dict(installed=False, reason="人聲分離模組載入失敗:" + globals().get("VOCAL_SEP_IMPORT_ERR", "請查看 server.log"))
    ok, why = vocal_sep.available()
    o = vocal_sep._SEP["obj"]
    return dict(installed=ok, reason=why, device=o.device if o else None,
                error=vocal_sep.error() if ok and not o else None,
                count=SEP_COUNT["n"], last=SEP_COUNT["last"])

# 最近幾句的聲音(給「聽音重新辨識」取用):key = 連線編號:句子編號 → int16 PCM
CLIPS = collections.OrderedDict()
CLIPS_MAX = 100

if get_speech_timestamps is None:
    log("警告:此版 faster-whisper 沒有 VAD 模組,請執行 server\\安裝服務啟動器.bat 選 [2] 強制重新安裝")


# ---------- 修正字典(格式與 FWhisperGUI 相同) ----------
import re
GROUP_REF = re.compile(r"\\(\d+)|\\g<([^>]*)>")


def bad_group_ref(p, repl):
    # 檢查取代字串引用的群組是否存在,避免套用時才出錯
    for m in GROUP_REF.finditer(repl):
        g = m.group(1) or m.group(2)
        if g.isdigit():
            if int(g) > p.groups: return g
        elif g not in p.groupindex:
            return g
    return None


def parse_dict_text(text, with_errs=False):
    # 與 FWhisperGUI 的 parse_dict_text 相同規則
    rules, hot, errs = [], [], []
    for no, ln in enumerate(text.splitlines(), 1):
        ln = ln.strip()
        if not ln or ln.startswith("#"):
            continue
        if ln.startswith("+"):
            if ln[1:].strip(): hot.append(ln[1:].strip())
            continue
        if "=>" not in ln:
            errs.append(dict(line=no, msg=f"缺少 =>: {ln}"))
            continue
        a, b = ln.split("=>", 1)
        a, b = a.strip(), b.strip()
        if a.startswith("re:"):
            try:
                p = re.compile(a[3:])
                if p.search("") is not None:
                    errs.append(dict(line=no, msg=f"正規式會匹配空字串: {ln}"))
                    continue
                g = bad_group_ref(p, b)
                if g: errs.append(dict(line=no, msg=f"引用了不存在的群組 {g}: {ln}"))
                else: rules.append((p, b))
            except re.error as e:
                errs.append(dict(line=no, msg=f"正規式錯誤({e}): {ln}"))
        else:
            for w in a.split("|"):
                if w.strip(): rules.append((w.strip(), b))
    return (rules, hot, errs) if with_errs else (rules, hot)


def apply_dict(text, rules):
    for a, b in rules:
        try:
            text = a.sub(b, text) if hasattr(a, "sub") else text.replace(a, b)
        except Exception:
            pass
    return text


CH_HEAD = re.compile(r"^\[\s*(?:頻道|频道|channel)\s*[:：]?\s*(.*?)\s*\]$", re.I)
CH_SITE = {"youtube": "youtube", "twitch": "twitch", "twitcasting": "twitcasting", "其他": "other", "other": "other",
           "全部": "", "all": ""}


def parse_channel(head):
    """[頻道 平台|名稱|@handle 或 ID](v1.25.1)→ dict(site, name, id);也接受 v1.25.0 的 [頻道 名稱|@handle]"""
    parts = [x.strip() for x in re.split(r"[|｜]", head)]
    site = ""
    if parts and parts[0].lower() in CH_SITE:
        site = CH_SITE[parts.pop(0).lower()]
        name, cid = (parts + ["", ""])[:2]
    else:   # 舊格式:名稱與 @handle 混在一起
        name = next((x for x in parts if x and not x.startswith("@") and not re.fullmatch(r"UC[\w-]{20,}", x)), "")
        cid = next((x for x in parts if x.startswith("@") or re.fullmatch(r"UC[\w-]{20,}", x)), "")
    return dict(site=site, name=name, id=cid) if (site or name or cid) else None


def parse_terms(text):
    # 翻譯術語表:每行「原文 => 譯名 #備註」(也接受 原文->譯名);# 開頭為註解
    # v1.25.0:[頻道 …] 之後的術語只用在那個頻道(擴充功能依目前頻道挑選,優先於一般術語);[全部] 或 [頻道] 回到一般術語
    # v1.25.1:[頻道 平台|名稱|@handle 或頻道 ID](平台:YouTube / Twitch / TwitCasting / 其他 / 全部)
    out, ch = [], None
    for ln in (text or "").splitlines():
        ln = ln.strip()
        if not ln or ln.startswith("#"):
            continue
        m = CH_HEAD.match(ln)
        if m or ln in ("[全部]", "[all]"):
            ch = parse_channel(m.group(1)) if m else None
            continue
        note = ""
        if " #" in ln:
            ln, note = ln.split(" #", 1)
        sep = "=>" if "=>" in ln else ("->" if "->" in ln else None)
        if not sep:
            continue
        a, b = (x.strip() for x in ln.split(sep, 1))
        if a and b:
            t = dict(src=a, dst=b, note=note.strip())
            if ch:
                t["ch"] = dict(ch)
            out.append(t)
    return out


def dict_names(rules, hot):
    # 已知專有名詞(給 LLM 校正參考):熱詞 + 一般替換規則的正確寫法
    seen, out = set(), []
    for w in list(hot) + [b for a, b in rules if not hasattr(a, "sub")]:
        if w and w not in seen:
            seen.add(w); out.append(w)
    return out


# ---------- 遊戲名詞(字典名稱.games,與 FWhisperGUI 共用;v1.26.0) ----------
# [遊戲 名稱|關鍵字|關鍵字] 之後是這個遊戲的專有名詞「原文 => 譯名 #備註」;[全部] 結束區段
# 擴充功能依直播標題、Twitch 分類、YouTube 遊戲卡片判斷目前的遊戲,翻譯時優先於頻道術語與一般術語
GAME_HEAD = re.compile(r"^\[\s*(?:遊戲|游戏|game)\s*[:\uff1a]?\s*(.*?)\s*\]$", re.I)
GAMES_TEMPLATE = ("# 遊戲名詞:整理與 AI 翻譯遊戲實況時使用(角色、地名、道具、技能…的正確原文與常用譯名)\n"
                  "# [遊戲 名稱|關鍵字|關鍵字] 之後的名詞屬於那個遊戲;標題、檔名或資料夾含有名稱或關鍵字時自動套用\n"
                  "# 每行「原文 => 譯名 #備註」;例:\n# [遊戲 ELDEN RING|エルデンリング|エルデン]\n# 褪せ人 => 褪色者 #主角\n\n")


def parse_games(text):
    out, cur = [], None
    for ln in (text or "").splitlines():
        s = ln.strip()
        if not s or s.startswith("#"):
            continue
        m = GAME_HEAD.match(s)
        if m:
            parts = [x.strip() for x in re.split(r"[|\uff5c]", m.group(1)) if x.strip()]
            cur = dict(name=parts[0], kws=parts[1:], terms=[]) if parts else None
            if cur:
                out.append(cur)
            continue
        if s in ("[全部]", "[all]"):
            cur = None
            continue
        if cur:
            t = parse_terms(s)
            if t:
                cur["terms"].append(t[0])
    return out


def games_add(gpath, name, kws, lines):
    """把名詞加到遊戲名詞檔裡那個遊戲的區段最後(沒有區段就新增);關鍵字有新的就補進區段標題(與 FWhisperGUI 相同)"""
    norm = lambda x: unicodedata.normalize("NFKC", str(x or "")).lower().strip()
    old = open(gpath, encoding="utf-8-sig").read() if os.path.exists(gpath) else GAMES_TEMPLATE
    ls = old.splitlines()
    idx = None
    for i, ln in enumerate(ls):
        m = GAME_HEAD.match(ln.strip())
        if m:
            parts = [x.strip() for x in re.split(r"[|\uff5c]", m.group(1)) if x.strip()]
            if parts and (norm(parts[0]) == norm(name) or norm(name) in map(norm, parts[1:])):
                idx = i; break
    if idx is None:
        while ls and not ls[-1].strip():
            ls.pop()
        ls += ["", "[遊戲 " + "|".join([name] + [k for k in kws if k and norm(k) != norm(name)]) + "]"] + list(lines)
    else:
        parts = [x.strip() for x in re.split(r"[|\uff5c]", GAME_HEAD.match(ls[idx].strip()).group(1)) if x.strip()]
        add = [k for k in kws if k and norm(k) not in map(norm, parts)]
        if add:
            ls[idx] = "[遊戲 " + "|".join(parts + add) + "]"
        end = idx + 1
        while end < len(ls) and not (GAME_HEAD.match(ls[end].strip()) or ls[end].strip() in ("[全部]", "[all]")):
            end += 1
        while end > idx + 1 and not ls[end - 1].strip():
            end -= 1
        ls[end:end] = list(lines)
    with open(gpath + ".tmp", "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(ls).rstrip("\n") + "\n")
    os.replace(gpath + ".tmp", gpath)


def _mt(p):
    return os.path.getmtime(p) if p and os.path.exists(p) else None


class DictCache:
    # 每次轉錄前檢查修改時間,在 FWhisperGUI 編輯字典後不用重連就會生效
    def __init__(self, name):
        self.name = name or ""
        self.path = os.path.join(DICT_DIR, name + ".txt") if name else None
        self.tpath = os.path.join(DICT_DIR, name + ".terms") if name else None
        self.gpath = os.path.join(DICT_DIR, name + ".games") if name else None
        self.mtime = self.tmtime = self.gmtime = None
        self.rules, self.hot, self.terms, self.games = [], [], [], []
        self.ver = 0           # 字典或術語表變更時遞增,用來通知擴充功能更新術語

    def get(self):
        if not self.path:
            return [], []
        m = os.path.getmtime(self.path) if os.path.exists(self.path) else None
        if m != self.mtime:
            if m is None:
                self.rules, self.hot = [], []
            else:
                with open(self.path, encoding="utf-8-sig") as f:
                    self.rules, self.hot = parse_dict_text(f.read())
                log(f"字典 {os.path.basename(self.path)}:{len(self.rules)} 條替換,{len(self.hot)} 個熱詞")
            self.mtime = m; self.ver += 1
        tm = os.path.getmtime(self.tpath) if os.path.exists(self.tpath) else None
        if tm != self.tmtime:
            if tm is None:
                self.terms = []
            else:
                with open(self.tpath, encoding="utf-8-sig") as f:
                    self.terms = parse_terms(f.read())
                log(f"翻譯術語表 {os.path.basename(self.tpath)}:{len(self.terms)} 條")
            self.tmtime = tm; self.ver += 1
        gm = _mt(self.gpath)
        if gm != self.gmtime:
            self.games = []
            if gm is not None:
                with open(self.gpath, encoding="utf-8-sig") as f:
                    self.games = parse_games(f.read())
                log(f"遊戲名詞 {os.path.basename(self.gpath)}:{len(self.games)} 個遊戲,"
                    f"{sum(len(g['terms']) for g in self.games)} 條")
            self.gmtime = gm; self.ver += 1
        return self.rules, self.hot

    def glossary(self):
        return dict(terms=self.terms, names=dict_names(self.rules, self.hot), games=self.games)


class DictStack:
    """通用字典 + 綁定目前頻道的字典(v1.26.1):
    頻道字典的替換規則排在前面(先套用 = 優先)、熱詞合併、術語表在前;遊戲名詞只用通用字典(不分頻道)。
    頻道由擴充功能判斷後用 chan_dicts 告訴服務(直播中換頻道也會更新)"""

    def __init__(self, name, extra=()):
        self.name = name or ""
        self.main = DictCache(self.name)
        self.extra, self.bump = [], 0
        self.set_extra(extra)

    def set_extra(self, names):
        out = []
        for n in names or []:
            try:
                n, _ = dict_path(n)
            except ValueError:
                continue
            if n != self.name and n not in out: out.append(n)
        if out != [d.name for d in self.extra]:
            self.extra = [DictCache(n) for n in out]
            self.bump += 1
            if out: log(f"頻道字典:{'、'.join(out)}")
        return out

    @property
    def ver(self):
        return (self.bump, self.main.ver, tuple(d.ver for d in self.extra))

    def get(self):
        rules, hot = [], []
        for d in self.extra + [self.main]:
            r, h = d.get()
            rules += r
            hot += [w for w in h if w not in hot]
        return rules, hot

    @property
    def terms(self):
        return [t for d in self.extra + [self.main] for t in d.terms]

    def glossary(self):
        rules, hot = self.get()
        return dict(terms=self.terms, names=dict_names(rules, hot), games=self.main.games,
                    chan_dicts=[d.name for d in self.extra])


# ---------- 誤聽詞建議 ----------
# 比對字幕與字典裡的正確寫法(熱詞、替換規則的正確寫法、翻譯術語表原文):
# 出現「很像但不一樣」的寫法(平假名 / 片假名不同、差 1~2 個字)就記下來,
# 由使用者在設定頁確認後才加進修正字典。資料存在 server\suggest.json(每個字典最多 100 筆)
SUGGEST_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "suggest.json")
SKIP_CH = re.compile(r"[\s\W_]", re.UNICODE)


def to_kata(s):
    s = unicodedata.normalize("NFKC", s)
    return "".join(chr(ord(c) + 0x60) if "ぁ" <= c <= "ゖ" else c for c in s)


def lev(a, b):
    if a == b: return 0
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


class Suggest:
    def __init__(self):
        self.lock = threading.Lock()
        self.dirty = False
        try:
            with open(SUGGEST_PATH, encoding="utf-8") as f: self.data = json.load(f)
        except Exception:
            self.data = {}

    def save(self):
        with self.lock:
            if not self.dirty: return
            self.dirty = False
            data = json.dumps(self.data, ensure_ascii=False)
        try:
            with open(SUGGEST_PATH, "w", encoding="utf-8") as f: f.write(data)
        except OSError:
            pass

    def scan(self, dname, text, rules, hot, terms):
        if not dname or not text: return
        targets = set(hot) | {b for a, b in rules if not hasattr(a, "sub")} | {t.get("src", "") for t in terms}
        known = {a for a, b in rules if not hasattr(a, "sub")}
        d = self.data.setdefault(dname, {"items": {}, "ignore": []})
        ign = set(d["ignore"])
        ktext = to_kata(text)
        chars = set(ktext)
        found = {}
        for t in targets:
            n = len(t)
            if n < 3 or n > 12 or t.isascii(): continue
            kt = to_kata(t)
            if sum(c in chars for c in set(kt)) < len(set(kt)) * 0.5:   # 快速排除:一半以上的字沒出現
                continue
            mask = set()
            for m in re.finditer(re.escape(t), text):
                mask.update(range(m.start(), m.end()))
            lim = 1 if n <= 5 else 2
            cand = []
            for L in (n - 1, n, n + 1):
                for i in range(0, len(text) - L + 1):
                    w = text[i:i + L]
                    if w == t or any(k in mask for k in range(i, i + L)) or SKIP_CH.search(w): continue
                    kw = ktext[i:i + L]
                    dist = lev(kw, kt)
                    # 假名寫法不同(dist 0)或差一點點,而且頭或尾的字相同,才算「聽錯的同一個詞」
                    if dist > lim or (kw[0] != kt[0] and kw[-1] != kt[-1]): continue
                    cand.append((dist, abs(L - n), -L, i, L, w))
            # 同一個位置只留最像的一個(差異最小、長度最接近正確寫法),互相重疊的不重複建議
            used = set()
            for dist, _, _, i, L, w in sorted(cand):
                span = set(range(i, i + L))
                if span & used: continue
                used |= span
                if w in known or w in ign or w in targets: continue
                if w not in found or dist < found[w][1]:
                    found[w] = (t, dist)
        if not found: return
        with self.lock:
            items = d["items"]
            for w, (t, dist) in found.items():
                it = items.setdefault(w, {"right": t, "n": 0, "ex": ""})
                it["right"] = t; it["n"] += 1; it["ex"] = text[:80]; it["t"] = time.time()
            if len(items) > 100:   # 只留最近的 100 筆
                for k in sorted(items, key=lambda k: items[k].get("t", 0))[:len(items) - 100]:
                    items.pop(k, None)
            self.dirty = True

    def items(self, dname, rules):
        known = {a for a, b in rules if not hasattr(a, "sub")}
        d = self.data.get(dname) or {"items": {}}
        out = [dict(wrong=w, **v) for w, v in d["items"].items() if w not in known]
        return sorted(out, key=lambda x: (-x["n"], -x.get("t", 0)))[:50]

    def ignore(self, dname, wrong):
        with self.lock:
            d = self.data.setdefault(dname, {"items": {}, "ignore": []})
            d["items"].pop(wrong, None)
            if wrong not in d["ignore"]: d["ignore"] = (d["ignore"] + [wrong])[-500:]
            self.dirty = True
        self.save()


SUG = Suggest()


def list_dicts():
    return sorted(os.path.splitext(os.path.basename(p))[0] for p in glob.glob(os.path.join(DICT_DIR, "*.txt")))


DICT_TEMPLATE = ("# FWhisperGUI 修正字典(建議用程式內的字典編輯器修改)\n"
                 "# 錯字 => 正確\n"
                 "# 錯1|錯2 => 正確\n"
                 "# re:正規式 => 取代\n"
                 "# +熱詞(轉錄時提示模型)\n"
                 "# 緊接在規則上一行的 # 註解會當成該規則的備註\n\n")


def dict_path(name):
    # 檔名規則與 FWhisperGUI 新增字典相同
    name = re.sub(r'[\\/:*?"<>|]', "_", (name or "").strip())
    if not name or name in (".", ".."):
        raise ValueError("字典名稱無效")
    return name, os.path.join(DICT_DIR, name + ".txt")


def dict_op(m):
    t = m.get("type")
    if t == "dict_list":
        out = []
        for n in list_dicts():
            p = os.path.join(DICT_DIR, n + ".txt")
            with open(p, encoding="utf-8-sig") as f:
                r, h = parse_dict_text(f.read())
            tp = p[:-4] + ".terms"
            nt = ng = 0
            if os.path.exists(tp):
                with open(tp, encoding="utf-8-sig") as f: nt = len(parse_terms(f.read()))
            if os.path.exists(p[:-4] + ".games"):
                with open(p[:-4] + ".games", encoding="utf-8-sig") as f: ng = len(parse_games(f.read()))
            out.append(dict(name=n, mtime=os.path.getmtime(p), rules=len(r), hot=len(h), terms=nt, games=ng))
        return dict(type="dict_list", dicts=out, dir=DICT_DIR)
    if t == "convert":
        # 簡轉繁(給 Sakura 等只輸出簡體的模型用)
        conv = CC.get(m.get("lang") or "zh")
        return dict(type="converted", text=conv.convert(m.get("text") or "") if conv else m.get("text"), ok=bool(conv))
    name, path = dict_path(m.get("name"))
    tpath = path[:-4] + ".terms"
    gpath = path[:-4] + ".games"
    if t == "games_add":
        # 整理頁「遊戲名詞候選」確認後加入(v1.26.0)
        lines = [ln.strip() for ln in (m.get("lines") or []) if str(ln).strip()]
        if not (m.get("game") or "").strip():
            return dict(type="games_added", ok=False, msg="沒有遊戲名稱")
        os.makedirs(DICT_DIR, exist_ok=True)
        games_add(gpath, m["game"].strip(), [str(k).strip() for k in m.get("kws") or []], lines)
        return dict(type="games_added", ok=True, name=name, n=len(lines))
    if t == "dict_suggest":
        dc = DictCache(name); r, h = dc.get()
        SUG.save()
        return dict(type="dict_suggest", name=name, items=SUG.items(name, r))
    if t == "dict_suggest_ignore":
        SUG.ignore(name, m.get("wrong") or "")
        return dict(type="dict_suggest_ignored", name=name, ok=True)
    if t == "dict_glossary":
        # extra:綁定頻道的字典(v1.26.1,整理頁、測試翻譯用)
        dc = DictStack(name, m.get("extra") or []); dc.get()
        return dict(type="glossary", **dc.glossary())
    if t == "dict_read":
        terms = games = ""
        if os.path.exists(tpath):
            with open(tpath, encoding="utf-8-sig") as f: terms = f.read()
        if os.path.exists(gpath):
            with open(gpath, encoding="utf-8-sig") as f: games = f.read()
        extra = dict(terms=terms, games=games, tmtime=_mt(tpath), gmtime=_mt(gpath))
        if not os.path.exists(path):
            return dict(type="dict", name=name, text=DICT_TEMPLATE, mtime=0, new=True, **extra)
        with open(path, encoding="utf-8-sig") as f:
            return dict(type="dict", name=name, text=f.read(), mtime=os.path.getmtime(path), **extra)
    if t == "dict_save":
        text = m.get("text") or ""
        # 另一邊(FWhisperGUI)在開啟後修改過時拒絕覆蓋,避免互相蓋掉
        base = m.get("mtime")
        if base is not None and os.path.exists(path) and abs(os.path.getmtime(path) - base) > 0.001 and not m.get("force"):
            return dict(type="dict_saved", name=name, ok=False, conflict=True,
                        msg="字典已在其他地方(例如 FWhisperGUI)被修改,請重新載入後再存,或選擇強制覆蓋")
        # 術語表、遊戲名詞也可能被 FWhisperGUI 改過(v1.26.0):開啟後有變動就不覆蓋
        for k, p, label in (("tmtime", tpath, "翻譯術語表"), ("gmtime", gpath, "遊戲名詞")):
            if k in m and not m.get("force") and m[k] != _mt(p) and (m[k] is None or _mt(p) is None or abs(_mt(p) - m[k]) > 0.001):
                if (k == "tmtime" and "terms" in m) or (k == "gmtime" and "games" in m):
                    return dict(type="dict_saved", name=name, ok=False, conflict=True,
                                msg=f"{label}已在其他地方(例如 FWhisperGUI)被修改,請重新載入後再存,或選擇強制覆蓋")
        if not m.get("overwrite", True) and os.path.exists(path):
            return dict(type="dict_saved", name=name, ok=False, msg="已有同名字典")
        _, _, errs = parse_dict_text(text, with_errs=True)
        os.makedirs(DICT_DIR, exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8", newline="\n") as f:
            f.write(text if text.endswith("\n") else text + "\n")
        os.replace(tmp, path)
        if "terms" in m:
            # 翻譯術語表另存 .terms(FWhisperGUI 只讀 .txt,不受影響);內容為空就刪除
            terms = m.get("terms") or ""
            if parse_terms(terms) or terms.strip():
                with open(tpath + ".tmp", "w", encoding="utf-8", newline="\n") as f:
                    f.write(terms if terms.endswith("\n") else terms + "\n")
                os.replace(tpath + ".tmp", tpath)
            elif os.path.exists(tpath):
                os.remove(tpath)
        if "games" in m:
            # 遊戲名詞另存 .games(與 FWhisperGUI 共用);內容為空就刪除
            games = m.get("games") or ""
            if games.strip():
                with open(gpath + ".tmp", "w", encoding="utf-8", newline="\n") as f:
                    f.write(games if games.endswith("\n") else games + "\n")
                os.replace(gpath + ".tmp", gpath)
            elif os.path.exists(gpath):
                os.remove(gpath)
        log(f"字典已儲存: {name}.txt")
        return dict(type="dict_saved", name=name, ok=True, errs=errs, mtime=os.path.getmtime(path),
                    tmtime=_mt(tpath), gmtime=_mt(gpath))
    if t == "dict_delete":
        if os.path.exists(path):
            # 保留一份備份,避免誤刪
            bak = path[:-4] + ".deleted"
            if os.path.exists(bak): os.remove(bak)
            os.replace(path, bak)
            for xp in (tpath, gpath):
                if os.path.exists(xp):
                    tb = xp + ".deleted"
                    if os.path.exists(tb): os.remove(tb)
                    os.replace(xp, tb)
            log(f"字典已刪除(備份為 {os.path.basename(bak)}): {name}.txt")
        return dict(type="dict_deleted", name=name, ok=True)
    if t == "dict_rename":
        new, npath = dict_path(m.get("new_name"))
        if os.path.exists(npath):
            return dict(type="dict_renamed", ok=False, msg="已有同名字典")
        os.replace(path, npath)
        if os.path.exists(tpath):
            os.replace(tpath, npath[:-4] + ".terms")
        if os.path.exists(gpath):
            os.replace(gpath, npath[:-4] + ".games")
        return dict(type="dict_renamed", ok=True, name=new, old=name)
    return dict(type="error", msg="未知的字典操作")


# 不在 faster-whisper 內建清單的模型:名稱 → Hugging Face repo(CTranslate2 格式)
# v1.22.0 起擴充功能會在 start 送來 model_info(models.json 線上模型清單 / 使用者自訂),這裡是舊版擴充功能用的預設
MODEL_REPOS = {
    "kotoba-whisper-v2.0": "kotoba-tech/kotoba-whisper-v2.0-faster",   # 日文特化,只輸出日文
}
JA_ONLY = {"kotoba-whisper-v2.0", "haas-ja"}


def list_models():
    out = []
    for p in glob.glob(os.path.join(MODEL_DIR, "*")):
        if os.path.exists(os.path.join(p, ".complete")):
            out.append(os.path.basename(p))
    if haas_binary():
        out.append("haas-ja")
    if asr_ext:
        out += [n for n in asr_ext.available() if asr_ext.downloaded(n)]
    return sorted(out)


# ---------- Haas-JA 等 speech.cpp 模型(speech.cpp 的 HTTP 服務) ----------
# v1.22.0:「haas-ja」改用 v1.5(需要 speech.cpp 0.20.0 以上;太舊時暫用 v1.0 並提示更新)
#   擴充功能送來的 model_info 可指定其他 speech.cpp 模型(id)、需要的版本(min)與替代模型(fallback)
HAAS_MODEL = "haas-ja-v1.5"
HAAS_INFO = dict(kind="speech", id=HAAS_MODEL, min="0.20.0", fallback="haas-ja-v1.0", ja=True, modes=True, keywords=True)
SPEECH_MIN = {"haas-ja-v1.0": "0.9.4"}


def haas_binary():
    la = os.environ.get("LOCALAPPDATA", "")
    for p in (os.path.join(FW_DIR, "speech.cpp", "speech.exe"),
              os.path.join(la, "Programs", "speech.cpp", "current", "speech.exe"),
              shutil.which("speech")):
        if p and os.path.exists(p):
            return p
    return None


_SPEECH_VER = {}


def speech_version():
    """speech.cpp 的版本(例如 "0.20.0");沒有安裝回傳 None。依執行檔修改時間快取"""
    exe = haas_binary()
    if not exe:
        return None
    key = (exe, os.path.getmtime(exe))
    if key not in _SPEECH_VER:
        try:
            out = subprocess.run([exe, "--version"], capture_output=True, text=True, timeout=15,
                                 creationflags=0x08000000 if os.name == "nt" else 0).stdout
            m = re.search(r"speech\.cpp\s+(\d+(?:\.\d+)*)", out)
            _SPEECH_VER[key] = m.group(1) if m else "0"
        except Exception:
            _SPEECH_VER[key] = "0"
    return _SPEECH_VER[key]


def ver_ge(a, b):
    x = [int(v) for v in re.findall(r"\d+", str(a))]
    y = [int(v) for v in re.findall(r"\d+", str(b))]
    n = max(len(x), len(y))
    return x + [0] * (n - len(x)) >= y + [0] * (n - len(y))


def model_info(name, info=None):
    """模型的種類與來源:擴充功能送來的 model_info 優先,沒有時用內建預設(舊版擴充功能)"""
    if isinstance(info, dict) and info.get("kind") in ("whisper", "speech", "cohere"):
        return dict(info)
    if name == "haas-ja":
        return dict(HAAS_INFO)
    if asr_ext and name in asr_ext.COHERE:
        return dict(kind="cohere")
    return dict(kind="whisper", repo=MODEL_REPOS.get(name, ""), ja=name in JA_ONLY)


def wav_bytes(audio):
    b = io.BytesIO()
    with wave.open(b, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(SR)
        w.writeframes((np.clip(audio, -1, 1) * 32767).astype(np.int16).tobytes())
    return b.getvalue()


class HaasBackend:
    """speech serve <模型>(預設 haas-ja-v1.5);以 /v1/audio/transcriptions 辨識,單次逾時 15 秒,失敗自動重啟一次"""

    def __init__(self, notify, dev, mid=HAAS_MODEL, modes=False, label="Haas-JA"):
        self.notify, self.dev = notify, dev
        self.mid, self.modes, self.label = mid, modes, label
        self.proc = None
        self.url = None
        self.start()

    def start(self, wait=900):
        exe = haas_binary()
        if not exe:
            raise RuntimeError("找不到 speech.cpp,請執行 server\\安裝服務啟動器.bat 並選擇安裝 Haas-JA")
        device = "cpu" if self.dev == "cpu" else "auto"
        cmd = [exe, "serve", self.mid, "--host", "127.0.0.1", "--port", "0", "--device", device,
               "--threads", str(infer_threads("cuda" if device == "auto" else "cpu"))]
        flags = 0
        if os.name == "nt":
            flags = 0x08000000 | (BELOW_NORMAL if CFG.get("low_priority", True) else 0)   # 無視窗 + 低優先序
        log(f"啟動 {self.label}:", " ".join(cmd[1:]))
        self.proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                     creationflags=flags, text=True, encoding="utf-8", errors="replace")
        procjob.bind(self.proc, log)   # 字幕服務結束時一起結束(v2.1.1)
        t0 = time.time()
        last = ""
        # 首次會自動下載模型(約 700MB),最多等 15 分鐘;重啟時模型已在本機,只等 wait 秒
        while time.time() - t0 < wait:
            line = self.proc.stdout.readline()
            if not line:
                if self.proc.poll() is not None:
                    raise RuntimeError(f"{self.label} 啟動失敗(結束碼 {self.proc.returncode}):{last}")
                # 輸出已結束但行程還在:稍等再查,避免空轉吃光 CPU
                time.sleep(0.2)
                continue
            line = line.strip()
            if line:
                last = line[-200:]
            m = re.search(r"Ready at (http://127\.0\.0\.1:\d+)", line)
            if m:
                self.url = m.group(1)
                threading.Thread(target=self._drain, daemon=True).start()
                return
            if re.search(r"%|fetch|download", line, re.I):
                self.notify(f"{self.label}:" + last[-80:])
        raise RuntimeError(f"{self.label} 啟動逾時")

    def _drain(self):
        # 持續讀掉輸出,避免管線塞滿卡住 speech.exe
        try:
            for _ in self.proc.stdout: pass
        except Exception:
            pass

    def _post(self, audio, hot, mode=""):
        bd = "----lc" + uuid.uuid4().hex
        parts = []
        def field(k, v):
            parts.append(f'--{bd}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode())
        field("language", "ja")
        field("response_format", "json")
        if self.modes and mode == "intended":
            field("transcript_mode", "intended")      # Haas-ja-v1.5:去除贅詞(えーと、あの)與講錯重說
        for w in hot[:50]:
            field("keywords[]", w.replace("\n", " "))
        parts.append(f'--{bd}\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\n'
                     f'Content-Type: audio/wav\r\n\r\n'.encode() + wav_bytes(audio) + b"\r\n")
        parts.append(f"--{bd}--\r\n".encode())
        req = urllib.request.Request(self.url + "/v1/audio/transcriptions", data=b"".join(parts),
                                     headers={"Content-Type": "multipart/form-data; boundary=" + bd})
        with urllib.request.urlopen(req, timeout=15) as r:
            return json.loads(r.read().decode("utf-8")).get("text", "")

    def transcribe(self, audio, hot, mode=""):
        try:
            return self._post(audio, hot, mode)
        except Exception as e:
            log(f"{self.label} 辨識失敗({e}),重新啟動後再試一次")
            self.close()
            self.start(wait=90)
            return self._post(audio, hot, mode)

    def close(self):
        if self.proc and self.proc.poll() is None:
            self.proc.kill()
        self.proc = None


# ---------- 模型管理(全部推論都在單一執行緒,多個連線自然排隊) ----------
EXEC = ThreadPoolExecutor(max_workers=1)
MODEL = {"name": None, "obj": None, "device": None, "ct": None, "kind": "whisper", "id": None}


def pick_device(ct_override=None):
    # 擴充功能設定的運算精度優先於 server_config.json
    dev, ct = CFG["device"], (ct_override if ct_override and ct_override != "auto" else CFG["compute_type"])
    if dev == "auto":
        dev = "cuda" if CUDA_N > 0 else "cpu"
    if ct == "auto":
        ct = "float16" if dev == "cuda" else "int8"
    if dev == "cpu" and ct in ("float16", "int8_float16"):
        ct = "int8"   # CPU 不支援 float16 運算
    return dev, ct


def ensure_model(name, repo=""):
    target = os.path.join(MODEL_DIR, name)
    flag = os.path.join(target, ".complete")
    if os.path.exists(flag):
        return target
    log(f"首次使用 {name},下載模型中(只需一次)...")
    download_model(repo or MODEL_REPOS.get(name, name), output_dir=target)
    open(flag, "w").close()
    return target


def speech_pick(info, notify):
    """要啟動的 speech.cpp 模型:版本不夠時改用 fallback(並提示更新),都不行就回報錯誤"""
    if not haas_binary():
        raise RuntimeError("找不到 speech.cpp,請執行 server\\安裝服務啟動器.bat 並選擇安裝 Haas-JA")
    v = speech_version()
    mid = info.get("id") or HAAS_MODEL
    need = info.get("min") or SPEECH_MIN.get(mid, "0")
    if ver_ge(v, need):
        return mid, bool(info.get("modes"))
    fb = info.get("fallback")
    tip = f"speech.cpp {v} 太舊,{mid} 需要 {need} 以上:請到設定頁「辨識」按「更新 speech.cpp」"
    if fb and ver_ge(v, SPEECH_MIN.get(fb, "0")):
        log(tip + f";暫用 {fb}")
        notify(tip + f";暫用 {fb}")
        return fb, False
    raise RuntimeError(tip)


def load_model(name, notify, ct_override=None, info=None):
    # 在推論執行緒中呼叫
    info = model_info(name, info)
    dev, ct = pick_device(ct_override)
    speech = info["kind"] == "speech"
    mid = None
    if speech:
        ct = "q8_0"
        mid, modes = speech_pick(info, notify)
    cohere = info["kind"] == "cohere" and asr_ext and name in asr_ext.COHERE
    if cohere:
        ct = "q8_0"
    if MODEL["name"] == name and MODEL["obj"] is not None and MODEL["ct"] == ct and MODEL["id"] == mid:
        return
    old = MODEL["obj"]
    MODEL["obj"] = None
    if isinstance(old, HaasBackend) or (asr_ext and isinstance(old, asr_ext.CohereBackend)):
        old.close()
    if cohere:
        notify(f"啟動 {name} 辨識引擎...")
        cb = asr_ext.CohereBackend(name, notify, dev, infer_threads(dev), CFG.get("low_priority", True))
        MODEL.update(name=name, obj=cb, device="gpu" if dev == "cuda" else dev, ct=ct, kind="ext", id=None)
        log(f"模型就緒: {name} / {cb.url}")
        return
    if info["kind"] == "cohere" and not cohere:
        raise RuntimeError(f"{name} 需要先安裝 Cohere Transcribe 2(執行 server\\安裝服務啟動器.bat)")
    if speech:
        label = "Haas-JA" if mid.startswith("haas-ja") else mid
        notify(f"啟動 {label} 辨識引擎({mid},首次會下載模型{info.get('size') or '數百 MB'})...")
        hb = HaasBackend(notify, dev, mid, modes, label)
        MODEL.update(name=name, obj=hb, device="gpu" if dev == "cuda" else dev, ct=ct, kind="haas", id=mid)
        log(f"模型就緒: {name} / {mid} / {hb.url}")
        return
    path = ensure_model(name, info.get("repo") or "")
    notify(f"載入模型 {name} 到 {dev.upper()} ({ct})...")
    try:
        m = WhisperModel(path, device=dev, compute_type=ct, cpu_threads=infer_threads(dev))
        if dev != "cpu":
            g, _ = m.transcribe(np.zeros(SR, dtype=np.float32), language="en", beam_size=1,
                                vad_filter=False, without_timestamps=True)
            for _ in g: pass
    except Exception as e:
        if dev == "cpu":
            raise
        log(f"GPU 載入失敗({e}),改用 CPU int8")
        dev, ct = "cpu", "int8"
        m = WhisperModel(path, device=dev, compute_type=ct, cpu_threads=infer_threads(dev))
    MODEL.update(name=name, obj=m, device=dev, ct=ct, kind="whisper", id=None)
    log(f"模型就緒: {name} / {dev} / {ct}")


def vad_segments(audio, silence_ms, threshold):
    # 回傳 [(start, end), ...](樣本數)
    if get_speech_timestamps is None:
        return [(0, len(audio))] if np.abs(audio).mean() > 0.003 else []
    opts = VadOptions(threshold=threshold, min_silence_duration_ms=max(100, silence_ms // 2),
                      speech_pad_ms=0, min_speech_duration_ms=200)
    try:
        ts = get_speech_timestamps(audio, opts)
    except TypeError:
        ts = get_speech_timestamps(audio, vad_options=opts)
    return [(t["start"], t["end"]) for t in ts]


# ---------- 辨識幻覺過濾(與 FWhisperGUI 相同的規則) ----------
# 以「這段時間內人說不說得出來」判斷,門檻都由語速推算:
#   全形字(中日韓)算 1、半形字算 0.5;一般說話約每秒 7~10 字,很快的約 14 字
MAX_RATE = 20.0       # 每秒超過這個字數,不可能是真的說話
LOOP_RATE = 10.0      # 重複的內容用較低的標準:一直重複還說得比這快,就是解碼迴圈
RATE_SLACK = 1.5      # 時間戳可能偏短,計算時多給幾秒
SIGNOFF_RATE = 14.0   # 說完一句片尾問候最快的語速
# 字幕檔的製作者標示,正常說話不會出現
CREDIT_MARKS = ("字幕由", "字幕志願者", "中文字幕", "請不吝點贊訂閱", "Amara.org", "MING PAO")
# 片尾問候:安靜片段常被腦補成這些;整句都是才算
SIGNOFF = re.compile(
    r"(最後まで)?ご(視聴|清聴|覧)(いただき|頂き)?(まして)?(誠に|本当に)?(ありがとう|有難う)ござい(ます|ました)"
    r"|(チャンネル|高評価|と|の|も|を|ご)*登録(と|も|を|の|高評価|ぜひ|どうぞ)*(よろしく)?お(願い|ねがい)(いた)?します"
    r"|thank(s|you)(somuch|all)?for(watching|viewing)|please(likeand)?subscribe"
    r"|(謝謝|感謝)(大家|各位|您)?的?(觀看|收看|收聽)", re.I)
# 只有一個平假名時,這些可能是真的應聲或語氣,保留
LONE_KANA_OK = set("あいうえおんねなよわふへは")


def speech_units(s):
    return sum(1.0 if unicodedata.east_asian_width(c) in "WF" else 0.5 for c in s)


def repeat_run(s):
    """找最長的連續重複區段,回傳 (區段文字, 一次重複的長度);至少重複 5 次才算,沒有回傳 ("", 0)"""
    best = ("", 0)
    for p in range(1, len(s) // 5 + 1):
        start = 0
        for i in range(p, len(s) + 1):
            if i < len(s) and s[i] == s[i - p]: continue
            if i - start >= p * 5 and i - start > len(best[0]): best = (s[start:i], p)
            start = i - p + 1
    return best


def garbage_reason(text, audio_sec=None, speech_sec=None):
    """是辨識幻覺時回傳原因,否則 None。audio_sec = 這段的長度;speech_sec = VAD 判定的實際語音秒數(None = 不確定)"""
    t = text.strip()
    core = "".join(c for c in t if c.isalnum() or c == "ー")
    if not core.strip("ー"): return "只有標點"
    if any(m in t for m in CREDIT_MARKS): return "字幕組浮水印"
    if len(core) == 1 and "ぁ" <= core <= "ん" and core not in LONE_KANA_OK: return "單獨一個助詞"
    # 不知道實際語音秒數時(暫定字幕、VAD 判斷沒有人聲的段落)也丟掉
    if SIGNOFF.fullmatch(core) and (speech_sec is None or speech_sec < speech_units(core) / SIGNOFF_RATE):
        return "片尾幻覺"
    run, period = repeat_run(core)
    if period == 1 and len(run) >= 15 and len(run) >= len(core) * 0.8: return "一直重複同一個字"
    if audio_sec:
        if run and speech_units(run) > LOOP_RATE * (audio_sec + RATE_SLACK): return "解碼迴圈(同一片段重複)"
        if speech_units(core) > MAX_RATE * (audio_sec + RATE_SLACK): return "字數遠超過這段時間說得出的量"
    # 連續相同的符號只算一個(「えー……」「すごい！！！」是正常字幕)
    marks = sum(1 for a, b in zip(t, " " + t) if a != b and not a.isspace() and not a.isalnum() and a != "ー")
    if marks > len(core) * 2: return "大部分是符號"
    return None


def is_garbage(text, audio_sec=None, speech_sec=None):
    return garbage_reason(text, audio_sec, speech_sec) is not None


class Leveler:
    """辨識用自動增益(只影響辨識,不影響使用者聽到的聲音)。
    依最近 20 秒「有聲音的片段」估計說話音量,把偏小的聲音放大到固定水準:
    主播講話忽大忽小、ASMR 氣音、背景音樂蓋過人聲時,語音偵測與辨識都比較抓得到。"""
    FRAME = 800            # 50 ms
    FLOOR = 0.0008         # 約 -62 dBFS 以下當作無聲,不拿來估計音量(避免把底噪放大)
    TARGET = 0.15          # 說話音量放大到約 -16 dBFS
    MAX_GAIN = 16.0        # 最多放大 24 dB
    QUIET = 0.01           # 說話音量低於約 -40 dBFS 視為「很小聲」(氣音、ASMR)

    def __init__(self):
        self.hist = collections.deque(maxlen=400)    # 20 秒的每格音量
        self.rest = np.zeros(0, dtype=np.float32)
        self.gain = 1.0
        self.level = 0.0

    def feed(self, a):
        x = np.concatenate([self.rest, a]) if len(self.rest) else a
        n = len(x) // self.FRAME
        if n:
            f = x[:n * self.FRAME].reshape(n, self.FRAME)
            self.hist.extend(np.sqrt((f * f).mean(axis=1)).tolist())
        self.rest = x[n * self.FRAME:]

    def update(self):
        act = [v for v in self.hist if v > self.FLOOR]
        # 有聲音的時間不到 3 秒:先不調整(實測一開始資料太少時會一下衝到 15 倍,連雜音一起放大)
        if len(act) < 60:
            return self.gain
        self.level = float(np.percentile(act, 90))
        want = min(self.MAX_GAIN, max(1.0, self.TARGET / max(self.level, 1e-6)))
        if want > self.gain:
            self.gain = min(want, self.gain * 1.25)   # 往上每 0.25 秒最多 +25%(1 倍到 16 倍約 3 秒)
        else:
            self.gain = 0.5 * self.gain + 0.5 * want  # 往下較快(突然變大聲時避免爆掉)
        return self.gain

    def apply(self, x):
        if self.gain <= 1.01:
            return x
        return np.clip(x * self.gain, -1.0, 1.0)

    @property
    def quiet(self):
        return 0 < self.level < self.QUIET


def sound_ratio(audio, level=0.0):
    """「夠大聲」的格子比例(原始音量)。level = 最近的說話音量;只算距離說話音量 10 dB 以內的聲音:
    歌聲跟說話差不多大聲會算進來,比人聲小很多的背景音樂、ASMR 音效不算(實測雜談 / ASMR 不加這條會一直觸發)"""
    n = len(audio) // Leveler.FRAME
    if not n:
        return 0.0
    f = audio[:n * Leveler.FRAME].reshape(n, Leveler.FRAME)
    thr = max(0.003, level * 0.3)
    return float((np.sqrt((f * f).mean(axis=1)) > thr).mean())


class LocalAgreement:
    """連續兩次暫定辨識結果的共同開頭視為「已確定」,避免暫定字幕一直跳動"""

    def __init__(self):
        self.prev = ""
        self.confirmed = ""

    def update(self, hyp):
        common = os.path.commonprefix([self.prev, hyp])
        if not hyp.startswith(self.confirmed):
            self.confirmed = os.path.commonprefix([self.confirmed, hyp])
        if len(common) > len(self.confirmed):
            self.confirmed = common
        self.prev = hyp
        return self.confirmed

    def reset(self):
        self.prev = self.confirmed = ""


def rms(a):
    return float(np.sqrt((a * a).mean())) if len(a) else 0.0


def maybe_separate(audio, sess, music):
    """人聲分離:off 關閉 / on 每句都分離 / auto 偵測到背景音樂時才分離
    auto:唱歌 / 背景音樂段落那一句一定分離;其他時候每 30 秒試分離一句,伴奏能量佔 35% 以上就進入「音樂模式」60 秒(期間每句都分離)"""
    mode = getattr(sess, "sep", "off")   # 辨識比較測試的假連線沒有這個設定
    if mode == "off" or vocal_sep is None:
        return audio, False
    now = time.time()
    in_music = now < sess.sep_until
    probe = mode == "auto" and not music and not in_music
    if probe and now - sess.sep_probe < 30:
        return audio, False
    s = vocal_sep.get(log)
    if s is None:
        if not sess.sep_warned:
            sess.sep_warned = True
            sess.notify_error(f"人聲分離無法使用:{vocal_sep.error()};先用原本的聲音辨識")
        return audio, False
    if probe:
        sess.sep_probe = now
    voc = s.separate(audio)
    SEP_COUNT["n"] += 1
    SEP_COUNT["last"] = time.time()
    m = rms(audio)
    acc = 1 - (rms(voc) / m) ** 2 if m > 1e-6 else 0.0   # 伴奏(背景音樂)佔的能量比例
    if mode == "auto":
        if acc >= 0.35:     # 唱歌 / 背景音樂段落也要真的有伴奏才進入(v1.12.0;以前伴奏 0~5% 也會接著 60 秒每句都分離)
            if not in_music: log(f"人聲分離:偵測到背景音樂(伴奏約 {acc * 100:.0f}%),接下來 60 秒每句都分離")
            sess.sep_until = now + 60
            sess.sep_low = 0
        elif in_music:
            sess.sep_low = sess.sep_low + 1 if acc < 0.15 else 0
            if sess.sep_low >= 3:   # 連續 3 句幾乎沒有伴奏:提早結束音樂模式
                sess.sep_until = 0
                log("人聲分離:背景音樂已停止")
        if probe and acc < 0.35:
            return audio, False      # 試分離但沒有明顯背景音樂:用原本的聲音辨識
    return voc, True


def transcribe(audio, sess, final, music=False):
    if final:
        audio, sess.last_sep = maybe_separate(audio, sess, music)
        sess.last_audio = audio
    m = MODEL["obj"]
    rules, hot = sess.dict.get()
    if MODEL["kind"] == "haas":
        text = m.transcribe(audio, hot if sess.haas_keywords else [], getattr(sess, "haas_mode", ""))
        if rules: text = apply_dict(text, rules)
        return text.strip(), "ja"
    if MODEL["kind"] == "ext":
        # Cohere Transcribe 2:熱詞(GGUF 版支援)、中文轉繁體、修正字典照常套用
        text, lang = m.transcribe(audio, sess.language, hot)
        conv = CC.get(lang) if CFG.get("trad") else None
        if conv: text = conv.convert(text)
        if rules: text = apply_dict(text, rules)
        return text.strip(), lang
    lang = sess.language
    prompt = None
    if sess.context and final and sess.prev_text:
        prompt = sess.prev_text[-120:]
    elif CFG.get("trad") and lang in ("zh", "yue"):
        prompt = "以下是繁體中文的句子。"
    kw = dict(language=lang, task="transcribe", beam_size=CFG["beam_size"] if final else 1,
              vad_filter=False, condition_on_previous_text=False, without_timestamps=True,
              initial_prompt=prompt, temperature=[0.0, 0.2, 0.4] if final else 0.0)
    if hot:
        kw["hotwords"] = " ".join(hot)
    while True:
        try:
            gen, info = m.transcribe(audio, **kw)
            segs = list(gen)
            break
        except TypeError as e:
            bad = [k for k in ("hotwords",) if k in kw and k in str(e)]
            if not bad: raise
            kw.pop(bad[0])
    out = []
    for s in segs:
        if final and getattr(s, "no_speech_prob", 0) > 0.6 and getattr(s, "avg_logprob", 0) < -1.0:
            continue
        # 唱歌 / 背景音樂段落:沒有 VAD 把關,更嚴格地丟掉「可能沒有人聲」的片段
        if music and (getattr(s, "no_speech_prob", 0) > 0.45 or getattr(s, "avg_logprob", 0) < -1.2):
            continue
        out.append(s.text.strip())
    text = "".join(out) if (info.language in ("ja", "zh", "yue", "ko", "th")) else " ".join(out)
    conv = CC.get(info.language) if CFG.get("trad") else None
    if conv: text = conv.convert(text)
    if rules: text = apply_dict(text, rules)
    return text.strip(), info.language


# ---------- 卡住保護 ----------
SESSIONS = set()


def fatal(reason):
    # 推論或事件迴圈卡死時:記錄各執行緒位置,通知擴充功能後結束行程,由擴充功能自動重新啟動
    log(f"服務卡住,自動結束以便重新啟動:{reason}")
    try:
        faulthandler.dump_traceback(file=sys.stdout, all_threads=True)
        sys.stdout.flush()
    except Exception:
        pass
    try:
        if isinstance(MODEL["obj"], HaasBackend) or (asr_ext and isinstance(MODEL["obj"], asr_ext.CohereBackend)):
            MODEL["obj"].close()
    except Exception:
        pass
    os._exit(3)


async def infer(sess, fn, *args, audio_sec=0.0):
    # 單次推論逾時:一般 30 秒,長音訊或 CPU 模式放寬為音訊長度 4 倍;沒人說話時不會呼叫,不受影響
    loop = asyncio.get_running_loop()
    limit = max(30.0, audio_sec * 4)
    fut = loop.run_in_executor(EXEC, fn, *args)
    try:
        return await asyncio.wait_for(asyncio.shield(fut), limit)
    except asyncio.TimeoutError:
        pass
    if MODEL["kind"] in ("haas", "ext") and MODEL["obj"] is not None:
        # Haas / Cohere:結束外部辨識服務讓卡住的請求失敗,它會自動重啟並重試一次
        log(f"{MODEL['name']} 辨識超過 {limit:.0f} 秒,結束外部辨識服務後重試")
        MODEL["obj"].close()
        try:
            return await asyncio.wait_for(asyncio.shield(fut), 120)
        except asyncio.TimeoutError:
            pass
    for s in list(SESSIONS):
        await send(s.ws, type="error", fatal=True, msg="辨識卡住,字幕服務自動重新啟動中…")
    await asyncio.sleep(0.3)
    fatal(f"單次辨識超過 {limit:.0f} 秒沒有結果")


def loop_watchdog(loop):
    # 事件迴圈 20 秒沒有回應(連線、交握都會卡住)時自動結束
    beat = {"t": time.time()}

    def tick():
        beat["t"] = time.time()
        loop.call_later(1, tick)
    loop.call_soon_threadsafe(tick)

    def watch():
        while True:
            time.sleep(2)
            lag = time.time() - beat["t"]
            if lag > 20:
                fatal(f"事件迴圈 {lag:.0f} 秒沒有回應")
    threading.Thread(target=watch, daemon=True).start()


# ---------- 精準優先(v2.4.0):等句子講完再送出 ----------
# 說話常在句子中間停頓(「今日は…えっと…ゲームを」),停頓就切開的話,每一段都太短,辨識、校正、翻譯都容易錯。
# 停頓時先看文字像不像講完了;不像就多等一下,等到下一段就連同前面的聲音整句重新辨識。
#   多等的時間由停頓的長度算(秒),參考實際直播的停頓:沒講完的句子,下一段約六成在 1.5 秒內、八成在 2.5 秒內接上
W_DONE, W_NOUN, W_CLAUSE, W_OPEN = 0.0, 0.5, 1.2, 2.0
_TAIL = re.compile(r"[\s、。，,.!！?？…・「」『』()（）♪ー〜~]+$")
# 開頭話、還在想的時候說的話:後面一定還有
_FILLER = re.compile(r"(^|[、。，,.!！?？\s])(あの+|えっ?と|ええ?と|えと|その|この|こう|なんか|なんていうか|まあ?|で|んで|じゃあ?|だから|なので|でも|けど|そして|それで|それから|あと|ただ|しかも|例えば|たとえば|っていうか|ていうか)$")
_OPEN = re.compile(r"(を|へ|には|では|とは|にも|でも|って|とか|という|っていう|みたいな|ような|も(?<!かも)(?<!ども)(?<!うも)|[はとに])$")
_GREET = re.compile(r"(こんにちは|こんばんは|[はハ]{2,}|あはは?|ちょっと|こと|ありがと|本当に|ほんとに|マジに)$")
_CLAUSE = re.compile(r"(けど|けれど|けども|けれども|から|ので|のに|たら|だら|れば|なら|ながら|たり|だり|つつ|まで|より|こと|とき|時|ため|ちょっと|本当に|ほんとに|[すたいるうくむぬぐつぶ]し|て|[んい]で)$")
_NO_END = re.compile(r"[たるいうなんくすつぬむぐぶ]の$")       # 「どうしたの」「そうなの」:講完了
_GA_END = re.compile(r"(です|ます|でした|ました|[ただいるうくすつぬむぐぶ])が$")   # 「〜ですが」
# 確定是句尾的說法:在很短的換氣處切開時才用(「難しい」「買った」後面可能還接名詞,不算)
_FIRM = re.compile(r"(です|ます|でした|ました|ません|ましょう|でしょう|ください|下さい|だろう|じゃん|んだ|(?<![んいっ])だ)(よ|ね|か|な|わ|ねえ|よね|よな|けどね)?$|[たるいうくぐすつぬぶむだの](よ|よね|よな|かな|わ|ぞ|もん|んだ|っけ)$|(ありがとう|ございます|だよね|だよな|かな|かも)$")
_NOUN = re.compile(r"[一-龯々ァ-ヶ0-9０-９A-Za-z]$")


def more_wait(text, lang):
    """文字停在這裡時,還要多等幾秒才算講完;0 = 看起來已經講完"""
    raw = (text or "").strip()
    if not raw or raw[-1] in "?？!！": return W_DONE
    t = _TAIL.sub("", raw)
    if not t: return W_DONE
    if lang == "ja" or re.search(r"[ぁ-んァ-ヶ]", t):
        # 辨識模型幾乎每一段都會自己加「。」,不能當成講完的依據,只看文字
        if _FILLER.search(t): return W_OPEN
        # 「〜からね」「〜てさ」「〜はね」:語氣詞前面還是沒講完的樣子(「いいよね」「そうだね」不算)
        s = re.sub(r"(?<=[はがをにでともてしらどの])[ねさ][ーぇえぁあ]*$", "", t) if not re.search(r"(かも|です|だ)[ねさ]$", t) else t
        cut = s != t
        if _GREET.search(s) and not _CLAUSE.search(s): return W_DONE
        if _GA_END.search(s) or (_CLAUSE.search(s) and not re.search(r"(では|には)$", s)): return W_CLAUSE
        if s.endswith("の"): return W_DONE if _NO_END.search(s) and not cut else W_OPEN
        if _OPEN.search(s) or s[-1] in "がで": return W_OPEN
        # 「今日さ」「昨日ね」:後面還有;「ハハハ」「ランラン」這種重複的聲音已經結束
        if re.search(r"[一-龯々ァ-ヶ][ねさ]$", s): return W_CLAUSE
        if re.search(r"(.{1,3})\1$|[wｗ]$", s): return W_DONE
        return W_NOUN if _NOUN.search(s) else W_DONE
    if raw[-1] in "，、,;:": return W_OPEN
    if lang in ("zh", "yue") or re.search(r"[一-龯]$", t):
        return W_OPEN if re.search(r"(的|和|跟|但|但是|是|在|就|因為|因为|所以|然後|然后|如果|那個|那个)$", t) else W_DONE
    if lang == "ko": return W_CLAUSE if re.search(r"(고|서|는데|지만|면|은|는|이|가|을|를)$", t) else W_DONE
    return W_OPEN if re.search(r"\b(and|but|or|so|because|the|a|an|to|of|in|on|with|that|if|when|for|my|your|is|are|uh|um)$", t, re.I) else W_DONE


async def heard_at(sess, buf, base, s0, end, pad):
    """說到 end(buf 的位置)為止的文字,用來判斷講完了沒;剛好有涵蓋到那裡的暫定辨識就直接用"""
    h = sess.heard
    if h and h[0] == base + s0 and h[1] >= base + end + pad // 2 and h[2] <= base + end: return h[3]
    a = buf[max(0, s0 - pad):min(len(buf), end + pad)]
    try: return (await infer(sess, transcribe, a, sess, False, audio_sec=len(a) / SR))[0]
    except Exception: return ""


async def find_cut(sess, buf, base, segs, pad, sil, maxn, thr):
    """精準優先:決定現在要不要送出,回傳 (切在 buf 的哪裡, 人聲片段);還要等時位置是 None"""
    n, s0, e_last = len(buf), segs[0][0], segs[-1][1]
    extra, tail = sess.extra, n - e_last
    same = int(0.2 * SR)     # 每次重新偵測,結尾位置會差一點點
    if tail >= sil:
        p = sess.pauses[-1] if sess.pauses else None
        if not p or abs(p[0] - base - e_last) > same:
            text = await heard_at(sess, buf, base, s0, e_last, pad)
            p = [base + e_last, min(more_wait(text, sess.language), extra), len(re.sub(r"[\W_]+", "", text))]
            sess.pauses.append(p)
        if tail >= sil + p[1] * SR: return e_last, segs
    # 從「原本會送出的時間」算起,最多多等 extra 秒;只有幾個字的開頭話(「で、」「えっと」)跟後面算同一句
    first = next((p for p in sess.pauses if p[2] > 6), None)
    if first and n - (first[0] - base) - sil >= extra * SR:
        w = min(p[1] for p in sess.pauses)
        return [p for p in sess.pauses if p[1] == w][-1][0] - base, segs      # 最像講完的停頓;一樣的話取最後一個
    span = n - s0
    if span >= maxn * 0.8:
        # 一直講沒有停:在短暫的換氣處(0.2 秒以上)找確定講完的地方,不要黏成一大段;
        # 超過上限後再等 extra 秒還是找不到,就切在最像的那個
        best = None
        fine = [x for x in await infer(sess, vad_segments, buf, 400, thr) if x[1] > s0]
        for (_, e), (s, _) in list(zip(fine, fine[1:]))[-8:]:
            if e - s0 < 2 * SR: continue
            k = next((g for g in sess.gaps if abs(g[0] - base - e) <= same), None)
            if not k:
                text = await heard_at(sess, buf, base, s0, e, min(pad, (s - e) // 2))
                w = more_wait(text, sess.language)
                if w == W_DONE and re.search(r"[ぁ-んァ-ヶ]", text) and not _FIRM.search(_TAIL.sub("", text)): w = W_NOUN
                k = [base + e, w]
                sess.gaps.append(k)
            if best is None or k[1] <= best[1]: best = (e, k[1])
        if best and best[1] == W_DONE: return best[0], fine
        if span >= maxn + extra * SR: return (best[0], fine) if best else (n, segs)
    return None, segs


# ---------- 連線工作階段 ----------
class Session:
    def __init__(self, ws, opt):
        self.ws = ws
        self.language = opt.get("language") or None
        if self.language == "auto": self.language = None
        self.model = opt.get("model") or CFG["model"]
        self.compute_type = opt.get("compute_type") or "auto"
        self.partial = bool(opt.get("partial", True))
        self.context = bool(opt.get("context", False))
        self.silence_ms = int(opt.get("silence_ms", 600))
        self.max_sec = float(opt.get("max_sec", 12))
        self.threshold = float(opt.get("vad_threshold", 0.5))
        self.dict_name = opt.get("dict") or ""
        self.dict = DictStack(self.dict_name, opt.get("chan_dicts") or [])
        self.buf = np.zeros(0, dtype=np.float32)
        self.base = 0          # buf[0] 對應的串流樣本位置
        self.total = 0
        self.seq = 0
        self.prev_text = ""
        self.gver = -1          # 已送給擴充功能的術語版本
        self.last_partial = 0.0
        # 精準優先(v2.4.0):最多多等幾秒(0 = 關閉);pauses = 這一句裡已經過去的停頓 [位置, 還要等幾秒, 字數],gaps = 換氣處 [位置, 還要等幾秒]
        self.extra = self.extra_of(opt.get("precise"))
        self.pauses, self.gaps = [], []
        self.start = None       # 這一句的開頭位置
        self.heard = None       # 最近一次暫定辨識 (開頭, 結尾, 最後說話的位置, 文字)
        self.floor = 0         # 上一段送辨識的結尾:下一段不從這之前開始,切開處的字才不會重複(v2.2.0)
        self.la = LocalAgreement()
        self.haas_keywords = bool(opt.get("haas_keywords", True))
        self.haas_mode = opt.get("haas_mode") or ""            # verbatim 逐字 / intended 去除贅詞(Haas-ja-v1.5)
        self.model_info = opt.get("model_info") if isinstance(opt.get("model_info"), dict) else None
        # 自動適應:辨識用自動增益、唱歌 / 背景音樂時 VAD 判不到人聲也定期送辨識
        self.agc = bool(opt.get("agc", True))
        self.music = bool(opt.get("music", True))
        self.lev = Leveler()
        self.music_last = ""
        self.slow = 0           # 連續辨識過慢的次數
        self.fails = 0          # 連續轉錄失敗的次數(v1.17.1:偶爾失敗只寫記錄,連續失敗才提示)
        self.closed = False
        # 人聲分離(v1.19.0)
        self.sep = opt.get("sep") if opt.get("sep") in ("off", "auto", "on") else "off"
        self.sep_until = 0.0     # auto:音樂模式到這個時間
        self.sep_probe = 0.0     # auto:上次試分離的時間
        self.sep_low = 0
        self.sep_warned = False
        self.last_sep = False
        self.last_audio = None
        self.uid = uuid.uuid4().hex[:8]
        self.loop = asyncio.get_running_loop()

    @staticmethod
    def extra_of(v):
        try: return max(0.0, min(10.0, float(v or 0)))
        except (TypeError, ValueError): return 0.0

    def notify_error(self, msg):
        # 推論執行緒裡也能送錯誤訊息
        log(msg)
        asyncio.run_coroutine_threadsafe(send(self.ws, type="error", msg=msg), self.loop)

    def keep_clip(self, seq):
        # 記住這句的聲音(人聲分離後的),給聽音重新辨識用
        if self.last_audio is None:
            return None
        key = f"{self.uid}:{seq}"
        CLIPS[key] = (np.clip(self.last_audio, -1, 1) * 32767).astype(np.int16)
        while len(CLIPS) > CLIPS_MAX:
            CLIPS.popitem(last=False)
        self.last_audio = None
        return key


async def send(ws, **k):
    try:
        await ws.send(json.dumps(k, ensure_ascii=False))
    except Exception:
        pass


FAIL_NOTIFY = 3   # 連續失敗幾句才在選單提示


def engine_label():
    # 錯誤訊息裡說明是哪個辨識程式
    name = MODEL.get("name") or "?"
    if MODEL.get("kind") == "haas":
        return f"Haas-JA 辨識程式(speech.exe)"
    if MODEL.get("kind") == "ext":
        return f"{name} 辨識程式(crispasr.exe)"
    return f"{name} 模型"


async def transcribe_failed(sess, e):
    """一句轉錄失敗:寫進記錄並丟掉這句;連續失敗 FAIL_NOTIFY 句才通知擴充功能(之後每 FAIL_NOTIFY 句提醒一次)"""
    sess.fails += 1
    log(f"轉錄失敗({sess.fails}){engine_label()}: {e}")
    if sess.fails % FAIL_NOTIFY == 0:
        await send(sess.ws, type="error",
                   msg=f"{engine_label()}連續 {sess.fails} 句辨識失敗:{e}。"
                       f"常見原因:顯示卡記憶體不足、驅動過舊、防毒軟體攔截;詳細請看 server.log(設定頁「開啟記錄」)")


def trim(sess, snap_base, pos):
    # 丟棄快照座標 pos 之前的音訊;快照後緩衝可能已被上限裁切,需換算成目前座標
    drop = pos - (sess.base - snap_base)
    if drop > 0:
        drop = min(drop, len(sess.buf))
        sess.buf = sess.buf[drop:]; sess.base += drop


async def push_glossary(sess):
    if sess.dict.ver != sess.gver:
        sess.gver = sess.dict.ver
        await send(sess.ws, type="glossary", **sess.dict.glossary())


async def processor(sess):
    loop = asyncio.get_running_loop()
    pad = int(0.2 * SR)
    sil = int(sess.silence_ms / 1000 * SR)
    maxn = int(sess.max_sec * SR)
    last_len = 0
    while not sess.closed:
        await asyncio.sleep(0.25)
        n = len(sess.buf)
        if n - last_len < int(0.25 * SR):
            continue
        last_len = n
        base = sess.base
        raw = sess.buf.copy()
        # 自動增益:VAD 與辨識都用放大後的聲音;很小聲(氣音、ASMR)時再放寬 VAD 門檻
        sess.lev.update()     # 說話音量估計也給「唱歌 / 背景音樂」判斷用,關掉自動增益時同樣要算
        if sess.agc:
            buf = sess.lev.apply(raw)
            thr = max(0.25, sess.threshold - 0.15) if sess.lev.quiet else sess.threshold
        else:
            buf, thr = raw, sess.threshold
        try:
            segs = await infer(sess, vad_segments, buf, sess.silence_ms, thr)
        except Exception as e:
            await send(sess.ws, type="error", msg=f"VAD 失敗: {e}")
            continue
        # 正在等後半句:音量調整後,前半句可能變成偵測不到,位置要照原本的,不然前面會被丟掉
        if sess.pauses and (not segs or segs[0][0] > sess.start - base + int(0.2 * SR)):
            e0 = sess.pauses[-1][0] - base
            segs = [(max(0, sess.start - base), e0)] + [x for x in segs if x[0] >= e0]
        if not segs:
            # 唱歌 / 背景音樂很大聲時 VAD 常判斷不到人聲:持續有聲音就先累積,滿一段直接送辨識
            if sess.music and sound_ratio(raw[-int(2 * SR):], sess.lev.level) >= 0.6:
                if n >= min(maxn, int(8 * SR)):
                    if sound_ratio(raw, sess.lev.level) >= 0.6:
                        await music_chunk(sess, buf, base, n)
                    else:
                        trim(sess, base, n - int(2 * SR))   # 前面大多安靜:只留最後 2 秒繼續累積
                    last_len = len(sess.buf)
                continue
            # 音樂剛停:前面累積的那段(2 秒以上、大多有聲音)也送辨識,避免最後幾秒歌詞被丟掉
            if sess.music and n >= int(2.5 * SR) and sound_ratio(raw[:-int(SR)], sess.lev.level) >= 0.6:
                await music_chunk(sess, buf, base, n)
                last_len = len(sess.buf)
                continue
            # 沒有語音:只保留最後 0.5 秒,避免切到句首
            keep = int(0.5 * SR)
            if n > keep:
                trim(sess, base, n - keep); last_len = len(sess.buf)
            continue
        s0, e_last = segs[0][0], segs[-1][1]
        tail = n - e_last
        span = n - s0
        cut = None
        if sess.extra:
            if not sess.pauses: sess.start = base + s0
            cut, segs = await find_cut(sess, buf, base, segs, pad, sil, maxn, thr)
        elif tail >= sil:
            cut = e_last
        elif span >= maxn:
            # 句子過長:在最後一個停頓切開;沒有停頓就直接整段送出
            cut = segs[-2][1] if len(segs) >= 2 and segs[-2][1] - s0 > 2 * SR else n
        if cut is not None:
            a = max(0, s0 - pad, min(s0, sess.floor - base))
            # 說話中被切開:後面還有話,兩段之間的停頓各分一半(以前各多留 0.2 秒,停頓短時會重複幾個字)
            rest = next((s for s, _ in segs if s >= cut), None)
            b = min(n, cut + pad) if rest is None else min(cut + pad, (cut + rest) // 2)
            sess.floor = base + b
            chunk = buf[a:b]
            speech_sec = sum(min(e, cut) - st for st, e in segs if st < cut) / SR
            t0 = time.time()
            try:
                text, lang = await infer(sess, transcribe, chunk, sess, True, audio_sec=len(chunk) / SR)
            except Exception as e:
                await transcribe_failed(sess, e)
                text, lang = "", None
            else:
                sess.fails = 0
            await check_speed(sess, time.time() - t0, len(chunk) / SR)
            # 後半段先辨識好,跟正式字幕一起送,畫面上的後半句才不會先消失、等下一次辨識才回來(v2.2.0)
            ahead = ""
            if rest is not None and sess.partial and n - rest >= int(0.6 * SR):
                try:
                    more = buf[max(b, rest - pad):]
                    ahead, _ = await infer(sess, transcribe, more, sess, False, audio_sec=len(more) / SR)
                    if is_garbage(ahead, len(more) / SR): ahead = ""
                except Exception:
                    ahead = ""
            sess.seq += 1
            sess.la.reset()
            await push_glossary(sess)
            if text and not is_garbage(text, len(chunk) / SR, speech_sec):
                suggest_scan(sess, text)
                sess.prev_text = text
                await send(sess.ws, type="final", id=sess.seq, text=text, lang=lang,
                           start=round((base + a) / SR, 2), end=round((base + b) / SR, 2), whole=bool(sess.extra),
                           clip=sess.keep_clip(sess.seq), sep=sess.last_sep)
            else:
                await send(sess.ws, type="partial", id=sess.seq, text="")
            if ahead:
                await send(sess.ws, type="partial", id=sess.seq + 1, text=ahead, stable=sess.la.update(ahead))
            trim(sess, base, cut); last_len = len(sess.buf)
            sess.pauses = [p for p in sess.pauses if p[0] > base + cut + int(0.2 * SR)]   # 切在中間時,後面的停頓留給下一句
            sess.gaps = [g for g in sess.gaps if g[0] > base + cut + int(0.2 * SR)]
            sess.start, sess.heard = base + (rest if rest is not None else n), None
            sess.last_partial = time.time()
        elif sess.partial and (not sess.extra or tail < sil) and time.time() - sess.last_partial >= partial_interval() and span >= int(0.6 * SR):
            sess.last_partial = time.time()
            chunk = buf[max(0, s0 - pad):]
            try:
                text, _ = await infer(sess, transcribe, chunk, sess, False, audio_sec=len(chunk) / SR)
                sess.heard = (base + s0, base + n, base + e_last, text)
                if text and not is_garbage(text, len(chunk) / SR):
                    stable = sess.la.update(text)
                    await send(sess.ws, type="partial", id=sess.seq + 1, text=text, stable=stable)
            except Exception:
                pass


async def music_chunk(sess, buf, base, n):
    """VAD 判斷不到人聲、但一直有聲音的段落(唱歌、背景音樂蓋過人聲):整段送辨識,結果嚴格過濾"""
    chunk = buf[:n]
    t0 = time.time()
    try:
        text, lang = await infer(sess, transcribe, chunk, sess, True, True, audio_sec=len(chunk) / SR)
    except Exception as e:
        await transcribe_failed(sess, e)
        text, lang = "", None
    await check_speed(sess, time.time() - t0, len(chunk) / SR)
    trim(sess, base, n)
    sess.last_partial = time.time()
    # 純音樂常產生同一句幻覺:和上一段一樣就丟掉;太短(1 個字)也不採用
    core = re.sub(r"[\W_]+", "", text or "", flags=re.UNICODE)
    if not text or len(core) < 2 or core == sess.music_last or is_garbage(text, len(chunk) / SR, None):
        return
    sess.music_last = core
    suggest_scan(sess, text)
    sess.seq += 1
    sess.la.reset()
    await push_glossary(sess)
    sess.prev_text = text
    await send(sess.ws, type="final", id=sess.seq, text=text, lang=lang, music=True,
               start=round(base / SR, 2), end=round((base + n) / SR, 2),
               clip=sess.keep_clip(sess.seq), sep=sess.last_sep)


def suggest_scan(sess, text):
    try:
        rules, hot = sess.dict.get()
        SUG.scan(sess.dict_name, text, rules, hot, sess.dict.terms)
    except Exception as e:
        log(f"誤聽建議比對失敗:{e}")


def partial_interval():
    # Haas 很快,可以更頻繁更新暫定文字;LocalAgreement 需要連續的辨識結果比對
    return 0.4 if MODEL["kind"] == "haas" else 0.6


async def check_speed(sess, took, audio_sec):
    # 辨識時間接近音訊長度就會越積越多:連續 3 句過慢時關閉暫定文字並提示
    if audio_sec < 1:
        return
    sess.slow = sess.slow + 1 if took > audio_sec * 0.8 else 0
    if sess.slow == 3:
        log(f"辨識跟不上(單句 {took:.1f}s / 音訊 {audio_sec:.1f}s)")
        msg = "辨識速度跟不上直播"
        if sess.partial:
            sess.partial = False
            msg += ",已自動關閉暫定文字"
        msg += ";建議改用較小的模型或 int8_float16"
        await send(sess.ws, type="error", msg=msg)


def origin_ok(ws):
    # 只允許擴充功能連線,避免一般網頁偷連本機服務
    try:
        h = ws.request.headers if WS_NEW else ws.request_headers
        o = h.get("Origin") or ""
    except Exception:
        o = ""
    return o == "" or o.startswith("chrome-extension://") or o.startswith("moz-extension://")


CONN = {"n": 0, "idle_since": time.time()}
STOP = None   # asyncio.Event,收到 shutdown 或閒置逾時時設定


def model_op(m):
    """設定頁燈號的按鈕(v1.13.0):先載入辨識模型、單獨載入 / 卸載人聲分離。在推論執行緒中呼叫,不會跟辨識同時進行"""
    t = m.get("type")
    if t == "sep_unload":
        if vocal_sep is not None: vocal_sep.unload()
        log("人聲分離模型已卸載")
        return dict(type="model", ok=True, text="人聲分離已停止")
    if t == "sep_load":
        if vocal_sep is None:
            return dict(type="model", ok=False, error=sep_status()["reason"])
        if vocal_sep._SEP["obj"] is None: vocal_sep.unload()   # 上次失敗過也重新嘗試
        s = vocal_sep.get(log)
        return dict(type="model", ok=True, text=f"人聲分離已載入({s.device})") if s else dict(type="model", ok=False, error=vocal_sep.error())
    if any(not s.closed for s in list(SESSIONS)):
        return dict(type="model", ok=True, text=f"字幕進行中,使用 {MODEL['name']}")
    name, info = m.get("model") or CFG["model"], m.get("model_info") if isinstance(m.get("model_info"), dict) else None
    if model_info(name, info).get("ja") and m.get("language") != "ja":   # 跟開始字幕時相同:日文專用模型只用在日文
        name, info = CFG["model"] if CFG["model"] not in JA_ONLY else "large-v3-turbo", None
    try:
        load_model(name, log, m.get("compute_type") or "auto", info)
    except Exception as e:
        log(f"模型載入失敗: {e}")
        return dict(type="model", ok=False, error=f"模型載入失敗: {e}")
    return dict(type="model", ok=True, text=f"辨識模型已載入({MODEL['name']} / {MODEL['device']})")


async def handler(ws, path=None):
    if not origin_ok(ws):
        await ws.close(1008, "origin not allowed")
        return
    CONN["n"] += 1
    used = []
    try:
        await handle(ws, used)
    finally:
        CONN["n"] -= 1
        # 只來看狀態、沒有送任何指令的連線(設定頁每 6 秒查一次燈號)不算使用,不然設定頁開著就永遠不會閒置關閉(v1.12.0)
        if CONN["n"] == 0 and used:
            CONN["idle_since"] = time.time()


async def handle(ws, used):
    peer = getattr(ws, "remote_address", None)
    await send(ws, type="hello", version=SERVER_VERSION, dicts=list_dicts(), models=list_models(),
               loaded=MODEL["name"], default_model=CFG["model"], cuda=CUDA_N > 0,
               device=MODEL["device"], compute_type=MODEL["ct"], sep=sep_status(), speech=speech_version(),
               speech_id=MODEL["id"])
    sess = None
    task = None
    loop = asyncio.get_running_loop()
    try:
        async for msg in ws:
            if not used: used.append(True)
            if isinstance(msg, (bytes, bytearray)):
                if sess is None:
                    continue
                a = np.frombuffer(msg, dtype=np.int16).astype(np.float32) / 32768.0
                sess.lev.feed(a)
                sess.buf = np.concatenate([sess.buf, a])
                sess.total += len(a)
                # 推論跟不上時避免緩衝無限增長(保留 60 秒)
                lim = 60 * SR
                if len(sess.buf) > lim:
                    d = len(sess.buf) - lim
                    sess.buf = sess.buf[d:]; sess.base += d
                continue
            try:
                m = json.loads(msg)
            except Exception:
                continue
            if m.get("type") == "start":
                if task: sess.closed = True; task.cancel()
                if sess: SESSIONS.discard(sess)
                sess = Session(ws, m)
                SESSIONS.add(sess)
                # 日文專用模型遇到非日文設定時,改用預設 Whisper
                if model_info(sess.model, sess.model_info).get("ja") and sess.language != "ja":
                    fb = CFG["model"] if CFG["model"] not in JA_ONLY else "large-v3-turbo"
                    await send(ws, type="error", msg=f"{sess.model} 只支援日文,語言不是日文,改用 {fb}")
                    sess.model, sess.model_info = fb, None
                log(f"開始: {peer} 模型={sess.model} 語言={sess.language or '自動'} 字典={m.get('dict') or '無'}")
                if (model_info(sess.model, sess.model_info)["kind"] == "whisper"
                        and sess.model not in list_models() and sess.model != MODEL["name"]):
                    await send(ws, type="status", ready=False,
                               text=f"首次使用 {sess.model},下載模型中(只需一次,可能需數分鐘)...")

                def notify(t):
                    asyncio.run_coroutine_threadsafe(send(ws, type="status", ready=False, text=t), loop)
                try:
                    await loop.run_in_executor(EXEC, load_model, sess.model, notify, sess.compute_type, sess.model_info)
                except Exception as e:
                    await send(ws, type="error", msg=f"模型載入失敗: {e}")
                    continue
                ready = f"就緒 ({MODEL['name']} / {MODEL['device']} / {MODEL['ct']})"
                if MODEL["device"] == "cpu":
                    # 純 CPU:暫定文字會讓運算量加倍,自動關閉
                    tips = []
                    if sess.partial:
                        sess.partial = False
                        tips.append("已自動關閉暫定文字")
                    if sess.model in ("large-v3", "large-v2", "large-v1", "large"):
                        tips.append("建議改用 small / medium / large-v3-turbo")
                    ready += ";CPU 模式" + ("," + ",".join(tips) if tips else "")
                    log(f"CPU 模式:{','.join(tips) or '照設定執行'}")
                await send(ws, type="status", ready=True, text=ready)
                try:
                    sess.dict.get()
                    await push_glossary(sess)
                except Exception as e:
                    log(f"讀取字典失敗: {e}")
                task = asyncio.create_task(processor(sess))
            elif m.get("type") == "stop":
                if sess: sess.closed = True
            elif m.get("type") == "chan_dicts":
                # 綁定目前頻道的字典(v1.26.1):擴充功能判斷頻道後送來,下一句起套用
                if sess:
                    sess.dict.set_extra(m.get("names") or [])
                    try:
                        sess.dict.get()
                        await push_glossary(sess)
                    except Exception as e:
                        log(f"讀取頻道字典失敗: {e}")
            elif m.get("type") == "precise":
                # 精準優先的開關或秒數改了:馬上套用,不用重新開始字幕(v2.4.0)
                if sess: sess.extra = Session.extra_of(m.get("extra"))
            elif m.get("type") == "ping":
                await send(ws, type="pong")
            elif m.get("type") == "clip":
                # 聽音重新辨識:取回幾句的聲音(中間隔 0.25 秒靜音),16kHz 單聲道 WAV(base64)
                import base64
                parts = [CLIPS[k] for k in (m.get("keys") or []) if k in CLIPS]
                if not parts:
                    await send(ws, type="clip", ok=False, error="找不到這句的聲音(太久以前或服務已重新啟動)", req=m.get("req"))
                else:
                    gap = np.zeros(int(0.25 * SR), dtype=np.int16)
                    pcm = np.concatenate([x for p in parts for x in (p, gap)][:-1]).astype(np.float32) / 32768.0
                    await send(ws, type="clip", ok=True, wav=base64.b64encode(wav_bytes(pcm)).decode("ascii"),
                               sec=round(len(pcm) / SR, 2), req=m.get("req"))
            elif m.get("type") in ("model_load", "sep_load", "sep_unload"):
                r = await loop.run_in_executor(EXEC, model_op, m)
                r["req"] = m.get("req")
                await send(ws, **r)
            elif m.get("type") == "shutdown":
                log("收到關閉要求")
                await send(ws, type="bye")
                STOP.set()
                # 保險:3 秒內沒結束(連線或推論執行緒卡住)就直接結束行程
                asyncio.get_running_loop().call_later(3, lambda: (log("關閉逾時,強制結束"), sys.stdout.flush(), os._exit(0)))
            elif str(m.get("type", "")).startswith("dict_") or m.get("type") in ("convert", "games_add"):
                try:
                    r = dict_op(m)
                except Exception as e:
                    r = dict(type="error", msg=f"字典操作失敗: {e}")
                r["req"] = m.get("req")
                await send(ws, **r)
    except Exception as e:
        log(f"連線中斷: {e}")
    finally:
        if sess: sess.closed = True; SESSIONS.discard(sess)
        SUG.save()   # 誤聽建議寫回 suggest.json
        if task: task.cancel()
        if sess: log(f"結束: {peer}")   # 字典操作、簡轉繁等短連線不記錄


async def idle_watch(minutes):
    while not STOP.is_set():
        await asyncio.sleep(5)
        if CONN["n"] == 0 and time.time() - CONN["idle_since"] >= minutes * 60:
            log(f"閒置超過 {minutes:g} 分鐘,自動結束以釋放 GPU 記憶體")
            STOP.set()


async def main():
    global STOP
    STOP = asyncio.Event()
    host, port = CFG["host"], int(CFG["port"])
    log(f"CUDA 裝置數: {CUDA_N},預設模型: {CFG['model']},OpenCC: {'有' if CC else '無'}")
    log(f"字典資料夾: {DICT_DIR}({len(list_dicts())} 個)")
    async with ws_serve(handler, host, port, max_size=2 ** 22, ping_interval=20):
        log(f"字幕服務已啟動: ws://{host}:{port}  (關閉此視窗即停止)")
        loop_watchdog(asyncio.get_running_loop())
        if ARGS.idle_exit > 0:
            log(f"由擴充功能啟動:沒有連線 {ARGS.idle_exit:g} 分鐘後自動結束")
            asyncio.create_task(idle_watch(ARGS.idle_exit))
        await STOP.wait()
        # 關閉連線可能卡住(推論執行緒、外部辨識程式沒回應):5 秒內沒結束就直接結束行程,避免舊版一直佔著連接埠
        asyncio.get_running_loop().call_later(5, os._exit, 0)
    EXEC.shutdown(wait=False, cancel_futures=True)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
    except OSError as e:
        log(f"無法啟動(連接埠 {CFG['port']} 可能已被佔用,或服務已在執行中): {e}")
    # 推論執行緒可能還在跑,直接結束行程以確實釋放 GPU 記憶體
    sys.stdout.flush()
    os._exit(0)
