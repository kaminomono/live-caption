// 直播即時字幕 - 背景程式:翻譯引擎:提示詞、Google、llama-server、雲端 AI API、DeepL、快取
// 由 background.js 用 importScripts 載入;所有背景檔案共用同一個全域範圍(變數、函式可以直接互相使用)

// ---------- 翻譯 ----------
const GT_LANG = { zh: 'zh-CN', yue: 'zh-TW', he: 'iw', jw: 'jv' };

function sameLang(src, target) {
  if (!src) return false;
  const t = target.toLowerCase().split('-')[0];
  if (src === 'yue') return t === 'zh';
  return src === t;
}

// Google 免費端點沒有正式額度,短時間太多請求會被暫時封鎖(HTTP 429)
// 所有 Google 請求(字幕、聊天室、備援)共用:每次至少間隔 GT_GAP 毫秒;被封鎖後冷卻 GT_COOL 毫秒,期間聊天室不送
// 實測(2026-12-06):連續約每秒 1.7 次、十幾次後就被封鎖,所以預設至少間隔 0.7 秒;
// 被封鎖過一次後 10 分鐘內放慢到 1.5 秒
const GT_GAP = 700, GT_GAP_SLOW = 1500, GT_COOL = 60000, GT_SLOW_MS = 10 * 60000;
let gtChain = Promise.resolve(), gtLast = 0, gtCoolUntil = 0, gtSlowUntil = 0;
const gtCooling = () => Math.max(0, Math.ceil((gtCoolUntil - Date.now()) / 1000));
function gtBlocked(why) {
  gtCoolUntil = Date.now() + GT_COOL;
  gtSlowUntil = Date.now() + GT_SLOW_MS;
  broadcast({ type: 'notice', text: 'Google 翻譯暫時限制請求,聊天室翻譯暫停 60 秒,之後 10 分鐘放慢翻譯速度' });
  return new Error(`Google 暫時限制請求(${why}),約 60 秒後恢復`);
}

async function googleTranslate(text, target, src, chat, info) {
  if (chat && gtCooling()) throw new Error(`Google 暫時限制請求,約 ${gtCooling()} 秒後恢復`);
  // 排隊取得發送時間
  const slot = gtChain.then(async () => {
    const wait = gtLast + (Date.now() < gtSlowUntil ? GT_GAP_SLOW : GT_GAP) - Date.now();
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    gtLast = Date.now();
  });
  gtChain = slot.catch(() => {});
  await slot;
  const sl = src ? (GT_LANG[src] || src) : 'auto';
  const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&dt=t'
    + '&sl=' + encodeURIComponent(sl) + '&tl=' + encodeURIComponent(target) + '&q=' + encodeURIComponent(text);
  // 10 秒沒回就放棄:聊天室一則一則處理,一個卡住後面全部要等(v1.31.1)
  const slow = e => { throw e.name === 'TimeoutError' ? new Error('Google 翻譯逾時(10 秒沒有回應)') : e; };
  const r = await fetch(url, { signal: AbortSignal.timeout(10000) }).catch(slow);
  if (r.status === 429 || r.status === 503) throw gtBlocked('HTTP ' + r.status);
  if (!r.ok) throw new Error('Google 翻譯 HTTP ' + r.status);
  // 被封鎖時有時回 200 + 驗證網頁(不是翻譯結果),同樣當作被限制
  const body = await r.text().catch(slow);
  let j;
  try { j = JSON.parse(body); } catch { throw gtBlocked('回傳驗證網頁'); }
  if (info && typeof j[2] === 'string') info.src = j[2];   // Google 偵測到的原文語言(翻譯頁面顯示用)
  return (j[0] || []).map(x => x[0]).join('').trim();
}

