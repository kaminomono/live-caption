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
  dict: '',                  // FWhisperGUI 修正字典名稱(空白 = 不使用);= 通用字典,所有頻道都用
  dictChans: {},             // 綁定頻道的字典(v1.26.1):{ 字典名稱: [{ site, name, id }] },開到符合的頻道時疊加在通用字典上(頻道的優先)
  gameWikis: {},             // 遊戲名詞搜尋用的 Wiki 網址(v1.26.1):{ 遊戲名稱: '網址\n網址' }
  partial: true,             // 說話中先顯示暫定文字
  previewTranslate: 'auto',  // 暫定文字預覽翻譯:off / auto(Google、本機用原引擎,API、DeepL 改用 Google 免費)/ google
  haasKeywords: true,        // Haas-JA:把字典熱詞當自訂詞彙
  haasMode: 'verbatim',      // Haas-JA v1.5:verbatim 逐字 / intended 去除贅詞(えーと、あの)與講錯重說
  customModels: '',          // 自訂辨識模型(每行「whisper 名稱 repo」或「speech 名稱 模型名稱」,v1.22.0)
  context: false,            // 參考前一句(較連貫,但較易幻覺)
  silenceMs: 600,            // 停頓多久視為一句結束
  maxSec: 12,                // 單句最長秒數
  precise: true,             // 精準優先(v2.4.0):停頓時句子看起來還沒講完就多等一下,等到後半句再整句一起辨識
  preciseWait: 5,            // 精準優先:每句最多多等幾秒
  vadThreshold: 0.5,
  agc: true,                 // 辨識用自動增益:小聲、忽大忽小時自動放大(只影響辨識,不影響聽到的音量)
  music: true,               // 唱歌 / 背景音樂蓋過人聲、VAD 判斷不到時,仍定期送辨識(結果較嚴格過濾)
  volChans: [],              // 固定音量(v2.3.0):每個頻道記住的設定 [{ site, ids, name, on, target, mode }]
  volSites: [],              // 固定音量:每個網站的設定 [{ host, on, target, mode }](v2.6.0)
  volAll: { on: false, target: -18, mode: 'std' },   // 固定音量:所有網頁(只有影片和直播;v2.6.0)
  volLast: { target: -18, mode: 'std' },   // 固定音量:新的頻道先用這個(= 最後一次設定的)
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
  recheckMmproj: '',      // 聲音模組(mmproj):載入在跑「聽音重新辨識」模型的 llama-server
  segFile: '', fixFile: '', recheckFile: '',   // 內建啟動:斷句、校正、聽音重新辨識各自的模型檔(空白 = 用 llamaStepFile;v1.29.0)
  llamaStepFile: '',        // 斷句 / 校正用的模型(空白 = 跟翻譯相同;不同時另外啟動一個 llama-server,連接埠 +1)
  llamaNgl: '',             // GPU 層數;空白 = 自動(依顯示卡記憶體)
  llamaCtx: 4096,           // context 長度
  llamaExtra: '',           // 其他 llama-server 參數
  llamaWaitSec: 180,         // 等待模型載入的秒數;載入中且勾「失敗改用 Google」時先用 Google
  llamaPreset: 'generic',    // generic 通用模型 / hymt 騰訊 HY-MT / sakura Sakura-GalTransl / correct 校正+翻譯(通用模型)
  useGlossary: true,         // 把字典的翻譯術語表(.terms)帶進翻譯
  builtinGlossary: true,     // 內建直播 / 遊戲用語表(日→繁中),使用者術語優先
  shortPhrases: true,        // 常用日文短句直接對照,不呼叫翻譯
  trContext: 3,           // 帶入前幾句當上下文
  trPrompt: '你是直播即時字幕的翻譯員。請把使用者給的最後一句台詞翻譯成自然、口語的台灣繁體中文。只輸出譯文,不要解釋、不要加引號。人名、專有名詞保持一致。',
  trFallback: true,       // 本機 / API / DeepL 失敗時改用 Google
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
  histFix: 'auto',           // 歷史紀錄用更多前後文修正(v2.5.0):auto 校正用本機 AI 時 = live、雲端 API 時 = off / live 直播中在背景修 / end 停止字幕後一次修完 / off
  histFixFile: '',           // 停止字幕後修正用的模型檔(內建啟動;空白 = 跟校正相同),字幕停止後才載入,用完關閉
  apiPreset: 'generic',      // generic 翻譯 / correct 校正+翻譯
  deeplKey: '',
  skipSameLang: true,
  lockTerms: true,           // 送 Google 前鎖定直播 / 遊戲用語與術語表,翻完換回指定譯法
  // 聊天室 / 留言翻譯(YouTube、TwitCasting、Twitch;與字幕獨立,不用開字幕也能用)
  chatTr: false,             // 直播聊天室翻譯
  chatMode: 'auto',          // auto 全部自動翻譯 / button 每則旁邊加「譯」按鈕,點了才翻
  chatEngine: 'same',        // same 跟字幕相同 / google / llama / api / deepl
  chatLlamaSrc: 'same',      // 聊天室用本機 AI 時的模型:same 跟翻譯相同 / step 跟斷句・校正相同 / custom 自訂(v1.22.0)/ file:檔名 模型資料夾裡的模型(v1.29.0)
  chatLlamaUrl: '',          // custom:本機 AI 位址;空白 = 跟翻譯相同
  chatLlamaModel: '',        // custom:模型名稱
  chatApiModel: '',          // 聊天室用雲端 API 時的模型;空白 = 跟翻譯相同
  chatRate: 2,               // 自動模式每秒最多翻幾則;積超過 30 則丟掉舊的
  // 輸入翻譯 / 選取翻譯 / 翻譯頁面(v1.28.0;與字幕獨立,不用開字幕也能用)
  qtEngine: 'same',          // same 跟字幕相同 / google / llama / api / deepl
  qtLlamaSrc: 'same',        // 用本機 AI 時的模型:same 跟翻譯相同 / step 跟斷句・校正相同 / file:檔名(v1.29.0)
  qtBall: true,              // 所有網站點選輸入框就出現懸浮球「譯」(v1.30.0;關閉時要每個分頁自己開)
  qtBlock: [],               // 不要出現懸浮球的網站(網域,含子網域)
  qtInSrc: 'auto',           // 輸入翻譯:預設輸入語言(每個分頁可以改,改了只記在那個分頁)
  qtInDst: 'ja',             // 輸入翻譯:預設目標語言
  qtSelDst: '',              // 選取文字右鍵翻譯的目標語言;空白 = 跟字幕的目標語言相同
  qtTerms: true,             // 套用翻譯術語表(中翻日時反過來用)與內建直播用語
  commentTr: true,           // 影片留言區每則留言旁加「譯」按鈕        // 原文已是目標語言時不翻譯
  postTr: true,              // X、Threads、Bluesky 的貼文下方加「譯」按鈕(v1.30.0)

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
  // 名詞搜尋 AI(v1.27.0;v2.0.0 以前的設定名稱是 sum*)
  termAi: 'llama',            // llama 本機 / api 雲端
  termModel: '', termUrl: '',  // 本機:模型 / 位址(空白 = 跟校正相同;內建啟動時用下面的 termFile)
  termFile: '',               // 內建啟動:名詞搜尋用的模型檔(空白 = 跟斷句 / 校正相同)
  termSeparate: false,        // 另外啟動一個 llama-server(連接埠 +2);不勾 = 暫時換掉斷句 / 校正用的(連接埠 +1)
  termApiModel: '',           // 雲端:名詞搜尋用的模型(空白 = 跟翻譯的雲端 API 模型相同)
  termBoost: true,            // 內建啟動:搜尋時用較大的 context 重新載入(字幕進行中不會)
  termBoostCtx: 32768,
  // 字幕樣式
  layout: 'combined',        // combined 原文與譯文同一框 / split 各自一個懸浮框
  fontFamily: '',            // 空白 = 預設(Noto Sans TC / 微軟正黑體)
  srcColor: '#e0e0e0', trColor: '#ffffff', partialColor: '#a0a0a0',
  outlineColor: '#000000', outlineWidth: 2, bgColor: '#000000', trBold: true
};

