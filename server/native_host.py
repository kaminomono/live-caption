# -*- coding: utf-8 -*-
# Native Messaging 啟動器:擴充功能按「開始字幕」時由 Chrome 呼叫,負責在背景啟動字幕服務
# 本程式回覆後即結束;字幕服務是獨立行程,閒置逾時會自行關閉
import os, sys, json, struct, socket, subprocess, time, shutil, re

HERE = os.path.dirname(os.path.abspath(__file__))
SERVER = os.path.join(HERE, "live_caption_server.py")
LOG = os.path.join(HERE, "server.log")
PREV_LOG = os.path.join(HERE, "server.prev.log")
LLAMA_PID = os.path.join(HERE, "llama.pid")   # 記錄由擴充功能啟動的本地 AI,關閉時只關這個
CONFIG = os.path.join(HERE, "server_config.json")
LLAMA_LOG = os.path.join(HERE, "llama.log")   # 內建啟動的 llama-server 輸出
LLAMA_DL = os.path.join(HERE, "llama_get.json")   # 下載 llama-server 的進度
LLAMA_DEF_EXE = os.path.join(os.environ.get("LOCALAPPDATA", os.path.expanduser("~")), "FWhisperGUI", "llama.cpp", "llama-server.exe")


def read_msg():
    raw = sys.stdin.buffer.read(4)
    if len(raw) < 4:
        return None
    n = struct.unpack("<I", raw)[0]
    return json.loads(sys.stdin.buffer.read(n).decode("utf-8"))


def write_msg(obj):
    data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(data)) + data)
    sys.stdout.buffer.flush()


def port():
    try:
        with open(CONFIG, encoding="utf-8-sig") as f:
            return int(json.load(f).get("port", 8765))
    except Exception:
        return 8765


def is_up(p):
    try:
        with socket.create_connection(("127.0.0.1", p), timeout=0.3):
            return True
    except OSError:
        return False


