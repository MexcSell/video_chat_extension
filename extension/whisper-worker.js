// Runs Whisper off the page thread with Transformers.js and ONNX Runtime (WebAssembly).
// The runtime and the models are files of this extension. Nothing is downloaded.
import { env, pipeline } from "./vendor/transformers.min.js";

const base = self.location.origin + "/";
env.allowRemoteModels = false;
env.allowLocalModels = true;
env.localModelPath = base + "models/";
env.useBrowserCache = false;
env.backends.onnx.wasm.wasmPaths = base + "vendor/";

let transcribe;

self.onmessage = async ({ data }) => {
  try {
    if (data.type === "load") {
      transcribe = await pipeline("automatic-speech-recognition", "whisper/" + data.model, { dtype: "q8", device: "wasm" });
      await transcribe(new Float32Array(16000));   // Warm up so the first sentence is not slow.
      self.postMessage({ id: data.id, threads: env.backends.onnx.wasm.numThreads || 1 });
    } else {
      const started = performance.now();
      const result = await transcribe(data.audio, { max_new_tokens: 224 });
      self.postMessage({ id: data.id, text: result.text, ms: Math.round(performance.now() - started) });
    }
  } catch (err) {
    self.postMessage({ id: data.id, error: String(err?.message || err) });
  }
};
