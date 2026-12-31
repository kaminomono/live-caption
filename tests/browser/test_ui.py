# -*- coding: utf-8 -*-
# 畫面:設定頁、各頁面能開啟、字幕框、懸浮球與輸入翻譯
import itertools
from lib import eq, ok, until

FORM = """<title>t</title><body style="margin:0;height:900px"><textarea id=a style="margin:200px 0 0 60px;width:300px;height:80px"></textarea><input id=pw type=password><input id=em type=email>
<div id=ed contenteditable style="width:300px;height:60px;border:1px solid"></div><script>
// 模擬有自己內部狀態的編輯器(X、Discord 這類):只認 beforeinput,直接改畫面不算數
window.model=''; ed.addEventListener('beforeinput',e=>{e.preventDefault();const s=getSelection(),all=!s.isCollapsed;const t=e.data??(e.dataTransfer?e.dataTransfer.getData('text/plain'):'');
if(e.inputType.startsWith('insert')){model=(all?'':model)+(t||'');ed.textContent=model;s.selectAllChildren(ed);s.collapseToEnd()}})</script>"""
FLOAT = "[...document.querySelectorAll('[popover=manual]')]"
BALL = "(() => { const h = " + FLOAT + ".find(x => x.shadowRoot.querySelector('.ball')); if (!h) return null; const r = h.getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y)]; })()"
OUT = "(() => { const h = " + FLOAT + ".find(x => x.shadowRoot.querySelector('.out')); if (!h) return ''; const o = h.shadowRoot.querySelector('.out'); return /wait/.test(o.className) ? '' : o.textContent; })()"


def test_pages(b):
    """每個頁面都能開啟,沒有程式錯誤"""
    b.caption()
    for p in ("options.html", "options.html#dicts", "popup.html", "sidepanel.html", "archive.html", "translate.html"): b.open(p).wait_for_timeout(700); b.check_errors()


def test_options(b):
    """設定頁:『實際使用』跟背景真正用的模型一致;數字欄防呆;設定有存進去"""
    F = ["gemma-4-E4B.gguf", "PLaMo-3-Translate.gguf", "Qwen3.5-9B.gguf", "很長的模型名稱-Uncensored-HauhauCS-Aggressive-Q4_K_M.gguf"]
    b.js("f => { const o = chrome.runtime.sendNativeMessage; chrome.runtime.sendNativeMessage = (h, m, cb) => m.cmd === 'llama_models' ? cb({ ok: true, models: f.map(n => ({ name: n, file: n, size: 3e9 })), mmproj: [] }) : o(h, m, cb); }", F)
    b.set(engine="llama", llamaAutoStart=True, llamaLaunch="builtin", llamaModelDir="E:\\m", segMode="ai", fixMode="ai", chatTr=True); pg = b.open("options.html")
    for tr, st, ch, qt in itertools.product(F[1:3], ["", F[0]], ["same", "step", "file:" + F[2]], ["same", "step", "file:" + F[3]]):
        b.set(llamaModelFile=tr, llamaStepFile=st, chatLlamaSrc=ch, qtLlamaSrc=qt); pg.reload(); pg.wait_for_function("document.getElementById('qtLlamaHint').textContent"); b.reqs()
        b.send(dict(type="chatTr", kind="comment", text=f"今日は{tr}{st}{ch}{qt}を見ます", manual=True)); b.send(dict(type="qt", kind="input", text="早安", src="zh-TW", dst="ja")); r = b.reqs()
        for q, h in zip(r, ("chatLlamaHint", "qtLlamaHint")):
            t = pg.evaluate("i => document.getElementById(i).textContent", h); port = int(q["url"].split(":")[2].split("/")[0])
            ok(f"連接埠 {port}" in t and q["body"]["model"] + ".gguf" in t, f"{h} 顯示「{t}」,實際送到 {port} / {q['body']['model']}")
    pg.wait_for_timeout(300); ok(pg.evaluate("document.getElementById('qtLlamaSrc').closest('.row').getBoundingClientRect().height") < 80, "選很長的模型名稱時,列不應該變很高")
    def num(i, v):
        pg.evaluate("([i, v]) => { const e = document.getElementById(i); e.value = v; e.dispatchEvent(new Event('change')); }", [i, v]); pg.wait_for_timeout(60); return b.get(i)[i]
    eq([num("segWait", ""), num("maxSec", "999"), num("lines", "0"), num("archiveDays", "0"), num("vadThreshold", "0.35")], [1.5, 30, 1, 0, .35], "數字欄")
    pg.evaluate("() => { const e = document.getElementById('targetLang'); e.value = 'en'; e.dispatchEvent(new Event('change')); }"); pg.wait_for_timeout(60); eq(b.get("targetLang"), dict(targetLang="en"))


