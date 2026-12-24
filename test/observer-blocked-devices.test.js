"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const express = require("express");
const { SecurityObserver } = require("../src/security-observer");

const models = ["CRT-LX3", "23100RN82L"];

function setup(t, command = "/gpt01", blockedDevices = models) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gso-blocked-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let now = Math.floor((Date.now() - 7200000) / 60000) * 60000;
  const hub = new SecurityObserver({ directory, now: () => now, getBot: () => null });
  if (blockedDevices) hub.setPolicies({ blockedDevices });
  const registered = hub.register("PC de prueba");
  hub.setAccounts(registered.observerId, [{ id: "account01", alias: "GPT01", command }]);
  const current = { key: "a".repeat(64), current: true, device: "Windows" };
  return { hub, id: registered.observerId, token: registered.token, current, now: () => now,
    advance: (milliseconds = 1000) => { now += milliseconds; },
    snapshot: sessions => hub.setSnapshots(registered.observerId, [{ accountId: "account01", capturedAt: new Date(now).toISOString(), sessions: [current, ...sessions] }]) };
}

test("un observador nuevo empieza sin bloqueos por modelo", t => {
  const {hub,id,snapshot} = setup(t, "", null);
  assert.deepEqual(hub.policies(), {blockedDevices: []});
  snapshot(models.map((device,i) => ({key:String(i).repeat(64), device, current:false})));
  assert.deepEqual(hub.revocations(id), []);
});

test("retira la lista heredada y cancela solo los cierres abiertos por modelo una vez", t => {
  const {hub,id,now} = setup(t, "", null);
  const reopen = () => new SecurityObserver({directory:path.dirname(hub.file), now, getBot:()=>null});
  hub.change(d => {
    d.policies = {blockedDevices: [...models]};
    d.revocations = ["pending","review","executing","confirmed"].map((state,i) =>
      ({id:String(i),observerId:id,reason:"blocked_device",blockedDevice:models[i%2],state}));
    d.revocations.push({reason:"unrecognized_access",state:"pending"},{revision:"membership",state:"review"});
  });
  const migrated = reopen();
  assert.deepEqual(migrated.policies(), {blockedDevices:[]});
  assert.deepEqual(migrated.data.revocations.map(j=>j.state), ["cancelled","cancelled","cancelled","confirmed","pending","review"]);
  assert.deepEqual(migrated.data.observers,hub.data.observers);
  assert.deepEqual(reopen().policies(), {blockedDevices:[]});
  migrated.setPolicies({blockedDevices:models});
  assert.deepEqual(reopen().policies(), {blockedDevices:models});
  hub.change(d=>{ d.policies={blockedDevices:["TEST-PHONE"]}; });
  assert.deepEqual(reopen().policies(), {blockedDevices:["TEST-PHONE"]});
});

test("bloquea únicamente los modelos exactos también en la lectura inicial sin miembro ni comando", t => {
  const state = setup(t, "");
  const { hub, id, current } = state;
  assert.deepEqual(hub.policies(), { blockedDevices: ["CRT-LX3", "23100RN82L"] });
  current.device = "CRT-LX3";
  state.snapshot([
    { key: "b".repeat(64), current: false, device: " crt-lx3 " },
    { key: "c".repeat(64), current: false, device: "23100rn82l" },
    { key: "d".repeat(64), current: false, device: "CRT-LX3 Pro" },
    { key: "e".repeat(64), current: false, device: "Phone" }
  ]);
  const jobs = hub.revocations(id);
  assert.equal(jobs.length, 2);
  assert.ok(jobs.every(j => j.reason === "blocked_device" && j.memberId === null && j.sessionKey !== current.key));
  const job = jobs.find(j => j.blockedDevice === "CRT-LX3");
  assert.equal(hub.claimRevocation(id, job.id).allowed, true);
  assert.equal(hub.revocations(id).filter(j => j.blockedDevice === "CRT-LX3").length, 0, "no emitir un segundo cierre mientras el primero se ejecuta");
});

test("revalida política, modelo, sesión actual y frescura antes de autorizar el cierre", async t => {
  for (const mutation of ["policy", "model", "current", "stale"]) await t.test(mutation, sub => {
    const state = setup(sub), { hub, id } = state;
    const blocked = { key: "b".repeat(64), current: false, device: "CRT-LX3" };
    state.snapshot([blocked]);
    const [job] = hub.revocations(id);
    if (mutation === "policy") hub.setPolicies({ blockedDevices: [] });
    if (mutation === "model") { state.advance(); state.snapshot([{ ...blocked, device: "Windows" }]); }
    if (mutation === "current") {
      state.advance();
      hub.setSnapshots(id, [{ accountId: "account01", capturedAt: new Date(state.now()).toISOString(), sessions: [{ ...blocked, current: true }] }]);
    }
    if (mutation === "stale") state.advance(301000);
    assert.equal(hub.claimRevocation(id, job.id).allowed, false);
  });
});

