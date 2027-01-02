const $ = id => document.getElementById(id);
let pvId = 0;
function clearPartial() { $('pst').textContent = $('prest').textContent = $('ptr').textContent = ''; }
let state = null, entries = [];

const pad = n => String(n).padStart(2, '0');
const clock = t => { const d = new Date(t); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
const srtTime = s => {
  const ms = Math.round(s * 1000), h = Math.floor(ms / 3600000), m = Math.floor(ms % 3600000 / 60000),
    sec = Math.floor(ms % 60000 / 1000);
  return `${pad(h)}:${pad(m)}:${pad(sec)},${String(ms % 1000).padStart(3, '0')}`;
};

function showState(s) {
  state = s;
  $('status').className = s.status;
  $('status').textContent = (s.title ? s.title + ' — ' : '') + (s.text || s.status);
}

// 字幕模式的紀錄顯示影片時間,音訊模式顯示實際時間
const vclock = s => { s = Math.floor(s); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60);
  return (h ? h + ':' + pad(m) : m) + ':' + pad(s % 60); };
const label = e => e.vt ? '▶ ' + vclock(e.start) : clock(e.t);
const byStart = () => entries.some(e => e.vt) && entries.sort((a, b) => a.start - b.start);

function row(e) {
  const d = document.createElement('div');
  d.className = 'e'; d.dataset.id = e.id;
  const t = document.createElement('div'); t.className = 't'; t.textContent = label(e);
  if (e.sep) { const g = document.createElement('span'); g.className = 'sep'; g.textContent = '🎵 人聲分離';
    g.title = '這句先去掉伴奏 / 背景音樂再辨識'; t.append(' ', g); }
  const s = document.createElement('div'); s.className = 'src'; s.textContent = e.text;
  s.style.display = $('showSrc').checked ? '' : 'none';
  const r = document.createElement('div'); r.className = 'tr';
  d.append(t, s, r);
  fillTr(d, e);
  d.onclick = () => {
    const src = e.fix || e.text;
    navigator.clipboard.writeText(e.tr ? `${src}\n${e.tr}` : src);
    $('toast').style.display = 'block'; setTimeout(() => $('toast').style.display = 'none', 800);
  };
  return d;
}
function fillTr(d, e) {
  // 校正模式:顯示校正後原文,下方保留 Whisper 原始結果對照
  d.querySelector('.src').textContent = e.fix || e.text;
  d.querySelector('.orig')?.remove();
  if (e.fix) {
    const o = document.createElement('div'); o.className = 'orig'; o.textContent = '辨識原文:' + e.text;
    o.style.display = $('showSrc').checked ? '' : 'none';
    d.querySelector('.src').after(o);
  }
  const r = d.querySelector('.tr');
  if (e.tr === null) { r.textContent = '翻譯中…'; r.className = 'tr pending'; }
  else { r.textContent = e.tr || ''; r.className = 'tr'; r.style.display = e.tr ? '' : 'none'; }
  d.querySelector('.err')?.remove();
  if (e.err) { const x = document.createElement('div'); x.className = 'err'; x.textContent = e.err; d.appendChild(x); }
  d.querySelector('.note')?.remove();
  if (e.note) { const x = document.createElement('div'); x.className = 'note'; x.textContent = e.note; d.appendChild(x); }
}

function nearBottom() { const l = $('list'); return l.scrollHeight - l.scrollTop - l.clientHeight < 60; }
function scroll() { if ($('auto').checked) $('list').scrollTop = $('list').scrollHeight; }

async function reload() {
  showState(await chrome.runtime.sendMessage({ type: 'getState' }));
  entries = await chrome.runtime.sendMessage({ type: 'getHistory' }) || [];
  byStart();
  const prev = $('prev');
  $('list').textContent = '';
  $('list').appendChild(prev);
  for (const e of entries) $('list').appendChild(row(e));
  await loadPrev();
  showReview(await chrome.runtime.sendMessage({ type: 'reviewState' }));
  scroll();
}

// 字幕停止後修正歷史紀錄的進度(v2.5.0)
function showReview(r) {
  const on = !!(r && r.ok && r.final);
  $('review').style.display = on ? '' : 'none';
  if (on) $('reviewText').textContent = r.total ? `依前後文修正歷史紀錄中:${r.done} / ${r.total} 句,改了 ${r.fixed} 句` : '準備修正歷史紀錄…';
}
$('reviewStop').onclick = () => chrome.runtime.sendMessage({ type: 'reviewStop' });

// 上一場的紀錄(同一個網址,從存檔讀回):預設收合,點標題展開;不會匯出、不會寫進這一場的存檔
let prevOpen = false;
async function loadPrev() {
  const p = await chrome.runtime.sendMessage({ type: 'getPrevHistory' });
  const box = $('prev'), list = $('prevList');
  list.textContent = '';
  if (!p || !p.entries || !p.entries.length) { box.style.display = 'none'; return; }
  box.style.display = '';
  const d = p.meta && p.meta.startedAt ? new Date(p.meta.startedAt) : null;
  const when = d ? `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}` : p.file;
  let head = () => $('prevHead').textContent = `${prevOpen ? '▾' : '▸'} 上一場紀錄 ${when}(${p.entries.length} 句`
    + (p.cut ? `,只顯示最後部分,前面還有 ${p.cut} 句在存檔裡` : '') + ')';
  head();
  for (const e of p.entries) { const d = row(e); d.dataset.id = 'p' + e.id; list.appendChild(d); }   // 編號跟這一場重複,改名避免更新到
  list.style.display = prevOpen ? '' : 'none';
  $('prevHead').onclick = () => {
    prevOpen = !prevOpen; list.style.display = prevOpen ? '' : 'none'; head();
  };
}