// 輸入翻譯 / 選取翻譯 / 翻譯頁面可選的語言(v1.28.0):[代碼, 名稱, 給 AI 的中文名稱, 英文名稱]
const LC_LANGS = [
  ['zh-TW', '繁體中文', '繁体中文', 'Traditional Chinese'], ['zh-CN', '簡體中文', '简体中文', 'Simplified Chinese'],
  ['ja', '日文', '日语', 'Japanese'], ['en', '英文', '英语', 'English'], ['ko', '韓文', '韩语', 'Korean'],
  ['es', '西班牙文', '西班牙语', 'Spanish'], ['fr', '法文', '法语', 'French'], ['de', '德文', '德语', 'German'],
  ['pt', '葡萄牙文', '葡萄牙语', 'Portuguese'], ['it', '義大利文', '意大利语', 'Italian'], ['ru', '俄文', '俄语', 'Russian'],
  ['uk', '烏克蘭文', '乌克兰语', 'Ukrainian'], ['pl', '波蘭文', '波兰语', 'Polish'], ['nl', '荷蘭文', '荷兰语', 'Dutch'],
  ['tr', '土耳其文', '土耳其语', 'Turkish'], ['ar', '阿拉伯文', '阿拉伯语', 'Arabic'], ['hi', '印地文', '印地语', 'Hindi'],
  ['th', '泰文', '泰语', 'Thai'], ['vi', '越南文', '越南语', 'Vietnamese'], ['id', '印尼文', '印尼语', 'Indonesian'],
  ['ms', '馬來文', '马来语', 'Malay'], ['tl', '菲律賓文', '菲律宾语', 'Filipino']
];
const lcLangName = c => (LC_LANGS.find(l => l[0] === c) || [, c])[1];

