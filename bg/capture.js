// 直播即時字幕 - 背景程式:擷取:offscreen、開始 / 停止、YouTube 字幕模式、音量
// 由 background.js 用 importScripts 載入;所有背景檔案共用同一個全域範圍(變數、函式可以直接互相使用)

// ---------- offscreen ----------
async function hasOffscreen() {
  if (chrome.runtime.getContexts) {
    const c = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    return c.length > 0;
  }
  return false;
}
async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['USER_MEDIA'],
    justification: '擷取分頁音訊以產生即時字幕'
  });
}
async function closeOffscreen() {
  if (await hasOffscreen()) await chrome.offscreen.closeDocument().catch(() => {});
}
// 只有沒有任何分頁在調音量(擷取都已放掉)時才關閉 offscreen
async function closeOffscreenIfIdle() {
  if (!(await hasOffscreen())) return;
  const r = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'busy' }).catch(() => null);
  if (!r || !r.busy) await closeOffscreen();
}
// 這個分頁是否已被擷取(例如正在調音量);已擷取就不能再取 streamId
async function offscreenHas(tabId) {
  if (!(await hasOffscreen())) return false;
  const r = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'has', tabId }).catch(() => null);
  return !!(r && r.has);
}

// ---------- 開始 / 停止 ----------
// 每次開始 / 停止都換一個編號:開始到一半(等字幕服務啟動、讀取 YouTube 字幕)就按了停止時,
// 後續步驟不再繼續,也不會把狀態改回「執行中」(否則停止後會跳出空白的字幕懸浮框)
let runSeq = 0;
async function start(tabId) {
  if (state.status !== 'idle' && state.status !== 'error') await stop();
  const my = ++runSeq;
  await rvAbort();   // 上一場還在修正歷史紀錄:讓給字幕(v2.5.0)
  rv.abort = false;
  const tab = await chrome.tabs.get(tabId);
  if (!/^https?:/.test(tab.url || '')) throw new Error('此分頁無法擷取(僅支援一般網頁)');
  const set = await lcLoad();
  ctxLines = [];
  Object.assign(pv, { last: '', doneId: 0 }); pv.seq++;   // 新的工作階段,編號從 1 重新開始
  if (arch) { const a = arch; await archFlush(a).catch(() => {}); a.until = a.until || Date.now(); }   // 上一場還沒存的部分先存起來;之後的句子不屬於上一場
  await chrome.storage.session.set({ ['hist_' + tabId]: [], ['archQ_' + tabId]: null, ['rv_' + tabId]: null, ['rvOld_' + tabId]: [] });
  await setState({ tabId, status: 'connecting', mode: 'audio', text: '連線字幕服務中…', startedAt: Date.now(), title: tab.title || '' });
  archBegin(tabId, tab.url, tab.title || '', set);
  detectChannel(tabId, tab.url || '');   // 頻道專用術語用(不等待)
  chrome.alarms.clear('llamaIdle');
  if (anyWanted(set)) ensureAllLlama(set);     // 不等待:字幕先開始,載入完成前依設定改用 Google 或稍候
  // YouTube 影片(非直播)有字幕:只翻譯字幕,不擷取音訊、不跑 Whisper
  if (set.ccMode && isYouTubeWatch(tab.url) && await tryCC(tab, set, my)) return;
  if (my !== runSeq) return;
  await setState({ mode: 'audio' });
  if (set.autoStart) {
    await setState({ text: '啟動字幕服務中…(首次約需 5~10 秒)' });
    const r = await ensureServer(set);
    if (!r.ok) broadcast({ type: 'notice', text: r.error });
  }
  if (my !== runSeq) return;   // 等服務啟動時已經按了停止
  // streamId 數秒內未使用就會失效,所以在服務啟動之後才取得
  // 分頁已經因為調音量被擷取時,直接共用那份擷取(同一個分頁不能擷取兩次)
  const shared = await offscreenHas(tabId);
  const streamId = shared ? null : await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] }).catch(() => {});
  await chrome.scripting.insertCSS({ target: { tabId }, files: ['content.css'] }).catch(() => {});
  await ensureOffscreen();
  // 辨識模型的種類與來源(models.json 線上模型清單 / 自訂模型,v1.22.0)一起送給字幕服務
  const modelInfo = await modelInfoOf(set.model).catch(() => null);
  const chanDicts = chanDictsFor(set);
  sentChanDicts = chanDicts.join('\n');
  const level = await levelStart(tabId, tab.url || '').catch(() => null);   // 這個頻道記住的固定音量(v2.3.0)
  chrome.runtime.sendMessage({ target: 'offscreen', type: 'start', tabId, streamId, settings: { ...set, modelInfo, chanDicts, level } });
}

