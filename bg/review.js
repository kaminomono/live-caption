// 直播即時字幕 - 背景程式:歷史紀錄用更多前後文修正(v2.5.0)
// 由 background.js 用 importScripts 載入;所有背景檔案共用同一個全域範圍(變數、函式可以直接互相使用)

// 即時校正只看得到前面幾句,後面還沒講到;這裡等後面也講了,再拿標題、頻道、前 10 句、後 5 句一起看,找出聽錯的詞。
// 改了就重新翻譯那一句,側邊面板與存檔一起更新(畫面上的字幕不動)。
//   設定 histFix:auto 校正用本機 AI 時直播中修正、用雲端 API 時不修正(避免多花費用)/ live 直播中 / end 停止字幕後一次修完 / off
// 實測 4B 等級的模型常把聽得懂的句子改寫掉,所以不讓它直接決定:
//   先問兩種問法找出可能聽錯的詞,再另外問兩個詞的讀音,由程式比對;發音不相近、只是換寫法、增刪字的都不採用
const RV_PREV = 10, RV_NEXT = 5;
const RV_WAIT = 45000;            // 後面一直沒有新句子時,等這麼久就不再等後文
const rv = { busy: false, abort: false, final: false, tabId: null, done: 0, total: 0, fixed: 0, fails: 0, retryAt: 0, hand: false, big: null, drop: null };

function rvMode(set) {
  if (set.fixMode !== 'ai') return 'off';
  const s = stepSet(set, set.fixAi, set.fixModel, set.fixUrl);
  if (pureStep(set, set.fixAi, s)) return 'off';
  const m = set.histFix || 'auto';
  return m !== 'auto' ? m : set.fixAi === 'llama' ? 'live' : 'off';
}

// ---------- 發音比對 ----------
const RV_V = {}, RV_C = {};
for (const r of ['aあかさたなはまやらわがざだばぱゃぁゎ', 'iいきしちにひみりぎじぢびぴぃ', 'uうくすつぬふむゆるぐずづぶぷゅぅゔ', 'eえけせてねへめれげぜでべぺぇ', 'oおこそとのほもよろをごぞどぼぽょぉ'])
  for (const c of r.slice(1)) RV_V[c] = r[0];
// 清音、濁音、半濁音算同一類(聽錯最常發生在這裡)
for (const r of ['kかきくけこがぎぐげご', 'sさしすせそざじずぜぞぢづ', 'tたちつてとだでど', 'nなにぬねの', 'hはひふへほばびぶべぼぱぴぷぺぽゔ', 'mまみむめも', 'yやゆよゃゅょ', 'rらりるれろ', 'wわゎ'])
  for (const c of r.slice(1)) RV_C[c] = r[0];
const rvFold = t => String(t || '').normalize('NFKC').toLowerCase().replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 96));
const rvLatin = t => t.replace(/sh/g, 's').replace(/ch/g, 't').replace(/ts/g, 't').replace(/[fvbp]/g, 'h').replace(/[jz]/g, 's').replace(/g/g, 'k').replace(/d/g, 't').replace(/l/g, 'r');
// 讀音 → 方便比較的發音代碼;長音、促音省略,漢字(不知道讀音)略過
function rvPhon(t) {
  return [...rvLatin(rvFold(t))].map(c => c === 'ん' ? 'n' : RV_V[c] ? (RV_C[c] || '') + RV_V[c] : /[a-z0-9]/.test(c) ? c : /\p{Script=Hangul}/u.test(c) ? c.normalize('NFD') : '').join('')
    .replace(/([aiueo])\1+/g, '$1').replace(/ou/g, 'o').replace(/ei/g, 'e');
}
function rvDist(a, b) {
  let p = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const q = [i];
    for (let j = 1; j <= b.length; j++) q[j] = Math.min(p[j] + 1, q[j - 1] + 1, p[j - 1] + (a[i - 1] !== b[j - 1] ? 1 : 0));
    p = q;
  }
  return p[b.length];
}
function rvSim(a, b) { const x = rvPhon(a), y = rvPhon(b); return x && y ? 1 - rvDist(x, y) / Math.max(x.length, y.length) : 0; }
const rvHan = t => /\p{Script=Han}/u.test(t);
const rvKana = t => /^[぀-ヿー]+$/u.test(t);

