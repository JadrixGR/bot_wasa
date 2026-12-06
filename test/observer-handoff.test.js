"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const express = require("express");
const { SecurityObserver } = require("../src/security-observer");
const { fingerprint } = require("../src/observer-handoff");

function fixture(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "observer-handoff-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let now = Math.floor((Date.now() - 3600000) / 60000) * 60000;
  const initial = now, catalog = [{ id: "catalog01", command: "/gpt1", email: "fixture@example.com" }];
  const membership = { expired: false, revision: "paid-record-1", expiryDate: "2027-01-01" };
  const hub = new SecurityObserver({ directory, now: () => now, getBot: () => null,
    getCatalog: () => catalog, getMembership: () => membership });
  const source = hub.register("PC anterior"), target = hub.register("PC permanente");
  const sourceId = "00000000-0000-0000-0000-000000000001", targetId = "00000000-0000-0000-0000-000000000002";
  const sourceAccount = { id: sourceId, alias: "GPT1", command: "/gpt1" };
  const targetAccount = { id: targetId, alias: "GPT1 remoto", command: "/gpt1" };
  hub.setAccounts(source.observerId, [sourceAccount]);
  hub.setAccounts(target.observerId, [{ ...targetAccount, enabled: false }]);
  const sourceDescriptor = { service: "ChatGPT Web", device: "Computer", os: "windows",
    sourceTime: "6 dic 2026 a las 12:01", occurredAt: new Date(initial).toISOString() };
  const targetDescriptor = { ...sourceDescriptor, sourceTime: options.sameLocale ? sourceDescriptor.sourceTime : "Dec 6, 2026 at 12:01 PM" };
  const sourceKey = fingerprint(sourceId, sourceDescriptor), targetKey = fingerprint(targetId, targetDescriptor);
  const sourceCurrent = { key: "a".repeat(64), current: true, device: "Computer" };
  const targetCurrent = { key: "b".repeat(64), current: true, device: "Computer" };
  const snapshot = (observerId, accountId, sessions) => hub.setSnapshots(observerId,
    [{ accountId, capturedAt: new Date(now).toISOString(), refreshedAt: new Date(now).toISOString(), sessions }]);
  snapshot(source.observerId, sourceId, [sourceCurrent]);
  const reservation = hub.reserveSession("owner", { command: "/gpt1", memberId: "member01" });
  assert.ok(reservation.grantId);
  hub.recordEmission("owner", { command: "/gpt1", memberId: "member01", memberName: "Cliente", whatsappPhone: "51900000001",
    grantId: reservation.grantId, expiresAt: new Date(now + 30000).toISOString() });
  now += 25000;
  const event = (id, accountId, key, descriptor, type = "referencia_inicial") => ({ id, accountId, sessionKey: key,
    ...descriptor, source: "browser", state: "SIN CONFIRMAR", eventType: type, detectedAt: new Date(now).toISOString() });
  hub.events(source.observerId, [event("source-event01", sourceId, sourceKey, sourceDescriptor, "sesion_nueva")]);
  now = initial + 61000;
  snapshot(source.observerId, sourceId, [sourceCurrent, { key: sourceKey, current: false, device: "Computer" }]);
  hub.setAccounts(target.observerId, [targetAccount]);
  hub.events(target.observerId, [event("target-event01", targetId, targetKey, targetDescriptor),
    event("target-current01", targetId, targetCurrent.key, { ...targetDescriptor, occurredAt: new Date(initial - 86400000).toISOString() })]);
  snapshot(target.observerId, targetId, [targetCurrent, { key: targetKey, current: false, device: "Computer" }]);
  hub.heartbeat(source.observerId, { running: true }); hub.heartbeat(target.observerId, { running: true });
  const prepare = () => hub.handoffAccount(source.observerId, sourceId);
  const commit = plan => hub.handoffAccount(source.observerId, sourceId, { dryRun: false, expectedPlan: plan.planHash });
  const stop = () => hub.heartbeat(source.observerId, { running: false });
  return { hub, source, target, sourceId, targetId, sourceAccount, targetAccount, sourceKey, targetKey,
    sourceDescriptor, targetDescriptor, catalog, membership, prepare, commit, stop, event, snapshot,
    now: () => now, advance: milliseconds => { now += milliseconds; } };
}

function rejectsWithoutChanges(f, reason, fn = f.prepare) {
  const before = structuredClone(f.hub.data), bytes = fs.readFileSync(f.hub.file, "utf8");
  assert.throws(fn, error => reason instanceof RegExp ? reason.test(error.message) : error.reason === reason);
  assert.deepEqual(f.hub.data, before); assert.equal(fs.readFileSync(f.hub.file, "utf8"), bytes);
}

