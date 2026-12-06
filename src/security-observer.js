"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const express = require("express");
const { correlateSession } = require("./observer-correlation");

const EXPECTED_SENDER = "51918511721";
const RECIPIENT = "51921444991";
const STATES = new Set(["VERIFICADO", "ALERTA RECIBIDA", "PENDIENTE", "SIN CONFIRMAR", "REQUIERE REVISIÓN"]);
const SOURCES = new Set(["browser", "manual", "import"]);
const hash = value => crypto.createHash("sha256").update(value).digest("hex");
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
function text(value, max = 160) {
  const result = String(value || "").trim();
  if (result.length > max || /[\x00-\x1f]/.test(result)) fail("Texto inválido o demasiado largo.");
  // Notes, URLs, secrets and raw browser content are never accepted as telemetry.
  if (/otpauth:|bearer\s|password\s*[:=]|secret\s*[:=]|[A-Za-z0-9_+/=-]{45,}|\b\d{6}\b/i.test(result)) fail("El evento contiene datos que no se deben registrar.");
  return result;
}
function identifier(value) {
  if (!/^[a-zA-Z0-9_-]{8,80}$/.test(String(value || ""))) fail("Identificador inválido.");
  return value;
}
function utc(value, nullable = false) {
  if (nullable && !value) return null;
  if (typeof value !== "string" || !/(Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value))) fail("La fecha necesita zona horaria.");
  if (Date.parse(value) > Date.now() + 5 * 60000) fail("Fecha futura no válida.");
  return new Date(value).toISOString();
}

