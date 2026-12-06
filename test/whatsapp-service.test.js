"use strict";

const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const { Readable } = require("node:stream");
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  WhatsAppService,
  buildConnectionCandidates,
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
  normalizeWhatsAppId,
  parseAuthenticatorAuthorizationCommand,
  parseWhatsAppWebVersion
} = require("../src/whatsapp-service");
const { createInitialData } = require("../src/defaults");
const { JsonStore } = require("../src/store");
const { SecurityObserver } = require("../src/security-observer");
const { createVersionResolver } = require("../src/whatsapp-version");
const testVersionResolver = createVersionResolver({ fetchRegistryVersion: async () => null });

const testRuntimeDir = path.resolve("test-runtime");

test.after(() => {
  fs.rmSync(testRuntimeDir, { recursive: true, force: true });
});

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function settleMessageQueue(service, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await flush();
    if (service.queues.size === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("La cola de mensajes no terminó a tiempo.");
}

function makeStore() {
  const logs = [];
  const data = createInitialData();
  const conversations = data.conversations;
  const processedCommandIds = [];
  return {
    logs,
    data: { ...data, conversations, processedCommandIds },
    snapshot() {
      return structuredClone(this.data);
    },
    addLog: (type, message, details) => logs.push({ type, message, details }),
    save: () => undefined,
    getConversation: (chatId) => ({ ...(conversations[chatId] || {}) }),
    updateConversation: (chatId, patch) => {
      conversations[chatId] = {
        ...(conversations[chatId] || {}),
        ...patch
      };
      return { ...conversations[chatId] };
    },
    findClientByWhatsApp: () => null,
    findQuickReplyByCommand: () => null,
    isCommandMessageProcessed: (id) =>
      processedCommandIds.includes(String(id || "")),
    markCommandMessageProcessed: (id) => {
      const value = String(id || "");
      if (!value || processedCommandIds.includes(value)) return false;
      processedCommandIds.unshift(value);
      return true;
    },
    registerClientFromCommand: () => ({
      client: { id: "cliente-comando" },
      created: true,
      duplicate: false
    }),
    getSettings: () => ({
      shortGreeting: "Hola",
      greetingMessages: ["Catálogo", "Planes", "Ayuda"],
      fallbackReply: "No tengo ese dato."
    }),
    getMedia: () => null,
    findAuthenticatorAccess: JsonStore.prototype.findAuthenticatorAccess,
    createAuthenticatorAccess: JsonStore.prototype.createAuthenticatorAccess
  };
}

function makeFakeBaileys({
  registered = false,
  lidPhone = null,
  logoutNeverResolves = false,
  freshAuthAfterFirstLoad = false,
  latestWaVersion = null,
  latestWaVersionError = null,
  usyncResult = { list: [] }
} = {}) {
  const sockets = [];
  const state = { creds: { registered }, keys: {} };
  let authLoads = 0;

  class FakeUSyncUser {
    withId(id) { this.id = id; return this; }
    withLid(lid) { this.lid = lid; return this; }
    withPhone(phone) { this.phone = phone; return this; }
    withUsername(username) { this.username = username; return this; }
  }

  class FakeUSyncQuery {
    constructor() {
      this.context = "interactive";
      this.protocols = [];
      this.users = [];
    }
    withContext(context) { this.context = context; return this; }
    withContactProtocol() { this.protocols.push("contact"); return this; }
    withLIDProtocol() { this.protocols.push("lid"); return this; }
    withUsernameProtocol() { this.protocols.push("username"); return this; }
    withUser(user) { this.users.push(user); return this; }
  }

  function makeWASocket(config = {}) {
    const ev = new EventEmitter();
    ev.destroy = () => undefined;
    const calls = {
      presence: [],
      sent: [],
      read: [],
      usync: [],
      queries: [],
      ended: 0,
      loggedOut: 0
    };
    const socket = {
      ev,
      calls,
      config,
      ws: { isOpen: true },
      user: { id: "51999888777:12@s.whatsapp.net", name: "Jadrix" },
      signalRepository: {
        lidMapping: {
          getPNForLID: async () => lidPhone
        }
      },
      presenceSubscribe: async () => undefined,
      query: async (node) => {
        calls.queries.push(node);
        return { tag: "iq", attrs: { type: "result" } };
      },
      sendPresenceUpdate: async (type, jid) => calls.presence.push({ type, jid }),
      sendMessage: async (jid, content) => {
        calls.sent.push({ jid, content });
        return { key: { id: "sent-1" } };
      },
      readMessages: async (keys) => calls.read.push(keys),
      executeUSyncQuery: async (query) => {
        calls.usync.push(query);
        return typeof usyncResult === "function"
          ? usyncResult(query)
          : usyncResult;
      },
      end: async () => {
        calls.ended += 1;
      },
      logout: async () => {
        calls.loggedOut += 1;
        if (logoutNeverResolves) {
          return new Promise(() => undefined);
        }
      }
    };
    sockets.push(socket);
    return socket;
  }

  return {
    module: {
      default: makeWASocket,
      Browsers: {
        ubuntu: (name) => ["Ubuntu", name, "1.0"],
        macOS: (name) => ["Mac OS", name, "14.4.1"],
        windows: (name) => ["Windows", name, "10.0.22631"]
      },
      DisconnectReason: {
        loggedOut: 401,
        forbidden: 403,
        connectionLost: 408,
        multideviceMismatch: 411,
        connectionClosed: 428,
        connectionReplaced: 440,
        badSession: 500,
        unavailableService: 503,
        restartRequired: 515
      },
      USyncQuery: FakeUSyncQuery,
      USyncUser: FakeUSyncUser,
      fetchLatestWaWebVersion: latestWaVersion || latestWaVersionError
        ? async () => {
            if (latestWaVersionError) throw latestWaVersionError;
            return { version: latestWaVersion, isLatest: true };
          }
        : undefined,
      useMultiFileAuthState: async () => {
        authLoads += 1;
        if (freshAuthAfterFirstLoad && authLoads > 1) {
          state.creds.registered = false;
        }
        return {
          state,
          saveCreds: async () => undefined
        };
      },
      jidNormalizedUser: (jid) => jid.replace(/:\d+@/, "@"),
      getContentType: (content) => Object.keys(content || {})[0],
      downloadContentFromMessage: async () =>
        Readable.from([Buffer.from("imagen-recibida")])
    },
    sockets,
    state
  };
}

function makeService(fake, options = {}) {
  return new WhatsAppService({
    store: options.store || makeStore(),
    sessionDir:
      options.sessionDir || path.join(testRuntimeDir, "whatsapp-session"),
    mediaDir: options.mediaDir || path.join(testRuntimeDir, "media"),
    ai: options.ai || null,
    authenticator: options.authenticator || null,
    reserveAuthenticatorSession: options.reserveAuthenticatorSession || null,
    releaseAuthenticatorSession: options.releaseAuthenticatorSession || null,
    onAuthenticatorEmission: options.onAuthenticatorEmission || null,
    adminOnly: options.adminOnly || false,
    baileysLoader: async () => fake.module,
    versionResolver: options.versionResolver || testVersionResolver,
    qrEncoder: async (value) => `data:image/png;base64,${value}`,
    sleepFn: async () => undefined,
    readyTimeoutMs: options.readyTimeoutMs,
    logoutTimeoutMs: options.logoutTimeoutMs,
    qrWaitTimeoutMs: options.qrWaitTimeoutMs,
    healthCheckIntervalMs: options.healthCheckIntervalMs,
    healthCheckTimeoutMs: options.healthCheckTimeoutMs,
    sendTimeoutMs: options.sendTimeoutMs,
    contactCacheMaxKeys: options.contactCacheMaxKeys
  });
}

test("la demora humana crece con el texto y respeta sus límites", () => {
  const short = calculateHumanDelay("Hola", {
    minimum: 900,
    maximum: 4200,
    random: () => 0
  });
  const long = calculateHumanDelay("x".repeat(300), {
    minimum: 900,
    maximum: 4200,
    random: () => 0
  });
  assert.equal(short, 900);
  assert.ok(long > short);
  assert.ok(long <= 4200);
});

test("normaliza números para el identificador WebSocket de WhatsApp", () => {
  assert.equal(
    normalizeWhatsAppId("999 888 777"),
    "51999888777@s.whatsapp.net"
  );
  assert.equal(
    normalizeWhatsAppId("51999888777"),
    "51999888777@s.whatsapp.net"
  );
  assert.equal(
    normalizeWhatsAppId("51999888777:12@s.whatsapp.net"),
    "51999888777@s.whatsapp.net"
  );
});

test("extrae texto aunque WhatsApp lo envíe como mensaje efímero", () => {
  assert.equal(
    extractMessageBody({
      ephemeralMessage: {
        message: { extendedTextMessage: { text: "¿Cuánto cuesta Claude?" } }
      }
    }),
    "¿Cuánto cuesta Claude?"
  );
});

test("extrae la referencia del anuncio que WhatsApp adjunta al mensaje", () => {
  const referral = extractAdReferral({
    ephemeralMessage: {
      message: {
        extendedTextMessage: {
          text: "¿Cuál es el proceso de activación?",
          contextInfo: {
            externalAdReply: {
              title: "Jadrix Servis.",
              body: "POTENCIA TU PRODUCTIVIDAD CON CHATGPT",
              sourceId: "meta-ad-123",
              sourceUrl: "https://www.instagram.com/p/chatgpt",
              ctwaClid: "click-unico-no-persistente"
            }
          }
        }
      }
    }
  });

  assert.deepEqual(referral, {
    title: "Jadrix Servis.",
    body: "POTENCIA TU PRODUCTIVIDAD CON CHATGPT",
    sourceId: "meta-ad-123",
    sourceUrl: "https://www.instagram.com/p/chatgpt",
    ref: "",
    sourceType: "",
    sourceApp: "",
    ctwaClid: "click-unico-no-persistente"
  });
});

test("formatea el código 2FA sin incluir el correo ni datos innecesarios", () => {
  const message = formatAuthenticatorCodeMessage({
    service: "ChatGPT Plus",
    email: "privado@correo.test",
    code: "177525",
    secondsRemaining: 27
  });
  assert.match(message, /Código de ChatGPT Plus/);
  assert.match(message, /177525/);
  assert.match(message, /27 segundos/);
  assert.doesNotMatch(message, /privado@correo\.test/);
});

test("reconoce el comando de autorización, un correo válido y una urgencia 2FA", () => {
  assert.equal(
    parseAuthenticatorAuthorizationCommand("/codigo gpt04"),
    "/gpt04"
  );
  assert.equal(
    parseAuthenticatorAuthorizationCommand(" /CODIGO /GPT_04 "),
    "/gpt_04"
  );
  assert.equal(parseAuthenticatorAuthorizationCommand("/codigo"), null);
  assert.equal(extractValidEmail(" Cuenta.04@Correo.com "), "cuenta.04@correo.com");
  assert.equal(extractValidEmail("correo-incompleto@"), null);
  assert.equal(
    isUrgentAuthenticatorRequest("Necesito el código 2FA con urgencia"),
    true
  );
  assert.equal(isUrgentAuthenticatorRequest("Quiero ver los precios"), false);
});

test("lee el código de desconexión que entrega WhatsApp", () => {
  assert.equal(
    getDisconnectStatusCode({ output: { statusCode: 515 } }),
    515
  );
  assert.equal(getDisconnectStatusCode(new Error("sin código")), null);
});

test("usa el perfil Mac OS con Chrome compatible con WhatsApp", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const service = makeService(fake);
  await service.initialize();

  assert.deepEqual(
    compatibleBrowserProfile(fake.module.Browsers),
    ["Mac OS", "Chrome", "14.4.1"]
  );
  assert.deepEqual(
    fake.sockets[0].config.browser,
    ["Mac OS", "Chrome", "14.4.1"]
  );
});

