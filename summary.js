// 直播整理(v1.20.0):依字幕做摘要、重點、時間軸,並整理建議加入修正字典 / 翻譯術語表的內容
// 只在使用者按下「開始整理」時執行。長直播自動分段:每段先整理,再合併成整場(段落太多時分層合併)
const $ = id => document.getElementById(id);
// 背景沒有回應:通常是更新後還沒重新載入擴充功能(新頁面已讀到新檔案,背景仍是舊版)
const NO_BG = '擴充功能背景沒有回應:請到 chrome://extensions 按「直播即時字幕」的重新載入,再重新開啟這一頁';
const Q = new URLSearchParams(location.search);
const TAB = Q.get('tab') != null ? Number(Q.get('tab')) : null;
let info = null, data = null, result = null, cancelled = false;

const TL_NAME = { 'zh-TW': '繁體中文(台灣用語)', 'zh-CN': '簡體中文', ja: '日文', en: '英文', ko: '韓文' };
const pad = n => String(n).padStart(2, '0');
const hms = sec => { sec = Math.max(0, Math.floor(sec)); const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60);
  return `${h}:${pad(m)}:${pad(sec % 60)}`; };
const toSec = label => { const p = String(label || '').replace(/[^\d:]/g, '').split(':').map(Number);
  return p.length ? p.reduce((a, b) => a * 60 + b, 0) : NaN; };
const LAUGH = /^[はハあアぁァwｗ草ーっッ～〜!！ふフへヘ]+$/u;

// ---------- 來源 ----------
async function loadSource(kind) {
  $('srcInfo').textContent = '';
  if (kind === 'file') { $('file').click(); return; }
  if (kind === 'browse') { chrome.tabs.create({ url: chrome.runtime.getURL('archive.html') }); $('src').value = data && data.kind || 'cur'; return; }
  if (kind === 'arch') return loadArch(ARCH.rel, ARCH.name);
  let entries = [], meta = {}, rel = null, name = '';
  if (kind === 'cur') {
    entries = await chrome.runtime.sendMessage({ type: 'getHistory', tabId: TAB ?? undefined }) || [];
    const st = await chrome.runtime.sendMessage({ type: 'getState' });
    const k = await chrome.runtime.sendMessage({ type: 'archKey', tabId: TAB ?? st.tabId, url: '' });
    meta = { title: st.title || '', startedAt: st.startedAt, url: k.cur ? k.cur.url : '' };
    if (k.cur) { rel = k.cur.rel; name = k.cur.name; }
  } else {
    const p = await chrome.runtime.sendMessage({ type: 'getPrevHistory', tabId: TAB ?? undefined });
    if (p) {
      entries = p.entries; meta = p.meta || {}; name = p.file || '';
      if (meta.url) rel = (await chrome.runtime.sendMessage({ type: 'archKey', url: meta.url })).rel;
      if (p.cut) $('srcInfo').textContent = `(只讀回最後部分,前面 ${p.cut} 句請用「開啟存檔檔案」)`;
    }
  }
  setData({ entries, meta, rel, name, kind });
}
// 從存檔瀏覽頁開啟(v1.21.0):summary.html?arch=youtube/影片ID&name=場次[&saved=1 看上次的整理結果]
const ARCH = Q.get('arch') ? { rel: Q.get('arch').split('/'), name: Q.get('name') || '' } : null;
async function loadArch(rel, name) {
  const r = await chrome.runtime.sendMessage({ type: 'arch', cmd: 'arch_read', args: { rel, name } });
  if (!r || !r.ok) { $('srcInfo').textContent = '讀取失敗:' + ((r && r.error) || NO_BG); setData({ entries: [], meta: {}, rel, name, kind: 'arch' }); return; }
  if (r.cut) $('srcInfo').textContent = `(檔案太大,只讀了最後 ${r.entries.length} 句;前面 ${r.cut} 句請用「開啟存檔檔案」)`;
  setData({ entries: r.entries, meta: r.meta || {}, rel, name, kind: 'arch' });
}
async function showSaved() {
  const r = await chrome.runtime.sendMessage({ type: 'arch', cmd: 'arch_read', args: { rel: ARCH.rel, name: ARCH.name, ext: '.summary.json' } });
  let o = null;
  try { o = r && r.ok && JSON.parse(r.text); } catch {}
  if (!o) { progress('讀取上次的整理結果失敗:' + ((r && r.error) || '格式不正確')); return; }
  result = { dict: [], terms: [], sus: [], ...o };
  render();
  progress(`這是 ${o.createdAt ? new Date(o.createdAt).toLocaleString() : ''} 的整理結果(${o.model || ''});按「開始整理」會重新整理`);
}
$('file').onchange = async () => {
  const f = $('file').files[0];
  if (!f) return;
  const meta = {}, entries = [];
  for (const line of (await f.text()).split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { const o = JSON.parse(line); if (o.type === 'meta') Object.assign(meta, o); else entries.push(o); } catch {}
  }
  const rel = meta.url ? (await chrome.runtime.sendMessage({ type: 'archKey', url: meta.url })).rel : null;
  setData({ entries, meta, rel, name: f.name.replace(/\.jsonl$/i, ''), kind: 'file' });
};
$('src').onchange = () => loadSource($('src').value);

