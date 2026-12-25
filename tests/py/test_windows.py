# -*- coding: utf-8 -*-
# Windows 專用:用真的行程測。只會關閉測試自己開的程式(cmd.exe 改名的副本)
import os, sys, json, time, shutil, subprocess
from lib import load, tmp, eq, ok, until, Skip


def need():
    if os.name != "nt": raise Skip("只在 Windows 執行")


def fake_exe(name):
    p = os.path.join(tmp("exe"), name); shutil.copy(os.path.join(os.environ["SystemRoot"], "System32", "cmd.exe"), p); return p


WAIT = ["/d", "/c", "ping -n 40 127.0.0.1 >nul"]
kill = lambda pid: subprocess.run(["taskkill", "/F", "/T", "/PID", str(pid)], capture_output=True)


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
