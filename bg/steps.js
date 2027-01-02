// 直播即時字幕 - 背景程式:辨識結果的處理:預覽翻譯、斷句、校正、聽音重新辨識;名詞搜尋 AI
// 由 background.js 用 importScripts 載入;所有背景檔案共用同一個全域範圍(變數、函式可以直接互相使用)

// ---------- 名詞搜尋 AI(v1.27.0):設定頁「遊戲名詞 → 搜尋名詞」用 ----------
// v1.20〜1.26 的「整理」(直播字幕摘要)已拿掉:直播字幕聽錯、幻聽較多,摘要改用 FWhisperGUI 處理錄影檔;
// 原本整理用的 AI 設定(termAi、termFile、termSeparate、termApiModel、termBoost…)保留,改給名詞搜尋用
function termAiSet(set) {
  if (set.termAi === 'api') {
    // 雲端:可以另外選模型(空白 = 跟翻譯的雲端 API 模型相同)
    const m = (set.termApiModel || '').trim();
    if (!m) return set;
    const k = lcApiModelKey(set.apiProvider);
    return { ...set, [k]: m };
  }
  if (set.llamaSumUrl) return { ...set, llamaUrl: set.llamaSumUrl, llamaModel: set.llamaSumModel, slot: set.llamaSumSlot, __termAi: true };
  return stepSet(set, 'llama', set.termModel, set.termUrl);
}
// 名詞搜尋用的 llama-server 啟動設定(另外選的模型不載入聲音模組)
function termAiBase(set) {
  if (set.llamaSumUrl) return { ...set, llamaUrl: set.llamaSumUrl, llamaModelFile: set.termFile, llamaModel: set.llamaSumModel, slot: set.llamaSumSlot, __termAi: true };
  const s = termAiSet(set);
  return s.llamaStepUrl && slotOf(s) === 2 ? stepLlama(set) : set;
}
const PURE_FILE = /plamo|hy-?mt|sakura/i;
async function termAiInfo() {
  const set = await lcLoad();
  const ai = set.termAi === 'api' ? 'api' : 'llama', s = termAiSet(set);
  const own = ai === 'llama' && lcLlamaOwn(set);
  const busy = state.status === 'running' || state.status === 'connecting';
  const file = own ? (set.llamaSumUrl ? set.termFile : s.llamaStepUrl && slotOf(s) === 2 ? set.llamaStepFile : set.llamaModelFile) : '';
  // 另外選的模型要暫時換掉斷句 / 校正用的 llama-server:字幕進行中而且正在用它時不能換
  const swapBlocked = !!(set.llamaSumUrl && set.llamaSumSlot === 2 && busy && stepWanted(set));
  const pure = (!set.llamaSumUrl && pureStep(set, ai, s)) || (own && PURE_FILE.test(file));
  // 加大 context:字幕停止中,或用的是另外啟動的 llama-server(不影響字幕)
  const boost = own && set.termBoost && (!busy || set.llamaSumSlot === 3) ? Math.max(4096, Number(set.termBoostCtx) || 32768) : 0;
  const ctx = ai === 'llama' && own ? (boost || Number(set.llamaCtx) || 4096) : 0;
  const model = ai === 'api' ? s[lcApiModelKey(set.apiProvider)]
    : own ? file : s.llamaModel || '';
  const label = ai === 'api' ? `雲端 API(${model})`
    : own ? `本機 AI(${file}${ctx ? ',context ' + ctx : ''}${set.llamaSumUrl ? (set.llamaSumSlot === 3 ? ',另外啟動在連接埠 ' + llamaPort({ llamaUrl: set.llamaSumUrl })
      : ',暫時換掉連接埠 ' + llamaPort({ llamaUrl: set.llamaSumUrl }) + ' 的模型') : ''})`
    : `本機 AI(${s.llamaUrl}${s.llamaModel ? ',' + s.llamaModel : ''})`;
  return { ok: true, ai, own, busy, pure, boost, ctx, label, swapBlocked, model, targetLang: set.targetLang, language: set.language };
}
async function termAiPrepare() {
  const set = await lcLoad();
  const info = await termAiInfo();
  if (info.pure) return { ok: false, error: '名詞搜尋要用通用模型(Qwen、Gemma 等);目前選到的是純翻譯模型,請到設定頁「名詞搜尋 AI」換模型' };
  if (info.swapBlocked) return { ok: false, error: '字幕進行中,斷句 / 校正正在用連接埠 ' + (llamaPort(set) + 1) + ' 的模型,不能換成名詞搜尋用的模型;'
    + '請停止字幕後再搜尋,或在設定頁「名詞搜尋 AI」勾選「另外啟動一個 llama-server」' };
  if (info.ai !== 'llama' || !info.own || !set.llamaAutoStart) return { ok: true, info };
  const base = termAiBase(set);
  const r = await ensureLlama(info.boost ? { ...base, llamaCtx: info.boost } : base);
  if (state.status === 'idle' || state.status === 'error') scheduleLlamaIdle();   // 搜尋完一段時間沒用就關閉
  return r.ok ? { ok: true, info } : r;
}
async function termAiCall(p) {
  const set = await lcLoad();
  const ai = set.termAi === 'api' ? 'api' : 'llama';
  const out = await aiCall({ timeout: 300, ...p }, termAiSet(set), ai);
  return { ok: true, text: out };
}

