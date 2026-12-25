# -*- coding: utf-8 -*-
# 安裝程式:只記錄要執行的 pip 指令,不會真的安裝
import types
from lib import load, eq, ok


def pip(have, gpu=True):
    """假的 pip:have = 目前安裝的套件。跟真的一樣,兩個 onnxruntime 共用檔案:後裝的蓋掉前面的,移除其中一個會讓另一個缺檔"""
    M = load("setup_sep"); st = dict(have=set(have), files=have[-1] if have else None, cmds=[]); M.nvidia = lambda: gpu
    def run(c, **k):
        a = c[c.index("pip") + 1:]; st["cmds"].append(a); names = [x.split("[")[0] for x in a[1:] if not x.startswith("-")]
        for n in names:
            if a[0] == "uninstall": st["have"].discard(n); st["files"] = None
            elif n not in st["have"] or "--force-reinstall" in a: st["have"].add(n); st["files"] = n
        return types.SimpleNamespace(returncode=0, stdout="", stderr="")
    M.subprocess = types.SimpleNamespace(run=run); M.installed = lambda n: n in st["have"]; return M, st


def test_onnxruntime():
    """人聲分離:裝完只剩一個 onnxruntime,而且檔案完整(有 NVIDIA 顯示卡用 GPU 版)"""
    G, C = "onnxruntime-gpu", "onnxruntime"
    for have, gpu, want in (([], True, G), ([C], True, G), ([G, C], True, G), ([G], True, G), ([], False, C), ([C, G], False, C)):
        M, st = pip(have, gpu); ok(M.install_runtime(), "安裝"); eq((st["have"], st["files"]), ({want}, want), f"原本有 {have}、顯示卡 {gpu}")


def test_onnxruntime_mixed():
    """重裝 faster-whisper 會帶回 CPU 版:兩個都在時修好;只有一個時不動(沒選人聲分離的人不用多下載)"""
    G, C = "onnxruntime-gpu", "onnxruntime"
    M, st = pip([G, C]); ok(M.fix_mixed(), "修好"); eq((st["have"], st["files"]), ({G}, G))
    for have in ([C], [G], []): M, st = pip(have); M.fix_mixed(); eq(st["cmds"], [], f"只有 {have} 時不應該執行 pip")
