// offscreen 文件:擷取分頁音訊
//   1. 播放:原始聲音 →(固定音量,v2.3.0)→ 音量(0~600%)→ 防爆音限幅 → 喇叭(擷取後分頁會被靜音,必須接回來)
//   2. 字幕:原始聲音 → 16kHz PCM → WebSocket 傳給本機字幕服務(不受音量影響)
// 同一個分頁只能被擷取一次,所以音量與字幕共用同一份擷取;可同時有多個分頁在調音量,字幕一次一個分頁
const caps = new Map();   // tabId → { stream, ctx, src, gain, comp, vol, level 固定音量的設定, lev 它的 worklet, meter 目前響度 }
let capTab = null;        // 正在做字幕的分頁
let node = null, ws = null;
let settings = null, ready = false, running = false, retryTimer = null;
// 卡住偵測:連線後 10 秒沒收到任何訊息就重連;連續 30 秒連不上時請背景強制重啟服務
let openTimer = null, failSince = 0, restartAsked = false;

function post(type, data = {}) {
  chrome.runtime.sendMessage({ from: 'offscreen', type, ...data }).catch(() => {});
}

chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (m.target !== 'offscreen') return;
  if (m.type === 'start') start(m.tabId, m.streamId, m.settings).catch(e => end('擷取失敗:' + e.message, true));
  else if (m.type === 'stop') end('已停止');
  else if (m.type === 'chanDicts') {
    // 綁定目前頻道的字典(v1.26.1):記下來(重新連線時也帶),連線中就馬上告訴服務
    chanDicts = m.names || [];
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'chan_dicts', names: chanDicts }));
  }
  else if (m.type === 'precise') {
    // 精準優先改了:記下來(重新連線時也帶),連線中就馬上套用(v2.4.0)
    if (settings) Object.assign(settings, { precise: m.precise, preciseWait: m.preciseWait });
    if (settings && ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'precise', extra: preciseSec() }));
  }
  else if (m.type === 'restartDone') { restartAsked = false; failSince = Date.now(); if (running && !ws) connect(); }
  // ---- 音量 ----
  else if (m.type === 'has') { reply({ has: caps.has(m.tabId) }); return; }
  else if (m.type === 'busy') { reply({ busy: caps.size > 0, tabs: [...caps.keys()] }); return; }
  else if (m.type === 'volume') {
    volume(m.tabId, m.streamId, m.vol).then(() => reply({ ok: true }), e => reply({ ok: false, error: e.message }));
    return true;
  }
  // ---- 固定音量 ----
  else if (m.type === 'level') {
    level(m.tabId, m.streamId, m.level, m.hold).then(() => reply({ ok: true }), e => reply({ ok: false, error: e.message }));
    return true;
  }
  else if (m.type === 'meter') { const c = caps.get(m.tabId); reply(c && c.level && c.level.on ? c.meter || {} : null); return; }
});

// 取得(或建立)分頁的擷取;已擷取的分頁不需要 streamId
async function capture(tabId, streamId) {
  if (caps.has(tabId)) return caps.get(tabId);
  if (!streamId) throw new Error('沒有擷取權限,請重新點一次');
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
    video: false
  });
  const ctx = new AudioContext();
  // 切換耳機 / 喇叭、螢幕休眠時 AudioContext 可能被暫停:自動恢復,分頁才不會沒聲音
  ctx.onstatechange = () => { if (ctx.state !== 'running' && ctx.state !== 'closed') ctx.resume().catch(() => {}); };
  const src = ctx.createMediaStreamSource(stream);
  const gain = ctx.createGain();
  // 限幅:音量超過 100% 時才壓住峰值,100% 以下 ratio 1 等於不處理
  const comp = ctx.createDynamicsCompressor();
  comp.knee.value = 0; comp.attack.value = 0.003; comp.release.value = 0.25;
  src.connect(gain); gain.connect(comp); comp.connect(ctx.destination);
  const c = { stream, ctx, src, gain, comp, vol: 1 };
  caps.set(tabId, c);
  setVol(c, 1);
  // 擷取被 Chrome 中斷(不是自己放掉的):回報原本的音量,讓背景自動接回
  stream.getAudioTracks()[0].addEventListener('ended', () => {
    const vol = c.vol, lev = c.level;
    release(tabId, true);
    if (tabId === capTab) end('分頁音訊已中斷');
    post('volEnded', { tabId, vol, level: lev });
  });
  return c;
}

