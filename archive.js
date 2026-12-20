// 字幕存檔瀏覽頁(v1.21.0):搜尋存檔(關鍵字 / 網址 / 網站 / 日期 / 字幕內容),開啟整理、SRT、資料夾,刪除某一場
const $ = id => document.getElementById(id);
// 背景沒有回應:通常是更新後還沒重新載入擴充功能(新頁面已讀到新檔案,背景仍是舊版)
const NO_BG = '擴充功能背景沒有回應:請到 chrome://extensions 按「直播即時字幕」的重新載入,再重新開啟這一頁';
const Q = new URLSearchParams(location.search);
const SITE = { youtube: 'YouTube', twitch: 'Twitch', twitcasting: 'TwitCasting', other: '其他' };
const pad = n => String(n).padStart(2, '0');
const when = t => { if (!t) return '-'; const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const hms = s => { s = Math.max(0, Math.floor(s || 0)); return `${Math.floor(s / 3600)}:${pad(Math.floor(s % 3600 / 60))}:${pad(s % 60)}`; };
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
// 跟服務端相同的正規化:全形 / 半形、大小寫、片假名 → 平假名(標示符合的文字用)
const norm = s => String(s || '').normalize('NFKC').toLowerCase().replace(/[\u30a1-\u30f6]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60));

const arch = (cmd, args) => chrome.runtime.sendMessage({ type: 'arch', cmd, args });
let last = [];

function mark(text, toks) {
  // 依正規化後的位置標示符合的關鍵字(NFKC 可能改變長度,對不上時就不標示)
  const t = String(text || '');
  if (!toks.length || norm(t).length !== t.length) return esc(t);
  const n = norm(t), on = new Array(t.length).fill(false);
  for (const k of toks) { let i = -1; while ((i = n.indexOf(k, i + 1)) >= 0) for (let j = i; j < i + k.length; j++) on[j] = true; }
  let out = '', open = false;
  for (let i = 0; i < t.length; i++) {
    if (on[i] && !open) { out += '<mark>'; open = true; } else if (!on[i] && open) { out += '</mark>'; open = false; }
    out += esc(t[i]);
  }
  return out + (open ? '</mark>' : '');
}