function setData(d) {
  d.entries = (d.entries || []).filter(e => (e.fix || e.text || '').trim());
  if (d.entries.some(e => e.vt)) d.entries.sort((a, b) => a.start - b.start);
  // 標題去掉通知數「(1) 」與「 - YouTube」等(舊存檔沒有處理過)
  d.meta.title = String(d.meta.title || '').replace(/^\(\d+\)\s*/, '').replace(/\s*[-|]\s*(YouTube|Twitch|TwitCasting|ツイキャス)\s*$/, '').trim();
  data = d;
  const t0 = d.entries.length ? (d.entries[0].t || d.meta.startedAt || 0) : 0;
  for (const e of d.entries) e._sec = e.vt ? e.start : e.t ? (e.t - t0) / 1000 : (e.start || 0);
  const when = d.meta.startedAt ? new Date(d.meta.startedAt).toLocaleString() : '';
  $('srcTitle').textContent = `${d.meta.title || '(沒有標題)'}${when ? ' — ' + when : ''}${d.meta.url ? ' — ' + d.meta.url : ''}`;
  const chars = d.entries.reduce((a, e) => a + (e.fix || e.text).length, 0);
  $('srcInfo').textContent = (d.entries.length ? `${d.entries.length} 句、約 ${chars} 字` : '沒有字幕') + ' ' + $('srcInfo').textContent;
  $('run').disabled = !d.entries.length || !info || info.pure;
  showInfo();
}

function showInfo() {
  if (!info) return;
  const lines = [`整理用的 AI:${info.label}`];
  if (data && data.entries.length) {
    const chars = data.entries.reduce((a, e) => a + (e.fix || e.text).length + 12, 0);
    const n = Math.max(1, Math.ceil(chars / info.chunk));
    lines.push(`每段最多約 ${info.chunk} 字 → 預計分 ${n} 段${n > 1 ? ',整理完再合併' : ''}`);
  }
  if (info.boost) lines.push(`整理時會用 context ${info.boost} 重新載入本機模型(下次開始字幕時自動換回)`);
  let html = lines.map(esc).join('<br>');
  if (info.pure) html += '<br><span class="bad">整理要用通用模型(Qwen、Gemma 等);目前選到的是純翻譯模型,請到設定頁「整理」換模型。</span>';
  if (info.busy) html += '<br><span class="warn">字幕正在進行中:整理會跟字幕搶顯示卡,建議停止字幕後再整理(進行中不會加大 context)。</span>';
  $('info').innerHTML = html;
}
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

