// leveler-worklet.js:固定音量(v2.3.0)。用合成的聲音確認響度量測、說話 / 唱歌拉近、反應速度、雜音與爆音
const { eq } = require('./util');
const fs = require('fs'), path = require('path'), vm = require('vm');
const src = fs.readFileSync(path.join(process.env.LC_SRC || path.join(__dirname, '..', '..'), 'leveler-worklet.js'), 'utf8');
const ok = (v, m) => { if (!v) throw new Error(m); };
function make(SR, set) {
  let C; const said = [];
  vm.runInNewContext(src, { sampleRate: SR, registerProcessor: (n, c) => { C = c; }, AudioWorkletProcessor: class { constructor() { this.port = { postMessage: m => said.push(m) }; } } });
  const p = new C(); if (set) p.port.onmessage({ data: set });
  return { p, said, run(x, ch = 2) {
    const out = new Float32Array(x.length);
    for (let i = 0; i + 128 <= x.length; i += 128) {
      const a = x.subarray(i, i + 128), o = [new Float32Array(128), new Float32Array(128)].slice(0, ch);
      p.process([Array(ch).fill(a)], [o]); out.set(o[0], i);
    }
    return out;
  } };
}
let SR = 48000, seed = 1;
const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647 * 2 - 1;
// 1 kHz 正弦(雙聲道),響度約等於振幅的 dB 值;talk = 每 0.6 秒停 0.25 秒,模擬說話
const tone = (sec, db, talk) => Float32Array.from({ length: Math.round(sec * SR / 128) * 128 }, (_, i) => talk && i / SR % .85 > .6 ? 0 : 10 ** (db / 20) * Math.sin(2 * Math.PI * 1000 * i / SR));
const join = (...a) => { const o = new Float32Array(a.reduce((n, x) => n + x.length, 0)); let p = 0; for (const x of a) { o.set(x, p); p += x.length; } return o; };
const db = (x, a, b) => { const s = x.subarray(Math.round(a * SR), Math.round(b * SR)).filter(v => v); return 10 * Math.log10(s.reduce((n, v) => n + v * v, 0) / s.length) + 3.01; };
const near = (a, b, d, m) => ok(Math.abs(a - b) <= d, `${m}:應該在 ${b} ± ${d},實際 ${a.toFixed(2)}`);

for (SR of [44100, 48000]) {
  // 量測值:EBU 的標準測試訊號,-23 dBFS 的 1 kHz 雙聲道正弦 = -23 LUFS
  const m = make(SR, { on: true, target: -18, mode: 'std' }); m.run(tone(3, -23)); near(m.said.at(-1).lufs, -23, .2, `響度量測 ${SR}`);
  // 唱歌要比說話大聲一些(v2.3.1):響度包含伴奏,一樣大時人聲聽起來反而比說話小
  for (const [mode, say, song, gap] of [['std', -19.7, -14, 7.6], ['strong', -18.9, -14.4, 5.5]]) {
    const r = make(SR, { on: true, target: -18, mode }).run(join(tone(12, -28, true), tone(12, -10), tone(14, -28, true)));
    const talk = db(r, 8, 12), sing = db(r, 18, 24), back = db(r, 34, 38);
    near(talk, say, 1, mode + ' 說話'); near(sing, song, 1, mode + ' 唱歌'); near(back, say, 1, mode + ' 唱完再說話');
    ok(db(r, 12.4, 12.6) < -18 + gap, `${mode} 突然唱歌 0.5 秒內要壓下來:${db(r, 12.4, 12.6).toFixed(1)}`);
  }
}
// 起伏大的歌(鼓點):平均響度不能因為瞬間的大聲一直停在壓低的狀態
const drum = tone(20, -14).map((v, i) => v * (i / SR % .5 < .1 ? 2.2 : .7)), dr = make(SR, { on: true, target: -18, mode: 'std' }); ok(db(dr.run(drum), 10, 20) > -17.5, '鼓點不能讓整首歌變小聲');
const r1 = make(SR, { on: true, target: -18, mode: 'std' }); r1.run(join(tone(8, -24), tone(20, -60))); near(r1.p.db, 4.6, .5, '安靜時增益不變');
const r2 = make(SR, { on: true, target: -18, mode: 'strong' }); r2.run(tone(20, -40)); near(r2.p.db, 12, .1, '最多放大 12 dB');
// 保留歌曲裡的強弱:每 1 秒大小聲交替(差 6 dB)
const wave = join(...Array(16).fill(0).map((_, i) => tone(1, i % 2 ? -12 : -18)));
const keep = mode => { const x = make(SR, { on: true, target: -18, mode }).run(wave); return db(x, 13.5, 14) - db(x, 14.5, 15); };
ok(keep('std') > 4, `標準要保留強弱:${keep('std').toFixed(1)}`); ok(keep('strong') < keep('std'), '強模式比較平');
// 峰值:很小聲(增益開到最大)後突然有很大聲的雜訊
const burst = make(SR, { on: true, target: -18, mode: 'std' }).run(join(tone(10, -35), Float32Array.from({ length: SR - SR % 128 }, rnd)));
ok(burst.every(v => Math.abs(v) <= .9), '峰值不超過 -1 dBFS:' + burst.reduce((a, v) => Math.max(a, Math.abs(v)), 0));
// 關閉時原音不變(只晚 5 ms);開了再關會回到原本的音量
const a = tone(2, -12), d = Math.round(SR * .005), q = make(SR, null).run(a); ok(q.every((v, i) => i < d || Math.abs(v - a[i - d]) < 1e-6), '關閉時不能改變聲音');
const z = make(SR, { on: true, target: -30, mode: 'strong' }); z.run(tone(5, -10)); z.p.port.onmessage({ data: { on: false } }); z.run(tone(3, -10)); near(z.p.db, 0, .01, '關閉後回到原本的音量');
make(SR, { on: true, target: -18, mode: 'std' }).run(tone(1, -20), 1);   // 單聲道
console.log('ok');
