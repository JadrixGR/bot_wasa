"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const express = require("express");
const { SecurityObserver } = require("../src/security-observer");

function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gso-read-requests-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let now = Math.floor((Date.now() - 7200000) / 60000) * 60000, eventCount = 0;
  const hub = new SecurityObserver({ directory, now: () => now, getBot: () => null });
  const { observerId: id, token } = hub.register("PC de prueba");
  hub.setAccounts(id, [{ id: "account01", alias: "GPT01", command: "/gpt01" }]);
  const current = { key: "a".repeat(64), current: true };
  const request = { command: "/gpt01", memberId: "member001", maxSessions: 1 };
  const state = { hub, id, token, directory, current, request, now: () => now,
    advance: (milliseconds = 1000) => { now += milliseconds; },
    snapshot: (sessions = [], refreshedAt) => hub.setSnapshots(id, [{ accountId: "account01", capturedAt: new Date(now).toISOString(),
      ...(refreshedAt === undefined ? {} : { refreshedAt: new Date(refreshedAt).toISOString() }), sessions: [current, ...sessions] }]),
    event: (key, occurredAt = now, extra = {}) => hub.events(id, [{ id: `event_${String(++eventCount).padStart(4, "0")}`, accountId: "account01", source: "browser", state: "REQUIERE REVISIÓN",
      eventType: "sesion_nueva", sessionKey: key, occurredAt: occurredAt === null ? null : new Date(occurredAt).toISOString(), detectedAt: new Date(now).toISOString(), ...extra }]),
    code: (duration = 29000, input = request) => {
      const decision = hub.reserveSession("owner", input);
      assert.equal(decision.allowed, true);
      const expiresAt = new Date(now + duration).toISOString();
      hub.recordEmission("owner", { ...input, grantId: decision.grantId, sentAt: new Date(now).toISOString(), expiresAt });
      return { grantId: decision.grantId, expiresAt };
    } };
  state.snapshot();
  return state;
}

test("el código de 29 segundos libera el cupo en su vencimiento exacto después de una recarga posterior", t => {
  const state = setup(t), { hub, id, request } = state;
  const code = state.code();
  assert.deepEqual(hub.readRequests(id), [{ accountId: "account01", notBefore: code.expiresAt }]);
  state.advance(28999); state.snapshot([], state.now());
  assert.equal(hub.reserveSession("owner", request).allowed, false);
  state.advance(1); state.snapshot([], state.now());
  assert.equal(hub.data.grants.length, 0);
  assert.deepEqual(hub.readRequests(id), []);
  assert.equal(hub.reserveSession("owner", request).allowed, true);
});

test("ni el temporizador ni una captura del DOM recargado antes de vencer liberan la reserva", t => {
  const state = setup(t), { hub, id, request } = state;
  const before = state.now(), code = state.code();
  state.advance(181000);
  assert.equal(hub.reserveSession("owner", request).allowed, false);
  state.snapshot([], before);
  assert.deepEqual(hub.readRequests(id), [{ accountId: "account01", notBefore: code.expiresAt }]);
  assert.equal(hub.reserveSession("owner", request).reason, "awaiting_session_read");
  state.advance(); state.snapshot([], state.now());
  assert.equal(hub.reserveSession("owner", request).allowed, true);
});

test("una sesión desconocida de minutos anteriores no retiene el código actual", t => {
  const state = setup(t), { hub, request } = state;
  const oldTime = state.now() - 5 * 60000, session = { key: "b".repeat(64), current: false };
  state.code();
  state.advance(30000);
  state.event(session.key, oldTime);
  state.snapshot([session], state.now());
  assert.equal(hub.data.events[0].match.memberId, undefined);
  assert.equal(hub.data.grants.length, 0);
  assert.equal(hub.reserveSession("owner", request).allowed, true);
});

test("una coincidencia ambigua conserva el cupo y pide revisión sin recargas urgentes infinitas", t => {
  const state = setup(t), { hub, id, request } = state;
  const source = state.now(), session = { key: "b".repeat(64), current: false };
  state.code();
  hub.recordEmission("owner", { command: "/gpt01", memberId: "member002", sentAt: new Date(source).toISOString(), expiresAt: new Date(source + 29000).toISOString() });
  state.advance(30000); state.event(session.key, source); state.snapshot([session], state.now());
  assert.equal(hub.data.grants.length, 1);
  const decision = hub.reserveSession("owner", request);
  assert.equal(decision.reason, "session_review_required");
  assert.match(decision.message, /no pudo confirmar a quién pertenece/);
  assert.deepEqual(hub.readRequests(id), []);
});

