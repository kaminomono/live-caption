// 修正字典編輯器(與 FWhisperGUI 共用字典檔,格式與其字典編輯器相同)
const DictEditor = (() => {
  const TEMPLATE = '# FWhisperGUI 修正字典(建議用程式內的字典編輯器修改)\n'
    + '# 錯字 => 正確\n# 錯1|錯2 => 正確\n# re:正規式 => 取代\n# +熱詞(轉錄時提示模型)\n'
    + '# 緊接在規則上一行的 # 註解會當成該規則的備註\n\n';
  const KINDS = ['替換', '正規式', '熱詞', '無效'];

  let list = [];
  let cur = null;     // {name, mtime, text, rows, tableEdited}
  let view = 'table';
  let dirty = false;
  let opened = false;

  // ---------- 文字 ↔ 規則(移植自 FWhisperGUI parse_rows / row_lines / rows_to_text) ----------
  const mk = (kind = '替換', wrong = '', right = '', hot = false, note = '') => ({ kind, wrong, right, hot, note });

  function parseRows(text) {
    const rows = []; let note = [];
    for (const ln of text.split(/\r?\n/)) {
      const s = ln.trim();
      if (!s) { note = []; continue; }
      if (s.startsWith('#')) { note.push(s.slice(1).trim()); continue; }
      const nt = note.join(' / '); note = [];
      if (s.startsWith('+')) {
        const w = s.slice(1).trim();
        if (!w) continue;
        const prev = rows[rows.length - 1];
        if (prev && prev.kind === '替換' && prev.right === w && !prev.hot && !nt) prev.hot = true;
        else rows.push(mk('熱詞', '', w, true, nt));
      } else if (s.includes('=>')) {
        const i = s.indexOf('=>');
        const a = s.slice(0, i).trim(), b = s.slice(i + 2).trim();
        if (a.startsWith('re:')) rows.push(mk('正規式', a.slice(3), b, false, nt));
        else rows.push(mk('替換', a, b, false, nt));
      } else rows.push(mk('無效', s, '', false, nt));
    }
    return rows;
  }

  function rowLines(r) {
    const out = r.note ? ['# ' + r.note] : [];
    if (r.kind === '替換') {
      out.push(`${r.wrong} => ${r.right}`);
      if (r.hot && r.right) out.push('+' + r.right);
    } else if (r.kind === '正規式') out.push(`re:${r.wrong} => ${r.right}`);
    else if (r.kind === '熱詞') out.push('+' + r.right);
    else out.push('# 無效: ' + r.wrong, '');
    return out;
  }

  function rowsToText(rows) {
    const lines = [TEMPLATE.replace(/\n+$/, ''), ''];
    for (const r of rows) lines.push(...rowLines(r));
    return lines.join('\n').replace(/\n+$/, '') + '\n';
  }

  // ---------- 翻譯術語表(<名稱>.terms,只給直播即時字幕用;格式:原文 => 譯名 #備註) ----------
  const TERMS_HEAD = '# 翻譯術語表(與 FWhisperGUI 共用)\n# 原文 => 譯名 #備註\n'
    + '# [頻道 平台|頻道名稱|@handle 或頻道 ID] 之後的術語只用在那個頻道(優先於一般術語);[全部] 回到一般術語\n';
  // 頻道專用術語(v1.25.1):每列可指定平台、頻道名稱、@handle / 頻道 ID;存檔時依頻道分區段寫成 [頻道 …]
  const CH_SITES = [['', '全部頻道'], ['youtube', 'YouTube'], ['twitch', 'Twitch'], ['twitcasting', 'TwitCasting'], ['other', '其他']];
  const SITE_IN = { youtube: 'youtube', twitch: 'twitch', twitcasting: 'twitcasting', '其他': 'other', other: 'other', '全部': '', all: '' };
  const SITE_OUT = { '': '全部', youtube: 'YouTube', twitch: 'Twitch', twitcasting: 'TwitCasting', other: '其他' };
  const isId = x => x.startsWith('@') || /^UC[\w-]{20,}$/.test(x);
  function parseChannel(head) {
    const parts = head.split(/[|｜]/).map(x => x.trim());
    let site = '', name = '', id = '';
    if (parts.length && parts[0].toLowerCase() in SITE_IN) { site = SITE_IN[parts.shift().toLowerCase()]; [name = '', id = ''] = parts; }
    else { name = parts.find(x => x && !isId(x)) || ''; id = parts.find(isId) || ''; }   // v1.25.0 的 [頻道 名稱|@handle]
    return { site, name, id };
  }
  function parseTerms(text) {
    const out = [];
    let ch = { site: '', name: '', id: '' };
    for (let ln of (text || '').split(/\r?\n/)) {
      ln = ln.trim();
      if (!ln || ln.startsWith('#')) continue;
      const m = ln.match(/^\[\s*(?:頻道|频道|channel)\s*[:：]?\s*(.*?)\s*\]$/i);
      if (m || /^\[(全部|all)\]$/i.test(ln)) { ch = m ? parseChannel(m[1]) : { site: '', name: '', id: '' }; continue; }
      let note = '';
      const k = ln.indexOf(' #');
      if (k >= 0) { note = ln.slice(k + 2).trim(); ln = ln.slice(0, k); }
      const sep = ln.includes('=>') ? '=>' : ln.includes('->') ? '->' : null;
      if (!sep) continue;
      const i = ln.indexOf(sep);
      const src = ln.slice(0, i).trim(), dst = ln.slice(i + sep.length).trim();
      if (src && dst) out.push({ src, dst, note, ...ch });
    }
    return out;
  }
  // 頻道區段的鍵:平台|名稱|@handle(一般術語 = '||')
  const secKey = r => [r.site || '', (r.name || '').trim(), (r.id || '').trim()].join('|');
  // 檔案裡出現過的頻道區段(依順序,包含還沒有術語的空區段;v1.26.0)
  function parseSecs(text) {
    const out = [];
    for (const ln of (text || '').split(/\r?\n/)) {
      const m = ln.trim().match(/^\[\s*(?:頻道|频道|channel)\s*[:：]?\s*(.*?)\s*\]$/i);
      if (!m) continue;
      const c = parseChannel(m[1]);
      if ((c.site || c.name || c.id) && !out.some(x => secKey(x) === secKey(c))) out.push(c);
    }
    return out;
  }
  function termsToText(rows, secs = []) {
    const line = r => `${r.src.trim()} => ${r.dst.trim()}` + (r.note.trim() ? ` #${r.note.trim()}` : '');
    const ok = rows.filter(r => r.src.trim() && r.dst.trim());
    const key = secKey;
    // 一般術語在前,各頻道依區段順序(再來是第一次出現的順序);空的頻道區段也保留(FWhisperGUI 也能只建立區段)
    const groups = new Map();
    for (const c of secs) groups.set(key(c), []);
    for (const r of ok) { const k = key(r); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
    const out = [...(groups.get('||') || []).map(line)];
    for (const [k, rs] of groups) {
      if (k === '||') continue;
      const [site, name, id] = k.split('|');
      out.push('', `[頻道 ${SITE_OUT[site] || '全部'}|${name}|${id}]`, ...rs.map(line));
    }
    if (groups.size > 1 || !groups.has('||')) out.push('', '[全部]');
    return ok.length || groups.size > (groups.has('||') ? 1 : 0) ? TERMS_HEAD + out.join('\n').replace(/^\n+/, '') + '\n' : '';
  }

  // ---------- 遊戲名詞(字典名稱.games,與 FWhisperGUI 共用;v1.26.0) ----------
  // [遊戲 名稱|關鍵字|關鍵字] 之後是這個遊戲的名詞「原文 => 譯名 #備註」;標題 / 遊戲分類有名稱或關鍵字時自動套用
  const GAMES_HEAD = '# 遊戲名詞:整理與 AI 翻譯遊戲實況時使用(角色、地名、道具、技能…的正確原文與常用譯名)\n'
    + '# [遊戲 名稱|關鍵字|關鍵字] 之後的名詞屬於那個遊戲;標題、檔名或資料夾含有名稱或關鍵字時自動套用\n'
    + '# 每行「原文 => 譯名 #備註」;例:\n# [遊戲 ELDEN RING|エルデンリング|エルデン]\n# 褪せ人 => 褪色者 #主角\n';
  function parseGames(text) {
    const out = [];
    let g = null;
    for (let ln of (text || '').split(/\r?\n/)) {
      ln = ln.trim();
      if (!ln || ln.startsWith('#')) continue;
      const m = ln.match(/^\[\s*(?:遊戲|游戏|game)\s*[:：]?\s*(.*?)\s*\]$/i);
      if (m) {
        const parts = m[1].split(/[|｜]/).map(x => x.trim()).filter(Boolean);
        g = parts.length ? { name: parts[0], kws: parts.slice(1), terms: [] } : null;
        if (g) out.push(g);
        continue;
      }
      if (/^\[(全部|all)\]$/i.test(ln)) { g = null; continue; }
      if (g) { const t = parseTerms(ln)[0]; if (t) g.terms.push({ src: t.src, dst: t.dst, note: t.note }); }
    }
    return out;
  }
  function gamesToText(games) {
    const out = [];
    for (const g of games) {
      if (!g.name.trim()) continue;
      out.push('', `[遊戲 ${[g.name.trim(), ...g.kws.map(k => k.trim()).filter(Boolean)].map(x => x.replace(/[|｜\]]/g, ' ')).join('|')}]`,
        ...g.terms.filter(t => t.src.trim() && t.dst.trim()).map(t => `${t.src.trim()} => ${t.dst.trim()}` + (t.note.trim() ? ` #${t.note.trim()}` : '')));
    }
    return out.length ? GAMES_HEAD + out.join('\n') + '\n' : '';
  }

  // ---------- 規則檢查(移植自 check_rule;正規式語法以服務端 Python 檢查為準) ----------
  function jsRegex(w) {
    return new RegExp(w.replace(/\(\?P</g, '(?<').replace(/\(\?P=(\w+)\)/g, '\\k<$1>'), 'u');
  }
  const alts = w => w.split('|').map(a => a.trim());

  const key = x => x.kind === '替換' ? alts(x.wrong) : [x.kind === '正規式' ? x.wrong : x.right];
  // 每種寫法出現在哪幾條(檢查整份字典時用,不用每一條都跟其他條比一次;v1.31.2)
  function dupMap(rows) {
    const m = new Map();
    rows.forEach((x, i) => { for (const w of new Set(key(x))) { const k = x.kind + '|' + w; m.has(k) ? m.get(k).push(i) : m.set(k, [i]); } });
    return m;
  }
  function check(r, rows, idx, dup) {
    const err = [], warn = [];
    const { kind: k, wrong: w, right: rt } = r;
    if (k === '無效') return { err: ['格式錯誤,這行不會生效,請修正或刪除'], warn };
    if (k === '熱詞') { if (!rt) err.push('請填寫熱詞'); }
    else {
      if (!w) err.push('請填寫錯誤寫法');
      if (w.includes('=>')) err.push('錯誤寫法不可包含 =>');
    }
    if (k === '替換' && w) {
      const a = alts(w);
      if (a.some(x => !x)) err.push('「|」前後不可空白');
      if (/^(#|\+|re:)/.test(w)) err.push('錯誤寫法不可用 # + re: 開頭');
      if (a.includes(rt)) err.push('正確寫法與錯誤寫法相同');
      if (a.some(x => [...x].length === 1)) warn.push('單一個字的替換會改到所有出現處,建議加上前後文');
      if (a.some(x => x && x !== rt && rt.includes(x))) warn.push('正確寫法包含錯誤寫法,重複套用會變疊字');
      if (!rt) warn.push('正確寫法空白 = 刪除這個詞');
    }
    if (k === '正規式' && w) {
      try { const p = jsRegex(w); if (p.test('')) err.push('正規式會匹配空字串'); }
      catch { warn.push('正規式語法可能有誤(儲存後由服務確認)'); }
    }
    const mine = new Set(key(r).filter(Boolean));
    if (dup) {
      let first = Infinity;
      for (const w of mine) for (const i of dup.get(k + '|' + w) || []) if (i !== idx) { first = Math.min(first, i); break; }
      if (first < Infinity) warn.push(`與第 ${first + 1} 條重複`);
      return { err, warn };
    }
    for (let i = 0; i < rows.length; i++) {
      if (i === idx || rows[i].kind !== k) continue;
      if (key(rows[i]).some(x => mine.has(x))) { warn.push(`與第 ${i + 1} 條重複`); break; }
    }
    return { err, warn };
  }

  // ---------- 介面 ----------
  const $ = id => document.getElementById(id);
  const status = (t, bad) => { $('dstatus').textContent = t || ''; $('dstatus').style.color = bad ? '#ef5350' : '#9ccc65'; };
  function setDirty(v) { dirty = v; $('dirty').textContent = v ? '● 尚未儲存' : ''; }
  function confirmDiscard() { return !dirty || confirm(`「${cur.name}」有尚未儲存的修改,要放棄嗎?`); }

  function offline(on) {
    $('offline').style.display = on ? 'block' : 'none';
  }

  async function refreshList(select) {
    let r;
    try { r = await Srv.req({ type: 'dict_list' }); }
    catch (e) { offline(true); status(e.message, true); return; }
    offline(false);
    list = r.dicts || [];
    const cfg = await chrome.storage.local.get({ dict: '', dictChans: {} });
    const box = $('dlist'); box.textContent = '';
    for (const d of list) {
      const div = document.createElement('div');
      div.textContent = d.name;
      const sm = document.createElement('small');
      sm.textContent = `${d.rules} 條替換 / ${d.hot} 個熱詞` + (d.terms ? ` / ${d.terms} 個譯名` : '') + (d.games ? ` / ${d.games} 個遊戲` : '');
      div.appendChild(sm);
      // 通用字典 / 綁定頻道(v1.26.1)
      const nb = (cfg.dictChans[d.name] || []).length;
      if (d.name === cfg.dict || nb) {
        const tg = document.createElement('small');
        tg.textContent = d.name === cfg.dict ? '🌐 通用字典(所有頻道)' : `📺 綁定 ${nb} 個頻道`;
        tg.style.color = d.name === cfg.dict ? '#81c784' : '#90caf9';
        div.appendChild(tg);
      }
      div.classList.toggle('on', cur && cur.name === d.name);
      div.onclick = () => select_(d.name);
      box.appendChild(div);
    }
    // 同步一般設定頁的字典下拉選單
    const sel = $('dict'), v = sel.value;
    setOptions(sel, list.map(d => d.name), v, true);
    if (select && list.some(d => d.name === select)) await select_(select, true);
  }

  async function select_(name, force) {
    if (!force && cur && cur.name === name) return;
    if (!force && !confirmDiscard()) return;
    const r = await Srv.req({ type: 'dict_read', name });
    if (r.type === 'error') { status(r.msg, true); return; }
    cur = { name: r.name, mtime: r.mtime || null, text: r.text, rows: parseRows(r.text), tableEdited: false,
            terms: r.terms || '', termRows: parseTerms(r.terms), termSecs: parseSecs(r.terms), termsEdited: false, termSec: '||',
            tmtime: r.tmtime ?? null, gmtime: r.gmtime ?? null,
            gamesText: r.games || '', games: parseGames(r.games), gamesEdited: false, gameIdx: 0 };
    setDirty(false);
    $('dname').textContent = r.name;
    [...$('dlist').children].forEach(d => d.classList.toggle('on', d.firstChild.textContent === r.name));
    status('');
    draw();
    drawChan();
    loadSugg();
  }

  // ---------- 綁定頻道(v1.26.1) ----------
  // 一般設定選的字典 = 通用字典(所有頻道都用);其他字典可以綁定頻道,開到那個頻道時疊加在通用字典上(頻道的優先)。
  // 綁定記在擴充功能設定 dictChans(字典檔格式不變,FWhisperGUI 不受影響)
  let chanForm = null;
  async function drawChan() {
    const box = $('dchan'); box.textContent = '';
    if (!cur) return;
    const cfg = await chrome.storage.local.get({ dict: '', dictChans: {} });
    if (!cur) return;
    const chs = cfg.dictChans[cur.name] || [];
    const save = async list => {
      const all = { ...cfg.dictChans };
      if (list.length) all[cur.name] = list; else delete all[cur.name];
      await chrome.storage.local.set({ dictChans: all });
      drawChan(); refreshList();
    };
    if (cur.name === cfg.dict) {
      const sp = document.createElement('span'); sp.className = 'general';
      sp.textContent = '🌐 通用字典:所有頻道都使用(一般設定的「修正字典」選的就是它)。遊戲名詞請放在這個字典。';
      box.appendChild(sp);
      if (chs.length) box.append(btn('清除綁定的頻道(通用字典不需要)', () => save([])));
      return;
    }
    const lb = document.createElement('span');
    lb.textContent = chs.length ? '綁定頻道(開到這些頻道時疊加在通用字典上,規則優先):' : '沒有綁定頻道:綁定後,開到那個頻道時會疊加在通用字典上(頻道的規則優先)';
    box.appendChild(lb);
    chs.forEach((c, i) => {
      const sp = document.createElement('span'); sp.className = 'chip'; sp.textContent = '📺 ' + chanLabel(c);
      const x = document.createElement('button'); x.textContent = '✕'; x.title = '取消綁定';
      x.onclick = () => save(chs.filter((_, j) => j !== i));
      sp.appendChild(x); box.appendChild(sp);
    });
    box.append(btn('＋ 綁定頻道', () => { chanForm = chanForm ? null : { site: 'youtube', name: '', id: '' }; drawChan(); }));
    if (!cfg.dict) { const w = document.createElement('span'); w.className = 'warn'; w.textContent = '(一般設定還沒選通用字典)'; box.appendChild(w); }
    if (chanForm) {
      const f = document.createElement('div'); f.className = 'secbox'; f.style.flexBasis = '100%'; f.style.marginTop = '4px';
      const sel = document.createElement('select');
      for (const [v, l] of CH_SITES) { if (!v) continue; const o = document.createElement('option'); o.value = v; o.textContent = l; sel.appendChild(o); }
      sel.value = chanForm.site; sel.onchange = () => { chanForm.site = sel.value; };
      const nm = textIn(chanForm.name, '頻道名稱(部分符合即可)', v => { chanForm.name = v; });
      const id = textIn(chanForm.id, '@handle 或頻道 ID / 帳號', v => { chanForm.id = v; });
      nm.oninput = () => { chanForm.name = nm.value; }; id.oninput = () => { chanForm.id = id.value; };
      f.append(field('平台', sel), field('頻道名稱', nm, '200px'), field('@handle / 頻道 ID', id, '200px'),
        btn('從目前分頁帶入', async () => {
          const r = await fromTab(); if (!r) return;
          chanForm = { site: r.site || chanForm.site, name: r.names[0] || '', id: r.ids.find(x => x.startsWith('@')) || r.ids[0] || '' };
          drawChan();
        }),
        btn('綁定', () => {
          const c = { site: chanForm.site, name: chanForm.name.trim(), id: tidyId(chanForm.site, chanForm.id) };
          if (!c.name && !c.id) { status('請填頻道名稱或 @handle / ID', true); return; }
          if (chs.some(x => secKey(x) === secKey(c))) { status('已經綁定這個頻道', true); return; }
          chanForm = null; save([...chs, c]);
        }, ''), btn('取消', () => { chanForm = null; drawChan(); }));
      box.appendChild(f);
    }
  }

  function draw() {
    const body = $('dbody'); body.textContent = '';
    const has = !!cur;
    for (const id of ['vTable', 'vText', 'vTerms', 'vGames', 'dFilter', 'dAdd', 'dSugg', 'dSave', 'dRevert']) $(id).disabled = !has;
    if (!has) { body.innerHTML = '<div id="dempty">請從左側選擇或新增字典</div>'; return; }
    $('vTable').classList.toggle('on', view === 'table');
    $('vText').classList.toggle('on', view === 'text');
    $('vTerms').classList.toggle('on', view === 'terms');
    $('vGames').classList.toggle('on', view === 'games');
    $('dFilter').style.display = $('dAdd').style.display = view === 'text' ? 'none' : '';
    $('dAdd').textContent = view === 'terms' || view === 'games' ? '＋ 新增譯名' : '＋ 新增規則';
    if (view === 'terms') { drawTerms(); return; }
    if (view === 'games') { drawGames(); return; }
    if (view === 'text') {
      const ta = document.createElement('textarea');
      ta.id = 'dtext'; ta.spellcheck = false;
      ta.value = cur.tableEdited ? rowsToText(cur.rows) : cur.text;
      ta.oninput = () => setDirty(true);
      body.appendChild(ta);
      return;
    }
    drawTable();
  }

  function input(val, ph, fn, disabled) {
    const e = document.createElement('input');
    e.type = 'text'; e.value = val; e.placeholder = ph; e.disabled = !!disabled;
    e.oninput = () => fn(e.value);
    return e;
  }

  function drawTable() {
    const body = $('dbody'); body.textContent = '';
    const rows = cur.rows, f = $('dFilter').value.trim();
    const t = document.createElement('table');
    t.innerHTML = '<thead><tr><th></th><th style="width:90px">類型</th><th>錯誤寫法 / 正規式</th><th>正確寫法 / 熱詞</th>'
      + '<th style="width:40px">熱詞</th><th style="width:22%">備註</th><th style="width:40px"></th></tr></thead>';
    const tb = document.createElement('tbody');
    const edited = () => { cur.tableEdited = true; setDirty(true); };
    const dup = dupMap(rows);
    let nErr = 0;
    rows.forEach((r, i) => {
      const c0 = check(r, rows, i, dup);
      if (c0.err.length) nErr++;
      if (f && ![r.wrong, r.right, r.note].some(x => x.includes(f))) return;
      const tr = document.createElement('tr');
      const msg = document.createElement('div');
      const recheck = c => {
        c = c || check(r, rows, i);
        tr.classList.toggle('bad', c.err.length > 0);
        msg.textContent = '';
        for (const x of c.err) { const d = document.createElement('div'); d.className = 'err'; d.textContent = '✖ ' + x; msg.appendChild(d); }
        for (const x of c.warn) { const d = document.createElement('div'); d.className = 'warn'; d.textContent = '⚠ ' + x; msg.appendChild(d); }
      };
      const n = document.createElement('td'); n.className = 'n'; n.textContent = i + 1;
      const kc = document.createElement('td');
      const ks = document.createElement('select');
      for (const k of KINDS) { const o = document.createElement('option'); o.value = o.textContent = k; ks.appendChild(o); }
      ks.value = r.kind;
      ks.onchange = () => { r.kind = ks.value; if (r.kind === '熱詞') r.hot = true; edited(); drawTable(); };
      kc.appendChild(ks);
      const wc = document.createElement('td');
      wc.appendChild(input(r.wrong, r.kind === '替換' ? '錯1|錯2' : r.kind === '正規式' ? '正規式' : '',
        v => { r.wrong = v; edited(); recheck(); }, r.kind === '熱詞'));
      wc.appendChild(msg);
      const rc = document.createElement('td');
      rc.appendChild(input(r.right, r.kind === '熱詞' ? '熱詞' : '正確寫法', v => { r.right = v; edited(); recheck(); }));
      const hc = document.createElement('td'); hc.className = 'chk';
      const hb = document.createElement('input'); hb.type = 'checkbox';
      hb.checked = r.kind === '熱詞' || r.hot; hb.disabled = r.kind !== '替換';
      hb.title = '同時把正確寫法加入熱詞(轉錄時提示模型)';
      hb.onchange = () => { r.hot = hb.checked; edited(); };
      hc.appendChild(hb);
      const nc = document.createElement('td');
      nc.appendChild(input(r.note, '備註', v => { r.note = v; edited(); }));
      const dc = document.createElement('td');
      const db = document.createElement('button'); db.className = 'gray'; db.textContent = '✕'; db.title = '刪除這條';
      db.onclick = () => { rows.splice(i, 1); edited(); drawTable(); };
      dc.appendChild(db);
      tr.append(n, kc, wc, rc, hc, nc, dc);
      tb.appendChild(tr);
      recheck(c0);
    });
    t.appendChild(tb);
    body.appendChild(t);
    if (!rows.length) {
      const e = document.createElement('div'); e.id = 'dempty'; e.textContent = '還沒有規則,按「＋ 新增規則」開始';
      body.appendChild(e);
    }
    status(`共 ${rows.length} 條規則` + (nErr ? `,${nErr} 條有錯誤(不會生效)` : ''), nErr > 0);
  }

  // ---------- 區段列(翻譯術語表的頻道區段、遊戲名詞的遊戲;v1.26.0,仿 FWhisperGUI 的「頻道區段」) ----------
  function chip(label, n, on, fn) {
    const b = document.createElement('button');
    b.className = 'chip' + (on ? ' on' : ''); b.textContent = label;
    if (n !== null) { const sm = document.createElement('small'); sm.textContent = ' ' + n; b.appendChild(sm); }
    b.onclick = fn;
    return b;
  }
  function field(label, el, width) {
    const w = document.createElement('label'); w.className = 'secf';
    const sp = document.createElement('span'); sp.textContent = label; w.append(sp, el);
    if (width) el.style.width = width;
    return w;
  }
  const textIn = (v, ph, fn) => { const e = document.createElement('input'); e.type = 'text'; e.value = v; e.placeholder = ph; e.onchange = () => fn(e.value); return e; };
  const btn = (t, fn, cls = 'gray') => { const b = document.createElement('button'); b.className = cls; b.textContent = t; b.onclick = fn; return b; };
  // 譯名表格(原文 / 譯名 / 備註);rows 是要顯示的那幾列,all 是整份(刪除用)
  function termTable(rows, all, edited, redraw) {
    const f = $('dFilter').value.trim();
    const t = document.createElement('table');
    t.innerHTML = '<thead><tr><th></th><th>原文</th><th>譯名</th><th style="width:28%">備註(Sakura 會參考)</th><th style="width:40px"></th></tr></thead>';
    const tb = document.createElement('tbody');
    rows.forEach((r, i) => {
      if (f && ![r.src, r.dst, r.note].some(x => x.includes(f))) return;
      const tr = document.createElement('tr');
      const n = document.createElement('td'); n.className = 'n'; n.textContent = i + 1;
      const td = (val, ph, fn) => { const c = document.createElement('td'); c.appendChild(input(val, ph, fn)); return c; };
      const del = document.createElement('td');
      del.appendChild(btn('✕', () => { all.splice(all.indexOf(r), 1); edited(); redraw(); }));
      tr.append(n, td(r.src, '原文', v => { r.src = v; edited(); }), td(r.dst, '譯名', v => { r.dst = v; edited(); }),
        td(r.note, '備註', v => { r.note = v; edited(); }), del);
      tb.appendChild(tr);
    });
    t.appendChild(tb);
    return t;
  }
  // 從目前的直播分頁讀頻道 / 遊戲(背景 chanOfTab)
  async function fromTab() {
    status('讀取目前的直播分頁…');
    const r = await chrome.runtime.sendMessage({ type: 'chanOfTab' }).catch(() => null);
    if (!r || !r.ok) { status((r && r.error) || '背景沒有回應', true); return null; }
    status(`讀到:${r.title || r.url || '目前分頁'}`);
    return r;
  }
  const tidyId = (site, id) => {
    id = (id || '').trim().replace(/[|｜\]]/g, ' ');
    // YouTube 的 handle 補上 @(與 FWhisperGUI 相同)
    if (id && (site === 'youtube' || site === '') && !id.startsWith('@') && !/^UC[\w-]{20,}$/.test(id)) id = '@' + id;
    return id;
  };

  function drawTerms() {
    const body = $('dbody'); body.textContent = '';
    const rows = cur.termRows;
    const edited = () => { cur.termsEdited = true; setDirty(true); };
    // 區段:一般術語 + 檔案裡的頻道區段 + 列裡出現的其他頻道
    const secs = [...cur.termSecs];
    for (const r of rows) if (secKey(r) !== '||' && !secs.some(c => secKey(c) === secKey(r))) secs.push({ site: r.site || '', name: r.name || '', id: r.id || '' });
    cur.termSecs = secs;
    if (cur.termSec !== '||' && !secs.some(c => secKey(c) === cur.termSec)) cur.termSec = '||';
    const tip = document.createElement('div');
    tip.className = 'hint'; tip.style.margin = '0 0 6px';
    tip.textContent = '翻譯時遇到原文就照指定譯名翻(例:ぺこら → 佩克拉),只有句子裡實際出現的詞會帶進提示詞。'
      + '頻道區段的術語只用在那個頻道,優先於一般術語(遊戲名詞又更優先);與 FWhisperGUI 共用同一個檔案。';
    body.appendChild(tip);
    const bar = document.createElement('div'); bar.className = 'secbar';
    const cnt = k => rows.filter(r => secKey(r) === k).length;
    bar.appendChild(chip('一般術語', cnt('||'), cur.termSec === '||', () => { cur.termSec = '||'; drawTerms(); }));
    for (const c of secs) bar.appendChild(chip('📺 ' + chanLabel(c), cnt(secKey(c)), cur.termSec === secKey(c), () => { cur.termSec = secKey(c); drawTerms(); }));
    bar.appendChild(btn('＋ 新增頻道區段', () => {
      const c = { site: 'youtube', name: '', id: '' , _new: true };
      cur.termSecs.push(c); cur.termSec = secKey(c); edited(); drawTerms();
    }));
    body.appendChild(bar);
    // 頻道區段的設定(平台、頻道名稱、@handle / 頻道 ID);改了會套用到這一段的所有譯名
    const sec = secs.find(c => secKey(c) === cur.termSec);
    if (sec) {
      const box = document.createElement('div'); box.className = 'secbox';
      const sel = document.createElement('select');
      for (const [v, l] of CH_SITES) { const o = document.createElement('option'); o.value = v; o.textContent = v ? l : '全部平台'; sel.appendChild(o); }
      sel.value = sec.site || '';
      const apply = (site, name, id) => {
        const old = secKey(sec);
        const nc = { site, name: (name || '').trim().replace(/[|｜\]]/g, ' '), id: tidyId(site, id) };
        if (secKey(nc) !== old && secs.some(c => c !== sec && secKey(c) === secKey(nc))) { status('已經有相同的頻道區段', true); drawTerms(); return; }
        for (const r of rows) if (secKey(r) === old) Object.assign(r, { site: nc.site, name: nc.name, id: nc.id });
        Object.assign(sec, nc); delete sec._new;
        cur.termSec = secKey(sec); edited(); drawTerms();
      };
      sel.onchange = () => apply(sel.value, sec.name, sec.id);
      box.append(field('平台', sel), field('頻道名稱', textIn(sec.name, '例:兎田ぺこら(部分符合即可)', v => apply(sec.site, v, sec.id)), '200px'),
        field('@handle / 頻道 ID', textIn(sec.id, sec.site === 'youtube' || !sec.site ? '@handle 或 UC 開頭的 ID' : '帳號 ID', v => apply(sec.site, sec.name, v)), '200px'),
        btn('從目前分頁帶入', async () => {
          const r = await fromTab(); if (!r) return;
          apply(r.site || sec.site, r.names[0] || sec.name, r.ids.find(x => x.startsWith('@')) || r.ids[0] || sec.id);
        }),
        btn('刪除區段', () => {
          const n = cnt(secKey(sec));
          if (n && !confirm(`刪除「${chanLabel(sec)}」區段和裡面的 ${n} 個譯名?`)) return;
          cur.termRows = rows.filter(r => secKey(r) !== secKey(sec));
          cur.termSecs = secs.filter(c => c !== sec); cur.termSec = '||'; edited(); drawTerms();
        }));
      const h = document.createElement('div'); h.className = 'hint'; h.style.margin = '4px 0 0';
      h.textContent = '名稱與 @handle / ID 填一個就可以:有填 ID 時比對 ID(YouTube 的 @handle 或頻道 ID、Twitch / TwitCasting 的帳號),'
        + '有填名稱時比對頁面上的頻道名稱;「其他」網站在名稱填網域;兩格都空白 = 這個平台的所有頻道。';
      box.appendChild(h);
      body.appendChild(box);
    }
    const shown = rows.filter(r => secKey(r) === cur.termSec);
    body.appendChild(termTable(shown, cur.termRows, edited, drawTerms));
    status(`共 ${rows.length} 個譯名` + (secs.length ? `(${secs.length} 個頻道區段)` : ''));
  }
  const chanLabel = c => [c.site ? (CH_SITES.find(x => x[0] === c.site) || [, c.site])[1] : '全部平台', c.name, c.id].filter(Boolean).join(' / ')
    + (!c.name && !c.id ? '(所有頻道)' : '');

  function drawGames() {
    const body = $('dbody'); body.textContent = '';
    const games = cur.games;
    const edited = () => { cur.gamesEdited = true; setDirty(true); };
    const tip = document.createElement('div');
    tip.className = 'hint'; tip.style.margin = '0 0 6px';
    tip.textContent = '遊戲實況用的角色、地名、道具、技能等譯名(字典名稱.games,與 FWhisperGUI 共用)。'
      + '直播標題、Twitch 分類或 YouTube 影片下方的遊戲卡片含有遊戲名稱或關鍵字時自動套用,優先於翻譯術語表;FWhisperGUI 整理遊戲實況時也會使用。';
    body.appendChild(tip);
    // 遊戲名詞不分頻道:只用通用字典的(v1.26.1)
    chrome.storage.local.get({ dict: '' }).then(c => {
      if (!cur || c.dict === cur.name || view !== 'games') return;
      const w = document.createElement('div'); w.className = 'hint warn'; w.style.margin = '0 0 6px';
      w.textContent = c.dict ? `遊戲名詞不分頻道:翻譯只用通用字典「${c.dict}」的遊戲名詞,這個字典的不會用到。`
        : '一般設定還沒選修正字典(通用字典):遊戲名詞要放在通用字典才會用到。';
      tip.after(w);
    });
    const bar = document.createElement('div'); bar.className = 'secbar';
    if (cur.gameIdx >= games.length) cur.gameIdx = Math.max(0, games.length - 1);
    games.forEach((g, i) => bar.appendChild(chip('🎮 ' + (g.name || '(未命名)'), g.terms.length, i === cur.gameIdx, () => { cur.gameIdx = i; drawGames(); })));
    bar.appendChild(btn('＋ 新增遊戲', () => { games.push({ name: '', kws: [], terms: [] }); cur.gameIdx = games.length - 1; edited(); drawGames(); }));
    body.appendChild(bar);
    const g = games[cur.gameIdx];
    if (!g) { const e = document.createElement('div'); e.className = 'hint'; e.textContent = '還沒有遊戲:按「＋ 新增遊戲」,填好名稱後可以按「🔍 搜尋名詞」找名詞。'; body.appendChild(e); status(''); return; }
    const box = document.createElement('div'); box.className = 'secbox';
    box.append(field('遊戲名稱', textIn(g.name, '例:ELDEN RING', v => { g.name = v.trim(); edited(); drawGames(); }), '200px'),
      field('關鍵字', textIn(g.kws.join(', '), '逗號分隔,例:エルデンリング, エルデン', v => { g.kws = v.split(/[,，、]/).map(x => x.trim()).filter(Boolean); edited(); drawGames(); }), '280px'),
      btn('從目前分頁帶入', async () => {
        const r = await fromTab(); if (!r) return;
        if (!r.cat) { status('這個分頁沒有遊戲分類(Twitch 分類 / YouTube 遊戲卡片);請自己填遊戲名稱', true); return; }
        if (!g.name) g.name = r.cat; else if (!g.kws.includes(r.cat) && r.cat !== g.name) g.kws.push(r.cat);
        edited(); drawGames();
      }),
      btn('🔍 搜尋名詞', () => { gs.open = !gs.open; drawGames(); }, gs.open ? '' : 'gray'),
      btn('刪除遊戲', () => {
        if (g.terms.length && !confirm(`刪除「${g.name}」和裡面的 ${g.terms.length} 個名詞?`)) return;
        games.splice(cur.gameIdx, 1); edited(); drawGames();
      }));
    const h = document.createElement('div'); h.className = 'hint'; h.style.margin = '4px 0 0';
    h.textContent = '比對時大小寫、全形半形視為相同;名稱或關鍵字比對到最長的那個遊戲優先。關鍵字建議放日文名稱、簡稱(例:エペ)。';
    box.appendChild(h);
    body.appendChild(box);
    if (gs.open) body.appendChild(searchPanel(g, edited));
    body.appendChild(termTable(g.terms, g.terms, edited, drawGames));
    status(`${games.length} 個遊戲,共 ${games.reduce((a, x) => a + x.terms.length, 0)} 個名詞`);
  }

  // ---------- 搜尋遊戲名詞(v1.26.1,game-search.js) ----------
  // 來源可多選:AI 知識 / 字幕存檔 / Wikipedia / 自訂 Wiki 網址;結果勾選後加進這個遊戲(還要按儲存)
  const gs = { open: false, src: ['ai', 'arch', 'wiki', 'url'], busy: false, game: '', items: [], log: '', urls: null };
  function searchPanel(g, edited) {
    const p = document.createElement('div'); p.className = 'gsearch';
    if (gs.game !== g.name) { gs.game = g.name; gs.items = []; gs.log = ''; gs.urls = null; }
    const row = document.createElement('div');
    for (const [k, l, t] of [['ai', 'AI 知識', 'AI 依自己的知識列出(雲端模型較準;小型本機模型容易編造,請確認後再勾)'],
      ['arch', '字幕存檔', '標題含遊戲名稱或關鍵字的存檔(最新 5 場),找字幕裡實際出現的名詞'],
      ['wiki', 'Wikipedia', '日文條目(含登場人物條目)+ 中文條目'], ['url', 'Wiki 網址', '下面填的網址(Fandom 等)']]) {
      const lb = document.createElement('label'); lb.className = 'ck'; lb.title = t;
      const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = gs.src.includes(k);
      cb.onchange = () => { gs.src = cb.checked ? [...gs.src, k] : gs.src.filter(x => x !== k); };
      lb.append(cb, ' ' + l); row.appendChild(lb);
    }
    const go = btn(gs.busy ? '停止' : '開始搜尋', () => {
      if (gs.busy) { GameSearch.stop(); return; }
      runSearch(g);
    }, gs.busy ? 'red' : '');
    row.appendChild(go);
    p.appendChild(row);
    const ta = document.createElement('textarea'); ta.rows = 2;
    ta.placeholder = 'Wiki 網址,每行一個(例:https://eldenring.fandom.com/wiki/Characters、角色或道具的列表頁效果最好)';
    chrome.storage.local.get({ gameWikis: {} }).then(c => { if (gs.urls === null) gs.urls = c.gameWikis[g.name] || ''; ta.value = gs.urls; });
    ta.oninput = () => { gs.urls = ta.value; };
    ta.onchange = async () => {
      const c = await chrome.storage.local.get({ gameWikis: {} });
      const all = { ...c.gameWikis };
      if (ta.value.trim()) all[g.name] = ta.value.trim(); else delete all[g.name];
      chrome.storage.local.set({ gameWikis: all });
    };
    p.appendChild(ta);
    const pg = document.createElement('div'); pg.className = 'prog'; pg.id = 'gsProg'; pg.textContent = gs.log; p.appendChild(pg);
    if (gs.items.length) {
      const t = document.createElement('table');
      t.innerHTML = '<thead><tr><th style="width:30px"></th><th>原文</th><th>譯名</th><th style="width:60px">類型</th><th>來源</th></tr></thead>';
      const tb = document.createElement('tbody');
      for (const e of gs.items) {
        const tr = document.createElement('tr');
        const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = e.on; cb.onchange = () => { e.on = cb.checked; };
        const td = (...c) => { const d = document.createElement('td'); d.append(...c); return d; };
        const sm = document.createElement('small'); sm.textContent = e.from.join('、');
        tr.append(td(cb), td(input(e.src, '原文', v => { e.src = v; })), td(input(e.tr, '譯名', v => { e.tr = v; })), td(e.type), td(sm));
        tb.appendChild(tr);
      }
      t.appendChild(tb); p.appendChild(t);
      const bar = document.createElement('div'); bar.className = 'row'; bar.style.marginTop = '6px';
      bar.append(btn('全選 / 全不選', () => { const on = !gs.items.every(e => e.on); gs.items.forEach(e => { e.on = on; }); drawGames(); }),
        btn('加入勾選的名詞', () => {
          const pick = gs.items.filter(e => e.on && e.src.trim() && e.tr.trim());
          if (!pick.length) { status('沒有勾選', true); return; }
          const have = new Set(g.terms.map(t => gNormE(t.src)));
          let n = 0;
          for (const e of pick) if (!have.has(gNormE(e.src))) { g.terms.push({ src: e.src.trim(), dst: e.tr.trim(), note: e.type || '' }); n++; }
          gs.items = gs.items.filter(e => !pick.includes(e));
          edited(); drawGames();
          status(`已加入 ${n} 個名詞,記得按「儲存」`);
        }, ''));
      p.appendChild(bar);
    }
    return p;
  }
  const gNormE = s => String(s || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
  async function runSearch(g) {
    if (!g.name) { status('請先填遊戲名稱', true); return; }
    if (!gs.src.length) { status('請至少勾一個來源', true); return; }
    const urls = String(gs.urls || '').split(/\s+/).filter(u => /^https?:\/\//i.test(u));
    if (gs.src.length === 1 && gs.src[0] === 'url' && !urls.length) { status('請填 Wiki 網址', true); return; }
    gs.busy = true; gs.items = []; gs.log = ''; drawGames();
    const log = t => { gs.log = t; const e = $('gsProg'); if (e) e.textContent = t; };
    try {
      const r = await GameSearch.run({ game: g.name, kws: g.kws, sources: gs.src, urls, have: g.terms, log });
      gs.items = r.items;
      gs.log = `找到 ${r.items.length} 個新的名詞候選(已經在這個遊戲裡的不列)` + (r.errs.length ? '\n' + r.errs.join('\n') : '')
        + (r.items.length ? '\n請確認原文與譯名,勾選後按「加入勾選的名詞」;多個來源都有的排在前面' : '');
    } catch (e) {
      gs.log = '搜尋失敗:' + e.message;
    } finally {
      gs.busy = false;
      if (view === 'games') drawGames();
    }
  }

  function currentTerms() { return cur.termsEdited ? termsToText(cur.termRows, cur.termSecs.filter(c => !c._new || c.name || c.id)) : cur.terms; }
  function currentGames() { return cur.gamesEdited ? gamesToText(cur.games) : cur.gamesText; }

  function currentText() {
    if (view === 'text') return $('dtext').value;
    return cur.tableEdited ? rowsToText(cur.rows) : cur.text;
  }

  function switchView(v) {
    if (!cur || v === view) return;
    if (view === 'text') {
      // 純文字 → 表格:以文字內容為準重新解析
      const txt = $('dtext').value;
      if (txt !== (cur.tableEdited ? rowsToText(cur.rows) : cur.text)) {
        cur.text = txt; cur.rows = parseRows(txt); cur.tableEdited = false;
      }
    }
    view = v; draw();
  }

  async function save(force) {
    if (!cur) return;
    const text = currentText();
    if (view === 'table') {
      const dup = dupMap(cur.rows);
      const bad = cur.rows.filter((r, i) => check(r, cur.rows, i, dup).err.length).length;
      if (bad && !confirm(`有 ${bad} 條規則有錯誤,這些規則不會生效。仍要儲存嗎?`)) return;
    }
    const terms = currentTerms(), games = currentGames();
    if (cur.games.some(g => !g.name.trim() && g.terms.length) && !confirm('有遊戲沒有填名稱,那些名詞不會儲存。仍要儲存嗎?')) return;
    const msg = { type: 'dict_save', name: cur.name, text, mtime: cur.mtime, force: !!force };
    // 只送有改過的術語表 / 遊戲名詞(FWhisperGUI 可能同時在改;tmtime / gmtime 用來檢查衝突)
    if (cur.termsEdited) Object.assign(msg, { terms, tmtime: cur.tmtime });
    if (cur.gamesEdited) Object.assign(msg, { games, gmtime: cur.gmtime });
    const r = await Srv.req(msg);
    if (r.conflict) {
      if (confirm(r.msg + '\n\n按「確定」強制覆蓋,按「取消」放棄儲存(可先複製內容再重新載入)。')) return save(true);
      return;
    }
    if (!r.ok) { status(r.msg || '儲存失敗', true); return; }
    cur.text = text; cur.mtime = r.mtime; cur.rows = parseRows(text); cur.tableEdited = false;
    cur.terms = terms; cur.termRows = parseTerms(terms); cur.termSecs = parseSecs(terms); cur.termsEdited = false;
    cur.gamesText = games; cur.games = parseGames(games); cur.gamesEdited = false;
    if ('tmtime' in r) { cur.tmtime = r.tmtime; cur.gmtime = r.gmtime; }
    setDirty(false);
    if (r.errs && r.errs.length) status('已儲存,但有規則無效:' + r.errs.map(e => `第 ${e.line} 行 ${e.msg}`).join(';'), true);
    else status('已儲存。字幕轉錄中也會在下一句立即生效。');
    loadSugg();   // 已加成規則的建議不再列出
    refreshList();
    if (view === 'table') drawTable();
    else if (view === 'terms') drawTerms();
    else if (view === 'games') drawGames();
  }

  async function create() {
    if (!confirmDiscard()) return;
    const name = prompt('新字典名稱(例如頻道或主播名稱):');
    if (!name || !name.trim()) return;
    if (list.some(d => d.name === name.trim())) { alert('已有同名字典'); return; }
    const r = await Srv.req({ type: 'dict_save', name: name.trim(), text: TEMPLATE, overwrite: false });
    if (!r.ok) { status(r.msg || '建立失敗', true); return; }
    setDirty(false);
    await refreshList(r.name);
  }

  async function rename() {
    if (!cur || !confirmDiscard()) return;
    const name = prompt('新名稱:', cur.name);
    if (!name || !name.trim() || name.trim() === cur.name) return;
    const r = await Srv.req({ type: 'dict_rename', name: cur.name, new_name: name.trim() });
    if (!r.ok) { status(r.msg || '重新命名失敗', true); return; }
    const set = await lcLoad();
    if (set.dict === r.old) await chrome.storage.local.set({ dict: r.name });
    if (set.dictChans[r.old]) {   // 綁定的頻道跟著改名
      const all = { ...set.dictChans, [r.name]: set.dictChans[r.old] }; delete all[r.old];
      await chrome.storage.local.set({ dictChans: all });
    }
    setDirty(false);
    await refreshList(r.name);
    if (set.dict === r.old) $('dict').value = r.name;
  }

  async function remove() {
    if (!cur) return;
    if (!confirm(`確定刪除字典「${cur.name}」?\n(FWhisperGUI 也會一起看不到;檔案會改名成 .deleted 保留備份)`)) return;
    const r = await Srv.req({ type: 'dict_delete', name: cur.name });
    if (!r.ok) { status(r.msg || '刪除失敗', true); return; }
    const set = await lcLoad();
    if (set.dict === cur.name) await chrome.storage.local.set({ dict: '' });
    if (set.dictChans[cur.name]) { const all = { ...set.dictChans }; delete all[cur.name]; await chrome.storage.local.set({ dictChans: all }); }
    cur = null; setDirty(false); $('dname').textContent = '-'; $('dchan').textContent = '';
    await refreshList(); draw();
  }

  // ---------- 誤聽建議(字幕中疑似聽錯的字典詞)----------
  let sugg = [], suggOpen = false;
  async function loadSugg() {
    if (!cur) return;
    const r = await Srv.req({ type: 'dict_suggest', name: cur.name }).catch(() => null);
    sugg = (r && r.items) || [];
    $('dSugg').textContent = sugg.length ? `誤聽建議 (${sugg.length})` : '誤聽建議';
    drawSugg();
  }
  function drawSugg() {
    const box = $('dsugg');
    box.style.display = suggOpen && cur ? '' : 'none';
    if (!suggOpen || !cur) return;
    box.textContent = '';
    if (!sugg.length) { box.textContent = '目前沒有建議。開始字幕後,字幕裡出現和字典詞很像但寫法不同的字時會列在這裡。'; return; }
    const head = document.createElement('div');
    head.style.cssText = 'color:#aaa;font-size:12px;margin-bottom:4px';
    head.textContent = '按「加入」會新增一條替換規則(記得儲存);「忽略」之後不再建議這個寫法。';
    box.appendChild(head);
    for (const it of sugg) {
      const row = document.createElement('div'); row.className = 'sg';
      const w = document.createElement('b'); w.textContent = it.wrong;
      const a = document.createElement('span'); a.textContent = '→';
      const r = document.createElement('i'); r.textContent = it.right;
      const n = document.createElement('span'); n.textContent = '×' + it.n;
      const ex = document.createElement('span'); ex.className = 'ex'; ex.textContent = it.ex; ex.title = it.ex;
      const add = document.createElement('button'); add.textContent = '加入';
      add.onclick = () => {
        if (view !== 'table') switchView('table');
        cur.rows.push(mk('替換', it.wrong, it.right, false, '誤聽建議'));
        cur.tableEdited = true; setDirty(true); drawTable();
        sugg = sugg.filter(x => x !== it); drawSugg();
        status(`已加入「${it.wrong} => ${it.right}」,按儲存後生效`);
      };
      const ign = document.createElement('button'); ign.className = 'gray'; ign.textContent = '忽略';
      ign.onclick = async () => {
        await Srv.req({ type: 'dict_suggest_ignore', name: cur.name, wrong: it.wrong }).catch(() => null);
        sugg = sugg.filter(x => x !== it); drawSugg();
        $('dSugg').textContent = sugg.length ? `誤聽建議 (${sugg.length})` : '誤聽建議';
      };
      row.append(w, a, r, n, ex, add, ign);
      box.appendChild(row);
    }
  }

  function addRule() {
    if (!cur) return;
    $('dFilter').value = '';
    if (view === 'games') {
      if (!cur.games.length) cur.games.push({ name: '', kws: [], terms: [] });
      cur.games[cur.gameIdx || 0].terms.push({ src: '', dst: '', note: '' });
      cur.gamesEdited = true; setDirty(true); drawGames();
      const ins = $('dbody').querySelectorAll('tbody tr:last-child input[type=text]');
      if (ins[0]) { ins[0].focus(); ins[0].scrollIntoView({ block: 'nearest' }); }
      return;
    }
    if (view === 'terms') {
      // 新增到目前選的區段
      const sec = cur.termSecs.find(c => secKey(c) === cur.termSec) || { site: '', name: '', id: '' };
      cur.termRows.push({ src: '', dst: '', note: '', site: sec.site || '', name: sec.name || '', id: sec.id || '' });
      cur.termsEdited = true; setDirty(true); drawTerms();
      const ins = $('dbody').querySelectorAll('tbody tr:last-child input[type=text]');
      if (ins[0]) { ins[0].focus(); ins[0].scrollIntoView({ block: 'nearest' }); }
      return;
    }
    cur.rows.push(mk());
    cur.tableEdited = true; setDirty(true);
    drawTable();
    const ins = $('dbody').querySelectorAll('tbody tr:last-child input[type=text]');
    if (ins[0]) { ins[0].focus(); ins[0].scrollIntoView({ block: 'nearest' }); }
  }

  function wire() {
    $('dNew').onclick = create;
    $('dRename').onclick = rename;
    $('dDelete').onclick = remove;
    $('dReload').onclick = () => refreshList(cur && !dirty ? cur.name : null);
    $('dFolder').onclick = () => chrome.runtime.sendMessage({ type: 'nativeCmd', msg: { cmd: 'open_dict_folder' } })
      .then(r => { if (!r.ok) status(r.error, true); });
    $('dStartSrv').onclick = async () => {
      status('啟動服務中…');
      const r = await chrome.runtime.sendMessage({ type: 'serverStart' });
      if (!r.ok) { status(r.error, true); return; }
      refreshList(cur ? cur.name : null);
    };
    $('vTable').onclick = () => switchView('table');
    $('vText').onclick = () => switchView('text');
    $('vTerms').onclick = () => switchView('terms');
    $('vGames').onclick = () => switchView('games');
    $('dFilter').oninput = () => view === 'terms' ? drawTerms() : view === 'games' ? drawGames() : drawTable();
    $('dAdd').onclick = addRule;
    $('dSugg').onclick = () => { suggOpen = !suggOpen; $('dSugg').classList.toggle('on', suggOpen); loadSugg(); };
    $('dSave').onclick = () => save();
    $('dRevert').onclick = () => { if (cur && confirm('放棄所有未儲存的修改?')) { setDirty(false); select_(cur.name, true); } };
    addEventListener('keydown', e => {
      if (e.ctrlKey && e.key.toLowerCase() === 's' && $('dicts').classList.contains('on')) { e.preventDefault(); save(); }
    });
    addEventListener('beforeunload', e => { if (dirty) { e.preventDefault(); e.returnValue = ''; } });
    draw();
  }

  return {
    async open() {
      if (!opened) { opened = true; wire(); }
      const set = await lcLoad();
      await refreshList(!cur && set.dict ? set.dict : null);
    },
    _test: { parseRows, rowsToText, check, dupMap, parseTerms, termsToText, parseSecs, parseGames, gamesToText }
  };
})();