// 去掉開頭、結尾相同的字,剩下真正不一樣的部分
function rvCore(a, b) {
  const x = [...rvFold(a)], y = [...rvFold(b)];
  let p = 0, s = 0;
  while (p < x.length && p < y.length && x[p] === y[p]) p++;
  while (s < x.length - p && s < y.length - p && x[x.length - 1 - s] === y[y.length - 1 - s]) s++;
  return [x.slice(p, x.length - s).join(''), y.slice(p, y.length - s).join('')];
}
// 問讀音之前就能排除的:太長、增刪字、只差標點
function rvMaybe(a, b) {
  if (!a || !b || [...a].length > 16 || [...b].length > 20) return false;
  const [x, y] = rvCore(a, b).map(t => t.replace(/[\s\p{P}\p{S}]/gu, ''));
  return !!x && !!y;
}
// a → b 是不是「聽錯」(發音相近的別的詞)。ya、yb:讀音;title:標題;who:頻道、網址、已知名詞串起來的文字;near:前後文
function rvHeard(a, b, ya, yb, title, who, near = '') {
  if (!rvMaybe(a, b) || rvHan(ya) || rvHan(yb)) return false;
  const [x, y] = rvCore(a, b), pa = rvPhon(ya), pb = rvPhon(yb), kw = rvPhon(who), kp = rvPhon(title) + ' ' + kw;
  const norm = t => rvFold(t).replace(/[\s\p{P}\p{S}]/gu, '');
  // 讀音完全相同:漢字換成別的漢字才算聽錯(攻める → 責める);漢字、假名、英文互換只是寫法不同
  if (norm(ya) === norm(yb) && !(rvHan(x) && rvHan(y))) return false;
  // 原本就是標題或頻道裡的名字,不要改成別的
  if (pa.length >= 4 && kp.includes(pa)) return false;
  const sim = rvSim(ya, yb), dist = rvDist(pa, pb), abc = t => /^[゠-ヿーA-Za-z0-9\s]+$/.test(t);
  // 改成頻道、已知名詞裡有的名字:放寬(標題裡常有「ありがと」這類一般的詞,要有漢字或片假名才算)
  if ((pb.length >= 5 && kw.includes(pb)) || ([...b].length >= 2 && (who.includes(b) || (title.includes(b) && /[\p{Script=Han}゠-ヿ]/u.test(b))))) return sim >= 0.5;
  // 前後文也一直這樣寫的詞(オルシファン),不要只改這一句
  if ([...a].length >= 3 && near.includes(a) && !near.includes(b)) return false;
  // 片假名 / 英文互換只是寫法不同;漢字換成一兩個平假名多半是助詞(魔法用 / 魔法の)
  if ((dist === 0 && ((abc(a) && abc(b)) || (rvKana(x) && /^[a-z0-9]+$/.test(y)) || (rvKana(y) && /^[a-z0-9]+$/.test(x)))) || (rvHan(x) && /^[぀-ゟ]{1,2}$/.test(y) && !/[぀-ゟ]{3}/.test(b))) return false;
  // 平假名換平假名:幾乎都是語尾、助詞不同(ありがたい / ありがとう),不是聽錯
  if (/^[぀-ゟー\s\p{P}]+$/u.test(a + b)) return false;
  // 不同的部分都是假名:不同的部分本身也要夠像
  if (rvKana(x) && rvKana(y) && (pa.length < 5 || rvSim(x, y) <= 0.5)) return false;
  // 共同的字會把相似度墊高(平均貯蓄 / 平均貯金),所以看差幾個音:一樣,或夠長而且只差一點點
  return pa.length >= 3 && (dist === 0 || (dist === 1 && pa.length >= 5) || sim >= 0.88);
}
// 兩句不同的地方 → [{ at, a, b }];往兩旁擴大到整個漢字 / 片假名 / 英數字的詞,讀音才問得準
function rvDiff(s, t) {
  const A = [...s], B = [...t], n = A.length, m = B.length;
  if (n > 400 || m > 400) return [];
  const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const H = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && A[i] === B[j]) { i++; j++; continue; }
    const h = { a0: i, b0: j };
    while ((i < n || j < m) && !(i < n && j < m && A[i] === B[j])) { if (j >= m || (i < n && L[i + 1][j] >= L[i][j + 1])) i++; else j++; }
    h.a1 = i; h.b1 = j;
    const last = H.at(-1);
    if (last && h.a0 - last.a1 <= 1) { last.a1 = i; last.b1 = j; } else H.push(h);   // 中間只隔 1 個相同的字:當成同一處
  }
  const cls = c => !c ? 0 : rvHan(c) ? 1 : /[゠-ヿー]/.test(c) ? 2 : /[A-Za-z0-9]/.test(c) ? 3 : 0;
  return H.map(h => {
    const c0 = cls(A[h.a0]) || cls(B[h.b0]), c1 = cls(A[h.a1 - 1]) || cls(B[h.b1 - 1]);
    while (c0 && h.a0 > 0 && h.b0 > 0 && A[h.a0 - 1] === B[h.b0 - 1] && cls(A[h.a0 - 1]) === c0) { h.a0--; h.b0--; }
    while (c1 && h.a1 < n && h.b1 < m && A[h.a1] === B[h.b1] && cls(A[h.a1]) === c1) { h.a1++; h.b1++; }
    return { at: A.slice(0, h.a0).join('').length, a: A.slice(h.a0, h.a1).join(''), b: B.slice(h.b0, h.b1).join('') };
  });
}

