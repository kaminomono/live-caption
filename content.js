// 直播即時字幕 - 字幕懸浮框(網頁內)/ 獨立懸浮視窗(Document Picture-in-Picture)
(() => {
  if (window.__lcLoaded) return;
  window.__lcLoaded = true;

  const DEF = {
    overlay: true, showOriginal: true, showTranslation: true, showPartial: true,
    fontSize: 26, bgOpacity: 0.55, lines: 2, holdSec: 8,
    displayMode: 'float', floatRect: null, floatRect2: null, pipW: 640, pipH: 170,
    // 字幕樣式
    layout: 'combined',          // combined 原文譯文同一框 / split 原文、譯文各自一個懸浮框
    fontFamily: '', srcColor: '#e0e0e0', trColor: '#ffffff', partialColor: '#a0a0a0',
    outlineColor: '#000000', outlineWidth: 2, bgColor: '#000000', trBold: true
  };
  let set = { ...DEF };
  let lines = [];          // {id, text, tr, at, wait 還沒翻好, trAt 譯文出現的時間}
  // 還沒翻好、或譯文剛出現來不及看的句子(v2.2.0):就算後面又來了新的句子也先留著,不然會整句沒看到譯文
  const WAIT_MAX = 60000, EXTRA = 2;      // 最多等 60 秒;比「同時顯示幾句」最多多留 2 句
  const unread = (l, now) => set.showTranslation && (l.wait ? now - l.at < WAIT_MAX : !!l.trAt && now - l.trAt < Math.min(4000, 1200 + l.tr.length * 60));
  const alive = (l, now) => (l.wait && now - l.at < WAIT_MAX) || now - l.at < set.holdSec * 1000;
  function shown(now) {
    const ls = lines.filter(l => alive(l, now)), n = Math.max(1, set.lines);
    const i = ls.findIndex(l => unread(l, now));
    return ls.slice(-Math.min(n + EXTRA, Math.max(n, i < 0 ? 0 : ls.length - i)));
  }
  let partial = { id: 0, text: '', stable: '', tr: '' };   // 暫定文字(stable = 已確定的開頭)與預覽翻譯
  let active = false;      // 本分頁是否正在擷取
  let statusText = '';
  const floats = {};       // 網頁內懸浮框 main / tr:{root, body, status, rect, key}
  let pip = null;          // 獨立懸浮視窗 {win, body, status}
  let timer = null, keys = '';
  let ccLines = null;      // YouTube 字幕模式:由 yt-cc.js 依影片時間提供要顯示的句子

  // 給 yt-cc.js 使用(同一個擴充功能的內容腳本共用 isolated world)
  window.__lcCC = {
    set(ls) { ccLines = ls; render(); },
    clear() { if (ccLines) { ccLines = null; render(); } },
    lines() { return Math.max(1, +set.lines || 2); }
  };

  // 設定由背景提供(v1.31.1:網頁裡的程式不直接讀寫設定,設定裡有金鑰與啟動指令)
  const saveCfg = c => { try { chrome.runtime.sendMessage({ type: 'cfgSet', c }).catch(() => {}); } catch {} };
  chrome.runtime.sendMessage({ type: 'cfgGet' }).then(s => { if (s) for (const k in DEF) if (s[k] !== undefined) set[k] = s[k]; render(); }).catch(() => {});
  chrome.runtime.onMessage.addListener(m => {
    if (m.type !== 'cfgChange') return;
    const c = m.c;
    for (const k in c) if (k in DEF) set[k] = c[k].newValue;
    // 設定頁按了重設位置
    if ('floatRect' in c && !c.floatRect.newValue && floats.main) floats.main.rect = null;
    if ('floatRect2' in c && !c.floatRect2.newValue && floats.tr) floats.tr.rect = null;
    if ('displayMode' in c && set.displayMode === 'float') closePip();
    render();
  });

  chrome.runtime.onMessage.addListener(m => {
    if (m.type === 'state') {
      active = m.state.status === 'running' || m.state.status === 'connecting';
      statusText = m.state.status === 'running' ? '' : (active ? m.state.text : '');
      if (!active) { lines = []; clearPartial(); closePip(); }
      render();
    } else if (m.type === 'entry') {
      // 停止字幕後才送到的最後一句(服務收尾、翻譯較慢)不再顯示,避免沒開字幕時跳出懸浮框
      if (!active) return;
      lines.push({ id: m.entry.id, text: m.entry.text, tr: m.entry.tr, at: Date.now(), wait: !m.entry.tr });
      if (lines.length > 10) lines.shift();
      // 正式字幕還沒翻好前,先沿用預覽翻譯,畫面不會突然少一行
      const last = lines[lines.length - 1];
      if (!last.tr && partial.id === m.entry.id && partial.tr) { last.tr = partial.tr; last.preview = true; }
      // 下一句的暫定文字可能比這句先到(v2.2.0):只清掉這一句的,不要把下一句也清掉
      if (!(partial.id > m.entry.id)) clearPartial();
      render();
    } else if (m.type === 'entry-merge') {
      // 斷句:同一句被停頓切成好幾段,合併成第一段
      let x = lines.find(l => l.id === m.id);
      if (!x) {   // 第一段已經超過停留時間不在畫面上:補回來,不然合併後的整句都不會顯示
        if (!active) return;
        x = { id: m.id }; const i = lines.findIndex(l => l.id > m.id);
        lines.splice(i < 0 ? lines.length : i, 0, x);
      }
      // 整句的譯文出來前,先留著各段的預覽翻譯
      const pre = lines.filter(l => l === x || m.drop.includes(l.id)).map(l => l.tr).filter(Boolean).join('');
      Object.assign(x, { text: m.text, tr: pre || null, preview: !!pre, at: Date.now(), wait: true, trAt: 0 });
      lines = lines.filter(l => !m.drop.includes(l.id));
      render();
    } else if (m.type === 'entry-update') {
      const x = lines.find(l => l.id === m.id);
      if (x) { x.tr = m.tr; x.preview = x.wait = false; if (m.fix) x.text = m.fix; x.at = Date.now(); x.trAt = m.tr ? x.at : 0; render(); }   // 校正模式以校正後原文顯示
    } else if (m.type === 'partial') {
      if (m.id !== partial.id) partial = { id: m.id, text: '', stable: '', tr: '' };
      partial.text = m.text || '';
      partial.stable = m.stable || '';
      if (!partial.text) partial.tr = '';
      render();
    } else if (m.type === 'partial-tr') {
      if (m.id === partial.id) { partial.tr = m.text; render(); }
    } else if (m.type === 'notice') {
      statusText = m.text; render();
      setTimeout(() => { if (statusText === m.text) { statusText = ''; render(); } }, 6000);
    }
  });

  function clearPartial() { partial = { id: partial.id, text: '', stable: '', tr: '' }; }

  // 頁面重新整理後若仍在擷取本分頁,恢復顯示
  chrome.runtime.sendMessage({ type: 'contentHello' }).then(r => {
    if (!r || !r.mine) return;
    active = r.state.status === 'running' || r.state.status === 'connecting';
    statusText = r.state.status === 'running' ? '' : r.state.text;
    render();
  }).catch(() => {});

  // Alt+Shift+P:開關獨立懸浮視窗(需要在網頁上的按鍵才能開 PiP)
  addEventListener('keydown', e => {
    if (e.altKey && e.shiftKey && !e.ctrlKey && e.code === 'KeyP' && active) {
      e.preventDefault(); e.stopPropagation();
      pip ? closePip() : openPip();
    }
  }, true);

  // ---------- 網頁內懸浮框 ----------
  function btn(text, title, fn) {
    const b = document.createElement('button');
    b.textContent = text; b.title = title;
    b.addEventListener('mousedown', e => e.stopPropagation());
    b.addEventListener('click', e => { e.stopPropagation(); fn(); });
    return b;
  }

  // name:main = 合併框或「原文」框;tr = 分開模式的「譯文」框
  function ensureFloat(name) {
    if (floats[name]) return floats[name];
    const key = name === 'main' ? 'floatRect' : 'floatRect2';
    const root = document.createElement('div');
    root.className = 'lc-float';
    const head = document.createElement('div');
    head.className = 'lc-head';
    const title = document.createElement('span');
    title.className = 'lc-title';
    const f = { root, key, rect: null, title };
    head.append(title,
      btn('⧉', '開啟獨立懸浮視窗(可拖到瀏覽器外,Alt+Shift+P)', () => openPip()),
      btn('↺', '重設位置與大小', () => { f.rect = null; saveCfg({ [key]: null }); place(f); }),
      btn('✕', '隱藏字幕(Alt+Shift+V 再次顯示)', () => saveCfg({ overlay: false })));
    f.status = document.createElement('div');
    f.status.className = 'lc-status';
    f.body = document.createElement('div');
    f.body.className = 'lc-body';
    root.append(head, f.status, f.body);
    root.addEventListener('mousedown', e => drag(f, e, 'move'));
    // 四個角都能縮放(v1.31.3;以前只有右下角)
    for (const corner of ['nw', 'ne', 'sw', 'se']) {
      const grip = document.createElement('div');
      grip.className = 'lc-grip lc-grip-' + corner; grip.title = '拖曳調整大小';
      grip.addEventListener('mousedown', e => { e.stopPropagation(); drag(f, e, corner); });
      root.appendChild(grip);
    }
    floats[name] = f;
    return f;
  }
  document.addEventListener('fullscreenchange', () => Object.values(floats).forEach(place));
  addEventListener('resize', () => Object.values(floats).forEach(place));

  function pickVideo() {
    let best = null, area = 0;
    for (const v of document.querySelectorAll('video')) {
      const r = v.getBoundingClientRect();
      const a = r.width * r.height;
      if (a > area && r.width > 160 && r.height > 90) { best = v; area = a; }
    }
    return best;
  }

  function defaultRect(f) {
    const v = pickVideo();
    const r = v ? v.getBoundingClientRect() : { left: 0, top: 0, width: innerWidth, height: innerHeight };
    const w = Math.max(320, r.width * 0.8);
    const split = set.layout === 'split';
    const h = Math.max(60, (+set.fontSize || 26) * (split ? 1.6 : 2.6) * Math.max(1, set.lines) + 20);
    // 分開模式:譯文框在下、原文框在它上方
    const y = r.top + r.height * 0.95 - h - (split && f.key === 'floatRect' ? h + 6 : 0);
    return { x: r.left + (r.width - w) / 2, y, w, h };
  }

  const MIN_W = 200, MIN_H = 40, TOP = 24;   // 最小寬高;上方保留工具列空間
  function clampRect(r) {
    const w = Math.min(Math.max(MIN_W, r.w), innerWidth), h = Math.min(Math.max(MIN_H, r.h), innerHeight);
    return { w, h, x: Math.min(Math.max(0, r.x), innerWidth - w), y: Math.min(Math.max(TOP, r.y), innerHeight - h) };
  }

  // 拖曳 corner(nw / ne / sw / se)那個角:對角固定不動,碰到最小寬高或視窗邊緣就停住
  function sizeRect(r, corner, dx, dy) {
    const fit = (v, min, max) => Math.max(min, Math.min(v, max));
    const right = r.x + r.w, bottom = r.y + r.h;
    const w = corner[1] === 'w' ? fit(r.w - dx, MIN_W, right) : fit(r.w + dx, MIN_W, innerWidth - r.x);
    const h = corner[0] === 'n' ? fit(r.h - dy, MIN_H, bottom - TOP) : fit(r.h + dy, MIN_H, innerHeight - r.y);
    return { w, h, x: corner[1] === 'w' ? right - w : r.x, y: corner[0] === 'n' ? bottom - h : r.y };
  }

  function place(f) {
    if (!f || !f.root.isConnected) return;
    const host = document.fullscreenElement || document.documentElement;
    if (f.root.parentNode !== host) host.appendChild(f.root);
    if (!f.rect) {
      const s = set[f.key];   // 存的是視窗比例,換螢幕或視窗大小也能維持相對位置
      f.rect = s ? { x: s.x * innerWidth, y: s.y * innerHeight, w: s.w * innerWidth, h: s.h * innerHeight } : defaultRect(f);
    }
    f.rect = clampRect(f.rect);
    Object.assign(f.root.style, { left: f.rect.x + 'px', top: f.rect.y + 'px', width: f.rect.w + 'px', height: f.rect.h + 'px' });
  }

  // mode:move 移動 / nw、ne、sw、se 從那個角縮放
  function drag(f, e, mode) {
    if (e.button !== 0) return;
    e.preventDefault();
    const sx = e.clientX, sy = e.clientY, r0 = { ...f.rect };
    f.root.classList.add('lc-dragging');
    const move = ev => {
      const dx = ev.clientX - sx, dy = ev.clientY - sy;
      f.rect = mode === 'move' ? { ...r0, x: r0.x + dx, y: r0.y + dy } : sizeRect(r0, mode, dx, dy);
      place(f);
    };
    const up = () => {
      removeEventListener('mousemove', move, true); removeEventListener('mouseup', up, true);
      f.root.classList.remove('lc-dragging');
      const r = f.rect;
      saveCfg({ [f.key]: { x: r.x / innerWidth, y: r.y / innerHeight, w: r.w / innerWidth, h: r.h / innerHeight } });
    };
    addEventListener('mousemove', move, true); addEventListener('mouseup', up, true);
  }

  // ---------- 獨立懸浮視窗 ----------
  const PIP_CSS = `
    html, body { margin: 0; height: 100%; background: #000; overflow: hidden; }
    body { display: flex; flex-direction: column; }
    .lc-status { padding: 2px 8px; background: rgba(180,90,0,.85); color: #fff; font-size: 12px; }
    .lc-body { flex: 1; display: flex; flex-direction: column; justify-content: flex-end; align-items: center; gap: 4px; padding: 6px 10px; overflow: hidden; }
    .lc-line { text-align: center; line-height: 1.35; word-break: break-word; max-width: 100%; }
    .lc-partial .lc-src, .lc-preview { font-style: italic; }`;

  async function openPip() {
    if (pip) { pip.win.focus(); return; }
    if (!window.documentPictureInPicture) { flash('此瀏覽器不支援獨立懸浮視窗(需 Chrome 116 以上)'); return; }
    try {
      const win = await documentPictureInPicture.requestWindow({ width: set.pipW || 640, height: set.pipH || 170 });
      win.document.title = '即時字幕';
      const st = win.document.createElement('style'); st.textContent = PIP_CSS;
      win.document.head.appendChild(st);
      const status = win.document.createElement('div'); status.className = 'lc-status';
      const body = win.document.createElement('div'); body.className = 'lc-body';
      win.document.body.append(status, body);
      win.addEventListener('pagehide', () => {
        saveCfg({ pipW: win.innerWidth, pipH: win.innerHeight });
        pip = null; render();
      });
      pip = { win, body, status };
      render();
    } catch (e) {
      flash('無法開啟懸浮視窗:' + e.message + '(請點一下網頁或字幕框上的 ⧉ 按鈕)');
    }
  }

  function closePip() {
    if (pip) { try { pip.win.close(); } catch {} pip = null; }
  }

  function flash(text) {
    statusText = text; render();
    setTimeout(() => { if (statusText === text) { statusText = ''; render(); } }, 5000);
  }

  // ---------- 繪製 ----------
  const FONT_STACK = '"Noto Sans TC", "Microsoft JhengHei", "Yu Gothic UI", "Meiryo", sans-serif';

  function hexA(hex, a) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    const n = m ? parseInt(m[1], 16) : 0;
    return `rgba(${n >> 16 & 255},${n >> 8 & 255},${n & 255},${a})`;
  }

  // 描邊:用 8 個方向的陰影,寬度 0 時只留柔和陰影
  function outline() {
    const w = Math.max(0, +set.outlineWidth || 0), c = set.outlineColor || '#000';
    if (!w) return '0 1px 3px rgba(0,0,0,.6)';
    const d = [];
    for (let a = 0; a < 8; a++) {
      const r = a * Math.PI / 4;
      d.push(`${(Math.cos(r) * w).toFixed(1)}px ${(Math.sin(r) * w).toFixed(1)}px 0 ${c}`);
    }
    return d.join(',');
  }

  function el(doc, cls, text, size, color) {
    const d = doc.createElement('div');
    d.className = cls; d.textContent = text;
    if (size) d.style.fontSize = size + 'px';
    if (color) d.style.color = color;
    return d;
  }

  // part:all = 原文+譯文、src = 只有原文、tr = 只有譯文
  function fill(target, doc, inPip, part = 'all') {
    const now = Date.now();
    const fs = +set.fontSize || 26, os = part === 'src' ? fs : Math.round(fs * 0.75);
    const bg = inPip ? '' : hexA(set.bgColor, set.bgOpacity);
    const wantSrc = part !== 'tr' && set.showOriginal, wantTr = part !== 'src' && set.showTranslation;
    target.body.textContent = '';
    target.body.style.fontFamily = set.fontFamily ? `"${set.fontFamily}", ${FONT_STACK}` : FONT_STACK;
    target.body.style.textShadow = outline();
    if (!inPip && set.displayMode === 'pip' && part !== 'tr') {
      const h = el(doc, 'lc-line lc-hint', '⧉ 點這裡開啟獨立懸浮視窗(Alt+Shift+P)', 14);
      h.style.background = bg;
      h.addEventListener('mousedown', e => e.stopPropagation());
      h.addEventListener('click', () => openPip());
      target.body.appendChild(h);
    }
    const keep = ccLines || shown(now);
    for (const l of keep) {
      const g = doc.createElement('div');
      g.className = 'lc-line'; g.style.background = bg;
      const src = wantSrc || (part === 'all' && !l.tr);
      if (src) g.appendChild(el(doc, 'lc-src', l.text, wantTr && l.tr ? os : fs, set.srcColor));
      if (wantTr && l.tr) {
        const t = el(doc, 'lc-tr' + (l.preview ? ' lc-preview' : ''), l.tr, fs, set.trColor);
        if (set.trBold) t.style.fontWeight = '600';
        g.appendChild(t);
      }
      if (g.childElementCount) target.body.appendChild(g);
    }
    if (!ccLines && set.showPartial && partial.text) {
      const g = doc.createElement('div');
      g.className = 'lc-line lc-partial'; g.style.background = bg;
      if (part !== 'tr') {
        // 已確定的開頭用原文顏色,後面還在變的部分用灰色
        const p = el(doc, 'lc-src', '', os);
        const st = partial.text.startsWith(partial.stable) ? partial.stable : '';
        const a = doc.createElement('span'); a.textContent = st; a.style.color = set.srcColor;
        const b = doc.createElement('span'); b.textContent = partial.text.slice(st.length); b.style.color = set.partialColor;
        p.append(a, b);
        g.appendChild(p);
      }
      if (wantTr && partial.tr) g.appendChild(el(doc, 'lc-tr lc-preview', partial.tr, part === 'tr' ? fs : os, set.partialColor));
      if (g.childElementCount) target.body.appendChild(g);
    }
    target.status.textContent = statusText || '';
    target.status.style.display = statusText ? '' : 'none';
  }

  // 字幕放不下時(v2.2.0):先一起縮小字級(最小 60%),還是放不下才拿掉最舊的句子;以前超出的部分會直接被切掉
  function fit(body) {
    const over = () => [...body.children].reduce((a, c) => a + c.offsetHeight + 4, 0) > body.clientHeight;
    if (!body.clientHeight || !over()) return;
    const t = [...body.querySelectorAll('.lc-src, .lc-tr')].map(e => [e, parseFloat(e.style.fontSize)]);
    for (const k of [.9, .8, .7, .6]) {
      for (const [e, s] of t) e.style.fontSize = Math.max(Math.min(s, 11), s * k) + 'px';
      if (!over()) return;
    }
    while (body.querySelectorAll('.lc-line').length > 1 && over()) body.querySelector('.lc-line').remove();
  }

  function render() {
    const show = active && set.overlay;
    if (!show) {
      Object.values(floats).forEach(f => f.root.remove());
      closePip();
      clearInterval(timer); timer = null;
      return;
    }
    if (!timer) timer = setInterval(prune, 700);
    if (pip) {
      Object.values(floats).forEach(f => f.root.remove());
      fill(pip, pip.win.document, true);
      fit(pip.body);
      return;
    }
    const split = set.layout === 'split';
    const main = ensureFloat('main');
    main.title.textContent = split ? '原文(拖曳移動)' : '字幕(拖曳移動)';
    if (!main.root.isConnected) (document.fullscreenElement || document.documentElement).appendChild(main.root);
    fill(main, document, false, split ? 'src' : 'all');
    place(main);
    fit(main.body);
    if (split) {
      const tr = ensureFloat('tr');
      tr.title.textContent = '譯文(拖曳移動)';
      if (!tr.root.isConnected) (document.fullscreenElement || document.documentElement).appendChild(tr.root);
      fill(tr, document, false, 'tr');
      place(tr);
      fit(tr.body);
    } else if (floats.tr) {
      floats.tr.root.remove();
    }
  }

  function prune() {
    if (ccLines) return;
    const now = Date.now(), n = lines.length;
    lines = lines.filter(l => alive(l, now));
    const k = shown(now).map(l => l.id).join();   // 看完的句子要收掉
    if (lines.length !== n || k !== keys) render();
    keys = k;
  }
})();
