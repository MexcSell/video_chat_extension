// Packs mono 16 kHz audio into 100 ms Int16 chunks and posts them to offscreen.js.
class PCMChunker extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Int16Array(1600);
    this.n = 0;
  }
  process(inputs) {
    const ch = inputs[0];
    if (!ch || !ch[0]) return true;
    const l = ch[0], r = ch[1];
    for (let i = 0; i < l.length; i++) {
      let v = r ? (l[i] + r[i]) / 2 : l[i];
      v = v < -1 ? -1 : v > 1 ? 1 : v;
      this.buf[this.n++] = v * 32767;
      if (this.n === this.buf.length) {
        const out = this.buf.slice();
        this.port.postMessage(out.buffer, [out.buffer]);
        this.n = 0;
      }
    }
    return true;
  }
}
registerProcessor("pcm-chunker", PCMChunker);
