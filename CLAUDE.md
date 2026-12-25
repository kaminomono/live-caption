# 直播即時字幕（live-caption）

Chrome / Edge / Brave 擴充功能（Manifest V3）加上 Windows 本機字幕服務。

## 先讀

- `docs/開發規格.md`：架構與各功能的設計
- `docs/重構路線圖.md`：已知問題、接下來的步驟
- `tests/README.md`：怎麼執行與判讀測試

## 工作方式

- 一律用繁體中文（台灣用語）回答、寫註解與文件
- 需要決定處理方式時，先說明打算怎麼做，等確認後再改程式
- 保留既有註解與結構，只改必要的部分；不順手重排無關的程式
- 操作步驟照執行順序寫
- 沒有被要求時，不要 commit、push、建立 Release

## 測試

- 改之前先跑一次 `python tests/run.py`，改完再跑一次，兩次都要沒有失敗
- 小改動可以先跑 `python tests/run.py --quick`，或指定名稱（例如 `sites`、`requests`）
- `tests/golden/requests.json` 有變化代表送給翻譯引擎的內容變了；不是故意的就是 bug，不要用 `--update-golden` 蓋過去
- 修 bug 時先補一個會失敗的測試，再修正
- 不要為了通過而放寬或刪除測試

## 每次發新版要改

1. `manifest.json` 的版本號
2. `說明書.txt` 標題的版本與相關說明。**末尾「十三、授權」整段不可更動**
3. `README.md` 標題的版本
4. `changelog.json` 最前面加一筆（`level`：important / normal / minor）
5. 改了 `server/live_caption_server.py` 時，把它和背景程式裡的 `SERVER_VERSION` 一起加版。`native_host.py`、`archive.py` 不用

## 注意

- `.bat`、`update.ps1` 要保持 CRLF
- manifest 的 `key` 不能改
- 網頁裡的程式（content script）讀不到 `chrome.storage.local`，要用 `cfgGet` / `cfgSet` 訊息；新增指令要加進 `bg/messages.js` 的 `CMD`，網頁裡的程式要用的才標 `page: true`（`test_access` 的清單要一起改）；新增給網頁用的設定要加進 `CFG_PAGE`
- 不要關閉或重啟使用者正在執行的字幕服務、llama-server、FWhisperGUI；測試不需要它們
- `server/history`、`server/*.log`、`server/suggest.json` 是使用者的個人資料，不要提交
