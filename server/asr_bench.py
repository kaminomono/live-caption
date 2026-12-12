# -*- coding: utf-8 -*-
# 辨識模型比較測試(v1.16.0):同一段直播聲音交給多個模型辨識,輸出可以邊聽邊比對的 HTML 報告
# 用法:辨識比較測試.bat(可把影音檔拖到 bat 上)或
#   python asr_bench.py 檔案或網址 [...] [--lang ja] [--models a,b,c] [--section 0:10:00-0:20:00] [--n 20]
#   網址會用 yt-dlp 下載 --section 指定的時間範圍(預設第 10~20 分鐘)的聲音
# 走的是字幕服務實際的辨識流程(live_caption_server.load_model / transcribe),不套用修正字典與熱詞
import os, sys, re, io, json, time, base64, html, shutil, argparse, subprocess, tempfile, datetime

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import numpy as np
import live_caption_server as S   # 載入 faster-whisper、模型管理、辨識函式(不會啟動 WebSocket 服務)

ap = argparse.ArgumentParser()
ap.add_argument("inputs", nargs="*")
ap.add_argument("--lang", default="ja")
ap.add_argument("--models", default="", help="逗號分隔;預設 = 已安裝的全部候選")
ap.add_argument("--section", default="0:10:00-0:20:00", help="網址下載的時間範圍")
ap.add_argument("--n", type=int, default=20, help="每個檔案取幾段有人聲的片段")
ap.add_argument("--quiet-n", type=int, default=5, help="每個檔案取幾段沒人聲但有聲音(音樂、音效)的片段,測試會不會無中生有")
A = ap.parse_args()


def ask_inputs():
    print("請輸入要測試的影音檔路徑或網址(可多個,一行一個,空白行結束):")
    out = []
    while True:
        s = input("> ").strip().strip('"')
        if not s: break
        out.append(s)
    return out


def fetch_url(url, tmp):
    ytdlp = shutil.which("yt-dlp")
    if not ytdlp:
        sys.exit("找不到 yt-dlp:請先安裝,或先自行下載成檔案再拖到 bat 上")
    out = os.path.join(tmp, f"dl{len(os.listdir(tmp))}.%(ext)s")
    print(f"下載 {url}({A.section})…")
    cmd = [ytdlp, "-f", "ba/b", "--download-sections", "*" + A.section, "-o", out, url]
    if subprocess.call(cmd) != 0:
        sys.exit("yt-dlp 下載失敗")
    return max((os.path.join(tmp, f) for f in os.listdir(tmp)), key=os.path.getmtime)


def load_audio(path):
    import av
    pcm = []
    with av.open(path) as c:
        rs = av.AudioResampler(format="flt", layout="mono", rate=S.SR)
        for fr in c.decode(audio=0):
            for o in rs.resample(fr):
                pcm.append(o.to_ndarray().reshape(-1))
        for o in rs.resample(None):
            pcm.append(o.to_ndarray().reshape(-1))
    return np.concatenate(pcm).astype(np.float32)


def pick_chunks(audio, n, quiet_n):
    # 有人聲:VAD 片段合併成最長 12 秒(跟字幕服務的斷句差不多),平均取 n 段
    segs = S.vad_segments(audio, 600, 0.5)
    chunks, cur = [], None
    for s, e in segs:
        if cur and s - cur[1] < S.SR * 0.6 and e - cur[0] <= S.SR * 12:
            cur[1] = e
        else:
            if cur: chunks.append(tuple(cur))
            cur = [s, min(e, s + S.SR * 12)]
    if cur: chunks.append(tuple(cur))
    chunks = [c for c in chunks if c[1] - c[0] >= S.SR * 1.0]
    if len(chunks) > n:
        idx = np.linspace(0, len(chunks) - 1, n).round().astype(int)
        chunks = [chunks[i] for i in sorted(set(idx))]
    speech = [("人聲", s, e) for s, e in chunks]
    # 沒人聲但有聲音:5 秒視窗裡 VAD 判定人聲 < 5%、音量夠大
    quiet = []
    mask = np.zeros(len(audio), dtype=bool)
    for s, e in segs: mask[s:e] = True
    w = S.SR * 5
    cands = [i for i in range(0, len(audio) - w, w)
             if mask[i:i + w].mean() < 0.05 and np.sqrt(np.mean(audio[i:i + w] ** 2)) > 0.01]
    if cands:
        for i in np.linspace(0, len(cands) - 1, min(quiet_n, len(cands))).round().astype(int):
            quiet.append(("無人聲", cands[i], cands[i] + w))
    return speech + quiet


