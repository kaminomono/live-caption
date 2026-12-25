// 直播即時字幕 - 背景程式:術語:比對、頻道專用術語、遊戲名詞、送 Google 前鎖定用語
// 由 background.js 用 importScripts 載入;所有背景檔案共用同一個全域範圍(變數、函式可以直接互相使用)

// 字幕服務會在字典 / 術語表變更時推送:terms = 翻譯術語表 [{src,dst,note}],names = 已知專有名詞
let glossary = { terms: [], names: [] };
chrome.storage.session.get('lcGlossary').then(r => { if (r.lcGlossary) glossary = r.lcGlossary; });

// 長詞先比對,短詞若只是長詞的一部分就不重複帶入
// 內建直播用語 + 遊戲詞表,長的在前(歌枠 命中就不再算 枠)
const BUILTIN_BY_LEN = [...LC_BUILTIN_TERMS, ...LC_GAME_TERMS.map(([s, d]) => [s, d, ''])].sort((a, b) => b[0].length - a[0].length);

// ---------- 術語比對(v1.25.0,參考 VocaLume 4.7.2):大小寫、全形半形、半形片假名視為相同;網址不比對 ----------
const gNorm = s => String(s || '').normalize('NFKC').toLowerCase();
const URL_RE = /https?:\/\/\S+|www\.\S+/gi;
const noUrl = s => String(s || '').replace(URL_RE, ' ');
// 只換掉「寬度不同」的字(半形片假名 → 全形、全形英數 → 半形),送 Google 前用,其他字不動
const normWidth = s => String(s || '').replace(/[\uFF61-\uFF9F]+/g, m => m.normalize('NFKC'))
  .replace(/[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));