// 設定改名(v2.0.0):舊名稱 → 新名稱。第一次讀設定時先備份全部設定,再把舊名稱的值複製到新名稱
//   舊名稱的值留著不刪,退回 v1.x 時才不會變回預設;之後再有設定要改名,加進這裡並把 LC_SETTINGS_VER 加 1
const LC_RENAMED = {
  sumAi: 'termAi', sumModel: 'termModel', sumUrl: 'termUrl', sumFile: 'termFile', sumSeparate: 'termSeparate',
  sumApiModel: 'termApiModel', sumBoost: 'termBoost', sumBoostCtx: 'termBoostCtx',
  llamaPrompt: 'trPrompt', llamaContext: 'trContext', llamaFallback: 'trFallback', llamaStepMmproj: 'recheckMmproj'
};
const LC_SETTINGS_VER = 2;   // 存在 settingsVer:已經轉換到哪一版
const LC_NO_BACKUP = ['settingsBackup', 'settingsVer', 'updateInfo', 'modelCat'];   // 備份本身與更新檢查的快取不用備份
// 還沒轉換的項目:只有舊名稱、沒有新名稱的 → { 新名稱: 值 }
const lcRenamed = o => Object.fromEntries(Object.entries(LC_RENAMED).filter(([a, b]) => Object.hasOwn(o, a) && !Object.hasOwn(o, b)).map(([a, b]) => [b, o[a]]));
// 背景與各頁面可能同時讀設定:用同一把鎖,只有一個會真的轉換。備份或寫入失敗就不記為已轉換,下次讀設定再試
function lcMigrate() {
  return navigator.locks.request('lcSettings', async () => {
    const all = await chrome.storage.local.get(null);
    if (all.settingsVer >= LC_SETTINGS_VER) return;
    const data = Object.fromEntries(Object.entries(all).filter(([k]) => !LC_NO_BACKUP.includes(k)));
    if (Object.keys(data).length) await chrome.storage.local.set({ settingsBackup: { at: Date.now(), data } });
    await chrome.storage.local.set({ ...lcRenamed(all), settingsVer: LC_SETTINGS_VER });
  }).catch(e => console.warn('[live-caption] 舊設定還沒轉換:', e));
}
// 把設定還原成備份時的樣子(設定頁「還原升級前的設定」);備份之後才改過的項目回到預設值,備份留著
function lcRestoreBackup() {
  return navigator.locks.request('lcSettings', async () => {
    const { settingsBackup: b } = await chrome.storage.local.get('settingsBackup');
    if (!b) throw new Error('沒有備份');
    const data = { ...b.data, ...lcRenamed(b.data) };
    await chrome.storage.local.set({ ...data, settingsVer: LC_SETTINGS_VER });
    await chrome.storage.local.remove(Object.keys(LC_DEFAULTS).filter(k => !Object.hasOwn(data, k)));
  });
}

