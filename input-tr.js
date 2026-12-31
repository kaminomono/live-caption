// 輸入翻譯與選取翻譯(v1.28.0),每個頁面的所有框架都會載入
// 輸入翻譯(每個分頁各自選語言):點選輸入框時旁邊出現懸浮球「譯」,點了才翻譯並顯示預覽,按 Tab 或「套用」才換掉原文
//   v1.30.0 起所有網站都會出現(可排除網站、可在這個分頁關閉);懸浮球可拖曳,每個網站各自記位置
//   (v1.29.0 起不再自動翻譯:沒點懸浮球就不送出任何內容)密碼、信箱、電話、信用卡、驗證碼等欄位不處理
// 選取翻譯(右鍵選單):譯文顯示在選取文字旁的小視窗,可換語言、複製、取代輸入框裡的文字
// 介面放在 shadow DOM,用 popover 顯示在最上層(全螢幕、對話框也看得到)
(() => {
  // 擴充功能更新後,舊的程式已經連不到背景:讓新的接手
  if (window.__lcQt && window.__lcQt.alive()) return;
  const alive = () => { try { return !!chrome.runtime.id; } catch { return false; } };
  window.__lcQt = { alive };
  // 前一版的程式還留在頁面上:通知它收掉(v2.1.3;兩邊的變數互相看不到,用事件通知)
  window.dispatchEvent(new Event('lc-qt-new'));

  const MAX_IN = 2000;      // 輸入框文字太長(文件編輯器等)不處理
  let st = null;            // 這個分頁的設定 {on, src, dst, langs};第一次用到才向背景要
  let asking = null;
  let off = [0, 0];         // 懸浮球拖曳過的位置:跟預設位置(輸入框右上角)的差

  const send = m => { try { return chrome.runtime.sendMessage(m).catch(() => null); } catch { return Promise.resolve(null); } };
  const getState = () => st ? Promise.resolve(st) : (asking = asking || send({ type: 'qtTabGet' }).then(async r => {
    asking = null; if (r && r.ok) { st = r; off = r.off || [0, 0]; } return st;
  }));

  // ---------- 介面 ----------
  const CSS = `
    :host { all: initial; }
    .card { box-sizing: border-box; font: 14px/1.5 "Microsoft JhengHei", "Yu Gothic UI", "Noto Sans TC", sans-serif; color: #eee;
      background: #242424; border: 1px solid #4a4a4a; border-radius: 8px; box-shadow: 0 6px 20px rgba(0,0,0,.45); padding: 8px 10px; }
    .bar { display: flex; align-items: center; gap: 6px; font-size: 12px; color: #b5b5b5; }
    .bar .sp { flex: 1; }
    select { font: inherit; font-size: 12px; color: #ddd; background: #333; border: 1px solid #555; border-radius: 4px; padding: 1px 3px; max-width: 108px; }
    button { font: inherit; font-size: 12px; color: #eee; background: #444; border: 0; border-radius: 4px; padding: 3px 9px; cursor: pointer; white-space: nowrap; }
    button:hover { background: #5a5a5a; }
    button.main { background: #1565c0; } button.main:hover { background: #1e78d8; }
    button:disabled { opacity: .45; cursor: default; }
    button.x { background: none; color: #aaa; padding: 0 4px; font-size: 14px; } button.x:hover { color: #fff; }
    button:focus-visible, select:focus-visible { outline: 2px solid #8ab4f8; outline-offset: 1px; }
    .out { margin: 5px 0 6px; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 40vh; overflow-y: auto; user-select: text; }
    .out.wait { color: #999; } .out.err { color: #ef9a9a; }
    .note { font-size: 11px; color: #ffb74d; margin: 0 0 5px; }
    .toast { padding: 7px 14px; }
    .card.ball { padding: 0; background: none; border: 0; box-shadow: none; }
    .ball button { width: 28px; height: 28px; padding: 0; border-radius: 50%; font-size: 14px; line-height: 28px; background: #1565c0; color: #fff;
      border: 1px solid rgba(255,255,255,.55); box-sizing: border-box; box-shadow: 0 2px 8px rgba(0,0,0,.45); display: grid; place-items: center; }
    .ball button { touch-action: none; user-select: none; }
    .ball button:hover { background: #1e78d8; }
    .ball button.dim { opacity: .5; } .ball button.dim:hover { opacity: 1; }
  `;
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const button = (text, fn, cls) => { const b = el('button', cls, text); b.type = 'button'; b.onclick = fn; return b; };
  function langSelect(list, value, fn, auto) {
    const s = el('select');
    for (const [c, n] of auto ? [['auto', '自動偵測'], ...list] : list) { const o = el('option', '', n); o.value = c; s.append(o); }
    s.value = value;
    s.onchange = () => fn(s.value);
    return s;
  }
  function makeBox(cls) {
    const host = document.createElement('div');
    host.setAttribute('popover', 'manual');
    // popover 的預設樣式(置中、邊框、背景)全部蓋掉;寫成 important 避免被網頁的樣式影響
    for (const [k, v] of Object.entries({ position: 'fixed', inset: 'auto', margin: '0', padding: '0', border: '0', background: 'transparent',
      overflow: 'visible', width: 'max-content', height: 'auto', 'max-width': 'none', 'max-height': 'none', 'z-index': '2147483647' })) host.style.setProperty(k, v, 'important');
    const root = host.attachShadow({ mode: 'open' });
    const sheet = new CSSStyleSheet(); sheet.replaceSync(CSS); root.adoptedStyleSheets = [sheet];
    const card = el('div', 'card ' + (cls || '')); root.append(card);
    // 小視窗裡的操作不要傳到網頁(網站的快捷鍵、點外面關閉等)
    for (const t of ['keydown', 'keyup', 'keypress', 'mousedown', 'mouseup', 'click', 'pointerdown', 'pointerup', 'input', 'change', 'focusin', 'focusout', 'paste', 'copy'])
      host.addEventListener(t, e => e.stopPropagation());
    return { host, card, show() {
      if (!host.isConnected) (document.body || document.documentElement).append(host);
      try { if (!host.matches(':popover-open')) host.showPopover(); } catch {}
    }, hide() { try { host.hidePopover(); } catch {} host.remove(); } };
  }
  // 放在目標旁邊:above = 優先放上方;超出畫面就換邊,左右不超出
  function place(b, r, above, width) {
    b.card.style.width = width + 'px';
    const h = b.host.offsetHeight, W = document.documentElement.clientWidth || innerWidth, H = innerHeight;
    const up = r.top - h - 6, down = r.bottom + 6;
    let y = above ? (up >= 4 || r.top > H - r.bottom ? up : down) : (down + h <= H - 4 || H - r.bottom > r.top ? down : up);
    y = Math.max(4, Math.min(y, H - h - 4));
    b.host.style.setProperty('top', y + 'px', 'important');
    b.host.style.setProperty('left', Math.max(4, Math.min(r.left, W - width - 4)) + 'px', 'important');
  }
  let toastBox = null, toastTimer = 0;
  function toast(text) {
    if (toastBox) toastBox.hide();
    const b = toastBox = makeBox('toast');
    b.card.textContent = text; b.show();
    b.host.style.setProperty('top', '16px', 'important');
    b.host.style.setProperty('left', Math.max(4, (innerWidth - b.host.offsetWidth) / 2) + 'px', 'important');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { b.hide(); if (toastBox === b) toastBox = null; }, 2500);
  }
  async function copy(text, b) {
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch {
      // 框架沒有剪貼簿權限時(例:YouTube 聊天室)改用舊的方式
      const t = document.createElement('textarea'), act = document.activeElement;
      t.value = text; t.style.cssText = 'position:fixed;opacity:0';
      document.documentElement.append(t); t.select();
      try { ok = document.execCommand('copy'); } catch {}
      t.remove(); if (act && act.focus) act.focus({ preventScroll: true });
    }
    const old = b.textContent; b.textContent = ok ? '已複製' : '複製失敗';
    setTimeout(() => { b.textContent = old; }, 1200);
  }

  // ---------- 輸入框 ----------
  const isField = e => e && (e.tagName === 'TEXTAREA' || e.tagName === 'INPUT');
  // 可以翻譯的輸入框:文字欄位或可編輯區塊的最外層;敏感欄位與程式碼編輯器回傳 null
  function fieldOf(t) {
    if (!t || t.nodeType !== 1) return null;
    if (isField(t)) {
      if (t.readOnly || t.disabled) return null;
      if (t.tagName === 'INPUT' && !/^(text|search)$/.test(t.type)) return null;
      const hint = [t.autocomplete, t.name, t.id, t.inputMode].join(' ').toLowerCase();
      if (/\b(cc-|one-time|username|email|tel|postal|bday)|passw|passcode|otp|cvc|cvv|card.?num|iban|account.?num|numeric|decimal/.test(hint)) return null;
      if (t.closest('.monaco-editor, .cm-editor, .CodeMirror, .ace_editor, .xterm')) return null;
      return t;
    }
    if (!t.isContentEditable) return null;
    let e = t;
    while (e.parentElement && e.parentElement.isContentEditable) e = e.parentElement;
    return e === document.body || e.closest('.monaco-editor, .cm-editor, .CodeMirror, .ace_editor') ? null : e;
  }
  const ZW = /[\u200b\ufeff]/g;
  // 可編輯區塊裡有圖片(YouTube 會員貼圖、Twitch 表情)時,把文字依圖片切成幾段,套用時只換文字、圖片留著
  function runs(f) {
    const out = [];
    let cur = null;
    const w = document.createTreeWalker(f, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      if (n.nodeType === 1) { if (n.tagName === 'IMG') cur = null; continue; }
      if (!n.data.replace(ZW, '').trim() && !cur) continue;
      if (n.parentElement.closest('[contenteditable="false"]')) continue;
      if (!cur) out.push(cur = { a: n, b: n, text: '' });
      cur.b = n; cur.text += n.data;
    }
    return out.filter(r => r.text.replace(ZW, '').trim());
  }
  const hasImg = f => !isField(f) && !!f.querySelector('img');
  function readField(f) {
    if (isField(f)) return f.value;
    if (hasImg(f)) return runs(f).map(r => r.text.replace(ZW, '').trim()).join('\n');
    return f.innerText.replace(ZW, '').replace(/\u00a0/g, ' ').replace(/\n+$/, '');
  }
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const flat = s => String(s).replace(ZW, '').replace(/\s+/g, '');
  // 換掉目前選取的文字:insertText 會觸發網站自己的輸入處理,也能用 Ctrl+Z 還原
  function insert(text) { try { return document.execCommand('insertText', false, text); } catch { return false; } }
  function pasteInto(f, text) {   // Discord 等自己管理內容的編輯器不接受時,改用貼上
    const dt = new DataTransfer(); dt.setData('text/plain', text);
    f.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }
  // 可編輯區塊:execCommand 不會觸發 beforeinput,Slate / Lexical(Discord、Twitch 等)只會改到畫面、內部文字沒變,
  // 所以先自己送 beforeinput,編輯器接手(取消預設動作)就不再插入;沒人處理才用 execCommand
  function insertRich(f, text) {
    if (f.matches('.public-DraftEditor-content') || f.querySelector('.public-DraftEditor-content')) return pasteInto(f, text);
    const g = f0Selection(f), r = g && g.rangeCount ? g.getRangeAt(0) : null;
    const ev = new InputEvent('beforeinput', { inputType: 'insertText', data: text, bubbles: true, cancelable: true, composed: true,
      targetRanges: r ? [new StaticRange({ startContainer: r.startContainer, startOffset: r.startOffset, endContainer: r.endContainer, endOffset: r.endOffset })] : [] });
    if (f.dispatchEvent(ev)) insert(text);
  }
  const pick = range => { const s = f0Selection(range.startContainer); s.removeAllRanges(); s.addRange(range); };
  const f0Selection = n => { const r = n.getRootNode(); return (r.getSelection && r.getSelection()) || document.getSelection(); };
  // 換掉整個輸入框的文字;回傳是否成功
  async function replaceAll(f, text) {
    f.focus({ preventScroll: true });
    if (isField(f)) {
      f.select();
      if (!insert(text) || f.value !== text) {
        // execCommand 不能用時,直接設值並通知網站(React 要用原生的 setter)
        const want = f.tagName === 'INPUT' ? text.replace(/\n/g, ' ') : text;
        if (f.value !== want) {
          Object.getOwnPropertyDescriptor(f.tagName === 'INPUT' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype, 'value').set.call(f, want);
          f.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: want }));
        }
      }
      return true;
    }
    if (hasImg(f)) {
      const parts = text.split('\n');
      if (parts.length !== runs(f).length) return false;
      for (let i = parts.length - 1; i >= 0; i--) {   // 從後面換,前面的位置才不會跑掉
        const r = runs(f)[i];
        if (!r) return false;
        const g = document.createRange(); g.setStart(r.a, 0); g.setEnd(r.b, r.b.data.length);
        const lead = /^\s/.test(r.text) ? ' ' : '', tail = /\s$/.test(r.text) ? ' ' : '';
        pick(g); await wait(0);
        insertRich(f, lead + parts[i] + tail); await wait(60);
      }
      return flat(readField(f)) === flat(text);
    }
    const all = () => { const g = document.createRange(); g.selectNodeContents(f); pick(g); };
    all(); await wait(120);   // Slate、Lexical 等編輯器要等它同步選取範圍
    insertRich(f, text); await wait(80);
    if (flat(readField(f)) === flat(text)) return true;
    all(); await wait(120);
    pasteInto(f, text); await wait(80);
    return flat(readField(f)) === flat(text);
  }

  // 模型還在載入時背景會等載入完成再翻:等超過 1 秒就問背景,顯示原因
  async function watchLoad(alive, put) {
    for (;;) {
      await wait(1200);
      if (!alive()) return;
      const r = await send({ type: 'qtLoading' });
      if (!alive()) return;
      put(r && r.n ? '模型載入中,完成後自動翻譯…' : '翻譯中…');
    }
  }

  // ---------- 輸入翻譯 ----------
  let cur = null;     // 目前的輸入框 {f, text, tr}
  let box = null, ball = null, seq = 0, composing = false, applying = false, wantApply = false, busy = false;
  // 收起譯文(懸浮球還在)/ 全部收起(離開輸入框、關閉功能)
  function closeCard() { seq++; wantApply = busy = false; if (box) { box.hide(); box = null; } if (cur) cur.tr = ''; drawBall(); }
  function closeInput() { cur = null; closeCard(); }

  // 懸浮球:點選輸入框時出現在右上角,點了才翻譯;譯文開著時不顯示
  const BALL = 28;
  function drawBall() {
    if (!cur || box || !st || !st.on) { if (ball) { ball.hide(); ball = null; } return; }
    if (!ball) {
      ball = makeBox('ball');
      ball.b = button('譯', () => run());
      // 不要搶走輸入框的焦點
      for (const t of ['pointerdown', 'mousedown']) ball.b.addEventListener(t, e => e.preventDefault());
      dragBall(ball.b);
      ball.b.tabIndex = -1;
      ball.card.append(ball.b);
    }
    const n = c => c === 'auto' ? '自動偵測' : (st.langs.find(l => l[0] === c) || [, c])[1];
    ball.b.title = `翻譯輸入框的文字:${n(st.src)} → ${n(st.dst)}\n拖曳可移動位置,按右鍵回到預設位置`;
    ball.b.classList.toggle('dim', !readField(cur.f).trim());
    ball.show(); placeBall();
  }
  // 預設位置:輸入框右上角
  function ballBase() {
    const r = cur.f.getBoundingClientRect(), W = document.documentElement.clientWidth || innerWidth;
    const up = r.top - BALL - 4, down = r.bottom + 4;
    // 上方放不下就放下方,都放不下(很高的輸入框)就放在框內右上角
    return [Math.max(4, Math.min(r.right - BALL, W - BALL - 4)), up >= 2 ? up : down + BALL <= innerHeight ? down : Math.max(4, r.top + 4)];
  }
  function placeBall() {
    if (!ball || !cur) return;
    if (!cur.f.isConnected) return closeInput();
    const r = cur.f.getBoundingClientRect(), W = document.documentElement.clientWidth || innerWidth, base = ballBase();
    // 輸入框捲出畫面時先藏起來
    ball.host.style.setProperty('visibility', r.bottom < 0 || r.top > innerHeight || !r.width ? 'hidden' : 'visible', 'important');
    ball.host.style.setProperty('top', Math.max(4, Math.min(base[1] + off[1], innerHeight - BALL - 4)) + 'px', 'important');
    ball.host.style.setProperty('left', Math.max(4, Math.min(base[0] + off[0], W - BALL - 4)) + 'px', 'important');
  }
  // 拖曳移動懸浮球(移動超過 4 像素才算拖曳,放開後不會觸發翻譯);位置記在這個網站
  function dragBall(b) {
    let d = null, moved = false;
    b.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      const r = ball.host.getBoundingClientRect();
      d = { x: e.clientX, y: e.clientY, left: r.left, top: r.top }; moved = false;
      try { b.setPointerCapture(e.pointerId); } catch {}
    });
    b.addEventListener('pointermove', e => {
      if (!d || !ball || !cur) return;
      const dx = e.clientX - d.x, dy = e.clientY - d.y;
      if (!moved && Math.hypot(dx, dy) < 4) return;
      moved = true; b.style.cursor = 'grabbing';
      // 限制在畫面裡再記錄,拖出邊界才不會越積越遠
      const W = document.documentElement.clientWidth || innerWidth, base = ballBase();
      const x = Math.max(4, Math.min(d.left + dx, W - BALL - 4)), y = Math.max(4, Math.min(d.top + dy, innerHeight - BALL - 4));
      off = [Math.round(x - base[0]), Math.round(y - base[1])];
      placeBall();
    });
    const end = () => { if (!d) return; d = null; b.style.cursor = ''; if (moved) saveOff(); };
    b.addEventListener('pointerup', end); b.addEventListener('pointercancel', end);
    // 拖曳結束時瀏覽器也會送出 click:攔下來,不要翻譯
    b.addEventListener('click', e => { if (moved) { moved = false; e.stopImmediatePropagation(); } }, { capture: true });
    b.addEventListener('contextmenu', e => { e.preventDefault(); off = [0, 0]; saveOff(); placeBall(); });
  }
  const saveOff = () => send({ type: 'qtBallSet', off });   // 由背景依網站記住(v1.31.1)

  // 點選輸入框:換成這個輸入框
  function attach(f) {
    if (cur && cur.f === f) { if (!box) drawBall(); return; }
    // 很小的輸入框(數量、驗證碼一格一格的)不需要翻譯
    if (f.getBoundingClientRect().width < 80) return closeInput();
    closeInput();
    cur = { f, text: '', tr: '' };
    drawBall();
  }

  function buildInput() {
    box = makeBox();
    const bar = el('div', 'bar');
    const set = (k, v) => { st[k] = v; send({ type: 'qtTabSet', [k]: v }); run(); };
    box.srcSel = langSelect(st.langs, st.src, v => set('src', v), true);
    box.dstSel = langSelect(st.langs, st.dst, v => set('dst', v));
    box.srcSel.title = '輸入語言(只影響這個分頁)'; box.dstSel.title = '目標語言(只影響這個分頁)';
    const x = button('✕', () => { const f = cur && cur.f; closeCard(); if (f) f.focus({ preventScroll: true }); }, 'x');
    x.title = '關閉(Esc)';
    box.apply = button('套用 (Tab)', () => apply(), 'main');
    box.copyBtn = button('複製', () => cur && copy(cur.tr, box.copyBtn));
    bar.append(box.srcSel, '→', box.dstSel, el('span', 'sp'), box.copyBtn, box.apply, x);
    box.out = el('div', 'out'); box.note = el('div', 'note');
    box.card.append(bar, box.out, box.note);
  }
  function drawInput(cls, text, note) {
    if (!box) buildInput();
    box.out.className = 'out ' + (cls || ''); box.out.textContent = text;
    box.note.textContent = note || ''; box.note.style.display = note ? '' : 'none';
    box.apply.disabled = box.copyBtn.disabled = !!cls;
    box.show(); placeInput(); drawBall();
  }
  function placeInput() {
    if (!box || !cur) return;
    if (!cur.f.isConnected) return closeInput();
    const r = cur.f.getBoundingClientRect();
    place(box, r, true, Math.min(innerWidth - 8, Math.max(380, Math.min(r.width, 480))));
  }
  // 字數上限:欄位自己的 maxlength,YouTube 聊天室是 200 字
  function limitNote(f, tr) {
    const max = isField(f) ? f.maxLength : /^\/live_chat/.test(location.pathname) && /(^|\.)youtube\.com$/.test(location.hostname) ? 200 : -1;
    return max > 0 && tr.length > max ? `譯文 ${tr.length} 字,超過這個輸入框的上限 ${max} 字` : '';
  }
  async function run() {
    if (!cur || !st || !st.on) return;
    const me = ++seq, c = cur;
    busy = false;
    c.text = readField(c.f); c.tr = '';
    const t = c.text.trim();
    if (!t || t.length > MAX_IN) { wantApply = false; return drawInput('wait', t ? `文字太長(${t.length} 字),一次最多翻譯 ${MAX_IN} 字` : '先在輸入框打字,再點「譯」'); }
    drawInput('wait', '翻譯中…'); busy = true;
    watchLoad(() => me === seq && busy && box, t => { box.out.textContent = t; placeInput(); });
    const r = await send({ type: 'qt', kind: 'input', text: c.text, src: st.src, dst: st.dst });
    if (me !== seq || cur !== c) return;
    busy = false;
    if (r && r.stale) return;
    if (!r) { wantApply = false; return drawInput('err', '擴充功能沒有回應:剛更新的話請重新整理這個頁面'); }
    if (r.err) { wantApply = false; return drawInput('err', r.err); }
    if (r.skip || r.same || !r.tr) { wantApply = false; return drawInput('wait', r.tr || r.skip ? '譯文跟原文一樣,看起來已經是目標語言' : '沒有譯文'); }
    c.tr = r.tr;
    const notes = [limitNote(c.f, r.tr), r.warn].filter(Boolean);
    if (hasImg(c.f) && r.tr.split('\n').length !== runs(c.f).length) notes.unshift('輸入框裡有貼圖,譯文對不上位置,請用「複製」');
    drawInput('', r.tr, notes.join('\n'));
    box.apply.disabled = notes.length > 0 && notes[0].startsWith('輸入框裡有貼圖');
    if (wantApply) { wantApply = false; if (!box.apply.disabled) apply(); }
  }
  async function apply() {
    const c = cur;
    if (!c || !c.tr || applying) return;
    if (readField(c.f) !== c.text) return run();   // 按下去之前又改了字
    applying = true;
    const tr = c.tr;
    let ok = false;
    try { ok = await replaceAll(c.f, tr); } catch {}
    applying = false;
    if (ok) return closeCard();
    if (cur === c) { drawInput('', tr, '這個網站的輸入框不能自動換字,請按「複製」後自己貼上'); box.apply.disabled = true; }
  }
  // 文字改過(或送出後清空):收起舊的譯文,回到懸浮球
  function edited(f) {
    if (!cur || cur.f !== f) return attach(f);
    if (box && readField(f) === cur.text) return;
    closeCard();
  }
  const target = e => (e.composedPath && e.composedPath()[0]) || e.target;
  const inUi = e => { const p = e.composedPath ? e.composedPath() : []; return [box, ball, sel, toastBox].some(b => b && p.includes(b.host)); };

  // 目前焦點所在的元素(包在好幾層元件裡時找到最裡面)
  function focused() { let a = document.activeElement; while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement; return a; }
  // 點選時也檢查(v2.1.3):焦點本來就在輸入框裡時不會有 focusin,懸浮球不見了就補回來
  function onFocusIn(e) {
    if (!alive()) return stopAll();
    if (applying || inUi(e)) return;
    const f = fieldOf(target(e));
    if (!f) return;
    const has = () => f.matches(':focus') || f.matches(':focus-within');
    if (st) { if (st.on && (e.type === 'focusin' || has())) attach(f); return; }
    getState().then(s => { if (s && s.on && !applying && has()) attach(f); });
  }
  function onInput(e) {
    if (!alive()) return stopAll();
    if (!st || !st.on || applying || inUi(e)) return;
    const f = fieldOf(target(e));
    if (f) edited(f);
  }
  // Slate 類編輯器(Discord、Twitch 聊天室)自己處理輸入,不會有 input 事件:改看 beforeinput 之後的文字
  function onBefore(e) {
    if (!st || !st.on || applying || inUi(e)) return;
    const f = fieldOf(target(e));
    if (f && !isField(f)) setTimeout(() => { if (!applying && (!cur || cur.f === f)) edited(f); }, 60);
  }
  // 輸入法選字中(注音、日文假名)按 Tab、Esc 是輸入法自己要用的
  function onCompStart(e) { if (!inUi(e)) composing = true; }
  function onCompEnd(e) { if (!inUi(e)) composing = false; }
  function onKey(e) {
    if (sel && e.key === 'Escape') { closeSel(); e.preventDefault(); e.stopImmediatePropagation(); return; }
    // 送出後輸入框清空(網站用程式清掉,不會有 input 事件):收起譯文
    if (cur && e.key === 'Enter') { const f = cur.f; setTimeout(() => { if (cur && cur.f === f && !applying && !readField(f).trim()) edited(f); }, 200); }
    if (!box || !cur || e.isComposing || composing || inUi(e)) return;
    if (fieldOf(target(e)) !== cur.f) return;
    if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
      if (cur.tr ? box.apply.disabled : !busy) return;     // 不能套用(錯誤、提示)時,Tab 照網頁原本的作用
      e.preventDefault(); e.stopImmediatePropagation();
      if (cur.tr) apply(); else wantApply = true;          // 還在翻:翻完直接套用
    } else if (e.key === 'Escape') {
      e.preventDefault(); e.stopImmediatePropagation();
      closeCard();
    }
  }
  function onFocusOut(e) {
    if (!cur || applying || inUi(e)) return;
    // 焦點移到預覽視窗(選語言、按按鈕)時不關
    setTimeout(() => {
      if (!cur || applying) return;
      if (box && document.activeElement === box.host) return;
      const a = focused();
      if (a && (cur.f.contains(a) || cur.f.contains(document.activeElement))) return;
      // 切到別的視窗:譯文開著就留著;只有懸浮球就收起(回來時會再出現)
      if (box && !document.hasFocus()) return;
      closeInput();
    }, 150);
  }

  // ---------- 選取翻譯 ----------
  let sel = null, selSeq = 0, mouse = null;
  function closeSel() { selSeq++; if (sel) { sel.hide(); sel = null; } }
  // 目前選取的文字、位置與(可編輯時)取代用的資料
  function selection() {
    let a = document.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    if (isField(a) && a.type !== 'password') {
      let s = null, e = null;
      try { s = a.selectionStart; e = a.selectionEnd; } catch {}
      if (s != null && e > s) return { text: a.value.slice(s, e), rect: a.getBoundingClientRect(), edit: a.readOnly || a.disabled ? null : { f: a, s, e } };
    }
    const g = (a && f0Selection(a)) || document.getSelection();
    if (!g || !g.rangeCount || g.isCollapsed) return null;
    const range = g.getRangeAt(0).cloneRange(), r = range.getBoundingClientRect();
    const host = range.commonAncestorContainer.nodeType === 1 ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement;
    return { text: g.toString(), rect: r.width || r.height ? r : null, edit: host && host.isContentEditable ? { f: fieldOf(host) || host, range } : null };
  }
  async function showSel(text, dst, s) {
    closeSel(); closeInput();
    const state = await getState();
    const langs = (state && state.langs) || [[dst, dst]];
    const b = sel = makeBox();
    const at = (s && s.rect) || (mouse ? { left: mouse.x, top: mouse.y, bottom: mouse.y } : { left: innerWidth / 2 - 180, top: 60, bottom: 60 });
    // 選取範圍很大或捲出畫面時,放在滑鼠旁邊
    const big = mouse && (at.bottom - at.top > innerHeight * 0.5 || at.bottom < 0 || at.top > innerHeight);
    const rect = big ? { left: mouse.x, top: mouse.y, bottom: mouse.y } : at;
    let tr = '';
    const bar = el('div', 'bar'), from = el('span', '', '原文'), out = el('div', 'out wait', '翻譯中…'), note = el('div', 'note'), acts = el('div', 'bar');
    const ds = langSelect(langs, dst, v => { dst = v; go(); });
    const x = button('✕', closeSel, 'x'); x.title = '關閉(Esc)';
    bar.append(from, '→', ds, el('span', 'sp'), x);
    const cp = button('複製', () => copy(tr, cp), 'main');
    const rep = s && s.edit ? button('取代原文', () => replaceSel(s.edit, tr, note, b)) : null;
    acts.append(cp, ...(rep ? [rep] : []), button('翻譯頁面', () => { send({ type: 'qtOpenPage', text, dst }); closeSel(); }));
    b.card.append(bar, out, note, acts);
    const draw = (cls, t, n) => {
      out.className = 'out ' + cls; out.textContent = t; note.textContent = n || ''; note.style.display = n ? '' : 'none';
      cp.disabled = !!cls; if (rep) rep.disabled = !!cls;
      b.show(); place(b, rect, false, Math.min(innerWidth - 8, 380));
    };
    async function go() {
      const me = ++selSeq; tr = '';
      draw('wait', '翻譯中…');
      let done = false;
      watchLoad(() => !done && me === selSeq && sel === b, t => draw('wait', t));
      const r = await send({ type: 'qt', kind: 'sel', text, src: 'auto', dst });
      done = true;
      if (me !== selSeq || sel !== b) return;
      if (!r || r.err || !r.tr) return draw('err', (r && r.err) || '沒有譯文');
      const n = langs.find(l => l[0] === r.src || l[0].split('-')[0] === String(r.src).split('-')[0]);
      from.textContent = n ? (r.src === 'zh' ? '中文' : n[1]) : '自動偵測';
      tr = r.tr;
      draw('', tr, [r.same ? '譯文跟原文相同:可能已經是這個語言' : '', r.warn].filter(Boolean).join('\n'));
    }
    go();
  }
  async function replaceSel(ed, tr, note, b) {
    applying = true;
    let ok = false;
    try {
      ed.f.focus({ preventScroll: true });
      if (isField(ed.f)) { ed.f.setSelectionRange(ed.s, ed.e); ok = insert(tr) && ed.f.value.includes(ed.f.tagName === 'INPUT' ? tr.split('\n')[0] : tr); }
      else {
        const has = () => flat(ed.f.innerText || '').includes(flat(tr));
        pick(ed.range); await wait(120); insertRich(ed.f, tr); await wait(80); ok = has();
        if (!ok && ed.range.startContainer.isConnected) { pick(ed.range); await wait(120); pasteInto(ed.f, tr); await wait(80); ok = has(); }
      }
    } catch {}
    applying = false;
    if (ok) return closeSel();
    if (sel === b) { note.textContent = '這個網站的輸入框不能自動換字,請按「複製」後自己貼上'; note.style.display = ''; }
  }

  // ---------- 事件 ----------
  const onMove = () => { if (box || ball) requestAnimationFrame(() => { placeInput(); placeBall(); }); };
  const onNew = () => { if (!alive()) stopAll(); };
  const onDown = e => { if (sel && !inUi(e)) closeSel(); };
  const onCtx = e => { mouse = { x: e.clientX, y: e.clientY }; };
  const EV = [['focusin', onFocusIn], ['click', onFocusIn], ['lc-qt-new', onNew], ['input', onInput], ['beforeinput', onBefore], ['compositionstart', onCompStart], ['compositionend', onCompEnd], ['keydown', onKey], ['focusout', onFocusOut],
    ['scroll', onMove], ['resize', onMove], ['pointerdown', onDown], ['contextmenu', onCtx]];
  for (const [t, f] of EV) window.addEventListener(t, f, { capture: true, passive: t === 'scroll' });
  function stopAll() { for (const [t, f] of EV) window.removeEventListener(t, f, { capture: true }); closeInput(); closeSel(); }

  chrome.runtime.onMessage.addListener((m, sender, reply) => {
    if (m.type === 'qtTabState') {
      const was = st && st.on;
      // 還沒用過時由背景直接給設定:懸浮球的位置另外要(v2.1.3)
      if (!st) send({ type: 'qtTabGet' }).then(r => { if (r && r.ok && r.off) { off = r.off; placeBall(); } });
      st = m.st;
      if (!st.on) closeInput();
      else if (box) { box.srcSel.value = st.src; box.dstSel.value = st.dst; }
      else drawBall();
      if (m.toast && window === window.top) {
        const n = c => c === 'auto' ? '自動偵測' : (st.langs.find(l => l[0] === c) || [, c])[1];
        toast(st.on ? `輸入翻譯已開啟(這個分頁):${n(st.src)} → ${n(st.dst)},點輸入框旁的「譯」翻譯` : '輸入翻譯已關閉(這個分頁)');
      }
      // 開啟時已經點在輸入框裡:直接顯示懸浮球
      if (st.on && (m.toast || !was)) { const f = fieldOf(focused()); if (f) attach(f); }
      reply({ ok: true });
    } else if (m.type === 'qtSel') {
      const s = selection(), text = ((s && s.text) || m.text || '').trim();
      reply({ ok: !!text, text });
      if (!m.page && text) showSel(text, m.dst, s);
    }
  });
})();