async function search() {
  const raw = $('q').value.trim();
  const args = { site: $('site').value, full: $('full').checked };
  if (/^https?:\/\//i.test(raw)) args.url = raw; else args.q = raw;
  if ($('from').value) args.from = new Date($('from').value + 'T00:00:00').getTime();
  if ($('to').value) args.to = new Date($('to').value + 'T23:59:59').getTime();
  $('msg').className = 'muted'; $('msg').textContent = '搜尋中…';
  const r = await arch('arch_search', args);
  if (!r || !r.ok) { $('msg').className = 'bad'; $('msg').textContent = '搜尋失敗:' + ((r && r.error) || NO_BG); return; }
  $('root').textContent = '存檔資料夾:' + r.root;
  last = r.items;
  picked = new Set();
  $('msg').textContent = r.total ? `找到 ${r.total} 場` + (r.more ? `,只顯示最新 ${r.items.length} 場(請加條件縮小範圍)` : '')
    : (raw || args.site || args.from || args.to ? '沒有符合的場次' + (args.full ? '' : '(可以勾「也搜尋字幕內容」再試)') : '還沒有存檔');
  render(args.url ? [] : String(args.q || '').split(/\s+/).filter(Boolean).map(norm));
}

function render(toks) {
  const tb = $('tbl').querySelector('tbody');
  tb.textContent = '';
  const { g, kind } = mergeGroups(last);   // 同一場的分組(v1.25.0,arch-merge.js)
  const size = {}; g.forEach(x => { if (x >= 0) size[x] = (size[x] || 0) + 1; });
  last.forEach((it, i) => {
    const tr = document.createElement('tr');
    if (g[i] >= 0 && g[i] % 2) tr.className = 'g-odd';
    const grp = g[i] < 0 ? '' : kind[g[i]] === 'yt'
      ? `<div class="grp yt" title="同一個影片 ID">🔗 同一部影片(共 ${size[g[i]]} 段)<button data-a="grp" data-g="${g[i]}" style="margin-left:6px;padding:1px 6px">勾選這幾段</button></div>`
      : `<div class="grp near" title="同頻道、前後相隔 30 分鐘內">⏱ 可能是同一場(共 ${size[g[i]]} 段,請自己判斷)<button data-a="grp" data-g="${g[i]}" style="margin-left:6px;padding:1px 6px">勾選這幾段</button></div>`;
    const title = it.title || '(沒有標題)';
    const sub = [it.channel, it.rel.join('/')].filter(Boolean).join(' · ');
    let hits = '';
    if (it.hits && it.hits.length) {
      const t0 = it.startedAt;
      hits = '<ul class="hits">' + it.hits.map(h => `<li><span class="tm">${h.vt ? '▶ ' + hms(h.start) : h.t ? hms((h.t - t0) / 1000) : ''}</span>`
        + mark(h.text, toks) + (h.tr ? ` <span class="muted">/ ${mark(h.tr, toks)}</span>` : '') + '</li>').join('') + '</ul>';
    }
    tr.innerHTML = `<td class="sel"><input type="checkbox" data-i="${i}"${picked.has(i) ? ' checked' : ''}></td><td class="when">${when(it.startedAt)}</td>`
      + `<td class="site site-${it.site}">${SITE[it.site] || it.site}</td>`
      + `<td class="title">${it.url ? `<a href="${esc(it.url)}" target="_blank">${mark(title, toks)}</a>` : mark(title, toks)}`
      + `<div class="sub">${mark(sub, toks)}${it.mode === 'cc' ? ' · 影片字幕模式' : ''}</div>${grp}${hits}</td>`
      + `<td>${it.lines}${it.summary ? '<div class="done">✓ 已整理</div>' : ''}</td>`
      + `<td class="act"><button data-a="sum" data-i="${i}">整理</button>`
      + (it.summary ? `<button data-a="saved" data-i="${i}">看整理結果</button>` : '')
      + (it.srt ? `<button data-a="srt" data-i="${i}">SRT</button>` : '')
      + `<button data-a="dir" data-i="${i}">資料夾</button><button class="danger" data-a="del" data-i="${i}">刪除</button></td>`;
    tb.appendChild(tr);
  });
  window.__groups = g;
  mergeBar();
}

// ---------- 合併整理(v1.25.0) ----------
let picked = new Set();
function mergeBar() {
  const n = picked.size;
  $('mergeBar').style.display = n ? 'block' : 'none';
  const its = [...picked].map(i => last[i]).filter(Boolean);
  const folders = new Set(its.map(relKey));
  $('mergeInfo').textContent = `已勾選 ${n} 場` + (n < 2 ? '(至少勾 2 場才能合併)' : '')
    + (folders.size > 1 ? ';注意:勾到不同頻道 / 影片的場次' : '');
  $('mergeGo').disabled = n < 2;
}
$('tbl').addEventListener('change', e => {
  const c = e.target.closest('input[type=checkbox][data-i]');
  if (!c) return;
  if (c.checked) picked.add(Number(c.dataset.i)); else picked.delete(Number(c.dataset.i));
  mergeBar();
});
$('mergeClear').onclick = () => { picked.clear(); document.querySelectorAll('#tbl input[data-i]').forEach(c => c.checked = false); mergeBar(); };
$('mergeGo').onclick = () => {
  const its = [...picked].map(i => last[i]).filter(Boolean).sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  if (its.length < 2) return;
  const multi = JSON.stringify(its.map(it => [relKey(it), it.name]));
  chrome.tabs.create({ url: chrome.runtime.getURL('summary.html?multi=' + encodeURIComponent(multi)) });
};

$('tbl').onclick = async e => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.a === 'grp') {   // 勾選同一組的所有場次
    (window.__groups || []).forEach((x, i) => { if (x === Number(b.dataset.g)) picked.add(i); });
    document.querySelectorAll('#tbl input[data-i]').forEach(c => c.checked = picked.has(Number(c.dataset.i)));
    return mergeBar();
  }
  const it = last[b.dataset.i], a = b.dataset.a;
  const base = { rel: it.rel, name: it.name };
  const sumUrl = extra => chrome.runtime.getURL(`summary.html?arch=${encodeURIComponent(it.rel.join('/'))}&name=${encodeURIComponent(it.name)}${extra || ''}`);
  let r = { ok: true };
  if (a === 'sum') chrome.tabs.create({ url: sumUrl() });
  else if (a === 'saved') chrome.tabs.create({ url: sumUrl('&saved=1') });
  else if (a === 'srt') r = await arch('arch_open_file', { ...base, ext: '.srt' });
  else if (a === 'dir') r = await arch('arch_open', { rel: it.rel });
  else if (a === 'del') {
    if (!confirm(`刪除這一場的字幕存檔?\n\n${when(it.startedAt)}  ${it.title || it.rel.join('/')}\n\n會刪除 .jsonl、.srt 與整理結果,無法復原。`)) return;
    r = await arch('arch_delete', base);
    if (r && r.ok) { $('msg').className = 'muted'; $('msg').textContent = '已刪除:' + r.removed.join('、'); return search(); }
  }
  if (!r || !r.ok) { $('msg').className = 'bad'; $('msg').textContent = (r && r.error) || NO_BG; }
};

$('go').onclick = search;
$('q').onkeydown = e => { if (e.key === 'Enter') search(); };
['site', 'from', 'to', 'full'].forEach(id => $(id).onchange = search);
$('reset').onclick = () => { $('q').value = ''; $('site').value = ''; $('from').value = $('to').value = ''; $('full').checked = false; search(); };

(async () => {
  // 從歷史面板開啟:帶入這個分頁目前存檔的網址
  if (Q.get('q')) $('q').value = Q.get('q');
  else if (Q.get('tab')) {
    const k = await chrome.runtime.sendMessage({ type: 'archKey', tabId: Number(Q.get('tab')), url: '' });
    if (k && k.cur && k.cur.url) $('q').value = k.cur.url;
  }
  search();
})();
