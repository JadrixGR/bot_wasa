"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const express = require("express");
const helmet = require("helmet");
const cookieSession = require("cookie-session");
const { Accounts } = require("./accounts");
const { version: appVersion } = require("../package.json");
const { reportCsv } = require("./finance");
const { Dicloak } = require("./dicloak");
const { DicloakHttpClient } = require("./dicloak-http");
const { DicloakAdminService } = require("./dicloak-admin");
const {
  JsonStore,
  clientWhatsAppTarget,
  normalizeWhatsAppDigits,
  normalizeWhatsAppIdentity
} = require("./store");
const { AiService } = require("./ai-service");
const { AuthenticatorService } = require("./authenticator-service");
const { WhatsAppService } = require("./whatsapp-service");
const { SecurityObserver } = require("./security-observer");
const { ObserverTenants } = require("./observer-tenants");
const { backupBeforeObserver } = require("./observer-backup");
const { ReminderScheduler, fillTemplate } = require("./scheduler");
const {
  daysBetween,
  todayInTimeZone,
  minutesInTimeZone,
  timeToMinutes
} = require("./date-utils");

const rootDir = path.resolve(__dirname, "..");
const rootDataDir = path.resolve(process.env.DATA_DIR || path.join(rootDir, "data"));
const port = Number(process.env.PORT) || 3000;
const cookieSecret = process.env.COOKIE_SECRET || "cambia-este-secreto-jadrixservs-v4";
const dedicatedAuthenticatorKeyConfigured = Boolean(
  process.env.AUTHENTICATOR_ENCRYPTION_KEY
);
const authenticatorEncryptionKey =
  process.env.AUTHENTICATOR_ENCRYPTION_KEY || cookieSecret;
const dedicatedGeminiEncryptionKeyConfigured = Boolean(
  process.env.GEMINI_ENCRYPTION_KEY
);
const geminiEncryptionKey =
  process.env.GEMINI_ENCRYPTION_KEY || authenticatorEncryptionKey;
const persistentDiskConfigured =
  rootDataDir === "/data" || rootDataDir.startsWith(`/data${path.sep}`);

const accounts = new Accounts(rootDataDir);
if (process.env.DICLOAK_PASSWORD_HASH) accounts.ensureDicloak(process.env.DICLOAK_PASSWORD_HASH);
const dicloak = new Dicloak(rootDataDir);
const dicloakHttp = new DicloakHttpClient();
const stores = new Map();
const tenants = new Map();
backupBeforeObserver(rootDataDir, accounts);
const observerTenants = new ObserverTenants({ listUsers: () => accounts.list(), getStore });
const securityObserver = new SecurityObserver({
  directory: rootDataDir,
  getBot: () => tenants.get("owner")?.whatsapp,
  getMembership: (command,memberId) => observerTenants.membership(command,memberId),
  getCatalog: () => (getStore(accounts.list().find(u => u.id === "owner")).data.authenticatorAccounts || [])
    .map(a => ({ id: a.id, alias: a.name, command: a.command, service: a.service, email: a.email }))
});

function getStore(user) {
  if (user.role === "dicloak") throw new Error("La cuenta Dicloak solo accede a sus ingresos.");
  if (!stores.has(user.id)) stores.set(user.id, new JsonStore(accounts.directory(user), { dicloakRules: () => dicloak.rules() }));
  return stores.get(user.id);
}

function requireAuth(req, res, next) {
  const user = accounts.session(req.session?.token);
  if (!user) return res.status(401).json({ error: "Inicia sesión para continuar." });
  req.user = user;
  next();
}

