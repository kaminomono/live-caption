const $ = id => document.getElementById(id);
// 內附的模型名稱(v1.22.0 起改讀 models.json 線上清單 + 自訂模型;讀不到時才用這份)
const MODELS = ['tiny', 'base', 'small', 'medium', 'large-v2', 'large-v3-turbo', 'large-v3', 'kotoba-whisper-v2.0', 'haas-ja',
  'cohere2-gguf', 'cohere2-nano-gguf'];
// 模型清單的說明文字
const MODEL_NOTE = { 'kotoba-whisper-v2.0': '日文特化 Whisper,只限日文', 'haas-ja': 'Haas-JA 日文最快最準,只限日文,需另外安裝',
  // Cohere Transcribe 2:安裝服務啟動器.bat 選擇安裝
  'cohere2-gguf': 'Cohere Transcribe 2,14 種語言,準確度高,需另外安裝', 'cohere2-nano-gguf': 'Cohere Transcribe 2 Nano,較輕較快,需另外安裝' };
let saveTimer = null;

// ---------- 分頁 ----------
function showPage(id) {
  document.querySelectorAll('nav button[data-page]').forEach(b => b.classList.toggle('on', b.dataset.page === id));
  document.querySelectorAll('.page').forEach(p => p.classList.toggle('on', p.id === id));
  document.body.classList.toggle('general', id === 'general');   // 左側章節導覽只在一般設定顯示
  location.hash = id;
  if (id === 'dicts') DictEditor.open();
}
document.querySelectorAll('nav button[data-page]').forEach(b => b.onclick = () => showPage(b.dataset.page));
document.body.classList.add('general');
$('navArchive').onclick = () => chrome.tabs.create({ url: chrome.runtime.getURL('archive.html') });
$('navTranslate').onclick = () => chrome.tabs.create({ url: chrome.runtime.getURL('translate.html') });
// 輸入 / 選取翻譯的語言選單(v1.28.0)
$('qtInSrc').add(new Option('自動偵測', 'auto'));
for (const id of ['qtInSrc', 'qtInDst', 'qtSelDst']) for (const [c, n] of LC_LANGS) $(id).add(new Option(n, c));