test("valida la versión de WhatsApp Web y crea perfiles alternativos", () => {
  const fake = makeFakeBaileys();
  assert.deepEqual(
    parseWhatsAppWebVersion("2,3000,1044006379"),
    [2, 3000, 1044006379]
  );
  assert.deepEqual(
    parseWhatsAppWebVersion([2, 3000, 1044006379]),
    [2, 3000, 1044006379]
  );
  assert.equal(parseWhatsAppWebVersion("versión inválida"), null);
  assert.equal(
    formatWhatsAppWebVersion([2, 3000, 1044006379]),
    "2.3000.1044006379"
  );

  const candidates = buildConnectionCandidates({
    Browsers: fake.module.Browsers,
    liveVersion: [2, 3000, 1057000000]
  });
  assert.deepEqual(candidates[0].version, [2, 3000, 1057000000]);
  assert.equal(candidates[0].browserLabel, "Mac OS/Chrome");
  assert.deepEqual(candidates[1].version, [2, 3000, 1057000000]);
  assert.equal(candidates[1].browserLabel, "Windows/Chrome");
});

test("usa la versión Web obtenida en vivo antes de solicitar el QR", async () => {
  const fake = makeFakeBaileys({
    latestWaVersion: [2, 3000, 1057000000]
  });
  const service = makeService(fake);
  await service.initialize();

  assert.deepEqual(
    fake.sockets[0].config.version,
    [2, 3000, 1057000000]
  );
  assert.match(service.getStatus().webVersion, /2\.3000\.1057000000/);
  await service.shutdown();
});

test("usa una revisión reciente de respaldo si la consulta en vivo falla", async () => {
  const fake = makeFakeBaileys({
    latestWaVersionError: new Error("consulta bloqueada")
  });
  const service = makeService(fake);
  await service.initialize();

  assert.deepEqual(
    fake.sockets[0].config.version,
    [2, 3000, 1056616254]
  );
  assert.ok(
    service.store.logs.some((item) =>
      item.message.includes("respaldo compatible")
    )
  );
  await service.shutdown();
});

test("descarta las revisiones obsoletas aunque el registro oficial esté atrasado", () => {
  const candidates = buildConnectionCandidates({
    liveVersion: [2, 3000, 1043857760],
    savedVersion: [2, 3000, 1044006379]
  });
  assert.equal(candidates.length, 2);
  assert.ok(candidates.every(candidate => candidate.version[2] === 1056616254));
});

test("guarda la versión conectada y la reutiliza tras un reinicio con HTTP 429", async () => {
  const sessionDir = path.join(testRuntimeDir, "version-recovery");
  const fake = makeFakeBaileys({ registered: true, latestWaVersion: [2, 3000, 1058000000] });
  const service = makeService(fake, { sessionDir });
  await service.initialize();
  fake.sockets[0].ev.emit("connection.update", { connection: "open" });
  await flush();
  await service.shutdown();
  const later = makeFakeBaileys({ registered: true });
  later.module.fetchLatestWaWebVersion = async () => ({ isLatest: false, error: { message: "HTTP 429" } });
  const restored = makeService(later, { sessionDir, adminOnly: true });
  await restored.initialize();
  assert.deepEqual(later.sockets[0].config.version, [2, 3000, 1058000000]);
  assert.equal(later.sockets[0].calls.loggedOut, 0);
  assert.ok(restored.store.logs.some(log => log.message.includes("HTTP 429")));
  await restored.shutdown();
});

test("identifica únicamente el volcado sensible Closing session", () => {
  assert.equal(
    isSensitiveSignalSessionDump(["Closing session:", { privateKey: "oculta" }]),
    true
  );
  assert.equal(
    isSensitiveSignalSessionDump(["WhatsApp conectado", { phone: "51999" }]),
    false
  );
});

test("el QR aceptado termina en estado conectado", async () => {
  const fake = makeFakeBaileys();
  const service = makeService(fake);
  await service.initialize();
  const socket = fake.sockets[0];

  socket.ev.emit("connection.update", {
    connection: "connecting",
    qr: "codigo-qr"
  });
  await flush();
  assert.equal(service.getStatus().state, "qr");
  assert.match(service.getStatus().qrDataUrl, /codigo-qr/);

  fake.state.creds.registered = true;
  socket.ev.emit("creds.update", { registered: true });
  await flush();
  assert.equal(service.getStatus().state, "authenticated");
  assert.equal(service.getStatus().qrDataUrl, null);

  socket.ev.emit("connection.update", { connection: "open" });
  await flush();
  assert.equal(service.getStatus().state, "ready");
  assert.equal(service.getStatus().ready, true);
  assert.equal(service.getStatus().phone, "51999888777");
});

test("restaura sesiones QR con identidad aunque registered permanezca false", async () => {
  const fake = makeFakeBaileys();
  fake.state.creds.me = { id: "51999888777:12@s.whatsapp.net" };
  const service = makeService(fake);
  await service.initialize();
  assert.equal(service.getStatus().state, "authenticated");
  assert.ok(service.readyWatchdog);
  assert.equal(service.qrWatchdog, null);
  await service.shutdown();
});

test("guardar credenciales después de open no desactiva una conexión válida", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const service = makeService(fake);
  await service.initialize();
  const socket = fake.sockets[0];
  // Baileys emits these together on every successful reconnect.
  socket.ev.emit("creds.update", { me: socket.user });
  socket.ev.emit("connection.update", { connection: "open" });
  await flush();
  socket.ev.emit("creds.update", { nextPreKeyId: 42 });
  await flush();
  assert.equal(service.getStatus().ready, true);
  assert.equal(service.getStatus().state, "ready");
  assert.equal(service.readyWatchdog, null);
  await service.sendText("51911112222", "Respuesta de prueba");
  assert.equal(socket.calls.sent.length, 1);
  await service.shutdown();
});

test("recupera Stream Errored (ack) 500 con la misma sesión QR y sin cerrar sesión", async () => {
  const fake = makeFakeBaileys();
  fake.state.creds.me = { id: "51999888777:12@s.whatsapp.net" };
  const service = makeService(fake);
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("connection.update", { connection: "open" });
  await flush();
  socket.ev.emit("connection.update", { connection: "close", lastDisconnect: {
    error: { message: "Stream Errored (ack)", output: { statusCode: 500 } }
  } });
  socket.ev.emit("creds.update", { me: socket.user });
  await flush();
  assert.equal(service.getStatus().state, "reconnecting");
  assert.equal(service.getStatus().ready, false);
  assert.equal(service.readyWatchdog, null);
  await new Promise(resolve => setTimeout(resolve, 3150));
  assert.equal(fake.sockets.length, 2);
  assert.equal(socket.calls.loggedOut, 0);
  assert.deepEqual(fake.sockets[1].config.browser, socket.config.browser);
  assert.equal(fake.state.creds.registered, false);
  assert.ok(fake.state.creds.me.id);
  fake.sockets[1].ev.emit("connection.update", { connection: "open" });
  await flush();
  assert.equal(service.getStatus().ready, true);
  await service.shutdown();
});

test("solo una revocación explícita detiene la recuperación y una actualización tardía no la oculta", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const service = makeService(fake);
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("connection.update", { connection: "open" });
  await flush();
  socket.ev.emit("connection.update", { connection: "close", lastDisconnect: {
    error: { output: { statusCode: 401 } }
  } });
  socket.ev.emit("creds.update", { nextPreKeyId: 50 });
  await flush();
  assert.equal(service.getStatus().state, "auth_failure");
  assert.equal(service.reconnectTimer, null);
  assert.equal(service.healthTimer, null);
  assert.equal(service.readyWatchdog, null);
  assert.equal(socket.calls.loggedOut, 0);
  await service.shutdown();
});

