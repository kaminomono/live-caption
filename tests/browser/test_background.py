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
    eq(sorted(b.js("Object.keys(CMD).filter(k => CMD[k].page)")), sorted("cfgGet cfgSet contentHello ccTranslate ccNavigate chatTabGet chatTabSet chatTr qt qtTabGet qtTabSet qtLoading qtOpenPage qtBallSet levelPage levelBad".split()), "網頁裡的程式能用的指令(新增時要確認不會洩漏金鑰、啟動程式或讀寫檔案)")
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


def test_lost(b):
    """翻譯漏掉內容:太短的句子不當前文;照抄上一句或短得不正常就不帶前文重翻;正常的不重翻"""
    b.set(translate=True, llamaPreset="plamo", trContext=3, shortPhrases=False); begin(b); b.set(translate=True)
    b.js("""() => { const f = self.fetch; __t.say = []; self.fetch = async (u, o) => { await f(u, o); return new Response(JSON.stringify({ choices: [{ message: { content: __t.say.shift() } }] }), { status: 200 }); }; }""")
    L = "全然今までそんなことなかったのに、今日は転びすぎかもしれない。"
    def tr(text, ctx, *say):
        b.js("([c, s]) => { ctxLines.splice(0, 99, ...c.map(x => ({ src: x[0], tr: x[1] }))); __t.say = s; trCache.clear(); }", [ctx, list(say)]); b.reqs()
        r = b.js("async t => (await translate(t, 'ja', await lcLoad())).tr", text); return r, [[m["content"] for m in q["body"]["messages"]] for q in b.reqs()]
    A, S = ["今日はいい天気ですね", "今天天氣真好"], ["うん。", "嗯。"]
    eq(tr(L, [A, S], "好"*20), ("好"*20, [[*A, L]]), "太短的前文不帶"); eq(tr(L, [A], A[1], "完整的譯文在這裡"), ("完整的譯文在這裡", [[*A, L], [L]]), "照抄上一句")
    eq(tr(L, [A], "嗯。", "完整的譯文在這裡"), ("完整的譯文在這裡", [[*A, L], [L]]), "短得不正常"); eq(tr(L, [A], "對啊,是的", "嗯"), ("對啊,是的", [[*A, L], [L]]), "重翻更短就用原本的")
    eq(len(tr("今日はいい天気だね", [A], A[1])[1]), 1, "意思相同的短句不重翻"); eq(len(tr("ありがとうございます、ありがとうございます。", [A], "謝謝謝謝謝謝")[1]), 1, "正常長度不重翻")


def test_precise(b):
    """精準優先:整句的不再等下一段;選單切換、設定改變時馬上通知字幕服務;連線時帶秒數"""
    b.set(translate=False, segMode="rule", segWait=5); begin(b); b.heard()
    fin = lambda i, **k: b.tell(dict({"from": "offscreen"}, type="final", id=i, text="今日は", lang="ja", start=i, end=i + 1, **k)); got = lambda: sorted({m["id"] for m in b.heard() if m["type"] == "entry-update"})   # 測試用的頁面會收到兩份
    fin(1, whole=True); until(lambda: got() == [1], "整句的馬上處理", 2); fin(2); b.page.wait_for_timeout(1200); eq(got(), [], "一般的照舊等下一段")
    f = b.caption(); off = b.open("offscreen.html"); b.js("() => { hasOffscreen = async () => true; }")
    off.evaluate("u => { settings = { serverUrl: u, precise: true, preciseWait: 7 }; running = true; connect(); }", f"ws://127.0.0.1:{b.ws_port}")
    until(lambda: any(m.get("type") == "start" and m["precise"] == 7 for m in f.msgs), "連線時帶秒數"); pop = b.open("popup.html"); pop.wait_for_timeout(300); eq(pop.input_value("#precise"), "1", "預設精準優先")
    sent = lambda: [m["extra"] for m in f.msgs if m.get("type") == "precise"]
    pop.select_option("#precise", "0"); until(lambda: pop.wait_for_timeout(50) or sent() == [0], "切成快速"); b.set(precise=True, preciseWait=3); until(lambda: pop.wait_for_timeout(50) or sent() == [0, 3], "改秒數")
    off.evaluate("running = false; ws.close()")


