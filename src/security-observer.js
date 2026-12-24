"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const express = require("express");
const { correlateSession } = require("./observer-correlation");
const { normalizeWhatsAppUsername, deviceLimitKey } = require("./store");
const { accountDiagnostics } = require("./observer-diagnostics");
const { prepareAccountHandoff, publicPlan, isTransferredGrant, applyHandoffEvidence } = require("./observer-handoff");

const EXPECTED_SENDER = "51918511721";
const RECIPIENT = "51921444991";
const LEGACY_BLOCKED_DEVICES = ["CRT-LX3", "23100RN82L"];
const TECHNICAL_EVENTS = new Set(["fuente_no_disponible", "observador_sin_sesion"]);
const TECHNICAL_DEBOUNCE_MS = 10 * 60000;
const CLOSE_PERMISSION_MS = 10000;
// Older jobs omit reason for a membership expiry.
const individualClose = job => job.reason === "unrecognized_access" || (!job.reason && !!job.revision);
const closeOutcomes = new Set(["unconfirmed_ui", "row_unavailable", "dialog_unrecognized",
  "permission_expired", "button_unavailable", "action_failed", "row_unchanged"]);
const retryDelay = attempts => [300000, 1800000, 7200000, 21600000][Math.min(3, Math.max(0, attempts - 2))];
// Only a new page loaded after the action can confirm it or justify a retry.
const verificationMark = job => (job.resultAt || job.claimedAt) + 1;
const CORRELATION_BRIEF = {
  "ASOCIACIÓN PROBABLE; USO NO VERIFICABLE": "coincidencia probable",
  "COINCIDENCIA AMBIGUA; REQUIERE REVISIÓN": "coincidencia ambigua",
  "SIN EMISIÓN RECIENTE REGISTRADA": "sin envío coincidente",
  "SIN DATOS SUFICIENTES": "evidencia insuficiente",
  "NO APLICA": "no aplica"
};
const whatsappPhone = value => /^\d{8,15}$/.test(String(value || "").replace(/^\+/, "")) ? String(value).replace(/^\+/, "") : null;
const memberBrief = (member, probable = true) => {
  const phone = whatsappPhone(member?.whatsappPhone);
  const username = normalizeWhatsAppUsername(member?.whatsappUsername, { allowBare: true });
  const identity = [phone && `+${phone}`, username].filter(Boolean).join(" · ");
  return identity ? `WhatsApp: ${identity}${probable ? " (probable)" : ""}` : "WhatsApp: no identificado";
};
const noticeTime = (value, seconds = true) => new Intl.DateTimeFormat("es-PE", {
  timeZone: "America/Lima", day: "2-digit", month: "2-digit", year: "numeric",
  hour: "2-digit", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}), hourCycle: "h23"
}).format(new Date(value)) + " (Lima)";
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
const deviceModel = value => text(value, 100).toUpperCase();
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
    this.data.handoffs ||= [];
    this.data.policies ||= { version: 2, blockedDevices: [] };
    this.data.technicalConditions ||= [];
    this.data.technicalNotifications ||= [];
    // Older bots did not record other administrators' code deliveries. Apply
    // automatic unknown-access closure prospectively, never to that history.
    this.data.unrecognizedAccessSince ||= new Date(now()).toISOString();
    // Pending notices produced by older versions must not keep using the
    // client-access template for a failure to read the observer's own browser.
    const oldTechnicalNotices = this.data.notices.filter(n => n.state === "pending" && !n.technicalType &&
      this.data.events.some(e => e.id === n.eventId && e.observerId === n.observerId && e.source === "browser" && TECHNICAL_EVENTS.has(e.eventType)));
    for (const notice of oldTechnicalNotices) {
      this.data.notices = this.data.notices.filter(n => n.id !== notice.id);
      this.technicalCondition(this.data, this.data.events.find(e => e.id === notice.eventId && e.observerId === notice.observerId));
    }
    this.reconcileGrants(this.data);
    // Retire the old built-in list once. Keep custom lists and any later
    // explicit choice by the owner, even if it matches the original pair.
    const policy = this.data.policies;
    if (policy.version == null && policy.blockedDevices.length === LEGACY_BLOCKED_DEVICES.length &&
        LEGACY_BLOCKED_DEVICES.every(model => policy.blockedDevices.includes(model))) {
      this.setPolicies({ blockedDevices: [] });
    }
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
  policies() { return { blockedDevices: [...this.data.policies.blockedDevices] }; }
  setPolicies(input) {
    if (!Array.isArray(input?.blockedDevices) || input.blockedDevices.length > 50) fail("Lista de dispositivos inválida.");
    const blockedDevices = [...new Set(input.blockedDevices.map(deviceModel))];
    if (blockedDevices.some(model => !model)) fail("El modelo no puede estar vacío.");
    this.change(d => {
      d.policies = { ...d.policies, version: 2, blockedDevices };
      for (const job of d.revocations) {
        if (job.reason === "blocked_device" && !blockedDevices.includes(job.blockedDevice) &&
            ["pending", "executing", "review"].includes(job.state)) job.state = "cancelled";
      }
      this.audit(d, "blocked_device_policy_changed", null);
    });
    return this.policies();
  }
  sessionMember(observerId, account, session, d = this.data) {
    if (session.ambiguous) return null;
    const matches = d.events.filter(e => e.observerId === observerId && e.accountId === account.id && e.sessionKey === session.key &&
      e.source === "browser" && e.eventType === "sesion_nueva" && !e.simulated).map(event => this.correlation(event, account, d));
    if (!matches.length || matches.some(match => !match.memberId || Date.parse(match.sourceInterval?.end) > this.now()) ||
      new Set(matches.map(match => match.memberId)).size !== 1) return null;
    const candidate = matches[0].candidates.find(c => c.memberId === matches[0].memberId || c.whatsappPhone === matches[0].memberId);
    return candidate ? { memberId: matches[0].memberId, memberName: candidate.memberName,
      whatsappPhone: candidate.whatsappPhone, whatsappUsername: candidate.whatsappUsername } : null;
  }
  technicalCondition(d, event) {
    const snapshot = d.snapshots.find(s => s.observerId === event.observerId && s.accountId === event.accountId);
    if (snapshot && Date.parse(snapshot.capturedAt) >= Date.parse(event.detectedAt)) return;
    const sameAccount = item => item.observerId === event.observerId && item.accountId === event.accountId;
    if (event.eventType === "fuente_no_disponible" && d.technicalConditions.some(c => sameAccount(c) && c.type === "observador_sin_sesion")) return;
    if (event.eventType === "observador_sin_sesion") {
      d.technicalConditions = d.technicalConditions.filter(c => !sameAccount(c) || c.type !== "fuente_no_disponible");
      d.notices = d.notices.filter(n => n.state !== "pending" || !sameAccount(n) || n.technicalType !== "fuente_no_disponible");
    }
    const current = d.technicalConditions.find(c => sameAccount(c) && c.type === event.eventType);
    if (current) {
      if (Date.parse(event.detectedAt) > Date.parse(current.lastDetectedAt)) current.lastDetectedAt = event.detectedAt;
      return;
    }
    d.technicalConditions.push({ observerId: event.observerId, accountId: event.accountId, type: event.eventType,
      eventId: event.id, firstSeenAt: this.now(), lastDetectedAt: event.detectedAt, notifiedAt: null });
  }
  readyTechnicalConditions(d = this.data) {
    return d.technicalConditions.filter(condition => {
      const observer = d.observers.find(o => o.id === condition.observerId);
      if (condition.notifiedAt !== null || !observer || observer.revoked || !observer.notifications ||
        !observer.accounts.some(a => a.id === condition.accountId && a.enabled)) return false;
      const delay = condition.type === "fuente_no_disponible" ? 180000 : 0;
      if (this.now() - condition.firstSeenAt < delay) return false;
      const previous = d.technicalNotifications.find(n => n.observerId === condition.observerId && n.accountId === condition.accountId && n.type === condition.type);
      return !previous || this.now() - previous.at >= TECHNICAL_DEBOUNCE_MS;
    });
  }
  queueTechnicalNotices(d) {
    for (const condition of this.readyTechnicalConditions(d)) {
      const account = d.observers.find(o => o.id === condition.observerId).accounts.find(a => a.id === condition.accountId);
      const closed = condition.type === "observador_sin_sesion";
      this.notice(d, condition.observerId, [closed ? "⚠️ SESIÓN DEL OBSERVADOR CERRADA" : "⚠️ OBSERVADOR: LECTURA INTERRUMPIDA",
        `Cuenta: ${account.alias}`,
        closed ? "El observador debe recuperar su sesión." : "Sin lectura por al menos 3 minutos.",
        "Aviso técnico: no indica un acceso nuevo.", `Detectado: ${noticeTime(condition.firstSeenAt)}`].join("\n"), condition.eventId);
      const notice = d.notices.at(-1);
      notice.technicalType = condition.type; notice.accountId = condition.accountId;
      condition.notifiedAt = this.now();
      d.technicalNotifications = d.technicalNotifications.filter(n => !(n.observerId === condition.observerId &&
        n.accountId === condition.accountId && n.type === condition.type) && this.now() - n.at < 30 * 86400000);
      d.technicalNotifications.push({ observerId: condition.observerId, accountId: condition.accountId, type: condition.type, at: this.now() });
    }
  }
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
      accounts: o.accounts.map(account => ({ ...account, diagnostics: accountDiagnostics(this, o.id, account) })),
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
      observer.accounts = accounts.map(a => ({ ...a,
        // A delayed sync or old PC autostart must not undo a completed handoff.
        enabled: a.enabled && !d.handoffs.some(record => record.sourceObserverId === id && record.sourceAccountId === a.id),
        registeredAt: observer.accounts.find(old => old.id === a.id)?.registeredAt || new Date(this.now()).toISOString() }));
    });
    return { ok: true };
  }
  handoffAccount(observerId, accountId, input = {}) {
    identifier(accountId);
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !["dryRun", "expectedPlan"].includes(key)) ||
        input.dryRun !== undefined && typeof input.dryRun !== "boolean") fail("Solicitud de relevo inválida.");
    if (input.dryRun !== false) return { dryRun: true, ...publicPlan(prepareAccountHandoff(this, observerId, accountId)) };
    if (!/^[a-f0-9]{64}$/.test(input.expectedPlan || "")) fail("Primero revisa la previsualización del relevo.");
    const completed = this.data.handoffs.find(record => record.sourceObserverId === observerId &&
      record.sourceAccountId === accountId && record.planHash === input.expectedPlan);
    if (completed) return { ...completed.result, alreadyCompleted: true };
    return this.change(data => {
      const plan = prepareAccountHandoff(this, observerId, accountId, data);
      if (plan.planHash !== input.expectedPlan) fail("Las lecturas o asociaciones cambiaron. Revisa una nueva previsualización.", 409);
      if (!plan.sourceStopped) fail("Detén el observador de origen antes de confirmar el relevo.", 409);
      const source = data.observers.find(observer => observer.id === observerId);
      const target = data.observers.find(observer => observer.id === plan.targetObserverId);
      if (data.events.length + plan.evidence.reduce((count, row) => count + row.events.filter(event => !event.targetEventId).length, 0) > 20000)
        fail("El historial necesita espacio antes de transferir las asociaciones.", 507);
      const at = new Date(this.now()).toISOString(), handoffId = crypto.randomUUID();
      applyHandoffEvidence(data, plan, handoffId, at, crypto.randomUUID);
      const grantTransfers = [];
      for (const transfer of plan.grants) {
        const original = data.grants.find(grant => grant.id === transfer.sourceGrantId);
        const grantId = crypto.randomUUID();
        data.grants.push({ ...structuredClone(original), ...transfer.window, id: grantId, observerId: target.id, accountId: plan.targetAccountId,
          baselineKeys: transfer.baselineKeys, transferredFrom: { handoffId, observerId, accountId, grantId: original.id, at } });
        original.transferredTo = { handoffId, observerId: target.id, accountId: plan.targetAccountId, grantId, at };
        grantTransfers.push({ ...transfer, targetGrantId: grantId });
      }
      source.accounts.find(account => account.id === accountId).enabled = false;
      for (const job of data.revocations.filter(job => job.observerId === observerId && job.accountId === accountId && job.state === "pending"))
        job.state = "cancelled";
      // This operation only transfers evidence. It does not send messages,
      // close sessions, remove grants/history, or change customer records.
      const result = { dryRun: false, completed: true, handoffId, ...publicPlan(plan) };
      data.handoffs.push({ id: handoffId, sourceObserverId: observerId, sourceAccountId: accountId, planHash: plan.planHash, at,
        targetObserverId: target.id, targetAccountId: plan.targetAccountId, evidence: plan.evidence, grantTransfers, result });
      data.audit.push({ action: "observer_account_handoff", observerId, targetObserverId: target.id,
        accountId, targetAccountId: plan.targetAccountId, bindingCount: result.bindingCount,
        reviewGrantCount: result.reviewGrantCount, unattributedEvidenceCount: result.unattributedEvidenceCount, handoffId, at });
      return result;
    });
  }
  grantContext(d = this.data) {
    const events = new Map();
    for (const event of d.events) {
      if (!event.sessionKey || event.source !== "browser" || event.simulated) continue;
      const scope = `${event.observerId}:${event.accountId}`;
      if (!events.has(scope)) events.set(scope, new Map());
      const account = events.get(scope);
      if (!account.has(event.sessionKey)) account.set(event.sessionKey, []);
      account.get(event.sessionKey).push(event);
    }
    return { events, emissions: new Map(d.emissions.map(e => [e.id, e])),
      transferredGrants: new Set(d.grants.filter(grant => isTransferredGrant(grant, d)).map(grant => grant.id)),
      snapshots: new Map(d.snapshots.map(s => [`${s.observerId}:${s.accountId}`, s])) };
  }
  grantState(grant, snapshot, context, previous = null, explain = false) {
    if (context.transferredGrants?.has(grant.id)) return { kind: "transferred", notBefore: null };
    const emission = context.emissions.get(grant.emissionId);
    const sentAt = Date.parse(grant.sentAt || emission?.sentAt);
    const expiresAt = Date.parse(grant.expiresAt || emission?.expiresAt);
    const notBefore = Number.isFinite(expiresAt) ? new Date(expiresAt).toISOString() : null;
    if (!snapshot) return { kind: "awaiting_read", notBefore };
    const events = context.events.get(`${snapshot.observerId}:${snapshot.accountId}`) || new Map();
    const baseline = new Set(grant.baselineKeys || []);
    const related = key => (events.get(key) || []).filter(e => e.match?.candidates?.some(c => c.emissionId === grant.emissionId));
    const causes = [];
    const result = kind => ({ kind, notBefore, ...(explain ? { causes } : {}) });
    for (const session of snapshot.sessions) {
      if (session.current || baseline.has(session.key)) continue;
      const evidence = events.get(session.key) || [];
      if (Number.isFinite(sentAt) && evidence.some(e => Date.parse(e.detectedAt) < sentAt)) continue;
      const matches = related(session.key);
      if (!session.ambiguous && matches.some(e => e.match.memberId === grant.memberId)) {
        causes.push({ sessionKey: session.key, kind: "associated", reasons: ["matching_member"] }); continue;
      }
      if (matches.length) {
        causes.push({ sessionKey: session.key, kind: "review", reasons: [session.ambiguous ? "ambiguous_row" : "ambiguous_match"] }); continue;
      }
      const timedEvidence = evidence.filter(e => Number.isFinite(Date.parse(e.occurredAt)));
      // A newly observed, unrelated login must not hold every member's slot.
      // Keep the slot only if its source minute could overlap this code, or if
      // the observer has not supplied enough timestamp evidence to exclude it.
      const reasons = [];
      if (!timedEvidence.length) reasons.push("missing_session_evidence");
      if (!Number.isFinite(sentAt) || !Number.isFinite(expiresAt)) reasons.push("incomplete_code_window");
      if (timedEvidence.some(e => sentAt < Date.parse(e.occurredAt) + 60000 && expiresAt > Date.parse(e.occurredAt))) reasons.push("overlapping_source_minute");
      if (reasons.length) causes.push({ sessionKey: session.key, kind: "review", reasons });
    }
    if (causes.some(cause => cause.kind === "associated")) return result("associated");
    const unresolved = causes.length > 0;
    const departed = previous?.sessions.some(session => !session.current && !baseline.has(session.key) && related(session.key).length &&
      !snapshot.sessions.some(current => current.key === session.key));
    if (departed && !unresolved) return result("unused");
    if (!Number.isFinite(expiresAt)) return result("unconfirmed");
    const refreshedAt = Date.parse(snapshot.refreshedAt || snapshot.capturedAt);
    if (!Number.isFinite(refreshedAt) || refreshedAt < expiresAt) return result("awaiting_read");
    return result(unresolved ? "review" : "unused");
  }
  reconcileGrants(d, previous = null) {
    const context = this.grantContext(d);
    const before = d.grants.length;
    d.grants = d.grants.filter(grant => {
      if (!grant.emissionId) return true;
      const snapshot = context.snapshots.get(`${grant.observerId}:${grant.accountId}`);
      const old = previous?.observerId === grant.observerId && previous?.accountId === grant.accountId ? previous : null;
      return this.grantState(grant, snapshot, context, old).kind !== "unused";
    });
    return d.grants.length !== before;
  }
  unrecognizedAccess(id, account, session, d = this.data) {
    if (!account.enabled || !account.command || session.current || session.ambiguous || !session.device) return null;
    // Do not act if two PCs/accounts still claim the same command.
    if (d.observers.filter(o => !o.revoked).flatMap(o => o.accounts.filter(a => a.enabled && a.command === account.command)).length !== 1) return null;
    const evidence = d.events.filter(e => e.observerId === id && e.accountId === account.id && e.sessionKey === session.key);
    const floor = Math.max(Date.parse(d.trackingSince), Date.parse(account.registeredAt), Date.parse(d.unrecognizedAccessSince));
    if (!evidence.length || evidence.some(e => e.source !== "browser" || e.simulated || e.eventType !== "sesion_nueva" ||
      e.commandAtReceipt !== account.command || e.device !== session.device || !Number.isFinite(Date.parse(e.receivedAt)) ||
      !(Date.parse(e.occurredAt) >= floor && Date.parse(e.occurredAt) <= Date.parse(e.detectedAt)) ||
      this.correlation(e, account, d).label !== "SIN EMISIÓN RECIENTE REGISTRADA")) return null;
    // A send still in flight or with an uncertain result is not evidence of an
    // unauthorized login. Reservations last 180 seconds from their creation.
    if (d.grants.some(g => g.command === account.command && !g.emissionId && evidence.some(e =>
      g.until > Date.parse(e.occurredAt) && g.until - 180000 < Date.parse(e.occurredAt) + 60000))) return null;
    if (d.emissions.some(em => em.command === account.command && !Number.isFinite(Date.parse(em.expiresAt)) &&
      evidence.some(e => Date.parse(em.sentAt) <= Date.parse(e.detectedAt) &&
        Date.parse(em.sentAt) + 60000 > Date.parse(e.occurredAt)))) return null;
    // The observer already requires two stable reads. A later emission cannot
    // explain an earlier observation. Recheck delayed deliveries at claim time.
    // A stale tab (or an old queued event) still requires a fresh page.
    const notBefore = Math.max(...evidence.flatMap(e => [Date.parse(e.occurredAt),
      Date.parse(e.detectedAt) - 30000, Date.parse(e.receivedAt) - 60000]));
    return { event: evidence[0], notBefore };
  }
  readRequests(id) {
    const observer = this.data.observers.find(o => o.id === id && !o.revoked);
    if (!observer) return [];
    const context = this.grantContext(), requests = new Map();
    for (const grant of this.data.grants) {
      if (grant.observerId !== id || !grant.emissionId || !observer.accounts.some(a => a.id === grant.accountId && a.enabled)) continue;
      const state = this.grantState(grant, context.snapshots.get(`${id}:${grant.accountId}`), context);
      if (state.kind !== "awaiting_read" || !state.notBefore) continue;
      const previous = requests.get(grant.accountId);
      if (!previous || state.notBefore < previous.notBefore) requests.set(grant.accountId, { accountId: grant.accountId, notBefore: state.notBefore });
    }
    const requestRead = (accountId, mark, snapshot) => {
      if (Date.parse(snapshot.refreshedAt) >= mark) return;
      const notBefore = new Date(mark).toISOString(), previous = requests.get(accountId);
      if (!previous || notBefore < previous.notBefore) requests.set(accountId, { accountId, notBefore });
    };
    for (const account of observer.accounts.filter(a => a.enabled)) {
      const snapshot = context.snapshots.get(`${id}:${account.id}`);
      if (!snapshot) continue;
      for (const session of snapshot.sessions) {
        const candidate = this.unrecognizedAccess(id, account, session);
        if (candidate) requestRead(account.id, candidate.notBefore, snapshot);
      }
      for (const job of this.data.revocations.filter(j => j.observerId === id && j.accountId === account.id &&
        individualClose(j) && j.state === "executing")) {
        const mark = verificationMark(job);
        requestRead(account.id, mark, snapshot);
        if (Date.parse(snapshot.refreshedAt) >= mark && snapshot.sessions.some(row => row.key === job.sessionKey))
          requestRead(account.id, job.claimedAt + CLOSE_PERMISSION_MS + 1, snapshot);
      }
    }
    return [...requests.values()];
  }
  setSnapshots(id, input) {
    if (!Array.isArray(input) || input.length > 200) fail("Lecturas inválidas.");
    const observer = this.data.observers.find(o => o.id === id);
    const normalized = input.map(s => {
      if (!observer.accounts.some(a => a.id === s.accountId)) fail("Cuenta no registrada.");
      if (!Array.isArray(s.sessions) || s.sessions.length > 200 || !s.sessions.every(x => /^[a-f0-9]{64}$/.test(x.key) && typeof x.current === "boolean")) fail("Sesiones inválidas.");
      if (s.sessions.filter(x => x.current).length !== 1 || new Set(s.sessions.map(x => x.key)).size !== s.sessions.length) fail("Lectura incompleta.");
      const capturedAt = utc(s.capturedAt), refreshedAt = s.refreshedAt ? utc(s.refreshedAt) : null;
      if (refreshedAt && Date.parse(refreshedAt) > Date.parse(capturedAt)) fail("La recarga no puede ser posterior a la captura.");
      return { observerId: id, accountId: s.accountId, capturedAt, refreshedAt,
        closeVersion: [2,3].includes(s.closeVersion) ? s.closeVersion : 1,
        shortTrustedLogout: s.closeVersion === 3 && s.shortTrustedLogout === true,
        sessions: s.sessions.map(x => ({ key: x.key, current: x.current, ambiguous: x.ambiguous === true, device: text(x.device, 100) })) };
    });
    this.change(d => { for (const s of normalized) {
      const old = d.snapshots.find(x => x.observerId === id && x.accountId === s.accountId);
      if (old && Date.parse(old.capturedAt) >= Date.parse(s.capturedAt)) continue;
      d.snapshots = d.snapshots.filter(x => x.observerId !== id || x.accountId !== s.accountId);
      d.snapshots.push(s);
      const recoveredTypes = new Set(d.technicalConditions.filter(c => c.observerId === id && c.accountId === s.accountId &&
        Date.parse(s.capturedAt) >= Date.parse(c.lastDetectedAt)).map(c => c.type));
      d.technicalConditions = d.technicalConditions.filter(c => c.observerId !== id || c.accountId !== s.accountId || !recoveredTypes.has(c.type));
      d.notices = d.notices.filter(n => n.state !== "pending" || n.observerId !== id || n.accountId !== s.accountId || !recoveredTypes.has(n.technicalType));
      this.reconcileGrants(d, old);
      for (const job of d.revocations.filter(j=>j.observerId===id && j.accountId===s.accountId && j.state==="executing")) {
        if (individualClose(job)) {
          if (!(Date.parse(s.refreshedAt) >= verificationMark(job))) continue;
          const remaining = s.sessions.find(session => session.key === job.sessionKey);
          if (remaining?.current || remaining?.ambiguous) { job.state = "cancelled"; continue; }
          if (remaining) continue;
          if (job.reason === "unrecognized_access") {
            job.state = "confirmed"; job.confirmedAt = new Date(this.now()).toISOString();
            this.audit(d, "unrecognized_access_closed", id);
            const account = observer.accounts.find(a => a.id === s.accountId);
            this.notice(d, id, ["🚫 ACCESO SIN CÓDIGO REGISTRADO CERRADO", `Cuenta: ${account?.alias || "Desconocida"}`,
              `Dispositivo: ${job.device || "no identificado"}`, `Acceso: ${noticeTime(job.occurredAt, false)}`,
              `Cierre confirmado: ${noticeTime(this.now())}`, "WhatsApp: no identificado"].join("\n"));
            continue;
          }
        }
        if (job.reason === "blocked_device") {
          if (Date.parse(s.capturedAt) <= job.claimedAt) continue;
          if (s.sessions.some(session => session.key === job.sessionKey && session.current)) { job.state = "cancelled"; continue; }
          const remaining = s.sessions.filter(session => !session.current && deviceModel(session.device) === job.blockedDevice).length;
          if (remaining < job.countBefore || !job.ambiguous && !s.sessions.some(session => session.key === job.sessionKey)) {
            job.state = "confirmed"; job.confirmedAt = new Date(this.now()).toISOString();
            this.audit(d, "blocked_device_closed", id);
            const account = observer.accounts.find(a => a.id === s.accountId);
            const member = account && this.sessionMember(id, account, { key: job.sessionKey, ambiguous: job.ambiguous }, d);
            this.notice(d, id, ["🚫 SESIÓN CERRADA · DISPOSITIVO BLOQUEADO", `Cuenta: ${account?.alias || "Desconocida"}`,
              `Modelo: ${job.blockedDevice}`,
              memberBrief(member), "Cierre confirmado por una nueva lectura.", `Confirmado: ${noticeTime(this.now())}`].join("\n"));
          }
          continue;
        }
        if (!s.sessions.some(x=>x.key===job.sessionKey)) {
          job.state="confirmed";job.confirmedAt=new Date(this.now()).toISOString();this.audit(d,"session_expiry_confirmed",id);
          const account = observer.accounts.find(a => a.id === s.accountId);
          const member = account && this.sessionMember(id, account, { key: job.sessionKey, ambiguous: false }, d);
          this.notice(d,id,["🛡️ SESIÓN CERRADA POR VENCIMIENTO", `Cuenta: ${account?.alias || "Desconocida"}`,
            memberBrief(member), `Último día pagado: ${job.expiryDate}`, `Cierre confirmado: ${noticeTime(this.now())}`].join("\n"));
        }
      }
    } });
    return { ok: true };
  }
  deviceUsage(memberIds, quotaKey, context) {
    const belongs = (id, evidence) => {
      const key = evidence?.quotaKey || (evidence && deviceLimitKey(evidence));
      // Prefer a recorded phone over an access id that may have been reassigned.
      if (quotaKey?.startsWith("phone:") && key?.startsWith("phone:")) return quotaKey === key;
      return memberIds.has(id) || Boolean(quotaKey && key === quotaKey);
    };
    let active = 0;
    const scopes = new Map();
    for (const observer of this.data.observers) {
      if (observer.revoked) continue;
      for (const account of observer.accounts) {
        if (!account.enabled || !account.command) continue;
        const scope = observer.id + ":" + account.id;
        scopes.set(scope, account);
        const snapshot = context.snapshots.get(scope);
        const events = context.events.get(scope);
        if (!snapshot || !events) continue;
        for (const session of snapshot.sessions) {
          if (session.current || session.ambiguous) continue;
          const matches = (events.get(session.key) || []).some(event => {
            const id = event.match?.memberId;
            if (!id || !belongs(id, event.match.candidates?.[0])) return false;
            return this.correlation(event, account).memberId === id;
          });
          if (matches) active++;
        }
      }
    }
    let pending = 0, review = false;
    for (const grant of this.data.grants) {
      if (!grant.emissionId && grant.until <= this.now()) continue;
      const scope = grant.observerId + ":" + grant.accountId;
      if (grant.observerId && !scopes.has(scope)) continue;
      if (!belongs(grant.memberId, grant.quotaKey ? grant : context.emissions.get(grant.emissionId))) continue;
      // Each reservation must be checked against its own account's snapshots.
      const kind = grant.emissionId ? this.grantState(grant, context.snapshots.get(scope), context).kind : "sending";
      if (["associated", "transferred", "unused"].includes(kind)) continue;
      pending++;
      if (kind === "review" || kind === "unconfirmed") review = true;
    }
    return { active, pending, review };
  }
  reserveSession(ownerId, { command, memberId, maxSessions = 1, whatsappPhone: phone, whatsappUsername, requestId,
      quotaMemberIds = [], quotaKey = deviceLimitKey({whatsappPhone:phone, whatsappUsername}) }) {
    if (ownerId !== "owner") return { allowed: true };
    const initialContext = this.grantContext();
    if (this.data.grants.some(g => g.emissionId && this.grantState(g, initialContext.snapshots.get(`${g.observerId}:${g.accountId}`), initialContext).kind === "unused"))
      this.change(d => this.reconcileGrants(d));
    const accounts = this.data.observers.filter(o => !o.revoked).flatMap(o => o.accounts.filter(a => a.enabled && a.command === command).map(a => ({ ...a, observerId: o.id })));
    if (!accounts.length) return { allowed: true };
    const unavailable = { allowed: false, reason: "session_read_unavailable" };
    if (accounts.length !== 1) return unavailable;
    const account = accounts[0];
    if (this.getMembership(command,memberId)?.expired) return {allowed:false,message:"El periodo de acceso de tu registro ya venció. Renueva para volver a solicitar el código."};
    const snapshot = this.data.snapshots.find(s => s.observerId === account.observerId && s.accountId === account.id);
    if (!snapshot || this.now() - Date.parse(snapshot.capturedAt) > 300000) return unavailable;
    const {active,pending,review} = this.deviceUsage(new Set([memberId, ...quotaMemberIds]), quotaKey, this.grantContext());
    const limit = Number.isInteger(maxSessions) && maxSessions >= 1 && maxSessions <= 20 ? maxSessions : 1;
    if (active + pending >= limit) {
      this.additionalAccessNotice(account, { memberId, whatsappPhone: phone, whatsappUsername, requestId }, active, pending, limit);
      if (active >= limit) return { allowed: false, reason: "session_limit" };
      if (review) return { allowed: false, reason: "session_review_required" };
      return { allowed: false, reason: "awaiting_session_read" };
    }
    const grantId = crypto.randomUUID();
    this.change(d => {
      d.grants = d.grants.filter(g => g.emissionId || g.until > this.now());
      d.grants.push({ id: grantId, command, memberId, quotaKey, observerId: account.observerId, accountId: account.id,
        baselineKeys: snapshot.sessions.map(s => s.key), until: this.now() + 180000 });
    });
    return { allowed: true, grantId };
  }
  additionalAccessNotice(account, member, active, pending, limit) {
    // Deduplicate delivery of the same WhatsApp request, including after a restart.
    // A new request gets its own notice; a pending code is not a confirmed login.
    const requestKey = member.requestId ? hash(JSON.stringify([account.observerId, account.id, member.memberId, member.requestId])) : null;
    if (requestKey && this.data.notices.some(n => n.requestKey === requestKey)) return;
    this.change(d => {
      const notice = this.notice(d, account.observerId, ["⚠️ SOLICITUD DE ACCESO ADICIONAL",
        `Cuenta: ${account.alias}`, memberBrief(member, false), `Solicitud: ${noticeTime(this.now())}`,
        active >= limit ? `Sesiones asociadas: ${active}/${limit}. Código retenido.`
          : `Sesiones asociadas: ${active}/${limit}; códigos pendientes: ${pending}.`,
        active >= limit ? "No se envió respuesta al miembro." : "Acceso previo sin confirmar. Sin respuesta al miembro."
      ].join("\n"));
      if (notice) notice.requestKey = requestKey;
    });
  }
  releaseSession(grantId) { if (grantId) this.change(d => { d.grants = d.grants.filter(g => g.id !== grantId); }); }
  revocations(id) {
    const observer=this.data.observers.find(o=>o.id===id && !o.revoked);
    if (!observer) return [];
    const candidates=[];
    const blocked = new Set(this.data.policies.blockedDevices);
    for (const account of observer.accounts.filter(a=>a.enabled)) {
      const snapshot=this.data.snapshots.find(s=>s.observerId===id && s.accountId===account.id);
      if (!snapshot || this.now()-Date.parse(snapshot.capturedAt)>300000) continue;
      for (const model of blocked) {
        const sessions = snapshot.sessions.filter(session => !session.current && deviceModel(session.device) === model);
        if (!sessions.length) continue;
        const previous = this.data.revocations.filter(j => j.observerId === id && j.accountId === account.id && j.reason === "blocked_device" && j.blockedDevice === model);
        const existing = previous.find(j => ["pending", "executing", "review"].includes(j.state) &&
          (j.state === "executing" && (sessions.some(s => s.key === j.sessionKey) || j.ambiguous && sessions.length >= j.countBefore) ||
            sessions.length === j.countBefore && sessions.some(s => s.key === j.sessionKey)));
        if (existing) { candidates.push(existing); continue; }
        const session = sessions[0];
        const ambiguous = session.ambiguous || previous.some(j => j.ambiguousKeys?.includes(session.key));
        const member = this.sessionMember(id, account, { ...session, ambiguous });
        const jobId = hash([id, account.id, "blocked_device", model, session.key, sessions.length, previous.at(-1)?.id || "initial"].join(":"));
        candidates.push({ id: jobId, observerId: id, accountId: account.id, command: account.command,
          reason: "blocked_device", blockedDevice: model, sessionKey: session.key, countBefore: sessions.length,
          ambiguous, ambiguousKeys: sessions.filter(s => s.ambiguous).map(s => s.key),
          memberId: member?.memberId || null, memberName: member?.memberName || null,
          whatsappPhone: member?.whatsappPhone || null, whatsappUsername: member?.whatsappUsername || null,
          state: "pending", createdAt: this.now(), attempts: 0 });
      }
      if (!account.command) continue;
      for (const session of snapshot.sessions.filter(s=>!s.current && !s.ambiguous && !blocked.has(deviceModel(s.device)))) {
        const unrecognized = this.unrecognizedAccess(id, account, session);
        if (unrecognized && this.now() >= unrecognized.notBefore && Date.parse(snapshot.refreshedAt) >= unrecognized.notBefore &&
          !this.data.technicalConditions.some(c => c.observerId === id && c.accountId === account.id)) {
          const jobId = hash([id, account.id, "unrecognized_access", session.key, unrecognized.event.id].join(":"));
          candidates.push({ id: jobId, observerId: id, accountId: account.id, command: account.command,
            reason: "unrecognized_access", sessionKey: session.key, device: session.device,
            eventId: unrecognized.event.id, occurredAt: unrecognized.event.occurredAt, closeVersion: snapshot.closeVersion || 1,
            state: "pending", createdAt: this.now(), attempts: 0 });
          continue;
        }
        const event=this.data.events.find(e=>e.observerId===id && e.accountId===account.id && e.sessionKey===session.key && e.match?.memberId &&
          e.source==="browser" && !e.simulated && e.eventType==="sesion_nueva" && e.commandAtReceipt===account.command);
        if (!event) continue;
        if (this.data.technicalConditions.some(c => c.observerId === id && c.accountId === account.id)) continue;
        const match=this.correlation(event,account);
        if (!match.memberId || match.memberId!==event.match.memberId) continue;
        if (Date.parse(match.sourceInterval?.end) > this.now()) continue;
        const membership=this.getMembership(account.command,match.memberId);
        if (!membership?.expired) continue;
        const jobId=hash([id,account.id,session.key,membership.revision].join(":"));
        candidates.push({id:jobId,observerId:id,accountId:account.id,command:account.command,sessionKey:session.key,memberId:event.match.memberId,
          expiryDate:membership.expiryDate,revision:membership.revision,device:session.device,closeVersion:snapshot.closeVersion || 1,
          state:"pending",createdAt:this.now(),attempts:0});
      }
    }
    this.change(d=>{
      for (const job of candidates) {
        const existing = d.revocations.find(old => old.id === job.id);
        if (!existing) d.revocations.push(job);
        else if (individualClose(job)) {
          const snapshot = d.snapshots.find(s => s.observerId === id && s.accountId === job.accountId);
          // Only the currently eligible candidate (same revision/association or
          // same unrecognized event) can be retried. Never replay the old queue.
          const refreshed = Date.parse(snapshot.refreshedAt);
          const upgraded = (existing.closeVersion || 0) < job.closeVersion &&
            (job.closeVersion === 3 || job.reason === "unrecognized_access" && existing.attempts >= 2);
          // Permit one early retry of an unrecognized dialog on a capable
          // worker. Keep protocol 3 so older servers still require a recheck.
          const dialogUpgrade = snapshot.shortTrustedLogout && !existing.shortTrustedLogout &&
            existing.state === "review" && existing.outcome === "dialog_unrecognized";
          const due = job.closeVersion === 3 && existing.retryAt && refreshed >= existing.retryAt;
          if (existing.state === "cancelled" && existing.attempts < 2 && !existing.retryAt) existing.state = "pending";
          if (["review","cancelled"].includes(existing.state) && (upgraded || dialogUpgrade || due) &&
              refreshed > (existing.claimedAt || 0) + CLOSE_PERMISSION_MS &&
              this.now() - refreshed <= 60000) {
            existing.closeVersion = job.closeVersion;
            if (snapshot.shortTrustedLogout) existing.shortTrustedLogout = true;
            existing.device = job.device;
            delete existing.retryAt;
            existing.state = "pending";
            this.audit(d, job.reason ? "unrecognized_access_rechecked" : "session_expiry_rechecked", id);
          }
        }
      }
      for (const job of d.revocations.filter(j=>j.observerId===id && ["pending","executing"].includes(j.state))) {
        if (!candidates.some(c=>c.id===job.id)) {
          // A parallel sync can upload the DOM after the click but before
          // reloading. Missing there is neither confirmation nor cancellation.
          if (job.state === "executing" && individualClose(job)) {
            const snapshot = d.snapshots.find(s => s.observerId === id && s.accountId === job.accountId);
            if (observer.accounts.some(a => a.id === job.accountId && a.enabled && a.command === job.command) &&
                snapshot && !(Date.parse(snapshot.refreshedAt) >= verificationMark(job)) &&
                !snapshot.sessions.some(s => s.key === job.sessionKey)) continue;
          }
          job.state="cancelled";
        }
        else if (job.state === "executing" && individualClose(job)) {
          const snapshot = d.snapshots.find(s => s.observerId === id && s.accountId === job.accountId);
          if (!(Date.parse(snapshot.refreshedAt) >= Math.max(verificationMark(job), job.claimedAt + CLOSE_PERMISSION_MS + 1))) continue;
          job.state = job.attempts < 2 ? "pending" : "review";
          if (job.state === "review") {
            job.retryAt = this.now() + retryDelay(job.attempts);
            this.revocationReviewNotice(d, job);
          }
        }
        else if (job.state==="executing" && this.now()-job.claimedAt>120000) {
          job.state=job.attempts<2 ? "pending" : "review";
        }
      }
      d.revocations=d.revocations.filter(j=>["pending","executing","review"].includes(j.state) || this.now()-j.createdAt<180*86400000);
    });
    return this.data.revocations.filter(j=>j.observerId===id && j.state==="pending")
      .sort((a,b) => a.attempts-b.attempts || b.createdAt-a.createdAt)
      .map(({observerId,command,...j})=>j);
  }
  claimRevocation(id,jobId) {
    // Refresh the existing paid record immediately before allowing the UI action.
    this.revocations(id);
    const job=this.data.revocations.find(j=>j.id===jobId && j.observerId===id && j.state==="pending");
    if (!job) return {allowed:false};
    let permission;
    this.change(d=>{
      const j=d.revocations.find(x=>x.id===jobId);
      if (j.reason === "blocked_device") {
        const snapshot = d.snapshots.find(s => s.observerId === id && s.accountId === j.accountId);
        const session = snapshot?.sessions.find(s => s.key === j.sessionKey && !s.current && deviceModel(s.device) === j.blockedDevice);
        if (!d.policies.blockedDevices.includes(j.blockedDevice) || !session || this.now()-Date.parse(snapshot.capturedAt)>300000) { j.state="cancelled"; return; }
        j.countBefore = snapshot.sessions.filter(s => !s.current && deviceModel(s.device) === j.blockedDevice).length;
        j.ambiguous = j.ambiguous || session.ambiguous;
      }
      j.state="executing";j.attempts++;j.claimedAt=this.now();
      delete j.resultAt;
      delete j.outcome;
      if (individualClose(j)) {
        const snapshot = d.snapshots.find(s => s.observerId === id && s.accountId === j.accountId);
        j.closeVersion = Math.max(j.closeVersion || 0, snapshot.closeVersion || 1);
        if (snapshot.shortTrustedLogout) j.shortTrustedLogout = true;
      }
      this.audit(d,j.reason === "blocked_device" ? "blocked_device_close_claimed" :
        j.reason === "unrecognized_access" ? "unrecognized_access_close_claimed" : "session_expiry_claimed",id);
      permission = {allowed:true,sessionKey:j.sessionKey,accountId:j.accountId,validUntil:this.now()+CLOSE_PERMISSION_MS,
        ...(individualClose(j) && j.closeVersion===3 ? {attempt:j.attempts} : {}),
        ...(j.reason === "unrecognized_access" ? { reason: j.reason } : {}),
        ...(j.reason === "blocked_device" ? {reason:j.reason,blockedDevice:j.blockedDevice,countBefore:j.countBefore,ambiguous:j.ambiguous} : {})};
    });
    return permission || {allowed:false};
  }
  recheckRevocation(id,jobId,attempt) {
    // Recompute both the live paid record and the evidence just before
    // submitting a browser confirmation. Never extend a permission here.
    this.revocations(id);
    const j=this.data.revocations.find(x=>x.id===jobId && x.observerId===id);
    if (!j || !individualClose(j) || j.state!=="executing" || j.attempts!==attempt || j.resultAt ||
        this.now()>=j.claimedAt+CLOSE_PERMISSION_MS) return {allowed:false};
    // Do not reauthorize a missing row while waiting for a fresh page.
    const snapshot=this.data.snapshots.find(s=>s.observerId===id && s.accountId===j.accountId);
    return {allowed:!!snapshot?.sessions.some(s=>s.key===j.sessionKey && !s.current && !s.ambiguous)};
  }
  reportRevocation(id,jobId,state,outcome,attempt) {
    if (!["awaiting_confirmation","review","cancelled"].includes(state)) fail("Resultado inválido.");
    this.change(d=>{
      const job=d.revocations.find(j=>j.id===jobId && j.observerId===id);
      if (!job) fail("Operación no encontrada.",404);
      if (!["pending","executing"].includes(job.state)) return;
      if (attempt != null && (job.state !== "executing" || attempt !== job.attempts)) return;
      if (state === "awaiting_confirmation") {
        if (individualClose(job) && job.state === "executing") {
          job.resultAt ||= this.now();
          if (closeOutcomes.has(outcome)) job.outcome = outcome;
        }
        return;
      }
      job.state=state;
      if (state==="review") {
        if (individualClose(job)) {
          job.retryAt = this.now() + retryDelay(job.attempts);
          if (closeOutcomes.has(outcome)) job.outcome = outcome;
        }
        this.revocationReviewNotice(d, job);
      }
    });
    return {ok:true};
  }
  revocationReviewNotice(d, job) {
    if (individualClose(job)) {
      if (job.reviewNotifiedAt || job.attempts > 2) return;
      job.reviewNotifiedAt = this.now();
    }
    const account = d.observers.find(observer => observer.id === job.observerId)?.accounts.find(account => account.id === job.accountId);
    this.notice(d, job.observerId, [job.reason === "blocked_device" ? "⚠️ CIERRE DE DISPOSITIVO BLOQUEADO PENDIENTE" :
      job.reason === "unrecognized_access" ? "⚠️ CIERRE DE ACCESO SIN CÓDIGO PENDIENTE" : "⚠️ CIERRE POR VENCIMIENTO PENDIENTE",
      `Cuenta: ${account?.alias || "Desconocida"}`, ...(job.reason === "blocked_device" ? [`Modelo: ${job.blockedDevice}`] : []),
      ...(individualClose(job) ? [`Dispositivo: ${job.device || "no identificado"}`] : []),
      memberBrief(account && this.sessionMember(job.observerId, account, { key: job.sessionKey, ambiguous: job.ambiguous }, d)),
      `Revisión: ${noticeTime(this.now())}`, job.outcome === "unconfirmed_ui"
        ? "Chrome no confirmó la acción. Revisa el dispositivo." : job.closeVersion === 3
          ? "Se reintentará si sigue activo y corresponde cerrarlo." : "Cierre sin confirmar. Revisa el historial."].join("\n"));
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
        whatsappPhone: whatsappPhone(event.whatsappPhone),
        whatsappUsername: normalizeWhatsAppUsername(event.whatsappUsername, { allowBare: true }) || null });
      const grant = d.grants.find(g => g.id === event.grantId);
      if (grant) { grant.emissionId = emissionId; grant.sentAt = d.emissions[d.emissions.length - 1].sentAt; grant.expiresAt = d.emissions[d.emissions.length - 1].expiresAt; }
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
        if (stored.match.candidates.length) {
          for (const job of d.revocations.filter(j => j.observerId === stored.observerId && j.accountId === stored.accountId &&
            j.sessionKey === stored.sessionKey && j.reason === "unrecognized_access" && ["pending", "executing"].includes(j.state))) {
            job.state = "cancelled";
            this.audit(d, "unrecognized_access_cancelled_by_emission", stored.observerId);
          }
        }
        if (previousMember && stored.match.memberId !== previousMember) {
          for (const job of d.revocations.filter(j => j.observerId === stored.observerId && j.accountId === stored.accountId &&
            j.sessionKey === stored.sessionKey && j.reason !== "blocked_device" && ["pending", "executing"].includes(j.state))) job.state = "cancelled";
          this.audit(d, "session_association_requires_review", stored.observerId);
        }
      }
      this.reconcileGrants(d);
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
    const firstObservedAt = Date.parse(event.detectedAt);
    const emissions = (evidence.length ? [...d.emissions, ...evidence] : d.emissions)
      .filter(emission => !Number.isFinite(firstObservedAt) || !(Date.parse(emission.sentAt) > firstObservedAt));
    return correlateSession(event, { ...account, command }, emissions, floor);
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
        e.receivedAt = new Date(this.now()).toISOString();
        e.commandAtReceipt = a.command;
        e.match = this.correlation(e, a, d);
        e.correlation = e.match.label;
        d.events.push(e); accepted.push(e.id);
        if (a.enabled && !e.simulated && e.eventType !== "referencia_inicial" && Date.parse(e.detectedAt) >= Date.parse(a.registeredAt)) {
          if (e.source === "browser" && TECHNICAL_EVENTS.has(e.eventType)) { this.technicalCondition(d, e); continue; }
          const suspicious = e.correlation === "SIN EMISIÓN RECIENTE REGISTRADA";
          const member = e.match.memberId && e.match.candidates.find(candidate => candidate.memberId === e.match.memberId || candidate.whatsappPhone === e.match.memberId);
          this.notice(d, id, [suspicious ? "⚠️ ACCESO SOSPECHOSO · REVISAR" : "🛡️ EVENTO DE SEGURIDAD",
            `Cuenta: ${e.alias} · ${e.eventType === "sesion_nueva" ? "Nueva sesión observada" : e.eventType === "sesion_observador" ? "Sesión del observador" : e.eventType}`,
            `Dispositivo: ${[e.device, e.os].filter(Boolean).join(" · ") || "no identificado"}`,
            memberBrief(member, false), `Código del bot: ${CORRELATION_BRIEF[e.correlation] || "requiere revisión"}`,
            e.occurredAt ? `Acceso: ${noticeTime(e.occurredAt, false)}` : `Detectado: ${noticeTime(e.detectedAt)}`
          ].join("\n"), e.id);
        }
      }
      this.reconcileGrants(d);
      this.queueTechnicalNotices(d);
      return { accepted };
    });
  }
  notice(d, observerId, message, eventId = null) {
    if (!d.observers.find(o => o.id === observerId)?.notifications) return;
    d.notices = d.notices.filter(n => n.state === "pending" || this.now() - n.createdAt < 30 * 86400000);
    if (d.notices.length >= 10000) fail("Cola de notificaciones completa.", 507);
    const notice = { id: crypto.randomUUID(), observerId, eventId, message, state: "pending", createdAt: this.now() };
    d.notices.push(notice);
    return notice;
  }
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      if (this.readyTechnicalConditions().length) this.change(d => this.queueTechnicalNotices(d));
      const offline = this.data.observers.filter(o => !o.revoked && o.state === "CONECTADO" && this.now() - Date.parse(o.lastSeen) > 180000);
      if (offline.length) this.change(d => { for (const item of offline) {
        d.observers.find(o => o.id === item.id).state = "SIN CONEXIÓN";
        this.notice(d, item.id, "⚠️ OBSERVADOR SIN CONEXIÓN\nNo llegan señales de la PC.\nEstado de las cuentas sin confirmar.");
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
    router.get("/policies", (_req, res) => res.json(this.policies()));
    router.put("/policies", admin, (req, res) => res.json(this.setPolicies(req.body)));
    router.post("/register", admin, (req, res) => res.status(201).json(this.register(req.body.name)));
    router.post("/repair-registration", admin, (req, res) => {
      const { registrationPlan, restoreRegistration } = require("./observer-registration");
      const { sourceId, targetId, expectedPlan } = req.body;
      res.json(expectedPlan ? restoreRegistration(this,sourceId,targetId,expectedPlan)
        : registrationPlan(this,sourceId,targetId));
    });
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
        this.notice(d,observer.id,"🛡️ PRUEBA DE CONEXIÓN\nObservador vinculado al bot.\nEste es un mensaje de prueba.");
        const notice=d.notices[d.notices.length-1];notice.test=true;result={id:notice.id,state:notice.state};
      });
      res.json(result);
    });
    router.put("/accounts", device, (req, res) => res.json(this.setAccounts(req.observer.id, req.body.accounts)));
    router.post("/accounts/:accountId/handoff", device, (req, res) => res.json(this.handoffAccount(req.observer.id, req.params.accountId, req.body)));
    router.put("/snapshots", device, (req, res) => res.json(this.setSnapshots(req.observer.id, req.body.snapshots)));
    router.get("/read-requests", device, (req, res) => res.json({ requests: this.readRequests(req.observer.id) }));
    router.patch("/preferences", device, (req, res) => {
      if (typeof req.body.notifications !== "boolean") return res.status(400).json({ error: "Preferencia inválida." });
      this.change(d => { d.observers.find(o => o.id === req.observer.id).notifications = req.body.notifications; });
      res.json({ ok: true });
    });
    router.get("/revocations",device,(req,res)=>res.json({jobs:this.revocations(req.observer.id)}));
    router.post("/revocations/:id/claim",device,(req,res)=>res.json(this.claimRevocation(req.observer.id,req.params.id)));
    router.post("/revocations/:id/recheck",device,(req,res)=>res.json(this.recheckRevocation(req.observer.id,req.params.id,req.body.attempt)));
    router.post("/revocations/:id/result",device,(req,res)=>res.json(this.reportRevocation(req.observer.id,req.params.id,req.body.state,req.body.outcome,req.body.attempt)));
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