test("comprueba conexiones inactivas sin enviar mensajes y detiene las comprobaciones al apagar", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const service = makeService(fake, { healthCheckIntervalMs: 20 });
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("connection.update", { connection: "open" });
  await new Promise(resolve => setTimeout(resolve, 65));
  assert.ok(socket.calls.queries.length > 0);
  assert.equal(socket.calls.sent.length, 0);
  assert.equal(service.getStatus().ready, true);
  assert.ok(service.getStatus().lastHealthCheckAt);
  assert.equal(fake.sockets.length, 1);
  await service.shutdown();
  const count = socket.calls.queries.length;
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(socket.calls.queries.length, count);
  assert.equal(service.healthTimer, null);
});

test("detecta el transporte cerrado aunque el panel todavía diga conectado", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const service = makeService(fake);
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("connection.update", { connection: "open" });
  await flush();
  socket.ws.isOpen = false;
  const check = await service.checkConnectionHealth();
  assert.equal(check.retryScheduled, true);
  assert.equal(service.getStatus().ready, false);
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal(fake.sockets.length, 2);
  assert.equal(socket.calls.loggedOut, 0);
  await service.shutdown();
});

test("tolera un fallo de comprobación aislado y recupera tras dos fallos consecutivos", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const service = makeService(fake, { healthCheckTimeoutMs: 10 });
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("connection.update", { connection: "open" });
  await flush();
  const workingQuery = socket.query;
  let calls = 0;
  socket.query = () => { calls += 1; return new Promise(() => {}); };
  await Promise.all([service.checkConnectionHealth(), service.checkConnectionHealth()]);
  assert.equal(calls, 1);
  assert.equal(service.getStatus().ready, true);
  socket.query = workingQuery;
  assert.equal((await service.checkConnectionHealth()).healthy, true);
  assert.equal(service.getStatus().healthFailures, 0);
  socket.query = () => new Promise(() => {});
  await service.checkConnectionHealth();
  assert.equal((await service.checkConnectionHealth()).retryScheduled, true);
  assert.equal(service.getStatus().ready, false);
  assert.ok(service.reconnectTimer);
  await service.shutdown();
  assert.equal(service.reconnectTimer, null);
});

test("una comprobación antigua no altera la conexión nueva", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const service = makeService(fake);
  await service.initialize();
  const first = fake.sockets[0];
  first.ev.emit("connection.update", { connection: "open" });
  await flush();
  let resolveOld;
  first.query = () => new Promise(resolve => { resolveOld = resolve; });
  const oldCheck = service.checkConnectionHealth();
  await service.restart();
  fake.sockets[1].ev.emit("connection.update", { connection: "open" });
  await flush();
  resolveOld({ tag: "iq" });
  assert.equal((await oldCheck).skipped, true);
  assert.equal(service.getStatus().ready, true);
  assert.equal(service.getStatus().lastHealthCheckAt, null);
  assert.equal(service.reconnectTimer, null);
  await service.shutdown();
});

test("un envío bloqueado libera la operación y recupera sin repetir el mensaje", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const service = makeService(fake, { sendTimeoutMs: 10 });
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("connection.update", { connection: "open" });
  await flush();
  let attempts = 0;
  socket.sendMessage = () => { attempts += 1; return new Promise(() => {}); };
  await assert.rejects(service.sendText("51911112222", "Aviso"), { code: "OPERATION_TIMEOUT" });
  assert.equal(service.getStatus().ready, false);
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal(attempts, 1);
  assert.equal(socket.calls.loggedOut, 0);
  fake.sockets[1].ev.emit("connection.update", { connection: "open" });
  await flush();
  await service.sendText("51911112222", "Nuevo mensaje");
  assert.equal(fake.sockets[1].calls.sent.length, 1);
  await service.shutdown();
});

test("no pierde una reconexión que falla antes de terminar el reinicio", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const create = fake.module.default;
  fake.module.default = config => {
    const socket = create(config);
    if (fake.sockets.length === 2) queueMicrotask(() => socket.ev.emit("connection.update", {
      connection: "close", lastDisconnect: { error: { output: { statusCode: 515 } } }
    }));
    return socket;
  };
  const service = makeService(fake);
  await service.initialize();
  await service.restart();
  await flush();
  assert.ok(service.reconnectTimer);
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal(fake.sockets.length, 3);
  await service.shutdown();
});

test("un fallo temporal al iniciar se vuelve a intentar automáticamente", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const service = makeService(fake);
  let loads = 0;
  service.baileysLoader = async () => {
    if (++loads === 1) throw new Error("Fallo temporal de carga");
    return fake.module;
  };
  await assert.rejects(service.initialize(), /Fallo temporal/);
  await new Promise(resolve => setTimeout(resolve, 3150));
  assert.equal(fake.sockets.length, 1);
  assert.equal(service.getStatus().state, "authenticated");
  await service.shutdown();
});

test("el reinicio requerido después del QR abre un socket nuevo y termina conectado", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const service = makeService(fake);
  await service.initialize();
  const firstSocket = fake.sockets[0];
  firstSocket.ev.emit("connection.update", {
    connection: "close",
    lastDisconnect: { error: { output: { statusCode: 515 } } }
  });
  await flush();
  assert.equal(service.getStatus().state, "reconnecting");
  assert.equal(service.getStatus().loadingPercent, 85);
  assert.equal(service.getStatus().error, null);

  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal(firstSocket.calls.ended, 1);
  assert.equal(fake.sockets.length, 2);
  const secondSocket = fake.sockets[1];
  secondSocket.ev.emit("connection.update", { connection: "open" });
  await flush();
  assert.equal(service.getStatus().state, "ready");
  assert.equal(service.getStatus().ready, true);
});

test("el error 405 aplica el perfil compatible y conserva la sesión", async () => {
  const fake = makeFakeBaileys({
    registered: true,
    latestWaVersion: [2, 3000, 1044006379]
  });
  const service = makeService(fake, {
    sessionDir: path.join(testRuntimeDir, "error-405-session"),
    mediaDir: path.join(testRuntimeDir, "error-405-media")
  });
  await service.initialize();
  const firstSocket = fake.sockets[0];

  firstSocket.ev.emit("connection.update", {
    connection: "close",
    lastDisconnect: {
      error: {
        message: "Connection Failure",
        output: { statusCode: 405 }
      }
    }
  });
  await flush();

  assert.equal(service.getStatus().state, "reconnecting");
  assert.equal(service.getStatus().waState, "405");
  assert.match(service.getStatus().loadingMessage, /Windows\/Chrome/i);
  assert.match(service.getStatus().error, /sin borrar la sesión ni tus clientes/i);
  assert.equal(fake.state.creds.registered, true);

  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal(firstSocket.calls.loggedOut, 0);
  assert.equal(firstSocket.calls.ended, 1);
  assert.equal(fake.sockets.length, 2);
  assert.deepEqual(
    fake.sockets[1].config.version,
    firstSocket.config.version
  );
  assert.deepEqual(
    fake.sockets[1].config.browser,
    ["Windows", "Chrome", "10.0.22631"]
  );
  await service.shutdown();
});

test("el error 500 de compatibilidad prueba otro perfil sin borrar la sesión", async () => {
  const fake = makeFakeBaileys({
    registered: true,
    latestWaVersion: [2, 3000, 1044006379]
  });
  const service = makeService(fake, {
    sessionDir: path.join(testRuntimeDir, "error-500-session"),
    mediaDir: path.join(testRuntimeDir, "error-500-media")
  });
  await service.initialize();
  const firstSocket = fake.sockets[0];

  firstSocket.ev.emit("connection.update", {
    connection: "close",
    lastDisconnect: {
      error: {
        message: "Bad session",
        output: { statusCode: 500 }
      }
    }
  });
  await flush();

  assert.equal(service.getStatus().state, "reconnecting");
  assert.equal(service.getStatus().waState, "500");
  assert.match(service.getStatus().error, /sin borrar tus credenciales/i);
  assert.equal(fake.state.creds.registered, true);

  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal(firstSocket.calls.loggedOut, 0);
  assert.equal(firstSocket.calls.ended, 1);
  assert.equal(fake.sockets.length, 2);
  assert.deepEqual(fake.sockets[1].config.browser, ["Windows", "Chrome", "10.0.22631"]);
  await service.shutdown();
});

test("limita la caché de contactos y conserva el último identificador", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const service = makeService(fake, {
    contactCacheMaxKeys: 3,
    sessionDir: path.join(testRuntimeDir, "contact-cache-session"),
    mediaDir: path.join(testRuntimeDir, "contact-cache-media")
  });
  await service.initialize();
  const socket = fake.sockets[0];

  socket.ev.emit("contacts.upsert", [
    { id: "51911110001@s.whatsapp.net", notify: "Uno" },
    { id: "51911110002@s.whatsapp.net", notify: "Dos" },
    { id: "51911110003@s.whatsapp.net", notify: "Tres" },
    { id: "51911110004@s.whatsapp.net", notify: "Cuatro" },
    { id: "51911110005@s.whatsapp.net", notify: "Cinco" }
  ]);
  await flush();

  assert.ok(service.contactsByIdentity.size <= 3);
  assert.equal(service.contactsByIdentity.get("phone:51911110005")?.notify, "Cinco");
  await service.shutdown();
});

