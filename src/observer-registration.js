"use strict";
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { isTransferredGrant } = require("./observer-handoff");
const digest = value => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const reject = message => { throw Object.assign(new Error(message), { status: 409 }); };

function registrationPlan(hub, sourceId, targetId, data = hub.data) {
  const source = data.observers.find(o => o.id === sourceId && !o.revoked);
  const target = data.observers.find(o => o.id === targetId && !o.revoked);
  if (!source || !target || source === target) reject("Selecciona dos vinculaciones distintas y vigentes.");
  const identity = o => o.accounts.map(a => [a.id, a.command, a.service.trim().toLowerCase()]).sort((a,b) => a[0].localeCompare(b[0]));
  if (!source.accounts.length || digest(identity(source)) !== digest(identity(target)))
    reject("No son los mismos perfiles de esta instalación. No se unirán por comando o nombre.");
  if (!(Date.parse(source.createdAt) < Date.parse(target.createdAt))) reject("El origen debe ser la vinculación anterior.");
  if (source.state !== "DETENIDO" && hub.now() - Date.parse(source.lastSeen) <= 180000)
    reject("La vinculación anterior todavía está enviando señales.");
  if (target.state !== "CONECTADO" || !(hub.now() - Date.parse(target.lastSeen) >= 0 && hub.now() - Date.parse(target.lastSeen) < 180000))
    reject("La vinculación actual debe estar conectada.");
  for (const a of target.accounts.filter(a => a.enabled)) {
    const snapshot = data.snapshots.find(s => s.observerId === targetId && s.accountId === a.id);
    if (!snapshot || !(hub.now() - Date.parse(snapshot.capturedAt) >= 0 && hub.now() - Date.parse(snapshot.capturedAt) < 300000))
      reject("Espera una lectura reciente de todas las cuentas actuales.");
  }
  if (data.revocations.some(j => [sourceId,targetId].includes(j.observerId) && j.state === "executing"))
    reject("Hay un cierre de sesión pendiente de confirmar; espera a que termine.");
  for (const e of data.events.filter(e => e.observerId === sourceId)) {
    const other = data.events.find(x => x.observerId === targetId && x.id === e.id);
    if (other) reject("Hay identificadores de evento repetidos; se requiere revisar esa evidencia.");
    if (e.match?.memberId && data.events.some(x => x.observerId === targetId && x.accountId === e.accountId &&
      x.sessionKey === e.sessionKey && x.match?.memberId && x.match.memberId !== e.match.memberId))
      reject("Una sesión tiene asociaciones distintas; no se modificará automáticamente.");
  }
  const plan = { sourceId, targetId, accounts: source.accounts.length,
    events: data.events.filter(e => e.observerId === sourceId).length,
    grants: data.grants.filter(g => g.observerId === sourceId).length };
  // Telemetry may advance while the owner reads the preview. Revalidate all
  // conditions at commit; hash the installation identities, not its poll time.
  return { ...plan, expectedPlan: digest({ sourceId, targetId, accounts: identity(source) }) };
}

function restoreRegistration(hub, sourceId, targetId, expectedPlan) {
  const plan = registrationPlan(hub, sourceId, targetId);
  if (!expectedPlan || plan.expectedPlan !== expectedPlan) reject("Revisa primero la reparación propuesta.");
  const backup = path.join(path.dirname(hub.file),"backups",`observer-registration-${crypto.randomUUID()}.json`);
  fs.mkdirSync(path.dirname(backup),{recursive:true});
  fs.writeFileSync(backup,JSON.stringify(hub.data),{mode:0o600,flag:"wx"});
  return hub.change(data => {
    registrationPlan(hub, sourceId, targetId, data);
    const transferred = new Set(data.grants.filter(g => isTransferredGrant(g,data)).map(g => g.id));
    const source = data.observers.find(o => o.id === sourceId), target = data.observers.find(o => o.id === targetId);
    const move = record => {
      if (record.observerId === sourceId) { record.observerId = targetId; record.registrationRestoredFrom = sourceId; }
    };
    for (const name of ["events","grants","revocations","notices","technicalConditions","technicalNotifications"]) {
      for (const record of data[name] || []) move(record);
    }
    for (const record of [...data.events,...data.grants]) {
      if (record.transferredFrom?.observerId === sourceId) record.transferredFrom.observerId = targetId;
      if (record.transferredTo?.observerId === sourceId) record.transferredTo.observerId = targetId;
    }
    for (const handoff of data.handoffs) {
      if (handoff.sourceObserverId === sourceId) handoff.sourceObserverId = targetId;
      if (handoff.targetObserverId === sourceId) handoff.targetObserverId = targetId;
      for (const transfer of handoff.grantTransfers || []) if (transferred.has(transfer.sourceGrantId)) {
        const { transferredTo, ...original } = data.grants.find(g => g.id === transfer.sourceGrantId);
        transfer.evidenceHash = digest(original);
      }
    }
    const snapshots = new Map();
    for (const snapshot of data.snapshots) {
      move(snapshot);
      const key = `${snapshot.observerId}:${snapshot.accountId}`, previous = snapshots.get(key);
      if (!previous || Date.parse(snapshot.capturedAt) > Date.parse(previous.capturedAt)) snapshots.set(key,snapshot);
    }
    data.snapshots = [...snapshots.values()];
    for (const account of target.accounts) {
      const old = source.accounts.find(a => a.id === account.id);
      if (old?.registeredAt) account.registeredAt = old.registeredAt;
    }
    source.revoked = true; source.state = "REVOCADO"; source.replacedBy = targetId;
    for (const a of source.accounts) a.enabled = false;
    for (const notice of data.notices.filter(n => n.registrationRestoredFrom === sourceId && n.state === "pending")) {
      if (/OBSERVADOR SIN CONEXIÓN|OBSERVADOR RECONECTADO/.test(notice.text || notice.message || "")) notice.state = "cancelled";
    }
    hub.audit(data,"registration_restored",targetId);
    data.audit.at(-1).sourceObserverId = sourceId;
    return { ok:true, ...plan };
  });
}
module.exports = { registrationPlan, restoreRegistration };
