// 設定頁與字幕服務的 WebSocket 連線(字典讀寫、讀取模型清單)
const Srv = {
  ws: null, hello: null, seq: 0, wait: new Map(), connecting: null, listeners: [],

  onChange(fn) { this.listeners.push(fn); },
  emit() { for (const f of this.listeners) f(this.ws && this.ws.readyState === 1, this.hello); },

  connect(timeout = 3000) {
    if (this.ws && this.ws.readyState === 1) return Promise.resolve(this.hello);
    if (this.connecting) return this.connecting;
    this.connecting = new Promise(async (res, rej) => {
      const set = await lcLoad();
      let ws;
      try { ws = new WebSocket(set.serverUrl); } catch (e) { this.connecting = null; return rej(e); }
      const to = setTimeout(() => { ws.close(); }, timeout);
      ws.onmessage = e => {
        const m = JSON.parse(e.data);
        if (m.type === 'hello') {
          clearTimeout(to); this.ws = ws; this.hello = m; this.connecting = null;
          this.keep();
          this.emit(); res(m); return;
        }
        const w = this.wait.get(m.req);
        if (w) { this.wait.delete(m.req); w(m); }
      };
      ws.onclose = () => {
        clearTimeout(to);
        if (this.ws === ws) { this.ws = null; if (!ws.quiet) this.emit(); }   // 閒置斷線不代表服務沒在執行
        for (const w of this.wait.values()) w({ type: 'error', msg: '與字幕服務的連線中斷' });
        this.wait.clear();
        if (this.connecting) { this.connecting = null; rej(new Error('無法連線字幕服務')); }
      };
    });
    return this.connecting;
  },

  // 連不上時(若設定允許)透過服務啟動器自動啟動再連一次
  async ensure() {
    try { return await this.connect(); } catch (e) {
      const set = await lcLoad();
      if (!set.autoStart) throw e;
      const r = await chrome.runtime.sendMessage({ type: 'serverStart' });
      if (!r.ok) throw new Error(r.error);
      return await this.connect(5000);
    }
  },

  async req(msg) {
    await this.ensure();
    // 一段時間沒操作就斷線,避免設定頁開著時服務一直無法閒置關閉
    this.keep();
    const req = ++this.seq;
    return new Promise(res => {
      // 服務卡住時不要一直等(v1.31.1)
      const to = setTimeout(() => { if (this.wait.delete(req)) res({ type: 'error', ok: false, msg: '字幕服務沒有回應(30 秒)' }); }, 30000);
      this.wait.set(req, m => { clearTimeout(to); res(m); });
      this.ws.send(JSON.stringify({ ...msg, req }));
    });
  },

  // 60 秒沒操作就斷線(只開著設定頁、沒有操作也算;v1.31.2)
  keep() {
    clearTimeout(this.idleT);
    this.idleT = setTimeout(() => { if (this.ws) this.ws.quiet = true; this.close(); }, 60000);
  },

  close() { try { this.ws && this.ws.close(); } catch {} }
};
