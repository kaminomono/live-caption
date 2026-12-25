# -*- coding: utf-8 -*-
# 把外部辨識引擎(speech.exe、crispasr.exe)綁在字幕服務上(v2.1.1)
#   Windows 的 Job Object 設成「關閉時結束裡面的行程」:字幕服務不管怎麼結束(正常關閉、當掉、被強制結束),
#   系統收回控制代碼時引擎就會一起結束,不會留著佔用顯示卡記憶體
import os

_JOB = None   # 不能關閉也不能被回收:關閉就等於結束引擎


def _job():
    global _JOB
    if _JOB:
        return _JOB
    import ctypes
    from ctypes import wintypes as w

    class Basic(ctypes.Structure):
        _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64), ("LimitFlags", w.DWORD),
                    ("MinimumWorkingSetSize", ctypes.c_size_t), ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", w.DWORD),
                    ("Affinity", ctypes.c_size_t), ("PriorityClass", w.DWORD), ("SchedulingClass", w.DWORD)]

    class Extended(ctypes.Structure):
        _fields_ = [("Basic", Basic), ("IoInfo", ctypes.c_uint64 * 6), ("ProcessMemoryLimit", ctypes.c_size_t),
                    ("JobMemoryLimit", ctypes.c_size_t), ("PeakProcessMemoryUsed", ctypes.c_size_t), ("PeakJobMemoryUsed", ctypes.c_size_t)]

    k = ctypes.WinDLL("kernel32", use_last_error=True)
    k.CreateJobObjectW.restype = w.HANDLE
    k.CreateJobObjectW.argtypes = [ctypes.c_void_p, w.LPCWSTR]
    k.SetInformationJobObject.argtypes = [w.HANDLE, ctypes.c_int, ctypes.c_void_p, w.DWORD]
    k.AssignProcessToJobObject.argtypes = [w.HANDLE, w.HANDLE]
    h = k.CreateJobObjectW(None, None)
    if not h:
        raise ctypes.WinError(ctypes.get_last_error())
    x = Extended()
    x.Basic.LimitFlags = 0x2000   # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if not k.SetInformationJobObject(h, 9, ctypes.byref(x), ctypes.sizeof(x)):   # 9 = JobObjectExtendedLimitInformation
        raise ctypes.WinError(ctypes.get_last_error())
    _JOB = (k, h)
    return _JOB


def bind(proc, log=print):
    """proc:剛用 subprocess.Popen 開的行程。失敗只記錄,不影響辨識"""
    if os.name != "nt":
        return
    try:
        import ctypes
        k, h = _job()
        if not k.AssignProcessToJobObject(h, int(proc._handle)):
            raise ctypes.WinError(ctypes.get_last_error())
    except Exception as e:
        log(f"無法把辨識引擎綁在字幕服務上({e}),服務結束時可能會留下它")
