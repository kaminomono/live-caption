# -*- coding: utf-8 -*-
# 測試共用工具。原則:不碰使用者的設定、存檔、字典與正在執行的服務
#   - 擴充功能複製到暫存資料夾再載入,並拿掉 manifest 的 key(ID 不同,Windows 的服務啟動器會拒絕連線),預設連接埠也換掉
#   - server/*.py 複製到暫存資料夾再載入(pid 檔、記錄、快取都寫在那裡);LOCALAPPDATA 指到暫存資料夾
import os, sys, json, re, shutil, socket, tempfile, threading, time, contextlib, importlib.util, http.server, itertools

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.abspath(os.environ.get("LC_SRC") or os.path.dirname(HERE))
TMP = tempfile.mkdtemp(prefix="lc-test-")
IDS = itertools.count(1)


class Skip(Exception):
    pass


def known(why):
    """已知、還沒修的問題:失敗時列為「已知問題」,不算失敗;修好後測試會提醒把這個標記拿掉"""
    def deco(fn): fn.known = why; return fn
    return deco


def eq(got, want, what=""):
    if got != want:
        raise AssertionError(f"{what + ':' if what else ''}結果不符\n  應為 {want!r}\n  實際 {got!r}")


def ok(v, what):
    if not v: raise AssertionError(what + f"(實際 {v!r})")


def until(fn, what, sec=6):
    """等到 fn() 成立;逾時就失敗"""
    t = time.time()
    while True:
        v = fn()
        if v: return v
        if time.time() - t > sec: raise AssertionError(f"等不到:{what}(最後 {v!r})")
        time.sleep(.05)


def tmp(name="d"):
    p = os.path.join(TMP, f"{name}{next(IDS)}"); os.makedirs(p); return p


def cleanup():
    shutil.rmtree(TMP, ignore_errors=True)


def free_ports(n=1):
    """連續 n 個沒人用的連接埠"""
    for base in range(21080, 40000, 37):
        ss = []
        try:
            for i in range(n):
                s = socket.socket(); ss.append(s); s.bind(("127.0.0.1", base + i))
            return base
        except OSError: pass
        finally:
            for s in ss: s.close()
    raise RuntimeError("找不到可用的連接埠")


# ---------- server 的 Python 程式 ----------
def server_dir():
    d = tmp("server")
    for f in os.listdir(os.path.join(SRC, "server")):
        if f.endswith(".py"): shutil.copy(os.path.join(SRC, "server", f), d)
    return d


def load(name, d=None, argv=None):
    """載入 server/<name>.py 的暫存副本"""
    d = d or server_dir()
    old = sys.argv; sys.argv = [name] + (argv or []); sys.path.insert(0, d)
    try:
        spec = importlib.util.spec_from_file_location(f"{name}_{next(IDS)}", os.path.join(d, name + ".py"))
        m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); return m
    finally:
        sys.argv = old; sys.path.remove(d)


STUBS = {"faster_whisper/__init__.py": "class WhisperModel: pass\nclass BatchedInferencePipeline: pass\n",
         "faster_whisper/vad.py": "def get_speech_timestamps(*a, **k): return []\nclass VadOptions:\n    def __init__(s, **k): pass\ndef get_vad_model(): return None\n",
         "faster_whisper/utils.py": "def available_models(): return []\ndef download_model(*a, **k): pass\n",
         "ctranslate2/__init__.py": "def get_cuda_device_count(): return 0\n"}


def caption_server_dir(port=0):
    """字幕服務的副本 + 假的辨識套件;回傳 (資料夾, 環境變數)"""
    d = server_dir()
    for k, v in STUBS.items():
        p = os.path.join(d, "stub", k); os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "w", encoding="utf-8") as f: f.write(v)
    with open(os.path.join(d, "server_config.json"), "w") as f: json.dump(dict(port=port or free_ports(), device="cpu", low_priority=False), f)
    env = dict(os.environ, LOCALAPPDATA=tmp("appdata"), HOME=tmp("home"), PYTHONPATH=os.path.join(d, "stub"), PYTHONIOENCODING="utf-8", PYTHONDONTWRITEBYTECODE="1")
    return d, env


