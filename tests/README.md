# 自動測試

重構或修改後，用來確認功能沒有壞掉。

## 需要

- Python 3.10 以上
- Node.js 18 以上（沒有的話會略過 JS 邏輯測試）
- 第一次執行會自動建立 `tests/.venv`，安裝 `playwright`、`websockets`、`numpy` 和 Playwright 的 Chromium（需要網路，約數百 MB）。只裝在這裡，不影響 FWhisperGUI 的環境

## 執行

在擴充功能資料夾執行（Windows 也可以雙擊 `tests\執行測試.bat`）：

```
python tests/run.py                 全部
python tests/run.py --quick         只跑 Python 與 JS 邏輯，不開瀏覽器
python tests/run.py archive sites   只跑名稱含這些字的
python tests/run.py --setup         重新安裝測試環境
```

全部通過時結束碼是 0，有失敗是 1。

## 判讀結果

| 符號 | 意思 |
|---|---|
| ✓ | 通過 |
| ✗ | 失敗，下面會列出「應為 / 實際」或錯誤位置 |
| － | 略過（例如 Windows 專用測試在其他系統上） |
| △ | 已知、還沒修的問題，不算失敗；修好後會提醒拿掉 `@known` 標記 |

## 不會影響你正在用的東西

- 擴充功能和 `server` 的程式都先複製到暫存資料夾再測，結束後刪除
- 測試用的擴充功能 ID 不同，連不到真的服務啟動器；預設連接埠也換掉，不會碰到 8765、8080
- 不會讀寫你的設定、存檔、字典，也不會送出真的翻譯請求（Google、雲端 API、本機模型都是假的）
- Windows 專用測試只會關閉測試自己開的程式

## 內容

| 檔案 | 測什麼 |
|---|---|
| `py/test_archive.py` | 存檔、清理過期、搜尋 |
| `py/test_native.py` | 關閉行程的判斷（假的行程） |
| `py/test_server.py` | 人聲分離觸發、字典、閒置關閉 |
| `py/test_setup.py` | 安裝程式的 onnxruntime 處理（假的 pip） |
| `py/test_windows.py` | 用真的 Windows 行程測啟動時間、孤兒行程、辨識引擎跟著服務結束 |
| `js/` | 字典編輯器、混合語言、模型與連接埠分配、重新連線後的編號 |
| `browser/test_requests.py` | **每種引擎送出的提示詞與請求**，跟 `golden/requests.json` 逐一比對 |
| `browser/test_background.py` | 權限、存檔流程、快取、簡轉繁連線、逾時、等模型載入 |
| `browser/test_ui.py` | 設定頁、字幕框、懸浮球、輸入翻譯 |
| `browser/test_migrate.py` | v2.0.0 舊設定的備份、轉換、還原 |
| `py/test_names.py` | 程式裡沒有殘留舊的設定名稱 |
| `browser/test_sites.py` | 聊天室、貼文按鈕、YouTube 字幕模式（模擬頁面） |

## 提示詞與請求的基準

重構時 `golden/requests.json` 不該有任何變化。**故意**改了提示詞或請求內容時才更新：

```
python tests/run.py --update-golden
git diff tests/golden
```

更新後要逐項看過差異，確認都是預期的改動。

## 重構時要注意

瀏覽器測試大多透過訊息（`chrome.runtime.sendMessage`）操作，內部怎麼拆檔都不影響。只有這幾個背景的全域名稱會直接用到，改名時要一起改測試：
`lcLoad`、`setState`、`broadcast`、`archBegin`、`archFlush`、`histUpdate`、`conv`

## 測不到的

真的語音辨識、真的模型譯文品質、分頁音訊擷取、真網站改版，這些要實際開直播確認。
