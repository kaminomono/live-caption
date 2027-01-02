// AudioWorklet:固定音量(v2.3.0)。量測目前的響度(ITU-R BS.1770 的 K 加權,單位 LUFS),自動調整到目標值
//   變大聲時很快壓低,變小聲時慢慢拉高;停頓、只有很小的雜音時維持不動,不會把雜音越放越大;最後限制峰值避免爆音
//   只接在播放的那一路,字幕辨識用的是這之前的原始聲音
const LEVEL_MODES = {
  // win 估計響度用最近幾秒;head 可以比要調到的響度大聲幾 dB(超過就快速壓低);dead 差幾 dB 以內不動;up / down 每秒最多調幾 dB
  // over(v2.3.1):原本就比較大聲的,調整後最多可以比目標大聲幾 dB(越大聲越接近這個值);under = 原本比較小聲的最多可以小幾 dB。唱歌的響度包含伴奏,壓到跟說話一樣時,人聲反而比說話小聲
  std: { win: 4, head: 6, dead: 1.5, up: 3, down: 8, over: 5, under: 2 },        // 標準:說話跟唱歌拉近,保留歌曲裡的強弱
  strong: { win: 1.2, head: 3, dead: 0.3, up: 8, down: 16, over: 4.5, under: 1 }  // 強:差距很小(夜間)
};
const STEP = 0.05;                        // 每 50 ms 判斷一次
const MAX_UP = 12, MAX_DOWN = -24;        // 最多放大 12 dB(4 倍)、最多壓低 24 dB
const FLOOR = -45;                        // 比這還小聲的當作安靜,不拿來估計
const FAST_DOWN = 50;                     // 突然變大聲時每秒壓低幾 dB
const CEIL = 0.891;                       // 峰值上限 -1 dBFS
const toLufs = e => e > 1e-12 ? -0.691 + 10 * Math.log10(e) : -120;

