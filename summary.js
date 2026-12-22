// 直播整理(v1.20.0):依字幕做摘要、重點、時間軸
// 只在使用者按下「開始整理」時執行。長直播自動分段:每段先整理,再合併成整場(段落太多時分層合併)
// v1.23.0:提示詞依模型大小選預設(sum-prompts.js)、可選詳細程度與自訂提示詞;
//          不再列出字典 / 術語建議與可疑句(可疑句仍在送給 AI 時標「?」),輸出量都留給摘要
// v1.24.0:結構改為 整體摘要(結論 + 重點條列)/ 內容時間軸(時段 + 主題 + 內容,直接由分段結果接起來)/
//          主題分析 / 整體觀察(後兩項只有完整版);已知專有名詞只給這段真的出現(而且不在可疑句裡)的
// v1.26.0:直播類型(雜談 / 歌回 / 遊戲 / ASMR,與 FWhisperGUI 相同的判斷方式)決定整理重點,歌回另外列出曲目;
//          遊戲名詞與術語表的譯名帶進提示詞;「找遊戲名詞候選」讓 AI 從字幕找遊戲的專有名詞,勾選後存進字典的 .games
const $ = id => document.getElementById(id);
// 背景沒有回應:通常是更新後還沒重新載入擴充功能(新頁面已讀到新檔案,背景仍是舊版)
const NO_BG = '擴充功能背景沒有回應:請到 chrome://extensions 按「直播即時字幕」的重新載入,再重新開啟這一頁';
const Q = new URLSearchParams(location.search);
const TAB = Q.get('tab') != null ? Number(Q.get('tab')) : null;
let info = null, data = null, result = null, cancelled = false;
let gl = null;   // 整理用的術語:{ terms, games, cat }(背景 sumGloss,向服務讀目前字典)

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
  $('gscan').disabled = $('run').disabled;
  showInfo();
  loadGloss();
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
  if (data) {
    const t = kwType();
    const g = t.type === 'game' && t.game && gl ? sumGameByName(gl.games, t.game) : null;
    lines.push(`直播類型:${t.type ? SUM_TYPES[t.type] + (t.game ? `「${t.game}」` : '') + `(${t.how})` : '標題看不出來,整理時讓 AI 判斷'}`
      + (gl ? `;術語 ${gl.terms.length} 條` + (gl.chanTerms ? `(含這個頻道的 ${gl.chanTerms} 條)` : '')
        + (t.type === 'game' && t.game ? (g ? `、遊戲名詞 ${g.terms.length} 條` : ',還沒有這個遊戲的遊戲名詞') : '') : ''));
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
  condense: { type: 'object', required: ['summary', 'keypoints'], properties: { summary: S, keypoints: SA } },
  type: { type: 'object', required: ['type', 'game'], properties: { type: { type: 'string', enum: Object.keys(SUM_TYPES) }, game: S } },
  gscan: { type: 'object', required: ['items'], properties: { items: arr({ src: S, tr: S, type: S, heard: SA }, ['src', 'tr']) } }
};
// 歌回的分段整理:多一個 songs(曲名、原唱、時間)
SCHEMA.mapSong = { type: 'object', required: ['sections', 'songs'], properties: { ...SCHEMA.map.properties,
  songs: arr({ start: S, end: S, title: S, artist: S }, ['start', 'title']) } };
const CHECK = {
  map: o => Array.isArray(o.sections) && o.sections.length > 0,
  overview: o => typeof o.overview === 'string' && o.overview.trim(),
  themes: o => Array.isArray(o.themes),
  condense: o => typeof o.summary === 'string'
};
// 一次 AI 呼叫:kind = map / overview / themes / condense
// extra:part / total、type / game(直播類型)、gloss(這段出現的專有名詞譯名)
function step(kind, text, pl, tl, names, maxTokens, extra = {}) {
  const sys = sumBuildPrompt(kind, { preset: pl.preset, detail: pl.detail, lang: tl, names, extra: info.sumExtra, custom: pl.prompts, ...extra });
  const schema = kind === 'map' && extra.type === 'song' ? SCHEMA.mapSong : SCHEMA[kind];
  return aiJSON({ messages: [{ role: 'system', content: sys }, { role: 'user', content: text }], params: { temperature: 0.3 },
                  json: true, schema, maxTokens }, CHECK[kind]);
}

