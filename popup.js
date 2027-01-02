const $ = id => document.getElementById(id);
let tab = null, state = null;

function showState(s) {
  state = s;
  const mine = s.tabId === tab?.id;
  const on = (s.status === 'running' || s.status === 'connecting');
  $('status').className = mine || s.status === 'error' ? s.status : '';
  $('status').textContent = on && !mine ? `其他分頁擷取中:${s.title || ''}` : (s.text || (s.status === 'idle' ? '未啟動' : s.status));
  $('toggle').textContent = on && mine ? '停止字幕' : (on ? '改為擷取這個分頁' : '開始字幕');
  $('toggle').classList.toggle('stop', on && mine);
}

(async () => {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const set = await lcLoad();
  $('language').value = set.language;
  $('precise').value = set.precise ? '1' : '0';
  $('engine').value = set.translate ? set.engine : 'off';
  $('display').value = set.overlay ? set.displayMode : 'off';
  $('chat').value = set.chatTr ? set.chatMode : 'off';
  // 顯示目前執行中的版本;更新檔案後沒有在 chrome://extensions 重新載入時,這裡會是舊版本號
  $('ver').textContent = 'v' + chrome.runtime.getManifest().version;
  // 先接回中斷的音量,再看固定音量(兩個都可能要擷取,不能同時)
  chrome.runtime.sendMessage({ type: 'volGet', tabId: tab.id }).then(r => {
    volShow(r && r.vol != null ? r.vol : 1);
    // 音量擷取中斷過(重新整理、換頁等):已自動恢復或恢復失敗都提示一下
    if (r && (r.restored || r.lost)) {
      const m = $('volMsg');
      m.style.display = '';
      m.style.color = r.restored ? '#ffb74d' : '';
      m.textContent = r.restored ? (r.vol === 1 ? '固定音量曾中斷,已自動恢復' : `音量擷取曾中斷,已自動恢復為 ${Math.round(r.vol * 100)}%`)
        : `音量擷取中斷,自動恢復 ${Math.round(r.lost * 100)}% 失敗:${r.error}`;
    }
  }).catch(() => {}).then(() => chrome.runtime.sendMessage({ type: 'levelGet', tabId: tab.id })).then(lvShow).catch(() => {});
  qtSend();
  // 字幕狀態先顯示,分頁開關失敗也不影響
  try { showState(await chrome.runtime.sendMessage({ type: 'getState' })); }
  catch (e) { $('status').textContent = '背景服務沒有回應:' + e.message; }
  try {
    const r = await chrome.runtime.sendMessage({ type: 'chatTabGet', tabId: tab.id });
    if (!r || typeof r.on !== 'boolean') throw new Error('背景沒有回應分頁開關');
    chatTabShow(r.on);
  } catch (e) {
    $('chatTab').disabled = true;
    $('chatTab').textContent = '無法使用:請到 chrome://extensions 重新載入擴充功能';
  }
})();

chrome.runtime.onMessage.addListener(m => { if (m.type === 'state') showState(m.state); });

