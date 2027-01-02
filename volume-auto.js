// 固定音量:直接在網頁裡調整影片的聲音(v2.6.0),每個頁面的所有框架都會載入
// 不用擷取分頁,所以開啟影片就能自動套用(擷取分頁要先點擴充功能圖示)。要不要套用由背景依「頻道 > 網站 > 所有網頁」決定
//   影片 → 抵消網頁音量滑桿 → leveler-worklet.js(跟擷取時用的是同一個)→ 放回網頁音量 → 喇叭
// 接上之後就不能拆開(瀏覽器的限制),所以真的要套用時才接;關閉只是回到原本的音量
// 不能處理的:別的網域而且沒有開放的影片檔(接上會變成沒有聲音)、有版權保護的影片、網頁自己已經在處理聲音的 → 改由擷取分頁處理
(() => {
  if (window.__lcVol) return;
  const SHORT = 60;                // 「所有網頁」只處理影片和直播:比這短的(秒)不套用
  const seen = new Set();          // 播放過的影片
  const its = new Map();           // 已經接上的影片 → { pre, lev, post, lufs, gain }
  const bad = new WeakMap();       // 不能處理的影片 → 當時的來源
  let rule = null, askedAt = '', seq = 0, ctx = null, mod = null, waiting = false;

  const alive = () => { try { return !!chrome.runtime.id; } catch { return false; } };
  const srcOf = v => v.srcObject ? 'stream' : v.currentSrc || v.src || '';
  // 這支影片能不能接:接了會變成沒有聲音的要先擋下來
  function usable(v) {
    if (v.mediaKeys) return false;
    const s = srcOf(v);
    if (s === 'stream' || /^(blob|data):/.test(s) || v.crossOrigin !== null) return true;
    try { if (new URL(s, location.href).origin !== location.origin) return false; } catch { return false; }
    // 同網域但轉址到別的網域:captureStream 會直接報錯
    try { if (v.captureStream) v.captureStream().getTracks().forEach(t => t.stop()); return true; } catch { return false; }
  }
  const isBad = v => !!(rule && rule.bad) || (bad.has(v) && bad.get(v) === srcOf(v));
  // 同一頁已經套用過的不再看長度:YouTube 影片中間的廣告用的是同一個播放器
  const isShort = v => !!(rule && rule.short) && v.duration < SHORT && (its.get(v) || {}).href !== location.href;
  const wanted = v => !!(rule && rule.level && rule.level.on) && !isShort(v);
  const audible = v => !v.paused && !v.muted && v.volume > 0;

  // 使用者在網頁上調的音量。YouTube 會再依影片的響度調低 video.volume,要看它自己的滑桿才是使用者調的
  function userVol(v) {
    const s = /(^|\.)youtube(-nocookie)?\.com$/.test(location.hostname) && document.querySelector('.ytp-volume-panel');
    const n = s ? Number(s.getAttribute('aria-valuenow')) : NaN;
    return n > 0 && n <= 100 ? n / 100 : v.volume;
  }
  function update(v) {
    const it = its.get(v);
    if (!it) return;
    const on = alive() && wanted(v) && !isBad(v), vol = Math.max(0.01, v.volume), t = ctx.currentTime;
    if (on) it.href = location.href;
    it.pre.gain.setTargetAtTime(1 / vol, t, 0.01);
    it.post.gain.setTargetAtTime(on ? Math.min(1, userVol(v)) : vol, t, 0.01);
    const s = JSON.stringify(on ? rule.level : { on: false });
    if (s !== it.sent) { it.sent = s; it.lev.port.postMessage(JSON.parse(s)); }
  }

  // AudioContext 要能播放(使用者點過網頁、或網站允許自動播放)才接影片,不然影片會沒有聲音
  async function ready() {
    if (!ctx) {
      ctx = new AudioContext();
      ctx.onstatechange = () => { if (its.size && ctx.state !== 'running' && ctx.state !== 'closed') ctx.resume().catch(() => {}); };
    }
    if (!mod) mod = ctx.audioWorklet.addModule(chrome.runtime.getURL('leveler-worklet.js')).then(() => true, () => false);
    if (!await mod) return false;
    if (ctx.state !== 'running') await Promise.race([ctx.resume().catch(() => {}), new Promise(r => setTimeout(r, 300))]);
    if (ctx.state === 'running') return true;
    if (!waiting) {
      waiting = true;
      const go = () => { waiting = false; for (const t of ['pointerdown', 'keydown']) window.removeEventListener(t, go, true); setTimeout(all, 0); };
      for (const t of ['pointerdown', 'keydown']) window.addEventListener(t, go, true);
    }
    return false;
  }
  async function apply(v) {
    if (its.has(v)) return update(v);
    if (!wanted(v) || !audible(v) || isBad(v) || !alive()) return;
    if (!usable(v)) { bad.set(v, srcOf(v)); return; }
    if (!await ready() || its.has(v) || !wanted(v)) return;
    try {
      const src = ctx.createMediaElementSource(v), pre = ctx.createGain(), post = ctx.createGain(), 
        lev = new AudioWorkletNode(ctx, 'loudness-leveler', { channelCount: 2, channelCountMode: 'explicit' });   // 單聲道也當雙聲道量,跟擷取分頁時一致
      const it = { pre, post, lev };
      pre.gain.value = 1 / Math.max(0.01, v.volume); post.gain.value = Math.max(0.01, v.volume);
      lev.port.onmessage = e => { it.lufs = e.data.lufs; it.gain = e.data.gain; };
      src.connect(pre); pre.connect(lev); lev.connect(post); post.connect(ctx.destination);
      its.set(v, it);
      update(v);
    } catch { bad.set(v, srcOf(v)); }   // 網頁自己已經接走了
  }
  const all = () => { for (const v of seen) { if (!v.isConnected && v.paused && !its.has(v)) seen.delete(v); else apply(v); } };

  // 問背景要不要套用;換網址、設定改變時重新問
  async function ask() {
    const my = ++seq;
    askedAt = location.href;
    const r = await chrome.runtime.sendMessage({ type: 'levelPage' }).catch(() => null);
    if (my !== seq || !r || !r.ok) return;
    rule = r; all();
    if (r.again) setTimeout(() => { if (my === seq) ask(); }, 3000);   // 頁面上還讀不到頻道
  }
  function onMedia(e) {
    const v = e.target;
    if (!(v instanceof HTMLVideoElement) || !alive()) return;
    if (e.type === 'playing') seen.add(v);
    if (!seen.has(v)) return;
    // 已經接上的影片換成不能處理的來源:會沒有聲音。記住這個網站,重新整理後改用擷取分頁
    if (e.type === 'loadedmetadata' && its.has(v) && !usable(v)) {
      chrome.runtime.sendMessage({ type: 'levelBad' }).catch(() => {});
      toast('固定音量不能處理這支影片,影片會沒有聲音。請重新整理網頁;之後這個網站改成點一下擴充功能圖示才套用。');
      return;
    }
    if (location.href !== askedAt) ask(); else apply(v);
  }
  for (const t of ['playing', 'volumechange', 'loadedmetadata', 'durationchange']) document.addEventListener(t, onMedia, true);
  for (const v of document.querySelectorAll('video')) if (!v.paused) onMedia({ type: 'playing', target: v });
  // YouTube 滑桿的數字比 volumechange 晚一點更新;擴充功能重新載入後,留在頁面上的這一份回到原本的音量
  setInterval(() => { for (const v of its.keys()) update(v); }, 1000);

  function toast(text) {
    const d = document.createElement('div');
    d.textContent = text;
    d.style.cssText = 'all:initial;position:fixed;left:50%;top:20px;transform:translateX(-50%);z-index:2147483647;max-width:80vw;padding:10px 16px;border-radius:8px;background:#242424;color:#ffb74d;font:14px/1.5 "Microsoft JhengHei",sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.5)';
    (document.body || document.documentElement).append(d); setTimeout(() => d.remove(), 12000);
  }

  // 給背景用(executeScript 在每個框架各呼叫一次)
  window.__lcVol = {
    ask() { if (seen.size) return ask(); },
    // 這個框架最主要的影片的狀態:ok 調整中 / wait 播放後套用 / short 太短不套用 / bad 不能處理;沒有影片回傳 null
    info() {
      const list = [...new Set([...seen, ...document.querySelectorAll('video')])].filter(v => v.isConnected || !v.paused);
      if (!list.length) return null;
      const area = v => v.clientWidth * v.clientHeight, best = list.sort((a, b) => audible(b) - audible(a) || its.has(b) - its.has(a) || area(b) - area(a))[0];
      const it = its.get(best), on = wanted(best);
      const state = isBad(best) || (!it && srcOf(best) && !usable(best)) ? 'bad' : on && it ? 'ok' : on || !rule ? 'wait' : isShort(best) ? 'short' : 'off';
      return { state, play: audible(best), area: area(best), lufs: it && it.lufs, gain: it && it.gain };
    }
  };
})();
