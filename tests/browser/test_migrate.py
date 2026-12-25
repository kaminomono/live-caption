# -*- coding: utf-8 -*-
# v2.0.0 設定改名:舊設定自動轉換、先備份、還原
from lib import eq, ok, until

# 舊名稱 → 新名稱(故意不讀 defaults.js 的 LC_RENAMED:對照表被改動時要能發現)
NAMES = dict(sumAi="termAi", sumModel="termModel", sumUrl="termUrl", sumFile="termFile", sumSeparate="termSeparate", sumApiModel="termApiModel",
             sumBoost="termBoost", sumBoostCtx="termBoostCtx", llamaPrompt="trPrompt", llamaContext="trContext", llamaFallback="trFallback", llamaStepMmproj="recheckMmproj")
OLD = dict(sumAi="api", sumModel="m1", sumUrl="http://127.0.0.1:9", sumFile="a\\b.gguf", sumSeparate=True, sumApiModel="big", sumBoost=False, sumBoostCtx=8192,
           llamaPrompt="我的提示詞\n第二行", llamaContext=0, llamaFallback=False, llamaStepMmproj="mmproj-x.gguf")
OTHER = dict(apiKeyOpenai="secret", fontSize=31, targetLang="en", dictChans={"甲": [dict(site="youtube", name="頻道", id="x")]}, qtBlock=["a.com"], floatRect=dict(x=.1, y=.2, w=.3, h=.4),
             qtPage=dict(engine="api"), qtBallPos={"b.com": [3, 4]})
CACHE = dict(updateInfo=dict(latest="9.9.9", notes=[]), modelCat=dict(cat={}, checkedAt=1))


def load(b): return b.js("lcLoad()")
def store(b): return b.js("chrome.storage.local.get(null)")
def reset(b, **k): b.js("async o => { await chrome.storage.local.clear(); await chrome.storage.local.set(o); }", k)
def defaults(b): return b.js("LC_DEFAULTS")
def new(o): return {NAMES[k]: v for k, v in o.items()}


def test_migrate(b):
    """12 項全部轉換、先備份;其他設定與舊名稱的值都不動;false / 0 / 空白照原值"""
    eq(b.js("LC_RENAMED"), NAMES, "對照表"); d = defaults(b)
    ok(not set(NAMES) & set(d) and set(NAMES.values()) <= set(d), "預設值應該只有新名稱")
    reset(b, **OLD, **OTHER, **CACHE); s = load(b)
    eq({k: s[k] for k in NAMES.values()}, new(OLD), "轉換後"); eq({k: s[k] for k in OTHER if k in d}, {k: v for k, v in OTHER.items() if k in d}, "其他設定")
    g = store(b); eq(g["settingsVer"], 2); eq(g["settingsBackup"]["data"], {**OLD, **OTHER}, "備份 = 轉換前的所有設定(不含更新檢查的快取)")
    eq({k: g[k] for k in {**OLD, **OTHER, **CACHE}}, {**OLD, **OTHER, **CACHE}, "原有的資料都還在")
    ok("settingsVer" not in s and "settingsBackup" not in s and not set(NAMES) & set(s), "讀到的設定只有新名稱")
    zero = dict(sumAi="", sumModel="", sumBoost=False, sumBoostCtx=0, llamaPrompt="", llamaContext=0, llamaFallback=False, llamaStepMmproj="")
    reset(b, **zero); s = load(b); eq({k: s[k] for k in new(zero)}, new(zero), "false / 0 / 空白")


def test_migrate_cases(b):
    """全新安裝、只改過部分設定、重複執行、新名稱已有值"""
    d = defaults(b); own = {k: d[k] for k in d}
    reset(b); s = load(b); eq({k: s[k] for k in own}, own, "全新安裝 = 預設值"); eq(store(b), dict(settingsVer=2), "全新安裝沒有東西要備份")
    reset(b, llamaPrompt="只改這個", fontSize=30); s = load(b); eq({k: s[k] for k in own}, {**own, "trPrompt": "只改這個", "fontSize": 30}, "其餘維持預設")
    eq(sorted(store(b)), ["fontSize", "llamaPrompt", "settingsBackup", "settingsVer", "trPrompt"], "沒改過的不用寫入")
    at = store(b)["settingsBackup"]; b.set(trPrompt="新版改的", llamaPrompt="退回舊版改的"); s = load(b)
    eq(s["trPrompt"], "新版改的", "只轉換一次"); eq(store(b)["settingsBackup"], at, "備份不能被蓋掉")
    reset(b, llamaContext=5, trContext=7, sumFile="x.gguf"); s = load(b); eq([s["trContext"], s["termFile"]], [7, "x.gguf"], "新名稱已有值就不覆蓋")


