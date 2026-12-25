// 直播即時字幕 - 背景程式:聊天室 / 留言 / 貼文翻譯
// 由 background.js 用 importScripts 載入;所有背景檔案共用同一個全域範圍(變數、函式可以直接互相使用)

// ---------- 聊天室 / 留言翻譯 ----------
// 自動模式的訊息排隊翻譯:字幕優先、每秒上限、積太多丟掉舊的;按鈕翻譯插到最前面且不丟
const chatQ = [];
let chatRunning = false, chatLast = 0;
const CHAT_QMAX = 30;

// 依文字判斷語言:假名 → ja、諺文 → ko、只有漢字 → zh、有拉丁字母 → 交給翻譯自動偵測、其他(數字符號)→ none
function chatGuessLang(t) {
  if (/[\u3040-\u30ff\u31f0-\u31ff]/.test(t)) return 'ja';
  if (/[\uac00-\ud7af\u1100-\u11ff]/.test(t)) return 'ko';
  if (/[\u3400-\u9fff\uf900-\ufaff]/.test(t)) return 'zh';
  if (/\p{L}/u.test(t)) return null;
  return 'none';
}

function chatSet(set) {
  const engine = lcEngine(set.chatEngine, set);
  // 聊天室每則是不同人講的:不帶字幕上下文;校正模式改成一般翻譯
  const cs = { ...set, engine, translate: true, __chat: true, llamaContext: 0, skipSameLang: true,
               llamaPreset: set.llamaPreset === 'correct' ? 'generic' : set.llamaPreset,
               apiPreset: set.apiPreset === 'correct' ? 'generic' : set.apiPreset };
  // 聊天室可另外選模型(v1.22.0)
  if (engine === 'llama') Object.assign(cs, pickLlama(set, set.chatLlamaSrc, 'chat'));
  if (engine === 'api' && (set.chatApiModel || '').trim()) {
    const k = lcApiModelKey(set.apiProvider);
    cs[k] = set.chatApiModel.trim();
  }
  return cs;
}

// 聊天室笑聲:整則只有笑聲直接對照;句尾的 ｗ / 草 / 笑 先拆掉,翻譯前面的句子再補「哈哈」
// 草 只有接在句子後面才算笑聲(やばすぎて草),接在助詞後面是真的草(庭の草)
const LAUGH_ONLY_W = /^[wｗＷ]{2,}[!！]*$/u;
const LAUGH_ONLY_KUSA = /^(?:草+|大草原|草生える|草生えた|草不可避)[!！ｗw]*$/u;
const LAUGH_TAIL = /\s*(?:(?<=[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}ー！!？?。…～〜])[wｗＷ]+|(?<=[\p{Script=Hiragana}\p{Script=Katakana}ー！!？?。…～〜])(?<![のをがはにともへやで])草+|(?<=[\p{Script=Hiragana}\p{Script=Katakana}ー！!？?])(?:笑|（笑）|\(笑\)))$/u;

// 貼圖代號:頁面把貼圖換成 [LCE0] 這類代號一起送來(位置和意思才不會跑掉)
// 句尾的貼圖不送翻譯,直接接回最後面;其他的跟句子一起翻(句首的也要,例:[た][ま]ちゃん 拿掉貼圖 ちゃん 會被亂翻),
// 翻完檢查代號:全形 / 空白改回、重複的拿掉、掉了的補在最後
const STK = /\[LCE\d+\]/g;
const STK_LOOSE = /[\[［]\s*[LＬ][CＣ][EＥ]\s*([0-9０-９]+)\s*[\]］]/giu;
async function chatTranslate(text, manual, fresh) {
  if (!/\[LCE\d+\]/.test(text)) return chatTranslateCore(text, manual, fresh);
  const m = /^([\s\S]*?)((?:\s*\[LCE\d+\])*)\s*$/.exec(text);
  const body = m[1].trim(), tail = m[2].replace(/\s+/g, '');
  if (!body.replace(STK, '').trim()) return { skip: true };
  const r = await chatTranslateCore(body, manual, fresh);
  if (!r.tr) return r;
  const want = body.match(STK) || [];
  let tr = r.tr;
  if (want.length) {
    const seen = new Set();
    tr = tr.replace(STK_LOOSE, (all, d) => {
      const t = `[LCE${Number(d.normalize('NFKC'))}]`;
      if (!want.includes(t) || seen.has(t)) return '';
      seen.add(t);
      return t;
    });
    const lost = want.filter(t => !seen.has(t));
    if (lost.length) tr = tr.trimEnd() + lost.join('');
    tr = tr.replace(/ {2,}/g, ' ');
  }
  return { ...r, tr: tr + tail };
}