def is_responsive(p, timeout=3.0):
    # 連接埠有在聽不代表服務正常:送一個 HTTP 請求,正常的服務會立刻回 426/400,卡住的不會回
    try:
        with socket.create_connection(("127.0.0.1", p), timeout=timeout) as s:
            s.settimeout(timeout)
            s.sendall(b"GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
            return bool(s.recv(1))
    except OSError:
        return False


def listening_pid(p):
    # 找出佔用連接埠的行程 PID(netstat -ano)
    try:
        out = subprocess.run(["netstat", "-ano", "-p", "TCP"], capture_output=True, text=True,
                             creationflags=0x08000000).stdout
    except OSError:
        return None
    for line in out.splitlines():
        f = line.split()
        if len(f) >= 5 and f[1].endswith(f":{p}") and f[3].upper() == "LISTENING":
            return int(f[4])
    return None


def image_name(pid):
    try:
        out = subprocess.run(["tasklist", "/FI", f"PID eq {pid}", "/FO", "CSV", "/NH"], capture_output=True,
                             text=True, creationflags=0x08000000).stdout
        return out.strip().split(",")[0].strip('"').lower()
    except OSError:
        return ""


def process_list():
    # 目前所有行程 [(pid, 父行程 pid, 執行檔名小寫)];讀不到時回傳空的
    import ctypes
    from ctypes import wintypes

    class PE32(ctypes.Structure):
        _fields_ = [("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD), ("th32ProcessID", wintypes.DWORD),
                    ("th32DefaultHeapID", ctypes.c_size_t), ("th32ModuleID", wintypes.DWORD),
                    ("cntThreads", wintypes.DWORD), ("th32ParentProcessID", wintypes.DWORD),
                    ("pcPriClassBase", wintypes.LONG), ("dwFlags", wintypes.DWORD), ("szExeFile", wintypes.WCHAR * 260)]
    k = ctypes.WinDLL("kernel32", use_last_error=True)
    k.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    k.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    k.Process32FirstW.argtypes = k.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(PE32)]
    k.CloseHandle.argtypes = [wintypes.HANDLE]
    snap = k.CreateToolhelp32Snapshot(0x00000002, 0)   # TH32CS_SNAPPROCESS
    if not snap or snap == ctypes.c_void_p(-1).value:
        return []
    out, e = [], PE32()
    e.dwSize = ctypes.sizeof(PE32)
    try:
        ok = k.Process32FirstW(snap, ctypes.byref(e))
        while ok:
            out.append((e.th32ProcessID, e.th32ParentProcessID, e.szExeFile.lower()))
            ok = k.Process32NextW(snap, ctypes.byref(e))
    finally:
        k.CloseHandle(snap)
    return out


def orphan_pids(names):
    # 指定執行檔裡,父行程已經結束的(沒有程式在用);查詢失敗時當作沒有,不亂關
    try:
        ps = process_list()
    except Exception:
        return []
    alive = {pid for pid, _, _ in ps}
    return [pid for pid, parent, name in ps if name in names and parent not in alive]


def proc_created(pid):
    # 行程的啟動時間(time.time() 的秒數);查不到時回傳 None
    try:
        import ctypes
        from ctypes import wintypes
        k = ctypes.WinDLL("kernel32", use_last_error=True)
        k.OpenProcess.restype = wintypes.HANDLE
        k.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        k.GetProcessTimes.argtypes = [wintypes.HANDLE] + [ctypes.POINTER(wintypes.FILETIME)] * 4
        k.CloseHandle.argtypes = [wintypes.HANDLE]
        h = k.OpenProcess(0x1000, False, int(pid))   # PROCESS_QUERY_LIMITED_INFORMATION
        if not h:
            return None
        try:
            t = [wintypes.FILETIME() for _ in range(4)]
            if not k.GetProcessTimes(h, *[ctypes.byref(x) for x in t]):
                return None
            return ((t[0].dwHighDateTime << 32) + t[0].dwLowDateTime) / 1e7 - 11644473600
        finally:
            k.CloseHandle(h)
    except Exception:
        return None


def clean_engines():
    # 前一個 Haas-JA / Cohere(CrispASR)若已脫離父行程,也一併結束
    # v1.31.0:只結束父行程已經不在的;FWhisperGUI 正在用的(同一個執行檔,父行程還在)不動
    for x in orphan_pids(("speech.exe", "crispasr.exe")):
        subprocess.run(["taskkill", "/F", "/PID", str(x)], capture_output=True, creationflags=0x08000000)


def kill_hung(p):
    # 只結束 Python 行程(字幕服務),連同子行程 speech.exe 一起結束;其他程式佔用埠時不動它
    pid = listening_pid(p)
    if not pid:
        return dict(ok=False, error=f"找不到佔用連接埠 {p} 的行程")
    name = image_name(pid)
    if not name.startswith("python"):
        return dict(ok=False, error=f"連接埠 {p} 被其他程式佔用({name or pid}),請更改 server_config.json 的 port")
    subprocess.run(["taskkill", "/F", "/T", "/PID", str(pid)], capture_output=True, creationflags=0x08000000)
    for _ in range(30):
        if not is_up(p):
            break
        time.sleep(0.2)
    clean_engines()
    return dict(ok=True, pid=pid)


def start(msg):
    p = port()
    killed = None
    if is_up(p):
        # restart:擴充功能發現執行中的是舊版、而且要它關閉也沒關掉(v1.18.1)→ 不管有沒有回應都強制結束
        if is_responsive(p) and not msg.get("restart"):
            return dict(ok=True, running=True, already=True, port=p)
        # 服務卡住 / 舊版關不掉:結束舊行程後重新啟動
        r = kill_hung(p)
        if not r["ok"]:
            return r
        killed = r["pid"]
        why = "是舊版而且無法正常關閉" if msg.get("restart") else "沒有回應"
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(time.strftime("[%H:%M:%S]") + f" 舊的字幕服務(PID {killed}){why},已強制結束並重新啟動\n")
    clean_engines()   # v2.1.0 以前正常關閉服務時會留下辨識引擎,佔用顯示卡記憶體
    idle = float(msg.get("idle_min", 5))
    show = bool(msg.get("show_console"))
    cmd = [sys.executable, "-u", SERVER, "--idle-exit", str(idle)]
    env = dict(os.environ, PYTHONIOENCODING="utf-8")
    NEW_CONSOLE, NO_WINDOW = 0x00000010, 0x08000000
    NEW_GROUP, BREAKAWAY = 0x00000200, 0x01000000
    base = NEW_GROUP | (NEW_CONSOLE if show else NO_WINDOW)
    kw = dict(cwd=HERE, env=env, close_fds=True)
    if not show:
        # 無視窗時輸出寫到 server.log;有視窗時不可指定標準輸出,否則會繼承 Chrome 的通訊管道
        # 上一次的紀錄保留為 server.prev.log(只留一份,不會越積越多),卡住後重啟仍查得到原因
        try:
            if os.path.exists(LOG): os.replace(LOG, PREV_LOG)
        except OSError:
            pass
        kw.update(stdin=subprocess.DEVNULL, stdout=open(LOG, "w", encoding="utf-8"), stderr=subprocess.STDOUT)
    try:
        # 脫離 Chrome 的 job,避免啟動器結束時服務一起被關掉
        proc = subprocess.Popen(cmd, creationflags=base | BREAKAWAY, **kw)
    except OSError:
        proc = subprocess.Popen(cmd, creationflags=base, **kw)
    # 等服務開始監聽(載入函式庫需數秒),最多 30 秒
    t0 = time.time()
    while time.time() - t0 < 30:
        if is_up(p):
            return dict(ok=True, running=True, started=True, pid=proc.pid, port=p, killed=killed)
        if proc.poll() is not None:
            return dict(ok=False, error=f"字幕服務啟動失敗(結束碼 {proc.returncode}),請查看 server\\server.log")
        time.sleep(0.3)
    return dict(ok=True, running=False, started=True, pid=proc.pid,
                note="服務仍在啟動中")


# ---------- 本地 AI(llama-server)----------
LLAMA_IMAGES = ("cmd.exe", "powershell.exe", "pwsh.exe", "llama-server.exe", "conhost.exe")


def split_cmd(cmdline):
    # 回傳 (執行檔路徑, 其餘參數);路徑含空白可不加引號,只要整串就是存在的檔案
    c = cmdline.strip()
    if os.path.isfile(c.strip('"')):
        return c.strip('"'), ""
    if c.startswith('"'):
        end = c.find('"', 1)
        if end > 0:
            return c[1:end], c[end + 1:].strip()
    exe, _, rest = c.partition(" ")
    return exe, rest.strip()


def llama_models(msg):
    # 列出模型資料夾裡的 .gguf(往下 3 層);略過視覺投影檔 mmproj 與分割檔的第 2 份以後
    d = (msg.get("dir") or "").strip().strip('"')
    if not d or not os.path.isdir(d):
        return dict(ok=False, error=f"找不到模型資料夾:{d}")
    base = d.rstrip("\\/").count(os.sep)
    out, mm = [], []
    for root, dirs, files in os.walk(d):
        if root.count(os.sep) - base >= 3:
            dirs[:] = []
        for n in files:
            low = n.lower()
            if not low.endswith(".gguf"):
                continue
            if "mmproj" in low:   # 聲音 / 圖片模組(聽音重新辨識用)另外列出
                try: mm.append(dict(file=os.path.relpath(os.path.join(root, n), d), size=os.path.getsize(os.path.join(root, n))))
                except OSError: pass
                continue
            m = re.search(r"-(\d{5})-of-\d{5}\.gguf$", low)
            if m and m.group(1) != "00001":
                continue
            p = os.path.join(root, n)
            try:
                size = os.path.getsize(p)
                if m:   # 分割檔:加總全部分割的大小
                    pre = n[:m.start()]
                    size = sum(os.path.getsize(os.path.join(root, x)) for x in files if x.startswith(pre) and x.lower().endswith(".gguf"))
            except OSError:
                size = 0
            out.append(dict(file=os.path.relpath(p, d), size=size))
    out.sort(key=lambda x: x["file"].lower())
    mm.sort(key=lambda x: x["file"].lower())
    return dict(ok=True, models=out, mmproj=mm)


def llama_info():
    # 內建的 llama-server(llama_get.py 下載的)版本與下載進度
    v = {}
    try:
        with open(os.path.join(os.path.dirname(LLAMA_DEF_EXE), "live-caption-version.json"), encoding="utf-8") as f:
            v = json.load(f)
    except Exception:
        pass
    dl = None
    try:
        with open(LLAMA_DL, encoding="utf-8") as f:
            dl = json.load(f)
    except Exception:
        pass
    return dict(ok=True, exe=LLAMA_DEF_EXE, exists=os.path.isfile(LLAMA_DEF_EXE), tag=v.get("tag"), kind=v.get("kind"), dl=dl)


# ---------- speech.cpp(Haas-JA 的辨識引擎,v1.22.0) ----------
FW_APP = os.path.join(os.environ.get("LOCALAPPDATA", os.path.expanduser("~")), "FWhisperGUI")


def speech_exe():
    la = os.environ.get("LOCALAPPDATA", "")
    for p in (os.path.join(FW_APP, "speech.cpp", "speech.exe"),
              os.path.join(la, "Programs", "speech.cpp", "current", "speech.exe"),
              shutil.which("speech")):
        if p and os.path.exists(p):
            return p
    return None


def speech_info(msg):
    exe = speech_exe()
    if not exe:
        return dict(ok=True, installed=False)
    try:
        out = subprocess.run([exe, "--version"], capture_output=True, text=True, timeout=15, creationflags=0x08000000).stdout
    except Exception as e:
        return dict(ok=True, installed=True, exe=exe, version=None, error=str(e))
    m = re.search(r"speech\.cpp\s+(\d+(?:\.\d+)*)", out or "")
    return dict(ok=True, installed=True, exe=exe, version=m.group(1) if m else None)


def speech_update(msg):
    # 在新的主控台視窗更新 speech.cpp 到最新版,並下載指定的模型(看得到進度;完成後按任意鍵關閉)
    py = os.path.join(FW_APP, "venv", "Scripts", "python.exe")
    if not os.path.exists(py):
        py = sys.executable
    pull = ",".join(n for n in msg.get("pull") or [] if re.fullmatch(r"[\w.:-]+", str(n))) or "haas-ja-v1.5"
    script = os.path.join(HERE, "setup_env.py")
    line = f'chcp 65001 >nul & title 更新 speech.cpp / Haas-JA & "{py}" "{script}" --haas --only-haas --pull={pull} & echo. & pause'
    subprocess.Popen(f'cmd /c "{line}"', cwd=HERE, creationflags=subprocess.CREATE_NEW_CONSOLE,
                     env=dict(os.environ, PYTHONIOENCODING="utf-8"))
    return dict(ok=True)


def llama_download(msg):
    # 在背景執行 llama_get.py(下載數百 MB,不能讓 Chrome 等),進度寫進 llama_get.json 供設定頁讀取
    try:
        with open(LLAMA_DL, encoding="utf-8") as f:
            cur = json.load(f)
        if cur.get("state") == "run" and time.time() - cur.get("at", 0) < 60:
            return dict(ok=True, already=True)
    except Exception:
        pass
    with open(LLAMA_DL, "w", encoding="utf-8") as f:
        json.dump(dict(state="run", text="準備下載…", pct=None, at=time.time()), f, ensure_ascii=False)
    cmd = [sys.executable, "-u", os.path.join(HERE, "llama_get.py"), "--status", LLAMA_DL] + (["--force"] if msg.get("force") else [])
    NO_WINDOW, NEW_GROUP, BREAKAWAY = 0x08000000, 0x00000200, 0x01000000
    kw = dict(cwd=HERE, close_fds=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
              env=dict(os.environ, PYTHONIOENCODING="utf-8"))
    try:
        subprocess.Popen(cmd, creationflags=NO_WINDOW | NEW_GROUP | BREAKAWAY, **kw)
    except OSError:
        subprocess.Popen(cmd, creationflags=NO_WINDOW | NEW_GROUP, **kw)
    return dict(ok=True, started=True)


def llama_check(msg):
    # 連接埠上的 llama-server 是不是擴充功能內建啟動的,以及載入哪個模型(換模型時要重開)
    port_ = int(msg.get("port") or 8080)
    lp = listening_pid(port_)
    rec = {}
    try:
        with open(llama_paths(msg)[0], encoding="utf-8") as f:
            rec = json.load(f)
    except Exception:
        pass
    ours = bool(lp and rec.get("pid") == lp and image_name(lp) == "llama-server.exe")
    return dict(ok=True, ours=ours, model=rec.get("model") if ours else None)


def log_tail(path, n=12):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return "\n".join(f.read().splitlines()[-n:])
    except OSError:
        return ""


def llama_paths(msg):
    # 每個 llama-server 的記錄與輸出分開存(slot 對應連接埠 +slot-1)
    # slot 2 = 內建啟動的「斷句 / 校正用的模型」、3 = 名詞搜尋另外啟動的(v1.20.1)、4~8 = 各功能另外選的模型(v1.29.0)
    n = str(msg.get("slot") or "1")
    if n in ("2", "3", "4", "5", "6", "7", "8"):
        return os.path.join(HERE, f"llama{n}.pid"), os.path.join(HERE, f"llama{n}.log")
    return LLAMA_PID, LLAMA_LOG


def llama_builtin(msg):
    # 內建啟動:直接執行 llama-server.exe -m 模型,不顯示視窗,輸出寫到 server\llama.log
    exe = (msg.get("exe") or "").strip().strip('"') or LLAMA_DEF_EXE
    if not os.path.isfile(exe):
        return dict(ok=False, error="找不到 llama-server.exe:" + (exe if msg.get("exe") else "請在設定頁按「下載 / 更新 llama-server」,或指定自己的 llama-server.exe"))
    d = (msg.get("model_dir") or "").strip().strip('"')
    model = (msg.get("model") or "").strip()
    if not d or not model:
        return dict(ok=False, error="尚未選擇模型(設定 → 翻譯 → 模型資料夾)")
    mp = os.path.join(d, model)
    if not os.path.isfile(mp):
        return dict(ok=False, error=f"找不到模型檔:{mp}")
    port_ = int(msg.get("port") or 8080)
    pid_f, log_f = llama_paths(msg)
    args = [exe, "-m", mp, "--host", "127.0.0.1", "--port", str(port_), "--jinja",
            "-c", str(int(msg.get("ctx") or 4096))]
    mmproj = (msg.get("mmproj") or "").strip()
    if mmproj:   # 聲音模組:能聽聲音的模型(Gemma 4 E4B 等)聽音重新辨識用
        mpp = os.path.join(d, mmproj)
        if not os.path.isfile(mpp):
            return dict(ok=False, error=f"找不到聲音模組:{mpp}")
        args += ["--mmproj", mpp]
    ngl = str(msg.get("ngl") or "").strip()
    if ngl:   # 空白 = 交給 llama-server 依顯示卡記憶體自動決定
        args += ["-ngl", ngl]
    line = subprocess.list2cmdline(args)
    extra = (msg.get("extra") or "").strip()
    if extra:
        line += " " + extra
    try:
        if os.path.exists(log_f): os.replace(log_f, log_f + ".prev")
    except OSError:
        pass
    NO_WINDOW, NEW_GROUP, BREAKAWAY = 0x08000000, 0x00000200, 0x01000000
    log = open(log_f, "w", encoding="utf-8")
    kw = dict(cwd=os.path.dirname(exe), close_fds=True, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT)
    try:
        proc = subprocess.Popen(line, creationflags=NO_WINDOW | NEW_GROUP | BREAKAWAY, **kw)
    except OSError:
        proc = subprocess.Popen(line, creationflags=NO_WINDOW | NEW_GROUP, **kw)
    with open(pid_f, "w", encoding="utf-8") as f:
        json.dump(dict(pid=proc.pid, port=port_, cmd=line, model=model + ("|" + mmproj if mmproj else "") + "#ctx=" + str(int(msg.get("ctx") or 4096)), at=time.time()), f, ensure_ascii=False)
    # 參數錯誤、模型格式不支援等會在幾秒內結束:把記錄檔最後幾行回報給使用者
    t0 = time.time()
    while time.time() - t0 < 4:
        if proc.poll() is not None:
            try: os.remove(pid_f)
            except OSError: pass
            return dict(ok=False, error=f"llama-server 啟動失敗(結束碼 {proc.returncode}):\n" + log_tail(log_f))
        time.sleep(0.3)
    return dict(ok=True, started=True, pid=proc.pid)


def llama_start(msg):
    if msg.get("mode") == "builtin":
        return llama_builtin(msg)
    exe, args = split_cmd(msg.get("cmdline", ""))
    if not exe:
        return dict(ok=False, error="沒有設定啟動指令")
    if not os.path.isfile(exe) and not shutil.which(exe):
        return dict(ok=False, error=f"找不到啟動檔:{exe}")
    cwd = os.path.dirname(os.path.abspath(exe)) if os.path.isfile(exe) else HERE
    ext = os.path.splitext(exe)[1].lower()
    if ext in (".bat", ".cmd"):
        line = f'cmd.exe /c ""{exe}" {args}"'
    elif ext == ".ps1":
        line = f'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "{exe}" {args}'
    else:
        line = f'"{exe}" {args}'
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = 7   # SW_SHOWMINNOACTIVE:最小化且不搶焦點
    NEW_CONSOLE, NEW_GROUP, BREAKAWAY = 0x00000010, 0x00000200, 0x01000000
    kw = dict(cwd=cwd, startupinfo=si, close_fds=True)
    try:
        # 脫離 Chrome 的 job,啟動器結束、瀏覽器關閉時本地 AI 不會跟著被關
        proc = subprocess.Popen(line, creationflags=NEW_CONSOLE | NEW_GROUP | BREAKAWAY, **kw)
    except OSError:
        proc = subprocess.Popen(line, creationflags=NEW_CONSOLE | NEW_GROUP, **kw)
    with open(LLAMA_PID, "w", encoding="utf-8") as f:
        json.dump(dict(pid=proc.pid, port=int(msg.get("port", 8080)), cmd=line, at=time.time()), f, ensure_ascii=False)
    return dict(ok=True, started=True, pid=proc.pid)


def llama_stop(msg):
    # 只關閉 llama.pid 記錄的行程(含子行程);bat 用 start 另開的 llama-server 以連接埠找出
    pid_f = llama_paths(msg)[0]
    if not os.path.exists(pid_f):
        return dict(ok=True, text="本地 AI 不是由擴充功能啟動,不會關閉")
    try:
        with open(pid_f, encoding="utf-8") as f:
            rec = json.load(f)
    except Exception:
        rec = {}
    killed = []
    pid = rec.get("pid")
    # 重開機後留下的 pid 檔,同一個編號可能已經是別的程式(v1.31.1):啟動時間要跟記錄的相符才關;
    # 查不到啟動時間時只關 llama-server.exe,不關命令列視窗。內建啟動的一定是 llama-server.exe
    at = float(rec.get("at") or 0)
    def ours(x, before, after, names):
        c = proc_created(x)
        if c is None or not at:
            names = ("llama-server.exe",)
        elif not at - before <= c <= at + after:
            return False
        return image_name(x) in names
    if pid and ours(pid, 120, 5, ("llama-server.exe",) if rec.get("model") else LLAMA_IMAGES):
        subprocess.run(["taskkill", "/F", "/T", "/PID", str(pid)], capture_output=True, creationflags=0x08000000)
        killed.append(pid)
    port_ = int(msg.get("port") or rec.get("port") or 8080)
    lp = listening_pid(port_)
    if lp and lp not in killed and ours(lp, 120, 900, ("llama-server.exe",)):   # bat 另開的會晚一點才啟動
        subprocess.run(["taskkill", "/F", "/T", "/PID", str(lp)], capture_output=True, creationflags=0x08000000)
        killed.append(lp)
    try:
        os.remove(pid_f)
    except OSError:
        pass
    return dict(ok=True, killed=killed, text="已關閉本地 AI" if killed else "本地 AI 已經結束")


def llama_stop_all(msg):
    # 關閉所有由擴充功能啟動的 llama-server(keep 裡的 slot 不關;連接埠用各自 pid 檔記錄的)
    keep = {str(x) for x in msg.get("keep") or []}
    killed = []
    for n in range(1, 9):
        if str(n) in keep or not os.path.exists(llama_paths(dict(slot=n))[0]):
            continue
        killed += llama_stop(dict(slot=n)).get("killed") or []
    return dict(ok=True, killed=killed, text="已關閉本地 AI" if killed else "沒有由擴充功能啟動的本地 AI 在執行")


def gpu_info():
    # NVIDIA 顯示卡的記憶體(MB),設定頁估算模型放不放得下;沒有 nvidia-smi 時回傳空清單
    exe = shutil.which("nvidia-smi") or os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "nvidia-smi.exe")
    out = []
    try:
        t = subprocess.run([exe, "--query-gpu=name,memory.total,memory.used", "--format=csv,noheader,nounits"],
                           capture_output=True, text=True, timeout=8, creationflags=0x08000000).stdout
        for ln in t.splitlines():
            f = [x.strip() for x in ln.split(",")]
            if len(f) == 3 and f[1].isdigit():
                out.append(dict(name=f[0], total=int(f[1]), used=int(f[2]) if f[2].isdigit() else 0))
    except Exception:
        pass
    return dict(ok=True, gpus=out)


