// 同一場直播的不同段(重新整理分頁、斷線重開字幕時會存成好幾場)合併整理用(v1.25.0;存檔瀏覽頁、整理頁共用)
//   YouTube:同一個影片 ID(同一個存檔資料夾)= 同一場
//   其他網站:同一個頻道資料夾,而且前一段結束到下一段開始相隔 30 分鐘以內 → 可能是同一場,讓使用者自己選
const MERGE_GAP = 30 * 60 * 1000;
const relKey = it => (it.rel || []).join('/');
const sessEnd = it => it.savedAt || it.startedAt || 0;
// 兩段之間相隔多久(毫秒;重疊時為 0)
function sessGap(a, b) {
  const [x, y] = (a.startedAt || 0) <= (b.startedAt || 0) ? [a, b] : [b, a];
  return Math.max(0, (y.startedAt || 0) - sessEnd(x));
}
// cur 的同一場候選:{ it, auto(YouTube 預設勾選), gap }
function mergeCandidates(cur, items) {
  const out = [];
  for (const it of items) {
    if (it.name === cur.name && relKey(it) === relKey(cur)) continue;
    if (relKey(it) !== relKey(cur)) continue;
    const yt = (cur.rel || [])[0] === 'youtube', gap = sessGap(cur, it);
    if (yt || gap <= MERGE_GAP) out.push({ it, auto: yt, gap });
  }
  return out.sort((a, b) => (a.it.startedAt || 0) - (b.it.startedAt || 0));
}
// 把列表分組:同一組的 g 相同;yt = YouTube 同影片(確定),否則是時間相近(可能)
function mergeGroups(items) {
  const g = new Array(items.length).fill(-1), kind = [];
  const byRel = {};
  items.forEach((it, i) => (byRel[relKey(it)] = byRel[relKey(it)] || []).push(i));
  let n = 0;
  for (const idx of Object.values(byRel)) {
    if (idx.length < 2) continue;
    const yt = (items[idx[0]].rel || [])[0] === 'youtube';
    const sorted = [...idx].sort((a, b) => (items[a].startedAt || 0) - (items[b].startedAt || 0));
    if (yt) { sorted.forEach(i => g[i] = n); kind[n++] = 'yt'; continue; }
    let run = [sorted[0]];
    const flush = () => { if (run.length > 1) { run.forEach(i => g[i] = n); kind[n++] = 'near'; } };
    for (let k = 1; k < sorted.length; k++) {
      const a = items[sorted[k - 1]], b = items[sorted[k]];
      if (sessGap(a, b) <= MERGE_GAP) run.push(sorted[k]); else { flush(); run = [sorted[k]]; }
    }
    flush();
  }
  return { g, kind };
}
// 合併好幾段的字幕:依時間排序,去掉重疊(同一句在兩段都有,前後 5 秒內)
function mergeEntries(lists) {
  const all = lists.flat().filter(e => (e.fix || e.text || '').trim());
  const vt = all.some(e => e.vt);
  const key = e => vt ? e.start || 0 : (e.t || 0) / 1000;
  all.sort((a, b) => key(a) - key(b));
  const out = [];
  for (const e of all) {
    const txt = (e.fix || e.text).trim();
    if (out.slice(-12).some(o => (o.fix || o.text).trim() === txt && Math.abs(key(o) - key(e)) <= 5)) continue;
    out.push(e);
  }
  return out;
}
