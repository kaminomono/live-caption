// 直播即時字幕 - background service worker
// 流程:popup/快捷鍵 → 取得分頁音訊 streamId → offscreen 文件擷取並經 WebSocket 傳給本機服務
//       → 服務回傳 partial/final → 這裡負責翻譯、保存歷史、轉發給內容腳本與側邊面板
importScripts('defaults.js', 'glossary-data.js');

// 內建啟動本機 AI 時,翻譯、斷句、校正請求的模型名稱一律用「啟動時載入的模型」(設定頁會藏起上面的「模型」)
const lcLoadRaw = lcLoad;
lcLoad = async () => {
  const s = await lcLoadRaw();
  if (lcLlamaOwn(s)) {
    if (s.llamaModelFile) s.llamaModel = lcLlamaModelName(s.llamaModelFile);
    // 斷句 / 校正用本機 AI 時一律用「斷句 / 校正用的模型」(設定頁會藏起各自的模型、位址欄位)
    for (const k of ['seg', 'fix']) if (s[k + 'Ai'] === 'llama') { s[k + 'Model'] = ''; s[k + 'Url'] = ''; }
    s.recheckModel = ''; s.recheckUrl = '';   // 聽音重新辨識預設也用「斷句 / 校正用的模型」(要選聲音模組 mmproj)
    // 名詞搜尋 AI(v1.27.0 起;設定名稱沿用 v1.20 整理功能的 sum*)
    if (s.sumAi === 'llama') {
      s.sumModel = ''; s.sumUrl = '';   // 名詞搜尋預設用「斷句 / 校正用的模型」
      // 另外選了模型:暫時換掉斷句 / 校正用的 llama-server(連接埠 +1),或另外啟動一個(連接埠 +2)
      const stepFile = s.llamaStepFile && s.llamaStepFile !== s.llamaModelFile ? s.llamaStepFile : s.llamaModelFile;
      if (s.sumFile && s.sumFile !== stepFile) {
        s.llamaSumSlot = s.sumSeparate ? 3 : 2;
        s.llamaSumUrl = 'http://127.0.0.1:' + (llamaPort(s) + (s.sumSeparate ? 2 : 1));
        s.llamaSumModel = lcLlamaModelName(s.sumFile);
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

const HIST_MAX = 3000;
let state = { tabId: null, status: 'idle', text: '', startedAt: 0 };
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
  if (off(patch.status) && !off(state.status)) scheduleLlamaIdle();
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

// ---------- offscreen ----------
async function hasOffscreen() {
  if (chrome.runtime.getContexts) {
    const c = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    return c.length > 0;
  }
  return false;
}
async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['USER_MEDIA'],
    justification: '擷取分頁音訊以產生即時字幕'
  });
}
async function closeOffscreen() {
  if (await hasOffscreen()) await chrome.offscreen.closeDocument().catch(() => {});
}
// 只有沒有任何分頁在調音量(擷取都已放掉)時才關閉 offscreen
async function closeOffscreenIfIdle() {
  if (!(await hasOffscreen())) return;
  const r = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'busy' }).catch(() => null);
  if (!r || !r.busy) await closeOffscreen();
}
// 這個分頁是否已被擷取(例如正在調音量);已擷取就不能再取 streamId
async function offscreenHas(tabId) {
  if (!(await hasOffscreen())) return false;
  const r = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'has', tabId }).catch(() => null);
  return !!(r && r.has);
}

// ---------- 字幕服務(Native Messaging 啟動器) ----------
const NATIVE_HOST = 'com.livecaption.server';
const SERVER_VERSION = '1.12.0';   // 須與 server\live_caption_server.py 的 SERVER_VERSION 相同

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

// ---------- 本地 AI(llama-server)自動啟動 ----------
// slot 1 = 翻譯用;slot 2 = 內建啟動的「斷句 / 校正用的模型」(連接埠 +1)
// ready:檢查 / 啟動中的 Promise,完成後設回 null;launching:擴充功能剛啟動、還沒就緒(只有這段期間翻譯才改用 Google)
// slot 3 = 名詞搜尋另外選的模型、設定「另外啟動」時(連接埠 +2;沒選另外啟動時暫時換掉 slot 2)
// slot 4~8 = 斷句、校正、聽音、聊天室、輸入 / 選取翻譯另外選的模型(連接埠 +3~+7;v1.29.0,分配方式見 defaults.js 的 lcLlamaPlan)
const llamaSlots = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map(n => [n, { ready: null, launching: false, used: 0 }]));
const slotUrl = (set, n) => 'http://127.0.0.1:' + (llamaPort(set) + n - 1);
const slotOf = set => {
  if (set.slot) return set.slot;
  if (set.llamaStepUrl && set.llamaUrl === set.llamaStepUrl) return 2;
  const s = set.llamaPlan && set.llamaPlan.slots.find(x => x.slot > 3 && slotUrl({ llamaUrl: set.llamaUrl0 || set.llamaUrl }, x.slot) === set.llamaUrl);
  return s ? s.slot : 1;
};
// 某個 slot 的 llama-server 設定(set 要是 lcLoad 讀出來的原始設定)
function slotSet(set, n) {
  if (n === 1) return set;
  if (n === 2) return stepLlama(set);
  const s = set.llamaPlan.slots.find(x => x.slot === n);
  return { ...set, llamaUrl: slotUrl(set, n), llamaModelFile: s ? s.file : '', llamaModel: lcLlamaModelName(s ? s.file : ''), slot: n };
}
const slotFns = (set, n) => (set.llamaPlan && set.llamaPlan.slots.find(x => x.slot === n) || { fns: [] }).fns;
const isStepFn = k => k === 'seg' || k === 'fix' || k === 'recheck';
// 聲音模組(mmproj,聽音重新辨識用):載入在跑「聽音重新辨識」模型的那個 llama-server
// (沒有另外選時 = 斷句 / 校正用的模型;跟翻譯相同 → slot 1)
const llamaMmproj = set => (!set.__termAi && set.llamaStepMmproj && slotOf(set) === (set.llamaPlan ? set.llamaPlan.use.recheck : 1)) ? set.llamaStepMmproj : '';
// llama.pid 記錄的模型(含聲音模組),跟目前設定不同就重開
// v1.20.0 起也記 context 大小(名詞搜尋時會暫時用較大的 context 重開,下次開始字幕再換回來)
const llamaWant = set => set.llamaModelFile + (llamaMmproj(set) ? '|' + llamaMmproj(set) : '') + '#ctx=' + (Number(set.llamaCtx) || 4096);
// 斷句 / 校正用的 llama-server 的設定
const stepLlama = set => ({ ...set, llamaUrl: set.llamaStepUrl, llamaModelFile: set.llamaStepFile, llamaModel: set.llamaStepModel, slot: 2 });
const llamaBase = set => set.llamaUrl.replace(/\/+$/, '');
const llamaPort = set => { try { const u = new URL(set.llamaUrl); return Number(u.port) || (u.protocol === 'https:' ? 443 : 80); } catch { return 8080; } };

// 'ok' 可以翻譯 / 'loading' 有回應但模型載入中 / 'down' 沒有回應
// router 模式在模型第一次被請求前 /health 會回 503,但 /v1/models 正常:這種情況視為可用(翻譯時才載入模型)
async function llamaHealth(set) {
  const get = async path => {
    const ctl = new AbortController();
    const to = setTimeout(() => ctl.abort(), 2000);
    try { return await fetch(llamaBase(set) + path, { signal: ctl.signal }); } finally { clearTimeout(to); }
  };
  let r;
  try { r = await get('/health'); } catch { return 'down'; }
  if (r.ok) return 'ok';
  try { if ((await get('/v1/models')).ok) return 'ok'; } catch {}
  return r.status === 503 ? 'loading' : 'ok';   // 沒有 /health 的相容伺服器視為可用
}

// 啟動方式:builtin 內建啟動(指定模型資料夾)/ cmd 自訂指令;舊設定有填啟動指令的沿用 cmd
const llamaMode = set => set.llamaLaunch || (set.llamaCmd.trim() ? 'cmd' : 'builtin');
const llamaStartMsg = set => llamaMode(set) === 'builtin'
  ? { cmd: 'llama_start', mode: 'builtin', exe: set.llamaExe.trim(), model_dir: set.llamaModelDir.trim(), model: set.llamaModelFile,
      ngl: String(set.llamaNgl ?? '').trim(), ctx: Number(set.llamaCtx) || 4096, extra: set.llamaExtra.trim(), port: llamaPort(set), slot: slotOf(set), mmproj: llamaMmproj(set) }
  : { cmd: 'llama_start', cmdline: set.llamaCmd.trim(), port: llamaPort(set) };

function ensureLlama(set) {
  const slot = slotOf(set), S = llamaSlots[slot];
  const fns = slotFns(set, slot), stepOnly = slot !== 1 && fns.length ? fns.every(isStepFn) : slot === 2;
  const who = set.__termAi ? '名詞搜尋用的本地 AI ' : slot === 1 ? '本地 AI ' : fns.length ? fns.map(k => LC_LLAMA_FN[k]).join('、') + '用的本地 AI ' : '斷句 / 校正用的本地 AI ',
        logf = slot === 1 ? 'llama.log' : `llama${slot}.log`;
  if (S.ready) return S.ready;
  S.ready = (async () => {
    const builtin = llamaMode(set) === 'builtin';
    let h = await llamaHealth(set);
    if (h !== 'down' && builtin && set.llamaModelFile) {
      // 內建啟動的 llama-server 載入的不是目前選的模型:關掉重開
      const c = await nativeCmd({ cmd: 'llama_check', port: llamaPort(set), slot });
      // 另外選的模型用的連接埠上是別的程式:不能把請求送過去
      if (c.ok && !c.ours && slot > 3) return { ok: false, error: `${who}需要的連接埠 ${llamaPort(set)} 已經被其他程式使用` };
      if (c.ok && c.ours && c.model && c.model !== llamaWant(set)) {
        broadcast({ type: 'notice', text: '切換' + who + '模型,重新啟動中' });
        await nativeCmd({ cmd: 'llama_stop', port: llamaPort(set), slot });
        await new Promise(r => setTimeout(r, 1500));
        h = await llamaHealth(set);
      }
    }
    // 已經在執行(不論是不是我們開的):不擋翻譯,模型若還在載入就讓請求自己等或逾時
    if (h !== 'down') return { ok: true, text: who + (h === 'ok' ? '已在執行' : '已在執行(模型載入中)') };
    if (builtin && !set.llamaModelFile) return { ok: false, error: '尚未選擇本地 AI 模型(設定 → 翻譯 → 模型資料夾)' };
    if (!builtin && !set.llamaCmd.trim()) return { ok: false, error: '尚未設定本地 AI 的啟動指令(設定 → 翻譯)' };
    const r = await nativeCmd(llamaStartMsg(set));
    if (!r.ok) return r;
    S.launching = true;
    broadcast({ type: 'notice', text: stepOnly ? who + '啟動中,載入完成前先用規則斷句、不校正'
      : who + '啟動中,模型載入完成前' + (set.llamaFallback ? '先用 Google 翻譯' : '翻譯會稍候') });
    const t0 = Date.now(), wait = Math.max(10, Number(set.llamaWaitSec) || 180) * 1000;
    while (Date.now() - t0 < wait) {
      await new Promise(r => setTimeout(r, 1500));
      keepAlive();
      h = await llamaHealth(set);
      if (builtin && h === 'down' && Date.now() - t0 > 10000) {
        // llama-server 一啟動就會開連接埠(載入中回 503);10 秒後還連不上表示已經結束(記憶體不足、模型不支援等)
        const t = await nativeCmd({ cmd: 'llama_tail', slot });
        return { ok: false, error: (slot > 1 ? who : '') + 'llama-server 已結束:' + ((t.ok && t.text) || '請查看 server\\' + logf) };
      }
      if (h === 'ok') {
        broadcast({ type: 'notice', text: who + '已就緒' });
        return { ok: true, text: `${who}已就緒(${Math.round((Date.now() - t0) / 1000)} 秒)` };
      }
    }
    return { ok: false, error: `${who}等待 ${Math.round(wait / 1000)} 秒仍未就緒,` + (builtin ? '請查看 server\\' + logf + '(設定頁「開啟記錄」)' : '請查看最小化的視窗') };
  })();
  S.ready.then(r => { if (!r.ok) broadcast({ type: 'notice', text: r.error }); })
    .finally(() => { S.ready = null; S.launching = false; });
  return S.ready;
}

// 翻譯、AI 斷句或 AI 校正有用到本機 AI(而且是預設位址)時才自動啟動
const stepUsesLlama = set =>
  (set.segMode === 'ai' && set.segAi === 'llama' && !(set.segUrl || '').trim()) ||
  (set.fixMode === 'ai' && set.fixAi === 'llama' && !(set.fixUrl || '').trim()) ||
  (set.recheckMode === 'llama' && !(set.recheckUrl || '').trim());
const llamaWanted = set => set.llamaPlan ? slotAuto(set, 1) : set.llamaAutoStart && (
  (set.translate && set.engine === 'llama') || (stepUsesLlama(set) && !set.llamaStepUrl));
// 內建啟動另外選了「斷句 / 校正用的模型」:另一個 llama-server
const stepWanted = set => slotAuto(set, 2);
// 內建啟動:開始字幕時要啟動的 llama-server(聊天室、輸入 / 選取翻譯用的等用到才啟動)
const slotAuto = (set, n) => !!(set.llamaPlan && set.llamaPlan.slots.some(x => x.slot === n && x.auto));
const anyWanted = set => llamaWanted(set) || !!(set.llamaPlan && set.llamaPlan.slots.some(x => x.auto));
// 依序啟動(先翻譯用、再斷句 / 校正用),讓第二個依剩下的顯示卡記憶體自動分配
async function ensureAllLlama(set) {
  const out = [];
  if (llamaWanted(set)) out.push(await ensureLlama(set));
  for (const x of (set.llamaPlan ? set.llamaPlan.slots : [])) if (x.slot > 1 && x.auto) out.push(await ensureLlama(slotSet(set, x.slot)));
  if (!out.length) return { ok: false, error: '目前的設定沒有用到本機 AI(翻譯、斷句、校正都不是本機 AI)' };
  const bad = out.find(r => !r.ok);
  return bad || { ok: true, text: out.map(r => r.text).join(';') };
}

// ---------- 本地 AI 狀態(設定頁顯示,v1.19.1) ----------
// slot 1 = 翻譯用;slot 2 = 內建啟動另外選的「斷句 / 校正用的模型」(連接埠 +1;沒有另外選就不列出)
// 「是不是擴充功能啟動的、載入哪個模型」要問服務啟動器(會開一個行程),15 秒內沿用上次的結果
const llamaCheckCache = {};
async function llamaSlotStatus(set, slot, force) {
  const s = slotSet(set, slot), px = set.llamaPlan && set.llamaPlan.slots.find(x => x.slot === slot);
  const port = llamaPort(s), S = llamaSlots[slot];
  const health = await llamaHealth(s);
  let c = llamaCheckCache[slot];
  if (force || !c || c.port !== port || c.health !== health || Date.now() - c.at > 15000) {
    const r = health === 'down' ? { ok: true, ours: false } : await nativeCmd({ cmd: 'llama_check', port, slot });
    c = llamaCheckCache[slot] = { port, health, at: Date.now(), ours: !!(r.ok && r.ours), model: (r.ok && r.model) || null };
  }
  const own = lcLlamaOwn(set);
  return { slot, port, url: s.llamaUrl, health, starting: !!(S.ready && S.launching), ours: c.ours, model: c.model,
           want: own ? llamaWant(s) : null, used: slot === 1 ? llamaWanted(set) : slotAuto(set, slot),
           fns: px ? px.fns : [], file: px ? px.file : '' };
}
async function llamaStatus(force) {
  const set = await lcLoad();
  const slots = [await llamaSlotStatus(set, 1, force)];
  // 有另外選模型而且用得到的(「斷句 / 校正用的模型」選了就列出)
  for (const x of (set.llamaPlan ? set.llamaPlan.slots : [])) if (x.slot === 2 || (x.slot > 3 && x.fns.length)) slots.push(await llamaSlotStatus(set, x.slot, force));
  return { ok: true, slots };
}
// 設定頁燈號(v1.25.1):聊天室翻譯用的模型(v1.27.0 拿掉整理)
//   c:g 綠 執行中 / y 黃 載入中或用到時才載入 / r 紅 沒有執行 / '' 灰 不需要啟動或沒有使用;t:說明
async function extraLights() {
  const set = await lcLoad();
  const apiName = s => set.apiProvider === 'claude' ? s.apiModelClaude : set.apiProvider === 'gemini' ? s.apiModelGemini : s.apiModelOpenai;
  const out = {};
  // 聊天室翻譯
  if (!set.chatTr) out.chat = { c: '', t: '聊天室翻譯關閉' };
  else {
    const cs = chatSet(set);
    if (cs.engine === 'api') out.chat = { c: '', t: `聊天室用雲端 API(${apiName(cs) || '未選模型'}),不需要啟動` };
    else if (cs.engine !== 'llama') out.chat = { c: '', t: `聊天室用 ${cs.engine === 'deepl' ? 'DeepL' : 'Google 翻譯'},不需要啟動` };
    else {
      const h = await llamaHealth(cs), port = llamaPort(cs);
      const ours = cs.slot > 1 || cs.llamaUrl === set.llamaUrl;
      out.chat = h === 'ok' ? { c: 'g', t: `聊天室用的本機 AI 執行中(連接埠 ${port}${cs.llamaModel ? ',' + cs.llamaModel : ''})` }
        : h === 'loading' ? { c: 'y', t: `聊天室用的本機 AI 載入中(連接埠 ${port})` }
        : ours && set.llamaAutoStart ? { c: 'y', t: `聊天室用的本機 AI 未執行(連接埠 ${port});翻譯聊天室時會自動啟動` }
        : { c: 'r', t: `聊天室用的本機 AI 未執行(連接埠 ${port})` };
    }
  }
  return { ok: true, ...out };
}
// 只啟動 / 關閉其中一個(設定頁每一列的按鈕)
async function llamaSlotStart(slot) {
  const set = await lcLoad();
  if (slot === 2) {
    if (!(lcLlamaOwn(set) && set.llamaStepUrl)) return { ok: false, error: '沒有另外選「斷句 / 校正用的模型」(跟翻譯相同時用的是翻譯那一個)' };
    return ensureLlama(stepLlama(set));
  }
  if (slot > 3 && !(set.llamaPlan && set.llamaPlan.slots.some(x => x.slot === slot))) return { ok: false, error: '目前的設定沒有用到這個模型' };
  return ensureLlama(slotSet(set, slot));
}
async function llamaSlotStop(slot) {
  const set = await lcLoad();
  const r = await nativeCmd({ cmd: 'llama_stop', port: llamaPort(set) + slot - 1, slot });
  delete llamaCheckCache[slot];
  if (r.ok && slot > 1) r.text = r.killed && r.killed.length ? '已關閉' : '已經結束或不是擴充功能啟動的';
  return r;
}

// 停止字幕後閒置 idleMin 分鐘,關閉由擴充功能啟動的本地 AI(啟動器只關閉自己記錄的行程)
async function scheduleLlamaIdle() {
  const set = await lcLoad();
  if (!set.llamaAutoStart || !(set.idleMin > 0)) return;
  chrome.alarms.create('llamaIdle', { delayInMinutes: Math.max(0.5, Number(set.idleMin)) });
}
chrome.alarms.onAlarm.addListener(async a => {
  if (a.name !== 'llamaIdle') return;
  await ready;
  for (const k in wokeAt) delete wokeAt[k];   // 關閉後下次用到要重新檢查
  const set = await lcLoad();
  if (state.status !== 'idle' && state.status !== 'error') {
    // 字幕進行中:只關閉字幕用不到、而且閒置夠久的(聊天室、輸入 / 選取翻譯另外選的模型)
    if (!set.llamaPlan) return;
    const keep = [1, 2, 3];
    let again = false;
    for (const x of set.llamaPlan.slots) {
      const S = llamaSlots[x.slot];
      if (x.auto) { keep.push(x.slot); continue; }
      if (x.slot < 4) continue;
      if (!S.used) S.used = Date.now();   // 背景重新喚醒過,不知道上次什麼時候用:再等一輪
      if (S.ready || Date.now() - S.used < set.idleMin * 60000 - 5000) { keep.push(x.slot); again = true; }
    }
    if (again) scheduleLlamaIdle();
    nativeCmd({ cmd: 'llama_stop_all', keep });
    return;
  }
  nativeCmd({ cmd: 'llama_stop_all' });   // 所有由擴充功能啟動的(沒有啟動過就不動作)
});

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

// ---------- 開始 / 停止 ----------
// 每次開始 / 停止都換一個編號:開始到一半(等字幕服務啟動、讀取 YouTube 字幕)就按了停止時,
// 後續步驟不再繼續,也不會把狀態改回「執行中」(否則停止後會跳出空白的字幕懸浮框)
let runSeq = 0;
async function start(tabId) {
  if (state.status !== 'idle' && state.status !== 'error') await stop();
  const my = ++runSeq;
  const tab = await chrome.tabs.get(tabId);
  if (!/^https?:/.test(tab.url || '')) throw new Error('此分頁無法擷取(僅支援一般網頁)');
  const set = await lcLoad();
  ctxLines = [];
  Object.assign(pv, { last: '', doneId: 0 }); pv.seq++;   // 新的工作階段,編號從 1 重新開始
  if (arch) { const a = arch; await archFlush(a).catch(() => {}); a.until = a.until || Date.now(); }   // 上一場還沒存的部分先存起來;之後的句子不屬於上一場
  await chrome.storage.session.set({ ['hist_' + tabId]: [], ['archQ_' + tabId]: null });
  await setState({ tabId, status: 'connecting', mode: 'audio', text: '連線字幕服務中…', startedAt: Date.now(), title: tab.title || '' });
  archBegin(tabId, tab.url, tab.title || '', set);
  detectChannel(tabId, tab.url || '');   // 頻道專用術語用(不等待)
  chrome.alarms.clear('llamaIdle');
  if (anyWanted(set)) ensureAllLlama(set);     // 不等待:字幕先開始,載入完成前依設定改用 Google 或稍候
  // YouTube 影片(非直播)有字幕:只翻譯字幕,不擷取音訊、不跑 Whisper
  if (set.ccMode && isYouTubeWatch(tab.url) && await tryCC(tab, set, my)) return;
  if (my !== runSeq) return;
  await setState({ mode: 'audio' });
  if (set.autoStart) {
    await setState({ text: '啟動字幕服務中…(首次約需 5~10 秒)' });
    const r = await ensureServer(set);
    if (!r.ok) broadcast({ type: 'notice', text: r.error });
  }
  if (my !== runSeq) return;   // 等服務啟動時已經按了停止
  // streamId 數秒內未使用就會失效,所以在服務啟動之後才取得
  // 分頁已經因為調音量被擷取時,直接共用那份擷取(同一個分頁不能擷取兩次)
  const shared = await offscreenHas(tabId);
  const streamId = shared ? null : await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] }).catch(() => {});
  await chrome.scripting.insertCSS({ target: { tabId }, files: ['content.css'] }).catch(() => {});
  await ensureOffscreen();
  // 辨識模型的種類與來源(models.json 線上模型清單 / 自訂模型,v1.22.0)一起送給字幕服務
  const modelInfo = await modelInfoOf(set.model).catch(() => null);
  const chanDicts = chanDictsFor(set);
  sentChanDicts = chanDicts.join('\n');
  chrome.runtime.sendMessage({ target: 'offscreen', type: 'start', tabId, streamId, settings: { ...set, modelInfo, chanDicts } });
}

