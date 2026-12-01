"use strict";

// Share discovery across tenants and the DICloak socket. A failed discovery must
// not cause every reconnect to hit WhatsApp again and prolong an HTTP 429 block.
function createVersionResolver({
  now = Date.now,
  successTtlMs = 6 * 60 * 60 * 1000,
  retryTtlMs = 5 * 60 * 1000,
  timeoutMs = 10000,
  fetchRegistryVersion = async (signal) => {
    const response = await fetch(
      "https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/baileys-version.json",
      { signal }
    );
    if (!response.ok) throw new Error(`Registro de versiones: HTTP ${response.status}`);
    return (await response.json()).version;
  }
} = {}) {
  const cache = new WeakMap();

  async function bounded(operation) {
    const controller = new AbortController();
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(() => operation(controller.signal)),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error("Se agotó el tiempo de consulta de versión"));
          }, timeoutMs);
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  function valid(version) {
    return Array.isArray(version) && version.length === 3 &&
      version.every(Number.isSafeInteger) && version[0] === 2 &&
      version[1] >= 3000 && version[2] > 0;
  }

  async function discover(baileys) {
    let error;
    try {
      const result = await bounded(signal => baileys.fetchLatestWaWebVersion({ signal }));
      if (result?.isLatest && valid(result.version)) {
        return { version: result.version, source: "WhatsApp Web" };
      }
      // Baileys returns isLatest:false (instead of throwing) for HTTP 429.
      error = result?.error?.message || "WhatsApp no devolvió una versión vigente";
    } catch (failure) {
      error = failure.message;
    }
    try {
      const version = await bounded(fetchRegistryVersion);
      if (valid(version)) return { version, source: "Baileys oficial", error };
    } catch (_) {
      // The service can still use its verified bundled or last working version.
    }
    return { version: null, error };
  }

  async function resolve(baileys) {
    if (typeof baileys?.fetchLatestWaWebVersion !== "function") return {};
    let entry = cache.get(baileys);
    if (entry && (entry.pending || now() < entry.expiresAt)) return entry.promise;
    entry = { pending: true, expiresAt: Infinity, checkedAt: now(), version: null };
    cache.set(baileys, entry);
    entry.promise = discover(baileys).then(result => {
      entry.pending = false;
      entry.version = result.version;
      entry.expiresAt = now() + (result.error ? retryTtlMs : successTtlMs);
      return result;
    });
    return entry.promise;
  }

  resolve.invalidate = (baileys, version) => {
    const entry = cache.get(baileys);
    if (entry && !entry.pending && now() - entry.checkedAt >= retryTtlMs &&
        String(entry.version) === String(version)) entry.expiresAt = 0;
  };
  return resolve;
}

module.exports = { createVersionResolver, resolveWebVersion: createVersionResolver() };
