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

function reviewFixture(t, twoCauses = false) {
  const f = fixture(t), { hub } = f;
  hub.setAccounts(f.target.observerId, [{ ...f.targetAccount, enabled: false }]);
  const rows = [
    { source: f.sourceDescriptor, target: f.targetDescriptor, sourceKey: f.sourceKey, targetKey: f.targetKey }
  ];
  function addRow(name, descriptor) {
    const target = { ...descriptor, sourceTime: `English ${descriptor.sourceTime}` };
    const row = { source: descriptor, target, sourceKey: fingerprint(f.sourceId, descriptor), targetKey: fingerprint(f.targetId, target) };
    hub.events(f.source.observerId, [f.event(`${name}-source`, f.sourceId, row.sourceKey, descriptor, "sesion_nueva")]);
    hub.events(f.target.observerId, [f.event(`${name}-target`, f.targetId, row.targetKey, target)]);
    rows.push(row); return row;
  }
  function refresh() {
    for (const side of ["source", "target"]) {
      const observer = f[side], accountId = f[`${side}Id`];
      const current = hub.data.snapshots.find(s => s.accountId === accountId).sessions.find(s => s.current);
      f.snapshot(observer.observerId, accountId, [current, ...rows.map(row => ({ key: row[`${side}Key`], current: false, device: row[side].device }))]);
    }
  }
  f.advance(59000);
  const unknownAt = f.now();
  hub.recordEmission("owner", { command: "/gpt1", expiresAt: new Date(unknownAt + 30000).toISOString() });
  f.advance(10000);
  const unknown = addRow("unknown", { ...f.sourceDescriptor, sourceTime: "6 dic 2026 a las 12:03", occurredAt: new Date(unknownAt).toISOString() });
  refresh();
  f.advance(110000);
  const reviewAt = f.now(), grants = [];
  for (const [index, memberId] of ["member02", "member03"].entries()) {
    if (index) f.advance(31000);
    const reserved = hub.reserveSession("owner", { command: "/gpt1", memberId });
    assert.ok(reserved.grantId);
    hub.recordEmission("owner", { command: "/gpt1", memberId, grantId: reserved.grantId,
      expiresAt: new Date(reviewAt + (index ? 60000 : 30000)).toISOString() });
    grants.push(reserved.grantId);
  }
  f.advance(30000);
  const review = addRow("review", { ...f.sourceDescriptor, sourceTime: "6 dic 2026 a las 12:05", occurredAt: new Date(reviewAt).toISOString() });
  const second = twoCauses ? addRow("review-phone", { ...review.source, device: "Phone", os: "android" }) : null;
  refresh();
  hub.heartbeat(f.source.observerId, { running: true }); hub.heartbeat(f.target.observerId, { running: true });
  const enableTarget = () => hub.setAccounts(f.target.observerId, [f.targetAccount]);
  return { ...f, rows, unknown, review, second, grants, refresh, enableTarget, reviewAt };
}

function decision(hub, memberId, maxSessions = 1) {
  const result = hub.reserveSession("owner", { command: "/gpt1", memberId, maxSessions });
  if (result.grantId) hub.releaseSession(result.grantId);
  const { grantId, ...comparable } = result;
  return comparable;
}

test("traslada una asociación, dos reviews y evidencia sin miembro conservando cada límite exactamente", t => {
  const f = reviewFixture(t), { hub } = f;
  const originalGrants = structuredClone(hub.data.grants), originalEvents = structuredClone(hub.data.events);
  const before = ["member01", "member02", "member03"].map(member => [decision(hub, member, 1), decision(hub, member, 2)]);
  assert.equal(before[1][0].reason, "session_review_required"); assert.equal(before[2][0].reason, "session_review_required");
  f.enableTarget(); f.stop();
  const previewData = structuredClone(hub.data), plan = f.prepare();
  assert.equal(plan.bindingCount, 1); assert.equal(plan.reviewGrantCount, 2); assert.equal(plan.unattributedEvidenceCount, 1);
  assert.deepEqual(hub.data, previewData);
  f.commit(plan);
  const after = ["member01", "member02", "member03"].map(member => [decision(hub, member, 1), decision(hub, member, 2)]);
  assert.deepEqual(after, before);
  assert.deepEqual(hub.data.events.slice(0, originalEvents.length), originalEvents);
  const context = hub.grantContext();
  for (const original of originalGrants) {
    const retained = hub.data.grants.find(g => g.id === original.id), { transferredTo, ...content } = retained;
    assert.deepEqual(content, original);
    const copied = hub.data.grants.find(g => g.id === transferredTo.grantId);
    assert.equal(copied.memberId, original.memberId); assert.equal(copied.emissionId, original.emissionId);
    assert.equal(copied.sentAt, original.sentAt); assert.equal(copied.expiresAt, original.expiresAt);
    assert.equal(hub.grantState(retained, context.snapshots.get(`${f.source.observerId}:${f.sourceId}`), context).kind, "transferred");
    assert.equal(hub.grantState(copied, context.snapshots.get(`${f.target.observerId}:${f.targetId}`), context).kind,
      f.grants.includes(original.id) ? "review" : "associated");
  }
  const unknown = hub.data.events.find(e => e.observerId === f.target.observerId && e.transferredFrom?.eventId === "unknown-source");
  assert.equal(unknown.match.memberId, null); assert.equal(unknown.match.candidates.length, 1);
  assert.equal(unknown.match.candidates[0].memberId, null);
  const review = hub.data.events.find(e => e.observerId === f.target.observerId && e.transferredFrom?.eventId === "review-source");
  assert.equal(review.match.memberId, null); assert.equal(review.match.candidates.length, 2);
});

