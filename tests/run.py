# -*- coding: utf-8 -*-
# 直播即時字幕 自動測試。用法見 tests/README.md
#   python tests/run.py                 全部
#   python tests/run.py --quick         只跑 Python 與 JS 邏輯,不開瀏覽器
#   python tests/run.py archive sites   只跑名稱含這些字的
#   python tests/run.py --update-golden 重新產生提示詞 / 請求的基準(只有「故意」改提示詞或請求時才用)
#   python tests/run.py --setup         建立 / 更新 tests/.venv(第一次會自動執行)
import os, sys, subprocess, shutil, time, traceback, importlib.util, inspect, io, contextlib

HERE = os.path.dirname(os.path.abspath(__file__))
VENV = os.path.join(HERE, ".venv")
VPY = os.path.join(VENV, "Scripts" if os.name == "nt" else "bin", "python.exe" if os.name == "nt" else "python")
sys.dont_write_bytecode = True
for s in (sys.stdout, sys.stderr):
    if hasattr(s, "reconfigure"): s.reconfigure(encoding="utf-8", errors="replace")


def setup():
    print("建立測試環境 tests/.venv(只裝在這個資料夾,不影響 FWhisperGUI)…", flush=True)
    if not os.path.exists(VPY):
        subprocess.check_call([sys.executable, "-m", "venv", VENV])
    subprocess.check_call([VPY, "-m", "pip", "install", "-q", "--disable-pip-version-check", "-r", os.path.join(HERE, "requirements.txt")])
    if not os.environ.get("LC_CHROME"):
        subprocess.check_call([VPY, "-m", "playwright", "install", "chromium"])
    open(os.path.join(VENV, "ready"), "w").close()


def main():
    args = sys.argv[1:]
    flags = {a for a in args if a.startswith("--")}
    names = [a for a in args if not a.startswith("--")]
    bad = flags - {"--quick", "--setup", "--update-golden", "--no-venv"}
    if bad:
        print("不認得的參數:", " ".join(bad)); return 2
    if "--no-venv" not in flags and os.path.abspath(sys.prefix) != os.path.abspath(VENV):
        if "--setup" in flags or not os.path.exists(os.path.join(VENV, "ready")):
            setup()
        return subprocess.call([VPY, os.path.abspath(__file__), *args])
    if "--setup" in flags:
        return 0
    if "--update-golden" in flags:
        os.environ["LC_UPDATE_GOLDEN"] = "1"
        names = names or ["requests"]
    sys.path.insert(0, HERE)
    import lib
    files = []
    for d, ext in (("py", ".py"), ("js", ".js")) + ((("browser", ".py"),) if "--quick" not in flags else ()):
        files += [(d, os.path.join(HERE, d, f)) for f in sorted(os.listdir(os.path.join(HERE, d))) if f.startswith("test_") and f.endswith(ext)]
    results = []     # (名稱, ok / fail / skip, 說明)
    t0 = time.time()

    def report(name, st, why=""):
        results.append((name, st, why))
        print(f"  {'✓' if st == 'ok' else '－' if st == 'skip' else '△' if st == 'known' else '✗'} {name}" + (f"({why})" if st in ("skip", "known") else ""), flush=True)
        if st == "fail": print("      " + why.strip().replace("\n", "\n      "), flush=True)

    for kind, f in files:
        base = os.path.splitext(os.path.basename(f))[0]
        if kind == "js":
            if names and not any(n in base for n in names): continue
            print(f"[{base}]", flush=True)
            node = shutil.which("node")
            if not node: report(base, "skip", "沒有安裝 Node.js"); continue
            r = subprocess.run([node, f], capture_output=True, text=True, encoding="utf-8", errors="replace", env=dict(os.environ, LC_SRC=lib.SRC), timeout=120)
            report(base, "ok" if r.returncode == 0 else "fail", (r.stdout + r.stderr)[-3000:])
            continue
        spec = importlib.util.spec_from_file_location(base, f)
        shown = False
        try:
            mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
            fns = [(n, fn) for n, fn in vars(mod).items() if n.startswith("test_") and callable(fn) and getattr(fn, "__module__", "") == base]
        except Exception:
            report(base, "fail", traceback.format_exc()); continue
        for n, fn in fns:
            if names and not any(x in base or x in n for x in names): continue
            if not shown: print(f"[{base}]", flush=True); shown = True
            title = n[5:] + (f" {fn.__doc__.strip()}" if fn.__doc__ else "")
            try:
                with contextlib.redirect_stdout(io.StringIO()):     # 程式自己的記錄不顯示
                    if "b" in inspect.signature(fn).parameters:
                        with lib.browser() as b: fn(b); b.check_errors()
                    else: fn()
                if getattr(fn, "known", ""): report(title, "fail", f"這個已知問題已經修好了,請拿掉測試上的 @known 標記:{fn.known}")
                else: report(title, "ok")
            except Exception as e:
                if "Executable doesn't exist" in str(e):
                    print("\n找不到測試用的 Chromium,請執行:python tests/run.py --setup"); lib.cleanup(); return 1
                if isinstance(e, lib.Skip): report(title, "skip", str(e)); continue
                if getattr(fn, "known", "") and isinstance(e, AssertionError): report(title, "known", fn.known); continue
                report(title, "fail", str(e) if isinstance(e, AssertionError) and str(e) else traceback.format_exc()[-2500:])
    lib.cleanup()
    c = {k: sum(r[1] == k for r in results) for k in ("ok", "fail", "skip", "known")}
    print(f"\n通過 {c['ok']}、失敗 {c['fail']}、略過 {c['skip']}、已知問題 {c['known']}(共 {time.time() - t0:.0f} 秒)")
    for n, st, _ in results:
        if st == "fail": print("  失敗:", n)
        if st == "known": print("  已知問題:", n)
    if not results: print("沒有符合名稱的測試"); return 2
    return 1 if c["fail"] else 0


if __name__ == "__main__":
    sys.exit(main())
