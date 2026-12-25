# -*- coding: utf-8 -*-
# 字幕存檔(server/archive.py)
import os, json, random
from lib import load, tmp, eq, ok

E = lambda i, **k: dict(dict(id=i, t=1000 + i, start=i * 1.0, end=i + .5, text=f"第{i}句", tr=f"譯{i}"), **k)


def rig():
    A, R = load("archive"), tmp("arch")
    def put(p=(), d=(), name="2026-12-25_200000", rel=("youtube", "x"), srt=True, **m):
        return A.put(dict(dir=R, rel=list(rel), name=name, put=list(p), drop=list(d), srt=srt, meta=dict(type="meta", url="u", startedAt=1, **m)))
    return A, R, put


def test_random():
    """隨機新增 / 修改 / 刪除 300 次,結果跟整份重建相同"""
    A, R, put = rig(); random.seed(1); model, n, app = [], 0, 0
    for step in range(300):
        p, d = [], []
        for _ in range(random.randint(0, 12)): n += 1; model.append(E(n)); p.append(E(n))
        if random.random() < .3 and len(model) > 5:
            i = random.randrange(max(0, len(model) - 20), len(model)); model[i] = dict(model[i], tr=f"改{step}")
            p = sorted([x for x in p if x["id"] != model[i]["id"]] + [model[i]], key=lambda x: x["id"])
        if random.random() < .1 and len(model) > 5:
            x = model.pop(-3); d.append(A.ekey(x)); p = [y for y in p if y["id"] != x["id"]]
        app += not put(p, d, savedAt=step, title=f"t{step // 100}")["full"]
    f = os.path.join(R, "youtube", "x", "2026-12-25_200000"); meta, e = A.read_jsonl(f + ".jsonl")
    eq(e, model); eq(meta["title"], "t2")
    raw = open(f + ".srt", encoding="utf-8-sig", newline="").read()
    eq(raw.replace("\r\n", "\n"), A.srt_text(model), "SRT"); ok("\r\n" in raw, "SRT 用 CRLF"); ok(app > 100, "只有新句子時用附加")


def test_broken_line():
    """上次寫到一半的檔案可以恢復"""
    A, R, put = rig(); put([E(1)]); p = os.path.join(R, "youtube", "x", "2026-12-25_200000.jsonl")
    with open(p, "a", encoding="utf-8") as f: f.write('{"id":9')
    put([E(2)]); eq([x["id"] for x in A.read_jsonl(p)[1]], [1, 2])


def test_cc_order():
    """YouTube 字幕模式依影片時間排序"""
    A, R, put = rig()
    for i in (5, 6, 2, 7): r = put([E(i, vt=True)])
    eq([x["id"] for x in A.read_jsonl(r["path"])[1]], [2, 5, 6, 7])


def test_clean():
    """清理過期:只刪本程式產生的場次,不動其他字幕檔"""
    A, R, put = rig(); L = os.path.join(R, "影片"); os.makedirs(os.path.join(L, "空"))
    other = ("歌回.srt", "歌回.jsonl", "2024-01-01_120000.srt", "2024-01-02_120000.jsonl")
    for n in other: open(os.path.join(L, n), "w").write('{"x":1}\n')
    put([E(1)], rel=("youtube", "old"))
    for d, _, fs in os.walk(R):
        for x in fs: os.utime(os.path.join(d, x), (1, 1))
    put([E(1)], rel=("youtube", "new"))
    eq(A.clean(dict(dir=R, days=90))["removed"], 2); eq(sorted(os.listdir(L)), sorted(other + ("空",)))
    ok(not os.path.exists(os.path.join(R, "youtube", "old")), "變空的資料夾要移除"); ok(os.path.exists(os.path.join(R, "youtube", "new")), "沒過期的保留")
    eq(A.clean(dict(dir=R, days=0))["removed"], 0, "0 = 永久保留")


def test_search():
    """搜尋:標題、內容、網站;有快取與沒快取結果相同"""
    A, R, put = rig()
    for i in range(12): put([E(j, text=f"ゲーム{i}-{j}") for j in range(5)], rel=("youtube" if i % 2 else "twitch", f"v{i}"), title=f"タイトル{i}")
    S = lambda **k: A.search(dict(dir=R, **k))
    first = S(); eq(S(), first, "快取"); eq((first["total"], first["items"][0]["lines"]), (12, 5))
    eq(S(q="たいとる11")["total"], 1, "平假名 / 片假名視為相同"); eq(S(q="げーむ7-3", full=True)["items"][0]["hits"][0]["text"], "ゲーム7-3"); eq(S(site="twitch")["total"], 6)
    put([E(99)], rel=("twitch", "v0"), title="タイトル0"); eq([x["lines"] for x in S(q="タイトル0")["items"]], [6], "檔案變了要更新")
    A.delete_session(dict(dir=R, rel=["twitch", "v0"], name="2026-12-25_200000")); eq(S()["total"], 11)
    eq(len(json.load(open(A.INDEX, encoding="utf-8"))), 11, "快取清掉已刪除的"); open(A.INDEX, "w").write("壞掉"); eq(S()["total"], 11, "快取壞掉可重建")


def test_path():
    """資料夾名稱不能跳出存檔資料夾"""
    A, R, put = rig(); r = put([E(1)], rel=("..", "..", 'a:b*c'))
    ok(os.path.abspath(r["path"]).startswith(os.path.abspath(R)), "路徑要在存檔資料夾裡")
