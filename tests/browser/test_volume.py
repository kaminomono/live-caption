# -*- coding: utf-8 -*-
# 固定音量(v2.6.0):直接在網頁裡調整影片的聲音、頻道 > 網站 > 所有網頁、設定頁
import base64, http.server, os, threading
from lib import eq, ok, until

CSP = "script-src 'nonce-abc'; worker-src 'none'; object-src 'none'"
# 沒有開放跨網域的影片、跨網域的影片伺服器
PAGE = """<title>v</title><body>影片<br><video id=v loop width=320 height=180></video>"""


def wav(sec, db=-8, hz=1000, sr=8000):
    """正弦波 WAV(<video> 也能播放)"""
    import math, struct
    one = [int(32767 * 10 ** (db / 20) * math.sin(2 * math.pi * hz * i / sr)) for i in range(sr)]
    d = struct.pack("<%dh" % sr, *one) * sec
    return b"RIFF" + struct.pack("<I", 36 + len(d)) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 1, sr, sr * 2, 2, 16) + b"data" + struct.pack("<I", len(d)) + d


LONG, CLIP = wav(90), wav(20)


class Site:
    """同一台電腦上的兩個網域(127.0.0.1 與 localhost),假裝成不同網站"""
    def __init__(self):
        class H(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"
            def do_GET(s):
                p = s.path.split("?")[0]
                if p.endswith(".wav"): b, t = (CLIP if "clip" in p else LONG), "audio/wav"
                else: b, t = PAGE.encode(), "text/html; charset=utf-8"
                r = s.headers.get("Range"); a = 0
                if r and t == "audio/wav": a = int(r.split("=")[1].split("-")[0] or 0)
                s.send_response(206 if r and t == "audio/wav" else 200); s.send_header("Content-Type", t); s.send_header("Accept-Ranges", "bytes")
                if r and t == "audio/wav": s.send_header("Content-Range", f"bytes {a}-{len(b) - 1}/{len(b)}")
                s.send_header("Content-Length", str(len(b) - a)); s.send_header("Content-Security-Policy", CSP); s.end_headers()
                try: s.wfile.write(b[a:])
                except OSError: pass
            def log_message(s, *a): pass
        self.h = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H); self.port = self.h.server_port
        threading.Thread(target=self.h.serve_forever, daemon=True).start()
    def url(self, p="a", host="127.0.0.1"): return f"http://{host}:{self.port}/{p}"


def play(b, url, src="long.wav", click=True):
    pg = b.watch(b.c.new_page()); pg.goto(url)
    if click: pg.mouse.click(5, 5)
    pg.evaluate("s => { v.src = s; return v.play().catch(() => {}); }", src); return pg


def info(b, pg):
    return b.js("t => levelInfo(t)", b.tab(pg)) or {}


def state(b, pg): pg.wait_for_timeout(100); return info(b, pg).get("state")


def sound(b, pg):
    """喇叭實際聽到的響度:網頁裡的量測 + 調整量(重新整理前固定是 -8 dB 的正弦波)"""
    i = info(b, pg); return None if i.get("gain") is None else i["lufs"] + i["gain"]


def capfail(b): b.js("() => { self.__cap = 0; levelSet = async () => { __cap++; return { ok: true, level: { on: true, target: -18, mode: 'std' } }; }; }")


def test_volume_all(b):
    """所有網頁:開啟影片就自動壓低,不用點擴充功能;短影音不處理;關掉就回到原本的音量"""
    s = Site(); pg = play(b, s.url()); pg.wait_for_timeout(500); ok(info(b, pg).get("gain") is None, "沒開時不處理")
    b.set(volAll=dict(on=True, target=-18, mode="std")); until(lambda: state(b, pg) == "ok", "開啟後馬上套用"); until(lambda: pg.wait_for_timeout(200) or abs((sound(b, pg) or 0) + 14) < 1.5, "壓到目標附近", 8)
    c = play(b, s.url("c"), "clip.wav"); until(lambda: state(b, c) == "short", "短影音"); ok(info(b, c).get("gain") is None, "短影音不處理"); c.close()
    b.set(volAll=dict(on=False, target=-18, mode="std")); until(lambda: pg.wait_for_timeout(100) or abs(info(b, pg)["gain"]) < .3, "關閉後回到原本的音量")