// 精準優先的開關或秒數改了:字幕進行中馬上套用(v2.4.0)
chrome.storage.onChanged.addListener(async (c, area) => {
  if (area !== 'local' || !(c.precise || c.preciseWait) || !(await hasOffscreen())) return;
  const { precise, preciseWait } = await lcLoad();
  chrome.runtime.sendMessage({ target: 'offscreen', type: 'precise', precise, preciseWait }).catch(() => {});
});

// ---------- YouTube 字幕模式 ----------
const isYouTubeWatch = url => /^https:\/\/(www|m)\.youtube\.com\/watch/.test(url || '');

// 人工字幕優先,沒有才用自動字幕;語言設成「自動」時選第一個不是目標語言的字幕軌
function pickTrack(tracks, set) {
  const base = l => (l || '').toLowerCase().split('-')[0];
  const src = set.language === 'auto' ? null : set.language;
  const ok = t => src ? base(t.lang) === src : base(t.lang) !== base(set.targetLang);
  const manual = tracks.filter(t => t.kind !== 'asr' && ok(t));
  const asr = tracks.filter(t => t.kind === 'asr' && ok(t));
  return manual[0] || asr[0] || null;
}

async function tryCC(tab, set, my) {
  const tabId = tab.id;
  await chrome.scripting.executeScript({ target: { tabId }, files: ['yt-hook.js'], world: 'MAIN' }).catch(() => {});
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js', 'yt-cc.js'] }).catch(() => {});
  await chrome.scripting.insertCSS({ target: { tabId }, files: ['content.css'] }).catch(() => {});
  const info = await chrome.tabs.sendMessage(tabId, { type: 'ccProbe' }).catch(() => null);
  if (!info || !info.ok || info.isLive) return false;            // 直播或讀不到播放器 → 聽音訊
  const track = pickTrack(info.tracks || [], set);
  if (!track) return false;                                       // 沒有可用字幕 → 聽音訊
  const label = `${track.kind === 'asr' ? '自動字幕' : '人工字幕'}(${track.name || track.lang})`;
  await setState({ text: `讀取${label}中…` });
  const r = await chrome.tabs.sendMessage(tabId, { type: 'ccStart', videoId: info.videoId, lang: track.lang, kind: track.kind })
    .catch(e => ({ ok: false, error: e.message }));
  if (!r || !r.ok) {
    broadcast({ type: 'notice', text: `字幕讀取失敗,改用音訊辨識:${r && r.error || ''}` });
    return false;
  }
  if (my !== runSeq) { chrome.tabs.sendMessage(tabId, { type: 'ccStop' }).catch(() => {}); return true; }   // 讀取字幕時已經按了停止
  ccLang = (track.lang || '').toLowerCase().split('-')[0];
  await chrome.storage.session.set({ ['hist_' + tabId]: [] });
  await setState({ status: 'running', mode: 'cc', title: info.title || tab.title || '', startedAt: Date.now(),
                   text: `字幕模式:${label},共 ${r.count} 句(不使用音訊辨識)` });
  // 本機模型 / API 的簡轉繁需要字幕服務的 OpenCC;只啟動服務,不載入 Whisper
  if (set.autoStart && set.s2tPost && set.engine !== 'google' && set.targetLang === 'zh-TW') ensureServer(set).catch(() => {});
  return true;
}
let ccLang = '';
let ccNav = 0;   // 字幕模式中每換一次影片就加 1:前一部還沒翻完的那批不再繼續(v1.31.3)