test("si CONNECTING no entrega QR, cambia de perfil automáticamente", async () => {
  const fake = makeFakeBaileys({
    latestWaVersion: [2, 3000, 1044006379]
  });
  const service = makeService(fake, {
    sessionDir: path.join(testRuntimeDir, "qr-watchdog-session"),
    mediaDir: path.join(testRuntimeDir, "qr-watchdog-media"),
    qrWaitTimeoutMs: 15
  });
  await service.initialize();

  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (fake.sockets.length >= 2) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  assert.ok(fake.sockets.length >= 2);
  assert.deepEqual(
    fake.sockets[1].config.browser,
    ["Windows", "Chrome", "10.0.22631"]
  );
  assert.ok(
    service.store.logs.some((item) =>
      item.message.includes("no entregó el QR")
    )
  );
  await service.shutdown();
});

test("Forzar conexión reabre el socket sin borrar las credenciales", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const service = makeService(fake);
  await service.initialize();
  const firstSocket = fake.sockets[0];
  const result = await service.forceReadyProbe();

  assert.equal(result.restarted, true);
  assert.equal(firstSocket.calls.ended, 1);
  assert.equal(firstSocket.calls.loggedOut, 0);
  assert.equal(fake.sockets.length, 2);
  assert.equal(fake.state.creds.registered, true);
});

test("Cerrar sesión no se bloquea si logout no responde y genera un QR nuevo", async () => {
  const dataDir = path.join(testRuntimeDir, "reset-hanging-data");
  const sessionDir = path.join(dataDir, "whatsapp-session");
  const databasePath = path.join(dataDir, "jadrixservs-v4.json");
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(databasePath, '{"clientes":["conservar"]}');
  fs.writeFileSync(
    path.join(sessionDir, "creds.json"),
    JSON.stringify({ registered: true })
  );
  const fake = makeFakeBaileys({
    registered: true,
    logoutNeverResolves: true,
    freshAuthAfterFirstLoad: true
  });
  const service = makeService(fake, {
    sessionDir,
    mediaDir: path.join(testRuntimeDir, "reset-hanging-media"),
    logoutTimeoutMs: 20
  });
  await service.initialize();
  const firstSocket = fake.sockets[0];

  const result = await service.resetSession();

  assert.equal(result.reset, true);
  assert.equal(result.remoteLogoutCompleted, false);
  assert.equal(firstSocket.calls.loggedOut, 1);
  assert.equal(firstSocket.calls.ended, 1);
  assert.deepEqual(fs.readdirSync(sessionDir), []);
  assert.equal(
    fs.readFileSync(databasePath, "utf8"),
    '{"clientes":["conservar"]}'
  );
  assert.equal(fake.sockets.length, 2);

  fake.sockets[1].ev.emit("connection.update", {
    connection: "connecting",
    qr: "qr-despues-del-cierre"
  });
  await flush();

  assert.equal(service.getStatus().state, "qr");
  assert.match(service.getStatus().qrDataUrl, /qr-despues-del-cierre/);
  await service.shutdown();
});

test("la recuperación de una sesión vinculada continúa después de dos intentos", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const service = makeService(fake, {
    sessionDir: path.join(testRuntimeDir, "unlimited-recovery-session"),
    mediaDir: path.join(testRuntimeDir, "unlimited-recovery-media"),
    readyTimeoutMs: 15
  });
  await service.initialize();

  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (service.getStatus().recoveryAttempts >= 3) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  assert.ok(service.getStatus().recoveryAttempts >= 3);
  assert.ok(fake.sockets.length >= 4);
  assert.notEqual(service.getStatus().state, "stalled");
  await service.shutdown();
});

test("descarta sincronizaciones solicitadas y no las trata como mensajes nuevos", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const service = makeService(fake);
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("messages.upsert", {
    type: "notify",
    requestId: "history-request",
    messages: [
      {
        key: { remoteJid: "51999888777@s.whatsapp.net", fromMe: false },
        message: { conversation: "Mensaje inyectado" }
      }
    ]
  });
  await flush();

  assert.equal(socket.calls.read.length, 0);
  assert.equal(socket.calls.sent.length, 0);
  assert.ok(service.store.logs.some((item) => item.type === "security"));
});

test("el Bot Dicloak responde grupos recientes entregados como append", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const service = makeService(fake, {
    adminOnly: true,
    sessionDir: path.join(testRuntimeDir, "dicloak-append-session"),
    mediaDir: path.join(testRuntimeDir, "dicloak-append-media")
  });
  service.setDicloakAdminService({
    handle: async ({ body, reply }) => {
      if (body === "ID DICLOAK") await reply("ID de este grupo: 120363000000000000@g.us");
    }
  });
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("connection.update", { connection: "open" });
  await flush();

  socket.ev.emit("messages.upsert", {
    type: "append",
    messages: [{
      key: {
        id: "dicloak-append-id",
        remoteJid: "120363000000000000@g.us",
        participant: "51918511721@s.whatsapp.net",
        fromMe: false
      },
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: { conversation: "ID DICLOAK" }
    }]
  });
  await settleMessageQueue(service);

  assert.deepEqual(socket.calls.sent.map((item) => item.content.text), [
    "ID de este grupo: 120363000000000000@g.us"
  ]);
  assert.ok(service.store.logs.some((item) => item.message.includes("Mensaje de grupo recibido")));
});

test("un mensaje entrante real envía la bienvenida una sola vez en tres mensajes", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const service = makeService(fake, {
    sessionDir: path.join(testRuntimeDir, "incoming-session"),
    mediaDir: path.join(testRuntimeDir, "incoming-media")
  });
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("connection.update", { connection: "open" });
  await flush();

  const key = {
    remoteJid: "100000000000@lid",
    remoteJidAlt: "51911112222@s.whatsapp.net",
    fromMe: false
  };
  socket.ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        key,
        pushName: "Ana",
        message: { conversation: "Hola, vi su anuncio" }
      }
    ]
  });
  socket.ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        key: {
          remoteJid: key.remoteJidAlt,
          remoteJidAlt: key.remoteJid,
          fromMe: false
        },
        pushName: "Ana",
        message: { conversation: "¿Qué incluye?" }
      }
    ]
  });
  await settleMessageQueue(service);

  assert.deepEqual(
    socket.calls.sent.map((item) => item.content.text),
    ["Catálogo", "Planes", "Ayuda"]
  );
  assert.equal(
    socket.calls.presence.filter((item) => item.type === "composing").length,
    3
  );
  assert.equal(socket.calls.read.length, 1);
  assert.equal(socket.calls.sent.length, 3);
});

test("un contacto de anuncio recibe la secuencia específica detectada por externalAdReply", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const store = makeStore();
  store.getSettings = () => ({
    welcomeRoutingMode: "smart",
    greetingMessages: ["General 1", "General 2", "General 3"],
    countryGreetings: [],
    adGreetings: [
      {
        id: "anuncio-chatgpt",
        name: "ChatGPT Personal",
        enabled: true,
        matchTerms: ["POTENCIA TU PRODUCTIVIDAD CON CHATGPT"],
        messages: ["Anuncio 1", "Anuncio 2", "Anuncio 3"]
      }
    ]
  });
  const service = makeService(fake, {
    store,
    sessionDir: path.join(testRuntimeDir, "ad-incoming-session"),
    mediaDir: path.join(testRuntimeDir, "ad-incoming-media")
  });
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("connection.update", { connection: "open" });
  await flush();

  socket.ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        key: {
          id: "ad-message-1",
          remoteJid: "51922223333@s.whatsapp.net",
          fromMe: false
        },
        pushName: "Cliente anuncio",
        message: {
          extendedTextMessage: {
            text: "¿Cuál es el proceso de activación?",
            contextInfo: {
              externalAdReply: {
                title: "Jadrix Servis.",
                body: "POTENCIA TU PRODUCTIVIDAD CON CHATGPT",
                sourceId: "meta-ad-chatgpt"
              }
            }
          }
        }
      }
    ]
  });
  await settleMessageQueue(service);

  assert.deepEqual(
    socket.calls.sent.map((item) => item.content.text),
    ["Anuncio 1", "Anuncio 2", "Anuncio 3"]
  );
  assert.equal(
    store.data.conversations["51922223333@s.whatsapp.net"].welcomeAdGreetingId,
    "anuncio-chatgpt"
  );
  assert.equal(
    store.data.conversations["51922223333@s.whatsapp.net"].lastAdSourceId,
    "meta-ad-chatgpt"
  );
});

test("un contacto de anuncio recibe el audio configurado como nota de voz", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const store = makeStore();
  const mediaDirectory = path.join(testRuntimeDir, "ad-audio-media");
  fs.mkdirSync(mediaDirectory, { recursive: true });
  const audioPath = path.join(mediaDirectory, "producto-antiguo.ogg");
  fs.writeFileSync(audioPath, Buffer.from("OggS-audio-de-prueba"));
  store.getSettings = () => ({
    welcomeRoutingMode: "smart",
    greetingMessages: ["General"],
    countryGreetings: [],
    adGreetings: [
      {
        id: "anuncio-producto-antiguo",
        name: "Producto antiguo",
        enabled: true,
        matchTerms: ["META-AD-PRODUCTO-ANTIGUO"],
        sequence: [
          {
            id: "mensaje-producto-antiguo",
            text: "Gracias por escribirnos. Escucha esta información.",
            image: null,
            audio: { path: audioPath, mimetype: "audio/ogg; codecs=opus" }
          }
        ]
      }
    ]
  });
  const service = makeService(fake, {
    store,
    sessionDir: path.join(testRuntimeDir, "ad-audio-session"),
    mediaDir: mediaDirectory
  });
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("connection.update", { connection: "open" });
  await flush();

  socket.ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        key: {
          id: "ad-audio-message-1",
          remoteJid: "51922224444@s.whatsapp.net",
          fromMe: false
        },
        message: {
          extendedTextMessage: {
            text: "Hola, quiero este producto",
            contextInfo: {
              externalAdReply: {
                title: "Producto antiguo",
                body: "META-AD-PRODUCTO-ANTIGUO",
                sourceId: "meta-ad-antiguo"
              }
            }
          }
        }
      }
    ]
  });
  await settleMessageQueue(service);

  assert.equal(socket.calls.sent.length, 2, JSON.stringify(store.logs));
  assert.ok(Buffer.isBuffer(socket.calls.sent[0].content.audio));
  assert.equal(socket.calls.sent[0].content.ptt, true);
  assert.equal(
    socket.calls.sent[1].content.text,
    "Gracias por escribirnos. Escucha esta información."
  );
});

