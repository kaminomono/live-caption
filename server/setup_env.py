# -*- coding: utf-8 -*-
# 檢查 / 安裝 / 修復字幕服務的執行環境(與 FWhisperGUI 共用 %LOCALAPPDATA%\FWhisperGUI\venv)
# 安裝內容與 FWhisperGUI「安裝 / 修復環境」相同,另加 websockets
# 用法:由 安裝服務啟動器.bat 以 venv 的 python 執行;加 --repair 會強制重新安裝全部套件
import os, sys, time, shutil, subprocess, importlib.metadata as md, json, hashlib, zipfile, tempfile, urllib.request

REPAIR = "--repair" in sys.argv
HAAS = "--haas" in sys.argv          # 另外安裝 Haas-JA(speech.cpp + 模型)
APP = os.path.join(os.environ.get("LOCALAPPDATA", os.path.expanduser("~")), "FWhisperGUI")
SPEECH_DIR = os.path.join(APP, "speech.cpp")
SPEECH_REPO = "nyosegawa/speech.cpp"
SPEECH_FALLBACK = "v0.20.0"          # Haas-JA v1.5 需要 0.20.0 以上(v1.0 需要 0.9.4 以上)
# 要預先下載的 speech.cpp 模型:--pull 名稱,名稱(設定頁「更新 speech.cpp」會帶目前選的模型;預設 haas-ja-v1.5)
PULL = next((a.split("=", 1)[1] for a in sys.argv if a.startswith("--pull=")), "haas-ja-v1.5")
PIP = [sys.executable, "-m", "pip", "install", "--upgrade", "--disable-pip-version-check"]


def run(cmd):
    print("   >", " ".join(cmd[2:] if cmd[:2] == [sys.executable, "-m"] else cmd), flush=True)
    return subprocess.call(cmd)


def can_import(code):
    # 在獨立行程測試,避免半壞的套件影響本程式
    return subprocess.call([sys.executable, "-c", code], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) == 0


def ver(dist):
    try: return md.version(dist)
    except md.PackageNotFoundError: return None


def find_nvidia_smi():
    p = shutil.which("nvidia-smi")
    if p: return p
    for c in (r"C:\Windows\System32\nvidia-smi.exe",
              r"C:\Program Files\NVIDIA Corporation\NVSMI\nvidia-smi.exe"):
        if os.path.exists(c): return c
    return None


def gpu_info():
    smi = find_nvidia_smi()
    if not smi: return None, ""
    try:
        name = subprocess.run([smi, "--query-gpu=name", "--format=csv,noheader"], capture_output=True,
                              text=True, timeout=15).stdout.strip().splitlines()[0]
        full = subprocess.run([smi], capture_output=True, text=True, timeout=15).stdout
        cuda = full.split("CUDA Version:")[1].split()[0] if "CUDA Version:" in full else ""
        return name, cuda
    except Exception:
        return None, ""


def main():
    print(f"   Python: {sys.executable} ({sys.version.split()[0]})")
    gpu, cuda = gpu_info()
    print(f"   GPU: {gpu or '未偵測到 NVIDIA,將使用 CPU'}" + (f"(驅動支援 CUDA {cuda})" if cuda else ""))

    # (名稱, 已安裝檢查, pip 套件, 是否必要)
    steps = [
        ("faster-whisper", lambda: can_import("import faster_whisper, av"), ["faster-whisper", "av>=14,<16"], True),
        ("OpenCC(簡轉繁)", lambda: can_import("import opencc"), ["opencc-python-reimplemented"], False),
        ("websockets", lambda: can_import("import websockets") and int((ver("websockets") or "0").split(".")[0]) >= 12,
         ["websockets>=12"], True),
    ]
    if gpu:
        steps.append(("CUDA 12 cuBLAS / cuDNN(約 1GB)",
                      lambda: bool(ver("nvidia-cublas-cu12") and ver("nvidia-cudnn-cu12")),
                      ["nvidia-cublas-cu12", "nvidia-cudnn-cu12"], True))

    todo = []
    for st in steps:
        ok = st[1]()
        print(f"   {'✓' if ok else '✗'} {st[0]}" + ("" if ok else "(未安裝或已損壞)"))
        if REPAIR or not ok: todo.append(st)
    if not todo:
        print("   環境完整,不需安裝")
    else:
        print(f"\n   需要{'重新' if REPAIR else ''}安裝 {len(todo)} 項,開始安裝...")
        run(PIP + ["pip"])
        failed = []
        for name, check, pkgs, required in todo:
            print(f"\n   ── 安裝 {name}")
            extra = ["--force-reinstall"] if REPAIR else []
            if run(PIP + extra + pkgs) != 0 or not check():
                failed.append((name, required))
                print(f"   ✗ {name} 安裝失敗" + ("" if required else "(非必要,繁體轉換將停用)"))
        if any(r for _, r in failed):
            print("\n   必要套件安裝失敗,請確認網路連線後重新執行;若持續失敗可加上 --repair 參數強制重裝")
            return 1

    # 重裝 faster-whisper 會帶回 CPU 版 onnxruntime,讓人聲分離變慢(v2.1.2)
    try:
        import setup_sep
        if not setup_sep.fix_mixed():
            print("   ⚠ onnxruntime 修正失敗,人聲分離可能無法使用;可重新執行本檔,人聲分離選 Y")
    except Exception as e:
        print(f"   ⚠ 無法檢查 onnxruntime:{e}")

    # 確認 GPU 可被 CTranslate2 使用
    try:
        r = subprocess.run([sys.executable, "-c", "import ctranslate2;print(ctranslate2.get_cuda_device_count())"],
                           capture_output=True, text=True, timeout=120)
        n = int(r.stdout.strip() or 0)
    except Exception:
        n = 0
    if gpu:
        print(f"\n   CTranslate2 可用 CUDA 裝置: {n}")
        if n == 0:
            print("   ⚠ 有 NVIDIA 顯示卡但無法使用 CUDA,請更新 NVIDIA 驅動;服務會自動改用 CPU")
        try:
            if cuda and float(cuda) < 12:
                print("   ⚠ 驅動支援的 CUDA 版本低於 12,請更新 NVIDIA 驅動")
        except ValueError:
            pass
    app = os.path.join(os.environ.get("LOCALAPPDATA", os.path.expanduser("~")), "FWhisperGUI")
    for d in ("models", "dicts"):
        os.makedirs(os.path.join(app, d), exist_ok=True)
    return 0