// ---------- 暫定文字預覽翻譯 ----------
// 已確定(連續兩次辨識一致)的開頭變長後,等 250ms 沒再變就先翻譯;正式字幕出來時由正式翻譯取代
const pv = { timer: null, last: '', seq: 0, doneId: 0 };

async function previewEngine(set) {
  const mode = set.previewTranslate;
  if (!set.translate || mode === 'off') return null;
  if (mode === 'google' || set.engine === 'api' || set.engine === 'deepl' || set.engine === 'google') return { ...set, engine: 'google' };
  // 本機模型:校正模式輸出 JSON,預覽只要翻譯,改用一般翻譯格式
  return { ...set, llamaPreset: set.llamaPreset === 'correct' ? 'generic' : set.llamaPreset, trFallback: false };
}

function schedulePreview(m) {
  const stable = (m.stable || '').trim();
  clearTimeout(pv.timer);
  if (!stable || [...stable].length < 4 || stable === pv.last || m.id <= pv.doneId) return;
  pv.timer = setTimeout(async () => {
    const set = await previewEngine(await lcLoad());
    if (!set) return;
    const lang = set.language !== 'auto' ? set.language : null;
    if (set.skipSameLang && sameLang(lang, set.targetLang)) return;
    pv.last = stable;
    const tok = ++pv.seq;
    try {
      const r = set.engine === 'google' ? { tr: await googleLocked(stable, set, lang) }
        : await llamaTranslate(stable, lang, set);
      let tr = r.tr || '';
      if (tr && set.engine !== 'google' && set.s2tPost && set.targetLang === 'zh-TW') tr = await toTrad(tr, set);
      if (tok === pv.seq && m.id > pv.doneId && tr) broadcast({ type: 'partial-tr', id: m.id, text: tr });
    } catch {}
  }, 250);
}

async function onFinal(m) {
  await ready;
  clearTimeout(pv.timer); pv.seq++; pv.last = ''; pv.doneId = Math.max(pv.doneId, m.id);
  const tabId = state.tabId;
  if (tabId == null) return;
  const set = await lcLoad();
  const entry = { id: m.id, t: Date.now(), start: m.start, end: m.end, text: m.text, lang: m.lang, tr: null, sep: !!m.sep };
  if (m.music) entry.music = true;   // 唱歌 / 背景音樂段落:歌詞不做前後文修正(v2.5.0)
  await histUpdate(tabId, h => h.push(entry));
  // 停止字幕後才送到的最後一句:只記進紀錄(側邊面板),不送到網頁,避免懸浮框在沒開字幕時又跳出來
  const live = state.status === 'running' || state.status === 'connecting';
  const send = live ? broadcast : (msg => chrome.runtime.sendMessage(msg).catch(() => {}));
  send({ type: 'entry', entry });
  const frag = { id: m.id, text: m.text, lang: m.lang, start: m.start, end: m.end, clip: m.clip, music: !!m.music, sep: !!m.sep, whole: !!m.whole };
  // 斷句(v1.18.0):先顯示原文,等一下看下一段是不是同一句,合併後再校正、翻譯
  if (set.segMode === 'rule' || set.segMode === 'ai') return segPush(frag, tabId, set, send);
  segChain = segChain.then(() => runGroup(tabId, [frag], set, send)).catch(() => {});
}