def gpu_used_mb():
    smi = shutil.which("nvidia-smi") or r"C:\Windows\System32\nvidia-smi.exe"
    try:
        r = subprocess.run([smi, "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
                           capture_output=True, text=True, timeout=10)
        return int(r.stdout.strip().splitlines()[0])
    except Exception:
        return None


class FakeDict:
    def get(self): return [], []   # 不套用修正字典與熱詞,比較模型本身


class FakeSess:
    def __init__(self, lang):
        self.language = lang
        self.context = False
        self.prev_text = ""
        self.haas_keywords = False
        self.dict = FakeDict()


def candidates():
    have = set(S.list_models())
    names = [S.CFG.get("model", "large-v3-turbo"), "large-v3-turbo", "kotoba-whisper-v2.0", "haas-ja"]
    out = []
    for n in names:
        if n not in out and (n in have or n == S.CFG.get("model")):
            out.append(n)
    if S.asr_ext:
        out += [n for n in S.asr_ext.available() if n not in out]
    return out


def unload():
    import gc
    close = getattr(S.MODEL["obj"], "close", None)
    if close:
        close()
    S.MODEL.update(name=None, obj=None)
    gc.collect()
    time.sleep(1.5)   # 等驅動回收顯示卡記憶體


def wav_b64(a):
    return base64.b64encode(S.wav_bytes(a)).decode()


def main():
    inputs = A.inputs or ask_inputs()
    if not inputs:
        sys.exit("沒有輸入")
    models = [m.strip() for m in A.models.split(",") if m.strip()] or candidates()
    lang = None if A.lang == "auto" else A.lang
    print("測試模型:", ", ".join(models), "/ 語言:", lang or "自動")
    tmp = tempfile.mkdtemp(prefix="lcbench")
    clips = []   # (來源, 類型, 開始秒, 音訊)
    for src in inputs:
        path = fetch_url(src, tmp) if re.match(r"https?://", src) else src
        print("讀取", path)
        audio = load_audio(path)
        for kind, s, e in pick_chunks(audio, A.n, A.quiet_n):
            clips.append((os.path.basename(src) if not src.startswith("http") else src, kind, s / S.SR, audio[s:e]))
    total_sec = sum(len(c[3]) for c in clips if c[1] == "人聲") / S.SR
    print(f"共 {len(clips)} 段(人聲 {total_sec:.0f} 秒)")
    results, stats = {}, {}
    sess = FakeSess(lang)
    for name in models:
        print(f"\n=== {name} ===")
        unload()   # 先釋放上一個模型,顯示卡記憶體才量得準
        base = gpu_used_mb()
        t0 = time.time()
        try:
            S.load_model(name, lambda t: print("  ", t), None)
        except Exception as e:
            print("   載入失敗:", e)
            stats[name] = dict(error=str(e))
            continue
        load_s = time.time() - t0
        vram = (gpu_used_mb() - base) if base is not None else None
        res, infer_s = [], 0.0
        for i, (src, kind, st, a) in enumerate(clips):
            t = time.time()
            try:
                text, _ = S.transcribe(a, sess, True)
            except Exception as e:
                text = f"[錯誤] {e}"
            dt = time.time() - t
            if kind == "人聲": infer_s += dt
            garbage = bool(text) and S.is_garbage(text, len(a) / S.SR)
            res.append((text, dt, garbage))
            print(f"  {i + 1:>3}/{len(clips)} {dt * 1000:6.0f}ms {text[:60]}")
        quiet_hits = sum(1 for (src, kind, st, a), (t, dt, g) in zip(clips, res) if kind == "無人聲" and t and not g)
        results[name] = res
        stats[name] = dict(load=load_s, infer=infer_s, rtf=total_sec / infer_s if infer_s else 0,
                           vram=vram, quiet=quiet_hits, quiet_n=sum(1 for c in clips if c[1] == "無人聲"),
                           ct=S.MODEL.get("ct"), dev=S.MODEL.get("device"))
    unload()   # 釋放最後一個模型(外部辨識服務要結束)
    write_report(models, clips, results, stats, lang)
    shutil.rmtree(tmp, ignore_errors=True)


def vram_txt(v):
    return "" if v is None else f"{v} MB"


def write_report(models, clips, results, stats, lang):
    out_dir = os.path.join(HERE, "bench")
    os.makedirs(out_dir, exist_ok=True)
    path = os.path.join(out_dir, datetime.datetime.now().strftime("report-%Y%m%d-%H%M.html"))
    e = html.escape
    rows = []
    for i, (src, kind, st, a) in enumerate(clips):
        cells = []
        for m in models:
            if m not in results:
                cells.append("<td class=err>—</td>"); continue
            t, dt, g = results[m][i]
            cls = "g" if g else ("q" if kind == "無人聲" and t else "")
            cells.append(f"<td class='{cls}'>{e(t) or '<i>(無輸出)</i>'}<div class=ms>{dt * 1000:.0f} ms</div></td>")
        rows.append(f"<tr class='{'quiet' if kind == '無人聲' else ''}'><td class=src>{i + 1}. {e(kind)}<br>"
                    f"<small>{e(src)} @{int(st // 60)}:{st % 60:04.1f}</small><br>"
                    f"<audio controls preload=none src='data:audio/wav;base64,{wav_b64(a)}'></audio></td>{''.join(cells)}</tr>")
    head = "".join(f"<th>{e(m)}</th>" for m in models)
    summ = []
    for m in models:
        s = stats.get(m, {})
        if "error" in s:
            summ.append(f"<tr><td>{e(m)}</td><td colspan=6 class=err>載入失敗:{e(s['error'])}</td></tr>"); continue
        summ.append(f"<tr><td>{e(m)}</td><td>{e(str(s['dev']))} / {e(str(s['ct']))}</td><td>{s['load']:.1f} 秒</td>"
                    f"<td>{s['infer']:.1f} 秒</td><td>{s['rtf']:.1f} 倍</td>"
                    f"<td>{vram_txt(s['vram'])}</td>"
                    f"<td>{s['quiet']} / {s['quiet_n']}</td></tr>")
    doc = f"""<!doctype html><meta charset=utf-8><title>辨識模型比較 {datetime.datetime.now():%Y-%m-%d %H:%M}</title>
<style>body{{font:14px/1.5 system-ui,'Microsoft JhengHei';margin:16px;background:#1e1e1e;color:#ddd}}
table{{border-collapse:collapse;width:100%}}td,th{{border:1px solid #444;padding:6px;vertical-align:top}}
th{{background:#2a2a2a;position:sticky;top:0}}.src{{width:260px}}audio{{width:250px;height:32px}}
.ms{{color:#888;font-size:12px}}.g{{color:#888;text-decoration:line-through}}.q{{background:#4a2a2a}}
tr.quiet td.src{{background:#2a2a3a}}.err{{color:#e57373}}small{{color:#999}}</style>
<h2>辨識模型比較(語言:{e(lang or '自動')})</h2>
<table><tr><th>模型</th><th>裝置 / 精度</th><th>載入時間</th><th>辨識總時間(人聲段)</th><th>比即時快</th><th>顯示卡記憶體增加</th><th>無人聲段有輸出</th></tr>{''.join(summ)}</table>
<p><small>刪除線 = 字幕服務會當成幻覺丟掉的輸出;紅底 = 語音偵測判斷沒有人聲卻輸出文字(也可能是歌聲或悄悄話,請播放確認)。不套用修正字典與熱詞。
顯示卡記憶體是載入前後整張卡的差值,同時開著的其他程式會影響數字。</small></p>
<table><tr><th>片段</th>{head}</tr>{''.join(rows)}</table>"""
    with open(path, "w", encoding="utf-8") as f:
        f.write(doc)
    print("\n報告:", path)
    if os.name == "nt":
        os.startfile(path)


if __name__ == "__main__":
    main()