test("dos causas siguen bloqueando al desaparecer una y liberan el cupo solo al desaparecer ambas", t => {
  const f = reviewFixture(t, true), { hub } = f;
  const sourceGrant = structuredClone(hub.data.grants.find(g => g.id === f.grants[0]));
  f.enableTarget(); f.stop(); f.commit(f.prepare());
  for (const [index, removed] of [[f.review.targetKey], [f.review.targetKey, f.second.targetKey]].entries()) {
    f.advance(1000);
    const snapshot = hub.data.snapshots.find(s => s.accountId === f.targetId);
    f.snapshot(f.target.observerId, f.targetId, snapshot.sessions.filter(row => !removed.includes(row.key)));
    const state = decision(hub, "member02");
    assert.equal(state.allowed, index === 1);
    if (!index) assert.equal(state.reason, "session_review_required");
    const sourceSnapshot = structuredClone(hub.data.snapshots.find(s => s.accountId === f.sourceId));
    const removedSource = [f.review.sourceKey, ...(index ? [f.second.sourceKey] : [])];
    sourceSnapshot.sessions = sourceSnapshot.sessions.filter(row => !removedSource.includes(row.key));
    assert.equal(hub.grantState({ ...sourceGrant, id: "control-grant" }, sourceSnapshot, hub.grantContext()).kind, index ? "unused" : "review");
  }
  assert.equal(decision(hub, "member01").allowed, false);
  assert.equal(hub.data.grants.filter(g => g.observerId === f.source.observerId).length, 3, "conserva originales aunque sus clones se liberen");
});

test("no oculta una causa adicional del destino en el baseline", t => {
  const f = reviewFixture(t); f.enableTarget();
  const descriptor = { ...f.review.target, device: "Tablet", os: "android" }, key = fingerprint(f.targetId, descriptor);
  f.hub.events(f.target.observerId, [f.event("additional-target", f.targetId, key, descriptor)]);
  f.advance(1000);
  const snapshot = f.hub.data.snapshots.find(s => s.accountId === f.targetId);
  f.snapshot(f.target.observerId, f.targetId, [...snapshot.sessions, { key, current: false, device: "Tablet" }]);
  rejectsWithoutChanges(f, "destination_grant_uncertain");
});

test("cambiar baseline de un grant sin cambiar review invalida el preview", t => {
  const f = reviewFixture(t); f.enableTarget(); f.stop(); const plan = f.prepare();
  f.hub.change(data => data.grants.find(g => g.id === f.grants[0]).baselineKeys.push("e".repeat(64)));
  rejectsWithoutChanges(f, /cambiaron/, () => f.commit(plan));
});

test("una bandera transferredTo sin ledger no elimina ni libera una revisión", t => {
  const f = reviewFixture(t), { hub } = f;
  hub.change(data => { data.grants.find(g => g.id === f.grants[0]).transferredTo = { handoffId: "invented01",
    observerId: f.target.observerId, accountId: f.targetId, grantId: "fake-grant01" }; });
  assert.equal(decision(hub, "member02").reason, "session_review_required");
  assert.equal(hub.publicStatus(f.source.observerId)[0].accounts[0].diagnostics.ownGrantStates.review, 2);
});