def test_cache(b):
    """翻譯快取:改樣式不清,改翻譯設定才清"""
    q = lambda: (b.reqs(), b.send(dict(type="chatTr", kind="comment", text="今日もいい天気ですね", manual=True)), len(b.reqs()))[2]
    eq([q(), q()], [1, 0], "第二次用快取")
    for k in (dict(fontSize=40), dict(qtBallPos={"a": [1, 2]}), dict(archiveDays=9)): b.set(**k); b.page.wait_for_timeout(80); eq(q(), 0, f"{k} 不應該清快取")
    for k in (dict(trPrompt="x"), dict(targetLang="en"), dict(shortPhrases=False), dict(dict="x")): b.set(**k); b.page.wait_for_timeout(80); eq(q(), 1, f"{k} 應該清快取")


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


# 修正歷史紀錄用的假 AI:第一種問法把 W 裡的詞換掉(也故意亂改一句),第二種問法找出「個人税」,讀音照實回答
REVIEW_AI = """() => { const f = self.fetch; __t.hold = 0; self.fetch = async (u, o) => { const r = await f(u, o); if (!String(u).includes('/chat/completions')) return r;
  const b = JSON.parse(o.body), p = Object.keys((b.response_format?.schema?.properties) || {}).join(), q = b.messages.at(-1).content, cur = q.split('【要檢查的句子】')[1] || '';
  const say = s => new Response(JSON.stringify({ choices: [{ message: { content: typeof s === 'string' ? s : JSON.stringify(s) } }] }), { status: 200 });
  if (cur) { (__t.asked ||= []).push(q); while (__t.hold) await new Promise(r => setTimeout(r, 30)); }
  if (p === 'fix') return say({ fix: cur.replace('うばいいつ', 'ウーバーイーツ').replace('大嫌い', '大好き') });
  if (p === 'wrong,right') return say(cur.includes('個人税') ? { wrong: '個人税', right: '個人勢' } : { wrong: '', right: '' });
  if (p === 'a,b') { const Y = { 個人税: 'こじんぜい', 個人勢: 'こじんせい', 大嫌い: 'だいきらい', 大好き: 'だいすき' }, [x, y] = q.split('\\n').map(s => s.slice(2)); return say({ a: Y[x] || x, b: Y[y] || y }); }
  if (p.includes('unsure')) return say({ fix: '', unsure: false }); if (p === 'fix,tr') return say({ fix: '', tr: '舊譯' });
  return say('新譯:' + q.split('\\n').at(-1)); }; }"""
LINES = ["なんかうばいいつ久しぶりにしようかな", "ヨシカさんのことが大嫌いです", "よしかさんは個人税だからさ", "抽選の機能ができなくてね", "そうなんだよね難しいよね", "また今度やってみようかな", "今日はありがとうございました", "それではおつかれさまでした"]


def review_run(b, n=8, **k):
    b.set(fixMode="ai", shortPhrases=False, **k); t = begin(b); b.js(REVIEW_AI); b.set(translate=True); b.heard()
    for i in range(n): b.tell(dict({"from": "offscreen"}, type="final", id=i + 1, text=LINES[i], lang="ja", start=i, end=i + 1)); b.page.wait_for_timeout(15)
    until(lambda: len([e for e in hist(b, t) if e["tr"] is not None]) == n, "字幕都翻好"); return t


def hist(b, t): return b.send(dict(type="getHistory", tabId=t))


def test_review_live(b):
    """修正歷史紀錄(直播中):後面有 5 句才檢查;改了就重新翻譯、面板與存檔一起更新,留下原本的;亂改的不採用"""
    t = review_run(b); got = lambda: b.js("t => chrome.storage.session.get('rv_' + t).then(r => (r['rv_' + t] || {}).id)", t)
    until(lambda: got() == 3, "檢查到第 3 句"); b.page.wait_for_timeout(300); eq(got(), 3, "後面不夠 5 句的先不檢查"); h = hist(b, t)
    eq([h[0]["fix"], h[0]["text"], h[0]["tr"]], ["なんかウーバーイーツ久しぶりにしようかな", LINES[0], "新譯:なんかウーバーイーツ久しぶりにしようかな"]); ok("依前後文修正" in h[0]["note"], "註記")
    eq([h[1]["fix"], h[1]["tr"]], ["", "舊譯"], "意思相反的改寫不採用"); eq(h[2]["fix"], "よしかさんは個人勢だからさ", "第二種問法")
    q = b.js("__t.asked")[0]; ok("【標題】標題" in q and LINES[5] in q and LINES[6] not in q, "帶標題與後 5 句")
    m = [x for x in b.heard() if x["type"] == "entry-update" and x.get("tabId")]; eq(sorted({x["id"] for x in m}), [1, 3], "通知面板"); b.js("archFlush()")
    r = b.arch.read_one(dict(dir=b.archive_root, rel=["youtube", "aaa"], name=b.js("arch.name"))); eq([e.get("fix", "") for e in r["entries"]][:3], [h[0]["fix"], "", h[2]["fix"]], "存檔")
    b.js("stop()"); until(lambda: got() == 8, "停止後修完剩下的", 15); until(lambda: not b.send(dict(type="reviewState"))["final"], "結束")


