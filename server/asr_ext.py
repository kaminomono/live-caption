# -*- coding: utf-8 -*-
# 外部辨識引擎:Cohere Transcribe 2(v1.16.0)
#   CrispASR(C++ / ggml)的 HTTP 服務載入 GGUF 模型,不需要 PyTorch
#   「啟動一個本機 HTTP 服務 → POST /v1/audio/transcriptions」,與 Haas-JA 相同的做法
#   (v1.16.0 測試過官方 transformers 版:辨識結果與 GGUF 版相同,但較慢、較吃顯示卡記憶體,已移除)
# 字幕服務(live_caption_server.py)與比較測試(asr_bench.py)共用
import os, io, re, json, time, uuid, wave, socket, shutil, threading, subprocess, collections, urllib.request

import numpy as np
import procjob

SR = 16000
APP = os.path.join(os.environ.get("LOCALAPPDATA", os.path.expanduser("~")), "FWhisperGUI")
HERE = os.path.dirname(os.path.abspath(__file__))
CRISP_DIR = os.path.join(APP, "crispasr")              # setup_cohere.py 下載的 CrispASR
GGUF_DIR = os.path.join(APP, "models", "cohere-gguf")  # GGUF 模型(第一次使用時下載)

# 名稱 → 設定;q8_0 與原始 BF16 幾乎相同,大小約一半
COHERE = {
    "cohere2-nano-gguf": dict(kind="gguf", repo="cstr/cohere-transcribe-2.0-nano-GGUF",
                              file="cohere-transcribe-2-nano-q8_0.gguf", size="504MB"),
    "cohere2-gguf": dict(kind="gguf", repo="cstr/cohere-transcribe-2.0-GGUF",
                         file="cohere-transcribe-2-q8_0.gguf", size="2.3GB"),
}


def crisp_exe():
    if not os.path.isdir(CRISP_DIR):
        return None
    for d, _, fs in os.walk(CRISP_DIR):
        if "crispasr.exe" in fs:
            return os.path.join(d, "crispasr.exe")
        if "crispasr" in fs and os.name != "nt":
            return os.path.join(d, "crispasr")
    return None


def available():
    """已安裝執行環境的 Cohere 引擎名稱(模型檔可能還沒下載,第一次使用時下載)"""
    return list(COHERE) if crisp_exe() else []


def downloaded(name):
    return os.path.exists(os.path.join(GGUF_DIR, COHERE[name]["file"]))


def wav_bytes(audio):
    b = io.BytesIO()
    with wave.open(b, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(SR)
        w.writeframes((np.clip(audio, -1, 1) * 32767).astype(np.int16).tobytes())
    return b.getvalue()


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def guess_lang(text):
    # 沒指定語言時,依文字判斷(繁體轉換、句子要不要加空白用)
    if re.search(r"[぀-ヿ]", text): return "ja"
    if re.search(r"[가-힯]", text): return "ko"
    if re.search(r"[一-鿿]", text): return "zh"
    return "en"


class CohereBackend:
    """啟動本機 HTTP 辨識服務並以 /v1/audio/transcriptions 辨識;單次逾時 20 秒,失敗自動重啟一次"""

    def __init__(self, name, notify, dev="cuda", threads=4, low_priority=True):
        self.name, self.notify, self.dev, self.threads, self.low = name, notify, dev, threads, low_priority
        self.cfg = COHERE[name]
        self.proc = None
        self.url = None
        self.tail = collections.deque(maxlen=30)
        self.start()

    # ---------- 啟動 ----------
    def _gguf_path(self):
        c = self.cfg
        os.makedirs(GGUF_DIR, exist_ok=True)
        path = os.path.join(GGUF_DIR, c["file"])
        if not os.path.exists(path):
            self.notify(f"首次使用 {self.name},下載模型 {c['size']}(只需一次)...")
            from huggingface_hub import hf_hub_download
            hf_hub_download(c["repo"], c["file"], local_dir=GGUF_DIR)
        return path

    def _cmd(self, port):
        exe = crisp_exe()
        if not exe:
            raise RuntimeError("找不到 CrispASR,請執行 server\\安裝服務啟動器.bat 並選擇安裝 Cohere Transcribe 2")
        cmd = [exe, "--server", "-m", self._gguf_path(), "--backend", "cohere_v2",
               "--host", "127.0.0.1", "--port", str(port), "-t", str(self.threads)]
        if self.dev == "cpu":
            cmd.append("--no-gpu")
        return cmd, None

    def start(self, wait=300):
        port = free_port()
        cmd, env = self._cmd(port)
        flags = 0
        if os.name == "nt":
            flags = 0x08000000 | (0x00004000 if self.low else 0)   # 無視窗 + 低於正常優先序
        self.proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                     creationflags=flags, env=env, text=True, encoding="utf-8", errors="replace")
        procjob.bind(self.proc)   # 字幕服務結束時一起結束(v2.1.1)
        threading.Thread(target=self._drain, daemon=True).start()
        self.url = f"http://127.0.0.1:{port}"
        # 等服務回應 /health(載入模型)
        t0 = time.time()
        while time.time() - t0 < wait:
            if self.proc.poll() is not None:
                raise RuntimeError(f"{self.name} 啟動失敗(結束碼 {self.proc.returncode}):" + " / ".join(list(self.tail)[-3:]))
            try:
                with urllib.request.urlopen(self.url + "/health", timeout=2) as r:
                    if r.status == 200 and json.loads(r.read() or b"{}").get("status", "ok") == "ok":
                        return
            except Exception:
                pass
            time.sleep(0.5)
        self.close()
        raise RuntimeError(f"{self.name} 啟動逾時")

    def _drain(self):
        # 持續讀掉輸出(避免管線塞滿卡住),保留最後幾行做錯誤訊息,下載進度轉給擴充功能顯示
        last = 0
        try:
            for line in self.proc.stdout:
                line = line.strip()
                if not line: continue
                self.tail.append(line[-200:])
                if re.search(r"download|fetch|%\|", line, re.I) and time.time() - last > 2:
                    last = time.time()
                    self.notify(f"{self.name}:" + line[-80:])
        except Exception:
            pass

    # ---------- 辨識 ----------
    def _post(self, audio, lang, hot):
        bd = "----lc" + uuid.uuid4().hex
        parts = []
        def field(k, v):
            parts.append(f'--{bd}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode())
        if lang:
            field("language", lang)
        field("response_format", "json")
        if hot:
            field("hotwords", ",".join(w.replace(",", " ").replace("\n", " ") for w in hot[:50]))
        parts.append(f'--{bd}\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\n'
                     f'Content-Type: audio/wav\r\n\r\n'.encode() + wav_bytes(audio) + b"\r\n")
        parts.append(f"--{bd}--\r\n".encode())
        req = urllib.request.Request(self.url + "/v1/audio/transcriptions", data=b"".join(parts),
                                     headers={"Content-Type": "multipart/form-data; boundary=" + bd})
        with urllib.request.urlopen(req, timeout=20) as r:
            return json.loads(r.read().decode("utf-8")).get("text", "").strip()

    def transcribe(self, audio, lang=None, hot=None):
        """回傳 (文字, 語言);lang=None 時由模型自動判斷"""
        try:
            text = self._post(audio, lang, hot)
        except Exception as e:
            self.tail.append(f"辨識失敗:{e}")
            self.close()
            self.start(wait=180)
            text = self._post(audio, lang, hot)
        return text, lang or guess_lang(text)

    def close(self):
        if self.proc and self.proc.poll() is None:
            self.proc.kill()
            try: self.proc.wait(5)
            except Exception: pass
        self.proc = None
