# 直播即時字幕（live-caption）v2.6.0

Chrome / Edge / Brave 用的即時字幕擴充功能（Manifest V3）：擷取瀏覽器分頁的聲音，交給本機的 [faster-whisper](https://github.com/SYSTRAN/faster-whisper) 即時轉成文字，再用 Google 翻譯、本機 llama-server、雲端 AI API 或 DeepL 翻譯成**雙語字幕**，顯示在網頁內懸浮框或獨立懸浮視窗，並在側邊面板保留整場紀錄。YouTube、ツイキャス（TwitCasting）、Twitch 或任何有聲音的分頁都能用；另外也能翻譯直播聊天室與影片留言。

完整功能說明請看 [說明書.txt](說明書.txt)。

## 截圖

> 截圖畫面擷取自 [白河しらせ](https://www.youtube.com/channel/UCpa3ff1zCBfEqua3xD9pXsg) 的 YouTube 直播，僅用於展示本擴充功能的效果；角色與直播內容的權利屬於原權利人，不在本專案 MIT 授權範圍內。

**雙語字幕懸浮框**：直播畫面上的原文 + 譯文字幕，滑鼠移上去出現拖曳／縮放工具列

![雙語字幕懸浮框](docs/screenshots/overlay.webp)

**獨立懸浮視窗**：字幕拖到瀏覽器外、永遠在最上層

![獨立懸浮視窗](docs/screenshots/pip-window.png)

**側邊歷史面板**：整場紀錄，可複製、匯出 SRT / TXT

![側邊歷史面板](docs/screenshots/sidepanel.png)

**聊天室翻譯**：YouTube 直播聊天室的譯文顯示在原文下方

![聊天室翻譯](docs/screenshots/chat-translate.png)

**工具列選單**：開始 / 停止字幕、切換語言與翻譯引擎、聊天室翻譯開關、分頁音量（0～600%，可拖曳、點刻度或直接輸入）

![工具列選單](docs/screenshots/popup.png)

**設定頁**：轉錄模型、翻譯引擎、字幕樣式、修正字典

![設定頁](docs/screenshots/options.png)

## 架構

```
[擴充功能] 分頁音訊 → 16kHz PCM ──WebSocket──> [server/live_caption_server.py]
                                                  VAD 斷句 → faster-whisper → 修正字典
[擴充功能] <── 原文 ──┘ → 翻譯 → 字幕懸浮框 / 獨立懸浮視窗 + 側邊歷史
```

按「開始字幕」時，擴充功能透過 Native Messaging（`server/native_host.py`）在背景啟動本機字幕服務；停止字幕並閒置設定的分鐘數後，服務自動結束以釋放 VRAM。

## 系統需求

- Windows 10 / 11（字幕服務與啟動器為 Windows 批次檔）
- Chrome / Edge / Brave 116 以上
- Python 3.9 以上（沒有的話安裝程式會用 winget 安裝 Python 3.12）
- 建議有 NVIDIA 顯示卡（CUDA 12）；沒有也能用 CPU 模式執行較小的模型

## 安裝

1. 到 [Releases](https://github.com/kaminomono/live-caption/releases) 下載最新版的 **Source code (zip)** 後解壓縮（或 `git clone`）
   - 每個版本都有自己的 Release，新版有問題時也可以下載舊版本
2. 執行 `server\安裝服務啟動器.bat`
   - 自動建立 Python 虛擬環境（`%LOCALAPPDATA%\FWhisperGUI\venv`），安裝 faster-whisper、OpenCC、websockets，有 NVIDIA 顯示卡時安裝 CUDA 12 cuBLAS / cuDNN
   - 把服務啟動器註冊到 Chrome / Edge / Brave（HKCU，不需系統管理員）
   - 可選擇安裝 Haas-JA 日文辨識引擎（speech.cpp，v1.5 模型約 680MB；之後可在設定頁一鍵更新 speech.cpp）
   - 可選擇安裝 Cohere Transcribe 2 辨識引擎（CrispASR，2B 模型約 2.3GB）
3. 開啟擴充功能頁：Chrome `chrome://extensions`／Edge `edge://extensions`／Brave `brave://extensions`
4. 開啟右上角「開發人員模式」→「載入未封裝項目」→ 選擇本資料夾
   - `manifest.json` 內有固定的 `key`，擴充功能 ID 固定為 `efeljjlegdfikapgachmioecgbpkappp`，啟動器只允許這個 ID 呼叫
5. 開擴充功能「設定」→ 確認「服務狀態」，選擇模型、語言與翻譯引擎

**移動資料夾後要重跑一次 `server\安裝服務啟動器.bat`**。不想自動啟動服務時，可改成手動執行 `server\啟動字幕服務.bat`；移除啟動器請執行 `server\移除服務啟動器.bat`。

## 更新

有新版本時，工具列選單上方會出現「⬆ 有新版本」提示（每 6 小時檢查一次 GitHub 上的**最新 Release**，可在設定頁「更新」關閉或立即檢查）。

提示會列出從目前版本到最新版的更新內容與重要程度（重要／一般／可略過，來自 `changelog.json`）；不急著更新可以按「略過此版」，等更新的版本出來才會再提示。

1. 按提示裡的「立即更新」，或直接雙擊資料夾裡的 **`更新.bat`**
   - 用 `git clone` 下載的資料夾：抓取最新的版本標籤後快轉到最新 Release
   - 下載 ZIP 解壓縮的資料夾：自動下載最新 Release 的 ZIP 覆蓋程式檔，保留 `server_config.json` 等個人設定
   - 如果這次更新改了執行環境的安裝項目，會提示重新執行 `server\安裝服務啟動器.bat`
2. 完成後按工具列選單的「重新載入擴充功能」，或到 `chrome://extensions` 按 ↻
3. 重新整理已開啟的直播分頁

設定、修正字典與服務啟動器都會保留（擴充功能 ID 固定，資料夾位置也沒變），不用重新安裝；字幕服務偵測到新版本會自動重新啟動。

v1.19.0 起，新版本提示與 `更新.bat` 只看**已發布的 Release**，`main` 分支上還沒發布的修改不會被當成新版本（v1.18.4 以前的版本仍看 `main`，更新到 v1.19.0 後就改成看 Release）。

### 發布新版本（開發者）

1. 調高 `manifest.json` 的版本號，並在 `changelog.json` 最上面加上這一版的更新內容
2. commit 並推到 GitHub
3. 雙擊 `tools\發布新版本.bat`（需要 git 與已登入的 [GitHub CLI](https://cli.github.com/)）：檢查版本號與 changelog 後建立 `vX.Y.Z` 的 Release，說明自動列出上一個 Release 之後每一版的內容

只更新辨識模型清單時不用發布新版本：改 `models.json`（`updated` 日期要比擴充功能內附的新）後推到 main，使用者的擴充功能下次檢查更新時就會讀到。

## 使用

| 快捷鍵 | 功能 |
|---|---|
| Alt+Shift+C | 開始 / 停止目前分頁的即時字幕 |
| Alt+Shift+V | 顯示 / 隱藏字幕懸浮框（轉錄不中斷） |
| （沒有預設） | 開啟 / 關閉目前分頁的輸入翻譯；要用時到 `chrome://extensions/shortcuts` 設定 |
| Alt+Shift+P | 開啟獨立懸浮視窗（需在直播分頁上按） |

工具列選單開著時，按數字 0～6 可快速把目前分頁音量設為 0%、100%…600%；← → 每次調整 5%（按住 Shift 每次 25%）。

也可以點工具列圖示 →「開始字幕」。第一次會啟動服務並載入模型（數秒～數十秒），狀態變成「就緒」後開始出字。

## 功能一覽

- **即時雙語字幕**：說話中先顯示暫定文字與預覽翻譯，說完約 1～2 秒出現正式字幕
- **字幕顯示**：網頁內懸浮框（可拖曳、縮放、原文 / 譯文分開兩框）或獨立懸浮視窗（Document Picture-in-Picture，可拖到瀏覽器外）；字型、顏色、描邊、背景可自訂
- **YouTube 影片字幕模式**：影片有字幕時直接翻譯字幕軌，依影片時間同步顯示，不必跑 Whisper；自動字幕會重組成完整句子
- **自動適應辨識**：依說話音量自動放大偏小的聲音（氣音、ASMR 也抓得到），唱歌 / 背景音樂蓋過人聲時也會定時送辨識；只影響辨識，不改變你聽到的音量
- **轉錄模型**：Whisper small～large-v3、large-v3-turbo，日文專用 kotoba-whisper-v2.0、Haas-JA v1.5（可選去除贅詞；舊版 v1.0 仍可選）；Cohere Transcribe 2 / Nano（CrispASR，GGUF 版），附辨識比較測試工具；模型清單（models.json）會從 GitHub 讀最新版，模型出新版不必更新擴充功能，也能加清單以外的自訂模型
- **斷句與校正**：規則斷句（不用 AI）或 AI 斷句、AI 校正聽錯的字；斷句、校正、翻譯可各自選不同的 AI 與模型，同一個通用模型時自動合併成一次呼叫
- **修正歷史紀錄**：後面幾句也講了之後，再用標題、頻道與前後文找出聽錯的詞，改了就重新翻譯並更新歷史面板與存檔；可在直播中背景進行（字幕優先），或停止字幕後用較大的模型一次修完
- **人聲分離**：歌回、背景音樂大聲時先去掉伴奏再辨識（自動偵測或每句都分離；Kim_Vocal_2 / onnxruntime）
- **聽音重新辨識**：校正模型覺得可能聽錯、或語速異常 / 重複 / 唱歌段落時，把那段聲音交給能聽聲音的 AI（本機 Gemma 4 等 + mmproj，或 Gemini）重新辨識
- **翻譯引擎**：Google 翻譯（免設定）、本機 AI（llama-server、Ollama、LM Studio 等 OpenAI 相容程式；HY-MT、Sakura、PLaMo 3、Qwen3 等提示詞預設）、雲端 AI API（OpenAI 相容 / Claude / Gemini）、DeepL API
- **校正 + 翻譯**：LLM 一次完成 Whisper 錯字修正與翻譯
- **修正字典與翻譯術語表**：替換 / 正規式 / 熱詞，固定人名與梗的譯法；內建約 50 個日文直播用語與約 100 個遊戲詞表；與 FWhisperGUI 共用同一份字典檔
- **頻道區段與遊戲名詞**：術語表可分頻道區段（YouTube / Twitch / TwitCasting / 其他，名稱或 @handle / ID，可從目前分頁帶入）；遊戲名詞依 Twitch 分類、YouTube 遊戲卡片或標題自動套用，優先順序為遊戲名詞 > 頻道術語 > 一般術語；修正字典可綁定頻道，開到那個頻道時疊加在通用字典上；遊戲名詞可從 AI 知識、字幕存檔、Wikipedia 或 Fandom 等 Wiki 搜尋
- **簡轉繁後處理**：OpenCC s2twp 轉成繁體與台灣用語
- **Google 用語鎖定**：送 Google 翻譯前先把直播 / 遊戲用語與你的術語表換成代號，翻完再換回指定譯法，避免照字面亂翻（例：赤スパ → 紅色 SC）
- **誤聽建議**：字幕出現和字典詞很像的寫法時自動記錄，在設定頁一鍵加成替換規則
- **聊天室 / 留言翻譯**：YouTube 直播聊天室與影片留言、TwitCasting 留言、Twitch 聊天室與回放留言；ｗｗｗ、草等笑聲會翻成「哈哈」；譯文保留會員貼圖 / 表情在句子裡的位置；YouTube 社群貼文、X、Threads、Bluesky 的貼文也有「譯」按鈕；翻譯引擎與模型可跟字幕分開選（例：字幕用 PLaMo、聊天室用 Qwen；可直接選模型資料夾裡的模型）
- **輸入翻譯**：點選任何網頁的輸入框時旁邊出現懸浮球「譯」（可拖曳、可排除網站），點了才翻譯並顯示預覽，按 Tab 套用（例：打中文、送出日文）；每個分頁各自開關與選語言，密碼等敏感欄位不處理
- **選取翻譯**：選取文字按右鍵，翻成設定的語言或其他語言，譯文顯示在旁邊的小視窗，可複製、取代輸入框文字
- **翻譯頁面**：左右對照、自動翻譯、對調語言，可單獨換翻譯引擎；支援 22 種語言，術語表會依方向套用
- **分頁音量控制**：每個分頁各自調整 0～600%，開不開字幕都能用；超過 100% 自動防爆音限幅，字幕辨識不受影響
- **精準優先**：句子還沒講完就多等一下（最多 5 秒，可調），整句一起辨識再翻譯；工具列選單可隨時切換成「快速」
- **固定音量**：自動調整到固定的響度（LUFS），說話和唱歌不會差太多；標準 / 強（夜間）兩種；可設定所有網頁、指定網站或指定頻道，開啟影片就自動套用
- **側邊歷史面板**：整場紀錄，點一句可複製，可匯出 SRT / TXT；也能開在新分頁或獨立小視窗
- **字幕存檔**：每場字幕依網址分資料夾自動存成 JSONL + SRT（位置可自訂，預設保留 90 天）；同一個網址再開字幕時可看到上一場紀錄
- **存檔瀏覽**：用關鍵字、網址、網站、日期或字幕內容搜尋以前的場次（全形 / 半形、平假名 / 片假名視為相同），開啟 SRT 或刪除
- **直播後摘要**：v1.27.0 起拿掉直播字幕的「整理」（直播字幕聽錯、幻聽較多），摘要請用 FWhisperGUI 處理錄影檔；原本整理用的 AI 設定改為「名詞搜尋 AI」
- **自動啟動本地 AI**：需要時自動啟動 llama-server，閒置後自動關閉；「內建啟動」只要指定模型資料夾，可一鍵下載官方 llama-server（CUDA / Vulkan / CPU）；斷句、校正、聽音重新辨識、聊天室、輸入翻譯可各自選模型，同一個模型共用、不同的才再啟動一個 llama-server

## 專案結構

```
├─ manifest.json / background.js   主程式（載入 bg/、共用狀態、字幕服務啟動、快捷鍵）
├─ bg/                             背景程式，依主題分檔（擷取、翻譯引擎、術語、斷句校正、本機 AI、聊天室、輸入翻譯、存檔、更新、訊息）
├─ offscreen.html / offscreen.js   擷取分頁音訊並傳給服務
├─ pcm-worklet.js                  降頻為 16kHz 單聲道
├─ leveler-worklet.js              固定音量（量測響度、自動調整）
├─ content.js / content.css        字幕懸浮框 / 獨立懸浮視窗
├─ popup.* / sidepanel.*           工具列選單、歷史面板（側邊面板 / 分頁 / 小視窗）
├─ game-search.js                  遊戲名詞搜尋（AI 知識、字幕存檔、Wikipedia、Wiki 網址）
├─ archive.html / archive.js       存檔瀏覽頁（搜尋、開啟、刪除）
├─ options.* / srv.js / dict-editor.js  設定頁、服務連線、修正字典編輯器
├─ defaults.js                     預設設定
├─ glossary-data.js                內建直播用語與常用短句
├─ yt-hook.js / yt-cc.js           YouTube 影片字幕模式
├─ chat-tr.js / chat-tr.css        聊天室 / 影片留言 / 貼文翻譯
├─ input-tr.js                     輸入翻譯的懸浮球、選取翻譯的小視窗
├─ volume-auto.js                  固定音量：在網頁裡直接調整影片的聲音
├─ volume-settings.js              設定頁的固定音量清單
├─ translate.html / translate.js   翻譯頁面
├─ icons/                          圖示
├─ 更新.bat                        一鍵更新到 GitHub 最新 Release
├─ tools/                          發布新版本（release.py / 發布新版本.bat，開發者用）
├─ changelog.json                  每版更新內容與重要程度（新版本提示用）
├─ models.json                     辨識模型清單（擴充功能也會讀 GitHub main 上的最新版；模型出新版時只更新這裡）
├─ server/
│  ├─ live_caption_server.py       轉錄服務（WebSocket）
│  ├─ native_host.py / .bat        服務啟動器（由瀏覽器透過 Native Messaging 呼叫）
│  ├─ archive.py                   字幕存檔（預設存在 server\history）
│  ├─ setup_env.py                 環境檢查與套件安裝
│  ├─ install_host.py              註冊啟動器
│  ├─ update.ps1                   更新腳本（由 更新.bat 呼叫）
│  ├─ server_config.json           服務設定（連接埠、預設模型、裝置、精度…）
│  ├─ 安裝服務啟動器.bat           安裝 / 修復環境 + 註冊啟動器
│  ├─ 啟動字幕服務.bat             手動啟動服務
│  └─ 移除服務啟動器.bat           移除啟動器
└─ 說明書.txt                      完整使用說明
```

## 隱私與注意事項

- 語音辨識全部在本機執行，音訊不會上傳
- 翻譯引擎選 Google 翻譯、雲端 AI API 或 DeepL 時，**辨識出的文字**會傳送到該服務；雲端 API 依用量計費
- 遊戲名詞的「搜尋名詞」按下才執行：遊戲名稱會送到 Wikipedia 或你填的 Wiki 網址查詢；名詞搜尋 AI 選雲端 API 時，網頁內容與勾選的字幕存檔文字會傳送到該服務
- API Key 只存在本機瀏覽器（`chrome.storage.local`），不會同步
- 字幕服務只監聽 `127.0.0.1`，並拒絕一般網頁的連線
- Google 翻譯使用的是免費端點，請求太多可能被暫時封鎖（已內建頻率保護）

## 授權

本專案程式碼以 [MIT](LICENSE) 授權釋出。`docs/screenshots/` 內的截圖含有第三方直播畫面，不適用 MIT 授權（見上方「截圖」說明）。

本專案**沒有內附**任何第三方函式庫、執行檔或模型；以下元件由安裝程式或使用者自行下載，各自依其原授權使用：

| 元件 | 用途 | 授權 |
|---|---|---|
| [faster-whisper](https://github.com/SYSTRAN/faster-whisper) | 語音辨識 | MIT |
| [CTranslate2](https://github.com/OpenNMT/CTranslate2) | faster-whisper 推論引擎 | MIT |
| [OpenCC](https://github.com/BYVoid/OpenCC) | 簡轉繁 | Apache-2.0 |
| [websockets](https://github.com/python-websockets/websockets) | 字幕服務連線 | BSD-3-Clause |
| NVIDIA cuBLAS / cuDNN / CUDA Runtime | GPU 加速（pip 套件；llama-server CUDA 版附帶的 cudart） | NVIDIA 軟體授權 |
| [speech.cpp](https://github.com/nyosegawa/speech.cpp) | Haas-JA 執行環境（選用） | MIT |
| [CrispASR](https://github.com/CrispStrobe/CrispASR) | Cohere Transcribe 2 執行環境（選用） | MIT |
| [yt-dlp](https://github.com/yt-dlp/yt-dlp) | 辨識比較測試下載 YouTube 片段（選用，使用者自行安裝） | Unlicense |
| [llama.cpp](https://github.com/ggml-org/llama.cpp) | 本機翻譯 llama-server（選用，設定頁可下載官方發行版或自行安裝） | MIT |
| [ONNX Runtime](https://github.com/microsoft/onnxruntime) | 人聲分離推論（選用） | MIT |

**模型**（首次使用時自動下載，或由使用者自行下載）：

| 模型 | 授權 |
|---|---|
| [Whisper](https://github.com/openai/whisper)（faster-whisper 轉換版，含 large-v3-turbo） | MIT |
| [kotoba-whisper-v2.0](https://huggingface.co/kotoba-tech/kotoba-whisper-v2.0-faster) | MIT |
| [Haas-ja-v1.5](https://huggingface.co/third-intelligence/Haas-ja-v1.5) / [Haas-ja-v1.0](https://huggingface.co/third-intelligence/Haas-ja-v1.0) | Apache-2.0 |
| [Kim_Vocal_2](https://github.com/TRvlvr/model_repo)（Ultimate Vocal Remover 社群的 MDX-Net 人聲分離模型，人聲分離選用） | **未標示授權**（原作者與 UVR 皆未宣告；UVR 的 MIT 只涵蓋其程式碼）。本專案不散布此模型，安裝時才從原作者公開的 Release 下載 |
| [Cohere Transcribe 2 / Nano](https://huggingface.co/CohereLabs/cohere-transcribe-2.0)（GGUF 轉換版：[cstr/cohere-transcribe-2.0-GGUF](https://huggingface.co/cstr/cohere-transcribe-2.0-GGUF)） | Apache-2.0 |
| [Qwen3](https://huggingface.co/Qwen/Qwen3-8B) | Apache-2.0 |
| [HY-MT1.5](https://huggingface.co/tencent/HY-MT1.5-7B)（騰訊） | [Tencent HY Community License](https://huggingface.co/tencent/HY-MT1.5-7B/blob/main/License.txt)（不適用於歐盟、英國、南韓） |
| [Hy-MT3 1.8B](https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF)（騰訊） | Apache-2.0 |
| [PLaMo 3 Translate 0.8B](https://huggingface.co/pfnet/plamo-3-translate-0.8b) | [PLaMo Community License](https://plamo.preferredai.jp/info/plamo-community-license-en) |
| [Sakura-GalTransl-7B](https://huggingface.co/SakuraLLM/Sakura-GalTransl-7B-v3.7) | CC BY-NC-SA 4.0（**禁止商業使用**） |

使用各翻譯服務（Google 翻譯、OpenAI、Anthropic、Google Gemini、DeepL 等）時，請遵守各服務的使用條款。本專案與上述專案及服務均無隸屬關係。

## 參考來源與致謝

以下做法參考了其他專案的設計構想與實測報告，程式碼與內建資料皆為本專案自行撰寫。v1.27.0 以前的「幻覺過濾」與「Hy-MT3 提示詞與指令回吐過濾」有少部分規則與文字和原專案相同，v1.27.1 起已全部重寫：

| 功能 | 參考來源 | 原專案授權 |
|---|---|---|
| 採用 Kotoba-Whisper / Haas-JA、暫定文字的 LocalAgreement、常用短句對照、內建直播用語、幻覺過濾、推論資源限制；v1.12.0 的 Google 用語鎖定、聊天室句尾笑聲處理、依音量調整的辨識門檻、誤聽詞建議、遊戲詞表；v1.25.0 的 Hy-MT3 提示詞與指令回吐過濾、短句不帶前文、術語比對不分全形半形、頻道專用術語 | [VocaLume](https://github.com/4yuying/VocaLume)（Clark） | VocaLume Noncommercial License 1.0 |
