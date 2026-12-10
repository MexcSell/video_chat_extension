// This computer's device ID, which the service uses to know whether the account may sign in from here without
// asking the administrator. The website and the extension in one Chrome share one ID: site.js hands it across,
// on the assistant's own site only. No address or hardware detail is part of it.
(function (root) {
  const PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
  const Device = {
    valid: (id) => typeof id === "string" && PATTERN.test(id),
    // 128 random bits, base64url.
    newId() {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    },
    // The site's ID wins, so a computer the website was approved on needs no second approval for the extension.
    // A site without a (valid) ID takes the extension's.
    pick(ours, site) {
      if (Device.valid(site)) return { adopt: site !== ours ? site : null, publish: null };
      return { adopt: null, publish: ours };
    },
  };
  if (typeof module !== "undefined") module.exports = Device;
  else root.VcaDevice = Device;
})(typeof self !== "undefined" ? self : this);
