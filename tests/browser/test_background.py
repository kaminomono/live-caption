# -*- coding: utf-8 -*-
# 背景程式:訊息權限、設定保護、存檔流程、快取、連線與逾時
import re
from lib import eq, ok, until

PAGE = '<title>t</title><body style="height:900px"><textarea id=a style="margin:200px;width:300px;height:80px"></textarea>'


def isolated(b, pg):
    """回傳在網頁的擴充功能環境(content script)執行 JS 的函式"""
    d = b.c.new_cdp_session(pg); ctx = []; d.on("Runtime.executionContextCreated", lambda e: ctx.append(e["context"])); d.send("Runtime.enable")
    until(lambda: pg.wait_for_timeout(50) or [c for c in ctx if "chrome-extension" in c.get("origin", "")], "網頁裡的程式載入")
    cid = [c for c in ctx if "chrome-extension" in c.get("origin", "")][-1]["id"]
    def ev(e):
        r = d.send("Runtime.evaluate", dict(expression=e, contextId=cid, awaitPromise=True, returnByValue=True))
        return "例外" if "exceptionDetails" in r else r["result"].get("value")
    return ev


def test_access(b):
    """網頁裡的程式讀不到金鑰、不能下啟動 / 存檔等指令;擴充功能頁面可以"""
    b.set(apiKeyOpenai="secret", fontSize=31); ev = isolated(b, b.site("https://lc-test.example/", PAGE)); b.native()
    eq(ev("chrome.storage.local.get('apiKeyOpenai').then(r => JSON.stringify(r))"), "例外", "直接讀設定")
    send = lambda m: ev(f"chrome.runtime.sendMessage({m}).then(r => JSON.stringify(r))")
    for t in ("nativeCmd", "runUpdate", "arch", "archOpen", "serverStart", "serverShutdown", "llamaStart", "llamaStop", "getHistory", "clearHistory", "getState", "start", "stop", "testTranslate", "termAiCall", "apiModels"):
        ok("不允許" in (send(f"{{type:'{t}',tabId:1,msg:{{cmd:'x'}}}}") or ""), f"{t} 應該擋下")
    ok("不允許" in send("{from:'offscreen',type:'ended',text:'x'}"), "冒充 offscreen 應該擋下"); eq(b.native(), [], "啟動器不應該被呼叫")
    c = send("{type:'cfgGet'}"); ok("secret" not in c and '"fontSize":31' in c, "只給顯示用的設定")
    send("{type:'cfgSet',c:{llamaCmd:'calc',overlay:'x',floatRect:{x:1},pipW:500}}"); eq(b.get("llamaCmd", "overlay", "floatRect", "pipW"), dict(pipW=500), "只能改允許的項目")
    eq(sorted(b.js("Object.keys(CMD).filter(k => CMD[k].page)")), sorted("cfgGet cfgSet contentHello ccTranslate ccNavigate chatTabGet chatTabSet chatTr qt qtTabGet qtTabSet qtLoading qtOpenPage qtBallSet".split()), "網頁裡的程式能用的指令(新增時要確認不會洩漏金鑰、啟動程式或讀寫檔案)")
    eq(b.send(dict(type="nativeCmd", msg=dict(cmd="gpu_info")))["ok"], True, "擴充功能頁面可以使用"); eq([m["cmd"] for m in b.native()], ["gpu_info"])


def begin(b, url="https://www.youtube.com/watch?v=aaa"):
    b.set(archiveOn=True, archiveSrt=True, archiveLoad=False, translate=False); t = b.tab(b.page)
    b.js("async ([t, u]) => { await setState({ tabId: t, status: 'running', mode: 'audio' }); archBegin(t, u, '標題', await lcLoad()); }", [t, url]); return t


def saved(b):
    r = b.arch.search(dict(dir=b.archive_root)); return {"/".join(i["rel"]): i["lines"] for i in r["items"]}


ADD = "([t, a, n]) => histUpdate(t, h => { for (let i = a; i < a + n; i++) h.push({ id: i, t: Date.now(), start: i, end: i + 1, text: '第' + i + '句', tr: 'x' }); })"


def test_archive_long(b):
    """長直播:超過 3000 句,存檔仍從第 1 句開始;清除面板不影響存檔"""
    t = begin(b)
    for a in range(1, 3401, 850): b.js(ADD, [t, a, 850]); b.js("archFlush()")
    eq(saved(b), {"youtube/aaa": 3400}); eq(len(b.send(dict(type="getHistory", tabId=t))), 3000, "面板保留的句數")
    b.send(dict(type="clearHistory", tabId=t)); b.js(ADD, [t, 3401, 2]); b.js("archFlush()"); eq(saved(b), {"youtube/aaa": 3402}, "清除面板後")