$('toggle').onclick = async () => {
  const on = state && (state.status === 'running' || state.status === 'connecting');
  if (on && state.tabId === tab.id) { await chrome.runtime.sendMessage({ type: 'stop' }); return; }
  $('status').textContent = '啟動中…';
  const r = await chrome.runtime.sendMessage({ type: 'start', tabId: tab.id });
  if (!r.ok) { $('status').className = 'error'; $('status').textContent = r.error; }
};
$('language').onchange = e => chrome.storage.local.set({ language: e.target.value });
$('precise').onchange = e => chrome.storage.local.set({ precise: e.target.value === '1' });   // 字幕進行中也馬上套用
$('engine').onchange = e => {
  const v = e.target.value;
  chrome.storage.local.set(v === 'off' ? { translate: false } : { translate: true, engine: v });
};
$('chat').onchange = e => {
  const v = e.target.value;
  chrome.storage.local.set(v === 'off' ? { chatTr: false } : { chatTr: true, chatMode: v });
  chatTabShow(chatTabOn);
};
// 聊天室翻譯的分頁開關:每個分頁各自開關,預設關閉
let chatTabOn = false;
function chatTabShow(on) {
  chatTabOn = on;
  const all = $('chat').value !== 'off';
  $('chatTab').disabled = !all;
  $('chatTab').textContent = !all ? '(聊天室翻譯已關閉)' : on ? '✔ 翻譯這個分頁的聊天室(點一下關閉)' : '這個分頁未翻譯(點一下開啟)';
  $('chatTab').style.background = all && on ? '#1565c0' : '';
}
// 音量:每個分頁各自設定;拖動時依序送出,避免同時取得兩次擷取權限
let volBusy = false, volPending = null;
function volShow(v) {
  $('vol').value = Math.round(v * 100);
  $('volTxt').value = Math.round(v * 100);
  $('volTxt').style.color = v > 1 ? '#ffb74d' : v < 1 ? '#90caf9' : '';
}
// 設定音量(百分比),畫面與實際音量一起更新
function volTo(pct) {
  const v = Math.max(0, Math.min(600, Math.round(Number(pct) || 0))) / 100;
  volShow(v);
  volSend(v);
}
async function volSend(v) {
  volPending = v;
  if (volBusy) return;
  volBusy = true;
  while (volPending != null) {
    const x = volPending; volPending = null;
    const r = await chrome.runtime.sendMessage({ type: 'volSet', tabId: tab.id, vol: x }).catch(e => ({ ok: false, error: e.message }));
    $('volMsg').style.display = r && r.ok ? 'none' : '';
    if (!r || !r.ok) { $('volMsg').style.color = ''; $('volMsg').textContent = (r && r.error) || '音量設定失敗'; volPending = null; volShow(1); }
  }
  volBusy = false;
}
$('vol').oninput = e => volTo(e.target.value);
$('volReset').onclick = () => volTo(100);
// 手動輸入 0~600:按 Enter 或離開輸入框才套用(避免輸入 300 的過程中先跳到 3%、30%)
$('volTxt').onchange = e => volTo(e.target.value);
$('volTxt').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); volTo(e.target.value); e.target.select(); } };
$('volTxt').onfocus = e => e.target.select();
// 固定音量(v2.3.0):開關、模式、目標響度;改了就套用並記到這個頻道
let lv = null, lvBusy = false, lvNext = null, lvNote = '', lvPage = '';   // lvPage:網頁裡直接調整時的狀態(v2.6.0),空白 = 擷取分頁
function lvShow(r) {
  if (!r || !r.ok) { $('lvMsg').textContent = (r && r.error) || '固定音量無法使用'; $('lvMsg').style.color = '#e57373'; if (lv) lvDraw(); return; }
  lv = r.level;
  const PAGE = { wait: ';影片播放後套用', short: ';一分鐘以內的短影音不套用' };
  lvPage = r.page || '';
  lvNote = (r.from === 'all' ? '「所有網頁」的設定' : r.chan ? `記在頻道:${r.chan}` : r.from === 'site' ? `記在網站:${r.host}` : '讀不到頻道,只用在這個分頁') + (lv.on && PAGE[lvPage] || '');
  $('lvMsg').style.color = r.error ? '#e57373' : '#888';
  $('lvMsg').title = lvNote;
  $('lvMsg').textContent = r.error ? '這個頻道有開固定音量,但無法套用:' + r.error : lvNote;
  lvDraw();
}
function lvDraw() {
  $('lvOn').textContent = lv.on ? '✔ 已開啟(點一下關閉)' : '未開啟(點一下開啟)';
  $('lvOn').style.background = lv.on ? '#1565c0' : '';
  $('lvRow').style.display = lv.on ? '' : 'none';
  $('lvMode').value = lv.mode; $('lvT').value = lv.target;
}
async function lvSend(o) {
  if (!lv) return;
  const old = lv;
  lvNext = lv = { ...lv, ...o }; lvDraw();
  if (lvBusy) return;
  lvBusy = true;
  while (lvNext) {
    const x = lvNext; lvNext = null;
    const r = await chrome.runtime.sendMessage({ type: 'levelSet', tabId: tab.id, level: x }).catch(e => ({ ok: false, error: e.message }));
    if (!r || !r.ok) { lvNext = null; lv = old; }
    if (!lvNext) lvShow(r);
  }
  lvBusy = false;
}
$('lvOn').onclick = () => lvSend({ on: !lv?.on });
$('lvMode').onchange = e => lvSend({ mode: e.target.value });
$('lvT').onchange = e => lvSend({ target: Math.max(-30, Math.min(-10, Math.round(Number(e.target.value)) || -18)) });
$('lvSet').onclick = () => chrome.tabs.create({ url: chrome.runtime.getURL('options.html#volume') });
// 目前的響度與調整幅度(只在選單開著時)
setInterval(async () => {
  if (!lv || !lv.on || lvBusy) return;
  const m = await chrome.runtime.sendMessage(lvPage ? { type: 'levelInfo', tabId: tab.id } : { target: 'offscreen', type: 'meter', tabId: tab.id }).catch(() => null);
  if (!m || m.lufs == null || !lv.on || $('lvMsg').style.color === 'rgb(229, 115, 115)') return;
  $('lvMsg').textContent = `${m.lufs < -60 ? '沒有聲音' : `原本 ${m.lufs.toFixed(0)}`},${m.gain < 0 ? '壓低' : '放大'} ${Math.abs(m.gain).toFixed(0)} dB・${lvNote.split(';')[0]}`;
}, 500);
// 刻度 0、100…600,點一下直接跳過去
for (let p = 0; p <= 600; p += 100) {
  const t = document.createElement('span');
  t.textContent = p;
  t.style.left = (p / 6) + '%';
  t.onclick = () => volTo(p);
  $('volTicks').appendChild(t);
}
// 快速鍵(焦點在下拉選單或輸入框時不攔截):
//   0~6 → 音量 0%、100%、…、600%;← → 每次 5%,按住 Shift 每次 25%(不用先點音量條)
document.addEventListener('keydown', e => {
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  const t = document.activeElement;
  if (t && (t.tagName === 'SELECT' || (t.tagName === 'INPUT' && t.type !== 'range') || t.tagName === 'TEXTAREA')) return;
  if (/^[0-6]$/.test(e.key)) { e.preventDefault(); volTo(Number(e.key) * 100); return; }
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault();   // 焦點在音量條上時也由這裡處理,避免瀏覽器內建的再加一次
    const step = (e.shiftKey ? 25 : 5) * (e.key === 'ArrowRight' ? 1 : -1);
    volTo(Number($('vol').value) + step);
  }
});

