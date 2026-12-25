# -*- coding: utf-8 -*-
# 各網站(用模擬的頁面結構;真網站改版測不到):聊天室、留言、貼文按鈕、YouTube 字幕模式
import json
from lib import eq, ok, until

YT = """<yt-live-chat-header-renderer><div id="action-buttons"></div></yt-live-chat-header-renderer><div id=list>
<yt-live-chat-text-message-renderer><span id="message">今日も可愛い<img alt="🐰" src="x.png">ですね</span></yt-live-chat-text-message-renderer>
<yt-live-chat-text-message-renderer><span id="message">今天好可愛</span></yt-live-chat-text-message-renderer>
<yt-live-chat-text-message-renderer is-deleted><span id="message">消されたメッセージです</span></yt-live-chat-text-message-renderer></div>"""
TC = '<div class="tw-comment-list-view"><div class="tw-comment-item"><div class="tw-comment-item-comment">こんばんは、配信ありがとう</div></div></div>'
TW = """<div class="stream-chat-header"><h4>實況聊天室</h4></div><div class="chat-line__message"><span data-a-target="chat-line-message-body"><span class="text-fragment">このゲーム面白いですね</span></span></div>"""
BOXES = "[...document.querySelectorAll('.lc-ctr')].map(e => e.textContent)"
text = lambda pg: pg.evaluate("document.body.innerText")


def chat(b, url, html, want, new):
    b.set(chatTr=True, chatMode="auto", chatRate=10); pg = b.site(url, html); pg.wait_for_timeout(500); ok("譯<" not in text(pg), "分頁還沒開啟時不翻"); b.reqs()
    b.send(dict(type="chatTabSet", tabId=b.tab(pg), on=True)); until(lambda: pg.wait_for_timeout(80) or want in text(pg), f"出現譯文 {want}", 10)
    pg.evaluate(new); until(lambda: pg.wait_for_timeout(80) or "譯<新しいメッセージです>" in text(pg), "新訊息也會翻", 10)
    n = b.reqs(); b.send(dict(type="chatTabSet", tabId=b.tab(pg), on=False)); until(lambda: pg.wait_for_timeout(80) or "譯<" not in text(pg), "關閉後清掉譯文"); return pg, n


def test_chat_youtube(b):
    """YouTube 聊天室:自動翻譯,目標語言與已刪除的不翻,原文不變"""
    pg, r = chat(b, "https://www.youtube.com/live_chat?v=a", YT, "可愛い", "document.querySelector('#list').insertAdjacentHTML('beforeend', '<yt-live-chat-text-message-renderer><span id=message>新しいメッセージです</span></yt-live-chat-text-message-renderer>')")
    s = json.dumps(r, ensure_ascii=False); ok("今天好可愛" not in s and "消された" not in s, "不該送出的訊息"); ok(pg.query_selector("#message img"), "原文的貼圖保留"); eq(len(r), 2)


def test_chat_twitcasting(b):
    """TwitCasting 聊天室"""
    chat(b, "https://twitcasting.tv/someone", TC, "譯<こんばんは、配信ありがとう>", "document.querySelector('.tw-comment-list-view').insertAdjacentHTML('beforeend', '<div class=tw-comment-item><div class=tw-comment-item-comment>新しいメッセージです</div></div>')")


def test_chat_twitch(b):
    """Twitch 聊天室"""
    chat(b, "https://www.twitch.tv/someone", TW, "譯<このゲーム面白いですね>", "document.body.insertAdjacentHTML('beforeend', '<div class=chat-line__message><span data-a-target=chat-line-message-body><span class=text-fragment>新しいメッセージです</span></span></div>')")


def test_posts(b):
    """X、Threads、Bluesky、YouTube 留言:出現「譯」按鈕,點了才翻,不會觸發頁面的點擊"""
    for url, html, sel in (
        ("https://x.com/a", '<article onclick="window.nav=1"><div dir="auto" class="x whitespace-pre-wrap"><span>新しいゲームを始めます！</span></div></article><article><div dir="auto" class="x whitespace-pre-wrap"><span>今天天氣很好</span></div></article>', "article"),
        ("https://www.threads.com/@a", '<div data-pressable-container onclick="window.nav=1"><a><span dir="auto"><span>帳號のなまえ</span></span></a><span dir="auto"><span>新しいゲームを始めます！</span></span></div>', "[data-pressable-container]"),
        ("https://bsky.app/profile/a", '<div onclick="window.nav=1"><div data-testid="postText">新しいゲームを始めます！</div></div>', "body > div"),
        ("https://www.youtube.com/watch?v=c", '<ytd-comment-view-model><div id="expander"><span id="content-text">新しいゲームを始めます！</span></div></ytd-comment-view-model>', "body")):
        pg = b.site(url, "<title>t</title>" + html); b.reqs(); find = "(() => [...document.querySelectorAll('button, [role=button], span, a, div')].filter(e => e.childElementCount === 0 && e.textContent.trim() === '譯'))()"
        until(lambda: pg.wait_for_timeout(80) or pg.evaluate(find + ".length") == 1, f"{url} 剛好一個「譯」按鈕"); eq(b.reqs(), [], "沒點不翻")
        pg.evaluate(find + "[0].click()"); until(lambda: pg.wait_for_timeout(80) or "譯<新しいゲームを始めます！>" in text(pg), f"{url} 的譯文"); eq(pg.evaluate("window.nav || 0"), 0, "不應該開啟貼文")