test("fingerprint reproduce Python ensure_ascii incluso pares Unicode", () => {
  assert.equal(fingerprint("00000000-0000-0000-0000-000000000001", { service: "ChatGPT Web", device: "Portátil 🖥",
    os: "windows", sourceTime: "6 dic 2026 a las 12:01 p. m." }), "c22a9bdceae0cabe1e4ae6e07aec17fc7370c2512ab9a73db65bec9934649978");
});

test("preview es puro; commit entre idiomas conserva asociación, historial y cupos sin cerrar sesiones", t => {
  const f = fixture(t), { hub } = f;
  const before = structuredClone(hub.data), bytes = fs.readFileSync(hub.file, "utf8");
  const plan = f.prepare();
  assert.equal(plan.dryRun, true); assert.equal(plan.bindingCount, 1); assert.equal(plan.remainingConflict, false);
  assert.equal(plan.destination.observerId, f.target.observerId);
  assert.deepEqual(hub.data, before); assert.equal(fs.readFileSync(hub.file, "utf8"), bytes);
  rejectsWithoutChanges(f, /Detén/, () => f.commit(plan));
  f.stop();
  hub.change(data => data.revocations.push({ id: "pending01", observerId: f.source.observerId, accountId: f.sourceId, state: "pending" }));
  const original = structuredClone(hub.data);
  const result = f.commit(plan);
  assert.equal(result.completed, true);
  assert.equal(hub.data.observers.find(o => o.id === f.source.observerId).accounts[0].enabled, false);
  assert.equal(hub.data.observers.find(o => o.id === f.target.observerId).accounts[0].enabled, true);
  assert.deepEqual(hub.data.events.slice(0, original.events.length), original.events);
  for (const property of ["grants", "emissions", "snapshots", "notices"]) assert.deepEqual(hub.data[property], original[property]);
  assert.equal(hub.data.revocations[0].state, "cancelled");
  const copied = hub.data.events.at(-1);
  assert.equal(copied.transferredFrom.eventId, "source-event01"); assert.equal(copied.sessionKey, f.targetKey);
  assert.equal(copied.sourceTime, f.targetDescriptor.sourceTime);
  assert.equal(copied.match.memberId, "member01"); assert.equal(copied.match.timePrecision, "minute");
  assert.match(hub.reserveSession("owner", { command: "/gpt1", memberId: "member01" }).message, /Ya tienes un dispositivo/);
  const after = structuredClone(hub.data), afterBytes = fs.readFileSync(hub.file, "utf8");
  assert.equal(f.commit(plan).alreadyCompleted, true);
  assert.deepEqual(hub.data, after); assert.equal(fs.readFileSync(hub.file, "utf8"), afterBytes);
  assert.deepEqual(f.membership, { expired: false, revision: "paid-record-1", expiryDate: "2027-01-01" });
});

test("sincronización atrasada y reinicio no reactivan la cuenta transferida", t => {
  const f = fixture(t); f.stop(); f.commit(f.prepare());
  f.hub.setAccounts(f.source.observerId, [f.sourceAccount, { id: "another01", alias: "GPT2", command: "/gpt2" }]);
  assert.equal(f.hub.data.observers.find(o => o.id === f.source.observerId).accounts[0].enabled, false);
  const reopened = new SecurityObserver({ directory: path.dirname(f.hub.file), now: f.now, getBot: () => null });
  reopened.setAccounts(f.source.observerId, [f.sourceAccount]);
  assert.equal(reopened.data.observers.find(o => o.id === f.source.observerId).accounts[0].enabled, false);
});

test("un error de escritura deja origen, asociaciones y archivo sin cambios", t => {
  const f = fixture(t); f.stop(); const plan = f.prepare();
  const originalRename = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === f.hub.file) throw new Error("Fallo de disco simulado");
    return originalRename(from, to);
  });
  rejectsWithoutChanges(f, /Fallo de disco/, () => f.commit(plan));
  mock.mock.restore();
  assert.equal(f.commit(plan).completed, true);
});

test("nueva emisión ambigua después del preview impide el commit sin pérdida de evidencia", t => {
  const f = fixture(t); f.stop(); const plan = f.prepare();
  const initial = Date.parse(f.sourceDescriptor.occurredAt);
  f.hub.recordEmission("owner", { command: "/gpt1", memberId: "member02", memberName: "Otro cliente",
    sentAt: new Date(initial + 1000).toISOString(), expiresAt: new Date(initial + 31000).toISOString() });
  rejectsWithoutChanges(f, "source_association_uncertain", () => f.commit(plan));
});

test("una asociación guardada sin evidencia suficiente no se omite durante el relevo", t => {
  const f = fixture(t);
  f.hub.change(data => { data.emissions = []; data.events.find(e => e.id === "source-event01").match.candidates = []; });
  rejectsWithoutChanges(f, "source_association_uncertain");
});

