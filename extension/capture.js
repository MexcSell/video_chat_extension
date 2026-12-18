/* Capture-Image, Capture-Audio and Capture-Video: this window asks Chrome what to share, then takes a picture or
 * records until Stop (here, or in the question box), and puts the file in the question box through the extension. A
 * recording shows here while it runs, so this computer always shows that it is recorded. Chrome lets only the page
 * that asked use what was shared, so the capture happens in this page, not in the background. */
(() => {
  const params = new URLSearchParams(location.search);
  const run = params.get("run") || "", kind = params.get("kind");
  // A picture or a video: one program's window or one browser tab (the standard; Chrome lists no screens), or an entire
  // screen (Settings > Capture). Chrome shares a tab with its sound, a program's window without. Capture-Audio is the
  // sound: a screen or a tab, which Chrome shares with their sound.
  const area = params.get("area") === "screen" ? "screen" : "window";
  const LONGEST = 125000;   // Milliseconds. A recording stops by itself past this (the question box stops it at 2 minutes).
  const what = document.getElementById("what"), stopButton = document.getElementById("stop");
  const toOffscreen = cmd => chrome.runtime.sendMessage({ to: "bg", type: "offscreen", cmd });
  const tell = result => toOffscreen({ type: "capture-result", run, result }).catch(() => {});
  const stamp = () => new Date().toISOString().slice(0, 19).replace("T", "-").replaceAll(":", "");
  let ended = false;

  function show(text, error = false) { what.textContent = text; what.classList.toggle("err", error); }
  async function finish(result) {
    if (ended) return;
    ended = true;
    await tell(result);
    if (result.error) { show(result.error, true); stopButton.hidden = true; setTimeout(() => window.close(), 4000); }
    else window.close();
  }
  // The file goes to the extension in pieces, which uploads it to the service device.
  async function upload(blob, name) {
    const found = await VCPanel.sendInParts(new File([blob], name, { type: blob.type }), part => toOffscreen({ type: "attach-part", ...part }));
    if (!found || found.error || !found.id) throw new Error(found?.error || "The file did not reach the service device.");
    return found;
  }
  function choose() {
    const sources = kind === "audio" ? ["screen", "window", "tab", "audio"]
      : [...(area === "window" ? ["window", "tab"] : ["screen"]), ...(kind === "video" ? ["audio"] : [])];
    show(kind === "audio" ? "Choose what to share, with its sound…" : area === "window"
      ? "Choose the program to capture…" : "Choose the screen to capture…");
    return new Promise((resolve, reject) => chrome.desktopCapture.chooseDesktopMedia(sources, async (streamId, options) => {
      if (!streamId) return reject(new Error("Nothing was shared, so nothing was captured."));
      const source = { chromeMediaSource: "desktop", chromeMediaSourceId: streamId };
      try {
        resolve(await navigator.mediaDevices.getUserMedia({
          video: { mandatory: { ...source, maxWidth: 1920, maxHeight: 1080, maxFrameRate: kind === "image" ? 5 : 10 } },
          audio: kind !== "image" && options?.canRequestAudioTrack ? { mandatory: source } : false,
        }));
      } catch (err) { reject(new Error("Chrome did not start the capture: " + err.message)); }
    }));
  }
  function jpegOf(video, width, quality) {
    const scale = Math.min(1, width / video.videoWidth);
    const canvas = new OffscreenCanvas(Math.round(video.videoWidth * scale), Math.round(video.videoHeight * scale));
    canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.convertToBlob({ type: "image/jpeg", quality });
  }
  const dataUrl = blob => new Promise(resolve => { const r = new FileReader(); r.onload = () => resolve(r.result); r.readAsDataURL(blob); });

  async function picture(stream) {
    show(area === "window" ? "Capturing the program…" : "Capturing the screen…");
    const video = document.createElement("video");
    video.muted = true;
    video.srcObject = stream;
    await video.play();
    await new Promise(resolve => video.requestVideoFrameCallback ? video.requestVideoFrameCallback(resolve) : setTimeout(resolve, 300));
    const blob = await jpegOf(video, 1920, 0.85), thumb = await dataUrl(await jpegOf(video, 120, 0.6));
    stream.getTracks().forEach(track => track.stop());
    return finish({ attachment: { ...await upload(blob, `screen-${stamp()}.jpg`), thumb } });
  }

  function record(stream) {
    if (kind === "audio") {
      for (const track of stream.getVideoTracks()) { track.stop(); stream.removeTrack(track); }
      if (!stream.getAudioTracks().length) {
        throw new Error("Chrome shared no sound. Choose the entire screen and tick Share system audio (Windows), " +
          "or choose a tab and tick Share tab audio.");
      }
    }
    const type = kind === "audio" ? "audio/webm" : "video/webm", codecs = kind === "audio" ? "opus" : "vp8,opus";
    const recorder = new MediaRecorder(stream, { mimeType: MediaRecorder.isTypeSupported(`${type};codecs=${codecs}`)
      ? `${type};codecs=${codecs}` : type, audioBitsPerSecond: 64000, videoBitsPerSecond: 1500000 });
    const chunks = [], since = Date.now();
    recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
    const label = kind === "audio" ? "Recording the sound" : area === "window" ? "Recording the program" : "Recording the screen";
    const timer = setInterval(() => {
      const s = Math.floor((Date.now() - since) / 1000);
      show(`${label} · ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`);
      if (Date.now() - since > LONGEST) stop();
    }, 500);
    let stopping = false;
    async function stop() {
      if (stopping) return;
      stopping = true;
      clearInterval(timer);
      stopButton.hidden = true;
      what.classList.remove("live");
      show("Saving the recording…");
      const done = new Promise(resolve => { recorder.onstop = resolve; });
      if (recorder.state !== "inactive") recorder.stop();
      await done;
      stream.getTracks().forEach(track => track.stop());
      try {
        const blob = new Blob(chunks, { type });
        if (!blob.size) throw new Error("Nothing was recorded.");
        await finish({ attachment: await upload(blob, `${kind === "audio" ? "sound" : "screen"}-${stamp()}.webm`) });
      } catch (err) { finish({ error: err.message }); }
    }
    stopButton.onclick = stop;
    chrome.runtime.onMessage.addListener(msg => { if (msg.to === "capture" && msg.run === run && msg.type === "stop") stop(); });
    for (const track of stream.getTracks()) track.addEventListener("ended", stop);   // Stop sharing, in Chrome's bar.
    recorder.start(1000);
    what.classList.add("live");
    show(`${label} · 0:00`);
    stopButton.hidden = false;
    tell({ recording: true });
  }

  (async () => {
    try {
      if (!["image", "audio", "video"].includes(kind) || !run) throw new Error("Unknown capture");
      const stream = await choose();
      if (kind === "image") await picture(stream);
      else record(stream);
    } catch (err) { finish({ error: err.message }); }
  })();
  // Closed before it finished: the question box hears that nothing came.
  window.addEventListener("pagehide", () => { if (!ended) tell({ error: "The capture window was closed." }); });
})();