// ---------- 可疑句(辨識錯誤、熱詞誤插入) ----------
function markSuspects(E, names) {
  const all = E.map(e => e.fix || e.text);
  const cnt = {};
  for (const n of names) if (n && n.length >= 2) cnt[n] = all.filter(t => t.includes(n)).length;
  for (const e of E) {
    const t = e.fix || e.text, why = [];
    const core = t.replace(/[\s\p{P}\p{S}]/gu, ''), n = [...core].length;
    if (!e.vt) {
      const sec = Math.max(0, (e.end ?? 0) - (e.start ?? 0)), cjk = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(t);
      if (sec >= 3 && n / sec < (cjk ? 1.2 : 3)) why.push('字數比聲音長度少很多');
      if (sec >= 1 && n / sec > (cjk ? 14 : 25)) why.push('字數比聲音長度多很多');
    }
    const rep = core.match(/(.{2,8}?)\1{3,}/u);
    if (rep && !LAUGH.test(rep[1])) why.push('同一段重複很多次');
    // 字典熱詞整場只出現一兩次,而且這句幾乎只有那個詞:很可能是熱詞被誤插入
    for (const nm of Object.keys(cnt)) if (cnt[nm] <= 2 && t.includes(nm) && n <= [...nm].length + 8) { why.push('熱詞單獨出現:' + nm); break; }
    e._sus = why;
  }
}

// ---------- AI ----------
async function ai(p) {
  const r = await chrome.runtime.sendMessage({ type: 'sumCall', p });
  if (!r || !r.ok) throw new Error((r && r.error) || 'AI 沒有回應');
  return r.text;
}
function parseJSON(t) {
  try { return JSON.parse(t); } catch {}
  const m = String(t).match(/\{[\s\S]*\}/);
  if (m) try { return JSON.parse(m[0]); } catch {}
  return null;
}
async function aiJSON(p, check) {
  for (let i = 0; i < 2; i++) {
    const o = parseJSON(await ai(p));
    if (o && check(o)) return o;
    if (cancelled) break;
  }
  throw new Error('AI 回傳的格式不正確(重試一次仍失敗)');
}
const arr = (props, req) => ({ type: 'array', items: { type: 'object', properties: props, required: req } });
const S = { type: 'string' };
const MAP_SCHEMA = { type: 'object', required: ['summary', 'points', 'topics', 'entities', 'terms'], properties: {
  summary: S, points: arr({ time: S, text: S }, ['time', 'text']), topics: arr({ time: S, title: S }, ['time', 'title']),
  entities: arr({ name: S, variants: { type: 'array', items: S }, type: S }, ['name', 'variants', 'type']),
  terms: arr({ src: S, tr: S }, ['src', 'tr']) } };
const RED_SCHEMA = { type: 'object', required: ['summary', 'highlights', 'timeline'], properties: {
  summary: S, highlights: arr({ time: S, text: S }, ['time', 'text']), timeline: arr({ time: S, title: S }, ['time', 'title']) } };

const COMMON = names => [
  '注意:',
  '- 字幕是語音辨識結果,可能聽錯:同音字、人名寫錯、同一個名詞前後寫法不一致。',
  '- 行首有「?」的句子很可能是辨識錯誤或雜訊,除非前後文能證實,否則不要採用。',
  '- 修正字典的熱詞有時會被誤插入:前後文接不上、突然冒出來的專有名詞不要當成事實。',
  '- 不確定的內容不要寫成事實,不要加入字幕裡沒有的內容。',
  names.length ? '- 已知專有名詞(正確寫法):' + names.join('、') : ''
].filter(Boolean).join('\n');

