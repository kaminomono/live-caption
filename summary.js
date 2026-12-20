// 直播整理(v1.20.0):依字幕做摘要、重點、時間軸
// 只在使用者按下「開始整理」時執行。長直播自動分段:每段先整理,再合併成整場(段落太多時分層合併)
// v1.23.0:提示詞依模型大小選預設(sum-prompts.js)、可選詳細程度與自訂提示詞;
//          不再列出字典 / 術語建議與可疑句(可疑句仍在送給 AI 時標「?」),輸出量都留給摘要
// v1.24.0:結構改為 整體摘要(結論 + 重點條列)/ 內容時間軸(時段 + 主題 + 內容,直接由分段結果接起來)/
//          主題分析 / 整體觀察(後兩項只有完整版);已知專有名詞只給這段真的出現(而且不在可疑句裡)的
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
  if (kind === 'arch') return MULTI ? loadMulti(MULTI) : loadArch(ARCH.rel, ARCH.name);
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
// ---------- 合併同一場的其他段(v1.25.0) ----------
// 存檔瀏覽頁勾選好幾場:summary.html?multi=[["youtube/影片ID","場次"],…];載入任何一場後,也會找存檔裡同一場的其他段讓使用者勾選
const MULTI = (() => { try { const m = JSON.parse(Q.get('multi') || 'null'); return Array.isArray(m) && m.length ? m : null; } catch { return null; } })();
async function readArch(rel, name) {
  const r = await chrome.runtime.sendMessage({ type: 'arch', cmd: 'arch_read', args: { rel, name } });
  if (!r || !r.ok) throw new Error(((r && r.error) || NO_BG) + `(${rel.join('/')} ${name})`);
  return r;
}
// 把 d(目前載入的)跟存檔裡的幾場合併:時間最早的那一場當作存檔位置(整理結果存在那裡)
async function mergeInto(d, list) {
  const lists = [d.entries], parts = [...(d.parts || [{ rel: d.rel, name: d.name, startedAt: d.meta.startedAt }])];
  let cut = 0;
  for (const [rel, name] of list) {
    const r = await readArch(rel, name);
    lists.push(r.entries); cut += r.cut || 0;
    parts.push({ rel, name, startedAt: (r.meta || {}).startedAt, title: (r.meta || {}).title, url: (r.meta || {}).url });
  }
  parts.sort((a, b) => (a.startedAt || Infinity) - (b.startedAt || Infinity));
  const first = parts.find(p => p.rel && p.name) || parts[0];
  const meta = { ...d.meta, startedAt: Math.min(...parts.map(p => p.startedAt || Infinity).filter(isFinite), d.meta.startedAt || Infinity) };
  if (!meta.title) meta.title = first.title || ''; if (!meta.url) meta.url = first.url || '';
  $('srcInfo').textContent = cut ? `(有檔案太大,只讀了最後部分;共略過 ${cut} 句)` : '';
  setData({ ...d, entries: mergeEntries(lists), meta, rel: first.rel, name: first.name, parts });
}
async function loadMulti(list) {
  const [rel0, name0] = list[0];
  try {
    const r = await readArch(rel0.split('/'), name0);
    const d = { entries: r.entries, meta: r.meta || {}, rel: rel0.split('/'), name: name0, kind: 'arch' };
    d.parts = [{ rel: d.rel, name: name0, startedAt: d.meta.startedAt }];
    await mergeInto(d, list.slice(1).map(([rel, name]) => [rel.split('/'), name]));
  } catch (e) { $('srcInfo').textContent = '讀取失敗:' + e.message; setData({ entries: [], meta: {}, rel: null, name: '', kind: 'arch' }); }
}
let mergeCands = [];
async function suggestMerge(d) {
  $('mergeBox').style.display = 'none';
  if (!d.rel || !d.name) return;
  const r = await chrome.runtime.sendMessage({ type: 'arch', cmd: 'arch_search', args: { rel: d.rel } }).catch(() => null);
  if (!r || !r.ok || data !== d) return;
  const have = new Set((d.parts || [{ rel: d.rel, name: d.name }]).map(p => p.rel.join('/') + '|' + p.name));
  const lastT = d.entries.length ? d.entries[d.entries.length - 1].t : 0;
  const cur = { rel: d.rel, name: d.name, startedAt: d.meta.startedAt || (d.entries[0] && d.entries[0].t) || 0, savedAt: lastT || d.meta.savedAt };
  mergeCands = mergeCandidates(cur, r.items || []).filter(c => !have.has(relKey(c.it) + '|' + c.it.name));
  if (!mergeCands.length) return;
  const yt = d.rel[0] === 'youtube';
  $('mergeHead').textContent = yt ? `存檔裡還有這部影片的另外 ${mergeCands.length} 段,要一起整理嗎?`
    : `存檔裡有同頻道、時間相近(相隔 30 分鐘內)的 ${mergeCands.length} 段,如果是同一場直播可以勾選一起整理:`;
  const L = $('mergeList'); L.textContent = '';
  mergeCands.forEach((c, i) => {
    const lb = document.createElement('label'), cb = document.createElement('input');
    cb.type = 'checkbox'; cb.dataset.i = i; cb.checked = c.auto;
    const mins = Math.round(((c.it.savedAt || c.it.startedAt) - c.it.startedAt) / 60000);
    const gap = c.gap ? `,相隔 ${Math.round(c.gap / 60000)} 分鐘` : ',時間重疊';
    const sp = document.createElement('span'); sp.className = 'muted';
    sp.textContent = `約 ${mins} 分鐘、${c.it.lines} 句${gap}`;
    lb.append(cb, ' ' + new Date(c.it.startedAt).toLocaleString() + ' ' + (c.it.title || ''), sp);
    L.appendChild(lb);
  });
  $('mergeBox').style.display = '';
}
$('mergeApply').onclick = async () => {
  const sel = [...$('mergeList').querySelectorAll('input:checked')].map(c => mergeCands[c.dataset.i].it);
  if (!sel.length || !data) return;
  $('mergeApply').disabled = true;
  try { await mergeInto(data, sel.map(it => [it.rel, it.name])); }
  catch (e) { $('srcInfo').textContent = '合併失敗:' + e.message; }
  $('mergeApply').disabled = false;
};

