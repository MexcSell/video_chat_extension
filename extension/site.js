// On the assistant's own website only: share this computer's device ID between the website and the extension,
// so one approval covers both (device.js decides which way). Every other site is left alone.
(async () => {
  if (window.top !== window) return;
  const ask = () => chrome.runtime.sendMessage({ to: "bg", type: "device-id" }).catch(() => null);
  let stored = {}, reply = null;
  try { stored = await chrome.storage.local.get("serverUrl"); } catch { return; }
  let origin = "";
  try { origin = new URL(stored.serverUrl).origin; } catch {
    // Not signed in yet since install: the background reads the origin from the packaged config.
    reply = await ask();
    origin = reply?.origin || "";
  }
  if (!origin || location.origin !== origin) return;
  reply = reply || await ask();
  if (!VcaDevice.valid(reply?.id)) return;
  const { adopt, publish } = VcaDevice.pick(reply.id, localStorage.getItem("vcaDevice"));
  if (publish) localStorage.setItem("vcaDevice", publish);
  if (adopt) chrome.runtime.sendMessage({ to: "bg", type: "adopt-device", id: adopt }).catch(() => {});
})();