async function mapChunk(text, i, n, tl, names) {
  const sys = `你是直播內容整理助手。下面是一場直播的字幕(第 ${i}/${n} 段),每行開頭的 [時:分:秒] 是時間。\n${COMMON(names)}\n`
    + `用${tl}輸出 JSON(time 照抄行首的時間,例如 0:12:34):\n`
    + '{"summary":"這一段的摘要(3~6 句)","points":[{"time":"0:12:34","text":"重點"}],"topics":[{"time":"0:10:00","title":"話題"}],'
    + '"entities":[{"name":"人名 / 專有名詞的正確寫法","variants":["字幕裡出現的其他寫法或聽錯的寫法"],"type":"人名 / 作品 / 遊戲 / 用語 / 其他"}],'
    + `"terms":[{"src":"原文的專有名詞","tr":"建議的${tl}譯名"}]}\n`
    + 'entities 只列字幕裡真的出現的;variants 只放字幕裡真的出現過、跟 name 不同的寫法,沒有就空陣列。';
  return aiJSON({ messages: [{ role: 'system', content: sys }, { role: 'user', content: text }], params: { temperature: 0.2 },
                  json: true, schema: MAP_SCHEMA, maxTokens: 2000 }, o => typeof o.summary === 'string');
}
async function reduce(parts, table, tl, final) {
  const sys = `下面是一場直播分段整理的結果(依時間順序)與名詞對照表。請合併成${final ? '整場' : '這幾段'}的整理,用${tl}輸出 JSON:\n`
    + '{"summary":"' + (final ? '整場摘要(2~4 段,段落之間用 \\n 分隔)' : '摘要(3~6 句)') + '","highlights":[{"time":"0:12:34","text":"重點"}],"timeline":[{"time":"0:10:00","title":"話題"}]}\n'
    + '- 人名與專有名詞一律用名詞對照表的寫法\n- time 沿用分段結果裡的時間\n'
    + (final ? '- 重點 5~12 個,挑最重要、最有趣的;時間軸依時間排序,相近的話題合併\n' : '- 重點與時間軸保留重要的,依時間排序\n')
    + '- 不要加入分段結果裡沒有的內容';
  const u = (table ? '【名詞對照表】\n' + table + '\n\n' : '') + parts.map((p, i) => `【第 ${i + 1} 段】\n` + JSON.stringify(p)).join('\n\n');
  return aiJSON({ messages: [{ role: 'system', content: sys }, { role: 'user', content: u }], params: { temperature: 0.2 },
                  json: true, schema: RED_SCHEMA, maxTokens: final ? 3000 : 2000 }, o => typeof o.summary === 'string');
}

// ---------- 整理流程 ----------
function progress(t) { $('progress').textContent = t; }
$('cancel').onclick = () => { cancelled = true; progress($('progress').textContent + '\n停止中(等目前這一步做完)…'); };

