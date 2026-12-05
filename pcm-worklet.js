// AudioWorklet:把分頁音訊混成單聲道並降頻到 16kHz,每 100ms 送出一包 Int16 PCM
class PcmDownsampler extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.pos = 0;            // 下一個輸出樣本在輸入中的位置(小數)
    this.acc = 0; this.cnt = 0;
    this.out = new Int16Array(1600);
    this.n = 0;
  }
  process(inputs) {
    const inp = inputs[0];
    if (!inp || !inp.length || !inp[0]) return true;
    const ch = inp.length, len = inp[0].length;
    for (let i = 0; i < len; i++) {
      let v = 0;
      for (let c = 0; c < ch; c++) v += inp[c][i];
      v /= ch;
      // 區間平均(簡易低通),避免降頻產生疊頻雜音影響辨識
      this.acc += v; this.cnt++;
      this.pos += 1;
      if (this.pos >= this.ratio) {
        this.pos -= this.ratio;
        let s = this.acc / this.cnt;
        this.acc = 0; this.cnt = 0;
        s = Math.max(-1, Math.min(1, s));
        this.out[this.n++] = s < 0 ? s * 0x8000 : s * 0x7fff;
        if (this.n === this.out.length) {
          this.port.postMessage(this.out.buffer.slice(0));
          this.n = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor('pcm-downsampler', PcmDownsampler);