function createTenant(user) {
const app = express.Router();
const dataDir = accounts.directory(user);
const mediaDir = user.id === "owner"
  ? path.resolve(process.env.MEDIA_DIR || path.join(dataDir, "media"))
  : path.join(dataDir, "media");
const sessionDir = path.join(dataDir, "whatsapp-session");
const tenantKey = (key) => user.id === "owner" ? key
  : crypto.createHmac("sha256", key).update(`tenant:${user.id}`).digest("hex");

fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(mediaDir, { recursive: true });

const store = getStore(user);
const ai = new AiService({
  store, encryptionKey: tenantKey(geminiEncryptionKey),
  ...(user.id === "owner" ? {} : { apiKey: "", geminiApiKey: "", claudeApiKey: "" })
});
const authenticator = new AuthenticatorService({
  store,
  encryptionKey: tenantKey(authenticatorEncryptionKey)
});
const whatsapp = new WhatsAppService({
  store,
  sessionDir,
  mediaDir,
  ai,
  authenticator,
  onAuthenticatorEmission: event => {
    const input = observerTenants.input(user.id, event);
    if (input) securityObserver.recordEmission("owner", input);
  },
  reserveAuthenticatorSession: event => {
    const input = observerTenants.input(user.id, event);
    return input ? securityObserver.reserveSession("owner", input) : { allowed: true };
  },
  releaseAuthenticatorSession: grantId => securityObserver.releaseSession(grantId)
});
let dicloakWhatsapp = null;
if (user.id === "owner") {
  dicloakWhatsapp = new WhatsAppService({
    store,
    sessionDir: path.join(dataDir, "dicloak-whatsapp-session"),
    mediaDir,
    ai: null,
    authenticator: null,
    adminOnly: true
  });
  dicloakWhatsapp.setDicloakAdminService(new DicloakAdminService({ store, client: dicloakHttp }));
}
const scheduler = new ReminderScheduler({
  store,
  whatsapp,
  timeZone: process.env.BOT_TIMEZONE || "America/Lima",
  intervalMinutes: process.env.REMINDER_CHECK_MINUTES || 15
});
const clientBroadcastJobs = new Map();
let activeClientBroadcastJobId = null;

// Backups/settings must not import references to another account's files.
app.use((req, res, next) => {
  function validatePaths(value) {
    if (!value || typeof value !== "object" || Buffer.isBuffer(value)) return;
    for (const [key, child] of Object.entries(value)) {
      if (key === "path" && typeof child === "string" && child && !isStoredMediaPath(child)) {
        throw new Error("El respaldo o archivo pertenece a otro espacio de usuario.");
      }
      validatePaths(child);
    }
  }
  try { validatePaths(req.body); next(); } catch (error) { res.status(400).json({ error: error.message }); }
});

function clientBroadcastJobForPanel(job) {
  return {
    id: job.id,
    product: job.product,
    price: job.price,
    status: job.status,
    total: job.total,
    sent: job.sent,
    failed: job.failed,
    processed: job.sent + job.failed,
    errors: job.errors.slice(0, 20),
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt
  };
}

function pruneClientBroadcastJobs() {
  const completed = [...clientBroadcastJobs.values()]
    .filter((job) => job.status !== "running")
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  for (const job of completed.slice(20)) clientBroadcastJobs.delete(job.id);
}

async function runClientBroadcastJob(job) {
  job.status = "running";
  job.startedAt = new Date().toISOString();
  try {
    for (const client of job.recipients) {
      try {
        await whatsapp.sendText(
          clientWhatsAppTarget(client),
          fillTemplate(job.message, client),
          { sensitive: true }
        );
        job.sent += 1;
        store.addLog("broadcast", `Aviso masivo enviado a ${client.name}`, {
          jobId: job.id,
          clientId: client.id,
          product: job.product,
          price: job.price
        });
        store.save();
      } catch (error) {
        job.failed += 1;
        job.errors.push({
          clientId: client.id,
          name: client.name,
          message: String(error?.message || "No se pudo enviar el mensaje.").slice(0, 240)
        });
      }
    }
    job.status = job.failed ? "completed-with-errors" : "completed";
  } catch (error) {
    job.status = "failed";
    job.errors.push({
      message: String(error?.message || "El envío masivo se interrumpió.").slice(0, 240)
    });
  } finally {
    job.finishedAt = new Date().toISOString();
    job.recipients = [];
    job.message = "";
    if (activeClientBroadcastJobId === job.id) activeClientBroadcastJobId = null;
    store.addLog(
      "broadcast",
      `Envío masivo finalizado: ${job.sent} enviado(s), ${job.failed} error(es)`,
      {
        jobId: job.id,
        product: job.product,
        price: job.price,
        total: job.total,
        sent: job.sent,
        failed: job.failed
      }
    );
    store.save();
    pruneClientBroadcastJobs();
  }
}

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function noStore(_req, res, next) {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Pragma", "no-cache");
  next();
}

function withDeviceLimit(record, lookup = observerTenants.deviceIndex(user.id)) {
  return { ...record, maxSessions: lookup(record)?.limit || 1 };
}

function clientForPanel(client, lookup) {
  let daysRemaining = null;
  try {
    daysRemaining = daysBetween(
      todayInTimeZone(process.env.BOT_TIMEZONE || "America/Lima"),
      client.expiryDate
    );
  } catch {
    // Una fecha inválida se muestra sin cálculo y puede corregirse desde Editar.
  }
  return { ...withDeviceLimit(client, lookup), daysRemaining };
}

function isStoredMediaPath(filePath) {
  if (!filePath) return false;
  const relative = path.relative(mediaDir, path.resolve(filePath));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function removeStoredMedia(filePath) {
  if (isStoredMediaPath(filePath) && fs.existsSync(filePath)) {
    fs.rmSync(filePath, { force: true });
  }
}

function quickReplyForPanel(reply) {
  return {
    ...reply,
    images: (reply.images || []).map(({ path: _privatePath, ...image }) => ({
      ...image,
      url: `/api/quick-replies/${encodeURIComponent(reply.id)}/images/${encodeURIComponent(image.id)}`
    }))
  };
}

function welcomeSequenceForPanel(sequence, scope, profileId) {
  return (Array.isArray(sequence) ? sequence : []).map((message) => ({
    ...message,
    image: message.image
      ? {
          ...Object.fromEntries(
            Object.entries(message.image).filter(([key]) => key !== "path")
          ),
          url: `/api/welcome-images/${encodeURIComponent(scope)}/${encodeURIComponent(profileId || "general")}/${encodeURIComponent(message.id)}`
        }
      : null,
    audio: message.audio
      ? {
          ...Object.fromEntries(
            Object.entries(message.audio).filter(([key]) => key !== "path")
          ),
          url: `/api/welcome-audios/${encodeURIComponent(scope)}/${encodeURIComponent(profileId || "general")}/${encodeURIComponent(message.id)}`
        }
      : null
  }));
}

function settingsForPanel(settings) {
  const panelSettings = structuredClone(settings);
  panelSettings.greetingSequence = welcomeSequenceForPanel(
    settings.greetingSequence,
    "general",
    "general"
  );
  panelSettings.countryGreetings = (settings.countryGreetings || []).map(
    (profile) => ({
      ...profile,
      sequence: welcomeSequenceForPanel(
        profile.sequence,
        "country",
        profile.id
      )
    })
  );
  panelSettings.adGreetings = (settings.adGreetings || []).map((profile) => ({
    ...profile,
    sequence: welcomeSequenceForPanel(profile.sequence, "ad", profile.id)
  }));
  return panelSettings;
}

function welcomeMediaPaths(settings) {
  const sequences = [
    settings?.greetingSequence,
    ...(settings?.countryGreetings || []).map((profile) => profile.sequence),
    ...(settings?.adGreetings || []).map((profile) => profile.sequence)
  ];
  return new Set(
    sequences
      .flatMap((sequence) => (Array.isArray(sequence) ? sequence : []))
      .flatMap((message) => [message?.image?.path, message?.audio?.path])
      .filter(Boolean)
      .map((filePath) => path.resolve(filePath))
  );
}

function validWelcomeScope(value) {
  const scope = String(value || "").toLowerCase();
  return new Set(["general", "country", "ad"]).has(scope) ? scope : null;
}

function validateQuickReplyImage(buffer, extension) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
  if (extension === ".png") {
    return buffer.subarray(0, 8).equals(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    );
  }
  if (extension === ".jpg" || extension === ".jpeg") {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (extension === ".webp") {
    return (
      buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
      buffer.subarray(8, 12).toString("ascii") === "WEBP"
    );
  }
  return false;
}

function validateWelcomeAudio(buffer, extension) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
  if (extension === ".ogg" || extension === ".opus") {
    return buffer.subarray(0, 4).toString("ascii") === "OggS";
  }
  if (extension === ".wav") {
    return (
      buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
      buffer.subarray(8, 12).toString("ascii") === "WAVE"
    );
  }
  if (extension === ".m4a") {
    return buffer.subarray(4, 8).toString("ascii") === "ftyp";
  }
  if (extension === ".mp3") {
    return (
      buffer.subarray(0, 3).toString("ascii") === "ID3" ||
      (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0)
    );
  }
  return false;
}

app.get("/api/authenticator", requireAuth, noStore, (_req, res) => {
  res.json({
    accounts: authenticator.listAccounts(),
    security: {
      encryptedAtRest: true,
      dedicatedKeyConfigured: dedicatedAuthenticatorKeyConfigured
    },
    generatedAt: new Date().toISOString()
  });
});
app.get("/api/authenticator/observer", requireAuth, noStore, (_req, res) => {
  res.json({ accounts: observerTenants.status(user.id,
    securityObserver.data.observers.filter(o => !o.revoked).flatMap(o => o.accounts)) });
});

app.post("/api/authenticator", requireAuth, noStore, (req, res) => {
  res.status(201).json(authenticator.createAccount(req.body));
});

app.put("/api/authenticator/:id", requireAuth, noStore, (req, res) => {
  res.json(authenticator.updateAccount(req.params.id, req.body));
});

app.delete("/api/authenticator/:id", requireAuth, noStore, (req, res) => {
  res.json({
    ok: true,
    account: authenticator.deleteAccount(req.params.id)
  });
});

app.get("/api/authenticator/access", requireAuth, noStore, (req, res) => {
  const lookup = observerTenants.deviceIndex(user.id);
  res.json({ access: store.listAuthenticatorAccess(req.query.accountId || null).map(entry=>{
    const account=(store.data.authenticatorAccounts || []).find(a=>a.id===entry.accountId);
    return {...withDeviceLimit(entry, lookup), observerMembership:account ? store.observerMembership(account.command,entry.id) : null};
  }) });
});

app.get("/api/authenticator/usage", requireAuth, noStore, (req, res) => {
  res.json(
    store.getAuthenticatorUsageReport({
      accountId: req.query.accountId || null,
      limit: req.query.limit || 500
    })
  );
});

app.post(
  "/api/authenticator/:id/access",
  requireAuth,
  noStore,
  asyncRoute(async (req, res) => {
    const identity = await whatsapp.resolveIdentity(req.body);
    res.status(201).json(
      withDeviceLimit(store.createAuthenticatorAccess(req.params.id, {
        ...req.body,
        ...identity
      }))
    );
  })
);

app.put(
  "/api/authenticator/access/:accessId",
  requireAuth,
  noStore,
  asyncRoute(async (req, res) => {
    const identity = req.body.whatsapp === undefined
      ? {}
      : await whatsapp.resolveIdentity(req.body);
    res.json(
      withDeviceLimit(store.updateAuthenticatorAccess(req.params.accessId, {
        ...req.body,
        ...identity
      }))
    );
  })
);

app.delete("/api/authenticator/access/:accessId", requireAuth, noStore, (req, res) => {
  res.json({ ok: true, access: store.deleteAuthenticatorAccess(req.params.accessId) });
});

app.get("/api/catalog", requireAuth, noStore, (_req, res) => {
  res.json({ items: store.listCatalog() });
});

app.post("/api/catalog", requireAuth, noStore, (req, res) => {
  res.status(201).json(store.createCatalogItem(req.body));
});

app.put("/api/catalog/:id", requireAuth, noStore, (req, res) => {
  res.json(store.updateCatalogItem(req.params.id, req.body));
});

app.delete("/api/catalog/:id", requireAuth, noStore, (req, res) => {
  res.json({ ok: true, item: store.deleteCatalogItem(req.params.id) });
});

app.get("/api/quick-replies", requireAuth, noStore, (_req, res) => {
  res.json({ items: store.listQuickReplies().map(quickReplyForPanel) });
});

app.post("/api/quick-replies", requireAuth, noStore, (req, res) => {
  res.status(201).json(quickReplyForPanel(store.createQuickReply(req.body)));
});

app.put("/api/quick-replies/:id", requireAuth, noStore, (req, res) => {
  res.json(
    quickReplyForPanel(store.updateQuickReply(req.params.id, req.body))
  );
});

app.delete("/api/quick-replies/:id", requireAuth, noStore, (req, res) => {
  const deleted = store.deleteQuickReply(req.params.id);
  for (const image of deleted.images || []) removeStoredMedia(image.path);
  res.json({ ok: true, item: quickReplyForPanel(deleted) });
});

app.get(
  "/api/quick-replies/:id/images/:imageId",
  requireAuth,
  noStore,
  (req, res) => {
    const reply = store.getQuickReply(req.params.id);
    const image = reply?.images?.find(
      (entry) => entry.id === String(req.params.imageId || "")
    );
    if (!image || !isStoredMediaPath(image.path) || !fs.existsSync(image.path)) {
      return res.status(404).json({ error: "Imagen no encontrada." });
    }
    res.type(image.mimetype || path.extname(image.path));
    return res.sendFile(path.resolve(image.path));
  }
);

app.post(
  "/api/quick-replies/:id/images",
  requireAuth,
  noStore,
  express.raw({ type: "application/octet-stream", limit: "8mb" }),
  (req, res) => {
    if (!store.getQuickReply(req.params.id)) {
      return res.status(404).json({ error: "Respuesta rápida no encontrada." });
    }
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      return res.status(400).json({ error: "Selecciona una imagen." });
    }
    if (req.body.length > 8 * 1024 * 1024) {
      return res.status(413).json({ error: "La imagen supera el límite de 8 MB." });
    }

    let originalName = "";
    try {
      originalName = decodeURIComponent(String(req.get("X-File-Name") || ""));
    } catch {
      return res.status(400).json({ error: "El nombre de la imagen no es válido." });
    }
    originalName = path.basename(originalName).slice(0, 180);
    const extension = path.extname(originalName).toLowerCase();
    const mimeByExtension = {
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".webp": "image/webp"
    };
    if (!mimeByExtension[extension] || !validateQuickReplyImage(req.body, extension)) {
      return res.status(400).json({
        error: "La imagen no es válida. Usa un archivo PNG, JPG, JPEG o WEBP real."
      });
    }

    const filePath = path.join(
      mediaDir,
      `quick-reply-${req.params.id}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}${extension}`
    );
    fs.writeFileSync(filePath, req.body);
    try {
      const image = store.addQuickReplyImage(req.params.id, {
        id: crypto.randomUUID(),
        path: path.resolve(filePath),
        originalName,
        mimetype: mimeByExtension[extension],
        size: req.body.length,
        uploadedAt: new Date().toISOString()
      });
      const reply = store.getQuickReply(req.params.id);
      return res.status(201).json(
        quickReplyForPanel(reply).images.find((entry) => entry.id === image.id)
      );
    } catch (error) {
      removeStoredMedia(filePath);
      throw error;
    }
  }
);

