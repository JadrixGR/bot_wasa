"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { ObserverTenants } = require("../src/observer-tenants");
const { SecurityObserver } = require("../src/security-observer");

function setup(t) {
  const users = [{ id: "owner", role: "admin" }, { id: "login-profile", role: "user" }, { id: "other-profile", role: "user" }, { id: "dicloak", role: "dicloak" }];
  const account = { id: "auth001", command: "/gpt01", email: "shared@example.com", service: "ChatGPT Plus" };
  const stores = Object.fromEntries(users.map(user => [user.id, { data: {
    authenticatorAccounts: [{ ...account }], authenticatorAccess: [{ id: "member001", accountId: account.id }]
  }, observerMembership: (command, memberId) => command === "/gpt01" && memberId === "member001" ?
    { expired: user.id === "owner", expiryDate: user.id === "owner" ? "2000-01-01" : "2099-01-01", revision: user.id } : null }]));
  const bridge = new ObserverTenants({ listUsers: () => users, getStore: user => stores[user.id] });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gso-tenants-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let now = Math.floor((Date.now() - 7200000) / 60000) * 60000;
  const hub = new SecurityObserver({ directory, now: () => now, getBot: () => null,
    getMembership: (command, memberId) => bridge.membership(command, memberId) });
  const { observerId: id } = hub.register("PC");
  hub.setAccounts(id, [{ id: "observed01", alias: "GPT01", command: "/gpt01" }]);
  now += 60000;
  const current = { key: "a".repeat(64), current: true }, customer = { key: "b".repeat(64), current: false };
  const snapshot = () => hub.setSnapshots(id, [{ accountId: "observed01", capturedAt: new Date(now).toISOString(),
    refreshedAt: new Date(now).toISOString(), sessions: [current, customer] }]);
  hub.setSnapshots(id, [{ accountId: "observed01", capturedAt: new Date(now).toISOString(), sessions: [current] }]);
  return { bridge, hub, stores, id, snapshot, customer, now: () => now, advance: ms => { now += ms; } };
}

test("LoginIA autoriza su miembro en la misma cuenta y mantiene su propio vencimiento y límite", t => {
  const s = setup(t), { bridge, hub, id } = s;
  const input = bridge.input("login-profile", { command: "/gpt01", memberId: "member001", whatsappPhone: "51911111111", maxSessions: 1 });
  assert.notEqual(input.memberId, "member001");
  assert.notEqual(input.memberId, bridge.input("other-profile", { command: "/gpt01", memberId: "member001" }).memberId);
  const grant = hub.reserveSession("owner", input); assert.equal(grant.allowed, true);
  hub.recordEmission("owner", { ...input, grantId: grant.grantId, sentAt: new Date(s.now()).toISOString(), expiresAt: new Date(s.now() + 30000).toISOString() });
  hub.events(id, [{ id: "event001", accountId: "observed01", eventType: "sesion_nueva", source: "browser", state: "REQUIERE REVISIÓN",
    sessionKey: s.customer.key, occurredAt: new Date(s.now()).toISOString(), detectedAt: new Date(s.now()).toISOString() }]);
  s.advance(61000); s.snapshot();
  assert.equal(hub.data.events[0].match.memberId, input.memberId);
  assert.equal(hub.revocations(id).length, 0, "el código de LoginIA no se trata como un acceso desconocido ni usa el vencimiento del propietario");
  assert.deepEqual(hub.reserveSession("owner", input), { allowed: false, reason: "session_limit" });
  assert.equal(hub.reserveSession("owner", { ...input, maxSessions: 2 }).allowed, true);
  assert.match(hub.data.notices[0].message, /WhatsApp: \+51911111111/);
  assert.equal(bridge.membership("/gpt01", input.memberId).expiryDate, "2099-01-01");
  assert.equal(bridge.membership("/gpt01", "member001").expiryDate, "2000-01-01");
});

test("no une cuentas por el comando ni elimina puntos o alias del correo", t => {
  const s = setup(t), { bridge, stores } = s;
  const observed = [{ enabled: true, command: "/gpt01" }];
  assert.equal(bridge.status("login-profile", observed)[0].linked, true);
  for (const email of ["other@example.com", "sha.red@example.com", "shared+alias@example.com", "invalid"]) {
    stores["login-profile"].data.authenticatorAccounts[0].email = email;
    assert.equal(bridge.input("login-profile", { command: "/gpt01", memberId: "member001" }), null);
    assert.equal(bridge.status("login-profile", observed)[0].linked, false);
  }
  stores["login-profile"].data.authenticatorAccounts[0].email = " SHARED@example.com ";
  assert.equal(bridge.status("login-profile", observed)[0].linked, true);
  stores["login-profile"].data.authenticatorAccounts[0].service = "Grok";
  assert.equal(bridge.status("login-profile", observed)[0].linked, false);
  assert.equal(bridge.input("dicloak", { command: "/gpt01" }), null);
});

test("mapea el mismo correo y servicio aunque el comando difiera, sin cambiar los datos originales", t => {
  const { bridge, stores } = setup(t);
  stores["login-profile"].data.authenticatorAccounts[0].command = "/plus";
  const before = JSON.stringify(stores);
  assert.equal(bridge.input("login-profile", { command: "/plus", memberId: "member001" }).command, "/gpt01");
  assert.equal(JSON.stringify(stores), before);
  stores.owner.data.authenticatorAccounts.push({ ...stores.owner.data.authenticatorAccounts[0], id: "duplicate", command: "/other" });
  assert.equal(bridge.input("login-profile", { command: "/plus", memberId: "member001" }), null);
});
