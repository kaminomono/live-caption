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

function bind(set) {
  for (const k of Object.keys(LC_DEFAULTS)) {
    const e = $(k); if (!e) continue;
    if (e.type === 'checkbox') e.checked = !!set[k]; else e.value = set[k];
    e.addEventListener('change', () => {
      let v = e.type === 'checkbox' ? e.checked : e.type === 'number' ? Number(e.value) : e.value;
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
  const eng = ce === 'same' ? ($('translate').checked ? $('engine').value : 'google') : ce;
  $('chatLlamaRow').style.display = eng === 'llama' ? '' : 'none';
  $('chatLlamaCustom').style.display = eng === 'llama' && $('chatLlamaSrc').value === 'custom' ? '' : 'none';
  $('chatApiRow').style.display = eng === 'api' ? '' : 'none';
  const own = $('llamaLaunch').value === 'builtin';
  const sep = own && $('llamaStepFile').value && $('llamaStepFile').value !== $('llamaModelFile').value;
  $('chatLlamaHint').textContent = $('chatLlamaSrc').value !== 'step' ? ''
    : own ? (sep ? '用「斷句 / 校正用的模型」那個 llama-server(連接埠 +1),不多占顯示卡' : '沒有另外選「斷句 / 校正用的模型」,跟翻譯相同')
      : '用「AI 斷句」填的位址與模型(空白 = 跟翻譯相同)';
}
for (const id of ['chatEngine', 'chatLlamaSrc', 'engine', 'translate', 'llamaLaunch', 'llamaStepFile', 'llamaModelFile'])
  $(id).addEventListener('change', chatModelShow);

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
  e.textContent = `✓ 運作中:模型已載入(${s.device === 'GPU' ? 'NVIDIA 顯示卡' : 'CPU'});這次啟動服務後已分離 ${s.count} 句${when}`;
}
$('sepRecheck').onclick = () => { Srv.close(); probe(); };

// ---------- 上方的模型燈號(v1.25.0):綠 = 已啟動、黃 = 載入中 / 會在開始字幕時載入、紅 = 沒有執行、灰 = 沒有使用 ----------
const LIGHTS = [['asr', '辨識', '轉錄'], ['tr', '翻譯 AI', '翻譯'], ['step', '斷句 / 校正 AI', '斷句與校正'], ['sep', '人聲分離', '轉錄'],
                ['sum', '整理', '整理'], ['chat', '聊天室翻譯', '聊天室']];
for (const [k, name, sec] of LIGHTS) {
  const sp = document.createElement('span'); sp.className = 'lt'; sp.id = 'lt_' + k;
  sp.innerHTML = '<i></i>'; sp.append(name); sp.onclick = () => goSec(sec);
  $('lights').appendChild(sp);
}
function light(k, c, tip) { const e = $('lt_' + k); e.querySelector('i').className = c; e.title = tip; }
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
    // 整理 / 聊天室翻譯(v1.25.1):由背景依設定判斷
    for (const k of ['sum', 'chat']) light(k, ex && ex.ok && ex[k] ? ex[k].c : '', ex && ex.ok && ex[k] ? ex[k].t : '背景沒有回應');
    // 辨識:字幕服務 + 辨識模型
    if (!h) light('asr', 'r', '字幕服務沒有執行');
    else if (h.loaded) light('asr', 'g', `辨識模型已載入:${h.loaded}` + (h.speech_id ? `(${h.speech_id})` : ''));
    else light('asr', 'y', '字幕服務執行中;辨識模型會在開始字幕時載入');
    // 翻譯 AI / 斷句・校正 AI:本機 AI(llama-server)
    const slots = (ls && ls.ok && ls.slots) || [];
    const s1 = slots.find(x => x.slot === 1), s2 = slots.find(x => x.slot === 2);
    if (!$('translate').checked || $('engine').value !== 'llama') light('tr', '', '不是用本機 AI 翻譯' + ($('translate').checked ? `(目前:${$('engine').selectedOptions[0]?.textContent || $('engine').value})` : '(翻譯關閉)'));
    else { const [c, t] = slotLight(s1); light('tr', c, `翻譯用的本機 AI:${t}` + (s1 ? `(連接埠 ${s1.port})` : '')); }
    if (s2) { const [c, t] = slotLight(s2); light('step', c, `斷句 / 校正用的本機 AI:${t}(連接埠 ${s2.port})`); }
    else {
      const used = ($('segMode').value === 'ai' && $('segAi').value === 'llama') || ($('fixMode').value === 'ai' && $('fixAi').value === 'llama');
      light('step', used ? slotLight(s1)[0] : '', used ? `沒有另外選「斷句 / 校正用的模型」,跟翻譯共用同一個本機 AI(${slotLight(s1)[1]})` : '沒有用本機 AI 斷句 / 校正');
    }
    // 人聲分離
    const sm = $('sepMode').value;
    if (sm === 'off') light('sep', '', '人聲分離關閉');
    else if (!h) light('sep', 'r', '字幕服務沒有執行,無法確認');
    else if (!h.sep || !h.sep.installed) light('sep', 'r', '未安裝' + (h.sep && h.sep.reason ? ':' + h.sep.reason : ''));
    else if (h.sep.error) light('sep', 'r', h.sep.error);
    else if (h.sep.device) light('sep', 'g', `模型已載入(${h.sep.device})`);
    else light('sep', 'y', '已安裝;模型會在第一次需要分離時載入');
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
function updShow() {
  chrome.storage.local.get(['updateInfo', 'updateSkip'], o => {
    const cur = chrome.runtime.getManifest().version, info = o.updateInfo || {};
    const newer = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number);
      for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d > 0; } return false; };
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
$('resetFloat').onclick = () => chrome.storage.local.set({ floatRect: null, floatRect2: null }, flash);

// ---------- 辨識模型清單(v1.22.0:models.json 線上清單 + 自訂模型,由背景讀取合併) ----------
let CAT = { asr: MODELS.map(name => ({ name, note: MODEL_NOTE[name] })) };
let speechVer;          // speech.cpp 版本:undefined 還沒查到 / null 沒有安裝
let lastReady = [];
const catEntry = n => CAT.asr.find(e => e.name === n) || {};
const modelNames = (extra = []) => [...new Set([...CAT.asr.map(e => e.name), ...extra])];
function verGe(a, b) {
  const x = String(a).split('.').map(Number), y = String(b || '0').split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return true;
}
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
    const r = await fetch($('llamaUrl').value.replace(/\/+$/, '') + '/v1/models');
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
  document.querySelectorAll('.prov').forEach(d => d.classList.toggle('on', d.dataset.prov === p));
  const preset = e === 'api' ? $('apiPreset').value : $('llamaPreset').value;
  $('promptRow').style.opacity = (preset === 'generic' || preset === 'correct') ? 1 : 0.4;
}
['engine', 'apiProvider', 'apiPreset', 'llamaPreset'].forEach(id => $(id).addEventListener('change', showEngine));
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
  const u = $('llamaUrl').value.trim().replace(/\/+$/, '').replace(/\/v1$/, '').replace('localhost', '127.0.0.1');
  $('llamaKind').value = [...$('llamaKind').options].some(o => o.value === u) ? u : '';
}
$('llamaUrl').addEventListener('input', llamaKindShow);
$('llamaUrl').addEventListener('change', llamaKindShow);
// ---------- 本地 AI 狀態:每個 llama-server 一列(翻譯用 / 斷句 / 校正用),可個別啟動、關閉、開記錄 ----------
const SLOT_NAME = { 1: '翻譯用 AI', 2: '斷句 / 校正用 AI' };
const SLOT_LOG = { 1: 'llama.log', 2: 'llama2.log' };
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
  return ['off', `未執行(連接埠 ${s.port})` + (s.used ? ';開始字幕時會自動啟動' : '')];
}
const slotRows = {};
function slotRow(n) {
  if (slotRows[n]) return slotRows[n];
  const d = document.createElement('div'); d.className = 'row';
  const l = document.createElement('label'); l.textContent = SLOT_NAME[n];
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
    if (!r.ok) { st.className = 'msg bad'; st.textContent = r.error || `還沒有記錄(內建啟動過才會有 server\\${SLOT_LOG[n]})`; }
  });
  log.title = 'server\\' + SLOT_LOG[n];
  d.append(l, st, start, stop, log);
  $('llamaSlots').appendChild(d);
  return (slotRows[n] = { d, st, busy: () => /中…$/.test(st.textContent) });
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
      row.d.style.display = '';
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
['llamaAutoStart', 'llamaLaunch', 'llamaModelFile', 'llamaStepFile', 'llamaStepMmproj', 'llamaUrl']
  .forEach(id => $(id).addEventListener('change', () => setTimeout(() => llamaPoll(true), 300)));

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
async function llamaScan() {
  const dir = $('llamaModelDir').value.trim(), sel = $('llamaModelFile'), msg = $('llamaScanMsg');
  const cur = sel.value;
  if (!dir) { msg.textContent = ''; return; }
  msg.textContent = '讀取模型資料夾中…';
  const r = await chrome.runtime.sendMessage({ type: 'nativeCmd', msg: { cmd: 'llama_models', dir } });
  if (!r.ok) { msg.textContent = r.error; return; }
  sel.textContent = '';
  const o0 = document.createElement('option'); o0.value = ''; o0.textContent = r.models.length ? '(請選擇)' : '(資料夾裡沒有 .gguf)'; sel.appendChild(o0);
  for (const m of r.models) {
    const o = document.createElement('option'); o.value = m.file; o.textContent = `${m.file}(${fmtGB(m.size)})`; sel.appendChild(o);
  }
  if (cur && ![...sel.options].some(o => o.value === cur)) {
    const o = document.createElement('option'); o.value = cur; o.textContent = cur + '(找不到檔案)'; sel.appendChild(o);
  }
  sel.value = cur;
  // 斷句 / 校正用的模型:同一份清單,第一項是「跟翻譯相同」
  const ss = $('llamaStepFile'), scur = ss.value;
  ss.textContent = '';
  const s0 = document.createElement('option'); s0.value = ''; s0.textContent = '(跟翻譯相同)'; ss.appendChild(s0);
  for (const m of r.models) {
    const o = document.createElement('option'); o.value = m.file; o.textContent = `${m.file}(${fmtGB(m.size)})`; ss.appendChild(o);
  }
  if (scur && ![...ss.options].some(o => o.value === scur)) {
    const o = document.createElement('option'); o.value = scur; o.textContent = scur + '(找不到檔案)'; ss.appendChild(o);
  }
  ss.value = scur;
  // 整理用的模型(v1.20.1)
  const su = $('sumFile'), sucur = su.value;
  su.textContent = '';
  const u0 = document.createElement('option'); u0.value = ''; u0.textContent = '(跟斷句 / 校正相同)'; su.appendChild(u0);
  for (const m of r.models) {
    const o = document.createElement('option'); o.value = m.file; o.textContent = `${m.file}(${fmtGB(m.size)})`; su.appendChild(o);
  }
  if (sucur && ![...su.options].some(o => o.value === sucur)) {
    const o = document.createElement('option'); o.value = sucur; o.textContent = sucur + '(找不到檔案)'; su.appendChild(o);
  }
  su.value = sucur;
  // 聲音模組(mmproj)
  const ms = $('llamaStepMmproj'), mcur = ms.value;
  ms.textContent = '';
  const m0 = document.createElement('option'); m0.value = ''; m0.textContent = '(不使用)'; ms.appendChild(m0);
  for (const m of r.mmproj || []) {
    const o = document.createElement('option'); o.value = m.file; o.textContent = `${m.file}(${fmtGB(m.size)})`; ms.appendChild(o);
  }
  if (mcur && ![...ms.options].some(o => o.value === mcur)) {
    const o = document.createElement('option'); o.value = mcur; o.textContent = mcur + '(找不到檔案)'; ms.appendChild(o);
  }
  ms.value = mcur;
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
  if (set.llamaStepMmproj) setOptions($('llamaStepMmproj'), [], set.llamaStepMmproj, true);
  if (set.sumFile) setOptions($('sumFile'), [], set.sumFile, true);
  bind(set);
  llamaKindShow();
  stepShow();
  $('llamaLaunch').value = set.llamaLaunch || (set.llamaCmd.trim() ? 'cmd' : 'builtin');   // 舊設定有填啟動指令的沿用
  llamaLaunchShow();
  if ($('llamaLaunch').value === 'builtin' && set.engine === 'llama') { llamaScan(); llamaDlInfo(); }
  presetHint();
  chatGoogleHint();
  chatModelShow();
  await loadCat();
  speechCheck();
  $('apiService').value = [...$('apiService').options].some(o => o.value === set.apiBase) ? set.apiBase : '';
  showEngine();
  if (location.hash === '#dicts') showPage('dicts');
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
function stepKey(ai, model, url) {
  // 實際會用到的 AI 與模型(空白 = 跟翻譯相同)
  if (ai === 'llama' && llamaOwn()) return ownStepFile() ? 'llama|step|' + ownStepFile() : 'llama|' + $('llamaUrl').value.replace(/\/+$/, '') + '|' + llamaModelNow();
  if (ai === 'llama') return 'llama|' + ((url || '').trim() || $('llamaUrl').value).replace(/\/+$/, '') + '|' + ((model || '').trim() || llamaModelNow());
  const p = $('apiProvider').value, cur = { openai: $('apiModelOpenai').value, claude: $('apiModelClaude').value, gemini: $('apiModelGemini').value }[p] || '';
  return 'api|' + p + '|' + ((model || '').trim() || cur);
}
function stepShow() {
  const seg = $('segMode').value, fix = $('fixMode').value, eng = $('engine').value;
  $('segModeHint').textContent = SEG_HINT[seg] || '';
  document.querySelectorAll('.segOn').forEach(d => d.style.display = seg === 'off' ? 'none' : '');
  document.querySelector('.segAiBox').style.display = seg === 'ai' ? '' : 'none';
  document.querySelector('.fixAiBox').style.display = fix === 'ai' ? '' : 'none';
  // 內建啟動:本機 AI 的模型改用「斷句 / 校正用的模型」,藏起模型、位址欄位
  const own = llamaOwn(), sf = ownStepFile();
  const ownText = '內建啟動的「斷句 / 校正用的模型」:' + (sf ? `${sf}(另外啟動,連接埠 ${(() => { try { return (Number(new URL($('llamaUrl').value).port) || 80) + 1; } catch { return 8081; } })()})`
    : `跟翻譯相同(${$('llamaModelFile').value || '尚未選擇'})`);
  // 聽音重新辨識
  const rc = $('recheckMode').value;
  document.querySelector('.recheckBox').style.display = rc === 'off' ? 'none' : '';
  document.querySelectorAll('.recheckLlama').forEach(d => d.style.display = rc === 'llama' && !own ? '' : 'none');
  document.querySelector('.recheckOwn').style.display = rc === 'llama' && own ? '' : 'none';
  document.querySelector('.recheckOwn .ownStep').textContent = ownText
    + ($('llamaStepMmproj').value ? '+ 聲音模組 ' + $('llamaStepMmproj').value : '(尚未選聲音模組)');
  document.querySelector('.recheckGemini').style.display = rc === 'gemini' ? '' : 'none';
  for (const k of ['seg', 'fix']) {
    const isLlama = $(k + 'Ai').value === 'llama';
    document.querySelector('.' + k + 'Llama').style.display = isLlama && !own ? '' : 'none';
    document.querySelectorAll('.' + k + 'Pick').forEach(d => d.style.display = isLlama && own ? 'none' : '');
    const o = document.querySelector('.' + k + 'Own');
    o.style.display = isLlama && own ? '' : 'none';
    o.querySelector('.ownStep').textContent = ownText;
  }
  // 說明會怎麼呼叫:同一個通用模型自動合併;純翻譯模型不能做斷句、校正
  const msgs = [];
  const preset = eng === 'api' ? $('apiPreset').value : $('llamaPreset').value;
  const general = preset === 'generic' || preset === 'correct';
  const trKey = eng === 'llama' ? 'llama|' + $('llamaUrl').value.replace(/\/+$/, '') + '|' + llamaModelNow()
    : eng === 'api' ? stepKey(eng, '', '') : eng;
  const segKey = seg === 'ai' ? stepKey($('segAi').value, $('segModel').value, $('segUrl').value) : '';
  const fixKey = fix === 'ai' ? stepKey($('fixAi').value, $('fixModel').value, $('fixUrl').value) : '';
  const PURE = { hymt: 'HY-MT', sakura: 'Sakura', plamo: 'PLaMo 3 Translate' };
  for (const [k, name] of [[segKey, '斷句'], [fixKey, '校正']]) {
    if (k && k === trKey && !general) msgs.push(`⚠ ${name}跟翻譯用同一個模型,但翻譯設定是純翻譯模型(${PURE[preset] || preset}),做不到${name};`
      + (own && k.startsWith('llama|') ? '請在上方「斷句 / 校正用的模型」選一個通用模型(Qwen、Gemma 等)。' : `請替${name}選一個通用模型(Qwen3、Gemma 等)。`));
  }
  // 斷句 / 校正用的模型本身是純翻譯模型
  if (own && sf && /plamo|hy-?mt|sakura/i.test(sf) && [segKey, fixKey].some(k => k.startsWith('llama|step|')))
    msgs.push('⚠ 「斷句 / 校正用的模型」看起來是純翻譯模型,做不到斷句、校正;請改選通用模型(Qwen、Gemma 等)。');
  if (segKey && fixKey && segKey === fixKey) msgs.push('斷句與校正用同一個模型:合併成一次呼叫。');
  if (segKey && segKey === trKey && general && (!fixKey || fixKey === segKey)) msgs.push('斷句' + (fixKey ? '、校正' : '') + '與翻譯用同一個通用模型:全部合併成一次呼叫。');
  else if (fixKey && fixKey === trKey && general) msgs.push('校正與翻譯用同一個通用模型:合併成一次呼叫(校正+翻譯)。');
  // 同一個本機 AI 位址換不同模型:llama-server router 一次只載入一個模型時會一直切換
  const lu = $('llamaUrl').value.replace(/\/+$/, '');
  for (const k of [segKey, fixKey]) {
    if (k.startsWith('llama|' + lu + '|') && eng === 'llama' && k !== trKey) {
      msgs.push('⚠ 同一個本機 AI 位址要用兩個不同的模型:llama-server router 模式若一次只載入一個模型(--models-max 1)會一直切換、非常慢;'
        + '請把 --models-max 設成 2 以上(顯示卡記憶體要放得下),或另開一個本機 AI 填在「本機 AI 位址」。');
      break;
    }
  }
  if (rc === 'llama' && own && !$('llamaStepMmproj').value)
    msgs.push('⚠ 聽音重新辨識(本機):請在上方內建啟動選「聲音模組(mmproj)」,並把「斷句 / 校正用的模型」換成能聽聲音的模型(例如 Gemma 4 E4B)。');
  if (rc === 'llama' && own && $('llamaStepMmproj').value && !ownStepFile() && PURE[preset] && eng === 'llama')
    msgs.push('⚠ 聽音重新辨識會用翻譯的模型(純翻譯模型),請在「斷句 / 校正用的模型」選能聽聲音的通用模型。');
  if (rc === 'gemini' && !$('apiKeyGemini').value.trim())
    msgs.push('⚠ 聽音重新辨識(Gemini):請先在上方雲端 API 填 Gemini API Key。');
  if (rc === 'gemini' && !$('recheckGeminiModel').value.trim() && !$('apiModelGemini').value.trim())
    msgs.push('⚠ 聽音重新辨識(Gemini):請填 Gemini 模型。');
  $('stepHint').textContent = [...new Set(msgs)].join('\n');
}
['segMode', 'fixMode', 'segAi', 'fixAi', 'segModel', 'fixModel', 'segUrl', 'fixUrl', 'engine', 'llamaPreset', 'apiPreset',
 'recheckMode', 'recheckGeminiModel', 'apiKeyGemini', 'llamaStepMmproj',
 'apiProvider', 'llamaModel', 'llamaUrl', 'apiModelOpenai', 'apiModelClaude', 'apiModelGemini']
  .forEach(id => { $(id).addEventListener('change', stepShow); $(id).addEventListener('input', stepShow); });
document.querySelectorAll('.stepList').forEach(b => b.onclick = async () => {
  const step = b.dataset.step, ai = $(step + 'Ai').value;
  const msg = $(step + 'ListMsg'); msg.className = 'msg'; msg.textContent = '讀取模型清單中…';
  let ids = [];
  try {
    if (ai === 'llama') {
      const base = ($(step + 'Url').value.trim() || $('llamaUrl').value).replace(/\/+$/, '');
      const j = await (await fetch(base + '/v1/models')).json();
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

// ---------- 整理(v1.20.0) ----------
function sumShow() {
  const own = $('sumAi').value === 'llama' && llamaOwn();
  document.querySelectorAll('.sumLlama').forEach(d => d.style.display = $('sumAi').value === 'llama' && !own ? '' : 'none');
  document.querySelectorAll('.sumOwn').forEach(d => d.style.display = own ? '' : 'none');
  document.querySelectorAll('.sumApi').forEach(d => d.style.display = $('sumAi').value === 'api' ? '' : 'none');
  const step = ownStepFile() || $('llamaModelFile').value, sf = $('sumFile').value;
  const other = sf && sf !== step;
  document.querySelectorAll('.sumFileOpt').forEach(d => d.style.display = own && other ? '' : 'none');
  let port = 8080;
  try { port = Number(new URL($('llamaUrl').value).port) || 80; } catch {}
  $('sumOwnText').textContent = other
    ? `實際使用:${sf}(${$('sumSeparate').checked ? '另外啟動在連接埠 ' + (port + 2) : '整理時暫時換掉連接埠 ' + (port + 1) + ' 的模型'})`
    : '實際使用:內建啟動的「斷句 / 校正用的模型」' + (step ? `(${step}${ownStepFile() ? '' : ',跟翻譯相同'})` : '(尚未選擇)');
  if (own && /plamo|hy-?mt|sakura/i.test(other ? sf : step)) $('sumOwnText').textContent += '  ⚠ 這是純翻譯模型,做不到整理';
}
['sumAi', 'llamaAutoStart', 'llamaLaunch', 'llamaModelFile', 'llamaStepFile', 'sumFile', 'sumSeparate', 'llamaUrl']
  .forEach(id => $(id).addEventListener('change', sumShow));
setTimeout(sumShow, 800);

// ---------- 整理的提示詞(v1.23.0):依模型大小自動選預設;進階可自訂 ----------
function sumModelName() {
  if ($('sumAi').value === 'api') return '';
  if (llamaOwn()) return $('sumFile').value || ownStepFile() || $('llamaModelFile').value;
  return $('sumModel').value || $('segModel').value || $('llamaModel').value;
}
function sumPresetNow() {
  return $('sumPreset').value !== 'auto' ? $('sumPreset').value : sumPresetFor($('sumAi').value, sumModelName());
}
function sumPresetShow() {
  const p = sumPresetNow(), n = sumModelName();
  $('sumPresetHint').textContent = $('sumPreset').value === 'auto'
    ? `目前判斷:${SUM_PRESETS[p].label.replace(/\s*\(.*/, '')}` + (n && $('sumAi').value !== 'api' ? `(${n.split(/[\\/]/).pop()}${sumModelSize(n) ? ',' + sumModelSize(n) + 'B' : ',看不出大小'})` : '')
    : '';
}
['sumAi', 'sumPreset', 'sumFile', 'sumModel', 'llamaModelFile', 'llamaStepFile', 'llamaLaunch', 'llamaAutoStart']
  .forEach(id => $(id).addEventListener('change', sumPresetShow));
setTimeout(sumPresetShow, 900);
$('sumFields').textContent = Object.entries(SUM_FIELDS).map(([k, v]) => `${k} ${v}`).join(';');
const SUM_P = { sumPMap: 'map', sumPOverview: 'overview', sumPThemes: 'themes' };
function sumPromptSet(vals, msg) {
  for (const id of Object.keys(SUM_P)) { $(id).value = vals[SUM_P[id]] || ''; $(id).dispatchEvent(new Event('change')); }
  $('sumPromptMsg').textContent = msg; setTimeout(() => $('sumPromptMsg').textContent = '', 3000);
}
$('sumPromptFill').onclick = () => {
  if (Object.keys(SUM_P).some(id => $(id).value.trim()) && !confirm('會蓋掉目前自訂的提示詞,確定嗎?')) return;
  const p = sumPresetNow();
  sumPromptSet(SUM_TEMPLATES[p], '已填入「' + SUM_PRESETS[p].label.replace(/\s*\(.*/, '') + '」的預設');
};
$('sumPromptClear').onclick = () => sumPromptSet({}, '已清空,改用預設');
// 有自訂提示詞時展開進階區塊,提醒正在使用
setTimeout(() => { if (Object.keys(SUM_P).some(id => $(id).value.trim())) $('sumAdv').open = true; }, 900);
