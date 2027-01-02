// 直播即時字幕 - 背景程式:歷史紀錄、歷史面板、字幕存檔
// 由 background.js 用 importScripts 載入;所有背景檔案共用同一個全域範圍(變數、函式可以直接互相使用)

const HIST_MAX = 3000;

// ---------- 歷史 ----------
let histLock = Promise.resolve();
const histKey = e => e.id + '|' + e.t;   // 服務重新連線後 id 可能重來,加上時間才不會重複
function histUpdate(tabId, fn) {
  histLock = histLock.then(async () => {
    const k = 'hist_' + tabId, qk = 'archQ_' + tabId;
    const saving = !!arch && arch.tabId === tabId;
    const got = await chrome.storage.session.get([k, qk]);
    const h = got[k] || [], out = { [k]: h };
    const before = saving ? new Map(h.map(e => [histKey(e), JSON.stringify(e)])) : null;
    fn(h);
    if (saving) {
      // 記下這次新增 / 修改 / 刪除了哪些句子,存檔時只送這些(v1.31.0)
      const q = got[qk] || { n: 0, put: {}, drop: {} };
      q.n++;
      for (const e of h) {
        const x = histKey(e);
        if (before.get(x) !== JSON.stringify(e)) { q.put[x] = q.n; delete q.drop[x]; }
        before.delete(x);
      }
      for (const x of before.keys()) { q.drop[x] = q.n; delete q.put[x]; }
      out[qk] = q;
    }
    if (h.length > HIST_MAX) h.splice(0, h.length - HIST_MAX);   // 只限制面板保留的句數;存檔裡的不會少
    await chrome.storage.session.set(out);
    if (saving) archSchedule();
  }).catch(() => {});
  return histLock;
}

// ---------- 歷史面板:新分頁 / 獨立小視窗(v1.20.0) ----------
// 已經開著就切過去,不重複開;小視窗記住上次的位置與大小
async function openHistory(view) {
  const base = chrome.runtime.getURL('sidepanel.html');
  const url = base + '?view=' + view;
  const open = (await chrome.tabs.query({})).find(t => (t.url || '').startsWith(url));
  if (open) {
    await chrome.tabs.update(open.id, { active: true });
    await chrome.windows.update(open.windowId, { focused: true });
    return { ok: true };
  }
  if (view === 'window') {
    const b = (await chrome.storage.local.get('histWinBounds')).histWinBounds || { width: 440, height: 760 };
    const w = await chrome.windows.create({ url, type: 'popup', focused: true, ...b }).catch(() =>
      chrome.windows.create({ url, type: 'popup', focused: true, width: 440, height: 760 }));   // 上次的位置已不在螢幕上
  } else await chrome.tabs.create({ url });
  return { ok: true };
}
chrome.windows.onBoundsChanged.addListener(async w => {
  if (w.type !== 'popup') return;
  const t = await chrome.tabs.query({ windowId: w.id });
  if (!t.some(x => (x.url || '').startsWith(chrome.runtime.getURL('sidepanel.html?view=window')))) return;
  chrome.storage.local.set({ histWinBounds: { left: w.left, top: w.top, width: w.width, height: w.height } });
});

// ---------- 字幕存檔(v1.20.0) ----------
// 每場字幕依網址分資料夾存成 JSONL(+ SRT),由服務啟動器寫入;有新句子後 15 秒內存一次,停止時馬上存
let arch = null;   // { tabId, rel, name, url, title, startedAt }
let archTimer = null;
const ARCH_SAVE_MS = 15000;