// ---------- 直播類型與術語(v1.26.0) ----------
async function loadGloss() {
  if (!data) return;
  const r = await chrome.runtime.sendMessage({ type: 'sumGloss', meta: data.meta }).catch(() => null);
  gl = r && r.ok ? r : { terms: [], games: [], cat: '' };
  if (!gl.cat && data.meta.chan) gl.cat = data.meta.chan.cat || '';
  showInfo();
}
// 手動指定 > 標題 / 遊戲分類的關鍵字;判斷不出來 type 是空字串(整理時再讓 AI 判斷)
function kwType() {
  const sel = $('stype').value;
  if (SUM_TYPES[sel]) return { type: sel, game: sel === 'game' ? $('sgame').value.trim() : '', how: '手動指定' };
  const d = sumDetectType((data && data.meta.title) || '', gl ? gl.games : [], gl ? gl.cat : '');
  return { ...d, how: d.type ? '標題 / 遊戲分類' : '' };
}
// 字幕節錄(判斷類型用):前、中、後各取一些
function excerpt(E, max = 3000) {
  const L = E.map(e => e.fix || e.text).filter(Boolean), n = L.length;
  const pick = n <= 100 ? L : [...L.slice(0, 40), ...L.slice(n / 2 - 20 | 0, n / 2 + 20 | 0), ...L.slice(-20)];
  return pick.join('\n').slice(0, max);
}
async function decideType(E) {
  let t = kwType();
  if (!t.type || (t.type === 'game' && !t.game)) {
    try {
      progress('判斷直播類型…');
      const o = await aiJSON({ messages: [{ role: 'system', content: SUM_TYPE_PROMPT },
        { role: 'user', content: `標題:${data.meta.title || ''}\n\n字幕節錄:\n${excerpt(E)}` }],
        params: { temperature: 0.1 }, json: true, schema: SCHEMA.type, maxTokens: 200 }, o => !!SUM_TYPES[o.type]);
      if (!t.type) t = { type: o.type, game: String(o.game || '').trim(), how: 'AI 判斷' };
      else t.game = String(o.game || '').trim();
    } catch (e) {
      if (cancelled) throw e;
      if (!t.type) t = { type: 'chat', game: '', how: '預設' };
    }
  }
  if (t.type !== 'game') t.game = '';
  const g = t.type === 'game' && t.game && gl ? sumGameByName(gl.games, t.game) : null;
  if (g) t.game = g.name;
  // 譯名:遊戲名詞 > 術語表(同原文時前面的優先)
  const seen = new Set(), terms = [];
  for (const x of [...(g ? g.terms : []), ...(gl ? gl.terms : [])]) {
    const k = sumNorm(x.src);
    if (k && x.dst && !seen.has(k)) { seen.add(k); terms.push(x); }
  }
  return { ...t, gsec: g, terms };
}
// 這段文字裡出現的譯名(最多 max 條,長的先)
function glossIn(terms, text, max = 50) {
  const t = sumNorm(text);
  return terms.filter(x => sumNorm(x.src).length >= 1 && t.includes(sumNorm(x.src)))
    .sort((a, b) => b.src.length - a.src.length).slice(0, max).map(x => [x.src, x.dst]);
}
// 各段回報的歌接成曲目:時間夾在該段範圍內、跨段的同一首合併、沒有結束時間就到下一首(最長 7 分鐘)
function buildSetlist(maps, ranges, endSec) {
  const out = [];
  maps.forEach((m, i) => {
    const [a, b] = ranges[i];
    for (const x of m.songs || []) {
      if (!x || !String(x.title || '').trim()) continue;
      const st = Math.min(b, Math.max(a, isNaN(toSec(x.start)) || !/\d/.test(x.start) ? a : toSec(x.start)));
      const en = /\d/.test(x.end || '') ? toSec(x.end) : 0;
      out.push({ t: st, e: en > st ? en : 0, title: String(x.title).trim(), artist: String(x.artist || '').trim() });
    }
  });
  out.sort((x, y) => x.t - y.t);
  const songs = [];
  for (const x of out) {
    const last = songs[songs.length - 1];
    if (last && similar(last.title, x.title) >= 0.8 && x.t - (last.e || last.t) < 120) {
      last.e = Math.max(last.e, x.e); last.artist = last.artist || x.artist; continue;
    }
    songs.push({ ...x });
  }
  songs.forEach((x, i) => {
    const nxt = i + 1 < songs.length ? songs[i + 1].t : endSec;
    if (!x.e) x.e = Math.min(nxt, x.t + 420);
    x.e = Math.min(x.e, nxt, endSec);
  });
  return songs.map(x => ({ start: hms(x.t), end: hms(x.e), title: x.title, artist: x.artist }));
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
    if (!gl) await loadGloss();
    const ty = await decideType(E);
    const tx = { type: ty.type, game: ty.game };
    progress(`直播類型:${SUM_TYPES[ty.type]}${ty.game ? `「${ty.game}」` : ''}(${ty.how})` + (ty.gsec ? `,遊戲名詞 ${ty.gsec.terms.length} 條` : ''));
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
      maps.push(await step('map', chunks[i], pl, tl, namesIn(names, clean[i]), pl.mapTok,
        { part: i + 1, total: chunks.length, ...tx, gloss: glossIn(ty.terms, chunks[i]) }));
    }
    const timeline = buildTimeline(maps, ranges, endSec);
    const songs = ty.type === 'song' ? buildSetlist(maps, ranges, endSec) : [];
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
    const gAll = glossIn(ty.terms, allClean, 40);
    const ov = await step('overview', srcText, pl, tl, nm, pl.ovTok, { ...tx, gloss: gAll });
    let th = { themes: [], observations: [] };
    if (pl.layout === 'full') {
      if (cancelled) throw new Error('已停止');
      progress(`寫主題分析與整體觀察… ${el()}`);
      th = await step('themes', srcText, pl, tl, nm, pl.thTok, { ...tx, gloss: gAll });
    }
    result = { layout: pl.layout, overview: ov.overview, keypoints: (ov.keypoints || []).map(String).filter(Boolean), timeline,
               type: ty.type, game: ty.game || undefined, songs: songs.length ? songs : undefined,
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
  // 曲目(歌回)
  $('songsBox').style.display = r.songs && r.songs.length ? '' : 'none';
  const sb = $('songs').querySelector('tbody'); sb.textContent = '';
  (r.songs || []).forEach((x, i) => {
    const tr = document.createElement('tr');
    const td1 = document.createElement('td'); td1.className = 'span'; td1.append(timeEl(x.start)); if (x.end) td1.append('~' + x.end);
    const td2 = document.createElement('td'); td2.textContent = `${i + 1}. ${x.title}`;
    const td3 = document.createElement('td'); td3.textContent = x.artist || '';
    tr.append(td1, td2, td3); sb.appendChild(tr);
  });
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
  if (SUM_TYPES[r.type]) L.push(`類型:${SUM_TYPES[r.type]}${r.game ? `「${r.game}」` : ''}`);
  L.push('', '## 整體摘要', '', ...String(r.overview || '').split(/\n+/).filter(Boolean).map(p => p.trim() + '\n'));
  if ((r.keypoints || []).length) L.push(...r.keypoints.map(k => `- ${k}`), '');
  if ((r.songs || []).length) L.push('## 曲目', '', ...r.songs.map((x, i) => `${i + 1}. ${x.start} ${x.title}${x.artist ? ' / ' + x.artist : ''}`), '');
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

// ---------- 直播類型選單 ----------
$('stype').onchange = () => {
  const game = $('stype').value === 'game';
  $('sgame').style.display = game ? '' : 'none';
  // 選「遊戲」時,遊戲名稱先填自動判斷到的(可改)
  if (game && !$('sgame').value && data) {
    const d = sumDetectType(data.meta.title || '', gl ? gl.games : [], gl ? gl.cat : '');
    if (d.type === 'game') $('sgame').value = d.game;
  }
  showInfo();
};
$('sgame').oninput = () => showInfo();

// ---------- 遊戲名詞候選(v1.26.0) ----------
let gcand = [], gcGame = '', gcKnown = false;
$('gscan').onclick = async () => {
  if (!data || !data.entries.length) return;
  const t = kwType();
  let game = (t.type === 'game' && t.game) || (result && result.game) || '';
  game = (prompt('要找哪一款遊戲的名詞?(遊戲名稱,建議用官方名稱)', game) || '').trim();
  if (!game) return;
  cancelled = false; $('gscan').disabled = $('run').disabled = true; $('cancel').disabled = false;
  try {
    progress('準備 AI 中…');
    const pr = await chrome.runtime.sendMessage({ type: 'sumPrepare' });
    if (!pr || !pr.ok) throw new Error((pr && pr.error) || '無法準備 AI');
    if (pr.info) info = pr.info;
    if (!gl) await loadGloss();
    const tl = TL_NAME[info.targetLang] || info.targetLang || '繁體中文';
    const g = sumGameByName(gl.games, game);
    if (g) game = g.name;
    const lines = data.entries.map(e => e.fix || e.text).filter(Boolean);
    const limit = Math.max(1500, Math.min(plan().chunk * 2, 12000));
    const chunks = [];
    let cur = [], len = 0;
    for (const l of lines) { if (len + l.length > limit && cur.length) { chunks.push(cur.join('\n')); cur = []; len = 0; } cur.push(l); len += l.length + 1; }
    if (cur.length) chunks.push(cur.join('\n'));
    const sys = SUM_GAME_SCAN.replace('{game}', game).replace('{lang}', tl);
    const found = new Map();
    for (let i = 0; i < chunks.length; i++) {
      if (cancelled) throw new Error('已停止');
      progress(`找遊戲名詞 ${i + 1} / ${chunks.length}…`);
      const o = await aiJSON({ messages: [{ role: 'system', content: sys }, { role: 'user', content: chunks[i] }], params: { temperature: 0.2 },
        json: true, schema: SCHEMA.gscan, maxTokens: 1500 }, o => Array.isArray(o.items));
      for (const x of o.items || []) {
        const a = String((x && x.src) || '').trim(), b = String((x && x.tr) || '').trim();
        if (!a || !b) continue;
        if (!found.has(a)) found.set(a, { src: a, tr: b, type: String(x.type || ''), heard: [] });
        const e = found.get(a);
        for (const h of x.heard || []) { const hh = String(h).trim(); if (hh && hh !== a && !e.heard.includes(hh)) e.heard.push(hh); }
      }
    }
    // 只留字幕裡真的出現的(正確或聽錯的寫法),已經在遊戲名詞裡的不列
    const all = sumNorm(lines.join('\n'));
    const have = new Set((g ? g.terms : []).map(x => sumNorm(x.src)));
    const count = w => { const k = sumNorm(w); let n = 0, i = 0; if (!k) return 0; while ((i = all.indexOf(k, i)) >= 0) { n++; i += k.length; } return n; };
    gcand = [...found.values()].map(e => {
      e.heard = e.heard.filter(h => [...h].length >= 2 && all.includes(sumNorm(h)));
      e.n = count(e.src) + e.heard.reduce((a, h) => a + count(h), 0);
      e.on = true;
      return e;
    }).filter(e => e.n && !have.has(sumNorm(e.src))).sort((a, b) => b.n - a.n);
    gcGame = game; gcKnown = !!g;
    drawCand();
    progress(`找到 ${gcand.length} 個新的遊戲名詞候選`);
  } catch (e) {
    progress('找遊戲名詞失敗:' + e.message);
  } finally {
    $('gscan').disabled = $('run').disabled = false; $('cancel').disabled = true;
  }
};
function drawCand(known = gcKnown) {
  $('gbox').style.display = '';
  $('ghead').textContent = `「${gcGame}」的遊戲名詞候選 ${gcand.length} 個` + (known ? '' : '(字典裡還沒有這個遊戲,加入時會新增)')
    + ':勾選要加入的,原文與譯名可以先改;「字幕裡的寫法」是辨識聽錯的寫法,可以另外加進修正字典。';
  const tb = $('gtable').querySelector('tbody'); tb.textContent = '';
  for (const e of gcand) {
    const tr = document.createElement('tr');
    const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = e.on; cb.onchange = () => e.on = cb.checked;
    const inp = (k) => { const i = document.createElement('input'); i.type = 'text'; i.value = e[k]; i.onchange = () => e[k] = i.value.trim(); return i; };
    const td = (...c) => { const d = document.createElement('td'); d.append(...c); return d; };
    tr.append(td(cb), td(inp('src')), td(inp('tr')), td(e.type), td(e.heard.join('、')), td(String(e.n)));
    tb.appendChild(tr);
  }
  $('gmsg').textContent = '';
}
$('gall').onchange = () => { for (const e of gcand) e.on = $('gall').checked; drawCand(); };
$('gclose').onclick = () => { $('gbox').style.display = 'none'; };
$('gsave').onclick = async () => {
  const pick = gcand.filter(e => e.on && e.src && e.tr);
  if (!pick.length) { $('gmsg').textContent = '沒有勾選'; return; }
  const lines = pick.map(e => `${e.src.replace(/=>/g, '')} => ${e.tr.replace(/#/g, '')}` + (e.type ? ` #${e.type.replace(/#/g, '')}` : ''));
  // 新遊戲:平台的遊戲分類跟名稱不同時當成關鍵字
  const kws = gl && gl.cat && sumNorm(gl.cat) !== sumNorm(gcGame) ? [gl.cat] : [];
  const r = await chrome.runtime.sendMessage({ type: 'gamesAdd', game: gcGame, kws, lines }).catch(e => ({ ok: false, error: e.message }));
  if (!r || !r.ok) { $('gmsg').textContent = '加入失敗:' + ((r && r.error) || NO_BG); return; }
  $('gmsg').textContent = `已加入 ${pick.length} 個遊戲名詞(字典的遊戲名詞;設定頁「修正字典 → 遊戲名詞」可以修改)`;
  gcand = gcand.filter(e => !pick.includes(e));
  gl = null; loadGloss();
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
