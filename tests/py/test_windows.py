# -*- coding: utf-8 -*-
# Windows 專用:用真的行程測。只會關閉測試自己開的程式(cmd.exe 改名的副本)
import os, sys, json, time, types, shutil, subprocess
from lib import load, tmp, eq, ok, until, Skip, caption_server_dir, free_ports


def need():
    if os.name != "nt": raise Skip("只在 Windows 執行")


def fake_exe(name):
    p = os.path.join(tmp("exe"), name); shutil.copy(os.path.join(os.environ["SystemRoot"], "System32", "cmd.exe"), p); return p


WAIT = ["/d", "/c", "ping -n 40 127.0.0.1 >nul"]
kill = lambda pid: subprocess.run(["taskkill", "/F", "/T", "/PID", str(pid)], capture_output=True)
kill_only = lambda pid: subprocess.run(["taskkill", "/F", "/PID", str(pid)], capture_output=True)   # 只結束這一個,不含子行程


def test_created():
    """查得到行程的啟動時間"""
    need(); N = load("native_host"); p = subprocess.Popen([fake_exe("lc-test-a.exe"), *WAIT])
    try: c = N.proc_created(p.pid); ok(c and abs(c - time.time()) < 15, f"啟動時間 {c}")
    finally: kill(p.pid)
    eq(N.proc_created(4_000_000_000), None, "不存在的行程")


def test_orphan_real():
    """父行程還在的不列入,父行程結束的才列入"""
    need(); N = load("native_host"); exe = fake_exe("lc-test-b.exe"); mine = subprocess.Popen([exe, *WAIT]); lost = 0
    try:
        code = f"import subprocess;print(subprocess.Popen({[exe, *WAIT]!r},stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).pid)"
        lost = int(subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=30).stdout)
        got = until(lambda: N.orphan_pids(("lc-test-b.exe",)), "找到孤兒行程"); eq(got, [lost])
    finally:
        kill(mine.pid)
        if lost: kill(lost)


def test_stop_real():
    """關閉本機模型:啟動時間相符才真的關"""
    need(); N = load("native_host"); N.listening_pid = lambda p: None      # 不查連接埠,避免碰到使用者的 llama-server
    exe = fake_exe("llama-server.exe")
    for shift, dead in ((0, True), (-9000, False)):
        p = subprocess.Popen([exe, *WAIT]); N.LLAMA_PID = os.path.join(tmp("pid"), "llama.pid")
        json.dump(dict(pid=p.pid, at=time.time() + shift, model="m"), open(N.LLAMA_PID, "w"))
        try: N.llama_stop({}); time.sleep(1); eq(p.poll() is not None, dead, "時間相符" if dead else "時間不符")
        finally: kill(p.pid)


def test_engine_exit():
    """字幕服務結束(正常關閉、被強制結束)時,辨識引擎 speech.exe 要一起結束,不能留著佔用顯示卡記憶體"""
    need(); N = load("native_host"); from websockets.sync.client import connect
    alive = lambda pid: pid in {x[0] for x in N.process_list()}
    def run(how):
        port = free_ports(); d, env = caption_server_dir(port); f = os.path.join(d, "live_caption_server.py"); s = open(f, encoding="utf-8").read()
        a = "def haas_binary():\n"; ok(a in s, "找不到 haas_binary"); open(f, "w", encoding="utf-8").write(s.replace(a, a + "    return sys.executable\n").replace("def speech_version(", "speech_version = lambda *a, **k: '9.9.9'\ndef _old_version("))   # 假的引擎:python serve …
        with open(os.path.join(d, "serve"), "w") as o: o.write("import os, time\nopen('engine.pid', 'w').write(str(os.getpid()))\nprint('Ready at http://127.0.0.1:9', flush=True)\ntime.sleep(60)\n")
        p = subprocess.Popen([sys.executable, "live_caption_server.py"], cwd=d, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL); pid = 0
        def opened():
            try: return connect(f"ws://127.0.0.1:{port}", open_timeout=2)
            except OSError: return None
        try:
            with until(opened, "字幕服務啟動", 20) as w:
                w.recv(timeout=5); w.send(json.dumps(dict(type="model_load", model="haas-ja", language="ja"))); r = json.loads(w.recv(timeout=20)); ok(r.get("ok"), f"載入 {r}")
                pid = int(open(os.path.join(d, "engine.pid")).read()); ok(alive(pid), "引擎有啟動")
                if how == "shutdown": w.send(json.dumps(dict(type="shutdown")))
                else: kill_only(N.listening_pid(port))
            until(lambda: p.poll() is not None, "服務結束", 10); until(lambda: not alive(pid), f"{how} 後引擎也結束", 5)
        finally:
            if pid and alive(pid): kill(pid)
            if p.poll() is None: kill(p.pid)
    run("shutdown"); run("強制結束")


def test_start_clean():
    """啟動字幕服務時,清掉以前留下來的辨識引擎(父行程已經不在的);服務已在執行就不動"""
    need(); N = load("native_host"); ran = []; asked = []
    N.orphan_pids = lambda names: asked.append(names) or [4_000_000_001]     # 不查真的行程,避免碰到使用者的
    class P:
        pid = 1
        def poll(s): return None
    N.subprocess = types.SimpleNamespace(run=lambda c, **k: ran.append(c), Popen=lambda *a, **k: P(), DEVNULL=-3, STDOUT=-2)
    N.LOG = os.path.join(tmp("log"), "server.log"); up = [True]; N.is_responsive = lambda p: True; N.is_up = lambda p, *a: up[0]
    ok(N.start({})["already"], "已在執行"); eq(ran, [], "已在執行時不清理")
    seq = iter([False]); N.is_up = lambda p, *a: next(seq, True); ok(N.start({})["ok"], "啟動"); eq([c[-1] for c in ran], ["4000000001"]); eq(sorted(asked[0]), ["crispasr.exe", "speech.exe"])