// 字幕模式批次翻譯:每句帶入前幾句(影片順序)當上下文;結果也寫進歷史紀錄
async function ccTranslate(m, tabId) {
  await ready;
  // 頁面讀到字幕就馬上要求翻譯,這時 tryCC 可能還沒把狀態改成「執行中」:先等狀態更新(最多 10 秒),不要當成已停止(v1.31.3)
  for (let i = 0; i < 200 && state.tabId === tabId && state.status === 'connecting'; i++) await new Promise(r => setTimeout(r, 50));
  if (state.mode !== 'cc' || state.tabId !== tabId || state.status !== 'running') return { stop: true };
  // 翻到一半換影片或停止:剩下的不翻,也不寫進歷史(每部影片的編號都從 1 開始,會擋掉新影片的句子)
  const run = runSeq, nav = ccNav, gone = () => run !== runSeq || nav !== ccNav;
  const set = await lcLoad();
  const lang = ccLang || null;
  const saved = ctxLines;
  const results = [];
  try {
    for (const it of m.items) {
      if (gone()) return { stop: true };
      ctxLines = it.prev || [];
      let r = null, err = '';
      try { r = await translate(it.text, lang, set); } catch (e) { err = e.message; }
      if (gone()) return { stop: true };
      const tr = r && r.tr || '', fix = r && r.fix || '';
      if (r && r.warn) err = r.warn;
      results.push({ id: it.id, tr, fix, err });
      const entry = { id: it.id, t: Date.now(), start: it.start, end: it.end, text: it.text, lang, tr, fix, err, vt: true };
      await histUpdate(tabId, h => { if (!h.some(x => x.id === it.id)) h.push(entry); });
      chrome.runtime.sendMessage({ type: 'cc-entry', entry }).catch(() => {});
    }
  } finally { ctxLines = saved; }
  return { results };
}

// 字幕模式中換了影片:新影片有字幕就繼續,沒有就停止(改用音訊需要再按一次開始)
async function ccNavigate(sender) {
  if (state.mode !== 'cc' || state.status !== 'running' || !sender.tab || sender.tab.id !== state.tabId) return;
  ccNav++;
  const set = await lcLoad();
  const tab = await chrome.tabs.get(sender.tab.id);
  if (!(isYouTubeWatch(tab.url) && await tryCC(tab, set, runSeq)))
    await stop('這部影片沒有可用字幕(或是直播),請按「開始字幕」改用音訊辨識');
}

async function stop(reason) {
  runSeq++;
  segFlush();   // 等待斷句中的片段馬上處理,不要留到下次
  if (arch) { const a = arch; setTimeout(() => archFlush(a).catch(() => {}), 3000); }   // 等最後幾句翻譯完再存(之後的更新仍會在 15 秒內補存)
  if (state.mode === 'cc' && state.tabId != null) chrome.tabs.sendMessage(state.tabId, { type: 'ccStop' }).catch(() => {});
  chrome.runtime.sendMessage({ target: 'offscreen', type: 'stop' }).catch(() => {});
  await new Promise(r => setTimeout(r, 150));
  await closeOffscreenIfIdle();   // 還有分頁在調音量時保留
  const tabId = state.tabId;
  await setState({ status: 'idle', text: reason || '已停止' });
  if (tabId != null) chrome.tabs.sendMessage(tabId, { type: 'partial', text: '' }).catch(() => {});
  scheduleLlamaIdle();
}

