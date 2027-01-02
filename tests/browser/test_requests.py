# -*- coding: utf-8 -*-
# 每種引擎 / 模型 / 用途送出的提示詞與請求,跟 tests/golden/requests.json 逐一比對
# 重構時不該有任何不同;故意改提示詞時用 python tests/run.py --update-golden 更新,並檢查 git diff
import os, json, difflib
from lib import HERE, eq, ok, until

GOLD = os.path.join(HERE, "golden", "requests.json")
KEYS = dict(apiKeyOpenai="k-openai", apiModelOpenai="gpt-x", apiKeyClaude="k-claude", apiModelClaude="claude-x", apiKeyGemini="k-gemini", apiModelGemini="gemini-x", deeplKey="k-deepl:fx")
ENGINES = {"google": dict(engine="google"), "deepl": dict(engine="deepl"),
           **{f"llama-{p}": dict(engine="llama", llamaPreset=p, llamaModel=m) for p, m in (("generic", "gemma"), ("correct", "gemma"), ("plamo", "plamo-3-translate"), ("hymt", "HY-MT1.5-7B"), ("sakura", "sakura-7b"))},
           "llama-hymt3": dict(engine="llama", llamaPreset="hymt", llamaModel="Hy-MT3-1.8B"),
           **{f"api-{a}-{p}": dict(engine="api", apiProvider=a, apiPreset=p) for a in ("openai", "claude", "gemini") for p in ("generic", "correct")}}
GLOSSARY = dict(terms=[dict(src="ぺこら", dst="佩克拉", note="兔子"), dict(src="スパチャ", dst="SC", note="")], names=["宝鐘マリン"], games=[])


def finals(b, texts):
    b.heard()
    for i, t in texts: b.tell(dict({"from": "offscreen"}, type="final", id=i, text=t, lang="ja", start=i * 3.0, end=i * 3 + 2.0, clip=f"c{i}"))


def test_requests(b):
    """所有引擎與用途送出的內容跟基準相同"""
    out = {}
    b.caption(); b.set(**KEYS); b.reqs()
    tab = b.tab(b.site("https://lc-test.example/", "<title>t</title>")); b.js(     # 廣播也會送到字幕所在的分頁,所以用另一個分頁
        "t => setState({ tabId: t, status: 'running', mode: 'audio' })", tab)
    b.tell(dict({"from": "offscreen"}, type="glossary", **GLOSSARY)); b.page.wait_for_timeout(200)
    shot = lambda: [dict(url=r["url"].replace(str(b.llama), "8080"), headers=r["headers"], body=r["body"]) for r in b.reqs()]
    for name, st in ENGINES.items():
        b.set(**st); r = {}
        # 字幕(前兩句會成為後面的前文)
        texts = ["ぺこらの配信が始まりました。", "今日は新しいゲームを遊びます。", "スパチャありがとうございます、とても嬉しいです。"]
        base = 100 * (len(out) + 1); finals(b, [(base + i, t) for i, t in enumerate(texts)])
        got = []
        until(lambda: got.extend(m for m in b.heard() if m["type"] == "entry-update") or len(got) == 3, f"{name} 的三句字幕翻譯完成", 15)
        r["字幕"] = shot(); r["字幕結果"] = [[m["tr"], m["fix"], m["err"]] for m in got]
        r["留言"] = [b.send(dict(type="chatTr", kind="comment", text="ぺこら可愛いね、また明日も見に来ます", manual=True)), shot()]
        r["輸入"] = [b.send(dict(type="qt", kind="input", text="佩克拉今天好可愛,謝謝直播", src="auto", dst="ja")), shot()]
        r["翻譯頁面"] = [b.send(dict(type="qt", kind="page", text="一行目です。\n\n二行目です。", src="ja", dst="en")), shot()]
        out[name] = r
    # 斷句、校正、聽音重新辨識
    steps = {"規則斷句": dict(segMode="rule"), "AI斷句+校正": dict(segMode="ai", fixMode="ai"), "只有校正": dict(segMode="off", fixMode="ai"),
             "雲端校正": dict(segMode="off", fixMode="ai", fixAi="api"), "聽音": dict(segMode="off", fixMode="ai", fixAi="llama", recheckMode="llama")}
    b.set(engine="llama", llamaPreset="plamo", llamaModel="plamo-3-translate", segModel="gemma", fixModel="gemma", recheckModel="gemma-audio", apiProvider="openai", segWait=.5, histFix="off")   # 修正歷史紀錄的請求另外測(test_review_*),不混進來
    for k, (name, st) in enumerate(steps.items()):
        b.set(fixAi="llama", recheckMode="off"); b.set(**st); base = 9000 + 100 * k; got = []
        finals(b, [(base, "今日は配信を、"), (base + 1, "始めます。")])
        until(lambda: got.extend(m for m in b.heard() if m["type"] in ("entry-merge", "entry-update")) or sum(m["type"] == "entry-update" for m in got) >= (1 if st["segMode"] != "off" else 2), name, 15)
        out[name] = dict(請求=shot(), 結果=[{x: m.get(x) for x in ("type", "text", "tr", "fix", "note", "err") if x in m} for m in got])
    # 名詞搜尋 AI
    for ai in ("llama", "api"):
        b.set(termAi=ai); out["名詞搜尋-" + ai] = [b.send(dict(type="termAiCall", p=dict(messages=[dict(role="system", content="S"), dict(role="user", content="U")], params=dict(temperature=.2), json=True, schema=dict(type="object", properties=dict(items=dict(type="array"))), maxTokens=500))), shot()]
    new = json.dumps(out, ensure_ascii=False, indent=1, sort_keys=True) + "\n"
    if os.environ.get("LC_UPDATE_GOLDEN"):
        os.makedirs(os.path.dirname(GOLD), exist_ok=True); open(GOLD, "w", encoding="utf-8", newline="\n").write(new); return
    old = open(GOLD, encoding="utf-8").read()
    if old != new:
        d = list(difflib.unified_diff(old.splitlines(), new.splitlines(), "基準", "現在", lineterm="", n=2))
        raise AssertionError(f"送出的內容跟基準不同({len(d)} 行差異):\n" + "\n".join(x[:300] for x in d[:40]))