async function lcLoad() {
  const read = () => new Promise(r => chrome.storage.local.get({ ...LC_DEFAULTS, settingsVer: 0 }, r));
  let s = await read();
  if (s.settingsVer < LC_SETTINGS_VER) {
    await lcMigrate(); s = await read();
    // 轉換沒有成功(例如空間不足):先照舊名稱的值使用,不要變回預設
    if (s.settingsVer < LC_SETTINGS_VER) Object.assign(s, lcRenamed(await chrome.storage.local.get([...Object.keys(LC_RENAMED), ...Object.values(LC_RENAMED)])));
  }
  delete s.settingsVer;
  return s;
}

// 本機 AI 由擴充功能內建啟動(自動啟動 + 內建啟動 + 已選模型檔):實際用的是「啟動時載入的模型」
// 依文字看起來是目標語言時,再檢查是不是其他語言夾雜了幾個目標語言的詞(v1.30.1;例:「ロゼッタ賣完了,我沒有買到」是中文,不是日文)
//   base = 目標語言(ja / ko / zh);回傳 '' = 整段都是目標語言、'zh' / 'ja' / 'ko' = 主要是這個語言、'?' = 混合但分不出來源
const LC_CN_ONLY = /[你妳她們们這这嗎吗呢吧啊麼么很讓让還还說说喔哦啦囉欸賣卖會個个對对點當聽听邊]|[沒没]有|[今明昨]天|生日|快[樂乐]|真的|直播|可以|好可[愛爱]|[謝谢]{2}|辛苦了|已[經经]|但是|因[為为]|喜[歡欢]|知道/u;   // 現代日文不會用到的中文字、詞
function lcMixed(text, base) {
  const t = String(text || '').replace(/https?:\/\/\S+/g, ' ');
  const n = re => (t.match(re) || []).length;
  const hira = n(/[\u3041-\u309f]/g), kana = hira + n(/[\u30a1-\u30fa\u31f0-\u31ff]/g), han = n(/[\u3400-\u9fff\uf900-\ufaff]/g), hang = n(/[\uac00-\ud7af\u1100-\u11ff]/g);
  const words = n(/[A-Za-z\u00c0-\u024f]{2,}/g), latin = n(/[A-Za-z\u00c0-\u024f]/g);
  const own = base === 'ja' ? kana + han : base === 'ko' ? hang : han;
  if (words >= 3 && latin > own) return '?';
  if (base === 'ja') {
    if (hang > kana + han) return 'ko';
    // 有中文專用字、漢字很多卻幾乎沒有平假名,或其中一句(5 個漢字以上)完全沒有假名 → 中文
    if (LC_CN_ONLY.test(t) || (han >= 4 && hira / (hira + han) < 0.15)
      || t.split(/[\n。！？!?，,、…~～]+/).some(s => (s.match(/[\u3400-\u9fff]/g) || []).length >= 5 && !/[\u3041-\u30ff]/.test(s))) return 'zh';
  } else if (base === 'ko' && kana + han > hang) return kana ? 'ja' : 'zh';
  return '';
}