// ---------- YouTube 字幕模式 ----------
const isYouTubeWatch = url => /^https:\/\/(www|m)\.youtube\.com\/watch/.test(url || '');

// 人工字幕優先,沒有才用自動字幕;語言設成「自動」時選第一個不是目標語言的字幕軌
function pickTrack(tracks, set) {
  const base = l => (l || '').toLowerCase().split('-')[0];
  const src = set.language === 'auto' ? null : set.language;
  const ok = t => src ? base(t.lang) === src : base(t.lang) !== base(set.targetLang);
  const manual = tracks.filter(t => t.kind !== 'asr' && ok(t));
  const asr = tracks.filter(t => t.kind === 'asr' && ok(t));
  return manual[0] || asr[0] || null;
}

async function tryCC(tab, set, my) {
  const tabId = tab.id;
  await chrome.scripting.executeScript({ target: { tabId }, files: ['yt-hook.js'], world: 'MAIN' }).catch(() => {});
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js', 'yt-cc.js'] }).catch(() => {});
  await chrome.scripting.insertCSS({ target: { tabId }, files: ['content.css'] }).catch(() => {});
  const info = await chrome.tabs.sendMessage(tabId, { type: 'ccProbe' }).catch(() => null);
  if (!info || !info.ok || info.isLive) return false;            // 直播或讀不到播放器 → 聽音訊
  const track = pickTrack(info.tracks || [], set);
  if (!track) return false;                                       // 沒有可用字幕 → 聽音訊
  const label = `${track.kind === 'asr' ? '自動字幕' : '人工字幕'}(${track.name || track.lang})`;
  await setState({ text: `讀取${label}中…` });
  const r = await chrome.tabs.sendMessage(tabId, { type: 'ccStart', videoId: info.videoId, lang: track.lang, kind: track.kind })
    .catch(e => ({ ok: false, error: e.message }));
  if (!r || !r.ok) {
    broadcast({ type: 'notice', text: `字幕讀取失敗,改用音訊辨識:${r && r.error || ''}` });
    return false;
  }
  if (my !== runSeq) { chrome.tabs.sendMessage(tabId, { type: 'ccStop' }).catch(() => {}); return true; }   // 讀取字幕時已經按了停止
  ccLang = (track.lang || '').toLowerCase().split('-')[0];
  await chrome.storage.session.set({ ['hist_' + tabId]: [] });
  await setState({ status: 'running', mode: 'cc', title: info.title || tab.title || '', startedAt: Date.now(),
                   text: `字幕模式:${label},共 ${r.count} 句(不使用音訊辨識)` });
  // 本機模型 / API 的簡轉繁需要字幕服務的 OpenCC;只啟動服務,不載入 Whisper
  if (set.autoStart && set.s2tPost && set.engine !== 'google' && set.targetLang === 'zh-TW') ensureServer(set).catch(() => {});
  return true;
}
let ccLang = '';
let ccNav = 0;   // 字幕模式中每換一次影片就加 1:前一部還沒翻完的那批不再繼續(v1.31.3)

// 字幕模式批次翻譯:每句帶入前幾句(影片順序)當上下文;結果也寫進歷史紀錄
async function ccTranslate(m, tabId) {
  await ready;
  // 頁面讀到字幕就馬上要求翻譯,這時 tryCC 可能還沒把狀態改成「執行中」:先等狀態更新(最多 10 秒),不要當成已停止(v1.31.3)
  for (let i = 0; i < 200 && state.tabId === tabId && state.status === 'connecting'; i++) await new Promise(r => setTimeout(r, 50));
  if (state.mode !== 'cc' || state.tabId !== tabId || state.status !== 'running') return { stop: true };
  // 翻到一半換影片或停止:剩下的不翻,也不寫進歷史(每部影片的編號都從 1 開始,會擋掉新影片的句子)
  const run = runSeq, nav = ccNav, gone = () => run !== runSeq || nav !== ccNav;
  const set = await lcLoad();
  const lang = ccLang || null;
  const saved = ctxLines;
  const results = [];
  try {
    for (const it of m.items) {
      if (gone()) return { stop: true };
      ctxLines = it.prev || [];
      let r = null, err = '';
      try { r = await translate(it.text, lang, set); } catch (e) { err = e.message; }
      if (gone()) return { stop: true };
      const tr = r && r.tr || '', fix = r && r.fix || '';
      if (r && r.warn) err = r.warn;
      results.push({ id: it.id, tr, fix, err });
      const entry = { id: it.id, t: Date.now(), start: it.start, end: it.end, text: it.text, lang, tr, fix, err, vt: true };
      await histUpdate(tabId, h => { if (!h.some(x => x.id === it.id)) h.push(entry); });
      chrome.runtime.sendMessage({ type: 'cc-entry', entry }).catch(() => {});
    }
  } finally { ctxLines = saved; }
  return { results };
}

async function stop(reason) {
  runSeq++;
  segFlush();   // 等待斷句中的片段馬上處理,不要留到下次
  if (arch) { const a = arch; setTimeout(() => archFlush(a).catch(() => {}), 3000); }   // 等最後幾句翻譯完再存(之後的更新仍會在 15 秒內補存)
  if (state.mode === 'cc' && state.tabId != null) chrome.tabs.sendMessage(state.tabId, { type: 'ccStop' }).catch(() => {});
  chrome.runtime.sendMessage({ target: 'offscreen', type: 'stop' }).catch(() => {});
  await new Promise(r => setTimeout(r, 150));
  await closeOffscreenIfIdle();   // 還有分頁在調音量時保留
  const tabId = state.tabId;
  await setState({ status: 'idle', text: reason || '已停止' });
  if (tabId != null) chrome.tabs.sendMessage(tabId, { type: 'partial', text: '' }).catch(() => {});
  scheduleLlamaIdle();
}

// ---------- 翻譯 ----------
const GT_LANG = { zh: 'zh-CN', yue: 'zh-TW', he: 'iw', jw: 'jv' };

function sameLang(src, target) {
  if (!src) return false;
  const t = target.toLowerCase().split('-')[0];
  if (src === 'yue') return t === 'zh';
  return src === t;
}

// Google 免費端點沒有正式額度,短時間太多請求會被暫時封鎖(HTTP 429)
// 所有 Google 請求(字幕、聊天室、備援)共用:每次至少間隔 GT_GAP 毫秒;被封鎖後冷卻 GT_COOL 毫秒,期間聊天室不送
// 實測(2026-12-06):連續約每秒 1.7 次、十幾次後就被封鎖,所以預設至少間隔 0.7 秒;
// 被封鎖過一次後 10 分鐘內放慢到 1.5 秒
const GT_GAP = 700, GT_GAP_SLOW = 1500, GT_COOL = 60000, GT_SLOW_MS = 10 * 60000;
let gtChain = Promise.resolve(), gtLast = 0, gtCoolUntil = 0, gtSlowUntil = 0;
const gtCooling = () => Math.max(0, Math.ceil((gtCoolUntil - Date.now()) / 1000));
function gtBlocked(why) {
  gtCoolUntil = Date.now() + GT_COOL;
  gtSlowUntil = Date.now() + GT_SLOW_MS;
  broadcast({ type: 'notice', text: 'Google 翻譯暫時限制請求,聊天室翻譯暫停 60 秒,之後 10 分鐘放慢翻譯速度' });
  return new Error(`Google 暫時限制請求(${why}),約 60 秒後恢復`);
}

async function googleTranslate(text, target, src, chat, info) {
  if (chat && gtCooling()) throw new Error(`Google 暫時限制請求,約 ${gtCooling()} 秒後恢復`);
  // 排隊取得發送時間
  const slot = gtChain.then(async () => {
    const wait = gtLast + (Date.now() < gtSlowUntil ? GT_GAP_SLOW : GT_GAP) - Date.now();
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    gtLast = Date.now();
  });
  gtChain = slot.catch(() => {});
  await slot;
  const sl = src ? (GT_LANG[src] || src) : 'auto';
  const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&dt=t'
    + '&sl=' + encodeURIComponent(sl) + '&tl=' + encodeURIComponent(target) + '&q=' + encodeURIComponent(text);
  // 10 秒沒回就放棄:聊天室一則一則處理,一個卡住後面全部要等(v1.31.1)
  const slow = e => { throw e.name === 'TimeoutError' ? new Error('Google 翻譯逾時(10 秒沒有回應)') : e; };
  const r = await fetch(url, { signal: AbortSignal.timeout(10000) }).catch(slow);
  if (r.status === 429 || r.status === 503) throw gtBlocked('HTTP ' + r.status);
  if (!r.ok) throw new Error('Google 翻譯 HTTP ' + r.status);
  // 被封鎖時有時回 200 + 驗證網頁(不是翻譯結果),同樣當作被限制
  const body = await r.text().catch(slow);
  let j;
  try { j = JSON.parse(body); } catch { throw gtBlocked('回傳驗證網頁'); }
  if (info && typeof j[2] === 'string') info.src = j[2];   // Google 偵測到的原文語言(翻譯頁面顯示用)
  return (j[0] || []).map(x => x[0]).join('').trim();
}

// ---------- 本機 llama-server ----------
// 字幕服務會在字典 / 術語表變更時推送:terms = 翻譯術語表 [{src,dst,note}],names = 已知專有名詞
let glossary = { terms: [], names: [] };
chrome.storage.session.get('lcGlossary').then(r => { if (r.lcGlossary) glossary = r.lcGlossary; });

// PLaMo 的語言代碼(Whisper 的 zh 已轉繁體,當成 zh-hant)
const PLAMO_LANG = { 'zh-TW': 'zh-hant', 'zh-CN': 'zh-hans', zh: 'zh-hant', yue: 'zh-hant', ja: 'ja', en: 'en', ko: 'ko' };
const HY_LANG = { ...Object.fromEntries(LC_LANGS.map(l => [l[0], l[2]])), 'zh-CN': '中文' };
const HYMT3 = /hy-?mt-?3/i;
// Hy-MT3 偶爾把指令也輸出:拿「這次實際送出的指令」逐行比對,相同的行就拿掉(繁簡視為相同);全部都是指令就當失敗
const HY3_FOLD = { 將: '将', 譯: '译', 為: '为', 參: '参', 輸: '输', 結: '结', 額: '额', 釋: '释', 後: '后', 灣: '湾', 體: '体', 語: '语', 韓: '韩' };
const hy3Key = s => gNorm(s).replace(/[\s\p{P}\p{S}]/gu, '').replace(/./gu, c => HY3_FOLD[c] || c);
function hymtClean(tr, asks) {
  const heads = asks.map(hy3Key).filter(k => k.length >= 4);
  const lines = String(tr || '').replace(/<\|[^|<>]*\|>/g, '').split('\n')
    .map(l => l.trim().replace(/^(?:译文|譯文|翻译|翻譯|translation) ?[:：]/i, '').trim())
    .filter(l => {
      const k = hy3Key(l);
      // 最後一行是翻譯指令:開頭相同就算;標題與術語行要整行相同(譯文可能剛好以術語開頭)
      return l && !heads.some((h, i) => k === h || (i === heads.length - 1 && k.length >= 10 && h.startsWith(k.slice(0, 10))));
    });
  if (!lines.length) throw new Error('Hy-MT3 只回了指令,沒有譯文');
  return lines.join('\n');
}
const EN_LANG = { ...Object.fromEntries(LC_LANGS.map(l => [l[0], l[3]])), 'zh-CN': 'Chinese' };
const SAKURA_SYS = '你是一个视觉小说翻译模型，可以通顺地使用给定的术语表以指定的风格将日文翻译成简体中文，并联系上下文正确使用人称代词，注意不要混淆使役态和被动态的主语和宾语，不要擅自添加原文中没有的特殊符号，也不要擅自增加或减少换行。';

// 長詞先比對,短詞若只是長詞的一部分就不重複帶入
// 內建直播用語 + 遊戲詞表,長的在前(歌枠 命中就不再算 枠)
const BUILTIN_BY_LEN = [...LC_BUILTIN_TERMS, ...LC_GAME_TERMS.map(([s, d]) => [s, d, ''])].sort((a, b) => b[0].length - a[0].length);

// ---------- 術語比對(v1.25.0,參考 VocaLume 4.7.2):大小寫、全形半形、半形片假名視為相同;網址不比對 ----------
const gNorm = s => String(s || '').normalize('NFKC').toLowerCase();
const URL_RE = /https?:\/\/\S+|www\.\S+/gi;
const noUrl = s => String(s || '').replace(URL_RE, ' ');
// 只換掉「寬度不同」的字(半形片假名 → 全形、全形英數 → 半形),送 Google 前用,其他字不動
const normWidth = s => String(s || '').replace(/[\uFF61-\uFF9F]+/g, m => m.normalize('NFKC'))
  .replace(/[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));

// ---------- 頻道專用術語(v1.25.0):術語表裡 [頻道 名稱|@handle] 之後的術語只用在那個頻道,並優先於一般術語 ----------
let curChan = { tabId: 0, site: '', names: [], ids: [], keys: [], title: '', cat: '', game: '' };   // keys = names + ids(快取鍵、舊格式比對用)
const chanId = s => gNorm(s).replace(/^@/, '');
// v1.25.1:平台 + 頻道名稱 + @handle / 頻道 ID 分開記
//   YouTube:頁面的頻道名稱、@handle(網址或頻道連結)、頻道 ID(UC…);Twitch / TwitCasting:網址裡的帳號;其他:網域
// v1.26.0:另外讀直播標題與平台的遊戲分類(Twitch 分類、YouTube 影片下方的遊戲卡片),判斷目前的遊戲
function urlChan(url) {
  let site = '', ids = [], names = [];
  try {
    const u = new URL(url), p = u.pathname.split('/').filter(Boolean);
    if (/(^|\.)youtube\.com$/.test(u.hostname)) { site = 'youtube'; if (p[0] && p[0].startsWith('@')) ids.push(p[0]); if (p[0] === 'channel' && p[1]) ids.push(p[1]); }
    else if (/(^|\.)twitch\.tv$/.test(u.hostname)) { site = 'twitch'; if (p[0] && p[0] !== 'videos') ids.push(p[0]); }
    else if (/(^|\.)twitcasting\.tv$/.test(u.hostname)) { site = 'twitcasting'; if (p[0]) ids.push(p[0]); }
    else { site = 'other'; names.push(u.hostname.replace(/^www\./, '')); }
  } catch {}
  return { site, ids, names };
}
// 讀頁面:頻道名稱、@handle / 頻道 ID、遊戲分類、標題(頁面還沒載入完成時回傳空的)
function pageChan() {
  const q = s => document.querySelector(s), tx = e => (e && e.textContent || '').trim();
  const a = q('ytd-watch-metadata ytd-channel-name a') || q('#owner #channel-name a') || q('ytd-video-owner-renderer #channel-name a');
  const href = (a && a.getAttribute('href')) || '';
  const h = href.match(/\/(@[^/?#]+)/), c = href.match(/\/channel\/(UC[\w-]+)/);
  const cid = q('meta[itemprop="channelId"]')?.getAttribute('content') || (c && c[1]) || '';
  // 遊戲分類:Twitch 直播 / 回放的分類連結;YouTube 說明欄的遊戲卡片
  const cat = tx(q('a[data-a-target="stream-game-link"]')) || tx(q('[data-a-target="video-info-game-boxart-link"] p'))
    || tx(q('ytd-rich-metadata-renderer #title')) || tx(q('ytd-game-details-renderer #title'))
    || tx(q('yt-video-attribute-view-model .yt-video-attribute-view-model__title')) || tx(q('yt-video-attribute-view-model h1')) || '';
  const tw = q('h1.tw-title');
  const ytTitle = tx(q('ytd-watch-metadata h1')) || tx(q('#title h1'));
  return { names: [tx(a), tx(tw)].filter(Boolean), ids: [h && decodeURIComponent(h[1]), cid].filter(Boolean), cat,
           title: ytTitle || tx(q('[data-a-target="stream-title"]')) || tx(q('#movietitle')) || document.title };
}
async function readChan(tabId, url, tries = 6) {
  const u = urlChan(url);
  const out = { site: u.site, names: u.names, ids: u.ids, cat: '', title: '' };
  for (let i = 0; i < tries; i++) {
    const r = await chrome.scripting.executeScript({ target: { tabId }, func: pageChan }).catch(() => null);
    const got = r && r[0] && r[0].result;
    if (got) {
      out.title = got.title || out.title; out.cat = got.cat || out.cat;
      out.names = [...out.names, ...got.names]; out.ids = [...out.ids, ...got.ids];
      // YouTube 要等頻道名稱出現;其他平台讀到一次就好(遊戲分類可能比較晚出現,再試一兩次)
      if ((u.site !== 'youtube' || got.names.length || got.ids.length) && (got.cat || i >= 2)) break;
    }
    if (i + 1 < tries) await new Promise(res => setTimeout(res, 2500));
  }
  out.names = [...new Set(out.names.filter(Boolean))]; out.ids = [...new Set(out.ids.filter(Boolean))];
  return out;
}
async function detectChannel(tabId, url) {
  const u = urlChan(url);
  const set = (n, i, extra = {}) => {
    curChan = { ...curChan, ...extra, tabId, site: u.site, names: [...new Set(n.filter(Boolean).map(gNorm))], ids: [...new Set(i.filter(Boolean).map(chanId))] };
    curChan.keys = [...curChan.names, ...curChan.ids];
    curChan.game = curGameName();
  };
  set(u.names, u.ids, { title: '', cat: '' });
  pushChanDicts();
  const c = await readChan(tabId, url);
  if (curChan.tabId === tabId) { set(c.names, c.ids, { title: c.title, cat: c.cat }); pushChanDicts(); }
}
// 綁定頻道的字典(v1.26.1):設定頁選的是通用字典;其他字典可以綁定頻道,開到那個頻道時疊加在通用字典上(頻道字典優先)
function chanDictsFor(set, c = curChan) {
  const out = [];
  for (const [name, chs] of Object.entries(set.dictChans || {})) {
    if (!name || name === set.dict || !Array.isArray(chs)) continue;
    if (chs.some(ch => ch && (ch.site || ch.name || ch.id) && chanHit(ch, c))) out.push(name);
  }
  return out.sort();
}
let sentChanDicts = '';
async function pushChanDicts() {
  if (!(state.status === 'running' || state.status === 'connecting') || state.mode === 'cc') return;
  const names = chanDictsFor(await lcLoad());
  if (names.join('\n') === sentChanDicts) return;
  sentChanDicts = names.join('\n');
  chrome.runtime.sendMessage({ target: 'offscreen', type: 'chanDicts', names }).catch(() => {});
}
chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && (c.dictChans || c.dict)) pushChanDicts(); });

// 目前的遊戲(v1.26.0):先看平台的遊戲分類,再看標題;名稱或關鍵字比對到最長的優先(與 FWhisperGUI 相同)
function gameFind(games, text) {
  const t = gNorm(text);
  let best = null, bl = 0;
  if (!t) return null;
  for (const g of games || []) for (const w of [g.name, ...(g.kws || [])]) {
    const x = gNorm(w);
    if (x.length >= 2 && t.includes(x) && x.length > bl) { best = g; bl = x.length; }
  }
  return best;
}
function curGame() {
  const games = glossary.games || [];
  return gameFind(games, curChan.cat) || gameFind(games, curChan.title) || gameFind(games, state.title || '');
}
const curGameName = () => (curGame() || {}).name || '';
// 術語的頻道條件:{site, name, id}(v1.25.1);平台不同就不用;有填 ID 就比 ID,有填名稱就比名稱(部分符合即可);
// 都沒填 = 這個平台的所有頻道。舊格式(名稱陣列)比對名稱與 ID
function chanHit(ch, c = curChan) {
  const keys = c.keys || [...(c.names || []), ...(c.ids || [])];
  if (Array.isArray(ch)) return ch.some(n => { const x = chanId(n); return x.length >= 2 && keys.some(y => y === x || (x.length >= 3 && y.includes(x))); });
  if (!ch) return false;
  if (ch.site && ch.site !== c.site) return false;
  const id = chanId(ch.id || ''), nm = gNorm(ch.name || '');
  if (!id && !nm) return !!ch.site;
  if (id && (c.ids || []).includes(id)) return true;
  return nm.length >= 2 && (c.names || []).some(y => y === nm || y.includes(nm) || (y.length >= 3 && nm.includes(y)));
}
// 目前要用的使用者術語(v1.26.0):遊戲名詞 > 這個頻道的專用術語 > 一般術語(同原文時前面的優先),其他頻道的不用
let termsMemo = { g: null, k: '', list: [] };
function activeTerms() {
  const game = curGame();
  const k = curChan.site + ':' + curChan.keys.join('|') + '#' + (game ? game.name : '');
  if (termsMemo.g === glossary && termsMemo.k === k) return termsMemo.list;
  const mine = [], all = [];
  for (const t of glossary.terms || []) {
    if (!t.ch || (Array.isArray(t.ch) && !t.ch.length)) all.push(t);
    else if (chanHit(t.ch)) mine.push(t);
  }
  const list = [], seen = new Set();
  for (const t of [...(game ? game.terms.map(x => ({ ...x, game: game.name })) : []), ...mine, ...all]) {
    const n = gNorm(t.src);
    if (!n || seen.has(n)) continue;
    seen.add(n); list.push(t);
  }
  termsMemo = { g: glossary, k, list };
  return list;
}