function setVol(c, vol) {
  c.vol = Math.max(0, Math.min(6, vol));
  c.gain.gain.setTargetAtTime(c.vol, c.ctx.currentTime, 0.03);
  const boost = c.vol > 1;
  c.comp.threshold.value = boost ? -1 : 0;
  c.comp.ratio.value = boost ? 20 : 1;
}

async function volume(tabId, streamId, vol) {
  if (!caps.has(tabId)) {
    if (vol === 1) return;            // 沒擷取又是 100%:什麼都不用做
    await capture(tabId, streamId);
  }
  setVol(caps.get(tabId), vol);
  if (vol === 1 && tabId !== capTab && !levelOn(caps.get(tabId))) release(tabId);   // 回到 100% 且沒做字幕、沒有固定音量:放掉擷取,分頁恢復原狀
}

// 固定音量:接在「音量」之前;第一次開啟才載入,之後關閉只是回到原本的音量(不重接線路,聲音不會中斷)
const levelOn = c => !!(c && c.level && c.level.on);
async function setLevel(c, lv) {
  c.level = lv;
  if (!lv.on && !c.lev) return;
  if (!c.levReady) c.levReady = c.ctx.audioWorklet.addModule('leveler-worklet.js').then(() => {
    const n = c.lev = new AudioWorkletNode(c.ctx, 'loudness-leveler');
    n.port.onmessage = e => { c.meter = e.data; };
    c.src.connect(n); n.connect(c.gain); c.src.disconnect(c.gain);
  }).catch(e => { c.levReady = null; c.level = { ...lv, on: false }; throw e; });
  await c.levReady;
  c.lev.port.postMessage(c.level);   // 載入期間設定可能又改過:用最新的
}
// hold = 關閉但保留擷取(同一個分頁換到沒有記住設定的頻道;換回來時不用再按一次)
async function level(tabId, streamId, lv, hold) {
  if (!caps.has(tabId)) {
    if (!lv.on) return;
    await capture(tabId, streamId);
  }
  const c = caps.get(tabId);
  c.hold = !!hold;
  await setLevel(c, lv);
  if (!lv.on && !hold && c.vol === 1 && tabId !== capTab) release(tabId);
}

// 放掉擷取(字幕還在用時不放,除非 force)
function release(tabId, force = false) {
  const c = caps.get(tabId);
  if (!c || (!force && tabId === capTab && running)) return;
  try { c.stream.getTracks().forEach(t => t.stop()); } catch {}
  try { c.ctx.close(); } catch {}
  caps.delete(tabId);
}

let chanDicts = [];
const preciseSec = () => settings.precise ? Math.max(1, Math.min(10, Number(settings.preciseWait) || 5)) : 0;   // 精準優先:每句最多多等幾秒,0 = 關閉
// 重新連線後,字幕服務的句子編號與時間都從頭算:接著上一段往後加,才不會跟前面的句子混在一起(v1.31.0)
let lastId = 0, firstAt = 0;
async function start(tabId, streamId, set) {
  lastId = 0; firstAt = 0;
  settings = set;
  chanDicts = set.chanDicts || [];
  const c = await capture(tabId, streamId);
  capTab = tabId;
  if (set.level && !c.level) setLevel(c, set.level).catch(e => post('error', { msg: '固定音量無法使用:' + e.message }));   // 這個頻道記住的固定音量
  // 同一個擷取(音量先開、之後開字幕)只載入一次,避免重複註冊 worklet
  if (!c.worklet) { await c.ctx.audioWorklet.addModule('pcm-worklet.js'); c.worklet = true; }
  node = new AudioWorkletNode(c.ctx, 'pcm-downsampler');
  node.port.onmessage = e => {
    if (ready && ws && ws.readyState === 1) ws.send(e.data);
  };
  // 字幕吃的是原始聲音(音量之前),輸出接到靜音避免重複播放
  const mute = c.ctx.createGain(); mute.gain.value = 0;
  c.src.connect(node); node.connect(mute); mute.connect(c.ctx.destination);
  node.__mute = mute;
  running = true;
  connect();
}

