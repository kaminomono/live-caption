# -*- coding: utf-8 -*-
# 人聲分離(v1.19.0):辨識前把背景音樂 / 伴奏去掉,只留人聲
#   模型:UVR 的 MDX-Net「Kim_Vocal_2」(ONNX,約 66MB,未標示授權:原作者與 UVR 皆未宣告;不隨本專案散布,安裝時才從原作者公開的 Release 下載),以 onnxruntime 執行(有 NVIDIA 顯示卡用 CUDA,否則用 CPU)
#   參數(依 UVR model_data):n_fft 7680、hop 1024、dim_f 3072、dim_t 256、compensate 1.009,44.1kHz 立體聲
#   字幕服務的聲音是 16kHz 單聲道:升到 44.1kHz、複製成兩聲道 → 分離 → 取平均降回 16kHz
import os, json, time, threading
import numpy as np

LOCAL = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
SEP_DIR = os.path.join(LOCAL, "FWhisperGUI", "models", "vocal-sep")
MODEL_NAME = "Kim_Vocal_2.onnx"
MODEL_URL = "https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/Kim_Vocal_2.onnx"
MODEL_SIZE = 66759214
SR_IN, SR_MODEL = 16000, 44100
N_FFT, HOP, DIM_F, DIM_T, COMPENSATE = 7680, 1024, 3072, 256, 1.009


def model_path():
    return os.path.join(SEP_DIR, MODEL_NAME)


def available():
    """回傳 (可用, 原因):onnxruntime 有裝而且模型檔已下載"""
    try:
        import onnxruntime  # noqa: F401
    except Exception:
        return False, "尚未安裝 onnxruntime(執行 server\\安裝服務啟動器.bat,人聲分離選 Y)"
    p = model_path()
    if not os.path.isfile(p) or os.path.getsize(p) < MODEL_SIZE * 0.9:
        return False, "尚未下載人聲分離模型(執行 server\\安裝服務啟動器.bat,人聲分離選 Y)"
    return True, ""


def resample(x, sr_from, sr_to):
    # FFT 重新取樣(一段最多幾十秒,夠快;不需要額外套件)
    n = len(x)
    if n == 0 or sr_from == sr_to:
        return x.astype(np.float32)
    m = int(round(n * sr_to / sr_from))
    X = np.fft.rfft(x)
    k = m // 2 + 1
    Y = np.zeros(k, dtype=np.complex128)
    c = min(k, len(X))
    Y[:c] = X[:c]
    return (np.fft.irfft(Y, m) * (m / n)).astype(np.float32)


def nvidia_dlls():
    """讓 onnxruntime 找得到 pip 安裝的 CUDA 12 cuBLAS / cuDNN(字幕服務啟動時已做過相同的設定;單獨執行時才要呼叫)"""
    import site
    for b in site.getsitepackages():
        nv = os.path.join(b, "nvidia")
        for d in os.listdir(nv) if os.path.isdir(nv) else []:
            p = os.path.join(nv, d, "bin")
            if os.path.isdir(p):
                os.environ["PATH"] = p + os.pathsep + os.environ.get("PATH", "")
                try: os.add_dll_directory(p)
                except Exception: pass