def test_volume_slider(b):
    """網頁自己的音量滑桿照樣有效:調小不會被拉大;靜音、暫停不出錯"""
    b.set(volAll=dict(on=True, target=-18, mode="std")); s = Site(); pg = play(b, s.url()); until(lambda: state(b, pg) == "ok" and abs((sound(b, pg) or 0) + 14) < 1.5, "套用", 10)
    g = info(b, pg)["gain"]; pg.evaluate("v.volume = .25"); pg.wait_for_timeout(2500); i = info(b, pg); ok(abs(i["gain"] - g) < 1 and abs(i["lufs"] + 8) < 1, f"滑桿調小後量到的響度與調整量不變:{i}")
    eq(pg.evaluate("v.volume"), .25, "不會改網頁的滑桿"); pg.evaluate("v.muted = true"); pg.wait_for_timeout(500); pg.evaluate("v.muted = false; v.pause()"); eq(state(b, pg), "ok")


def test_volume_rules(b):
    """頻道 > 網站 > 所有網頁;關閉也算;子網域;頻道可以用名稱比對;以前記在頻道清單的網站搬過去"""
    w = lambda url, t=99999: (lambda r: [r["level"]["on"], r["level"]["target"], r["from"]])(b.js("([t, u]) => levelWant(t, u)", [t, url])); lv = lambda on, t: dict(on=on, target=t, mode="std")
    eq(w("https://a.example/x")[0::2], [False, ""]); b.set(volAll=lv(True, -20)); eq(w("https://a.example/x"), [True, -20, "all"])
    b.set(volSites=[dict(host="a.example", **lv(True, -16)), dict(host="no.a.example", **lv(False, -16)), dict(host="twitch.tv", **lv(True, -22))])
    eq([w("https://www.a.example/"), w("https://m.a.example/"), w("https://no.a.example/"), w("https://ba.example/")], [[True, -16, "site"], [True, -16, "site"], [False, -16, "site"], [True, -20, "all"]])
    b.set(volChans=[dict(site="twitch", ids=["foo"], name="foo", **lv(False, -18)), dict(site="youtube", ids=["某頻道"], name="某頻道", **lv(True, -12))]); eq([w("https://www.twitch.tv/foo"), w("https://www.twitch.tv/bar")], [[False, -18, "chan"], [True, -22, "site"]])
    b.js("() => { self.__rc = readChan; readChan = async () => ({ site: 'youtube', ids: ['@abc', 'UCx'], names: ['某頻道'] }); }"); eq(w("https://www.youtube.com/watch?v=1"), [True, -12, "chan"], "用名稱比對")
    eq([x["level"]["on"] for x in [b.js("o => levelWant(1, 'https://www.youtube.com/', 1)", 0)]], [True]); eq(b.js("hostOf('file:///c:/x')"), "")


def test_volume_popup(b):
    """工具列選單:能在網頁裡調整時不擷取分頁,記到網站;不能處理的影片改用擷取;讀不到頻道只用在分頁"""
    capfail(b); s = Site(); pg = play(b, s.url()); t = b.tab(pg); r = b.send(dict(type="levelSet", tabId=t, level=dict(on=True, target=-20, mode="std")))
    eq([r["from"], r["host"]], ["site", "127.0.0.1"]); until(lambda: state(b, pg) == "ok", "套用"); eq(b.js("__cap"), 0, "不擷取"); eq([(x["host"], x["on"], x["target"]) for x in b.get("volSites")["volSites"]], [("127.0.0.1", True, -20)])
    eq(b.send(dict(type="levelGet", tabId=t))["page"], "ok"); eq(b.js("([t, u]) => levelStart(t, u)", [t, s.url()]), None, "開始字幕時不重複套用")
    # 影片檔在別的網域、沒有開放:接上會沒有聲音,所以不接
    x = play(b, s.url("x"), s.url("long.wav", "localhost")); until(lambda: state(b, x) == "bad", "不能處理"); ok(info(b, x).get("gain") is None, "沒有接上"); eq(b.js("__cap"), 0, "不會自己擷取")
    eq(b.send(dict(type="levelGet", tabId=b.tab(x))).get("auto"), True, "打開選單就改用擷取"); eq(b.js("__cap"), 1)
    # 已經接上的影片換成不能處理的來源:提示並記住網站
    pg.evaluate("u => { v.src = u; return v.play().catch(() => {}); }", s.url("long.wav", "localhost")); until(lambda: pg.wait_for_timeout(100) or b.get("volBad").get("volBad") == ["127.0.0.1"], "記住網站"); ok("重新整理" in pg.inner_text("body"), "提示")
    pg.reload(); pg.mouse.click(5, 5); pg.evaluate("v.src = 'long.wav'; v.play()"); until(lambda: state(b, pg) == "bad", "之後改用擷取")