function hitTerms(text, set, lang) {
  // 只帶入這一句實際出現的術語,提示詞才不會越來越長;使用者術語優先,內建直播用語補在後面
  const nt = gNorm(noUrl(text));
  const out = set.useGlossary ? (set.__terms || activeTerms()).filter(t => t.src && nt.includes(gNorm(t.src))) : [];
  if (set.builtinGlossary && (lang === 'ja' || (!lang && set.language === 'ja')) && set.targetLang === 'zh-TW') {
    for (const [src, dst, note] of BUILTIN_BY_LEN) {
      // 較長的詞已命中時略過其中的短詞(例:歌枠 命中就不再加 枠)
      if (nt.includes(gNorm(src)) && !out.some(t => t.src === src || t.src.includes(src))) out.push({ src, dst, note });
    }
  }
  return out.slice(0, 20);
}

// ---------- 送 Google 前鎖定用語 ----------
// Google 會把直播用語照字面翻(赤スパ → 紅溫泉、推し → 猜測、エペ → 重劍):
// 先把已知用語換成 [LCT0] 這類代號,翻完再換回指定譯法;代號被弄壞時改翻原文,不會掉字
const KATA = /[\p{Script=Katakana}ー]/u;
// 這些前綴的 配信 是「發送 / 發行」不是直播
const HAISHIN_NOT_LIVE = /(?:メール|メルマガ|ニュース|データ|情報|電力|ガス|動画|音楽|映像|番組|楽曲|コンテンツ|新曲|アップデート)配信/u;

function lockTerms(text, set, lang) {
  text = normWidth(text);   // 半形片假名、全形英數先換成一般寫法,術語才比對得到
  const ja = lang === 'ja' || (!lang && /[\u3040-\u30ff]/.test(text));
  const cand = [];
  // 使用者術語表、已知專有名詞(保留原文)優先,內建用語只用在 日文 → 繁中
  if (set.useGlossary) {
    for (const t of set.__terms || activeTerms()) if (t.src && t.dst) cand.push([normWidth(t.src), t.dst, 2]);
    if (!set.__terms) for (const n of glossary.names) if (n && n.length >= 2) cand.push([n, n, 2]);
  }
  if (set.builtinGlossary && ja && set.targetLang === 'zh-TW') {
    for (const [src, dst] of BUILTIN_BY_LEN) if (!LC_LOCK_SKIP.has(src)) cand.push([src, dst, 1]);
  }
  // 「私の推し」整段鎖定,單鎖 推し 會變成「我的我推」
  if (set.builtinGlossary && ja && set.targetLang === 'zh-TW') {
    for (const m of text.matchAll(/(?:私|僕|俺|わたし|あたし|ぼく|うち)の推し(?![てたまなつ])/gu)) cand.push([m[0], '我推', 3]);
  }
  // 長的優先,同長度時使用者的優先
  cand.sort((a, b) => b[0].length - a[0].length || b[2] - a[2]);
  const spans = [];
  // 英文不分大小寫(小寫後長度不變時才用);網址裡的字不鎖定
  const lt = text.toLowerCase().length === text.length ? text.toLowerCase() : text;
  const urls = [...text.matchAll(URL_RE)].map(m => ({ start: m.index, end: m.index + m[0].length }));
  for (const [src0, dst] of cand) {
    const src = lt === text ? src0 : src0.toLowerCase();
    for (let at = lt.indexOf(src); at >= 0; at = lt.indexOf(src, at + 1)) {
      const end = at + src.length;
      if (spans.some(s => at < s.end && end > s.start) || urls.some(s => at < s.end && end > s.start)) continue;
      // 片假名詞不能切在別的片假名字中間(エペ 不能命中 ヘッショ…之類較長的字)
      if (KATA.test(src[0]) && KATA.test(text[at - 1] || '')) continue;
      if (KATA.test(src[src.length - 1]) && KATA.test(text[end] || '')) continue;
      if (src === '配信' && HAISHIN_NOT_LIVE.test(text.slice(Math.max(0, at - 6), end))) continue;
      if (src === '推し' && /[てたまなつ]/.test(text[end] || '')) continue;   // 推して、推した 是動詞
      spans.push({ start: at, end, dst });
    }
  }
  if (!spans.length) return null;
  spans.sort((a, b) => a.start - b.start);
  let out = '', cur = 0;
  spans.forEach((s, i) => { out += text.slice(cur, s.start) + `[LCT${i}]`; cur = s.end; });
  out += text.slice(cur);
  const restore = tr => {
    const seen = new Set();
    let r = String(tr || '').replace(/[\[［]\s*[LＬ][CＣ][TＴ]\s*([0-9０-９]+)\s*[\]］]/giu, (all, d) => {
      const i = Number(d.normalize('NFKC'));
      if (!spans[i] || seen.has(i)) return all;
      seen.add(i);
      return spans[i].dst;
    });
    if (seen.size !== spans.length || /[\[［]\s*[LＬ][CＣ][TＴ]/iu.test(r)) return null;   // 代號掉了或重複
    // 只有中文 / 日文譯文才整理空白與重複字(英文等要保留字與字之間的空白)
    if (!/^(zh|ja)/.test(set.targetLang)) return r;
    for (const { dst } of spans) {
      const d = dst.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // 代號換回後多出的空白:只拿掉「中文字 ↔ 中文字」之間的,英文譯名(Apex、紅色 SC)前後的空白保留
      const cjk = '[\\u3400-\\u9fff\\u3000-\\u303f\\uff00-\\uffef]';
      if (new RegExp('^' + cjk, 'u').test(dst)) r = r.replace(new RegExp(`(?<=${cjk})[^\\S\\n]+(?=${d})`, 'gu'), '');
      if (new RegExp(cjk + '$', 'u').test(dst)) r = r.replace(new RegExp(`(?<=${d})[^\\S\\n]+(?=${cjk})`, 'gu'), '');
      // Google 常把代號放到句首:「赤スパありがとう」→「紅色 SC 謝謝」,改回「謝謝紅色 SC」
      if (/ありがと|感謝/.test(text)) r = r.replace(new RegExp(`(^|[,，。!！?？\\s])(${d})\\s*(謝謝|感謝)(你|您)?`, 'u'),
        (all, pre, t, thx) => pre + thx + (/^[A-Za-z0-9]/.test(t) ? ' ' : '') + t);
      // Google 在代號後重複最後兩個字(同時觀看人數人數);只處理 4 字以上的譯名,避免誤刪「直播播放」這類正常文字
      if (dst.length >= 4 && /^[\u3400-\u9fff]{2}$/.test(dst.slice(-2))) r = r.split(dst + dst.slice(-2)).join(dst);
    }
    return r;
  };
  return { text: out, restore, n: spans.length };
}

async function googleLocked(text, set, lang) {
  const lk = set.lockTerms !== false ? lockTerms(text, set, lang) : null;
  if (lk) {
    const r = lk.restore(await googleTranslate(lk.text, set.targetLang, lang, set.__chat, set.__info));
    if (r != null) return r;
  }
  return googleTranslate(text, set.targetLang, lang, set.__chat, set.__info);
}

// 依預設組出 messages 與推論參數(格式依各模型官方說明)
// 前文:短回答(「大丈夫」「まだ」這類)容易被上一句帶偏、把上一句也翻進來(v1.25.0,參考 VocaLume 4.7.1):
//   6 個字以內不帶前文,15 個字以內只帶 1 句
function ctxFor(text, set) {
  let n = Math.max(0, set.llamaContext | 0);
  const len = String(text || '').replace(/[\s\p{P}\p{S}]/gu, '').length;
  if (len <= 6) n = 0; else if (len <= 15) n = Math.min(n, 1);
  return n ? ctxLines.slice(-n) : [];   // slice(-0) 會取全部,0 句要明確給空陣列
}
// 譯文開頭或結尾整句重複了前一兩句的譯文 → 拿掉(模型把前文也翻進來)
function dropPrevEcho(tr) {
  let t = String(tr || '');
  for (const p of ctxLines.slice(-2).reverse()) {
    const q = String(p.tr || '').trim();
    if (q.length < 4 || t.length <= q.length + 1) continue;
    if (t.startsWith(q)) t = t.slice(q.length).replace(/^[\s,，、。.!！?？]+/, '');
    else if (t.endsWith(q)) t = t.slice(0, -q.length).replace(/[\s,，、]+$/, '');
  }
  return t.trim() || tr;
}

function buildPrompt(text, lang, set) {
  const prev = ctxFor(text, set);
  const terms = hitTerms(text, set, lang);
  const tl = set.targetLang;

  if (set.llamaPreset === 'plamo') {
    // PLaMo 3 Translate:不用提示詞,選項放 chat_template_kwargs;前文以 user(原文)/ assistant(譯文)交替傳入
    const msgs = [];
    for (const p of prev) if (p.src && p.tr) msgs.push({ role: 'user', content: p.src }, { role: 'assistant', content: p.tr });
    msgs.push({ role: 'user', content: text });
    const kwargs = { target_lang: PLAMO_LANG[tl] || tl };
    const sl = set.__sl || lang;   // 輸入 / 選取翻譯指定了繁體或簡體時用指定的
    if (sl && PLAMO_LANG[sl]) kwargs.source_lang = PLAMO_LANG[sl];
    if (terms.length) kwargs.glossary = terms.map(t => ({ source: t.src, target: t.dst }));
    if (tl === 'ja') kwargs.form = 'plain';
    return { messages: msgs, kwargs, stop: ['<|plamo:tag|>', '<|plamo:bos|>'],
             params: { temperature: 0, presence_penalty: 0, frequency_penalty: 0 } };
  }

  if (set.llamaPreset === 'hymt' && HYMT3.test(set.llamaModel || '')) {
    // Hy-MT3(v1.25.0,依騰訊官方格式;不帶前文等做法參考 VocaLume 4.7.2):不帶前文(小模型會把上一句也翻進來)、
    // 術語最多 8 個、官方翻譯指令後面加上直播字幕的說明;輸出再過濾回吐的指令
    const zh = tl.startsWith('zh') || lang === 'zh' || lang === 'yue';
    const u = [];
    const ts = terms.slice(0, 8);
    if (ts.length) u.push(zh ? '参考下面的翻译：' : 'Reference the following translations:',
      ...ts.map(t => zh ? `${t.src} 翻译成 ${t.dst}` : `${t.src} translates to ${t.dst}`), '');
    const tgt = tl === 'zh-TW' ? '台湾繁体中文' : (HY_LANG[tl] || tl);
    if (set.__qt) u.push(zh ? `将以下文本翻译为${tgt}，注意只需要输出翻译后的结果，不要额外解释：`
                            : `Translate the following segment into ${EN_LANG[tl] || tl}, without additional explanation:`);
    else
    u.push(zh ? `将以下文本翻译为${tgt}，注意只需要输出翻译后的结果，不要额外解释。这是直播字幕，句子可能只说到一半，照原样翻译即可，别漏掉否定词和数字：`
              : `Translate the following segment into ${EN_LANG[tl] || tl}, without additional explanation. It is a live caption and may stop mid-sentence; translate it as it is, and do not drop negations or numbers:`);
    const asks = u.slice();   // 指令與術語行(不含原文),過濾回吐用
    u.push('', text);
    return { messages: [{ role: 'user', content: u.join('\n') }], hymt3: asks,
             params: { temperature: 0.7, top_p: 0.6, top_k: 20, repeat_penalty: 1.05, presence_penalty: 0 } };
  }

  if (set.llamaPreset === 'hymt') {
    // HY-MT:沒有 system prompt;術語干預 + 上下文翻譯 + 翻譯指令
    let u = '';
    if (terms.length) u += '参考下面的翻译：\n' + terms.map(t => `${t.src} 翻译成 ${t.dst}`).join('\n') + '\n\n';
    const zh = tl.startsWith('zh') || lang === 'zh' || lang === 'yue';
    if (prev.length) {
      u += prev.map(p => p.src).join('\n') + '\n'
        + (zh ? `参考上面的信息，把下面的文本翻译成${HY_LANG[tl] || tl}，注意不需要翻译上文，也不要额外解释：\n`
              : `Using the information above as context, translate the following segment into ${EN_LANG[tl] || tl}. Do not translate the context and do not add explanations.\n\n`);
    } else {
      u += zh ? `将以下文本翻译为${HY_LANG[tl] || tl}，注意只需要输出翻译后的结果，不要额外解释：\n`
              : `Translate the following segment into ${EN_LANG[tl] || tl}, without additional explanation.\n\n`;
    }
    u += text;
    return { messages: [{ role: 'user', content: u }], params: { temperature: 0.7, top_p: 0.6, top_k: 20, repeat_penalty: 1.05, presence_penalty: 0 } };
  }

  if (set.llamaPreset === 'sakura') {
    // Sakura-GalTransl:官方 system prompt;歷史翻譯 + 術語表(src->dst #備註)+ 指令
    let u = '';
    if (prev.length) u += '历史翻译：' + prev.map(p => p.tr).join('\n') + '\n';
    u += '参考以下术语表（可为空，格式为src->dst #备注）：\n'
      + terms.map(t => `${t.src}->${t.dst}` + (t.note ? ` #${t.note}` : '')).join('\n') + '\n';
    u += '根据以上术语表的对应关系和备注，结合历史剧情和上下文，将下面的文本从日文翻译成简体中文：\n' + text;
    return { messages: [{ role: 'system', content: SAKURA_SYS }, { role: 'user', content: u }],
             params: { temperature: 0.3, top_p: 0.8 } };
  }

  if (set.llamaPreset === 'correct') {
    // 校正+翻譯:通用模型修正語音辨識錯字,同時翻譯;輸出 JSON
    const names = set.useGlossary ? [...new Set([...glossary.names, ...activeTerms().map(t => t.src)])].slice(0, 80) : [];
    const sys = '你是直播即時字幕的校對兼翻譯員。輸入是語音辨識(Whisper)的結果,可能有同音字、錯誤漢字、人名寫錯、斷句不完整等錯誤。\n'
      + '1. fix:只修正明顯的辨識錯誤(依上下文與已知專有名詞判斷),保持原語言與原意,不要潤飾、不要增刪內容;沒把握就保持原樣。\n'
      + `2. tr:把修正後的句子翻譯成自然口語的${HY_LANG[tl] === '繁体中文' ? '台灣繁體中文' : (EN_LANG[tl] || tl)}。` + (set.llamaPrompt ? '\n翻譯風格補充:' + set.llamaPrompt : '') + '\n'
      + '只輸出 JSON:{"fix":"…","tr":"…"}';
    let u = '';
    if (names.length) u += '【已知專有名詞】' + names.join('、') + '\n';
    if (terms.length) u += '【譯名對照】' + terms.map(t => `${t.src}=${t.dst}`).join('、') + '\n';
    if (prev.length) u += '【前文】\n' + prev.map(p => `${p.src} → ${p.tr}`).join('\n') + '\n';
    u += '【辨識結果】' + text;
    return {
      messages: [{ role: 'system', content: sys }, { role: 'user', content: u }],
      params: { temperature: 0.2 },
      json: true
    };
  }

  // 通用模型(原本的方式)+ 術語
  let u = '';
  if (terms.length) u += '【譯名對照,請照用】\n' + terms.map(t => `${t.src} → ${t.dst}`).join('\n') + '\n\n';
  if (prev.length) u += '【前文(僅供參考,不要翻譯)】\n' + prev.map(p => `${p.src}\n→ ${p.tr}`).join('\n') + '\n\n';
  u += '【請翻譯這一句】\n' + text;
  return { messages: [{ role: 'system', content: set.llamaPrompt + `\n目標語言:${tl}` }, { role: 'user', content: u }],
           params: { temperature: 0.3 } };
}

async function llamaCall(p, set) {
  const S = llamaSlots[slotOf(set)];
  S.used = Date.now();
  if (S.launching && S.ready) {
    // 斷句 / 校正用的還沒就緒:直接失敗(改用規則斷句、不校正),不擋住字幕
    if (set.__step && S !== llamaSlots[1]) throw new Error('斷句 / 校正用的本地 AI 載入中');
    // 擴充功能剛啟動的本地 AI 還沒就緒:可改用 Google 時直接失敗交給後援,否則等它就緒
    if (set.llamaFallback) throw new Error('本地 AI 啟動中');
    await S.ready;
  }
  const base = set.llamaUrl.replace(/\/+$/, '');
  const body = { messages: p.messages, max_tokens: p.maxTokens || 300, stream: false, ...p.params,
                 chat_template_kwargs: p.kwargs || { enable_thinking: false } };
  if (p.stop) body.stop = p.stop;
  if (p.json) body.response_format = { type: 'json_object', schema: p.schema || {
    type: 'object', properties: { fix: { type: 'string' }, tr: { type: 'string' } }, required: ['fix', 'tr'] } };
  if (set.llamaModel) body.model = set.llamaModel;
  const ctl = new AbortController();
  // 字幕要即時,15 秒沒回就放棄;聊天室不趕時間,且常排在字幕後面,放寬到 30 秒
  // 名詞搜尋一次處理很長的內容,由呼叫端指定 p.timeout
  const sec = p.timeout || (set.__chat ? 30 : 15);
  const to = setTimeout(() => ctl.abort(), sec * 1000);
  try {
    let r;
    try {
      r = await fetch(base + '/v1/chat/completions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: ctl.signal
      });
    } catch (e) {
      if (e.name === 'AbortError') throw new Error(`逾時(${sec} 秒沒有回應)`);
      throw new Error('無法連線本機 AI(' + base + ')');
    }
    if (!r.ok) throw new Error('本機 AI HTTP ' + r.status + ' ' + (await r.text()).slice(0, 120));
    const j = await r.json();
    return (j.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  } finally { clearTimeout(to); }
}

const cleanTr = s => s.replace(/^【?譯文】?[:：]?\s*/, '').replace(/^["「『]|["」』]$/g, '').trim();

// 簡轉繁:交給字幕服務的 OpenCC(s2twp)
// 共用一條連線(v1.31.2;以前每一句都重新連線,服務每次還要列出字典與模型);20 秒沒用就斷線,不影響服務閒置關閉
// 連不上時 30 秒內不再試(字幕服務沒開時,每一句都要等連線失敗),服務就緒後馬上恢復
const conv = { ws: null, url: '', open: null, seq: 0, wait: new Map(), idle: null, down: 0 };
function convConnect(url) {
  if (conv.ws && conv.url === url && conv.ws.readyState <= 1) return conv.open;
  if (conv.ws) { try { conv.ws.close(); } catch {} }
  let ws;
  try { ws = new WebSocket(url); } catch { return Promise.resolve(false); }
  Object.assign(conv, { ws, url });
  const mine = new Map();
  conv.wait = mine;
  ws.onmessage = e => {
    let m; try { m = JSON.parse(e.data); } catch { return; }
    const f = mine.get(m.req);
    if (f) { mine.delete(m.req); f(m); }
  };
  return conv.open = new Promise(res => {
    const to = setTimeout(() => { res(false); try { ws.close(); } catch {} }, 2000);
    ws.onopen = () => { clearTimeout(to); res(true); };
    ws.onclose = () => { clearTimeout(to); res(false); if (conv.ws === ws) conv.ws = null; for (const f of mine.values()) f(null); mine.clear(); };
  });
}
async function toTrad(text, set) {
  if (Date.now() < conv.down) return text;
  if (!await convConnect(set.serverUrl)) { conv.down = Date.now() + 30000; return text; }
  const ws = conv.ws, wait = conv.wait, req = ++conv.seq;
  if (!ws || ws.readyState !== 1) return text;
  clearTimeout(conv.idle); conv.idle = setTimeout(() => { try { ws.close(); } catch {} }, 20000);
  const r = await new Promise(res => {
    const to = setTimeout(() => { wait.delete(req); res(null); }, 2000);
    wait.set(req, m => { clearTimeout(to); res(m); });
    ws.send(JSON.stringify({ type: 'convert', text, lang: 'zh', req }));
  });
  return r && r.text ? r.text : text;
}

function parseLLM(out, p, text) {
  if (p.json) {
    let o = null;
    try { o = JSON.parse(out); } catch { const m = out.match(/\{[\s\S]*\}/); if (m) try { o = JSON.parse(m[0]); } catch {} }
    if (!o || typeof o.tr !== 'string') throw new Error('校正模式回傳格式錯誤');
    const fix = (o.fix || '').trim();
    return { tr: cleanTr(o.tr), fix: fix && fix !== text ? fix : '' };
  }
  // 輸入 / 選取翻譯:原文本來就有的引號要留著,只拿掉模型自己包上的
  const tr = p.qt ? qtClean(out, text) : cleanTr(out);
  if (!tr) throw new Error('模型回傳空白');
  return { tr };
}

async function llamaTranslate(text, lang, set) {
  if (set.llamaPreset === 'sakura' && lang && lang !== 'ja') throw new Error('Sakura 只支援日文原文');
  if (set.llamaPreset === 'sakura' && set.__qt && (lang !== 'ja' || !set.targetLang.startsWith('zh'))) throw new Error('Sakura 只能日文翻中文');
  const p = buildPrompt(text, lang, set);
  if (set.__qt) qtParams(p, text);
  const r = parseLLM(await llamaCall(p, set), p, text);
  if (p.hymt3 && r.tr) r.tr = hymtClean(r.tr, p.hymt3);
  // Sakura 一律輸出簡體,不論後處理開關都要轉
  if (set.llamaPreset === 'sakura' && set.targetLang === 'zh-TW' && !set.s2tPost) r.tr = await toTrad(r.tr, set);
  return r;
}

// ---------- 雲端 AI API ----------
async function fetchJSON(url, opt, timeout = 15000) {
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(url, { ...opt, signal: ctl.signal });
    const txt = await r.text();
    let j = null; try { j = JSON.parse(txt); } catch {}
    if (!r.ok) {
      const msg = j?.error?.message || j?.message || j?.[0]?.error?.message || txt.slice(0, 160);
      const e = new Error(`HTTP ${r.status}:${msg}`); e.status = r.status; e.body = msg; throw e;
    }
    return j;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('逾時(15 秒)');
    throw e;
  } finally { clearTimeout(to); }
}

