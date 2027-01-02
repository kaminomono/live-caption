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


def test_cut():
    """說話太久被切開:後半段跟正式字幕一起送出,聲音不重疊也不漏掉;自然停頓時不多送"""
    import asyncio, numpy as np
    L = module(); SR = L.SR
    def run(words, sec, partial=True):
        """words = [(開始, 結束)] 秒;聲音的值 = 樣本位置,辨識結果回報那段的起訖"""
        sent, heard, sess = [], [], None
        L.vad_segments = lambda a, *_: [(int(s * SR) - sess.base, int(e * SR) - sess.base) for s, e in words if int(s * SR) >= sess.base and int(e * SR) - sess.base <= len(a)]
        def asr(a, s, final, music=False): heard.append((final, int(a[0]), int(a[-1]) + 1)); return ("正式" if final else "暫定") + str(len(heard)), "ja"
        L.transcribe = asr; L.is_garbage = lambda *a: False; L.suggest_scan = lambda *a: None
        class W:
            async def send(s, m): sent.append(json.loads(m))
        async def go():
            nonlocal sess
            sess = L.Session(W(), dict(partial=partial, max_sec=12, silence_ms=600, agc=False, music=False)); sess.keep_clip = lambda *_: None
            sess.buf = np.arange(int(sec * SR), dtype=np.float64); t = asyncio.ensure_future(L.processor(sess)); await asyncio.sleep(.6); sess.closed = True; await t
        asyncio.run(go()); return [m for m in sent if m["type"] in ("final", "partial")], heard
    m, h = run([(.5, 8), (8.3, 12.6)], 12.7); eq([(x["type"], x["id"]) for x in m[:2]], [("final", 1), ("partial", 2)], "正式字幕後馬上有後半段")
    f = next(x for x in h if x[0]); r = next(x for x in h if not x[0]); eq(f[2], r[1], "前後兩段剛好接上"); ok(abs(f[2] / SR - 8.15) < .01, f"停頓各分一半 {f}")
    m, h = run([(.5, 8)], 8.8); eq([x["type"] for x in m], ["final"], "自然停頓"); eq(h[0][2], int(8.2 * SR), "結尾多留 0.2 秒")
    m, h = run([(.5, 8), (8.3, 12.6)], 12.7, partial=False); eq([x["type"] for x in m], ["final"], "關閉暫定文字時不多辨識")


def test_more_wait():
    """精準優先:從文字判斷講完了沒(辨識模型自己加的句號不算)"""
    L = module(); w = lambda t, l="ja": L.more_wait(t, l)
    for t in "そうなんだよね。|今日はいい天気ですね。|どうしたの?|そうなの。|行こうかな。|いいかも。|こんにちは。|ハハハハ|すごい。|ありがとう。|うん。|だよね。|見てた。|好きなの。".split("|"): eq(w(t), L.W_DONE, t)
    for t in "今日は。|私が。|それを。|えっと|で。|学校に|友達と。|なんか。|これも。|私の。|僕はね。|家で。|みたいな。|でも。".split("|"): eq(w(t), L.W_OPEN, t)
    for t in "寒いんですけど。|今日は行かないから。|雨だったので。|ですが。|食べて。|寒いし。|行くからね。|で、今日さ。".split("|"): eq(w(t), L.W_CLAUSE, t)
    eq([w("昨日の配信。"), w(""), w("I want to", "en"), w("That's it.", "en"), w("因為", "zh"), w("今天很好。", "zh")], [L.W_NOUN, 0, L.W_OPEN, 0, L.W_OPEN, 0])


