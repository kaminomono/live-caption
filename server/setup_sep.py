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


def install_runtime():
    """裝好 onnxruntime(NVIDIA 顯示卡用 GPU 版),並確定只留一個"""
    gpu = nvidia()
    want, other = ("onnxruntime-gpu", "onnxruntime") if gpu else ("onnxruntime", "onnxruntime-gpu")
    if installed(other):
        # 兩個版本同時安裝會互相覆蓋,先移除另一個
        subprocess.run([sys.executable, "-m", "pip", "uninstall", "-y", other])
        # 兩個版本共用同一個資料夾:移除後 want 也會缺檔,但 pip 仍當作已安裝,一定要強制重裝(v2.1.2)
        if subprocess.run(PIP + ["--force-reinstall", "--no-deps", want]).returncode != 0:
            return False
    return subprocess.run(PIP + ["onnxruntime-gpu[cuda,cudnn]" if gpu else "onnxruntime"]).returncode == 0


def fix_mixed():
    """faster-whisper 需要 onnxruntime,重裝時會把 CPU 版帶回來、蓋掉 GPU 版;兩個都在時修好(setup_env.py 最後呼叫,v2.1.2)"""
    if not (installed("onnxruntime") and installed("onnxruntime-gpu")):
        return True
    print("\n   ── onnxruntime 同時有 CPU 版與 GPU 版,修正中")
    return install_runtime()


def main():
    gpu = nvidia()
    want = "onnxruntime-gpu" if gpu else "onnxruntime"
    print(f"\n   ── 人聲分離:{want}({'NVIDIA 顯示卡' if gpu else '沒有 NVIDIA 顯示卡,用 CPU'})")
    if not install_runtime():
        print(f"   ✗ {want} 安裝失敗")
        return 1
    print("\n   ── 人聲分離模型 Kim_Vocal_2(約 66MB)")
    try:
        vocal_sep.download(lambda t: print(t, end="", flush=True))
        print()
    except Exception as e:
        print(f"\n   ✗ 下載失敗:{e}")
        return 1
    # 確認能載入並實際分離 1 秒的聲音,顯示用 GPU 還是 CPU(DLL 路徑跟字幕服務相同)
    r = subprocess.run([sys.executable, "-c",
                        "import sys;sys.path.insert(0,r'%s');import vocal_sep as v,numpy as np;v.nvidia_dlls();s=v.Separator(lambda t:None);s.separate(np.zeros(16000,np.float32));print(s.device)"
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
