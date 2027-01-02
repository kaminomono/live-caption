// 直播即時字幕 - 背景程式:本機 AI(llama-server):啟動、狀態、閒置關閉、各功能用哪個模型
// 由 background.js 用 importScripts 載入;所有背景檔案共用同一個全域範圍(變數、函式可以直接互相使用)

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
const llamaMmproj = set => (!set.__termAi && !set.__review && set.recheckMmproj && slotOf(set) === (set.llamaPlan ? set.llamaPlan.use.recheck : 1)) ? set.recheckMmproj : '';
// llama.pid 記錄的模型(含聲音模組),跟目前設定不同就重開
// v1.20.0 起也記 context 大小(名詞搜尋時會暫時用較大的 context 重開,下次開始字幕再換回來)
const llamaWant = set => set.llamaModelFile + (llamaMmproj(set) ? '|' + llamaMmproj(set) : '') + '#ctx=' + (Number(set.llamaCtx) || 4096);
// 斷句 / 校正用的 llama-server 的設定
const stepLlama = set => ({ ...set, llamaUrl: set.llamaStepUrl, llamaModelFile: set.llamaStepFile, llamaModel: set.llamaStepModel, slot: 2 });
const llamaBase = set => lcTrimUrl(set.llamaUrl);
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
  const who = set.__termAi ? '名詞搜尋用的本地 AI ' : set.__review ? '修正歷史紀錄用的本地 AI ' : slot === 1 ? '本地 AI ' : fns.length ? fns.map(k => LC_LLAMA_FN[k]).join('、') + '用的本地 AI ' : '斷句 / 校正用的本地 AI ',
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
    broadcast({ type: 'notice', text: set.__review ? who + '啟動中' : stepOnly ? who + '啟動中,載入完成前先用規則斷句、不校正'
      : who + '啟動中,模型載入完成前' + (set.trFallback ? '先用 Google 翻譯' : '翻譯會稍候') });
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
  const apiName = s => s[lcApiModelKey(set.apiProvider)];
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
      Object.assign(out.chat, { health: h, slot: cs.slot > 1 ? cs.slot : ours ? 1 : 0 });   // 0 = 自訂位址,不能由這裡啟動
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
  if (rv.final) return scheduleLlamaIdle();   // 還在修正歷史紀錄:晚一點再關(v2.5.0)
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
