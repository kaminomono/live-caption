// 直播即時字幕 - YouTube 頁面內(MAIN world)的字幕攔截
// YouTube 的字幕檔需要播放器產生的驗證碼(PoToken),外部直接下載只會拿到空白;
// 所以讓播放器自己載入字幕軌,再從它的 fetch / XHR 回應讀取 json3 內容。
(() => {
  if (window.__lcHook) return;
  window.__lcHook = true;

  const cache = new Map();   // "videoId|lang|kind|tlang" → json3 文字

  function keyOf(url) {
    const q = new URL(url, location.href).searchParams;
    return [q.get('v') || '', q.get('lang') || '', q.get('kind') || '', q.get('tlang') || ''].join('|');
  }

  function store(url, text) {
    if (!text || !/\/api\/timedtext/.test(url)) return;
    const key = keyOf(url);
    cache.set(key, text);
    if (cache.size > 30) cache.delete(cache.keys().next().value);
    window.postMessage({ __lcEvt: 'timedtext', key }, location.origin);
  }

  const origFetch = window.fetch;
  window.fetch = async function (input) {
    const res = await origFetch.apply(this, arguments);
    try {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      if (url.includes('/api/timedtext')) res.clone().text().then(t => store(url, t)).catch(() => {});
    } catch {}
    return res;
  };

  const origOpen = XMLHttpRequest.prototype.open, origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__lcUrl = String(url || '');
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    if (this.__lcUrl && this.__lcUrl.includes('/api/timedtext')) {
      this.addEventListener('load', () => {
        try {
          const body = (this.responseType === '' || this.responseType === 'text') ? this.responseText
            : typeof this.response === 'string' ? this.response : JSON.stringify(this.response);
          store(this.__lcUrl, body);
        } catch {}
      });
    }
    return origSend.apply(this, arguments);
  };

  const player = () => document.getElementById('movie_player');
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // 播放器字幕模組載入後才拿得到字幕軌清單,最多等 3 秒
  async function trackList(p) {
    for (let i = 0; i < 15; i++) {
      try {
        const l = p.getOption('captions', 'tracklist', { includeAsr: true });
        if (l && l.length) return l;
      } catch {}
      try { p.loadModule('captions'); } catch {}
      await sleep(200);
    }
    return [];
  }

  let saved = null;   // 開啟前的字幕狀態,停止時還原

  const handlers = {
    info() {
      const p = player();
      const pr = p && p.getPlayerResponse ? p.getPlayerResponse() : null;
      if (!pr) return { ok: false, error: '找不到 YouTube 播放器' };
      const tracks = (pr.captions?.playerCaptionsTracklistRenderer?.captionTracks || []).map(t => ({
        lang: t.languageCode, kind: t.kind || '', vssId: t.vssId || '',
        name: t.name?.simpleText || (t.name?.runs || []).map(r => r.text).join('')
      }));
      const vd = pr.videoDetails || {};
      return { ok: true, videoId: vd.videoId, title: vd.title, isLive: !!vd.isLive, tracks };
    },

    async enable({ lang, kind }) {
      const p = player();
      if (!p) return { ok: false, error: '找不到 YouTube 播放器' };
      if (!saved) {
        let on = false, track = null;
        try { track = p.getOption('captions', 'track'); on = !!(track && track.languageCode); } catch {}
        saved = { on, track };
      }
      const list = await trackList(p);
      const want = list.find(t => t.languageCode === lang && ((t.kind === 'asr') === (kind === 'asr')) && !t.translationLanguage);
      if (!want) return { ok: false, error: '播放器找不到這個字幕軌' };
      p.setOption('captions', 'track', want);
      return { ok: true };
    },

    get({ videoId, lang, kind }) {
      return { ok: true, text: cache.get([videoId, lang, kind, ''].join('|')) || null };
    },

    restore() {
      const p = player();
      if (!p || !saved) return { ok: true };
      try {
        if (saved.on && saved.track) p.setOption('captions', 'track', saved.track);
        else p.unloadModule('captions');
      } catch {}
      saved = null;
      return { ok: true };
    }
  };

  // 與擴充功能內容腳本(isolated world)以 postMessage 溝通
  window.addEventListener('message', async e => {
    if (e.source !== window || !e.data || !e.data.__lcReq) return;
    const { __lcReq: id, cmd, args } = e.data;
    let res;
    try { res = handlers[cmd] ? await handlers[cmd](args || {}) : { ok: false, error: 'unknown ' + cmd }; }
    catch (err) { res = { ok: false, error: String(err && err.message || err) }; }
    window.postMessage({ __lcRes: id, res }, location.origin);
  });

  // YouTube 換頁(SPA)通知
  document.addEventListener('yt-navigate-finish', () => window.postMessage({ __lcEvt: 'navigate' }, location.origin));
})();