// ---------- 音量(每個分頁各自設定,0~600%)----------
// 音量不是 100% 時擷取分頁聲音並放大 / 縮小;回到 100% 且沒做字幕就放掉擷取,分頁恢復原狀
// 取得擷取用的 streamId;已經在擷取就不用(回傳 null)
async function volStream(tabId) {
  if (await offscreenHas(tabId)) return null;
  const tab = await chrome.tabs.get(tabId);
  if (!/^https?:/.test(tab.url || '')) throw new Error('此分頁無法調整音量(僅支援一般網頁)');
  try { return await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }); }
  catch (e) {
    throw new Error(/active stream|already/i.test(e.message)
      ? '這個分頁的聲音正被其他擴充功能使用(例如 Volume Master),請先關閉它在此分頁的音量調整'
      : e.message);
  }
}
async function volSet(tabId, vol) {
  vol = Math.max(0, Math.min(6, Math.round(Number(vol) * 100) / 100));
  await ensureOffscreen();
  const streamId = vol !== 1 ? await volStream(tabId) : null;
  const r = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'volume', tabId, streamId, vol });
  if (!r || !r.ok) throw new Error((r && r.error) || '音量設定失敗');
  if (vol === 1) await chrome.storage.session.remove('vol_' + tabId);
  else await chrome.storage.session.set({ ['vol_' + tabId]: vol });
  await chrome.storage.session.remove('volLost_' + tabId);
  volBadge(tabId, false);
  await closeOffscreenIfIdle();
  return { ok: true, vol };
}

async function volGet(tabId) {
  const o = await chrome.storage.session.get(['vol_' + tabId, 'volLost_' + tabId, 'levLost_' + tabId]);
  const lost = o['volLost_' + tabId];
  if (o['vol_' + tabId] == null && lost) {
    // 擷取中斷過:打開選單時自動套用原本的音量(打開選單算使用者操作,可以重新擷取)
    try { await volBack(tabId, lost, o['levLost_' + tabId]); return { vol: lost, restored: true }; }
    catch (e) { return { vol: 1, lost, error: e.message }; }
  }
  return { vol: o['vol_' + tabId] ?? 1 };
}
chrome.tabs.onRemoved.addListener(id => chrome.storage.session.remove(['vol_' + id, 'volLost_' + id, 'lev_' + id, 'levLost_' + id, 'levTab_' + id]));

// 擷取被中斷(分頁重新整理 / 換頁、Chrome 收回擷取等):先試著自動接回原本的音量;
// 接不回來(Chrome 要求使用者操作過才能重新擷取)就記下來、在工具列圖示顯示「!」,下次打開選單時自動套用
async function volLost(tabId, vol, lev) {
  await chrome.storage.session.remove(['vol_' + tabId, 'lev_' + tabId]);
  lev = lev && lev.on ? lev : null;
  if (!(vol > 0 && vol !== 1) && !lev) return;
  await chrome.storage.session.set({ ['volLost_' + tabId]: vol, ['levLost_' + tabId]: lev });
  for (const wait of [800, 2500]) {
    await new Promise(r => setTimeout(r, wait));
    try { await chrome.tabs.get(tabId); } catch { return; }   // 分頁已關閉
    try { await volBack(tabId, vol, lev); return; } catch {}
  }
  volBadge(tabId, true);
}
// 接回中斷前的音量與固定音量
async function volBack(tabId, vol, lev) {
  if (lev) await levelSet(tabId, lev);
  await volSet(tabId, vol);
  await chrome.storage.session.remove('levLost_' + tabId);
}
function volBadge(tabId, on) {
  chrome.action.setBadgeText({ tabId, text: on ? '!' : null }).catch(() => {});
  if (on) chrome.action.setBadgeBackgroundColor({ tabId, color: '#ef6c00' }).catch(() => {});
  chrome.action.setTitle({ tabId, title: on ? '直播即時字幕:這個分頁的音量調整中斷了,點開選單會自動恢復' : (chrome.runtime.getManifest().action?.default_title || chrome.runtime.getManifest().name) }).catch(() => {});
}