app.delete(
  "/api/quick-replies/:id/images/:imageId",
  requireAuth,
  noStore,
  (req, res) => {
    const deleted = store.deleteQuickReplyImage(
      req.params.id,
      req.params.imageId
    );
    removeStoredMedia(deleted.path);
    res.json({ ok: true });
  }
);

app.get("/api/dashboard", requireAuth, (req, res) => {
  const clients = store.listClients();
  const activeClients = clients.filter((client) => client.status === "activo");
  const today = todayInTimeZone(process.env.BOT_TIMEZONE || "America/Lima");
  const dueSoon = activeClients.filter((client) => {
    const days = daysBetween(today, client.expiryDate);
    return days === 2;
  }).length;
  const dueToday = activeClients.filter(
    (client) => daysBetween(today, client.expiryDate) === 0
  ).length;
  const expired = activeClients.filter(
    (client) => daysBetween(today, client.expiryDate) < 0
  ).length;
  res.json({
    whatsapp: whatsapp.getStatus(),
    storage: {
      persistentDiskConfigured,
      automaticBackup: true
    },
    stats: {
      active: activeClients.length,
      dueSoon,
      dueToday,
      expired,
      total: clients.length
    },
    recentLogs: store.listLogs(8)
  });
});

app.get("/api/whatsapp/status", requireAuth, (_req, res) => {
  res.json(whatsapp.getStatus());
});

