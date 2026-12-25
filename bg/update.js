// 直播即時字幕 - 背景程式:新版本檢查、辨識模型清單
// 由 background.js 用 importScripts 載入;所有背景檔案共用同一個全域範圍(變數、函式可以直接互相使用)

// ---------- 新版本檢查 ----------
// 讀 GitHub「最新 Release」那個版本的 manifest.json 比對版本號;只提示,不會自動下載或安裝
// (v1.19.0 起改看 Release:推到 main 但還沒發布的修改不會被當成新版本)
// changelog.json:每版的更新內容與重要程度(v1.17.0),選單與設定頁列出「目前版本之後」的內容
const UPDATE_REPO = 'kaminomono/live-caption';
const UPDATE_RAW = tag => `https://raw.githubusercontent.com/${UPDATE_REPO}/${tag}/`;
// 最新 Release 的 tag:先用 GitHub API,失敗(例如每小時次數用完)時改看 releases/latest 轉址到哪個 tag
async function latestReleaseTag() {
  try {
    const r = await fetch(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`, { cache: 'no-store', signal: AbortSignal.timeout(20000), headers: { Accept: 'application/vnd.github+json' } });
    if (r.ok) { const t = (await r.json()).tag_name; if (t) return String(t); }
  } catch {}
  const r = await fetch(`https://github.com/${UPDATE_REPO}/releases/latest`, { cache: 'no-store', signal: AbortSignal.timeout(20000) });
  const m = /\/releases\/tag\/([^/?#]+)/.exec(r.url || '');
  if (!m) throw new Error('找不到最新的 Release');
  return decodeURIComponent(m[1]);
}
async function checkUpdate(force = false) {
  const set = await lcLoad();
  if (!force && !set.updateCheck) return { ok: false, error: '已關閉檢查更新' };
  const current = chrome.runtime.getManifest().version;
  try {
    const tag = await latestReleaseTag();
    const r = await fetch(UPDATE_RAW(tag) + 'manifest.json', { cache: 'no-store', signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const latest = String((await r.json()).version || '');
    if (!/^\d+(\.\d+)*$/.test(latest)) throw new Error('版本號格式不正確');
    // 更新內容讀不到也不影響版本提示;只保留比目前版本新、且不超過最新版的
    let notes = [];
    try {
      const c = await fetch(UPDATE_RAW(tag) + 'changelog.json', { cache: 'no-store', signal: AbortSignal.timeout(20000) });
      if (c.ok) notes = ((await c.json()).versions || [])
        .filter(v => v && /^\d+(\.\d+)*$/.test(v.version) && lcVerCmp(v.version, current) > 0 && lcVerCmp(v.version, latest) <= 0)
        .map(v => ({ version: v.version, date: v.date || '', level: ['important', 'normal', 'minor'].includes(v.level) ? v.level : 'normal',
                     items: (Array.isArray(v.items) ? v.items : []).map(String).slice(0, 20) }))
        .sort((a, b) => lcVerCmp(b.version, a.version));
    } catch {}
    const info = { latest, tag, url: `https://github.com/${UPDATE_REPO}/releases/tag/${encodeURIComponent(tag)}`, checkedAt: Date.now(), notes };
    await chrome.storage.local.set({ updateInfo: info });
    return { ok: true, current, ...info, newer: lcVerCmp(latest, current) > 0 };
  } catch (e) {
    return { ok: false, current, error: '無法連線 GitHub:' + e.message };
  }
}
chrome.alarms.get('updateCheck', a => { if (!a) chrome.alarms.create('updateCheck', { delayInMinutes: 1, periodInMinutes: 360 }); });
chrome.alarms.onAlarm.addListener(a => {
  if (a.name !== 'updateCheck') return;
  checkUpdate();
  lcLoad().then(s => { if (s.updateCheck) checkModels(); });   // 線上模型清單也一起檢查(只更新清單,不會下載模型)
});

// ---------- 辨識模型清單(v1.22.0) ----------
// models.json:擴充功能內附一份;另外讀 GitHub main 分支上的版本,模型出新版時只要更新清單,不必更新整個擴充功能
// 線上清單的 updated 日期比內附的新才採用;schema 比目前支援的新就不採用(要先更新擴充功能)
// 使用者另外在設定頁「自訂辨識模型」加的模型接在清單後面(跟清單同名的略過)
const MODEL_SCHEMA = 1;
const MODEL_KINDS = ['whisper', 'speech', 'cohere'];
const MODEL_NAME_RE = /^[\w][\w.\-]{0,63}$/;
let bundledCat = null;
async function bundledModels() {
  if (!bundledCat) bundledCat = await (await fetch(chrome.runtime.getURL('models.json'))).json();
  return bundledCat;
}
const catValid = c => !!c && Number(c.schema) <= MODEL_SCHEMA && Array.isArray(c.asr) && c.asr.length > 0 && /^\d{4}-\d\d-\d\d$/.test(c.updated || '');
// 只留認得的欄位,名稱 / 來源格式不對的整筆略過
function cleanModel(e) {
  if (!e || !MODEL_NAME_RE.test(e.name || '') || !MODEL_KINDS.includes(e.kind)) return null;
  const o = { name: e.name, kind: e.kind };
  for (const k of ['id', 'repo', 'min', 'fallback', 'size', 'note']) if (typeof e[k] === 'string' && e[k].length < 200) o[k] = e[k];
  for (const k of ['ja', 'modes', 'keywords']) if (e[k]) o[k] = true;
  if (o.kind === 'speech' && !/^[\w.:\-]+$/.test(o.id || '')) return null;
  if (o.repo && !/^[\w.\-]+\/[\w.\-]+$/.test(o.repo)) return null;
  return o;
}
// 自訂模型:每行「類型 名稱 來源 [ja]」,# 開頭是註解
//   whisper 名稱 Hugging Face repo(CTranslate2 格式)/ speech 名稱 speech.cpp 的模型名稱
function parseCustomModels(text) {
  const list = [], errors = [];
  String(text || '').split(/\r?\n/).forEach((ln, i) => {
    const t = ln.trim();
    if (!t || t.startsWith('#')) return;
    const [kind, name, src, ...flags] = t.split(/\s+/);
    const k = (kind || '').toLowerCase(), f = flags.map(x => x.toLowerCase());
    if (!['whisper', 'speech'].includes(k) || !name || !src) { errors.push(`第 ${i + 1} 行:格式是「whisper 名稱 repo」或「speech 名稱 模型名稱」`); return; }
    const e = k === 'whisper' ? { name, kind: k, repo: src } : { name, kind: k, id: src };
    const haas = k === 'speech' && /^haas-ja/i.test(src);
    if (f.includes('ja') || haas) e.ja = true;
    if (f.includes('keywords') || haas) e.keywords = true;
    if (f.includes('modes') || (haas && /v1\.5/.test(src))) e.modes = true;
    e.note = '自訂:' + src;
    const c = cleanModel(e);
    if (c) list.push({ ...c, custom: true });
    else errors.push(`第 ${i + 1} 行:名稱或來源的格式不正確`);
  });
  return { list, errors };
}
async function modelCatalog() {
  const set = await lcLoad();
  const b = await bundledModels();
  const { modelCat } = await chrome.storage.local.get('modelCat');
  const remote = modelCat && catValid(modelCat.cat) && modelCat.cat.updated > b.updated ? modelCat.cat : null;
  const base = remote || b;
  const asr = base.asr.map(cleanModel).filter(Boolean);
  const cu = parseCustomModels(set.customModels);
  const names = new Set(asr.map(e => e.name));
  for (const e of cu.list) {
    if (names.has(e.name)) cu.errors.push(`${e.name}:跟清單裡的模型同名,已略過`);
    else { asr.push(e); names.add(e.name); }
  }
  return { ok: true, asr, updated: base.updated, source: remote ? 'remote' : 'bundled', bundled: b.updated,
           checkedAt: (modelCat && modelCat.checkedAt) || 0, errors: cu.errors };
}
async function checkModels() {
  try {
    const r = await fetch(UPDATE_RAW('main') + 'models.json', { cache: 'no-store', signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const c = await r.json();
    if (Number(c.schema) > MODEL_SCHEMA) return { ok: false, error: '線上模型清單需要較新版的擴充功能,請先更新擴充功能' };
    if (!catValid(c)) throw new Error('清單格式不正確');
    const before = await modelCatalog();
    await chrome.storage.local.set({ modelCat: { cat: c, checkedAt: Date.now() } });
    const after = await modelCatalog();
    // 跟檢查前比較,列出有變動的模型
    const src = e => e.id || e.repo || e.kind;
    const old = new Map(before.asr.map(e => [e.name, e]));
    const changes = [];
    for (const e of after.asr) {
      const o = old.get(e.name);
      if (!o) changes.push(`新增 ${e.name}`);
      else if (src(o) !== src(e) || (o.min || '') !== (e.min || '')) changes.push(`${e.name}:${src(o)} → ${src(e)}`);
    }
    for (const n of old.keys()) if (!after.asr.some(e => e.name === n)) changes.push(`移除 ${n}`);
    return { ...after, changes };
  } catch (e) {
    return { ok: false, error: '無法讀取線上模型清單:' + e.message };
  }
}
async function modelInfoOf(name) {
  const e = (await modelCatalog()).asr.find(x => x.name === name);
  if (!e) return null;
  const { note, custom, ...info } = e;
  return info;
}
