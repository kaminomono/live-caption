// 直播即時字幕 - background service worker
// 流程:popup/快捷鍵 → 取得分頁音訊 streamId → offscreen 文件擷取並經 WebSocket 傳給本機服務
//       → 服務回傳 partial/final → 這裡負責翻譯、保存歷史、轉發給內容腳本與側邊面板
// 各主題的程式在 bg/(v1.32.0 拆出),全部共用同一個全域範圍;這個檔案只放共用狀態、字幕服務啟動與快捷鍵
importScripts('defaults.js', 'glossary-data.js',
  'bg/llama.js', 'bg/glossary.js', 'bg/engines.js', 'bg/history.js', 'bg/steps.js', 'bg/review.js', 'bg/chat.js', 'bg/qt.js', 'bg/capture.js', 'bg/update.js', 'bg/control.js', 'bg/messages.js');

// 內建啟動本機 AI 時,翻譯、斷句、校正請求的模型名稱一律用「啟動時載入的模型」(設定頁會藏起上面的「模型」)
const lcLoadRaw = lcLoad;
lcLoad = async () => {
  const s = await lcLoadRaw();
  if (lcLlamaOwn(s)) {
    if (s.llamaModelFile) s.llamaModel = lcLlamaModelName(s.llamaModelFile);
    // 斷句 / 校正用本機 AI 時一律用「斷句 / 校正用的模型」(設定頁會藏起各自的模型、位址欄位)
    for (const k of ['seg', 'fix']) if (s[k + 'Ai'] === 'llama') { s[k + 'Model'] = ''; s[k + 'Url'] = ''; }
    s.recheckModel = ''; s.recheckUrl = '';   // 聽音重新辨識預設也用「斷句 / 校正用的模型」(要選聲音模組 mmproj)
    // 名詞搜尋 AI(v1.27.0;設定名稱 v2.0.0 起是 term*)
    if (s.termAi === 'llama') {
      s.termModel = ''; s.termUrl = '';   // 名詞搜尋預設用「斷句 / 校正用的模型」
      // 另外選了模型:暫時換掉斷句 / 校正用的 llama-server(連接埠 +1),或另外啟動一個(連接埠 +2)
      const stepFile = s.llamaStepFile && s.llamaStepFile !== s.llamaModelFile ? s.llamaStepFile : s.llamaModelFile;
      if (s.termFile && s.termFile !== stepFile) {
        s.llamaSumSlot = s.termSeparate ? 3 : 2;
        s.llamaSumUrl = 'http://127.0.0.1:' + (llamaPort(s) + (s.termSeparate ? 2 : 1));
        s.llamaSumModel = lcLlamaModelName(s.termFile);
      }
    }
    // 選了跟翻譯不同的模型:另外啟動一個 llama-server(連接埠 +1)
    if (s.llamaStepFile && s.llamaStepFile !== s.llamaModelFile) {
      s.llamaStepUrl = 'http://127.0.0.1:' + (llamaPort(s) + 1);
      s.llamaStepModel = lcLlamaModelName(s.llamaStepFile);
    }
    // 各功能另外選的模型(v1.29.0):同一個模型檔共用一個 llama-server,不同的另外開(slot 4 以後)
    s.llamaPlan = lcLlamaPlan(s);
    for (const k of ['seg', 'fix', 'recheck']) {
      if (!s[k + 'File'] || (k !== 'recheck' && s[k + 'Ai'] !== 'llama')) continue;
      const b = slotSet(s, s.llamaPlan.use[k]);
      s[k + 'Url'] = b.llamaUrl; s[k + 'Model'] = b.llamaModel;
    }
  }
  return s;
};

// 設定只給背景與擴充功能自己的頁面讀寫(v1.31.1):裡面有 API 金鑰與啟動指令;網頁裡的程式改用 cfgGet / cfgSet,只拿得到顯示用的項目
chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});

let state = { tabId: null, status: 'idle', text: '', startedAt: 0 };
let rvEnding = false;   // 字幕停止後正在修正歷史紀錄
let ctxLines = [];   // llama 翻譯用的上下文 [{src, tr}]

// ---------- 狀態 ----------
async function loadState() {
  const s = await chrome.storage.session.get('lcState');
  if (s.lcState) state = s.lcState;
  if (state.arch) arch = state.arch;   // service worker 重新喚醒:繼續存這一場
}
async function setState(patch) {
  await ready;
  const off = s => s === 'idle' || s === 'error';
  // 字幕結束(停止、擷取中斷、開始失敗)都要排閒置關閉;以前只有按停止才會,中斷後本機模型會一直佔著顯示卡(v1.31.0)
  if (off(patch.status) && !off(state.status)) {
    scheduleLlamaIdle();
    rvEnding = true; rvFinish(state.tabId).catch(() => {}).finally(() => { rvEnding = false; });   // 修正歷史紀錄:把剩下的修完(v2.5.0)
  }
  state = { ...state, ...patch };
  await chrome.storage.session.set({ lcState: state });
  const on = state.status === 'running' || state.status === 'connecting';
  chrome.action.setBadgeText({ text: on ? (state.status === 'running' ? 'ON' : '…') : '' });
  chrome.action.setBadgeBackgroundColor({ color: state.status === 'error' ? '#c62828' : '#2e7d32' });
  broadcast({ type: 'state', state });
}
const ready = loadState();   // service worker 重新喚醒時先還原狀態

function broadcast(msg) {
  chrome.runtime.sendMessage(msg).catch(() => {});
  if (state.tabId != null) chrome.tabs.sendMessage(state.tabId, msg).catch(() => {});
}

