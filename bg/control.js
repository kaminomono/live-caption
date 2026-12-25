// 直播即時字幕 - 背景程式:設定頁燈號下面的啟動 / 重啟 / 停止(v2.1.0)
// 由 background.js 用 importScripts 載入;所有背景檔案共用同一個全域範圍(變數、函式可以直接互相使用)
// 辨識 = 整個字幕服務(啟動後先載入辨識模型);人聲分離 = 同一個服務裡單獨載入 / 卸載;其他 = 各自的 llama-server

async function shutdownServer() {
  if (state.status === 'running' || state.status === 'connecting') await stop('字幕服務已關閉');
  const set = await lcLoad();
  return wsCommand(set.serverUrl, { type: 'shutdown' });
}

const ctlSleep = ms => new Promise(r => setTimeout(r, ms));

// 啟動字幕服務並等到連得上
async function serverUp(set) {
  const r = await ensureServer(set);
  if (!r.ok) return r;
  for (const t0 = Date.now(); Date.now() - t0 < 20000; await ctlSleep(400)) if (await probeServer(set.serverUrl)) return { ok: true };
  return { ok: false, error: '字幕服務啟動後沒有回應,請查看 server\\server.log' };
}

async function asrControl(op) {
  const set = await lcLoad();
  if (op !== 'start' && await probeServer(set.serverUrl)) {
    const r = await shutdownServer();
    for (let i = 0; i < 25 && await probeServer(set.serverUrl, 500); i++) await ctlSleep(300);
    if (await probeServer(set.serverUrl, 800)) return { ok: false, error: '字幕服務沒有關閉' + (r.ok ? '' : ':' + r.error) };
  }
  if (op === 'stop') return { ok: true, text: '字幕服務已停止' };
  const r = await serverUp(set);
  if (!r.ok) return r;
  // 第一次使用要下載模型,可能需要數分鐘
  return wsCommand(set.serverUrl, { type: 'model_load', model: set.model, compute_type: set.computeType, language: set.language,
    model_info: await modelInfoOf(set.model).catch(() => null) }, 30 * 60000);
}

async function sepControl(op) {
  const set = await lcLoad();
  if (op !== 'start' && await probeServer(set.serverUrl)) {
    const r = await wsCommand(set.serverUrl, { type: 'sep_unload' }, 60000);   // 正在辨識時要等這一句做完
    if (!r.ok || op === 'stop') return r;
  }
  if (op === 'stop') return { ok: true, text: '人聲分離已停止' };
  const r = await serverUp(set);
  return r.ok ? wsCommand(set.serverUrl, { type: 'sep_load' }, 120000) : r;
}

async function llamaControl(op, slot) {
  if (op !== 'start') {
    const r = await llamaSlotStop(slot);
    for (const k in wokeAt) delete wokeAt[k];   // 下次用到要重新檢查
    if (!r.ok) return r;
    const s = slotSet(await lcLoad(), slot);
    let h;
    for (let i = 0; i < 10 && (h = await llamaHealth(s)) !== 'down'; i++) await ctlSleep(300);
    if (h !== 'down') return { ok: false, error: `連接埠 ${llamaPort(s)} 的本機 AI 不是由擴充功能啟動的,請在原本的程式關閉` };
    if (op === 'stop') return { ok: true, text: '本機 AI 已停止' };
    if (llamaSlots[slot].ready) await llamaSlots[slot].ready;   // 上一次啟動還在等待:等它發現已經結束
  }
  return llamaSlotStart(slot);
}

// target:asr 辨識 / sep 人聲分離 / llama 本機 AI(slots:要控制的 llama-server);op:start / restart / stop
async function modelControl({ target, op, slots }) {
  if (!['start', 'restart', 'stop'].includes(op)) return { ok: false, error: '不支援的操作' };
  const alive = setInterval(keepAlive, 10000);   // 載入模型要一段時間,避免背景程式中途被暫停
  try {
    if (target === 'asr') return await asrControl(op);
    if (target === 'sep') return await sepControl(op);
    let r = { ok: false, error: '目前的設定沒有用到本機 AI' };
    for (const n of slots || []) if (!(r = await llamaControl(op, Number(n))).ok) break;
    return r;
  } finally { clearInterval(alive); }
}
