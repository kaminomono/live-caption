# -*- coding: utf-8 -*-
# 安裝 Cohere Transcribe 2 辨識引擎(v1.16.0)
#   下載 CrispASR Windows 版(NVIDIA → CUDA 版、其他 → Vulkan 版)+ 預先下載 2B 模型(cohere2-gguf,2.3GB)
#   Nano 模型(cohere2-nano-gguf,504MB)在設定頁第一次選用時才下載
#   --force:已安裝也重新安裝
# 由 安裝服務啟動器.bat 以字幕服務的 venv python 執行(需要 huggingface_hub,faster-whisper 已附帶)
import os, sys, json, re, shutil, zipfile, tempfile, subprocess, urllib.request, time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from asr_ext import CRISP_DIR, GGUF_DIR, COHERE, crisp_exe

FORCE = "--force" in sys.argv
UA = {"User-Agent": "live-caption-setup"}
CRISP_REPO = "CrispStrobe/CrispASR"


def nvidia():
    if shutil.which("nvidia-smi"): return True
    return any(os.path.exists(p) for p in (r"C:\Windows\System32\nvidia-smi.exe",
                                           r"C:\Program Files\NVIDIA Corporation\NVSMI\nvidia-smi.exe"))


def get_json(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=30) as r:
        return json.loads(r.read())


def download(url, dest):
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60) as r:
        total = int(r.headers.get("Content-Length") or 0)
        done, last = 0, 0
        with open(dest, "wb") as f:
            while True:
                b = r.read(1 << 20)
                if not b: break
                f.write(b)
                done += len(b)
                if total and time.time() - last > 0.5:
                    last = time.time()
                    print(f"\r   下載 {done / total * 100:5.1f}%({done >> 20} / {total >> 20} MB)", end="", flush=True)
    print()


def install_crisp():
    print("\n   ── CrispASR(GGUF 版執行程式)")
    vfile = os.path.join(CRISP_DIR, "live-caption-version.json")
    kind = "cuda" if nvidia() else "vulkan"
    try:
        rel = get_json(f"https://api.github.com/repos/{CRISP_REPO}/releases/latest")
    except Exception as e:
        if crisp_exe():
            print(f"   ⚠ 查詢最新版失敗({e}),沿用已安裝的版本"); return True
        print(f"   ✗ 查詢最新版失敗:{e}"); return False
    tag = rel["tag_name"]
    try:
        with open(vfile, encoding="utf-8") as f: cur = json.load(f)
    except Exception:
        cur = {}
    if crisp_exe() and cur.get("tag") == tag and cur.get("kind") == kind and not FORCE:
        print(f"   ✓ CrispASR {tag}({kind})已是最新版"); return True
    want = f"crispasr-windows-x86_64-{kind}.zip"
    asset = next((a for a in rel.get("assets", []) if a["name"] == want), None) \
        or next((a for a in rel.get("assets", []) if a["name"] == "crispasr-windows-x86_64-cpu.zip"), None)
    if not asset:
        print(f"   ✗ {tag} 沒有 {want}"); return False
    print(f"   下載 {asset['name']}({tag})")
    with tempfile.TemporaryDirectory() as tmp:
        zp = os.path.join(tmp, asset["name"])
        download(asset["browser_download_url"], zp)
        out = os.path.join(tmp, "x")
        zipfile.ZipFile(zp).extractall(out)
        root = next((d for d, _, fs in os.walk(out) if "crispasr.exe" in fs), None)
        if not root:
            print("   ✗ 壓縮檔裡沒有 crispasr.exe"); return False
        if os.path.exists(CRISP_DIR):
            try: shutil.rmtree(CRISP_DIR)
            except OSError:
                print("   ✗ 舊版 CrispASR 正在執行,請先停止字幕後再安裝"); return False
        shutil.move(root, CRISP_DIR)
    with open(vfile, "w", encoding="utf-8") as f:
        json.dump(dict(tag=tag, kind=asset["name"]), f, ensure_ascii=False)
    print(f"   ✓ 已安裝 CrispASR {tag} 到 {CRISP_DIR}")
    return True


def fetch_gguf(name="cohere2-gguf"):
    from huggingface_hub import hf_hub_download
    os.makedirs(GGUF_DIR, exist_ok=True)
    c = COHERE[name]
    if os.path.exists(os.path.join(GGUF_DIR, c["file"])):
        print(f"   ✓ {name} 模型已下載"); return
    print(f"   下載 {name} 模型({c['file']},{c['size']})")
    hf_hub_download(c["repo"], c["file"], local_dir=GGUF_DIR)


def main():
    if os.name != "nt":
        print("   只支援 Windows"); return 1
    ok = install_crisp()
    if crisp_exe():
        fetch_gguf()
        print("   ✓ 可在設定頁「轉錄模型」選 cohere2-gguf(或較輕的 cohere2-nano-gguf,第一次選用時下載)")
    return 0 if ok else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:
        print(f"   ✗ 安裝失敗:{e}")
        sys.exit(1)