def test_precise():
    """精準優先:沒講完就等後半句整句辨識;講完馬上送;最多多等 5 秒;一直講就在換氣處切;聲音不漏不重複;可以隨時開關"""
    import asyncio, types, numpy as np
    L = module(); SR = L.SR
    def run(words, sec, extra=5, off_at=None, lose=None, partial=False):
        """words = [(開始, 結束, 文字)];時間用模擬的。回傳 [(送出時間, 開始, 結束, 文字)]、正式辨識用到的聲音範圍"""
        out, used, sess, pos = [], [], None, 0
        def vad(a, ms, thr):
            # 跟真的一樣:短於 ms/2 的停頓不切開
            r = []
            for s, e, _ in words:
                s, e = int(s * SR) - sess.base, min(int(e * SR) - sess.base, len(a))
                if e <= max(0, s) or (lose and lose(pos / SR, (s + sess.base) / SR)): continue
                if r and s - r[-1][1] < ms / 2000 * SR: r[-1] = (r[-1][0], e)
                else: r.append((max(0, s), e))
            return r
        def asr(a, s, final, music=False):
            x, y = a[0] / SR, (a[-1] + 1) / SR
            if final: used.append((int(a[0]), int(a[-1]) + 1))
            return "".join(t for s, e, t in words if s >= x - .01 and e <= y + .01), "ja"
        L.vad_segments, L.transcribe, L.suggest_scan = vad, asr, lambda *a: None
        L.time = types.SimpleNamespace(time=lambda: 1000 + pos / SR, strftime=lambda *a: "")
        class W:
            async def send(s, m):
                m = json.loads(m)
                if m["type"] == "final": ok(m["whole"] == bool(sess.extra), "標記整句"); out.append((round(pos / SR, 2), m["start"], m["end"], m["text"]))
        class A:
            def __getattr__(s, k): return getattr(asyncio, k)
            async def sleep(s, t):
                nonlocal pos
                if pos >= sec * SR: sess.closed = True; return
                n = int(t * SR); sess.buf = np.concatenate([sess.buf, np.arange(pos, pos + n, dtype=np.float64)]); pos += n
                if off_at and pos >= off_at * SR: sess.extra = L.Session.extra_of(0)
        L.asyncio = A()
        async def go():
            nonlocal sess
            sess = L.Session(W(), dict(partial=partial, language="ja", max_sec=12, silence_ms=600, agc=False, music=False, precise=extra)); sess.keep_clip = lambda *_: None
            await L.processor(sess)
        asyncio.run(go())
        for a, b in zip(used, used[1:]): ok(b[0] >= a[1], f"聲音重複送辨識 {a} {b}")
        for s, e, t in words: ok(any(a <= s * SR + 1 and e * SR <= b + 1 for a, b in used), f"漏掉「{t}」 {used}")
        return [(t, x) for t, _, _, x in out]
    A, B = (1, 1.8, "今日は"), (3, 4.5, "ゲームをします")
    eq([x for _, x in run([A, B], 9, extra=0)], ["今日は", "ゲームをします"], "關閉時照舊"); r = run([A, B], 9); eq([x for _, x in r], ["今日はゲームをします"], "整句一起"); ok(r[0][0] <= 5.5, f"講完馬上送 {r}")
    eq([x for _, x in run([A, B], 9, partial=True)], ["今日はゲームをします"], "有暫定文字時一樣")
    r = run([A], 9); ok(4.2 <= r[0][0] <= 4.8, f"沒有下文時等 2 秒就送 {r}"); r = run([(1, 2, "そうですね")], 6); ok(r[0][0] <= 2.9, f"講完的不等 {r}")
    # 一直沒講完:從第一次停頓算起最多多等 5 秒;切在比較像講完的地方,後面的留給下一句
    W = [(1 + 2 * i, 2 + 2 * i, t) for i, t in enumerate(("昨日買った服が", "安かったんですけど", "ちょっと小さくて", "お店の人に", "聞いてみたら", "交換できるって", "言われました"))]
    r = run(W, 20); eq("".join(x for _, x in r), "".join(x[2] for x in W), "內容完整"); ok(r[0][0] <= 2 + .6 + 5 + .3 and r[0][1].endswith(("けど", "小さくて")), f"5 秒到了就送 {r}"); ok(r[-1][0] <= 15.1, f"最後一句 {r}")
    r = run([(1, 1.3, "で"), (2.4, 9.5, "昨日の話の続きなんですけど"), (10.5, 12, "覚えていますか")], 16); eq(len(r), 1, "很短的開頭話不算等待時間"); eq(r[0][1][0], "で")
    # 一直講沒有停頓:在換氣處(0.25 秒)找講完的地方;找不到就等到上限 + 5 秒
    C = [(1 + 3 * i, 3.75 + 3 * i, t) for i, t in enumerate(("昨日は友達と", "買い物に行きました", "その後は", "ご飯を食べて", "家に帰りました", "楽しかったです"))]
    r = run(C, 24); eq("".join(x for _, x in r), "".join(x[2] for x in C)); ok(r[0][1].endswith("行きました") and r[0][0] <= 11.2, f"講完的換氣處 {r}"); eq(len(r), 3, str(r))
    D = [(1 + 3 * i, 3.75 + 3 * i, t) for i, t in enumerate(("昨日は友達と", "一緒に行った店で", "買った服が", "家の中で", "見つからなくて", "とても困っています"))]
    r = run(D, 24); eq("".join(x for _, x in r), "".join(x[2] for x in D)); ok(r[0][0] <= 1 + 12 + 5 + .5, f"上限 {r}")
    # 隨機的說話與停頓:內容都要完整、順序不變
    import random
    for seed in range(40):
        q, t, ws = random.Random(seed), 1.0, []
        for _ in range(14):
            d = q.uniform(.4, 4); ws.append((round(t, 2), round(t + d, 2), q.choice(["今日は", "行きました", "だけど", "ゲーム", "そうですね", "えっと", "食べて", "私の"]))); t += d + q.choice([.25, .35, .5, .7, 1, 1.5, 2.2, 3])
        r = run(ws, t + 6, partial=seed % 2 == 0); eq("".join(x for _, x in r), "".join(x[2] for x in ws), f"隨機 {seed}")
    # 等待中前半句變成偵測不到、等待中關閉
    eq([x for _, x in run([A, B], 9, lose=lambda now, s: now > 2.8 and s < 2)], ["今日はゲームをします"], "前半句不能丟掉"); eq([x for _, x in run([A, B], 9, off_at=2.9)], ["今日は", "ゲームをします"], "等待中關閉,馬上送出")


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