// ---------- 頻道專用術語(v1.25.0):術語表裡 [頻道 名稱|@handle] 之後的術語只用在那個頻道,並優先於一般術語 ----------
let curChan = { tabId: 0, site: '', names: [], ids: [], keys: [], title: '', cat: '', game: '' };   // keys = names + ids(快取鍵、舊格式比對用)
const chanId = s => gNorm(s).replace(/^@/, '');
// v1.25.1:平台 + 頻道名稱 + @handle / 頻道 ID 分開記
//   YouTube:頁面的頻道名稱、@handle(網址或頻道連結)、頻道 ID(UC…);Twitch / TwitCasting:網址裡的帳號;其他:網域
// v1.26.0:另外讀直播標題與平台的遊戲分類(Twitch 分類、YouTube 影片下方的遊戲卡片),判斷目前的遊戲
function urlChan(url) {
  let site = '', ids = [], names = [];
  try {
    const u = new URL(url), p = u.pathname.split('/').filter(Boolean);
    if (/(^|\.)youtube\.com$/.test(u.hostname)) { site = 'youtube'; if (p[0] && p[0].startsWith('@')) ids.push(p[0]); if (p[0] === 'channel' && p[1]) ids.push(p[1]); }
    else if (/(^|\.)twitch\.tv$/.test(u.hostname)) { site = 'twitch'; if (p[0] && p[0] !== 'videos') ids.push(p[0]); }
    else if (/(^|\.)twitcasting\.tv$/.test(u.hostname)) { site = 'twitcasting'; if (p[0]) ids.push(p[0]); }
    else { site = 'other'; names.push(u.hostname.replace(/^www\./, '')); }
  } catch {}
  return { site, ids, names };
}
// 讀頁面:頻道名稱、@handle / 頻道 ID、遊戲分類、標題(頁面還沒載入完成時回傳空的)
function pageChan() {
  const q = s => document.querySelector(s), tx = e => (e && e.textContent || '').trim();
  const a = q('ytd-watch-metadata ytd-channel-name a') || q('#owner #channel-name a') || q('ytd-video-owner-renderer #channel-name a');
  const href = (a && a.getAttribute('href')) || '';
  const h = href.match(/\/(@[^/?#]+)/), c = href.match(/\/channel\/(UC[\w-]+)/);
  const cid = q('meta[itemprop="channelId"]')?.getAttribute('content') || (c && c[1]) || '';
  // 遊戲分類:Twitch 直播 / 回放的分類連結;YouTube 說明欄的遊戲卡片
  const cat = tx(q('a[data-a-target="stream-game-link"]')) || tx(q('[data-a-target="video-info-game-boxart-link"] p'))
    || tx(q('ytd-rich-metadata-renderer #title')) || tx(q('ytd-game-details-renderer #title'))
    || tx(q('yt-video-attribute-view-model .yt-video-attribute-view-model__title')) || tx(q('yt-video-attribute-view-model h1')) || '';
  const tw = q('h1.tw-title');
  const ytTitle = tx(q('ytd-watch-metadata h1')) || tx(q('#title h1'));
  return { names: [tx(a), tx(tw)].filter(Boolean), ids: [h && decodeURIComponent(h[1]), cid].filter(Boolean), cat,
           title: ytTitle || tx(q('[data-a-target="stream-title"]')) || tx(q('#movietitle')) || document.title };
}
async function readChan(tabId, url, tries = 6) {
  const u = urlChan(url);
  const out = { site: u.site, names: u.names, ids: u.ids, cat: '', title: '' };
  for (let i = 0; i < tries; i++) {
    const r = await chrome.scripting.executeScript({ target: { tabId }, func: pageChan }).catch(() => null);
    const got = r && r[0] && r[0].result;
    if (got) {
      out.title = got.title || out.title; out.cat = got.cat || out.cat;
      out.names = [...out.names, ...got.names]; out.ids = [...out.ids, ...got.ids];
      // YouTube 要等頻道名稱出現;其他平台讀到一次就好(遊戲分類可能比較晚出現,再試一兩次)
      if ((u.site !== 'youtube' || got.names.length || got.ids.length) && (got.cat || i >= 2)) break;
    }
    if (i + 1 < tries) await new Promise(res => setTimeout(res, 2500));
  }
  out.names = [...new Set(out.names.filter(Boolean))]; out.ids = [...new Set(out.ids.filter(Boolean))];
  return out;
}
async function detectChannel(tabId, url) {
  const u = urlChan(url);
  const set = (n, i, extra = {}) => {
    curChan = { ...curChan, ...extra, tabId, site: u.site, names: [...new Set(n.filter(Boolean).map(gNorm))], ids: [...new Set(i.filter(Boolean).map(chanId))] };
    curChan.keys = [...curChan.names, ...curChan.ids];
    curChan.game = curGameName();
  };
  set(u.names, u.ids, { title: '', cat: '' });
  pushChanDicts();
  const c = await readChan(tabId, url);
  if (curChan.tabId === tabId) { set(c.names, c.ids, { title: c.title, cat: c.cat }); pushChanDicts(); }
}
// 綁定頻道的字典(v1.26.1):設定頁選的是通用字典;其他字典可以綁定頻道,開到那個頻道時疊加在通用字典上(頻道字典優先)
function chanDictsFor(set, c = curChan) {
  const out = [];
  for (const [name, chs] of Object.entries(set.dictChans || {})) {
    if (!name || name === set.dict || !Array.isArray(chs)) continue;
    if (chs.some(ch => ch && (ch.site || ch.name || ch.id) && chanHit(ch, c))) out.push(name);
  }
  return out.sort();
}
let sentChanDicts = '';
async function pushChanDicts() {
  if (!(state.status === 'running' || state.status === 'connecting') || state.mode === 'cc') return;
  const names = chanDictsFor(await lcLoad());
  if (names.join('\n') === sentChanDicts) return;
  sentChanDicts = names.join('\n');
  chrome.runtime.sendMessage({ target: 'offscreen', type: 'chanDicts', names }).catch(() => {});
}
chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && (c.dictChans || c.dict)) pushChanDicts(); });

