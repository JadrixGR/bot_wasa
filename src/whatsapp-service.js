"use strict";

const fs = require("node:fs");
const path = require("node:path");
const QRCode = require("qrcode");
const { BotEngine } = require("./bot-engine");
const { parseRegistrationCommand } = require("./command-registry");
const { resolveWebVersion } = require("./whatsapp-version");
const {
  normalizeWhatsAppChatId,
  normalizeWhatsAppDigits,
  normalizeWhatsAppIdentity,
  normalizeWhatsAppUsername,
  whatsappIdentityKeys
} = require("./store");

const BAILEYS_VERSION = "7.0.0-rc13";
const FALLBACK_WA_WEB_VERSIONS = [
  // Retrieved directly from WhatsApp Web on 2026-11-30. Older revisions were
  // rejected with 405; do not rotate back through those known obsolete values.
  [2, 3000, 1056616254]
];
const SIGNAL_LOG_FILTER_MARKER = Symbol.for(
  "jadrixservs.signal-session-log-filter"
);
const AUTHENTICATOR_SEND_WINDOW = Object.freeze({
  minimumSeconds: 20,
  maximumSeconds: 30,
  safetyMilliseconds: 2000
});
const AUTHENTICATOR_EMAIL_REQUEST_TTL_MS = 30 * 60 * 1000;
const AUTHENTICATOR_URGENT_PROMPT =
  [
    "👋 ¡Hola!",
    "",
    "🔐 Si necesitas el código con urgencia, envíame el correo de la cuenta y te ayudaré a obtenerlo de inmediato. ⚡"
  ].join("\n");

let baileysModulePromise;