// OpenAI 相容:不同服務 / 新舊模型支援的參數不同,遇到 400 就拿掉不支援的參數重試
async function openaiCall(p, set) {
  if (!set.apiKeyOpenai && !/127\.0\.0\.1|localhost/.test(set.apiBase)) throw new Error('尚未填寫 API Key');
  if (!set.apiModelOpenai) throw new Error('尚未選擇模型');
  const body = { model: set.apiModelOpenai, messages: p.messages, temperature: p.params.temperature, max_tokens: p.maxTokens || 300 };
  if (p.json) body.response_format = { type: 'json_object' };
  const url = set.apiBase.replace(/\/+$/, '') + '/chat/completions';
  const headers = { 'Content-Type': 'application/json' };
  if (set.apiKeyOpenai) headers.Authorization = 'Bearer ' + set.apiKeyOpenai;
  for (let i = 0; i < 3; i++) {
    try {
      const j = await fetchJSON(url, { method: 'POST', headers, body: JSON.stringify(body) }, (p.timeout || 15) * 1000);
      return (j.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    } catch (e) {
      const b = (e.body || '').toLowerCase();
      if (e.status !== 400) throw e;
      if (b.includes('max_tokens') && 'max_tokens' in body) { delete body.max_tokens; body.max_completion_tokens = Math.max(600, p.maxTokens || 0); continue; }
      if (b.includes('temperature') && 'temperature' in body) { delete body.temperature; continue; }
      if (b.includes('response_format') && body.response_format) { delete body.response_format; continue; }
      throw e;
    }
  }
  throw new Error('API 參數不相容');
}

async function claudeCall(p, set) {
  if (!set.apiKeyClaude) throw new Error('尚未填寫 Claude API Key');
  const sys = p.messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
  const body = {
    model: set.apiModelClaude || 'claude-haiku-5-5', max_tokens: p.maxTokens || 400, temperature: p.params.temperature,
    messages: p.messages.filter(m => m.role !== 'system')
  };
  if (sys) body.system = sys;
  const j = await fetchJSON('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', 'x-api-key': set.apiKeyClaude, 'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true'   // 擴充功能直接呼叫 API 必須帶這個標頭
    },
    body: JSON.stringify(body)
  }, (p.timeout || 15) * 1000);
  return (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('').trim();
}

// 訊息內容 → Gemini parts(聽音重新辨識的聲音以 inlineData 傳送)
const geminiParts = c => typeof c === 'string' ? [{ text: c }]
  : c.map(x => x.type === 'input_audio' ? { inlineData: { mimeType: 'audio/' + (x.input_audio.format || 'wav'), data: x.input_audio.data } } : { text: x.text || '' });

async function geminiCall(p, set) {
  if (!set.apiKeyGemini) throw new Error('尚未填寫 Gemini API Key');
  if (!set.apiModelGemini) throw new Error('尚未選擇模型');
  const sys = p.messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
  const body = {
    contents: p.messages.filter(m => m.role !== 'system').map(m => ({ role: 'user', parts: geminiParts(m.content) })),
    generationConfig: { temperature: p.params.temperature, maxOutputTokens: p.maxTokens || 400,
                        thinkingConfig: { thinkingBudget: 0 } }   // 關閉思考以降低延遲
  };
  if (sys) body.systemInstruction = { parts: [{ text: sys }] };
  if (p.json) body.generationConfig.responseMimeType = 'application/json';
  const model = set.apiModelGemini.replace(/^models\//, '');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const opt = () => ({ method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': set.apiKeyGemini }, body: JSON.stringify(body) });
  let j;
  const ms = (p.timeout || 15) * 1000;
  try { j = await fetchJSON(url, opt(), ms); }
  catch (e) {
    // 部分模型不接受 thinkingBudget 0(必須思考),拿掉後重試
    if (e.status !== 400 || !/thinking/i.test(e.body || '')) throw e;
    delete body.generationConfig.thinkingConfig;
    j = await fetchJSON(url, opt(), ms);
  }
  return (j.candidates?.[0]?.content?.parts || []).map(x => x.text || '').join('').trim();
}

async function apiTranslate(text, lang, set) {
  const p = buildPrompt(text, lang, { ...set, llamaPreset: set.apiPreset });
  if (set.__qt) qtParams(p, text);
  const call = set.apiProvider === 'claude' ? claudeCall : set.apiProvider === 'gemini' ? geminiCall : openaiCall;
  return parseLLM(await call(p, set), p, text);
}

// ---------- DeepL ----------
const DEEPL_TL = { 'zh-TW': 'ZH-HANT', 'zh-CN': 'ZH-HANS', ja: 'JA', en: 'EN-US', ko: 'KO', pt: 'PT-BR' };
async function deeplTranslate(text, lang, set) {
  if (!set.deeplKey) throw new Error('尚未填寫 DeepL API Key');
  const host = set.deeplKey.trim().endsWith(':fx') ? 'api-free.deepl.com' : 'api.deepl.com';   // 免費版金鑰結尾為 :fx
  const body = { text: [text], target_lang: DEEPL_TL[set.targetLang] || set.targetLang.toUpperCase() };
  if (lang && lang !== 'yue') body.source_lang = lang.toUpperCase();
  const prev = ctxFor(text, set).map(c => c.src).join('\n');
  if (prev) body.context = prev;   // 前文只當參考,不翻譯也不計費
  const j = await fetchJSON(`https://${host}/v2/translate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'DeepL-Auth-Key ' + set.deeplKey.trim() },
    body: JSON.stringify(body)
  });
  const tr = (j.translations?.[0]?.text || '').trim();
  if (!tr) throw new Error('DeepL 回傳空白');
  return { tr };
}

const ENGINE_NAME = { llama: '本機 llama', api: 'API', deepl: 'DeepL' };

// 翻譯快取:同一句(直播常重複的招呼、口頭禪)不用再翻;設定或術語變更時清空
const trCache = new Map();
const CACHE_MAX = 300;
// 跟譯文無關的設定(字幕樣式、懸浮框 / 懸浮球位置、存檔、更新檢查等)變動時不用清(v1.31.2)
const trKeep = k => !(k in LC_DEFAULTS) || (CFG_PAGE.includes(k) && k !== 'targetLang') || /^(archive|sum|qtB|qtIn|gameWikis|chatRate|idleMin|showConsole|updateCheck)/.test(k);
chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && Object.keys(c).some(k => !trKeep(k))) trCache.clear(); });
function cacheKey(text, lang, set) {
  const preset = set.engine === 'api' ? set.apiProvider + set.apiPreset + (set[{ claude: 'apiModelClaude', gemini: 'apiModelGemini' }[set.apiProvider] || 'apiModelOpenai'] || '') : set.engine === 'llama' ? set.llamaModel + set.llamaPreset : '';
  // 頻道專用術語不同時譯文可能不同(v1.25.0)
  return [set.engine, preset, set.targetLang, lang, curChan.site + ':' + curChan.keys.join(',') + '#' + curGameName(),
    set.__qt ? 'qt' + (set.__sl || '') + (set.useGlossary ? 'g' : '') + (set.builtinGlossary ? 'b' : '') : '', text].join('|');
}

let capBusy = 0;   // 字幕翻譯進行中的數量;聊天室翻譯用同一引擎時會讓字幕先翻

async function translate(text, lang, set) {
  if (!set.translate) return '';
  if (set.__chat) return translateCore(text, lang, set);
  capBusy++;
  try { return await translateCore(text, lang, set); } finally { capBusy--; }
}

async function translateCore(text, lang, set) {
  // 常用短句:直接對照,0 延遲
  if (set.shortPhrases && set.targetLang === 'zh-TW' && (lang === 'ja' || (!lang && set.language === 'ja'))) {
    const hit = lcShortPhrase(text);
    if (hit) return { tr: hit, by: '短句' };
  }
  const key = cacheKey(text, lang, set);
  if (trCache.has(key)) {
    const r = trCache.get(key);
    trCache.delete(key); trCache.set(key, r);      // 移到最新(LRU)
    return { ...r, by: r.by + '・快取' };
  }
  const r = await translateUncached(text, lang, set);
  if (r && r.tr && !r.warn) {
    trCache.set(key, r);
    if (trCache.size > CACHE_MAX) trCache.delete(trCache.keys().next().value);
  }
  return r;
}

async function translateUncached(text, lang, set) {
  const same = sameLang(lang, set.targetLang);
  const correct = (set.engine === 'llama' && set.llamaPreset === 'correct') || (set.engine === 'api' && set.apiPreset === 'correct');
  if (set.skipSameLang && same && !correct) return '';
  const fn = { llama: llamaTranslate, api: apiTranslate, deepl: deeplTranslate }[set.engine];
  if (fn) {
    try {
      const r = await fn(text, lang, set);
      if (r.tr && fn !== deeplTranslate && !set.__chat) r.tr = dropPrevEcho(r.tr);   // 聊天室、輸入 / 選取翻譯沒帶字幕前文,不能拿字幕的譯文來比對
      if (same && set.skipSameLang) r.tr = '';      // 同語言只做校正
      // 簡轉繁 + 台灣用語(需字幕服務的 OpenCC;服務沒開就維持原文字)
      if (set.s2tPost && set.targetLang === 'zh-TW') {
        if (r.tr) r.tr = await toTrad(r.tr, set);
        if (r.fix && (lang === 'zh' || lang === 'yue')) r.fix = await toTrad(r.fix, set);
      }
      const by = set.engine === 'api' ? ({ openai: 'API', claude: 'Claude', gemini: 'Gemini' }[set.apiProvider]) : (set.engine === 'deepl' ? 'DeepL' : set.engine);
      return { ...r, by };
    } catch (e) {
      if (!set.llamaFallback) throw e;
      return { tr: await googleLocked(text, set, lang), by: 'google',
               warn: `${ENGINE_NAME[set.engine]} 失敗,改用 Google:` + e.message, fbFrom: ENGINE_NAME[set.engine] };
    }
  }
  return { tr: await googleLocked(text, set, lang), by: 'google' };
}

// 取得 API 可用模型清單(設定頁用)
async function listApiModels(set) {
  if (set.apiProvider === 'claude') {
    const j = await fetchJSON('https://api.anthropic.com/v1/models?limit=100', { headers: {
      'x-api-key': set.apiKeyClaude, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' } });
    return (j.data || []).map(m => m.id);
  }
  if (set.apiProvider === 'gemini') {
    const j = await fetchJSON('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200',
      { headers: { 'x-goog-api-key': set.apiKeyGemini } });
    return (j.models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map(m => m.name.replace(/^models\//, ''));
  }
  const headers = set.apiKeyOpenai ? { Authorization: 'Bearer ' + set.apiKeyOpenai } : {};
  const j = await fetchJSON(set.apiBase.replace(/\/+$/, '') + '/models', { headers });
  return (j.data || j.models || []).map(m => m.id || m.name).filter(Boolean).sort();
}

// ---------- 歷史 ----------
let histLock = Promise.resolve();
const histKey = e => e.id + '|' + e.t;   // 服務重新連線後 id 可能重來,加上時間才不會重複
function histUpdate(tabId, fn) {
  histLock = histLock.then(async () => {
    const k = 'hist_' + tabId, qk = 'archQ_' + tabId;
    const saving = !!arch && arch.tabId === tabId;
    const got = await chrome.storage.session.get([k, qk]);
    const h = got[k] || [], out = { [k]: h };
    const before = saving ? new Map(h.map(e => [histKey(e), JSON.stringify(e)])) : null;
    fn(h);
    if (saving) {
      // 記下這次新增 / 修改 / 刪除了哪些句子,存檔時只送這些(v1.31.0)
      const q = got[qk] || { n: 0, put: {}, drop: {} };
      q.n++;
      for (const e of h) {
        const x = histKey(e);
        if (before.get(x) !== JSON.stringify(e)) { q.put[x] = q.n; delete q.drop[x]; }
        before.delete(x);
      }
      for (const x of before.keys()) { q.drop[x] = q.n; delete q.put[x]; }
      out[qk] = q;
    }
    if (h.length > HIST_MAX) h.splice(0, h.length - HIST_MAX);   // 只限制面板保留的句數;存檔裡的不會少
    await chrome.storage.session.set(out);
    if (saving) archSchedule();
  }).catch(() => {});
  return histLock;
}

// ---------- 名詞搜尋 AI(v1.27.0):設定頁「遊戲名詞 → 搜尋名詞」用 ----------
// v1.20〜1.26 的「整理」(直播字幕摘要)已拿掉:直播字幕聽錯、幻聽較多,摘要改用 FWhisperGUI 處理錄影檔;
// 原本整理用的 AI 設定(sumAi、sumFile、sumSeparate、sumApiModel、sumBoost…)保留,改給名詞搜尋用
function termAiSet(set) {
  if (set.sumAi === 'api') {
    // 雲端:可以另外選模型(空白 = 跟翻譯的雲端 API 模型相同)
    const m = (set.sumApiModel || '').trim();
    if (!m) return set;
    const k = set.apiProvider === 'claude' ? 'apiModelClaude' : set.apiProvider === 'gemini' ? 'apiModelGemini' : 'apiModelOpenai';
    return { ...set, [k]: m };
  }
  if (set.llamaSumUrl) return { ...set, llamaUrl: set.llamaSumUrl, llamaModel: set.llamaSumModel, slot: set.llamaSumSlot, __termAi: true };
  return stepSet(set, 'llama', set.sumModel, set.sumUrl);
}
// 名詞搜尋用的 llama-server 啟動設定(另外選的模型不載入聲音模組)
function termAiBase(set) {
  if (set.llamaSumUrl) return { ...set, llamaUrl: set.llamaSumUrl, llamaModelFile: set.sumFile, llamaModel: set.llamaSumModel, slot: set.llamaSumSlot, __termAi: true };
  const s = termAiSet(set);
  return s.llamaStepUrl && slotOf(s) === 2 ? stepLlama(set) : set;
}
const PURE_FILE = /plamo|hy-?mt|sakura/i;
async function termAiInfo() {
  const set = await lcLoad();
  const ai = set.sumAi === 'api' ? 'api' : 'llama', s = termAiSet(set);
  const own = ai === 'llama' && lcLlamaOwn(set);
  const busy = state.status === 'running' || state.status === 'connecting';
  const file = own ? (set.llamaSumUrl ? set.sumFile : s.llamaStepUrl && slotOf(s) === 2 ? set.llamaStepFile : set.llamaModelFile) : '';
  // 另外選的模型要暫時換掉斷句 / 校正用的 llama-server:字幕進行中而且正在用它時不能換
  const swapBlocked = !!(set.llamaSumUrl && set.llamaSumSlot === 2 && busy && stepWanted(set));
  const pure = (!set.llamaSumUrl && pureStep(set, ai, s)) || (own && PURE_FILE.test(file));
  // 加大 context:字幕停止中,或用的是另外啟動的 llama-server(不影響字幕)
  const boost = own && set.sumBoost && (!busy || set.llamaSumSlot === 3) ? Math.max(4096, Number(set.sumBoostCtx) || 32768) : 0;
  const ctx = ai === 'llama' && own ? (boost || Number(set.llamaCtx) || 4096) : 0;
  const model = ai === 'api' ? (set.apiProvider === 'claude' ? s.apiModelClaude : set.apiProvider === 'gemini' ? s.apiModelGemini : s.apiModelOpenai)
    : own ? file : s.llamaModel || '';
  const label = ai === 'api' ? `雲端 API(${model})`
    : own ? `本機 AI(${file}${ctx ? ',context ' + ctx : ''}${set.llamaSumUrl ? (set.llamaSumSlot === 3 ? ',另外啟動在連接埠 ' + llamaPort({ llamaUrl: set.llamaSumUrl })
      : ',暫時換掉連接埠 ' + llamaPort({ llamaUrl: set.llamaSumUrl }) + ' 的模型') : ''})`
    : `本機 AI(${s.llamaUrl}${s.llamaModel ? ',' + s.llamaModel : ''})`;
  return { ok: true, ai, own, busy, pure, boost, ctx, label, swapBlocked, model, targetLang: set.targetLang, language: set.language };
}
async function termAiPrepare() {
  const set = await lcLoad();
  const info = await termAiInfo();
  if (info.pure) return { ok: false, error: '名詞搜尋要用通用模型(Qwen、Gemma 等);目前選到的是純翻譯模型,請到設定頁「名詞搜尋 AI」換模型' };
  if (info.swapBlocked) return { ok: false, error: '字幕進行中,斷句 / 校正正在用連接埠 ' + (llamaPort(set) + 1) + ' 的模型,不能換成名詞搜尋用的模型;'
    + '請停止字幕後再搜尋,或在設定頁「名詞搜尋 AI」勾選「另外啟動一個 llama-server」' };
  if (info.ai !== 'llama' || !info.own || !set.llamaAutoStart) return { ok: true, info };
  const base = termAiBase(set);
  const r = await ensureLlama(info.boost ? { ...base, llamaCtx: info.boost } : base);
  if (state.status === 'idle' || state.status === 'error') scheduleLlamaIdle();   // 搜尋完一段時間沒用就關閉
  return r.ok ? { ok: true, info } : r;
}
async function termAiCall(p) {
  const set = await lcLoad();
  const ai = set.sumAi === 'api' ? 'api' : 'llama';
  const out = await aiCall({ timeout: 300, ...p }, termAiSet(set), ai);
  return { ok: true, text: out };
}

// ---------- 歷史面板:新分頁 / 獨立小視窗(v1.20.0) ----------
// 已經開著就切過去,不重複開;小視窗記住上次的位置與大小
async function openHistory(view) {
  const base = chrome.runtime.getURL('sidepanel.html');
  const url = base + '?view=' + view;
  const open = (await chrome.tabs.query({})).find(t => (t.url || '').startsWith(url));
  if (open) {
    await chrome.tabs.update(open.id, { active: true });
    await chrome.windows.update(open.windowId, { focused: true });
    return { ok: true };
  }
  if (view === 'window') {
    const b = (await chrome.storage.local.get('histWinBounds')).histWinBounds || { width: 440, height: 760 };
    const w = await chrome.windows.create({ url, type: 'popup', focused: true, ...b }).catch(() =>
      chrome.windows.create({ url, type: 'popup', focused: true, width: 440, height: 760 }));   // 上次的位置已不在螢幕上
  } else await chrome.tabs.create({ url });
  return { ok: true };
}
chrome.windows.onBoundsChanged.addListener(async w => {
  if (w.type !== 'popup') return;
  const t = await chrome.tabs.query({ windowId: w.id });
  if (!t.some(x => (x.url || '').startsWith(chrome.runtime.getURL('sidepanel.html?view=window')))) return;
  chrome.storage.local.set({ histWinBounds: { left: w.left, top: w.top, width: w.width, height: w.height } });
});

// ---------- 字幕存檔(v1.20.0) ----------
// 每場字幕依網址分資料夾存成 JSONL(+ SRT),由服務啟動器寫入;有新句子後 15 秒內存一次,停止時馬上存
let arch = null;   // { tabId, rel, name, url, title, startedAt }
let archTimer = null;
const ARCH_SAVE_MS = 15000;

// 網址 → 資料夾:YouTube 影片 ID、Twitch 頻道、TwitCasting 使用者 / 直播 ID;其他網站用「網域\路徑」
function archKey(url) {
  let u;
  try { u = new URL(url); } catch { return ['其他', 'unknown']; }
  const host = u.hostname.replace(/^www\.|^m\./, ''), p = u.pathname.split('/').filter(Boolean);
  if (/(^|\.)youtube\.com$/.test(host) || host === 'youtu.be') {
    const id = host === 'youtu.be' ? p[0] : u.searchParams.get('v') || (/^(live|shorts|embed)$/.test(p[0]) && p[1]);
    if (id) return ['youtube', id];
    return ['youtube', p.join('_') || 'home'];          // 例:/@頻道/live(還沒拿到影片 ID)
  }
  if (/(^|\.)twitch\.tv$/.test(host)) {
    if (p[0] === 'videos' && p[1]) return ['twitch', 'videos_' + p[1]];
    return ['twitch', p[0] || 'home'];
  }
  if (/(^|\.)twitcasting\.tv$/.test(host)) {
    const i = p.indexOf('movie');
    return i > 0 && p[i + 1] ? ['twitcasting', p[0], p[i + 1]] : ['twitcasting', p[0] || 'home'];
  }
  // 其他網站:網域\路徑(查詢參數一般去掉;常見的影片 ID 參數保留)
  let name = p.join('_');
  for (const k of ['v', 'id', 'vid', 'video', 'lv', 'live_id', 'movie']) {
    const v = u.searchParams.get(k);
    if (v) { name += (name ? '_' : '') + k + '-' + v; break; }
  }
  return ['其他', u.hostname, name || 'home'];
}
const archName = t => { const d = new Date(t), z = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`; };

// 開始字幕時:決定這一場的存檔位置、清理過期存檔、讀回同一個網址上一場的紀錄
function archBegin(tabId, url, title, set) {
  clearTimeout(archTimer);
  chrome.storage.session.remove('histPrev_' + tabId);
  if (!set.archiveOn) { arch = null; setState({ arch: null }); return; }
  arch = { tabId, rel: archKey(url), name: archName(Date.now()), url, title, startedAt: Date.now(), since: Date.now(), channel: '' };
  setState({ arch });
  archChannel(arch);
  const dir = (set.archiveDir || '').trim();
  (async () => {
    await nativeCmd({ cmd: 'arch_clean', dir, days: Number(set.archiveDays) || 0 });
    if (!set.archiveLoad) return;
    const r = await nativeCmd({ cmd: 'arch_load', dir, rel: arch.rel, exclude: arch.name });
    if (r.ok && r.entries && r.entries.length) {
      await chrome.storage.session.set({ ['histPrev_' + tabId]: { meta: r.meta || {}, entries: r.entries, file: r.file, cut: r.cut || 0 } });
      broadcast({ type: 'prev-history', tabId });
    }
  })().catch(() => {});
}
// 頻道名稱(v1.21.0,存檔瀏覽頁搜尋用):YouTube 從頁面讀取;Twitch、TwitCasting 用網址裡的頻道;其他網站用網域
async function archChannel(a) {
  if (a.channel) return;
  const k = a.rel;
  if (k[0] === 'twitch' && !/^videos_/.test(k[1])) { a.channel = k[1]; return; }
  if (k[0] === 'twitcasting') { a.channel = k[1]; return; }
  if (k[0] === '其他') { a.channel = k[1]; return; }
  // YouTube(和 Twitch 回放)要讀頁面;頁面還沒載入完成時,之後每次存檔前再試(最多 10 次)
  if ((a.chTries = (a.chTries || 0) + 1) > 10) return;
  const r = await chrome.scripting.executeScript({ target: { tabId: a.tabId }, func: () => {
    const q = s => document.querySelector(s);
    const el = q('ytd-watch-metadata ytd-channel-name a') || q('#owner #channel-name a') || q('ytd-video-owner-renderer #channel-name a')
      || q('h1.tw-title');   // Twitch 回放頁的頻道名稱
    return (el && el.textContent.trim()) || q('span[itemprop="author"] link[itemprop="name"]')?.getAttribute('content') || '';
  } }).catch(() => null);
  const ch = r && r[0] && r[0].result;
  if (ch) a.channel = String(ch).slice(0, 100);
}
// 標題去掉通知數「(1) 」與「 - YouTube」等網站名稱
const archTitle = t => String(t || '').replace(/^\(\d+\)\s*/, '').replace(/\s*[-|]\s*(YouTube|Twitch|TwitCasting|ツイキャス)\s*$/, '').trim();

// 字幕分頁換網址:重新判斷頻道(頻道專用術語,v1.25.0)
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (tabId !== curChan.tabId || !(state.status === 'running' || state.status === 'connecting')) return;
  if (info.url) detectChannel(tabId, info.url);
  // 標題變了(主播改標題、換遊戲):重新讀遊戲分類
  else if (info.title && info.title !== curChan.title) readChan(tabId, tab.url || '', 2).then(c => {
    if (curChan.tabId === tabId) { curChan.title = c.title || info.title; curChan.cat = c.cat || curChan.cat; curChan.game = curGameName(); }
  });
});