# ---------- 假的字幕服務(簡轉繁、字典、聲音) ----------
class FakeCaption:
    def __init__(self, port, version):
        from websockets.sync.server import serve
        self.conns, self.msgs, self.hang = 0, [], False
        self.cuda = False
        self.sep, self.away, self.off = None, 0, 0   # away:收到 shutdown 後幾秒內連不上(模擬關閉後重新啟動)

        def h(ws):
            self.conns += 1
            if time.time() < self.off: return
            try:
                ws.send(json.dumps(dict(type="hello", version=version, models=["haas-ja"], dicts=["測試"], cuda=self.cuda, loaded="", **(dict(sep=self.sep) if self.sep else {}))))
                for raw in ws:
                    if isinstance(raw, bytes): continue
                    m = json.loads(raw); self.msgs.append(m)
                    if self.hang: continue
                    if m.get("type") == "shutdown": self.off = time.time() + self.away
                    t, r = m.get("type"), None
                    if t == "convert": r = dict(type="converted", ok=True, text="繁" + m["text"])
                    elif t == "clip": r = dict(type="clip", ok=True, wav="V0FW")
                    elif t == "dict_list": r = dict(type="dicts", dicts=[dict(name="測試", rules=1, hot=0)])
                    elif t == "dict_read": r = dict(type="dict", name="測試", text="えぺ => APEX\n", terms="", games="", mtime=1)
                    elif t: r = dict(type="ok", ok=True)
                    if r: ws.send(json.dumps(dict(r, req=m.get("req")), ensure_ascii=False))
            except Exception: pass
        self.s = serve(h, "127.0.0.1", port)
        threading.Thread(target=self.s.serve_forever, daemon=True).start()

    def close(self): self.s.shutdown()


# ---------- 瀏覽器 ----------
# 背景的對外連線(fetch、服務啟動器)全部換成假的:記下請求,回傳固定格式的結果
FAKE_JS = r"""(archUrl) => {
  const T = self.__t = { reqs: [], native: [], loading: false, googleHang: false, realNative: chrome.runtime.sendNativeMessage };
  const real = self.fetch.bind(self);
  const J = o => new Response(JSON.stringify(o), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const last = b => { const m = (b.messages || b.contents || []).at(-1); const c = m && (m.content || m.parts); return typeof c === 'string' ? c : (c || []).map(x => x.text || '').join(''); };
  const answer = b => {
    const s = b.response_format && b.response_format.schema, p = s && s.properties || {}, all = JSON.stringify(b);
    const want = k => p[k] || (!s && all.includes('\\"' + k + '\\"'));
    if (want('sentences')) { const it = p.sentences && p.sentences.items; return JSON.stringify({ sentences: [it && it.type === 'string' ? '今日は配信を始めます。' : { src: '今日は配信を始めます。', tr: '今天開始直播。', unsure: false }] }); }
    if (want('fix') && want('tr')) return JSON.stringify({ fix: '', tr: '翻好了' });
    if (want('fix')) return JSON.stringify({ fix: '今日は配信を始めます', unsure: true });
    if (want('items')) return JSON.stringify({ items: [] });
    if (want('text')) return JSON.stringify({ text: '今日は配信を始めます' });
    return '譯<' + last(b).split('\n').at(-1).slice(-24) + '>';
  };
  self.fetch = async (u, o = {}) => {
    u = String(u && u.url || u);
    if (u.startsWith('chrome-extension://')) return real(u, o);
    if (/\/(health|v1\/models|props)$/.test(u.split('?')[0]) && !/googleapis|openai|anthropic/.test(u)) return new Response('{}', { status: T.loading ? 503 : 200 });
    let body = null; try { body = o.body ? JSON.parse(o.body) : null; } catch { body = String(o.body); }
    const headers = Object.fromEntries(Object.entries(o.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    if (/github/.test(u)) return new Response('{}', { status: 404 });
    T.reqs.push({ url: u, method: o.method || 'GET', headers, body });
    if (u.includes('translate.googleapis.com')) {
      if (T.googleHang) return new Promise((_, no) => o.signal && o.signal.addEventListener('abort', () => no(o.signal.reason)));
      const q = new URL(u).searchParams; return J([[['G<' + q.get('q') + '>', q.get('q')]], null, 'ja']);
    }
    if (u.includes('deepl.com')) return J({ translations: [{ text: 'D譯' }] });
    if (u.includes('anthropic.com')) return J({ content: [{ type: 'text', text: answer(body) }] });
    if (u.includes('generativelanguage')) return J({ candidates: [{ content: { parts: [{ text: answer(body) }] } }] });
    return J({ choices: [{ message: { content: answer(body) } }] });
  };
  chrome.runtime.sendNativeMessage = (h, m, cb) => { T.native.push(m);
    if (/^arch_/.test(m.cmd) && archUrl) real(archUrl, { method: 'POST', body: JSON.stringify(m) }).then(r => r.json()).then(cb);
    else setTimeout(() => cb({ ok: true, ours: true, models: [], gpus: [], text: '' }), 0); };
  return chrome.runtime.sendNativeMessage !== T.realNative;
}"""