def main():
    msg = read_msg() or {}
    cmd = msg.get("cmd")
    try:
        if cmd == "start":
            r = start(msg)
        elif cmd == "status":
            up = is_up(port())
            r = dict(ok=True, running=up, responsive=up and is_responsive(port()), port=port())
        elif cmd == "llama_start":
            r = llama_start(msg)
        elif cmd == "llama_stop":
            r = llama_stop(msg)
        elif cmd == "llama_stop_all":
            r = llama_stop_all(msg)
        elif cmd == "gpu_info":
            r = gpu_info()
        elif cmd == "llama_models":
            r = llama_models(msg)
        elif cmd == "llama_check":
            r = llama_check(msg)
        elif cmd == "llama_info":
            r = llama_info()
        elif cmd == "llama_download":
            r = llama_download(msg)
        elif cmd == "llama_tail":
            r = dict(ok=True, text=log_tail(llama_paths(msg)[1], 8))
        elif cmd == "open_llama_log":
            lf = llama_paths(msg)[1]
            if os.path.exists(lf): os.startfile(lf)
            r = dict(ok=os.path.exists(lf))
        elif cmd == "kill":
            r = kill_hung(port()) if is_up(port()) else dict(ok=True, note="服務沒有在執行")
        elif cmd == "open_log":
            if os.path.exists(LOG): os.startfile(LOG)
            r = dict(ok=os.path.exists(LOG))
        elif cmd == "open_folder":
            os.startfile(HERE)
            r = dict(ok=True)
        elif cmd == "run_update":
            # 在新的主控台視窗執行根目錄的 更新.bat(更新完由使用者在瀏覽器重新載入擴充功能)
            bat = os.path.join(os.path.dirname(HERE), "更新.bat")
            if not os.path.exists(bat):
                r = dict(ok=False, error="找不到 更新.bat")
            else:
                subprocess.Popen(["cmd", "/c", bat], cwd=os.path.dirname(HERE), creationflags=subprocess.CREATE_NEW_CONSOLE)
                r = dict(ok=True)
        elif cmd in ("arch_save", "arch_put", "arch_load", "arch_clean", "arch_open", "arch_info", "arch_extra",
                     "arch_search", "arch_read", "arch_delete", "arch_open_file"):
            # 字幕存檔(v1.20.0)、搜尋 / 瀏覽(v1.21.0)
            import archive
            r = dict(arch_save=archive.save, arch_put=archive.put, arch_load=archive.load, arch_clean=archive.clean,
                     arch_open=archive.open_folder, arch_info=archive.info, arch_extra=archive.save_extra,
                     arch_search=archive.search, arch_read=archive.read_one, arch_delete=archive.delete_session,
                     arch_open_file=archive.open_file)[cmd](msg)
        elif cmd == "speech_info":
            r = speech_info(msg)
        elif cmd == "speech_update":
            r = speech_update(msg)
        elif cmd == "open_dict_folder":
            d = os.path.join(os.environ.get("LOCALAPPDATA", ""), "FWhisperGUI", "dicts")
            os.makedirs(d, exist_ok=True)
            os.startfile(d)
            r = dict(ok=True)
        else:
            r = dict(ok=False, error=f"未知指令 {cmd}")
    except Exception as e:
        r = dict(ok=False, error=str(e))
    write_msg(r)


if __name__ == "__main__":
    main()