app.get("/api/dicloak-bot/status", requireAuth, (_req, res) => {
  if (!dicloakWhatsapp) return res.status(403).json({ error: "El Bot Dicloak solo está disponible en el espacio principal." });
  res.json(dicloakWhatsapp.getStatus());
});

app.post("/api/dicloak-bot/restart", requireAuth, asyncRoute(async (_req, res) => {
  if (!dicloakWhatsapp) return res.status(403).json({ error: "El Bot Dicloak solo está disponible en el espacio principal." });
  res.json({ ok: true, message: "El Bot Dicloak se está reiniciando." });
  dicloakWhatsapp.restart().catch((error) => { store.addLog("error", `El Bot Dicloak no pudo reiniciar: ${error.message}`); store.save(); });
}));

app.post("/api/dicloak-bot/reset", requireAuth, asyncRoute(async (_req, res) => {
  if (!dicloakWhatsapp) return res.status(403).json({ error: "El Bot Dicloak solo está disponible en el espacio principal." });
  const result = await dicloakWhatsapp.resetSession();
  res.json({ ok: true, message: "Sesión del Bot Dicloak cerrada. Estamos generando un QR nuevo.", ...result });
}));

app.post(
  "/api/whatsapp/restart",
  requireAuth,
  asyncRoute(async (_req, res) => {
    res.json({ ok: true, message: "WhatsApp se está reiniciando." });
    whatsapp.restart().catch((error) => {
      store.addLog("error", `No se pudo reiniciar WhatsApp: ${error.message}`);
      store.save();
    });
  })
);

app.post(
  "/api/whatsapp/reset",
  requireAuth,
  asyncRoute(async (_req, res) => {
    const result = await whatsapp.resetSession();
    res.json({
      ok: true,
      message: result.remoteLogoutCompleted
        ? "Sesión cerrada. Estamos generando un QR nuevo."
        : "Credenciales anteriores eliminadas. Estamos generando un QR nuevo.",
      ...result
    });
  })
);

app.post(
  "/api/whatsapp/recover",
  requireAuth,
  asyncRoute(async (_req, res) => {
    const result = await whatsapp.forceReadyProbe();
    res.json({ ok: true, ...result });
  })
);

app.get("/api/clients", requireAuth, (req, res) => {
  const lookup = observerTenants.deviceIndex(user.id);
  res.json(
    store
      .listClients({ includeArchived: req.query.archived === "1" })
      .map(client => clientForPanel(client, lookup))
  );
});

app.post("/api/clients/device-limit", requireAuth, noStore, (req, res) => {
  const identity = normalizeWhatsAppIdentity(String(req.body.whatsapp || ""));
  const lookup = observerTenants.deviceIndex(user.id);
  const quota = lookup(identity);
  const known = quota && (store.data.clients.some(row => lookup(row) === quota) ||
    store.data.authenticatorAccess?.some(row => lookup(row) === quota));
  res.json({ maxSessions: known ? quota.limit : 1 });
});

app.get("/api/clients/broadcast/preview", requireAuth, (req, res) => {
  const product = String(req.query.product || "").trim();
  const price = String(req.query.price || "").trim();
  if (!product) {
    return res.status(400).json({
      error: "Selecciona el servicio para ver los destinatarios."
    });
  }

  const recipients = store.listClientBroadcastRecipients({ product, price });
  return res.json({
    product,
    price,
    total: recipients.length,
    recipients: recipients.slice(0, 20).map((client) => ({
      id: client.id,
      name: client.name,
      whatsapp: client.whatsapp
    }))
  });
});

app.post("/api/clients/broadcast", requireAuth, (req, res) => {
  if (!whatsapp.getStatus().ready) {
    return res.status(409).json({
      error: "WhatsApp debe estar conectado antes de iniciar el envío."
    });
  }

  const activeJob = activeClientBroadcastJobId
    ? clientBroadcastJobs.get(activeClientBroadcastJobId)
    : null;
  if (activeJob && ["queued", "running"].includes(activeJob.status)) {
    return res.status(409).json({
      error: "Ya hay un envío masivo en curso. Espera a que termine para iniciar otro.",
      job: clientBroadcastJobForPanel(activeJob)
    });
  }

  const product = String(req.body?.product || "").trim();
  const price = String(req.body?.price || "").trim();
  const message = String(req.body?.message || "").trim();
  if (!product) {
    return res.status(400).json({
      error: "Selecciona el servicio de los clientes."
    });
  }
  if (!message) {
    return res.status(400).json({ error: "Escribe el mensaje que deseas enviar." });
  }
  if (message.length > 4096) {
    return res.status(400).json({
      error: "El mensaje no puede superar los 4096 caracteres."
    });
  }

  const recipients = store.listClientBroadcastRecipients({ product, price });
  if (!recipients.length) {
    return res.status(404).json({
      error: price
        ? "No hay clientes activos para ese servicio y precio."
        : "No hay clientes activos para ese servicio."
    });
  }

  const job = {
    id: crypto.randomUUID(),
    product,
    price,
    message,
    recipients,
    status: "queued",
    total: recipients.length,
    sent: 0,
    failed: 0,
    errors: [],
    createdAt: new Date().toISOString(),
    startedAt: null,
    finishedAt: null
  };
  clientBroadcastJobs.set(job.id, job);
  activeClientBroadcastJobId = job.id;
  store.addLog(
    "broadcast",
    `Envío masivo iniciado para ${product} (${price || "todos los precios"}): ${job.total} destinatario(s)`,
    { jobId: job.id, product, price, total: job.total }
  );
  store.save();

  setImmediate(() => {
    runClientBroadcastJob(job).catch((error) => {
      job.status = "failed";
      job.finishedAt = new Date().toISOString();
      job.message = "";
      job.recipients = [];
      if (activeClientBroadcastJobId === job.id) activeClientBroadcastJobId = null;
      job.errors.push({
        message: String(error?.message || "El envío masivo se interrumpió.").slice(0, 240)
      });
    });
  });

  return res.status(202).json({
    ok: true,
    job: clientBroadcastJobForPanel(job)
  });
});

app.get("/api/clients/broadcast/status/:jobId", requireAuth, (req, res) => {
  const job = clientBroadcastJobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: "Ese envío ya no está disponible." });
  }
  return res.json({ job: clientBroadcastJobForPanel(job) });
});

app.get("/api/clients/lookup", requireAuth, (req, res) => {
  const requestedIdentity = String(req.query.identity || req.query.phone || "").trim();
  const identity = normalizeWhatsAppIdentity(requestedIdentity);
  if (!identity.whatsapp) {
    return res.status(400).json({
      error: "Ingresa un número o @usuario de WhatsApp válido para realizar la búsqueda."
    });
  }
  const lookup = observerTenants.deviceIndex(user.id);
  return res.json({
    phone: identity.whatsappPhone,
    identity: identity.whatsapp,
    clients: store.findClientsByWhatsApp(identity).map(client => clientForPanel(client, lookup))
  });
});

