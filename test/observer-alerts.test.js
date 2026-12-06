"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { SecurityObserver } = require("../src/security-observer");

function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gso-alerts-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const date = new Date(Date.now() - 86400000);
  date.setUTCHours(17, 1, 12, 0);
  let now = date.getTime();
  const sent = [];
  const options = { directory, now: () => now, getBot: () => ({
    getStatus: () => ({ ready: true, phone: "51918511721" }),
    sendText: async (to, message) => sent.push({ to, message })
  }) };
  const hub = new SecurityObserver(options);
  const { observerId: id } = hub.register("PC");
  hub.setAccounts(id, [{ id: "account01", alias: "GPT01", command: "/gpt01" }]);
  const current = { key: "a".repeat(64), current: true };
  const customer = { key: "b".repeat(64), current: false, device: "Windows" };
  const snapshot = sessions => hub.setSnapshots(id, [{ accountId: "account01", capturedAt: new Date(now).toISOString(), sessions }]);
  snapshot([current]);
  const request = { command: "/gpt01", memberId: "member001", memberName: "Estimad@", maxSessions: 1,
    whatsappPhone: "51911111111", requestId: "request-first" };
  const emit = member => {
    const grant = hub.reserveSession("owner", member);
    assert.equal(grant.allowed, true);
    hub.recordEmission("owner", { ...member, grantId: grant.grantId,
      sentAt: new Date(now).toISOString(), expiresAt: new Date(now + 18000).toISOString() });
  };
  const event = (input = {}) => hub.events(id, [{ id: "event001", accountId: "account01", source: "browser",
    state: "REQUIERE REVISIÓN", eventType: "sesion_nueva", sessionKey: customer.key, device: "Windows",
    occurredAt: new Date(Math.floor(now / 60000) * 60000).toISOString(), detectedAt: new Date(now).toISOString(), ...input }]);
  return { hub, id, options, sent, request, emit, event, snapshot, current, customer, advance: milliseconds => { now += milliseconds; } };
}

test("un intento que excede sesiones queda silencioso y avisa al WhatsApp del propietario con hora e identidad", async t => {
  const s = setup(t), { hub, request } = s;
  s.emit(request);
  s.advance(2000); s.event();
  s.advance(60000); s.snapshot([s.current, s.customer]);
  const second = { ...request, requestId: "request-second" };
  assert.deepEqual(hub.reserveSession("owner", second), { allowed: false, reason: "session_limit" });
  assert.equal(hub.data.notices.length, 2);
  const notice = hub.data.notices.at(-1).message;
  assert.match(notice, /SOLICITUD DE ACCESO ADICIONAL/);
  assert.match(notice, /WhatsApp: \+51911111111/);
  assert.match(notice, /Solicitud: .*12:02:14 \(Lima\)/);
  assert.match(notice, /Sesiones asociadas: 1\/1. Código retenido/);
  assert.doesNotMatch(notice, /Estimad@/);
  const extra = hub.reserveSession("owner", { ...second, maxSessions: 2, requestId: "allowed-second" });
  assert.equal(extra.allowed, true, "respeta la autorización de dos dispositivos");
  assert.equal(hub.data.notices.length, 2, "no alerta un acceso adicional permitido");
  hub.releaseSession(extra.grantId);
  const reopened = new SecurityObserver(s.options);
  reopened.reserveSession("owner", second);
  assert.equal(reopened.data.notices.length, 2, "el mismo mensaje no repite aviso tras reiniciar");
  reopened.reserveSession("owner", { ...second, requestId: "distinct-request" });
  assert.equal(reopened.data.notices.length, 3, "otra solicitud produce su propio aviso");
  await reopened.tick(); await reopened.tick(); await reopened.tick();
  assert.equal(s.sent.length, 3);
  assert.ok(s.sent.every(n => n.to === "51921444991" && n.message.split("\n").length <= 6));
  assert.match(s.sent[0].message, /Acceso: .*12:01 \(Lima\)/);
  assert.doesNotMatch(s.sent[0].message, /12:01:\d{2}/, "no inventa segundos en el acceso observado");
});

test("un segundo código pendiente avisa sin afirmar que se completó un segundo acceso; el código no usado libera cupo", t => {
  const s = setup(t), { hub, request } = s;
  s.emit(request);
  s.advance(1000);
  assert.deepEqual(hub.reserveSession("owner", { ...request, requestId: "request-pending" }),
    { allowed: false, reason: "awaiting_session_read" });
  assert.match(hub.data.notices[0].message, /códigos pendientes: 1/);
  assert.match(hub.data.notices[0].message, /Acceso previo sin confirmar/);
  s.advance(20000); s.snapshot([s.current]);
  assert.equal(hub.reserveSession("owner", { ...request, requestId: "retry-unused" }).allowed, true);
  assert.equal(hub.data.notices.length, 1, "no bloquea ni alerta cuando se liberó el código no utilizado");
});

test("las alertas conservan el usuario real de WhatsApp aunque no se conozca el número", t => {
  const s = setup(t), { hub } = s;
  const request = { ...s.request, whatsappPhone: null, whatsappUsername: "@Usuario_WhatsApp" };
  s.emit(request); s.advance(1000); s.event();
  const notice = hub.data.notices[0].message;
  assert.match(notice, /WhatsApp: @usuario_whatsapp/);
  assert.doesNotMatch(notice, /Estimad@|no identificado/);
  assert.equal(hub.data.events[0].match.candidates[0].whatsappUsername, "@usuario_whatsapp");
  s.advance(60000); s.snapshot([s.current, s.customer]);
  assert.deepEqual(hub.reserveSession("owner", { ...request, requestId: "username-second" }), { allowed: false, reason: "session_limit" });
  assert.match(hub.data.notices.at(-1).message, /WhatsApp: @usuario_whatsapp/);
});

test("un acceso sin correlación o ambiguo nunca se atribuye a un nombre de Render ni inventa un WhatsApp", t => {
  const s = setup(t), { hub } = s;
  s.event();
  assert.match(hub.data.notices[0].message, /WhatsApp: no identificado/);
  assert.match(hub.data.notices[0].message, /Acceso: .*12:01 \(Lima\)/);
  s.emit(s.request);
  hub.recordEmission("owner", { ...s.request, memberId: "member002", whatsappPhone: "51922222222",
    sentAt: hub.data.emissions[0].sentAt, expiresAt: hub.data.emissions[0].expiresAt });
  s.event({ id: "event002" });
  const notice = hub.data.notices.at(-1).message;
  assert.match(notice, /coincidencia ambigua/);
  assert.match(notice, /WhatsApp: no identificado/);
  assert.doesNotMatch(notice, /Estimad@|51911111111|51922222222/);
  s.event({ id: "event003", eventType: "sesion_observador", occurredAt: null });
  assert.match(hub.data.notices.at(-1).message, /Detectado: .*12:01:12 \(Lima\)/);
});