// ---------- 左側章節導覽(v1.25.0):依一般設定裡的標題產生,捲動時標示目前所在的章節 ----------
const TOC_NAME = t => t.replace(/[((].*$/, '').trim();
const tocLinks = [];
document.querySelectorAll('#general > h2').forEach((h, i) => {
  h.id = h.id || 'sec' + i;
  const a = document.createElement('a');
  a.href = '#'; a.textContent = TOC_NAME(h.textContent);
  a.onclick = e => { e.preventDefault(); h.scrollIntoView({ behavior: 'smooth', block: 'start' }); };
  $('toc').appendChild(a);
  tocLinks.push([h, a]);
});
function tocSpy() {
  let cur = tocLinks[0];
  for (const x of tocLinks) if (x[0].getBoundingClientRect().top < 120) cur = x;
  // 捲到底時最後一節可能到不了上方,直接標最後一節
  if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) cur = tocLinks[tocLinks.length - 1];
  for (const x of tocLinks) x[1].classList.toggle('on', x === cur);
}
window.addEventListener('scroll', tocSpy, { passive: true });
setTimeout(tocSpy, 300);
const goSec = name => { const x = tocLinks.find(([h]) => h.textContent.startsWith(name)); if (x) { showPage('general'); x[0].scrollIntoView({ behavior: 'smooth' }); } };

// ---------- 右上角:更新(v1.25.0) ----------
$('updBadge').onclick = e => { e.stopPropagation(); $('updPanel').classList.toggle('on'); };
$('updPanel').onclick = e => e.stopPropagation();
document.addEventListener('click', () => $('updPanel').classList.remove('on'));

function setOptions(sel, values, cur, keepFirst) {
  const first = keepFirst ? sel.options[0] : null;
  sel.textContent = '';
  if (first) sel.appendChild(first);
  for (const v of values) { const o = document.createElement('option'); o.value = o.textContent = v; sel.appendChild(o); }
  if (cur && ![...sel.options].some(o => o.value === cur)) {
    const o = document.createElement('option'); o.value = cur; o.textContent = cur + '(目前設定)'; sel.appendChild(o);
  }
  sel.value = cur || '';
}

function flash() { $('saved').style.opacity = 1; clearTimeout(saveTimer); saveTimer = setTimeout(() => $('saved').style.opacity = 0, 900); }

// 數字欄:空白或不是數字 → 預設值;超出範圍 → 收到範圍內(v1.31.1;以前清空會存成 0)
function numVal(e, def) {
  let v = e.value.trim() === '' ? NaN : Number(e.value);
  if (!isFinite(v)) v = def;
  if (e.min !== '') v = Math.max(Number(e.min), v);
  if (e.max !== '') v = Math.min(Number(e.max), v);
  e.value = v;
  return v;
}
function bind(set) {
  for (const k of Object.keys(LC_DEFAULTS)) {
    const e = $(k); if (!e) continue;
    if (e.type === 'checkbox') e.checked = !!set[k]; else e.value = set[k];
    e.addEventListener('change', () => {
      let v = e.type === 'checkbox' ? e.checked : e.type === 'number' ? numVal(e, LC_DEFAULTS[k]) : e.value;
      chrome.storage.local.set({ [k]: v }, flash);
    });
  }
}

// ---------- 聊天室用 Google 時顯示頻率限制說明 ----------
function chatGoogleHint() {
  const ce = $('chatEngine').value, e = $('engine').value;
  $('chatGoogleHint').style.display = (ce === 'google' || (ce === 'same' && e === 'google')) ? '' : 'none';
}
$('chatEngine').addEventListener('change', chatGoogleHint);
$('engine').addEventListener('change', chatGoogleHint);

// ---------- 聊天室另外選模型(v1.22.0):依實際使用的引擎顯示對應欄位 ----------
function chatModelShow() {
  const ce = $('chatEngine').value;
  const cur = { translate: $('translate').checked, engine: $('engine').value }, eng = lcEngine(ce, cur);
  $('chatLlamaRow').style.display = eng === 'llama' ? '' : 'none';
  $('chatLlamaCustom').style.display = eng === 'llama' && $('chatLlamaSrc').value === 'custom' ? '' : 'none';
  $('chatApiRow').style.display = eng === 'api' ? '' : 'none';
  const qe = $('qtEngine').value;
  $('qtLlamaRow').style.display = lcEngine(qe, cur) === 'llama' ? '' : 'none';
  useShow();
}
for (const id of ['chatEngine', 'chatLlamaSrc', 'qtEngine', 'qtLlamaSrc', 'llamaAutoStart', 'engine', 'translate', 'llamaLaunch', 'llamaStepFile', 'llamaModelFile',
  'chatTr', 'commentTr', 'postTr', 'chatLlamaUrl', 'chatLlamaModel', 'llamaCmd'])
  $(id).addEventListener('change', chatModelShow);

// ---------- 引擎 / 模型選單下面的「實際使用」(v1.30.2) ----------
// 翻譯引擎決定用哪一種服務,「本機 AI 模型」決定用哪個模型;分配方式跟背景相同(lcLlamaPlan / pickLlama)
function formSet() {
  // 目前畫面上的設定(不等存檔)
  const set = { ...LC_DEFAULTS };
  for (const k of Object.keys(LC_DEFAULTS)) { const e = $(k); if (e) set[k] = e.type === 'checkbox' ? e.checked : e.value; }
  return set;
}
function useShow() {
  const set = formSet(), own = llamaOwn(), plan = own ? lcLlamaPlan(set) : null;
  let port = 8080;
  try { port = Number(new URL(set.llamaUrl).port) || 80; } catch {}
  const put = (id, t, bad) => { $(id).textContent = t; $(id).classList.toggle('bad', !!bad); };
  // 內建啟動:模型檔、連接埠、跟哪些功能共用
  const slotText = k => {
    const s = plan.slots.find(x => x.slot === plan.use[k]);
    if (!s.file) return ['⚠ 尚未選擇模型(上方「啟動時載入的模型」是空的)', true];
    const others = s.fns.filter(f => f !== k).map(f => LC_LLAMA_FN[f]);
    return [`實際使用:${s.file}(連接埠 ${port + s.slot - 1}` + (others.length ? ',跟' + (others.length > 2 ? `${others[0]}等 ${others.length} 項` : others.join('、')) + '共用' : '') + (s.auto ? '' : ',用到時才啟動') + ')'];
  };
  const NAME = { google: 'Google 翻譯', llama: '本機 AI', api: '雲端 AI API', deepl: 'DeepL' };
  for (const [k, engId, engUse, srcId, use] of [['chat', 'chatEngine', 'chatEngUse', 'chatLlamaSrc', 'chatLlamaHint'], ['qt', 'qtEngine', 'qtEngUse', 'qtLlamaSrc', 'qtLlamaHint']]) {
    const same = set[engId] === 'same', eng = lcEngine(set[engId], set);
    put(engUse, `實際使用:${NAME[eng] || eng}` + (same && !set.translate ? '(上方的翻譯沒有開啟)' : '')
      + (eng === 'llama' ? ';用哪個模型依下一列「本機 AI 模型」' : eng === 'api' ? (k === 'chat' ? ';金鑰沿用上方「翻譯」' : ';金鑰、模型沿用上方「翻譯」') : eng === 'deepl' ? ';金鑰沿用上方「翻譯」' : ''));
    const v = set[srcId];
    if (own && v !== 'custom') { put(use, ...slotText(k)); continue; }
    if (v.startsWith('file:')) { put(use, '⚠ 要勾「自動啟動本地 AI」並用「內建啟動」才能用資料夾裡的模型,目前跟翻譯相同', true); continue; }
    // 不是內建啟動,或自訂位址:顯示位址與模型名稱
    const url = ((v === 'custom' ? set.chatLlamaUrl : v === 'step' ? set.segUrl : '') || '').trim() || set.llamaUrl;
    const model = ((v === 'custom' ? set.chatLlamaModel : v === 'step' ? set.segModel : '') || '').trim() || llamaModelNow();
    put(use, `實際使用:${model || '(伺服器目前載入的模型)'}(${url})`);
  }
  if (own) for (const k of ['seg', 'fix', 'recheck']) {
    const [t, bad] = slotText(k);
    put(k + 'Use', t + (k === 'recheck' ? (set.recheckMmproj ? '+ 聲音模組' : ' ⚠ 尚未選聲音模組') : ''), bad);
  }
}

// ---------- 服務狀態 ----------
function applyHello(h) {
  const cur = $('model').value;
  if ('speech' in h) { speechVer = h.speech; speechShow(); }
  setOptions($('model'), modelNames(h.models), cur);
  labelModels(h.models);
  setOptions($('dict'), h.dicts, $('dict').value, true);
}

function srvState(ok, h) {
  const e = $('srvState');
  if (ok && h) {
    e.className = 'msg';
    e.textContent = `執行中。GPU:${h.cuda ? '可用' : '不可用(將用 CPU)'};已下載模型 ${h.models.length} 個;字典 ${h.dicts.length} 個`
      + (h.loaded ? `;已載入 ${h.loaded}` : '');
  } else { e.className = 'msg bad'; e.textContent = '未執行'; }
}
Srv.onChange((ok, h) => { srvState(ok, h); sepState(ok, h); if (ok && h) applyHello(h); });

// 有 NVIDIA 顯示卡卻用 CPU:通常是 CPU 版 onnxruntime 蓋掉了 GPU 版(v2.1.2)
const sepSlow = h => h.cuda && h.sep.device === 'CPU' ? '\n⚠ 有 NVIDIA 顯示卡卻用 CPU,每句會慢 1~2 秒:關閉字幕服務後執行 server\\安裝服務啟動器.bat,人聲分離選 Y' : '';
// ---------- 人聲分離:有沒有安裝、模型有沒有載入、本次服務分離過幾句(資料來自字幕服務) ----------
function sepState(ok, h) {
  const e = $('sepState');
  e.className = 'msg';
  if (!ok || !h) { e.className = 'msg bad'; e.textContent = '字幕服務沒有執行,無法確認(按上方「啟動服務」後再按「重新檢查」)'; return; }
  const s = h.sep;
  if (!s) { e.className = 'msg bad'; e.textContent = '字幕服務是舊版:請按上方「關閉服務」再「啟動服務」'; return; }
  if (!s.installed) { e.className = 'msg bad'; e.textContent = '✗ 未安裝:' + s.reason; return; }
  if (s.error) { e.className = 'msg bad'; e.textContent = '✗ ' + s.error + '(修正後請關閉再啟動字幕服務)'; return; }
  if (!s.device) {
    e.textContent = '✓ 已安裝;模型會在開始字幕、第一次需要分離時載入'
      + ($('sepMode').value === 'off' ? '(目前「關閉」)' : '');
    return;
  }
  const ago = s.last ? Math.max(0, Math.round(Date.now() / 1000 - s.last)) : null;
  const when = ago == null ? '' : ago < 60 ? `,最近一次 ${ago} 秒前` : `,最近一次 ${Math.round(ago / 60)} 分鐘前`;
  e.textContent = `✓ 運作中:模型已載入(${s.device === 'GPU' ? 'NVIDIA 顯示卡' : 'CPU'});這次啟動服務後已分離 ${s.count} 句${when}` + sepSlow(h);
  if (sepSlow(h)) e.className = 'msg bad';
}
$('sepRecheck').onclick = () => { Srv.close(); probe(); };

// ---------- 上方的模型燈號(v1.25.0):綠 = 已啟動、黃 = 載入中 / 會在開始字幕時載入、紅 = 沒有執行、灰 = 沒有使用 ----------
const LIGHTS = [['asr', '辨識', '轉錄'], ['tr', '翻譯 AI', '翻譯'], ['step', '斷句 / 校正 AI', '斷句與校正'], ['sep', '人聲分離', '轉錄'],
                ['chat', '聊天室翻譯', '聊天室']];
// 燈號下面的按鈕(v2.1.0):圖案用 SVG,避免不同系統把 ▶ ■ 顯示成彩色表情符號
const LIGHT_OPS = [['start', '啟動', 'M3 1.5v13l11-6.5z'],
  ['restart', '重啟', 'M8 2a6 6 0 1 0 5.7 7.9l-1.9-.6A4 4 0 1 1 8 4c1.1 0 2.1.4 2.8 1.2L8.5 7.5H15V1l-2.8 2.8A6 6 0 0 0 8 2z'],
  ['stop', '停止', 'M2.5 2.5h11v11h-11z']];
const LIGHT_TIPS = { asrstart: ':啟動字幕服務並載入辨識模型', asrrestart: ':重新啟動整個字幕服務(包含人聲分離)', asrstop: ':關閉整個字幕服務(包含人聲分離),釋放記憶體',
  sepstart: ':先載入模型(字幕服務沒執行時會一起啟動)', sepstop: ':只卸載人聲分離的模型,不影響辨識;字幕進行中需要分離時會再載入' };
for (const [k, name, sec] of LIGHTS) {
  const sp = document.createElement('span'); sp.className = 'lt'; sp.id = 'lt_' + k;
  sp.innerHTML = '<span class="nm"><i></i></span><span class="ops"></span>';
  const nm = sp.querySelector('.nm'); nm.append(name); nm.onclick = () => goSec(sec);
  for (const [op, txt, d] of LIGHT_OPS) {
    const b = document.createElement('button'); b.dataset.op = op; b.disabled = true;
    b.title = txt + name + (LIGHT_TIPS[k + op] || ''); b.setAttribute('aria-label', txt + name);
    b.innerHTML = `<svg viewBox="0 0 16 16" fill="currentColor"><path d="${d}"/></svg>`;
    b.onclick = () => lightOp(k, op, txt, name);
    sp.querySelector('.ops').appendChild(b);
  }
  $('lights').appendChild(sp);
}
// can:現在可以按的按鈕(s 啟動 / r 重啟 / x 停止);slots:這個燈號控制的 llama-server
const lightSlots = {};
function light(k, c, tip, can = '', slots = []) {
  const e = $('lt_' + k);
  if (e.classList.contains('busy')) return;   // 按鈕還在執行:完成後會重新查詢
  lightSlots[k] = slots;
  e.querySelector('i').className = c; e.querySelector('.nm').title = tip + '\n(點一下跳到對應的設定)';
  for (const b of e.querySelectorAll('button')) b.disabled = !can.includes({ start: 's', restart: 'r', stop: 'x' }[b.dataset.op]);
}
// 有任何一個沒執行就能啟動,有任何一個在執行(含載入中)就能重啟 / 停止
const isDown = s => !s.starting && s.health === 'down';
const slotCan = ss => (ss.some(isDown) ? 's' : '') + (ss.some(s => !isDown(s)) ? 'rx' : '');
let lightMsgT = null;
function lightMsg(t, bad) {
  clearTimeout(lightMsgT);
  $('lightMsg').className = bad ? 'bad' : ''; $('lightMsg').textContent = t;
  if (!/…$/.test(t)) lightMsgT = setTimeout(() => { $('lightMsg').textContent = ''; }, bad ? 12000 : 4000);
}
async function lightOp(k, op, txt, name) {
  const slots = lightSlots[k] || [], e = $('lt_' + k);
  if (op !== 'start') {
    if (k === 'asr') {
      const st = await chrome.runtime.sendMessage({ type: 'getState' }).catch(() => null);
      if (st && (st.status === 'running' || st.status === 'connecting') && !confirm(`字幕正在進行中,${txt}辨識會停止字幕。要繼續嗎?`)) return;
    }
    const also = LIGHTS.filter(([q]) => q !== k && (lightSlots[q] || []).some(n => slots.includes(n))).map(x => x[1]);
    if (also.length && !confirm(`「${also.join('、')}」也用同一個本機 AI,會一起${txt}。要繼續嗎?`)) return;
  }
  for (const b of e.querySelectorAll('button')) b.disabled = true;
  e.classList.add('busy'); lightMsg(`${txt}${name}中…`);
  if (k === 'asr' && op !== 'start') Srv.close();
  const r = await chrome.runtime.sendMessage({ type: 'modelControl', target: k === 'asr' || k === 'sep' ? k : 'llama', op, slots })
    .catch(x => ({ ok: false, error: x.message })) || { ok: false, error: '背景沒有回應' };
  e.classList.remove('busy');
  lightMsg(r.ok ? `${name}:${r.text || '已' + txt}` : `${name}${txt}失敗:${r.error || r.msg || '沒有說明原因'}`, !r.ok);
  lightsPoll(); llamaPoll(true);
}
// 另開一條連線讀 hello(不影響設定頁原本的連線與選單)
function srvPeek() {
  return new Promise(res => {
    let ws, done = false;
    const end = v => { if (done) return; done = true; try { ws.close(); } catch {} res(v); };
    try { ws = new WebSocket($('serverUrl').value || LC_DEFAULTS.serverUrl); } catch { return res(null); }
    ws.onmessage = e => { try { const m = JSON.parse(e.data); if (m.type === 'hello') end(m); } catch {} };
    ws.onerror = ws.onclose = () => end(null);
    setTimeout(() => end(null), 2500);
  });
}
const slotLight = s => !s ? ['', ''] : s.starting || s.health === 'loading' ? ['y', '載入中'] : s.health === 'ok' ? ['g', '執行中']
  : ['r', '未執行' + (s.used ? '(開始字幕時會自動啟動)' : '')];
let lightT = null;
async function lightsPoll() {
  clearTimeout(lightT);
  if (!document.hidden) {
    const [h, ls, ex] = await Promise.all([srvPeek(), chrome.runtime.sendMessage({ type: 'llamaStatus' }).catch(() => null),
                                           chrome.runtime.sendMessage({ type: 'extraLights' }).catch(() => null)]);
    // 聊天室翻譯(v1.25.1):由背景依設定判斷(v1.27.0 拿掉整理)
    for (const k of ['chat']) {
      const x = ex && ex.ok && ex[k];
      light(k, x ? x.c : '', x ? x.t : '背景沒有回應', x && x.slot ? slotCan([x]) : '', x && x.slot ? [x.slot] : []);
    }
    // 閒置斷線後,「執行中 / 未執行」跟著燈號的查詢結果更新(v1.31.2)
    if (!(Srv.ws && Srv.ws.readyState === 1) && !Srv.connecting && !/^啟動中/.test($('srvState').textContent)) { srvState(!!h, h); sepState(!!h, h); }
    // 辨識:字幕服務 + 辨識模型
    if (!h) light('asr', 'r', '字幕服務沒有執行', 's');
    else if (h.loaded) light('asr', 'g', `辨識模型已載入:${h.loaded}` + (h.speech_id ? `(${h.speech_id})` : ''), 'rx');
    else light('asr', 'y', '字幕服務執行中;辨識模型會在開始字幕時載入', 'srx');
    // 翻譯 AI / 斷句・校正 AI:本機 AI(llama-server)
    const slots = (ls && ls.ok && ls.slots) || [];
    const s1 = slots.find(x => x.slot === 1);
    // 斷句 / 校正 / 聽音用到的(可能不只一個):有一個沒執行就顯示那個的狀態
    const ss = slots.filter(x => x.slot > 1 && (x.fns || []).some(k => k === 'seg' || k === 'fix' || k === 'recheck'));
    const rank = { r: 3, y: 2, g: 1 }, s2 = ss.sort((a, b) => (rank[slotLight(b)[0]] || 0) - (rank[slotLight(a)[0]] || 0))[0];
    if (!$('translate').checked || $('engine').value !== 'llama') light('tr', '', '不是用本機 AI 翻譯' + ($('translate').checked ? `(目前:${$('engine').selectedOptions[0]?.textContent || $('engine').value})` : '(翻譯關閉)'));
    else { const [c, t] = slotLight(s1); light('tr', c, `翻譯用的本機 AI:${t}` + (s1 ? `(連接埠 ${s1.port})` : ''), s1 ? slotCan([s1]) : '', s1 ? [1] : []); }
    if (s2) { const [c, t] = slotLight(s2); light('step', c, ss.map(x => `${fnNames(x.fns)}:${slotLight(x)[1]}(連接埠 ${x.port})`).join('\n'), slotCan(ss), ss.map(x => x.slot)); }
    else {
      const used = ($('segMode').value === 'ai' && $('segAi').value === 'llama') || ($('fixMode').value === 'ai' && $('fixAi').value === 'llama');
      light('step', used ? slotLight(s1)[0] : '', used ? `跟翻譯共用同一個本機 AI(${slotLight(s1)[1]})` : '沒有用本機 AI 斷句 / 校正', used && s1 ? slotCan([s1]) : '', used && s1 ? [1] : []);
    }
    // 人聲分離
    const sm = $('sepMode').value;
    if (sm === 'off') light('sep', '', '人聲分離關閉', h && h.sep && h.sep.device ? 'x' : '');
    else if (!h) light('sep', 'r', '字幕服務沒有執行,無法確認', 's');
    else if (!h.sep || !h.sep.installed) light('sep', 'r', '未安裝' + (h.sep && h.sep.reason ? ':' + h.sep.reason : ''));
    else if (h.sep.error) light('sep', 'r', h.sep.error, 's');
    else if (h.sep.device) light('sep', sepSlow(h) ? 'y' : 'g', `模型已載入(${h.sep.device})` + sepSlow(h), 'rx');
    else light('sep', 'y', '已安裝;模型會在第一次需要分離時載入', 's');
  }
  lightT = setTimeout(lightsPoll, 6000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) lightsPoll(); });
