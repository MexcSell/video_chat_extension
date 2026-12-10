/* Splits 16 kHz call audio into utterances for the in-browser recognizers.
 * A port of Recording in server/speech.py, so both methods pause the same way.
 *
 *   const s = new VCSegmenter({ engine, mode, silence, paragraph, maxUtter, partialEvery, onText, onPartial });
 *   await s.feed(int16Chunk)        // one call at a time
 *   await s.flush()                 // finish the speech in progress
 *
 * engine.transcribe(chunks, partial) returns the text of the Int16Array chunks.
 * A streaming engine may also define accept(chunk) and reset().
 */
(function (root) {
  const SR = 16000;
  // What recognizers tend to produce for noise. The server filters speech itself
  // before recognition. Here the loudness gate and this list do that work.
  const JUNK = new Set(["you", "thank you.", "thanks for watching!", "bye.", ".", "uh", "um", "the", "huh"]);

  function clean(text) {
    text = (text || "").replace(/\s+/g, " ").trim();
    // Whisper describes non-speech as [BLANK_AUDIO], (music) and the like.
    return JUNK.has(text.toLowerCase()) || /^[\[(][^\])]*[\])]$/.test(text) ? "" : text;
  }

  class Segmenter {
    constructor(o) {
      this.engine = o.engine;
      this.mode = o.mode || "current";
      this.silence = o.silence ?? 0.7;
      this.paragraph = o.paragraph ?? 1.8;
      this.maxUtter = o.maxUtter ?? 15;
      this.partialEvery = o.partialEvery ?? 1.2;
      this.onText = o.onText;
      this.onPartial = o.onPartial || (() => {});
      this.noise = 0.004;
      this.preroll = [];
      this.partialTask = null;
      this.reset();
    }

    reset() {
      this.chunks = [];
      this.samples = 0;
      this.voiced = false;
      this.silent = this.lastPartial = 0;
    }

    add(pcm) {
      this.chunks.push(pcm);
      this.samples += pcm.length;
      this.engine.accept?.(pcm);
    }

    async partial(chunks) {
      const text = clean(await this.engine.transcribe(chunks, true));
      if (text) await this.onPartial(text);
    }

    async flush(boundary = true) {
      // Join any running partial before publishing a final.
      if (this.partialTask) await this.partialTask;
      const chunks = this.chunks, heard = this.voiced && this.samples > SR * 0.25;
      this.reset();
      this.preroll = [];
      let text = "";
      if (heard) text = clean(await this.engine.transcribe(chunks, false));
      else if (chunks.length) await this.engine.reset?.();
      await this.onText(text, boundary);
    }

    async feed(pcm) {
      if (!pcm.length) return;
      let sum = 0;
      for (let i = 0; i < pcm.length; i++) sum += pcm[i] * pcm[i];
      const rms = Math.sqrt(sum / pcm.length) / 32768;
      if (rms > Math.max(0.008, this.noise * 3)) {
        if (!this.chunks.length) {
          const before = this.preroll;
          this.preroll = [];
          before.forEach(chunk => this.add(chunk));
        }
        this.voiced = true;
        this.silent = 0;
      } else {
        this.noise = 0.98 * this.noise + 0.02 * rms;
        if (!this.chunks.length) {
          this.preroll.push(pcm);
          this.preroll.splice(0, this.preroll.length - 3);
          return;
        }
        this.silent += pcm.length / SR;
      }
      this.add(pcm);
      const elapsed = this.samples / SR;
      const pause = this.mode === "paragraph" ? this.paragraph : this.silence;
      if (this.silent >= pause || elapsed >= this.maxUtter) {
        // Keep a paragraph open across inference-sized chunks. Preserve the
        // silence timer so a pause just after a chunk still commits it.
        const carry = this.mode === "paragraph" && this.silent < pause;
        const silent = this.silent;
        await this.flush(!carry);
        if (carry) {
          this.chunks = [new Int16Array(0)];
          this.silent = silent;
        }
      } else if (elapsed - this.lastPartial >= this.partialEvery && !this.partialTask) {
        this.lastPartial = elapsed;
        const task = this.partialTask = this.partial(this.chunks.slice()).catch(() => {})
          .finally(() => { if (this.partialTask === task) this.partialTask = null; });
      }
    }
  }

  Segmenter.clean = clean;
  root.VCSegmenter = Segmenter;
  if (typeof module !== "undefined") module.exports = Segmenter;
})(typeof self !== "undefined" ? self : globalThis);
