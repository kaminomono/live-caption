// 設定頁「固定音量」(v2.6.0):所有網頁、指定網站、指定頻道的清單;改了就存,開著的網頁馬上套用
(() => {
  const SITE = { youtube: 'YouTube', twitch: 'Twitch', twitcasting: 'ツイキャス' };
  const LIST = { volSites: $('volSites_'), volChans: $('volChans_') };
  const norm = o => ({ on: !!o.on, target: Math.max(-30, Math.min(-10, Math.round(Number(o.target)) || -18)), mode: o.mode === 'strong' ? 'strong' : 'std' });
  const id1 = s => String(s || '').normalize('NFKC').trim().toLowerCase().replace(/^@/, '');
  const keyOf = (k, x) => k === 'volSites' ? x.host : x.site + '|' + (x.ids || []).join();
  const say = (el, text, bad) => { el.textContent = text; el.className = 'msg' + (bad ? ' bad' : ''); };

  async function read() {
    const s = await chrome.storage.local.get(['volSites', 'volChans', 'volAll', 'volLast']);
    for (const k of ['volSites', 'volChans']) s[k] = (Array.isArray(s[k]) ? s[k] : []).filter(Boolean);
    s.volAll = { ...norm({ on: false, ...s.volLast, ...s.volAll }) };
    return s;
  }
  // 每次都從目前存的內容改那一筆,不會蓋掉工具列選單同時改的
  let lock = Promise.resolve();
  const edit = (k, fn) => lock = lock.then(async () => { const s = await read(); await chrome.storage.local.set({ [k]: fn(s[k]) }); }).catch(() => {});

  // 開關、模式、目標響度
  function controls(v, change) {
    const mode = document.createElement('select'), t = document.createElement('input'), u = document.createElement('span');
    mode.append(new Option('標準', 'std'), new Option('強(夜間)', 'strong')); mode.value = v.mode; mode.className = 'vMode'; mode.title = '標準:說話跟唱歌拉近,保留歌曲裡的強弱。強:差距很小,適合夜間';
    Object.assign(t, { type: 'number', min: -30, max: -10, step: 1, value: v.target, className: 'vT', title: '目標響度,-30~-10;數字越大越大聲' });
    u.textContent = 'LUFS'; u.className = 'hint'; u.style.margin = '0';
    mode.onchange = () => change({ mode: mode.value }); t.onchange = () => change({ target: norm({ target: t.value }).target });
    return [mode, t, u];
  }
  function draw(k, list) {
    const box = LIST[k]; box.textContent = '';
    if (!list.length) { const d = document.createElement('div'); d.className = 'hint'; d.textContent = k === 'volSites' ? '還沒有指定網站' : '還沒有指定頻道;在工具列選單開關過固定音量的頻道也會列在這裡'; box.append(d); return; }
    for (const x of list) {
      const key = keyOf(k, x), d = document.createElement('div'), n = document.createElement('span'), on = document.createElement('select'), del = document.createElement('button');
      d.className = 'vRow'; n.className = 'vName';
      n.textContent = k === 'volSites' ? x.host : `${SITE[x.site] || x.site}・${x.name || x.ids[0]}`; n.title = k === 'volSites' ? '含子網域' : (x.ids || []).join(' ');
      on.append(new Option('自動開啟', '1'), new Option('不使用', '0')); on.value = x.on ? '1' : '0'; on.className = 'vOn';
      const change = o => edit(k, l => l.map(y => keyOf(k, y) === key ? { ...y, ...norm({ ...y, ...o }) } : y));
      on.onchange = () => change({ on: on.value === '1' });
      del.textContent = '刪除'; del.className = 'gray'; del.onclick = () => edit(k, l => l.filter(y => keyOf(k, y) !== key));
      const c = controls(norm(x), change); if (!x.on) c.forEach(e => { e.style.visibility = 'hidden'; });
      d.append(n, on, ...c, del); box.append(d);
    }
  }
  async function show() {
    const s = await read(), all = $('volAll_');
    $('volAllOn').checked = s.volAll.on; all.textContent = '';
    if (s.volAll.on) all.append(...controls(s.volAll, o => edit('volAll', v => norm({ ...v, ...o }))));
    draw('volSites', s.volSites); draw('volChans', s.volChans);
  }
  $('volAllOn').onchange = e => edit('volAll', v => norm({ ...v, on: e.target.checked }));
  chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && (c.volSites || c.volChans || c.volAll)) show(); });

  const last = async () => { const s = await read(); return norm({ ...s.volLast, on: true }); };
  const add = async (k, item, msg) => {
    const v = await last(), same = k === 'volSites' ? y => y.host === item.host : y => y.site === item.site && (y.ids || []).some(i => item.ids.includes(i));
    await edit(k, l => [{ ...item, ...(l.find(same) ? norm({ ...l.find(same), on: true }) : v) }, ...l.filter(y => !same(y))].slice(0, 300));
    say(msg, '已加入:' + (item.host || item.name));
  };
  // 網站
  $('volSiteAdd').onclick = async () => {
    const host = $('volSiteIn').value.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/[/:?#].*$/, '').replace(/^www\./, '');
    if (!/^[^\s.]+(\.[^\s.]+)+$/.test(host) && host !== 'localhost') return say($('volSiteMsg'), '請填網域,例如 nicovideo.jp', true);
    await add('volSites', { host }, $('volSiteMsg')); $('volSiteIn').value = '';
  };
  // 頻道:貼網址、@帳號或頻道名稱
  $('volChanAdd').onclick = async () => {
    let t = $('volChanIn').value.trim(), site = $('volChanSite').value;
    if (!t) return say($('volChanMsg'), '請貼上頻道網址,或填 @帳號、頻道名稱', true);
    const m = t.replace(/^https?:\/\//i, '').match(/^(?:[\w-]+\.)*(youtube\.com|twitch\.tv|twitcasting\.tv)\/(.*)$/i);
    if (m) {
      site = m[1].toLowerCase().split('.')[0];
      const p = m[2].split(/[?#]/)[0].split('/').filter(Boolean).map(x => { try { return decodeURIComponent(x); } catch { return x; } });
      t = site === 'youtube' ? (p[0] && p[0].startsWith('@') ? p[0] : p[0] === 'channel' ? p[1] : '') : p[0] === 'videos' ? '' : p[0];
      if (!t) return say($('volChanMsg'), '這不是頻道網址;影片請先開著,再按「從目前分頁帶入」', true);
    }
    await add('volChans', { site, ids: [id1(t)], name: t }, $('volChanMsg')); $('volChanIn').value = '';
  };
  $('volChanTab').onclick = async () => {
    say($('volChanMsg'), '讀取中…');
    const r = await chrome.runtime.sendMessage({ type: 'chanOfTab' }).catch(e => ({ ok: false, error: e.message }));
    const ids = [...new Set(((r && r.ids) || []).map(id1).filter(Boolean))];
    if (!r || !r.ok || !ids.length || !SITE[r.site]) return say($('volChanMsg'), (r && r.error) || '讀不到頻道;請先開著直播或影片頁面', true);
    await add('volChans', { site: r.site, ids, name: r.names[0] || r.ids[0] }, $('volChanMsg'));
  };
  for (const [i, b] of [['volSiteIn', 'volSiteAdd'], ['volChanIn', 'volChanAdd']]) $(i).addEventListener('keydown', e => { if (e.key === 'Enter') $(b).click(); });
  show();
})();