chrome.runtime.onMessage.addListener(m => {
  if (m.type === 'state') {
    const changed = !state || state.tabId !== m.state.tabId || (state.startedAt !== m.state.startedAt);
    showState(m.state);
    if (changed) reload();
    if (m.state.status !== 'running') clearPartial();
  } else if (m.type === 'cc-entry') {
    // 字幕模式:翻譯順序不一定照影片順序(拖動進度條),依影片時間插入
    if (entries.some(e => e.id === m.entry.id)) return;
    let i = entries.findIndex(e => e.start > m.entry.start);
    if (i < 0) i = entries.length;
    entries.splice(i, 0, m.entry);
    const list = $('list');
    list.insertBefore(row(m.entry), list.children[i + 1] || null);   // 第一個子元素是「上一場紀錄」
  } else if (m.type === 'entry') {
    entries.push(m.entry);
    const keep = nearBottom();
    $('list').appendChild(row(m.entry));
    if (!(pvId > m.entry.id)) clearPartial();   // 下一句的暫定文字可能先到,不要一起清掉(v2.2.0)
    if (keep) scroll();
  } else if (m.type === 'entry-merge') {
    // 斷句:同一句被停頓切成好幾段,合併成第一段
    const e = entries.find(x => x.id === m.id);
    if (e) {
      e.text = m.text; e.end = m.end;
      const d = $('list').querySelector(`[data-id="${m.id}"]`);
      if (m.sep && !e.sep) { e.sep = true; if (d) d.replaceWith(row(e)); }   // 合併的片段有分離過:重畫時間列的標記
      else if (d) fillTr(d, e);
    }
    for (const id of m.drop) {
      const i = entries.findIndex(x => x.id === id);
      if (i >= 0) entries.splice(i, 1);
      $('list').querySelector(`[data-id="${id}"]`)?.remove();
    }
  } else if (m.type === 'review') {
    showReview(m);
  } else if (m.type === 'entry-update') {
    if (m.tabId != null && (!state || m.tabId !== state.tabId)) return;   // 修正歷史紀錄(v2.5.0):不是這個分頁的
    const e = entries.find(x => x.id === m.id);
    if (e) { e.tr = m.tr; e.fix = m.fix; e.err = m.err; e.note = m.note; const d = $('list').querySelector(`[data-id="${m.id}"]`); if (d) fillTr(d, e); }
  } else if (m.type === 'partial') {
    // 已確定的開頭用白色,還在變動的部分維持灰色;預覽翻譯換句時清空
    const text = m.text || '', st = text.startsWith(m.stable || '') ? (m.stable || '') : '';
    if (m.id !== pvId) { pvId = m.id; $('ptr').textContent = ''; }
    $('pst').textContent = st;
    $('prest').textContent = text.slice(st.length);
    if (!text) $('ptr').textContent = '';
  } else if (m.type === 'prev-history') {
    if (!state || m.tabId === state.tabId) loadPrev();
  } else if (m.type === 'partial-tr') {
    if (m.id === pvId) $('ptr').textContent = m.text;
  }
});

function download(name, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['﻿' + text], { type: 'text/plain' }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function fname(ext) {
  const d = new Date(state?.startedAt || Date.now());
  const safe = (state?.title || 'live').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60);
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}_${safe}.${ext}`;
}

$('srt').onclick = () => (byStart(), download(fname('srt'), entries.map((e, i) =>
  `${i + 1}\n${srtTime(e.start)} --> ${srtTime(e.end)}\n${e.fix || e.text}${e.tr ? '\n' + e.tr : ''}\n`).join('\n')));
$('txt').onclick = () => download(fname('txt'), entries.map(e =>
  `[${label(e)}] ${e.fix || e.text}${e.tr ? '\n           ' + e.tr : ''}`).join('\n'));
$('clear').onclick = async () => { await chrome.runtime.sendMessage({ type: 'clearHistory' }); reload(); };
$('stop').onclick = () => chrome.runtime.sendMessage({ type: 'stop' });
// 新分頁 / 獨立小視窗(v1.20.0);開在分頁或小視窗時不再顯示這兩個按鈕
const VIEW = new URLSearchParams(location.search).get('view');
if (VIEW) { $('toTab').style.display = $('toWin').style.display = 'none'; document.title = '字幕歷史'; }
$('toTab').onclick = () => chrome.runtime.sendMessage({ type: 'openHistory', view: 'tab' });
$('toWin').onclick = () => chrome.runtime.sendMessage({ type: 'openHistory', view: 'window' });
// 存檔瀏覽頁(v1.21.0):帶入這個分頁目前存檔的網址
$('archDir').onclick = () => chrome.tabs.create({ url: chrome.runtime.getURL(`archive.html?tab=${state ? state.tabId : ''}`) });
$('showSrc').onchange = () => document.querySelectorAll('.src, .orig').forEach(s => s.style.display = $('showSrc').checked ? '' : 'none');

reload();
