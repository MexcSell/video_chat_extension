/* In-browser speech recognizers. Both run in workers from files inside the extension.
 *
 *   const engine = VCSpeech.create("whisper" | "vosk", modelId);
 *   await engine.load();
 *   const text = await engine.transcribe(int16Chunks, partial);
 *   engine.close();
 */
(function () {
  function joined(chunks, scale) {
    const out = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const chunk of chunks) {
      for (let i = 0; i < chunk.length; i++) out[at + i] = chunk[i] * scale;
      at += chunk.length;
    }
    return out;
  }

  // Whisper reads a finished stretch of audio. Partials re-read the utterance so far.
  function whisper(model) {
    const worker = new Worker("whisper-worker.js", { type: "module" });
    const waiting = new Map();
    let sequence = 0, running = 0, queue = Promise.resolve();
    const fail = (message) => { waiting.forEach(w => w.reject(new Error(message))); waiting.clear(); };
    worker.onmessage = ({ data }) => {
      const w = waiting.get(data.id);
      waiting.delete(data.id);
      if (w) data.error ? w.reject(new Error(data.error)) : w.resolve(data);
    };
    worker.onerror = (e) => fail(e.message || "The Whisper runtime failed to start");
    const call = (message, transfer = []) => new Promise((resolve, reject) => {
      waiting.set(++sequence, { resolve, reject });
      worker.postMessage({ ...message, id: sequence }, transfer);
    });
    const engine = {
      label: "Whisper " + model,
      timings: [],   // The latest inferences: seconds of audio and milliseconds taken.
      async load() {
        const { threads } = await call({ type: "load", model });
        engine.label += " · " + threads + (threads === 1 ? " thread" : " threads");
      },
      transcribe(chunks, partial) {
        // One inference at a time. A partial gives way to anything already running.
        if (partial && running) return Promise.resolve("");
        running++;
        const audio = joined(chunks, 1 / 32768);
        const seconds = audio.length / 16000;
        const result = queue.then(() => call({ type: "transcribe", audio }, [audio.buffer])).then(r => {
          engine.timings.push({ seconds, ms: r.ms, partial });
          engine.timings.splice(0, engine.timings.length - 50);
          return r.text;
        });
        queue = result.catch(() => {}).then(() => { running--; });
        return result;
      },
      close() { worker.terminate(); fail("Stopped"); },
    };
    return engine;
  }

  // Vosk is a streaming recognizer. It hears each chunk as it arrives, so a
  // partial is free and a final only closes the utterance.
  function vosk(model) {
    const worker = new Worker("vendor/vosk-worker.js");
    const id = "call";
    let loaded, done = [], partial = "";
    const replies = [];   // One entry per message that the recognizer answers, in order.
    worker.onmessage = ({ data }) => {
      if (!data) return;
      if (data.event === "load" || (data.event === "error" && !data.recognizerId)) {
        data.result ? loaded?.resolve() : loaded?.reject(new Error(data.error || "The Vosk model could not be loaded"));
        return;
      }
      const finish = replies.shift();
      if (data.event === "result") { if (data.result.text) done.push(data.result.text); partial = ""; }
      else if (data.event === "partialresult") partial = data.result.partial || "";
      if (finish) { finish(done.join(" ")); done = []; partial = ""; }
    };
    worker.onerror = (e) => {
      loaded?.reject(new Error(e.message || "The Vosk runtime failed to start"));
      replies.splice(0).forEach(finish => finish && finish(""));
    };
    const final = () => new Promise(resolve => {
      replies.push(resolve);
      worker.postMessage({ action: "retrieveFinalResult", recognizerId: id });
    });
    return {
      label: "Vosk " + model,
      load() {
        return new Promise((resolve, reject) => {
          loaded = { resolve, reject };
          worker.postMessage({ action: "set", key: "logLevel", value: -1 });   // Errors only.
          // The first load unpacks the model into this extension's IndexedDB.
          worker.postMessage({ action: "load", modelUrl: chrome.runtime.getURL("models/vosk/" + model + ".tar.gz") });
        }).then(() => worker.postMessage({ action: "create", recognizerId: id, sampleRate: 16000 }));
      },
      accept(chunk) {
        if (!chunk.length) return;
        const data = joined([chunk], 1);   // Kaldi expects the 16-bit range.
        replies.push(null);
        worker.postMessage({ action: "audioChunk", recognizerId: id, sampleRate: 16000, data }, [data.buffer]);
      },
      transcribe: (_chunks, isPartial) => isPartial ? Promise.resolve([...done, partial].filter(Boolean).join(" ")) : final(),
      reset: final,
      close() { worker.terminate(); replies.splice(0).forEach(finish => finish && finish("")); },
    };
  }

  self.VCSpeech = {
    create(kind, model) {
      if (kind === "whisper") return whisper(model);
      if (kind === "vosk") return vosk(model);
      throw new Error("Unknown speech recognizer");
    },
  };
})();