// ---------- 問 AI ----------
const RV_LN = { ja: '日文', en: '英文', zh: '中文', yue: '粵語', ko: '韓文' };
const rvLang = (lang, t) => langBase(lang) || (isKana(t) ? 'ja' : '');
function rvAsk(s, ai, sys, user, keys) {
  const p = { messages: [{ role: 'system', content: sys }, { role: 'user', content: user }], params: { temperature: 0 }, json: true, maxTokens: 500, timeout: rv.final ? 60 : 20,
              schema: { type: 'object', properties: Object.fromEntries(keys.map(k => [k, { type: 'string' }])), required: keys } };
  return aiCall(p, s, ai).then(out => {
    const o = parseJSON(out) || {};
    return Object.fromEntries(keys.map(k => [k, typeof o[k] === 'string' ? o[k].trim() : '']));
  });
}
// 一句的讀音比對;日文、中文要另外問讀音,其他語言直接比字母
async function rvCheck(a, b, lang, c, s, ai) {
  if (!rvMaybe(a, b)) return false;
  if (lang !== 'ja' && lang !== 'zh' && lang !== 'yue') return rvHeard(a, b, a, b, c.title, c.who, c.near);
  const sys = lang === 'ja' ? '寫出兩個日文詞的平假名讀音。英文、數字也寫成日文讀法。只輸出 JSON:{"a":"","b":""}'
    : `寫出兩個${RV_LN[lang]}詞的${lang === 'zh' ? '漢語拼音' : '粵拼'},不要聲調。只輸出 JSON:{"a":"","b":""}`;
  const y = await rvAsk(s, ai, sys, `a:${a}\nb:${b}`, ['a', 'b']);
  return !!y.a && !!y.b && rvHeard(a, b, y.a, y.b, c.title, c.who, c.near);
}
// 檢查一句 → 改正後的句子(沒有要改的就回傳原句)
async function rvLine(cur, lang, c, s, ai) {
  const ln = RV_LN[lang] || '', head = `你是${ln}直播字幕的校對員。`;
  const user = '【標題】' + c.title + '\n【頻道】' + c.ch + (c.names.length ? '\n【已知專有名詞】' + c.names.join('、') : '')
    + '\n【前文】\n' + c.prev.join('\n') + '\n【後文】\n' + c.next.join('\n') + '\n【要檢查的句子】' + cur;
  c.who = [c.ch, c.url, ...c.names].join(' ');
  c.near = [...c.prev, ...c.next].join('\n');
  let out = cur;
  // 問法一:改正後的整句
  const r1 = await rvAsk(s, ai, head + '語音辨識常把詞聽成「發音相近但意思不通」的別的詞。\n'
    + '會給你直播標題、前後文,以及一句【要檢查的句子】。請判斷句子裡有沒有聽錯的詞:意思不通、或跟前後文話題對不上,而且有發音相近、放進去就說得通的詞(人名、作品名常常出現在標題或前後文)。\n'
    + '- 有:fix 寫改正後的整句,只換掉聽錯的詞,其他一字不改。\n- 沒有、或沒把握:fix 照抄原句。\n- 不要潤飾、補字、刪減、翻譯,也不要把前後文併進來。\n只輸出 JSON:{"fix":"…"}', user, ['fix']);
  if (r1.fix && r1.fix !== cur) {
    const d = rvDiff(cur, r1.fix);
    if (d.length <= 4) for (const x of d.reverse())   // 從後面換,前面的位置才不會跑掉
      if (await rvCheck(x.a, x.b, lang, c, s, ai)) out = out.slice(0, x.at) + x.b + out.slice(x.at + x.a.length);
  }
  // 問法二:只寫出聽錯的詞(兩種問法找到的常常不一樣)
  const r2 = await rvAsk(s, ai, head + '語音辨識常把詞寫成「發音相同或非常相近」但意思不通的別的詞(同音漢字、切錯的假名、人名寫錯)。\n'
    + '請讀完標題、前後文,判斷【要檢查的句子】有沒有這種錯:某個詞在這裡意思不通或跟話題對不上,而換成另一個發音幾乎一樣的詞就說得通(人名、話題詞常出現在標題或前後文)。\n'
    + '- 有:wrong 寫句子裡聽錯的詞(照抄),right 寫正確的詞。\n- 發音差很多的詞不要換;語尾、口頭禪、重複、沒講完的句子都是正常口語,不要改;只是換寫法(漢字改假名等)也不要改。\n'
    + '- 沒有、或沒把握:wrong 和 right 都留空字串。大多數句子都沒有錯。\n只輸出 JSON:{"wrong":"","right":""}', user, ['wrong', 'right']);
  if (r2.wrong && r2.right && r2.wrong !== r2.right && out.includes(r2.wrong) && await rvCheck(r2.wrong, r2.right, lang, c, s, ai))
    out = out.replaceAll(r2.wrong, r2.right);
  return out;
}