async function chatTranslateCore(text, manual, fresh) {
  const set = await lcLoad();
  const cs = chatSet(set);
  const tl = set.targetLang.toLowerCase().split('-')[0];
  // 判斷語言、笑聲、短句時不看貼圖代號(代號裡的英文字母會被當成英文)
  const plain = text.replace(STK, ' ').replace(/\s+/g, ' ').trim();
  if (set.targetLang === 'zh-TW') {
    if (LAUGH_ONLY_W.test(plain)) return { tr: '哈哈哈', by: '短句' };
    if (LAUGH_ONLY_KUSA.test(plain)) return { tr: '笑死', by: '短句' };
    const m = LAUGH_TAIL.exec(text);
    const body = m ? text.slice(0, m.index).trim() : '';
    if (body && chatGuessLang(body.replace(STK, ' ')) === 'ja') {
      const r = await chatTranslateCore(body, manual, fresh);
      if (r.tr) return { ...r, tr: r.tr.replace(/[。.]$/u, '') + ' 哈哈' };
      return r;
    }
  }
  let lang = chatGuessLang(plain);
  if (lang === 'none') return { skip: true };
  // 直播常見短句(草、w、おつ…)直接對照
  if (cs.shortPhrases && set.targetLang === 'zh-TW') {
    const hit = lcShortPhrase(plain);
    if (hit) return { tr: hit, by: '短句' };
  }
  const mix = lang && lang === tl && lang !== 'zh' ? lcMixed(plain, lang) : '';
  if (mix) lang = mix === '?' ? null : mix;   // 其他語言夾雜了目標語言的詞:照翻(v1.30.1)
  if (lang && lang === tl) return { skip: true, note: '已是目標語言' };
  // Google 冷卻中:自動模式不送(改放「譯」按鈕),手動才回報剩餘秒數
  if (cs.engine === 'google' && gtCooling()) {
    if (!manual) return { dropped: true };
    return { err: `Google 暫時限制請求,約 ${gtCooling()} 秒後恢復` };
  }
  if (cs.engine === 'llama') {
    if (manual) { const r = await readyLlama(set, cs); if (!r.ok && !set.llamaFallback) return { err: r.error }; }
    else wakeLlama(set, cs);
  }
  // 同一引擎時讓字幕先翻(最多等 3 秒,避免字幕一直有暫定翻譯時聊天室完全停住)
  if (cs.engine === (set.translate ? set.engine : '') && state.status === 'running') {
    for (let i = 0; i < 30 && capBusy > 0; i++) await new Promise(r => setTimeout(r, 100));
  }
  if (fresh) trCache.delete(cacheKey(text, lang, cs));   // 重新翻譯:不用快取
  let r;
  try { r = await translate(text, lang, cs); }
  catch (e) { return { err: `${ENGINE_NAME[cs.engine] || cs.engine}:${e.message}` }; }
  if (!r || !r.tr) return { skip: true };
  if (r.tr.replace(STK_LOOSE, '').replace(/\s/g, '').toLowerCase() === plain.replace(/\s/g, '').toLowerCase()) return { skip: true, note: '已是目標語言' };
  return { tr: r.tr, by: r.by, warn: r.warn || '', fb: !!r.warn, fbFrom: r.fbFrom || '' };
}

