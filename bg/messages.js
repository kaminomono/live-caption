// 直播即時字幕 - 背景程式:訊息指令表、給網頁用的設定
// 由 background.js 用 importScripts 載入;所有背景檔案共用同一個全域範圍(變數、函式可以直接互相使用)

// ---------- 網頁裡的程式用的設定(v1.31.1) ----------
// 只有這些項目會給網頁裡的程式(字幕樣式、聊天室 / 留言開關等);金鑰、啟動指令、位址不會
const CFG_PAGE = ['overlay', 'showOriginal', 'showTranslation', 'showPartial', 'fontSize', 'bgOpacity', 'lines', 'holdSec', 'displayMode',
  'floatRect', 'floatRect2', 'pipW', 'pipH', 'layout', 'fontFamily', 'srcColor', 'trColor', 'partialColor', 'outlineColor', 'outlineWidth', 'bgColor', 'trBold',
  'ccHideNative', 'chatTr', 'chatMode', 'commentTr', 'postTr', 'targetLang'];
// 網頁裡的程式能改的:懸浮框位置與大小、關閉懸浮框
const isNum = v => typeof v === 'number' && isFinite(v);
const isRect = v => v === null || (!!v && ['x', 'y', 'w', 'h'].every(k => isNum(v[k])));
const CFG_SET = { overlay: v => typeof v === 'boolean', floatRect: isRect, floatRect2: isRect, pipW: isNum, pipH: isNum };
async function cfgGet() {
  const set = await lcLoad();
  return Object.fromEntries(CFG_PAGE.map(k => [k, set[k]]));
}
async function cfgSet(o) {
  const out = {};
  for (const k in o || {}) if (Object.hasOwn(CFG_SET, k) && CFG_SET[k](o[k])) out[k] = o[k];
  await chrome.storage.local.set(out);
  return { ok: true };
}
// 設定變動時通知網頁(網頁裡的程式收不到 storage.onChanged 了)
chrome.storage.onChanged.addListener(async (c, area) => {
  if (area !== 'local') return;
  const ks = CFG_PAGE.filter(k => c[k]);
  if (!ks.length) return;
  const msg = { type: 'cfgChange', c: Object.fromEntries(ks.map(k => [k, { newValue: 'newValue' in c[k] ? c[k].newValue : LC_DEFAULTS[k] }])) };
  for (const t of await chrome.tabs.query({})) chrome.tabs.sendMessage(t.id, msg).catch(() => {});
});
// ---------- 訊息 ----------
// 一個指令一列(v1.32.0):run(m, sender) 回傳的值或 Promise 就是回覆,回傳 undefined = 不回覆
//   page:網頁裡的程式也能用(只能操作自己的分頁);沒有標的只接受擴充功能自己的頁面(設定、選單、面板…)
//         ——啟動程式、更新、存檔、讀紀錄等一律不要標 page(v1.31.1)
//   ready:先等狀態還原(背景剛被喚醒)再執行
//   fail:執行失敗時的回覆
const FAIL = e => ({ ok: false, error: e.message });
const tabOf = (m, sender) => m.tabId ?? sender.tab?.id;
const CMD = {
  // 字幕
  start: { run: m => start(m.tabId).then(() => ({ ok: true }), e => { setState({ status: 'error', text: e.message }); return FAIL(e); }) },
  stop: { run: () => stop().then(() => ({ ok: true })) },
  getState: { ready: true, run: () => state },
  contentHello: { page: true, ready: true, run: (m, sender) => ({ mine: !!sender.tab && sender.tab.id === state.tabId, state }) },
  ccTranslate: { page: true, run: (m, sender) => ccTranslate(m, sender.tab && sender.tab.id) },
  ccNavigate: { page: true, run: (m, sender) => { ccNavigate(sender); } },
  testTranslate: { fail: FAIL, run: m => testTranslate(m).then(r => ({ ok: true, ...r })) },
  volGet: { run: m => volGet(m.tabId) },
  volSet: { fail: FAIL, run: m => volSet(m.tabId, m.vol) },
  levelGet: { fail: FAIL, run: m => levelGet(m.tabId) },   // 固定音量(v2.3.0)
  levelSet: { fail: FAIL, run: m => levelUser(m.tabId, m.level) },
  levelInfo: { fail: FAIL, run: m => levelInfo(m.tabId) },   // 網頁裡調整時的狀態(v2.6.0)
  levelPage: { page: true, fail: FAIL, run: (m, sender) => sender.tab ? levelPage(sender) : { ok: false } },
  levelBad: { page: true, run: (m, sender) => { levelBad(sender); } },
  // 歷史面板與存檔
  getHistory: { ready: true, run: async m => { const k = 'hist_' + (m.tabId ?? state.tabId); return (await chrome.storage.session.get(k))[k] || []; } },
  getPrevHistory: { ready: true, run: async m => { const k = 'histPrev_' + (m.tabId ?? state.tabId); return (await chrome.storage.session.get(k))[k] || null; } },
  clearHistory: { run: m => chrome.storage.session.set({ ['hist_' + (m.tabId ?? state.tabId)]: [] }).then(() => ({ ok: true })) },
  reviewState: { ready: true, run: () => rvState() },   // 修正歷史紀錄的進度(v2.5.0)
  reviewStop: { fail: FAIL, run: () => rvAbort().then(() => ({ ok: true })) },
  openHistory: { fail: FAIL, run: m => openHistory(m.view) },
  openPanel: { fail: FAIL, run: m => chrome.sidePanel.open({ tabId: m.tabId }).then(() => ({ ok: true })) },
  archKey: { run: m => ({ rel: archKey(m.url || ''), cur: arch && arch.tabId === m.tabId ? arch : null }) },
  archOpen: { run: m => lcLoad().then(set => nativeCmd({ cmd: 'arch_open', dir: (set.archiveDir || '').trim(), rel: m.current && arch ? arch.rel : [] })) },
  archInfo: { run: m => lcLoad().then(set => nativeCmd({ cmd: 'arch_info', dir: (m.dir ?? set.archiveDir ?? '').trim() })) },
  arch: { run: m => archCmd(m) },
  // 聊天室、輸入 / 選取翻譯、翻譯頁面
  chatTabGet: { page: true, run: (m, sender) => chatTabs().then(s => ({ on: s.has(tabOf(m, sender)) })) },
  chatTabSet: { page: true, run: (m, sender) => { const id = tabOf(m, sender); return id == null ? { ok: false } : chatTabSet(id, !!m.on); } },
  chatTr: { page: true, run: (m, sender) => chatTr(m, sender) },
  qt: { page: true, fail: e => ({ err: e.message }), run: (m, sender) => quickTr(m, sender.tab ? sender.tab.id + ':' + (sender.frameId || 0) : 'ext') },
  qtTabGet: { page: true, fail: FAIL, run: (m, sender) => { const id = tabOf(m, sender); return id == null ? { ok: false } : qtTabGet(id).then(async r => ({ ...r, off: await ballOff(senderHost(sender)) })); } },
  qtTabSet: { page: true, fail: FAIL, run: (m, sender) => { const id = tabOf(m, sender); return id == null ? { ok: false } : qtTabSet(id, m); } },
  qtSite: { fail: FAIL, run: m => qtSite(m.tabId, !!m.block) },
  qtLoading: { page: true, run: () => ({ n: qtWaiting }) },   // 頁面問:是不是在等模型載入
  qtFresh: { run: () => { trCache.clear(); return { ok: true }; } },   // 翻譯頁面「重新翻譯」:不用快取
  qtOpenPage: { page: true, fail: FAIL, run: m => qtOpenPage(m) },
  qtBallSet: { page: true, run: (m, sender) => ballSet(senderHost(sender), m.off) },
  // 設定(網頁裡的程式用)
  cfgGet: { page: true, run: () => cfgGet() },
  cfgSet: { page: true, run: m => cfgSet(m.c) },
  // 字幕服務、本機 AI、更新
  nativeCmd: { run: m => nativeCmd(m.msg) },
  runUpdate: { run: () => nativeCmd({ cmd: 'run_update' }) },
  updateCheck: { run: m => checkUpdate(!!m.force) },
  serverStart: { run: () => ensureServer() },
  serverShutdown: { run: () => shutdownServer() },
  modelControl: { ready: true, fail: FAIL, run: m => modelControl(m) },   // 設定頁燈號的啟動 / 重啟 / 停止(v2.1.0)
  llamaStatus: { fail: FAIL, run: m => llamaStatus(!!m.force) },
  llamaStart: { run: m => m.slot ? llamaSlotStart(Number(m.slot)) : lcLoad().then(set => anyWanted(set) ? ensureAllLlama(set) : ensureLlama(set)) },
  llamaStop: { run: m => {
    if (m.slot) return llamaSlotStop(Number(m.slot));
    for (const k in llamaCheckCache) delete llamaCheckCache[k];
    for (const k in wokeAt) delete wokeAt[k];
    return nativeCmd({ cmd: 'llama_stop_all' });   // 所有由擴充功能啟動的
  } },
  extraLights: { fail: FAIL, run: () => extraLights() },
  chanOfTab: { fail: FAIL, run: () => chanOfTab() },
  apiModels: { fail: FAIL, run: m => lcLoad().then(set => listApiModels({ ...set, ...m.override })).then(list => ({ ok: true, list })) },
  modelCat: { fail: FAIL, run: () => modelCatalog() },
  modelCheck: { run: () => checkModels() },
  // 名詞搜尋 AI
  termAiInfo: { fail: FAIL, run: () => termAiInfo() },
  termAiPrepare: { fail: FAIL, run: () => termAiPrepare() },
  termAiCall: { fail: FAIL, run: m => termAiCall(m.p) }
};

