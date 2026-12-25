// 直播即時字幕 - YouTube 影片字幕模式
// 影片(非直播)有字幕時,直接讀取播放器的字幕軌:重組成完整句子 → 從播放位置往後分批先翻譯 → 依影片時間同步顯示
(() => {
  if (window.__lcCCLoaded) return;
  window.__lcCCLoaded = true;

  const AHEAD = 150;          // 往後先翻譯幾秒
  const BATCH = 4;            // 每批翻譯句數
  const HIDE_ID = 'lc-hide-native-cc';

  let seq = 0;
  const wait = new Map();
  let cc = null;              // {videoId, lang, kind, segs, job}
  let tick = null;
  let hideNative = true;

  // ---------- 與頁面內 yt-hook.js 溝通 ----------
  function call(cmd, args, timeout = 6000) {
    return new Promise(res => {
      const id = 'lc' + (++seq);
      const to = setTimeout(() => { wait.delete(id); res({ ok: false, error: '頁面沒有回應(請重新整理 YouTube 頁面)' }); }, timeout);
      wait.set(id, r => { clearTimeout(to); res(r); });
      window.postMessage({ __lcReq: id, cmd, args }, location.origin);
    });
  }
  window.addEventListener('message', e => {
    if (e.source !== window || !e.data) return;
    if (e.data.__lcRes && wait.has(e.data.__lcRes)) { wait.get(e.data.__lcRes)(e.data.res); wait.delete(e.data.__lcRes); }
    if (e.data.__lcEvt === 'navigate' && cc) {
      // 換影片:停止目前字幕,交給 background 判斷新影片要用字幕還是音訊
      const old = cc.videoId;
      setTimeout(async () => {
        const info = await call('info');
        if (cc && info.ok && info.videoId !== old) { stopCC(false); chrome.runtime.sendMessage({ type: 'ccNavigate' }).catch(() => {}); }
      }, 800);
    }
  });

  chrome.runtime.sendMessage({ type: 'cfgGet' }).then(s => { if (s) { hideNative = !!s.ccHideNative; applyHide(); } }).catch(() => {});
  chrome.runtime.onMessage.addListener(m => {
    if (m.type === 'cfgChange' && m.c.ccHideNative) { hideNative = m.c.ccHideNative.newValue; applyHide(); }
  });

  function applyHide() {
    let st = document.getElementById(HIDE_ID);
    if (cc && hideNative) {
      if (!st) {
        st = document.createElement('style'); st.id = HIDE_ID;
        st.textContent = '.ytp-caption-window-container, .caption-window { display: none !important; }';
        document.documentElement.appendChild(st);
      }
    } else if (st) st.remove();
  }

  // ---------- 字幕解析 ----------
  const SPACED = /^(en|es|fr|de|it|pt|ru|id|vi|nl|tr|pl|uk)/;

  // 人工字幕:每個事件就是一句
  function parseManual(events) {
    const out = [];
    for (const e of events) {
      if (!e.segs) continue;
      const text = e.segs.map(s => s.utf8 || '').join('').replace(/\s*\n\s*/g, ' ').trim();
      if (!text) continue;
      out.push({ start: e.tStartMs / 1000, end: (e.tStartMs + (e.dDurationMs || 2000)) / 1000, text });
    }
    return out;
  }

  // 自動字幕:沒有標點、切得很碎,依每個字詞的時間重組成句子
  function parseAsr(events, lang) {
    const words = [];
    for (const e of events) {
      if (!e.segs || e.aAppend) continue;
      for (const s of e.segs) {
        const w = s.utf8 || '';
        if (!w.trim()) continue;
        words.push({ t: (e.tStartMs + (s.tOffsetMs || 0)) / 1000, w });
      }
    }
    words.sort((a, b) => a.t - b.t);
    const spaced = SPACED.test(lang);
    const maxLen = spaced ? 110 : 38;
    const out = [];
    let cur = [];
    const flush = next => {
      if (!cur.length) return;
      const text = cur.map(x => x.w).join('').replace(/\s+/g, ' ').trim();
      const last = cur[cur.length - 1].t;
      if (text) out.push({ start: cur[0].t, end: Math.min(next ?? last + 1.5, last + 1.5), text });
      cur = [];
    };
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (cur.length) {
        const prev = cur[cur.length - 1];
        const len = cur.reduce((n, x) => n + x.w.length, 0);
        // 停頓 0.9 秒、句子過長、超過 10 秒或遇到句尾標點就斷句
        if (w.t - prev.t > 0.9 || len >= maxLen || w.t - cur[0].t > 10 || /[。！？!?.]$/.test(prev.w.trim())) flush(w.t);
      }
      cur.push(w);
    }
    flush(null);
    return out;
  }

  function parse(text, kind, lang) {
    let j;
    try { j = JSON.parse(text); } catch { return null; }
    const ev = j.events || [];
    const segs = kind === 'asr' ? parseAsr(ev, lang) : parseManual(ev);
    segs.sort((a, b) => a.start - b.start);
    segs.forEach((s, i) => { s.id = i + 1; s.tr = null; s.fix = ''; s.pending = false; });
    return segs;
  }

  // 等播放器載入字幕軌並被 yt-hook.js 攔截到(最多 10 秒)
  async function fetchTrack(videoId, lang, kind) {
    let r = await call('get', { videoId, lang, kind });
    if (r.ok && r.text) return r.text;
    const en = await call('enable', { lang, kind });
    if (!en.ok) throw new Error(en.error);
    for (let i = 0; i < 50; i++) {
      await new Promise(x => setTimeout(x, 200));
      r = await call('get', { videoId, lang, kind });
      if (r.ok && r.text) return r.text;
    }
    throw new Error('讀取字幕逾時(播放器沒有載入字幕軌)');
  }

  const video = () => document.querySelector('#movie_player video') || document.querySelector('video');

  // ---------- 開始 / 停止 ----------
  async function startCC(videoId, lang, kind) {
    stopCC(false);
    const text = await fetchTrack(videoId, lang, kind);
    const segs = parse(text, kind, lang);
    if (!segs || !segs.length) throw new Error('字幕內容是空的或格式無法解析');
    cc = { videoId, lang, kind, segs, job: Date.now() };
    applyHide();
    tick = setInterval(show, 150);
    pump(cc.job);
    return { ok: true, count: segs.length };
  }

  function stopCC(restore = true) {
    clearInterval(tick); tick = null;
    if (cc) { cc.job = 0; cc = null; }
    applyHide();
    if (window.__lcCC) window.__lcCC.clear();
    if (restore) call('restore');
  }

  // 依影片時間顯示目前的句子
  let lastSig = '';
  function show() {
    const v = video();
    if (!cc || !v || !window.__lcCC) return;
    const t = v.currentTime;
    const n = window.__lcCC.lines();
    const act = cc.segs.filter(s => s.start <= t && t < s.end + 0.3).slice(-n);
    const sig = act.map(s => s.id + ':' + (s.tr ? 1 : 0)).join(',');
    if (sig === lastSig) return;
    lastSig = sig;
    window.__lcCC.set(act.map(s => ({ id: s.id, text: s.fix || s.text, tr: s.tr })));
  }

  // 從播放位置往後分批翻譯;拖動進度條後自動改翻新位置
  async function pump(job) {
    while (cc && cc.job === job) {
      const v = video();
      const t = v ? v.currentTime : 0;
      const need = cc.segs.filter(s => s.tr === null && !s.pending && s.end >= t - 2 && s.start <= t + AHEAD).slice(0, BATCH);
      if (!need.length) { await new Promise(r => setTimeout(r, 500)); continue; }
      need.forEach(s => s.pending = true);
      const items = need.map(s => ({
        id: s.id, text: s.text, start: s.start, end: s.end,
        prev: cc.segs.slice(Math.max(0, s.id - 4), s.id - 1).filter(p => p.tr).map(p => ({ src: p.fix || p.text, tr: p.tr }))
      }));
      let r = null;
      // 背景休眠或重新啟動時訊息會中斷:稍等再送,連續 3 次都沒回應才停止(v1.31.1)
      for (let i = 0; i < 3 && !r && cc && cc.job === job; i++) {
        if (i) await new Promise(x => setTimeout(x, 1000));
        try { r = await chrome.runtime.sendMessage({ type: 'ccTranslate', lang: cc.lang, items }); } catch { r = null; }
      }
      if (!cc || cc.job !== job) return;
      if (!r || r.stop) { stopCC(); return; }
      for (const x of r.results || []) {
        const s = cc.segs[x.id - 1];
        if (!s) continue;
        s.tr = x.tr || ''; s.fix = x.fix || ''; s.pending = false;
      }
      lastSig = ''; show();
    }
  }

  chrome.runtime.onMessage.addListener((m, sender, reply) => {
    if (m.type === 'ccProbe') { call('info').then(reply); return true; }
    if (m.type === 'ccStart') {
      startCC(m.videoId, m.lang, m.kind).then(reply, e => reply({ ok: false, error: e.message }));
      return true;
    }
    if (m.type === 'ccStop') { stopCC(); reply({ ok: true }); }
  });
})();