// 設定頁「從目前分頁帶入」(v1.26.0):字幕進行中的分頁,沒有的話找最近用過的直播網站分頁
async function chanOfTab() {
  let tab = state.tabId ? await chrome.tabs.get(state.tabId).catch(() => null) : null;
  if (!tab || !/^https?:/.test(tab.url || '')) {
    const ts = await chrome.tabs.query({ url: ['*://*.youtube.com/*', '*://*.twitch.tv/*', '*://twitcasting.tv/*', '*://*.twitcasting.tv/*'] });
    tab = ts.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
  }
  if (!tab) return { ok: false, error: '找不到直播分頁:請先開著直播頁面' };
  const c = await readChan(tab.id, tab.url, 3);
  const game = gameFind(glossary.games, c.cat) || gameFind(glossary.games, c.title);
  return { ok: true, url: tab.url, ...c, game: game ? game.name : '' };
}

// 同一個分頁換到別的影片 / 頻道(YouTube 換頁不會重新載入):這一場先存起來,之後的字幕存到新網址的資料夾
chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (!info.url && !info.title) return;
  await ready;
  if (!arch || arch.tabId !== tabId || (state.status !== 'running' && state.status !== 'connecting')) return;
  if (info.title && !info.url) { arch.title = tab.title || arch.title; return; }
  const rel = archKey(info.url);
  if (rel.join('/') === arch.rel.join('/')) return;
  const old = arch, now = Date.now();
  old.until = now;
  await archFlush(old).catch(() => {});
  setTimeout(() => archFlush(old).catch(() => {}), 5000);   // 換頁時還在翻譯的最後幾句,翻完再補存
  arch = { tabId, rel, name: archName(now), url: info.url, title: tab.title || '', startedAt: now, since: now, channel: '' };
  await setState({ arch, title: tab.title || state.title });
  archChannel(arch);
});
function archSchedule() {
  if (!archTimer) archTimer = setTimeout(() => { archTimer = null; archFlush(arch, true); }, ARCH_SAVE_MS);
}
// 只把上次存檔後有變動的句子交給 archive.py 併進檔案(v1.31.0;以前每次用面板保留的最新 3000 句重寫整個檔案,長直播的前段會不見)
// 一次只跑一個:兩個啟動器同時改同一個檔案會互相蓋掉。part = 定時存檔:還在翻譯的句子留到下次,檔案就不用改已經寫好的部分
let archLock = Promise.resolve();
function archFlush(a = arch, part = false) {
  if (a === arch) { clearTimeout(archTimer); archTimer = null; }
  if (!a) return Promise.resolve();
  const p = archLock.then(() => archWrite(a, part));
  archLock = p.catch(() => {});
  return p;
}
async function archWrite(a, part) {
  const set = await lcLoad();
  const k = 'hist_' + a.tabId, qk = 'archQ_' + a.tabId;
  await histLock;   // 等正在更新的紀錄寫完
  const got = await chrome.storage.session.get([k, qk]);
  const q = got[qk];
  if (!q) return;
  // 同一個分頁換過網址時,每一場只存自己那段時間的句子(since ~ until)
  const mine = t => !t || ((!a.since || t >= a.since) && (!a.until || t < a.until));
  const h = (got[k] || []).filter(e => q.put[histKey(e)] && mine(e.t) && !(part && e.tr === null && Date.now() - e.t < 60000));
  const drop = Object.keys(q.drop).filter(x => mine(Number(x.split('|').pop())));
  if (!h.length && !drop.length) return;
  if (!a.channel) await archChannel(a);
  const meta = { type: 'meta', url: a.url, title: archTitle(a.title || state.title), channel: a.channel || '',
                 startedAt: a.startedAt, savedAt: Date.now(), mode: state.mode || '', version: chrome.runtime.getManifest().version };
  const keep = ['id', 't', 'start', 'end', 'text', 'fix', 'tr', 'lang', 'err', 'note', 'sep', 'vt'];
  const put = h.map(e => Object.fromEntries(keep.filter(x => e[x] !== undefined && e[x] !== '' && e[x] !== null).map(x => [x, e[x]])));
  const r = await Promise.race([
    nativeCmd({ cmd: 'arch_put', dir: (set.archiveDir || '').trim(), rel: a.rel, name: a.name, meta, put, drop, srt: !!set.archiveSrt }),
    new Promise(res => setTimeout(() => res({ ok: false, error: '服務啟動器沒有回應' }), 20000))]);
  if (r.ok) {
    a.fails = 0;
    // 存好的從待存清單拿掉;存檔期間又改過的(編號不同)留到下次
    const sent = [...h.map(e => ['put', histKey(e)]), ...drop.map(x => ['drop', x])];
    histLock = histLock.then(async () => {
      const c = (await chrome.storage.session.get(qk))[qk];
      if (!c) return;
      for (const [w, x] of sent) if (c[w][x] === q[w][x]) delete c[w][x];
      await chrome.storage.session.set({ [qk]: c });
    }).catch(() => {});
    return histLock;
  }
  // 失敗時句子還在待存清單,稍後再試(最多連續 3 次;之後有新句子時也會再存)
  if ((a.fails = (a.fails || 0) + 1) <= 3) setTimeout(() => archFlush(a).catch(() => {}), ARCH_SAVE_MS);
  if (!a.warned) { a.warned = true; broadcast({ type: 'notice', text: '字幕存檔失敗:' + r.error }); }
}

// ---------- 暫定文字預覽翻譯 ----------
// 已確定(連續兩次辨識一致)的開頭變長後,等 250ms 沒再變就先翻譯;正式字幕出來時由正式翻譯取代
const pv = { timer: null, last: '', seq: 0, doneId: 0 };

async function previewEngine(set) {
  const mode = set.previewTranslate;
  if (!set.translate || mode === 'off') return null;
  if (mode === 'google' || set.engine === 'api' || set.engine === 'deepl' || set.engine === 'google') return { ...set, engine: 'google' };
  // 本機模型:校正模式輸出 JSON,預覽只要翻譯,改用一般翻譯格式
  return { ...set, llamaPreset: set.llamaPreset === 'correct' ? 'generic' : set.llamaPreset, llamaFallback: false };
}

function schedulePreview(m) {
  const stable = (m.stable || '').trim();
  clearTimeout(pv.timer);
  if (!stable || [...stable].length < 4 || stable === pv.last || m.id <= pv.doneId) return;
  pv.timer = setTimeout(async () => {
    const set = await previewEngine(await lcLoad());
    if (!set) return;
    const lang = set.language !== 'auto' ? set.language : null;
    if (set.skipSameLang && sameLang(lang, set.targetLang)) return;
    pv.last = stable;
    const tok = ++pv.seq;
    try {
      const r = set.engine === 'google' ? { tr: await googleLocked(stable, set, lang) }
        : await llamaTranslate(stable, lang, set);
      let tr = r.tr || '';
      if (tr && set.engine !== 'google' && set.s2tPost && set.targetLang === 'zh-TW') tr = await toTrad(tr, set);
      if (tok === pv.seq && m.id > pv.doneId && tr) broadcast({ type: 'partial-tr', id: m.id, text: tr });
    } catch {}
  }, 250);
}

async function onFinal(m) {
  await ready;
  clearTimeout(pv.timer); pv.seq++; pv.last = ''; pv.doneId = Math.max(pv.doneId, m.id);
  const tabId = state.tabId;
  if (tabId == null) return;
  const set = await lcLoad();
  const entry = { id: m.id, t: Date.now(), start: m.start, end: m.end, text: m.text, lang: m.lang, tr: null, sep: !!m.sep };
  await histUpdate(tabId, h => h.push(entry));
  // 停止字幕後才送到的最後一句:只記進紀錄(側邊面板),不送到網頁,避免懸浮框在沒開字幕時又跳出來
  const live = state.status === 'running' || state.status === 'connecting';
  const send = live ? broadcast : (msg => chrome.runtime.sendMessage(msg).catch(() => {}));
  send({ type: 'entry', entry });
  const frag = { id: m.id, text: m.text, lang: m.lang, start: m.start, end: m.end, clip: m.clip, music: !!m.music, sep: !!m.sep };
  // 斷句(v1.18.0):先顯示原文,等一下看下一段是不是同一句,合併後再校正、翻譯
  if (set.segMode === 'rule' || set.segMode === 'ai') return segPush(frag, tabId, set, send);
  segChain = segChain.then(() => processGroup(tabId, [frag], set, send)).catch(() => {});
}

// ---------- 斷句與校正(v1.18.0) ----------
// 流程:辨識結果 →(斷句:合併被停頓切開的片段)→(校正:AI 修正聽錯的字)→ 翻譯
// 每一步可以各自選本機 AI / 雲端 API 與模型;選到同一個通用模型時自動合併成一次呼叫
let segChain = Promise.resolve();   // 依順序處理,字幕不會前後顛倒
const segQ = { frags: [], timer: null, tabId: null, send: null };

const isKana = t => /[぀-ヿ]/.test(t);
const noSpaceLang = (lang, t) => ['ja', 'zh', 'yue'].includes(lang) || /[぀-ヿ㐀-鿿]/.test(t);
function joinText(parts, lang) {
  return parts.reduce((a, b) => !a ? b : (noSpaceLang(lang, a + b) ? a + b : a + ' ' + b), '');
}