def test_volume_options(b):
    """設定頁:新增、修改、刪除網站與頻道;跟工具列選單互相更新"""
    b.js("async () => { await chrome.storage.local.set({ volChans: [{ site: 'other', ids: ['old.example'], name: 'old.example', on: true, target: -15, mode: 'std' }] }); }")
    pg = b.open("options.html#volume"); pg.wait_for_timeout(600); ok(pg.evaluate("document.getElementById('volume').getBoundingClientRect().top < 200"), "直接捲到固定音量")
    b.set(volChans=[]); G = lambda: b.get("volAll", "volSites", "volChans"); rows = lambda k: pg.eval_on_selector_all(f"#{k} .vName", "a => a.map(e => e.textContent)")
    pg.check("#volAllOn"); until(lambda: pg.wait_for_timeout(50) or G()["volAll"]["on"], "所有網頁"); pg.fill("#volAll_ .vT", "-99"); pg.press("#volAll_ .vT", "Tab"); until(lambda: pg.wait_for_timeout(50) or G()["volAll"]["target"] == -30, "超出範圍")
    pg.fill("#volSiteIn", "xx"); pg.click("#volSiteAdd"); ok("網域" in pg.inner_text("#volSiteMsg"), "提示格式"); pg.fill("#volSiteIn", "https://www.Nicovideo.jp/watch/1"); pg.press("#volSiteIn", "Enter"); until(lambda: pg.wait_for_timeout(50) or rows("volSites_") == ["nicovideo.jp"], "新增網站")
    for t in ("https://www.youtube.com/@Abc/streams", "https://www.twitch.tv/foo?x=1"): pg.fill("#volChanIn", t); pg.click("#volChanAdd"); pg.wait_for_timeout(200)
    pg.fill("#volChanIn", "https://www.youtube.com/watch?v=1"); pg.click("#volChanAdd"); ok("不是頻道網址" in pg.inner_text("#volChanMsg"), "提示格式"); pg.fill("#volChanIn", "某頻道"); pg.select_option("#volChanSite", "youtube"); pg.click("#volChanAdd")
    until(lambda: pg.wait_for_timeout(50) or [(c["site"], c["ids"]) for c in G()["volChans"]] == [("youtube", ["某頻道"]), ("twitch", ["foo"]), ("youtube", ["abc"])], "新增頻道"); pg.select_option("#volChans_ .vRow:nth-child(2) .vOn", "0"); until(lambda: pg.wait_for_timeout(50) or not G()["volChans"][1]["on"], "不使用")
    pg.select_option("#volChans_ .vRow:nth-child(1) .vMode", "strong"); until(lambda: pg.wait_for_timeout(50) or G()["volChans"][0]["mode"] == "strong", "模式"); pg.click("#volChans_ .vRow:nth-child(3) button"); until(lambda: pg.wait_for_timeout(50) or len(rows("volChans_")) == 2, "刪除")
    if os.environ.get("LC_SHOT"): pg.set_viewport_size(dict(width=1140, height=820)); pg.evaluate("document.getElementById('volume').scrollIntoView()"); pg.wait_for_timeout(200); pg.screenshot(path=os.environ["LC_SHOT"])


def test_volume_move(b):
    """以前記在頻道清單的其他網站搬到網站清單"""
    b.set(volChans=[dict(site="other", ids=["old.example"], name="old.example", on=True, target=-15, mode="std"), dict(site="twitch", ids=["a"], name="a", on=True, target=-18, mode="std")]); b.js("levelMove()"); g = b.get("volSites", "volChans")
    eq(g["volSites"], [dict(host="old.example", on=True, target=-15, mode="std")]); eq([c["site"] for c in g["volChans"]], ["twitch"])