def ext_copy(ws_port, llama_port):
    d = tmp("ext")
    for f in os.listdir(SRC):
        p = os.path.join(SRC, f)
        if os.path.isfile(p) and f.endswith((".js", ".html", ".css", ".json")): shutil.copy(p, d)
    shutil.copytree(os.path.join(SRC, "icons"), os.path.join(d, "icons"))
    # 重構後把程式放進子資料夾時也一起複製
    for f in os.listdir(SRC):
        p = os.path.join(SRC, f)
        if os.path.isdir(p) and f not in ("icons", "server", "tests", "tools", "docs", "node_modules") and not f.startswith("."): shutil.copytree(p, os.path.join(d, f))
    m = json.load(open(os.path.join(d, "manifest.json"), encoding="utf-8")); m.pop("key", None)
    json.dump(m, open(os.path.join(d, "manifest.json"), "w", encoding="utf-8"), ensure_ascii=False)
    p = os.path.join(d, "defaults.js"); s = open(p, encoding="utf-8").read()
    for a, b in (("ws://127.0.0.1:8765", f"ws://127.0.0.1:{ws_port}"), ("http://127.0.0.1:8080", f"http://127.0.0.1:{llama_port}"),
                 ("updateCheck: true", "updateCheck: false"), ("autoStart: true", "autoStart: false")):
        ok(a in s, f"defaults.js 找不到 {a}(測試要換掉它才不會碰到使用者的服務)"); s = s.replace(a, b)
    open(p, "w", encoding="utf-8").write(s)
    return d