// ---------- 本機 llama-server ----------
// PLaMo 的語言代碼(Whisper 的 zh 已轉繁體,當成 zh-hant)
const PLAMO_LANG = { 'zh-TW': 'zh-hant', 'zh-CN': 'zh-hans', zh: 'zh-hant', yue: 'zh-hant', ja: 'ja', en: 'en', ko: 'ko' };
const HY_LANG = { ...Object.fromEntries(LC_LANGS.map(l => [l[0], l[2]])), 'zh-CN': '中文' };
const HYMT3 = /hy-?mt-?3/i;
// Hy-MT3 偶爾把指令也輸出:拿「這次實際送出的指令」逐行比對,相同的行就拿掉(繁簡視為相同);全部都是指令就當失敗
const HY3_FOLD = { 將: '将', 譯: '译', 為: '为', 參: '参', 輸: '输', 結: '结', 額: '额', 釋: '释', 後: '后', 灣: '湾', 體: '体', 語: '语', 韓: '韩' };
const hy3Key = s => gNorm(s).replace(/[\s\p{P}\p{S}]/gu, '').replace(/./gu, c => HY3_FOLD[c] || c);
function hymtClean(tr, asks) {
  const heads = asks.map(hy3Key).filter(k => k.length >= 4);
  const lines = String(tr || '').replace(/<\|[^|<>]*\|>/g, '').split('\n')
    .map(l => l.trim().replace(/^(?:译文|譯文|翻译|翻譯|translation) ?[:：]/i, '').trim())
    .filter(l => {
      const k = hy3Key(l);
      // 最後一行是翻譯指令:開頭相同就算;標題與術語行要整行相同(譯文可能剛好以術語開頭)
      return l && !heads.some((h, i) => k === h || (i === heads.length - 1 && k.length >= 10 && h.startsWith(k.slice(0, 10))));
    });
  if (!lines.length) throw new Error('Hy-MT3 只回了指令,沒有譯文');
  return lines.join('\n');
}
const EN_LANG = { ...Object.fromEntries(LC_LANGS.map(l => [l[0], l[3]])), 'zh-CN': 'Chinese' };
const SAKURA_SYS = '你是一个视觉小说翻译模型，可以通顺地使用给定的术语表以指定的风格将日文翻译成简体中文，并联系上下文正确使用人称代词，注意不要混淆使役态和被动态的主语和宾语，不要擅自添加原文中没有的特殊符号，也不要擅自增加或减少换行。';

async function googleLocked(text, set, lang) {
  const lk = set.lockTerms !== false ? lockTerms(text, set, lang) : null;
  if (lk) {
    const r = lk.restore(await googleTranslate(lk.text, set.targetLang, lang, set.__chat, set.__info));
    if (r != null) return r;
  }
  return googleTranslate(text, set.targetLang, lang, set.__chat, set.__info);
}

// 依預設組出 messages 與推論參數(格式依各模型官方說明)
// 前文:短回答(「大丈夫」「まだ」這類)容易被上一句帶偏、把上一句也翻進來(v1.25.0,參考 VocaLume 4.7.1):
//   6 個字以內不帶前文,15 個字以內只帶 1 句
function ctxFor(text, set) {
  let n = Math.max(0, set.trContext | 0);
  const len = String(text || '').replace(/[\s\p{P}\p{S}]/gu, '').length;
  if (len <= 6) n = 0; else if (len <= 15) n = Math.min(n, 1);
  // PLaMo 看到「うん。→ 嗯。」這種很短的前文,下一句不管多長都可能只回「嗯。」:太短的句子不拿來當前文(v2.2.0)
  const lines = set.__ctx || ctxLines;   // 修正歷史紀錄時用那一句自己的前文(v2.5.0)
  const src = set.llamaPreset === 'plamo' ? lines.filter(p => coreLen(p.src) > 6) : lines;
  return n ? src.slice(-n) : [];   // slice(-0) 會取全部,0 句要明確給空陣列
}
const coreOf = s => String(s || '').replace(/[\s\p{P}\p{S}]/gu, '');
const coreLen = s => [...coreOf(s)].length;
// 譯文是不是漏掉了內容(v2.2.0):照抄上一句的譯文,或日文 / 中文長句翻得異常短(正常約為原文的 0.5~1 倍)
function trLost(text, tr, lang, set) {
  const src = coreOf(text), out = coreOf(tr), prev = (set.__ctx || ctxLines).at(-1);
  if (!out) return false;
  if (prev && coreOf(prev.tr) === out && coreOf(prev.src) !== src && coreLen(text) >= coreLen(prev.src) + 4) return true;
  return coreLen(text) >= 15 && coreLen(tr) < coreLen(text) * 0.25 && noSpaceLang(lang, text) && noSpaceLang(langBase(set.targetLang), tr);
}
// 譯文開頭或結尾整句重複了前一兩句的譯文 → 拿掉(模型把前文也翻進來)
function dropPrevEcho(tr, lines = ctxLines) {
  let t = String(tr || '');
  for (const p of lines.slice(-2).reverse()) {
    const q = String(p.tr || '').trim();
    if (q.length < 4 || t.length <= q.length + 1) continue;
    if (t.startsWith(q)) t = t.slice(q.length).replace(/^[\s,，、。.!！?？]+/, '');
    else if (t.endsWith(q)) t = t.slice(0, -q.length).replace(/[\s,，、]+$/, '');
  }
  return t.trim() || tr;
}

