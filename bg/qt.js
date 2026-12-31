// 直播即時字幕 - 背景程式:輸入翻譯、選取翻譯、翻譯頁面、懸浮球、右鍵選單
// 由 background.js 用 importScripts 載入;所有背景檔案共用同一個全域範圍(變數、函式可以直接互相使用)

// ---------- 輸入翻譯 / 選取翻譯 / 翻譯頁面(v1.28.0) ----------
// 三個功能共用 quickTr:可指定任意原文 / 目標語言;引擎獨立設定(預設跟字幕相同),不帶字幕上下文
const QT_MAX = 5000;
const langBase = l => String(l || '').toLowerCase().split('-')[0];
// 推論參數:譯文可能很長,放寬輸出長度與等待時間
function qtParams(p, text) {
  p.qt = true;
  p.maxTokens = Math.min(2400, Math.max(300, text.length * 3));
  p.timeout = text.length > 200 ? 90 : 30;
}
function qtClean(out, text) {
  const t = String(out || '').replace(/^\s*【?譯文】?[:：]\s*/, '').trim();
  const m = /^(["「『“])([\s\S]*)(["」』”])$/.exec(t);
  return m && !/^\s*["「『“]/.test(text) && !/["「『“」』”]/.test(m[2]) ? m[2].trim() : t;
}
// 術語表的方向是「字幕原文 → 字幕目標語言」:同方向直接用;反方向(例:中文 → 日文)把譯名換回原文;其他語言不用
function qtTermList(set, lang, dst) {
  const from = set.language === 'auto' ? 'ja' : set.language;
  if (dst === set.targetLang) return activeTerms();
  if (dst !== from || (lang && lang !== langBase(set.targetLang))) return [];
  const seen = new Set(), out = [];
  for (const t of activeTerms()) {
    const s = String(t.dst || '').trim();
    // 一個字的譯名太容易誤中一般文字
    if (s.length < 2 || !t.src || seen.has(gNorm(s))) continue;
    seen.add(gNorm(s));
    out.push({ src: s, dst: t.src, note: '' });
  }
  return out;
}
function qtSet(set, lang, src, dst, engine, terms, kind) {
  const pick = engine || set.qtEngine;
  const eng = lcEngine(pick || 'same', set);
  const useTerms = terms ?? set.qtTerms;
  const name = lcLangName(dst);
  const qs = { ...set, engine: eng, targetLang: dst, language: lang || 'auto', translate: true,
           __chat: true, __qt: true, __sl: src !== 'auto' ? src : '', __info: {},
           __terms: useTerms && set.useGlossary ? qtTermList(set, lang, dst) : [],
           useGlossary: useTerms && set.useGlossary, builtinGlossary: useTerms && set.builtinGlossary,
           shortPhrases: false, skipSameLang: false, trContext: 0,
           llamaPreset: set.llamaPreset === 'correct' ? 'generic' : set.llamaPreset,
           apiPreset: set.apiPreset === 'correct' ? 'generic' : set.apiPreset,
           // 字幕的提示詞寫死翻成繁中,這裡換成依目標語言的
           trPrompt: `你是專業翻譯。請把使用者給的文字翻譯成${dst === 'zh-TW' ? '台灣繁體中文' : `${name}(${EN_LANG[dst] || dst})`}。`
             + (kind === 'input' ? '這是使用者要在網頁上送出的訊息(聊天、留言),用自然口語的說法。' : '')
             + '保留原本的換行、數字、網址與表情符號。只輸出譯文,不要解釋、不要加引號。' };
  if (eng === 'llama') Object.assign(qs, pickLlama(set, set.qtLlamaSrc, 'qt'));   // 可另外選模型(v1.29.0)
  return qs;
}
// 長文分段:Google 的網址長度與本機模型的 context 有限;盡量在空行、換行、句尾切開,換行原樣保留
function qtChunks(text, max, para) {
  const out = [];
  // 換行(與空行)當成分隔符號留著;para = 遇到空行一定分開(Hy-MT3 的回吐過濾會拿掉空行)
  const parts = text.split(/(\n+)/);
  let cur = '';
  const flush = sep => { if (cur) out.push([cur, sep || '']); else if (sep && out.length) out[out.length - 1][1] += sep; cur = ''; };
  for (let i = 0; i < parts.length; i += 2) {
    const sep = parts[i + 1] || '';
    let ln = parts[i];
    if (cur && cur.length + ln.length > max) {   // 放不下:前面的先成一段(段尾的換行改當分隔)
      const m = /\n+$/.exec(cur);
      if (m) { cur = cur.slice(0, -m[0].length); flush(m[0]); } else flush();
    }
    while (ln.length > max) {
      const head = ln.slice(0, max);
      const cut = Math.max(...['。', '！', '？', '!', '?', '. ', '、', '，', ', ', ' '].map((p, k) => { const x = head.lastIndexOf(p); return x < max * 0.4 ? -1 : x + p.length - (k > 5 ? 0.5 : 0); }));
      const at = cut > 0 ? Math.floor(cut) || max : max;
      cur = ln.slice(0, at); flush(); ln = ln.slice(at);
    }
    cur += ln;
    if (para && sep.length > 1) flush(sep); else cur += sep;
  }
  const m = /\n+$/.exec(cur);
  if (m) { cur = cur.slice(0, -m[0].length); flush(m[0]); } else flush();
  return out;
}
const qtLatest = new Map();   // 同一個輸入框 / 頁面只翻最新的,前一次還沒送出的就不送了
async function quickTr(m, from) {
  const text = String(m.text || '').replace(/\r\n?/g, '\n').slice(0, QT_MAX);
  if (!text.trim()) return { skip: true };
  const set = await lcLoad();
  const dst = m.dst || set.targetLang, src = m.src || 'auto';
  let guess = chatGuessLang(text.replace(URL_RE, ' '));
  if (guess === 'none') return { tr: text, same: true };
  // 看起來已經是目標語言:可能只是夾雜了幾個目標語言的詞(v1.30.1),改用主要的語言當來源;分不出來就交給引擎判斷
  // (點了才翻,不擋下來;真的已經是目標語言時,譯文會跟原文一樣)
  let mixed = '';
  if (src === 'auto' && guess && guess === langBase(dst) && guess !== 'zh') {
    mixed = lcMixed(text, guess);
    guess = mixed === '?' ? null : mixed || null;
  }
  let lang = src !== 'auto' ? langBase(src) : guess;
  const qs = qtSet(set, lang, src, dst, m.engine, m.terms, m.kind);
  if (mixed || src !== 'auto') qs.trPrompt += `原文可能夾雜${lcLangName(dst)}的詞,夾雜的詞照用,其他部分全部翻譯。`;
  // 只有漢字時分不出中文、日文:交給 Google 自己判斷;目標是中文時也不要當成中文
  if (src === 'auto' && guess === 'zh' && !mixed && (qs.engine === 'google' || langBase(dst) === 'zh')) lang = null;
  const seq = Symbol(), key = from + '|' + m.kind;
  qtLatest.set(key, seq);
  try {
    if (qs.engine === 'llama') {
      const r = await readyLlama(set, qs);
      if (!r.ok && !set.trFallback) throw new Error(r.error);
      if (qtLatest.get(key) !== seq) return { stale: true };
    }
    const hy3 = qs.engine === 'llama' && qs.llamaPreset === 'hymt' && HYMT3.test(qs.llamaModel || '');
    const cs = qtChunks(text, { google: 1200, llama: 700, api: 2500, deepl: 4000 }[qs.engine] || 1200, hy3);
    let tr = '', by = '', warn = '';
    for (const [c, sep] of cs) {
      if (qtLatest.get(key) !== seq) return { stale: true };
      keepAlive();
      const lead = /^\s*/.exec(c)[0], body = c.trim();
      if (body) {
        const r = chatGuessLang(body) === 'none' ? { tr: body } : await translate(body, lang, qs);
        if (!r || !r.tr) throw new Error('沒有譯文');
        tr += lead + r.tr; by = r.by || by; warn = r.warn || warn;
      }
      tr += sep;
    }
    tr = tr.trim();
    return { tr, by: by.replace('・快取', ''), warn, src: src !== 'auto' ? src : (guess && guess !== 'zh' ? guess : qs.__info.src || guess || ''),
             same: tr.replace(/\s/g, '').toLowerCase() === text.replace(/\s/g, '').toLowerCase() };
  } catch (e) {
    return { err: `${ENGINE_NAME[qs.engine] ? ENGINE_NAME[qs.engine] + ':' : ''}${e.message}` };
  } finally { if (qtLatest.get(key) === seq) qtLatest.delete(key); }
}