test("telemetría atrasada conserva historia y originales sin revivir restricciones retiradas", t => {
  const f = reviewFixture(t), { hub } = f;
  f.enableTarget(); f.stop(); const plan = f.prepare(); f.commit(plan);
  const grantCount = hub.data.grants.length, event = f.event("late-source-event", f.sourceId,
    f.unknown.sourceKey, f.unknown.source, "sesion_nueva");
  hub.events(f.source.observerId, [event]); f.advance(1000); f.refresh();
  hub.setAccounts(f.source.observerId, [f.sourceAccount]);
  assert.equal(hub.data.observers.find(o => o.id === f.source.observerId).accounts[0].enabled, false);
  assert.equal(hub.data.grants.length, grantCount);
  assert.deepEqual(hub.publicStatus(f.source.observerId)[0].accounts[0].diagnostics.ownGrantStates, { transferred: 3 });
  assert.equal(decision(hub, "member02").reason, "session_review_required");
  assert.equal(decision(hub, "member02", 2).allowed, true, "solo una restricción activa para este miembro");
  const before = structuredClone(hub.data); assert.equal(f.commit(plan).alreadyCompleted, true); assert.deepEqual(hub.data, before);
});

test("un segundo relevo conserva review y no vuelve a aplicar grants históricos del primero", t => {
  const f = reviewFixture(t), { hub } = f; f.enableTarget(); f.stop(); f.commit(f.prepare());
  const next = hub.register("PC siguiente"), nextId = "00000000-0000-0000-0000-000000000003";
  hub.setAccounts(next.observerId, [{ id: nextId, alias: "GPT1 siguiente", command: "/gpt1" }]);
  f.advance(1000);
  const nextRows = f.rows.map(row => {
    const descriptor = { ...row.target, sourceTime: `Siguiente ${row.target.sourceTime}` };
    return { descriptor, key: fingerprint(nextId, descriptor), current: false, device: descriptor.device };
  });
  hub.events(next.observerId, [...nextRows.map((row, index) => f.event(`next-event0${index}`, nextId, row.key, row.descriptor)),
    f.event("next-current01", nextId, "c".repeat(64), { ...f.targetDescriptor, occurredAt: new Date(f.now() - 86400000).toISOString() })]);
  f.snapshot(next.observerId, nextId, [{ key: "c".repeat(64), current: true, device: "Computer" }, ...nextRows]);
  hub.heartbeat(next.observerId, { running: true }); hub.heartbeat(f.target.observerId, { running: false });
  const plan = hub.handoffAccount(f.target.observerId, f.targetId);
  assert.equal(plan.reviewGrantCount, 2); assert.equal(plan.bindingCount, 1);
  hub.handoffAccount(f.target.observerId, f.targetId, { dryRun: false, expectedPlan: plan.planHash });
  assert.equal(hub.data.grants.length, 9);
  assert.deepEqual(hub.publicStatus(f.source.observerId)[0].accounts[0].diagnostics.ownGrantStates, { transferred: 3 });
  assert.deepEqual(hub.publicStatus(f.target.observerId)[0].accounts[0].diagnostics.ownGrantStates, { transferred: 3 });
  assert.deepEqual(hub.publicStatus(next.observerId)[0].accounts[0].diagnostics.ownGrantStates, { associated: 1, review: 2 });
  assert.equal(decision(hub, "member02").reason, "session_review_required");
  assert.equal(decision(hub, "member02", 2).allowed, true);
});

test("grants heredados recuperan ventana de su emisión exacta y sobreviven a su poda sin alterar originales", t => {
  const f = reviewFixture(t), { hub } = f;
  hub.change(data => { for (const grant of data.grants) { delete grant.sentAt; delete grant.expiresAt; } });
  const originals = structuredClone(hub.data.grants);
  const before = ["member01", "member02", "member03"].map(member => decision(hub, member));
  f.enableTarget(); f.stop(); const plan = f.prepare();
  assert.equal(plan.bindingCount, 1); assert.equal(plan.reviewGrantCount, 2); f.commit(plan);
  for (const original of originals) {
    const archived = hub.data.grants.find(grant => grant.id === original.id), { transferredTo, ...content } = archived;
    assert.deepEqual(content, original); assert.equal(Object.hasOwn(archived, "sentAt"), false);
    const copied = hub.data.grants.find(grant => grant.id === transferredTo.grantId);
    const emission = hub.data.emissions.find(value => value.id === original.emissionId);
    assert.equal(copied.sentAt, emission.sentAt); assert.equal(copied.expiresAt, emission.expiresAt);
  }
  hub.change(data => { data.emissions = []; });
  assert.deepEqual(["member01", "member02", "member03"].map(member => decision(hub, member)), before);
  assert.deepEqual(hub.publicStatus(f.source.observerId)[0].accounts[0].diagnostics.ownGrantStates, { transferred: 3 });
  assert.deepEqual(hub.publicStatus(f.target.observerId)[0].accounts[0].diagnostics.ownGrantStates, { associated: 1, review: 2 });
});