function buildPrompt(text, lang, set) {
  const prev = ctxFor(text, set);
  const terms = hitTerms(text, set, lang);
  const tl = set.targetLang;

  if (set.llamaPreset === 'plamo') {
    // PLaMo 3 Translate:不用提示詞,選項放 chat_template_kwargs;前文以 user(原文)/ assistant(譯文)交替傳入
    const msgs = [];
    for (const p of prev) if (p.src && p.tr) msgs.push({ role: 'user', content: p.src }, { role: 'assistant', content: p.tr });
    msgs.push({ role: 'user', content: text });
    const kwargs = { target_lang: PLAMO_LANG[tl] || tl };
    const sl = set.__sl || lang;   // 輸入 / 選取翻譯指定了繁體或簡體時用指定的
    if (sl && PLAMO_LANG[sl]) kwargs.source_lang = PLAMO_LANG[sl];
    if (terms.length) kwargs.glossary = terms.map(t => ({ source: t.src, target: t.dst }));
    if (tl === 'ja') kwargs.form = 'plain';
    return { messages: msgs, kwargs, stop: ['<|plamo:tag|>', '<|plamo:bos|>'],
             params: { temperature: 0, presence_penalty: 0, frequency_penalty: 0 } };
  }

  if (set.llamaPreset === 'hymt' && HYMT3.test(set.llamaModel || '')) {
    // Hy-MT3(v1.25.0,依騰訊官方格式;不帶前文等做法參考 VocaLume 4.7.2):不帶前文(小模型會把上一句也翻進來)、
    // 術語最多 8 個、官方翻譯指令後面加上直播字幕的說明;輸出再過濾回吐的指令
    const zh = tl.startsWith('zh') || lang === 'zh' || lang === 'yue';
    const u = [];
    const ts = terms.slice(0, 8);
    if (ts.length) u.push(zh ? '参考下面的翻译：' : 'Reference the following translations:',
      ...ts.map(t => zh ? `${t.src} 翻译成 ${t.dst}` : `${t.src} translates to ${t.dst}`), '');
    const tgt = tl === 'zh-TW' ? '台湾繁体中文' : (HY_LANG[tl] || tl);
    if (set.__qt) u.push(zh ? `将以下文本翻译为${tgt}，注意只需要输出翻译后的结果，不要额外解释：`
                            : `Translate the following segment into ${EN_LANG[tl] || tl}, without additional explanation:`);
    else
    u.push(zh ? `将以下文本翻译为${tgt}，注意只需要输出翻译后的结果，不要额外解释。这是直播字幕，句子可能只说到一半，照原样翻译即可，别漏掉否定词和数字：`
              : `Translate the following segment into ${EN_LANG[tl] || tl}, without additional explanation. It is a live caption and may stop mid-sentence; translate it as it is, and do not drop negations or numbers:`);
    const asks = u.slice();   // 指令與術語行(不含原文),過濾回吐用
    u.push('', text);
    return { messages: [{ role: 'user', content: u.join('\n') }], hymt3: asks,
             params: { temperature: 0.7, top_p: 0.6, top_k: 20, repeat_penalty: 1.05, presence_penalty: 0 } };
  }

  if (set.llamaPreset === 'hymt') {
    // HY-MT:沒有 system prompt;術語干預 + 上下文翻譯 + 翻譯指令
    let u = '';
    if (terms.length) u += '参考下面的翻译：\n' + terms.map(t => `${t.src} 翻译成 ${t.dst}`).join('\n') + '\n\n';
    const zh = tl.startsWith('zh') || lang === 'zh' || lang === 'yue';
    if (prev.length) {
      u += prev.map(p => p.src).join('\n') + '\n'
        + (zh ? `参考上面的信息，把下面的文本翻译成${HY_LANG[tl] || tl}，注意不需要翻译上文，也不要额外解释：\n`
              : `Using the information above as context, translate the following segment into ${EN_LANG[tl] || tl}. Do not translate the context and do not add explanations.\n\n`);
    } else {
      u += zh ? `将以下文本翻译为${HY_LANG[tl] || tl}，注意只需要输出翻译后的结果，不要额外解释：\n`
              : `Translate the following segment into ${EN_LANG[tl] || tl}, without additional explanation.\n\n`;
    }
    u += text;
    return { messages: [{ role: 'user', content: u }], params: { temperature: 0.7, top_p: 0.6, top_k: 20, repeat_penalty: 1.05, presence_penalty: 0 } };
  }

  if (set.llamaPreset === 'sakura') {
    // Sakura-GalTransl:官方 system prompt;歷史翻譯 + 術語表(src->dst #備註)+ 指令
    let u = '';
    if (prev.length) u += '历史翻译：' + prev.map(p => p.tr).join('\n') + '\n';
    u += '参考以下术语表（可为空，格式为src->dst #备注）：\n'
      + terms.map(t => `${t.src}->${t.dst}` + (t.note ? ` #${t.note}` : '')).join('\n') + '\n';
    u += '根据以上术语表的对应关系和备注，结合历史剧情和上下文，将下面的文本从日文翻译成简体中文：\n' + text;
    return { messages: [{ role: 'system', content: SAKURA_SYS }, { role: 'user', content: u }],
             params: { temperature: 0.3, top_p: 0.8 } };
  }

  if (set.llamaPreset === 'correct') {
    // 校正+翻譯:通用模型修正語音辨識錯字,同時翻譯;輸出 JSON
    const names = set.useGlossary ? [...new Set([...glossary.names, ...activeTerms().map(t => t.src)])].slice(0, 80) : [];
    const sys = '你是直播即時字幕的校對兼翻譯員。輸入是語音辨識(Whisper)的結果,可能有同音字、錯誤漢字、人名寫錯、斷句不完整等錯誤。\n'
      + '1. fix:只修正明顯的辨識錯誤(依上下文與已知專有名詞判斷),保持原語言與原意,不要潤飾、不要增刪內容;沒把握就保持原樣。\n'
      + `2. tr:把修正後的句子翻譯成自然口語的${HY_LANG[tl] === '繁体中文' ? '台灣繁體中文' : (EN_LANG[tl] || tl)}。` + (set.trPrompt ? '\n翻譯風格補充:' + set.trPrompt : '') + '\n'
      + '只輸出 JSON:{"fix":"…","tr":"…"}';
    let u = '';
    if (names.length) u += '【已知專有名詞】' + names.join('、') + '\n';
    if (terms.length) u += '【譯名對照】' + terms.map(t => `${t.src}=${t.dst}`).join('、') + '\n';
    if (prev.length) u += '【前文】\n' + prev.map(p => `${p.src} → ${p.tr}`).join('\n') + '\n';
    u += '【辨識結果】' + text;
    return {
      messages: [{ role: 'system', content: sys }, { role: 'user', content: u }],
      params: { temperature: 0.2 },
      json: true
    };
  }

  // 通用模型(原本的方式)+ 術語
  let u = '';
  if (terms.length) u += '【譯名對照,請照用】\n' + terms.map(t => `${t.src} → ${t.dst}`).join('\n') + '\n\n';
  if (prev.length) u += '【前文(僅供參考,不要翻譯)】\n' + prev.map(p => `${p.src}\n→ ${p.tr}`).join('\n') + '\n\n';
  u += '【請翻譯這一句】\n' + text;
  return { messages: [{ role: 'system', content: set.trPrompt + `\n目標語言:${tl}` }, { role: 'user', content: u }],
           params: { temperature: 0.3 } };
}