// ---------- 修正一句 ----------
// 這句屬於哪一場(同一個分頁可能換過影片)
async function rvOlds(tabId) { const k = 'rvOld_' + tabId; return (await chrome.storage.session.get(k))[k] || []; }
async function rvKeepOld(a) { await chrome.storage.session.set({ ['rvOld_' + a.tabId]: [...await rvOlds(a.tabId), a].slice(-20) }); }
const rvSkip = e => e.vt || e.music || /唱歌/.test(e.note || '') || coreLen(e.fix || e.text) < 4 || coreLen(e.fix || e.text) > 200;

async function rvOne(tabId, h, i, set, s, ai) {
  const e = h[i], cur = e.fix || e.text, lang = rvLang(e.lang, cur), src = x => x.fix || x.text;
  const old = (await rvOlds(tabId)).find(a => (!a.since || e.t >= a.since) && e.t < a.until);
  const a = old || (arch && arch.tabId === tabId ? arch : null), same = x => !old ? (!a || !a.since || x.t >= a.since) : x.t < old.until && (!old.since || x.t >= old.since);
  const c = { title: archTitle(a ? a.title : state.title), ch: (a && a.channel) || '', url: a ? a.rel.slice(1).join(' ') : '', names: knownNames(set),
              prev: h.slice(Math.max(0, i - RV_PREV), i).filter(same).map(src), next: h.slice(i + 1, i + 1 + RV_NEXT).filter(same).map(src) };
  const fix = await rvLine(cur, lang, c, s, ai);
  if (fix === cur || rv.abort) return false;
  // 改了原文就重新翻譯,前文用這一句自己的前幾句;翻譯失敗就不改,原文和譯文才不會對不上
  let tr = e.tr;
  if (set.translate) {
    const ctx = h.slice(Math.max(0, i - 20), i).filter(x => same(x) && x.tr).map(x => ({ src: src(x), tr: x.tr }));
    const r = await translate(fix, e.lang, { ...set, __ctx: ctx, trFallback: set.trFallback && set.engine !== 'llama' });
    if (r && (r.tr || r.fix)) tr = r.tr;
    else if (r !== '') throw new Error('重新翻譯失敗');
  }
  if (rv.abort) return false;
  let hit = null;
  await histUpdate(tabId, l => {
    const x = l.find(y => y.id === e.id && y.t === e.t);
    if (!x || src(x) !== cur) return;
    x.fix = fix === x.text ? '' : fix; x.tr = tr;
    x.note = [x.note, '依前後文修正' + (cur !== x.text ? ',原本:' + cur : '')].filter(Boolean).join(';');
    hit = { id: x.id, tr: x.tr, fix: x.fix, err: x.err || '', note: x.note };
  });
  if (!hit) return false;
  // 之後字幕翻譯的前文也用改好的
  const l = ctxLines.find(x => x.src === cur); if (l) { l.src = fix; l.tr = tr; }
  chrome.runtime.sendMessage({ type: 'entry-update', tabId, ...hit }).catch(() => {});   // 只給歷史面板,畫面上的字幕不動
  if (old) archFlush(old).catch(() => {});
  return true;
}