setTimeout(lightsPoll, 500);
$('sepMode').addEventListener('change', () => sepState(!!(Srv.ws && Srv.ws.readyState === 1), Srv.hello));

async function probe() {
  $('srvState').className = 'msg'; $('srvState').textContent = '檢查中…';
  try { await Srv.connect(1500); } catch { srvState(false); sepState(false); }
}

$('srvStart').onclick = async () => {
  $('srvState').className = 'msg'; $('srvState').textContent = '啟動中…';
  const r = await chrome.runtime.sendMessage({ type: 'serverStart' });
  if (!r.ok) { $('srvState').className = 'msg bad'; $('srvState').textContent = r.error; return; }
  try { await Srv.connect(5000); } catch (e) { $('srvState').className = 'msg bad'; $('srvState').textContent = e.message; }
};
$('srvStop').onclick = async () => {
  Srv.close();
  const r = await chrome.runtime.sendMessage({ type: 'serverShutdown' });
  $('srvState').className = r.ok ? 'msg' : 'msg bad';
  $('srvState').textContent = r.ok ? '已關閉' : r.error;
};
const nat = async cmd => {
  const r = await chrome.runtime.sendMessage({ type: 'nativeCmd', msg: { cmd } });
  if (!r.ok) { $('srvState').className = 'msg bad'; $('srvState').textContent = r.error || '找不到記錄檔(服務尚未以背景模式啟動過)'; }
};
$('srvLog').onclick = () => nat('open_log');
$('srvFolder').onclick = () => nat('open_folder');
$('toDicts').onclick = () => showPage('dicts');