async function llamaCall(p, set) {
  const S = llamaSlots[slotOf(set)];
  S.used = Date.now();
  if (S.launching && S.ready) {
    // 斷句 / 校正用的還沒就緒:直接失敗(改用規則斷句、不校正),不擋住字幕
    if (set.__step && S !== llamaSlots[1]) throw new Error('斷句 / 校正用的本地 AI 載入中');
    // 擴充功能剛啟動的本地 AI 還沒就緒:可改用 Google 時直接失敗交給後援,否則等它就緒
    if (set.trFallback) throw new Error('本地 AI 啟動中');
    await S.ready;
  }
  const base = llamaBase(set);
  const body = { messages: p.messages, max_tokens: p.maxTokens || 300, stream: false, ...p.params,
                 chat_template_kwargs: p.kwargs || { enable_thinking: false } };
  if (p.stop) body.stop = p.stop;
  if (p.json) body.response_format = { type: 'json_object', schema: p.schema || {
    type: 'object', properties: { fix: { type: 'string' }, tr: { type: 'string' } }, required: ['fix', 'tr'] } };
  if (set.llamaModel) body.model = set.llamaModel;
  const ctl = new AbortController();
  // 字幕要即時,15 秒沒回就放棄;聊天室不趕時間,且常排在字幕後面,放寬到 30 秒
  // 名詞搜尋一次處理很長的內容,由呼叫端指定 p.timeout
  const sec = p.timeout || (set.__chat ? 30 : 15);
  const to = setTimeout(() => ctl.abort(), sec * 1000);
  try {
    let r;
    try {
      r = await fetch(base + '/v1/chat/completions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: ctl.signal
      });
    } catch (e) {
      if (e.name === 'AbortError') throw new Error(`逾時(${sec} 秒沒有回應)`);
      throw new Error('無法連線本機 AI(' + base + ')');
    }
    if (!r.ok) throw new Error('本機 AI HTTP ' + r.status + ' ' + (await r.text()).slice(0, 120));
    const j = await r.json();
    return (j.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  } finally { clearTimeout(to); }
}