test("una bienvenida envía la imagen y el primer texto dentro de la misma burbuja", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const store = makeStore();
  const mediaDirectory = path.join(testRuntimeDir, "welcome-sequence-media");
  fs.mkdirSync(mediaDirectory, { recursive: true });
  const imagePath = path.join(mediaDirectory, "bienvenida.png");
  fs.writeFileSync(imagePath, Buffer.from("imagen-de-prueba"));
  store.getSettings = () => ({
    welcomeRoutingMode: "general",
    greetingMessages: ["Oferta visual", "¿Qué producto deseas?"],
    greetingSequence: [
      {
        id: "welcome-visual-1",
        text: "Oferta visual",
        image: { path: imagePath }
      },
      {
        id: "welcome-visual-2",
        text: "¿Qué producto deseas?",
        image: null
      }
    ],
    countryGreetings: [],
    adGreetings: []
  });
  const service = makeService(fake, {
    store,
    sessionDir: path.join(testRuntimeDir, "welcome-sequence-session"),
    mediaDir: mediaDirectory
  });
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("connection.update", { connection: "open" });
  await flush();

  socket.ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        key: {
          id: "welcome-visual-incoming-1",
          remoteJid: "51955556666@s.whatsapp.net",
          fromMe: false
        },
        message: { conversation: "Hola" }
      }
    ]
  });
  await settleMessageQueue(service);

  assert.equal(socket.calls.sent.length, 2);
  assert.ok(Buffer.isBuffer(socket.calls.sent[0].content.image));
  assert.equal(socket.calls.sent[0].content.caption, "Oferta visual");
  assert.equal(
    socket.calls.sent[1].content.text,
    "¿Qué producto deseas?"
  );
});

test("la respuesta de un cliente registrado queda sin leer y no activa la bienvenida", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const store = makeStore();
  let identifiers = [];
  store.findClientByWhatsApp = (...values) => {
    identifiers = values;
    return { id: "cliente-1" };
  };
  const service = makeService(fake, {
    store,
    sessionDir: path.join(testRuntimeDir, "registered-session"),
    mediaDir: path.join(testRuntimeDir, "registered-media")
  });
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("connection.update", { connection: "open" });
  await flush();

  socket.ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        key: {
          remoteJid: "200000000000@lid",
          remoteJidAlt: "51933334444@s.whatsapp.net",
          fromMe: false
        },
        message: { conversation: "Sí, voy a renovar" }
      }
    ]
  });
  await settleMessageQueue(service);

  assert.deepEqual(identifiers, [
    "200000000000@lid",
    "51933334444@s.whatsapp.net"
  ]);
  assert.equal(socket.calls.read.length, 0);
  assert.equal(socket.calls.sent.length, 0);
  assert.equal(
    store.data.conversations["200000000000@lid"].registeredClientId,
    "cliente-1"
  );
});

test("una respuesta de Gemini se envía una vez y marca el mensaje como atendido", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const store = makeStore();
  store.findClientByWhatsApp = () => ({ id: "cliente-ia" });
  const questions = [];
  const ai = {
    isReplyEnabled: () => true,
    answer: async ({ question }) => {
      questions.push(question);
      return "Sí, tenemos soporte durante todo el periodo.";
    },
    getStatus: () => ({ provider: "gemini", replyEnabled: true })
  };
  const service = makeService(fake, {
    store,
    ai,
    sessionDir: path.join(testRuntimeDir, "gemini-incoming-session"),
    mediaDir: path.join(testRuntimeDir, "gemini-incoming-media")
  });
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("connection.update", { connection: "open" });
  await flush();

  const key = {
    id: "gemini-message-1",
    remoteJid: "51933334444@s.whatsapp.net",
    fromMe: false
  };
  socket.ev.emit("messages.upsert", {
    type: "notify",
    messages: [{ key, message: { conversation: "¿Incluye soporte?" } }]
  });
  await settleMessageQueue(service);

  assert.deepEqual(questions, ["¿Incluye soporte?"]);
  assert.deepEqual(
    socket.calls.sent.map((item) => item.content.text),
    ["Sí, tenemos soporte durante todo el periodo."]
  );
  assert.equal(socket.calls.read.length, 1);
  assert.equal(socket.calls.read[0][0].id, "gemini-message-1");
});

test("descarga una captura de pago y registra al cliente después de validarla con Claude", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const store = makeStore();
  const chatId = "51933334444@s.whatsapp.net";
  store.data.conversations[chatId] = {
    welcomeSequenceSentAt: new Date().toISOString(),
    welcomeMessagesSent: 3,
    recentUserMessages: ["Quiero ChatGPT Plus"]
  };
  const registrations = [];
  store.registerClientFromCommand = (payload) => {
    registrations.push(payload);
    return {
      client: {
        id: "cliente-pago-claude",
        product: payload.item.name,
        expiryDate: "2026-09-20"
      },
      created: true,
      duplicate: false
    };
  };
  let receivedImage = "";
  const ai = {
    isReplyEnabled: () => true,
    getStatus: () => ({
      provider: "claude",
      replyEnabled: true,
      autoRegisterPayments: true
    }),
    analyzePaymentReceipt: async ({ imageDataUrl }) => {
      receivedImage = imageDataUrl;
      return {
        isPaymentReceipt: true,
        paymentConfirmed: true,
        confidence: 0.98,
        amount: 10,
        currency: "PEN",
        paymentMethod: "Yape",
        recipientMatchesExpected: true,
        transactionId: "OP-WA-1234"
      };
    },
    answer: async () => "No debe enviarse"
  };
  const service = makeService(fake, {
    store,
    ai,
    sessionDir: path.join(testRuntimeDir, "claude-payment-session"),
    mediaDir: path.join(testRuntimeDir, "claude-payment-media")
  });
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("connection.update", { connection: "open" });
  await flush();

  socket.ev.emit("messages.upsert", {
    type: "notify",
    messages: [{
      key: { id: "pago-claude-1", remoteJid: chatId, fromMe: false },
      pushName: "Ana",
      message: {
        imageMessage: {
          mimetype: "image/png",
          mediaKey: Buffer.from("clave"),
          directPath: "/imagen"
        }
      }
    }]
  });
  await settleMessageQueue(service);

  assert.match(receivedImage, /^data:image\/png;base64,/);
  assert.equal(registrations.length, 1);
  assert.equal(registrations[0].item.name, "ChatGPT Plus");
  assert.equal(registrations[0].registrationSource, "whatsapp-payment-ai");
  assert.match(socket.calls.sent[0].content.text, /Pago reconocido y cliente registrado/);
  assert.equal(socket.calls.read.length, 1);
});

test("un comando enviado por el propietario registra el número alternativo sin responder al chat", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const store = makeStore();
  const registrations = [];
  store.registerClientFromCommand = (payload) => {
    registrations.push(payload);
    return {
      client: { id: "cliente-plan-pro" },
      created: true,
      duplicate: false
    };
  };
  const service = makeService(fake, {
    store,
    sessionDir: path.join(testRuntimeDir, "owner-command-session"),
    mediaDir: path.join(testRuntimeDir, "owner-command-media")
  });
  await service.initialize();
  const socket = fake.sockets[0];

  socket.ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        key: {
          id: "owner-command-1",
          remoteJid: "300000000000@lid",
          remoteJidAlt: "51955556666@s.whatsapp.net",
          fromMe: true
        },
        message: { conversation: "/planpro 30" }
      }
    ]
  });
  await settleMessageQueue(service);

  assert.equal(registrations.length, 1);
  assert.equal(registrations[0].whatsapp, "51955556666");
  assert.equal(registrations[0].item.name, "Plan Pro");
  assert.equal(registrations[0].days, 30);
  assert.equal(registrations[0].command, "/planpro");
  assert.equal(registrations[0].commandMessageId, "owner-command-1");
  assert.equal(socket.calls.sent.length, 0);
  assert.equal(socket.calls.read.length, 0);
});

test("una respuesta rápida adjunta el primer texto a la última imagen y envía el resto una sola vez", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const store = makeStore();
  const mediaDirectory = path.join(testRuntimeDir, "quick-reply-media");
  fs.mkdirSync(mediaDirectory, { recursive: true });
  const firstImage = path.join(mediaDirectory, "primera.png");
  const secondImage = path.join(mediaDirectory, "segunda.jpg");
  fs.writeFileSync(firstImage, Buffer.from("primera"));
  fs.writeFileSync(secondImage, Buffer.from("segunda"));
  const reply = {
    id: "respuesta-diferencia",
    name: "Diferencia",
    command: "/diferencia",
    enabled: true,
    images: [
      { id: "imagen-1", path: firstImage },
      { id: "imagen-2", path: secondImage }
    ],
    texts: ["Primer texto", "Segundo texto"]
  };
  store.findQuickReplyByCommand = (value) =>
    String(value).trim().toLowerCase() === reply.command ? reply : null;
  const service = makeService(fake, {
    store,
    sessionDir: path.join(testRuntimeDir, "quick-reply-session"),
    mediaDir: mediaDirectory
  });
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("connection.update", { connection: "open" });
  await flush();

  const event = {
    type: "notify",
    messages: [
      {
        key: {
          id: "quick-reply-command-1",
          remoteJid: "51955556666@s.whatsapp.net",
          fromMe: true
        },
        message: { conversation: "/DIFERENCIA" }
      }
    ]
  };
  socket.ev.emit("messages.upsert", event);
  await settleMessageQueue(service);

  assert.deepEqual(
    socket.calls.sent.map((entry) => Object.keys(entry.content)[0]),
    ["image", "image", "text"]
  );
  assert.equal(socket.calls.sent[0].content.caption, undefined);
  assert.equal(socket.calls.sent[1].content.caption, "Primer texto");
  assert.equal(socket.calls.sent[2].content.text, "Segundo texto");
  assert.equal(store.isCommandMessageProcessed("quick-reply-command-1"), true);
  assert.ok(
    store.logs.some(
      (entry) =>
        entry.type === "quick-reply" &&
        entry.message.includes("Respuesta rápida enviada")
    )
  );

  socket.ev.emit("messages.upsert", event);
  await settleMessageQueue(service);
  assert.equal(socket.calls.sent.length, 3);
});