// ---------- 字幕服務(Native Messaging 啟動器) ----------
const NATIVE_HOST = 'com.livecaption.server';
const SERVER_VERSION = '1.15.0';   // 須與 server\live_caption_server.py 的 SERVER_VERSION 相同

// 啟動器沒有回應時最多等 60 秒(存檔搜尋、讀取可能在 NAS 上,等 180 秒),避免後面的動作一直卡住(v1.31.1)
function nativeCmd(msg) {
  return new Promise(res => {
    const sec = /^arch_/.test(msg.cmd) ? 180 : 60;
    const to = setTimeout(() => res({ ok: false, error: `服務啟動器沒有回應(${sec} 秒)` }), sec * 1000);
    chrome.runtime.sendNativeMessage(NATIVE_HOST, msg, r => {
      clearTimeout(to);
      const err = chrome.runtime.lastError;
      if (err) {
        const m = /not found|not exist|forbidden/i.test(err.message)
          ? '尚未安裝服務啟動器:請執行 server\\安裝服務啟動器.bat(或手動開 啟動字幕服務.bat)'
          : '服務啟動器錯誤:' + err.message;
        res({ ok: false, error: m, missing: /not found|not exist/i.test(err.message) });
      } else res(r || { ok: false, error: '服務啟動器沒有回應' });
    });
  });
}

// 讀取服務的 hello(含版本);服務沒開回傳 null
function probeServer(url, timeout = 1500) {
  return new Promise(res => {
    let ws;
    try { ws = new WebSocket(url); } catch { return res(null); }
    const to = setTimeout(() => { try { ws.close(); } catch {} res(null); }, timeout);
    ws.onmessage = e => { clearTimeout(to); try { ws.close(); } catch {} try { res(JSON.parse(e.data)); } catch { res(null); } };
    ws.onerror = () => { clearTimeout(to); res(null); };
  });
}

async function ensureServer(set) {
  set = set || await lcLoad();
  // 執行中的是舊版服務(擴充功能更新後沒重啟)→ 先關閉,再由啟動器用新版重新啟動
  const h = await probeServer(set.serverUrl);
  if (h && h.version !== SERVER_VERSION) {
    await setState({ text: `字幕服務是舊版(${h.version || '1.4.0 以前'}),重新啟動中…` });
    await wsCommand(set.serverUrl, { type: 'shutdown' });
    for (let i = 0; i < 20 && await probeServer(set.serverUrl, 500); i++) await new Promise(r => setTimeout(r, 300));
    // 要它關閉也沒關掉(例如還有推論卡住):請啟動器強制結束舊版再啟動新版
    const still = await probeServer(set.serverUrl, 800);
    if (still && still.version !== SERVER_VERSION) {
      await setState({ text: `舊版字幕服務(${still.version || '?'})沒有關閉,強制結束後重新啟動…` });
      return nativeCmd({ cmd: 'start', idle_min: set.idleMin, show_console: set.showConsole, restart: true });
    }
  }
  conv.down = 0;   // 服務要啟動了:簡轉繁馬上再試
  return nativeCmd({ cmd: 'start', idle_min: set.idleMin, show_console: set.showConsole });
}

// 用 WebSocket 對服務送一個指令(關閉服務等)
function wsCommand(url, msg, timeout = 3000) {
  return new Promise(res => {
    let ws;
    try { ws = new WebSocket(url); } catch (e) { return res({ ok: false, error: e.message }); }
    const to = setTimeout(() => { try { ws.close(); } catch {} res({ ok: false, error: '逾時' }); }, timeout);
    ws.onopen = () => ws.send(JSON.stringify(msg));
    ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.type === 'hello') return;
      clearTimeout(to); ws.close(); res({ ok: true, ...m });
    };
    ws.onerror = () => { clearTimeout(to); res({ ok: false, error: '無法連線字幕服務' }); };
  });
}

// 背景服務(service worker)閒置約 30 秒會被 Chrome 暫停,等候中的聊天室請求會被切斷;
// 呼叫擴充功能 API 可重設閒置計時
let keepAliveAt = 0;
function keepAlive() {
  if (Date.now() - keepAliveAt < 10000) return;
  keepAliveAt = Date.now();
  chrome.runtime.getPlatformInfo().catch(() => {});
}

lcLoad().catch(() => {});   // 更新後一啟動就備份並轉換舊設定(v2.0.0;已經轉換過就只是讀一次)

chrome.commands.onCommand.addListener(async (cmd, tab) => {
  await ready;
  tab = tab || (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  if (!tab) return;
  if (cmd === 'toggle-capture') {
    const active = state.status === 'running' || state.status === 'connecting';
    if (active && state.tabId === tab.id) stop();
    else start(tab.id).catch(e => setState({ status: 'error', text: e.message }));
  } else if (cmd === 'toggle-overlay') {
    const s = await lcLoad();
    chrome.storage.local.set({ overlay: !s.overlay });
  } else if (cmd === 'toggle-input-tr') {
    qtTabSet(tab.id, { on: !(await qtTabGet(tab.id)).on });
  }
});

chrome.tabs.onRemoved.addListener(async id => {
  await ready;
  // 還要修正歷史紀錄的(v2.5.0):修完才清掉(rvFinish)
  const later = id === state.tabId && state.mode !== 'cc' && (state.status === 'running' || rvEnding) && ['live', 'end'].includes(rvMode(await lcLoad()));
  if (later) rv.drop = id;
  if (id === state.tabId && state.status !== 'idle') stop('分頁已關閉');
  if (arch && arch.tabId === id) await archFlush().catch(() => {});   // 關閉分頁前先存檔
  if (later) return;
  chrome.storage.session.remove(['hist_' + id, 'histPrev_' + id, 'archQ_' + id, 'rv_' + id, 'rvOld_' + id]);
});