const cleanTr = s => s.replace(/^【?譯文】?[:：]?\s*/, '').replace(/^["「『]|["」』]$/g, '').trim();

// 簡轉繁:交給字幕服務的 OpenCC(s2twp)
// 共用一條連線(v1.31.2;以前每一句都重新連線,服務每次還要列出字典與模型);20 秒沒用就斷線,不影響服務閒置關閉
// 連不上時 30 秒內不再試(字幕服務沒開時,每一句都要等連線失敗),服務就緒後馬上恢復
const conv = { ws: null, url: '', open: null, seq: 0, wait: new Map(), idle: null, down: 0 };
function convConnect(url) {
  if (conv.ws && conv.url === url && conv.ws.readyState <= 1) return conv.open;
  if (conv.ws) { try { conv.ws.close(); } catch {} }
  let ws;
  try { ws = new WebSocket(url); } catch { return Promise.resolve(false); }
  Object.assign(conv, { ws, url });
  const mine = new Map();
  conv.wait = mine;
  ws.onmessage = e => {
    let m; try { m = JSON.parse(e.data); } catch { return; }
    const f = mine.get(m.req);
    if (f) { mine.delete(m.req); f(m); }
  };
  return conv.open = new Promise(res => {
    const to = setTimeout(() => { res(false); try { ws.close(); } catch {} }, 2000);
    ws.onopen = () => { clearTimeout(to); res(true); };
    ws.onclose = () => { clearTimeout(to); res(false); if (conv.ws === ws) conv.ws = null; for (const f of mine.values()) f(null); mine.clear(); };
  });
}
async function toTrad(text, set) {
  if (Date.now() < conv.down) return text;
  if (!await convConnect(set.serverUrl)) { conv.down = Date.now() + 30000; return text; }
  const ws = conv.ws, wait = conv.wait, req = ++conv.seq;
  if (!ws || ws.readyState !== 1) return text;
  clearTimeout(conv.idle); conv.idle = setTimeout(() => { try { ws.close(); } catch {} }, 20000);
  const r = await new Promise(res => {
    const to = setTimeout(() => { wait.delete(req); res(null); }, 2000);
    wait.set(req, m => { clearTimeout(to); res(m); });
    ws.send(JSON.stringify({ type: 'convert', text, lang: 'zh', req }));
  });
  return r && r.text ? r.text : text;
}

function parseLLM(out, p, text) {
  if (p.json) {
    let o = null;
    try { o = JSON.parse(out); } catch { const m = out.match(/\{[\s\S]*\}/); if (m) try { o = JSON.parse(m[0]); } catch {} }
    if (!o || typeof o.tr !== 'string') throw new Error('校正模式回傳格式錯誤');
    const fix = (o.fix || '').trim();
    return { tr: cleanTr(o.tr), fix: fix && fix !== text ? fix : '' };
  }
  // 輸入 / 選取翻譯:原文本來就有的引號要留著,只拿掉模型自己包上的
  const tr = p.qt ? qtClean(out, text) : cleanTr(out);
  if (!tr) throw new Error('模型回傳空白');
  return { tr };
}