def test_migrate_together(b):
    """背景與多個頁面同時讀設定:只轉換一次,大家都拿到轉換後的值"""
    pages = [b.open(p) for p in ("options.html", "popup.html", "translate.html")]
    b.js("() => { self.__n = 0; chrome.storage.onChanged.addListener(c => { if (c.settingsBackup && c.settingsBackup.newValue) __n++; }); }")
    for i in range(5):
        b.js("() => { __n = 0; }"); reset(b, **OLD, **OTHER)   # 寫入後背景自己也會讀設定,所以要先開始計數
        for pg in pages: pg.evaluate("() => { window.__r = Promise.all([lcLoad(), lcLoad()]); }")
        got = [load(b)] + [s for pg in pages for s in pg.evaluate("() => window.__r")]
        for s in got: eq({k: s[k] for k in NAMES.values()}, new(OLD))
        b.page.wait_for_timeout(100); eq(b.js("__n"), 1, "備份次數")


def test_migrate_fail(b):
    """備份寫不進去:不轉換、舊設定完好,但設定照樣可用;之後再試就會轉換"""
    b.js("() => { const a = chrome.storage.local, f = a.set.bind(a); self.__set = f; a.set = (o, cb) => o.settingsBackup ? Promise.reject(new Error('空間不足')) : f(o, cb); return a.set !== f; }")
    reset(b, **OLD, **OTHER); s = load(b); eq({k: s[k] for k in NAMES.values()}, new(OLD), "沒轉換成功也要讀到原本的值"); eq(store(b), {**OLD, **OTHER}, "什麼都沒寫入")
    b.js("() => { chrome.storage.local.set = __set; }"); s = load(b); eq({k: s[k] for k in NAMES.values()}, new(OLD)); eq(store(b)["settingsVer"], 2)


def test_migrate_restore(b):
    """設定頁『還原升級前的設定』:要確認才執行;改過、新增的設定都回到升級前;沒有備份時不顯示"""
    b.caption(); reset(b); load(b); pg = b.open("options.html"); pg.wait_for_timeout(300); eq(pg.evaluate("$('restoreRow').style.display"), "none", "沒有備份")
    reset(b, **OLD, **OTHER); load(b); pg.reload(); until(lambda: pg.wait_for_timeout(50) or pg.evaluate("$('restoreRow').style.display") == "", "還原按鈕出現")
    b.set(trPrompt="改壞了", termAi="llama", fontSize=99, engine="deepl", apiKeyOpenai=""); said = []
    pg.once("dialog", lambda d: (said.append(d.message), d.dismiss())); pg.evaluate("$('restoreOld').click()"); pg.wait_for_timeout(200); eq(store(b)["fontSize"], 99, "按取消不能動"); ok(said, "要先確認")
    pg.once("dialog", lambda d: d.accept()); pg.evaluate("$('restoreOld').click()"); until(lambda: pg.wait_for_timeout(50) or b.get("fontSize") == dict(fontSize=31), "還原")
    pg.wait_for_timeout(500); s, d = load(b), defaults(b); eq({k: s[k] for k in NAMES.values()}, new(OLD)); eq({k: s[k] for k in OTHER if k in d}, {k: v for k, v in OTHER.items() if k in d})
    eq(s["engine"], d["engine"], "升級後才改的設定要回到預設"); g = store(b); eq([g["settingsVer"], g["settingsBackup"]["data"]], [2, {**OLD, **OTHER}], "備份保留,可以再還原")
    eq(pg.evaluate("[$('trPrompt').value, $('fontSize').value]"), ["我的提示詞\n第二行", "31"], "畫面顯示還原後的值")