// ---------- 共用的小函式(v1.32.0 集中到這裡;以前背景、設定頁、選單各有一份) ----------
// 版本比較:a 較新 1、較舊 -1、相同 0(1.12.10 比 1.12.9 新)
function lcVerCmp(a, b) {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}
// 引擎選單選「跟翻譯相同」(same)時實際用的引擎;沒開翻譯時用 Google
const lcEngine = (pick, set) => pick === 'same' ? (set.translate ? set.engine : 'google') : pick;
// 雲端 AI API:這個服務的模型名稱存在哪個設定
const lcApiModelKey = provider => ({ claude: 'apiModelClaude', gemini: 'apiModelGemini' })[provider] || 'apiModelOpenai';
const lcTrimUrl = url => url.replace(/\/+$/, '');   // 去掉網址最後的斜線
// 判斷兩個步驟是不是同一個 AI、同一個模型用的代號;where = 本機 AI 的位址 / 雲端 API 的服務
const lcAiKey = (ai, where, model) => ai === 'llama' ? 'llama|' + lcTrimUrl(where) + '|' + model : 'api|' + where + '|' + model;

const lcSrcFile = v => String(v || '').startsWith('file:') ? String(v).slice(5) : '';
// 內建啟動時,每個功能用哪個模型、在哪個 llama-server(v1.29.0)
//   同一個模型檔共用一個;slot 1 翻譯、2 斷句 / 校正用的模型、3 名詞搜尋、4~8 其他功能另外選的模型;連接埠 = 翻譯的 + slot - 1
//   回傳 { use: {功能: slot}, slots: [{slot, file, fns: [用到的功能], auto: 開始字幕時就啟動}] }
const LC_LLAMA_FN = { tr: '翻譯', seg: '斷句', fix: '校正', recheck: '聽音重新辨識', chat: '聊天室 / 留言翻譯', qt: '輸入 / 選取翻譯' };
function lcLlamaPlan(set) {
  const tr = set.llamaModelFile || '', step = set.llamaStepFile || tr;
  const on = {
    tr: !!set.translate && set.engine === 'llama',
    seg: set.segMode === 'ai' && set.segAi === 'llama', fix: set.fixMode === 'ai' && set.fixAi === 'llama', recheck: set.recheckMode === 'llama',
    chat: !!(set.chatTr || set.commentTr || set.postTr) && lcEngine(set.chatEngine, set) === 'llama' && set.chatLlamaSrc !== 'custom', qt: lcEngine(set.qtEngine, set) === 'llama'
  };
  const src = v => lcSrcFile(v) || (v === 'step' ? step : tr);
  const file = { tr, seg: set.segFile || step, fix: set.fixFile || step, recheck: set.recheckFile || step, chat: src(set.chatLlamaSrc), qt: src(set.qtLlamaSrc) };
  const slots = [{ slot: 1, file: tr, fns: [] }];
  if (step && step !== tr) slots.push({ slot: 2, file: step, fns: [] });
  const use = {};
  for (const [i, k] of Object.keys(file).entries()) {
    let s = slots.find(x => x.file === file[k]);
    if (!s) slots.push(s = { slot: i + 3, file: file[k], fns: [] });
    use[k] = s.slot;
    if (on[k]) { s.fns.push(k); if (!['chat', 'qt'].includes(k)) s.auto = true; }
  }
  return { use, slots };
}
function lcLlamaOwn(set) {
  const mode = set.llamaLaunch || (String(set.llamaCmd || '').trim() ? 'cmd' : 'builtin');
  // v1.29.0:翻譯沒有選模型(例如翻譯用 Google)、但其他功能有選也算
  return !!set.llamaAutoStart && mode === 'builtin' && !!(set.llamaModelFile || set.llamaStepFile || set.segFile || set.fixFile || set.recheckFile
    || lcSrcFile(set.chatLlamaSrc) || lcSrcFile(set.qtLlamaSrc));
}
// 模型檔 → 請求用的模型名稱(檔名去掉 .gguf 與分割檔編號)
function lcLlamaModelName(file) {
  return String(file || '').split(/[\\/]/).pop().replace(/\.gguf$/i, '').replace(/-0*1-of-\d+$/i, '');
}