async function llamaTranslate(text, lang, set) {
  if (set.llamaPreset === 'sakura' && lang && lang !== 'ja') throw new Error('Sakura 只支援日文原文');
  if (set.llamaPreset === 'sakura' && set.__qt && (lang !== 'ja' || !set.targetLang.startsWith('zh'))) throw new Error('Sakura 只能日文翻中文');
  const p = buildPrompt(text, lang, set);
  if (set.__qt) qtParams(p, text);
  const r = parseLLM(await llamaCall(p, set), p, text);
  if (p.hymt3 && r.tr) r.tr = hymtClean(r.tr, p.hymt3);
  // Sakura 一律輸出簡體,不論後處理開關都要轉
  if (set.llamaPreset === 'sakura' && set.targetLang === 'zh-TW' && !set.s2tPost) r.tr = await toTrad(r.tr, set);
  return r;
}

// ---------- 雲端 AI API ----------
async function fetchJSON(url, opt, timeout = 15000) {
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(url, { ...opt, signal: ctl.signal });
    const txt = await r.text();
    let j = null; try { j = JSON.parse(txt); } catch {}
    if (!r.ok) {
      const msg = j?.error?.message || j?.message || j?.[0]?.error?.message || txt.slice(0, 160);
      const e = new Error(`HTTP ${r.status}:${msg}`); e.status = r.status; e.body = msg; throw e;
    }
    return j;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('逾時(15 秒)');
    throw e;
  } finally { clearTimeout(to); }
}

// OpenAI 相容:不同服務 / 新舊模型支援的參數不同,遇到 400 就拿掉不支援的參數重試
async function openaiCall(p, set) {
  if (!set.apiKeyOpenai && !/127\.0\.0\.1|localhost/.test(set.apiBase)) throw new Error('尚未填寫 API Key');
  if (!set.apiModelOpenai) throw new Error('尚未選擇模型');
  const body = { model: set.apiModelOpenai, messages: p.messages, temperature: p.params.temperature, max_tokens: p.maxTokens || 300 };
  if (p.json) body.response_format = { type: 'json_object' };
  const url = lcTrimUrl(set.apiBase) + '/chat/completions';
  const headers = { 'Content-Type': 'application/json' };
  if (set.apiKeyOpenai) headers.Authorization = 'Bearer ' + set.apiKeyOpenai;
  for (let i = 0; i < 3; i++) {
    try {
      const j = await fetchJSON(url, { method: 'POST', headers, body: JSON.stringify(body) }, (p.timeout || 15) * 1000);
      return (j.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    } catch (e) {
      const b = (e.body || '').toLowerCase();
      if (e.status !== 400) throw e;
      if (b.includes('max_tokens') && 'max_tokens' in body) { delete body.max_tokens; body.max_completion_tokens = Math.max(600, p.maxTokens || 0); continue; }
      if (b.includes('temperature') && 'temperature' in body) { delete body.temperature; continue; }
      if (b.includes('response_format') && body.response_format) { delete body.response_format; continue; }
      throw e;
    }
  }
  throw new Error('API 參數不相容');
}

async function claudeCall(p, set) {
  if (!set.apiKeyClaude) throw new Error('尚未填寫 Claude API Key');
  const sys = p.messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
  const body = {
    model: set.apiModelClaude || 'claude-haiku-5-5', max_tokens: p.maxTokens || 400, temperature: p.params.temperature,
    messages: p.messages.filter(m => m.role !== 'system')
  };
  if (sys) body.system = sys;
  const j = await fetchJSON('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', 'x-api-key': set.apiKeyClaude, 'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true'   // 擴充功能直接呼叫 API 必須帶這個標頭
    },
    body: JSON.stringify(body)
  }, (p.timeout || 15) * 1000);
  return (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('').trim();
}

// 訊息內容 → Gemini parts(聽音重新辨識的聲音以 inlineData 傳送)
const geminiParts = c => typeof c === 'string' ? [{ text: c }]
  : c.map(x => x.type === 'input_audio' ? { inlineData: { mimeType: 'audio/' + (x.input_audio.format || 'wav'), data: x.input_audio.data } } : { text: x.text || '' });

