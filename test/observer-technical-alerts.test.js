"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { SecurityObserver } = require("../src/security-observer");

function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gso-technical-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let now = Date.now() - 7200000;
  const hub = new SecurityObserver({ directory, now: () => now, getBot: () => null });
  const { observerId: id } = hub.register("PC de prueba");
  hub.setAccounts(id, [{ id: "account01", alias: "GPT01", command: "/gpt01" }]);
  return { hub, id, advance: (milliseconds = 1000) => { now += milliseconds; },
    event: (eventId, type = "fuente_no_disponible") => hub.events(id, [{ id: eventId, accountId: "account01", source: "browser",
      state: "REQUIERE REVISIÓN", eventType: type, detectedAt: new Date(now).toISOString(),
      ...(type === "sesion_nueva" ? { occurredAt: new Date(now).toISOString(), device: "Windows" } : {}) }]),
    snapshot: () => hub.setSnapshots(id, [{ accountId: "account01", capturedAt: new Date(now).toISOString(),
      sessions: [{ key: "a".repeat(64), current: true, device: "Windows" }] }]) };
}

test("una lectura interrumpida espera 180 segundos y no repite el aviso aunque registre más fallos", async t => {
  const state = setup(t), { hub } = state;
  state.event("failure01");
  assert.equal(hub.data.notices.length, 0);
  state.advance(60000); state.event("failure02");
  state.advance(119000); await hub.tick();
  assert.equal(hub.data.notices.length, 0);
  state.advance(1000); await hub.tick();
  assert.equal(hub.data.notices.length, 1);
  const message = hub.data.notices[0].message;
  assert.match(message, /OBSERVADOR: LECTURA INTERRUMPIDA/);
  assert.match(message, /al menos 3 minutos/);
  assert.match(message, /no es evidencia de un nuevo acceso de un cliente ni de una solicitud de código/);
  assert.doesNotMatch(message, /Desconocid|NO APLICA|Código del bot|coincidencia de horarios/i);
  state.advance(15 * 60000); state.event("failure03"); await hub.tick();
  assert.equal(hub.data.notices.length, 1, "el mismo episodio no genera avisos periódicos");
  assert.equal(hub.data.events.length, 3, "los fallos se conservan en el historial");
});

test("la recuperación antes de 180 segundos cancela el aviso y la posterior cancela un aviso aún no enviado", async t => {
  const state = setup(t), { hub } = state;
  state.event("failure01");
  state.advance(90000); state.snapshot();
  state.advance(100000); await hub.tick();
  assert.equal(hub.data.notices.length, 0);
  assert.equal(hub.data.technicalConditions.length, 0);
  state.advance(); state.event("failure02");
  state.advance(180000); await hub.tick();
  assert.equal(hub.data.notices.length, 1);
  state.advance(); state.snapshot();
  assert.equal(hub.data.notices.length, 0, "no entregar un aviso pendiente cuando la lectura ya se recuperó");
  assert.equal(hub.data.events.length, 2);
});

test("una nueva interrupción del mismo tipo respeta diez minutos entre avisos", async t => {
  const state = setup(t), { hub } = state;
  state.event("failure01"); state.advance(180000); await hub.tick();
  hub.change(d => { d.notices[0].state = "sent"; });
  state.advance(); state.snapshot();
  state.advance(); state.event("failure02"); state.advance(180000); await hub.tick();
  assert.equal(hub.data.notices.length, 1);
  state.advance(418000); await hub.tick();
  assert.equal(hub.data.notices.length, 2);
});

test("el cierre del navegador del observador tiene mensaje técnico propio y no reemplaza alertas de accesos nuevos", async t => {
  const state = setup(t), { hub } = state;
  state.event("closed001", "observador_sin_sesion");
  state.advance(); state.event("closed002", "observador_sin_sesion");
  state.advance(); state.event("failure01");
  assert.equal(hub.data.notices.length, 1, "la sesión cerrada absorbe fallos de lectura derivados del mismo episodio");
  assert.match(hub.data.notices[0].message, /SESIÓN DEL OBSERVADOR CERRADA/);
  assert.match(hub.data.notices[0].message, /no es evidencia de un nuevo acceso/);
  assert.doesNotMatch(hub.data.notices[0].message, /ACCESO SOSPECHOSO|Desconocid|Código del bot/);
  state.event("login001", "sesion_nueva");
  assert.equal(hub.data.notices.length, 2);
  assert.match(hub.data.notices[1].message, /ACCESO SOSPECHOSO/);
  assert.match(hub.data.notices[1].message, /Nueva sesión observada/);
  assert.equal(hub.data.events.length, 4);
});

test("un aviso técnico pendiente de la versión anterior se reconvierte sin borrar su historial", async t => {
  const state = setup(t), { hub } = state;
  state.event("failure01");
  hub.change(d => {
    d.notices.push({ id: "legacy-notice", observerId: state.id, eventId: "failure01", state: "pending", message: "EVENTO DE SEGURIDAD Desconocido" });
    delete d.technicalConditions;
    delete d.technicalNotifications;
  });
  const reopened = new SecurityObserver({ directory: path.dirname(hub.file), now: hub.now, getBot: () => null });
  assert.equal(reopened.data.notices.length, 0);
  assert.equal(reopened.data.events.length, 1);
  state.advance(180000); await reopened.tick();
  assert.equal(reopened.data.notices.length, 1);
  assert.match(reopened.data.notices[0].message, /LECTURA INTERRUMPIDA/);
  assert.doesNotMatch(reopened.data.notices[0].message, /EVENTO DE SEGURIDAD|Desconocido/);
});