$('chatTab').onclick = async () => {
  const r = await chrome.runtime.sendMessage({ type: 'chatTabSet', tabId: tab.id, on: !chatTabOn }).catch(() => null);
  if (r && r.ok) chatTabShow(r.on);
  else $('chatTab').textContent = '切換失敗:請到 chrome://extensions 重新載入擴充功能';
};
// ---------- 輸入翻譯(v1.28.0):這個分頁的開關與語言 ----------
let qtOn = false;
function qtShow(r) {
  qtOn = r.on; $('qtSrc').value = r.src; $('qtDst').value = r.dst;
  $('qtTab').textContent = r.on ? '✔ 這個分頁已開啟(點一下關閉)' : '這個分頁未開啟(點一下開啟)';
  $('qtTab').style.background = r.on ? '#1565c0' : '';
  const s = $('qtSite');
  s.style.display = r.host && (r.ball || r.blocked) ? '' : 'none';
  s.textContent = r.blocked ? `${r.host} 已排除(點一下恢復)` : `${r.host} 不要出現懸浮球`;
  s.onclick = async () => { const x = await chrome.runtime.sendMessage({ type: 'qtSite', tabId: tab.id, block: !r.blocked }).catch(() => null); if (x && x.ok) qtShow(x); };
}
async function qtSend(patch) {
  const r = await chrome.runtime.sendMessage({ type: patch ? 'qtTabSet' : 'qtTabGet', tabId: tab.id, ...patch }).catch(() => null);
  if (!r || !r.ok) { $('qtTab').disabled = true; $('qtTab').textContent = '無法使用:請重新載入擴充功能'; return; }
  qtShow(r);
  if (patch && patch.on && r.ready === false) $('qtTab').textContent = '✔ 已開啟,但這個頁面不能使用';
}
for (const [c, n] of [['auto', '自動偵測'], ...LC_LANGS]) $('qtSrc').add(new Option(n, c));
for (const [c, n] of LC_LANGS) $('qtDst').add(new Option(n, c));
$('qtTab').onclick = () => qtSend({ on: !qtOn });
$('qtSrc').onchange = e => qtSend({ src: e.target.value });
$('qtDst').onchange = e => qtSend({ dst: e.target.value });
$('qtPage').onclick = () => chrome.runtime.sendMessage({ type: 'qtOpenPage' }).then(() => window.close());
$('display').onchange = e => {
  const v = e.target.value;
  chrome.storage.local.set(v === 'off' ? { overlay: false } : { overlay: true, displayMode: v });
};
$('panel').onclick = () => { chrome.sidePanel.open({ tabId: tab.id }).catch(() => chrome.sidePanel.open({ windowId: tab.windowId })); window.close(); };
// 歷史面板也能開在新分頁或獨立小視窗(側邊面板在左或右由 Chrome 設定決定,擴充功能無法更改)
$('panelTab').onclick = () => chrome.runtime.sendMessage({ type: 'openHistory', view: 'tab' }).then(() => window.close());
$('panelWin').onclick = () => chrome.runtime.sendMessage({ type: 'openHistory', view: 'window' }).then(() => window.close());
$('options').onclick = () => chrome.runtime.openOptionsPage();