// 目前的遊戲(v1.26.0):先看平台的遊戲分類,再看標題;名稱或關鍵字比對到最長的優先(與 FWhisperGUI 相同)
function gameFind(games, text) {
  const t = gNorm(text);
  let best = null, bl = 0;
  if (!t) return null;
  for (const g of games || []) for (const w of [g.name, ...(g.kws || [])]) {
    const x = gNorm(w);
    if (x.length >= 2 && t.includes(x) && x.length > bl) { best = g; bl = x.length; }
  }
  return best;
}
function curGame() {
  const games = glossary.games || [];
  return gameFind(games, curChan.cat) || gameFind(games, curChan.title) || gameFind(games, state.title || '');
}
const curGameName = () => (curGame() || {}).name || '';
// 術語的頻道條件:{site, name, id}(v1.25.1);平台不同就不用;有填 ID 就比 ID,有填名稱就比名稱(部分符合即可);
// 都沒填 = 這個平台的所有頻道。舊格式(名稱陣列)比對名稱與 ID
function chanHit(ch, c = curChan) {
  const keys = c.keys || [...(c.names || []), ...(c.ids || [])];
  if (Array.isArray(ch)) return ch.some(n => { const x = chanId(n); return x.length >= 2 && keys.some(y => y === x || (x.length >= 3 && y.includes(x))); });
  if (!ch) return false;
  if (ch.site && ch.site !== c.site) return false;
  const id = chanId(ch.id || ''), nm = gNorm(ch.name || '');
  if (!id && !nm) return !!ch.site;
  if (id && (c.ids || []).includes(id)) return true;
  return nm.length >= 2 && (c.names || []).some(y => y === nm || y.includes(nm) || (y.length >= 3 && nm.includes(y)));
}
// 目前要用的使用者術語(v1.26.0):遊戲名詞 > 這個頻道的專用術語 > 一般術語(同原文時前面的優先),其他頻道的不用
let termsMemo = { g: null, k: '', list: [] };
function activeTerms() {
  const game = curGame();
  const k = curChan.site + ':' + curChan.keys.join('|') + '#' + (game ? game.name : '');
  if (termsMemo.g === glossary && termsMemo.k === k) return termsMemo.list;
  const mine = [], all = [];
  for (const t of glossary.terms || []) {
    if (!t.ch || (Array.isArray(t.ch) && !t.ch.length)) all.push(t);
    else if (chanHit(t.ch)) mine.push(t);
  }
  const list = [], seen = new Set();
  for (const t of [...(game ? game.terms.map(x => ({ ...x, game: game.name })) : []), ...mine, ...all]) {
    const n = gNorm(t.src);
    if (!n || seen.has(n)) continue;
    seen.add(n); list.push(t);
  }
  termsMemo = { g: glossary, k, list };
  return list;
}

function hitTerms(text, set, lang) {
  // 只帶入這一句實際出現的術語,提示詞才不會越來越長;使用者術語優先,內建直播用語補在後面
  const nt = gNorm(noUrl(text));
  const out = set.useGlossary ? (set.__terms || activeTerms()).filter(t => t.src && nt.includes(gNorm(t.src))) : [];
  if (set.builtinGlossary && (lang === 'ja' || (!lang && set.language === 'ja')) && set.targetLang === 'zh-TW') {
    for (const [src, dst, note] of BUILTIN_BY_LEN) {
      // 較長的詞已命中時略過其中的短詞(例:歌枠 命中就不再加 枠)
      if (nt.includes(gNorm(src)) && !out.some(t => t.src === src || t.src.includes(src))) out.push({ src, dst, note });
    }
  }
  return out.slice(0, 20);
}

// ---------- 送 Google 前鎖定用語 ----------
// Google 會把直播用語照字面翻(赤スパ → 紅溫泉、推し → 猜測、エペ → 重劍):
// 先把已知用語換成 [LCT0] 這類代號,翻完再換回指定譯法;代號被弄壞時改翻原文,不會掉字
const KATA = /[\p{Script=Katakana}ー]/u;
// 這些前綴的 配信 是「發送 / 發行」不是直播
const HAISHIN_NOT_LIVE = /(?:メール|メルマガ|ニュース|データ|情報|電力|ガス|動画|音楽|映像|番組|楽曲|コンテンツ|新曲|アップデート)配信/u;

