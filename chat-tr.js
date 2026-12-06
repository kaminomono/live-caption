// 聊天室 / 影片留言翻譯(YouTube、TwitCasting、Twitch)
// 聊天室類(依「聊天室」設定):自動模式整則翻譯,按鈕模式點「譯」才翻
//   YouTube 直播聊天室(live_chat、live_chat_replay 框架)、TwitCasting 播放頁旁的留言列表(直播與存檔)、
//   Twitch 直播聊天室與影片回放留言
// 留言區類(依「影片留言翻譯按鈕」設定):每則留言下方加「譯」按鈕
//   YouTube 影片留言區、TwitCasting「全部留言」頁(/moviecomment/)
// 原文節點完全不動(貼圖、表情、emoji 照常顯示),譯文另起一行插在原文下方
(() => {
  if (window.__lcChatTr) return;
  window.__lcChatTr = true;

  // 各網站設定:kind = chat(聊天室類)/ comment(留言區類);sel = 每則訊息的元素
  // msg(el) 取原文元素;text(msg) 取要翻譯的文字(省略時取全部文字節點);off(el) 額外不翻的條件;box(msg, box) 譯文位置;btn(msg, b) 按鈕位置
  // ok(el) 留言區是否真的是留言;anchor(el) 留言區按鈕插在哪個元素之後(inside 時改放進該元素裡面)
  function siteConfig() {
    const h = location.hostname, p = location.pathname;
    if (/(^|\.)youtube\.com$/.test(h)) {
      if (/^\/live_chat(_replay)?/.test(p)) return {
        kind: 'chat',
        sel: 'yt-live-chat-text-message-renderer, yt-live-chat-paid-message-renderer, yt-live-chat-membership-item-renderer',
        msg: el => el.querySelector('#message'),
        // 已刪除 / 撤回的訊息不翻
        // 超級留言、會員里程碑的 #deleted-state 是 yt-formatted-string,沒刪除時也有註解節點,不能用 :empty 判斷
        off: el => { const del = el.querySelector('#deleted-state'); return el.hasAttribute('is-deleted') || !!(del && del.textContent.trim()); },
        // 超級留言、會員里程碑:優先翻譯(插隊、不會因排隊太多被丟掉),譯文顏色跟著卡片的文字顏色
        prio: el => el.tagName !== 'YT-LIVE-CHAT-TEXT-MESSAGE-RENDERER',
        tint: el => el.tagName !== 'YT-LIVE-CHAT-TEXT-MESSAGE-RENDERER',
        box: (msg, box) => msg.after(box),
        btn: (msg, b) => msg.after(b),
        // 分頁開關放在聊天室標題列右側按鈕群前面(只找標題列的直接子元素,避免塞進「重點聊天室訊息」下拉選單)
        toggle: t => {
          const hd = document.querySelector('yt-live-chat-header-renderer');
          if (!hd) return false;
          const ref = hd.querySelector(':scope > #action-buttons, :scope > #viewer-leaderboard-entry-point, :scope > #live-chat-header-context-menu, :scope > #close-button');
          ref ? ref.before(t) : hd.append(t);
          return true;
        }
      };
      return {
        kind: 'comment',
        sel: '#content-text',   // 新舊版留言(ytd-comment-view-model / ytd-comment-renderer)都用這個 id
        ok: el => !!el.closest('ytd-comment-view-model, ytd-comment-renderer'),
        anchor: el => el.closest('#expander, ytd-expander') || el
      };
    }
    if (/(^|\.)twitcasting\.tv$/.test(h)) {
      if (/\/moviecomment\//.test(p)) return {
        kind: 'comment',
        sel: '.tw-comment-history-item__content__text',
        ok: () => true,
        anchor: el => el,
        inside: true   // 外層是左右排列,按鈕與譯文放進文字區塊裡,才會在原文正下方
      };
      return {
        kind: 'chat',
        sel: '.tw-comment-item',
        msg: el => el.querySelector('.tw-comment-item-comment'),
        off: () => false,
        box: (msg, box) => msg.after(box),
        btn: (msg, b) => msg.append(b),   // 留言是區塊元素,按鈕放在文字後面同一行
        // 分頁開關放在留言列表上方
        toggle: t => {
          const list = document.querySelector('.tw-comment-list-view');
          if (!list) return false;
          const bar = document.createElement('div');
          bar.className = 'lc-tbar';
          bar.appendChild(t);
          list.before(bar);
          return true;
        }
      };
    }
    if (/(^|\.)twitch\.tv$/.test(h)) return {
      kind: 'chat',
      // 直播(含彈出式聊天室):.chat-line__message;影片回放:.vod-message
      sel: '.chat-line__message, .vod-message',
      msg: el => el.querySelector('[data-a-target="chat-line-message-body"]') || el.querySelector('.video-chat__message'),
      // 只取文字片段:表情是按鈕裡的圖片,@提及、回放的「:」不送翻譯
      text: msg => [...msg.querySelectorAll('.text-fragment')].map(x => x.textContent).join(' '),
      off: el => !!el.querySelector('[data-a-target="chat-deleted-message-placeholder"]'),
      box: (msg, box) => msg.after(box),
      // 直播的原文是行內 span,按鈕放在後面;回放的原文是區塊 div,按鈕放進去
      btn: (msg, b) => msg.tagName === 'SPAN' ? msg.after(b) : msg.append(b),
      toggle: t => {
        // 直播:緊接在「實況聊天室」標題後面(右上角有「社群」等按鈕,不能放在右側);回放:「影片留言」標題列靠右
        const title = document.querySelector('.stream-chat-header h4, .stream-chat-header h2');
        if (title) { t.style.marginLeft = '6px'; title.after(t); return true; }
        const vod = document.querySelector('.video-chat__header');
        if (vod) { t.classList.remove('lc-tgl-abs'); t.style.marginLeft = 'auto'; vod.append(t); return true; }
        return false;
      }
    };
    return null;
  }
  const CFG = siteConfig();
  if (!CFG) return;
  const IS_CHAT = CFG.kind === 'chat';
  let set = null;
  let tabOn = false;   // 聊天室類:這個分頁有沒有開啟翻譯(每個分頁各自開關,預設關閉)

  // 只取文字;圖片(貼圖、表情)略過,所以只有貼圖的訊息不會送翻譯
  function textOf(node) {
    let s = '';
    for (const n of node.childNodes) {
      if (n.nodeType === 3) s += n.textContent;
      else if (n.nodeType === 1 && n.tagName !== 'IMG' && !n.classList.contains('lc-ctr') && !n.classList.contains('lc-cbtn') && !n.classList.contains('lc-cwrap')) s += textOf(n);
      else s += ' ';
    }
    return s;
  }
  const clean = s => s.replace(/\s+/g, ' ').trim();

  // 背景服務被 Chrome 暫停 / 重啟時,等候中的請求會收到「message channel closed」:等 1 秒自動重試一次
  async function ask(text, manual, fresh, prio) {
    const send = () => chrome.runtime.sendMessage({ type: 'chatTr', kind: CFG.kind, text, manual, fresh, prio });
    try { return await send(); }
    catch (e) {
      if (!/channel closed|Receiving end does not exist|message port closed/i.test(e.message)) return { err: e.message };
      await new Promise(r => setTimeout(r, 1000));
      return send().catch(e2 => ({ err: e2.message }));
    }
  }

  // 重新翻譯按鈕(不用快取、插隊)
  function redoBtn(redo) {
    const b = document.createElement('span');
    b.className = 'lc-redo';
    b.textContent = '↻';
    b.title = '重新翻譯';
    b.onclick = e => { e.stopPropagation(); e.preventDefault(); redo(); };
    return b;
  }

  // 顯示譯文;顏色區分:藍 = 正常、黃 = 主要引擎失敗改用 Google、紅 = 失敗
  // 回傳 false 表示不需要顯示(只有自動模式的「不需翻譯」)
  function show(box, r, manual, redo) {
    box.className = 'lc-ctr';
    box.textContent = '';
    box.removeAttribute('title');
    if (r && r.skip) {
      if (!manual) { box.remove(); return; }
      box.textContent = r.note || '(不需翻譯)';
      box.classList.add('lc-dim');
      return;
    }
    if (!r || r.err) {
      box.classList.add('lc-err');
      box.append('翻譯失敗' + (r && r.err ? ':' + r.err.slice(0, 60) : ''));
      box.title = (r && r.err) || '';
    } else {
      box.append(r.tr);
      // 只有主要引擎(本機 llama / API / DeepL)失敗、改用 Google 時才標示;直接選 Google 不會出現
      if (r.fb) {
        box.classList.add('lc-fb');
        const tag = document.createElement('span');
        tag.className = 'lc-tag';
        tag.textContent = (r.fbFrom || '主要引擎') + '失敗→Google';
        box.append(tag);
      }
      box.title = (r.by ? '翻譯:' + r.by : '') + (r.warn ? '\n' + r.warn : '');
    }
    box.append(redoBtn(redo));
  }

  function makeBtn(onClick) {
    const b = document.createElement('span');
    b.className = 'lc-cbtn';
    b.textContent = '譯';
    b.title = '翻譯這則';
    b.onclick = e => { e.stopPropagation(); e.preventDefault(); onClick(); };
    return b;
  }

  // ---------- 直播聊天室 ----------
  function chatItem(el) {
    const msg = CFG.msg(el);
    if (!msg) return;
    const text = clean(CFG.text ? CFG.text(msg) : textOf(msg));
    const off = !set.chatTr || !tabOn || !text || CFG.off(el);
    if (el.__lcSrc === (off ? '' : text + '|' + set.chatMode)) return;
    el.__lcSrc = off ? '' : text + '|' + set.chatMode;
    el.querySelectorAll('.lc-ctr, .lc-cbtn').forEach(x => x.remove());
    if (off) return;
    const box = document.createElement('div');
    const prio = !!(CFG.prio && CFG.prio(el));
    // 有底色的卡片(超級留言等):譯文、按鈕用原文的文字顏色,左側線條也跟著變
    const tint = CFG.tint && CFG.tint(el) ? getComputedStyle(msg).color : '';
    const paint = x => { if (tint) { x.style.color = tint; x.classList.add('lc-tint'); } };
    const addBtn = () => {
      const b = makeBtn(() => { b.remove(); run(true); });
      paint(b);
      CFG.btn(msg, b);
    };
    const run = async (manual, fresh) => {
      box.className = 'lc-ctr lc-dim';
      box.textContent = '翻譯中…';
      paint(box);
      CFG.box(msg, box);
      const r = await ask(text, manual, fresh, prio);
      if (!el.__lcSrc.startsWith(text + '|')) return;
      // 自動模式排隊太多被丟掉的舊訊息:改放「譯」按鈕,可手動補翻
      if (r && r.dropped) { box.remove(); addBtn(); return; }
      show(box, r, manual, () => run(true, true));
      paint(box);
    };
    if (set.chatMode === 'auto') run(false);
    else addBtn();
  }

  // ---------- 影片留言區 ----------
  function commentItem(ct) {
    if (!CFG.ok(ct)) return;
    const text = clean(textOf(ct));
    const anchor = CFG.anchor(ct);
    const off = !set.commentTr || !text;
    if (ct.__lcSrc === (off ? '' : text)) return;
    ct.__lcSrc = off ? '' : text;
    // 留言被重複使用(排序、展開)時,清掉舊的按鈕與譯文
    if (CFG.inside) anchor.querySelectorAll(':scope > .lc-cwrap').forEach(x => x.remove());
    let next = anchor.nextElementSibling;
    while (next && (next.classList.contains('lc-ctr') || next.classList.contains('lc-cwrap'))) { const n = next.nextElementSibling; next.remove(); next = n; }
    if (off) return;
    const wrap = document.createElement('div');
    wrap.className = 'lc-cwrap';
    const run = async fresh => {
      const box = document.createElement('div');
      box.className = 'lc-ctr lc-dim';
      box.textContent = '翻譯中…';
      wrap.replaceChildren(box);
      const r = await ask(text, true, fresh);
      if (ct.__lcSrc === text) show(box, r, true, () => run(true));
    };
    wrap.appendChild(makeBtn(() => run(false)));
    if (CFG.inside) anchor.append(wrap); else anchor.after(wrap);
  }

  // ---------- 掃描 ----------
  // 用 setTimeout 合併處理:requestAnimationFrame 在背景分頁會暫停,切回來前留言都不會處理
  const pending = new Set();
  let raf = 0;
  function queue(el) {
    pending.add(el);
    if (!raf) raf = setTimeout(flush, 30);
  }
  function flush() {
    raf = 0;
    if (!set) return;
    for (const el of pending) {
      if (!el.isConnected) continue;
      try { IS_CHAT ? chatItem(el) : commentItem(el); } catch {}
    }
    pending.clear();
  }
  const SEL = CFG.sel;
  function scanAll() { document.querySelectorAll(SEL).forEach(queue); }

  const mo = new MutationObserver(muts => {
    for (const m of muts) {
      const t = m.target.nodeType === 1 ? m.target : m.target.parentElement;
      if (!t) continue;
      if (t.closest && (t.closest('.lc-ctr') || t.closest('.lc-cwrap'))) continue;   // 自己插入的不處理
      const own = t.closest && t.closest(SEL);
      if (own) queue(own);
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1 || n.classList.contains('lc-ctr') || n.classList.contains('lc-cbtn') || n.classList.contains('lc-cwrap')) continue;
        if (n.matches(SEL)) queue(n);
        n.querySelectorAll && n.querySelectorAll(SEL).forEach(queue);
      }
    }
  });

  // ---------- 分頁開關按鈕(聊天室類)----------
  let tgl = null;
  function drawToggle() {
    if (!IS_CHAT || !CFG.toggle) return;
    if (!set || !set.chatTr) { if (tgl) { (tgl.closest('.lc-tbar') || tgl).remove(); tgl = null; } return; }
    if (!tgl) {
      tgl = document.createElement('span');
      tgl.className = 'lc-tgl';
      tgl.onclick = e => {
        e.stopPropagation(); e.preventDefault();
        chrome.runtime.sendMessage({ type: 'chatTabSet', on: !tabOn }).catch(() => {});
      };
    }
    // 標題列被重繪時重新放回去
    if (!tgl.isConnected && !CFG.toggle(tgl)) return;
    tgl.textContent = tabOn ? '譯 開' : '譯 關';
    tgl.classList.toggle('on', tabOn);
    tgl.title = tabOn ? '這個分頁的聊天室翻譯:開啟中(點一下關閉)' : '這個分頁的聊天室翻譯:關閉(點一下開啟)';
  }
  if (IS_CHAT && CFG.toggle) setInterval(drawToggle, 2000);
  chrome.runtime.onMessage.addListener(m => {
    if (m.type === 'chatTabState' && IS_CHAT) { tabOn = !!m.on; load(); }
  });

  // 關閉時停止監看,避免影片頁大量 DOM 變動時白白耗資源
  let watching = false;
  async function load() {
    set = await lcLoad();
    drawToggle();
    const on = IS_CHAT ? set.chatTr && tabOn : set.commentTr;
    if (on && !watching) { mo.observe(document.documentElement, { childList: true, subtree: true, characterData: true }); watching = true; }
    scanAll();   // 關閉時也掃一次,清掉已插入的譯文與按鈕
    if (!on && watching) { flush(); mo.disconnect(); watching = false; }
  }
  chrome.storage.onChanged.addListener((c, area) => {
    if (area === 'local' && (c.chatTr || c.chatMode || c.commentTr)) load();
  });
  // 聊天室類先問背景這個分頁有沒有開啟
  (IS_CHAT ? chrome.runtime.sendMessage({ type: 'chatTabGet' }).then(r => { tabOn = !!(r && r.on); }).catch(() => {}) : Promise.resolve())
    .then(load);
})();
