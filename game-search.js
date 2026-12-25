// 遊戲名詞搜尋(v1.26.1):設定頁「修正字典 → 遊戲名詞」的「搜尋名詞」
// 來源(使用者勾選,可多選):
//   ai    AI 依自己的知識列出這款遊戲的專有名詞與譯名(用設定頁「名詞搜尋 AI」;小型本機模型容易編造,一樣列出來讓使用者勾)
//   arch  字幕存檔:標題 / 頻道含遊戲名稱或關鍵字的場次(最新 5 場),讓 AI 找字幕裡實際出現的名詞
//   wiki  Wikipedia:日文條目(與「登場人物」條目)+ 中文條目,讓 AI 從頁面文字挑出名詞與官方譯名
//   url   自訂 Wiki 網址(Fandom 等 MediaWiki 讀 API,其他網站讀頁面文字),每行一個,記在設定 gameWikis
// 結果只是候選:由使用者勾選後才加進遊戲名詞(還要按儲存)
const GameSearch = (() => {
  const LANG = { ja: '日文', en: '英文', ko: '韓文', zh: '中文', 'zh-TW': '繁體中文(台灣用語)', 'zh-CN': '簡體中文' };
  const norm = s => String(s || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
  const ITEM = '- src:{src}的官方寫法\n- tr:{lang}的官方譯名(有官方中文版就用官方譯名;沒有就用玩家常用的譯法)\n'
    + '- type:角色 / 敵人 / 地名 / 道具 / 技能 / 用語 / 其他\n';
  const FORMAT = '只輸出 JSON:{"items":[{"src":"…","tr":"…","type":"角色"}]}';
  const P_KNOW = '你是遊戲資料助手。請列出遊戲「{game}」裡重要的專有名詞:主要角色、敵人 / 頭目、地名、道具、技能、系統用語等,最多 {n} 個。\n'
    + ITEM + '只列你確定存在於這款遊戲的名詞;不確定的不要列,不要編造,也不要列一般日常用語。\n' + FORMAT;
  const P_WIKI = '下面是遊戲「{game}」相關的網頁內容(可能是日文、中文或英文)。列出內容裡出現的這款遊戲的專有名詞'
    + '(角色、敵人 / 頭目、地名、道具、技能、系統用語等),最多 {n} 個。\n' + ITEM
    + '- 內容是中文或英文、而且沒寫{src}名稱時,src 寫你確定的{src}官方名稱;不確定就留空\n'
    + '- 內容有中文官方譯名就照抄(轉成{lang})\n'
    + '只列確定屬於這款遊戲的名詞;遊戲公司、製作人、配音員、平台、獎項、一般用語不要列。\n' + FORMAT;
  // 字幕存檔用(v1.26.0 整理頁的遊戲名詞候選,v1.27.0 整理拿掉後搬到這裡):{game}、{lang}
  const P_SCAN = '你是遊戲名詞助手。下面是「{game}」遊戲實況的語音辨識字幕(可能有同音字、名詞聽錯)。\n'
    + '列出字幕裡出現的這款遊戲的專有名詞:角色、敵人、地名、道具、技能、系統用語等。\n'
    + '- src:正確的原文寫法(遊戲裡的官方寫法)\n- tr:常用的{lang}譯名(官方譯名優先;沒有就用玩家常用的譯法)\n'
    + '- type:角色 / 地名 / 道具 / 技能 / 用語 / 其他\n- heard:字幕裡出現、跟 src 不同的聽錯寫法(沒有就空陣列)\n'
    + '只列字幕裡真的有出現的、確定屬於這款遊戲的名詞;一般日常用語、主播或聊天室的名字不要列;不確定的不要列。\n'
    + '只輸出 JSON:{"items":[{"src":"…","tr":"…","type":"角色","heard":[]}]}';
  const SCHEMA = { type: 'object', required: ['items'], properties: { items: { type: 'array', items: { type: 'object', required: ['src', 'tr'],
    properties: { src: { type: 'string' }, tr: { type: 'string' }, type: { type: 'string' }, heard: { type: 'array', items: { type: 'string' } } } } } } };

  let stopFlag = false;
  const stopped = () => { if (stopFlag) throw new Error('已停止'); };

  // ---------- AI(設定頁「名詞搜尋 AI」) ----------
  let info = null;
  async function prepare(log) {
    log('準備 AI 中…');
    const r = await chrome.runtime.sendMessage({ type: 'termAiPrepare' }).catch(() => null);
    if (!r || !r.ok) throw new Error((r && r.error) || '無法準備 AI(請檢查設定頁「名詞搜尋 AI」)');
    info = r.info || await chrome.runtime.sendMessage({ type: 'termAiInfo' });
    if (info.pure) throw new Error('「名詞搜尋 AI」用的是純翻譯模型,做不到;請到設定頁「名詞搜尋 AI」換通用模型(Qwen、Gemma 等)');
  }
  async function ask(sys, user, maxTokens = 2000) {
    for (let i = 0; i < 2; i++) {
      stopped();
      const r = await chrome.runtime.sendMessage({ type: 'termAiCall', p: { messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
        params: { temperature: 0.2 }, json: true, schema: SCHEMA, maxTokens } }).catch(e => ({ ok: false, error: e.message }));
      if (!r || !r.ok) throw new Error((r && r.error) || 'AI 沒有回應');
      let o = null;
      try { o = JSON.parse(r.text); } catch { const m = String(r.text).match(/\{[\s\S]*\}/); if (m) try { o = JSON.parse(m[0]); } catch {} }
      if (o && Array.isArray(o.items)) return o.items;
    }
    throw new Error('AI 回傳的格式不正確');
  }
  const fill = (t, o) => t.replace(/\{(\w+)\}/g, (_, k) => o[k] ?? '');
  // 每次送給 AI 的字數:依 context(日文約 1 字 1 token,留空間給指示與輸出)
  const budget = () => Math.max(1500, Math.min(12000, info.ctx ? Math.floor((info.ctx - 3000) * 0.8) : info.ai === 'api' ? 12000 : 3000));
  function chunks(text, size) {
    const out = [];
    let cur = '';
    for (const ln of String(text).split(/\n+/)) {
      if (cur.length + ln.length > size && cur) { out.push(cur); cur = ''; }
      cur += (cur ? '\n' : '') + ln.slice(0, size);
    }
    if (cur.trim()) out.push(cur);
    return out;
  }

  // ---------- 來源 ----------
  async function fromAI(game, ctx, log) {
    log('AI 依知識列出名詞…');
    return ask(fill(P_KNOW, { ...ctx, game, n: 60 }), `遊戲:${game}`, 3000);
  }
  async function fromText(game, ctx, text, label, log) {
    const out = [];
    const cs = chunks(text, budget()).slice(0, 8);   // 太長的頁面只看前 8 段
    for (let i = 0; i < cs.length; i++) {
      log(`${label}:AI 讀取 ${i + 1} / ${cs.length}…`);
      out.push(...await ask(fill(P_WIKI, { ...ctx, game, n: 40 }), cs[i], 2000));
    }
    return out;
  }
  async function fromArch(game, kws, ctx, log) {
    log('搜尋字幕存檔…');
    const seen = new Map();
    for (const q of [game, ...kws].filter(Boolean)) {
      const r = await chrome.runtime.sendMessage({ type: 'arch', cmd: 'arch_search', args: { q } }).catch(() => null);
      for (const it of (r && r.ok && r.items) || []) seen.set(it.rel.join('/') + '|' + it.name, it);
    }
    const list = [...seen.values()].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0)).slice(0, 5);
    if (!list.length) { log('字幕存檔:沒有標題含這個遊戲的場次'); return []; }
    const sys = P_SCAN.replace('{game}', game).replace('{lang}', ctx.lang);
    const out = [], all = [];
    for (const it of list) {
      stopped();
      const r = await chrome.runtime.sendMessage({ type: 'arch', cmd: 'arch_read', args: { rel: it.rel, name: it.name } }).catch(() => null);
      if (!r || !r.ok) continue;
      const lines = (r.entries || []).map(e => e.fix || e.text).filter(Boolean);
      all.push(...lines);
      const cs = chunks(lines.join('\n'), budget()).slice(0, 6);
      for (let i = 0; i < cs.length; i++) {
        log(`字幕存檔「${(it.title || it.name).slice(0, 30)}」${i + 1} / ${cs.length}…`);
        out.push(...await ask(sys, cs[i], 1500));
      }
    }
    // 只留字幕裡真的出現的(正確或聽錯的寫法)
    const t = norm(all.join('\n'));
    return out.filter(x => x && (t.includes(norm(x.src)) || (x.heard || []).some(h => [...String(h)].length >= 2 && t.includes(norm(h)))));
  }

  // MediaWiki:標題 → 純文字
  async function wpSearch(host, q) {
    const u = `https://${host}/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&srlimit=5&format=json&formatversion=2&origin=*`;
    const r = await fetch(u, { signal: AbortSignal.timeout(20000) }).then(x => x.json()).catch(() => null);
    return ((r && r.query && r.query.search) || []).map(x => x.title);
  }
  async function wpExtract(host, title, extra = '') {
    const u = `https://${host}/w/api.php?action=query&prop=extracts|langlinks&explaintext=1&lllang=zh&titles=${encodeURIComponent(title)}`
      + `&format=json&formatversion=2&redirects=1&origin=*${extra}`;
    const r = await fetch(u, { signal: AbortSignal.timeout(20000) }).then(x => x.json()).catch(() => null);
    const p = r && r.query && r.query.pages && r.query.pages[0];
    return p && !p.missing ? { title: p.title, text: (p.extract || '').slice(0, 60000), zh: p.langlinks && p.langlinks[0] && p.langlinks[0].title } : null;
  }
  async function fromWikipedia(game, kws, ctx, log) {
    log('Wikipedia:搜尋條目…');
    const out = [];
    const ja = (await wpSearch('ja.wikipedia.org', game))[0] || (kws[0] ? (await wpSearch('ja.wikipedia.org', kws[0]))[0] : '');
    let zhTitle = '';
    const pages = [];
    if (ja) {
      const p = await wpExtract('ja.wikipedia.org', ja);
      if (p) { pages.push(['Wikipedia 日文「' + p.title + '」', p.text]); zhTitle = p.zh || ''; }
      // 遊戲另外有「登場人物」「キャラクター」條目時也讀
      const more = (await wpSearch('ja.wikipedia.org', `${game} 登場人物`)).find(t => t !== ja && /登場人物|キャラクター/.test(t) && norm(t).includes(norm(ja).slice(0, 4)));
      if (more) { const q = await wpExtract('ja.wikipedia.org', more); if (q) pages.push(['Wikipedia 日文「' + q.title + '」', q.text]); }
    }
    if (!zhTitle) zhTitle = (await wpSearch('zh.wikipedia.org', game))[0] || '';
    if (zhTitle) {
      const p = await wpExtract('zh.wikipedia.org', zhTitle, '&variant=zh-tw');
      if (p) pages.push(['Wikipedia 中文「' + p.title + '」', p.text]);
    }
    if (!pages.length) { log('Wikipedia:找不到這款遊戲的條目'); return []; }
    for (const [label, text] of pages) out.push(...(await fromText(game, ctx, text, label, log)).map(x => ({ ...x, _src: label })));
    return out;
  }
  // 自訂網址:MediaWiki(Fandom 等)讀 API 的頁面內容;不是 MediaWiki 就讀網頁文字
  function htmlText(html) {
    const d = new DOMParser().parseFromString(html, 'text/html');
    d.querySelectorAll('script,style,noscript,nav,header,footer,aside,.navbox,.toc,#toc,.mw-editsection,.reference').forEach(e => e.remove());
    const root = d.querySelector('.mw-parser-output') || d.querySelector('main') || d.querySelector('article') || d.body;
    root.querySelectorAll('br,p,li,tr,h1,h2,h3,h4,div,td,th').forEach(e => e.append('\n'));
    return (root.textContent || '').replace(/[ \t\u00a0]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
  }
  async function readUrl(url) {
    const u = new URL(url);
    const m = u.pathname.match(/^(.*?)\/wiki\/(.+)$/);
    if (m) {
      const api = `${u.origin}${m[1]}/api.php?action=parse&page=${m[2]}&prop=text&format=json&formatversion=2&redirects=1&origin=*`;
      const r = await fetch(api, { signal: AbortSignal.timeout(20000) }).then(x => x.ok ? x.json() : null).catch(() => null);
      if (r && r.parse && r.parse.text) return { title: r.parse.title, text: htmlText(r.parse.text) };
    }
    const html = await fetch(url, { signal: AbortSignal.timeout(20000) }).then(x => { if (!x.ok) throw new Error('HTTP ' + x.status); return x.text(); });
    const d = new DOMParser().parseFromString(html, 'text/html');
    return { title: (d.title || u.hostname).trim(), text: htmlText(html) };
  }
  async function fromUrls(game, urls, ctx, log) {
    const out = [];
    for (const url of urls) {
      stopped();
      log('讀取網頁 ' + url + ' …');
      let p;
      try { p = await readUrl(url); } catch (e) { log(`讀取失敗(${url}):${e.message}`); continue; }
      if (!p.text) continue;
      const label = '網頁「' + p.title.slice(0, 40) + '」';
      out.push(...(await fromText(game, ctx, p.text.slice(0, 80000), label, log)).map(x => ({ ...x, _src: label })));
    }
    return out;
  }

  // 繁體中文:用字幕服務的 OpenCC 把譯名轉成台灣用語(服務沒開就照 AI 的輸出)
  async function toTW(items) {
    if (!items.length || typeof Srv === 'undefined') return;
    const r = await Srv.req({ type: 'convert', text: items.map(x => x.tr.replace(/\n/g, ' ')).join('\n'), lang: 'zh' }).catch(() => null);
    const out = r && r.ok && String(r.text || '').split('\n');
    if (out && out.length === items.length) items.forEach((x, i) => { x.tr = out[i].trim() || x.tr; });
  }

  // 執行:回傳候選 [{src, tr, type, from:[來源], on}]
  async function run({ game, kws = [], sources, urls = [], have = [], log = () => {} }) {
    stopFlag = false;
    await prepare(log);
    const lang = LANG[info.targetLang] || info.targetLang || '繁體中文';
    const ctx = { lang, src: LANG[info.language] || '日文' };
    const found = new Map(), errs = [];
    const add = (items, from) => {
      for (const x of items || []) {
        const a = String((x && x.src) || '').trim(), b = String((x && x.tr) || '').trim();
        if (!a || !b || a.length > 40 || b.length > 40 || norm(a) === norm(b) && !/[\u3040-\u30ff]/.test(a)) continue;
        const k = norm(a);
        const e = found.get(k) || { src: a, tr: b, type: String(x.type || ''), from: [], on: true };
        const f = x._src || from;
        if (!e.from.includes(f)) e.from.push(f);
        if (!e.type && x.type) e.type = String(x.type);
        found.set(k, e);
      }
    };
    const step = async (fn, label) => {
      try { add(await fn(), label); }
      catch (e) { if (stopFlag) throw e; errs.push(`${label}:${e.message}`); log(`${label}失敗:${e.message}`); }
    };
    if (sources.includes('wiki')) await step(() => fromWikipedia(game, kws, ctx, log), 'Wikipedia');
    if (sources.includes('url') && urls.length) await step(() => fromUrls(game, urls, ctx, log), '網頁');
    if (sources.includes('arch')) await step(() => fromArch(game, kws, ctx, log), '字幕存檔');
    if (sources.includes('ai')) await step(() => fromAI(game, ctx, log), 'AI 知識');
    const haveK = new Set(have.map(t => norm(t.src)));
    const list = [...found.values()].filter(e => !haveK.has(norm(e.src)));
    if (info.targetLang === 'zh-TW') await toTW(list);
    // 多個來源都有的排前面(比較可靠)
    list.sort((a, b) => b.from.length - a.from.length);
    return { items: list, errs };
  }
  return { run, stop: () => { stopFlag = true; }, _test: { htmlText, chunks, norm } };
})();