app.post(
  "/api/clients/:id/whatsapp-identity/refresh",
  requireAuth,
  asyncRoute(async (req, res) => {
    const client = store.getClient(req.params.id);
    if (!client || client.archived) {
      return res.status(404).json({ error: "Cliente no encontrado." });
    }
    if (!client.whatsappUsername && !whatsapp.getStatus().ready) {
      return res.status(409).json({
        error: "Conecta WhatsApp para buscar el @usuario de este cliente.",
        code: "WHATSAPP_NOT_READY"
      });
    }

    const previousUsername = client.whatsappUsername || "";
    const result = await whatsapp.refreshWhatsAppIdentity(client);
    const updatedClient = store.getClient(req.params.id) || client;
    const username = updatedClient.whatsappUsername || result.identity?.whatsappUsername || "";
    return res.json({
      client: clientForPanel(updatedClient),
      foundUsername: Boolean(username),
      changed: Boolean(username && username !== previousUsername),
      message: username
        ? previousUsername
          ? `${username} ya estaba guardado para este cliente.`
          : `Encontramos y guardamos ${username} para este cliente.`
        : "WhatsApp no mostró un @usuario para este cliente. Pídele que escriba primero al bot y vuelve a intentarlo."
    });
  })
);

app.post(
  "/api/clients",
  requireAuth,
  asyncRoute(async (req, res) => {
    const identity = await whatsapp.resolveIdentity(req.body);
    res.status(201).json(withDeviceLimit(store.createClient({ ...req.body, ...identity })));
  })
);

app.put(
  "/api/clients/:id",
  requireAuth,
  asyncRoute(async (req, res) => {
    const identity = req.body.whatsapp === undefined
      ? {}
      : await whatsapp.resolveIdentity(req.body);
    res.json(withDeviceLimit(store.updateClient(req.params.id, { ...req.body, ...identity })));
  })
);

app.post("/api/clients/:id/archive", requireAuth, (req, res) => {
  res.json(store.archiveClient(req.params.id));
});

app.delete("/api/clients/by-phone/:phone", requireAuth, (req, res) => {
  const deleted = store.deleteClientsByWhatsApp(req.params.phone);
  res.json({
    ok: true,
    deleted: deleted.length,
    phone: normalizeWhatsAppDigits(req.params.phone),
    identity: normalizeWhatsAppIdentity(req.params.phone).whatsapp
  });
});

app.delete("/api/clients/:id", requireAuth, (req, res) => {
  res.json({ ok: true, client: store.deleteClient(req.params.id) });
});

app.post("/api/clients/:id/renew", requireAuth, (req, res) => {
  res.json(store.renewClient(req.params.id, req.body));
});

app.post(
  "/api/clients/:id/reminder",
  requireAuth,
  asyncRoute(async (req, res) => {
    const client = store.getClient(req.params.id);
    if (!client) return res.status(404).json({ error: "Cliente no encontrado." });
    const settings = store.getSettings();
    const message = fillTemplate(settings.reminderTemplate, client);
    await whatsapp.sendText(clientWhatsAppTarget(client), message);
    store.updateClient(client.id, {
      lastReminderKey: `${client.expiryDate}:reminder:2`
    });
    store.addLog("reminder", `Recordatorio manual enviado a ${client.name}`, {
      clientId: client.id
    });
    store.save();
    return res.json({ ok: true });
  })
);

app.post(
  "/api/clients/:id/charge",
  requireAuth,
  asyncRoute(async (req, res) => {
    const client = store.getClient(req.params.id);
    if (!client) return res.status(404).json({ error: "Cliente no encontrado." });
    const message = fillTemplate(store.getSettings().chargeTemplate, client);
    await whatsapp.sendText(clientWhatsAppTarget(client), message);
    store.updateClient(client.id, {
      lastChargeKey: `${client.expiryDate}:charge`
    });
    store.addLog("charge", `Cobranza manual enviada a ${client.name}`, {
      clientId: client.id
    });
    store.save();
    return res.json({ ok: true });
  })
);

app.post(
  "/api/clients/charge-due-today",
  requireAuth,
  asyncRoute(async (_req, res) => {
    if (!whatsapp.getStatus().ready) {
      return res.status(409).json({
        error: "WhatsApp debe estar conectado antes de enviar las cobranzas."
      });
    }

    const timeZone = process.env.BOT_TIMEZONE || "America/Lima";
    const settings = store.getSettings();
    const chargeStartTime = settings.chargeStartTime || "09:00";
    const currentMinutes = minutesInTimeZone(timeZone);
    if (currentMinutes < timeToMinutes(chargeStartTime)) {
      return res.status(400).json({
        error: `Las cobranzas del día se habilitan desde las ${chargeStartTime}.`
      });
    }

    const today = todayInTimeZone(timeZone);
    const dueToday = store.listClients().filter(
      (client) =>
        !client.archived &&
        client.status === "activo" &&
        client.expiryDate === today
    );
    const pending = dueToday.filter(
      (client) => client.lastChargeKey !== `${client.expiryDate}:charge`
    );
    const errors = [];
    let sent = 0;

    for (const client of pending) {
      try {
        await whatsapp.sendText(
          clientWhatsAppTarget(client),
          fillTemplate(settings.chargeTemplate, client)
        );
        store.updateClient(client.id, {
          lastChargeKey: `${client.expiryDate}:charge`
        });
        store.addLog("charge", `Cobranza del día enviada a ${client.name}`, {
          clientId: client.id,
          batch: true
        });
        store.save();
        sent += 1;
      } catch (error) {
        errors.push({
          clientId: client.id,
          name: client.name,
          message: error.message
        });
      }
    }

    return res.json({
      ok: errors.length === 0,
      date: today,
      chargeStartTime,
      totalDue: dueToday.length,
      pending: pending.length,
      alreadyCharged: dueToday.length - pending.length,
      sent,
      errors
    });
  })
);

app.get("/api/settings", requireAuth, (_req, res) => {
  res.json({
    settings: settingsForPanel(store.getSettings()),
    products: store.snapshot().products,
    plans: store.snapshot().plans,
    dicloakRules: dicloak.rules(),
    countryPriceBooks: store.getCountryPriceBooks(),
    knowledgeBase: store.getKnowledgeBase(),
    media: store.snapshot().media,
    ai: whatsapp.getAiStatus()
  });
});

app.put("/api/settings", requireAuth, (req, res) => {
  const previous = store.snapshot();
  try {
    const settings = store.updateSettings(req.body);
    const knowledgeBase =
      req.body.knowledgeBase === undefined
        ? store.getKnowledgeBase()
        : store.updateKnowledgeBase(req.body.knowledgeBase);
    const countryPriceBooks =
      req.body.countryPriceBooks === undefined
        ? store.getCountryPriceBooks()
        : store.updateCountryPriceBooks(req.body.countryPriceBooks);
    const activeWelcomeMedia = welcomeMediaPaths(store.getSettings());
    for (const oldPath of welcomeMediaPaths(previous.settings)) {
      if (!activeWelcomeMedia.has(oldPath)) removeStoredMedia(oldPath);
    }
    res.json({
      settings: settingsForPanel(settings),
      knowledgeBase,
      countryPriceBooks
    });
  } catch (error) {
    store.data = previous;
    store.save();
    throw error;
  }
});