CC = """<title>影片</title><div id="movie_player" class="html5-video-player" style="position:relative;width:640px;height:360px"><video style="width:640px;height:360px"></video></div><script>
const p = document.getElementById('movie_player'), T = [{ languageCode: 'ja', kind: 'asr', name: { simpleText: '日文(自動)' } }, { languageCode: 'ja', name: { simpleText: '日文' } }];
window.seek = v => { p.querySelector('video').currentTime = v; };
p.getPlayerResponse = () => ({ videoDetails: { videoId: 'ccvideo', title: '影片', isLive: false }, captions: { playerCaptionsTracklistRenderer: { captionTracks: T } } });
p.loadModule = p.unloadModule = () => {}; p.getOption = (m, k) => k === 'tracklist' ? T : {};
p.setOption = (m, k, t) => fetch('/api/timedtext?v=ccvideo&lang=' + t.languageCode + (t.kind ? '&kind=' + t.kind : ''));
</script>"""


def test_cc(b):
    """YouTube 字幕模式:用人工字幕、依影片時間顯示譯文、寫進歷史、可停止"""
    ev = json.dumps(dict(events=[dict(tStartMs=i * 5000, dDurationMs=4500, segs=[dict(utf8=f"{i + 1}番目の字幕です")]) for i in range(12)]))
    seen = []
    b.c.route("https://www.youtube.com/**", lambda r: (seen.append(r.request.url), r.fulfill(status=200, content_type="application/json", body=ev))[1] if "timedtext" in r.request.url else r.fulfill(status=200, content_type="text/html; charset=utf-8", body=CC))
    pg = b.watch(b.c.new_page()); pg.goto("https://www.youtube.com/watch?v=ccvideo"); pg.wait_for_timeout(500); t = b.tab(pg); b.set(ccMode=True, archiveOn=False)
    r = b.send(dict(type="start", tabId=t)); ok(r["ok"], f"開始字幕 {r}"); st = b.send(dict(type="getState")); eq((st["status"], st["mode"]), ("running", "cc")); ok("人工字幕" in st["text"] and "12 句" in st["text"], st["text"]); ok("kind=asr" not in seen[-1], "人工字幕優先")
    shown = lambda s: until(lambda: pg.wait_for_timeout(80) or s in pg.evaluate("[...document.querySelectorAll('.lc-tr')].map(e => e.textContent).join()"), "顯示 " + s, 10)
    pg.evaluate("seek(1)"); shown("譯<1番目の字幕です>"); pg.evaluate("seek(51)"); shown("譯<11番目の字幕です>"); ok(len(b.send(dict(type="getHistory", tabId=t))) >= 11, "寫進歷史紀錄")
    ok(pg.query_selector("#lc-hide-native-cc"), "隱藏原本的字幕"); b.set(ccHideNative=False); until(lambda: pg.wait_for_timeout(80) or not pg.query_selector("#lc-hide-native-cc"), "設定即時套用")
    b.send(dict(type="stop")); eq(b.send(dict(type="getState"))["status"], "idle")


# 兩部影片(v1、v2),go() 模擬 YouTube 不重新載入就換影片
CC2 = """<title>影片</title><div id="movie_player"><video style="width:640px;height:360px"></video></div><script>
let cur = 'v1'; const p = document.getElementById('movie_player'), T = [{ languageCode: 'ja', name: { simpleText: '日文' } }];
p.getPlayerResponse = () => ({ videoDetails: { videoId: cur, title: cur, isLive: false }, captions: { playerCaptionsTracklistRenderer: { captionTracks: T } } });
p.loadModule = p.unloadModule = () => {}; p.getOption = (m, k) => k === 'tracklist' ? T : {};
p.setOption = (m, k, t) => fetch('/api/timedtext?v=' + cur + '&lang=' + t.languageCode);
window.go = v => { cur = v; history.pushState(0, '', '/watch?v=' + v); document.dispatchEvent(new Event('yt-navigate-finish')); };
</script>"""


def test_cc_switch(b):
    """YouTube 字幕模式:翻譯到一半換影片,歷史紀錄只有新影片的句子,而且沒有漏"""
    ev = lambda v: json.dumps(dict(events=[dict(tStartMs=i * 5000, dDurationMs=4500, segs=[dict(utf8=f"{v}の{i + 1}番目です")]) for i in range(12)]))
    b.c.route("https://www.youtube.com/**", lambda r: r.fulfill(status=200, content_type="application/json", body=ev("v2" if "v=v2" in r.request.url else "v1")) if "timedtext" in r.request.url else r.fulfill(status=200, content_type="text/html; charset=utf-8", body=CC2))
    pg = b.watch(b.c.new_page()); pg.goto("https://www.youtube.com/watch?v=v1"); pg.wait_for_timeout(500); t = b.tab(pg); b.set(ccMode=True, archiveOn=False)
    b.js("() => { const f = self.fetch; self.fetch = async (u, o) => { if (/chat.completions/.test(u)) await new Promise(r => setTimeout(r, 600)); return f(u, o); }; }")     # 模型翻一句要 0.6 秒
    hist = lambda: [e["text"] for e in b.send(dict(type="getHistory", tabId=t))]
    r = b.send(dict(type="start", tabId=t)); ok(r["ok"], f"開始字幕 {r}"); until(lambda: pg.wait_for_timeout(20) or hist(), "第一部翻了一句", 10)
    pg.evaluate("go('v2')"); until(lambda: pg.wait_for_timeout(80) or "v2の12番目です" in hist(), "第二部翻到最後一句", 20)
    eq(b.send(dict(type="getState"))["title"], "v2"); eq(sorted(hist()), sorted(f"v2の{i + 1}番目です" for i in range(12)), "第二部的歷史紀錄")