class LoudnessLeveler extends AudioWorkletProcessor {
  constructor() {
    super();
    this.set = { on: false, target: -18, mode: 'std' };
    this.ring = [];             // 每 50 ms 的能量(K 加權)
    this.sum = 0; this.cnt = 0;
    this.stepLen = Math.round(sampleRate * STEP);
    this.db = 0; this.cur = 1;  // 目前的增益(dB)與實際套用的倍率(平滑過)
    this.moving = false;        // 正在調整
    this.ducked = false;        // 被突然的大聲壓低過,還沒回到平均值算出的增益
    this.quick = 0;             // 剛開啟 / 剛改設定:前 1.5 秒調快一點
    this.ticks = 0;
    this.st = [];               // 每個聲道的濾波器狀態
    this.coef();
    // 限幅:先看 5 ms 之後的聲音,來得及平順地壓下來
    this.look = Math.round(sampleRate * 0.005);
    this.buf = []; this.pos = 0;
    this.lim = 1; this.want = 1; this.hold = 0; this.slope = 0;
    this.rel = 1 - Math.exp(-1 / (sampleRate * 0.1));
    this.glide = 1 - Math.exp(-1 / (sampleRate * 0.02));
    this.port.onmessage = e => {
      const o = e.data || {};
      if (o.on && (!this.set.on || o.target !== this.set.target || o.mode !== this.set.mode)) this.quick = Math.round(1.5 / STEP);
      this.set = { on: !!o.on, target: Number(o.target) || -18, mode: LEVEL_MODES[o.mode] ? o.mode : 'std' };
    };
  }
  coef() {
    const mk = (f0, Q, shelf) => {
      const K = Math.tan(Math.PI * f0 / sampleRate), a0 = 1 + K / Q + K * K;
      const a = [2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0];
      if (!shelf) return [1, -2, 1, ...a];
      const Vh = Math.pow(10, 3.999843853973347 / 20), Vb = Math.pow(Vh, 0.4996667741545416);
      return [(Vh + Vb * K / Q + K * K) / a0, 2 * (K * K - Vh) / a0, (Vh - Vb * K / Q + K * K) / a0, ...a];
    };
    this.k1 = mk(1681.974450955533, 0.7071752369554196, true);
    this.k2 = mk(38.13547087602444, 0.5003270373238773, false);
  }
  mean(n) {
    const r = this.ring.slice(-n);
    return r.reduce((a, b) => a + b, 0) / (r.length || 1);
  }
  // 最近 win 秒「有聲音的部分」的響度:先去掉安靜的,再去掉比平均小 10 dB 以上的(停頓、背景);太少就回傳 null
  level(win) {
    const lo = Math.pow(10, (FLOOR + 0.691) / 10);
    let r = this.ring.slice(-Math.round(win / STEP)).filter(e => e > lo);
    if (r.length < 6) return null;
    const gate = r.reduce((a, b) => a + b, 0) / r.length * 0.1;
    r = r.filter(e => e > gate);
    return toLufs(r.reduce((a, b) => a + b, 0) / r.length);
  }
  tick() {
    this.ring.push(this.sum / this.cnt); this.sum = 0; this.cnt = 0;
    if (this.ring.length > 100) this.ring.shift();
    const { on, target, mode } = this.set, M = LEVEL_MODES[mode];
    if (!on) this.db += Math.max(-30 * STEP, Math.min(30 * STEP, -this.db));   // 關閉:平順地回到原本的音量
    else {
      const now = toLufs(this.mean(3)), S = this.level(M.win), boost = this.quick > 0 ? 4 : 1;
      let goal = target;
      if (S !== null) {
        const x = S - target;
        goal = target + (x > 0 ? M.over : -M.under) * (1 - Math.exp(-Math.abs(x) / 5));
        const want = Math.max(MAX_DOWN, Math.min(MAX_UP, goal - S)), d = want - this.db;
        // 拉高只在有聲音的時候進行:停頓時往上拉,背景雜音會跟著變大
        // 剛才只是鼓點、高音那一下壓低的,馬上回來;不然起伏大的歌會一直停在壓低的狀態
        const up = this.ducked ? 25 : M.up * boost;
        // 差超過 dead 才開始調,開始了就調到位
        if (Math.abs(d) > M.dead) this.moving = true; else if (Math.abs(d) < 0.2) this.moving = false;
        if (d > 0 && (this.moving || this.ducked) && now > Math.max(FLOOR, S - 10)) this.db += Math.min(d, up * STEP);
        else if (d < 0 && this.moving) this.db += Math.max(d, -M.down * boost * STEP);
        if (d <= 0.5) this.ducked = false;
      }
      // 突然變大聲:不等平均值,馬上壓到「要調到的響度 + head」以內
      const cap = Math.max(MAX_DOWN, goal + M.head - toLufs(this.mean(4)));
      if (this.db > cap) { this.db = Math.max(cap, this.db - FAST_DOWN * STEP); this.ducked = true; }
    }
    if (this.quick > 0) this.quick--;
    if (++this.ticks % 4 === 0) this.port.postMessage({ lufs: toLufs(this.mean(20)), gain: this.db });   // 給工具列選單顯示
  }
  process(inputs, outputs) {
    const inp = inputs[0], out = outputs[0];
    if (!inp || !inp.length || !inp[0]) return true;
    const ch = inp.length, len = inp[0].length, L = this.look, k1 = this.k1, k2 = this.k2;
    while (this.st.length < ch) { this.st.push([0, 0, 0, 0]); this.buf.push(new Float32Array(L)); }
    const goal = Math.pow(10, this.db / 20);
    for (let i = 0; i < len; i++) {
      this.cur += (goal - this.cur) * this.glide;
      let peak = 0;
      for (let c = 0; c < ch; c++) {
        const x = inp[c][i], s = this.st[c];
        // 兩個二階濾波器(transposed direct form II)
        const y = k1[0] * x + s[0]; s[0] = k1[1] * x - k1[3] * y + s[1]; s[1] = k1[2] * x - k1[4] * y;
        const z = k2[0] * y + s[2]; s[2] = k2[1] * y - k2[3] * z + s[3]; s[3] = k2[2] * y - k2[4] * z;
        this.sum += z * z;
        peak = Math.max(peak, Math.abs(x * this.cur));
      }
      const need = peak > CEIL ? CEIL / peak : 1;
      if (need < this.want) { this.want = need; this.hold = L * 2; this.slope = Math.max(this.slope, (this.lim - need) / L); }
      else if (need < this.want + (1 - this.want) * 0.06) this.hold = Math.max(this.hold, L + 1);   // 接近上限的峰值還沒播完,先不要放開
      else if (this.hold > 0) this.hold--;
      else { this.want += (1 - this.want) * this.rel; this.slope = 0; }
      this.lim = this.lim > this.want ? Math.max(this.want, this.lim - this.slope) : this.want;
      for (let c = 0; c < ch; c++) {
        const b = this.buf[c], v = b[this.pos] * this.lim;
        b[this.pos] = inp[c][i] * this.cur;
        if (out[c]) out[c][i] = Math.max(-1, Math.min(1, v));
      }
      if (++this.pos >= L) this.pos = 0;
      if (++this.cnt >= this.stepLen) this.tick();
    }
    return true;
  }
}
registerProcessor('loudness-leveler', LoudnessLeveler);