test("compatibilidad heredada nunca sustituye evidencia explícita inválida o contradictoria", async t => {
  const cases = {
    invalidDate: (f, d, g) => { g.sentAt = "invalid"; },
    emptyDate: (f, d, g) => { g.sentAt = ""; },
    nullDate: (f, d, g) => { g.sentAt = null; },
    conflictingSentAt: (f, d, g) => { g.sentAt = new Date(f.reviewAt + 2000).toISOString(); },
    conflictingExpiresAt: (f, d, g) => { g.expiresAt = new Date(f.reviewAt + 29000).toISOString(); },
    differentMember: (f, d, g) => { g.memberId = "unrelated-member"; },
    differentCommand: (f, d, g) => { d.emissions.find(e => e.id === g.emissionId).command = "/gpt2"; },
    missingEmission: (f, d, g) => { delete g.sentAt; delete g.expiresAt; d.emissions = d.emissions.filter(e => e.id !== g.emissionId); },
    conflictingCandidate: (f, d, g) => { d.events.find(e => e.id === "review-source").match.candidates.find(c => c.emissionId === g.emissionId).sentAt = new Date(f.reviewAt + 2000).toISOString(); }
  };
  for (const [name, change] of Object.entries(cases)) await t.test(name, t => {
    const f = reviewFixture(t); f.enableTarget();
    f.hub.change(data => change(f, data, data.grants.find(g => g.id === f.grants[0])));
    rejectsWithoutChanges(f, name === "missingEmission" ? "grant_requires_review" : "grant_evidence_inconsistent");
  });
});

test("evidencia sin miembro o fila causal review no verificables bloquean sin omitirlas", async t => {
  for (const which of ["unknown", "review"]) await t.test(which, t => {
    const f = reviewFixture(t); f.enableTarget();
    f.hub.change(data => { data.snapshots.find(s => s.accountId === f.targetId).sessions.find(s => s.key === f[which].targetKey).ambiguous = true; });
    rejectsWithoutChanges(f, "destination_session_not_unique");
  });
});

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
  for (const property of ["emissions", "snapshots", "notices"]) assert.deepEqual(hub.data[property], original[property]);
  const archived = hub.data.grants.find(grant => grant.id === original.grants[0].id);
  const { transferredTo, ...preserved } = archived;
  assert.deepEqual(preserved, original.grants[0]); assert.ok(transferredTo);
  assert.equal(hub.data.grants.find(grant => grant.id === transferredTo.grantId).emissionId, archived.emissionId);
  assert.equal(hub.data.revocations[0].state, "cancelled");
  const copied = hub.data.events.at(-1);
  assert.equal(copied.transferredFrom.eventId, "source-event01"); assert.equal(copied.sessionKey, f.targetKey);
  assert.equal(copied.sourceTime, f.targetDescriptor.sourceTime);
  assert.equal(copied.match.memberId, "member01"); assert.equal(copied.match.timePrecision, "minute");
  assert.deepEqual(hub.reserveSession("owner", { command: "/gpt1", memberId: "member01" }), { allowed: false, reason: "session_limit" });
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
  rejectsWithoutChanges(f, /cambiaron/, () => f.commit(plan));
});

test("una asociación guardada sin evidencia suficiente no se omite durante el relevo", t => {
  const f = fixture(t);
  f.hub.change(data => { data.emissions = []; data.events.find(e => e.id === "source-event01").match.candidates = []; });
  rejectsWithoutChanges(f, "grant_evidence_inconsistent");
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
    sourceAmbiguous: ["grant_evidence_inconsistent", (f, d) => { d.snapshots.find(s => s.accountId === f.sourceId).sessions[1].ambiguous = true; }],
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

test("grants pendientes o evidencia incoherente impiden cambiar la autoridad", async t => {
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
    rejectsWithoutChanges(f, kind === "review" ? "grant_evidence_inconsistent" : "grant_requires_review");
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