class SecurityObserver {
  constructor({ directory, getBot, getCatalog = () => [], getMembership = () => null, now = Date.now }) {
    this.file = path.join(directory, "security-observer.json");
    this.getBot = getBot;
    this.getCatalog = getCatalog;
    this.getMembership = getMembership;
    this.now = now;
    this.busy = false;
    this.data = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, "utf8")) : {
      version: 1, trackingSince: new Date(now()).toISOString(), observers: [], emissions: [], events: [], notices: [], audit: []
    };
    if (this.data.version !== 1 || !Array.isArray(this.data.observers)) throw new Error("Registro del observador inválido.");
    this.data.snapshots ||= [];
    this.data.grants ||= [];
    this.data.revocations ||= [];
  }
  change(fn) {
    const next = structuredClone(this.data);
    const result = fn(next);
    next.audit = next.audit.slice(-2000);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(next), { mode: 0o600 });
    fs.renameSync(`${this.file}.tmp`, this.file);
    this.data = next;
    return result;
  }
  audit(d, action, observerId) { d.audit.push({ at: new Date(this.now()).toISOString(), action, observerId }); }
  register(name) {
    const observerId = crypto.randomUUID();
    const token = `gso_${crypto.randomBytes(32).toString("hex")}`;
    this.change(d => {
      if (d.observers.filter(o => !o.revoked).length >= 10) fail("Máximo de 10 observadores activos.");
      d.observers.push({ id: observerId, name: text(name, 60) || "PC principal", tokenHash: hash(token),
        expiresAt: this.now() + 180 * 86400000, revoked: false, notifications: true,
        state: "SIN CONFIRMAR", lastSeen: null, accounts: [], createdAt: new Date(this.now()).toISOString() });
      this.audit(d, "register", observerId);
    });
    return { observerId, token, expiresAt: this.now() + 180 * 86400000 };
  }
  authenticate(token) {
    if (!/^gso_[a-f0-9]{64}$/.test(token || "")) return null;
    const digest = hash(token);
    return this.data.observers.find(o => !o.revoked && o.expiresAt > this.now() &&
      crypto.timingSafeEqual(Buffer.from(o.tokenHash, "hex"), Buffer.from(digest, "hex"))) || null;
  }
  credentials(id, revoke) {
    const token = `gso_${crypto.randomBytes(32).toString("hex")}`;
    this.change(d => {
      const o = d.observers.find(item => item.id === id);
      if (!o) fail("Observador no encontrado.", 404);
      o.revoked = Boolean(revoke); o.tokenHash = hash(token); o.expiresAt = this.now() + 180 * 86400000;
      this.audit(d, revoke ? "revoke" : "rotate", id);
    });
    return revoke ? { revoked: true } : { observerId: id, token };
  }
  publicStatus(id) {
    const senderReady=Boolean(this.getBot()?.getStatus().ready && this.getBot()?.getStatus().phone===EXPECTED_SENDER);
    return this.data.observers.filter(o => !id || o.id === id).map(({ tokenHash, ...o }) => ({ ...o,
      sender: EXPECTED_SENDER, recipient: RECIPIENT,
      senderReady, lastNotice: this.data.notices.filter(n=>n.observerId===o.id).slice(-1).map(n=>({id:n.id,state:n.state}))[0] || null,
      state: o.revoked ? "REVOCADO" : o.lastSeen && this.now() - Date.parse(o.lastSeen) > 180000 ? "SIN CONEXIÓN" : o.state
    }));
  }
  heartbeat(id, input) {
    const running = input.running !== false;
    this.change(d => {
      const o = d.observers.find(item => item.id === id);
      const wasOffline = o.state === "SIN CONEXIÓN";
      o.lastSeen = new Date(this.now()).toISOString();
      o.state = running ? "CONECTADO" : "DETENIDO";
      if (wasOffline && running) this.notice(d, id, "🛡️ OBSERVADOR RECONECTADO\nLa PC volvió a comunicarse con Render.");
    });
    return { ok: true, serverTime: new Date(this.now()).toISOString() };
  }
  setAccounts(id, input) {
    if (!Array.isArray(input) || input.length > 200) fail("Listado de cuentas inválido.");
    const accounts = input.map(a => ({ id: identifier(a.id), alias: text(a.alias, 60),
      service: text(a.service || "ChatGPT Plus", 60), command: text(a.command, 34).toLowerCase(), enabled: a.enabled !== false }));
    if (accounts.some(a => !a.alias || a.command && !/^\/[a-z0-9_-]{2,32}$/.test(a.command)) || new Set(accounts.map(a => a.id)).size !== accounts.length) fail("Cuentas o comandos inválidos.");
    this.change(d => {
      const observer = d.observers.find(o => o.id === id);
      observer.accounts = accounts.map(a => ({ ...a, registeredAt: observer.accounts.find(old => old.id === a.id)?.registeredAt || new Date(this.now()).toISOString() }));
    });
    return { ok: true };
  }
  setSnapshots(id, input) {
    if (!Array.isArray(input) || input.length > 200) fail("Lecturas inválidas.");
    const observer = this.data.observers.find(o => o.id === id);
    const normalized = input.map(s => {
      if (!observer.accounts.some(a => a.id === s.accountId)) fail("Cuenta no registrada.");
      if (!Array.isArray(s.sessions) || s.sessions.length > 200 || !s.sessions.every(x => /^[a-f0-9]{64}$/.test(x.key) && typeof x.current === "boolean")) fail("Sesiones inválidas.");
      if (s.sessions.filter(x => x.current).length !== 1 || new Set(s.sessions.map(x => x.key)).size !== s.sessions.length) fail("Lectura incompleta.");
      return { observerId: id, accountId: s.accountId, capturedAt: utc(s.capturedAt), sessions: s.sessions.map(x => ({ key: x.key, current: x.current, ambiguous: x.ambiguous === true })) };
    });
    this.change(d => { for (const s of normalized) {
      const old = d.snapshots.find(x => x.observerId === id && x.accountId === s.accountId);
      if (old && Date.parse(old.capturedAt) >= Date.parse(s.capturedAt)) continue;
      d.snapshots = d.snapshots.filter(x => x.observerId !== id || x.accountId !== s.accountId);
      d.snapshots.push(s);
      // A timer cannot prove a code was unused. Keep its slot until a later
      // reading has either identified the session or confirmed it is absent.
      d.grants = d.grants.filter(g => {
        if (g.observerId !== id || g.accountId !== s.accountId || !g.emissionId) return true;
        const relatedKeys = new Set(d.events.filter(e => e.observerId === id && e.accountId === s.accountId &&
          e.match?.candidates?.some(c => c.emissionId === g.emissionId)).map(e => e.sessionKey));
        if (s.sessions.some(session => !session.current && relatedKeys.has(session.key))) return true;
        const departed = old?.sessions.some(session => !session.current && relatedKeys.has(session.key));
        if (!departed && Date.parse(s.capturedAt) < (Date.parse(g.expiresAt) || g.until)) return true;
        return s.sessions.some(session => {
          if (session.current) return false;
          const events = d.events.filter(e => e.observerId === id && e.accountId === s.accountId && e.sessionKey === session.key);
          return !(g.baselineKeys || []).includes(session.key) && !events.some(e => e.match?.memberId);
        });
      });
      for (const job of d.revocations.filter(j=>j.observerId===id && j.accountId===s.accountId && j.state==="executing")) {
        if (!s.sessions.some(x=>x.key===job.sessionKey)) {
          job.state="confirmed";job.confirmedAt=new Date(this.now()).toISOString();this.audit(d,"session_expiry_confirmed",id);
          this.notice(d,id,`🛡️ SESIÓN CERRADA POR VENCIMIENTO\nCuenta: ${observer.accounts.find(a=>a.id===s.accountId)?.alias || "Desconocida"}\nÚltimo día pagado: ${job.expiryDate}\nLa lectura posterior confirmó que la sesión ya no está en la lista.`);
        }
      }
    } });
    return { ok: true };
  }
  reserveSession(ownerId, { command, memberId, maxSessions = 1 }) {
    if (ownerId !== "owner") return { allowed: true };
    const accounts = this.data.observers.filter(o => !o.revoked).flatMap(o => o.accounts.filter(a => a.enabled && a.command === command).map(a => ({ ...a, observerId: o.id })));
    if (!accounts.length) return { allowed: true };
    const unavailable = { allowed: false, message: "El observador todavía no puede confirmar tus sesiones. Espera un momento o comunícate con el administrador." };
    if (accounts.length !== 1) return unavailable;
    const account = accounts[0];
    if (this.getMembership(command,memberId)?.expired) return {allowed:false,message:"El periodo de acceso de tu registro ya venció. Renueva para volver a solicitar el código."};
    const snapshot = this.data.snapshots.find(s => s.observerId === account.observerId && s.accountId === account.id);
    if (!snapshot || this.now() - Date.parse(snapshot.capturedAt) > 300000) return unavailable;
    const active = snapshot.sessions.filter(s => !s.current).map(s => this.data.events.find(e => e.observerId === account.observerId && e.accountId === account.id && e.sessionKey === s.key && e.match?.memberId === memberId)).filter(Boolean);
    const matched = new Set(active.flatMap(e => e.match.candidates.map(c => c.emissionId)));
    const pending = this.data.grants.filter(g => g.command === command && g.memberId === memberId &&
      (!g.observerId || g.observerId === account.observerId && g.accountId === account.id) &&
      (g.emissionId || g.until > this.now()) && !matched.has(g.emissionId));
    const limit = Number.isInteger(maxSessions) && maxSessions >= 1 && maxSessions <= 20 ? maxSessions : 1;
    if (active.length >= limit) return { allowed: false, message: limit === 1 ? "Ya tienes un dispositivo conectado a la cuenta. Cierra esa sesión antes de solicitar otro código, o pide al administrador ampliar tu límite." : `Ya tienes ${active.length} sesiones conectadas y tu límite es ${limit}. Cierra una sesión antes de solicitar otro código.` };
    if (active.length + pending.length >= limit) return { allowed: false, message: "Estoy comprobando el acceso del último código enviado. Espera a que el observador actualice tus sesiones." };
    const grantId = crypto.randomUUID();
    this.change(d => {
      d.grants = d.grants.filter(g => g.emissionId || g.until > this.now());
      d.grants.push({ id: grantId, command, memberId, observerId: account.observerId, accountId: account.id,
        baselineKeys: snapshot.sessions.map(s => s.key), until: this.now() + 180000 });
    });
    return { allowed: true, grantId };
  }
  releaseSession(grantId) { if (grantId) this.change(d => { d.grants = d.grants.filter(g => g.id !== grantId); }); }
  revocations(id) {
    const observer=this.data.observers.find(o=>o.id===id);
    const candidates=[];
    for (const account of observer.accounts.filter(a=>a.enabled && a.command)) {
      const snapshot=this.data.snapshots.find(s=>s.observerId===id && s.accountId===account.id);
      if (!snapshot || this.now()-Date.parse(snapshot.capturedAt)>300000) continue;
      for (const session of snapshot.sessions.filter(s=>!s.current && !s.ambiguous)) {
        const event=this.data.events.find(e=>e.observerId===id && e.accountId===account.id && e.sessionKey===session.key && e.match?.memberId);
        if (!event) continue;
        const match=this.correlation(event,account);
        if (!match.memberId || match.memberId!==event.match.memberId) continue;
        if (Date.parse(match.sourceInterval?.end) > this.now()) continue;
        const membership=this.getMembership(account.command,match.memberId);
        if (!membership?.expired) continue;
        const jobId=hash([id,account.id,session.key,membership.revision].join(":"));
        candidates.push({id:jobId,observerId:id,accountId:account.id,command:account.command,sessionKey:session.key,memberId:event.match.memberId,
          expiryDate:membership.expiryDate,revision:membership.revision,state:"pending",createdAt:this.now(),attempts:0});
      }
    }
    this.change(d=>{
      for (const job of candidates) if (!d.revocations.some(old=>old.id===job.id)) d.revocations.push(job);
      for (const job of d.revocations.filter(j=>j.observerId===id && ["pending","executing"].includes(j.state))) {
        if (!candidates.some(c=>c.id===job.id)) job.state="cancelled";
        else if (job.state==="executing" && this.now()-job.claimedAt>120000) job.state=job.attempts<2 ? "pending" : "review";
      }
      d.revocations=d.revocations.filter(j=>["pending","executing","review"].includes(j.state) || this.now()-j.createdAt<180*86400000);
    });
    return this.data.revocations.filter(j=>j.observerId===id && j.state==="pending").map(({observerId,command,...j})=>j);
  }
  claimRevocation(id,jobId) {
    // Refresh the existing paid record immediately before allowing the UI action.
    this.revocations(id);
    const job=this.data.revocations.find(j=>j.id===jobId && j.observerId===id && j.state==="pending");
    if (!job) return {allowed:false};
    this.change(d=>{const j=d.revocations.find(x=>x.id===jobId);j.state="executing";j.attempts++;j.claimedAt=this.now();this.audit(d,"session_expiry_claimed",id);});
    return {allowed:true,sessionKey:job.sessionKey,accountId:job.accountId,validUntil:this.now()+10000};
  }
  reportRevocation(id,jobId,state) {
    if (!["awaiting_confirmation","review","cancelled"].includes(state)) fail("Resultado inválido.");
    this.change(d=>{
      const job=d.revocations.find(j=>j.id===jobId && j.observerId===id);
      if (!job) fail("Operación no encontrada.",404);
      if (state!=="awaiting_confirmation" && job.state!=="confirmed") job.state=state;
      if (state==="review") this.notice(d,id,"⚠️ CIERRE POR VENCIMIENTO PENDIENTE\nEl observador no pudo confirmar la sesión que debe cerrar. Revisa el registro del miembro antes de actuar.");
    });
    return {ok:true};
  }
  recordEmission(ownerId, event) {
    if (ownerId !== "owner") return;
    this.change(d => {
      const cutoff = this.now() - 30 * 86400000;
      d.emissions = d.emissions.filter(e => Date.parse(e.sentAt) >= cutoff);
      const emissionId = crypto.randomUUID();
      d.emissions.push({ id: emissionId, command: String(event.command).toLowerCase(),
        sentAt: utc(event.sentAt || new Date(this.now()).toISOString()),
        acceptedAt: new Date(this.now()).toISOString(), expiresAt: utc(event.expiresAt, true),
        memberId: event.memberId ? identifier(event.memberId) : null,
        memberName: text(event.memberName, 100),
        whatsappPhone: /^\d{8,15}$/.test(String(event.whatsappPhone || "").replace(/^\+/, "")) ? String(event.whatsappPhone).replace(/^\+/, "") : null });
      const grant = d.grants.find(g => g.id === event.grantId);
      if (grant) { grant.emissionId = emissionId; grant.expiresAt = d.emissions[d.emissions.length - 1].expiresAt; }
      if (d.emissions.length > 100000) d.emissions.splice(0, d.emissions.length - 100000);
      const emission = d.emissions.find(e => e.id === emissionId);
      for (const stored of d.events) {
        const account = d.observers.find(o => o.id === stored.observerId)?.accounts.find(a => a.id === stored.accountId);
        const start = Date.parse(stored.occurredAt);
        if (!account || (stored.commandAtReceipt || account.command) !== emission.command ||
          !(Date.parse(emission.sentAt) < start + 60000 && Date.parse(emission.expiresAt) > start)) continue;
        const previousMember = stored.match?.memberId;
        stored.match = this.correlation(stored, account, d);
        stored.correlation = stored.match.label;
        if (previousMember && stored.match.memberId !== previousMember) {
          for (const job of d.revocations.filter(j => j.observerId === stored.observerId && j.accountId === stored.accountId &&
            j.sessionKey === stored.sessionKey && ["pending", "executing"].includes(j.state))) job.state = "cancelled";
          this.audit(d, "session_association_requires_review", stored.observerId);
        }
      }
    });
  }
  correlation(event, account, d = this.data) {
    const floor = Math.max(Date.parse(d.trackingSince), this.now() - 30 * 86400000,
      d.emissions.length >= 100000 ? Date.parse(d.emissions[0].sentAt) : 0);
    const command = event.commandAtReceipt || account.command;
    // Existing event evidence outlives the rolling emission history. Re-check it
    // together with newly received emissions without forgetting old candidates.
    const evidence = (event.match?.candidates || []).filter(candidate => !d.emissions.some(e => e.id === candidate.emissionId))
      .map(candidate => ({ ...candidate, id: candidate.emissionId, command }));
    return correlateSession(event, { ...account, command }, evidence.length ? [...d.emissions, ...evidence] : d.emissions, floor);
  }
  events(id, input) {
    if (!Array.isArray(input) || input.length > 100) fail("Envía hasta 100 eventos por lote.");
    const observer = this.data.observers.find(o => o.id === id);
    const normalized = input.map(e => {
      const account = observer.accounts.find(a => a.id === e.accountId);
      if (!account) fail("Cuenta no registrada en este observador.");
      if (!SOURCES.has(e.source) || !STATES.has(e.state)) fail("Fuente o estado inválido.");
      if (e.state === "VERIFICADO" && !(e.source === "manual" && e.evidenceReviewed === true)) fail("La verificación requiere revisión manual de evidencia.");
      return { id: identifier(e.id), observerId: id, accountId: account.id, alias: account.alias,
        service: account.service, source: e.source, state: e.state,
        eventType: text(e.eventType, 40), occurredAt: utc(e.occurredAt, true), detectedAt: utc(e.detectedAt),
        device: text(e.device, 100), os: text(e.os, 60), browser: text(e.browser, 60), location: text(e.location, 100),
        sourceTime: text(e.sourceTime, 100), simulated: e.simulated === true,
        sessionKey: /^[a-f0-9]{64}$/.test(e.sessionKey || "") ? e.sessionKey : null,
        evidenceReviewed: e.source === "manual" && e.evidenceReviewed === true };
    });
    return this.change(d => {
      const accepted = [];
      for (const e of normalized) {
        const prior = d.events.find(old => old.id === e.id && old.observerId === id);
        if (prior) {
          if (Object.keys(e).some(key => JSON.stringify(prior[key]) !== JSON.stringify(e[key]))) fail("El identificador ya tiene otro contenido.", 409);
          accepted.push(e.id); continue;
        }
        if (d.events.length >= 20000) fail("Historial completo; exporta y administra su retención.", 507);
        const a = observer.accounts.find(item => item.id === e.accountId);
        e.commandAtReceipt = a.command;
        e.match = this.correlation(e, a, d);
        e.correlation = e.match.label;
        d.events.push(e); accepted.push(e.id);
        if (a.enabled && !e.simulated && e.eventType !== "referencia_inicial" && Date.parse(e.detectedAt) >= Date.parse(a.registeredAt)) {
          const suspicious = e.correlation === "SIN EMISIÓN RECIENTE REGISTRADA";
          this.notice(d, id, [suspicious ? "⚠️ ACCESO SOSPECHOSO · REVISAR" : "🛡️ EVENTO DE SEGURIDAD",
            `Cuenta: ${e.alias}`, `Servicio: ${e.service}`, `Evento: ${e.eventType === "sesion_nueva" ? "Nueva sesión observada" : e.eventType}`,
            `Fecha de origen: ${e.sourceTime || e.occurredAt || "Desconocida"}`,
            `Detectado: ${new Date(e.detectedAt).toLocaleString("es-PE", { timeZone: "America/Lima" })} (Lima)`,
            `Dispositivo: ${e.device || "Desconocido"}`, `Sistema: ${e.os || "Desconocido"}`,
            `Navegador: ${e.browser || "Desconocido"}`, `Ubicación aproximada: ${e.location || "Desconocida"}`,
            `Fuente: ${e.source === "browser" ? "Pantalla de sesiones activas" : e.source}`,
            `Estado: ${e.state}`, `Código del bot: ${e.correlation}`,
            ...(e.match.memberId ? [`Solicitante probable: ${e.match.candidates[0].memberName} · ${e.match.candidates[0].whatsappPhone || "Número no disponible"}`,
              `Envío registrado: ${e.match.candidates[0].sentAt} (UTC)`, `Código vigente hasta: ${e.match.candidates[0].expiresAt} (UTC)`] : []),
            "La coincidencia de horarios no demuestra qué código se utilizó."
          ].join("\n"), e.id);
        }
      }
      return { accepted };
    });
  }
  notice(d, observerId, message, eventId = null) {
    if (!d.observers.find(o => o.id === observerId)?.notifications) return;
    d.notices = d.notices.filter(n => n.state === "pending" || this.now() - n.createdAt < 30 * 86400000);
    if (d.notices.length >= 10000) fail("Cola de notificaciones completa.", 507);
    d.notices.push({ id: crypto.randomUUID(), observerId, eventId, message, state: "pending", createdAt: this.now() });
  }
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const offline = this.data.observers.filter(o => !o.revoked && o.state === "CONECTADO" && this.now() - Date.parse(o.lastSeen) > 180000);
      if (offline.length) this.change(d => { for (const item of offline) {
        d.observers.find(o => o.id === item.id).state = "SIN CONEXIÓN";
        this.notice(d, item.id, "⚠️ OBSERVADOR SIN CONEXIÓN\nRender no recibe señales de la PC. El estado de las cuentas está sin confirmar.");
      } });
      const notice = this.data.notices.find(n => n.state === "pending" && this.data.observers.some(o => o.id === n.observerId && !o.revoked && o.notifications));
      if (!notice) return;
      const bot = this.getBot();
      if (!bot?.getStatus().ready || bot.getStatus().phone !== EXPECTED_SENDER) return;
      // Persist intent before sending: a process crash/ambiguous timeout must not
      // produce repeated security alerts. Such entries require manual review.
      this.change(d => { d.notices.find(n => n.id === notice.id).state = "sending"; });
      let state = "sent";
      try { await bot.sendText(RECIPIENT, notice.message); } catch (_) { state = "uncertain"; }
      this.change(d => { d.notices.find(n => n.id === notice.id).state = state; });
    } finally { this.busy = false; }
  }
  router(sessionUser) {
    const router = express.Router();
    const attempts = new Map();
    router.use((req, res, next) => {
      if (process.env.NODE_ENV === "production" && !req.secure) return res.status(400).json({ error: "HTTPS obligatorio." });
      res.setHeader("Cache-Control", "no-store");
      const key = req.ip, now = this.now();
      for (const [ip, value] of attempts) if (value.until < now) attempts.delete(ip);
      const rate = attempts.get(key) || { count: 0, until: now + 60000 };
      if (rate.count++ > 240 || attempts.size > 10000) return res.status(429).json({ error: "Espera antes de reintentar." });
      attempts.set(key, rate);
      req.observer = this.authenticate(String(req.get("authorization") || "").replace(/^Bearer /, ""));
      req.observerAdmin = sessionUser(req)?.id === "owner";
      if (!req.observer && !req.observerAdmin) return res.status(401).json({ error: "Credencial del observador requerida." });
      next();
    });
    const admin = (req, _res, next) => req.observerAdmin ? next() : next(Object.assign(new Error("Solo el propietario."), { status: 403 }));
    const device = (req, _res, next) => req.observer ? next() : next(Object.assign(new Error("Usa un token de observador."), { status: 403 }));
    router.post("/register", admin, (req, res) => res.status(201).json(this.register(req.body.name)));
    router.post("/:id/rotate", admin, (req, res) => res.json(this.credentials(req.params.id, false)));
    router.post("/:id/revoke", admin, (req, res) => res.json(this.credentials(req.params.id, true)));
    router.patch("/:id/notifications", admin, (req, res) => {
      this.change(d => { const o = d.observers.find(x => x.id === req.params.id); if (!o) fail("No encontrado", 404); o.notifications = req.body.enabled === true; });
      res.json({ ok: true });
    });
    router.post("/heartbeat", device, (req, res) => res.json(this.heartbeat(req.observer.id, req.body)));
    router.post("/test-notification",device,(req,res)=>{
      const recent=this.data.notices.find(n=>n.observerId===req.observer.id && n.test && this.now()-n.createdAt<60000);
      if (recent) return res.json({id:recent.id,state:recent.state});
      let result;
      this.change(d=>{
        const observer=d.observers.find(o=>o.id===req.observer.id);
        if (!observer.notifications) fail("Activa las notificaciones primero.");
        this.notice(d,observer.id,"🛡️ PRUEBA DE CONEXIÓN\nGPT Security Observer está vinculado a tu bot. Este mensaje comprueba las alertas; no informa de un acceso sospechoso.");
        const notice=d.notices[d.notices.length-1];notice.test=true;result={id:notice.id,state:notice.state};
      });
      res.json(result);
    });
    router.put("/accounts", device, (req, res) => res.json(this.setAccounts(req.observer.id, req.body.accounts)));
    router.put("/snapshots", device, (req, res) => res.json(this.setSnapshots(req.observer.id, req.body.snapshots)));
    router.patch("/preferences", device, (req, res) => {
      if (typeof req.body.notifications !== "boolean") return res.status(400).json({ error: "Preferencia inválida." });
      this.change(d => { d.observers.find(o => o.id === req.observer.id).notifications = req.body.notifications; });
      res.json({ ok: true });
    });
    router.get("/revocations",device,(req,res)=>res.json({jobs:this.revocations(req.observer.id)}));
    router.post("/revocations/:id/claim",device,(req,res)=>res.json(this.claimRevocation(req.observer.id,req.params.id)));
    router.post("/revocations/:id/result",device,(req,res)=>res.json(this.reportRevocation(req.observer.id,req.params.id,req.body.state)));
    router.get("/accounts", (req, res) => res.json(req.observer ? req.observer.accounts : this.publicStatus().flatMap(o => o.accounts)));
    router.get("/catalog", admin, (_req, res) => res.json(this.getCatalog()));
    router.post("/events", device, (req, res) => res.json(this.events(req.observer.id, req.body.events)));
    router.get("/status", (req, res) => res.json(this.publicStatus(req.observerAdmin ? null : req.observer.id)));
    router.get("/history", (req, res) => res.json(this.data.events.filter(e => req.observerAdmin || e.observerId === req.observer.id).slice(-1000).reverse()));
    router.get("/notifications", admin, (_req, res) => res.json(this.data.notices.slice(-200).reverse()));
    router.use((error, _req, res, _next) => res.status(error.status || 400).json({ error: error.status ? error.message : "No se pudo guardar el registro del observador." }));
    return router;
  }
}

module.exports = { SecurityObserver, EXPECTED_SENDER, RECIPIENT };
