# -*- coding: utf-8 -*-
# 服務啟動器(server/native_host.py):關閉行程的判斷。查詢與關閉都換成假的,不會動到真的行程
import json, os
from lib import load, tmp, eq, ok


def test_orphans():
    """重啟字幕服務:只關父行程已經不在的辨識程式(FWhisperGUI 正在用的不動)"""
    N = load("native_host")
    N.process_list = lambda: [(1, 0, "explorer.exe"), (10, 1, "python.exe"), (11, 10, "speech.exe"), (12, 99, "speech.exe"), (13, 98, "crispasr.exe"), (14, 97, "chrome.exe")]
    eq(N.orphan_pids(("speech.exe", "crispasr.exe")), [12, 13])
    def bad(): raise OSError
    N.process_list = bad; eq(N.orphan_pids(("speech.exe",)), [], "查詢失敗時不亂關")


def test_llama_stop():
    """關閉本機模型:核對啟動時間,行程編號被別的程式用到時不關"""
    N = load("native_host"); at = 1e9
    def case(rec, img, created, lp=None):
        N.LLAMA_PID = os.path.join(tmp("pid"), "llama.pid"); json.dump(rec, open(N.LLAMA_PID, "w")); k = []
        N.image_name = lambda p: img.get(p, ""); N.proc_created = created.get; N.listening_pid = lambda p: lp
        class R: run = staticmethod(lambda a, **kw: k.append(int(a[-1])))
        N.subprocess = R; N.llama_stop({}); ok(not os.path.exists(N.LLAMA_PID), "pid 檔要清掉"); return k
    L = "llama-server.exe"
    eq(case(dict(pid=5, at=at, model="m"), {5: L}, {5: at - .1}, 5), [5], "正常")
    eq(case(dict(pid=5, at=at), {5: "cmd.exe"}, {5: at + 9000}), [], "重開機後編號變成別的視窗")
    eq(case(dict(pid=5, at=at, model="m"), {5: L}, {5: at + 9000}, 5), [], "重開機後使用者自己開的 llama-server")
    eq(case(dict(pid=5, at=at), {5: "cmd.exe", 6: L}, {5: at - .1, 6: at + 20}, 6), [5, 6], "bat 另開的 llama-server")
    eq(case(dict(pid=5, at=at), {5: "cmd.exe", 6: L}, {}, 6), [6], "查不到時間時不關命令列視窗")