def fetch(url, dest=None):
    req = urllib.request.Request(url, headers={"User-Agent": "live-caption-setup"})
    with urllib.request.urlopen(req, timeout=60) as r:
        if dest is None:
            return r.read()
        total = int(r.headers.get("Content-Length") or 0)
        done = 0
        with open(dest, "wb") as f:
            while True:
                b = r.read(1 << 20)
                if not b: break
                f.write(b); done += len(b)
                if total:
                    print(f"\r   下載中 {done / total * 100:5.1f}%({done >> 20} / {total >> 20} MB)", end="", flush=True)
        print()


def latest_tag():
    try:
        return json.loads(fetch(f"https://api.github.com/repos/{SPEECH_REPO}/releases/latest"))["tag_name"]
    except Exception:
        # API 被擋或超過次數限制時,改從 releases/latest 的轉址取得版本
        try:
            req = urllib.request.Request(f"https://github.com/{SPEECH_REPO}/releases/latest", headers={"User-Agent": "live-caption-setup"})
            with urllib.request.urlopen(req, timeout=30) as r:
                return r.geturl().rstrip("/").rsplit("/", 1)[-1]
        except Exception:
            return SPEECH_FALLBACK      # 都失敗時使用已驗證可用的版本


def install_haas():
    """下載 speech.cpp Windows Vulkan 版(核對 SHA256SUMS),再預先下載 Haas-JA 模型"""
    print("\n   ── Haas-JA 日文辨識引擎(speech.cpp)")
    if os.name != "nt":
        print("   ✗ 只支援 Windows"); return 1
    vk = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "vulkan-1.dll")
    if not os.path.exists(vk):
        print("   ✗ 找不到 vulkan-1.dll:請先安裝 / 更新顯示卡驅動程式(NVIDIA / AMD / Intel)"); return 1
    exe = os.path.join(SPEECH_DIR, "speech.exe")
    tag = latest_tag()
    ver = tag.lstrip("v")
    cur = ""
    if os.path.exists(exe):
        cur = subprocess.run([exe, "--version"], capture_output=True, text=True).stdout.strip()
    if cur.startswith(f"speech.cpp {ver},") and not REPAIR:
        print(f"   ✓ speech.cpp {ver} 已是最新版")
    else:
        archive = f"speech-{ver}-windows-x64-vulkan.zip"
        base = f"https://github.com/{SPEECH_REPO}/releases/download/{tag}"
        sums = fetch(base + "/SHA256SUMS").decode()
        expected = next((ln.split()[0].lower() for ln in sums.splitlines()
                         if len(ln.split()) == 2 and ln.split()[1].lstrip("*") == archive), None)
        if not expected:
            print(f"   ✗ SHA256SUMS 沒有 {archive}"); return 1
        with tempfile.TemporaryDirectory() as tmp:
            zp = os.path.join(tmp, archive)
            print(f"   下載 {archive}")
            fetch(f"{base}/{archive}", zp)
            h = hashlib.sha256()
            with open(zp, "rb") as f:
                for b in iter(lambda: f.read(1 << 20), b""): h.update(b)
            if h.hexdigest() != expected:
                print("   ✗ 檔案雜湊不符,已取消安裝"); return 1
            out = os.path.join(tmp, "unpacked")
            zipfile.ZipFile(zp).extractall(out)
            stop_speech()
            if os.path.exists(SPEECH_DIR):
                shutil.rmtree(SPEECH_DIR, ignore_errors=True)
            shutil.move(out, SPEECH_DIR)
        print(f"   ✓ 已安裝 speech.cpp {ver} 到 {SPEECH_DIR}")
    for name in [n.strip() for n in PULL.split(",") if n.strip()]:
        print(f"   下載 {name} 模型(約 700MB,已下載會略過)...")
        if subprocess.call([exe, "pull", name]) != 0:
            print("   ✗ 模型下載失敗,可稍後重新執行;第一次使用時也會自動下載"); return 1
    print("   ✓ Haas-JA 安裝完成:設定頁 → 模型選「haas-ja」(v1.5)或「haas-ja-v1.0」(舊版)")
    return 0


def stop_speech():
    """更新前結束正在執行的 speech.exe(只結束本程式安裝的那一份;字幕服務下次辨識時會自動重新啟動)"""
    if os.name != "nt":
        return
    exe = os.path.join(SPEECH_DIR, "speech.exe").replace("'", "''")
    ps = f"Get-Process speech -ErrorAction SilentlyContinue | Where-Object {{ $_.Path -eq '{exe}' }} | Stop-Process -Force"
    subprocess.call(["powershell", "-NoProfile", "-Command", ps], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(1)


if __name__ == "__main__":
    if HAAS and "--only-haas" in sys.argv:
        sys.exit(install_haas())
    rc = main()
    if rc == 0 and HAAS:
        install_haas()      # Haas 失敗不影響主要環境
    sys.exit(rc)