test("un cliente no puede ejecutar una respuesta rápida privada", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const store = makeStore();
  let quickReplyLookups = 0;
  store.findQuickReplyByCommand = () => {
    quickReplyLookups += 1;
    return {
      id: "privada",
      command: "/diferencia",
      enabled: true,
      images: [{ path: "no-debe-enviarse.png" }],
      texts: ["No debe enviarse"]
    };
  };
  store.findClientByWhatsApp = () => ({ id: "cliente-registrado" });
  const service = makeService(fake, {
    store,
    sessionDir: path.join(testRuntimeDir, "client-quick-reply-session"),
    mediaDir: path.join(testRuntimeDir, "client-quick-reply-media")
  });
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("connection.update", { connection: "open" });
  await flush();

  socket.ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        key: {
          id: "client-quick-reply-command",
          remoteJid: "51933334444@s.whatsapp.net",
          fromMe: false
        },
        message: { conversation: "/diferencia" }
      }
    ]
  });
  await settleMessageQueue(service);

  assert.equal(quickReplyLookups, 0);
  assert.equal(socket.calls.sent.length, 0);
  assert.equal(store.isCommandMessageProcessed("client-quick-reply-command"), false);
});

test("el propietario autoriza con /codigo gpt04 dentro del chat del cliente", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const store = makeStore();
  let authorization;
  store.authorizeAuthenticatorAccess = (accountId, identity, input) => {
    authorization = { accountId, identity, input };
    return {
      created: true,
      entry: {
        id: "access-gpt04",
        accountId,
        name: input.name,
        ...identity
      }
    };
  };
  const authenticator = {
    findAccountByCommand: (command) =>
      command === "/gpt04"
        ? {
            id: "auth-gpt04",
            name: "GPT04",
            service: "ChatGPT Plus",
            command: "/gpt04"
          }
        : null
  };
  const service = makeService(fake, {
    store,
    authenticator,
    sessionDir: path.join(testRuntimeDir, "owner-authorize-2fa-session"),
    mediaDir: path.join(testRuntimeDir, "owner-authorize-2fa-media")
  });
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("connection.update", { connection: "open" });
  await flush();

  socket.ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        key: {
          id: "owner-authorize-gpt04",
          remoteJid: "720000000000@lid",
          remoteJidUsername: "cliente_gpt04",
          fromMe: true
        },
        message: { conversation: "/codigo gpt04" }
      }
    ]
  });
  await settleMessageQueue(service);

  assert.equal(authorization.accountId, "auth-gpt04");
  assert.equal(authorization.identity.whatsapp, "@cliente_gpt04");
  assert.equal(authorization.identity.whatsappUsername, "@cliente_gpt04");
  assert.equal(authorization.identity.whatsappChatId, "720000000000@lid");
  assert.equal(store.isCommandMessageProcessed("owner-authorize-gpt04"), true);
  assert.equal(socket.calls.sent.length, 0);
  assert.ok(
    store.logs.some((entry) => entry.message.includes("Cliente autorizado"))
  );
});

test("un cliente autorizado por @usuario recibe el código y registra el uso", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const store = makeStore();
  let checkedIdentity;
  let usage;
  store.checkAuthenticatorAccess = (_accountId, identity) => {
    checkedIdentity = identity;
    return {
      allowed: true,
      reason: "ok",
      entry: {
        id: "access-username-gpt04",
        name: "Kevin",
        whatsapp: "@cliente_gpt04"
      }
    };
  };
  store.registerAuthenticatorAccessUsage = (accessId, metadata) => {
    usage = { accessId, metadata };
  };
  const account = {
    id: "auth-gpt04",
    name: "GPT04",
    service: "ChatGPT Plus",
    command: "/gpt04"
  };
  const authenticator = {
    findAccountByCommand: (command) =>
      String(command).toLowerCase() === "/gpt04" ? account : null,
    getFreshCodeByCommand: async () => ({
      ...account,
      code: "481205",
      secondsRemaining: 26,
      waitedMilliseconds: 0
    })
  };
  const service = makeService(fake, {
    store,
    authenticator,
    sessionDir: path.join(testRuntimeDir, "username-authorized-2fa-session"),
    mediaDir: path.join(testRuntimeDir, "username-authorized-2fa-media")
  });
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("connection.update", { connection: "open" });
  await flush();

  socket.ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        key: {
          id: "client-username-gpt04",
          remoteJid: "720000000000@lid",
          remoteJidUsername: "cliente_gpt04",
          fromMe: false
        },
        message: { conversation: "/gpt04" }
      }
    ]
  });
  await settleMessageQueue(service);

  assert.equal(checkedIdentity.whatsappUsername, "@cliente_gpt04");
  assert.equal(checkedIdentity.whatsappChatId, "720000000000@lid");
  assert.equal(usage.accessId, "access-username-gpt04");
  assert.equal(usage.metadata.command, "/gpt04");
  assert.equal(socket.calls.sent.length, 1);
  assert.match(socket.calls.sent[0].content.text, /481205/);
});

test("el observador bloquea el código en silencio antes de generarlo cuando ya existe una sesión", async () => {
  const fake=makeFakeBaileys({registered:true}),store=makeStore();
  store.checkAuthenticatorAccess=()=>({allowed:true,entry:{id:"member001",name:"Prueba",maxSessions:1}});
  const account={id:"auth-test",name:"Prueba",service:"ChatGPT Plus",command:"/prueba"};
  let generated=0;
  const service=makeService(fake,{store,authenticator:{findAccountByCommand:()=>account,getFreshCodeByCommand:async()=>{generated++;return null;}},
    reserveAuthenticatorSession:()=>({allowed:false,reason:"session_limit"}),
    sessionDir:path.join(testRuntimeDir,"observer-limit-session"),mediaDir:path.join(testRuntimeDir,"observer-limit-media")});
  await service.initialize();const socket=fake.sockets[0];socket.ev.emit("connection.update",{connection:"open"});await flush();
  socket.ev.emit("messages.upsert",{type:"notify",messages:[{key:{id:"observer-limit",remoteJid:"51911111111@s.whatsapp.net",fromMe:false},message:{conversation:"/prueba"}}]});
  await settleMessageQueue(service);
  assert.equal(generated,0);assert.equal(socket.calls.sent.length,0);
});

test("propietario y cliente comparten el cupo del mismo WhatsApp, incluido LID y ampliación a dos", async t => {
  const directory = path.join(testRuntimeDir, "shared-owner-client-limit");
  const store = new JsonStore(directory);
  const account = { id: "auth-gpt01", name: "GPT01", service: "ChatGPT Plus", command: "/gpt01" };
  store.data.authenticatorAccounts = [account];
  const originalClients = structuredClone(store.data.clients);
  const originalFinance = structuredClone(store.data.finance);
  const fake = makeFakeBaileys({ registered: true, lidPhone: "51911111111@s.whatsapp.net" });
  const hub = new SecurityObserver({ directory: path.join(directory, "observer"), getBot: () => null });
  const { observerId } = hub.register("PC de prueba");
  hub.setAccounts(observerId, [{ id: "observed01", alias: "GPT01", command: "/gpt01" }]);
  hub.setSnapshots(observerId, [{ accountId: "observed01", capturedAt: new Date().toISOString(),
    sessions: [{ key: "a".repeat(64), current: true }] }]);
  let generated = 0;
  const reservations = [], emissions = [];
  const service = makeService(fake, { store, authenticator: {
    findAccountByCommand: () => account,
    getFreshCodeByCommand: async () => {
      generated++;
      return { ...account, code: "481205", secondsRemaining: 26, waitedMilliseconds: 0,
        expiresAt: new Date(Date.now() + 26000).toISOString() };
    }
  }, reserveAuthenticatorSession: input => { reservations.push(input); return hub.reserveSession("owner", input); },
  releaseAuthenticatorSession: id => hub.releaseSession(id),
  onAuthenticatorEmission: event => { emissions.push(event); hub.recordEmission("owner", event); },
  sessionDir: path.join(directory, "session"), mediaDir: path.join(directory, "media") });
  t.after(() => service.shutdown());
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("connection.update", { connection: "open" });
  await flush();
  const command = async (id, fromMe, remoteJid) => {
    socket.ev.emit("messages.upsert", { type: "notify", messages: [{
      key: { id, fromMe, remoteJid, remoteJidUsername: "cliente_whatsapp" }, message: { conversation: "/gpt01" }
    }] });
    await settleMessageQueue(service);
  };
  await command("shared-owner-first", true, "51911111111@s.whatsapp.net");
  const [entry] = store.listAuthenticatorAccess(account.id);
  assert.equal(entry.whatsappPhone, "51911111111");
  assert.equal(entry.maxSessions, 1);
  assert.equal(generated, 2);
  await command("shared-client-denied", false, "720000000000@lid");
  assert.equal(generated, 2, "la solicitud del cliente consume el mismo cupo reservado por el propietario");
  assert.equal(socket.calls.sent.length, 1, "la espera del observador no envía explicaciones ni mensajes vacíos al cliente");
  store.updateAuthenticatorAccess(entry.id, { maxSessions: 2, expiresAt: "2099-01-01" });
  await command("shared-client-second", false, "720000000000@lid");
  assert.equal(generated, 4);
  await command("shared-owner-denied", true, "720000000000@lid");
  assert.equal(generated, 4, "el propietario tampoco puede generar un tercer código");
  assert.equal(socket.calls.sent.length, 2, "el comando del propietario tampoco envía el aviso interno al miembro");
  assert.ok(socket.calls.sent.every(sent => sent.content.text.includes("481205")), "solo se enviaron los dos códigos autorizados");
  assert.deepEqual(reservations.map(r => r.maxSessions), [1, 1, 2, 2]);
  assert.ok(reservations.every(r => r.memberId === entry.id && r.whatsappPhone === "51911111111"));
  assert.ok(reservations.every(r => r.whatsappUsername === "@cliente_whatsapp" && r.requestId));
  assert.equal(emissions.length, 2);
  assert.ok(emissions.every(e => e.memberId === entry.id && e.whatsappPhone === "51911111111" && e.grantId));
  assert.ok(emissions.every(e => e.whatsappUsername === "@cliente_whatsapp"));
  assert.equal(hub.data.notices.length, 2, "los dos intentos que exceden el cupo avisan solo al propietario");
  assert.ok(hub.data.notices.every(n => /WhatsApp: \+51911111111 · @cliente_whatsapp/.test(n.message)));
  const saved = store.listAuthenticatorAccess(account.id);
  assert.equal(saved.length, 1, "PN y LID no crean dos miembros");
  assert.equal(saved[0].maxSessions, 2);
  assert.equal(saved[0].expiresAt, "2099-01-01");
  assert.equal(saved[0].totalSent, 2);
  assert.deepEqual(store.data.clients, originalClients);
  assert.deepEqual(store.data.finance, originalFinance);
});

