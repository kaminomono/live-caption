const $ = id => document.getElementById(id);
let tab = null, state = null;

function showState(s) {
  state = s;
  const mine = s.tabId === tab?.id;
  const on = (s.status === 'running' || s.status === 'connecting');
  $('status').className = mine || s.status === 'error' ? s.status : '';
  $('status').textContent = on && !mine ? `其他分頁擷取中:${s.title || ''}` : (s.text || (s.status === 'idle' ? '未啟動' : s.status));
  $('toggle').textContent = on && mine ? '停止字幕' : (on ? '改為擷取這個分頁' : '開始字幕');
  $('toggle').classList.toggle('stop', on && mine);
}

(async () => {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const set = await lcLoad();
  $('language').value = set.language;
  $('engine').value = set.translate ? set.engine : 'off';
  $('display').value = set.overlay ? set.displayMode : 'off';
  $('chat').value = set.chatTr ? set.chatMode : 'off';
  // 顯示目前執行中的版本;更新檔案後沒有在 chrome://extensions 重新載入時,這裡會是舊版本號
  $('ver').textContent = 'v' + chrome.runtime.getManifest().version;
  chrome.runtime.sendMessage({ type: 'volGet', tabId: tab.id }).then(r => volShow(r && r.vol != null ? r.vol : 1)).catch(() => {});
  // 字幕狀態先顯示,分頁開關失敗也不影響
  try { showState(await chrome.runtime.sendMessage({ type: 'getState' })); }
  catch (e) { $('status').textContent = '背景服務沒有回應:' + e.message; }
  try {
    const r = await chrome.runtime.sendMessage({ type: 'chatTabGet', tabId: tab.id });
    if (!r || typeof r.on !== 'boolean') throw new Error('背景沒有回應分頁開關');
    chatTabShow(r.on);
  } catch (e) {
    $('chatTab').disabled = true;
    $('chatTab').textContent = '無法使用:請到 chrome://extensions 重新載入擴充功能';
  }
})();

chrome.runtime.onMessage.addListener(m => { if (m.type === 'state') showState(m.state); });

$('toggle').onclick = async () => {
  const on = state && (state.status === 'running' || state.status === 'connecting');
  if (on && state.tabId === tab.id) { await chrome.runtime.sendMessage({ type: 'stop' }); return; }
  $('status').textContent = '啟動中…';
  const r = await chrome.runtime.sendMessage({ type: 'start', tabId: tab.id });
  if (!r.ok) { $('status').className = 'error'; $('status').textContent = r.error; }
};
$('language').onchange = e => chrome.storage.local.set({ language: e.target.value });
$('engine').onchange = e => {
  const v = e.target.value;
  chrome.storage.local.set(v === 'off' ? { translate: false } : { translate: true, engine: v });
};
$('chat').onchange = e => {
  const v = e.target.value;
  chrome.storage.local.set(v === 'off' ? { chatTr: false } : { chatTr: true, chatMode: v });
  chatTabShow(chatTabOn);
};
// 聊天室翻譯的分頁開關:每個分頁各自開關,預設關閉
let chatTabOn = false;
function chatTabShow(on) {
  chatTabOn = on;
  const all = $('chat').value !== 'off';
  $('chatTab').disabled = !all;
  $('chatTab').textContent = !all ? '(聊天室翻譯已關閉)' : on ? '✔ 翻譯這個分頁的聊天室(點一下關閉)' : '這個分頁未翻譯(點一下開啟)';
  $('chatTab').style.background = all && on ? '#1565c0' : '';
}
// 音量:每個分頁各自設定;拖動時依序送出,避免同時取得兩次擷取權限
let volBusy = false, volPending = null;
function volShow(v) {
  $('vol').value = Math.round(v * 100);
  $('volTxt').textContent = Math.round(v * 100) + '%';
  $('volTxt').style.color = v > 1 ? '#ffb74d' : v < 1 ? '#90caf9' : '';
}
async function volSend(v) {
  volPending = v;
  if (volBusy) return;
  volBusy = true;
  while (volPending != null) {
    const x = volPending; volPending = null;
    const r = await chrome.runtime.sendMessage({ type: 'volSet', tabId: tab.id, vol: x }).catch(e => ({ ok: false, error: e.message }));
    $('volMsg').style.display = r && r.ok ? 'none' : '';
    if (!r || !r.ok) { $('volMsg').textContent = (r && r.error) || '音量設定失敗'; volPending = null; volShow(1); }
  }
  volBusy = false;
}
$('vol').oninput = e => { const v = e.target.value / 100; $('volTxt').textContent = e.target.value + '%'; volSend(v); };
$('volReset').onclick = () => { volShow(1); volSend(1); };
// 快速鍵:選單開著時按 0~6 → 音量 0%、100%、…、600%(焦點在下拉選單或輸入框時不攔截)
document.addEventListener('keydown', e => {
  if (e.ctrlKey || e.altKey || e.metaKey || !/^[0-6]$/.test(e.key)) return;
  const t = document.activeElement;
  if (t && (t.tagName === 'SELECT' || (t.tagName === 'INPUT' && t.type !== 'range') || t.tagName === 'TEXTAREA')) return;
  e.preventDefault();
  const v = Number(e.key);
  volShow(v);
  volSend(v);
});

$('chatTab').onclick = async () => {
  const r = await chrome.runtime.sendMessage({ type: 'chatTabSet', tabId: tab.id, on: !chatTabOn }).catch(() => null);
  if (r && r.ok) chatTabShow(r.on);
  else $('chatTab').textContent = '切換失敗:請到 chrome://extensions 重新載入擴充功能';
};
$('display').onchange = e => {
  const v = e.target.value;
  chrome.storage.local.set(v === 'off' ? { overlay: false } : { overlay: true, displayMode: v });
};
$('panel').onclick = () => { chrome.sidePanel.open({ tabId: tab.id }).catch(() => chrome.sidePanel.open({ windowId: tab.windowId })); window.close(); };
$('options').onclick = () => chrome.runtime.openOptionsPage();
