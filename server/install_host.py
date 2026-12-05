# -*- coding: utf-8 -*-
# 註冊 / 移除 Native Messaging 啟動器(只寫入目前使用者 HKCU,不需系統管理員)
import os, sys, json, winreg

HOST = "com.livecaption.server"
EXT_ID = "efeljjlegdfikapgachmioecgbpkappp"   # 由 manifest.json 的 key 固定
HERE = os.path.dirname(os.path.abspath(__file__))
MANIFEST = os.path.join(HERE, HOST + ".json")
KEYS = [r"Software\Google\Chrome\NativeMessagingHosts",
        r"Software\Microsoft\Edge\NativeMessagingHosts",
        r"Software\BraveSoftware\Brave-Browser\NativeMessagingHosts",
        r"Software\Chromium\NativeMessagingHosts"]


def install():
    data = {
        "name": HOST,
        "description": "直播即時字幕 服務啟動器",
        "path": os.path.join(HERE, "native_host.bat"),
        "type": "stdio",
        "allowed_origins": [f"chrome-extension://{EXT_ID}/"],
    }
    with open(MANIFEST, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    for k in KEYS:
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, k + "\\" + HOST) as h:
            winreg.SetValueEx(h, "", 0, winreg.REG_SZ, MANIFEST)
    print("已註冊 Native Messaging 啟動器(Chrome / Edge / Brave)")
    print("  主機設定:", MANIFEST)
    print("  擴充功能 ID:", EXT_ID)


def uninstall():
    for k in KEYS:
        try: winreg.DeleteKey(winreg.HKEY_CURRENT_USER, k + "\\" + HOST)
        except OSError: pass
    if os.path.exists(MANIFEST): os.remove(MANIFEST)
    print("已移除 Native Messaging 啟動器")


if __name__ == "__main__":
    uninstall() if "--uninstall" in sys.argv else install()
