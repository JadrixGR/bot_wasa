"use strict";

const crypto = require("node:crypto");
const { accountDiagnostics, freshSnapshot } = require("./observer-diagnostics");
const UI_SERVICES = ["ChatGPT Web", "ChatGPT Android App", "ChatGPT iOS App", "ChatGPT Desktop", "ChatGPT macOS", "ChatGPT Windows", "ChatGPT Windows App", "ChatGPT macOS App"];
const SESSION_EVENTS = new Set(["sesion_nueva", "referencia_inicial", "sesion_observador"]);
const digest = value => crypto.createHash("sha256").update(value).digest("hex");
const reject = (reason, message) => { throw Object.assign(new Error(message), { status: 409, reason }); };
const scopeKey = (observerId, accountId) => `${observerId}:${accountId}`;
const scopedEvents = (data, observerId, accountId, key) => data.events.filter(event => event.observerId === observerId &&
  event.accountId === accountId && event.sessionKey === key && event.source === "browser" && !event.simulated && SESSION_EVENTS.has(event.eventType));

// BrowserProvider hashes Python json.dumps(..., ensure_ascii=True), including
// its comma spaces. Verify the existing reference instead of trusting a match
// on the displayed minute or accepting a caller-supplied member/session pair.
function fingerprint(accountId, descriptor, ordinal = 1) {
  const fields = [accountId, descriptor.service, descriptor.device, descriptor.os, descriptor.sourceTime];
  const identity = `[${fields.map(value => JSON.stringify(value).replace(/[\u007f-\uffff]/g,
    character => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`)).join(", ")}]`;
  return digest(`${identity}:${ordinal}`);
}

function descriptorFor(data, observerId, account, session) {
  const events = scopedEvents(data, observerId, account.id, session.key);
  const descriptors = [];
  for (const event of events) {
    if (event.commandAtReceipt !== account.command || !event.device || !event.os || !event.sourceTime ||
        !Number.isFinite(Date.parse(event.occurredAt)) || event.device !== session.device) return null;
    const matches = UI_SERVICES.map(service => ({ service, device: event.device, os: event.os,
      sourceTime: event.sourceTime, occurredAt: new Date(event.occurredAt).toISOString() }))
      .filter(descriptor => fingerprint(account.id, descriptor) === session.key);
    if (matches.length !== 1) return null;
    descriptors.push(matches[0]);
  }
  return descriptors.length && new Set(descriptors.map(value => JSON.stringify(value))).size === 1 ? descriptors[0] : null;
}

function uniqueRow(snapshot, accountId, descriptor) {
  const keys = new Set(Array.from({ length: snapshot.sessions.length }, (_, index) => fingerprint(accountId, descriptor, index + 1)));
  const matches = snapshot.sessions.filter(session => keys.has(session.key));
  return matches.length === 1 && matches[0].key === fingerprint(accountId, descriptor) &&
    !matches[0].current && !matches[0].ambiguous ? matches[0] : null;
}

const normalized = value => String(value).normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
const sameDescriptor = (a, b) => a && b && ["service", "device", "os"].every(field => normalized(a[field]) === normalized(b[field])) && a.occurredAt === b.occurredAt;

function destinationRow(data, observer, account, snapshot, descriptor) {
  const matches = [];
  for (const session of snapshot.sessions) {
    const events = scopedEvents(data, observer.id, account.id, session.key);
    // A different device, OS or instant excludes a row. For a potential match,
    // verify its OWN locale-dependent fingerprint before comparing descriptors.
    if (!events.length) reject("destination_descriptor_uncertain", "Falta evidencia del descriptor de una sesión del destino.");
    if (!events.some(event => normalized(event.device) === normalized(descriptor.device) &&
        normalized(event.os) === normalized(descriptor.os) && Date.parse(event.occurredAt) === Date.parse(descriptor.occurredAt))) continue;
    const own = descriptorFor(data, observer.id, account, session);
    if (!own) reject("destination_descriptor_uncertain", "Una sesión del destino no tiene un descriptor verificable.");
    if (sameDescriptor(descriptor, own)) matches.push({ session, descriptor: own });
  }
  if (matches.length !== 1 || !uniqueRow(snapshot, account.id, matches[0].descriptor))
    reject("destination_session_not_unique", "La misma sesión no aparece de forma única en el destino; no se asignará por la hora solamente.");
  return matches[0];
}

// Only a server handoff record can retire a grant; a bare telemetry flag cannot.
function isTransferredGrant(grant, data) {
  const link = grant.transferredTo;
  const { transferredTo, ...original } = grant;
  return Boolean(link && data.handoffs?.some(record => record.id === link.handoffId &&
    record.sourceObserverId === grant.observerId && record.sourceAccountId === grant.accountId &&
    record.targetObserverId === link.observerId && record.targetAccountId === link.accountId &&
    record.grantTransfers?.some(transfer => transfer.sourceGrantId === grant.id && transfer.targetGrantId === link.grantId &&
      transfer.evidenceHash === digest(JSON.stringify(original)))));
}

function eventProof(event) {
  return JSON.stringify([event.eventType, event.occurredAt, event.detectedAt, event.match?.memberId || null,
    (event.match?.candidates || []).map(candidate => [candidate.emissionId, candidate.memberId, candidate.whatsappPhone,
      candidate.sentAt, candidate.expiresAt]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))]);
}

function applyHandoffEvidence(data, plan, handoffId, at, nextId) {
  const target = data.observers.find(observer => observer.id === plan.targetObserverId);
  const account = target.accounts.find(value => value.id === plan.targetAccountId);
  for (const row of plan.evidence) for (const evidence of row.events) {
    if (evidence.targetEventId) continue;
    const original = data.events.find(event => event.id === evidence.sourceEventId && event.observerId === plan.sourceObserverId);
    data.events.push({ ...structuredClone(original), id: nextId(), observerId: target.id, accountId: account.id,
      alias: account.alias, service: account.service, sessionKey: row.targetSessionKey,
      device: row.targetDescriptor.device, os: row.targetDescriptor.os, sourceTime: row.targetDescriptor.sourceTime,
      transferredFrom: { handoffId, observerId: plan.sourceObserverId, accountId: plan.sourceAccountId,
        eventId: original.id, sessionKey: original.sessionKey, at } });
  }
}

function grantEvidenceWindow(grant, data) {
  const candidates = data.events.filter(event => event.observerId === grant.observerId && event.accountId === grant.accountId)
    .flatMap(event => event.match?.candidates || []).filter(candidate => candidate.emissionId === grant.emissionId);
  const emission = data.emissions.find(value => value.id === grant.emissionId);
  const evidence = [...candidates, ...(emission ? [emission] : [])];
  // Older grants only stored emissionId. Recover absent fields from that exact
  // emission, as grantState does; never replace an explicit invalid/conflicting value.
  const sentAt = Object.hasOwn(grant, "sentAt") ? grant.sentAt : emission?.sentAt;
  const expiresAt = Object.hasOwn(grant, "expiresAt") ? grant.expiresAt : emission?.expiresAt;
  const consistent = grant.memberId && (!emission || emission.command === grant.command) &&
    typeof sentAt === "string" && typeof expiresAt === "string" &&
    Number.isFinite(Date.parse(sentAt)) && Number.isFinite(Date.parse(expiresAt)) &&
    evidence.length && evidence.every(value => (value.memberId || value.whatsappPhone) === grant.memberId &&
      Date.parse(value.sentAt) === Date.parse(sentAt) && Date.parse(value.expiresAt) === Date.parse(expiresAt));
  return consistent ? { sentAt, expiresAt } : null;
}

const causeSignature = causes => JSON.stringify(causes.map(cause => ({ ...cause, reasons: [...cause.reasons].sort() }))
  .sort((a, b) => a.sessionKey.localeCompare(b.sessionKey)));

function prepareAccountHandoff(hub, sourceObserverId, sourceAccountId, data = hub.data) {
  const source = data.observers.find(observer => observer.id === sourceObserverId && !observer.revoked && observer.expiresAt > hub.now());
  const sourceAccount = source?.accounts.find(account => account.id === sourceAccountId && account.enabled);
  if (!sourceAccount?.command) reject("source_unavailable", "La cuenta de origen no está habilitada en este observador.");
  const canonical = hub.getCatalog().filter(account => account.command === sourceAccount.command);
  if (canonical.length !== 1 || !canonical[0].id || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(canonical[0].email || ""))
    reject("canonical_account_uncertain", "El comando no identifica una única cuenta del autenticador con correo registrado.");
  const sourceSnapshot = freshSnapshot(data, source.id, sourceAccount.id, hub.now());
  if (!sourceSnapshot) reject("source_snapshot_unavailable", "Falta una lectura reciente del origen con el reloj correcto.");
  const candidates = data.observers.filter(observer => observer.id !== source.id && !observer.revoked && observer.expiresAt > hub.now())
    .flatMap(observer => observer.accounts.filter(account => account.enabled && account.command === sourceAccount.command)
      .map(account => ({ observer, account, snapshot: freshSnapshot(data, observer.id, account.id, hub.now()) })))
    .filter(candidate => candidate.snapshot && candidate.observer.state === "CONECTADO" &&
      hub.now() - Date.parse(candidate.observer.lastSeen) >= 0 && hub.now() - Date.parse(candidate.observer.lastSeen) <= 180000);
  if (candidates.length !== 1) reject("destination_not_unique", "Se necesita exactamente un observador de destino conectado con una lectura reciente de esta cuenta.");
  const { observer: target, account: targetAccount, snapshot: targetSnapshot } = candidates[0];
  if (sourceAccount.service.trim().toLowerCase() !== targetAccount.service.trim().toLowerCase())
    reject("account_identity_mismatch", "Los servicios de origen y destino no coinciden.");

  const context = hub.grantContext(data), grantStates = [], activeGrants = [], causalKeys = new Set();
  for (const grant of data.grants.filter(value => value.command === sourceAccount.command)) {
    if (isTransferredGrant(grant, data)) continue;
    if (grant.transferredTo) reject("grant_evidence_inconsistent", "Un enlace de traspaso no coincide con su registro de auditoría.");
    const assessment = grant.emissionId ? hub.grantState(grant,
      context.snapshots.get(scopeKey(grant.observerId, grant.accountId)), context, null, true)
      : { kind: Number.isFinite(grant.until) && grant.until <= hub.now() ? "expired_reservation" : "reserved" };
    const state = assessment.kind;
    if (!["associated", "review", "unused", "expired_reservation"].includes(state))
      reject("grant_requires_review", "Hay códigos o cupos sin evidencia suficiente para un relevo conservador.");
    if (["associated", "review"].includes(state)) {
      if (grant.observerId !== source.id || grant.accountId !== sourceAccount.id)
        reject("other_bound_observer", "Otro observador conserva cupos activos para esta cuenta; necesita una revisión separada.");
      const window = grantEvidenceWindow(grant, data);
      if (!window || !assessment.causes?.length ||
          assessment.causes.some(cause => cause.reasons.some(reason => ["missing_session_evidence", "incomplete_code_window", "ambiguous_row"].includes(reason))))
        reject("grant_evidence_inconsistent", "La evidencia de un cupo no permite conservar su restricción con certeza.");
      activeGrants.push({ grant, assessment, window });
      for (const cause of assessment.causes) causalKeys.add(cause.sessionKey);
    }
    grantStates.push({ id: grant.id, state, evidenceHash: digest(JSON.stringify(grant)) });
  }

  const evidence = [];
  for (const session of sourceSnapshot.sessions.filter(value => !value.current)) {
    const events = scopedEvents(data, source.id, sourceAccount.id, session.key);
    const logins = events.filter(event => event.eventType === "sesion_nueva");
    const matches = logins.map(event => hub.correlation(event, sourceAccount, data));
    if (!causalKeys.has(session.key) && !logins.some(event => event.match?.memberId) && !matches.some(match => match.candidates?.length)) continue;
    const member = hub.sessionMember(source.id, sourceAccount, session, data);
    if (logins.some((event, index) => event.commandAtReceipt !== sourceAccount.command ||
        (event.match?.memberId || null) !== (matches[index].memberId || null)) ||
        (matches.some(match => match.memberId) && !member))
      reject("source_association_uncertain", "La asociación guardada difiere de su evidencia actual; no se puede transferir.");
    const descriptor = descriptorFor(data, source.id, sourceAccount, session);
    if (!descriptor || !uniqueRow(sourceSnapshot, sourceAccount.id, descriptor))
      reject("source_descriptor_uncertain", "No se pudo comprobar el descriptor completo y único de la sesión de origen.");
    const { session: targetSession, descriptor: targetDescriptor } = destinationRow(data, target, targetAccount, targetSnapshot, descriptor);
    const targetEvents = scopedEvents(data, target.id, targetAccount.id, targetSession.key).filter(event => event.eventType === "sesion_nueva");
    if (targetEvents.some(event => (event.match?.memberId || null) !== (member?.memberId || null) ||
        (hub.correlation(event, targetAccount, data).memberId || null) !== (member?.memberId || null)))
      reject("destination_binding_conflict", "La sesión de destino ya tiene una asociación diferente o pendiente de revisión.");
    const destinationEvents = scopedEvents(data, target.id, targetAccount.id, targetSession.key);
    evidence.push({ sourceSessionKey: session.key, targetSessionKey: targetSession.key,
      memberId: member?.memberId || null, restriction: causalKeys.has(session.key), descriptor, targetDescriptor,
      events: events.map(event => ({ sourceEventId: event.id, proofHash: digest(eventProof(event)),
        targetEventId: destinationEvents.find(candidate => eventProof(candidate) === eventProof(event))?.id || null })) });
  }
  if (!evidence.length) reject("no_active_bindings", "No hay asociaciones ni restricciones verificables que transferir.");
  if (new Set(evidence.map(row => row.targetSessionKey)).size !== evidence.length)
    reject("destination_session_not_unique", "Dos asociaciones de origen apuntan a la misma sesión de destino.");
  if (data.revocations.some(job => ((job.observerId === source.id && job.accountId === sourceAccount.id) ||
      (job.observerId === target.id && job.accountId === targetAccount.id)) && job.state === "executing"))
    reject("logout_in_progress", "Hay un cierre individual pendiente de confirmar. No se puede transferir durante esa operación.");

  const plan = { sourceObserverId: source.id, sourceAccountId: sourceAccount.id, targetObserverId: target.id,
    targetAccountId: targetAccount.id, command: sourceAccount.command, canonicalAccountId: canonical[0].id,
    canonicalEmailHash: digest(canonical[0].email.trim().toLowerCase()), sourceCapturedAt: sourceSnapshot.capturedAt,
    targetCapturedAt: targetSnapshot.capturedAt, evidence, grants: [], grantStates,
    enabledCopies: data.observers.filter(observer => !observer.revoked).flatMap(observer => observer.accounts
      .filter(account => account.enabled && account.command === sourceAccount.command).map(account => `${observer.id}:${account.id}`)).sort() };
  const simulation = structuredClone(data);
  let eventOrdinal = 0;
  applyHandoffEvidence(simulation, plan, "preview", new Date(hub.now()).toISOString(), () => `preview-event-${++eventOrdinal}`);
  const targetContext = hub.grantContext(simulation);
  for (const { grant, assessment, window } of activeGrants) {
    const causes = assessment.causes.map(cause => ({ ...cause,
      sessionKey: evidence.find(row => row.sourceSessionKey === cause.sessionKey)?.targetSessionKey }));
    if (causes.some(cause => !cause.sessionKey)) reject("grant_evidence_inconsistent", "Falta una fila que mantiene un cupo del origen.");
    // First inspect the whole destination, without a baseline concealing any
    // additional uncertainty. Then require identical causal rows with the final baseline.
    const copied = { ...grant, ...window, id: `preview-grant-${grant.id}`, observerId: target.id, accountId: targetAccount.id, baselineKeys: [] };
    const uncovered = hub.grantState(copied, targetSnapshot, targetContext, null, true);
    if (uncovered.kind !== assessment.kind || causeSignature(uncovered.causes || []) !== causeSignature(causes))
      reject("destination_grant_uncertain", "El destino no conserva exactamente las mismas causas del cupo; no se ocultarán filas en su base.");
    copied.baselineKeys = targetSnapshot.sessions.filter(session => !causes.some(cause => cause.sessionKey === session.key)).map(session => session.key);
    const checked = hub.grantState(copied, targetSnapshot, targetContext, null, true);
    if (checked.kind !== assessment.kind || causeSignature(checked.causes || []) !== causeSignature(causes))
      reject("destination_grant_uncertain", "La restricción cambiaría durante el relevo.");
    plan.grants.push({ sourceGrantId: grant.id, state: assessment.kind, window, baselineKeys: copied.baselineKeys,
      sourceCauses: assessment.causes, targetCauses: causes, evidenceHash: digest(JSON.stringify(grant)) });
  }
  return { ...plan, planHash: digest(JSON.stringify(plan)), sourceStopped: source.state === "DETENIDO",
    remainingEnabledCopies: accountDiagnostics(hub, source.id, sourceAccount, data).enabledCopies - 1 };
}

function publicPlan(plan) {
  return { command: plan.command, planHash: plan.planHash, bindingCount: plan.evidence.filter(row => row.memberId).length,
    reviewGrantCount: plan.grants.filter(grant => grant.state === "review").length,
    unattributedEvidenceCount: plan.evidence.filter(row => !row.memberId && !row.restriction).length,
    source: { observerId: plan.sourceObserverId, accountId: plan.sourceAccountId },
    destination: { observerId: plan.targetObserverId, accountId: plan.targetAccountId },
    sourceStopped: plan.sourceStopped, remainingEnabledCopies: plan.remainingEnabledCopies,
    remainingConflict: plan.remainingEnabledCopies > 1 };
}

module.exports = { fingerprint, prepareAccountHandoff, publicPlan, isTransferredGrant, applyHandoffEvidence };