app.get(
  "/api/welcome-images/:scope/:profileId/:messageId",
  requireAuth,
  noStore,
  (req, res) => {
    const scope = validWelcomeScope(req.params.scope);
    if (!scope) {
      return res.status(400).json({ error: "Tipo de bienvenida no permitido." });
    }
    const message = store.getWelcomeMessage(
      scope,
      req.params.profileId,
      req.params.messageId
    );
    const image = message?.image;
    if (!image || !isStoredMediaPath(image.path) || !fs.existsSync(image.path)) {
      return res.status(404).json({ error: "Imagen no encontrada." });
    }
    res.type(image.mimetype || path.extname(image.path));
    return res.sendFile(path.resolve(image.path));
  }
);

app.post(
  "/api/welcome-images/:scope/:profileId/:messageId",
  requireAuth,
  noStore,
  express.raw({ type: "application/octet-stream", limit: "8mb" }),
  (req, res) => {
    const scope = validWelcomeScope(req.params.scope);
    if (!scope) {
      return res.status(400).json({ error: "Tipo de bienvenida no permitido." });
    }
    const message = store.getWelcomeMessage(
      scope,
      req.params.profileId,
      req.params.messageId
    );
    if (!message) {
      return res.status(404).json({ error: "Mensaje de bienvenida no encontrado." });
    }
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      return res.status(400).json({ error: "Selecciona una imagen." });
    }
    if (req.body.length > 8 * 1024 * 1024) {
      return res.status(413).json({ error: "La imagen supera el límite de 8 MB." });
    }

    let originalName = "";
    try {
      originalName = decodeURIComponent(String(req.get("X-File-Name") || ""));
    } catch {
      return res.status(400).json({ error: "El nombre de la imagen no es válido." });
    }
    originalName = path.basename(originalName).slice(0, 180);
    const extension = path.extname(originalName).toLowerCase();
    const mimeByExtension = {
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".webp": "image/webp"
    };
    if (!mimeByExtension[extension] || !validateQuickReplyImage(req.body, extension)) {
      return res.status(400).json({
        error: "La imagen no es válida. Usa un archivo PNG, JPG, JPEG o WEBP real."
      });
    }

    const filePath = path.join(
      mediaDir,
      `welcome-${scope}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}${extension}`
    );
    fs.writeFileSync(filePath, req.body);
    try {
      const result = store.setWelcomeMessageImage(
        scope,
        req.params.profileId,
        req.params.messageId,
        {
          id: crypto.randomUUID(),
          path: path.resolve(filePath),
          originalName,
          mimetype: mimeByExtension[extension],
          size: req.body.length,
          uploadedAt: new Date().toISOString()
        }
      );
      if (result.previous?.path) removeStoredMedia(result.previous.path);
      const refreshed = store.getWelcomeMessage(
        scope,
        req.params.profileId,
        req.params.messageId
      );
      const [panelMessage] = welcomeSequenceForPanel(
        [refreshed],
        scope,
        req.params.profileId
      );
      return res.status(201).json(panelMessage.image);
    } catch (error) {
      removeStoredMedia(filePath);
      throw error;
    }
  }
);

app.delete(
  "/api/welcome-images/:scope/:profileId/:messageId",
  requireAuth,
  noStore,
  (req, res) => {
    const scope = validWelcomeScope(req.params.scope);
    if (!scope) {
      return res.status(400).json({ error: "Tipo de bienvenida no permitido." });
    }
    const deleted = store.deleteWelcomeMessageImage(
      scope,
      req.params.profileId,
      req.params.messageId
    );
    removeStoredMedia(deleted.path);
    res.json({ ok: true });
  }
);

app.get(
  "/api/welcome-audios/:scope/:profileId/:messageId",
  requireAuth,
  noStore,
  (req, res) => {
    const scope = validWelcomeScope(req.params.scope);
    if (!scope) {
      return res.status(400).json({ error: "Tipo de bienvenida no permitido." });
    }
    const audio = store.getWelcomeMessage(
      scope,
      req.params.profileId,
      req.params.messageId
    )?.audio;
    if (!audio || !isStoredMediaPath(audio.path) || !fs.existsSync(audio.path)) {
      return res.status(404).json({ error: "Audio no encontrado." });
    }
    res.type(audio.mimetype || path.extname(audio.path));
    return res.sendFile(path.resolve(audio.path));
  }
);

app.post(
  "/api/welcome-audios/:scope/:profileId/:messageId",
  requireAuth,
  noStore,
  express.raw({ type: "application/octet-stream", limit: "20mb" }),
  (req, res) => {
    const scope = validWelcomeScope(req.params.scope);
    if (!scope) {
      return res.status(400).json({ error: "Tipo de bienvenida no permitido." });
    }
    if (!store.getWelcomeMessage(scope, req.params.profileId, req.params.messageId)) {
      return res.status(404).json({ error: "Mensaje de bienvenida no encontrado." });
    }
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      return res.status(400).json({ error: "Selecciona un audio." });
    }
    if (req.body.length > 20 * 1024 * 1024) {
      return res.status(413).json({ error: "El audio supera el límite de 20 MB." });
    }

    let originalName = "";
    try {
      originalName = decodeURIComponent(String(req.get("X-File-Name") || ""));
    } catch {
      return res.status(400).json({ error: "El nombre del audio no es válido." });
    }
    originalName = path.basename(originalName).slice(0, 180);
    const extension = path.extname(originalName).toLowerCase();
    const mimeByExtension = {
      ".ogg": "audio/ogg; codecs=opus",
      ".opus": "audio/ogg; codecs=opus",
      ".mp3": "audio/mpeg",
      ".wav": "audio/wav",
      ".m4a": "audio/mp4"
    };
    if (!mimeByExtension[extension] || !validateWelcomeAudio(req.body, extension)) {
      return res.status(400).json({
        error: "El audio no es válido. Usa un archivo OGG, OPUS, MP3, WAV o M4A real."
      });
    }

    const filePath = path.join(
      mediaDir,
      `welcome-${scope}-audio-${Date.now()}-${crypto.randomUUID().slice(0, 8)}${extension}`
    );
    fs.writeFileSync(filePath, req.body);
    try {
      const result = store.setWelcomeMessageAudio(
        scope,
        req.params.profileId,
        req.params.messageId,
        {
          id: crypto.randomUUID(),
          path: path.resolve(filePath),
          originalName,
          mimetype: mimeByExtension[extension],
          size: req.body.length,
          uploadedAt: new Date().toISOString()
        }
      );
      if (result.previous?.path) removeStoredMedia(result.previous.path);
      const refreshed = store.getWelcomeMessage(
        scope,
        req.params.profileId,
        req.params.messageId
      );
      const [panelMessage] = welcomeSequenceForPanel(
        [refreshed],
        scope,
        req.params.profileId
      );
      return res.status(201).json(panelMessage.audio);
    } catch (error) {
      removeStoredMedia(filePath);
      throw error;
    }
  }
);