async function geminiCall(p, set) {
  if (!set.apiKeyGemini) throw new Error('尚未填寫 Gemini API Key');
  if (!set.apiModelGemini) throw new Error('尚未選擇模型');
  const sys = p.messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
  const body = {
    contents: p.messages.filter(m => m.role !== 'system').map(m => ({ role: 'user', parts: geminiParts(m.content) })),
    generationConfig: { temperature: p.params.temperature, maxOutputTokens: p.maxTokens || 400,
                        thinkingConfig: { thinkingBudget: 0 } }   // 關閉思考以降低延遲
  };
  if (sys) body.systemInstruction = { parts: [{ text: sys }] };
  if (p.json) body.generationConfig.responseMimeType = 'application/json';
  const model = set.apiModelGemini.replace(/^models\//, '');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const opt = () => ({ method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': set.apiKeyGemini }, body: JSON.stringify(body) });
  let j;
  const ms = (p.timeout || 15) * 1000;
  try { j = await fetchJSON(url, opt(), ms); }
  catch (e) {
    // 部分模型不接受 thinkingBudget 0(必須思考),拿掉後重試
    if (e.status !== 400 || !/thinking/i.test(e.body || '')) throw e;
    delete body.generationConfig.thinkingConfig;
    j = await fetchJSON(url, opt(), ms);
  }
  return (j.candidates?.[0]?.content?.parts || []).map(x => x.text || '').join('').trim();
}

async function apiTranslate(text, lang, set) {
  const p = buildPrompt(text, lang, { ...set, llamaPreset: set.apiPreset });
  if (set.__qt) qtParams(p, text);
  const call = set.apiProvider === 'claude' ? claudeCall : set.apiProvider === 'gemini' ? geminiCall : openaiCall;
  return parseLLM(await call(p, set), p, text);
}

// ---------- DeepL ----------
const DEEPL_TL = { 'zh-TW': 'ZH-HANT', 'zh-CN': 'ZH-HANS', ja: 'JA', en: 'EN-US', ko: 'KO', pt: 'PT-BR' };
async function deeplTranslate(text, lang, set) {
  if (!set.deeplKey) throw new Error('尚未填寫 DeepL API Key');
  const host = set.deeplKey.trim().endsWith(':fx') ? 'api-free.deepl.com' : 'api.deepl.com';   // 免費版金鑰結尾為 :fx
  const body = { text: [text], target_lang: DEEPL_TL[set.targetLang] || set.targetLang.toUpperCase() };
  if (lang && lang !== 'yue') body.source_lang = lang.toUpperCase();
  const prev = ctxFor(text, set).map(c => c.src).join('\n');
  if (prev) body.context = prev;   // 前文只當參考,不翻譯也不計費
  const j = await fetchJSON(`https://${host}/v2/translate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'DeepL-Auth-Key ' + set.deeplKey.trim() },
    body: JSON.stringify(body)
  });
  const tr = (j.translations?.[0]?.text || '').trim();
  if (!tr) throw new Error('DeepL 回傳空白');
  return { tr };
}

const ENGINE_NAME = { llama: '本機 llama', api: 'API', deepl: 'DeepL' };

// 翻譯快取:同一句(直播常重複的招呼、口頭禪)不用再翻;設定或術語變更時清空
const trCache = new Map();
const CACHE_MAX = 300;
// 跟譯文無關的設定(字幕樣式、懸浮框 / 懸浮球位置、存檔、更新檢查等)變動時不用清(v1.31.2)
const trKeep = k => !(k in LC_DEFAULTS) || (CFG_PAGE.includes(k) && k !== 'targetLang') || /^(archive|term|qtB|qtIn|gameWikis|chatRate|vol[A-Z]|precise|histFix|idleMin|showConsole|updateCheck)/.test(k);
chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && Object.keys(c).some(k => !trKeep(k))) trCache.clear(); });
function cacheKey(text, lang, set) {
  const preset = set.engine === 'api' ? set.apiProvider + set.apiPreset + (set[lcApiModelKey(set.apiProvider)] || '') : set.engine === 'llama' ? set.llamaModel + set.llamaPreset : '';
  // 頻道專用術語不同時譯文可能不同(v1.25.0)
  return [set.engine, preset, set.targetLang, lang, curChan.site + ':' + curChan.keys.join(',') + '#' + curGameName(),
    set.__qt ? 'qt' + (set.__sl || '') + (set.useGlossary ? 'g' : '') + (set.builtinGlossary ? 'b' : '') : '', text].join('|');
}

let capBusy = 0;   // 字幕翻譯進行中的數量;聊天室翻譯用同一引擎時會讓字幕先翻

async function translate(text, lang, set) {
  if (!set.translate) return '';
  if (set.__chat) return translateCore(text, lang, set);
  capBusy++;
  try { return await translateCore(text, lang, set); } finally { capBusy--; }
}

async function translateCore(text, lang, set) {
  // 常用短句:直接對照,0 延遲
  if (set.shortPhrases && set.targetLang === 'zh-TW' && (lang === 'ja' || (!lang && set.language === 'ja'))) {
    const hit = lcShortPhrase(text);
    if (hit) return { tr: hit, by: '短句' };
  }
  const key = cacheKey(text, lang, set);
  if (trCache.has(key)) {
    const r = trCache.get(key);
    trCache.delete(key); trCache.set(key, r);      // 移到最新(LRU)
    return { ...r, by: r.by + '・快取' };
  }
  const r = await translateUncached(text, lang, set);
  if (r && r.tr && !r.warn) {
    trCache.set(key, r);
    if (trCache.size > CACHE_MAX) trCache.delete(trCache.keys().next().value);
  }
  return r;
}

async function translateUncached(text, lang, set) {
  const same = sameLang(lang, set.targetLang);
  const correct = (set.engine === 'llama' && set.llamaPreset === 'correct') || (set.engine === 'api' && set.apiPreset === 'correct');
  if (set.skipSameLang && same && !correct) return '';
  const fn = { llama: llamaTranslate, api: apiTranslate, deepl: deeplTranslate }[set.engine];
  if (fn) {
    try {
      let r = await fn(text, lang, set);
      // 本機翻譯模型漏掉內容時,不帶前文重翻一次,採用比較完整的那個(v2.2.0);重翻失敗就用原本的
      if (!set.__chat && set.trContext > 0 && fn === llamaTranslate && !correct && trLost(text, r.tr, lang, set)) {
        const again = await fn(text, lang, { ...set, trContext: 0 }).catch(() => null);
        if (again && coreLen(again.tr) > coreLen(r.tr)) r = again;
      }
      if (r.tr && fn !== deeplTranslate && !set.__chat) r.tr = dropPrevEcho(r.tr, set.__ctx);   // 聊天室、輸入 / 選取翻譯沒帶字幕前文,不能拿字幕的譯文來比對
      if (same && set.skipSameLang) r.tr = '';      // 同語言只做校正
      // 簡轉繁 + 台灣用語(需字幕服務的 OpenCC;服務沒開就維持原文字)
      if (set.s2tPost && set.targetLang === 'zh-TW') {
        if (r.tr) r.tr = await toTrad(r.tr, set);
        if (r.fix && (lang === 'zh' || lang === 'yue')) r.fix = await toTrad(r.fix, set);
      }
      const by = set.engine === 'api' ? ({ openai: 'API', claude: 'Claude', gemini: 'Gemini' }[set.apiProvider]) : (set.engine === 'deepl' ? 'DeepL' : set.engine);
      return { ...r, by };
    } catch (e) {
      if (!set.trFallback) throw e;
      return { tr: await googleLocked(text, set, lang), by: 'google',
               warn: `${ENGINE_NAME[set.engine]} 失敗,改用 Google:` + e.message, fbFrom: ENGINE_NAME[set.engine] };
    }
  }
  return { tr: await googleLocked(text, set, lang), by: 'google' };
}

// 設定頁「測試翻譯」
async function testTranslate(m) {
  const set = await lcLoad();
  // 測試時沒有在轉錄,向服務讀取目前字典的術語(服務沒開就不帶術語)
  if (set.dict && state.status !== 'running') {
    const g = await wsCommand(set.serverUrl, { type: 'dict_glossary', name: set.dict }, 2000);
    if (g.ok && g.type === 'glossary') glossary = { terms: g.terms || [], names: g.names || [], games: g.games || [] };
  }
  const lang = m.lang || (set.language !== 'auto' ? set.language : null);
  return translate(m.text, lang, { ...set, ...m.override, translate: true, skipSameLang: false });
}

// 取得 API 可用模型清單(設定頁用)
async function listApiModels(set) {
  if (set.apiProvider === 'claude') {
    const j = await fetchJSON('https://api.anthropic.com/v1/models?limit=100', { headers: {
      'x-api-key': set.apiKeyClaude, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' } });
    return (j.data || []).map(m => m.id);
  }
  if (set.apiProvider === 'gemini') {
    const j = await fetchJSON('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200',
      { headers: { 'x-goog-api-key': set.apiKeyGemini } });
    return (j.models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map(m => m.name.replace(/^models\//, ''));
  }
  const headers = set.apiKeyOpenai ? { Authorization: 'Bearer ' + set.apiKeyOpenai } : {};
  const j = await fetchJSON(lcTrimUrl(set.apiBase) + '/models', { headers });
  return (j.data || j.models || []).map(m => m.id || m.name).filter(Boolean).sort();
}