test("un envío del propietario que falla antes de enviar libera su reserva", async t => {
  const directory = path.join(testRuntimeDir, "owner-grant-release");
  const store = new JsonStore(directory);
  const account = { id: "auth-gpt01", name: "GPT01", service: "ChatGPT Plus", command: "/gpt01" };
  store.data.authenticatorAccounts = [account];
  const fake = makeFakeBaileys({ registered: true });
  const released = [];
  let emissions = 0;
  const service = makeService(fake, { store, authenticator: {
    findAccountByCommand: () => account,
    getFreshCodeByCommand: async () => { throw new Error("No hay código disponible"); }
  }, reserveAuthenticatorSession: () => ({ allowed: true, grantId: "grant-owner" }),
  releaseAuthenticatorSession: id => released.push(id), onAuthenticatorEmission: () => { emissions++; },
  sessionDir: path.join(directory, "session"), mediaDir: path.join(directory, "media") });
  t.after(() => service.shutdown());
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("connection.update", { connection: "open" });
  await flush();
  socket.ev.emit("messages.upsert", { type: "notify", messages: [{
    key: { id: "owner-no-code", fromMe: true, remoteJid: "51911111111@s.whatsapp.net" },
    message: { conversation: "/gpt01" }
  }] });
  await settleMessageQueue(service);
  assert.deepEqual(released, ["grant-owner"]);
  assert.equal(emissions, 0);
  assert.equal(socket.calls.sent.length, 0);
});

test("el bot atiende una urgencia por correo y entrega el comando autorizado", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const store = makeStore();
  let urgentAuthorization = null;
  store.authorizeAuthenticatorAccess = (accountId, identity, input) => {
    urgentAuthorization = { accountId, identity, input };
    return {
      created: true,
      entry: {
        id: "access-email-gpt04",
        accountId,
        name: input.name,
        urgentAllowance: input.urgentAllowance,
        ...identity
      }
    };
  };
  store.checkAuthenticatorAccess = () =>
    urgentAuthorization
      ? {
          allowed: true,
          reason: "urgencia-correo",
          entry: {
            id: "access-email-gpt04",
            name: "Cliente urgente"
          }
        }
      : { allowed: false, reason: "sin-autorizacion", entry: null };
  const account = {
    id: "auth-gpt04",
    name: "GPT04",
    service: "ChatGPT Plus",
    email: "gpt04@correo.test",
    command: "/gpt04"
  };
  const authenticator = {
    findAccountByCommand: (command) =>
      String(command).toLowerCase() === "/gpt04" ? account : null,
    findAccountsByEmail: (email) =>
      email === "gpt04@correo.test" ? [account] : [],
    getFreshCodeByCommand: async () => ({
      ...account,
      code: "604821",
      secondsRemaining: 25,
      waitedMilliseconds: 0
    })
  };
  const service = makeService(fake, {
    store,
    authenticator,
    sessionDir: path.join(testRuntimeDir, "urgent-email-2fa-session"),
    mediaDir: path.join(testRuntimeDir, "urgent-email-2fa-media")
  });
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("connection.update", { connection: "open" });
  await flush();

  socket.ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        key: {
          id: "urgent-code-request",
          remoteJid: "51922223333@s.whatsapp.net",
          fromMe: false
        },
        message: { conversation: "Necesito el código 2FA con urgencia" }
      }
    ]
  });
  await settleMessageQueue(service);
  socket.ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        key: {
          id: "urgent-code-email",
          remoteJid: "51922223333@s.whatsapp.net",
          fromMe: false
        },
        message: { conversation: "GPT04@CORREO.TEST" }
      }
    ]
  });
  await settleMessageQueue(service);

  socket.ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        key: {
          id: "urgent-code-command",
          remoteJid: "51922223333@s.whatsapp.net",
          fromMe: false
        },
        message: { conversation: "/gpt04" }
      }
    ]
  });
  await settleMessageQueue(service);

  assert.equal(urgentAuthorization.accountId, "auth-gpt04");
  assert.equal(urgentAuthorization.input.urgentAllowance, 1);
  assert.equal(urgentAuthorization.identity.whatsappPhone, "51922223333");
  assert.equal(socket.calls.sent.length, 3);
  assert.equal(socket.calls.sent[0].content.text, "👋 ¡Hola!\n\n🔐 Si necesitas el código con urgencia, envíame el correo de la cuenta y te ayudaré a obtenerlo de inmediato. ⚡");
  assert.match(socket.calls.sent[1].content.text, /¡Cuenta registrada!/);
  assert.match(
    socket.calls.sent[1].content.text,
    /generaré tu código de inmediato, para que accedas a la cuenta/
  );
  assert.match(socket.calls.sent[1].content.text, /\/gpt04/);
  assert.match(socket.calls.sent[2].content.text, /604821/);
  assert.doesNotMatch(JSON.stringify(store.logs), /gpt04@correo\.test/i);
});

test("el propietario envía un código 2FA con su comando y vigencia segura", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const store = makeStore();
  const account = {
    id: "auth-gpt01",
    name: "GPT01",
    service: "ChatGPT Plus",
    email: "privado@correo.test",
    command: "/gpt01"
  };
  store.data.authenticatorAccounts = [account];
  let requests = 0;
  const requestedWindows = [];
  const authenticator = {
    findAccountByCommand: (command) =>
      String(command).toLowerCase() === "/gpt01" ? account : null,
    getFreshCodeByCommand: async (_command, options) => {
      requests += 1;
      requestedWindows.push(options);
      return {
        ...account,
        code: "177525",
        secondsRemaining: 26,
        waitedMilliseconds: 0
      };
    }
  };
  const service = makeService(fake, {
    store,
    authenticator,
    sessionDir: path.join(testRuntimeDir, "owner-2fa-session"),
    mediaDir: path.join(testRuntimeDir, "owner-2fa-media")
  });
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("connection.update", { connection: "open" });
  await flush();

  socket.ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        key: {
          id: "owner-2fa-1",
          remoteJid: "51955556666@s.whatsapp.net",
          fromMe: true
        },
        message: { conversation: "/GPT01" }
      }
    ]
  });
  await settleMessageQueue(service);

  assert.equal(requests, 2);
  assert.ok(
    requestedWindows.every(
      (window) =>
        window.minimumSeconds === 20 &&
        window.maximumSeconds === 30 &&
        window.safetyMilliseconds === 2000
    )
  );
  assert.equal(socket.calls.sent.length, 1);
  assert.match(socket.calls.sent[0].content.text, /177525/);
  assert.match(socket.calls.sent[0].content.text, /26 segundos/);
  assert.doesNotMatch(socket.calls.sent[0].content.text, /privado@correo/);
  assert.deepEqual(
    socket.calls.presence.map((item) => item.type),
    ["unavailable", "composing", "paused"]
  );
  assert.equal(store.isCommandMessageProcessed("owner-2fa-1"), true);
  assert.doesNotMatch(JSON.stringify(store.logs), /177525/);
});