$('run').onclick = async () => {
  if (!data || !data.entries.length) return;
  cancelled = false; $('run').disabled = true; $('cancel').disabled = false; $('out').style.display = 'none';
  const t0 = Date.now();
  const el = () => `(已經 ${Math.round((Date.now() - t0) / 1000)} 秒)`;
  try {
    progress('準備 AI 中…' + (info.boost ? `(以 context ${info.boost} 載入本機模型,可能要幾十秒)` : ''));
    const pr = await chrome.runtime.sendMessage({ type: 'sumPrepare' });
    if (!pr || !pr.ok) throw new Error((pr && pr.error) || '無法準備 AI');
    if (pr.info) info = pr.info;
    const tl = TL_NAME[info.targetLang] || info.targetLang || '繁體中文';
    const names = info.names || [];
    const E = data.entries;
    markSuspects(E, names);
    // 分段
    const chunks = [];
    let cur = [], len = 0;
    for (const e of E) {
      const line = `[${hms(e._sec)}]${e._sus.length ? '?' : ''} ${e.fix || e.text}`;
      if (len + line.length > info.chunk && cur.length) { chunks.push(cur.join('\n')); cur = []; len = 0; }
      cur.push(line); len += line.length + 1;
    }
    if (cur.length) chunks.push(cur.join('\n'));
    const maps = [];
    for (let i = 0; i < chunks.length; i++) {
      if (cancelled) throw new Error('已停止');
      progress(`整理第 ${i + 1} / ${chunks.length} 段… ${el()}`);
      maps.push(await mapChunk(chunks[i], i + 1, chunks.length, tl, names));
    }
    // 名詞對照表(合併各段;只保留字幕裡真的出現的寫法)
    const allText = E.map(e => e.fix || e.text).join('\n');
    const ents = new Map();
    for (const m of maps) for (const x of m.entities || []) {
      const name = String(x.name || '').trim();
      if (!name) continue;
      const o = ents.get(name) || { name, type: x.type || '', variants: new Set() };
      for (const v of x.variants || []) { const s = String(v).trim(); if (s && s !== name) o.variants.add(s); }
      ents.set(name, o);
    }
    const table = [...ents.values()].map(o => o.name + (o.variants.size ? '(字幕中也寫成:' + [...o.variants].join('、') + ')' : '')).join('\n');
    // 合併:只有一段時直接用;段落太多時分層合併
    let fin;
    if (maps.length === 1) fin = { summary: maps[0].summary, highlights: maps[0].points || [], timeline: maps[0].topics || [] };
    else {
      let parts = maps.map(m => ({ summary: m.summary, points: m.points, topics: m.topics }));
      let round = 0;
      while (parts.length > 1 && JSON.stringify(parts).length + table.length > info.chunk) {
        round++;
        const groups = [];
        let g = [], gl = 0;
        for (const p of parts) {
          const l = JSON.stringify(p).length;
          if (gl + l + table.length > info.chunk && g.length) { groups.push(g); g = []; gl = 0; }
          g.push(p); gl += l;
        }
        if (g.length) groups.push(g);
        if (groups.length === parts.length) break;   // 單段就太長,直接做最後合併
        const next = [];
        for (let i = 0; i < groups.length; i++) {
          if (cancelled) throw new Error('已停止');
          progress(`合併(第 ${round} 層)${i + 1} / ${groups.length}… ${el()}`);
          const r = await reduce(groups[i], table, tl, false);
          next.push({ summary: r.summary, points: r.highlights, topics: r.timeline });
        }
        parts = next;
      }
      if (cancelled) throw new Error('已停止');
      progress(`合併成整場的整理… ${el()}`);
      fin = await reduce(parts, table, tl, true);
    }
    // 字典建議:名詞的其他寫法(字幕裡真的出現,而且不是正確寫法的一部分)
    const count = s => E.reduce((a, e) => a + ((e.fix || e.text).split(s).length - 1), 0);
    const known = new Set([...names, ...(info.terms || [])]);
    const dict = [];
    for (const o of ents.values()) for (const v of o.variants) {
      // 已知的正確寫法(字典熱詞 / 術語表)不當成錯字
      if ([...v].length < 2 || o.name.includes(v) || v.includes(o.name) || !allText.includes(v) || known.has(v)) continue;
      dict.push({ wrong: v, right: o.name, n: count(v), type: o.type });
    }
    dict.sort((a, b) => b.n - a.n);
    // 術語建議:術語表還沒有、字幕裡真的出現的
    const have = new Set(info.terms || []), terms = new Map();
    for (const m of maps) for (const x of m.terms || []) {
      const src = String(x.src || '').trim(), tr = String(x.tr || '').trim();
      if (!src || !tr || src === tr || have.has(src) || terms.has(src) || !allText.includes(src)) continue;
      terms.set(src, { src, tr, n: count(src) });
    }
    result = { ...fin, dict, terms: [...terms.values()].sort((a, b) => b.n - a.n),
               sus: E.filter(e => e._sus.length).map(e => ({ time: hms(e._sec), text: e.fix || e.text, why: e._sus.join('、') })),
               model: info.label, createdAt: Date.now(), chunks: chunks.length };
    render();
    progress(`完成:${chunks.length} 段,${Math.round((Date.now() - t0) / 1000)} 秒`);
  } catch (e) {
    progress('整理失敗:' + e.message);
  } finally {
    $('run').disabled = false; $('cancel').disabled = true;
  }
};

