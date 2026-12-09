# -*- coding: utf-8 -*-
# 下載 / 更新官方 llama.cpp 的 Windows 版 llama-server(設定頁「內建啟動」用)
# 安裝到 %LOCALAPPDATA%\FWhisperGUI\llama.cpp;NVIDIA 顯示卡用 CUDA 12.4 版(含 cudart),其他顯示卡用 Vulkan 版,都沒有用 CPU 版
# 用法:python llama_get.py [--force] [--status 進度檔.json]
#   --force   已是最新版也重新下載
#   --status  把進度寫進 JSON 檔(設定頁按「下載 / 更新」時由服務啟動器在背景執行,設定頁讀這個檔顯示進度)
import os, sys, json, re, shutil, hashlib, zipfile, tempfile, urllib.request, time

APP = os.path.join(os.environ.get("LOCALAPPDATA", os.path.expanduser("~")), "FWhisperGUI")
LLAMA_DIR = os.path.join(APP, "llama.cpp")
EXE = os.path.join(LLAMA_DIR, "llama-server.exe")
VER_FILE = os.path.join(LLAMA_DIR, "live-caption-version.json")
REPO = "ggml-org/llama.cpp"
UA = {"User-Agent": "live-caption-setup"}
FORCE = "--force" in sys.argv
STATUS = sys.argv[sys.argv.index("--status") + 1] if "--status" in sys.argv else None


def report(state, text, pct=None):
    # state: run 進行中 / done 完成 / error 失敗
    print(("\r" if pct is not None else "") + "   " + text, end="" if pct is not None else "\n", flush=True)
    if STATUS:
        try:
            with open(STATUS + ".tmp", "w", encoding="utf-8") as f:
                json.dump(dict(state=state, text=text, pct=pct, at=time.time()), f, ensure_ascii=False)
            os.replace(STATUS + ".tmp", STATUS)
        except OSError:
            pass


def installed():
    try:
        with open(VER_FILE, encoding="utf-8") as f:
            v = json.load(f)
    except Exception:
        v = {}
    v["exists"] = os.path.isfile(EXE)
    v["exe"] = EXE
    return v


def gpu_kind():
    from shutil import which
    smi = which("nvidia-smi") or next((p for p in (r"C:\Windows\System32\nvidia-smi.exe",
                                                   r"C:\Program Files\NVIDIA Corporation\NVSMI\nvidia-smi.exe")
                                       if os.path.exists(p)), None)
    if smi:
        return "cuda-12.4"
    vk = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "vulkan-1.dll")
    return "vulkan" if os.path.exists(vk) else "cpu"


def get_json(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=30) as r:
        return json.loads(r.read())


def pick_release(kind):
    # 回傳 (版本, [(檔名, 網址, sha256 或 None), ...]);主程式與 cudart 必須在同一個版本裡
    pat = re.compile(rf"^llama-(b\d+)-bin-win-{re.escape(kind)}-x64\.zip$")
    for rel in get_json(f"https://api.github.com/repos/{REPO}/releases?per_page=15"):
        if rel.get("draft") or rel.get("prerelease"):
            continue
        assets = {a["name"]: a for a in rel.get("assets", [])}
        main = next((a for n, a in assets.items() if pat.match(n)), None)
        if not main:
            continue
        need = [main]
        if kind.startswith("cuda"):
            rt = assets.get(f"cudart-llama-bin-win-{kind}-x64.zip")
            if not rt:
                continue
            need.append(rt)
        out = []
        for a in need:
            d = a.get("digest") or ""
            out.append((a["name"], a["browser_download_url"], d[7:].lower() if d.startswith("sha256:") else None))
        return pat.match(main["name"]).group(1), out
    raise RuntimeError(f"最近的版本裡找不到 Windows {kind} 版")


def download(url, dest, label):
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60) as r:
        total = int(r.headers.get("Content-Length") or 0)
        done = 0
        last = 0
        with open(dest, "wb") as f:
            while True:
                b = r.read(1 << 20)
                if not b:
                    break
                f.write(b)
                done += len(b)
                if total and time.time() - last > 0.5:
                    last = time.time()
                    report("run", f"下載 {label} {done / total * 100:5.1f}%({done >> 20} / {total >> 20} MB)",
                           round(done / total * 100, 1))
    print()


def main():
    if os.name != "nt":
        report("error", "只支援 Windows")
        return 1
    kind = gpu_kind()
    report("run", f"查詢最新版本(顯示卡類型:{kind})…")
    try:
        tag, files = pick_release(kind)
    except Exception as e:
        report("error", f"查詢版本失敗:{e}")
        return 1
    cur = installed()
    if cur.get("exists") and cur.get("tag") == tag and cur.get("kind") == kind and not FORCE:
        report("done", f"llama-server 已是最新版 {tag}({kind})")
        return 0
    with tempfile.TemporaryDirectory() as tmp:
        out = os.path.join(tmp, "unpacked")
        os.makedirs(out)
        for name, url, sha in files:
            zp = os.path.join(tmp, name)
            download(url, zp, name)
            if sha:
                h = hashlib.sha256()
                with open(zp, "rb") as f:
                    for b in iter(lambda: f.read(1 << 20), b""):
                        h.update(b)
                if h.hexdigest() != sha:
                    report("error", f"{name} 雜湊不符,已取消安裝")
                    return 1
            zipfile.ZipFile(zp).extractall(out)
        # 有的壓縮檔會多包一層資料夾:找到 llama-server.exe 所在位置當根目錄
        root = next((d for d, _, fs in os.walk(out) if "llama-server.exe" in fs), None)
        if not root:
            report("error", "壓縮檔裡沒有 llama-server.exe")
            return 1
        if root != out:
            # cudart 的 DLL 解壓在最外層,一起搬進 llama-server.exe 所在資料夾
            for n in os.listdir(out):
                p = os.path.join(out, n)
                if os.path.isfile(p) and not os.path.exists(os.path.join(root, n)):
                    shutil.move(p, root)
        with open(os.path.join(root, os.path.basename(VER_FILE)), "w", encoding="utf-8") as f:
            json.dump(dict(tag=tag, kind=kind, at=time.strftime("%Y-%m-%d %H:%M")), f, ensure_ascii=False)
        os.makedirs(APP, exist_ok=True)
        # 先把舊版整個改名:有檔案被執行中的 llama-server 鎖住時改名會直接失敗,舊版完整保留;
        # 不先用 rmtree 刪除,避免刪到一半失敗留下缺檔、無法使用的舊版
        old = None
        if os.path.exists(LLAMA_DIR):
            old = LLAMA_DIR + ".old-" + str(int(time.time()))
            try:
                os.rename(LLAMA_DIR, old)
            except OSError:
                report("error", "舊版 llama-server 正在執行,無法覆蓋:請先在設定頁按「關閉」再更新")
                return 1
        try:
            shutil.move(root, LLAMA_DIR)
        except Exception:
            # 新版放不進去:清掉放到一半的檔案,把舊版改回原名
            shutil.rmtree(LLAMA_DIR, ignore_errors=True)
            if old:
                os.rename(old, LLAMA_DIR)
            raise
        if old:
            shutil.rmtree(old, ignore_errors=True)
    report("done", f"已安裝 llama-server {tag}({kind})到 {LLAMA_DIR}")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:
        report("error", f"下載失敗:{e}")
        sys.exit(1)
