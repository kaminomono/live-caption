// 翻譯頁面(v1.28.0):左邊輸入、右邊譯文,停止打字後自動翻譯
// 語言、引擎、最近用過的語言記在 qtPage;右鍵選單帶來的文字由背景放在 session(網址 # 後面是代號)
const $ = id => document.getElementById(id);
const S = { src: 'auto', dst: 'zh-TW', engine: '', terms: true, rs: ['ja', 'en', 'zh-TW'], rd: ['zh-TW', 'ja', 'en'] };
let seq = 0, timer = 0, composing = false, detected = '', tr = '';
const known = c => LC_LANGS.some(l => l[0] === c);

function save() { chrome.storage.local.set({ qtPage: { ...S } }); }
// 最近用過的 3 個語言放在按鈕上;選了清單裡的其他語言就換掉最舊的
function touch(list, c) { if (c !== 'auto' && !list.includes(c)) { list.unshift(c); list.length = 3; } }
function drawLangs() {
  const chips = (box, list, val, set) => {
    box.textContent = '';
    for (const c of list) {
      const b = document.createElement('button');
      b.className = 'chip' + (c === val ? ' on' : '');
      b.setAttribute('aria-pressed', c === val);
      b.textContent = c === 'auto' ? (val === 'auto' && detected ? `自動偵測(${detected === 'zh' ? '中文' : lcLangName(detected)})` : '自動偵測') : lcLangName(c);
      b.onclick = () => set(c);
      box.append(b);
    }
  };
  chips($('srcChips'), ['auto', ...S.rs], S.src, setSrc);
  chips($('dstChips'), S.rd, S.dst, setDst);
  $('srcSel').value = ''; $('dstSel').value = '';
}
function setSrc(c) { S.src = c; touch(S.rs, c); if (c === S.dst) setOther('dst', c); detected = ''; save(); drawLangs(); go(); }
function setDst(c) { S.dst = c; touch(S.rd, c); if (c === S.src) S.src = 'auto'; save(); drawLangs(); go(); }
// 原文選成跟目標一樣時,目標換成另一個最近用過的語言
function setOther(k, c) { S[k] = S.rd.find(x => x !== c) || (c === 'en' ? 'ja' : 'en'); touch(S.rd, S[k]); }

function fit() {
  const t = $('src');
  $('cnt').textContent = `${t.value.length} / 5000`;
  t.classList.toggle('long', t.value.length > 200); $('out').classList.toggle('long', t.value.length > 200);
  t.style.height = 'auto'; t.style.height = t.scrollHeight + 'px';
}
function show(cls, text) {
  $('out').classList.remove('wait', 'err'); if (cls) $('out').classList.add(cls);
  $('out').textContent = text; $('copy').disabled = !!cls || !text;
}
async function go() {
  clearTimeout(timer);
  const me = ++seq, text = $('src').value;
  try { sessionStorage.setItem('src', text); } catch {}
  $('warn').textContent = $('by').textContent = ''; tr = '';
  $('redo').disabled = !text.trim();
  if (!text.trim()) { detected = ''; drawLangs(); return show('', ''); }
  show('wait', '翻譯中…');
  // 模型還在載入:背景會等載入完成再翻,這裡顯示原因
  const watch = setInterval(async () => {
    if (me !== seq) return clearInterval(watch);
    const r = await chrome.runtime.sendMessage({ type: 'qtLoading' }).catch(() => null);
    if (me === seq && $('out').classList.contains('wait')) show('wait', r && r.n ? '模型載入中,完成後自動翻譯…' : '翻譯中…');
  }, 1200);
  const r = await chrome.runtime.sendMessage({ type: 'qt', kind: 'page', text, src: S.src, dst: S.dst, engine: S.engine, terms: S.terms }).catch(() => null);
  clearInterval(watch);
  if (me !== seq) return;
  if (!r) return show('err', '背景沒有回應,請到 chrome://extensions 重新載入擴充功能');
  if (r.err) return show('err', r.err);
  if (r.stale) return;
  const d = String(r.src || '').replace(/^zh-.*$/, 'zh').replace(/^(iw|auto)$/, '');
  detected = d === 'zh' || known(d) ? d : '';
  drawLangs();
  tr = r.tr || '';
  show('', tr);
  $('warn').textContent = r.warn || '';
  $('by').textContent = { google: 'Google 翻譯', llama: '本機 AI' }[r.by] || r.by || '';
}
$('src').addEventListener('input', () => { fit(); clearTimeout(timer); seq++; if (!composing) timer = setTimeout(go, 600); });
$('src').addEventListener('compositionstart', () => { composing = true; clearTimeout(timer); });
$('src').addEventListener('compositionend', () => { composing = false; clearTimeout(timer); timer = setTimeout(go, 600); });
$('clear').onclick = () => { $('src').value = ''; fit(); go(); $('src').focus(); };
$('copy').onclick = async () => {
  await navigator.clipboard.writeText(tr);
  $('copy').textContent = '已複製'; setTimeout(() => { $('copy').textContent = '複製'; }, 1200);
};
$('redo').onclick = async () => { await chrome.runtime.sendMessage({ type: 'qtFresh' }).catch(() => {}); go(); };
$('swap').onclick = () => {
  // 自動偵測時用偵測到的語言;譯文搬到左邊繼續翻
  const from = S.src !== 'auto' ? S.src : detected === 'zh' ? 'zh-TW' : detected || (S.dst === 'ja' ? 'zh-TW' : 'ja');
  const to = S.dst;
  S.dst = from; S.src = to; touch(S.rs, to); touch(S.rd, from);
  if (tr) $('src').value = tr.slice(0, 5000);
  detected = ''; save(); drawLangs(); fit(); go();
};
$('engine').onchange = () => { S.engine = $('engine').value; save(); go(); };
$('terms').onchange = () => { S.terms = $('terms').checked; save(); go(); };
$('opt').onclick = () => chrome.runtime.openOptionsPage();
window.addEventListener('resize', fit);

(async () => {
  for (const [id, set, name] of [['srcSel', setSrc, '其他語言'], ['dstSel', setDst, '其他語言']]) {
    const o0 = document.createElement('option'); o0.value = ''; o0.textContent = name; o0.hidden = true; $(id).append(o0);
    for (const [c, n] of LC_LANGS) { const o = document.createElement('option'); o.value = c; o.textContent = n; $(id).append(o); }
    $(id).onchange = () => { if ($(id).value) set($(id).value); };
  }
  const set = await lcLoad(), old = (await chrome.storage.local.get('qtPage')).qtPage;
  S.dst = set.qtSelDst || set.targetLang; S.terms = set.qtTerms; touch(S.rd, S.dst);
  if (old) Object.assign(S, old);
  const k = location.hash.slice(1);
  let text = '';
  if (k.startsWith('qtOpen_')) {
    const o = (await chrome.storage.session.get(k))[k];
    if (o) {
      text = o.text; S.src = o.src || 'auto';
      if (o.dst) { S.dst = o.dst; touch(S.rd, o.dst); }
      chrome.storage.session.remove(k);
    }
    history.replaceState(null, '', location.pathname);
  }
  if (!text) try { text = sessionStorage.getItem('src') || ''; } catch {}   // 重新整理後保留
  $('engine').value = S.engine; $('terms').checked = S.terms;
  $('src').value = text;
  drawLangs(); fit();
  if (text) go();
  $('src').focus();
})();