// ---------- 顯示 ----------
function timeEl(label) {
  // YouTube 影片字幕模式(影片時間):點時間跳到影片的那個位置
  const sec = toSec(label), url = data.meta.url || '';
  const vt = data.entries.some(e => e.vt) && /youtube\.com\/watch|youtu\.be\//.test(url) && !isNaN(sec);
  const a = document.createElement(vt ? 'a' : 'span');
  a.className = 'time'; a.textContent = label;
  if (vt) { const u = new URL(url); u.searchParams.set('t', sec + 's'); a.href = u.href; a.target = '_blank'; }
  return a;
}
function list(id, items, key) {
  const ul = $(id); ul.textContent = '';
  for (const x of items || []) { const li = document.createElement('li'); li.append(timeEl(x.time), ' ', x[key]); ul.appendChild(li); }
}
function render() {
  const r = result;
  $('out').style.display = '';
  $('summary').textContent = '';
  for (const p of String(r.summary || '').split(/\n+/)) if (p.trim()) { const e = document.createElement('p'); e.textContent = p.trim(); $('summary').appendChild(e); }
  list('highlights', r.highlights, 'text');
  list('timeline', [...(r.timeline || [])].sort((a, b) => toSec(a.time) - toSec(b.time)), 'title');
  const tb = $('dictTbl').querySelector('tbody'); tb.textContent = '';
  r.dict.forEach((d, i) => {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td><input type="checkbox" data-i="${i}" ${d.n >= 2 ? 'checked' : ''}></td><td>${esc(d.wrong)}</td><td>${esc(d.right)}</td><td class="n">${d.n}</td><td class="n">${esc(d.type)}</td>`;
    tb.appendChild(tr);
  });
  if (!r.dict.length) tb.innerHTML = '<tr><td colspan="5" class="muted">沒有找到需要統一的寫法</td></tr>';
  const tt = $('termTbl').querySelector('tbody'); tt.textContent = '';
  r.terms.forEach((d, i) => {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td><input type="checkbox" data-i="${i}" ${d.n >= 2 ? 'checked' : ''}></td><td>${esc(d.src)}</td><td><input type="text" value="${esc(d.tr)}" data-i="${i}" style="width:95%;background:#262626;color:#eee;border:1px solid #444"></td><td class="n">${d.n}</td>`;
    tt.appendChild(tr);
  });
  if (!r.terms.length) tt.innerHTML = '<tr><td colspan="4" class="muted">沒有新的術語建議</td></tr>';
  $('susHead').textContent = `共 ${r.sus.length} 句(點開查看)`;
  const ul = $('susList'); ul.textContent = '';
  for (const s of r.sus) { const li = document.createElement('li'); li.append(timeEl(s.time), ' ', s.text, ' ');
    const w = document.createElement('span'); w.className = 'sus'; w.textContent = '(' + s.why + ')'; li.appendChild(w); ul.appendChild(li); }
  $('dictOut').value = $('termOut').value = '';
}

