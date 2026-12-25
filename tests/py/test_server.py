# -*- coding: utf-8 -*-
# 字幕服務(server/live_caption_server.py):辨識套件換成假的,只測流程
import os, sys, json, time, types, subprocess
from lib import caption_server_dir, load, eq, ok, until, free_ports


def module():
    d, env = caption_server_dir(); old = dict(os.environ); os.environ.update(LOCALAPPDATA=env["LOCALAPPDATA"], HOME=env["HOME"])
    sys.path.insert(0, os.path.join(d, "stub"))
    try: return load("live_caption_server", d)
    finally: sys.path.remove(os.path.join(d, "stub")); os.environ.clear(); os.environ.update(old)


def test_separate():
    """人聲分離自動模式:真的有明顯伴奏才進入 60 秒音樂模式"""
    import numpy as np
    L = module(); st = dict(now=1000.0, acc=0, n=0)
    L.time = types.SimpleNamespace(time=lambda: st["now"], strftime=lambda *a: ""); L.log = lambda *a: None
    class S:
        def separate(s, a): st["n"] += 1; return a * np.sqrt(1 - st["acc"])
    L.vocal_sep = types.SimpleNamespace(get=lambda log: S(), error=lambda: "")
    def run(seq):
        s = types.SimpleNamespace(sep="auto", sep_until=0, sep_probe=0, sep_low=0, sep_warned=False); out = []
        for acc, music in seq: st["acc"] = acc; out.append(L.maybe_separate(np.ones(100, dtype=np.float32), s, music)[1]); st["now"] += 4
        st["now"] += 1000; return out
    eq(run([(.03, True)] + [(0, False)] * 3), [True, False, False, False], "沒有伴奏"); eq(run([(.6, True)] + [(.6, False)] * 3), [True] * 4, "有伴奏")
    eq(run([(.6, False)] + [(.02, False)] * 4), [True, True, True, True, False], "伴奏停止")


def test_model_op():
    """設定頁燈號的按鈕:載入辨識模型、單獨載入 / 卸載人聲分離;字幕進行中不換模型"""
    L = module(); got = []
    def fake(name, notify, ct=None, info=None):
        if name == "壞掉": raise RuntimeError("記憶體不足")
        got.append(name); L.MODEL.update(name=name, device="cpu", ct="int8")
    L.load_model = fake; op = lambda **m: L.model_op(m)
    ok(op(type="model_load", model="small", language="ja")["ok"], "載入"); r = op(type="model_load", model="壞掉"); ok(not r["ok"] and "記憶體不足" in r["error"], f"失敗原因 {r}")
    op(type="model_load", model="haas-ja", language="en"); ok(got[1] not in L.JA_ONLY, "日文專用模型遇到其他語言要換掉")
    s = type("S", (), dict(closed=False))(); L.SESSIONS.add(s); n = len(got); ok(op(type="model_load", model="medium")["ok"], "字幕進行中"); eq(len(got), n, "字幕進行中不換模型"); L.SESSIONS.discard(s)
    V = L.vocal_sep; V.available = lambda: (True, ""); V.Separator = lambda log: types.SimpleNamespace(device="CPU")
    V._SEP["err"] = "上次失敗"; ok(op(type="sep_load")["ok"], "失敗過也能再試"); eq(L.sep_status()["device"], "CPU")
    ok(op(type="sep_unload")["ok"], "卸載"); eq(L.sep_status()["device"], None, "已卸載"); eq(L.MODEL["name"], got[-1], "不影響辨識模型")
    V.available = lambda: (False, "還沒下載"); r = op(type="sep_load"); ok(not r["ok"] and "還沒下載" in r["error"], f"沒安裝 {r}")
    # 實際開服務,用 WebSocket 送指令
    from websockets.sync.client import connect
    port = free_ports(); d, env = caption_server_dir(port); p = subprocess.Popen([sys.executable, "live_caption_server.py"], cwd=d, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    def ask():
        try:
            with connect(f"ws://127.0.0.1:{port}", open_timeout=2) as w:
                w.recv(timeout=3); out = []
                for t in ("sep_load", "sep_unload"): w.send(json.dumps(dict(type=t, req=7))); r = json.loads(w.recv(timeout=5)); out.append((r["type"], r["ok"], r["req"]))
                return out
        except OSError: return None
    try: eq(until(ask, "字幕服務啟動", 20), [("model", False, 7), ("model", True, 7)], "沒安裝模型時的回覆")
    finally: p.kill(); p.wait()


def test_dict():
    """修正字典:替換、正規式、術語表與遊戲名詞的讀寫"""
    L = module()
    r = L.dict_op(dict(type="dict_save", name="甲", text="えぺ => APEX\nre:(\\d+)点 => \\1分\n+ぺこら\n", terms="ぺこら => 佩克拉\n", games="[遊戲 ELDEN RING|エルデン]\n褪せ人 => 褪色者\n"))
    ok(r.get("ok"), f"儲存字典 {r}"); d = L.dict_op(dict(type="dict_read", name="甲")); ok("APEX" in d["text"] and "佩克拉" in d["terms"] and "褪色者" in d["games"], "讀回字典")
    s = L.DictStack("甲", []) if hasattr(L, "DictStack") else None; rules, hot = s.get()
    eq(L.apply_dict("えぺで100点", rules), "APEXで100分"); ok("ぺこら" in hot, "熱詞")


def test_idle():
    """閒置關閉:只來看狀態的連線不算使用,有送指令的才算"""
    from websockets.sync.client import connect
    from websockets.exceptions import InvalidStatus
    def run(use):
        port = free_ports(); d, env = caption_server_dir(port)
        with open(os.path.join(d, "out.txt"), "w") as o:
            p = subprocess.Popen([sys.executable, "live_caption_server.py", "--idle-exit", "0.1"], cwd=d, env=env, stdout=o, stderr=subprocess.STDOUT)
        def hit():
            try:
                with connect(f"ws://127.0.0.1:{port}", open_timeout=2) as w:
                    h = json.loads(w.recv(timeout=3)); eq(h["type"], "hello")
                    if use: w.send(json.dumps(dict(type="convert", text="a", req=1))); w.recv(timeout=3)
                return True
            except OSError: return False
            except InvalidStatus as e:
                if e.response.status_code == 503: return False   # 服務正在關閉的瞬間會回 503,等於連不上;其他代碼仍算失敗
                raise
        try:
            until(hit, "字幕服務啟動:" + open(os.path.join(d, "out.txt"), encoding="utf-8", errors="replace").read()[-300:], 20); t = time.time()
            while time.time() - t < 18 and p.poll() is None: hit(); time.sleep(2)
            return p.poll() is None
        finally:
            if p.poll() is None: p.kill()
            p.wait()
    eq(run(False), False, "只看狀態時應該自動關閉"); eq(run(True), True, "使用中不應該關閉")