// 輸入翻譯的分頁設定:每個分頁各自開關與選語言,預設關閉;存在 session(重新整理、同分頁換頁後保留,關閉分頁清掉)
let qtTabLock = Promise.resolve();
const qtTabsGet = async () => (await chrome.storage.session.get('qtTabs')).qtTabs || {};
// v1.30.0:分頁沒有自己開關過時,依「所有網站都出現懸浮球」與排除的網站決定
const qtBlocked = (set, host) => (Array.isArray(set.qtBlock) ? set.qtBlock : []).some(b => host === b || host.endsWith('.' + b));
async function qtTabGet(tabId) {
  const set = await lcLoad(), t = (await qtTabsGet())[tabId] || {};
  let host = '';
  try { const u = new URL((await chrome.tabs.get(tabId)).url); if (/^https?:$/.test(u.protocol)) host = u.hostname.replace(/^www\./, ''); } catch {}
  const blocked = !!host && qtBlocked(set, host);
  return { ok: true, on: t.on ?? (!!set.qtBall && !!host && !blocked), host, blocked, ball: !!set.qtBall, src: t.src || set.qtInSrc, dst: t.dst || set.qtInDst, langs: LC_LANGS.map(l => [l[0], l[1]]) };
}
function qtTabSet(tabId, patch) {
  const p = qtTabLock.then(async () => {
    const all = await qtTabsGet(), t = { ...all[tabId] };
    for (const k of ['on', 'src', 'dst']) if (patch[k] !== undefined) t[k] = patch[k];
    all[tabId] = t;
    await chrome.storage.session.set({ qtTabs: all });
  });
  qtTabLock = p.catch(() => {});
  return p.then(() => qtTabGet(tabId)).then(async st => {
    // 送到分頁的所有框架(YouTube 聊天室在 iframe 裡);安裝 / 更新前就開著的分頁還沒有程式,補放進去
    const msg = { type: 'qtTabState', st, toast: patch.on != null };
    if (patch.on) st.ready = await qtInject(tabId, msg);
    else chrome.tabs.sendMessage(tabId, msg).catch(() => {});
    return st;
  });
}
// 這個網站要不要出現懸浮球(工具列選單、右鍵選單);這個分頁自己的開關一起清掉
async function qtSite(tabId, block) {
  const { host } = await qtTabGet(tabId);
  if (!host) return { ok: false, error: '這個頁面不是一般網頁' };
  const set = await lcLoad(), list = Array.isArray(set.qtBlock) ? set.qtBlock : [];
  await qtTabSet(tabId, { on: null });
  await chrome.storage.local.set({ qtBlock: block ? [...new Set([...list, host])] : list.filter(b => !(host === b || host.endsWith('.' + b))) });
  return qtTabGet(tabId);
}
// 設定改變時通知所有分頁
chrome.storage.onChanged.addListener(async (c, area) => {
  if (area !== 'local' || !(c.qtBall || c.qtBlock || c.qtInSrc || c.qtInDst)) return;
  for (const t of await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] }))
    qtTabGet(t.id).then(st => chrome.tabs.sendMessage(t.id, { type: 'qtTabState', st })).catch(() => {});
});
async function qtInject(tabId, msg) {
  try { await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['input-tr.js'] }); }
  catch { try { await chrome.scripting.executeScript({ target: { tabId }, files: ['input-tr.js'] }); } catch {} }
  const r = await chrome.tabs.sendMessage(tabId, msg).catch(() => null);
  return !!(r && r.ok);
}
// 擴充功能更新、重新載入或重新啟用後(v2.1.3):已開著的網頁裡是舊的程式,連不到這裡,懸浮球會不見;把新的放進去,不用重新整理
//   session 在這些情況都會清空,用它判斷是不是第一次啟動;瀏覽器剛開啟時也會做一次,頁面上已經有新的程式就不會重複執行
async function qtRefill() {
  if ((await chrome.storage.session.get('qtFilled')).qtFilled) return;
  await chrome.storage.session.set({ qtFilled: true });
  for (const t of await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'], discarded: false }))
    qtTabGet(t.id).then(st => qtInject(t.id, { type: 'qtTabState', st })).catch(() => {});
}
qtRefill().catch(() => {});
chrome.tabs.onRemoved.addListener(id => {
  qtTabLock = qtTabLock.then(async () => {
    const all = await qtTabsGet();
    if (all[id]) { delete all[id]; await chrome.storage.session.set({ qtTabs: all }); }
  }).catch(() => {});
});

// 翻譯頁面:文字放在 session 交給頁面,不放進網址
async function qtOpenPage(o = {}) {
  const k = 'qtOpen_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const has = !!(o.text || o.dst);
  if (has) await chrome.storage.session.set({ [k]: { text: String(o.text || '').slice(0, QT_MAX), src: o.src || 'auto', dst: o.dst || '' } });
  await chrome.tabs.create({ url: chrome.runtime.getURL('translate.html') + (has ? '#' + k : '') });
  return { ok: true };
}

// 右鍵選單:選取文字 → 翻譯成設定的語言 / 其他語言 / 翻譯頁面;輸入框 → 開關輸入翻譯
let qtMenuLock = Promise.resolve();
function qtMenus() {
  qtMenuLock = qtMenuLock.then(async () => {
    const set = await lcLoad(), def = set.qtSelDst || set.targetLang;
    await chrome.contextMenus.removeAll();
    const add = o => chrome.contextMenus.create(o, () => void chrome.runtime.lastError);
    add({ id: 'qt-def', title: `翻譯成${lcLangName(def)}`, contexts: ['selection'] });
    add({ id: 'qt-other', title: '翻譯成其他語言', contexts: ['selection'] });
    for (const [c, n] of LC_LANGS) if (c !== def) add({ id: 'qt-to-' + c, parentId: 'qt-other', title: n, contexts: ['selection'] });
    add({ id: 'qt-page', title: '在翻譯頁面開啟', contexts: ['selection'] });
    add({ id: 'qt-input', title: '開啟 / 關閉輸入翻譯(這個分頁)', contexts: ['editable'] });
    add({ id: 'qt-block', title: '這個網站不要出現懸浮球', contexts: ['editable'] });
  }).catch(() => {});
}
chrome.runtime.onInstalled.addListener(qtMenus);
chrome.runtime.onStartup.addListener(qtMenus);
chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && (c.qtSelDst || c.targetLang)) qtMenus(); });