// ---------- 複製字典 / 術語 ----------
const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
$('dictAll').onchange = () => $('dictTbl').querySelectorAll('tbody input[type=checkbox]').forEach(c => c.checked = $('dictAll').checked);
$('termAll').onchange = () => $('termTbl').querySelectorAll('tbody input[type=checkbox]').forEach(c => c.checked = $('termAll').checked);
$('dictCopy').onclick = () => {
  const sel = [...$('dictTbl').querySelectorAll('tbody input[type=checkbox]:checked')].map(c => result.dict[c.dataset.i]);
  const by = new Map();
  for (const d of sel) { if (!by.has(d.right)) by.set(d.right, []); by.get(d.right).push(d.wrong); }
  const lines = [`# 直播整理建議 ${today()}${data.meta.title ? ':' + data.meta.title : ''}`];
  for (const [right, wrongs] of by) { lines.push(`${wrongs.join('|')} => ${right}`); if ($('dictHot').checked) lines.push('+' + right); }
  $('dictOut').value = sel.length ? lines.join('\n') + '\n' : '';
  copy($('dictOut').value, sel.length ? `已複製 ${by.size} 條規則` : '沒有勾選');
};
$('termCopy').onclick = () => {
  const sel = [...$('termTbl').querySelectorAll('tbody input[type=checkbox]:checked')].map(c => {
    const d = result.terms[c.dataset.i];
    const t = $('termTbl').querySelector(`tbody input[type=text][data-i="${c.dataset.i}"]`);
    return { src: d.src, tr: (t ? t.value : d.tr).trim() };
  }).filter(d => d.tr);
  $('termOut').value = sel.map(d => `${d.src} => ${d.tr} #直播整理建議 ${today()}`).join('\n') + (sel.length ? '\n' : '');
  copy($('termOut').value, sel.length ? `已複製 ${sel.length} 個術語` : '沒有勾選');
};
function copy(text, msg) {
  if (text) navigator.clipboard.writeText(text).catch(() => {});
  $('saveMsg').textContent = msg; setTimeout(() => $('saveMsg').textContent = '', 2500);
}

// ---------- 匯出 ----------
function markdown() {
  const r = result, m = data.meta;
  const L = [`# ${m.title || '直播整理'}`, ''];
  if (m.url) L.push(m.url);
  if (m.startedAt) L.push(new Date(m.startedAt).toLocaleString());
  L.push('', '## 摘要', '', ...String(r.summary || '').split(/\n+/).filter(Boolean).map(p => p.trim() + '\n'));
  L.push('## 重點', '', ...(r.highlights || []).map(h => `- ${h.time} ${h.text}`), '');
  L.push('## 時間軸', '', ...[...(r.timeline || [])].sort((a, b) => toSec(a.time) - toSec(b.time)).map(h => `- ${h.time} ${h.title}`), '');
  L.push(`> 由直播即時字幕整理(${r.model})。字幕是語音辨識結果,內容可能有誤。`);
  return L.join('\n');
}
$('copyMd').onclick = () => copy(markdown(), '已複製');
$('saveMd').onclick = () => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['\ufeff' + markdown()], { type: 'text/markdown' }));
  a.download = (data.name || 'summary') + '.summary.md'; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
};
$('saveArch').onclick = async () => {
  if (!data.rel || !data.name) { copy('', '這份字幕沒有對應的存檔位置(請用「下載 .md」)'); return; }
  const text = JSON.stringify({ meta: data.meta, ...result, markdown: markdown() }, null, 2);
  const r = await chrome.runtime.sendMessage({ type: 'sumSave', rel: data.rel, name: data.name, text });
  copy('', r && r.ok ? '已存到 ' + r.path : '存檔失敗:' + ((r && r.error) || ''));
};

// ---------- 開始 ----------
(async () => {
  info = await chrome.runtime.sendMessage({ type: 'sumInfo' });
  if (!info || !info.ok) { $('info').textContent = '讀取設定失敗:' + ((info && info.error) || ''); info = null; }
  if (ARCH) {
    const o = $('src').querySelector('option[value=arch]');
    o.style.display = ''; o.textContent = '存檔:' + ARCH.rel.join('/') + ' ' + ARCH.name;
    $('src').value = 'arch';
    await loadArch(ARCH.rel, ARCH.name);
    if (Q.get('saved')) await showSaved();
    return;
  }
  const src = Q.get('src') || 'cur';
  $('src').value = src === 'prev' ? 'prev' : 'cur';
  await loadSource($('src').value);
})();