// ---------- 新版本提示 ----------
const verNewer = (a, b) => lcVerCmp(a, b) > 0;
// 列出目前版本之後的更新內容;略過的版本不提示,有更新的版本時才再提示(內容仍從目前版本列起)
// 重要程度:有「重要」→ 橘色;全部「可略過」→ 灰色、預設收起內容
const LV = { important: '重要', normal: '一般', minor: '可略過' };
chrome.storage.local.get(['updateInfo', 'updateCheck', 'updateSkip'], o => {
  const cur = chrome.runtime.getManifest().version, info = o.updateInfo;
  if (o.updateCheck === false || !info || !verNewer(info.latest, cur)) return;
  if (o.updateSkip && !verNewer(info.latest, o.updateSkip)) return;
  const notes = (info.notes || []).filter(v => verNewer(v.version, cur));
  const imp = notes.some(v => v.level === 'important');
  const minorOnly = notes.length && notes.every(v => v.level === 'minor');
  $('upd').style.display = '';
  $('upd').style.background = imp ? '#bf360c' : minorOnly ? '#333' : '#0d47a1';
  $('updTxt').textContent = `⬆ 有新版本 v${info.latest}(目前 v${cur})` + (imp ? ',含重要修正' : minorOnly ? ',小調整可略過' : '');
  const box = $('updNotes');
  for (const v of notes) {
    const h = document.createElement('div');
    h.className = 'v';
    h.textContent = 'v' + v.version + (v.date ? ' · ' + v.date.slice(5).replace('-', '/') : '');
    const tag = document.createElement('span');
    tag.className = 'lv-' + v.level;
    tag.textContent = LV[v.level] || v.level;
    h.append(tag);
    const ul = document.createElement('ul');
    for (const t of v.items) { const li = document.createElement('li'); li.textContent = t; ul.append(li); }
    box.append(h, ul);
  }
  if (!notes.length) box.style.display = 'none';
  if (minorOnly) {
    box.style.display = 'none';
    const more = document.createElement('button');
    more.className = 'updLink'; more.textContent = '顯示內容';
    more.onclick = () => { box.style.display = ''; more.remove(); };
    $('updSkip').before(more);
  }
});
$('updSkip').onclick = () => chrome.storage.local.get('updateInfo', o => {
  if (!o.updateInfo) return;
  chrome.storage.local.set({ updateSkip: o.updateInfo.latest });
  $('upd').style.display = 'none';
});
$('updRun').onclick = async () => {
  $('updMsg').textContent = '開啟更新視窗中…';
  const r = await chrome.runtime.sendMessage({ type: 'runUpdate' }).catch(e => ({ ok: false, error: e.message }));
  $('updMsg').textContent = r && r.ok
    ? '已開啟更新視窗;完成後按「重新載入擴充功能」'
    : `無法自動執行(${(r && r.error) || '未知錯誤'}),請手動執行擴充功能資料夾裡的「更新.bat」`;
};
$('updReload').onclick = () => chrome.runtime.reload();
// 開這個版本的 Release 頁(更新內容);舊資料沒有網址時開 Releases 清單
$('updLog').onclick = () => chrome.storage.local.get('updateInfo', o =>
  chrome.tabs.create({ url: (o.updateInfo && o.updateInfo.url) || 'https://github.com/kaminomono/live-caption/releases' }));