class Browser:
    def __init__(self, pw):
        self.ws_port, self.llama = free_ports(), 0
        self.llama = free_ports(9) if self.ws_port else 0
        while self.llama <= self.ws_port < self.llama + 9: self.ws_port += 20
        self.errors, self.archive_root, self.http = [], tmp("history"), None
        ext = ext_copy(self.ws_port, self.llama)
        args = [f"--disable-extensions-except={ext}", f"--load-extension={ext}", "--no-first-run"]
        kw = dict(viewport=dict(width=1140, height=900), args=args, ignore_default_args=["--disable-extensions"])
        if os.environ.get("LC_CHROME"):
            kw.update(executable_path=os.environ["LC_CHROME"], headless=False, ignore_default_args=["--disable-extensions", "--headless"], args=args + ["--headless=new", "--no-sandbox"])
        else: kw.update(channel="chromium", headless=True)
        self.c = pw.chromium.launch_persistent_context(tmp("profile"), **kw)
        self.sw = self.c.service_workers[0] if self.c.service_workers else self.c.wait_for_event("serviceworker", timeout=20000)
        self.base = self.sw.url.rsplit("/", 1)[0] + "/"
        until(lambda: self.js("typeof lcLoad === 'function' && typeof setState === 'function'"), "背景程式載入")
        self._archive()
        ok(self.js(FAKE_JS, f"http://127.0.0.1:{self.http.server_port}/"), "無法換掉服務啟動器,為了安全停止測試")
        self.set(engine="llama", llamaPreset="generic", s2tPost=False, trFallback=False, targetLang="zh-TW", language="ja")
        self.fake = None
        # 擴充功能自己的頁面:送指令、收廣播用
        self.page = self.open("archive.html")
        self.page.evaluate("window.__m = []; chrome.runtime.onMessage.addListener(m => { __m.push(m); })")

    def _archive(self):
        arch = self.arch = load("archive"); root = self.archive_root; self.arch_fail = 0; me = self; lock = threading.Lock(); self.arch_overlap = False
        fns = dict(arch_put=arch.put, arch_load=arch.load, arch_clean=arch.clean, arch_search=arch.search, arch_read=arch.read_one, arch_delete=arch.delete_session)

        class H(http.server.BaseHTTPRequestHandler):
            def do_POST(s):
                m = json.loads(s.rfile.read(int(s.headers["Content-Length"]))); m["dir"] = root
                put = m["cmd"] == "arch_put"
                if put and not lock.acquire(blocking=False): me.arch_overlap = True; put = False
                try:
                    if m["cmd"] == "arch_put" and me.arch_fail: me.arch_fail -= 1; r = dict(ok=False, error="測試用的失敗")
                    else:
                        if put: time.sleep(.05)
                        f = fns.get(m["cmd"]); r = f(m) if f else dict(ok=True)
                finally:
                    if put: lock.release()
                b = json.dumps(r).encode(); s.send_response(200); s.send_header("Access-Control-Allow-Origin", "*"); s.send_header("Content-Length", str(len(b))); s.end_headers(); s.wfile.write(b)

            def log_message(s, *a): pass
        self.http = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=self.http.serve_forever, daemon=True).start()

    # 背景裡執行 JS
    def js(self, e, arg=None): return self.sw.evaluate(e, arg)
    def set(self, **k): self.js("o => chrome.storage.local.set(o)", k)
    def get(self, *k): return self.js("k => chrome.storage.local.get(k)", list(k))
    def send(self, m): return self.page.evaluate("m => chrome.runtime.sendMessage(m)", m)
    def tell(self, m): self.page.evaluate("m => { chrome.runtime.sendMessage(m).catch(() => {}); }", m)
    def reqs(self): r = self.js("__t.reqs.splice(0)"); return r
    def native(self): return self.js("__t.native.splice(0)")
    def heard(self): return self.page.evaluate("__m.splice(0)")

    def caption(self):
        v = re.search(r"SERVER_VERSION = '([^']+)'", "".join(open(os.path.join(d, f), encoding="utf-8").read() for d, _, fs in os.walk(SRC)
                      if not re.search(r"[\\/](server|tests|\.git|node_modules)", d[len(SRC):]) for f in fs if f.endswith(".js"))).group(1)
        self.fake = FakeCaption(self.ws_port, v); return self.fake

    def watch(self, pg):
        pg.on("pageerror", lambda e: self.errors.append(f"{pg.url}: {e}")); return pg

    def open(self, name):
        pg = self.watch(self.c.new_page()); pg.goto(self.base + name); return pg

    def site(self, url, html):
        """用假的內容開一個網站"""
        host = re.match(r"https?://[^/]+", url).group(0)
        self.c.route(host + "/**", lambda r: r.fulfill(status=200, content_type="text/html; charset=utf-8", body=html) if r.request.resource_type in ("document",) else r.fulfill(status=204, body=""))
        pg = self.watch(self.c.new_page()); pg.goto(url); return pg

    def tab(self, pg):
        return self.js("u => chrome.tabs.query({}).then(t => t.find(x => x.url === u).id)", pg.url)

    def check_errors(self):
        ok(not self.errors, "頁面出現程式錯誤:" + " / ".join(self.errors[:3])) if self.errors else None

    def close(self):
        with contextlib.suppress(Exception): self.c.close()
        if self.fake: self.fake.close()
        if self.http: self.http.shutdown()


@contextlib.contextmanager
def browser():
    from playwright.sync_api import sync_playwright
    with sync_playwright() as pw:
        b = Browser(pw)
        try: yield b
        finally: b.close()