test("asociación coincidente ya presente se conserva sin duplicar eventos", t => {
  const f = fixture(t);
  f.hub.change(data => {
    const source = structuredClone(data.events.find(e => e.id === "source-event01"));
    data.events.push({ ...source, id: "already-bound01", observerId: f.target.observerId, accountId: f.targetId,
      sessionKey: f.targetKey, sourceTime: f.targetDescriptor.sourceTime });
  });
  f.stop(); const events = structuredClone(f.hub.data.events);
  f.commit(f.prepare()); assert.deepEqual(f.hub.data.events, events);
});

test("cambio de snapshot o nueva copia vacía invalida la previsualización", async t => {
  for (const change of [f => f.hub.change(data => { data.snapshots.find(s => s.accountId === f.targetId).capturedAt = new Date(f.now() - 1).toISOString(); }),
    f => { const duplicate = f.hub.register("Nueva copia vacía"); f.hub.setAccounts(duplicate.observerId, [{ id: "orphan01", alias: "Otro", command: "/gpt1" }]); }]) {
    await t.test("rechaza estado cambiado", t => { const f = fixture(t); f.stop(); const plan = f.prepare(); change(f);
      rejectsWithoutChanges(f, /cambiaron/, () => f.commit(plan)); });
  }
});

test("no asigna solamente por hora ni acepta descriptor manipulado", async t => {
  for (const field of ["device", "os", "service", "occurredAt", "fingerprint"]) {
    await t.test(field, t => {
      const f = fixture(t);
      f.hub.change(data => {
        const event = data.events.find(e => e.id === "target-event01");
        const descriptor = { ...f.targetDescriptor, [field]: field === "occurredAt" ? new Date(f.now() - 2000).toISOString() : "different" };
        if (field === "service") descriptor.service = "ChatGPT Android App";
        const key = field === "fingerprint" ? "d".repeat(64) : fingerprint(f.targetId, descriptor);
        Object.assign(event, { device: descriptor.device, os: descriptor.os, sourceTime: descriptor.sourceTime, occurredAt: descriptor.occurredAt, sessionKey: key });
        Object.assign(data.snapshots.find(s => s.accountId === f.targetId).sessions[1], { key, device: descriptor.device });
      });
      rejectsWithoutChanges(f, field === "fingerprint" ? "destination_descriptor_uncertain" : "destination_session_not_unique");
    });
  }
});

test("ambigüedad, sesión actual, ordinal duplicado y asociación incompatible bloquean el relevo", async t => {
  const scenarios = {
    sourceAmbiguous: ["source_association_uncertain", (f, d) => { d.snapshots.find(s => s.accountId === f.sourceId).sessions[1].ambiguous = true; }],
    targetAmbiguous: ["destination_session_not_unique", (f, d) => { d.snapshots.find(s => s.accountId === f.targetId).sessions[1].ambiguous = true; }],
    targetCurrent: ["destination_session_not_unique", (f, d) => { const s = d.snapshots.find(s => s.accountId === f.targetId); s.sessions[0].current = false; s.sessions[1].current = true; }],
    duplicate: ["destination_descriptor_uncertain", (f, d) => {
      const key = fingerprint(f.targetId, f.targetDescriptor, 2);
      d.snapshots.find(s => s.accountId === f.targetId).sessions.push({ key, current: false, device: "Computer" });
      d.events.push({ ...structuredClone(d.events.find(e => e.id === "target-event01")), id: "duplicate01", sessionKey: key });
    }],
    differentMember: ["destination_binding_conflict", (f, d) => {
      const source = d.events.find(e => e.id === "source-event01"), baseline = d.events.find(e => e.id === "target-event01");
      d.events.push({ ...structuredClone(source), id: "conflicting01", observerId: f.target.observerId, accountId: f.targetId,
        sessionKey: f.targetKey, sourceTime: baseline.sourceTime, match: { ...source.match, memberId: "someone_else" } });
    }]
  };
  for (const [name, [reason, change]] of Object.entries(scenarios)) await t.test(name, t => {
    const f = fixture(t); f.hub.change(data => change(f, data)); rejectsWithoutChanges(f, reason);
  });
});