// ---------- 固定音量(v2.3.0):自動調整到固定的響度,說話跟唱歌不會差太多 ----------
// 要不要套用依序看:頻道(設定 volChans)> 網站(volSites)> 所有網頁(volAll),前面的有設定就用前面的,關閉也算(v2.6.0)
//   volChans:[{ site, ids, name, on, target, mode }],新的在前,最多 300 個;volSites:[{ host, on, target, mode }],含子網域;volAll:{ on, target, mode }
// 兩種做法(v2.6.0):網頁裡直接調整影片的聲音(volume-auto.js,不用點圖示);不能處理的網站、沒有影片的網頁用擷取分頁(要點過圖示)
//   同一個分頁只用一種,已經在擷取就不在網頁裡調整
// 讀不到頻道(YouTube 首頁等)時只用在這個分頁:session 的 levTab_<分頁>;lev_<分頁> = 擷取分頁時目前套用的設定
const LEVEL_MIN = -30, LEVEL_MAX = -10;
const levelNorm = o => ({ on: !!o.on, target: Math.max(LEVEL_MIN, Math.min(LEVEL_MAX, Math.round(Number(o.target)) || -18)), mode: o.mode === 'strong' ? 'strong' : 'std' });
const hostOf = url => { try { const u = new URL(url); return /^https?:$/.test(u.protocol) ? u.hostname.replace(/^www\./, '') : ''; } catch { return ''; } };
// keys 比對用(設定頁可以用頻道名稱新增),ids 存檔用
async function levelChan(tabId, url, tries = 2) {
  if (urlChan(url).site === 'other') return null;   // 其他網站沒有頻道,用網站的設定
  const c = await readChan(tabId, url, tries), ids = c.ids.map(chanId).filter(Boolean);
  return ids.length ? { site: c.site, ids, keys: [...new Set([...ids, ...c.names.map(chanId)])].filter(Boolean), name: c.names[0] || c.ids[0] || '' } : null;
}
const levelFind = (list, ch) => ch && (Array.isArray(list) ? list : []).find(x => x && x.site === ch.site && (x.ids || []).some(i => (ch.keys || ch.ids).includes(i)));
const levelSite = (list, host) => host && (Array.isArray(list) ? list : []).filter(x => x && x.host && (host === x.host || host.endsWith('.' + x.host))).sort((a, b) => b.host.length - a.host.length)[0];
const captured = async tabId => (await offscreenHas(tabId)) ? (await chrome.storage.session.get('lev_' + tabId))['lev_' + tabId] : null;
// 這個分頁該用的設定 → { level, from: tab / chan / site / all / '', chan, host, again 頁面上還讀不到頻道 }
async function levelWant(tabId, url, tries = 1, frame = '') {
  const s = await chrome.storage.local.get(['volChans', 'volSites', 'volAll', 'volLast']), host = hostOf(url), k = 'levTab_' + tabId;
  const mine = (await chrome.storage.session.get(k))[k], chan = await levelChan(tabId, url, tries).catch(() => null);
  const out = (o, from) => ({ level: levelNorm(o), from, chan, host, again: !chan && ['youtube', 'twitch', 'twitcasting'].includes(urlChan(url).site) });
  const c = levelFind(s.volChans, chan); if (c) return out(c, 'chan');
  if (!chan && mine && mine.host === host) return out(mine.level, 'tab');
  const w = levelSite(s.volSites, host) || levelSite(s.volSites, hostOf(frame)); if (w) return out(w, 'site');
  if (s.volAll && s.volAll.on) return out(s.volAll, 'all');
  return out({ ...s.volLast, on: false }, '');
}
// 網頁裡的狀態:每個框架都問,挑正在播放、畫面最大的;沒有影片回傳 null
async function levelInfo(tabId) {
  const r = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: () => window.__lcVol ? window.__lcVol.info() : null }).catch(() => null);
  return (r || []).map(x => x && x.result).filter(Boolean).sort((a, b) => b.play - a.play || b.area - a.area)[0] || null;
}
const levelAsk = tabId => chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: () => { window.__lcVol && window.__lcVol.ask(); } }).catch(() => {});
// 網頁裡的程式問:這個分頁要不要套用
async function levelPage(sender) {
  const tab = sender.tab, s = await chrome.storage.local.get(['volChans', 'volSites', 'volAll', 'volBad']), k = 'levTab_' + tab.id;
  const any = (s.volAll && s.volAll.on) || [...(s.volChans || []), ...(s.volSites || [])].some(x => x && x.on) || (await chrome.storage.session.get(k))[k];
  if (!any || await captured(tab.id)) return { ok: true, level: null };
  const w = await levelWant(tab.id, (await chrome.tabs.get(tab.id)).url || '', 1, sender.url || '');
  const host = hostOf(sender.url || tab.url);
  return { ok: true, level: w.level, short: w.from === 'all', again: w.again, bad: (s.volBad || []).includes(host) };
}
async function levelBad(sender) {
  const host = hostOf(sender.url || ''), { volBad } = await chrome.storage.local.get('volBad');
  if (host) await chrome.storage.local.set({ volBad: [...new Set([host, ...(volBad || [])])].slice(0, 200) });
}
// 設定改了(選單、設定頁):開著的網頁馬上重新判斷
chrome.storage.onChanged.addListener(async (c, area) => {
  if (area !== 'local' || !(c.volChans || c.volSites || c.volAll)) return;
  for (const t of await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] })) if (!t.discarded) levelAsk(t.id);
});
let levelLock = Promise.resolve();   // 連續調整時依順序寫入
// 記到頻道;沒有頻道的網站記到網站
function levelSave(ch, host, lv) {
  return levelLock = levelLock.then(async () => {
    const s = await chrome.storage.local.get(['volChans', 'volSites']), L = k => Array.isArray(s[k]) ? s[k] : [];
    const out = { volLast: { target: lv.target, mode: lv.mode } };   // 新的頻道用最後一次的目標值與模式
    if (ch) {
      const old = levelFind(L('volChans'), ch);
      out.volChans = [{ site: ch.site, ids: [...new Set([...ch.ids, ...(old ? old.ids : [])])], name: ch.name, ...lv }, ...L('volChans').filter(x => x !== old)].slice(0, 300);
    } else {
      const old = levelSite(L('volSites'), host);
      out.volSites = [{ host: old ? old.host : host, ...lv }, ...L('volSites').filter(x => x !== old)].slice(0, 300);
    }
    await chrome.storage.local.set(out);
  }).catch(() => {});
}
// v2.5.0 以前其他網站也記在 volChans(site = other,ids = 網域):搬到 volSites
const levelMove = () => levelLock = levelLock.then(async () => {
  const s = await chrome.storage.local.get(['volChans', 'volSites']), old = (Array.isArray(s.volChans) ? s.volChans : []).filter(x => x && x.site === 'other');
  if (!old.length) return;
  const sites = Array.isArray(s.volSites) ? s.volSites : [];
  for (const x of old) for (const host of x.ids || []) if (!sites.some(y => y.host === host)) sites.push({ host, ...levelNorm(x) });
  await chrome.storage.local.set({ volSites: sites, volChans: s.volChans.filter(x => !old.includes(x)) });
}).catch(() => {});
levelMove();
// 工具列選單改設定:記下來,再用適合的做法套用
async function levelUser(tabId, o) {
  const lv = levelNorm(o), url = (await chrome.tabs.get(tabId)).url || '', chan = await levelChan(tabId, url).catch(() => null), host = hostOf(url);
  const cap = await captured(tabId), info = await levelInfo(tabId), other = urlChan(url).site === 'other';
  let r = {};
  // 要先確定能套用再記(擷取失敗時不記)
  if (cap || !info || info.state === 'bad') r = await levelSet(tabId, lv);
  await chrome.storage.session.remove('levTab_' + tabId);
  if (chan || (other && host)) await levelSave(chan, host, lv);
  else { await chrome.storage.session.set({ ['levTab_' + tabId]: { host, level: lv } }); await levelAsk(tabId); }
  return { ok: true, level: lv, ...r, chan: chan && chan.name, host, from: chan ? 'chan' : other ? 'site' : 'tab', page: r.ok ? null : (info && info.state) };
}
// 用擷取分頁的方式套用;hold = 關閉但保留擷取
async function levelSet(tabId, o, { hold = false } = {}) {
  const lv = levelNorm(o);
  await ensureOffscreen();
  const streamId = lv.on ? await volStream(tabId) : null;
  const r = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'level', tabId, streamId, level: lv, hold });
  if (!r || !r.ok) throw new Error((r && r.error) || '固定音量設定失敗');
  if (lv.on || hold) await chrome.storage.session.set({ ['lev_' + tabId]: lv }); else await chrome.storage.session.remove('lev_' + tabId);
  await chrome.storage.session.remove('levLost_' + tabId);
  await closeOffscreenIfIdle();
  return { ok: true, level: lv };
}
// 打開選單:目前的設定;該套用、但網頁裡不能處理的就擷取分頁(打開選單算使用者操作,可以擷取)
async function levelGet(tabId) {
  // 擷取已經不在(開始字幕失敗、offscreen 被關掉)時,記錄的狀態不算數
  const cur = await captured(tabId), url = (await chrome.tabs.get(tabId)).url || '', w = await levelWant(tabId, url);
  const info = cur ? null : await levelInfo(tabId);
  const out = { ok: true, level: cur || w.level, chan: w.chan && w.chan.name, host: w.host, from: w.from || (w.chan ? 'chan' : urlChan(url).site === 'other' ? 'site' : 'tab'), page: info && info.state };
  if (cur || !w.level.on || (info && info.state !== 'bad')) return out;
  if (!info && w.from === 'all') return { ...out, page: 'wait' };   // 「所有網頁」只處理影片和直播,沒有影片就不擷取
  try { out.level = (await levelSet(tabId, w.level)).level; out.auto = true; out.page = null; }
  catch (e) { out.error = e.message; }
  return out;
}
// 開始字幕:網頁裡沒有在調整的話,跟字幕共用同一份擷取一起套用;已經在調整就不動
async function levelStart(tabId, url) {
  if (await captured(tabId)) return null;
  const w = await levelWant(tabId, url), info = w.level.on ? await levelInfo(tabId) : null;
  if (!w.level.on || (info && info.state !== 'bad') || (!info && w.from === 'all')) return null;
  await chrome.storage.session.set({ ['lev_' + tabId]: w.level });
  return w.level;
}
// 同一個分頁換頻道:套用新頻道記住的設定;沒記住的就關閉(擷取留著,換回來時能自動開啟)
const levelSeq = new Map();
chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  if (!info.url) return;
  const k = 'lev_' + tabId;
  const my = Symbol(); levelSeq.set(tabId, my);
  await new Promise(r => setTimeout(r, 3000));   // YouTube 換影片後,頁面上的頻道名稱要等一下才會更新
  if (levelSeq.get(tabId) !== my) return;
  levelSeq.delete(tabId);
  await levelAsk(tabId);   // 網頁裡調整的:重新判斷(v2.6.0)
  const cur = (await chrome.storage.session.get(k))[k];
  if (!cur) return;
  const w = await levelWant(tabId, info.url, 3);
  if (w.again) return;   // 讀不到頻道:維持原狀
  const want = w.from ? w.level : { ...cur, on: false };
  if (JSON.stringify(levelNorm(want)) !== JSON.stringify(cur)) levelSet(tabId, want, { hold: true }).catch(() => {});
});
