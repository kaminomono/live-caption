# -*- coding: utf-8 -*-
# 安裝人聲分離(v1.19.0):onnxruntime(NVIDIA 顯示卡裝 GPU 版)+ 下載 Kim_Vocal_2 模型(約 66MB)
# 由 安裝服務啟動器.bat 以字幕服務的 venv python 執行
import os, sys, shutil, subprocess

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import vocal_sep

PIP = [sys.executable, "-m", "pip", "install", "--upgrade", "--disable-pip-version-check"]


def nvidia():
    if shutil.which("nvidia-smi"): return True
    return any(os.path.exists(p) for p in (r"C:\Windows\System32\nvidia-smi.exe",
                                           r"C:\Program Files\NVIDIA Corporation\NVSMI\nvidia-smi.exe"))


def installed(name):
    r = subprocess.run([sys.executable, "-m", "pip", "show", name], capture_output=True, text=True)
    return r.returncode == 0


def main():
    gpu = nvidia()
    want, other = ("onnxruntime-gpu", "onnxruntime") if gpu else ("onnxruntime", "onnxruntime-gpu")
    print(f"\n   ── 人聲分離:{want}({'NVIDIA 顯示卡' if gpu else '沒有 NVIDIA 顯示卡,用 CPU'})")
    if installed(other):
        # 兩個版本同時安裝會互相覆蓋,先移除另一個
        subprocess.run([sys.executable, "-m", "pip", "uninstall", "-y", other])
    pkg = "onnxruntime-gpu[cuda,cudnn]" if gpu else "onnxruntime"
    if subprocess.run(PIP + [pkg]).returncode != 0:
        print(f"   ✗ {want} 安裝失敗")
        return 1
    print("\n   ── 人聲分離模型 Kim_Vocal_2(約 66MB)")
    try:
        vocal_sep.download(lambda t: print(t, end="", flush=True))
        print()
    except Exception as e:
        print(f"\n   ✗ 下載失敗:{e}")
        return 1
    # 確認能載入,並顯示用 GPU 還是 CPU
    r = subprocess.run([sys.executable, "-c",
                        "import sys;sys.path.insert(0,r'%s');import vocal_sep;s=vocal_sep.Separator(lambda t:None);print(s.device)"
                        % os.path.dirname(os.path.abspath(__file__))],
                       capture_output=True, text=True, timeout=180)
    dev = (r.stdout or "").strip().splitlines()[-1:] or [""]
    if r.returncode != 0:
        print("   ✗ 模型載入測試失敗:", (r.stderr or "").strip().splitlines()[-1:] or "")
        return 1
    print(f"   ✓ 人聲分離可用({dev[0]})" + ("" if dev[0] == "GPU" or not gpu else ";GPU 載入失敗,改用 CPU(較慢)"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
