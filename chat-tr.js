// 聊天室 / 影片留言 / 貼文翻譯(YouTube、TwitCasting、Twitch、X、Threads、Bluesky)
// 聊天室類(依「聊天室」設定):自動模式整則翻譯,按鈕模式點「譯」才翻
//   YouTube 直播聊天室(live_chat、live_chat_replay 框架)、TwitCasting 播放頁旁的留言列表(直播與存檔)、
//   Twitch 直播聊天室與影片回放留言
// 留言區類(依「影片留言翻譯按鈕」設定):每則留言下方加「譯」按鈕
//   YouTube 影片留言區與社群貼文、TwitCasting「全部留言」頁(/moviecomment/)
// 貼文類(依「貼文翻譯按鈕」設定,v1.30.0):X、Threads、Bluesky 每則貼文下方加「譯」按鈕
// 原文節點完全不動(貼圖、表情、emoji 照常顯示),譯文另起一行插在原文下方
(() => {
  if (window.__lcChatTr) return;
  window.__lcChatTr = true;

  // 各網站設定:kind = chat(聊天室類)/ comment(留言區類);sel = 每則訊息的元素
  // msg(el) 取原文元素;parts(msg) 依順序取文字與貼圖圖片(省略時取全部節點);off(el) 額外不翻的條件;box(msg, box) 譯文位置;btn(msg, b) 按鈕位置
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
        sel: '#content-text',   // 新舊版留言(ytd-comment-view-model / ytd-comment-renderer)、社群貼文都用這個 id
        // 社群貼文(v1.15.0):單篇貼文頁、頻道「貼文」分頁、首頁 / 訂閱內容裡的貼文
        ok: el => !!el.closest('ytd-comment-view-model, ytd-comment-renderer, ytd-backstage-post-renderer, ytd-post-renderer'),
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
      // 只取文字片段與表情圖片(依出現順序):@提及、回放的「:」不送翻譯
      parts: msg => [...msg.querySelectorAll('.text-fragment, img.chat-image, img.chat-line__message--emote')]
        .flatMap(x => x.tagName === 'IMG' ? [x] : [x.textContent, ' ']),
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
    // 貼文類:post = 貼文(已是目標語言的不放按鈕、字型照原文、點按鈕不會開啟貼文)
    if (/(^|\.)(x|twitter)\.com$/.test(h)) return {
      kind: 'comment', post: true,
      // 新版(2026)沒有 data-testid,貼文內文是 article 裡保留換行的 div;舊版是 tweetText
      sel: '[data-testid="tweetText"], article div[dir="auto"][class*="whitespace-pre-wrap"]',
      ok: el => !el.isContentEditable,
      anchor: el => el
    };
    if (/(^|\.)threads\.(com|net)$/.test(h)) return {
      kind: 'comment', post: true,
      sel: '[data-pressable-container] span[dir="auto"]',
      // 帳號、時間、按鈕上的字、「作者」標示也是 span[dir=auto]:內文的第一個子元素一定是 span
      ok: el => !el.closest('a, button, [role="button"], [contenteditable="true"]') && !el.querySelector('time') && !!el.firstElementChild && el.firstElementChild.tagName === 'SPAN',
      anchor: el => el
    };
    if (/(^|\.)bsky\.app$/.test(h)) return {
      kind: 'comment', post: true,
      sel: '[data-testid="postText"], [data-testid^="postThreadItem"] div[data-word-wrap][dir="auto"]',
      ok: () => true,
      anchor: el => el
    };
    return null;
  }
  const CFG = siteConfig();
  if (!CFG) return;
  const IS_CHAT = CFG.kind === 'chat';
  const ONKEY = CFG.post ? 'postTr' : 'commentTr';   // 留言區類 / 貼文類的開關
  // 貼文:只有網址、@帳號、#標籤、符號,或看得出已是目標語言(漢字沒有假名 → 中文、假名 → 日文、諺文 → 韓文)的不放按鈕
  function needless(ct) {
    const t = partsOf(ct).filter(p => typeof p === 'string').join('').replace(/https?:\/\/\S+|[@#][\p{L}\p{N}_.]+/gu, '');
    if (!/\p{L}/u.test(t)) return true;
    const l = /[\u3040-\u30ff]/.test(t) ? 'ja' : /[\uac00-\ud7af]/.test(t) ? 'ko' : /[\u3400-\u9fff]/.test(t) ? 'zh' : '';
    return !!l && l === set.targetLang.split('-')[0] && !lcMixed(t, l);
  }
  let set = null;
  let tabOn = false;   // 聊天室類:這個分頁有沒有開啟翻譯(每個分頁各自開關,預設關閉)

  // 依順序取文字節點與圖片(貼圖、表情、emoji);自己加的譯文 / 按鈕略過
  function partsOf(node, out = []) {
    for (const n of node.childNodes) {
      if (n.nodeType === 3) out.push(n.textContent);
      else if (n.nodeType !== 1) continue;
      else if (CFG.post && (n.tagName === 'BUTTON' || n.getAttribute('role') === 'button')) continue;   // Threads 自己的「翻譯」
      else if (n.tagName === 'IMG' || n.tagName === 'A') out.push(n);   // 貼圖與連結(網址、#標籤、@提及、時間點)保留原樣
      else if (!n.classList.contains('lc-ctr') && !n.classList.contains('lc-cbtn') && !n.classList.contains('lc-cwrap')) partsOf(n, out);
      else out.push(' ');
    }
    return out;
  }
  // 保留換行(社群貼文、長留言分段才看得清楚),其他連續空白合成一個
  const clean = s => s.replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  // 貼圖、連結換成 [LCE0] 這類代號一起送翻譯(位置和意思才不會跑掉,例:こんばんは[た][ま]ちゃん),翻完換回原本的圖片 / 連結
  // 連續的貼圖 / 連結(中間只有空白)合成一個代號;text 沒有文字(只有貼圖、連結)時不翻譯
  function srcOf(parts) {
    const stk = [];
    let s = '', grp = null;
    for (const p of parts) {
      if (typeof p === 'string') { if (p.trim()) grp = null; s += p; }
      else {
        if (!grp) { grp = []; stk.push(grp); s += `[LCE${stk.length - 1}]`; }
        grp.push(p);
      }
    }
    const text = clean(s);
    return { text: clean(text.replace(/\[LCE\d+\]/g, ' ')) ? text : '', stk };
  }
  // 譯文裡的代號換回貼圖(複製原本的圖片,大小照原文顯示的大小)與連結(整個複製,點得到)
  function putTr(box, tr, stk) {
    const re = /\[LCE(\d+)\]/g;
    let last = 0, m;
    while ((m = re.exec(tr))) {
      box.append(tr.slice(last, m.index));
      let prevLink = false;
      for (const img of (stk && stk[+m[1]]) || []) {
        if (img.tagName === 'A') {
          if (prevLink) box.append(' ');   // 連續的 #標籤 / 網址之間保留空白
          const a = img.cloneNode(true);
          a.removeAttribute('id');
          box.append(a);
          prevLink = true;
          continue;
        }
        prevLink = false;
        const c = img.cloneNode(false);
        c.removeAttribute('id');
        c.className = 'lc-stk';
        const h = img.getBoundingClientRect().height;
        c.style.height = h > 0 ? Math.round(h) + 'px' : '1.5em';
        box.append(c);
      }
      last = re.lastIndex;
    }
    box.append(tr.slice(last));
  }

  // 背景服務被 Chrome 暫停 / 重啟時,等候中的請求會收到「message channel closed」:等 1 秒自動重試一次
  async function ask(text, manual, fresh, prio, box) {
    // 手動翻譯遇到模型還在載入:背景會等載入完成再翻,這裡顯示原因
    let done = false;
    if (manual && box) (async () => {
      for (;;) {
        await new Promise(r => setTimeout(r, 1200));
        if (done) return;
        const r = await chrome.runtime.sendMessage({ type: 'qtLoading' }).catch(() => null);
        if (!done) box.textContent = r && r.n ? '模型載入中,完成後自動翻譯…' : '翻譯中…';
      }
    })();
    const send = () => chrome.runtime.sendMessage({ type: 'chatTr', kind: CFG.kind, text, manual, fresh, prio }).finally(() => { done = true; });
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
  function show(box, r, manual, redo, stk) {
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
      putTr(box, r.tr, stk);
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
    const { text, stk } = srcOf(CFG.parts ? CFG.parts(msg) : partsOf(msg));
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
      keepBottom(el);
    };
    let seq = 0;
    const run = async (manual, fresh) => {
      const my = ++seq;
      box.className = 'lc-ctr lc-dim';
      box.textContent = '翻譯中…';
      // 自動模式排隊中:旁邊放「譯」,點了就插隊立刻翻這則
      if (!manual) {
        const now = makeBtn(() => run(true));
        now.title = '插隊,立刻翻譯這則';
        box.append(now);
      }
      paint(box);
      CFG.box(msg, box);
      keepBottom(el);
      const r = await ask(text, manual, fresh, prio, box);
      if (my !== seq || !el.__lcSrc.startsWith(text + '|')) return;   // 已經插隊重翻 / 訊息內容變了
      // 自動模式排隊太多被丟掉的舊訊息:改放「譯」按鈕,可手動補翻
      if (r && r.dropped) { box.remove(); addBtn(); return; }
      show(box, r, manual, () => run(true, true), stk);
      paint(box);
      // 自動模式判斷不需翻譯(已是目標語言等)的訊息也留「譯」按鈕,想看還是可以手動翻
      if (!box.isConnected) addBtn();
      keepBottom(el);
    };
    if (set.chatMode === 'auto') run(false);
    else addBtn();
  }

  // 聊天室原本停在最底下時,加了譯文(訊息變高)後再捲到底,最新一則的譯文才不會被擋住下半部
  // 是否停在最底下用捲動事件記錄;使用者往上捲看舊訊息時不會被拉回去
  // YouTube:訊息清單外層 #item-offset 的高度是 YouTube 自己算好寫死的(overflow hidden),要等下一則訊息進來才重算,
  //   所以加了譯文後要自己把高度補上,否則最後一則的下半部會被裁掉
  function scrollerOf(node) {
    for (let p = node.parentElement; p && p !== document.body; p = p.parentElement) {
      const oy = getComputedStyle(p).overflowY;
      if ((oy === 'auto' || oy === 'scroll') && p.scrollHeight > p.clientHeight) return p;
    }
    return null;
  }
  function keepBottom(el) {
    if (CFG.kind !== 'chat') return;
    const sc = (el.__lcSc && el.__lcSc.isConnected) ? el.__lcSc : (el.__lcSc = scrollerOf(el));
    if (!sc) return;
    const off = sc.id === 'item-scroller' && sc.querySelector('#item-offset');
    const items = off && off.querySelector('#items');
    if (items && items.offsetHeight > off.offsetHeight) off.style.height = items.offsetHeight + 'px';
    if (!sc.__lcTrack) {
      sc.__lcTrack = true;
      sc.__lcBottom = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 150;
      sc.addEventListener('scroll', () => {
        if (sc.__lcSelf) { sc.__lcSelf = false; return; }   // 自己捲到底觸發的事件不算
        sc.__lcBottom = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 40;
      }, { passive: true });
    }
    // 記錄停在最底下,或離底部很近(剛加上的譯文 / 按鈕那點高度;YouTube 平滑捲動途中的捲動事件會誤判)
    if (!(sc.__lcBottom || sc.scrollHeight - sc.scrollTop - sc.clientHeight < 120) || sc.__lcRaf) return;
    sc.__lcRaf = requestAnimationFrame(() => {
      sc.__lcRaf = 0;
      if (sc.scrollHeight - sc.scrollTop - sc.clientHeight > 1) { sc.__lcSelf = true; sc.scrollTop = sc.scrollHeight; }
    });
  }

  // ---------- 影片留言區 ----------
  function commentItem(ct) {
    if (!CFG.ok(ct)) return;
    const { text, stk } = srcOf(partsOf(ct));
    const anchor = CFG.anchor(ct);
    const off = !set[ONKEY] || !text || (CFG.post && needless(ct));
    if (ct.__lcSrc === (off ? '' : text)) return;
    ct.__lcSrc = off ? '' : text;
    // 貼文:網站重畫內文後,舊的按鈕可能留在前面
    if (CFG.post && anchor.parentElement) for (const x of [...anchor.parentElement.children])
      if (x.classList.contains('lc-cwrap') && (x.__ct === ct || !x.__ct || !x.__ct.isConnected)) x.remove();
    // 留言被重複使用(排序、展開)時,清掉舊的按鈕與譯文
    if (CFG.inside) anchor.querySelectorAll(':scope > .lc-cwrap').forEach(x => x.remove());
    let next = anchor.nextElementSibling;
    while (next && (next.classList.contains('lc-ctr') || next.classList.contains('lc-cwrap'))) { const n = next.nextElementSibling; next.remove(); next = n; }
    if (off) return;
    const wrap = document.createElement('div');
    wrap.className = 'lc-cwrap';
    if (CFG.post) {
      wrap.__ct = ct;
      wrap.classList.add('lc-post');
      const c = getComputedStyle(ct);
      for (const k of ['fontFamily', 'fontSize', 'lineHeight', 'color']) wrap.style[k] = c[k];
      // 整則貼文點了會開啟:按鈕與譯文上的點擊不要傳給網站(譯文裡的連結照常)
      for (const t of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'keydown']) wrap.addEventListener(t, e => e.stopPropagation(), { passive: true });
      wrap.addEventListener('click', e => { e.stopPropagation(); const a = e.target.closest('a'); if (!a || !wrap.contains(a)) e.preventDefault(); });
    }
    const run = async fresh => {
      const box = document.createElement('div');
      box.className = 'lc-ctr lc-dim';
      box.textContent = '翻譯中…';
      wrap.replaceChildren(box);
      const r = await ask(text, true, fresh, false, box);
      if (ct.__lcSrc === text) show(box, r, true, () => run(true), stk);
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
    const s = await chrome.runtime.sendMessage({ type: 'cfgGet' }).catch(() => null);   // 設定由背景提供(v1.31.1)
    if (!s) return;
    set = s;
    drawToggle();
    const on = IS_CHAT ? set.chatTr && tabOn : set[ONKEY];
    if (on && !watching) { mo.observe(document.documentElement, { childList: true, subtree: true, characterData: true }); watching = true; }
    scanAll();   // 關閉時也掃一次,清掉已插入的譯文與按鈕
    if (!on && watching) { flush(); mo.disconnect(); watching = false; }
  }
  chrome.runtime.onMessage.addListener(m => {
    const c = m.type === 'cfgChange' && m.c;
    if (c && (c.chatTr || c.chatMode || c[ONKEY] || (CFG.post && c.targetLang))) load();
  });
  // 聊天室類先問背景這個分頁有沒有開啟
  (IS_CHAT ? chrome.runtime.sendMessage({ type: 'chatTabGet' }).then(r => { tabOn = !!(r && r.on); }).catch(() => {}) : Promise.resolve())
    .then(load);
})();
