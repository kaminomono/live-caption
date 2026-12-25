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
  const tab = await chrome.tabs.get(tabId);
  if (!/^https?:/.test(tab.url || '')) throw new Error('此分頁無法擷取(僅支援一般網頁)');
  const set = await lcLoad();
  ctxLines = [];
  Object.assign(pv, { last: '', doneId: 0 }); pv.seq++;   // 新的工作階段,編號從 1 重新開始
  if (arch) { const a = arch; await archFlush(a).catch(() => {}); a.until = a.until || Date.now(); }   // 上一場還沒存的部分先存起來;之後的句子不屬於上一場
  await chrome.storage.session.set({ ['hist_' + tabId]: [], ['archQ_' + tabId]: null });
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
  chrome.runtime.sendMessage({ target: 'offscreen', type: 'start', tabId, streamId, settings: { ...set, modelInfo, chanDicts } });
}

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
async function volSet(tabId, vol) {
  vol = Math.max(0, Math.min(6, Math.round(Number(vol) * 100) / 100));
  await ensureOffscreen();
  let streamId = null;
  if (vol !== 1 && !(await offscreenHas(tabId))) {
    const tab = await chrome.tabs.get(tabId);
    if (!/^https?:/.test(tab.url || '')) throw new Error('此分頁無法調整音量(僅支援一般網頁)');
    try { streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }); }
    catch (e) {
      throw new Error(/active stream|already/i.test(e.message)
        ? '這個分頁的聲音正被其他擴充功能使用(例如 Volume Master),請先關閉它在此分頁的音量調整'
        : e.message);
    }
  }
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
  const o = await chrome.storage.session.get(['vol_' + tabId, 'volLost_' + tabId]);
  const lost = o['volLost_' + tabId];
  if (o['vol_' + tabId] == null && lost) {
    // 擷取中斷過:打開選單時自動套用原本的音量(打開選單算使用者操作,可以重新擷取)
    try { await volSet(tabId, lost); return { vol: lost, restored: true }; }
    catch (e) { return { vol: 1, lost, error: e.message }; }
  }
  return { vol: o['vol_' + tabId] ?? 1 };
}
chrome.tabs.onRemoved.addListener(id => chrome.storage.session.remove(['vol_' + id, 'volLost_' + id]));

// 擷取被中斷(分頁重新整理 / 換頁、Chrome 收回擷取等):先試著自動接回原本的音量;
// 接不回來(Chrome 要求使用者操作過才能重新擷取)就記下來、在工具列圖示顯示「!」,下次打開選單時自動套用
async function volLost(tabId, vol) {
  await chrome.storage.session.remove('vol_' + tabId);
  if (!(vol > 0 && vol !== 1)) return;
  await chrome.storage.session.set({ ['volLost_' + tabId]: vol });
  for (const wait of [800, 2500]) {
    await new Promise(r => setTimeout(r, wait));
    try { await chrome.tabs.get(tabId); } catch { return; }   // 分頁已關閉
    try { await volSet(tabId, vol); return; } catch {}
  }
  volBadge(tabId, true);
}
function volBadge(tabId, on) {
  chrome.action.setBadgeText({ tabId, text: on ? '!' : null }).catch(() => {});
  if (on) chrome.action.setBadgeBackgroundColor({ tabId, color: '#ef6c00' }).catch(() => {});
  chrome.action.setTitle({ tabId, title: on ? '直播即時字幕:這個分頁的音量被重設為 100%,點開選單會自動恢復' : (chrome.runtime.getManifest().action?.default_title || chrome.runtime.getManifest().name) }).catch(() => {});
}