async function showSaved() {
  const r = await chrome.runtime.sendMessage({ type: 'arch', cmd: 'arch_read', args: { rel: ARCH.rel, name: ARCH.name, ext: '.summary.json' } });
  let o = null;
  try { o = r && r.ok && JSON.parse(r.text); } catch {}
  if (!o) { progress('讀取上次的整理結果失敗:' + ((r && r.error) || '格式不正確')); return; }
  result = o;   // 舊版(v1.22 以前)的結果可能還有 dict / terms / sus,不再顯示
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
$('layout').onchange = () => { chrome.storage.local.set({ sumLayout: $('layout').value }); showInfo(); };

function setData(d) {
  d.entries = (d.entries || []).filter(e => (e.fix || e.text || '').trim());
  if (d.entries.some(e => e.vt)) d.entries.sort((a, b) => a.start - b.start);
  else if (d.parts && d.parts.length > 1) d.entries.sort((a, b) => (a.t || 0) - (b.t || 0));
  // 標題去掉通知數「(1) 」與「 - YouTube」等(舊存檔沒有處理過)
  d.meta.title = String(d.meta.title || '').replace(/^\(\d+\)\s*/, '').replace(/\s*[-|]\s*(YouTube|Twitch|TwitCasting|ツイキャス)\s*$/, '').trim();
  data = d;
  const t0 = d.entries.length ? (d.entries[0].t || d.meta.startedAt || 0) : 0;
  for (const e of d.entries) e._sec = e.vt ? e.start : e.t ? (e.t - t0) / 1000 : (e.start || 0);
  const when = d.meta.startedAt ? new Date(d.meta.startedAt).toLocaleString() : '';
  $('srcTitle').textContent = `${d.meta.title || '(沒有標題)'}${when ? ' — ' + when : ''}${d.meta.url ? ' — ' + d.meta.url : ''}`
    + (d.parts && d.parts.length > 1 ? ` — 合併 ${d.parts.length} 段` : '');
  const chars = d.entries.reduce((a, e) => a + (e.fix || e.text).length, 0);
  $('srcInfo').textContent = (d.entries.length ? `${d.entries.length} 句、約 ${chars} 字` : '沒有字幕') + ' ' + $('srcInfo').textContent;
  $('run').disabled = !d.entries.length || !info || info.pure;
  showInfo();
  suggestMerge(d);
}

function showInfo() {
  if (!info) return;
  const lines = [`整理用的 AI:${info.label}`];
  const pl = plan();
  lines.push(`提示詞:${SUM_PRESETS[pl.preset].label}${info.sumPreset === 'auto' ? '(自動判斷)' : ''}`
    + `${pl.custom ? ',使用自訂提示詞' : ''};詳細程度:${SUM_DETAIL[pl.detail].label};${pl.layout === 'full' ? '完整版' : '精簡版'}`);
  if (data && data.entries.length) {
    const chars = data.entries.reduce((a, e) => a + (e.fix || e.text).length + 12, 0);
    const n = Math.max(1, Math.ceil(chars / pl.chunk));
    lines.push(`每段最多約 ${pl.chunk} 字 → 預計分 ${n} 段,再寫整體摘要${pl.layout === 'full' ? '與主題分析' : ''}`);
  }
  if (info.boost) lines.push(`整理時會用 context ${info.boost} 重新載入本機模型(下次開始字幕時自動換回)`);
  let html = lines.map(esc).join('<br>');
  if (info.pure) html += '<br><span class="bad">整理要用通用模型(Qwen、Gemma 等);目前選到的是純翻譯模型,請到設定頁「整理」換模型。</span>';
  if (info.busy) html += '<br><span class="warn">字幕正在進行中:整理會跟字幕搶顯示卡,建議停止字幕後再整理(進行中不會加大 context)。</span>';
  $('info').innerHTML = html;
}
// 這次整理用的提示詞預設、詳細程度、每段字數與輸出上限
//   每段字數:自訂(設定頁「每段最多幾個字」)> 預設依詳細程度 > 依 context 推算的上限(info.chunk)
//   本機模型再依 context 檢查:輸入 + 指示 + 輸出要放得下
function plan() {
  const preset = SUM_PRESETS[info.sumPreset] ? info.sumPreset : sumPresetFor(info.ai, info.model);
  const detail = SUM_DETAIL[info.sumDetail] ? info.sumDetail : 'standard';
  const layout = $('layout').value === 'compact' ? 'compact' : 'full';
  const d = SUM_DETAIL[detail];
  let chunk = info.chunk, mapTok = d.mapTok, ovTok = d.ovTok, thTok = d.thTok, redLimit = 30000;
  if (!info.userChunk && SUM_PRESETS[preset].chunk[detail]) chunk = Math.min(chunk, SUM_PRESETS[preset].chunk[detail]);
  if (info.ctx) {
    mapTok = Math.min(mapTok, Math.floor(info.ctx * 0.35));
    ovTok = Math.min(ovTok, Math.floor(info.ctx * 0.35));
    thTok = Math.min(thTok, Math.floor(info.ctx * 0.4));
    chunk = Math.max(800, Math.min(chunk, Math.floor((info.ctx - 1200 - mapTok) * 0.8)));
    redLimit = Math.max(1500, Math.floor((info.ctx - 1200 - thTok) * 0.8));
  }
  const custom = { map: info.sumPMap || '', overview: info.sumPOverview || '', themes: info.sumPThemes || '' };
  return { preset, detail, layout, chunk, mapTok, ovTok, thTok, redLimit, custom: Object.values(custom).some(Boolean), prompts: custom };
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
const S = { type: 'string' }, SA = { type: 'array', items: S };
const SCHEMA = {
  map: { type: 'object', required: ['sections'], properties: { sections: arr({ start: S, title: S, content: S }, ['start', 'title', 'content']) } },
  overview: { type: 'object', required: ['overview', 'keypoints'], properties: { overview: S, keypoints: SA } },
  themes: { type: 'object', required: ['themes', 'observations'], properties: {
    themes: arr({ title: S, time: S, text: S }, ['title', 'time', 'text']), observations: arr({ label: S, text: S }, ['label', 'text']) } },
  condense: { type: 'object', required: ['summary', 'keypoints'], properties: { summary: S, keypoints: SA } }
};
const CHECK = {
  map: o => Array.isArray(o.sections) && o.sections.length > 0,
  overview: o => typeof o.overview === 'string' && o.overview.trim(),
  themes: o => Array.isArray(o.themes),
  condense: o => typeof o.summary === 'string'
};
// 一次 AI 呼叫:kind = map / overview / themes / condense
function step(kind, text, pl, tl, names, maxTokens, extra = {}) {
  const sys = sumBuildPrompt(kind, { preset: pl.preset, detail: pl.detail, lang: tl, names, extra: info.sumExtra, custom: pl.prompts, ...extra });
  return aiJSON({ messages: [{ role: 'system', content: sys }, { role: 'user', content: text }], params: { temperature: 0.3 },
                  json: true, schema: SCHEMA[kind], maxTokens }, CHECK[kind]);
}
// 這段文字裡真的出現的已知專有名詞(字典熱詞);只出現在可疑句裡的不算,免得把誤插入的熱詞當成重點
const namesIn = (names, text) => names.filter(n => n && text.includes(n));

// 相鄰段落主題相同時合併(分段的交界常把同一個話題切成兩半)
const normT = t => String(t || '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
function similar(a, b) {
  a = normT(a); b = normT(b);
  if (!a || !b) return 0;
  if (a.includes(b) || b.includes(a)) return Math.min(a.length, b.length) / Math.max(a.length, b.length) >= 0.5 ? 1 : 0.5;
  const bg = s => { const o = new Set(); for (let i = 0; i < s.length - 1; i++) o.add(s.slice(i, i + 2)); return o; };
  const x = bg(a), y = bg(b);
  let n = 0; for (const g of x) if (y.has(g)) n++;
  return x.size + y.size ? 2 * n / (x.size + y.size) : 0;
}
// 各段的 sections 接成整場的內容時間軸:時間夾在該段字幕的範圍內、每段第一個段落從該段開頭算、結束時間 = 下一個段落開始
function buildTimeline(maps, ranges, endSec) {
  const out = [];
  maps.forEach((m, i) => {
    const [a, b] = ranges[i];
    const secs = (m.sections || []).filter(x => x && (x.title || x.content))
      .map(x => ({ t: Math.min(b, Math.max(a, isNaN(toSec(x.start)) ? a : toSec(x.start))), title: String(x.title || '').trim(), content: String(x.content || '').trim() }))
      .sort((x, y) => x.t - y.t);
    if (secs.length) secs[0].t = a;
    out.push(...secs);
  });
  const tl = [];
  for (const x of out) {
    const last = tl[tl.length - 1];
    if (last && (x.t <= last.t || similar(last.title, x.title) >= 0.8)) { last.content = (last.content + ' ' + x.content).trim(); continue; }
    tl.push({ ...x });
  }
  tl.forEach((x, i) => { x.end = i + 1 < tl.length ? tl[i + 1].t : endSec; });
  return tl.map(x => ({ start: hms(x.t), end: hms(x.end), title: x.title, content: x.content }));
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
    const pl = plan();
    // 分段(記下每段字幕的時間範圍,時間軸要用)
    const chunks = [], ranges = [], clean = [];
    let cur = [], len = 0, ok = [], a0 = 0;
    for (const e of E) {
      const line = `[${hms(e._sec)}]${e._sus.length ? '?' : ''} ${e.fix || e.text}`;
      if (len + line.length > pl.chunk && cur.length) {
        chunks.push(cur.join('\n')); clean.push(ok.join('\n')); ranges.push([a0, e._sec]);
        cur = []; ok = []; len = 0;
      }
      if (!cur.length) a0 = e._sec;
      cur.push(line); len += line.length + 1;
      if (!e._sus.length) ok.push(e.fix || e.text);
    }
    const endSec = E.length ? Math.max(E[E.length - 1]._sec, E[E.length - 1].vt ? E[E.length - 1].end || 0 : 0) : 0;
    if (cur.length) { chunks.push(cur.join('\n')); clean.push(ok.join('\n')); ranges.push([a0, endSec]); }
    const maps = [];
    for (let i = 0; i < chunks.length; i++) {
      if (cancelled) throw new Error('已停止');
      progress(`整理第 ${i + 1} / ${chunks.length} 段… ${el()}`);
      maps.push(await step('map', chunks[i], pl, tl, namesIn(names, clean[i]), pl.mapTok, { part: i + 1, total: chunks.length }));
    }
    const timeline = buildTimeline(maps, ranges, endSec);
    const allClean = clean.join('\n');
    const nm = namesIn(names, allClean);
    // 整體摘要 / 主題分析的輸入:內容時間軸;太長放不下時先把幾段濃縮(可以多層)
    let src = timeline.map(x => `${x.start}-${x.end}|${x.title}|${x.content}`), round = 0;
    while (src.join('\n').length > pl.redLimit && src.length > 1) {
      round++;
      const groups = [];
      let g = [], gl = 0;
      for (const l of src) { if (gl + l.length > pl.redLimit / 2 && g.length) { groups.push(g); g = []; gl = 0; } g.push(l); gl += l.length + 1; }
      if (g.length) groups.push(g);
      if (groups.length === src.length) break;
      const next = [];
      for (let i = 0; i < groups.length; i++) {
        if (cancelled) throw new Error('已停止');
        progress(`時間軸太長,先濃縮(第 ${round} 層)${i + 1} / ${groups.length}… ${el()}`);
        const c = await step('condense', groups[i].join('\n'), pl, tl, [], pl.mapTok);
        const span = groups[i][0].split('|')[0].split('-')[0] + '-' + groups[i][groups[i].length - 1].split('|')[0].split('-')[1];
        next.push(`${span}|(這部分的摘要)|${c.summary} 重點:${(c.keypoints || []).join(';')}`);
      }
      src = next;
    }
    const srcText = src.join('\n');
    if (cancelled) throw new Error('已停止');
    progress(`寫整體摘要… ${el()}`);
    const ov = await step('overview', srcText, pl, tl, nm, pl.ovTok);
    let th = { themes: [], observations: [] };
    if (pl.layout === 'full') {
      if (cancelled) throw new Error('已停止');
      progress(`寫主題分析與整體觀察… ${el()}`);
      th = await step('themes', srcText, pl, tl, nm, pl.thTok);
    }
    result = { layout: pl.layout, overview: ov.overview, keypoints: (ov.keypoints || []).map(String).filter(Boolean), timeline,
               themes: (th.themes || []).filter(x => x && x.title), observations: (th.observations || []).filter(x => x && x.text),
               model: info.label, preset: pl.preset, detail: pl.detail, createdAt: Date.now(), chunks: chunks.length,
               parts: data.parts && data.parts.length > 1 ? data.parts.map(p => p.name) : undefined };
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
const paras = (el, text) => { for (const p of String(text || '').split(/\n+/)) if (p.trim()) { const e = document.createElement('p'); e.textContent = p.trim(); el.appendChild(e); } };
// 舊版(v1.23 以前)的整理結果:summary / highlights / timeline → 換成目前的格式顯示
function normalize(r) {
  if (r.overview !== undefined) return r;
  return { ...r, layout: 'compact', overview: r.summary || '',
           keypoints: (r.highlights || []).map(h => `${h.time} ${h.text}`),
           timeline: [...(r.timeline || [])].sort((a, b) => toSec(a.time) - toSec(b.time)).map(t => ({ start: t.time, end: '', title: t.title, content: '' })),
           themes: [], observations: [] };
}
function render() {
  const r = result = normalize(result);
  $('out').style.display = '';
  $('summary').textContent = ''; paras($('summary'), r.overview);
  const kp = $('keypoints'); kp.textContent = '';
  for (const k of r.keypoints || []) { const li = document.createElement('li'); li.textContent = k; kp.appendChild(li); }
  const tb = $('timeline').querySelector('tbody'); tb.textContent = '';
  for (const x of r.timeline || []) {
    const tr = document.createElement('tr');
    const td1 = document.createElement('td'); td1.className = 'span'; td1.append(timeEl(x.start)); if (x.end) td1.append('~' + x.end);
    const td2 = document.createElement('td'); td2.className = 'ttl'; td2.textContent = x.title;
    const td3 = document.createElement('td'); td3.textContent = x.content;
    tr.append(td1, td2, td3); tb.appendChild(tr);
  }
  $('themesBox').style.display = r.themes && r.themes.length ? '' : 'none';
  const th = $('themes'); th.textContent = '';
  (r.themes || []).forEach((t, i) => {
    const h = document.createElement('h3'); h.append(`${i + 1}. ${t.title} `);
    if (!isNaN(toSec(t.time))) { const s = document.createElement('span'); s.className = 'muted'; s.append('(約 ', timeEl(t.time), ' 起)'); h.appendChild(s); }
    th.appendChild(h); paras(th, t.text);
  });
  $('obsBox').style.display = r.observations && r.observations.length ? '' : 'none';
  const ob = $('observations'); ob.textContent = '';
  for (const o of r.observations || []) { const li = document.createElement('li'); const b = document.createElement('b'); b.textContent = o.label + ':'; li.append(b, o.text); ob.appendChild(li); }
}

// ---------- 複製 ----------
function copy(text, msg) {
  if (text) navigator.clipboard.writeText(text).catch(() => {});
  $('saveMsg').textContent = msg; setTimeout(() => $('saveMsg').textContent = '', 2500);
}

// ---------- 匯出 ----------
function markdown() {
  const r = normalize(result), m = data.meta;
  const cell = t => String(t || '').replace(/\|/g, '/').replace(/\n+/g, ' ');
  const L = [`# ${m.title || '直播整理'}`, ''];
  if (m.url) L.push(m.url);
  if (m.startedAt) L.push(new Date(m.startedAt).toLocaleString());
  L.push('', '## 整體摘要', '', ...String(r.overview || '').split(/\n+/).filter(Boolean).map(p => p.trim() + '\n'));
  if ((r.keypoints || []).length) L.push(...r.keypoints.map(k => `- ${k}`), '');
  L.push('## 內容時間軸', '', '| 時段 | 主題 | 內容摘要 |', '| --- | --- | --- |',
         ...(r.timeline || []).map(x => `| ${x.start}${x.end ? '-' + x.end : ''} | ${cell(x.title)} | ${cell(x.content)} |`), '');
  if ((r.themes || []).length) {
    L.push('## 主題分析', '');
    r.themes.forEach((t, i) => L.push(`### ${i + 1}. ${t.title}${isNaN(toSec(t.time)) ? '' : `(約 ${t.time} 起)`}`, '',
      ...String(t.text || '').split(/\n+/).filter(Boolean).map(p => p.trim() + '\n')));
  }
  if ((r.observations || []).length) L.push('## 整體觀察', '', ...r.observations.map(o => `- **${o.label}**:${o.text}`), '');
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
  // 完整版 / 精簡版:整理頁上直接切換,記在設定裡(設定頁「整理」也可以改)
  if (info) $('layout').value = info.sumLayout === 'compact' ? 'compact' : 'full';
  if (MULTI) {
    const o = $('src').querySelector('option[value=arch]');
    o.style.display = ''; o.textContent = `存檔:合併 ${MULTI.length} 場`;
    $('src').value = 'arch';
    await loadMulti(MULTI);
    return;
  }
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