app.delete(
  "/api/welcome-audios/:scope/:profileId/:messageId",
  requireAuth,
  noStore,
  (req, res) => {
    const scope = validWelcomeScope(req.params.scope);
    if (!scope) {
      return res.status(400).json({ error: "Tipo de bienvenida no permitido." });
    }
    const deleted = store.deleteWelcomeMessageAudio(
      scope,
      req.params.profileId,
      req.params.messageId
    );
    removeStoredMedia(deleted.path);
    res.json({ ok: true });
  }
);

app.post(
  "/api/ai/test",
  requireAuth,
  asyncRoute(async (_req, res) => {
    res.json(await ai.testConnection());
  })
);

app.put("/api/ai/config", requireAuth, (req, res) => {
  res.json({ ai: ai.configure(req.body) });
});

app.delete("/api/ai/key", requireAuth, (_req, res) => {
  res.json({ ai: ai.clearApiKey() });
});

const allowedMedia = {
  dicloakAudio: {
    extensions: new Set([".ogg", ".opus", ".mp3", ".wav", ".m4a"]),
    maxSize: 20 * 1024 * 1024
  },
  catalogPdf: {
    extensions: new Set([".pdf"]),
    maxSize: 20 * 1024 * 1024
  }
};

app.post(
  "/api/media/:kind",
  requireAuth,
  express.raw({ type: "application/octet-stream", limit: "20mb" }),
  (req, res) => {
    const rule = allowedMedia[req.params.kind];
    if (!rule) return res.status(400).json({ error: "Tipo de archivo no permitido." });
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      return res.status(400).json({ error: "Selecciona un archivo." });
    }
    if (req.body.length > rule.maxSize) {
      return res.status(413).json({ error: "El archivo supera el límite de 20 MB." });
    }

    let originalName = "";
    try {
      originalName = decodeURIComponent(String(req.get("X-File-Name") || ""));
    } catch {
      return res.status(400).json({ error: "El nombre del archivo no es válido." });
    }
    originalName = path.basename(originalName).slice(0, 180);
    const extension = path.extname(originalName).toLowerCase();
    if (!originalName || !rule.extensions.has(extension)) {
      return res.status(400).json({ error: "Formato de archivo no permitido." });
    }

    const filePath = path.join(mediaDir, `${req.params.kind}-${Date.now()}${extension}`);
    fs.writeFileSync(filePath, req.body);
    const previous = store.getMedia(req.params.kind);
    const metadata = {
      path: path.resolve(filePath),
      originalName,
      mimetype: req.get("X-File-Type") || "application/octet-stream",
      size: req.body.length,
      uploadedAt: new Date().toISOString()
    };
    store.setMedia(req.params.kind, metadata);
    removeStoredMedia(previous?.path);
    return res.status(201).json(metadata);
  }
);

app.get("/api/conversations", requireAuth, (_req, res) => {
  const items = Object.entries(store.data.conversations)
    .map(([chatId, value]) => ({ chatId, ...value }))
    .filter((item) => item.paused)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  res.json(items);
});

app.post("/api/conversations/:chatId/resume", requireAuth, (req, res) => {
  res.json(store.updateConversation(req.params.chatId, {
    paused: false,
    resumedAt: new Date().toISOString()
  }));
});

app.get("/api/logs", requireAuth, (req, res) => {
  res.json(store.listLogs(req.query.limit));
});

app.post(
  "/api/scheduler/run",
  requireAuth,
  asyncRoute(async (_req, res) => {
    res.json(await scheduler.runOnce());
  })
);

app.get("/api/export/clients.csv", requireAuth, (_req, res) => {
  const columns = [
    "nombre",
    "whatsapp",
    "usuario_whatsapp",
    "id_chat_whatsapp",
    "producto",
    "cuenta_asociada",
    "precio",
    "metodo_pago",
    "fecha_activacion",
    "fecha_vencimiento",
    "estado",
    "recordatorio_dias",
    "duracion_dias",
    "recordatorio_automatico",
    "cobro_automatico",
    "notas"
  ];
  const escapeCsv = (value) => `"${String(value ?? "").replaceAll('"', '""')}"`;
  const rows = store.listClients({ includeArchived: true }).map((client) =>
    [
      client.name,
      client.whatsapp,
      client.whatsappUsername,
      client.whatsappChatId,
      client.product,
      client.accountReference,
      client.price,
      client.paymentMethod,
      client.startDate,
      client.expiryDate,
      client.status,
      client.reminderDays,
      client.durationDays,
      client.autoReminder ? "sí" : "no",
      client.autoCharge ? "sí" : "no",
      client.notes
    ].map(escapeCsv)
  );
  const csv = [columns.map(escapeCsv), ...rows].map((row) => row.join(",")).join("\r\n");
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="clientes-jadrixservs.csv"');
  res.send(`\uFEFF${csv}`);
});

app.get("/api/finance", requireAuth, (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(store.financialReport(req.query));
});

app.get("/api/finance/export.csv", requireAuth, (req, res) => {
  const report = store.financialReport(req.query);
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Disposition", `attachment; filename="estado-financiero-${report.from}-${report.to}.csv"`);
  res.send(reportCsv(report));
});

app.post("/api/finance/entries", requireAuth, (req, res) => {
  res.status(201).json(store.saveFinancialEntry(req.body));
});

app.put("/api/finance/entries/:id", requireAuth, (req, res) => {
  res.json(store.saveFinancialEntry(req.body, req.params.id));
});

app.patch("/api/finance/entries/:id/void", requireAuth, (req, res) => {
  res.json(store.setFinancialEntryVoided(req.params.id, req.body.voided));
});

