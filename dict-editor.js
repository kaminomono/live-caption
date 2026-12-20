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
  const TERMS_HEAD = '# 翻譯術語表(直播即時字幕用,FWhisperGUI 不讀取)\n# 原文 => 譯名 #備註\n'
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
  function termsToText(rows) {
    const line = r => `${r.src.trim()} => ${r.dst.trim()}` + (r.note.trim() ? ` #${r.note.trim()}` : '');
    const ok = rows.filter(r => r.src.trim() && r.dst.trim());
    const key = r => [r.site || '', (r.name || '').trim(), (r.id || '').trim()].join('|');
    // 一般術語在前,各頻道依第一次出現的順序分區段
    const groups = new Map();
    for (const r of ok) { const k = key(r); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
    const out = [...(groups.get('||') || []).map(line)];
    for (const [k, rs] of groups) {
      if (k === '||') continue;
      const [site, name, id] = k.split('|');
      out.push('', `[頻道 ${SITE_OUT[site] || '全部'}|${name}|${id}]`, ...rs.map(line));
    }
    if (groups.size > 1 || !groups.has('||')) out.push('', '[全部]');
    return ok.length ? TERMS_HEAD + out.join('\n').replace(/^\n+/, '') + '\n' : '';
  }

  // ---------- 規則檢查(移植自 check_rule;正規式語法以服務端 Python 檢查為準) ----------
  function jsRegex(w) {
    return new RegExp(w.replace(/\(\?P</g, '(?<').replace(/\(\?P=(\w+)\)/g, '\\k<$1>'), 'u');
  }
  const alts = w => w.split('|').map(a => a.trim());

  function check(r, rows, idx) {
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
    const key = x => x.kind === '替換' ? alts(x.wrong) : [x.kind === '正規式' ? x.wrong : x.right];
    const mine = new Set(key(r).filter(Boolean));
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
    const box = $('dlist'); box.textContent = '';
    for (const d of list) {
      const div = document.createElement('div');
      div.textContent = d.name;
      const sm = document.createElement('small');
      sm.textContent = `${d.rules} 條替換 / ${d.hot} 個熱詞` + (d.terms ? ` / ${d.terms} 個譯名` : '');
      div.appendChild(sm);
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
            terms: r.terms || '', termRows: parseTerms(r.terms), termsEdited: false };
    setDirty(false);
    $('dname').textContent = r.name;
    [...$('dlist').children].forEach(d => d.classList.toggle('on', d.firstChild.textContent === r.name));
    status('');
    draw();
    loadSugg();
  }

  function draw() {
    const body = $('dbody'); body.textContent = '';
    const has = !!cur;
    for (const id of ['vTable', 'vText', 'vTerms', 'dFilter', 'dAdd', 'dSugg', 'dSave', 'dRevert']) $(id).disabled = !has;
    if (!has) { body.innerHTML = '<div id="dempty">請從左側選擇或新增字典</div>'; return; }
    $('vTable').classList.toggle('on', view === 'table');
    $('vText').classList.toggle('on', view === 'text');
    $('vTerms').classList.toggle('on', view === 'terms');
    $('dFilter').style.display = $('dAdd').style.display = view === 'text' ? 'none' : '';
    if (view === 'terms') { drawTerms(); return; }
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
    rows.forEach((r, i) => {
      if (f && ![r.wrong, r.right, r.note].some(x => x.includes(f))) return;
      const tr = document.createElement('tr');
      const msg = document.createElement('div');
      const recheck = () => {
        const c = check(r, rows, i);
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
      recheck();
    });
    t.appendChild(tb);
    body.appendChild(t);
    if (!rows.length) {
      const e = document.createElement('div'); e.id = 'dempty'; e.textContent = '還沒有規則,按「＋ 新增規則」開始';
      body.appendChild(e);
    }
    const nErr = rows.filter((r, i) => check(r, rows, i).err.length).length;
    status(`共 ${rows.length} 條規則` + (nErr ? `,${nErr} 條有錯誤(不會生效)` : ''), nErr > 0);
  }

  function drawTerms() {
    const body = $('dbody'); body.textContent = '';
    const rows = cur.termRows, f = $('dFilter').value.trim();
    const tip = document.createElement('div');
    tip.className = 'hint'; tip.style.margin = '0 0 8px';
    tip.textContent = '翻譯時遇到原文就照指定譯名翻(例:ぺこら → 佩克拉)。只有句子裡實際出現的詞會帶進提示詞。'
      + '修正字典的熱詞與正確寫法會自動當成「已知專有名詞」給校正模式參考,不必重複填。'
      + '「頻道」選平台後,這一列只用在那個頻道(優先於一般術語):填頻道名稱(部分符合即可)或 @handle / 頻道 ID'
      + '(YouTube 的 @handle 或 UC 開頭的 ID、Twitch / TwitCasting 的帳號);兩格都空白 = 這個平台的所有頻道。';
    body.appendChild(tip);
    const t = document.createElement('table');
    t.innerHTML = '<thead><tr><th></th><th>原文</th><th>譯名</th><th style="width:18%">備註(Sakura 會參考)</th>'
      + '<th style="width:110px">頻道</th><th style="width:14%">頻道名稱</th><th style="width:14%">@handle / 頻道 ID</th><th style="width:40px"></th></tr></thead>';
    const tb = document.createElement('tbody');
    const edited = () => { cur.termsEdited = true; setDirty(true); };
    rows.forEach((r, i) => {
      if (f && ![r.src, r.dst, r.note, r.name || '', r.id || ''].some(x => x.includes(f))) return;
      const tr = document.createElement('tr');
      const n = document.createElement('td'); n.className = 'n'; n.textContent = i + 1;
      const td = (val, ph, fn) => { const c = document.createElement('td'); c.appendChild(input(val, ph, fn)); return c; };
      const del = document.createElement('td');
      const db = document.createElement('button'); db.className = 'gray'; db.textContent = '✕';
      db.onclick = () => { rows.splice(i, 1); edited(); drawTerms(); };
      del.appendChild(db);
      // 頻道:平台下拉選單 + 名稱 + @handle / ID(選「全部頻道」時後兩格停用)
      const siteTd = document.createElement('td'), sel = document.createElement('select');
      for (const [v, l] of CH_SITES) { const o = document.createElement('option'); o.value = v; o.textContent = l; sel.appendChild(o); }
      sel.value = r.site || '';
      const nameTd = td(r.name || '', '頻道名稱', v => { r.name = v; edited(); }, !r.site);
      const idTd = td(r.id || '', r.site === 'youtube' ? '@handle 或 UC…' : r.site === 'other' ? '(網域填在名稱)' : '帳號 ID', v => { r.id = v; edited(); }, !r.site);
      sel.onchange = () => {
        r.site = sel.value;
        if (!r.site) { r.name = ''; r.id = ''; }
        edited(); drawTerms();
      };
      siteTd.appendChild(sel);
      tr.append(n, td(r.src, '原文', v => { r.src = v; edited(); }), td(r.dst, '譯名', v => { r.dst = v; edited(); }),
        td(r.note, '備註', v => { r.note = v; edited(); }), siteTd, nameTd, idTd, del);
      tb.appendChild(tr);
    });
    t.appendChild(tb); body.appendChild(t);
    status(`共 ${rows.length} 個譯名`);
  }

  function currentTerms() { return cur.termsEdited ? termsToText(cur.termRows) : cur.terms; }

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
      const bad = cur.rows.filter((r, i) => check(r, cur.rows, i).err.length).length;
      if (bad && !confirm(`有 ${bad} 條規則有錯誤,這些規則不會生效。仍要儲存嗎?`)) return;
    }
    const terms = currentTerms();
    const r = await Srv.req({ type: 'dict_save', name: cur.name, text, terms, mtime: cur.mtime, force: !!force });
    if (r.conflict) {
      if (confirm(r.msg + '\n\n按「確定」強制覆蓋,按「取消」放棄儲存(可先複製內容再重新載入)。')) return save(true);
      return;
    }
    if (!r.ok) { status(r.msg || '儲存失敗', true); return; }
    cur.text = text; cur.mtime = r.mtime; cur.rows = parseRows(text); cur.tableEdited = false;
    cur.terms = terms; cur.termRows = parseTerms(terms); cur.termsEdited = false;
    setDirty(false);
    if (r.errs && r.errs.length) status('已儲存,但有規則無效:' + r.errs.map(e => `第 ${e.line} 行 ${e.msg}`).join(';'), true);
    else status('已儲存。字幕轉錄中也會在下一句立即生效。');
    loadSugg();   // 已加成規則的建議不再列出
    refreshList();
    if (view === 'table') drawTable();
    else if (view === 'terms') drawTerms();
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
    cur = null; setDirty(false); $('dname').textContent = '-';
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
    if (view === 'terms') {
      cur.termRows.push({ src: '', dst: '', note: '', site: '', name: '', id: '' });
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
    $('dFilter').oninput = () => view === 'terms' ? drawTerms() : drawTable();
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
    _test: { parseRows, rowsToText, check, parseTerms, termsToText }
  };
})();