function connect() {
  if (!running) return;
  ready = false;
  post('status', { ready: false, text: '連線字幕服務中…' });
  try { ws = new WebSocket(settings.serverUrl); } catch (e) { return retry('網址錯誤:' + e.message); }
  ws.binaryType = 'arraybuffer';
  const me = ws, idBase = lastId;
  let tBase = null;
  clearTimeout(openTimer);
  openTimer = setTimeout(() => { if (ws === me) { try { me.close(); } catch {} me.onclose = null; ws = null; retry('字幕服務沒有回應,重新連線中…'); } }, 10000);
  ws.onopen = () => {
    ws.send(JSON.stringify({
      type: 'start', model: settings.model, compute_type: settings.computeType, language: settings.language, dict: settings.dict, chan_dicts: chanDicts,
      partial: settings.partial, context: settings.context, silence_ms: settings.silenceMs,
      haas_keywords: settings.haasKeywords, haas_mode: settings.haasMode, model_info: settings.modelInfo || null,
      precise: preciseSec(), max_sec: settings.maxSec, vad_threshold: settings.vadThreshold,
      agc: settings.agc, music: settings.music, sep: settings.sepMode
    }));
  };
  ws.onmessage = e => {
    let m; try { m = JSON.parse(e.data); } catch { return; }
    clearTimeout(openTimer);
    if (m.id) m.id += idBase;
    if (m.type === 'status') { ready = !!m.ready; if (ready) { failSince = 0; if (!firstAt) firstAt = Date.now(); if (tBase === null) tBase = (Date.now() - firstAt) / 1000; } post('status', { ready: m.ready, text: m.text }); }
    else if (m.type === 'partial') post('partial', { id: m.id, text: m.text, stable: m.stable || '' });
    else if (m.type === 'final') {
      lastId = Math.max(lastId, m.id);
      if (tBase) { m.start += tBase; m.end += tBase; }
      post('final', m);
    }
    else if (m.type === 'error') {
      post('error', { msg: m.msg });
      if (m.fatal) failSince = Date.now() - 30000;   // 服務自己回報卡住:不用等 30 秒
    }
    else if (m.type === 'glossary') post('glossary', { terms: m.terms, names: m.names, games: m.games || [], chanDicts: m.chan_dicts || [] });
  };
  ws.onclose = () => { if (ws !== me) return; clearTimeout(openTimer); ws = null; if (running) retry('等待字幕服務…(3 秒後重試)'); };
  ws.onerror = () => {};
}

function retry(text) {
  ready = false;
  if (!failSince) failSince = Date.now();
  if (!restartAsked && Date.now() - failSince >= 30000) {
    restartAsked = true;
    text = '字幕服務沒有回應,正在強制重新啟動…';
    post('needRestart');
  }
  post('status', { ready: false, text });
  if (restartAsked) return;   // 等背景重啟完成(restartDone)再連線
  clearTimeout(retryTimer);
  retryTimer = setTimeout(connect, 3000);
}

// 結束字幕;分頁若還在調音量(不是 100%)就保留擷取,聲音不中斷
function end(text, error = false) {
  // 沒在做字幕(例如 YouTube 字幕模式停止)也要回報還有沒有分頁在調音量,否則背景會關掉 offscreen、音量變回 100%
  if (!running && capTab == null) { post('ended', { text, error, busy: caps.size > 0 }); return; }
  running = false; ready = false;
  clearTimeout(retryTimer); clearTimeout(openTimer);
  failSince = 0; restartAsked = false;
  try { ws && ws.send(JSON.stringify({ type: 'stop' })); } catch {}
  try { ws && ws.close(); } catch {}
  try { if (node) { node.port.onmessage = null; node.disconnect(); node.__mute && node.__mute.disconnect(); } } catch {}
  const c = caps.get(capTab);
  if (c) { try { c.src.disconnect(node); } catch {} }
  const tab = capTab;
  ws = node = null; capTab = null;
  if (c && c.vol === 1 && !levelOn(c) && !c.hold) release(tab, true);
  post('ended', { text, error, busy: caps.size > 0 });
}