// ---------- 更新 ----------
$('updNow').onclick = async () => {
  const e = $('updState'); e.className = 'msg'; e.textContent = '檢查中…';
  const r = await chrome.runtime.sendMessage({ type: 'updateCheck', force: true });
  if (!r.ok) { e.className = 'msg bad'; e.textContent = r.error; return; }
  e.textContent = r.newer ? `有新版本 v${r.latest}(目前 v${r.current})` : `已是最新版本(v${r.current})`;
  updShow();
};
// 更新內容(目前版本之後)與略過狀態
const LV = { important: '重要', normal: '一般', minor: '可略過' };
const newer = (a, b) => lcVerCmp(a, b) > 0;
function updShow() {
  chrome.storage.local.get(['updateInfo', 'updateSkip'], o => {
    const cur = chrome.runtime.getManifest().version, info = o.updateInfo || {};
    const box = $('updNotesOpt');
    box.textContent = '';
    for (const v of (info.notes || []).filter(v => newer(v.version, cur))) {
      const h = document.createElement('div');
      h.style.cssText = 'margin-top:6px;color:#ddd;font-weight:bold';
      h.textContent = `v${v.version}${v.date ? '(' + v.date + ')' : ''} · ${LV[v.level] || v.level}`;
      const ul = document.createElement('ul');
      ul.style.cssText = 'margin:2px 0;padding-left:18px';
      for (const t of v.items) { const li = document.createElement('li'); li.textContent = t; ul.append(li); }
      box.append(h, ul);
    }
    // 右上角的狀態:有新版本時變藍色
    const has = info.latest && newer(info.latest, cur);
    $('updBadge').textContent = has ? `🔔 有新版本 v${info.latest}` : `v${cur}` + (info.latest ? ' ✓ 最新' : '');
    $('updBadge').classList.toggle('new', !!has);
    const sk = o.updateSkip && info.latest && !newer(info.latest, o.updateSkip) && newer(info.latest, cur);
    $('updSkipRow').style.display = sk ? '' : 'none';
    $('updSkipVer').textContent = o.updateSkip || '';
  });
}
$('updUnskip').onclick = () => chrome.storage.local.remove('updateSkip', updShow);
updShow();
$('updRunOpt').onclick = async () => {
  const e = $('updState'); e.className = 'msg'; e.textContent = '開啟更新視窗中…';
  const r = await chrome.runtime.sendMessage({ type: 'runUpdate' });
  if (r.ok) e.textContent = '已開啟更新視窗;完成後到 chrome://extensions 按 ↻ 重新載入';
  else { e.className = 'msg bad'; e.textContent = `無法自動執行(${r.error}),請手動執行資料夾裡的「更新.bat」`; }
};
// 還原設定改名前的備份(v2.0.0):有備份才顯示
lcLoad().then(() => chrome.storage.local.get('settingsBackup')).then(({ settingsBackup: b }) => {
  $('restoreRow').style.display = b ? '' : 'none';
  if (b) $('restoreAt').textContent = new Date(b.at).toLocaleString();
});
$('restoreOld').onclick = async () => {
  if (!confirm(`把所有設定還原成 ${$('restoreAt').textContent} 備份時的樣子?\n\n之後改過的設定(包含 API 金鑰、字典綁定的頻道)都會被換掉。修正字典與字幕存檔不受影響。`)) return;
  try { await lcRestoreBackup(); location.reload(); }
  catch (e) { $('restoreMsg').textContent = '還原失敗:' + e.message; }
};
// 輸入翻譯:排除的網站(一行一個網域;貼網址也可以)
lcLoad().then(s => { $('qtBlockTxt').value = (Array.isArray(s.qtBlock) ? s.qtBlock : []).join('\n'); });
$('qtBlockTxt').addEventListener('change', () => {
  const list = [...new Set($('qtBlockTxt').value.split(/[\s,]+/).map(x => x.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/[/:?#].*$/, '').replace(/^www\./, '')).filter(Boolean))];
  $('qtBlockTxt').value = list.join('\n');
  chrome.storage.local.set({ qtBlock: list }, flash);
});
$('resetFloat').onclick = () => chrome.storage.local.set({ floatRect: null, floatRect2: null }, flash);

// ---------- 辨識模型清單(v1.22.0:models.json 線上清單 + 自訂模型,由背景讀取合併) ----------
let CAT = { asr: MODELS.map(name => ({ name, note: MODEL_NOTE[name] })) };
let speechVer;          // speech.cpp 版本:undefined 還沒查到 / null 沒有安裝
let lastReady = [];
const catEntry = n => CAT.asr.find(e => e.name === n) || {};
const modelNames = (extra = []) => [...new Set([...CAT.asr.map(e => e.name), ...extra])];
const verGe = (a, b) => lcVerCmp(a, b || '0') >= 0;
function labelModels(ready = lastReady) {
  lastReady = ready;
  [...$('model').options].forEach(o => {
    const e = catEntry(o.value), note = e.note || MODEL_NOTE[o.value];
    let mark = '';
    if (e.kind === 'speech') {
      if (speechVer) mark = verGe(speechVer, e.min) ? ' ✓已安裝' : ' ⚠需更新 speech.cpp';
      else if (speechVer === undefined && ready.includes(o.value)) mark = ' ✓已安裝';
    } else if (ready.includes(o.value)) mark = ' ✓已下載';
    o.textContent = o.value + (note ? `(${note})` : '') + mark;
  });
}
// 依選的模型顯示 Haas 的選項與 speech.cpp 狀態
function modelRows() {
  const e = catEntry($('model').value);
  $('haasRow').style.display = e.keywords ? '' : 'none';
  $('haasModeRow').style.display = e.modes ? '' : 'none';
  $('speechRow').style.display = e.kind === 'speech' ? '' : 'none';
  speechShow();
}
$('model').addEventListener('change', modelRows);
function speechShow() {
  const e = catEntry($('model').value), st = $('speechState');
  if (e.kind !== 'speech') return;
  if (speechVer === undefined) { st.className = 'msg'; st.textContent = '檢查中…'; return; }
  if (!speechVer) { st.className = 'msg bad'; st.textContent = '尚未安裝:按右邊的按鈕安裝(需要 Vulkan 顯示卡驅動)'; return; }
  const ok = verGe(speechVer, e.min);
  st.className = ok ? 'msg' : 'msg bad';
  st.textContent = `已安裝 ${speechVer}` + (ok ? '' : `;${e.id} 需要 ${e.min} 以上,請按右邊的按鈕更新`
    + (e.fallback ? `(更新前暫用 ${e.fallback})` : ''));
  labelModels();
}
async function speechCheck() {
  const r = await chrome.runtime.sendMessage({ type: 'nativeCmd', msg: { cmd: 'speech_info' } }).catch(() => null);
  if (r && r.ok) { speechVer = r.installed ? (r.version || '0') : null; speechShow(); labelModels(); }
}
$('speechUpd').onclick = async () => {
  const e = catEntry($('model').value), st = $('speechState');
  const r = await chrome.runtime.sendMessage({ type: 'nativeCmd', msg: { cmd: 'speech_update', pull: [e.id || 'haas-ja-v1.5'] } });
  st.className = r && r.ok ? 'msg' : 'msg bad';
  st.textContent = r && r.ok ? '已開啟更新視窗;完成後回到這一頁會自動重新檢查,字幕下次開始時就會使用新版'
    : '無法開啟更新視窗:' + ((r && r.error) || '服務啟動器沒有回應');
};
// 更新視窗關掉、回到設定頁時重新檢查版本
document.addEventListener('visibilitychange', () => { if (!document.hidden && $('speechRow').style.display !== 'none') speechCheck(); });

function catShow() {
  const when = CAT.checkedAt ? ',上次檢查 ' + new Date(CAT.checkedAt).toLocaleString() : '';
  $('catState').textContent = CAT.updated ? `${CAT.source === 'remote' ? '線上清單' : '內附清單'} ${CAT.updated}${when}` : '';
  const m = $('customMsg');
  m.querySelector('.err')?.remove();
  if (CAT.errors && CAT.errors.length) {
    const d = document.createElement('div'); d.className = 'err'; d.style.color = '#e57373';
    d.textContent = '⚠ ' + CAT.errors.join(';'); m.appendChild(d);
  }
}
async function loadCat() {
  const r = await chrome.runtime.sendMessage({ type: 'modelCat' }).catch(() => null);
  if (r && r.ok) CAT = r;
  const cur = $('model').value;
  setOptions($('model'), modelNames(lastReady), cur);
  labelModels();
  modelRows();
  catShow();
}
$('catCheck').onclick = async () => {
  $('catCheck').disabled = true;
  const r = await chrome.runtime.sendMessage({ type: 'modelCheck' });
  $('catCheck').disabled = false;
  if (!r || !r.ok) { $('catState').className = 'msg bad'; $('catState').textContent = (r && r.error) || '背景沒有回應'; return; }
  $('catState').className = 'msg';
  await loadCat();
  $('catState').textContent += r.changes.length ? ';有更新:' + r.changes.join('、') : ';已是最新';
};
chrome.storage.onChanged.addListener((ch, area) => { if (area === 'local' && ch.customModels) loadCat(); });

// ---------- 翻譯 ----------
$('llamaModels').onclick = async () => {
  const msg = $('testMsg'); msg.className = 'msg'; msg.textContent = '讀取模型清單中…';
  try {
    const r = await fetch(lcTrimUrl($('llamaUrl').value) + '/v1/models', { signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    const ids = (j.data || j.models || []).map(m => m.id || m.name || m.model).filter(Boolean);
    setOptions($('llamaModel'), ids, $('llamaModel').value, true);
    msg.textContent = `找到 ${ids.length} 個模型,請在上方選擇`;
  } catch (e) { msg.className = 'msg bad'; msg.textContent = '無法連線 llama-server:' + e.message; }
};

$('test').onclick = async () => {
  const msg = $('testMsg'); msg.className = 'msg'; msg.textContent = '翻譯中…';
  const t0 = performance.now();
  const r = await chrome.runtime.sendMessage({ type: 'testTranslate', text: $('testText').value });
  const ms = Math.round(performance.now() - t0);
  if (r.ok) msg.textContent = `[${r.by}] ${r.fix ? '校正:' + r.fix + ' / ' : ''}${r.tr || '(未翻譯)'}(${ms} ms)${r.warn ? ' ⚠ ' + r.warn : ''}`;
  else { msg.className = 'msg bad'; msg.textContent = r.error; }
};

// ---------- 提示詞預設說明 ----------
const PRESET_HINT = {
  generic: '使用下方的系統提示詞,帶入前文與術語。適合 Qwen3、Gemma 等通用聊天模型。',
  hymt: '依 HY-MT 官方格式(無系統提示詞,術語干預 + 上下文翻譯),參數 temperature 0.7 / top_p 0.6 / top_k 20 / repeat_penalty 1.05。下方系統提示詞不使用。',
  sakura: '依 Sakura-GalTransl 官方格式(歷史翻譯 + src->dst 術語表),參數 temperature 0.3 / top_p 0.8。只支援日文原文;模型輸出簡體,目標為繁中時會經字幕服務 OpenCC 轉繁體。下方系統提示詞不使用。',
  plamo: '依 PLaMo 3 Translate 官方用法:不使用提示詞,目標語言、原文語言與術語表放在 chat_template_kwargs,前文以原文 / 譯文對話紀錄傳入;temperature 0,並帶停止符號。需 llama.cpp b11455 以上(支援 plamo3 斷詞器)。下方系統提示詞不使用。',
  correct: '一次呼叫同時「修正 Whisper 錯字」與翻譯,字幕顯示校正後原文,歷史面板保留 Whisper 原文對照。需通用模型(建議 Qwen3-8B),翻譯專用模型做不到校正。下方提示詞會當成翻譯風格補充。'
};
function presetHint() {
  const v = $('llamaPreset').value;
  $('presetHint').textContent = PRESET_HINT[v] || '';
}
$('llamaPreset').addEventListener('change', presetHint);

// ---------- 依引擎 / API 類型顯示對應欄位 ----------
function showEngine() {
  const e = $('engine').value, p = $('apiProvider').value;
  document.querySelectorAll('.eng').forEach(d => d.classList.toggle('on', d.dataset.eng.split(' ').includes(e)));
  // 翻譯不是本機 AI、但其他功能有用到:本機 AI 的設定(模型資料夾、啟動方式)也要看得到
  const others = [['chatEngine', '聊天室翻譯'], ['qtEngine', '輸入 / 選取翻譯'], ['segAi', '斷句', 'segMode', 'ai'], ['fixAi', '校正', 'fixMode', 'ai'], ['recheckMode', '聽音重新辨識'], ['termAi', '名詞搜尋']]
    .filter(([id, , on, v]) => $(id).value === 'llama' && (!on || $(on).value === v)).map(x => x[1]);
  // 只有名詞搜尋(預設就是本機 AI)時,有設定模型資料夾才顯示,免得沒用本機 AI 的人看到一堆欄位
  const extra = e !== 'llama' && (others.some(x => x !== '名詞搜尋') || (others.length > 0 && !!$('llamaModelDir').value.trim()));
  if (extra) document.querySelectorAll('.eng[data-eng="llama"]').forEach(d => d.classList.add('on'));
  $('llamaOtherUse').style.display = extra ? '' : 'none';
  $('llamaOtherUse').textContent = extra ? `翻譯目前不是用本機 AI,以下設定給 ${others.join('、')} 使用。` : '';
  document.querySelectorAll('.prov').forEach(d => d.classList.toggle('on', d.dataset.prov === p));
  const preset = e === 'api' ? $('apiPreset').value : $('llamaPreset').value;
  $('promptRow').style.opacity = (preset === 'generic' || preset === 'correct') ? 1 : 0.4;
}
['engine', 'apiProvider', 'apiPreset', 'llamaPreset', 'chatEngine', 'qtEngine', 'segMode', 'segAi', 'fixMode', 'fixAi', 'recheckMode', 'termAi'].forEach(id => $(id).addEventListener('change', showEngine));
$('apiService').addEventListener('change', () => {
  const v = $('apiService').value;
  if (!v) return;
  $('apiBase').value = v;
  chrome.storage.local.set({ apiBase: v }, flash);
});
document.querySelectorAll('.apiList').forEach(b => b.onclick = async () => {
  const msg = $('testMsg'); msg.className = 'msg'; msg.textContent = '讀取模型清單中…';
  const r = await chrome.runtime.sendMessage({ type: 'apiModels' });
  if (!r.ok) { msg.className = 'msg bad'; msg.textContent = '讀取失敗:' + r.error; return; }
  const dl = $('apiModelList'); dl.textContent = '';
  for (const id of r.list) { const o = document.createElement('option'); o.value = id; dl.appendChild(o); }
  msg.textContent = `找到 ${r.list.length} 個模型,點模型欄位即可從清單選擇`;
});

// ---------- 本地 AI 啟動 / 關閉 ----------
async function llamaBtn(type, busy) {
  const msg = $('llamaMsg'); msg.className = 'msg'; msg.textContent = busy;
  const r = await chrome.runtime.sendMessage({ type });
  msg.className = r.ok ? 'msg' : 'msg bad';
  msg.textContent = r.ok ? r.text : r.error;
}
$('llamaStartBtn').onclick = () => llamaBtn('llamaStart', '啟動中,等待模型載入…').then(() => llamaPoll(true));
$('llamaStopBtn').onclick = () => llamaBtn('llamaStop', '關閉中…').then(() => llamaPoll(true));
// 本機 AI 程式:選了就填入預設位址;位址符合哪個程式就顯示哪個
$('llamaKind').addEventListener('change', () => {
  const v = $('llamaKind').value;
  if (!v) return;
  $('llamaUrl').value = v;
  $('llamaUrl').dispatchEvent(new Event('change'));
});
function llamaKindShow() {
  const u = lcTrimUrl($('llamaUrl').value.trim()).replace(/\/v1$/, '').replace('localhost', '127.0.0.1');
  $('llamaKind').value = [...$('llamaKind').options].some(o => o.value === u) ? u : '';
}
$('llamaUrl').addEventListener('input', llamaKindShow);
$('llamaUrl').addEventListener('change', llamaKindShow);
// ---------- 本地 AI 狀態:每個 llama-server 一列(翻譯用 / 斷句 / 校正用),可個別啟動、關閉、開記錄 ----------
const SLOT_LOG = n => n === 1 ? 'llama.log' : `llama${n}.log`;
const fnNames = fns => fns.map(k => LC_LLAMA_FN[k]).join('、');
const slotName = s => s.fns && s.fns.length ? fnNames(s.fns) : s.slot === 1 ? '翻譯用 AI' : '斷句 / 校正用 AI';
const modelLabel = m => { const [f, ctx] = String(m || '').split('#ctx=');
  return f.split('|').map((x, i) => i ? '聲音模組 ' + x : x).join(' + ') + (ctx ? `,context ${ctx}` : ''); };
function slotText(s) {
  const who = s.ours ? '擴充功能啟動' : '不是擴充功能啟動的';
  if (s.starting) return ['run', `啟動中,載入模型…(連接埠 ${s.port})`];
  if (s.health === 'ok' || s.health === 'loading') {
    const st = s.health === 'ok' ? '✓ 執行中' : '載入模型中…';
    let t = `${st}(連接埠 ${s.port},${who}` + (s.ours && s.model ? `;模型 ${modelLabel(s.model)}` : '') + ')';
    if (s.ours && s.want && s.model && s.model !== s.want) t += `  ⚠ 跟設定的 ${modelLabel(s.want)} 不同,按「啟動」會換過去`;
    return [s.health === 'ok' ? 'ok' : 'run', t];
  }
  return [s.used || !(s.fns && s.fns.length) ? 'off' : 'lazy', `未執行(連接埠 ${s.port})` + (s.used ? ';開始字幕時會自動啟動' : s.fns && s.fns.length ? ';用到時才啟動' : '')];
}
const slotRows = {};
function slotRow(n) {
  if (slotRows[n]) return slotRows[n];
  const d = document.createElement('div'); d.className = 'row';
  const l = document.createElement('label');
  const st = document.createElement('span'); st.className = 'msg'; st.style.flex = '1';
  const mk = (txt, cls, fn) => { const b = document.createElement('button'); b.textContent = txt; if (cls) b.className = cls; b.onclick = fn; return b; };
  const say = (r, ok) => { st.className = r.ok ? 'msg' : 'msg bad'; st.textContent = r.ok ? (r.text || ok) : r.error; };
  const start = mk('啟動', '', async () => {
    st.className = 'msg'; st.textContent = '啟動中,等待模型載入…';
    say(await chrome.runtime.sendMessage({ type: 'llamaStart', slot: n }), '已啟動'); llamaPoll(true);
  });
  const stop = mk('關閉', 'gray', async () => {
    st.className = 'msg'; st.textContent = '關閉中…';
    say(await chrome.runtime.sendMessage({ type: 'llamaStop', slot: n }), '已關閉'); llamaPoll(true);
  });
  const log = mk('記錄', 'gray', async () => {
    const r = await chrome.runtime.sendMessage({ type: 'nativeCmd', msg: { cmd: 'open_llama_log', slot: n } });
    if (!r.ok) { st.className = 'msg bad'; st.textContent = r.error || `還沒有記錄(內建啟動過才會有 server\\${SLOT_LOG(n)})`; }
  });
  log.title = 'server\\' + SLOT_LOG(n);
  d.append(l, st, start, stop, log);
  $('llamaSlots').appendChild(d);
  return (slotRows[n] = { d, l, st, busy: () => /中…$/.test(st.textContent) });
}
let llamaPollT = null;
async function llamaPoll(force) {
  clearTimeout(llamaPollT);
  if (!document.hidden && $('llamaAutoStart').checked) {
    const r = await chrome.runtime.sendMessage({ type: 'llamaStatus', force: !!force }).catch(() => null);
    const seen = new Set();
    for (const s of (r && r.ok && r.slots) || []) {
      seen.add(s.slot);
      const row = slotRow(s.slot);
      row.d.style.display = ''; row.l.textContent = slotName(s);
      if (row.busy() && !s.starting && !force) continue;   // 按鈕回報結果前不要蓋掉「啟動中…」
      const [k, t] = slotText(s);
      row.st.className = k === 'off' ? 'msg bad' : 'msg';
      row.st.style.color = k === 'ok' ? '#8bc34a' : '';
      row.st.textContent = t;
    }
    for (const n in slotRows) if (!seen.has(Number(n))) slotRows[n].d.style.display = 'none';
  }
  else for (const n in slotRows) slotRows[n].d.style.display = 'none';   // 沒勾「自動啟動本地 AI」:不顯示
  llamaPollT = setTimeout(llamaPoll, 4000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) llamaPoll(true); });
['llamaAutoStart', 'llamaLaunch', 'llamaModelFile', 'llamaStepFile', 'recheckMmproj', 'llamaUrl', 'translate', 'engine',
 'segMode', 'segAi', 'segFile', 'fixMode', 'fixAi', 'fixFile', 'recheckMode', 'recheckFile', 'chatTr', 'chatEngine', 'chatLlamaSrc', 'qtEngine', 'qtLlamaSrc']
  .forEach(id => $(id) && $(id).addEventListener('change', () => setTimeout(() => { llamaPoll(true); planShow(); }, 300)));

// ---------- 會用到哪些模型、共多大(v1.29.0) ----------
let MODELS_SIZE = {}, GPU = null;
async function planShow() {
  const set = await lcLoad(), box = $('llamaPlan');
  if (!lcLlamaOwn(set)) { box.textContent = '尚未選擇模型'; box.style.color = ''; return; }
  const plan = lcLlamaPlan(set), port = (() => { try { return Number(new URL(set.llamaUrl).port) || 80; } catch { return 8080; } })();
  let sum = 0;
  const L = plan.slots.filter(s => s.fns.length && s.file).map(s => {
    const mm = set.recheckMmproj && plan.use.recheck === s.slot ? MODELS_SIZE[set.recheckMmproj] || 0 : 0;
    const size = (MODELS_SIZE[s.file] || 0) + mm;
    sum += size ? size + 0.8 * (1 << 30) : 0;   // context 等另外約 0.8 GB
    return `‧ ${s.file}${size ? `(${fmtGB(size)}${mm ? ',含聲音模組' : ''})` : ''}:${fnNames(s.fns)}(連接埠 ${port + s.slot - 1}${s.auto ? '' : ',用到時才啟動'})`;
  });
  if (!L.length) { box.textContent = '目前沒有功能用到本機 AI'; box.style.color = ''; return; }
  const g = GPU && GPU.length ? GPU.reduce((a, b) => b.total > a.total ? b : a) : null, cap = g ? g.total * (1 << 20) : 0;
  const n = L.length;
  if (sum) L.push(`全部同時執行約需 ${fmtGB(sum)} 顯示卡記憶體(估計)` + (g ? `;${g.name} 共 ${fmtGB(cap)},還要留給語音辨識模型` : ''));
  const over = cap && sum > cap, tight = cap && sum > cap - 3 * (1 << 30);
  if (over || tight) L.push(over ? '⚠ 超過顯示卡記憶體:放不下的會改用 CPU 跑,會很慢;請讓幾個功能共用同一個模型,或選較小的模型'
    : '⚠ 剩下的記憶體不多,跟語音辨識模型一起跑可能放不下');
  box.style.color = over ? '#ef9a9a' : tight ? '#e0a000' : '';
  box.textContent = `${n} 個 llama-server:\n` + L.join('\n');
}
chrome.runtime.sendMessage({ type: 'nativeCmd', msg: { cmd: 'gpu_info' } }).then(r => { if (r && r.ok) { GPU = r.gpus; planShow(); } }).catch(() => {});

// ---------- 內建啟動:啟動方式、模型資料夾、下載 llama-server ----------
function llamaLaunchShow() {
  const b = $('llamaLaunch').value === 'builtin';
  $('llamaBuiltinBox').style.display = b ? '' : 'none';
  $('llamaCmdBox').style.display = b ? 'none' : '';
  llamaOwnShow();
}
// 自動啟動 + 內建啟動:擴充功能只載入下面選的模型,上面的「模型」用不到,藏起來避免兩邊不一致
const llamaOwn = () => $('llamaAutoStart').checked && $('llamaLaunch').value === 'builtin';
function llamaOwnShow() {
  const own = llamaOwn(), f = $('llamaModelFile').value;
  $('llamaModelRow').style.display = own ? 'none' : '';
  $('llamaModels').style.display = own ? 'none' : '';
  $('llamaModelEffRow').style.display = own ? '' : 'none';
  $('llamaModelEff').textContent = own ? '實際使用:下面「啟動時載入的模型」' + (f ? '(' + f + ')' : '(尚未選擇)') : '';
}
// 翻譯實際用的本機 AI 模型名稱(斷句、校正的模型空白時也跟這個相同)
const llamaModelNow = () => llamaOwn() && $('llamaModelFile').value ? lcLlamaModelName($('llamaModelFile').value) : $('llamaModel').value;
['llamaAutoStart', 'llamaModelFile', 'llamaStepFile'].forEach(id => $(id).addEventListener('change', () => { llamaOwnShow(); stepShow(); }));
$('llamaLaunch').addEventListener('change', () => { llamaLaunchShow(); stepShow(); if ($('llamaLaunch').value === 'builtin') { llamaScan(); llamaDlInfo(); } });

const fmtGB = n => n >= 1 << 30 ? (n / (1 << 30)).toFixed(1) + ' GB' : Math.round(n / (1 << 20)) + ' MB';
const STEP_FIRST = '(跟「斷句 / 校正用的模型」相同)';
async function llamaScan() {
  const dir = $('llamaModelDir').value.trim(), sel = $('llamaModelFile'), msg = $('llamaScanMsg');
  if (!dir) { msg.textContent = ''; return; }
  msg.textContent = '讀取模型資料夾中…';
  const r = await chrome.runtime.sendMessage({ type: 'nativeCmd', msg: { cmd: 'llama_models', dir } });
  if (!r.ok) { msg.textContent = r.error; return; }
  // 同一份清單放進所有選模型的選單;目前選的檔案不在資料夾裡時也留著
  MODELS_SIZE = Object.fromEntries([...r.models, ...(r.mmproj || [])].map(m => [m.file, m.size]));
  const fill = (e, first, list, pre = '') => {
    const v = e.value;
    if (first !== null) { e.textContent = ''; e.add(new Option(first, '')); }
    let g = e;
    if (pre) {   // 聊天室、輸入 / 選取翻譯:原本的選項保留,模型另外一組
      e.querySelector('optgroup')?.remove();
      [...e.options].filter(o => o.value.startsWith(pre)).forEach(o => o.remove());
      g = document.createElement('optgroup'); g.label = '模型資料夾裡的模型'; e.appendChild(g);
    }
    for (const m of list) g.appendChild(new Option(`${m.file}(${fmtGB(m.size)})`, pre + m.file));
    if (v && ![...e.options].some(o => o.value === v)) g.appendChild(new Option(v.slice(pre.length) + '(找不到檔案)', v));
    e.value = v;
  };
  fill(sel, r.models.length ? '(請選擇)' : '(資料夾裡沒有 .gguf)', r.models);
  fill($('llamaStepFile'), '(跟翻譯相同)', r.models);
  for (const id of ['segFile', 'fixFile', 'recheckFile', 'termFile', 'histFixFile']) fill($(id), id === 'histFixFile' ? '(跟校正相同)' : STEP_FIRST, r.models);
  fill($('recheckMmproj'), '(不使用)', r.mmproj || []);
  for (const id of ['chatLlamaSrc', 'qtLlamaSrc']) fill($(id), null, r.models, 'file:');
  chatModelShow(); planShow();
  llamaOwnShow();
  stepShow();
  msg.textContent = r.models.length ? `找到 ${r.models.length} 個模型。顯示卡記憶體要放得下模型大小再加約 1 GB,另外還要留給 Whisper。` : '';
}
$('llamaModelDir').addEventListener('change', llamaScan);
$('llamaScan').onclick = llamaScan;

let dlTimer = null;
async function llamaDlInfo() {
  const r = await chrome.runtime.sendMessage({ type: 'nativeCmd', msg: { cmd: 'llama_info' } });
  const msg = $('llamaDlMsg');
  if (!r.ok) { msg.textContent = r.error; return; }
  const dl = r.dl, running = dl && dl.state === 'run' && Date.now() / 1000 - dl.at < 60;
  const own = $('llamaExe').value.trim();
  let t = own ? `使用自訂:${own}(「下載 / 更新」只會更新內建的版本,不影響這個)`
    : r.exists ? `已安裝 ${r.tag || ''}${r.kind ? '(' + r.kind + ')' : ''}:${r.exe}` : '尚未下載 llama-server(按「下載 / 更新」,約 200~700 MB,依顯示卡選 CUDA / Vulkan / CPU 版)';
  if (running) t = dl.text;
  else if (dl && dl.state === 'error' && Date.now() / 1000 - dl.at < 600) t = '✗ ' + dl.text + '\n' + t;
  else if (dl && dl.state === 'done' && Date.now() / 1000 - dl.at < 600) t = '✓ ' + dl.text;
  msg.textContent = t; msg.style.whiteSpace = 'pre-line';
  $('llamaDl').disabled = !!running;
  clearTimeout(dlTimer);
  if (running) dlTimer = setTimeout(llamaDlInfo, 1000);
}
$('llamaExe').addEventListener('change', llamaDlInfo);
$('llamaDl').onclick = async () => {
  $('llamaDl').disabled = true;
  const r = await chrome.runtime.sendMessage({ type: 'nativeCmd', msg: { cmd: 'llama_download' } });
  if (!r.ok) { $('llamaDlMsg').textContent = r.error; $('llamaDl').disabled = false; return; }
  setTimeout(llamaDlInfo, 500);
};

// ---------- 初始化 ----------
(async () => {
  const set = await lcLoad();
  setOptions($('model'), MODELS, set.model);
  labelModels();
  if (set.dict) setOptions($('dict'), [], set.dict, true);
  if (set.llamaModel) setOptions($('llamaModel'), [], set.llamaModel, true);
  if (set.llamaModelFile) setOptions($('llamaModelFile'), [], set.llamaModelFile, true);
  if (set.llamaStepFile) setOptions($('llamaStepFile'), [], set.llamaStepFile, true);
  if (set.recheckMmproj) setOptions($('recheckMmproj'), [], set.recheckMmproj, true);
  for (const id of ['segFile', 'fixFile', 'recheckFile']) $(id).add(new Option(STEP_FIRST, ''));
  for (const id of ['segFile', 'fixFile', 'recheckFile', 'termFile', 'histFixFile']) if (set[id]) setOptions($(id), [], set[id], true);
  for (const id of ['chatLlamaSrc', 'qtLlamaSrc']) if (lcSrcFile(set[id])) $(id).add(new Option(lcSrcFile(set[id]), set[id]));
  bind(set);
  llamaKindShow();
  stepShow();
  $('llamaLaunch').value = set.llamaLaunch || (set.llamaCmd.trim() ? 'cmd' : 'builtin');   // 舊設定有填啟動指令的沿用
  llamaLaunchShow();
  // 不管翻譯用什麼引擎都要讀:其他功能也能選資料夾裡的模型(v1.29.0)
  if ($('llamaLaunch').value === 'builtin' && ($('llamaModelDir').value.trim() || set.engine === 'llama')) { llamaScan(); llamaDlInfo(); }
  planShow();
  presetHint();
  chatGoogleHint();
  chatModelShow();
  await loadCat();
  speechCheck();
  $('apiService').value = [...$('apiService').options].some(o => o.value === set.apiBase) ? set.apiBase : '';
  showEngine();
  // 直接開字典頁:字典編輯器(dict-editor.js)排在後面載入,設定很快讀完時還沒準備好,等頁面的程式都載入完再切換
  if (location.hash === '#dicts') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => showPage('dicts'));
    else showPage('dicts');
  } else if (location.hash === '#volume') $('volume').scrollIntoView();   // 工具列選單的「固定音量設定」
  probe();
  llamaPoll(true);
})();
$('engine').addEventListener('change', () => { if ($('engine').value === 'llama' && $('llamaLaunch').value === 'builtin') { llamaScan(); llamaDlInfo(); } });

// ---------- 斷句與校正(v1.18.0) ----------
const SEG_HINT = {
  off: '跟原本一樣:講話停頓就切成一句,最快,但一句話中間停頓會被切成兩半。',
  rule: '不用 AI:片段結尾看起來還沒講完(助詞、て形、逗號、連接詞)就等下一段接起來再翻譯。',
  ai: '先用規則判斷要等多久,再交給 AI 把片段重組成完整的句子(合併被切斷的、分開擠在一起的)。AI 失敗時改用規則斷句。'
};
// 內建啟動時斷句 / 校正實際用的模型檔(空白 = 跟翻譯同一個)
const ownStepFile = () => { const f = $('llamaStepFile').value; return f && f !== $('llamaModelFile').value ? f : ''; };
// k = seg / fix / recheck:內建啟動時那個功能實際用的模型檔
const ownFile = k => $(k + 'File').value || $('llamaStepFile').value || $('llamaModelFile').value;
function stepKey(ai, model, url, k) {
  // 實際會用到的 AI 與模型(空白 = 跟翻譯相同)
  if (ai === 'llama' && llamaOwn()) return k && ownFile(k) !== $('llamaModelFile').value ? 'llama|file|' + ownFile(k) : lcAiKey('llama', $('llamaUrl').value, llamaModelNow());
  if (ai === 'llama') return lcAiKey(ai, (url || '').trim() || $('llamaUrl').value, (model || '').trim() || llamaModelNow());
  const p = $('apiProvider').value;
  return lcAiKey('api', p, (model || '').trim() || $(lcApiModelKey(p)).value);
}
function stepShow() {
  const seg = $('segMode').value, fix = $('fixMode').value, eng = $('engine').value;
  $('segModeHint').textContent = SEG_HINT[seg] || '';
  document.querySelectorAll('.segOn').forEach(d => d.style.display = seg === 'off' ? 'none' : '');
  document.querySelector('.segAiBox').style.display = seg === 'ai' ? '' : 'none';
  document.querySelectorAll('.fixAiBox').forEach(d => d.style.display = fix === 'ai' ? '' : 'none');
  // 內建啟動:本機 AI 的模型改用「斷句 / 校正用的模型」,藏起模型、位址欄位
  const own = llamaOwn();
  document.querySelector('.histOwn').style.display = own && $('histFix').value === 'end' ? '' : 'none';   // 修正歷史紀錄(v2.5.0)
  // 聽音重新辨識
  const rc = $('recheckMode').value;
  document.querySelector('.recheckBox').style.display = rc === 'off' ? 'none' : '';
  document.querySelectorAll('.recheckLlama').forEach(d => d.style.display = rc === 'llama' && !own ? '' : 'none');
  document.querySelector('.recheckOwn').style.display = rc === 'llama' && own ? '' : 'none';
  document.querySelector('.recheckGemini').style.display = rc === 'gemini' ? '' : 'none';
  for (const k of ['seg', 'fix']) {
    const isLlama = $(k + 'Ai').value === 'llama';
    document.querySelector('.' + k + 'Llama').style.display = isLlama && !own ? '' : 'none';
    document.querySelectorAll('.' + k + 'Pick').forEach(d => d.style.display = isLlama && own ? 'none' : '');
    const o = document.querySelector('.' + k + 'Own');
    o.style.display = isLlama && own ? '' : 'none';
  }
  // 說明會怎麼呼叫:同一個通用模型自動合併;純翻譯模型不能做斷句、校正
  const msgs = [];
  const preset = eng === 'api' ? $('apiPreset').value : $('llamaPreset').value;
  const general = preset === 'generic' || preset === 'correct';
  const trKey = eng === 'llama' ? lcAiKey('llama', $('llamaUrl').value, llamaModelNow())
    : eng === 'api' ? stepKey(eng, '', '') : eng;
  const segKey = seg === 'ai' ? stepKey($('segAi').value, $('segModel').value, $('segUrl').value, 'seg') : '';
  const fixKey = fix === 'ai' ? stepKey($('fixAi').value, $('fixModel').value, $('fixUrl').value, 'fix') : '';
  const PURE = { hymt: 'HY-MT', sakura: 'Sakura', plamo: 'PLaMo 3 Translate' };
  for (const [k, name] of [[segKey, '斷句'], [fixKey, '校正']]) {
    if (k && k === trKey && !general) msgs.push(`⚠ ${name}跟翻譯用同一個模型,但翻譯設定是純翻譯模型(${PURE[preset] || preset}),做不到${name};`
      + (own && k.startsWith('llama|') ? `請替${name}選一個通用模型(Qwen、Gemma 等)。` : `請替${name}選一個通用模型(Qwen3、Gemma 等)。`));
  }
  // 斷句 / 校正用的模型本身是純翻譯模型
  for (const [k, name] of [[segKey, '斷句'], [fixKey, '校正']])
    if (k.startsWith('llama|file|') && /plamo|hy-?mt|sakura/i.test(k.split('|')[2])) msgs.push(`⚠ ${name}選的看起來是純翻譯模型,做不到${name};請改選通用模型(Qwen、Gemma 等)。`);
  if (segKey && fixKey && segKey === fixKey) msgs.push('斷句與校正用同一個模型:合併成一次呼叫。');
  if (segKey && segKey === trKey && general && (!fixKey || fixKey === segKey)) msgs.push('斷句' + (fixKey ? '、校正' : '') + '與翻譯用同一個通用模型:全部合併成一次呼叫。');
  else if (fixKey && fixKey === trKey && general) msgs.push('校正與翻譯用同一個通用模型:合併成一次呼叫(校正+翻譯)。');
  // 同一個本機 AI 位址換不同模型:llama-server router 一次只載入一個模型時會一直切換
  const lu = lcTrimUrl($('llamaUrl').value);
  for (const k of [segKey, fixKey]) {
    if (k.startsWith('llama|' + lu + '|') && eng === 'llama' && k !== trKey) {
      msgs.push('⚠ 同一個本機 AI 位址要用兩個不同的模型:llama-server router 模式若一次只載入一個模型(--models-max 1)會一直切換、非常慢;'
        + '請把 --models-max 設成 2 以上(顯示卡記憶體要放得下),或另開一個本機 AI 填在「本機 AI 位址」。');
      break;
    }
  }
  if (fix === 'ai' && $('histFix').value === 'end' && own && /plamo|hy-?mt|sakura/i.test($('histFixFile').value)) msgs.push('⚠ 修正歷史紀錄選到純翻譯模型,會改用校正的模型;請選通用模型(Qwen、Gemma 等)。');
  if (rc === 'llama' && own && !$('recheckMmproj').value)
    msgs.push('⚠ 聽音重新辨識(本機):請在上方內建啟動選「聲音模組(mmproj)」,並替聽音重新辨識選能聽聲音的模型(例如 Gemma 4 E4B)。');
  if (rc === 'llama' && own && $('recheckMmproj').value && /plamo|hy-?mt|sakura/i.test(ownFile('recheck')))
    msgs.push('⚠ 聽音重新辨識選到純翻譯模型,請選能聽聲音的通用模型(例如 Gemma 4 E4B)。');
  if (rc === 'gemini' && !$('apiKeyGemini').value.trim())
    msgs.push('⚠ 聽音重新辨識(Gemini):請先在上方雲端 API 填 Gemini API Key。');
  if (rc === 'gemini' && !$('recheckGeminiModel').value.trim() && !$('apiModelGemini').value.trim())
    msgs.push('⚠ 聽音重新辨識(Gemini):請填 Gemini 模型。');
  $('stepHint').textContent = [...new Set(msgs)].join('\n');
  useShow();
}
['segMode', 'fixMode', 'histFix', 'histFixFile', 'segAi', 'fixAi', 'segModel', 'fixModel', 'segUrl', 'fixUrl', 'engine', 'llamaPreset', 'apiPreset',
 'segFile', 'fixFile', 'recheckFile', 'recheckMode', 'recheckGeminiModel', 'apiKeyGemini', 'recheckMmproj',
 'apiProvider', 'llamaModel', 'llamaUrl', 'apiModelOpenai', 'apiModelClaude', 'apiModelGemini']
  .forEach(id => { $(id).addEventListener('change', stepShow); $(id).addEventListener('input', stepShow); });
document.querySelectorAll('.stepList').forEach(b => b.onclick = async () => {
  const step = b.dataset.step, ai = $(step + 'Ai').value;
  const msg = $(step + 'ListMsg'); msg.className = 'msg'; msg.textContent = '讀取模型清單中…';
  let ids = [];
  try {
    if (ai === 'llama') {
      const base = lcTrimUrl($(step + 'Url').value.trim() || $('llamaUrl').value);
      const j = await (await fetch(base + '/v1/models', { signal: AbortSignal.timeout(8000) })).json();
      ids = (j.data || j.models || []).map(m => m.id || m.name || m.model).filter(Boolean);
    } else {
      const r = await chrome.runtime.sendMessage({ type: 'apiModels' });
      if (!r.ok) throw new Error(r.error);
      ids = r.list;
    }
  } catch (e) {
    msg.className = 'msg bad';
    msg.textContent = '讀取失敗:' + e.message + (ai === 'llama' ? '(本機 AI 要先開著才讀得到;也可以直接輸入模型名稱)' : '');
    return;
  }
  const dl = $(step + 'ModelList'); dl.textContent = '';
  for (const id of ids) { const o = document.createElement('option'); o.value = id; dl.appendChild(o); }
  msg.textContent = `找到 ${ids.length} 個模型,點「斷句 / 校正」的模型欄位即可選擇`;
});

// ---------- 字幕存檔(v1.20.0) ----------
async function archInfo() {
  const r = await chrome.runtime.sendMessage({ type: 'archInfo', dir: $('archiveDir').value.trim() });
  const m = $('archMsg');
  if (!r || !r.ok) { m.className = 'msg bad'; m.textContent = (r && r.error) || '讀取失敗'; return; }
  m.className = 'msg';
  m.textContent = r.exists ? `${r.path}:共 ${r.sessions} 場,${(r.bytes / 1048576).toFixed(1)} MB` : `${r.path}(還沒有存檔)`;
}
$('archOpen').onclick = async () => {
  const r = await chrome.runtime.sendMessage({ type: 'archOpen' });
  if (!r || !r.ok) { $('archMsg').className = 'msg bad'; $('archMsg').textContent = (r && r.error) || '開啟失敗'; }
};
$('archBrowse').onclick = () => chrome.tabs.create({ url: chrome.runtime.getURL('archive.html') });
$('archiveDir').addEventListener('change', () => setTimeout(archInfo, 300));
setTimeout(archInfo, 800);   // 等設定值載入後再讀

// ---------- 名詞搜尋 AI(v1.20.0 整理的 AI 設定,v1.27.0 改給名詞搜尋) ----------
function sumShow() {
  const own = $('termAi').value === 'llama' && llamaOwn();
  document.querySelectorAll('.sumLlama').forEach(d => d.style.display = $('termAi').value === 'llama' && !own ? '' : 'none');
  document.querySelectorAll('.sumOwn').forEach(d => d.style.display = own ? '' : 'none');
  document.querySelectorAll('.sumApi').forEach(d => d.style.display = $('termAi').value === 'api' ? '' : 'none');
  const step = ownStepFile() || $('llamaModelFile').value, sf = $('termFile').value;
  const other = sf && sf !== step;
  document.querySelectorAll('.sumFileOpt').forEach(d => d.style.display = own && other ? '' : 'none');
  let port = 8080;
  try { port = Number(new URL($('llamaUrl').value).port) || 80; } catch {}
  $('sumOwnText').textContent = other
    ? `實際使用:${sf}(${$('termSeparate').checked ? '另外啟動在連接埠 ' + (port + 2) : '搜尋時暫時換掉連接埠 ' + (port + 1) + ' 的模型'})`
    : '實際使用:內建啟動的「斷句 / 校正用的模型」' + (step ? `(${step}${ownStepFile() ? '' : ',跟翻譯相同'})` : '(尚未選擇)');
  if (own && /plamo|hy-?mt|sakura/i.test(other ? sf : step)) $('sumOwnText').textContent += '  ⚠ 這是純翻譯模型,做不到名詞搜尋';
}
['termAi', 'llamaAutoStart', 'llamaLaunch', 'llamaModelFile', 'llamaStepFile', 'termFile', 'termSeparate', 'llamaUrl']
  .forEach(id => $(id).addEventListener('change', sumShow));
setTimeout(sumShow, 800);