test("un evento repetido no vuelve a enviar el mismo código 2FA", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const store = makeStore();
  const account = {
    id: "auth-gpt01",
    name: "GPT01",
    service: "ChatGPT Plus",
    command: "/gpt01"
  };
  store.data.authenticatorAccounts = [account];
  const authenticator = {
    findAccountByCommand: () => account,
    getFreshCodeByCommand: async () => ({
      ...account,
      code: "794522",
      secondsRemaining: 25,
      waitedMilliseconds: 0
    })
  };
  const service = makeService(fake, {
    store,
    authenticator,
    sessionDir: path.join(testRuntimeDir, "duplicate-2fa-session"),
    mediaDir: path.join(testRuntimeDir, "duplicate-2fa-media")
  });
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("connection.update", { connection: "open" });
  await flush();
  const message = {
    key: {
      id: "owner-2fa-repeated",
      remoteJid: "51955556666@s.whatsapp.net",
      fromMe: true
    },
    message: { conversation: "/gpt01" }
  };

  socket.ev.emit("messages.upsert", {
    type: "notify",
    messages: [message]
  });
  await settleMessageQueue(service);
  socket.ev.emit("messages.upsert", {
    type: "notify",
    messages: [message]
  });
  await settleMessageQueue(service);

  assert.equal(socket.calls.sent.length, 1);
  assert.match(
    store.logs.at(-1).message,
    /duplicado ignorado/i
  );
});

test("un cliente no puede solicitar un código 2FA con el comando privado", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const store = makeStore();
  let requestedCodes = 0;
  const authenticator = {
    findAccountByCommand: () => ({
      id: "auth-gpt01",
      command: "/gpt01"
    }),
    getFreshCodeByCommand: async () => {
      requestedCodes += 1;
      return null;
    }
  };
  const service = makeService(fake, {
    store,
    authenticator,
    sessionDir: path.join(testRuntimeDir, "customer-2fa-session"),
    mediaDir: path.join(testRuntimeDir, "customer-2fa-media")
  });
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("connection.update", { connection: "open" });
  await flush();

  socket.ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        key: {
          id: "customer-2fa-1",
          remoteJid: "51977778888@s.whatsapp.net",
          fromMe: false
        },
        message: { conversation: "/gpt01" }
      }
    ]
  });
  await settleMessageQueue(service);

  assert.equal(requestedCodes, 0);
  assert.deepEqual(
    socket.calls.sent.map((item) => item.content.text),
    ["Catálogo", "Planes", "Ayuda"]
  );
});

test("un cliente no puede registrarse a sí mismo con un comando", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const store = makeStore();
  let registrations = 0;
  store.registerClientFromCommand = () => {
    registrations += 1;
    return {
      client: { id: "no-debe-crearse" },
      created: true,
      duplicate: false
    };
  };
  const service = makeService(fake, {
    store,
    sessionDir: path.join(testRuntimeDir, "customer-command-session"),
    mediaDir: path.join(testRuntimeDir, "customer-command-media")
  });
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("connection.update", { connection: "open" });
  await flush();

  socket.ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        key: {
          id: "customer-command-1",
          remoteJid: "51977778888@s.whatsapp.net",
          fromMe: false
        },
        message: { conversation: "/planpro 3650" }
      }
    ]
  });
  await settleMessageQueue(service);

  assert.equal(registrations, 0);
  assert.deepEqual(
    socket.calls.sent.map((item) => item.content.text),
    ["Catálogo", "Planes", "Ayuda"]
  );
});

test("resuelve el número desde el mapa LID si WhatsApp no entrega remoteJidAlt", async () => {
  const fake = makeFakeBaileys({
    registered: true,
    lidPhone: "51944445555@s.whatsapp.net"
  });
  const store = makeStore();
  let registration;
  store.registerClientFromCommand = (payload) => {
    registration = payload;
    return {
      client: { id: "cliente-hbo" },
      created: true,
      duplicate: false
    };
  };
  const service = makeService(fake, {
    store,
    sessionDir: path.join(testRuntimeDir, "lid-command-session"),
    mediaDir: path.join(testRuntimeDir, "lid-command-media")
  });
  await service.initialize();
  const socket = fake.sockets[0];

  socket.ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        key: {
          id: "owner-command-lid",
          remoteJid: "400000000000@lid",
          fromMe: true
        },
        message: { conversation: "/hbo 30" }
      }
    ]
  });
  await settleMessageQueue(service);

  assert.equal(registration.whatsapp, "51944445555");
  assert.equal(registration.item.name, "HBO");
});

test("registra por @usuario y LID si WhatsApp oculta por completo el número", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const store = makeStore();
  let registration;
  store.registerClientFromCommand = (payload) => {
    registration = payload;
    return {
      client: { id: "cliente-usuario" },
      created: true,
      duplicate: false
    };
  };
  const service = makeService(fake, {
    store,
    sessionDir: path.join(testRuntimeDir, "username-command-session"),
    mediaDir: path.join(testRuntimeDir, "username-command-media")
  });
  await service.initialize();
  const socket = fake.sockets[0];

  socket.ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        key: {
          id: "owner-command-username",
          remoteJid: "500000000000@lid",
          remoteJidUsername: "josrn_69",
          fromMe: true
        },
        message: { conversation: "/capcutpro 30" }
      }
    ]
  });
  await settleMessageQueue(service);

  assert.equal(registration.whatsapp, "@josrn_69");
  assert.equal(registration.whatsappPhone, "");
  assert.equal(registration.whatsappUsername, "@josrn_69");
  assert.equal(registration.whatsappChatId, "500000000000@lid");
  assert.equal(registration.item.name, "CapCut Pro");
  assert.equal(
    store.logs.some((entry) => entry.message.includes("no entregó el número")),
    false
  );
});

test("usa el @usuario recibido por sincronización de contactos para registrar el LID", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const store = makeStore();
  let registration;
  store.registerClientFromCommand = (payload) => {
    registration = payload;
    return {
      client: { id: "cliente-contacto-sincronizado" },
      created: true,
      duplicate: false
    };
  };
  const service = makeService(fake, {
    store,
    sessionDir: path.join(testRuntimeDir, "contact-username-session"),
    mediaDir: path.join(testRuntimeDir, "contact-username-media")
  });
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("contacts.upsert", [
    {
      id: "600000000000@lid",
      lid: "600000000000@lid",
      username: "cliente_nuevo"
    }
  ]);
  socket.ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        key: {
          id: "owner-command-contact-username",
          remoteJid: "600000000000@lid",
          fromMe: true
        },
        message: { conversation: "/hbo 30" }
      }
    ]
  });
  await settleMessageQueue(service);

  assert.equal(registration.whatsapp, "@cliente_nuevo");
  assert.equal(registration.whatsappChatId, "600000000000@lid");
});

test("consulta y guarda el @usuario de un cliente antiguo registrado solo por número", async () => {
  const fake = makeFakeBaileys({
    registered: true,
    usyncResult: {
      list: [
        {
          id: "51987654321@s.whatsapp.net",
          lid: "700000000000@lid",
          username: "cliente_antiguo"
        }
      ]
    }
  });
  const store = makeStore();
  let enrichedIdentity = null;
  store.enrichClientsWithWhatsAppIdentity = (identity) => {
    enrichedIdentity = identity;
    return 1;
  };
  const service = makeService(fake, {
    store,
    sessionDir: path.join(testRuntimeDir, "phone-username-session"),
    mediaDir: path.join(testRuntimeDir, "phone-username-media")
  });
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("connection.update", { connection: "open" });
  await flush();

  const result = await service.refreshWhatsAppIdentity({
    whatsapp: "51987654321",
    whatsappPhone: "51987654321"
  });

  assert.equal(result.foundUsername, true);
  assert.equal(result.source, "whatsapp");
  assert.equal(result.identity.whatsappUsername, "@cliente_antiguo");
  assert.equal(result.identity.whatsappChatId, "700000000000@lid");
  assert.equal(enrichedIdentity.whatsappUsername, "@cliente_antiguo");
  assert.equal(socket.calls.usync.length, 1);
  assert.equal(socket.calls.usync[0].users[0].phone, "+51987654321");
  assert.deepEqual(socket.calls.usync[0].protocols, [
    "contact",
    "lid",
    "username"
  ]);
});

test("envía escribiendo, pausa y luego un solo mensaje", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const service = makeService(fake);
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("connection.update", { connection: "open" });
  await flush();

  await service.sendText("999888777", "Respuesta breve.");
  assert.deepEqual(
    socket.calls.presence.map((item) => item.type),
    ["unavailable", "composing", "paused"]
  );
  assert.equal(socket.calls.sent.length, 1);
  assert.deepEqual(socket.calls.sent[0].content, { text: "Respuesta breve." });
});

test("oculta en el registro el contenido privado de un envío", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const store = makeStore();
  const service = makeService(fake, { store });
  await service.initialize();
  fake.sockets[0].ev.emit("connection.update", { connection: "open" });
  await flush();

  await service.sendText(
    "999888777",
    "Nueva cuenta: cuenta@correo.com / clave privada",
    { sensitive: true }
  );

  const outgoing = store.logs.find((entry) => entry.type === "outgoing");
  assert.equal(outgoing.details.preview, "[contenido privado oculto]");
  assert.doesNotMatch(JSON.stringify(outgoing), /cuenta@correo\.com|clave privada/);
});

test("tres respuestas consecutivas simulan escritura y se envían por separado", async () => {
  const fake = makeFakeBaileys({ registered: true });
  const service = makeService(fake, {
    sessionDir: path.join(testRuntimeDir, "sequence-session"),
    mediaDir: path.join(testRuntimeDir, "sequence-media")
  });
  await service.initialize();
  const socket = fake.sockets[0];
  socket.ev.emit("connection.update", { connection: "open" });
  await flush();

  await service.sendText("999888777", "Mensaje 1");
  await service.sendText("999888777", "Mensaje 2");
  await service.sendText("999888777", "Mensaje 3");

  assert.deepEqual(
    socket.calls.sent.map((item) => item.content.text),
    ["Mensaje 1", "Mensaje 2", "Mensaje 3"]
  );
  assert.equal(
    socket.calls.presence.filter((item) => item.type === "composing").length,
    3
  );
  assert.equal(
    socket.calls.presence.filter((item) => item.type === "paused").length,
    3
  );
});