// 懸浮球位置:每個網站各自記(跟預設位置的差),網站依送出訊息的頁面判斷
const senderHost = s => { try { return new URL(s.url).hostname; } catch { return ''; } };
const ballOff = async host => ((await chrome.storage.local.get('qtBallPos')).qtBallPos || {})[host] || [0, 0];
let ballLock = Promise.resolve();
function ballSet(host, off) {
  return ballLock = ballLock.then(async () => {
    if (!host || !Array.isArray(off) || !off.slice(0, 2).every(isNum)) return { ok: false };
    const all = (await chrome.storage.local.get('qtBallPos')).qtBallPos || {};
    delete all[host];
    if (off[0] || off[1]) all[host] = [off[0], off[1]];
    const ks = Object.keys(all);
    for (const k of ks.slice(0, Math.max(0, ks.length - 200))) delete all[k];   // 最多記 200 個網站
    await chrome.storage.local.set({ qtBallPos: all });
    return { ok: true };
  }).catch(() => ({ ok: false }));
}
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const id = String(info.menuItemId);
  if (!id.startsWith('qt-')) return;
  if (id === 'qt-input') { if (tab && tab.id >= 0) qtTabSet(tab.id, { on: !(await qtTabGet(tab.id)).on }); return; }
  if (id === 'qt-block') { if (tab && tab.id >= 0) qtSite(tab.id, true); return; }
  const set = await lcLoad();
  const dst = id.startsWith('qt-to-') ? id.slice(6) : set.qtSelDst || set.targetLang;
  const text = String(info.selectionText || '').trim();
  const msg = { type: 'qtSel', text, dst, page: id === 'qt-page' };
  const opt = { frameId: info.frameId || 0 };
  // 請頁面顯示小視窗(選取文字由頁面讀取,換行才會保留);頁面還沒有程式就先放進去
  const ask = () => chrome.tabs.sendMessage(tab.id, msg, opt).catch(() => null);
  let r = null;
  if (tab && tab.id >= 0) {
    r = await ask();
    if (!r) {
      await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [opt.frameId] }, files: ['input-tr.js'] }).catch(() => {});
      r = await ask();
    }
  }
  if (id === 'qt-page') return qtOpenPage({ text: (r && r.text) || text, dst });
  // Chrome 內建頁面、線上應用程式商店等不能放程式的頁面:改開翻譯頁面
  if (!r || !r.ok) qtOpenPage({ text, dst });
});