test("relojes, identidad canónica, destino no único y cierre en ejecución fallan cerrado", async t => {
  const scenarios = {
    staleSource: ["source_snapshot_unavailable", (f, d) => { d.snapshots.find(s => s.accountId === f.sourceId).capturedAt = new Date(f.now() - 300001).toISOString(); }],
    futureSource: ["source_snapshot_unavailable", (f, d) => { d.snapshots.find(s => s.accountId === f.sourceId).capturedAt = new Date(f.now() + 1).toISOString(); }],
    staleTarget: ["destination_not_unique", (f, d) => { d.snapshots.find(s => s.accountId === f.targetId).capturedAt = new Date(f.now() - 300001).toISOString(); }],
    futureTarget: ["destination_not_unique", (f, d) => { d.snapshots.find(s => s.accountId === f.targetId).capturedAt = new Date(f.now() + 1).toISOString(); }],
    noCanonical: ["canonical_account_uncertain", f => { f.catalog.length = 0; }],
    duplicateCanonical: ["canonical_account_uncertain", f => { f.catalog.push({ ...f.catalog[0] }); }],
    differentService: ["account_identity_mismatch", (f, d) => { d.observers.find(o => o.id === f.target.observerId).accounts[0].service = "Different service"; }],
    executing: ["logout_in_progress", (f, d) => { d.revocations.push({ observerId: f.source.observerId, accountId: f.sourceId, state: "executing" }); }]
  };
  for (const [name, [reason, change]] of Object.entries(scenarios)) await t.test(name, t => {
    const f = fixture(t); f.hub.change(data => change(f, data)); rejectsWithoutChanges(f, reason);
  });
  await t.test("dos destinos frescos", t => {
    const f = fixture(t), extra = f.hub.register("Otra PC activa");
    f.hub.setAccounts(extra.observerId, [{ id: "extra001", alias: "GPT1 extra", command: "/gpt1" }]);
    f.snapshot(extra.observerId, "extra001", [{ key: "c".repeat(64), current: true }]);
    f.hub.heartbeat(extra.observerId, { running: true }); rejectsWithoutChanges(f, "destination_not_unique");
  });
});

test("grants reservados, sin confirmar o ambiguos impiden cambiar la autoridad", async t => {
  for (const kind of ["reserved", "unconfirmed", "awaiting_read", "review"]) await t.test(kind, t => {
    const f = fixture(t);
    f.hub.change(data => {
      const grant = { ...structuredClone(data.grants[0]), id: "uncertain01", memberId: "other001" };
      if (kind !== "review") {
        grant.baselineKeys = data.snapshots.find(s => s.accountId === f.sourceId).sessions.map(s => s.key);
        grant.emissionId = "unknown01"; delete grant.expiresAt;
      }
      if (kind === "reserved") { delete grant.emissionId; grant.until = f.now() + 10000; }
      if (kind === "awaiting_read") grant.expiresAt = new Date(f.now() + 30000).toISOString();
      data.grants.push(grant);
    });
    assert.equal(f.hub.publicStatus(f.source.observerId)[0].accounts[0].diagnostics.ownGrantStates[kind], 1);
    rejectsWithoutChanges(f, "grant_requires_review");
  });
});

test("copia vacía antigua se informa y sigue bloqueando reserva; nunca se revoca implícitamente", t => {
  const f = fixture(t), orphan = f.hub.register("Copia huérfana");
  f.hub.setAccounts(orphan.observerId, [{ id: "orphan01", alias: "GPT1 huérfana", command: "/gpt1" }]);
  f.stop(); const plan = f.prepare(); assert.equal(plan.remainingConflict, true);
  f.commit(plan);
  assert.equal(f.hub.data.observers.find(o => o.id === orphan.observerId).accounts[0].enabled, true);
  assert.equal(f.hub.reserveSession("owner", { command: "/gpt1", memberId: "member01" }).allowed, false);
  assert.equal(f.hub.publicStatus(f.target.observerId)[0].accounts[0].diagnostics.enabledCopies, 2);
});

test("API exige bearer de origen, preview por defecto y rechaza sustituciones de cuenta/miembro", async t => {
  const f = fixture(t), app = express(); app.use(express.json()); app.use("/api/observer", f.hub.router(() => null));
  app.use((error, _req, res, _next) => res.status(error.status || 400).json({ error: "Solicitud inválida" }));
  const server = app.listen(0, "127.0.0.1"); await new Promise(resolve => server.once("listening", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api/observer`;
  const before = structuredClone(f.hub.data);
  const post = (accountId, body, token = f.source.token) => fetch(`${base}/accounts/${accountId}/handoff`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const preview = await post(f.sourceId, {}); assert.equal(preview.status, 200); assert.equal((await preview.json()).dryRun, true);
  assert.equal((await post(f.targetId, {})).status, 409);
  assert.equal((await post(f.sourceId, {}, f.target.token)).status, 409);
  assert.equal((await post(f.sourceId, {}, "invalid")).status, 401);
  for (const body of [{ dryRun: false }, { memberId: "member01" }, { targetObserverId: f.target.observerId }, null])
    assert.equal((await post(f.sourceId, body)).status, 400);
  assert.deepEqual(f.hub.data, before);
});