// ---------- 排程 ----------
const rvIdle = () => capBusy === 0 && procBusy === 0 && !segQ.frags.length;   // 字幕優先:斷句、校正、翻譯都沒有在跑
const rvSay = () => chrome.runtime.sendMessage({ type: 'review', ...rvState() }).catch(() => {});
const rvState = () => ({ ok: true, tabId: rv.tabId, final: rv.final, busy: rv.busy, done: rv.done, total: rv.total, fixed: rv.fixed });
// 檢查到哪一句(session):記時間與編號,不寫進句子,存檔才不用整份重寫
const rvAfter = (e, d) => !d || e.t > d.t || (e.t === d.t && e.id > d.id);

async function rvLoop(tabId) {
  if (rv.busy || rv.abort) return;
  rv.busy = true; rv.tabId = tabId;
  const k = 'hist_' + tabId, dk = 'rv_' + tabId, alive = setInterval(keepAlive, 10000);
  let svc = 0, bad = '';
  try {
    while (!rv.abort && !rv.hand) {
      const set = await lcLoad(), ai = rv.big ? 'llama' : set.fixAi, s = rv.big || stepSet(set, ai, set.fixModel, set.fixUrl);
      if (rvMode(set) === 'off') break;
      const got = await chrome.storage.session.get([k, dk]), h = got[k] || [];
      let i = h.findIndex(e => rvAfter(e, got[dk]));
      while (i >= 0 && i < h.length && h[i].tr !== null && rvSkip(h[i])) i++;
      if (i < 0 || i >= h.length) { if (h.length) await chrome.storage.session.set({ [dk]: { t: h.at(-1).t, id: h.at(-1).id } }); break; }
      const e = h[i];
      if (rv.final) {
        rv.total = rv.done + h.length - i; rvSay();
        // 修正要花一些時間:簡轉繁用的字幕服務閒置關閉了就再啟動(只啟動服務,不載入辨識模型)
        if (set.autoStart && set.s2tPost && set.translate && set.targetLang === 'zh-TW' && ['llama', 'api', 'deepl'].includes(set.engine) && Date.now() - svc > 60000) {
          svc = Date.now();
          if (!await probeServer(set.serverUrl)) { await ensureServer(set); for (let n = 0; n < 20 && !await probeServer(set.serverUrl); n++) await new Promise(r => setTimeout(r, 500)); conv.down = 0; }
        }
      } else {
        // 還沒翻完、或後面的句子還不夠:等下一次(每處理完一句字幕都會再來看)
        const next = h.slice(i + 1).filter(x => x.tr !== null).length;
        if ((e.tr === null && Date.now() - e.t < 60000) || (next < RV_NEXT && Date.now() - e.t < RV_WAIT)) break;
      }
      for (let n = 0; !rvIdle() && !rv.abort && n < 600; n++) await new Promise(r => setTimeout(r, 100));
      if (rv.abort) break;
      try { if (await rvOne(tabId, h, i, set, s, ai)) rv.fixed++; rv.fails = 0; bad = ''; }
      catch (x) {
        bad = x.message;
        // 模型載入中或沒回應:這句先不跳過,等一下再試;連續 3 次都失敗才放過這一句
        if (++rv.fails < 3) { if (rv.final) { await new Promise(r => setTimeout(r, 3000)); continue; } rv.retryAt = Date.now() + 20000; break; }
        rv.fails = 0;
        if (rv.final && ++svcFail.n >= 3) break;   // 結束後修正:一直連不上就停止
      }
      if (rv.abort) break;
      rv.done++;
      await chrome.storage.session.set({ [dk]: { t: e.t, id: e.id } });
      await new Promise(r => setTimeout(r, rv.final ? 0 : 150));   // 讓字幕有機會插隊
    }
  } catch (x) { bad = x.message; }
  finally { clearInterval(alive); rv.busy = false; rvSay(); }
  return bad;
}
const svcFail = { n: 0 };