// 網址 → 資料夾:YouTube 影片 ID、Twitch 頻道、TwitCasting 使用者 / 直播 ID;其他網站用「網域\路徑」
function archKey(url) {
  let u;
  try { u = new URL(url); } catch { return ['其他', 'unknown']; }
  const host = u.hostname.replace(/^www\.|^m\./, ''), p = u.pathname.split('/').filter(Boolean);
  if (/(^|\.)youtube\.com$/.test(host) || host === 'youtu.be') {
    const id = host === 'youtu.be' ? p[0] : u.searchParams.get('v') || (/^(live|shorts|embed)$/.test(p[0]) && p[1]);
    if (id) return ['youtube', id];
    return ['youtube', p.join('_') || 'home'];          // 例:/@頻道/live(還沒拿到影片 ID)
  }
  if (/(^|\.)twitch\.tv$/.test(host)) {
    if (p[0] === 'videos' && p[1]) return ['twitch', 'videos_' + p[1]];
    return ['twitch', p[0] || 'home'];
  }
  if (/(^|\.)twitcasting\.tv$/.test(host)) {
    const i = p.indexOf('movie');
    return i > 0 && p[i + 1] ? ['twitcasting', p[0], p[i + 1]] : ['twitcasting', p[0] || 'home'];
  }
  // 其他網站:網域\路徑(查詢參數一般去掉;常見的影片 ID 參數保留)
  let name = p.join('_');
  for (const k of ['v', 'id', 'vid', 'video', 'lv', 'live_id', 'movie']) {
    const v = u.searchParams.get(k);
    if (v) { name += (name ? '_' : '') + k + '-' + v; break; }
  }
  return ['其他', u.hostname, name || 'home'];
}
const archName = t => { const d = new Date(t), z = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`; };

// 開始字幕時:決定這一場的存檔位置、清理過期存檔、讀回同一個網址上一場的紀錄
function archBegin(tabId, url, title, set) {
  clearTimeout(archTimer);
  chrome.storage.session.remove('histPrev_' + tabId);
  if (!set.archiveOn) { arch = null; setState({ arch: null }); return; }
  arch = { tabId, rel: archKey(url), name: archName(Date.now()), url, title, startedAt: Date.now(), since: Date.now(), channel: '' };
  setState({ arch });
  archChannel(arch);
  const dir = (set.archiveDir || '').trim();
  (async () => {
    await nativeCmd({ cmd: 'arch_clean', dir, days: Number(set.archiveDays) || 0 });
    if (!set.archiveLoad) return;
    const r = await nativeCmd({ cmd: 'arch_load', dir, rel: arch.rel, exclude: arch.name });
    if (r.ok && r.entries && r.entries.length) {
      await chrome.storage.session.set({ ['histPrev_' + tabId]: { meta: r.meta || {}, entries: r.entries, file: r.file, cut: r.cut || 0 } });
      broadcast({ type: 'prev-history', tabId });
    }
  })().catch(() => {});
}
// 頻道名稱(v1.21.0,存檔瀏覽頁搜尋用):YouTube 從頁面讀取;Twitch、TwitCasting 用網址裡的頻道;其他網站用網域
async function archChannel(a) {
  if (a.channel) return;
  const k = a.rel;
  if (k[0] === 'twitch' && !/^videos_/.test(k[1])) { a.channel = k[1]; return; }
  if (k[0] === 'twitcasting') { a.channel = k[1]; return; }
  if (k[0] === '其他') { a.channel = k[1]; return; }
  // YouTube(和 Twitch 回放)要讀頁面;頁面還沒載入完成時,之後每次存檔前再試(最多 10 次)
  if ((a.chTries = (a.chTries || 0) + 1) > 10) return;
  const r = await chrome.scripting.executeScript({ target: { tabId: a.tabId }, func: () => {
    const q = s => document.querySelector(s);
    const el = q('ytd-watch-metadata ytd-channel-name a') || q('#owner #channel-name a') || q('ytd-video-owner-renderer #channel-name a')
      || q('h1.tw-title');   // Twitch 回放頁的頻道名稱
    return (el && el.textContent.trim()) || q('span[itemprop="author"] link[itemprop="name"]')?.getAttribute('content') || '';
  } }).catch(() => null);
  const ch = r && r[0] && r[0].result;
  if (ch) a.channel = String(ch).slice(0, 100);
}
// 標題去掉通知數「(1) 」與「 - YouTube」等網站名稱
const archTitle = t => String(t || '').replace(/^\(\d+\)\s*/, '').replace(/\s*[-|]\s*(YouTube|Twitch|TwitCasting|ツイキャス)\s*$/, '').trim();

// 字幕分頁換網址:重新判斷頻道(頻道專用術語,v1.25.0)
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (tabId !== curChan.tabId || !(state.status === 'running' || state.status === 'connecting')) return;
  if (info.url) detectChannel(tabId, info.url);
  // 標題變了(主播改標題、換遊戲):重新讀遊戲分類
  else if (info.title && info.title !== curChan.title) readChan(tabId, tab.url || '', 2).then(c => {
    if (curChan.tabId === tabId) { curChan.title = c.title || info.title; curChan.cat = c.cat || curChan.cat; curChan.game = curGameName(); }
  });
});

// 設定頁「從目前分頁帶入」(v1.26.0):字幕進行中的分頁,沒有的話找最近用過的直播網站分頁
async function chanOfTab() {
  let tab = state.tabId ? await chrome.tabs.get(state.tabId).catch(() => null) : null;
  if (!tab || !/^https?:/.test(tab.url || '')) {
    const ts = await chrome.tabs.query({ url: ['*://*.youtube.com/*', '*://*.twitch.tv/*', '*://twitcasting.tv/*', '*://*.twitcasting.tv/*'] });
    tab = ts.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
  }
  if (!tab) return { ok: false, error: '找不到直播分頁:請先開著直播頁面' };
  const c = await readChan(tab.id, tab.url, 3);
  const game = gameFind(glossary.games, c.cat) || gameFind(glossary.games, c.title);
  return { ok: true, url: tab.url, ...c, game: game ? game.name : '' };
}

// 同一個分頁換到別的影片 / 頻道(YouTube 換頁不會重新載入):這一場先存起來,之後的字幕存到新網址的資料夾
chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (!info.url && !info.title) return;
  await ready;
  if (!arch || arch.tabId !== tabId || (state.status !== 'running' && state.status !== 'connecting')) return;
  if (info.title && !info.url) { arch.title = tab.title || arch.title; return; }
  const rel = archKey(info.url);
  if (rel.join('/') === arch.rel.join('/')) return;
  const old = arch, now = Date.now();
  old.until = now;
  await rvKeepOld(old);   // 之後修正前一部影片的句子時還要用(v2.5.0)
  await archFlush(old).catch(() => {});
  setTimeout(() => archFlush(old).catch(() => {}), 5000);   // 換頁時還在翻譯的最後幾句,翻完再補存
  arch = { tabId, rel, name: archName(now), url: info.url, title: tab.title || '', startedAt: now, since: now, channel: '' };
  await setState({ arch, title: tab.title || state.title });
  archChannel(arch);
});
function archSchedule() {
  if (!archTimer) archTimer = setTimeout(() => { archTimer = null; archFlush(arch, true); }, ARCH_SAVE_MS);
}
// 只把上次存檔後有變動的句子交給 archive.py 併進檔案(v1.31.0;以前每次用面板保留的最新 3000 句重寫整個檔案,長直播的前段會不見)
// 一次只跑一個:兩個啟動器同時改同一個檔案會互相蓋掉。part = 定時存檔:還在翻譯的句子留到下次,檔案就不用改已經寫好的部分
let archLock = Promise.resolve();
function archFlush(a = arch, part = false) {
  if (a === arch) { clearTimeout(archTimer); archTimer = null; }
  if (!a) return Promise.resolve();
  const p = archLock.then(() => archWrite(a, part));
  archLock = p.catch(() => {});
  return p;
}
async function archWrite(a, part) {
  const set = await lcLoad();
  const k = 'hist_' + a.tabId, qk = 'archQ_' + a.tabId;
  await histLock;   // 等正在更新的紀錄寫完
  const got = await chrome.storage.session.get([k, qk]);
  const q = got[qk];
  if (!q) return;
  // 同一個分頁換過網址時,每一場只存自己那段時間的句子(since ~ until)
  const mine = t => !t || ((!a.since || t >= a.since) && (!a.until || t < a.until));
  const h = (got[k] || []).filter(e => q.put[histKey(e)] && mine(e.t) && !(part && e.tr === null && Date.now() - e.t < 60000));
  const drop = Object.keys(q.drop).filter(x => mine(Number(x.split('|').pop())));
  if (!h.length && !drop.length) return;
  if (!a.channel) await archChannel(a);
  const meta = { type: 'meta', url: a.url, title: archTitle(a.title || state.title), channel: a.channel || '',
                 startedAt: a.startedAt, savedAt: Date.now(), mode: state.mode || '', version: chrome.runtime.getManifest().version };
  const keep = ['id', 't', 'start', 'end', 'text', 'fix', 'tr', 'lang', 'err', 'note', 'sep', 'vt'];
  const put = h.map(e => Object.fromEntries(keep.filter(x => e[x] !== undefined && e[x] !== '' && e[x] !== null).map(x => [x, e[x]])));
  const r = await Promise.race([
    nativeCmd({ cmd: 'arch_put', dir: (set.archiveDir || '').trim(), rel: a.rel, name: a.name, meta, put, drop, srt: !!set.archiveSrt }),
    new Promise(res => setTimeout(() => res({ ok: false, error: '服務啟動器沒有回應' }), 20000))]);
  if (r.ok) {
    a.fails = 0;
    // 存好的從待存清單拿掉;存檔期間又改過的(編號不同)留到下次
    const sent = [...h.map(e => ['put', histKey(e)]), ...drop.map(x => ['drop', x])];
    histLock = histLock.then(async () => {
      const c = (await chrome.storage.session.get(qk))[qk];
      if (!c) return;
      for (const [w, x] of sent) if (c[w][x] === q[w][x]) delete c[w][x];
      await chrome.storage.session.set({ [qk]: c });
    }).catch(() => {});
    return histLock;
  }
  // 失敗時句子還在待存清單,稍後再試(最多連續 3 次;之後有新句子時也會再存)
  if ((a.fails = (a.fails || 0) + 1) <= 3) setTimeout(() => archFlush(a).catch(() => {}), ARCH_SAVE_MS);
  if (!a.warned) { a.warned = true; broadcast({ type: 'notice', text: '字幕存檔失敗:' + r.error }); }
}

// 存檔瀏覽頁 / 名詞搜尋(v1.21.0):搜尋、讀取、刪除、開啟檔案;網址先換算成資料夾再搜尋
function archCmd(m) {
  const ok = ['arch_search', 'arch_read', 'arch_delete', 'arch_open_file', 'arch_open'];
  if (!ok.includes(m.cmd)) return { ok: false, error: '不支援的指令' };
  return lcLoad().then(set => {
    const a = { ...(m.args || {}) };
    if (m.cmd === 'arch_search' && a.url) { a.rel = archKey(a.url); delete a.url; }
    return nativeCmd({ cmd: m.cmd, dir: (set.archiveDir || '').trim(), ...a });
  });
}