// 規則斷句:片段結尾看起來句子還沒講完(助詞、て形、連接詞、逗號)→ 等下一段
function sentenceDone(text, lang) {
  const t = text.trim().replace(/[\s」』）)"'”]+$/u, '');
  if (!t) return true;
  if (/[。．.！!？?…♪～〜]$/u.test(t)) return true;
  if (lang === 'ja' || isKana(t))
    return !/(は|が|を|に|で|と|も|へ|の|て|って|けど|けれど|から|ので|のに|し|たり|ながら|という|とか|みたいな|、|，|,)$/u.test(t);
  if (lang === 'zh' || lang === 'yue' || /[㐀-鿿]$/.test(t))
    return !/([，、,]|的|和|跟|但|但是|是|在|就|因為|所以|然後|如果)$/u.test(t);
  if (lang === 'ko') return !/[,，]$|(고|서|는데|지만|면)$/u.test(t);
  return !/([,，;:]|\b(and|but|or|so|because|the|a|an|to|of|in|on|with|that|if|when|for))$/iu.test(t);
}

function segPush(frag, tabId, set, send) {
  if (segQ.tabId !== tabId) { segFlush(); segQ.tabId = tabId; }
  segQ.send = send;
  segQ.frags.push(frag);
  clearTimeout(segQ.timer);
  const all = joinText(segQ.frags.map(f => f.text), frag.lang);
  // 句子講完了、或累積太長(連續講個不停),馬上處理;否則等下一段最多 segWait 秒
  if (sentenceDone(frag.text, frag.lang) || segQ.frags.length >= 4 || [...all].length >= 120) return segFlush();
  segQ.timer = setTimeout(segFlush, Math.max(0.3, Number(set.segWait) || 1.5) * 1000);
}

function segFlush() {
  clearTimeout(segQ.timer);
  const frags = segQ.frags.splice(0);
  if (!frags.length) return;
  const tabId = segQ.tabId, send = segQ.send;
  segChain = segChain.then(async () => processGroup(tabId, frags, await lcLoad(), send)).catch(() => {});
}

// 某一步要用的連線:本機 AI 可另填位址,模型空白 = 跟翻譯設定相同
function stepSet(set, ai, model, url) {
  if (ai === 'llama') return { ...set, __step: true, llamaUrl0: set.llamaUrl, llamaUrl: (url || '').trim() || set.llamaStepUrl || set.llamaUrl,
                                llamaModel: (model || '').trim() || set.llamaStepModel || set.llamaModel };
  const k = { openai: 'apiModelOpenai', claude: 'apiModelClaude', gemini: 'apiModelGemini' }[set.apiProvider] || 'apiModelOpenai';
  return { ...set, [k]: (model || '').trim() || set[k] };
}
const stepKey = (s, ai) => ai === 'llama' ? 'llama|' + s.llamaUrl.replace(/\/+$/, '') + '|' + s.llamaModel
  : 'api|' + s.apiProvider + '|' + ({ openai: s.apiModelOpenai, claude: s.apiModelClaude, gemini: s.apiModelGemini }[s.apiProvider] || '');
const isGeneral = preset => preset === 'generic' || preset === 'correct';
function aiCall(p, s, ai) {
  if (ai === 'llama') return llamaCall(p, s);
  return (s.apiProvider === 'claude' ? claudeCall : s.apiProvider === 'gemini' ? geminiCall : openaiCall)(p, s);
}
// 翻譯能不能跟這一步合併:翻譯引擎跟這一步是同一個 AI、同一個模型,而且翻譯用的是通用模型(純翻譯模型做不到)
function trMergeable(set, ai, s) {
  if (!set.translate || set.engine !== ai) return false;
  const preset = ai === 'api' ? set.apiPreset : set.llamaPreset;
  return isGeneral(preset) && stepKey(s, ai) === stepKey(set, ai);
}

function knownNames(set) {
  return set.useGlossary ? [...new Set([...glossary.names, ...activeTerms().map(t => t.src)])].slice(0, 80) : [];
}
function prevLines(set) {
  const n = Math.max(0, set.llamaContext | 0);
  return n ? ctxLines.slice(-n) : [];
}
// 校正結果改太多(超過一半)就不採用,避免 AI 自己改寫內容
function fixOk(orig, fix) {
  if (!fix) return false;
  const a = [...orig.replace(/\s/g, '')], b = [...fix.replace(/\s/g, '')];
  if (!a.length || Math.abs(a.length - b.length) > Math.max(4, a.length * 0.5)) return false;
  const setA = new Set(a);
  return b.filter(c => setA.has(c)).length >= b.length * 0.5;
}
function parseJSON(out) {
  try { return JSON.parse(out); } catch {}
  const m = out.match(/\{[\s\S]*\}/);
  if (m) try { return JSON.parse(m[0]); } catch {}
  return null;
}

// AI 斷句:把依停頓切出的片段重新組成完整句子(可同時校正、翻譯)
async function aiSegment(frags, set, withFix, withTr) {
  const s = stepSet(set, set.segAi, set.segModel, set.segUrl);
  const tl = set.targetLang;
  const tlName = HY_LANG[tl] === '繁体中文' ? '台灣繁體中文' : (EN_LANG[tl] || tl);
  let sys = '你是直播即時字幕的斷句助手。輸入是語音辨識依停頓切出的片段(依時間順序),一句話可能被切成好幾段,也可能好幾句擠在同一段。\n'
    + '請重新組成完整、自然的句子:合併被切斷的句子,把擠在一起的不同句子分開,視需要補上句尾標點。\n';
  sys += withFix ? '同時只修正明顯的語音辨識錯字(同音字、人名、專有名詞寫錯),沒把握就保持原樣;不要潤飾、不要增刪內容。\n'
    + '句子讀起來不合理、很可能聽錯但不知道怎麼改時,該句的 unsure 設為 true。\n'
                 : '不可以改寫、增刪任何內容,只能調整斷句與標點。\n';
  const uq = withFix ? ',"unsure":false' : '';
  if (withTr) sys += `每一句再翻譯成自然口語的${tlName}。` + (set.llamaPrompt ? '翻譯風格補充:' + set.llamaPrompt : '') + '\n'
    + `只輸出 JSON:{"sentences":[{"src":"原文句子","tr":"譯文"${uq}}]}`;
  else sys += withFix ? `只輸出 JSON:{"sentences":[{"src":"句子1"${uq}}]}` : '只輸出 JSON:{"sentences":["句子1","句子2"]}';
  const names = knownNames(set), lang = frags[0].lang;
  const terms = withTr ? hitTerms(frags.map(f => f.text).join(''), set, lang) : [];
  let u = '';
  if (names.length) u += '【已知專有名詞】' + names.join('、') + '\n';
  if (terms.length) u += '【譯名對照】' + terms.map(t => `${t.src}=${t.dst}`).join('、') + '\n';
  const prev = prevLines(set);
  if (prev.length) u += '【前文】\n' + prev.map(p => p.src).join('\n') + '\n';
  u += '【片段】\n' + frags.map((f, i) => `${i + 1}. ${f.text}`).join('\n');
  const props = { src: { type: 'string' } };
  if (withTr) props.tr = { type: 'string' };
  if (withFix) props.unsure = { type: 'boolean' };
  const item = withTr || withFix ? { type: 'object', properties: props, required: Object.keys(props) } : { type: 'string' };
  const p = { messages: [{ role: 'system', content: sys }, { role: 'user', content: u }], params: { temperature: 0.2 }, json: true,
              schema: { type: 'object', properties: { sentences: { type: 'array', items: item } }, required: ['sentences'] } };
  const o = parseJSON(await aiCall(p, s, set.segAi));
  const arr = o && Array.isArray(o.sentences) ? o.sentences : null;
  if (!arr || !arr.length) throw new Error('AI 斷句回傳格式錯誤');
  const out = arr.map(x => typeof x === 'string' ? { src: x.trim(), tr: '' }
    : { src: String(x.src || '').trim(), tr: String(x.tr || '').trim(), unsure: x.unsure === true })
    .filter(x => x.src);
  // 檢查內容沒有被改寫:合併後的文字跟原片段差太多就不採用
  const orig = joinText(frags.map(f => f.text), lang), got = joinText(out.map(x => x.src), lang);
  const strip = t => t.replace(/[\s、。，,.！!？?…「」『』"'()（）]/gu, '');
  if (withFix ? !fixOk(orig, got) : strip(orig) !== strip(got) && !fixOk(orig, got)) throw new Error('AI 斷句改動了內容');
  return out;
}

// AI 校正(單獨一步)
async function aiFix(text, lang, set) {
  const s = stepSet(set, set.fixAi, set.fixModel, set.fixUrl);
  const sys = '你是直播即時字幕的校對員。輸入是語音辨識的結果,可能有同音字、錯誤漢字、人名寫錯等錯誤。\n'
    + '只修正明顯的辨識錯誤(依上下文與已知專有名詞判斷),保持原語言與原意,不要潤飾、不要增刪內容、不要翻譯;沒把握就保持原樣。\n'
    + '句子讀起來不合理、很可能聽錯但不知道怎麼改時,unsure 設為 true。\n'
    + '只輸出 JSON:{"fix":"修正後的句子","unsure":false}';
  const names = knownNames(set), prev = prevLines(set);
  let u = '';
  if (names.length) u += '【已知專有名詞】' + names.join('、') + '\n';
  if (prev.length) u += '【前文】\n' + prev.map(p => p.src).join('\n') + '\n';
  u += '【辨識結果】' + text;
  const p = { messages: [{ role: 'system', content: sys }, { role: 'user', content: u }], params: { temperature: 0.1 }, json: true,
              schema: { type: 'object', properties: { fix: { type: 'string' }, unsure: { type: 'boolean' } }, required: ['fix', 'unsure'] } };
  const o = parseJSON(await aiCall(p, s, set.fixAi));
  const fix = o && typeof o.fix === 'string' ? o.fix.trim() : '';
  const ok = fix && fix !== text && fixOk(text, fix);
  // AI 想大改(超過一半)也當成「可能聽錯」,交給聽音重新辨識判斷
  return { fix: ok ? fix : '', unsure: !!(o && o.unsure === true) || !!(fix && fix !== text && !ok) };
}

// ---------- 聽音重新辨識(v1.19.0) ----------
// 規則:唱歌 / 背景音樂段落、字數跟聲音長度不成比例、同一段重複很多次
function suspectReasons(text, frags, lang) {
  const why = [];
  if (frags.some(f => f.music)) why.push('唱歌 / 背景音樂段落');
  const sec = frags.reduce((a, f) => a + Math.max(0, (f.end ?? 0) - (f.start ?? 0)), 0);
  const core = text.replace(/[\s\p{P}\p{S}]/gu, '');
  const n = [...core].length, cjk = noSpaceLang(lang, text);
  const rate = sec > 0 ? n / sec : 0;
  if (sec >= 3 && rate < (cjk ? 1.2 : 3)) why.push('字數比聲音長度少很多');
  if (sec >= 1 && rate > (cjk ? 14 : 25)) why.push('字數比聲音長度多很多');
  const rep = core.match(/(.{2,8}?)\1{3,}/u);
  if (rep && !/^[はハあアぁァwｗ草ーっッ～〜!！ふフへヘ]+$/u.test(rep[1])) why.push('同一段重複很多次');
  return why;
}

// 把這段聲音交給會聽聲音的 AI(本機 llama-server + 聲音模組,或 Gemini)重新辨識
async function recheckAudio(frags, text, lang, set) {
  const keys = frags.map(f => f.clip).filter(Boolean);
  const c = await wsCommand(set.serverUrl, { type: 'clip', keys }, 4000);
  if (!c.ok || !c.wav) throw new Error(c.error || '取不到這句的聲音');
  const LN = { ja: '日文', en: '英文', zh: '中文', yue: '粵語', ko: '韓文' }[lang] || '';
  const sys = `你會聽到直播中的一段${LN}語音(可能有背景音樂、多人說話)。請逐字寫下實際聽到的內容,保持原語言,`
    + '不要翻譯、不要摘要、不要加說明。下面附的語音辨識結果可能有錯,只能當參考;聽不清楚的地方照辨識結果寫。\n'
    + '只輸出 JSON:{"text":"聽到的內容"}';
  const names = knownNames(set);
  let u = '';
  if (names.length) u += '【已知專有名詞】' + names.join('、') + '\n';
  u += '【語音辨識結果(可能有錯)】' + text;
  const p = { messages: [{ role: 'system', content: sys },
                         { role: 'user', content: [{ type: 'input_audio', input_audio: { data: c.wav, format: 'wav' } }, { type: 'text', text: u }] }],
              params: { temperature: 0 }, json: true, timeout: 10,   // 放棄時請求也一起中止,不要讓模型白跑
              schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } };
  const call = set.recheckMode === 'gemini'
    ? geminiCall(p, { ...set, apiModelGemini: (set.recheckGeminiModel || '').trim() || set.apiModelGemini })
    : llamaCall(p, stepSet(set, 'llama', set.recheckModel, set.recheckUrl));
  const out = await Promise.race([call, new Promise((_, rej) => setTimeout(() => rej(new Error('逾時(10 秒)')), 10000))]);
  const o = parseJSON(out);
  const t = o && typeof o.text === 'string' ? o.text.trim() : '';
  if (t && [...t].length > [...text].length * 2.5 + 10) throw new Error('AI 回傳的內容比原本長太多,不採用');
  return t;
}

// 一組片段(斷句後的一句或幾句):合併顯示 → 校正 → 翻譯 → 更新字幕與紀錄
// 純翻譯模型(PLaMo 3 Translate、HY-MT、Sakura)做不到斷句、校正:這一步跟翻譯是同一個模型時不送出,
// 改用規則斷句 / 不校正(送出去只會把指示文字翻譯成一長串,拖慢字幕)
const PURE_PRESETS = ['plamo', 'hymt', 'sakura'];
function pureStep(set, ai, s) {
  if (ai === 'llama') return (PURE_PRESETS.includes(set.llamaPreset) && stepKey(s, 'llama') === stepKey(set, 'llama')) || (!!set.llamaPlan && PURE_FILE.test(s.llamaModel || ''));
  return PURE_PRESETS.includes(set.apiPreset) && stepKey(s, 'api') === stepKey(set, 'api');
}
let pureNoticeAt = 0;
function pureNotice() {
  if (Date.now() - pureNoticeAt < 600000) return;   // 10 分鐘提示一次
  pureNoticeAt = Date.now();
  broadcast({ type: 'notice', text: '斷句 / 校正選到純翻譯模型,已改用規則斷句、不校正;請在設定頁替斷句 / 校正選通用模型' });
}

async function processGroup(tabId, frags, set, send) {
  const id = frags[0].id, lang = frags[0].lang;
  const raw = joinText(frags.map(f => f.text), lang);
  if (frags.length > 1) {
    const drop = frags.slice(1).map(f => f.id), end = frags[frags.length - 1].end, sep = frags.some(f => f.sep);
    await histUpdate(tabId, h => {
      const x = h.find(e => e.id === id);
      if (x) { x.text = raw; x.end = end; x.sep = sep; }
      for (let i = h.length - 1; i >= 0; i--) if (drop.includes(h[i].id)) h.splice(i, 1);
    });
    send({ type: 'entry-merge', id, drop, text: raw, end, sep });
  }
  let fixOn = set.fixMode === 'ai';
  const fixS = fixOn ? stepSet(set, set.fixAi, set.fixModel, set.fixUrl) : null;
  const warns = [];
  if (fixOn && pureStep(set, set.fixAi, fixS)) { fixOn = false; warns.push('校正用的是純翻譯模型,未校正'); pureNotice(); }
  let parts = null, by = '';
  // AI 斷句(可能順便校正、翻譯):只有一段而且不長時不用重組,省一次呼叫
  const segS = set.segMode === 'ai' ? stepSet(set, set.segAi, set.segModel, set.segUrl) : null;
  const segPure = !!segS && pureStep(set, set.segAi, segS);
  if (segPure && (frags.length > 1 || [...raw].length > 40)) { warns.push('斷句用的是純翻譯模型,改用規則斷句'); pureNotice(); }
  if (set.segMode === 'ai' && !segPure && (frags.length > 1 || [...raw].length > 40)) {
    const withFix = fixOn && stepKey(fixS, set.fixAi) === stepKey(segS, set.segAi);
    const withTr = !!set.translate && trMergeable(set, set.segAi, segS) && (!fixOn || withFix)
      && !(set.skipSameLang && sameLang(lang, set.targetLang));
    try {
      parts = (await aiSegment(frags, set, withFix, withTr)).map(x => ({ ...x, fixed: withFix, translated: withTr }));
      by = withTr ? 'AI 斷句+翻譯' : '';
    } catch (e) { warns.push('AI 斷句失敗,依規則斷句:' + e.message); }
  }
  if (!parts) parts = [{ src: raw, tr: '', fixed: false, translated: false }];
  // 校正(每一句;跟翻譯是同一個通用模型時,留到翻譯時用「校正+翻譯」一次完成)
  const mergeFix = fixOn && trMergeable(set, set.fixAi, fixS);
  for (const pt of parts) {
    pt.fix = '';
    if (pt.translated || !fixOn || pt.fixed || mergeFix) continue;
    try { const r = await aiFix(pt.src, lang, set); pt.fix = r.fix; if (r.unsure) pt.unsure = true; }
    catch (e) { warns.push('AI 校正失敗:' + e.message); }
  }
  // 聽音重新辨識(v1.19.0):校正模型覺得可能聽錯,或符合規則時,把這段聲音交給會聽聲音的 AI 重新辨識
  let note = '';
  if (set.recheckMode && set.recheckMode !== 'off' && frags.some(f => f.clip)) {
    const cur = joinText(parts.map(p => p.fix || p.src), lang);
    const why = suspectReasons(cur, frags, lang);
    if (parts.some(p => p.unsure)) why.unshift('AI 判斷可能聽錯');
    if (why.length) {
      try {
        const t = await recheckAudio(frags, cur, lang, set);
        if (t && t !== cur) {
          parts = [{ src: t, tr: '', fixed: true, translated: false, fix: '' }];   // 改了就整組重新翻譯
          note = `聽音重新辨識(${why[0]}),原本:${cur}`;
        } else note = `聽音重新辨識(${why[0]}):結果相同`;
      } catch (e) { warns.push('聽音重新辨識失敗:' + e.message); }
    }
  }
  // 翻譯(每一句)
  const srcs = [], trs = [];
  let anyErr = '';
  for (const pt of parts) {
    let src = pt.src, tr = pt.tr, fix = pt.fix || '';
    if (!pt.translated) {
      let res = null;
      try {
        if (mergeFix && !pt.fixed) {
          // 校正與翻譯是同一個通用模型:用「校正+翻譯」一次完成
          res = await translate(src, lang, set.fixAi === 'api' ? { ...set, apiPreset: 'correct' } : { ...set, llamaPreset: 'correct' });
          if (res && res.fix && !fixOk(src, res.fix)) res.fix = '';
        } else {
          res = await translate(fix || src, lang, set);
        }
      } catch (e) { anyErr = e.message; }
      if (res && res.fix) fix = res.fix;
      tr = res ? res.tr || '' : '';
      if (res && res.warn) warns.push(res.warn);
      if (res && res.by && !by) by = res.by;
    } else if (set.s2tPost && set.targetLang === 'zh-TW' && tr) tr = await toTrad(tr, set);
    srcs.push(fix || src);
    trs.push(tr);
    if (tr || fix) { ctxLines.push({ src: fix || src, tr }); if (ctxLines.length > 20) ctxLines.shift(); }
  }
  const finalSrc = joinText(srcs, lang);
  const fix = finalSrc !== raw ? finalSrc : '';
  const tr = joinText(trs.filter(Boolean), set.targetLang.startsWith('zh') || set.targetLang === 'ja' ? 'ja' : 'en');
  const err = anyErr || warns.join(';');
  await histUpdate(tabId, h => { const x = h.find(e => e.id === id); if (x) { x.tr = tr; x.fix = fix; x.err = err; x.note = note; } });
  send({ type: 'entry-update', id, tr, fix, err, note });
}

// 背景服務(service worker)閒置約 30 秒會被 Chrome 暫停,等候中的聊天室請求會被切斷;
// 呼叫擴充功能 API 可重設閒置計時
let keepAliveAt = 0;
function keepAlive() {
  if (Date.now() - keepAliveAt < 10000) return;
  keepAliveAt = Date.now();
  chrome.runtime.getPlatformInfo().catch(() => {});
}

// ---------- 聊天室 / 留言翻譯 ----------
// 自動模式的訊息排隊翻譯:字幕優先、每秒上限、積太多丟掉舊的;按鈕翻譯插到最前面且不丟
const chatQ = [];
let chatRunning = false, chatLast = 0;
const CHAT_QMAX = 30;

// 依文字判斷語言:假名 → ja、諺文 → ko、只有漢字 → zh、有拉丁字母 → 交給翻譯自動偵測、其他(數字符號)→ none
function chatGuessLang(t) {
  if (/[\u3040-\u30ff\u31f0-\u31ff]/.test(t)) return 'ja';
  if (/[\uac00-\ud7af\u1100-\u11ff]/.test(t)) return 'ko';
  if (/[\u3400-\u9fff\uf900-\ufaff]/.test(t)) return 'zh';
  if (/\p{L}/u.test(t)) return null;
  return 'none';
}

function chatSet(set) {
  const engine = set.chatEngine === 'same' ? (set.translate ? set.engine : 'google') : set.chatEngine;
  // 聊天室每則是不同人講的:不帶字幕上下文;校正模式改成一般翻譯
  const cs = { ...set, engine, translate: true, __chat: true, llamaContext: 0, skipSameLang: true,
               llamaPreset: set.llamaPreset === 'correct' ? 'generic' : set.llamaPreset,
               apiPreset: set.apiPreset === 'correct' ? 'generic' : set.apiPreset };
  // 聊天室可另外選模型(v1.22.0)
  if (engine === 'llama') Object.assign(cs, pickLlama(set, set.chatLlamaSrc, 'chat'));
  if (engine === 'api' && (set.chatApiModel || '').trim()) {
    const k = { openai: 'apiModelOpenai', claude: 'apiModelClaude', gemini: 'apiModelGemini' }[set.apiProvider] || 'apiModelOpenai';
    cs[k] = set.chatApiModel.trim();
  }
  return cs;
}
// 聊天室、輸入 / 選取翻譯(fn = chat / qt)用本機 AI 時的模型:same 跟翻譯相同 / step 跟斷句・校正相同(內建啟動另外選的模型 = 連接埠 +1)
//   / file:檔名 模型資料夾裡的模型(內建啟動)/ custom 自訂位址與模型(聊天室)
// 模型跟翻譯不同時,提示詞依模型名稱選(PLaMo / HY-MT / Sakura 用各自的格式,其他用通用模型)
function pickLlama(set, src, fn) {
  let o = null;
  if (set.llamaPlan && (src === 'step' || lcSrcFile(src))) {
    const n = set.llamaPlan.use[fn], b = slotSet(set, n);
    if (n > 1) o = { llamaUrl: b.llamaUrl, llamaModel: b.llamaModel, llamaModelFile: b.llamaModelFile, slot: n };
  } else if (src === 'step') {
    o = lcLlamaOwn(set) && set.llamaStepUrl ? stepLlama(set)
      : { llamaUrl: (set.segUrl || '').trim() || set.llamaUrl, llamaModel: (set.segModel || '').trim() || set.llamaModel };
  } else if (src === 'custom') {
    o = { llamaUrl: (set.chatLlamaUrl || '').trim() || set.llamaUrl, llamaModel: (set.chatLlamaModel || '').trim() || set.llamaModel };
  }
  if (!o || (o.llamaUrl === set.llamaUrl && o.llamaModel === set.llamaModel)) return {};
  const n = o.llamaModel || '';
  const preset = /plamo/i.test(n) ? 'plamo' : /hy-?mt/i.test(n) ? 'hymt' : /sakura/i.test(n) ? 'sakura' : 'generic';
  return { ...o, llamaPreset: preset };
}

// 用到時才啟動(聊天室、輸入 / 選取翻譯):每個 llama-server 60 秒內只檢查一次;自訂成其他位址時不啟動
// 回傳啟動中的 Promise(不用啟動時是 null);最後一次使用後閒置才關閉
const wokeAt = {};
function wakeLlama(set, cs) {
  if (!set.llamaAutoStart || !(cs.slot > 1 || cs.llamaUrl === set.llamaUrl)) return null;
  const n = cs.slot > 1 ? cs.slot : 1, b = slotSet(set, n), k = n + '|' + b.llamaModelFile;
  if (Date.now() - (wokeAt[k] || 0) < 60000) return llamaSlots[n].ready;
  wokeAt[k] = Date.now();
  const p = ensureLlama(b);
  scheduleLlamaIdle();
  return p;
}

// 使用者點了才翻的(輸入 / 選取翻譯、翻譯頁面、「譯」按鈕,v1.30.0):模型還在載入就等載入完成再翻,不改用 Google
// 回傳 {ok} 或 {ok:false, error};qtWaiting = 正在等模型的數量,頁面用來顯示「模型載入中」
let qtWaiting = 0;
async function readyLlama(set, cs) {
  const again = () => { for (const k in wokeAt) if (k.startsWith((cs.slot > 1 ? cs.slot : 1) + '|')) delete wokeAt[k]; return wakeLlama(set, cs); };
  qtWaiting++;
  try {
    let p = wakeLlama(set, cs), h;
    if (!p) {
      h = await llamaHealth(cs);
      if (h === 'down') p = again();   // 剛才檢查過、之後被關閉的:重新啟動
    }
    if (p) {
      const r = await p;
      if (!r.ok) { for (const k in wokeAt) delete wokeAt[k]; return r; }
      h = await llamaHealth(cs);
    }
    const t0 = Date.now(), max = Math.max(10, Number(set.llamaWaitSec) || 180) * 1000;
    while (h === 'loading') {
      if (Date.now() - t0 > max) return { ok: false, error: `模型載入超過 ${Math.round(max / 1000)} 秒仍未完成` };
      await new Promise(r => setTimeout(r, 1000));
      keepAlive();
      h = await llamaHealth(cs);
    }
    return { ok: true };
  } finally { qtWaiting--; }
}

// 聊天室笑聲:整則只有笑聲直接對照;句尾的 ｗ / 草 / 笑 先拆掉,翻譯前面的句子再補「哈哈」
// 草 只有接在句子後面才算笑聲(やばすぎて草),接在助詞後面是真的草(庭の草)
const LAUGH_ONLY_W = /^[wｗＷ]{2,}[!！]*$/u;
const LAUGH_ONLY_KUSA = /^(?:草+|大草原|草生える|草生えた|草不可避)[!！ｗw]*$/u;
const LAUGH_TAIL = /\s*(?:(?<=[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}ー！!？?。…～〜])[wｗＷ]+|(?<=[\p{Script=Hiragana}\p{Script=Katakana}ー！!？?。…～〜])(?<![のをがはにともへやで])草+|(?<=[\p{Script=Hiragana}\p{Script=Katakana}ー！!？?])(?:笑|（笑）|\(笑\)))$/u;

// 貼圖代號:頁面把貼圖換成 [LCE0] 這類代號一起送來(位置和意思才不會跑掉)
// 句尾的貼圖不送翻譯,直接接回最後面;其他的跟句子一起翻(句首的也要,例:[た][ま]ちゃん 拿掉貼圖 ちゃん 會被亂翻),
// 翻完檢查代號:全形 / 空白改回、重複的拿掉、掉了的補在最後
const STK = /\[LCE\d+\]/g;
const STK_LOOSE = /[\[［]\s*[LＬ][CＣ][EＥ]\s*([0-9０-９]+)\s*[\]］]/giu;
async function chatTranslate(text, manual, fresh) {
  if (!/\[LCE\d+\]/.test(text)) return chatTranslateCore(text, manual, fresh);
  const m = /^([\s\S]*?)((?:\s*\[LCE\d+\])*)\s*$/.exec(text);
  const body = m[1].trim(), tail = m[2].replace(/\s+/g, '');
  if (!body.replace(STK, '').trim()) return { skip: true };
  const r = await chatTranslateCore(body, manual, fresh);
  if (!r.tr) return r;
  const want = body.match(STK) || [];
  let tr = r.tr;
  if (want.length) {
    const seen = new Set();
    tr = tr.replace(STK_LOOSE, (all, d) => {
      const t = `[LCE${Number(d.normalize('NFKC'))}]`;
      if (!want.includes(t) || seen.has(t)) return '';
      seen.add(t);
      return t;
    });
    const lost = want.filter(t => !seen.has(t));
    if (lost.length) tr = tr.trimEnd() + lost.join('');
    tr = tr.replace(/ {2,}/g, ' ');
  }
  return { ...r, tr: tr + tail };
}

async function chatTranslateCore(text, manual, fresh) {
  const set = await lcLoad();
  const cs = chatSet(set);
  const tl = set.targetLang.toLowerCase().split('-')[0];
  // 判斷語言、笑聲、短句時不看貼圖代號(代號裡的英文字母會被當成英文)
  const plain = text.replace(STK, ' ').replace(/\s+/g, ' ').trim();
  if (set.targetLang === 'zh-TW') {
    if (LAUGH_ONLY_W.test(plain)) return { tr: '哈哈哈', by: '短句' };
    if (LAUGH_ONLY_KUSA.test(plain)) return { tr: '笑死', by: '短句' };
    const m = LAUGH_TAIL.exec(text);
    const body = m ? text.slice(0, m.index).trim() : '';
    if (body && chatGuessLang(body.replace(STK, ' ')) === 'ja') {
      const r = await chatTranslateCore(body, manual, fresh);
      if (r.tr) return { ...r, tr: r.tr.replace(/[。.]$/u, '') + ' 哈哈' };
      return r;
    }
  }
  let lang = chatGuessLang(plain);
  if (lang === 'none') return { skip: true };
  // 直播常見短句(草、w、おつ…)直接對照
  if (cs.shortPhrases && set.targetLang === 'zh-TW') {
    const hit = lcShortPhrase(plain);
    if (hit) return { tr: hit, by: '短句' };
  }
  const mix = lang && lang === tl && lang !== 'zh' ? lcMixed(plain, lang) : '';
  if (mix) lang = mix === '?' ? null : mix;   // 其他語言夾雜了目標語言的詞:照翻(v1.30.1)
  if (lang && lang === tl) return { skip: true, note: '已是目標語言' };
  // Google 冷卻中:自動模式不送(改放「譯」按鈕),手動才回報剩餘秒數
  if (cs.engine === 'google' && gtCooling()) {
    if (!manual) return { dropped: true };
    return { err: `Google 暫時限制請求,約 ${gtCooling()} 秒後恢復` };
  }
  if (cs.engine === 'llama') {
    if (manual) { const r = await readyLlama(set, cs); if (!r.ok && !set.llamaFallback) return { err: r.error }; }
    else wakeLlama(set, cs);
  }
  // 同一引擎時讓字幕先翻(最多等 3 秒,避免字幕一直有暫定翻譯時聊天室完全停住)
  if (cs.engine === (set.translate ? set.engine : '') && state.status === 'running') {
    for (let i = 0; i < 30 && capBusy > 0; i++) await new Promise(r => setTimeout(r, 100));
  }
  if (fresh) trCache.delete(cacheKey(text, lang, cs));   // 重新翻譯:不用快取
  let r;
  try { r = await translate(text, lang, cs); }
  catch (e) { return { err: `${ENGINE_NAME[cs.engine] || cs.engine}:${e.message}` }; }
  if (!r || !r.tr) return { skip: true };
  if (r.tr.replace(STK_LOOSE, '').replace(/\s/g, '').toLowerCase() === plain.replace(/\s/g, '').toLowerCase()) return { skip: true, note: '已是目標語言' };
  return { tr: r.tr, by: r.by, warn: r.warn || '', fb: !!r.warn, fbFrom: r.fbFrom || '' };
}

// 留言、貼文超過 500 字時分段翻再接起來(v1.30.0,以前只翻前 500 字)
async function longTr(text, manual, fresh) {
  if (text.length <= 500) return chatEnqueue(text, manual, fresh);
  let tr = '', last = null, some = false;
  for (const [c, sep] of qtChunks(text, 500)) {
    const r = c.trim() ? await chatEnqueue(c.trim(), manual, fresh) : { skip: true };
    if (r.err) return r;
    if (r.tr) { some = true; if (!last || r.fb) last = r; }
    tr += (r.tr || c) + sep;
  }
  return some ? { ...last, tr: tr.trim() } : { skip: true };
}

function chatEnqueue(text, manual, fresh, prio) {
  return new Promise(resolve => {
    const it = { text, manual, fresh, prio, resolve };
    if (manual) chatQ.unshift(it);
    else if (prio) {
      // 超級留言等:排在手動與其他優先項目之後、一般訊息之前,不會被丟掉(仍照每秒則數)
      const i = chatQ.findIndex(x => !x.manual && !x.prio);
      i < 0 ? chatQ.push(it) : chatQ.splice(i, 0, it);
    } else {
      chatQ.push(it);
      // 只丟自動模式的舊訊息
      while (chatQ.filter(x => !x.manual && !x.prio).length > CHAT_QMAX) {
        const i = chatQ.findIndex(x => !x.manual && !x.prio);
        chatQ.splice(i, 1)[0].resolve({ dropped: true });
      }
    }
    chatRun();
  });
}

async function chatRun() {
  if (chatRunning) return;
  chatRunning = true;
  try {
    while (chatQ.length) {
      keepAlive();   // 排隊很久(等本機模型載入等)時,避免背景服務被 Chrome 判定閒置而暫停
      const it = chatQ.shift();
      if (!it.manual) {
        const set = await lcLoad();
        let gap = 1000 / Math.max(0.2, Number(set.chatRate) || 2);
        if (chatSet(set).engine === 'google') gap = Math.max(gap, 1500);   // 用 Google 時每 1.5 秒最多 1 則,避免被封鎖
        const wait = chatLast + gap - Date.now();
        if (wait > 0) await new Promise(r => setTimeout(r, wait));
        chatLast = Date.now();
      }
      try { it.resolve(await chatTranslate(it.text, it.manual, it.fresh)); }
      catch (e) { it.resolve({ err: e.message }); }
    }
  } finally { chatRunning = false; }
}

// ---------- 聊天室翻譯的分頁開關 ----------
// 每個分頁各自開關、預設關閉;存在 session(重新整理後保留,關閉瀏覽器清空);分頁關閉時移除
async function chatTabs() { return new Set((await chrome.storage.session.get('chatTabs')).chatTabs || []); }
async function chatTabSet(tabId, on) {
  const s = await chatTabs();
  if (on) s.add(tabId); else s.delete(tabId);
  await chrome.storage.session.set({ chatTabs: [...s] });
  // 送到分頁的所有框架(YouTube 聊天室在 iframe 裡)
  chrome.tabs.sendMessage(tabId, { type: 'chatTabState', on }).catch(() => {});
  return { ok: true, on };
}
chrome.tabs.onRemoved.addListener(async id => {
  const s = await chatTabs();
  if (s.delete(id)) chrome.storage.session.set({ chatTabs: [...s] });
});

// ---------- 輸入翻譯 / 選取翻譯 / 翻譯頁面(v1.28.0) ----------
// 三個功能共用 quickTr:可指定任意原文 / 目標語言;引擎獨立設定(預設跟字幕相同),不帶字幕上下文
const QT_MAX = 5000;
const langBase = l => String(l || '').toLowerCase().split('-')[0];
// 推論參數:譯文可能很長,放寬輸出長度與等待時間
function qtParams(p, text) {
  p.qt = true;
  p.maxTokens = Math.min(2400, Math.max(300, text.length * 3));
  p.timeout = text.length > 200 ? 90 : 30;
}
function qtClean(out, text) {
  const t = String(out || '').replace(/^\s*【?譯文】?[:：]\s*/, '').trim();
  const m = /^(["「『“])([\s\S]*)(["」』”])$/.exec(t);
  return m && !/^\s*["「『“]/.test(text) && !/["「『“」』”]/.test(m[2]) ? m[2].trim() : t;
}
// 術語表的方向是「字幕原文 → 字幕目標語言」:同方向直接用;反方向(例:中文 → 日文)把譯名換回原文;其他語言不用
function qtTermList(set, lang, dst) {
  const from = set.language === 'auto' ? 'ja' : set.language;
  if (dst === set.targetLang) return activeTerms();
  if (dst !== from || (lang && lang !== langBase(set.targetLang))) return [];
  const seen = new Set(), out = [];
  for (const t of activeTerms()) {
    const s = String(t.dst || '').trim();
    // 一個字的譯名太容易誤中一般文字
    if (s.length < 2 || !t.src || seen.has(gNorm(s))) continue;
    seen.add(gNorm(s));
    out.push({ src: s, dst: t.src, note: '' });
  }
  return out;
}
function qtSet(set, lang, src, dst, engine, terms, kind) {
  const pick = engine || set.qtEngine;
  const eng = !pick || pick === 'same' ? (set.translate ? set.engine : 'google') : pick;
  const useTerms = terms ?? set.qtTerms;
  const name = lcLangName(dst);
  const qs = { ...set, engine: eng, targetLang: dst, language: lang || 'auto', translate: true,
           __chat: true, __qt: true, __sl: src !== 'auto' ? src : '', __info: {},
           __terms: useTerms && set.useGlossary ? qtTermList(set, lang, dst) : [],
           useGlossary: useTerms && set.useGlossary, builtinGlossary: useTerms && set.builtinGlossary,
           shortPhrases: false, skipSameLang: false, llamaContext: 0,
           llamaPreset: set.llamaPreset === 'correct' ? 'generic' : set.llamaPreset,
           apiPreset: set.apiPreset === 'correct' ? 'generic' : set.apiPreset,
           // 字幕的提示詞寫死翻成繁中,這裡換成依目標語言的
           llamaPrompt: `你是專業翻譯。請把使用者給的文字翻譯成${dst === 'zh-TW' ? '台灣繁體中文' : `${name}(${EN_LANG[dst] || dst})`}。`
             + (kind === 'input' ? '這是使用者要在網頁上送出的訊息(聊天、留言),用自然口語的說法。' : '')
             + '保留原本的換行、數字、網址與表情符號。只輸出譯文,不要解釋、不要加引號。' };
  if (eng === 'llama') Object.assign(qs, pickLlama(set, set.qtLlamaSrc, 'qt'));   // 可另外選模型(v1.29.0)
  return qs;
}
// 長文分段:Google 的網址長度與本機模型的 context 有限;盡量在空行、換行、句尾切開,換行原樣保留
function qtChunks(text, max, para) {
  const out = [];
  // 換行(與空行)當成分隔符號留著;para = 遇到空行一定分開(Hy-MT3 的回吐過濾會拿掉空行)
  const parts = text.split(/(\n+)/);
  let cur = '';
  const flush = sep => { if (cur) out.push([cur, sep || '']); else if (sep && out.length) out[out.length - 1][1] += sep; cur = ''; };
  for (let i = 0; i < parts.length; i += 2) {
    const sep = parts[i + 1] || '';
    let ln = parts[i];
    if (cur && cur.length + ln.length > max) {   // 放不下:前面的先成一段(段尾的換行改當分隔)
      const m = /\n+$/.exec(cur);
      if (m) { cur = cur.slice(0, -m[0].length); flush(m[0]); } else flush();
    }
    while (ln.length > max) {
      const head = ln.slice(0, max);
      const cut = Math.max(...['。', '！', '？', '!', '?', '. ', '、', '，', ', ', ' '].map((p, k) => { const x = head.lastIndexOf(p); return x < max * 0.4 ? -1 : x + p.length - (k > 5 ? 0.5 : 0); }));
      const at = cut > 0 ? Math.floor(cut) || max : max;
      cur = ln.slice(0, at); flush(); ln = ln.slice(at);
    }
    cur += ln;
    if (para && sep.length > 1) flush(sep); else cur += sep;
  }
  const m = /\n+$/.exec(cur);
  if (m) { cur = cur.slice(0, -m[0].length); flush(m[0]); } else flush();
  return out;
}
const qtLatest = new Map();   // 同一個輸入框 / 頁面只翻最新的,前一次還沒送出的就不送了
async function quickTr(m, from) {
  const text = String(m.text || '').replace(/\r\n?/g, '\n').slice(0, QT_MAX);
  if (!text.trim()) return { skip: true };
  const set = await lcLoad();
  const dst = m.dst || set.targetLang, src = m.src || 'auto';
  let guess = chatGuessLang(text.replace(URL_RE, ' '));
  if (guess === 'none') return { tr: text, same: true };
  // 看起來已經是目標語言:可能只是夾雜了幾個目標語言的詞(v1.30.1),改用主要的語言當來源;分不出來就交給引擎判斷
  // (點了才翻,不擋下來;真的已經是目標語言時,譯文會跟原文一樣)
  let mixed = '';
  if (src === 'auto' && guess && guess === langBase(dst) && guess !== 'zh') {
    mixed = lcMixed(text, guess);
    guess = mixed === '?' ? null : mixed || null;
  }
  let lang = src !== 'auto' ? langBase(src) : guess;
  const qs = qtSet(set, lang, src, dst, m.engine, m.terms, m.kind);
  if (mixed || src !== 'auto') qs.llamaPrompt += `原文可能夾雜${lcLangName(dst)}的詞,夾雜的詞照用,其他部分全部翻譯。`;
  // 只有漢字時分不出中文、日文:交給 Google 自己判斷;目標是中文時也不要當成中文
  if (src === 'auto' && guess === 'zh' && !mixed && (qs.engine === 'google' || langBase(dst) === 'zh')) lang = null;
  const seq = Symbol(), key = from + '|' + m.kind;
  qtLatest.set(key, seq);
  try {
    if (qs.engine === 'llama') {
      const r = await readyLlama(set, qs);
      if (!r.ok && !set.llamaFallback) throw new Error(r.error);
      if (qtLatest.get(key) !== seq) return { stale: true };
    }
    const hy3 = qs.engine === 'llama' && qs.llamaPreset === 'hymt' && HYMT3.test(qs.llamaModel || '');
    const cs = qtChunks(text, { google: 1200, llama: 700, api: 2500, deepl: 4000 }[qs.engine] || 1200, hy3);
    let tr = '', by = '', warn = '';
    for (const [c, sep] of cs) {
      if (qtLatest.get(key) !== seq) return { stale: true };
      keepAlive();
      const lead = /^\s*/.exec(c)[0], body = c.trim();
      if (body) {
        const r = chatGuessLang(body) === 'none' ? { tr: body } : await translate(body, lang, qs);
        if (!r || !r.tr) throw new Error('沒有譯文');
        tr += lead + r.tr; by = r.by || by; warn = r.warn || warn;
      }
      tr += sep;
    }
    tr = tr.trim();
    return { tr, by: by.replace('・快取', ''), warn, src: src !== 'auto' ? src : (guess && guess !== 'zh' ? guess : qs.__info.src || guess || ''),
             same: tr.replace(/\s/g, '').toLowerCase() === text.replace(/\s/g, '').toLowerCase() };
  } catch (e) {
    return { err: `${ENGINE_NAME[qs.engine] ? ENGINE_NAME[qs.engine] + ':' : ''}${e.message}` };
  } finally { if (qtLatest.get(key) === seq) qtLatest.delete(key); }
}

// 輸入翻譯的分頁設定:每個分頁各自開關與選語言,預設關閉;存在 session(重新整理、同分頁換頁後保留,關閉分頁清掉)
let qtTabLock = Promise.resolve();
const qtTabsGet = async () => (await chrome.storage.session.get('qtTabs')).qtTabs || {};
// v1.30.0:分頁沒有自己開關過時,依「所有網站都出現懸浮球」與排除的網站決定
const qtBlocked = (set, host) => (Array.isArray(set.qtBlock) ? set.qtBlock : []).some(b => host === b || host.endsWith('.' + b));
async function qtTabGet(tabId) {
  const set = await lcLoad(), t = (await qtTabsGet())[tabId] || {};
  let host = '';
  try { const u = new URL((await chrome.tabs.get(tabId)).url); if (/^https?:$/.test(u.protocol)) host = u.hostname.replace(/^www\./, ''); } catch {}
  const blocked = !!host && qtBlocked(set, host);
  return { ok: true, on: t.on ?? (!!set.qtBall && !!host && !blocked), host, blocked, ball: !!set.qtBall, src: t.src || set.qtInSrc, dst: t.dst || set.qtInDst, langs: LC_LANGS.map(l => [l[0], l[1]]) };
}
function qtTabSet(tabId, patch) {
  const p = qtTabLock.then(async () => {
    const all = await qtTabsGet(), t = { ...all[tabId] };
    for (const k of ['on', 'src', 'dst']) if (patch[k] !== undefined) t[k] = patch[k];
    all[tabId] = t;
    await chrome.storage.session.set({ qtTabs: all });
  });
  qtTabLock = p.catch(() => {});
  return p.then(() => qtTabGet(tabId)).then(async st => {
    // 送到分頁的所有框架(YouTube 聊天室在 iframe 裡);安裝 / 更新前就開著的分頁還沒有程式,補放進去
    const msg = { type: 'qtTabState', st, toast: patch.on != null };
    if (patch.on) st.ready = await qtInject(tabId, msg);
    else chrome.tabs.sendMessage(tabId, msg).catch(() => {});
    return st;
  });
}
// 這個網站要不要出現懸浮球(工具列選單、右鍵選單);這個分頁自己的開關一起清掉
async function qtSite(tabId, block) {
  const { host } = await qtTabGet(tabId);
  if (!host) return { ok: false, error: '這個頁面不是一般網頁' };
  const set = await lcLoad(), list = Array.isArray(set.qtBlock) ? set.qtBlock : [];
  await qtTabSet(tabId, { on: null });
  await chrome.storage.local.set({ qtBlock: block ? [...new Set([...list, host])] : list.filter(b => !(host === b || host.endsWith('.' + b))) });
  return qtTabGet(tabId);
}
// 設定改變時通知所有分頁
chrome.storage.onChanged.addListener(async (c, area) => {
  if (area !== 'local' || !(c.qtBall || c.qtBlock || c.qtInSrc || c.qtInDst)) return;
  for (const t of await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] }))
    qtTabGet(t.id).then(st => chrome.tabs.sendMessage(t.id, { type: 'qtTabState', st })).catch(() => {});
});
async function qtInject(tabId, msg) {
  try { await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['input-tr.js'] }); }
  catch { try { await chrome.scripting.executeScript({ target: { tabId }, files: ['input-tr.js'] }); } catch {} }
  const r = await chrome.tabs.sendMessage(tabId, msg).catch(() => null);
  return !!(r && r.ok);
}
chrome.tabs.onRemoved.addListener(id => {
  qtTabLock = qtTabLock.then(async () => {
    const all = await qtTabsGet();
    if (all[id]) { delete all[id]; await chrome.storage.session.set({ qtTabs: all }); }
  }).catch(() => {});
});