def test_dicts_page(b):
    """直接開啟字典頁:設定比字典編輯器的程式先載入完,字典清單也要出現"""
    b.caption(); pg = b.watch(b.c.new_page())
    # 讓設定與模型清單立刻讀完(平常約 40 次才會有 1 次這麼快),這時後面的 dict-editor.js 還沒載入
    pg.add_init_script("""if (chrome.storage) {
      const get = chrome.storage.local.get.bind(chrome.storage.local), send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.storage.local.get = (k, cb) => k && k.serverUrl && cb ? cb({ ...k, settingsVer: 2 }) : get(k, cb);
      chrome.runtime.sendMessage = m => m.type === 'modelCat' ? Promise.resolve({ ok: false }) : send(m);
    }""")
    pg.goto(b.base + "options.html#dicts"); pg.wait_for_timeout(300); b.check_errors()
    until(lambda: pg.wait_for_timeout(50) or "測試" in pg.inner_text("#dlist"), "字典清單出現")


def test_update_notice(b):
    """新版本提示:設定頁與選單列出目前版本之後的更新內容;略過這一版後不提示,再更新的版本才提示"""
    a, m, p = map(int, b.js("chrome.runtime.getManifest().version").split(".")); v = lambda i: f"{a}.{m}.{p + i}"
    def shown(page, box, n, skip=""):
        """最新版是目前的第 n 個之後;回傳 (畫面上列出的版本, 設定頁右上角有沒有變色, 有沒有顯示「已略過」)"""
        b.set(updateCheck=True, updateSkip=skip, updateInfo=dict(latest=v(n), notes=[dict(version=v(i), date="2026-01-01", level="normal", items=[f"第{i}項"]) for i in range(n, -1, -1)]))
        pg = b.open(page); pg.wait_for_timeout(500); b.check_errors()
        r = pg.evaluate("i => { const g = x => document.getElementById(x), e = g(i); return [e.style.display === 'none' ? '' : e.textContent, !!g('updBadge') && g('updBadge').classList.contains('new'), !!g('updSkipRow') && g('updSkipRow').style.display !== 'none']; }", box)
        pg.close(); return [i for i in range(n + 1) if f"第{i}項" in r[0]], r[1], r[2]
    O, P = ("options.html", "updNotesOpt"), ("popup.html", "upd"); all11 = list(range(1, 12))
    eq([shown(*O, 11), shown(*P, 11)], [(all11, True, False), (all11, False, False)], "有新版本(第 10 個比第 9 個新)"); eq([shown(*O, 0), shown(*P, 0)], [([], False, False)] * 2, "已是最新")
    eq([shown(*O, 2, v(2)), shown(*P, 2, v(2))], [([1, 2], True, True), ([], False, False)], "略過的版本"); eq([shown(*O, 3, v(2)), shown(*P, 3, v(2))], [([1, 2, 3], True, False), ([1, 2, 3], False, False)], "比略過的更新")