// ---------- 斷句與校正(v1.18.0) ----------
// 流程:辨識結果 →(斷句:合併被停頓切開的片段)→(校正:AI 修正聽錯的字)→ 翻譯
// 每一步可以各自選本機 AI / 雲端 API 與模型;選到同一個通用模型時自動合併成一次呼叫
let segChain = Promise.resolve();   // 依順序處理,字幕不會前後顛倒
const segQ = { frags: [], timer: null, tabId: null, send: null };

const isKana = t => /[぀-ヿ]/.test(t);
const noSpaceLang = (lang, t) => ['ja', 'zh', 'yue'].includes(lang) || /[぀-ヿ㐀-鿿]/.test(t);
function joinText(parts, lang) {
  return parts.reduce((a, b) => !a ? b : (noSpaceLang(lang, a + b) ? a + b : a + ' ' + b), '');
}

// 規則斷句:片段結尾看起來句子還沒講完(助詞、て形、連接詞、逗號)→ 等下一段
function sentenceDone(text, lang) {
  const t = text.trim().replace(/[\s」』）)"'”]+$/u, '');
  if (!t) return true;
  if (/[。．.！!？?…♪～〜]$/u.test(t)) return true;
  if (lang === 'ja' || isKana(t))
    return !/(は|が|を|に|で|と|も|へ|の|て|って|けど|けれど|から|ので|のに|し|たり|ながら|という|とか|みたいな|、|，|,)$/u.test(t);
  if (lang === 'zh' || lang === 'yue' || /[㐀-鿿]$/.test(t))
    return !/([，、,]|的|和|跟|但|但是|是|在|就|因為|所以|然後|如果)$/u.test(t);
  if (lang === 'ko') return !/[,，]$|(고|서|는데|지만|면)$/u.test(t);
  return !/([,，;:]|\b(and|but|or|so|because|the|a|an|to|of|in|on|with|that|if|when|for))$/iu.test(t);
}

function segPush(frag, tabId, set, send) {
  if (segQ.tabId !== tabId) { segFlush(); segQ.tabId = tabId; }
  segQ.send = send;
  segQ.frags.push(frag);
  clearTimeout(segQ.timer);
  const all = joinText(segQ.frags.map(f => f.text), frag.lang);
  // 句子講完了、或累積太長(連續講個不停),馬上處理;否則等下一段最多 segWait 秒
  // whole:精準優先時字幕服務已經等過、整句辨識好了,不用再等(v2.4.0)
  if (frag.whole || sentenceDone(frag.text, frag.lang) || segQ.frags.length >= 4 || [...all].length >= 120) return segFlush();
  segQ.timer = setTimeout(segFlush, Math.max(0.3, Number(set.segWait) || 1.5) * 1000);
}

function segFlush() {
  clearTimeout(segQ.timer);
  const frags = segQ.frags.splice(0);
  if (!frags.length) return;
  const tabId = segQ.tabId, send = segQ.send;
  segChain = segChain.then(async () => runGroup(tabId, frags, await lcLoad(), send)).catch(() => {});
}

// 某一步要用的連線:本機 AI 可另填位址,模型空白 = 跟翻譯設定相同
function stepSet(set, ai, model, url) {
  if (ai === 'llama') return { ...set, __step: true, llamaUrl0: set.llamaUrl, llamaUrl: (url || '').trim() || set.llamaStepUrl || set.llamaUrl,
                                llamaModel: (model || '').trim() || set.llamaStepModel || set.llamaModel };
  const k = lcApiModelKey(set.apiProvider);
  return { ...set, [k]: (model || '').trim() || set[k] };
}
const stepKey = (s, ai) => ai === 'llama' ? lcAiKey(ai, s.llamaUrl, s.llamaModel) : lcAiKey(ai, s.apiProvider, s[lcApiModelKey(s.apiProvider)] || '');
const isGeneral = preset => preset === 'generic' || preset === 'correct';
function aiCall(p, s, ai) {
  if (ai === 'llama') return llamaCall(p, s);
  return (s.apiProvider === 'claude' ? claudeCall : s.apiProvider === 'gemini' ? geminiCall : openaiCall)(p, s);
}
// 翻譯能不能跟這一步合併:翻譯引擎跟這一步是同一個 AI、同一個模型,而且翻譯用的是通用模型(純翻譯模型做不到)
function trMergeable(set, ai, s) {
  if (!set.translate || set.engine !== ai) return false;
  const preset = ai === 'api' ? set.apiPreset : set.llamaPreset;
  return isGeneral(preset) && stepKey(s, ai) === stepKey(set, ai);
}

function knownNames(set) {
  return set.useGlossary ? [...new Set([...glossary.names, ...activeTerms().map(t => t.src)])].slice(0, 80) : [];
}
function prevLines(set) {
  const n = Math.max(0, set.trContext | 0);
  return n ? ctxLines.slice(-n) : [];
}
// 校正結果改太多(超過一半)就不採用,避免 AI 自己改寫內容
function fixOk(orig, fix) {
  if (!fix) return false;
  const a = [...orig.replace(/\s/g, '')], b = [...fix.replace(/\s/g, '')];
  if (!a.length || Math.abs(a.length - b.length) > Math.max(4, a.length * 0.5)) return false;
  const setA = new Set(a);
  return b.filter(c => setA.has(c)).length >= b.length * 0.5;
}
function parseJSON(out) {
  try { return JSON.parse(out); } catch {}
  const m = out.match(/\{[\s\S]*\}/);
  if (m) try { return JSON.parse(m[0]); } catch {}
  return null;
}

// AI 斷句:把依停頓切出的片段重新組成完整句子(可同時校正、翻譯)
async function aiSegment(frags, set, withFix, withTr) {
  const s = stepSet(set, set.segAi, set.segModel, set.segUrl);
  const tl = set.targetLang;
  const tlName = HY_LANG[tl] === '繁体中文' ? '台灣繁體中文' : (EN_LANG[tl] || tl);
  let sys = '你是直播即時字幕的斷句助手。輸入是語音辨識依停頓切出的片段(依時間順序),一句話可能被切成好幾段,也可能好幾句擠在同一段。\n'
    + '請重新組成完整、自然的句子:合併被切斷的句子,把擠在一起的不同句子分開,視需要補上句尾標點。\n';
  sys += withFix ? '同時只修正明顯的語音辨識錯字(同音字、人名、專有名詞寫錯),沒把握就保持原樣;不要潤飾、不要增刪內容。\n'
    + '句子讀起來不合理、很可能聽錯但不知道怎麼改時,該句的 unsure 設為 true。\n'
                 : '不可以改寫、增刪任何內容,只能調整斷句與標點。\n';
  const uq = withFix ? ',"unsure":false' : '';
  if (withTr) sys += `每一句再翻譯成自然口語的${tlName}。` + (set.trPrompt ? '翻譯風格補充:' + set.trPrompt : '') + '\n'
    + `只輸出 JSON:{"sentences":[{"src":"原文句子","tr":"譯文"${uq}}]}`;
  else sys += withFix ? `只輸出 JSON:{"sentences":[{"src":"句子1"${uq}}]}` : '只輸出 JSON:{"sentences":["句子1","句子2"]}';
  const names = knownNames(set), lang = frags[0].lang;
  const terms = withTr ? hitTerms(frags.map(f => f.text).join(''), set, lang) : [];
  let u = '';
  if (names.length) u += '【已知專有名詞】' + names.join('、') + '\n';
  if (terms.length) u += '【譯名對照】' + terms.map(t => `${t.src}=${t.dst}`).join('、') + '\n';
  const prev = prevLines(set);
  if (prev.length) u += '【前文】\n' + prev.map(p => p.src).join('\n') + '\n';
  u += '【片段】\n' + frags.map((f, i) => `${i + 1}. ${f.text}`).join('\n');
  const props = { src: { type: 'string' } };
  if (withTr) props.tr = { type: 'string' };
  if (withFix) props.unsure = { type: 'boolean' };
  const item = withTr || withFix ? { type: 'object', properties: props, required: Object.keys(props) } : { type: 'string' };
  const p = { messages: [{ role: 'system', content: sys }, { role: 'user', content: u }], params: { temperature: 0.2 }, json: true,
              schema: { type: 'object', properties: { sentences: { type: 'array', items: item } }, required: ['sentences'] } };
  const o = parseJSON(await aiCall(p, s, set.segAi));
  const arr = o && Array.isArray(o.sentences) ? o.sentences : null;
  if (!arr || !arr.length) throw new Error('AI 斷句回傳格式錯誤');
  const out = arr.map(x => typeof x === 'string' ? { src: x.trim(), tr: '' }
    : { src: String(x.src || '').trim(), tr: String(x.tr || '').trim(), unsure: x.unsure === true })
    .filter(x => x.src);
  // 檢查內容沒有被改寫:合併後的文字跟原片段差太多就不採用
  const orig = joinText(frags.map(f => f.text), lang), got = joinText(out.map(x => x.src), lang);
  const strip = t => t.replace(/[\s、。，,.！!？?…「」『』"'()（）]/gu, '');
  if (withFix ? !fixOk(orig, got) : strip(orig) !== strip(got) && !fixOk(orig, got)) throw new Error('AI 斷句改動了內容');
  return out;
}

// AI 校正(單獨一步)
async function aiFix(text, lang, set) {
  const s = stepSet(set, set.fixAi, set.fixModel, set.fixUrl);
  const sys = '你是直播即時字幕的校對員。輸入是語音辨識的結果,可能有同音字、錯誤漢字、人名寫錯等錯誤。\n'
    + '只修正明顯的辨識錯誤(依上下文與已知專有名詞判斷),保持原語言與原意,不要潤飾、不要增刪內容、不要翻譯;沒把握就保持原樣。\n'
    + '句子讀起來不合理、很可能聽錯但不知道怎麼改時,unsure 設為 true。\n'
    + '只輸出 JSON:{"fix":"修正後的句子","unsure":false}';
  const names = knownNames(set), prev = prevLines(set);
  let u = '';
  if (names.length) u += '【已知專有名詞】' + names.join('、') + '\n';
  if (prev.length) u += '【前文】\n' + prev.map(p => p.src).join('\n') + '\n';
  u += '【辨識結果】' + text;
  const p = { messages: [{ role: 'system', content: sys }, { role: 'user', content: u }], params: { temperature: 0.1 }, json: true,
              schema: { type: 'object', properties: { fix: { type: 'string' }, unsure: { type: 'boolean' } }, required: ['fix', 'unsure'] } };
  const o = parseJSON(await aiCall(p, s, set.fixAi));
  const fix = o && typeof o.fix === 'string' ? o.fix.trim() : '';
  const ok = fix && fix !== text && fixOk(text, fix);
  // AI 想大改(超過一半)也當成「可能聽錯」,交給聽音重新辨識判斷
  return { fix: ok ? fix : '', unsure: !!(o && o.unsure === true) || !!(fix && fix !== text && !ok) };
}

// ---------- 聽音重新辨識(v1.19.0) ----------
// 規則:唱歌 / 背景音樂段落、字數跟聲音長度不成比例、同一段重複很多次
function suspectReasons(text, frags, lang) {
  const why = [];
  if (frags.some(f => f.music)) why.push('唱歌 / 背景音樂段落');
  const sec = frags.reduce((a, f) => a + Math.max(0, (f.end ?? 0) - (f.start ?? 0)), 0);
  const core = text.replace(/[\s\p{P}\p{S}]/gu, '');
  const n = [...core].length, cjk = noSpaceLang(lang, text);
  const rate = sec > 0 ? n / sec : 0;
  if (sec >= 3 && rate < (cjk ? 1.2 : 3)) why.push('字數比聲音長度少很多');
  if (sec >= 1 && rate > (cjk ? 14 : 25)) why.push('字數比聲音長度多很多');
  const rep = core.match(/(.{2,8}?)\1{3,}/u);
  if (rep && !/^[はハあアぁァwｗ草ーっッ～〜!！ふフへヘ]+$/u.test(rep[1])) why.push('同一段重複很多次');
  return why;
}

// 把這段聲音交給會聽聲音的 AI(本機 llama-server + 聲音模組,或 Gemini)重新辨識
async function recheckAudio(frags, text, lang, set) {
  const keys = frags.map(f => f.clip).filter(Boolean);
  const c = await wsCommand(set.serverUrl, { type: 'clip', keys }, 4000);
  if (!c.ok || !c.wav) throw new Error(c.error || '取不到這句的聲音');
  const LN = { ja: '日文', en: '英文', zh: '中文', yue: '粵語', ko: '韓文' }[lang] || '';
  const sys = `你會聽到直播中的一段${LN}語音(可能有背景音樂、多人說話)。請逐字寫下實際聽到的內容,保持原語言,`
    + '不要翻譯、不要摘要、不要加說明。下面附的語音辨識結果可能有錯,只能當參考;聽不清楚的地方照辨識結果寫。\n'
    + '只輸出 JSON:{"text":"聽到的內容"}';
  const names = knownNames(set);
  let u = '';
  if (names.length) u += '【已知專有名詞】' + names.join('、') + '\n';
  u += '【語音辨識結果(可能有錯)】' + text;
  const p = { messages: [{ role: 'system', content: sys },
                         { role: 'user', content: [{ type: 'input_audio', input_audio: { data: c.wav, format: 'wav' } }, { type: 'text', text: u }] }],
              params: { temperature: 0 }, json: true, timeout: 10,   // 放棄時請求也一起中止,不要讓模型白跑
              schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } };
  const call = set.recheckMode === 'gemini'
    ? geminiCall(p, { ...set, apiModelGemini: (set.recheckGeminiModel || '').trim() || set.apiModelGemini })
    : llamaCall(p, stepSet(set, 'llama', set.recheckModel, set.recheckUrl));
  const out = await Promise.race([call, new Promise((_, rej) => setTimeout(() => rej(new Error('逾時(10 秒)')), 10000))]);
  const o = parseJSON(out);
  const t = o && typeof o.text === 'string' ? o.text.trim() : '';
  if (t && [...t].length > [...text].length * 2.5 + 10) throw new Error('AI 回傳的內容比原本長太多,不採用');
  return t;
}

// 一組片段(斷句後的一句或幾句):合併顯示 → 校正 → 翻譯 → 更新字幕與紀錄
// 純翻譯模型(PLaMo 3 Translate、HY-MT、Sakura)做不到斷句、校正:這一步跟翻譯是同一個模型時不送出,
// 改用規則斷句 / 不校正(送出去只會把指示文字翻譯成一長串,拖慢字幕)
const PURE_PRESETS = ['plamo', 'hymt', 'sakura'];
function pureStep(set, ai, s) {
  if (ai === 'llama') return (PURE_PRESETS.includes(set.llamaPreset) && stepKey(s, 'llama') === stepKey(set, 'llama')) || (!!set.llamaPlan && PURE_FILE.test(s.llamaModel || ''));
  return PURE_PRESETS.includes(set.apiPreset) && stepKey(s, 'api') === stepKey(set, 'api');
}
let pureNoticeAt = 0;
function pureNotice() {
  if (Date.now() - pureNoticeAt < 600000) return;   // 10 分鐘提示一次
  pureNoticeAt = Date.now();
  broadcast({ type: 'notice', text: '斷句 / 校正選到純翻譯模型,已改用規則斷句、不校正;請在設定頁替斷句 / 校正選通用模型' });
}

let procBusy = 0;   // 斷句 / 校正 / 翻譯處理中的句數;修正歷史紀錄要等它們做完(v2.5.0)
async function runGroup(tabId, ...a) {
  procBusy++;
  try { await processGroup(tabId, ...a); } finally { procBusy--; rvKick(tabId).catch(() => {}); }
}

async function processGroup(tabId, frags, set, send) {
  const id = frags[0].id, lang = frags[0].lang;
  const raw = joinText(frags.map(f => f.text), lang);
  if (frags.length > 1) {
    const drop = frags.slice(1).map(f => f.id), end = frags[frags.length - 1].end, sep = frags.some(f => f.sep);
    await histUpdate(tabId, h => {
      const x = h.find(e => e.id === id);
      if (x) { x.text = raw; x.end = end; x.sep = sep; }
      for (let i = h.length - 1; i >= 0; i--) if (drop.includes(h[i].id)) h.splice(i, 1);
    });
    send({ type: 'entry-merge', id, drop, text: raw, end, sep });
  }
  let fixOn = set.fixMode === 'ai';
  const fixS = fixOn ? stepSet(set, set.fixAi, set.fixModel, set.fixUrl) : null;
  const warns = [];
  if (fixOn && pureStep(set, set.fixAi, fixS)) { fixOn = false; warns.push('校正用的是純翻譯模型,未校正'); pureNotice(); }
  let parts = null, by = '';
  // AI 斷句(可能順便校正、翻譯):只有一段而且不長時不用重組,省一次呼叫
  const segS = set.segMode === 'ai' ? stepSet(set, set.segAi, set.segModel, set.segUrl) : null;
  const segPure = !!segS && pureStep(set, set.segAi, segS);
  if (segPure && (frags.length > 1 || [...raw].length > 40)) { warns.push('斷句用的是純翻譯模型,改用規則斷句'); pureNotice(); }
  if (set.segMode === 'ai' && !segPure && (frags.length > 1 || [...raw].length > 40)) {
    const withFix = fixOn && stepKey(fixS, set.fixAi) === stepKey(segS, set.segAi);
    const withTr = !!set.translate && trMergeable(set, set.segAi, segS) && (!fixOn || withFix)
      && !(set.skipSameLang && sameLang(lang, set.targetLang));
    try {
      parts = (await aiSegment(frags, set, withFix, withTr)).map(x => ({ ...x, fixed: withFix, translated: withTr }));
      by = withTr ? 'AI 斷句+翻譯' : '';
    } catch (e) { warns.push('AI 斷句失敗,依規則斷句:' + e.message); }
  }
  if (!parts) parts = [{ src: raw, tr: '', fixed: false, translated: false }];
  // 校正(每一句;跟翻譯是同一個通用模型時,留到翻譯時用「校正+翻譯」一次完成)
  const mergeFix = fixOn && trMergeable(set, set.fixAi, fixS);
  for (const pt of parts) {
    pt.fix = '';
    if (pt.translated || !fixOn || pt.fixed || mergeFix) continue;
    try { const r = await aiFix(pt.src, lang, set); pt.fix = r.fix; if (r.unsure) pt.unsure = true; }
    catch (e) { warns.push('AI 校正失敗:' + e.message); }
  }
  // 聽音重新辨識(v1.19.0):校正模型覺得可能聽錯,或符合規則時,把這段聲音交給會聽聲音的 AI 重新辨識
  let note = '';
  if (set.recheckMode && set.recheckMode !== 'off' && frags.some(f => f.clip)) {
    const cur = joinText(parts.map(p => p.fix || p.src), lang);
    const why = suspectReasons(cur, frags, lang);
    if (parts.some(p => p.unsure)) why.unshift('AI 判斷可能聽錯');
    if (why.length) {
      try {
        const t = await recheckAudio(frags, cur, lang, set);
        if (t && t !== cur) {
          parts = [{ src: t, tr: '', fixed: true, translated: false, fix: '' }];   // 改了就整組重新翻譯
          note = `聽音重新辨識(${why[0]}),原本:${cur}`;
        } else note = `聽音重新辨識(${why[0]}):結果相同`;
      } catch (e) { warns.push('聽音重新辨識失敗:' + e.message); }
    }
  }
  // 翻譯(每一句)
  const srcs = [], trs = [];
  let anyErr = '';
  for (const pt of parts) {
    let src = pt.src, tr = pt.tr, fix = pt.fix || '';
    if (!pt.translated) {
      let res = null;
      try {
        if (mergeFix && !pt.fixed) {
          // 校正與翻譯是同一個通用模型:用「校正+翻譯」一次完成
          res = await translate(src, lang, set.fixAi === 'api' ? { ...set, apiPreset: 'correct' } : { ...set, llamaPreset: 'correct' });
          if (res && res.fix && !fixOk(src, res.fix)) res.fix = '';
        } else {
          res = await translate(fix || src, lang, set);
        }
      } catch (e) { anyErr = e.message; }
      if (res && res.fix) fix = res.fix;
      tr = res ? res.tr || '' : '';
      if (res && res.warn) warns.push(res.warn);
      if (res && res.by && !by) by = res.by;
    } else if (set.s2tPost && set.targetLang === 'zh-TW' && tr) tr = await toTrad(tr, set);
    srcs.push(fix || src);
    trs.push(tr);
    if (tr || fix) { ctxLines.push({ src: fix || src, tr }); if (ctxLines.length > 20) ctxLines.shift(); }
  }
  const finalSrc = joinText(srcs, lang);
  const fix = finalSrc !== raw ? finalSrc : '';
  const tr = joinText(trs.filter(Boolean), set.targetLang.startsWith('zh') || set.targetLang === 'ja' ? 'ja' : 'en');
  const err = anyErr || warns.join(';');
  await histUpdate(tabId, h => { const x = h.find(e => e.id === id); if (x) { x.tr = tr; x.fix = fix; x.err = err; x.note = note; } });
  send({ type: 'entry-update', id, tr, fix, err, note });
}