// offscreen 送來的(都不用回覆)
const OFF_CMD = {
  status: m => {
    if (m.ready) conv.down = 0;
    // 已經停止(或出錯)後才送到的狀態:不要把狀態改回執行中;offscreen 若還在跑就叫它停
    // (背景剛被喚醒時先等狀態還原,不然會以為已經停止)
    ready.then(() => {
      if (state.status === 'idle' || state.status === 'error') chrome.runtime.sendMessage({ target: 'offscreen', type: 'stop' }).catch(() => {});
      else setState({ status: m.ready ? 'running' : 'connecting', text: m.text });
    });
  },
  error: m => { setState({ text: m.msg }); broadcast({ type: 'notice', text: m.msg }); },
  partial: m => { broadcast({ type: 'partial', id: m.id, text: m.text, stable: m.stable }); schedulePreview(m); },
  final: m => { onFinal(m); },
  needRestart: () => {
    // offscreen 連續 30 秒連不上(或服務回報卡住):由啟動器檢查,卡住的舊服務會被強制結束後重啟
    lcLoad().then(set => set.autoStart ? ensureServer(set) : { ok: false, error: '字幕服務沒有回應,請手動重新啟動服務(設定頁 → 服務)' })
      .then(r => {
        if (!r.ok) broadcast({ type: 'notice', text: r.error });
        else if (r.killed) broadcast({ type: 'notice', text: '字幕服務卡住,已自動重新啟動' });
        chrome.runtime.sendMessage({ target: 'offscreen', type: 'restartDone' }).catch(() => {});
      });
  },
  volEnded: m => { volLost(m.tabId, m.vol, m.level); },
  glossary: m => {
    glossary = { terms: m.terms || [], names: m.names || [], games: m.games || [], chanDicts: m.chanDicts || [] }; trCache.clear(); chrome.storage.session.set({ lcGlossary: glossary });
    curChan.game = curGameName();   // 遊戲名詞更新後重新判斷目前的遊戲
  },
  ended: m => {
    // 不只看 busy:再問一次 offscreen,還有分頁在調音量就不關(關掉的話所有分頁的音量都會變回 100%)
    (m.busy ? Promise.resolve() : closeOffscreenIfIdle()).then(() => setState({ status: m.error ? 'error' : 'idle', text: m.text || '已停止' }));
  }
};

const EXT_URL = chrome.runtime.getURL('');
const fromExt = s => String(s.url || '').startsWith(EXT_URL) || s.origin === EXT_URL.slice(0, -1);
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  const c = m && Object.hasOwn(CMD, m.type) ? CMD[m.type] : null;
  if (!fromExt(sender)) {
    if (!c || !c.page) { reply({ ok: false, error: '不允許的指令' }); return; }
    m = { ...m };
    delete m.tabId; delete m.from; delete m.target;
  }
  if (m.target === 'offscreen') return;           // 給 offscreen 的訊息
  if (m.from === 'offscreen') { if (Object.hasOwn(OFF_CMD, m.type)) OFF_CMD[m.type](m); return; }
  if (!c) return;
  const r = c.ready ? ready.then(() => c.run(m, sender)) : c.run(m, sender);
  if (r === undefined) return;
  if (!(r instanceof Promise)) { reply(r); return; }
  (c.fail ? r.catch(c.fail) : r).then(reply);
  return true;
});
