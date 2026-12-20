// 共用預設設定(background / popup / options / sidepanel 都會載入)
const LC_DEFAULTS = {
  // 轉錄服務
  serverUrl: 'ws://127.0.0.1:8765',
  autoStart: true,           // 開始字幕時自動啟動服務(需先執行 server\安裝服務啟動器.bat)
  idleMin: 5,                // 沒有連線幾分鐘後服務自動關閉(釋放 VRAM),0 = 不關閉
  showConsole: false,        // 自動啟動時顯示服務主控台視窗(除錯用)
  updateCheck: true,         // 每 6 小時檢查 GitHub 上是否有新版本,有的話在工具列選單提示
  model: 'large-v3-turbo',
  computeType: 'auto',       // auto / float16 / int8_float16 / int8(auto:GPU = float16、CPU = int8)
  language: 'ja',            // auto / ja / zh / en / ko ...
  dict: '',                  // FWhisperGUI 修正字典名稱(空白 = 不使用)
  partial: true,             // 說話中先顯示暫定文字
  previewTranslate: 'auto',  // 暫定文字預覽翻譯:off / auto(Google、本機用原引擎,API、DeepL 改用 Google 免費)/ google
  haasKeywords: true,        // Haas-JA:把字典熱詞當自訂詞彙
  haasMode: 'verbatim',      // Haas-JA v1.5:verbatim 逐字 / intended 去除贅詞(えーと、あの)與講錯重說
  customModels: '',          // 自訂辨識模型(每行「whisper 名稱 repo」或「speech 名稱 模型名稱」,v1.22.0)
  context: false,            // 參考前一句(較連貫,但較易幻覺)
  silenceMs: 600,            // 停頓多久視為一句結束
  maxSec: 12,                // 單句最長秒數
  vadThreshold: 0.5,
  agc: true,                 // 辨識用自動增益:小聲、忽大忽小時自動放大(只影響辨識,不影響聽到的音量)
  music: true,               // 唱歌 / 背景音樂蓋過人聲、VAD 判斷不到時,仍定期送辨識(結果較嚴格過濾)
  sepMode: 'off',            // 人聲分離(v1.19.0):off 關閉 / auto 偵測到背景音樂時 / on 每句都分離

  // YouTube 影片字幕模式
  ccMode: true,              // 影片(非直播)有字幕時只翻譯字幕,不聽音訊;人工字幕優先,沒有才用自動字幕
  ccHideNative: true,        // 字幕模式時隱藏 YouTube 原本的字幕

  // 翻譯
  translate: true,
  engine: 'google',          // google / llama 本機 / api 雲端 AI / deepl
  targetLang: 'zh-TW',
  llamaUrl: 'http://127.0.0.1:8080',
  llamaModel: '',
  llamaAutoStart: false,     // 開始字幕且引擎為本機 llama 時,自動執行啟動指令(8080 已有回應就不重複啟動)
  llamaCmd: '',              // 啟動指令:bat / ps1 / exe 路徑與參數,例如 E:\llama.cpp\啟動.bat
  llamaLaunch: '',          // builtin 內建啟動(指定模型資料夾)/ cmd 自訂啟動指令;空白 = 有填啟動指令就用 cmd,否則 builtin
  llamaExe: '',             // 內建啟動用的 llama-server.exe;空白 = 用「下載 / 更新」安裝的版本
  llamaModelDir: '',        // 模型資料夾(往下 3 層找 .gguf)
  llamaModelFile: '',       // 選用的模型(相對於模型資料夾的路徑)
  llamaStepMmproj: '',      // 聲音模組(mmproj):載入在跑「斷句 / 校正用的模型」的 llama-server,聽音重新辨識用
  llamaStepFile: '',        // 斷句 / 校正用的模型(空白 = 跟翻譯相同;不同時另外啟動一個 llama-server,連接埠 +1)
  llamaNgl: '',             // GPU 層數;空白 = 自動(依顯示卡記憶體)
  llamaCtx: 4096,           // context 長度
  llamaExtra: '',           // 其他 llama-server 參數
  llamaWaitSec: 180,         // 等待模型載入的秒數;載入中且勾「失敗改用 Google」時先用 Google
  llamaPreset: 'generic',    // generic 通用模型 / hymt 騰訊 HY-MT / sakura Sakura-GalTransl / correct 校正+翻譯(通用模型)
  useGlossary: true,         // 把字典的翻譯術語表(.terms)帶進翻譯
  builtinGlossary: true,     // 內建直播 / 遊戲用語表(日→繁中),使用者術語優先
  shortPhrases: true,        // 常用日文短句直接對照,不呼叫翻譯
  llamaContext: 3,           // 帶入前幾句當上下文
  llamaPrompt: '你是直播即時字幕的翻譯員。請把使用者給的最後一句台詞翻譯成自然、口語的台灣繁體中文。只輸出譯文,不要解釋、不要加引號。人名、專有名詞保持一致。',
  llamaFallback: true,       // 本機 / API / DeepL 失敗時改用 Google
  s2tPost: true,             // 目標繁中時,LLM / API / DeepL 輸出再經 OpenCC s2twp(簡轉繁 + 台灣用語)

  // 雲端 AI API(金鑰只存在本機 chrome.storage.local,不會同步)
  apiProvider: 'openai',     // openai = OpenAI 相容 / claude / gemini 原生
  apiBase: 'https://api.openai.com/v1',
  apiKeyOpenai: '', apiModelOpenai: '',
  apiKeyClaude: '', apiModelClaude: 'claude-haiku-5-5',
  apiKeyGemini: '', apiModelGemini: '',
  // 聽音重新辨識(v1.19.0):校正模型覺得可能聽錯或符合規則時,把聲音交給會聽聲音的 AI 重新辨識
  recheckMode: 'off',        // off / llama 本機(要能聽聲音的模型 + 聲音模組)/ gemini
  recheckModel: '', recheckUrl: '',   // 本機:模型 / 位址(空白 = 跟斷句 / 校正相同;內建啟動時固定用「斷句 / 校正用的模型」)
  recheckGeminiModel: '',    // Gemini 模型(空白 = 跟雲端 API 的 Gemini 模型相同)
  // 斷句與校正(v1.18.0):辨識結果 →(斷句)→(校正)→ 翻譯,每步可選不同的 AI 與模型
  segMode: 'off',            // off 依停頓切句 / rule 規則斷句(不用 AI)/ ai AI 斷句
  segWait: 1.5,              // 句子沒講完時,最多等下一段幾秒
  segAi: 'llama',            // AI 斷句用:llama 本機 AI / api 雲端 API
  segModel: '',              // 模型;空白 = 跟翻譯設定相同
  segUrl: '',                // 本機 AI 另一個位址;空白 = 跟翻譯設定相同
  fixMode: 'off',            // off 不校正 / ai AI 校正
  fixAi: 'llama',
  fixModel: '',
  fixUrl: '',
  apiPreset: 'generic',      // generic 翻譯 / correct 校正+翻譯
  deeplKey: '',
  skipSameLang: true,
  lockTerms: true,           // 送 Google 前鎖定直播 / 遊戲用語與術語表,翻完換回指定譯法
  // 聊天室 / 留言翻譯(YouTube、TwitCasting、Twitch;與字幕獨立,不用開字幕也能用)
  chatTr: false,             // 直播聊天室翻譯
  chatMode: 'auto',          // auto 全部自動翻譯 / button 每則旁邊加「譯」按鈕,點了才翻
  chatEngine: 'same',        // same 跟字幕相同 / google / llama / api / deepl
  chatLlamaSrc: 'same',      // 聊天室用本機 AI 時的模型:same 跟翻譯相同 / step 跟斷句・校正相同 / custom 自訂(v1.22.0)
  chatLlamaUrl: '',          // custom:本機 AI 位址;空白 = 跟翻譯相同
  chatLlamaModel: '',        // custom:模型名稱
  chatApiModel: '',          // 聊天室用雲端 API 時的模型;空白 = 跟翻譯相同
  chatRate: 2,               // 自動模式每秒最多翻幾則;積超過 30 則丟掉舊的
  commentTr: true,           // 影片留言區每則留言旁加「譯」按鈕        // 原文已是目標語言時不翻譯

  // 顯示
  overlay: true,
  showOriginal: true,
  showTranslation: true,
  showPartial: true,
  displayMode: 'float',      // float = 網頁內懸浮框 / pip = 獨立懸浮視窗
  floatRect: null,           // 懸浮框位置(視窗比例),null = 依影片自動放置
  pipW: 640, pipH: 170,      // 獨立懸浮視窗大小(關閉時自動記住)
  fontSize: 26,              // 譯文字級(px),原文為其 75%
  bgOpacity: 0.55,
  lines: 2,                  // 同時顯示幾句
  holdSec: 8,                // 每句停留秒數
  floatRect2: null,          // 分開模式「譯文」框位置
  // 字幕存檔(v1.20.0):依網址分資料夾存成 JSONL(+ SRT),由服務啟動器寫入
  archiveOn: true,
  archiveDir: '',            // 空白 = server\history
  archiveDays: 90,           // 保留天數(0 = 永久保留);開始字幕時清理
  archiveSrt: true,          // 另外輸出 SRT
  archiveLoad: true,         // 同一個網址再開字幕時,在歷史面板顯示上一場的紀錄
  // 整理(v1.20.0):直播後依字幕做摘要 / 重點 / 時間軸 / 字典建議;只在按下時執行
  sumAi: 'llama',            // llama 本機 / api 雲端
  sumModel: '', sumUrl: '',  // 本機:模型 / 位址(空白 = 跟校正相同;內建啟動時用下面的 sumFile)
  sumFile: '',               // 內建啟動:整理用的模型檔(空白 = 跟斷句 / 校正相同)
  sumSeparate: false,        // 另外啟動一個 llama-server(連接埠 +2);不勾 = 暫時換掉斷句 / 校正用的(連接埠 +1)
  sumApiModel: '',           // 雲端:整理用的模型(空白 = 跟翻譯的雲端 API 模型相同)
  sumBoost: true,            // 內建啟動:整理時用較大的 context 重新載入(字幕進行中不會)
  sumBoostCtx: 32768,
  sumChunk: 0,               // 每段最多幾個字(0 = 自動:雲端 3 萬字,本機依 context 推算)
  sumDetail: 'standard',     // 詳細程度:brief 簡短 / standard 標準 / detailed 詳細(每段大小與輸出量,v1.23.0)
  sumPreset: 'auto',         // 提示詞預設:auto 依模型自動 / small 小型本機 / medium 中大型本機 / cloud 雲端
  sumExtra: '',              // 補充要求(接在提示詞後面)
  sumLayout: 'full',         // 結構:full 完整版(整體摘要、內容時間軸、主題分析、整體觀察)/ compact 精簡版(v1.24.0)
  // 進階:自訂提示詞(空白 = 用預設;v1.24.0 結構改變,v1.23.0 的 sumPromptMap / sumPromptReduce 不再使用)
  sumPMap: '',               // 分段整理(內容時間軸)
  sumPOverview: '',          // 整體摘要
  sumPThemes: '',            // 主題分析與整體觀察(完整版)
  // 字幕樣式
  layout: 'combined',        // combined 原文與譯文同一框 / split 各自一個懸浮框
  fontFamily: '',            // 空白 = 預設(Noto Sans TC / 微軟正黑體)
  srcColor: '#e0e0e0', trColor: '#ffffff', partialColor: '#a0a0a0',
  outlineColor: '#000000', outlineWidth: 2, bgColor: '#000000', trBold: true
};

function lcLoad() {
  return new Promise(r => chrome.storage.local.get(LC_DEFAULTS, r));
}

// 本機 AI 由擴充功能內建啟動(自動啟動 + 內建啟動 + 已選模型檔):實際用的是「啟動時載入的模型」
function lcLlamaOwn(set) {
  const mode = set.llamaLaunch || (String(set.llamaCmd || '').trim() ? 'cmd' : 'builtin');
  return !!set.llamaAutoStart && mode === 'builtin' && !!set.llamaModelFile;
}
// 模型檔 → 請求用的模型名稱(檔名去掉 .gguf 與分割檔編號)
function lcLlamaModelName(file) {
  return String(file || '').split(/[\\/]/).pop().replace(/\.gguf$/i, '').replace(/-0*1-of-\d+$/i, '');
}