def test_light_buttons(b):
    """燈號下面的啟動、重啟、停止:各自控制自己的模型;共用的先確認;沒有用本機 AI 的不能按;失敗會顯示原因"""
    f = b.caption(); f.away = 1.5
    # 假的 llama-server:有啟動過的連接埠才有回應;__t.alien 的不是擴充功能啟動的,關不掉
    b.js("""() => { const T = __t, fe = self.fetch, na = chrome.runtime.sendNativeMessage; T.up = {}; T.alien = 0;
      self.fetch = (u, o) => { const m = /127.0.0.1:(\\d+)\\/(health|v1\\/models)$/.exec(String(u)); return m && !T.up[m[1]] ? Promise.reject(new TypeError('down')) : fe(u, o); };
      chrome.runtime.sendNativeMessage = (h, m, cb) => { if (m.cmd === 'llama_start') T.up[m.port] = 1; if (m.cmd === 'llama_stop' && m.port !== T.alien) delete T.up[m.port]; return na(h, m, cb); }; }""")
    b.set(engine="llama", translate=True, llamaAutoStart=True, llamaLaunch="builtin", llamaModelDir="E:\\m", llamaModelFile="a.gguf", llamaStepFile="b.gguf", segMode="ai", segAi="llama", chatTr=True, chatEngine="llama", chatLlamaSrc="same", sepMode="auto", model="large-v3")
    pg = b.open("options.html"); asked = []; answer = [True]
    pg.on("dialog", lambda d: (asked.append(d.message), d.accept() if answer[0] else d.dismiss()))
    P, Q = b.llama, b.llama + 1
    can = lambda k: pg.evaluate("k => [...document.querySelectorAll('#lt_' + k + ' button')].filter(x => !x.disabled).map(x => x.dataset.op).join(' ')", k)
    wait = lambda k, v: until(lambda: pg.wait_for_timeout(50) or can(k) == v, f"{k} 可以按的是「{v}」(現在「{can(k)}」)", 20)
    def press(k, op):
        b.native(); f.msgs.clear(); asked.clear(); y = pg.evaluate("scrollY"); pg.click(f"#lt_{k} button[data-op={op}]")
        until(lambda: pg.wait_for_timeout(50) or not pg.evaluate("k => document.getElementById('lt_' + k).classList.contains('busy')", k), f"{k} {op} 完成", 25)
        eq(pg.evaluate("scrollY"), y, "按按鈕不應該跳到設定"); return [(m["cmd"], m["port"]) for m in b.native() if m["cmd"] in ("llama_start", "llama_stop")]
    eq(pg.evaluate("[...document.querySelectorAll('#lights .lt')].map(x => x.querySelectorAll('button').length)"), [3] * 5, "每個燈號三個按鈕")
    for k in ("tr", "step", "chat"): wait(k, "start")
    eq(press("step", "start"), [("llama_start", Q)], "只啟動斷句 / 校正的"); wait("step", "restart stop"); wait("tr", "start")
    eq(press("tr", "start"), [("llama_start", P)]); wait("tr", "restart stop"); wait("chat", "restart stop")
    eq(press("tr", "restart"), [("llama_stop", P), ("llama_start", P)]); ok(len(asked) == 1 and "聊天室翻譯" in asked[0], f"共用的先確認 {asked}")
    answer[0] = False; eq(press("chat", "stop"), [], "取消就不關"); answer[0] = True
    eq(press("step", "stop"), [("llama_stop", Q)]); eq(asked, [], "沒有共用不用確認"); wait("step", "start")
    b.js("p => { __t.alien = p; }", P); press("tr", "stop"); ok("不是" in pg.inner_text("#lightMsg"), "關不掉要說明:" + pg.inner_text("#lightMsg"))
    # 辨識 / 人聲分離:同一個字幕服務,人聲分離不影響辨識
    T = lambda: [m["type"] for m in f.msgs]
    wait("asr", "start restart stop"); press("asr", "start"); eq(T(), ["model_load"]); eq([f.msgs[0][k] for k in ("model", "language")], ["large-v3", "ja"], "載入設定選的模型")
    press("asr", "restart"); eq(T(), ["shutdown", "model_load"]); press("asr", "stop"); eq(T(), ["shutdown"])
    f.sep = dict(installed=True, device="GPU", count=0, last=0); wait("sep", "restart stop"); press("sep", "stop"); eq(T(), ["sep_unload"]); press("sep", "restart"); eq(T(), ["sep_unload", "sep_load"])
    f.sep = dict(installed=False, reason="沒裝"); wait("sep", "")
    b.set(engine="google", chatTr=False, segMode="rule", fixMode="rule", sepMode="off"); f.sep = dict(installed=True, device=None); pg.reload()
    for k in ("tr", "step", "chat", "sep"): wait(k, "")
    b.check_errors()