test("datos de sesión todavía incompletos retienen el cupo y nueva evidencia fiable puede liberarlo sin otra captura", t => {
  const state = setup(t), { hub, id, request } = state;
  const oldTime = state.now() - 5 * 60000, session = { key: "b".repeat(64), current: false };
  state.code(); state.advance(30000);
  state.event(session.key, null); state.snapshot([session], state.now());
  assert.equal(hub.reserveSession("owner", request).reason, "session_review_required");
  assert.deepEqual(hub.readRequests(id), []);
  state.event(session.key, oldTime);
  assert.equal(hub.data.grants.length, 0);
  assert.equal(hub.reserveSession("owner", request).allowed, true);
});

test("una sesión observada antes del envío no se atribuye al código posterior del mismo minuto", t => {
  const state = setup(t), { hub, id, request } = state;
  const source = state.now(), session = { key: "b".repeat(64), current: false };
  state.event(session.key, source); state.advance(); state.snapshot([session]);
  state.advance(); const code = state.code();
  assert.equal(hub.data.events[0].match.memberId, undefined);
  assert.deepEqual(hub.readRequests(id), [{ accountId: "account01", notBefore: code.expiresAt }]);
  state.advance(29000); state.snapshot([session], state.now());
  assert.equal(hub.data.grants.length, 0);
  assert.equal(hub.reserveSession("owner", request).allowed, true, "el contador activo tampoco debe atribuir la sesión anterior");
});

test("con límite dos la primera sesión no hace parecer usado el segundo código", t => {
  const state = setup(t), { hub, id, request } = state;
  const source = state.now(), session = { key: "b".repeat(64), current: false };
  state.code(); state.advance(); state.event(session.key, source); state.snapshot([session]);
  assert.deepEqual(hub.readRequests(id), [], "una emisión asociada no fuerza recargas continuas");
  state.advance(); const second = state.code(29000, { ...request, maxSessions: 2 });
  assert.deepEqual(hub.readRequests(id), [{ accountId: "account01", notBefore: second.expiresAt }]);
  assert.equal(hub.reserveSession("owner", { ...request, maxSessions: 2 }).allowed, false);
  state.advance(29000); state.snapshot([session], state.now());
  assert.equal(hub.reserveSession("owner", { ...request, maxSessions: 2 }).allowed, true);
});

test("reconcilia reservas de versiones anteriores al cargar y al pedir otro código con la evidencia ya guardada", t => {
  const state = setup(t), { hub, request, directory } = state;
  const source = state.now(), code = state.code(), key = "b".repeat(64);
  state.advance(30000);
  // Simulate the persisted state from the old algorithm, which retained any
  // unknown session even when its source minute preceded this code.
  hub.change(d => {
    d.snapshots[0].capturedAt = new Date(state.now()).toISOString();
    d.snapshots[0].sessions.push({ key, current: false });
    d.events.push({ id: "legacy01", observerId: state.id, accountId: "account01", source: "browser", eventType: "sesion_nueva",
      sessionKey: key, detectedAt: new Date(state.now()).toISOString(), occurredAt: new Date(source - 5 * 60000).toISOString(), match: { candidates: [] } });
  });
  const reopened = new SecurityObserver({ directory, now: hub.now, getBot: () => null });
  assert.equal(reopened.data.grants.length, 0);
  assert.equal(hub.reserveSession("owner", request).allowed, true);
  assert.ok(!hub.data.grants.some(g => g.id === code.grantId));
  assert.equal(hub.data.events.length, 1, "no se borran sesiones ni historial");
});

test("read-requests exige token, aísla observadores y agrupa la expiración más temprana por cuenta", async t => {
  const state = setup(t), { hub, id, token, request } = state;
  const first = state.code(29000, { ...request, maxSessions: 2 });
  state.code(59000, { ...request, maxSessions: 2 });
  const other = hub.register("Otra PC");
  const app = express(); app.use(express.json()); app.use("/api/observer", hub.router(() => null));
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve)); t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/api/observer/read-requests`;
  assert.equal((await fetch(url)).status, 401);
  assert.deepEqual(await (await fetch(url, { headers: { authorization: `Bearer ${token}` } })).json(),
    { requests: [{ accountId: "account01", notBefore: first.expiresAt }] });
  assert.deepEqual(await (await fetch(url, { headers: { authorization: `Bearer ${other.token}` } })).json(), { requests: [] });
  assert.equal(hub.data.observers.find(o => o.id === id).accounts.length, 1);
});
