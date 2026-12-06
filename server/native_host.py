# -*- coding: utf-8 -*-
# Native Messaging 啟動器:擴充功能按「開始字幕」時由 Chrome 呼叫,負責在背景啟動字幕服務
# 本程式回覆後即結束;字幕服務是獨立行程,閒置逾時會自行關閉
import os, sys, json, struct, socket, subprocess, time, shutil

HERE = os.path.dirname(os.path.abspath(__file__))
SERVER = os.path.join(HERE, "live_caption_server.py")
LOG = os.path.join(HERE, "server.log")
PREV_LOG = os.path.join(HERE, "server.prev.log")
LLAMA_PID = os.path.join(HERE, "llama.pid")   # 記錄由擴充功能啟動的本地 AI,關閉時只關這個
CONFIG = os.path.join(HERE, "server_config.json")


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
    # 前一個 Haas-JA 若已脫離父行程,也一併結束
    subprocess.run(["taskkill", "/F", "/IM", "speech.exe"], capture_output=True, creationflags=0x08000000)
    return dict(ok=True, pid=pid)


def start(msg):
    p = port()
    killed = None
    if is_up(p):
        if is_responsive(p):
            return dict(ok=True, running=True, already=True, port=p)
        # 服務卡住:結束舊行程後重新啟動
        r = kill_hung(p)
        if not r["ok"]:
            return r
        killed = r["pid"]
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(time.strftime("[%H:%M:%S]") + f" 舊的字幕服務(PID {killed})沒有回應,已強制結束並重新啟動\n")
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


def llama_start(msg):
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
    if not os.path.exists(LLAMA_PID):
        return dict(ok=True, text="本地 AI 不是由擴充功能啟動,不會關閉")
    try:
        with open(LLAMA_PID, encoding="utf-8") as f:
            rec = json.load(f)
    except Exception:
        rec = {}
    killed = []
    pid = rec.get("pid")
    if pid and image_name(pid) in LLAMA_IMAGES:
        subprocess.run(["taskkill", "/F", "/T", "/PID", str(pid)], capture_output=True, creationflags=0x08000000)
        killed.append(pid)
    port_ = int(msg.get("port") or rec.get("port") or 8080)
    lp = listening_pid(port_)
    if lp and image_name(lp) == "llama-server.exe":
        subprocess.run(["taskkill", "/F", "/T", "/PID", str(lp)], capture_output=True, creationflags=0x08000000)
        killed.append(lp)
    try:
        os.remove(LLAMA_PID)
    except OSError:
        pass
    return dict(ok=True, killed=killed, text="已關閉本地 AI" if killed else "本地 AI 已經結束")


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
