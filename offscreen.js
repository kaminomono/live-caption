// offscreen 文件:擷取分頁音訊 → 16kHz PCM → WebSocket 傳給本機字幕服務
let stream = null, ctx = null, node = null, ws = null;
let settings = null, ready = false, running = false, retryTimer = null;
// 卡住偵測:連線後 10 秒沒收到任何訊息就重連;連續 30 秒連不上時請背景強制重啟服務
let openTimer = null, failSince = 0, restartAsked = false;

function post(type, data = {}) {
  chrome.runtime.sendMessage({ from: 'offscreen', type, ...data }).catch(() => {});
}

chrome.runtime.onMessage.addListener(m => {
  if (m.target !== 'offscreen') return;
  if (m.type === 'start') start(m.streamId, m.settings).catch(e => end('擷取失敗:' + e.message, true));
  else if (m.type === 'stop') end('已停止');
  else if (m.type === 'restartDone') { restartAsked = false; failSince = Date.now(); if (running && !ws) connect(); }
});

async function start(streamId, set) {
  settings = set;
  stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
    video: false
  });
  ctx = new AudioContext();
  const src = ctx.createMediaStreamSource(stream);
  // 擷取分頁音訊後分頁會被靜音,必須把聲音接回喇叭
  src.connect(ctx.destination);
  await ctx.audioWorklet.addModule('pcm-worklet.js');
  node = new AudioWorkletNode(ctx, 'pcm-downsampler');
  node.port.onmessage = e => {
    if (ready && ws && ws.readyState === 1) ws.send(e.data);
  };
  const mute = ctx.createGain(); mute.gain.value = 0;
  src.connect(node); node.connect(mute); mute.connect(ctx.destination);
  stream.getAudioTracks()[0].addEventListener('ended', () => end('分頁音訊已中斷'));
  running = true;
  connect();
}

function connect() {
  if (!running) return;
  ready = false;
  post('status', { ready: false, text: '連線字幕服務中…' });
  try { ws = new WebSocket(settings.serverUrl); } catch (e) { return retry('網址錯誤:' + e.message); }
  ws.binaryType = 'arraybuffer';
  const me = ws;
  clearTimeout(openTimer);
  openTimer = setTimeout(() => { if (ws === me) { try { me.close(); } catch {} me.onclose = null; ws = null; retry('字幕服務沒有回應,重新連線中…'); } }, 10000);
  ws.onopen = () => {
    ws.send(JSON.stringify({
      type: 'start', model: settings.model, compute_type: settings.computeType, language: settings.language, dict: settings.dict,
      partial: settings.partial, context: settings.context, silence_ms: settings.silenceMs,
      haas_keywords: settings.haasKeywords,
      max_sec: settings.maxSec, vad_threshold: settings.vadThreshold
    }));
  };
  ws.onmessage = e => {
    let m; try { m = JSON.parse(e.data); } catch { return; }
    clearTimeout(openTimer);
    if (m.type === 'status') { ready = !!m.ready; if (ready) failSince = 0; post('status', { ready: m.ready, text: m.text }); }
    else if (m.type === 'partial') post('partial', { id: m.id, text: m.text, stable: m.stable || '' });
    else if (m.type === 'final') post('final', m);
    else if (m.type === 'error') {
      post('error', { msg: m.msg });
      if (m.fatal) failSince = Date.now() - 30000;   // 服務自己回報卡住:不用等 30 秒
    }
    else if (m.type === 'glossary') post('glossary', { terms: m.terms, names: m.names });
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

function end(text, error = false) {
  if (!running && !stream) { post('ended', { text, error }); return; }
  running = false; ready = false;
  clearTimeout(retryTimer); clearTimeout(openTimer);
  failSince = 0; restartAsked = false;
  try { ws && ws.send(JSON.stringify({ type: 'stop' })); } catch {}
  try { ws && ws.close(); } catch {}
  try { stream && stream.getTracks().forEach(t => t.stop()); } catch {}
  try { ctx && ctx.close(); } catch {}
  ws = stream = ctx = node = null;
  post('ended', { text, error });
}