def test_sep_cpu(b):
    """人聲分離:有 NVIDIA 顯示卡卻用 CPU 時要提醒;用 GPU、或本來就沒有 NVIDIA 顯示卡時不提醒"""
    f = b.caption(); b.set(sepMode="auto")
    for cuda, dev, warn in ((True, "CPU", True), (True, "GPU", False), (False, "CPU", False)):
        f.cuda = cuda; f.sep = dict(installed=True, device=dev, count=1, last=0); pg = b.open("options.html")
        until(lambda: pg.wait_for_timeout(50) or "模型已載入" in (pg.get_attribute("#lt_sep .nm", "title") or "") and "模型已載入" in pg.inner_text("#sepState"), "顯示狀態", 10)
        eq(["⚠" in pg.get_attribute("#lt_sep .nm", "title"), "⚠" in pg.inner_text("#sepState")], [warn] * 2, f"{cuda} {dev}"); pg.close()
    b.check_errors()


def test_overlay(b):
    """字幕框:顯示、即時套用樣式、拖曳後記住位置、停止後消失"""
    pg = b.site("https://lc-test.example/", FORM); t = b.tab(pg); b.js("t => setState({ tabId: t, status: 'running', mode: 'audio' })", t)
    b.js("broadcast({ type: 'entry', entry: { id: 1, text: 'テスト', tr: '測試字幕' } })"); pg.wait_for_selector(".lc-tr"); eq(pg.text_content(".lc-tr"), "測試字幕")
    b.set(fontSize=44); until(lambda: pg.wait_for_timeout(50) or pg.evaluate("document.querySelector('.lc-tr').style.fontSize") == "44px", "樣式即時套用")
    r = pg.evaluate("(() => { const r = document.querySelector('.lc-tr').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()")
    pg.mouse.move(*r); pg.mouse.down(); pg.mouse.move(r[0] - 90, r[1] - 120, steps=4); pg.mouse.up(); until(lambda: pg.wait_for_timeout(50) or b.get("floatRect").get("floatRect"), "記住位置")
    b.js("setState({ status: 'idle' })"); until(lambda: pg.wait_for_timeout(50) or not pg.evaluate("[...document.querySelectorAll('.lc-tr')].some(e => e.offsetParent)"), "停止後字幕消失")


def test_overlay_resize(b):
    """字幕框:四個角都能拖曳縮放,對角固定不動;縮到最小、拉到視窗邊緣時也不會跑掉;分開模式的譯文框也可以"""
    pg = b.site("https://lc-test.example/", FORM); t = b.tab(pg); b.js("t => setState({ tabId: t, status: 'running', mode: 'audio' })", t); pg.wait_for_selector(".lc-float")
    box = lambda i=0: pg.evaluate("i => { const r = document.querySelectorAll('.lc-float')[i].getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom].map(Math.round); }", i)
    def drag(cx, cy, dx, dy, i=0):
        """拖曳 cx(0 左 / 1 右)cy(0 上 / 1 下)那個角,回傳拖曳前後的 [左, 上, 右, 下]"""
        r = box(i); x, y = r[2] - 5 if cx else r[0] + 5, r[3] - 5 if cy else r[1] + 5
        pg.mouse.move(x, y); pg.mouse.down(); pg.mouse.move(x + dx, y + dy, steps=4); pg.mouse.up(); return r, box(i)
    for cx, cy, name in ((0, 0, "左上"), (1, 0, "右上"), (0, 1, "左下"), (1, 1, "右下")):
        for dx, dy in ((-30, -20), (30, 20)):
            r, n = drag(cx, cy, dx, dy); want = list(r); want[2 if cx else 0] += dx; want[3 if cy else 1] += dy; eq(n, want, f"{name}角拖曳 {dx},{dy}")
    w, h = pg.evaluate("[innerWidth, innerHeight]"); n = box()
    until(lambda: pg.wait_for_timeout(50) or [round(v) for v in (lambda s: (s["x"] * w, s["y"] * h, (s["x"] + s["w"]) * w, (s["y"] + s["h"]) * h))(b.get("floatRect")["floatRect"])] == n, "記住位置與大小")
    r, n = drag(0, 0, 2000, 2000); eq(n, [r[2] - 200, r[3] - 40, r[2], r[3]], "左上角縮到最小,右下角不動")
    r, n = drag(0, 0, -2000, -2000); eq(n, [0, 24, r[2], r[3]], "左上角拉到視窗邊緣(上方留工具列),右下角不動")
    r, n = drag(1, 1, 2000, 2000); eq(n, [0, 24, w, h], "右下角拉到視窗邊緣,左上角不動")
    b.set(layout="split"); until(lambda: pg.wait_for_timeout(50) or pg.evaluate("document.querySelectorAll('.lc-float').length") == 2, "分開兩個框")
    r, n = drag(0, 0, 40, 10, 1); eq(n, [r[0] + 40, r[1] + 10, r[2], r[3]], "譯文框左上角"); until(lambda: pg.wait_for_timeout(50) or b.get("floatRect2").get("floatRect2"), "記住譯文框的位置")