class Separator:
    def __init__(self, log=print):
        import onnxruntime as ort
        self.log = log
        prov = ["CPUExecutionProvider"]
        if "CUDAExecutionProvider" in ort.get_available_providers():
            try:
                if hasattr(ort, "preload_dlls"):
                    ort.preload_dlls()   # 載入 pip 安裝的 CUDA / cuDNN(onnxruntime-gpu[cuda,cudnn])
            except Exception as e:
                log(f"人聲分離:載入 CUDA 函式庫失敗({e}),改用 CPU")
            prov = ["CUDAExecutionProvider", "CPUExecutionProvider"]
        so = ort.SessionOptions()
        so.log_severity_level = 3
        self.sess = ort.InferenceSession(model_path(), sess_options=so, providers=prov)
        self.device = "GPU" if self.sess.get_providers()[0] == "CUDAExecutionProvider" else "CPU"
        self.inp = self.sess.get_inputs()[0].name
        self.window = (0.5 - 0.5 * np.cos(2 * np.pi * np.arange(N_FFT) / N_FFT)).astype(np.float32)   # periodic hann
        self.trim = N_FFT // 2
        self.chunk = HOP * (DIM_T - 1)
        self.gen = self.chunk - 2 * self.trim
        self.lock = threading.Lock()

    # ---- 與 torch.stft / istft(center=True、reflect、hann)相同的計算 ----
    def stft(self, x):
        # x: (C, chunk) → (C, n_bins, frames) complex
        p = N_FFT // 2
        xp = np.pad(x, ((0, 0), (p, p)), mode="reflect")
        frames = 1 + (xp.shape[1] - N_FFT) // HOP
        idx = np.arange(N_FFT)[None, :] + HOP * np.arange(frames)[:, None]
        fr = xp[:, idx] * self.window            # (C, frames, N_FFT)
        return np.fft.rfft(fr, axis=-1).transpose(0, 2, 1)

    def istft(self, spec, length):
        # spec: (C, n_bins, frames)
        fr = np.fft.irfft(spec.transpose(0, 2, 1), n=N_FFT, axis=-1) * self.window
        C, frames, _ = fr.shape
        total = N_FFT + HOP * (frames - 1)
        out = np.zeros((C, total), dtype=np.float32)
        wsum = np.zeros(total, dtype=np.float32)
        w2 = self.window ** 2
        for i in range(frames):
            out[:, i * HOP:i * HOP + N_FFT] += fr[:, i]
            wsum[i * HOP:i * HOP + N_FFT] += w2
        out /= np.maximum(wsum, 1e-8)
        p = N_FFT // 2
        return out[:, p:p + length]

    def run_chunk(self, mix):
        # mix: (2, chunk) → 人聲 (2, chunk)
        spec = self.stft(mix)[:, :DIM_F]                                     # (2, 3072, 256)
        x = np.stack([spec.real, spec.imag], axis=1).reshape(1, 4, DIM_F, -1).astype(np.float32)
        y = self.sess.run(None, {self.inp: x})[0].reshape(2, 2, DIM_F, -1)
        full = np.zeros((2, N_FFT // 2 + 1, y.shape[-1]), dtype=np.complex64)
        full[:, :DIM_F] = y[:, 0] + 1j * y[:, 1]
        return self.istft(full, mix.shape[1])

    def separate(self, audio16):
        """16kHz 單聲道 float32 → 只留人聲的 16kHz 單聲道"""
        with self.lock:
            n16 = len(audio16)
            x = resample(audio16, SR_IN, SR_MODEL)
            n = len(x)
            pad = self.gen - n % self.gen if n % self.gen else 0
            mix = np.concatenate([np.zeros(self.trim, np.float32), x, np.zeros(pad + self.trim, np.float32)])
            mix = np.stack([mix, mix])
            out = np.zeros((2, n + pad), dtype=np.float32)
            for i in range(0, n + pad, self.gen):
                seg = mix[:, i:i + self.chunk]
                res = self.run_chunk(seg)
                out[:, i:i + self.gen] = res[:, self.trim:self.trim + self.gen]
            voc = out[:, :n].mean(axis=0) * COMPENSATE
            y = resample(voc, SR_MODEL, SR_IN)[:n16]
            if len(y) < n16:
                y = np.pad(y, (0, n16 - len(y)))
            return y.astype(np.float32)


_SEP = {"obj": None, "err": None}


def get(log=print):
    """載入一次後共用;失敗時回傳 None 並記住原因(不重複嘗試)"""
    if _SEP["obj"] or _SEP["err"]:
        return _SEP["obj"]
    ok, why = available()
    if not ok:
        _SEP["err"] = why
        return None
    try:
        t0 = time.time()
        _SEP["obj"] = Separator(log)
        log(f"人聲分離模型就緒({_SEP['obj'].device},{time.time() - t0:.1f} 秒)")
    except Exception as e:
        _SEP["err"] = f"人聲分離模型載入失敗:{e}"
        log(_SEP["err"])
    return _SEP["obj"]


def unload():
    """卸載模型、釋放記憶體;也清掉上次失敗的原因,下次 get 會重新載入"""
    import gc
    _SEP["obj"] = _SEP["err"] = None
    gc.collect()


def error():
    return _SEP["err"]


def download(progress=print):
    """下載模型(安裝程式用)"""
    import urllib.request
    os.makedirs(SEP_DIR, exist_ok=True)
    p = model_path()
    if os.path.isfile(p) and os.path.getsize(p) == MODEL_SIZE:
        return True
    tmp = p + ".part"
    req = urllib.request.Request(MODEL_URL, headers={"User-Agent": "live-caption-setup"})
    with urllib.request.urlopen(req, timeout=60) as r, open(tmp, "wb") as f:
        total = int(r.headers.get("Content-Length") or MODEL_SIZE)
        done, last = 0, 0
        while True:
            b = r.read(1 << 20)
            if not b:
                break
            f.write(b)
            done += len(b)
            if time.time() - last > 0.5:
                last = time.time()
                progress(f"\r   下載 {done / total * 100:5.1f}%({done >> 20} / {total >> 20} MB)")
    os.replace(tmp, p)
    return True