function lockTerms(text, set, lang) {
  text = normWidth(text);   // 半形片假名、全形英數先換成一般寫法,術語才比對得到
  const ja = lang === 'ja' || (!lang && /[\u3040-\u30ff]/.test(text));
  const cand = [];
  // 使用者術語表、已知專有名詞(保留原文)優先,內建用語只用在 日文 → 繁中
  if (set.useGlossary) {
    for (const t of set.__terms || activeTerms()) if (t.src && t.dst) cand.push([normWidth(t.src), t.dst, 2]);
    if (!set.__terms) for (const n of glossary.names) if (n && n.length >= 2) cand.push([n, n, 2]);
  }
  if (set.builtinGlossary && ja && set.targetLang === 'zh-TW') {
    for (const [src, dst] of BUILTIN_BY_LEN) if (!LC_LOCK_SKIP.has(src)) cand.push([src, dst, 1]);
  }
  // 「私の推し」整段鎖定,單鎖 推し 會變成「我的我推」
  if (set.builtinGlossary && ja && set.targetLang === 'zh-TW') {
    for (const m of text.matchAll(/(?:私|僕|俺|わたし|あたし|ぼく|うち)の推し(?![てたまなつ])/gu)) cand.push([m[0], '我推', 3]);
  }
  // 長的優先,同長度時使用者的優先
  cand.sort((a, b) => b[0].length - a[0].length || b[2] - a[2]);
  const spans = [];
  // 英文不分大小寫(小寫後長度不變時才用);網址裡的字不鎖定
  const lt = text.toLowerCase().length === text.length ? text.toLowerCase() : text;
  const urls = [...text.matchAll(URL_RE)].map(m => ({ start: m.index, end: m.index + m[0].length }));
  for (const [src0, dst] of cand) {
    const src = lt === text ? src0 : src0.toLowerCase();
    for (let at = lt.indexOf(src); at >= 0; at = lt.indexOf(src, at + 1)) {
      const end = at + src.length;
      if (spans.some(s => at < s.end && end > s.start) || urls.some(s => at < s.end && end > s.start)) continue;
      // 片假名詞不能切在別的片假名字中間(エペ 不能命中 ヘッショ…之類較長的字)
      if (KATA.test(src[0]) && KATA.test(text[at - 1] || '')) continue;
      if (KATA.test(src[src.length - 1]) && KATA.test(text[end] || '')) continue;
      if (src === '配信' && HAISHIN_NOT_LIVE.test(text.slice(Math.max(0, at - 6), end))) continue;
      if (src === '推し' && /[てたまなつ]/.test(text[end] || '')) continue;   // 推して、推した 是動詞
      spans.push({ start: at, end, dst });
    }
  }
  if (!spans.length) return null;
  spans.sort((a, b) => a.start - b.start);
  let out = '', cur = 0;
  spans.forEach((s, i) => { out += text.slice(cur, s.start) + `[LCT${i}]`; cur = s.end; });
  out += text.slice(cur);
  const restore = tr => {
    const seen = new Set();
    let r = String(tr || '').replace(/[\[［]\s*[LＬ][CＣ][TＴ]\s*([0-9０-９]+)\s*[\]］]/giu, (all, d) => {
      const i = Number(d.normalize('NFKC'));
      if (!spans[i] || seen.has(i)) return all;
      seen.add(i);
      return spans[i].dst;
    });
    if (seen.size !== spans.length || /[\[［]\s*[LＬ][CＣ][TＴ]/iu.test(r)) return null;   // 代號掉了或重複
    // 只有中文 / 日文譯文才整理空白與重複字(英文等要保留字與字之間的空白)
    if (!/^(zh|ja)/.test(set.targetLang)) return r;
    for (const { dst } of spans) {
      const d = dst.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // 代號換回後多出的空白:只拿掉「中文字 ↔ 中文字」之間的,英文譯名(Apex、紅色 SC)前後的空白保留
      const cjk = '[\\u3400-\\u9fff\\u3000-\\u303f\\uff00-\\uffef]';
      if (new RegExp('^' + cjk, 'u').test(dst)) r = r.replace(new RegExp(`(?<=${cjk})[^\\S\\n]+(?=${d})`, 'gu'), '');
      if (new RegExp(cjk + '$', 'u').test(dst)) r = r.replace(new RegExp(`(?<=${d})[^\\S\\n]+(?=${cjk})`, 'gu'), '');
      // Google 常把代號放到句首:「赤スパありがとう」→「紅色 SC 謝謝」,改回「謝謝紅色 SC」
      if (/ありがと|感謝/.test(text)) r = r.replace(new RegExp(`(^|[,，。!！?？\\s])(${d})\\s*(謝謝|感謝)(你|您)?`, 'u'),
        (all, pre, t, thx) => pre + thx + (/^[A-Za-z0-9]/.test(t) ? ' ' : '') + t);
      // Google 在代號後重複最後兩個字(同時觀看人數人數);只處理 4 字以上的譯名,避免誤刪「直播播放」這類正常文字
      if (dst.length >= 4 && /^[\u3400-\u9fff]{2}$/.test(dst.slice(-2))) r = r.split(dst + dst.slice(-2)).join(dst);
    }
    return r;
  };
  return { text: out, restore, n: spans.length };
}