def test_review_end(b):
    """修正歷史紀錄(停止後):直播中不動;較大的模型停止後才載入、用完關閉;可以中途停止;關閉分頁也會修完再清掉"""
    t = review_run(b, histFix="end", llamaAutoStart=True, llamaLaunch="builtin", llamaModelDir="E:\\m", llamaModelFile="a.gguf", histFixFile="big.gguf"); b.page.wait_for_timeout(300)
    eq(b.js("__t.asked || []"), [], "直播中不修正"); b.native(); pan = b.open("sidepanel.html"); b.js("__t.hold = 1"); b.js("() => { stop(); }"); until(lambda: b.js("rv.busy && (__t.asked || []).length > 0"), "開始修正", 15)
    until(lambda: pan.is_visible("#review") and "/ 8 句" in pan.inner_text("#reviewText"), "面板顯示進度"); eq(b.js("rv.big.llamaModelFile"), "big.gguf"); ok(b.js("__t.reqs.some(r => r.body && r.body.model === 'big' && r.url.includes(':' + (new URL(LC_DEFAULTS.llamaUrl).port * 1 + 1) + '/'))"), "送到較大的模型")
    b.js("__t.hold = 0"); until(lambda: b.js("!rv.final"), "修完", 20); eq([h["fix"] for h in hist(b, t)][:3], ["なんかウーバーイーツ久しぶりにしようかな", "", "よしかさんは個人勢だからさ"])
    eq([m["slot"] for m in b.native() if m["cmd"] == "llama_stop"][-1:], [2], "用完關閉"); until(lambda: not pan.is_visible("#review"), "進度收起來"); pan.close()


def test_review_abort(b):
    """修正歷史紀錄:又開始字幕或按停止修正就中止;關閉分頁時修完、存檔後才清掉紀錄"""
    t = review_run(b, histFix="end"); b.js("__t.hold = 1"); b.js("() => { stop(); }"); until(lambda: b.js("rv.busy"), "開始修正", 15); b.js("() => { rvAbort(); }"); b.js("__t.hold = 0")
    until(lambda: b.js("!rv.final && !rv.busy"), "中止"); ok(not any(h["fix"] for h in hist(b, t)), "中止後不再修改")
    pg = b.site("https://lc-test2.example/", PAGE); t2 = b.tab(pg); b.js("async t => { await setState({ tabId: t, status: 'running', mode: 'audio' }); archBegin(t, 'https://www.youtube.com/watch?v=bbb', '標題', await lcLoad()); }", t2)
    for i in range(8): b.tell(dict({"from": "offscreen"}, type="final", id=i + 1, text=LINES[i], lang="ja", start=i, end=i + 1)); b.page.wait_for_timeout(15)
    until(lambda: len([e for e in hist(b, t2) if e["tr"] is not None]) == 8, "字幕都翻好"); name = b.js("arch.name"); pg.close()
    until(lambda: b.js("t => chrome.storage.session.get('hist_' + t).then(r => !r['hist_' + t])", t2), "修完才清掉", 20)
    r = b.arch.read_one(dict(dir=b.archive_root, rel=["youtube", "bbb"], name=name)); eq([e.get("fix", "") for e in r["entries"]][:3], ["なんかウーバーイーツ久しぶりにしようかな", "", "よしかさんは個人勢だからさ"], "關閉分頁後的存檔")


def test_review_mode(b):
    """修正歷史紀錄:自動時只有本機 AI 會做;沒開校正、純翻譯模型不做"""
    m = lambda **k: (b.set(**k), b.js("lcLoad().then(rvMode)"))[1]
    eq([m(fixMode="off"), m(fixMode="ai"), m(fixAi="api"), m(histFix="live"), m(histFix="off")], ["off", "live", "off", "live", "off"]); eq(m(histFix="auto", fixAi="llama", llamaPreset="plamo"), "off", "純翻譯模型")