// 留言、貼文超過 500 字時分段翻再接起來(v1.30.0,以前只翻前 500 字)
async function longTr(text, manual, fresh) {
  if (text.length <= 500) return chatEnqueue(text, manual, fresh);
  let tr = '', last = null, some = false;
  for (const [c, sep] of qtChunks(text, 500)) {
    const r = c.trim() ? await chatEnqueue(c.trim(), manual, fresh) : { skip: true };
    if (r.err) return r;
    if (r.tr) { some = true; if (!last || r.fb) last = r; }
    tr += (r.tr || c) + sep;
  }
  return some ? { ...last, tr: tr.trim() } : { skip: true };
}

function chatEnqueue(text, manual, fresh, prio) {
  return new Promise(resolve => {
    const it = { text, manual, fresh, prio, resolve };
    if (manual) chatQ.unshift(it);
    else if (prio) {
      // 超級留言等:排在手動與其他優先項目之後、一般訊息之前,不會被丟掉(仍照每秒則數)
      const i = chatQ.findIndex(x => !x.manual && !x.prio);
      i < 0 ? chatQ.push(it) : chatQ.splice(i, 0, it);
    } else {
      chatQ.push(it);
      // 只丟自動模式的舊訊息
      while (chatQ.filter(x => !x.manual && !x.prio).length > CHAT_QMAX) {
        const i = chatQ.findIndex(x => !x.manual && !x.prio);
        chatQ.splice(i, 1)[0].resolve({ dropped: true });
      }
    }
    chatRun();
  });
}

async function chatRun() {
  if (chatRunning) return;
  chatRunning = true;
  try {
    while (chatQ.length) {
      keepAlive();   // 排隊很久(等本機模型載入等)時,避免背景服務被 Chrome 判定閒置而暫停
      const it = chatQ.shift();
      if (!it.manual) {
        const set = await lcLoad();
        let gap = 1000 / Math.max(0.2, Number(set.chatRate) || 2);
        if (chatSet(set).engine === 'google') gap = Math.max(gap, 1500);   // 用 Google 時每 1.5 秒最多 1 則,避免被封鎖
        const wait = chatLast + gap - Date.now();
        if (wait > 0) await new Promise(r => setTimeout(r, wait));
        chatLast = Date.now();
      }
      try { it.resolve(await chatTranslate(it.text, it.manual, it.fresh)); }
      catch (e) { it.resolve({ err: e.message }); }
    }
  } finally { chatRunning = false; }
}

// 網頁要求翻譯一則:kind = chat 聊天室 / 其他(留言、貼文的「譯」按鈕)
function chatTr(m, sender) {
  const text = String(m.text || '').trim().slice(0, m.kind === 'chat' ? 500 : QT_MAX);
  if (!text) return { skip: true };
  // 聊天室類只翻已開啟的分頁(留言區按鈕不受分頁開關限制)
  if (m.kind === 'chat') return chatTabs().then(s => s.has(sender.tab?.id) ? chatEnqueue(text, !!m.manual, !!m.fresh, !!m.prio) : { skip: true });
  return longTr(text, !!m.manual, !!m.fresh).catch(e => ({ err: e.message }));
}

// ---------- 聊天室翻譯的分頁開關 ----------
// 每個分頁各自開關、預設關閉;存在 session(重新整理後保留,關閉瀏覽器清空);分頁關閉時移除
async function chatTabs() { return new Set((await chrome.storage.session.get('chatTabs')).chatTabs || []); }
async function chatTabSet(tabId, on) {
  const s = await chatTabs();
  if (on) s.add(tabId); else s.delete(tabId);
  await chrome.storage.session.set({ chatTabs: [...s] });
  // 送到分頁的所有框架(YouTube 聊天室在 iframe 裡)
  chrome.tabs.sendMessage(tabId, { type: 'chatTabState', on }).catch(() => {});
  return { ok: true, on };
}
chrome.tabs.onRemoved.addListener(async id => {
  const s = await chatTabs();
  if (s.delete(id)) chrome.storage.session.set({ chatTabs: [...s] });
});