// 翻譯頁面:文字放在 session 交給頁面,不放進網址
async function qtOpenPage(o = {}) {
  const k = 'qtOpen_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const has = !!(o.text || o.dst);
  if (has) await chrome.storage.session.set({ [k]: { text: String(o.text || '').slice(0, QT_MAX), src: o.src || 'auto', dst: o.dst || '' } });
  await chrome.tabs.create({ url: chrome.runtime.getURL('translate.html') + (has ? '#' + k : '') });
  return { ok: true };
}

// 右鍵選單:選取文字 → 翻譯成設定的語言 / 其他語言 / 翻譯頁面;輸入框 → 開關輸入翻譯
let qtMenuLock = Promise.resolve();
function qtMenus() {
  qtMenuLock = qtMenuLock.then(async () => {
    const set = await lcLoad(), def = set.qtSelDst || set.targetLang;
    await chrome.contextMenus.removeAll();
    const add = o => chrome.contextMenus.create(o, () => void chrome.runtime.lastError);
    add({ id: 'qt-def', title: `翻譯成${lcLangName(def)}`, contexts: ['selection'] });
    add({ id: 'qt-other', title: '翻譯成其他語言', contexts: ['selection'] });
    for (const [c, n] of LC_LANGS) if (c !== def) add({ id: 'qt-to-' + c, parentId: 'qt-other', title: n, contexts: ['selection'] });
    add({ id: 'qt-page', title: '在翻譯頁面開啟', contexts: ['selection'] });
    add({ id: 'qt-input', title: '開啟 / 關閉輸入翻譯(這個分頁)', contexts: ['editable'] });
    add({ id: 'qt-block', title: '這個網站不要出現懸浮球', contexts: ['editable'] });
  }).catch(() => {});
}
chrome.runtime.onInstalled.addListener(qtMenus);
chrome.runtime.onStartup.addListener(qtMenus);
chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && (c.qtSelDst || c.targetLang)) qtMenus(); });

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
// 懸浮球位置:每個網站各自記(跟預設位置的差),網站依送出訊息的頁面判斷
const senderHost = s => { try { return new URL(s.url).hostname; } catch { return ''; } };
const ballOff = async host => ((await chrome.storage.local.get('qtBallPos')).qtBallPos || {})[host] || [0, 0];
let ballLock = Promise.resolve();
function ballSet(host, off) {
  return ballLock = ballLock.then(async () => {
    if (!host || !Array.isArray(off) || !off.slice(0, 2).every(isNum)) return { ok: false };
    const all = (await chrome.storage.local.get('qtBallPos')).qtBallPos || {};
    delete all[host];
    if (off[0] || off[1]) all[host] = [off[0], off[1]];
    const ks = Object.keys(all);
    for (const k of ks.slice(0, Math.max(0, ks.length - 200))) delete all[k];   // 最多記 200 個網站
    await chrome.storage.local.set({ qtBallPos: all });
    return { ok: true };
  }).catch(() => ({ ok: false }));
}
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const id = String(info.menuItemId);
  if (!id.startsWith('qt-')) return;
  if (id === 'qt-input') { if (tab && tab.id >= 0) qtTabSet(tab.id, { on: !(await qtTabGet(tab.id)).on }); return; }
  if (id === 'qt-block') { if (tab && tab.id >= 0) qtSite(tab.id, true); return; }
  const set = await lcLoad();
  const dst = id.startsWith('qt-to-') ? id.slice(6) : set.qtSelDst || set.targetLang;
  const text = String(info.selectionText || '').trim();
  const msg = { type: 'qtSel', text, dst, page: id === 'qt-page' };
  const opt = { frameId: info.frameId || 0 };
  // 請頁面顯示小視窗(選取文字由頁面讀取,換行才會保留);頁面還沒有程式就先放進去
  const ask = () => chrome.tabs.sendMessage(tab.id, msg, opt).catch(() => null);
  let r = null;
  if (tab && tab.id >= 0) {
    r = await ask();
    if (!r) {
      await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [opt.frameId] }, files: ['input-tr.js'] }).catch(() => {});
      r = await ask();
    }
  }
  if (id === 'qt-page') return qtOpenPage({ text: (r && r.text) || text, dst });
  // Chrome 內建頁面、線上應用程式商店等不能放程式的頁面:改開翻譯頁面
  if (!r || !r.ok) qtOpenPage({ text, dst });
});

// ---------- 音量(每個分頁各自設定,0~600%)----------
// 音量不是 100% 時擷取分頁聲音並放大 / 縮小;回到 100% 且沒做字幕就放掉擷取,分頁恢復原狀
async function volSet(tabId, vol) {
  vol = Math.max(0, Math.min(6, Math.round(Number(vol) * 100) / 100));
  await ensureOffscreen();
  let streamId = null;
  if (vol !== 1 && !(await offscreenHas(tabId))) {
    const tab = await chrome.tabs.get(tabId);
    if (!/^https?:/.test(tab.url || '')) throw new Error('此分頁無法調整音量(僅支援一般網頁)');
    try { streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }); }
    catch (e) {
      throw new Error(/active stream|already/i.test(e.message)
        ? '這個分頁的聲音正被其他擴充功能使用(例如 Volume Master),請先關閉它在此分頁的音量調整'
        : e.message);
    }
  }
  const r = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'volume', tabId, streamId, vol });
  if (!r || !r.ok) throw new Error((r && r.error) || '音量設定失敗');
  if (vol === 1) await chrome.storage.session.remove('vol_' + tabId);
  else await chrome.storage.session.set({ ['vol_' + tabId]: vol });
  await chrome.storage.session.remove('volLost_' + tabId);
  volBadge(tabId, false);
  await closeOffscreenIfIdle();
  return { ok: true, vol };
}
chrome.tabs.onRemoved.addListener(id => chrome.storage.session.remove(['vol_' + id, 'volLost_' + id]));

// 擷取被中斷(分頁重新整理 / 換頁、Chrome 收回擷取等):先試著自動接回原本的音量;
// 接不回來(Chrome 要求使用者操作過才能重新擷取)就記下來、在工具列圖示顯示「!」,下次打開選單時自動套用
async function volLost(tabId, vol) {
  await chrome.storage.session.remove('vol_' + tabId);
  if (!(vol > 0 && vol !== 1)) return;
  await chrome.storage.session.set({ ['volLost_' + tabId]: vol });
  for (const wait of [800, 2500]) {
    await new Promise(r => setTimeout(r, wait));
    try { await chrome.tabs.get(tabId); } catch { return; }   // 分頁已關閉
    try { await volSet(tabId, vol); return; } catch {}
  }
  volBadge(tabId, true);
}
function volBadge(tabId, on) {
  chrome.action.setBadgeText({ tabId, text: on ? '!' : null }).catch(() => {});
  if (on) chrome.action.setBadgeBackgroundColor({ tabId, color: '#ef6c00' }).catch(() => {});
  chrome.action.setTitle({ tabId, title: on ? '直播即時字幕:這個分頁的音量被重設為 100%,點開選單會自動恢復' : (chrome.runtime.getManifest().action?.default_title || chrome.runtime.getManifest().name) }).catch(() => {});
}