def click_ball(pg):
    p = until(lambda: pg.wait_for_timeout(50) or pg.evaluate(BALL), "懸浮球出現"); pg.mouse.click(p[0] + 14, p[1] + 14)


def test_input(b):
    """輸入翻譯:點懸浮球才翻、Tab 套用、可復原、Esc 關閉、敏感欄位不出現"""
    pg = b.site("https://lc-test.example/", FORM); b.reqs(); pg.click("#a"); pg.keyboard.type("你好嗎"); pg.wait_for_timeout(700); eq(b.reqs(), [], "沒點懸浮球不送出")
    click_ball(pg); out = until(lambda: pg.wait_for_timeout(50) or pg.evaluate(OUT), "譯文預覽"); eq((out, len(b.reqs())), ("譯<你好嗎>", 1)); eq(pg.input_value("#a"), "你好嗎", "預覽時不改原文")
    pg.keyboard.press("Tab"); until(lambda: pg.wait_for_timeout(50) or pg.input_value("#a") == out, "Tab 套用"); pg.keyboard.press("Control+z"); eq(pg.input_value("#a"), "你好嗎", "復原")
    click_ball(pg); until(lambda: pg.wait_for_timeout(50) or pg.evaluate(OUT), "再翻一次"); pg.keyboard.press("Escape"); eq(pg.evaluate(OUT), "", "Esc 關閉")
    for s in ("#pw", "#em"): pg.click(s); pg.keyboard.type("ab"); pg.wait_for_timeout(400); eq(pg.evaluate(BALL), None, s + " 不出現懸浮球")
    pg.click("#ed"); pg.keyboard.type("早安"); click_ball(pg); out = until(lambda: pg.wait_for_timeout(50) or pg.evaluate(OUT), "編輯器譯文"); pg.keyboard.press("Tab")
    until(lambda: pg.wait_for_timeout(50) or pg.evaluate("model") == out, "編輯器的內部內容也換掉")


def test_ball(b):
    """懸浮球:拖曳不翻譯、重新整理後記住位置、右鍵還原、可排除網站"""
    pg = b.site("https://lc-test.example/", FORM); pg.click("#a"); pg.keyboard.type("你好"); p = until(lambda: pg.wait_for_timeout(50) or pg.evaluate(BALL), "懸浮球出現"); b.reqs()
    def drag(q, dx, dy): pg.mouse.move(q[0] + 14, q[1] + 14); pg.mouse.down(); pg.mouse.move(q[0] + 14 + dx, q[1] + 14 + dy, steps=5); pg.mouse.up(); pg.wait_for_timeout(250)
    drag(p, 120, 60); q = pg.evaluate(BALL); eq((q, b.reqs()), ([p[0] + 120, p[1] + 60], []), "拖曳"); pg.reload(); pg.click("#a"); eq(until(lambda: pg.wait_for_timeout(50) or pg.evaluate(BALL), "重新整理後"), q, "記住位置")
    pg.mouse.click(q[0] + 14, q[1] + 14, button="right"); pg.wait_for_timeout(250); eq(pg.evaluate(BALL), p, "右鍵還原")
    b.send(dict(type="qtSite", tabId=b.tab(pg), block=True)); pg.reload(); pg.click("#a"); pg.wait_for_timeout(500); eq(pg.evaluate(BALL), None, "排除的網站"); eq(b.get("qtBlock"), dict(qtBlock=["lc-test.example"]))


NEST = """<title>t</title><body style="margin:80px"><input id=a style="width:300px"><input id=c style="width:300px"><div id=ed contenteditable style="width:300px;height:60px;border:1px solid"></div><x-o id=o></x-o><p>これはテスト</p>
<script>ed.addEventListener('beforeinput',e=>{e.preventDefault();ed.append(e.data||'')});
const q=o.attachShadow({mode:'open'});q.innerHTML='<x-i></x-i>';q.firstChild.attachShadow({mode:'open'}).innerHTML='<input id=s style="width:300px">'</script>"""