// 每處理完一句字幕就看看有沒有可以修正的(直播中)
async function rvKick(tabId) {
  if (rv.busy || rv.final || Date.now() < rv.retryAt || state.status !== 'running' || state.mode === 'cc') return;
  if (rvMode(await lcLoad()) === 'live') rvLoop(tabId);
}

// 另外選了修正用的模型(只在停止字幕後):已經有同一個模型在跑就共用,沒有就暫時換掉「斷句 / 校正用」的 llama-server
function rvBig(set) {
  const f = set.histFixFile;
  if (rvMode(set) !== 'end' || !f || !lcLlamaOwn(set) || !set.llamaAutoStart || PURE_FILE.test(f)) return null;
  const x = set.llamaPlan.slots.find(y => y.file === f && y.auto);
  if (x) return { ...slotSet(set, x.slot), __step: true };
  return { ...set, llamaUrl: slotUrl(set, 2), llamaModelFile: f, llamaModel: lcLlamaModelName(f), slot: 2, __review: true };
}

// 字幕停止(或分頁關閉):把剩下的修完
async function rvFinish(tabId) {
  const my = runSeq, set = await lcLoad(), mode = rvMode(set);
  if (tabId == null || state.mode === 'cc' || (mode !== 'live' && mode !== 'end')) return rvClean(tabId);
  await new Promise(r => setTimeout(r, 3500));   // 等最後幾句翻完
  rv.hand = true;                                // 直播中的修正做完手上這一句就交棒
  for (let n = 0; rv.busy && my === runSeq && n < 900; n++) await new Promise(r => setTimeout(r, 100));
  rv.hand = false;
  const got = await chrome.storage.session.get(['hist_' + tabId, 'rv_' + tabId]);
  const left = (got['hist_' + tabId] || []).some(e => rvAfter(e, got['rv_' + tabId]) && !rvSkip(e));
  if (my !== runSeq || rv.busy || rv.final || !left) return rvClean(tabId);
  Object.assign(rv, { final: true, abort: false, tabId, done: 0, total: 0, fixed: 0, fails: 0 }); svcFail.n = 0;
  let err = '';
  try {
    const big = rvBig(set);
    if (big) {
      const r = await ensureLlama(big);
      if (!r.ok) err = r.error; else if (!rv.abort) rv.big = big;
    }
    if (!err && !rv.abort) err = await rvLoop(tabId);
  } finally {
    const a = arch, n = rv.fixed, big = rv.big, ab = rv.abort;
    Object.assign(rv, { final: false, big: null }); rvSay();
    if (!ab) {
      if (big && big.__review) await nativeCmd({ cmd: 'llama_stop', port: llamaPort(big), slot: 2 });   // 較大的模型用完就關掉
      if (a && a.tabId === tabId) await archFlush(a).catch(() => {});
      if (err) chrome.runtime.sendMessage({ type: 'notice', text: '修正歷史紀錄沒有做完:' + err }).catch(() => {});
      scheduleLlamaIdle();
    }
    await rvClean(tabId);
  }
}
// 分頁關閉時,紀錄要等修正完才能清掉(見 background.js)
async function rvClean(tabId) {
  if (rv.drop !== tabId || tabId == null) return;
  rv.drop = null;
  await chrome.storage.session.remove(['hist_', 'histPrev_', 'archQ_', 'rv_', 'rvOld_'].map(x => x + tabId));
}
// 又開始字幕了,或按了「停止修正」:馬上放手;暫時換上的較大模型也關掉,讓出顯示卡
async function rvAbort() {
  if (!rv.busy && !rv.final) return;
  rv.abort = true;
  const big = rv.big || (llamaSlots[2].ready ? rvBig(await lcLoad()) : null);
  if (big && big.__review) {
    await nativeCmd({ cmd: 'llama_stop', port: llamaPort(big), slot: 2 });
    llamaSlots[2].ready = null; llamaSlots[2].launching = false;
  }
  for (let n = 0; (rv.busy || rv.final) && n < 50; n++) await new Promise(r => setTimeout(r, 100));
}