def test_archive_flow(b):
    """存檔:只送有變動的、失敗會重試、不會同時寫、換影片分開存"""
    t = begin(b); b.js(ADD, [t, 1, 2]); b.js("archFlush()"); b.native(); b.js("archFlush()"); eq([m for m in b.native() if m["cmd"] == "arch_put"], [], "沒有變動就不存")
    b.arch_fail = 1; b.js(ADD, [t, 3, 2]); b.js("archFlush()"); eq(saved(b), {"youtube/aaa": 2}); b.js("Promise.all([archFlush(), archFlush(), archFlush()])"); eq(saved(b), {"youtube/aaa": 4}, "失敗後重試")
    b.js("t => { histUpdate(t, h => h.push({ id: 9, t: Date.now(), start: 9, end: 10, text: '翻譯中', tr: null })); return histUpdate(t, h => { h[0].tr = '改過'; }); }", t); b.native(); b.js("archFlush(arch, true)")
    eq([[e["id"] for e in m["put"]] for m in b.native() if m["cmd"] == "arch_put"], [[1]], "定時存檔略過還在翻譯的"); ok(not b.arch_overlap, "同時寫同一個檔案")


def test_idle_model(b):
    """字幕中斷(不是按停止)也會排本機模型的閒置關閉"""
    b.set(llamaAutoStart=True, idleMin=5); begin(b); b.js("chrome.alarms.clear('llamaIdle')")
    b.tell(dict({"from": "offscreen"}, type="ended", text="分頁音訊已中斷", busy=True))
    until(lambda: b.js("chrome.alarms.get('llamaIdle').then(a => !!a)"), "排了閒置關閉"); eq(b.send(dict(type="getState"))["status"], "idle")


def test_echo(b):
    """字幕的前文去重複不影響留言翻譯"""
    t = begin(b); b.set(translate=True)
    b.js("() => { const f = self.fetch; self.fetch = async (u, o) => { await f(u, o); return new Response(JSON.stringify({ choices: [{ message: { content: __t.say } }] }), { status: 200 }); }; __t.say = '謝謝大家'; }")
    b.tell(dict({"from": "offscreen"}, type="final", id=1, text="みんなありがとうございます", lang="ja", start=1, end=2)); until(lambda: any(m["type"] == "entry-update" for m in b.heard()), "字幕翻譯")
    b.js("__t.say = '謝謝大家的禮物'"); eq(b.send(dict(type="chatTr", kind="comment", text="みんなプレゼントありがとう超うれしい", manual=True))["tr"], "謝謝大家的禮物")


def test_cache(b):
    """翻譯快取:改樣式不清,改翻譯設定才清"""
    q = lambda: (b.reqs(), b.send(dict(type="chatTr", kind="comment", text="今日もいい天気ですね", manual=True)), len(b.reqs()))[2]
    eq([q(), q()], [1, 0], "第二次用快取")
    for k in (dict(fontSize=40), dict(qtBallPos={"a": [1, 2]}), dict(archiveDays=9)): b.set(**k); b.page.wait_for_timeout(80); eq(q(), 0, f"{k} 不應該清快取")
    for k in (dict(llamaPrompt="x"), dict(targetLang="en"), dict(shortPhrases=False), dict(dict="x")): b.set(**k); b.page.wait_for_timeout(80); eq(q(), 1, f"{k} 應該清快取")


def test_convert(b):
    """簡轉繁:共用一條連線;服務沒開時不會每句都等"""
    b.set(s2tPost=True); f = b.caption(); n = [0]
    def tr():
        n[0] += 1; return b.send(dict(type="chatTr", kind="comment", text=f"今日は{n[0]}回目の配信です", manual=True))["tr"]
    for _ in range(4): ok(tr().startswith("繁"), "有轉換")
    eq(f.conns, 1, "連線次數"); f.close(); b.js("conv.ws && conv.ws.close()"); b.page.wait_for_timeout(200)
    ok(not tr().startswith("繁"), "服務沒開時用原文"); b.js("() => { __t.W = self.WebSocket; __t.n = 0; self.WebSocket = class extends __t.W { constructor(u) { super(u); __t.n++; } }; }"); tr(); tr(); eq(b.js("__t.n"), 0, "連不上時先暫停")


def test_timeout(b):
    """Google 翻譯沒有回應時會放棄,不會卡住後面的"""
    b.set(engine="google"); b.js("() => { __t.googleHang = true; const t = AbortSignal.timeout.bind(AbortSignal); AbortSignal.timeout = () => t(300); }")
    ok("逾時" in b.send(dict(type="chatTr", kind="comment", text="返事がありません", manual=True))["err"], "逾時訊息")
    b.js("__t.googleHang = false"); ok(b.send(dict(type="chatTr", kind="comment", text="今度は返事があります", manual=True))["tr"].startswith("G<"), "之後恢復")


def test_loading(b):
    """點了才翻的:本機模型載入中就等載入完成再翻"""
    b.set(llamaAutoStart=True, llamaLaunch="builtin", llamaModelDir="E:\\m", llamaModelFile="gemma.gguf"); b.js("__t.loading = true"); b.reqs()
    b.page.evaluate("() => { window.__r = null; chrome.runtime.sendMessage({ type: 'qt', kind: 'input', text: '你好嗎', src: 'zh-TW', dst: 'ja' }).then(r => { __r = r; }); }")
    until(lambda: b.send(dict(type="qtLoading"))["n"] > 0, "顯示等待中"); eq([r for r in b.reqs()], [], "載入中不送請求"); b.js("__t.loading = false")
    ok(until(lambda: b.page.evaluate("__r"), "載入完成後翻譯", 15).get("tr"), "有譯文")
