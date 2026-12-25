// offscreen.js:字幕服務重新連線後,句子編號與時間要接續
const { eq } = require('./util');
const fs = require('fs'), path = require('path'), vm = require('vm');
const socks = [], out = []; let now = 1e6;
class WS { constructor() { socks.push(this); this.readyState = 1; } send() {} close() { this.onclose && this.onclose(); } }
const ctx = vm.createContext({ console, WebSocket: WS, Date: { now: () => now }, setTimeout: (f, t) => { if (t === 3000) f(); return 1; }, clearTimeout() {},
  chrome: { runtime: { onMessage: { addListener() {} }, sendMessage: m => { out.push(m); return Promise.resolve(); } } } });
vm.runInContext(fs.readFileSync(path.join(process.env.LC_SRC || path.join(__dirname, '..', '..'), 'offscreen.js'), 'utf8') + ';running = true; settings = { serverUrl: "x" }; connect()', ctx);
const say = (w, o) => w.onmessage({ data: JSON.stringify(o) }), fin = (w, i, s) => say(w, { type: 'final', id: i, start: s, end: s + 1, text: 't' });
say(socks[0], { type: 'status', ready: true }); fin(socks[0], 1, 2); fin(socks[0], 2, 5);
now += 60000; socks[0].close(); say(socks[1], { type: 'status', ready: true }); say(socks[1], { type: 'partial', id: 1, text: 'p' }); fin(socks[1], 1, 3);
now += 30000; socks[1].close(); say(socks[2], { type: 'status', ready: true }); fin(socks[2], 1, 1);
eq(out.filter(m => m.type === 'final' || m.type === 'partial').map(m => [m.type, m.id, m.start]), [['final', 1, 2], ['final', 2, 5], ['partial', 3, undefined], ['final', 3, 63], ['final', 4, 91]]);