// ---------- 新版本檢查 ----------
// 讀 GitHub「最新 Release」那個版本的 manifest.json 比對版本號;只提示,不會自動下載或安裝
// (v1.19.0 起改看 Release:推到 main 但還沒發布的修改不會被當成新版本)
// changelog.json:每版的更新內容與重要程度(v1.17.0),選單與設定頁列出「目前版本之後」的內容
const UPDATE_REPO = 'kaminomono/live-caption';
const UPDATE_RAW = tag => `https://raw.githubusercontent.com/${UPDATE_REPO}/${tag}/`;
// 最新 Release 的 tag:先用 GitHub API,失敗(例如每小時次數用完)時改看 releases/latest 轉址到哪個 tag
async function latestReleaseTag() {
  try {
    const r = await fetch(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`, { cache: 'no-store', signal: AbortSignal.timeout(20000), headers: { Accept: 'application/vnd.github+json' } });
    if (r.ok) { const t = (await r.json()).tag_name; if (t) return String(t); }
  } catch {}
  const r = await fetch(`https://github.com/${UPDATE_REPO}/releases/latest`, { cache: 'no-store', signal: AbortSignal.timeout(20000) });
  const m = /\/releases\/tag\/([^/?#]+)/.exec(r.url || '');
  if (!m) throw new Error('找不到最新的 Release');
  return decodeURIComponent(m[1]);
}
function verCmp(a, b) {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}
async function checkUpdate(force = false) {
  const set = await lcLoad();
  if (!force && !set.updateCheck) return { ok: false, error: '已關閉檢查更新' };
  const current = chrome.runtime.getManifest().version;
  try {
    const tag = await latestReleaseTag();
    const r = await fetch(UPDATE_RAW(tag) + 'manifest.json', { cache: 'no-store', signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const latest = String((await r.json()).version || '');
    if (!/^\d+(\.\d+)*$/.test(latest)) throw new Error('版本號格式不正確');
    // 更新內容讀不到也不影響版本提示;只保留比目前版本新、且不超過最新版的
    let notes = [];
    try {
      const c = await fetch(UPDATE_RAW(tag) + 'changelog.json', { cache: 'no-store', signal: AbortSignal.timeout(20000) });
      if (c.ok) notes = ((await c.json()).versions || [])
        .filter(v => v && /^\d+(\.\d+)*$/.test(v.version) && verCmp(v.version, current) > 0 && verCmp(v.version, latest) <= 0)
        .map(v => ({ version: v.version, date: v.date || '', level: ['important', 'normal', 'minor'].includes(v.level) ? v.level : 'normal',
                     items: (Array.isArray(v.items) ? v.items : []).map(String).slice(0, 20) }))
        .sort((a, b) => verCmp(b.version, a.version));
    } catch {}
    const info = { latest, tag, url: `https://github.com/${UPDATE_REPO}/releases/tag/${encodeURIComponent(tag)}`, checkedAt: Date.now(), notes };
    await chrome.storage.local.set({ updateInfo: info });
    return { ok: true, current, ...info, newer: verCmp(latest, current) > 0 };
  } catch (e) {
    return { ok: false, current, error: '無法連線 GitHub:' + e.message };
  }
}
chrome.alarms.get('updateCheck', a => { if (!a) chrome.alarms.create('updateCheck', { delayInMinutes: 1, periodInMinutes: 360 }); });
chrome.alarms.onAlarm.addListener(a => {
  if (a.name !== 'updateCheck') return;
  checkUpdate();
  lcLoad().then(s => { if (s.updateCheck) checkModels(); });   // 線上模型清單也一起檢查(只更新清單,不會下載模型)
});

// ---------- 辨識模型清單(v1.22.0) ----------
// models.json:擴充功能內附一份;另外讀 GitHub main 分支上的版本,模型出新版時只要更新清單,不必更新整個擴充功能
// 線上清單的 updated 日期比內附的新才採用;schema 比目前支援的新就不採用(要先更新擴充功能)
// 使用者另外在設定頁「自訂辨識模型」加的模型接在清單後面(跟清單同名的略過)
const MODEL_SCHEMA = 1;
const MODEL_KINDS = ['whisper', 'speech', 'cohere'];
const MODEL_NAME_RE = /^[\w][\w.\-]{0,63}$/;
let bundledCat = null;
async function bundledModels() {
  if (!bundledCat) bundledCat = await (await fetch(chrome.runtime.getURL('models.json'))).json();
  return bundledCat;
}
const catValid = c => !!c && Number(c.schema) <= MODEL_SCHEMA && Array.isArray(c.asr) && c.asr.length > 0 && /^\d{4}-\d\d-\d\d$/.test(c.updated || '');
// 只留認得的欄位,名稱 / 來源格式不對的整筆略過
function cleanModel(e) {
  if (!e || !MODEL_NAME_RE.test(e.name || '') || !MODEL_KINDS.includes(e.kind)) return null;
  const o = { name: e.name, kind: e.kind };
  for (const k of ['id', 'repo', 'min', 'fallback', 'size', 'note']) if (typeof e[k] === 'string' && e[k].length < 200) o[k] = e[k];
  for (const k of ['ja', 'modes', 'keywords']) if (e[k]) o[k] = true;
  if (o.kind === 'speech' && !/^[\w.:\-]+$/.test(o.id || '')) return null;
  if (o.repo && !/^[\w.\-]+\/[\w.\-]+$/.test(o.repo)) return null;
  return o;
}
// 自訂模型:每行「類型 名稱 來源 [ja]」,# 開頭是註解
//   whisper 名稱 Hugging Face repo(CTranslate2 格式)/ speech 名稱 speech.cpp 的模型名稱
function parseCustomModels(text) {
  const list = [], errors = [];
  String(text || '').split(/\r?\n/).forEach((ln, i) => {
    const t = ln.trim();
    if (!t || t.startsWith('#')) return;
    const [kind, name, src, ...flags] = t.split(/\s+/);
    const k = (kind || '').toLowerCase(), f = flags.map(x => x.toLowerCase());
    if (!['whisper', 'speech'].includes(k) || !name || !src) { errors.push(`第 ${i + 1} 行:格式是「whisper 名稱 repo」或「speech 名稱 模型名稱」`); return; }
    const e = k === 'whisper' ? { name, kind: k, repo: src } : { name, kind: k, id: src };
    const haas = k === 'speech' && /^haas-ja/i.test(src);
    if (f.includes('ja') || haas) e.ja = true;
    if (f.includes('keywords') || haas) e.keywords = true;
    if (f.includes('modes') || (haas && /v1\.5/.test(src))) e.modes = true;
    e.note = '自訂:' + src;
    const c = cleanModel(e);
    if (c) list.push({ ...c, custom: true });
    else errors.push(`第 ${i + 1} 行:名稱或來源的格式不正確`);
  });
  return { list, errors };
}
async function modelCatalog() {
  const set = await lcLoad();
  const b = await bundledModels();
  const { modelCat } = await chrome.storage.local.get('modelCat');
  const remote = modelCat && catValid(modelCat.cat) && modelCat.cat.updated > b.updated ? modelCat.cat : null;
  const base = remote || b;
  const asr = base.asr.map(cleanModel).filter(Boolean);
  const cu = parseCustomModels(set.customModels);
  const names = new Set(asr.map(e => e.name));
  for (const e of cu.list) {
    if (names.has(e.name)) cu.errors.push(`${e.name}:跟清單裡的模型同名,已略過`);
    else { asr.push(e); names.add(e.name); }
  }
  return { ok: true, asr, updated: base.updated, source: remote ? 'remote' : 'bundled', bundled: b.updated,
           checkedAt: (modelCat && modelCat.checkedAt) || 0, errors: cu.errors };
}
async function checkModels() {
  try {
    const r = await fetch(UPDATE_RAW('main') + 'models.json', { cache: 'no-store', signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const c = await r.json();
    if (Number(c.schema) > MODEL_SCHEMA) return { ok: false, error: '線上模型清單需要較新版的擴充功能,請先更新擴充功能' };
    if (!catValid(c)) throw new Error('清單格式不正確');
    const before = await modelCatalog();
    await chrome.storage.local.set({ modelCat: { cat: c, checkedAt: Date.now() } });
    const after = await modelCatalog();
    // 跟檢查前比較,列出有變動的模型
    const src = e => e.id || e.repo || e.kind;
    const old = new Map(before.asr.map(e => [e.name, e]));
    const changes = [];
    for (const e of after.asr) {
      const o = old.get(e.name);
      if (!o) changes.push(`新增 ${e.name}`);
      else if (src(o) !== src(e) || (o.min || '') !== (e.min || '')) changes.push(`${e.name}:${src(o)} → ${src(e)}`);
    }
    for (const n of old.keys()) if (!after.asr.some(e => e.name === n)) changes.push(`移除 ${n}`);
    return { ...after, changes };
  } catch (e) {
    return { ok: false, error: '無法讀取線上模型清單:' + e.message };
  }
}
async function modelInfoOf(name) {
  const e = (await modelCatalog()).asr.find(x => x.name === name);
  if (!e) return null;
  const { note, custom, ...info } = e;
  return info;
}

// ---------- 訊息 ----------
// 訊息來源(v1.31.1):擴充功能自己的頁面(設定、選單、面板、offscreen…)可以用全部指令;
// 網頁裡的程式只能用下面這些,而且只能操作自己的分頁(啟動程式、更新、存檔、讀紀錄等一律不接受)
const PAGE_MSG = new Set(['contentHello', 'ccTranslate', 'ccNavigate', 'chatTabGet', 'chatTabSet', 'chatTr',
  'qt', 'qtTabGet', 'qtTabSet', 'qtLoading', 'qtOpenPage', 'qtBallSet', 'cfgGet', 'cfgSet']);
const EXT_URL = chrome.runtime.getURL('');
const fromExt = s => String(s.url || '').startsWith(EXT_URL) || s.origin === EXT_URL.slice(0, -1);
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (!fromExt(sender)) {
    if (!m || !PAGE_MSG.has(m.type)) { reply({ ok: false, error: '不允許的指令' }); return; }
    m = { ...m };
    delete m.tabId; delete m.from; delete m.target;
  }
  if (m.type === 'cfgGet') { cfgGet().then(reply); return true; }
  if (m.type === 'cfgSet') { cfgSet(m.c).then(reply); return true; }
  if (m.type === 'qtBallSet') { ballSet(senderHost(sender), m.off).then(reply); return true; }
  if (m.type === 'updateCheck') { checkUpdate(!!m.force).then(reply); return true; }
  if (m.type === 'runUpdate') { nativeCmd({ cmd: 'run_update' }).then(reply); return true; }
  if (m.type === 'volGet') {
    (async () => {
      const o = await chrome.storage.session.get(['vol_' + m.tabId, 'volLost_' + m.tabId]);
      const lost = o['volLost_' + m.tabId];
      if (o['vol_' + m.tabId] == null && lost) {
        // 擷取中斷過:打開選單時自動套用原本的音量(打開選單算使用者操作,可以重新擷取)
        try { await volSet(m.tabId, lost); return reply({ vol: lost, restored: true }); }
        catch (e) { return reply({ vol: 1, lost, error: e.message }); }
      }
      reply({ vol: o['vol_' + m.tabId] ?? 1 });
    })();
    return true;
  }
  if (m.type === 'volSet') {
    volSet(m.tabId, m.vol).then(reply, e => reply({ ok: false, error: e.message }));
    return true;
  }
  if (m.type === 'chatTabGet') {
    const id = m.tabId ?? sender.tab?.id;
    chatTabs().then(s => reply({ on: s.has(id) }));
    return true;
  }
  if (m.type === 'chatTabSet') {
    const id = m.tabId ?? sender.tab?.id;
    if (id == null) { reply({ ok: false }); return; }
    chatTabSet(id, !!m.on).then(reply);
    return true;
  }
  if (m.type === 'qt') {
    quickTr(m, sender.tab ? sender.tab.id + ':' + (sender.frameId || 0) : 'ext').then(reply, e => reply({ err: e.message }));
    return true;
  }
  if (m.type === 'qtTabGet' || m.type === 'qtTabSet') {
    const id = m.tabId ?? sender.tab?.id;
    if (id == null) { reply({ ok: false }); return; }
    (m.type === 'qtTabGet' ? qtTabGet(id).then(async r => ({ ...r, off: await ballOff(senderHost(sender)) })) : qtTabSet(id, m)).then(reply, e => reply({ ok: false, error: e.message }));
    return true;
  }
  if (m.type === 'qtSite') { qtSite(m.tabId, !!m.block).then(reply, e => reply({ ok: false, error: e.message })); return true; }
  if (m.type === 'qtLoading') { reply({ n: qtWaiting }); return; }   // 頁面問:是不是在等模型載入
  if (m.type === 'qtFresh') { trCache.clear(); reply({ ok: true }); return; }   // 翻譯頁面「重新翻譯」:不用快取
  if (m.type === 'qtOpenPage') { qtOpenPage(m).then(reply, e => reply({ ok: false, error: e.message })); return true; }
  if (m.type === 'chatTr') {
    const text = String(m.text || '').trim().slice(0, m.kind === 'chat' ? 500 : QT_MAX);
    if (!text) { reply({ skip: true }); return; }
    // 聊天室類只翻已開啟的分頁(留言區按鈕不受分頁開關限制)
    if (m.kind === 'chat') {
      chatTabs().then(s => s.has(sender.tab?.id) ? chatEnqueue(text, !!m.manual, !!m.fresh, !!m.prio) : { skip: true }).then(reply);
      return true;
    }
    longTr(text, !!m.manual, !!m.fresh).then(reply, e => reply({ err: e.message }));
    return true;
  }
  if (m.target === 'offscreen') return;           // 給 offscreen 的訊息
  if (m.from === 'offscreen') {
    if (m.type === 'status') {
      if (m.ready) conv.down = 0;
      // 已經停止(或出錯)後才送到的狀態:不要把狀態改回執行中;offscreen 若還在跑就叫它停
      // (背景剛被喚醒時先等狀態還原,不然會以為已經停止)
      ready.then(() => {
        if (state.status === 'idle' || state.status === 'error') chrome.runtime.sendMessage({ target: 'offscreen', type: 'stop' }).catch(() => {});
        else setState({ status: m.ready ? 'running' : 'connecting', text: m.text });
      });
    }
    else if (m.type === 'error') { setState({ text: m.msg }); broadcast({ type: 'notice', text: m.msg }); }
    else if (m.type === 'partial') { broadcast({ type: 'partial', id: m.id, text: m.text, stable: m.stable }); schedulePreview(m); }
    else if (m.type === 'final') onFinal(m);
    else if (m.type === 'needRestart') {
      // offscreen 連續 30 秒連不上(或服務回報卡住):由啟動器檢查,卡住的舊服務會被強制結束後重啟
      lcLoad().then(set => set.autoStart ? ensureServer(set) : { ok: false, error: '字幕服務沒有回應,請手動重新啟動服務(設定頁 → 服務)' })
        .then(r => {
          if (!r.ok) broadcast({ type: 'notice', text: r.error });
          else if (r.killed) broadcast({ type: 'notice', text: '字幕服務卡住,已自動重新啟動' });
          chrome.runtime.sendMessage({ target: 'offscreen', type: 'restartDone' }).catch(() => {});
        });
    }
    else if (m.type === 'volEnded') volLost(m.tabId, m.vol);
    else if (m.type === 'glossary') {
      glossary = { terms: m.terms || [], names: m.names || [], games: m.games || [], chanDicts: m.chanDicts || [] }; trCache.clear(); chrome.storage.session.set({ lcGlossary: glossary });
      curChan.game = curGameName();   // 遊戲名詞更新後重新判斷目前的遊戲
    }
    else if (m.type === 'ended') {
      // 不只看 busy:再問一次 offscreen,還有分頁在調音量就不關(關掉的話所有分頁的音量都會變回 100%)
      (m.busy ? Promise.resolve() : closeOffscreenIfIdle()).then(() => setState({ status: m.error ? 'error' : 'idle', text: m.text || '已停止' }));
    }
    return;
  }
  if (m.type === 'start') {
    start(m.tabId).then(() => reply({ ok: true }), e => {
      setState({ status: 'error', text: e.message }); reply({ ok: false, error: e.message });
    });
    return true;
  }
  if (m.type === 'stop') { stop().then(() => reply({ ok: true })); return true; }
  if (m.type === 'getState') { ready.then(() => reply(state)); return true; }
  if (m.type === 'contentHello') { ready.then(() => reply({ mine: !!sender.tab && sender.tab.id === state.tabId, state })); return true; }
  if (m.type === 'getHistory') {
    ready.then(() => {
    const tabId = m.tabId ?? state.tabId;
    chrome.storage.session.get('hist_' + tabId).then(r => reply(r['hist_' + tabId] || []));
    });
    return true;
  }
  if (m.type === 'termAiInfo') { termAiInfo().then(reply, e => reply({ ok: false, error: e.message })); return true; }
  if (m.type === 'termAiPrepare') { termAiPrepare().then(reply, e => reply({ ok: false, error: e.message })); return true; }
  if (m.type === 'termAiCall') { termAiCall(m.p).then(reply, e => reply({ ok: false, error: e.message })); return true; }
  if (m.type === 'archKey') { reply({ rel: archKey(m.url || ''), cur: arch && arch.tabId === m.tabId ? arch : null }); return false; }
  if (m.type === 'openHistory') { openHistory(m.view).then(reply, e => reply({ ok: false, error: e.message })); return true; }
  if (m.type === 'getPrevHistory') {
    ready.then(() => {
      const tabId = m.tabId ?? state.tabId;
      chrome.storage.session.get('histPrev_' + tabId).then(r => reply(r['histPrev_' + tabId] || null));
    });
    return true;
  }
  if (m.type === 'archOpen') {
    lcLoad().then(set => nativeCmd({ cmd: 'arch_open', dir: (set.archiveDir || '').trim(), rel: m.current && arch ? arch.rel : [] })).then(reply);
    return true;
  }
  if (m.type === 'arch') {
    // 存檔瀏覽頁 / 名詞搜尋(v1.21.0):搜尋、讀取、刪除、開啟檔案;網址先換算成資料夾再搜尋
    const ok = ['arch_search', 'arch_read', 'arch_delete', 'arch_open_file', 'arch_open'];
    if (!ok.includes(m.cmd)) { reply({ ok: false, error: '不支援的指令' }); return false; }
    lcLoad().then(set => {
      const a = { ...(m.args || {}) };
      if (m.cmd === 'arch_search' && a.url) { a.rel = archKey(a.url); delete a.url; }
      return nativeCmd({ cmd: m.cmd, dir: (set.archiveDir || '').trim(), ...a });
    }).then(reply);
    return true;
  }
  if (m.type === 'archInfo') {
    lcLoad().then(set => nativeCmd({ cmd: 'arch_info', dir: (m.dir ?? set.archiveDir ?? '').trim() })).then(reply);
    return true;
  }
  if (m.type === 'clearHistory') {
    chrome.storage.session.set({ ['hist_' + (m.tabId ?? state.tabId)]: [] }).then(() => reply({ ok: true }));
    return true;
  }
  if (m.type === 'testTranslate') {
    (async () => {
      const set = await lcLoad();
      // 測試時沒有在轉錄,向服務讀取目前字典的術語(服務沒開就不帶術語)
      if (set.dict && state.status !== 'running') {
        const g = await wsCommand(set.serverUrl, { type: 'dict_glossary', name: set.dict }, 2000);
        if (g.ok && g.type === 'glossary') glossary = { terms: g.terms || [], names: g.names || [], games: g.games || [] };
      }
      const lang = m.lang || (set.language !== 'auto' ? set.language : null);
      return translate(m.text, lang, { ...set, ...m.override, translate: true, skipSameLang: false });
    })().then(r => reply({ ok: true, ...r }), e => reply({ ok: false, error: e.message }));
    return true;
  }
  if (m.type === 'ccTranslate') { ccTranslate(m, sender.tab && sender.tab.id).then(reply); return true; }
  if (m.type === 'ccNavigate') {
    // 字幕模式中換了影片:新影片有字幕就繼續,沒有就停止(改用音訊需要再按一次開始)
    (async () => {
      if (state.mode !== 'cc' || state.status !== 'running' || !sender.tab || sender.tab.id !== state.tabId) return;
      ccNav++;
      const set = await lcLoad();
      const tab = await chrome.tabs.get(sender.tab.id);
      if (!(isYouTubeWatch(tab.url) && await tryCC(tab, set, runSeq)))
        await stop('這部影片沒有可用字幕(或是直播),請按「開始字幕」改用音訊辨識');
    })();
    return;
  }
  if (m.type === 'serverStart') { ensureServer().then(reply); return true; }
  if (m.type === 'serverShutdown') {
    (async () => {
      if (state.status === 'running' || state.status === 'connecting') await stop('字幕服務已關閉');
      const set = await lcLoad();
      reply(await wsCommand(set.serverUrl, { type: 'shutdown' }));
    })();
    return true;
  }
  if (m.type === 'apiModels') {
    lcLoad().then(set => listApiModels({ ...set, ...m.override }))
      .then(list => reply({ ok: true, list }), e => reply({ ok: false, error: e.message }));
    return true;
  }
  if (m.type === 'chanOfTab') { chanOfTab().then(reply, e => reply({ ok: false, error: e.message })); return true; }
  if (m.type === 'extraLights') { extraLights().then(reply, e => reply({ ok: false, error: e.message })); return true; }
  if (m.type === 'llamaStatus') { llamaStatus(!!m.force).then(reply, e => reply({ ok: false, error: e.message })); return true; }
  if (m.type === 'llamaStart' && m.slot) { llamaSlotStart(Number(m.slot)).then(reply); return true; }
  if (m.type === 'llamaStop' && m.slot) { llamaSlotStop(Number(m.slot)).then(reply); return true; }
  if (m.type === 'llamaStart') {
    lcLoad().then(set => anyWanted(set) ? ensureAllLlama(set) : ensureLlama(set)).then(reply); return true;
  }
  if (m.type === 'llamaStop') {
    for (const k in llamaCheckCache) delete llamaCheckCache[k];
    for (const k in wokeAt) delete wokeAt[k];
    nativeCmd({ cmd: 'llama_stop_all' }).then(reply); return true;   // 所有由擴充功能啟動的
  }
  if (m.type === 'nativeCmd') { nativeCmd(m.msg).then(reply); return true; }
  if (m.type === 'modelCat') { modelCatalog().then(reply, e => reply({ ok: false, error: e.message })); return true; }
  if (m.type === 'modelCheck') { checkModels().then(reply); return true; }
  if (m.type === 'openPanel') {
    chrome.sidePanel.open({ tabId: m.tabId }).then(() => reply({ ok: true }), e => reply({ ok: false, error: e.message }));
    return true;
  }
});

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
  if (id === state.tabId && state.status !== 'idle') stop('分頁已關閉');
  if (arch && arch.tabId === id) await archFlush().catch(() => {});   // 關閉分頁前先存檔
  chrome.storage.session.remove(['hist_' + id, 'histPrev_' + id, 'archQ_' + id]);
});