function loadBaileys() {
  if (!baileysModulePromise) {
    baileysModulePromise = import("@whiskeysockets/baileys");
  }
  return baileysModulePromise;
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function hasLinkedCredentials(state) {
  // QR linking sets creds.me; creds.registered can remain false in Baileys.
  return Boolean(state?.creds?.me?.id || state?.creds?.registered);
}

async function withTimeout(promise, milliseconds, message) {
  let timeout;
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise((_, reject) => {
        timeout = setTimeout(() => {
          const error = new Error(message);
          error.code = "OPERATION_TIMEOUT";
          reject(error);
        }, Math.max(10, Number(milliseconds) || 10));
      })
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

function normalizeWhatsAppId(value) {
  const raw = String(value || "").trim();
  const chatId = normalizeWhatsAppChatId(raw);
  if (chatId) return chatId;
  if (normalizeWhatsAppUsername(raw)) {
    throw new Error("El @usuario de WhatsApp todavía no está vinculado a un chat.");
  }
  if (raw.includes("@")) throw new Error("Identificador de WhatsApp no válido.");

  let digits = raw.replace(/\D/g, "");
  if (digits.length === 9) digits = `51${digits}`;
  if (digits.length < 10) throw new Error("Número de WhatsApp no válido.");
  return `${digits}@s.whatsapp.net`;
}

function calculateHumanDelay(
  text,
  {
    minimum = Number(process.env.HUMAN_DELAY_MIN_MS) || 900,
    maximum = Number(process.env.HUMAN_DELAY_MAX_MS) || 4200,
    random = Math.random
  } = {}
) {
  const min = Math.max(300, minimum);
  const max = Math.max(min, maximum);
  const lengthDelay = Math.min(3000, String(text || "").length * 16);
  const jitter = 180 + Math.floor(random() * 620);
  return Math.min(max, Math.max(min, 500 + lengthDelay + jitter));
}

function createSilentLogger() {
  const logger = {
    level: "silent",
    child: () => logger,
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    fatal: () => undefined
  };
  return logger;
}

function isSensitiveSignalSessionDump(args) {
  return Array.isArray(args) && args[0] === "Closing session:";
}

function installSignalSessionLogFilter() {
  if (globalThis.console?.[SIGNAL_LOG_FILTER_MARKER]) return;
  const originalInfo = globalThis.console.info.bind(globalThis.console);
  Object.defineProperty(globalThis.console, SIGNAL_LOG_FILTER_MARKER, {
    value: originalInfo,
    enumerable: false,
    configurable: false
  });
  globalThis.console.info = (...args) => {
    if (isSensitiveSignalSessionDump(args)) return;
    originalInfo(...args);
  };
}

function compatibleBrowserProfile(Browsers) {
  if (typeof Browsers?.macOS === "function") {
    return Browsers.macOS("Chrome");
  }
  return ["Mac OS", "Chrome", "14.4.1"];
}

function parseWhatsAppWebVersion(value) {
  const parts = Array.isArray(value)
    ? value
    : String(value || "")
        .trim()
        .split(/[.,\s]+/);
  if (parts.length !== 3) return null;
  const version = parts.map((part) => Number(part));
  if (
    version.some((part) => !Number.isSafeInteger(part) || part < 0) ||
    version[0] !== 2 ||
    version[1] < 1000 ||
    version[2] < 1
  ) {
    return null;
  }
  return version;
}

function formatWhatsAppWebVersion(version) {
  const parsed = parseWhatsAppWebVersion(version);
  return parsed ? parsed.join(".") : "desconocida";
}

function buildConnectionCandidates({
  Browsers,
  liveVersion,
  liveSource = "WhatsApp Web",
  savedVersion,
  overrideVersion
}) {
  const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  const automaticVersions = [
    {
      version: parseWhatsAppWebVersion(liveVersion),
      source: liveSource
    },
    { version: parseWhatsAppWebVersion(savedVersion), source: "última conexión válida" },
    ...FALLBACK_WA_WEB_VERSIONS.map((version) => ({
      version,
      source: "respaldo compatible"
    }))
  ].filter(({ version }) => version && compare(version, FALLBACK_WA_WEB_VERSIONS[0]) >= 0)
    .sort((a, b) => compare(b.version, a.version));
  const versionInputs = [
    { version: parseWhatsAppWebVersion(overrideVersion), source: "Render" },
    ...automaticVersions
  ];
  const seenVersions = new Set();
  const versions = versionInputs.filter(({ version }) => {
    if (!version) return false;
    const key = version.join(".");
    if (seenVersions.has(key)) return false;
    seenVersions.add(key);
    return true;
  });
  const browserProfiles = [
    {
      browser:
        typeof Browsers?.macOS === "function"
          ? Browsers.macOS("Chrome")
          : compatibleBrowserProfile(Browsers),
      browserLabel: "Mac OS/Chrome"
    },
    {
      browser:
        typeof Browsers?.windows === "function"
          ? Browsers.windows("Chrome")
          : ["Windows", "Chrome", "10.0.22631"],
      browserLabel: "Windows/Chrome"
    }
  ];

  return versions.flatMap(({ version, source }) =>
    browserProfiles.map(({ browser, browserLabel }) => ({
      version: [...version],
      versionSource: source,
      browser: [...browser],
      browserLabel
    }))
  );
}

function getDisconnectStatusCode(error) {
  const candidates = [
    error?.output?.statusCode,
    error?.data?.statusCode,
    error?.statusCode,
    error?.cause?.output?.statusCode,
    error?.cause?.statusCode
  ];
  const value = candidates.find((item) => Number.isFinite(Number(item)));
  return value === undefined ? null : Number(value);
}

function extractPhone(jid) {
  const match = String(jid || "").match(/^(\d+)(?::\d+)?@/);
  return match?.[1] || null;
}

function unwrapMessageContent(message) {
  let content = message || {};
  for (let index = 0; index < 6; index += 1) {
    const nested =
      content.ephemeralMessage?.message ||
      content.viewOnceMessage?.message ||
      content.viewOnceMessageV2?.message ||
      content.viewOnceMessageV2Extension?.message ||
      content.documentWithCaptionMessage?.message ||
      content.editedMessage?.message?.protocolMessage?.editedMessage;
    if (!nested) break;
    content = nested;
  }
  return content;
}

function interactiveReplyText(content) {
  const params = content.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson;
  if (!params) return "";
  try {
    const parsed = JSON.parse(params);
    return String(
      parsed.title ||
        parsed.name ||
        parsed.id ||
        parsed.selectedRowId ||
        ""
    );
  } catch {
    return "";
  }
}

function extractMessageBody(message) {
  const content = unwrapMessageContent(message);
  return String(
    content.conversation ||
      content.extendedTextMessage?.text ||
      content.imageMessage?.caption ||
      content.videoMessage?.caption ||
      content.documentMessage?.caption ||
      content.buttonsResponseMessage?.selectedDisplayText ||
      content.buttonsResponseMessage?.selectedButtonId ||
      content.listResponseMessage?.title ||
      content.listResponseMessage?.singleSelectReply?.selectedRowId ||
      content.templateButtonReplyMessage?.selectedDisplayText ||
      content.templateButtonReplyMessage?.selectedId ||
      interactiveReplyText(content) ||
      ""
  ).trim();
}

function extractAdReferral(message) {
  const content = unwrapMessageContent(message);
  const contextCandidates = [
    content.messageContextInfo,
    ...Object.values(content)
      .filter(
        (value) =>
          value && typeof value === "object" && !Array.isArray(value)
      )
      .map((value) => value.contextInfo)
  ].filter(Boolean);
  const externalAdReply = contextCandidates
    .map((contextInfo) => contextInfo?.externalAdReply)
    .find((value) => value && typeof value === "object");
  if (!externalAdReply) return null;

  const referral = {
    title: String(externalAdReply.title || "").trim().slice(0, 300),
    body: String(externalAdReply.body || "").trim().slice(0, 1200),
    sourceId: String(externalAdReply.sourceId || "").trim().slice(0, 300),
    sourceUrl: String(externalAdReply.sourceUrl || "").trim().slice(0, 1000),
    ref: String(externalAdReply.ref || "").trim().slice(0, 500),
    sourceType: String(externalAdReply.sourceType || "").trim().slice(0, 80),
    sourceApp: String(externalAdReply.sourceApp || "").trim().slice(0, 80),
    ctwaClid: String(externalAdReply.ctwaClid || "").trim().slice(0, 500)
  };
  return Object.values(referral).some(Boolean) ? referral : null;
}

function mimeTypeForExtension(extension) {
  return (
    {
      ".ogg": "audio/ogg; codecs=opus",
      ".opus": "audio/ogg; codecs=opus",
      ".mp3": "audio/mpeg",
      ".wav": "audio/wav",
      ".m4a": "audio/mp4",
      ".pdf": "application/pdf",
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".webp": "image/webp",
      ".mp4": "video/mp4"
    }[extension] || "application/octet-stream"
  );
}

function formatAuthenticatorCodeMessage({
  service,
  code,
  secondsRemaining
}) {
  const serviceName =
    String(service || "tu cuenta").replace(/[\r\n*_`~]/g, " ").trim() ||
    "tu cuenta";
  const safeCode = String(code || "").replace(/\D/g, "");
  const validity = Math.max(
    20,
    Math.min(30, Math.floor(Number(secondsRemaining) || 20))
  );
  return [
    `🔐 *Código de ${serviceName}*`,
    "",
    `\`${safeCode}\``,
    "",
    `⏳ Válido por ${validity} segundos.`
  ].join("\n");
}

function parseAuthenticatorAuthorizationCommand(value) {
  const match = /^\/codigo\s+\/?([a-z0-9][a-z0-9_-]{1,31})$/i.exec(
    String(value || "").trim()
  );
  return match ? `/${match[1].toLowerCase()}` : null;
}

function extractValidEmail(value) {
  const email = String(value || "").trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]{1,64}@[^\s@]+\.[a-z]{2,63}$/i.test(email)) {
    return null;
  }
  return email;
}

function isUrgentAuthenticatorRequest(value) {
  const normalized = String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  const mentionsCode = /\b(codigo|2fa|autenticador)\b/.test(normalized);
  const needsHelp =
    /\b(urgente|urgencia|necesito|necesita|enviame|mandame|pasame|ahora|rapido|inmediato)\b/.test(
      normalized
    );
  return mentionsCode && needsHelp;
}

class WhatsAppService {
  constructor({
    store,
    sessionDir,
    mediaDir,
    ai,
    authenticator = null,
    onAuthenticatorEmission = null,
    reserveAuthenticatorSession = null,
    releaseAuthenticatorSession = null,
    baileysLoader = loadBaileys,
    versionResolver = resolveWebVersion,
    qrEncoder = QRCode.toDataURL,
    sleepFn = sleep,
    readyTimeoutMs,
    logoutTimeoutMs,
    qrWaitTimeoutMs,
    healthCheckIntervalMs,
    healthCheckTimeoutMs,
    sendTimeoutMs,
    adminOnly = false,
    contactCacheMaxKeys
  }) {
    installSignalSessionLogFilter();
    this.store = store;
    this.sessionDir = path.resolve(sessionDir);
    this.mediaDir = path.resolve(mediaDir);
    this.ai = ai;
    this.authenticator = authenticator;
    this.onAuthenticatorEmission = onAuthenticatorEmission;
    this.reserveAuthenticatorSession = reserveAuthenticatorSession;
    this.releaseAuthenticatorSession = releaseAuthenticatorSession;
    this.adminOnly = Boolean(adminOnly);
    this.dicloakAdminService = null;
    this.baileysLoader = baileysLoader;
    this.versionResolver = versionResolver;
    this.versionCacheFile = `${this.sessionDir}.web-version.json`;
    this.lastVersionDiscoveryError = null;
    this.qrEncoder = qrEncoder;
    this.sleepFn = sleepFn;
    this.readyTimeoutMs =
      readyTimeoutMs === undefined
        ? Math.max(
            10000,
            Number(process.env.WHATSAPP_READY_TIMEOUT_MS) || 45000
          )
        : Math.max(10, Number(readyTimeoutMs) || 10);
    this.logoutTimeoutMs =
      logoutTimeoutMs === undefined
        ? Math.max(
            1000,
            Number(process.env.WHATSAPP_LOGOUT_TIMEOUT_MS) || 4000
          )
        : Math.max(10, Number(logoutTimeoutMs) || 10);
    this.qrWaitTimeoutMs =
      qrWaitTimeoutMs === undefined
        ? Math.max(
            5000,
            Number(process.env.WHATSAPP_QR_WAIT_TIMEOUT_MS) || 20000
          )
        : Math.max(10, Number(qrWaitTimeoutMs) || 10);
    this.baileys = null;
    this.healthCheckIntervalMs = healthCheckIntervalMs === undefined
      ? Math.max(10000, Number(process.env.WHATSAPP_HEALTH_INTERVAL_MS) || 60000)
      : Math.max(10, Number(healthCheckIntervalMs) || 10);
    this.healthCheckTimeoutMs = healthCheckTimeoutMs === undefined
      ? Math.max(1000, Number(process.env.WHATSAPP_HEALTH_TIMEOUT_MS) || 15000)
      : Math.max(10, Number(healthCheckTimeoutMs) || 10);
    this.sendTimeoutMs = sendTimeoutMs === undefined
      ? Math.max(1000, Number(process.env.WHATSAPP_SEND_TIMEOUT_MS) || 60000)
      : Math.max(10, Number(sendTimeoutMs) || 10);
    this.connectionState = "close";
    this.shuttingDown = false;
    this.healthTimer = null;
    this.healthCheck = null;
    this.healthFailures = 0;
    this.socket = null;
    this.authState = null;
    this.engine = null;
    this.queues = new Map();
    this.contactsByIdentity = new Map();
    this.contactCacheKeys = new WeakMap();
    this.contactCacheMaxKeys = Math.max(
      1,
      Number(contactCacheMaxKeys || process.env.WHATSAPP_CONTACT_CACHE_MAX_KEYS) ||
        5000
    );
    this.generation = 0;
    this.initializePromise = null;
    this.restartPromise = null;
    this.resetPromise = null;
    this.resetInProgress = false;
    this.pendingCredsSave = Promise.resolve();
    this.readyWatchdog = null;
    this.qrWatchdog = null;
    this.reconnectTimer = null;
    this.autoRecoveryAttempts = 0;
    this.reconnectAttempts = 0;
    this.connectionCandidates = null;
    this.connectionCandidateIndex = 0;
    this.connectionCompatibilityCycles = 0;
    this.activeConnectionCandidate = null;
    this.status = {
      state: "starting",
      ready: false,
      qrDataUrl: null,
      qrUpdatedAt: null,
      loadingPercent: null,
      loadingMessage: null,
      waState: null,
      phone: null,
      name: null,
      webVersion: `Baileys ${BAILEYS_VERSION} · comprobando WhatsApp Web`,
      protocolVersion: null,
      browserProfile: null,
      transport: "websocket",
      recoveryAttempts: 0,
      reconnectAttempts: 0,
      lastHealthCheckAt: null,
      lastSuccessfulHealthCheckAt: null,
      healthFailures: 0,
      error: null,
      updatedAt: new Date().toISOString()
    };
    fs.mkdirSync(this.sessionDir, { recursive: true });
    fs.mkdirSync(this.mediaDir, { recursive: true });
  }

  getStatus() {
    return structuredClone(this.status);
  }

  #recordAuthenticatorEmission(event) {
    try { this.onAuthenticatorEmission?.(event); }
    catch (_) {
      // A telemetry failure must never resend a code that WhatsApp accepted.
      this.store.addLog("error", "No se pudo registrar la emisión para el observador de seguridad.");
    }
  }

  #observerMember(entry, identity, target) {
    const whatsappPhone = normalizeWhatsAppIdentity({
      whatsappPhone: identity.whatsappPhone || entry.whatsappPhone,
      whatsapp: entry.whatsapp || target
    }).whatsappPhone;
    return { memberId: entry.id, memberName: entry.name || identity.whatsappUsername || whatsappPhone || target,
      whatsappPhone, whatsappUsername: identity.whatsappUsername || entry.whatsappUsername || "",
      maxSessions: entry.maxSessions };
  }

  getAiStatus() {
    return this.ai?.getStatus() || { enabled: false, model: null };
  }

  setDicloakAdminService(service) {
    this.dicloakAdminService = service || null;
  }

  #setStatus(patch) {
    this.status = {
      ...this.status,
      ...patch,
      updatedAt: new Date().toISOString()
    };
  }

  #isCurrent(socket, generation) {
    return this.socket === socket && this.generation === generation;
  }

  #clearReadyWatchdog() {
    if (this.readyWatchdog) clearTimeout(this.readyWatchdog);
    this.readyWatchdog = null;
  }

  #clearQrWatchdog() {
    if (this.qrWatchdog) clearTimeout(this.qrWatchdog);
    this.qrWatchdog = null;
  }

  #clearReconnectTimer() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  #clearHealthMonitor() {
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.healthTimer = null;
  }

  #startHealthMonitor() {
    this.#clearHealthMonitor();
    this.healthTimer = setInterval(() => {
      this.checkConnectionHealth().catch(() => undefined);
    }, this.healthCheckIntervalMs);
    this.healthTimer.unref();
  }

  #recoverUnresponsiveSocket(socket, generation, reason) {
    if (!this.#isCurrent(socket, generation) || this.shuttingDown || this.resetInProgress || this.connectionState !== "open") return;
    this.#clearHealthMonitor();
    this.connectionState = "close";
    this.#setStatus({
      state: "reconnecting", ready: false, waState: "HEALTH_TIMEOUT",
      loadingPercent: null, loadingMessage: "Recuperando la conexión con WhatsApp",
      error: "WhatsApp dejó de responder. Reconectando sin cerrar la sesión…"
    });
    this.store.addLog("whatsapp", `Recuperación automática: ${reason}`, {
      bot: this.adminOnly ? "dicloak" : "principal"
    });
    this.store.save();
    this.#scheduleReconnect(1000);
  }

  async checkConnectionHealth() {
    const socket = this.socket;
    const generation = this.generation;
    if (!socket || this.connectionState !== "open" || this.resetInProgress || this.shuttingDown) return { skipped: true };
    if (this.healthCheck) return this.healthCheck;
    const check = (async () => {
      try {
        if (socket.ws?.isOpen === false) throw new Error("El transporte está cerrado");
        await withTimeout(socket.query({
          tag: "iq",
          attrs: { to: "s.whatsapp.net", type: "get", xmlns: "w:p" },
          content: [{ tag: "ping", attrs: {} }]
        }, this.healthCheckTimeoutMs), this.healthCheckTimeoutMs, "WhatsApp no respondió a la comprobación de conexión");
        if (!this.#isCurrent(socket, generation) || this.connectionState !== "open") return { skipped: true };
        const firstVerification = !this.status.lastSuccessfulHealthCheckAt;
        const checkedAt = new Date().toISOString();
        this.healthFailures = 0;
        this.#setStatus({ lastHealthCheckAt: checkedAt, lastSuccessfulHealthCheckAt: checkedAt, healthFailures: 0 });
        if (firstVerification) {
          this.store.addLog("whatsapp", "Conexión de WhatsApp verificada", {
            bot: this.adminOnly ? "dicloak" : "principal"
          });
          this.store.save();
        }
        return { healthy: true };
      } catch (error) {
        if (!this.#isCurrent(socket, generation) || this.connectionState !== "open" || this.resetInProgress || this.shuttingDown) return { skipped: true };
        this.healthFailures += 1;
        this.#setStatus({ lastHealthCheckAt: new Date().toISOString(), healthFailures: this.healthFailures });
        const retryScheduled = socket.ws?.isOpen === false || this.healthFailures >= 2;
        if (retryScheduled) this.#recoverUnresponsiveSocket(socket, generation, "la comprobación de conexión no obtuvo respuesta");
        return { healthy: false, retryScheduled };
      }
    })();
    this.healthCheck = check;
    try { return await check; }
    finally { if (this.healthCheck === check) this.healthCheck = null; }
  }

  async #resolveConnectionCandidates() {
    if (this.connectionCandidates?.length) {
      return this.connectionCandidates;
    }

    const result = await this.versionResolver(this.baileys);
    if (result.error && result.error !== this.lastVersionDiscoveryError) {
      this.store.addLog("whatsapp", `No se pudo consultar la versión Web en vivo; se usará el respaldo compatible: ${result.error}`);
      this.store.save();
    }
    this.lastVersionDiscoveryError = result.error || null;
    let savedVersion;
    try {
      savedVersion = JSON.parse(fs.readFileSync(this.versionCacheFile, "utf8")).version;
    } catch (_) { /* A missing/invalid version cache never invalidates the session. */ }

    this.connectionCandidates = buildConnectionCandidates({
      Browsers: this.baileys?.Browsers,
      liveVersion: result.version,
      liveSource: result.source,
      savedVersion,
      overrideVersion: process.env.WHATSAPP_WEB_VERSION
    });
    this.connectionCandidateIndex = Math.min(
      this.connectionCandidateIndex,
      Math.max(0, this.connectionCandidates.length - 1)
    );
    return this.connectionCandidates;
  }

  #advanceConnectionCandidate() {
    if (!this.connectionCandidates?.length) return null;
    this.connectionCandidateIndex += 1;
    if (this.connectionCandidateIndex >= this.connectionCandidates.length) {
      this.connectionCandidateIndex = 0;
      this.connectionCompatibilityCycles += 1;
      this.connectionCandidates = null;
      this.activeConnectionCandidate = null;
      return null;
    }
    return this.connectionCandidates[this.connectionCandidateIndex];
  }

  #scheduleQrWatchdog(socket, generation) {
    if (
      !this.#isCurrent(socket, generation) ||
      this.status.ready ||
      hasLinkedCredentials(this.authState)
    ) {
      return;
    }
    if (this.qrWatchdog) return;
    this.qrWatchdog = setTimeout(() => {
      this.qrWatchdog = null;
      if (
        !this.#isCurrent(socket, generation) ||
        this.status.ready ||
        this.status.qrDataUrl ||
        hasLinkedCredentials(this.authState) ||
        this.resetInProgress
      ) {
        return;
      }

      const rejected = this.activeConnectionCandidate;
      const next = this.#advanceConnectionCandidate();
      const rejectedLabel = rejected
        ? `WA ${formatWhatsAppWebVersion(rejected.version)} · ${rejected.browserLabel}`
        : "el perfil actual";
      const nextLabel = next
        ? `WA ${formatWhatsAppWebVersion(next.version)} · ${next.browserLabel}`
        : "una versión Web actualizada";
      this.#setStatus({
        state: "reconnecting",
        ready: false,
        loadingPercent: 30,
        loadingMessage: `El QR tardó demasiado; probando ${nextLabel}`,
        waState: "QR_TIMEOUT",
        error: `WhatsApp no entregó el QR con ${rejectedLabel}. El bot cambiará automáticamente de protocolo.`
      });
      this.store.addLog(
        "whatsapp",
        `WhatsApp no entregó el QR con ${rejectedLabel}; probando ${nextLabel}`
      );
      this.store.save();
      this.#restartInternal("rotación automática para obtener el QR").catch(
        (error) => {
          this.#setStatus({
            state: "reconnecting",
            ready: false,
            error: `No se pudo cambiar el perfil para generar el QR: ${error.message}`
          });
          this.#scheduleReconnect(1500, { compatibilityRetry: true });
        }
      );
    }, this.qrWaitTimeoutMs);
    this.qrWatchdog.unref();
  }

  #scheduleReadyWatchdog(socket, generation) {
    if (!this.#isCurrent(socket, generation) || this.status.ready) return;
    this.#clearReadyWatchdog();
    this.readyWatchdog = setTimeout(() => {
      this.#recoverStalledConnection(socket, generation).catch((error) => {
        if (!this.#isCurrent(socket, generation)) return;
        this.#setStatus({
          state: "stalled",
          ready: false,
          error: `La sesión fue aceptada, pero no terminó de abrir: ${error.message}`
        });
      });
    }, this.readyTimeoutMs);
    this.readyWatchdog.unref();
  }

  async #recoverStalledConnection(socket, generation) {
    if (!this.#isCurrent(socket, generation) || this.status.ready) {
      return { recovered: this.status.ready, skipped: true };
    }

    this.#clearReadyWatchdog();
    this.autoRecoveryAttempts += 1;
    this.#setStatus({
      state: "recovering",
      ready: false,
      recoveryAttempts: this.autoRecoveryAttempts,
      error: `La sesión ya fue aceptada. Reintentando la conexión sin borrar tus credenciales (intento ${this.autoRecoveryAttempts})…`
    });
    this.store.addLog(
      "whatsapp",
      `Recuperación posterior al QR (intento ${this.autoRecoveryAttempts})`
    );
    this.store.save();
    try {
      await this.#restartInternal("recuperación posterior al QR");
      return { recovered: false, restarted: true };
    } catch (error) {
      this.#setStatus({
        state: "reconnecting",
        ready: false,
        error: `WhatsApp no abrió todavía: ${error.message}. Se volverá a intentar automáticamente.`
      });
      this.#scheduleReconnect(
        Number(process.env.WHATSAPP_RECONNECT_DELAY_MS) || 3000
      );
      return { recovered: false, retryScheduled: true };
    }
  }

  async initialize({ force = false } = {}) {
    if (this.shuttingDown) return;
    if (process.env.DISABLE_WHATSAPP === "1") {
      this.#setStatus({ state: "disabled", ready: false });
      return;
    }
    if (this.resetInProgress && !force) return;
    if (this.socket) return;
    if (this.initializePromise) return this.initializePromise;

    this.initializePromise = this.#initializeSocket({
      allowDuringReset: force
    });
    try {
      await this.initializePromise;
    } finally {
      this.initializePromise = null;
    }
  }

  async #initializeSocket({ allowDuringReset = false } = {}) {
    const generation = ++this.generation;
    this.connectionState = "connecting";
    this.#setStatus({
      state: "initializing",
      ready: false,
      qrDataUrl: null,
      loadingPercent: 10,
      loadingMessage: "Abriendo conexión segura con WhatsApp",
      phone: null,
      name: null,
      waState: "CONNECTING",
      error: null
    });

    try {
      this.baileys = await this.baileysLoader();
      const {
        default: makeWASocket,
        useMultiFileAuthState
      } = this.baileys;
      const { state, saveCreds } = await useMultiFileAuthState(this.sessionDir);
      if (
        this.generation !== generation ||
        (this.resetInProgress && !allowDuringReset)
      ) {
        return;
      }
      this.authState = state;
      this.#setStatus({
        loadingPercent: 15,
        loadingMessage: "Comprobando compatibilidad con WhatsApp Web"
      });
      const connectionCandidates =
        await this.#resolveConnectionCandidates();
      if (
        this.generation !== generation ||
        (this.resetInProgress && !allowDuringReset)
      ) {
        return;
      }
      const connectionCandidate =
        connectionCandidates[this.connectionCandidateIndex] ||
        connectionCandidates[0];
      this.activeConnectionCandidate = connectionCandidate;
      const protocolVersion = formatWhatsAppWebVersion(
        connectionCandidate.version
      );
      this.#setStatus({
        webVersion: `Baileys ${BAILEYS_VERSION} · WA ${protocolVersion} · ${connectionCandidate.browserLabel}`,
        protocolVersion,
        browserProfile: connectionCandidate.browserLabel,
        loadingPercent: 20,
        loadingMessage: hasLinkedCredentials(state)
          ? "Validando la sesión con el protocolo actualizado"
          : "Solicitando un código QR nuevo"
      });

      const socket = makeWASocket({
        auth: state,
        version: connectionCandidate.version,
        browser: connectionCandidate.browser,
        logger: createSilentLogger(),
        printQRInTerminal: false,
        markOnlineOnConnect: false,
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => false,
        emitOwnEvents: false,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000,
        keepAliveIntervalMs: 10000,
        qrTimeout: 60000,
        generateHighQualityLinkPreview: false,
        getMessage: async () => undefined
      });

      this.socket = socket;
      this.engine ||= new BotEngine({
        store: this.store,
        ai: this.ai,
        sendText: (chatId, text, options) => this.sendText(chatId, text, options),
        sendMedia: (chatId, filePath, options) =>
          this.sendMedia(chatId, filePath, options),
        beginTyping: (chatId) => this.beginTyping(chatId)
      });

      socket.ev.on("creds.update", (update) => {
        const saveTask = this.pendingCredsSave
          .catch(() => undefined)
          .then(() => {
            if (!this.#isCurrent(socket, generation) || this.resetInProgress) {
              return;
            }
            return saveCreds();
          });
        this.pendingCredsSave = saveTask;
        saveTask
          .then(() => {
            if (!this.#isCurrent(socket, generation)) return;
            if (hasLinkedCredentials(state) && this.connectionState === "connecting") {
              this.#clearQrWatchdog();
              this.#setStatus({
                state: "authenticated",
                ready: false,
                qrDataUrl: null,
                loadingPercent: 80,
                loadingMessage: "QR aceptado; terminando de abrir la sesión",
                waState: "AUTHENTICATED",
                error: null
              });
              this.#scheduleReadyWatchdog(socket, generation);
            }
          })
          .catch((error) => {
            if (!this.#isCurrent(socket, generation)) return;
            this.#setStatus({
              state: "error",
              ready: false,
              error: `No se pudo guardar la sesión: ${error.message}`
            });
          });
      });

      socket.ev.on("connection.update", (update) => {
        this.#handleConnectionUpdate(socket, generation, update).catch((error) => {
          if (!this.#isCurrent(socket, generation)) return;
          this.#setStatus({
            state: "error",
            ready: false,
            error: `Falló la conexión de WhatsApp: ${error.message}`
          });
          this.store.addLog("error", `WhatsApp: ${error.message}`);
          this.store.save();
        });
      });

      socket.ev.on("messages.upsert", (event) => {
        if (!this.#isCurrent(socket, generation)) return;
        this.#handleMessagesUpsert(socket, event);
      });

      socket.ev.on("contacts.upsert", (contacts) => {
        if (!this.#isCurrent(socket, generation)) return;
        this.#rememberContacts(contacts);
      });

      socket.ev.on("contacts.update", (contacts) => {
        if (!this.#isCurrent(socket, generation)) return;
        this.#rememberContacts(contacts);
      });

      socket.ev.on("messaging-history.set", (history) => {
        if (!this.#isCurrent(socket, generation)) return;
        this.#rememberContacts(history?.contacts);
      });

      socket.ev.on("lid-mapping.update", ({ lid, pn } = {}) => {
        if (!this.#isCurrent(socket, generation)) return;
        const existing = this.#findCachedContact(lid, pn);
        this.#rememberContact({ ...existing, id: lid || pn, lid, phoneNumber: pn });
      });

      if (hasLinkedCredentials(state)) {
        this.#clearQrWatchdog();
        this.#setStatus({
          state: "authenticated",
          ready: false,
          loadingPercent: 65,
          loadingMessage: "Restaurando la sesión guardada",
          waState: "AUTHENTICATED"
        });
        this.#scheduleReadyWatchdog(socket, generation);
      } else {
        this.#scheduleQrWatchdog(socket, generation);
      }
    } catch (error) {
      if (this.generation !== generation) return;
      await this.#stopSocket();
      this.#setStatus({
        state: "error",
        ready: false,
        error: String(error?.message || error)
      });
      this.store.addLog(
        "error",
        `No se pudo iniciar WhatsApp: ${String(error?.message || error)}`
      );
      this.store.save();
      this.#scheduleReconnect(3000);
      throw error;
    }
  }

  async #handleConnectionUpdate(socket, generation, update) {
    if (!this.#isCurrent(socket, generation)) return;
    if (update.connection) this.connectionState = update.connection;

    if (update.qr) {
      const qrDataUrl = await this.qrEncoder(update.qr, { width: 420, margin: 2 });
      if (!this.#isCurrent(socket, generation)) return;
      this.autoRecoveryAttempts = 0;
      this.reconnectAttempts = 0;
      this.connectionCompatibilityCycles = 0;
      this.#clearReadyWatchdog();
      this.#clearQrWatchdog();
      this.#setStatus({
        state: "qr",
        ready: false,
        qrDataUrl,
        qrUpdatedAt: new Date().toISOString(),
        loadingPercent: 0,
        loadingMessage: "Escanea el QR desde Dispositivos vinculados",
        waState: "QR",
        recoveryAttempts: 0,
        reconnectAttempts: 0,
        error: null
      });
      this.store.addLog("whatsapp", "Nuevo código QR disponible");
      this.store.save();
    }

    if (update.isNewLogin && !this.status.ready) {
      this.#clearQrWatchdog();
      this.#setStatus({
        state: "authenticated",
        ready: false,
        qrDataUrl: null,
        loadingPercent: 80,
        loadingMessage: "Sesión aceptada; terminando la conexión",
        waState: "AUTHENTICATED",
        error: null
      });
      this.#scheduleReadyWatchdog(socket, generation);
    }

    if (update.connection === "connecting" && !update.qr && !this.status.ready) {
      const registered = hasLinkedCredentials(this.authState);
      this.#setStatus({
        state: registered ? "authenticated" : "initializing",
        ready: false,
        loadingPercent: registered ? 70 : 20,
        loadingMessage: registered
          ? "Validando la sesión vinculada"
          : "Esperando el código QR",
        waState: "CONNECTING",
        error: null
      });
      if (!registered) this.#scheduleQrWatchdog(socket, generation);
    }

    if (update.connection === "open") {
      if (this.activeConnectionCandidate?.version) {
        try {
          const temporary = `${this.versionCacheFile}.tmp`;
          fs.writeFileSync(temporary, JSON.stringify({ version: this.activeConnectionCandidate.version }), { mode: 0o600 });
          fs.renameSync(temporary, this.versionCacheFile);
        } catch (_) { /* Version caching must not interrupt a working socket. */ }
      }
      this.#clearReadyWatchdog();
      this.#clearQrWatchdog();
      this.#clearReconnectTimer();
      this.autoRecoveryAttempts = 0;
      this.reconnectAttempts = 0;
      this.connectionCompatibilityCycles = 0;
      this.healthFailures = 0;
      const normalizedJid = this.baileys.jidNormalizedUser(
        socket.user?.id || ""
      );
      this.#setStatus({
        state: "ready",
        ready: true,
        qrDataUrl: null,
        loadingPercent: 100,
        loadingMessage: "WhatsApp conectado",
        waState: "CONNECTED",
        phone: extractPhone(normalizedJid),
        name: socket.user?.name || null,
        recoveryAttempts: 0,
        reconnectAttempts: 0,
        lastHealthCheckAt: null,
        lastSuccessfulHealthCheckAt: null,
        healthFailures: 0,
        error: null
      });
      this.#startHealthMonitor();
      await withTimeout(socket.sendPresenceUpdate("unavailable"), 5000, "La presencia no respondió").catch(() => undefined);
      if (!this.#isCurrent(socket, generation) || this.connectionState !== "open") return;
      this.store.addLog(
        "whatsapp",
        `WhatsApp conectado${extractPhone(normalizedJid) ? `: ${extractPhone(normalizedJid)}` : ""}`
      );
      this.store.save();
    }

    if (update.connection === "close") {
      await this.#handleConnectionClose(
        socket,
        generation,
        update.lastDisconnect?.error
      );
    }
  }

  async #handleConnectionClose(socket, generation, error) {
    if (!this.#isCurrent(socket, generation)) return;
    this.#clearReadyWatchdog();
    this.#clearQrWatchdog();
    this.#clearHealthMonitor();
    const statusCode = getDisconnectStatusCode(error);
    const { DisconnectReason } = this.baileys;
    const detail = String(error?.message || "Conexión cerrada");

    this.store.addLog("whatsapp", `Conexión cerrada (${statusCode || "sin código"})`, {
      statusCode,
      detail
    });
    this.store.save();

    const fatalCodes = new Set([
      DisconnectReason.loggedOut,
      DisconnectReason.multideviceMismatch,
      DisconnectReason.forbidden
    ]);

    // 500 also covers transient stream failures (e.g. "Stream Errored (ack)").
    // Retry these with the saved session; only explicit revocation is fatal.
    const canTryCompatibilityProfile =
      statusCode === DisconnectReason.badSession &&
      !/stream errored/i.test(detail) &&
      hasLinkedCredentials(this.authState) &&
      this.connectionCandidates?.length > 1;
    if (canTryCompatibilityProfile) {
      const rejectedCandidate = this.activeConnectionCandidate;
      const nextCandidate = this.#advanceConnectionCandidate();
      if (nextCandidate) {
        const rejectedLabel = rejectedCandidate
          ? `WA ${formatWhatsAppWebVersion(rejectedCandidate.version)} · ${rejectedCandidate.browserLabel}`
          : "el perfil actual";
        const nextLabel = `WA ${formatWhatsAppWebVersion(nextCandidate.version)} · ${nextCandidate.browserLabel}`;
        this.#setStatus({
          state: "reconnecting",
          ready: false,
          qrDataUrl: null,
          loadingPercent: 35,
          loadingMessage: `500 detectado; probando ${nextLabel}`,
          waState: "500",
          phone: null,
          name: null,
          error: `WhatsApp rechazó la sesión con ${rejectedLabel}. Probando otro perfil sin borrar tus credenciales ni tus clientes.`
        });
        this.store.addLog(
          "whatsapp",
          `500 de sesión; probando ${nextLabel} sin borrar credenciales`
        );
        this.store.save();
        this.#scheduleReconnect(1000, { compatibilityRetry: true });
        return;
      }
    }

    if (fatalCodes.has(statusCode)) {
      this.#setStatus({
        state: "auth_failure",
        ready: false,
        qrDataUrl: null,
        loadingPercent: null,
        loadingMessage: null,
        waState: String(statusCode || "AUTH_FAILURE"),
        phone: null,
        name: null,
        error:
          "La sesión guardada ya no es válida. Pulsa “Cerrar sesión”, elimina el dispositivo en tu celular y escanea un QR nuevo."
      });
      return;
    }

    if (statusCode === DisconnectReason.connectionReplaced) {
      this.#setStatus({
        state: "disconnected",
        ready: false,
        phone: null,
        waState: "CONNECTION_REPLACED",
        error:
          "WhatsApp reemplazó esta conexión por otra sesión. Cierra la otra sesión o pulsa “Cerrar sesión” para vincular nuevamente."
      });
      return;
    }

    const restartRequired = statusCode === DisconnectReason.restartRequired;
    const rejectedClientProfile = statusCode === 405;
    if (rejectedClientProfile) {
      this.versionResolver.invalidate?.(this.baileys, this.activeConnectionCandidate?.version);
    }
    const rejectedCandidate = rejectedClientProfile
      ? this.activeConnectionCandidate
      : null;
    const nextCandidate = rejectedClientProfile
      ? this.#advanceConnectionCandidate()
      : null;
    const rejectedProtocol = rejectedCandidate
      ? formatWhatsAppWebVersion(rejectedCandidate.version)
      : "desconocido";
    const nextCandidateLabel = nextCandidate
      ? `WA ${formatWhatsAppWebVersion(nextCandidate.version)} · ${nextCandidate.browserLabel}`
      : "una versión Web recién consultada";
    const reconnectPresentation = restartRequired
      ? {
          loadingPercent: 85,
          loadingMessage: "QR aceptado; reiniciando para completar el vínculo",
          error: null
        }
      : rejectedClientProfile
        ? {
            loadingPercent: 35,
            loadingMessage: `405 detectado; probando ${nextCandidateLabel}`,
            error:
              `WhatsApp rechazó el protocolo WA ${rejectedProtocol} (405). El bot está actualizando la conexión sin borrar la sesión ni tus clientes.`
          }
        : {
            loadingPercent: null,
            loadingMessage: "Reconectando con WhatsApp",
            error: "La conexión se interrumpió. Reintentando automáticamente…"
          };
    this.#setStatus({
      state: "reconnecting",
      ready: false,
      qrDataUrl: null,
      waState: String(statusCode || "CLOSED"),
      phone: null,
      ...reconnectPresentation
    });
    const compatibilityDelay = Math.min(
      30000,
      1000 * 2 ** Math.min(this.connectionCompatibilityCycles, 5)
    );
    this.#scheduleReconnect(
      rejectedClientProfile
        ? compatibilityDelay
        : restartRequired
          ? 1000
          : Number(process.env.WHATSAPP_RECONNECT_DELAY_MS) || 3000,
      { compatibilityRetry: rejectedClientProfile }
    );
  }

  #scheduleReconnect(delayMs, { compatibilityRetry = false } = {}) {
    if (this.resetInProgress || this.shuttingDown || this.reconnectTimer) {
      return;
    }
    this.reconnectAttempts += 1;
    const exponentialDelay = Math.min(
      60000,
      1000 * 2 ** Math.min(this.reconnectAttempts - 1, 6)
    );
    const scheduledDelay = compatibilityRetry
      ? Math.max(250, Number(delayMs) || 1000)
      : Math.max(100, Number(delayMs) || 0, exponentialDelay);
    const preservingConnectionGuidance =
      this.status.loadingPercent === 85 ||
      this.status.waState === "405" ||
      this.status.waState === "500";
    this.#setStatus({
      state: "reconnecting",
      ready: false,
      reconnectAttempts: this.reconnectAttempts,
      loadingMessage: preservingConnectionGuidance
        ? this.status.loadingMessage
        : `Reconexión automática ${this.reconnectAttempts}`,
      error: preservingConnectionGuidance
        ? this.status.error
        : `La conexión se interrumpió. Nuevo intento automático en ${Math.ceil(scheduledDelay / 1000)} segundos.`
    });
    const generation = this.generation;
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      await this.restartPromise?.catch(() => undefined);
      if (this.resetInProgress || this.shuttingDown || this.generation !== generation || this.status.ready) return;
      this.#restartInternal("reconexión automática").catch((error) => {
        this.#setStatus({
          state: "reconnecting",
          ready: false,
          error: `No se pudo reconectar: ${error.message}. Se volverá a intentar automáticamente.`
        });
        this.#scheduleReconnect(
          Number(process.env.WHATSAPP_RECONNECT_DELAY_MS) || 3000
        );
      });
    }, scheduledDelay);
    this.reconnectTimer.unref();
  }

  #handleMessagesUpsert(socket, event) {
    if (event?.requestId) {
      this.store.addLog(
        "security",
        "Se descartó una sincronización solicitada para evitar mensajes históricos falsos."
      );
      this.store.save();
      return;
    }
    const eventType = String(event?.type || "");
    if (!new Set(["notify", "append"]).has(eventType) || !Array.isArray(event.messages)) return;

    for (const message of event.messages) {
      const chatId = message?.key?.remoteJid;
      const ownerCommand =
        Boolean(message?.key?.fromMe) &&
        extractMessageBody(message.message).startsWith("/");
      const isGroup = chatId?.endsWith("@g.us");
      const timestamp = Number(message?.messageTimestamp?.low ?? message?.messageTimestamp ?? 0);
      const recentAppend =
        eventType !== "append" ||
        (isGroup && timestamp > 0 && Math.abs(Date.now() / 1000 - timestamp) <= 180);
      if (!chatId || !recentAppend || (message.key.fromMe && (!ownerCommand || isGroup)) || chatId === "status@broadcast" || chatId.endsWith("@broadcast") || chatId.endsWith("@newsletter")) {
        continue;
      }

      if (isGroup) {
        if (!this.dicloakAdminService) continue;
        const groupQueue = this.queues.get(chatId) || Promise.resolve();
        const groupNext = groupQueue
          .catch(() => undefined)
          .then(() => this.#handleDicloakAdminMessage(socket, message, eventType))
          .catch((error) => {
            this.store.addLog("error", `Error en comando administrativo de DICloak: ${error.message}`, { chatId });
            this.store.save();
          })
          .finally(() => { if (this.queues.get(chatId) === groupNext) this.queues.delete(chatId); });
        this.queues.set(chatId, groupNext);
        continue;
      }

      const alternateChatId = message?.key?.remoteJidAlt || "";
      const queueId =
        [chatId, alternateChatId].find((id) =>
          String(id).endsWith("@s.whatsapp.net")
        ) || chatId;
      const previous = this.queues.get(queueId) || Promise.resolve();
      const next = previous
        .catch(() => undefined)
        .then(() => this.#handleMessage(socket, message))
        .catch((error) => {
          this.store.addLog("error", `Error respondiendo a ${chatId}: ${error.message}`, {
            chatId
          });
          this.store.save();
        })
        .finally(() => {
          if (this.queues.get(queueId) === next) this.queues.delete(queueId);
        });
      this.queues.set(queueId, next);
    }
  }

  async #downloadInboundImage(content, type, chatId) {
    if (
      type !== "imageMessage" ||
      typeof this.baileys?.downloadContentFromMessage !== "function"
    ) {
      return null;
    }
    const imageMessage = content?.imageMessage;
    const mimeType = String(imageMessage?.mimetype || "image/jpeg")
      .toLowerCase()
      .split(";")[0];
    if (!new Set(["image/jpeg", "image/png", "image/webp"]).has(mimeType)) {
      return null;
    }
    try {
      const stream = await this.baileys.downloadContentFromMessage(
        imageMessage,
        "image"
      );
      const chunks = [];
      let totalBytes = 0;
      for await (const chunk of stream) {
        const buffer = Buffer.from(chunk);
        totalBytes += buffer.length;
        if (totalBytes > 5 * 1024 * 1024) {
          throw new Error("La imagen supera el límite de 5 MB.");
        }
        chunks.push(buffer);
      }
      if (!totalBytes) return null;
      return {
        mimeType,
        size: totalBytes,
        dataUrl: `data:${mimeType};base64,${Buffer.concat(chunks).toString("base64")}`
      };
    } catch (error) {
      this.store.addLog(
        "payment",
        `No se pudo descargar la imagen recibida: ${error.message}`,
        { chatId }
      );
      this.store.save();
      return null;
    }
  }

  async #handleMessage(socket, message) {
    if (this.adminOnly) return;
    if (message.key.fromMe) {
      await this.#handleOwnerCommand(socket, message);
      return;
    }

    if (await this.#handleClientAuthenticatorCommand(socket, message)) return;
    if (await this.#handleAuthenticatorEmailAssistance(socket, message)) return;

    const chatId = message.key.remoteJid;
    const content = unwrapMessageContent(message.message);
    const type = this.baileys.getContentType(content) || "";
    const hasMedia = new Set([
      "imageMessage",
      "videoMessage",
      "audioMessage",
      "documentMessage",
      "stickerMessage"
    ]).has(type);
    const body = extractMessageBody(message.message);
    if (!body && !hasMedia) return;
    const adReferral = extractAdReferral(message.message);

    const fromName = String(message.pushName || "");
    this.store.addLog("incoming", `Mensaje de ${fromName || chatId}`, {
      chatId,
      preview: body.slice(0, 180),
      ...(adReferral
        ? {
            adTitle: adReferral.title,
            adSourceId: adReferral.sourceId,
            adSourceUrl: adReferral.sourceUrl
          }
        : {})
    });
    this.store.save();

    const customerIdentity = await this.#resolveCustomerIdentity(socket, message);
    const inboundImage = await this.#downloadInboundImage(content, type, chatId);

    const result = await this.engine.handleIncoming({
      chatId,
      alternateChatId: message.key.remoteJidAlt || "",
      customerPhone: customerIdentity.whatsappPhone || "",
      whatsapp: customerIdentity.whatsapp || "",
      whatsappPhone: customerIdentity.whatsappPhone || "",
      whatsappUsername: customerIdentity.whatsappUsername || "",
      whatsappChatId: customerIdentity.whatsappChatId || chatId,
      body,
      hasMedia,
      mediaType: type.replace(/Message$/, ""),
      media: inboundImage,
      fromName,
      messageId: message.key.id || "",
      adReferral
    });

    if (
      Number(result?.messages || 0) > 0 &&
      [
        "welcome-sequence",
        "welcome-resumed",
        "ai-reply",
        "ai-media-reply",
        "payment-registered",
        "payment-review",
        "payment-needs-product"
      ].includes(
        result?.action
      )
    ) {
      await withTimeout(socket.readMessages([message.key]), 5000, "La confirmación de lectura no respondió").catch(() => undefined);
    }
  }

  async #handleDicloakAdminMessage(socket, message, eventType = "notify") {
    const body = extractMessageBody(message.message);
    if (!body) return;
    this.store.addLog("dicloak-admin", "Mensaje de grupo recibido por el Bot Dicloak", {
      chatId: message?.key?.remoteJid || null,
      eventType,
      fromMe: Boolean(message?.key?.fromMe),
      body: body.slice(0, 120)
    });
    this.store.save();
    await this.dicloakAdminService.handle({
      message,
      body,
      socket,
      reply: (text) => this.sendText(message.key.remoteJid, text, { socket })
    });
  }

  #findCachedContact(...values) {
    for (const value of values.flat(Infinity).filter(Boolean)) {
      const candidates = [value];
      if (typeof value === "string") {
        const username = normalizeWhatsAppUsername(value, { allowBare: true });
        if (username) candidates.push({ whatsappUsername: username });
      }
      for (const key of whatsappIdentityKeys(...candidates)) {
        const contact = this.contactsByIdentity.get(key);
        if (contact) return contact;
      }
    }
    return null;
  }

  #rememberContact(contact) {
    if (!contact || typeof contact !== "object") return null;
    const existing = this.#findCachedContact(
      contact.id,
      contact.lid,
      contact.phoneNumber,
      contact.username
    );
    const whatsappUsername =
      normalizeWhatsAppUsername(contact.username, { allowBare: true }) ||
      existing?.whatsappUsername ||
      "";
    const whatsappChatId =
      normalizeWhatsAppChatId(contact.lid) ||
      normalizeWhatsAppChatId(contact.id) ||
      normalizeWhatsAppChatId(contact.phoneNumber) ||
      existing?.whatsappChatId ||
      "";
    const whatsappPhone =
      normalizeWhatsAppDigits(contact.phoneNumber) ||
      normalizeWhatsAppDigits(contact.id) ||
      existing?.whatsappPhone ||
      "";
    const identity = normalizeWhatsAppIdentity({
      whatsapp: whatsappPhone || whatsappUsername || whatsappChatId,
      whatsappPhone,
      whatsappUsername,
      whatsappChatId
    });
    if (!identity.whatsapp) return null;
    // Contact updates can contain a large amount of WhatsApp metadata. Keep only
    // the fields used by identity resolution and enrichment so history syncs do
    // not retain every raw contact object in memory.
    const normalized = {
      id: String(contact.id || existing?.id || ""),
      lid: String(contact.lid || existing?.lid || ""),
      phoneNumber: String(contact.phoneNumber || existing?.phoneNumber || ""),
      username: whatsappUsername ? whatsappUsername.slice(1) : "",
      notify: String(contact.notify || existing?.notify || ""),
      name: String(contact.name || existing?.name || ""),
      verifiedName: String(contact.verifiedName || existing?.verifiedName || ""),
      ...identity
    };
    const previousKeys = existing && this.contactCacheKeys.get(existing);
    if (previousKeys) {
      for (const key of previousKeys) {
        if (this.contactsByIdentity.get(key) === existing) {
          this.contactsByIdentity.delete(key);
        }
      }
      previousKeys.clear();
    }
    const cacheKeys = whatsappIdentityKeys(normalized);
    for (const key of cacheKeys) {
      if (!this.contactsByIdentity.has(key)) {
        while (this.contactsByIdentity.size >= this.contactCacheMaxKeys) {
          const oldest = this.contactsByIdentity.keys().next().value;
          if (oldest === undefined) break;
          this.contactsByIdentity.delete(oldest);
        }
      }
      this.contactsByIdentity.set(key, normalized);
    }
    this.contactCacheKeys.set(normalized, cacheKeys);
    this.store.enrichClientsWithWhatsAppIdentity?.(normalized);
    this.store.enrichAuthenticatorAccessWithWhatsAppIdentity?.(normalized);
    return normalized;
  }

  #rememberContacts(contacts) {
    if (!Array.isArray(contacts)) return;
    for (const contact of contacts) this.#rememberContact(contact);
  }

  async #resolveCustomerIdentity(socket, message) {
    const candidates = [
      message?.key?.remoteJid,
      message?.key?.remoteJidAlt
    ].filter(Boolean);
    const primaryChatId = normalizeWhatsAppChatId(message?.key?.remoteJid);
    const phoneJid = candidates.find((jid) =>
      /@(s\.whatsapp\.net|c\.us)$/i.test(String(jid))
    );
    let whatsappPhone = extractPhone(phoneJid) || "";
    const lid = candidates.find((jid) =>
      /@(lid|hosted\.lid)$/i.test(String(jid))
    );
    if (!whatsappPhone && lid) {
      try {
        const mapped = await socket.signalRepository?.lidMapping?.getPNForLID?.(lid);
        whatsappPhone = extractPhone(mapped) || "";
      } catch {
        // Los usuarios con teléfono oculto pueden no tener un mapeo PN disponible.
      }
    }

    const messageUsername =
      normalizeWhatsAppUsername(
        message?.key?.remoteJidUsername || message?.key?.participantUsername,
        { allowBare: true }
      ) || "";
    const cached = this.#findCachedContact(
      ...candidates,
      messageUsername
    );
    const whatsappUsername =
      messageUsername || cached?.whatsappUsername || "";
    const whatsappChatId =
      primaryChatId || cached?.whatsappChatId || normalizeWhatsAppChatId(lid);
    return this.#rememberContact({
      ...cached,
      id: whatsappChatId || phoneJid,
      lid: lid || cached?.lid,
      phoneNumber: whatsappPhone
        ? `${whatsappPhone}@s.whatsapp.net`
        : cached?.phoneNumber,
      username: whatsappUsername ? whatsappUsername.slice(1) : cached?.username,
      notify: String(message?.pushName || cached?.notify || "")
    }) || normalizeWhatsAppIdentity({
      whatsapp: whatsappPhone || whatsappUsername || whatsappChatId,
      whatsappPhone,
      whatsappUsername,
      whatsappChatId
    });
  }

  async #handleClientAuthenticatorCommand(socket, message) {
    const body = extractMessageBody(message.message).trim();
    if (!/^\/[a-z0-9][a-z0-9_-]{1,31}$/i.test(body)) return false;

    const account = this.authenticator?.findAccountByCommand(body);
    if (!account) return false;

    const chatId = message.key.remoteJid;
    const target = normalizeWhatsAppId(chatId);
    const identity = await this.#resolveCustomerIdentity(socket, message);
    const fallbackPhone = extractPhone(chatId);
    const customerLabel =
      identity.whatsappUsername || identity.whatsappPhone || fallbackPhone || target;
    const check = this.store.checkAuthenticatorAccess?.(
      account.id,
      identity,
      chatId,
      message.key.remoteJidAlt || "",
      fallbackPhone
    ) || {
      allowed: false,
      reason: "sin-autorizacion",
      entry: null
    };

    if (!check.allowed) {
      const reasons = {
        "sin-autorizacion": null,
        inactivo: "Tu acceso a este código 2FA está desactivado. Escríbenos para reactivarlo.",
        vencido: "Tu acceso a este código 2FA venció. Renueva para seguir solicitándolo.",
        "limite-diario": "Ya alcanzaste tu límite de códigos 2FA por hoy. Vuelve a intentarlo mañana."
      };
      const reply = reasons[check.reason];
      this.store.addLog(
        "authenticator",
        `Solicitud 2FA rechazada (${check.reason}) para ${customerLabel} con ${account.command}`,
        { command: account.command, authenticatorId: account.id, chatId: target }
      );
      this.store.save();
      if (reply) {
        await this.sendText(target, reply).catch(() => undefined);
        return true;
      }
      return false;
    }

    const commandMessageId = String(message.key.id || "");
    if (
      commandMessageId &&
      this.store.isCommandMessageProcessed?.(commandMessageId)
    ) {
      return true;
    }

    let observerGrantId = null;
    let observerSendAttempted = false;
    try {
      const member = this.#observerMember(check.entry, identity, target);
      const decision = this.reserveAuthenticatorSession?.({ command: account.command, ...member, requestId: commandMessageId }) || { allowed: true };
      if (!decision.allowed) {
        if (decision.message) await this.sendText(target, decision.message);
        return true;
      }
      observerGrantId = decision.grantId;
      let fresh = await this.authenticator.getFreshCodeByCommand(
        account.command,
        AUTHENTICATOR_SEND_WINDOW
      );
      if (!fresh) return true;

      const stopTyping = await this.beginTyping(target);
      await this.sleepFn(350);
      await stopTyping();

      fresh = await this.authenticator.getFreshCodeByCommand(
        account.command,
        AUTHENTICATOR_SEND_WINDOW
      );
      if (!fresh) return true;

      const observerSentAt = new Date().toISOString();
      observerSendAttempted = true;
      await this.#sendMessage(socket, target, {
        text: formatAuthenticatorCodeMessage(fresh)
      });
      this.#recordAuthenticatorEmission({ command: fresh.command, sentAt: observerSentAt, expiresAt: fresh.expiresAt, grantId: observerGrantId,
        ...member });
      if (commandMessageId) {
        this.store.markCommandMessageProcessed?.(commandMessageId);
      }
      this.store.registerAuthenticatorAccessUsage?.(check.entry.id, {
        accountName: fresh.name,
        service: fresh.service,
        command: fresh.command
      });
      this.store.addLog(
        "authenticator",
        `Código 2FA entregado al cliente ${check.entry.name || customerLabel} con ${fresh.command} · ${fresh.service}`,
        {
          command: fresh.command,
          authenticatorId: fresh.id,
          accessId: check.entry.id,
          chatId: target,
          secondsRemaining: fresh.secondsRemaining
        }
      );
      this.store.save();
    } catch (error) {
      this.store.addLog(
        "authenticator",
        `No se envió ${account.command} al cliente ${customerLabel}: ${error.message}`,
        { command: account.command, authenticatorId: account.id, chatId: target }
      );
      this.store.save();
    } finally {
      if (observerGrantId && !observerSendAttempted) this.releaseAuthenticatorSession?.(observerGrantId);
    }
    return true;
  }

  async #handleAuthenticatorEmailAssistance(socket, message) {
    const body = extractMessageBody(message.message).trim();
    if (!body) return false;
    const chatId = message.key.remoteJid;
    const target = normalizeWhatsAppId(chatId);
    const conversation = this.store.getConversation?.(chatId) || {};
    const requestTime = new Date(
      conversation.authenticatorEmailRequestedAt || 0
    ).getTime();
    const pendingEmail =
      Number.isFinite(requestTime) &&
      requestTime > 0 &&
      Date.now() - requestTime <= AUTHENTICATOR_EMAIL_REQUEST_TTL_MS;
    const email = extractValidEmail(body);

    if (email) {
      const accounts = this.authenticator?.findAccountsByEmail?.(email) || [];
      if (!accounts.length) {
        if (!pendingEmail) return false;
        await this.sendText(
          target,
          "No encontramos una cuenta 2FA asociada a ese correo. Verifica que esté escrito correctamente y vuelve a enviarlo."
        );
        this.store.addLog(
          "authenticator",
          "Consulta urgente 2FA sin una cuenta coincidente",
          { chatId: target }
        );
        this.store.save();
        return true;
      }

      const identity = await this.#resolveCustomerIdentity(socket, message);
      let checks;
      if (
        pendingEmail &&
        typeof this.store.authorizeAuthenticatorAccess === "function"
      ) {
        const registeredClient = this.store.findClientByWhatsApp?.(identity);
        const name =
          registeredClient?.name ||
          identity.whatsappUsername ||
          identity.whatsappPhone ||
          "Cliente";
        checks = accounts.map((account) => {
          try {
            const authorization = this.store.authorizeAuthenticatorAccess(
              account.id,
              identity,
              { name, urgentAllowance: 1 }
            );
            return {
              account,
              check: {
                allowed: true,
                reason: "urgencia-correo",
                entry: authorization.entry
              }
            };
          } catch (error) {
            this.store.addLog(
              "authenticator",
              `No se pudo crear la autorización urgente para ${account.command}: ${error.message}`,
              { chatId: target, authenticatorId: account.id }
            );
            return {
              account,
              check: {
                allowed: false,
                reason: "sin-autorizacion",
                entry: null
              }
            };
          }
        });
      } else {
        checks = accounts.map((account) => ({
          account,
          check: this.store.checkAuthenticatorAccess?.(
            account.id,
            identity,
            chatId,
            message.key.remoteJidAlt || ""
          ) || {
            allowed: false,
            reason: "sin-autorizacion",
            entry: null
          }
        }));
      }
      const allowed = checks.filter((item) => item.check.allowed);
      if (!allowed.length) {
        const reason =
          checks.find((item) => item.check.reason !== "sin-autorizacion")
            ?.check.reason || "sin-autorizacion";
        const replies = {
          "sin-autorizacion":
            "Encontramos la cuenta, pero este WhatsApp todavía no está autorizado para solicitar su código 2FA. Escríbenos para autorizarlo.",
          inactivo:
            "Encontramos la cuenta, pero tu acceso al código 2FA está desactivado. Escríbenos para reactivarlo.",
          vencido:
            "Encontramos la cuenta, pero tu autorización para solicitar el código 2FA ya venció.",
          "limite-diario":
            "Encontramos la cuenta, pero ya alcanzaste tu límite de códigos 2FA por hoy."
        };
        await this.sendText(target, replies[reason] || replies["sin-autorizacion"]);
        this.store.addLog(
          "authenticator",
          `Consulta urgente 2FA rechazada (${reason})`,
          { chatId: target, authenticatorIds: accounts.map((item) => item.id) }
        );
        this.store.save();
        return true;
      }

      const commands = [...new Set(allowed.map((item) => item.account.command))];
      const reply = commands.length === 1
        ? [
            "✅ *¡Cuenta registrada!*",
            "",
            "Para proceder a enviarte el código, escribe el siguiente comando:",
            "",
            `👉 ${commands[0]}`,
            "",
            "En cuanto lo envíes, generaré tu código de inmediato, para que accedas a la cuenta. 🔐⚡"
          ].join("\n")
        : [
            "✅ *¡Cuentas registradas!*",
            "",
            "Encontré más de una cuenta asociada. Escribe el comando de la cuenta cuyo código necesitas:",
            "",
            ...commands.map((command) => `👉 ${command}`),
            "",
            "En cuanto lo envíes, generaré tu código de inmediato, para que accedas a la cuenta. 🔐⚡"
          ].join("\n");
      await this.sendText(target, reply);
      this.store.updateConversation?.(chatId, {
        authenticatorEmailRequestedAt: null,
        authenticatorEmailMatchedAt: new Date().toISOString()
      });
      this.store.addLog(
        "authenticator",
        `Correo 2FA reconocido; se indicó ${commands.join(", ")}`,
        {
          chatId: target,
          authenticatorIds: allowed.map((item) => item.account.id)
        }
      );
      this.store.save();
      return true;
    }

    if (isUrgentAuthenticatorRequest(body)) {
      await this.sendText(target, AUTHENTICATOR_URGENT_PROMPT);
      this.store.updateConversation?.(chatId, {
        authenticatorEmailRequestedAt: new Date().toISOString()
      });
      this.store.addLog(
        "authenticator",
        "Se solicitó el correo para atender una urgencia 2FA",
        { chatId: target }
      );
      this.store.save();
      return true;
    }

    const looksLikeEmail =
      pendingEmail &&
      !body.startsWith("/") &&
      body.length <= 254 &&
      (body.includes("@") || (!body.includes(" ") && body.includes(".")));
    if (looksLikeEmail) {
      await this.sendText(
        target,
        "Ese correo no parece válido. Envíalo completo, por ejemplo nombre@dominio.com."
      );
      return true;
    }
    return false;
  }

  async #handleOwnerCommand(socket, message) {
    const body = extractMessageBody(message.message);
    const authorizedCommand = parseAuthenticatorAuthorizationCommand(body);
    if (authorizedCommand) {
      await this.#handleOwnerAuthenticatorAuthorization(
        socket,
        message,
        authorizedCommand
      );
      return;
    }
    const quickReply = this.store.findQuickReplyByCommand?.(body);
    if (quickReply) {
      await this.#handleOwnerQuickReply(message, quickReply);
      return;
    }
    const authenticatorAccount =
      /^\/[a-z0-9][a-z0-9_-]{1,31}$/i.test(body)
        ? this.authenticator?.findAccountByCommand(body)
        : null;
    if (authenticatorAccount) {
      await this.#handleOwnerAuthenticatorCommand(
        socket,
        message,
        authenticatorAccount
      );
      return;
    }

    const parsed = parseRegistrationCommand(body, this.store.snapshot());
    if (!parsed.isCommand) return;

    if (!parsed.ok) {
      this.store.addLog(
        "command",
        `Comando no aplicado: ${parsed.error}`,
        { commandText: body.slice(0, 120) }
      );
      this.store.save();
      return;
    }

    const identity = await this.#resolveCustomerIdentity(socket, message);
    if (!identity.whatsapp) {
      this.store.addLog(
        "command",
        `No se pudo aplicar ${parsed.command}: WhatsApp no entregó una identidad válida del cliente.`,
        { chatId: message.key.remoteJid }
      );
      this.store.save();
      return;
    }

    const result = this.store.registerClientFromCommand({
      whatsapp: identity.whatsapp,
      whatsappPhone: identity.whatsappPhone,
      whatsappUsername: identity.whatsappUsername,
      whatsappChatId: identity.whatsappChatId,
      item: parsed.item,
      days: parsed.days,
      command: parsed.command,
      commandMessageId: message.key.id || ""
    });
    if (result.duplicate) {
      this.store.addLog(
        "command",
        `Comando duplicado ignorado: ${parsed.command}`,
        { commandMessageId: message.key.id || "" }
      );
      this.store.save();
    }
  }

  async #handleOwnerAuthenticatorAuthorization(
    socket,
    message,
    accountCommand
  ) {
    const commandMessageId = String(message.key.id || "");
    if (
      commandMessageId &&
      this.store.isCommandMessageProcessed?.(commandMessageId)
    ) {
      return;
    }
    const account = this.authenticator?.findAccountByCommand(accountCommand);
    if (!account) {
      this.store.addLog(
        "authenticator",
        `No se autorizó ${accountCommand}: la cuenta 2FA no existe`,
        { command: accountCommand, chatId: message.key.remoteJid }
      );
      this.store.save();
      return;
    }

    try {
      const identity = await this.#resolveCustomerIdentity(socket, message);
      if (!identity?.whatsapp) {
        throw new Error("WhatsApp no entregó una identidad válida del cliente.");
      }
      const registeredClient = this.store.findClientByWhatsApp?.(identity);
      const name =
        registeredClient?.name ||
        identity.whatsappUsername ||
        identity.whatsappPhone ||
        "Cliente";
      const result = this.store.authorizeAuthenticatorAccess(
        account.id,
        identity,
        { name }
      );
      if (commandMessageId) {
        this.store.markCommandMessageProcessed?.(commandMessageId);
      }
      this.store.addLog(
        "authenticator",
        `${result.created ? "Cliente autorizado" : "Autorización 2FA renovada"}: ${result.entry.name || result.entry.whatsapp} → ${account.command}`,
        {
          command: account.command,
          authenticatorId: account.id,
          accessId: result.entry.id,
          chatId: message.key.remoteJid,
          authorizationSource: "owner-command"
        }
      );
      this.store.save();
    } catch (error) {
      this.store.addLog(
        "authenticator",
        `No se autorizó ${account.command}: ${error.message}`,
        {
          command: account.command,
          authenticatorId: account.id,
          chatId: message.key.remoteJid
        }
      );
      this.store.save();
    }
  }

  async #handleOwnerQuickReply(message, reply) {
    const commandMessageId = String(message.key.id || "");
    const target = normalizeWhatsAppId(message.key.remoteJid);

    if (!reply.enabled || !reply.images?.length || !reply.texts?.length) {
      this.store.addLog(
        "quick-reply",
        `Respuesta rápida no enviada porque está incompleta o inactiva: ${reply.command}`,
        { quickReplyId: reply.id, command: reply.command, chatId: target }
      );
      this.store.save();
      return;
    }
    if (
      commandMessageId &&
      this.store.isCommandMessageProcessed?.(commandMessageId)
    ) {
      return;
    }

    if (commandMessageId) {
      this.store.markCommandMessageProcessed?.(commandMessageId);
    }
    try {
      const lastImageIndex = reply.images.length - 1;
      for (let index = 0; index < reply.images.length; index += 1) {
        const image = reply.images[index];
        await this.sendMedia(target, image.path, {
          caption: index === lastImageIndex ? reply.texts[0] : undefined
        });
      }
      for (const text of reply.texts.slice(1)) {
        await this.sendText(target, text);
      }
      this.store.addLog(
        "quick-reply",
        `Respuesta rápida enviada: ${reply.name} (${reply.command})`,
        {
          quickReplyId: reply.id,
          command: reply.command,
          chatId: target,
          images: reply.images.length,
          texts: reply.texts.length
        }
      );
      this.store.save();
    } catch (error) {
      this.store.addLog(
        "quick-reply",
        `No se completó ${reply.command}: ${error.message}`,
        {
          quickReplyId: reply.id,
          command: reply.command,
          chatId: target
        }
      );
      this.store.save();
    }
  }

  async #handleOwnerAuthenticatorCommand(socket, message, account) {
    const commandMessageId = String(message.key.id || "");
    const target = normalizeWhatsAppId(message.key.remoteJid);

    if (
      commandMessageId &&
      this.store.isCommandMessageProcessed?.(commandMessageId)
    ) {
      this.store.addLog(
        "authenticator",
        `Comando 2FA duplicado ignorado: ${account.command}`,
        {
          command: account.command,
          authenticatorId: account.id,
          chatId: target,
          commandMessageId
        }
      );
      this.store.save();
      return;
    }

    let observerGrantId = null;
    let observerSendAttempted = false;
    try {
      const identity = await this.#resolveCustomerIdentity(socket, message);
      if (!identity?.whatsapp) throw new Error("WhatsApp no entregó una identidad válida del cliente.");
      let entry = this.store.findAuthenticatorAccess(account.id, identity, target, message.key.remoteJidAlt || "");
      if (!entry) {
        const registeredClient = this.store.findClientByWhatsApp?.(identity);
        entry = this.store.createAuthenticatorAccess(account.id, {
          ...identity,
          name: registeredClient?.name || identity.whatsappUsername || identity.whatsappPhone || "Cliente"
        });
      }
      // Sending through the owner's command authorizes this recipient, but does
      // not reset an existing member's expiry, linked purchase or device limit.
      const member = this.#observerMember(entry, identity, target);
      const decision = this.reserveAuthenticatorSession?.({ command: account.command, ...member, requestId: commandMessageId }) || { allowed: true };
      if (!decision.allowed) {
        this.store.addLog("authenticator", `Envío 2FA detenido por el límite del miembro con ${account.command}`,
          { command: account.command, authenticatorId: account.id, accessId: entry.id, chatId: target });
        this.store.save();
        if (decision.message) await this.sendText(target, decision.message);
        return;
      }
      observerGrantId = decision.grantId;
      let fresh = await this.authenticator.getFreshCodeByCommand(
        account.command,
        AUTHENTICATOR_SEND_WINDOW
      );
      if (!fresh) return;

      const stopTyping = await this.beginTyping(target);
      await this.sleepFn(350);
      await stopTyping();

      fresh = await this.authenticator.getFreshCodeByCommand(
        account.command,
        AUTHENTICATOR_SEND_WINDOW
      );
      if (!fresh) return;

      const observerSentAt = new Date().toISOString();
      observerSendAttempted = true;
      await this.#sendMessage(socket, target, {
        text: formatAuthenticatorCodeMessage(fresh)
      });
      this.#recordAuthenticatorEmission({ command: fresh.command, sentAt: observerSentAt, expiresAt: fresh.expiresAt,
        grantId: observerGrantId, ...member });
      if (commandMessageId) {
        this.store.markCommandMessageProcessed?.(commandMessageId);
      }
      this.store.registerAuthenticatorAccessUsage?.(entry.id, {
        accountName: fresh.name, service: fresh.service, command: fresh.command
      });
      this.store.addLog(
        "authenticator",
        `Código 2FA enviado con ${fresh.command} · ${fresh.service} · ${fresh.secondsRemaining} s de vigencia`,
        {
          command: fresh.command,
          authenticatorId: fresh.id,
          accessId: entry.id,
          chatId: target,
          secondsRemaining: fresh.secondsRemaining,
          waitedMilliseconds: fresh.waitedMilliseconds
        }
      );
      this.store.save();
    } catch (error) {
      this.store.addLog(
        "authenticator",
        `No se envió ${account.command}: ${error.message}`,
        {
          command: account.command,
          authenticatorId: account.id,
          chatId: target,
          errorCode: error.code || null
        }
      );
      this.store.save();
    } finally {
      if (observerGrantId && !observerSendAttempted) this.releaseAuthenticatorSession?.(observerGrantId);
    }
  }

  async #resolveUsernameTarget(value) {
    const username = normalizeWhatsAppUsername(value, { allowBare: true });
    if (!username) throw new Error("Nombre de usuario de WhatsApp no válido.");
    const cached = this.#findCachedContact(username);
    const cachedTarget =
      normalizeWhatsAppChatId(cached?.whatsappChatId) ||
      (cached?.whatsappPhone
        ? normalizeWhatsAppId(cached.whatsappPhone)
        : "");
    if (cachedTarget) return cachedTarget;
    if (!this.status.ready || !this.socket) {
      throw new Error("WhatsApp debe estar conectado para buscar ese @usuario.");
    }
    const { USyncQuery, USyncUser } = this.baileys || {};
    if (!USyncQuery || !USyncUser || !this.socket.executeUSyncQuery) {
      throw new Error("La sesión actual no permite buscar nombres de usuario.");
    }

    const query = new USyncQuery()
      .withContext("interactive")
      .withContactProtocol()
      .withLIDProtocol()
      .withUsernameProtocol()
      .withUser(new USyncUser().withUsername(username.slice(1)));
    const result = await withTimeout(
      this.socket.executeUSyncQuery(query),
      10000,
      `WhatsApp tardó demasiado en buscar ${username}.`
    );
    for (const item of result?.list || []) {
      const target =
        normalizeWhatsAppChatId(item?.lid) ||
        normalizeWhatsAppChatId(item?.id);
      if (!target) continue;
      this.#rememberContact({
        id: target,
        lid: target.endsWith("@lid") || target.endsWith("@hosted.lid")
          ? target
          : undefined,
        phoneNumber: /@s\.whatsapp\.net$/.test(target) ? target : undefined,
        username: String(item?.username || username.slice(1))
      });
      return target;
    }
    throw new Error(
      `No se encontró ${username}. Pide al cliente que escriba primero al bot y vuelve a intentarlo.`
    );
  }

  async refreshWhatsAppIdentity(value) {
    const identity = normalizeWhatsAppIdentity(value);
    if (!identity.whatsapp) {
      throw new Error("El cliente no tiene una identidad de WhatsApp válida.");
    }

    const cached = this.#findCachedContact(value, identity);
    if (cached?.whatsappUsername) {
      const remembered = this.#rememberContact({
        ...cached,
        phoneNumber:
          cached.phoneNumber ||
          (identity.whatsappPhone
            ? `${identity.whatsappPhone}@s.whatsapp.net`
            : undefined),
        username: cached.whatsappUsername.slice(1)
      });
      return {
        identity: normalizeWhatsAppIdentity({ ...identity, ...remembered }),
        foundUsername: true,
        source: "cache"
      };
    }

    if (identity.whatsappUsername) {
      return {
        identity,
        foundUsername: true,
        source: "stored"
      };
    }

    if (!this.status.ready || !this.socket) {
      const error = new Error(
        "Conecta WhatsApp para buscar el @usuario de este cliente."
      );
      error.code = "WHATSAPP_NOT_READY";
      throw error;
    }

    const { USyncQuery, USyncUser } = this.baileys || {};
    if (!USyncQuery || !USyncUser || !this.socket.executeUSyncQuery) {
      const error = new Error(
        "La sesión actual de WhatsApp no permite consultar nombres de usuario."
      );
      error.code = "WHATSAPP_USERNAME_UNAVAILABLE";
      throw error;
    }

    const query = new USyncQuery()
      .withContext("interactive")
      .withContactProtocol()
      .withLIDProtocol()
      .withUsernameProtocol();
    if (identity.whatsappPhone) {
      query.withUser(new USyncUser().withPhone(`+${identity.whatsappPhone}`));
    } else if (identity.whatsappChatId) {
      const user = new USyncUser().withId(identity.whatsappChatId);
      if (/@(?:hosted\.)?lid$/i.test(identity.whatsappChatId)) {
        user.withLid(identity.whatsappChatId);
      }
      query.withUser(user);
    } else {
      return { identity, foundUsername: false, source: "unavailable" };
    }

    const result = await withTimeout(
      this.socket.executeUSyncQuery(query),
      10000,
      "WhatsApp tardó demasiado en buscar el @usuario del cliente."
    );
    for (const item of result?.list || []) {
      const whatsappUsername = normalizeWhatsAppUsername(item?.username, {
        allowBare: true
      });
      if (!whatsappUsername) continue;
      const itemChatId = normalizeWhatsAppChatId(item?.id);
      const itemLid = normalizeWhatsAppChatId(item?.lid);
      const remembered = this.#rememberContact({
        id: itemChatId || identity.whatsappChatId,
        lid:
          itemLid ||
          (/@(?:hosted\.)?lid$/i.test(identity.whatsappChatId)
            ? identity.whatsappChatId
            : undefined),
        phoneNumber:
          /@(s\.whatsapp\.net|c\.us)$/i.test(itemChatId)
            ? itemChatId
            : identity.whatsappPhone
              ? `${identity.whatsappPhone}@s.whatsapp.net`
              : undefined,
        username: whatsappUsername.slice(1)
      });
      return {
        identity: normalizeWhatsAppIdentity({ ...identity, ...remembered }),
        foundUsername: true,
        source: "whatsapp"
      };
    }

    return { identity, foundUsername: false, source: "whatsapp" };
  }

  async #resolveOutgoingTarget(value) {
    const raw = String(value || "").trim().toLowerCase();
    if (/^[^@]+@g\.us$/.test(raw)) return raw;
    const direct = normalizeWhatsAppChatId(value);
    if (direct) return direct;
    const phone = normalizeWhatsAppDigits(value);
    if (phone.length >= 10) return normalizeWhatsAppId(phone);
    const username = normalizeWhatsAppUsername(value, { allowBare: false });
    if (username) return this.#resolveUsernameTarget(username);
    return normalizeWhatsAppId(value);
  }

  async resolveIdentity(value) {
    const identity = normalizeWhatsAppIdentity(value);
    if (!identity.whatsappUsername || identity.whatsappChatId) return identity;
    try {
      const target = await this.#resolveUsernameTarget(identity.whatsappUsername);
      const contact = this.#findCachedContact(target, identity.whatsappUsername);
      return normalizeWhatsAppIdentity({
        ...identity,
        ...(contact || {}),
        whatsapp: identity.whatsapp,
        whatsappUsername: identity.whatsappUsername,
        whatsappChatId: target
      });
    } catch {
      return identity;
    }
  }

  async beginTyping(chatId, { recording = false } = {}) {
    if (!this.status.ready || !this.socket) return async () => undefined;
    const socket = this.socket;
    try {
      const target = await this.#resolveOutgoingTarget(chatId);
      await withTimeout(socket.presenceSubscribe(target), 5000, "La presencia no respondió").catch(() => undefined);
      await withTimeout(socket.sendPresenceUpdate(recording ? "recording" : "composing", target), 5000, "El indicador de escritura no respondió");
      return async () => {
        if (this.socket !== socket) return;
        await withTimeout(socket.sendPresenceUpdate("paused", target), 5000, "El indicador de escritura no respondió").catch(() => undefined);
      };
    } catch {
      return async () => undefined;
    }
  }

  async #sendMessage(socket, target, content) {
    const generation = this.generation;
    if (!this.#isCurrent(socket, generation) || this.shuttingDown) {
      throw new Error("La conexión cambió antes de enviar el mensaje.");
    }
    try {
      return await withTimeout(socket.sendMessage(target, content), this.sendTimeoutMs, "WhatsApp no confirmó el envío a tiempo");
    } catch (error) {
      if (error.code === "OPERATION_TIMEOUT" || socket.ws?.isOpen === false) {
        this.#recoverUnresponsiveSocket(socket, generation, "un envío quedó sin respuesta");
      }
      // Do not resend here: WhatsApp might have delivered the first attempt.
      throw error;
    }
  }

  async sendText(
    chatId,
    text,
    { typingAlreadyStarted = false, sensitive = false, socket: socketOverride = null } = {}
  ) {
    const override = socketOverride && this.socket === socketOverride ? socketOverride : null;
    const socket = override || this.socket;
    if ((!this.status.ready && !override) || !socket) {
      throw new Error("WhatsApp todavía no está conectado.");
    }
    const target = await this.#resolveOutgoingTarget(chatId);
    const stopTyping = typingAlreadyStarted
      ? async () => undefined
      : await this.beginTyping(target);
    await this.sleepFn(calculateHumanDelay(text));
    await stopTyping();
    const result = await this.#sendMessage(socket, target, { text: String(text) });
    this.store.addLog("outgoing", `Mensaje enviado a ${target}`, {
      chatId: target,
      preview: sensitive ? "[contenido privado oculto]" : String(text).slice(0, 180)
    });
    this.store.save();
    return result;
  }

  async sendMedia(chatId, filePath, options = {}) {
    if (!this.status.ready || !this.socket) {
      throw new Error("WhatsApp todavía no está conectado.");
    }
    const resolved = path.resolve(filePath);
    const relative = path.relative(this.mediaDir, resolved);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error("El archivo no pertenece a este usuario.");
    }
    if (!fs.existsSync(resolved)) throw new Error("El archivo solicitado no existe.");

    const socket = this.socket;
    const target = await this.#resolveOutgoingTarget(chatId);
    const extension = path.extname(resolved).toLowerCase();
    const mimeType = mimeTypeForExtension(extension);
    const buffer = await fs.promises.readFile(resolved);
    const stopState = await this.beginTyping(target, {
      recording: Boolean(options.asVoice)
    });
    await this.sleepFn(options.asVoice ? 1800 : 1000);
    await stopState();

    let content;
    if (options.asVoice || mimeType.startsWith("audio/")) {
      content = {
        audio: buffer,
        mimetype: mimeType,
        ptt: Boolean(options.asVoice)
      };
    } else if (mimeType.startsWith("image/")) {
      content = { image: buffer, caption: options.caption || undefined };
    } else if (mimeType.startsWith("video/")) {
      content = { video: buffer, caption: options.caption || undefined };
    } else {
      content = {
        document: buffer,
        mimetype: mimeType,
        fileName: path.basename(resolved),
        caption: options.caption || undefined
      };
    }

    const result = await this.#sendMessage(socket, target, content);
    this.store.addLog("outgoing", `Archivo enviado a ${target}`, {
      chatId: target,
      fileName: path.basename(resolved)
    });
    this.store.save();
    return result;
  }

  async #stopSocket({ logout = false } = {}) {
    this.#clearReadyWatchdog();
    this.#clearQrWatchdog();
    this.#clearReconnectTimer();
    this.#clearHealthMonitor();
    this.healthCheck = null;
    this.connectionState = "close";
    const socket = this.socket;
    this.socket = null;
    this.authState = null;
    // The persistent client/finance data lives in the store. Clear only this
    // in-memory lookup cache when replacing a socket so old history cannot grow
    // across reconnects or keep stale contact metadata alive.
    this.contactsByIdentity.clear();
    this.contactCacheKeys = new WeakMap();
    this.generation += 1;
    if (!socket) {
      return { hadSocket: false, remoteLogoutCompleted: false };
    }

    let remoteLogoutCompleted = false;
    try {
      socket.ev?.removeAllListeners?.();
      if (logout) {
        await withTimeout(
          socket.logout("Sesión cerrada desde JadrixServs"),
          this.logoutTimeoutMs,
          "WhatsApp no confirmó el cierre remoto a tiempo"
        );
        remoteLogoutCompleted = true;
      } else {
        await withTimeout(
          socket.end(new Error("Reinicio solicitado por JadrixServs")),
          this.logoutTimeoutMs,
          "El socket de WhatsApp no se cerró a tiempo"
        );
      }
    } catch {
      try {
        await withTimeout(
          socket.end(undefined),
          Math.min(this.logoutTimeoutMs, 1500),
          "El socket de WhatsApp continuó sin responder"
        );
      } catch {
        // El socket ya estaba cerrado.
      }
    } finally {
      socket.ev?.destroy?.();
    }
    return { hadSocket: true, remoteLogoutCompleted };
  }

  async #restartInternal(reason) {
    if (this.shuttingDown) return;
    if (this.resetInProgress) {
      return this.resetPromise;
    }
    if (this.restartPromise) return this.restartPromise;
    this.restartPromise = (async () => {
      await this.pendingCredsSave.catch(() => undefined);
      await this.#stopSocket();
      await this.sleepFn(800);
      if (this.shuttingDown) return;
      this.#setStatus({
        state: "restarting",
        ready: false,
        qrDataUrl: null,
        phone: null,
        name: null,
        error: `Reiniciando WhatsApp: ${reason}.`
      });
      await this.initialize();
    })();
    try {
      await this.restartPromise;
    } finally {
      this.restartPromise = null;
    }
  }

  async restart() {
    this.autoRecoveryAttempts = 0;
    this.reconnectAttempts = 0;
    return this.#restartInternal("solicitud manual");
  }

  async forceReadyProbe() {
    if (this.status.ready) {
      const health = await this.checkConnectionHealth();
      if (health.healthy) return { recovered: true, alreadyReady: true };
    }
    if (!this.socket) throw new Error("WhatsApp todavía no está iniciado.");
    if (this.status.state === "qr") {
      throw new Error("Primero escanea el código QR con tu celular.");
    }
    this.#setStatus({
      state: "recovering",
      ready: false,
      error: "Reabriendo la sesión vinculada…"
    });
    await this.#restartInternal("conexión forzada desde el panel");
    return { recovered: false, restarted: true };
  }

  async resetSession() {
    if (this.resetPromise) return this.resetPromise;

    this.resetInProgress = true;
    const activeRestart = this.restartPromise;
    const activeInitialization = this.initializePromise;
    this.resetPromise = (async () => {
      this.autoRecoveryAttempts = 0;
      this.reconnectAttempts = 0;
      this.#clearReadyWatchdog();
      this.#clearReconnectTimer();
      this.#setStatus({
        state: "resetting",
        ready: false,
        qrDataUrl: null,
        qrUpdatedAt: null,
        loadingPercent: 10,
        loadingMessage: "Cerrando la sesión anterior",
        waState: "RESETTING",
        phone: null,
        name: null,
        recoveryAttempts: 0,
        reconnectAttempts: 0,
        error: null
      });

      const stopResult = await this.#stopSocket({ logout: true });
      await this.pendingCredsSave.catch(() => undefined);
      this.pendingCredsSave = Promise.resolve();
      await activeRestart?.catch(() => undefined);
      await activeInitialization?.catch(() => undefined);

      if (this.socket) {
        await this.#stopSocket();
      }

      await fs.promises.rm(this.sessionDir, {
        recursive: true,
        force: true
      });
      await fs.promises.mkdir(this.sessionDir, { recursive: true });
      const remainingSessionFiles = await fs.promises.readdir(this.sessionDir);
      if (remainingSessionFiles.length > 0) {
        throw new Error(
          "No se pudieron eliminar por completo las credenciales anteriores."
        );
      }

      this.connectionCandidates = null;
      this.connectionCandidateIndex = 0;
      this.connectionCompatibilityCycles = 0;
      this.activeConnectionCandidate = null;
      this.#setStatus({
        state: "reset",
        ready: false,
        qrDataUrl: null,
        qrUpdatedAt: null,
        loadingPercent: 25,
        loadingMessage: "Credenciales eliminadas; solicitando un QR nuevo",
        waState: "RESET",
        phone: null,
        name: null,
        recoveryAttempts: 0,
        reconnectAttempts: 0,
        error: null
      });
      this.store.addLog(
        "whatsapp",
        stopResult.remoteLogoutCompleted
          ? "Sesión cerrada en WhatsApp y credenciales eliminadas; solicitando QR nuevo"
          : "WhatsApp no confirmó el cierre remoto, pero las credenciales locales fueron eliminadas; solicitando QR nuevo"
      );
      this.store.save();

      await this.initialize({ force: true });
      return {
        reset: true,
        remoteLogoutCompleted: stopResult.remoteLogoutCompleted,
        status: this.getStatus()
      };
    })();

    try {
      return await this.resetPromise;
    } catch (error) {
      this.#setStatus({
        state: "error",
        ready: false,
        qrDataUrl: null,
        loadingPercent: null,
        loadingMessage: null,
        waState: "RESET_ERROR",
        error: `No se pudo preparar una sesión nueva: ${error.message}`
      });
      this.store.addLog(
        "error",
        `No se pudo restablecer WhatsApp: ${error.message}`
      );
      this.store.save();
      throw error;
    } finally {
      this.resetInProgress = false;
      this.resetPromise = null;
    }
  }

  async shutdown() {
    this.shuttingDown = true;
    this.#clearReconnectTimer();
    this.#clearHealthMonitor();
    await this.pendingCredsSave.catch(() => undefined);
    await this.#stopSocket();
    this.#clearQrWatchdog();
    this.#setStatus({
      state: "stopped",
      ready: false,
      qrDataUrl: null,
      phone: null,
      name: null,
      error: null
    });
  }
}

module.exports = {
  WhatsAppService,
  buildConnectionCandidates,
  normalizeWhatsAppId,
  calculateHumanDelay,
  compatibleBrowserProfile,
  extractAdReferral,
  extractMessageBody,
  extractValidEmail,
  formatAuthenticatorCodeMessage,
  formatWhatsAppWebVersion,
  getDisconnectStatusCode,
  isSensitiveSignalSessionDump,
  isUrgentAuthenticatorRequest,
  parseAuthenticatorAuthorizationCommand,
  parseWhatsAppWebVersion
};