test("cierra duplicados uno por uno y confirma por reducción de conteo aunque la key ordinal permanezca", t => {
  const state = setup(t), { hub, id } = state;
  const first = { key: "b".repeat(64), current: false, device: "CRT-LX3", ambiguous: true };
  const second = { key: "c".repeat(64), current: false, device: "CRT-LX3", ambiguous: true };
  state.snapshot([first, second]);
  const [job] = hub.revocations(id);
  assert.equal(job.countBefore, 2);
  assert.equal(hub.revocations(id).length, 1);
  assert.equal(hub.claimRevocation(id, job.id).ambiguous, true);
  state.advance(); state.snapshot([first, second]);
  assert.equal(hub.data.revocations.find(j => j.id === job.id).state, "executing");
  state.advance(); state.snapshot([{ ...first, ambiguous: false }]);
  assert.equal(hub.data.revocations.find(j => j.id === job.id).state, "confirmed");
  const [next] = hub.revocations(id);
  assert.notEqual(next.id, job.id);
  assert.equal(next.countBefore, 1);
  assert.equal(next.ambiguous, true, "no atribuir a un miembro una key ordinal que antes era ambigua");
  assert.equal(hub.claimRevocation(id, next.id).allowed, true);
  state.advance(); state.snapshot([]);
  assert.equal(hub.data.revocations.find(j => j.id === next.id).state, "confirmed");
  assert.equal(hub.revocations(id).length, 0);
  assert.equal(hub.data.notices.length, 2);
  assert.ok(hub.data.notices.every(n => /DISPOSITIVO BLOQUEADO/.test(n.message) && /WhatsApp: no identificado/.test(n.message)));
});

test("una sesión que pasa a ser la actual cancela el cierre y no se informa como cerrada", t => {
  const state = setup(t), { hub, id } = state;
  const session = { key: "b".repeat(64), current: false, device: "CRT-LX3" };
  state.snapshot([session]);
  const [job] = hub.revocations(id);
  assert.equal(hub.claimRevocation(id, job.id).allowed, true);
  state.advance();
  hub.setSnapshots(id, [{ accountId: "account01", capturedAt: new Date(state.now()).toISOString(), sessions: [{ ...session, current: true }] }]);
  assert.equal(hub.data.revocations.find(j => j.id === job.id).state, "cancelled");
  assert.equal(hub.data.notices.length, 0);
});

test("la confirmación del bloqueo informa el WhatsApp probable sin afirmar una identidad verificada", t => {
  const state = setup(t), { hub, id } = state;
  const session = { key: "b".repeat(64), current: false, device: "23100RN82L" };
  hub.recordEmission("owner", { command: "/gpt01", memberId: "member001", memberName: "Cliente de prueba", whatsappPhone: "51911111111",
    sentAt: new Date(state.now()).toISOString(), expiresAt: new Date(state.now() + 30000).toISOString() });
  hub.events(id, [{ id: "event001", accountId: "account01", source: "browser", state: "REQUIERE REVISIÓN", eventType: "sesion_nueva",
    sessionKey: session.key, device: session.device, occurredAt: new Date(state.now()).toISOString(), detectedAt: new Date(state.now()).toISOString() }]);
  state.advance(61000); state.snapshot([session]);
  const [job] = hub.revocations(id);
  assert.equal(job.memberId, "member001");
  assert.equal(hub.claimRevocation(id, job.id).blockedDevice, "23100RN82L");
  state.advance(); state.snapshot([]);
  const message = hub.data.notices.at(-1).message;
  assert.match(message, /WhatsApp: \+51911111111 \(probable\)/);
  assert.match(message, /51911111111/);
  assert.match(message, /Modelo: 23100RN82L/);
  assert.ok(message.split("\n").length <= 6);
  assert.doesNotMatch(message, /identidad verificada|Cliente de prueba/);
  assert.match(message, /Confirmado: .*\d{2}:\d{2}:\d{2} \(Lima\)/);
});

test("una emisión tardía ambigua no cancela el bloqueo pero elimina la atribución del aviso", t => {
  const state = setup(t), { hub, id } = state;
  const source = state.now(), session = { key: "b".repeat(64), current: false, device: "CRT-LX3" };
  hub.recordEmission("owner", { command: "/gpt01", memberId: "member001", memberName: "Primero", whatsappPhone: "51911111111",
    sentAt: new Date(source).toISOString(), expiresAt: new Date(source + 30000).toISOString() });
  state.advance(25000);
  hub.events(id, [{ id: "event001", accountId: "account01", source: "browser", state: "REQUIERE REVISIÓN", eventType: "sesion_nueva",
    sessionKey: session.key, occurredAt: new Date(source).toISOString(), detectedAt: new Date(state.now()).toISOString() }]);
  state.advance(36000); state.snapshot([session]);
  const [job] = hub.revocations(id);
  hub.recordEmission("owner", { command: "/gpt01", memberId: "member002", memberName: "Segundo", whatsappPhone: "51922222222",
    sentAt: new Date(source + 20000).toISOString(), expiresAt: new Date(source + 50000).toISOString() });
  assert.equal(hub.claimRevocation(id, job.id).allowed, true);
  state.advance(); state.snapshot([]);
  assert.match(hub.data.notices.at(-1).message, /WhatsApp: no identificado/);
  assert.doesNotMatch(hub.data.notices.at(-1).message, /51911111111|51922222222|Primero|Segundo/);
});

test("solo el propietario puede modificar la política; los dispositivos autenticados pueden leerla", async t => {
  const { hub, token } = setup(t);
  const app = express();
  app.use(express.json());
  app.use("/api/observer", hub.router(req => req.get("x-test-owner") === "yes" ? { id: "owner" } : null));
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/api/observer/policies`;
  assert.equal((await fetch(url)).status, 401);
  const headers = { authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  assert.deepEqual(await (await fetch(url, { headers })).json(), { blockedDevices: ["CRT-LX3", "23100RN82L"] });
  assert.equal((await fetch(url, { method: "PUT", headers, body: JSON.stringify({ blockedDevices: [] }) })).status, 403);
  assert.equal((await fetch(url, { method: "PUT", headers: { "x-test-owner": "yes", "Content-Type": "application/json" },
    body: JSON.stringify({ blockedDevices: ["crt-lx3"] }) })).status, 200);
  assert.deepEqual(hub.policies(), { blockedDevices: ["CRT-LX3"] });
});