app.get("/api/backup/data.json", requireAuth, (_req, res) => {
  const date = new Date().toISOString().slice(0, 10);
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="respaldo-jadrixservs-${date}.json"`
  );
  res.setHeader("Cache-Control", "no-store");
  res.send(`${JSON.stringify(store.snapshot(), null, 2)}\n`);
});

app.post("/api/backup/restore", requireAuth, (req, res) => {
  const result = store.restoreSnapshot(req.body);
  res.json({ ok: true, ...result });
});

app.use((error, _req, res, _next) => {
  const status = error.status || (error.message?.includes("no encontrado") ? 404 : 400);
  store.addLog("error", error.message || "Error desconocido");
  store.save();
  res.status(status).json({
    error: error.message || "Ocurrió un error.",
    ...(error.code ? { code: error.code } : {})
  });
});

return { router: app, store, whatsapp, dicloakWhatsapp, scheduler, authenticator, ai };
}

function getTenant(user) {
  if (user.role === "dicloak") throw new Error("La cuenta Dicloak no tiene un bot de WhatsApp.");
  if (!tenants.has(user.id)) {
    const tenant = createTenant(user);
    tenants.set(user.id, tenant);
    tenant.scheduler.start();
    tenant.whatsapp.initialize().catch(error => {
      tenant.store.addLog("error", `WhatsApp no pudo iniciar: ${error.message}`);
      tenant.store.save();
    });
    tenant.dicloakWhatsapp?.initialize().catch(error => {
      tenant.store.addLog("error", `El Bot Dicloak no pudo iniciar: ${error.message}`);
      tenant.store.save();
    });
  }
  return tenants.get(user.id);
}

const app = express();
app.set("trust proxy", 1);
app.use(helmet({ contentSecurityPolicy: { directives: {
  ...helmet.contentSecurityPolicy.getDefaultDirectives(),
  "img-src": ["'self'", "data:", "blob:"],
  "media-src": ["'self'", "blob:"]
} } }));
app.use(express.json({ limit: "5mb" }));
app.use(express.urlencoded({ extended: false }));
app.use(cookieSession({
  name: "jadrix_accounts_session", keys: [cookieSecret], maxAge: 7 * 86400000,
  sameSite: "lax", secure: process.env.NODE_ENV === "production", httpOnly: true
}));
app.use("/api", (req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  const origin = req.get("origin");
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && origin && origin !== `${req.protocol}://${req.get("host")}`) {
    return res.status(403).json({ error: "Origen de solicitud no permitido." });
  }
  next();
});
app.get("/health", (_req, res) => res.json({ ok: true, version: appVersion, time: new Date().toISOString() }));
app.get("/api/auth/session", (req, res) => {
  const user = accounts.session(req.session?.token);
  res.json({ authenticated: Boolean(user), user, usingDefaultPassword: false });
});
const loginAttempts = new Map();
app.post("/api/auth/login", async (req, res, next) => {
  try {
    const now = Date.now();
    for (const [key, value] of loginAttempts) if (value.until <= now) loginAttempts.delete(key);
    const key = req.ip;
    const attempt = loginAttempts.get(key) || { count: 0, until: now + 15 * 60000 };
    if (attempt.count >= 10) return res.status(429).json({ error: "Demasiados intentos. Vuelve a intentarlo en 15 minutos." });
    attempt.count++;
    loginAttempts.set(key, attempt);
    const result = await accounts.login(req.body.username, req.body.password);
    if (!result) return res.status(401).json({ error: "Usuario o contraseña incorrectos." });
    accounts.logout(req.session?.token);
    req.session = { token: result.token };
    loginAttempts.delete(key);
    res.json({ ok: true, user: result.user });
  } catch (error) { next(error); }
});
app.post("/api/auth/logout", (req, res) => {
  accounts.logout(req.session?.token);
  req.session = null;
  res.json({ ok: true });
});
app.use("/api/observer", securityObserver.router(req => accounts.session(req.session?.token)));
app.use("/api/admin", requireAuth, (req, res, next) => {
  if (req.user.role !== "admin") return res.status(403).json({ error: "Solo el administrador puede gestionar usuarios." });
  next();
});
app.get("/api/admin/users", (_req, res) => res.json(accounts.list()));
app.post("/api/admin/users", async (req, res, next) => {
  try { res.status(201).json(await accounts.create(req.body)); } catch (error) { next(error); }
});
app.use("/api/dicloak", requireAuth);
app.get("/api/dicloak", (req, res) => {
  const global = ["admin", "dicloak"].includes(req.user.role);
  const users = accounts.list().filter(user => user.role !== "dicloak" && (global || user.id === req.user.id));
  res.json({ ...dicloak.report(users, getStore, req.query), scope: global ? "all" : "own",
    canEdit: req.user.role === "admin", rules: dicloak.rules() });
});
function saveDicloakRule(req, res) {
  if (req.user.role !== "admin") return res.status(403).json({ error: "Solo el administrador puede configurar los aportes a Dicloak." });
  const rule = dicloak.saveRule(req.body, req.params.id);
  for (const user of accounts.list().filter(user => user.role !== "dicloak")) getStore(user).syncDicloakCatalog();
  res.status(req.params.id ? 200 : 201).json(rule);
}
app.post("/api/dicloak/rules", saveDicloakRule);
app.put("/api/dicloak/rules/:id", saveDicloakRule);
// The authenticated session chooses the workspace; never accept a tenant from the request.
app.use((req, res, next) => {
  if (!req.path.startsWith("/api/")) return next();
  requireAuth(req, res, () => {
    if (req.user.role === "dicloak") return res.status(403).json({ error: "Esta cuenta solo tiene acceso a los ingresos de Dicloak." });
    try { getTenant(req.user).router(req, res, next); } catch (error) { next(error); }
  });
});
app.use("/api", (_req, res) => res.status(404).json({ error: "Ruta no encontrada." }));
app.use(express.static(path.join(rootDir, "public"), { index: "index.html" }));
app.use((error, _req, res, _next) => res.status(error.status || 400).json({ error: error.message || "No se pudo completar la operación." }));

async function shutdownTenants() {
  await Promise.all([...tenants.values()].map(async tenant => {
    tenant.scheduler.stop();
    await tenant.whatsapp.shutdown();
    await tenant.dicloakWhatsapp?.shutdown();
  }));
}

if (require.main === module) {
const observerTimer = setInterval(() => securityObserver.tick().catch(() => console.warn("No se pudo procesar la cola del observador.")), 15000);
observerTimer.unref();
const server = app.listen(port, "0.0.0.0", () => {
  console.log(`JadrixServs V${appVersion} disponible en el puerto ${port}`);
  if (process.env.NODE_ENV === "production" && !persistentDiskConfigured) {
    console.warn(
      "DATA_DIR no apunta a /data. La sesión de WhatsApp y los clientes podrían perderse al reiniciar Render."
    );
  }
  if (!dedicatedAuthenticatorKeyConfigured) {
    console.warn(
      "AUTHENTICATOR_ENCRYPTION_KEY no está configurada; las claves 2FA se cifrarán usando COOKIE_SECRET."
    );
  }
  if (!dedicatedGeminiEncryptionKeyConfigured) {
    console.warn(
      "GEMINI_ENCRYPTION_KEY no está configurada; la API key de IA (Gemini o Claude) se cifrará usando AUTHENTICATOR_ENCRYPTION_KEY o COOKIE_SECRET."
    );
  }
  for (const user of accounts.list()) {
    if (user.role === "dicloak") continue;
    getStore(user);
    if (user.id === "owner" || fs.existsSync(path.join(accounts.directory(user), "whatsapp-session", "creds.json"))) getTenant(user);
  }
});

let shuttingDown = false;

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(observerTimer);
  const forcedExit = setTimeout(() => process.exit(1), 8000);
  forcedExit.unref();
  await shutdownTenants().catch(() => undefined);
  server.close(() => {
    clearTimeout(forcedExit);
    process.exit(0);
  });
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
}

module.exports = { app, accounts, getTenant, shutdownTenants };