def test_ball_back(b):
    """懸浮球不見後:再點同一個輸入框、或繼續打字就會回來;焦點沒有真的離開時不消失;關閉後點了也不出現"""
    see = lambda pg, m: until(lambda: pg.wait_for_timeout(50) or pg.evaluate(BALL), m); wipe = lambda pg: pg.evaluate(FLOAT + ".forEach(x => x.remove())")
    pg = b.site("https://lc-test.example/", NEST); t = b.tab(pg)
    def sel():
        b.js("t => chrome.tabs.sendMessage(t, { type: 'qtSel', text: 'これ', dst: 'zh-TW' })", t); pg.wait_for_timeout(300); eq(pg.evaluate(BALL), None, "選取翻譯時收起"); pg.keyboard.press("Escape")
    for s in ("#a", "#ed", "#s"):
        pg.click(s); see(pg, s); wipe(pg); eq(pg.evaluate(BALL), None); pg.click(s); see(pg, s + " 網站移除後再點")
        sel(); pg.click(s); see(pg, s + " 選取翻譯後再點"); sel(); pg.keyboard.type("x"); see(pg, s + " 選取翻譯後打字")
        pg.locator(s).evaluate("e => e.dispatchEvent(new FocusEvent('focusout', { bubbles: true, composed: true }))"); pg.wait_for_timeout(400); ok(pg.evaluate(BALL), s + " 焦點還在就不能消失")
    pg.click("p"); pg.wait_for_timeout(400); eq(pg.evaluate(BALL), None, "點別的地方要收起"); b.send(dict(type="qtTabSet", tabId=t, on=False))
    pg.click("#a"); pg.click("#a"); pg.wait_for_timeout(400); eq(pg.evaluate(BALL), None, "這個分頁關閉後不出現")


def test_reload(b):
    """擴充功能重新載入後:已開著的網頁不用重新整理,懸浮球照樣能用,只有一個,位置也記得"""
    N = FLOAT + ".filter(x => x.shadowRoot.querySelector('.ball')).length"
    pg = b.site("https://lc-test.example/", NEST); idle = b.site("https://lc-test2.example/", NEST); b.set(qtBallPos={"lc-test.example": [30, 40], "lc-test2.example": [30, 40]}); pg.bring_to_front(); pg.click("#a"); p = until(lambda: pg.wait_for_timeout(50) or pg.evaluate(BALL), "懸浮球出現")
    # 沒有開發人員模式時,Chrome 會停用重新載入的未封裝擴充功能
    e = b.c.new_page(); e.goto("chrome://extensions"); e.evaluate("new Promise(r => chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }, r))"); pg.bring_to_front()
    b.js("() => { setTimeout(() => chrome.runtime.reload(), 100); }"); pg.wait_for_timeout(2500)
    eq(e.evaluate("new Promise(r => chrome.developerPrivate.getExtensionsInfo({}, x => r(x.map(i => i.state))))"), ["ENABLED"], "重新載入後還在")
    eq([pg.evaluate(N), pg.evaluate(BALL)], [1, p], "正在用的輸入框:換成新的懸浮球"); pg.click("#c"); pg.wait_for_timeout(400); ok(pg.evaluate(BALL) not in (None, p), "換輸入框"); eq(pg.evaluate(N), 1)
    pg.click("#a"); pg.wait_for_timeout(300); eq([pg.evaluate(N), pg.evaluate(BALL)], [1, p], "點回來")
    idle.bring_to_front(); idle.click("#a"); eq(until(lambda: idle.wait_for_timeout(50) or idle.evaluate(BALL), "還沒用過的網頁"), p, "還沒用過的網頁")


def test_shortcut(b):
    """開關輸入翻譯沒有預設快捷鍵(Alt+Shift 容易在切換輸入法時誤按);指令還在,可以自己設定"""
    c = b.js("chrome.runtime.getManifest().commands"); ok("toggle-input-tr" in c and "suggested_key" not in c["toggle-input-tr"], "不能有預設快捷鍵"); eq(c["toggle-capture"]["suggested_key"]["default"], "Alt+Shift+C", "其他快捷鍵不變")
