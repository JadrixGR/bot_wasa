"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { SecurityObserver } = require("../src/security-observer");

function setup(t, eventPatch = {}, rowPatch = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gso-unknown-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let now = Math.floor((Date.now() - 7200000) / 60000) * 60000;
  const hub = new SecurityObserver({ directory, now: () => now, getBot: () => null });
  const { observerId: id } = hub.register("PC");
  hub.setAccounts(id, [{ id: "account01", alias: "GPT01", command: "/gpt01" }]);
  const current = { key: "a".repeat(64), current: true };
  const row = { key: "b".repeat(64), current: false, device: "Windows", ...rowPatch };
  const snapshot = (rows = [row], refreshedAt = now, closeVersion = 1, shortTrustedLogout = false) => hub.setSnapshots(id, [{ accountId: "account01", closeVersion, shortTrustedLogout,
    capturedAt: new Date(now).toISOString(), ...(refreshedAt === null ? {} : { refreshedAt: new Date(refreshedAt).toISOString() }),
    sessions: [current, ...rows] }]);
  snapshot([]);
  const source = now + 60000;
  now += 65000;
  const event = { id: "event001", accountId: "account01", source: "browser", state: "REQUIERE REVISIÓN",
    eventType: "sesion_nueva", sessionKey: row.key, device: row.device,
    occurredAt: new Date(source).toISOString(), detectedAt: new Date(now).toISOString(), ...eventPatch };
  hub.events(id, [event]); snapshot();
  return { hub, id, row, current, event, source, snapshot, now: () => now, advance: ms => { now += ms; },
    ready: () => { now += 60000; snapshot(); },
    emission: (patch = {}) => hub.recordEmission("owner", { command: "/gpt01", memberId: "member001", whatsappPhone: "51911111111",
      sentAt: new Date(source + 1000).toISOString(), expiresAt: new Date(source + 31000).toISOString(), ...patch }) };
}

test("autoriza en la primera lectura estable y confirma únicamente con una recarga posterior al resultado", t => {
  const s = setup(t), { hub, id } = s;
  assert.deepEqual(hub.readRequests(id), []);
  const [job] = hub.revocations(id);
  assert.equal(job.reason, "unrecognized_access");
  assert.equal(job.sessionKey, s.row.key);
  assert.equal(hub.revocations(id).length, 1, "no duplica la orden");
  const permission = hub.claimRevocation(id, job.id);
  assert.equal(permission.allowed, true); assert.equal(permission.reason, job.reason);
  assert.equal(permission.sessionKey, s.row.key);
  const claimedAt = s.now();
  s.advance(3000);
  hub.reportRevocation(id, job.id, "awaiting_confirmation");
  assert.deepEqual(hub.readRequests(id), [{ accountId: "account01", notBefore: new Date(s.now() + 1).toISOString() }]);
  s.advance(1000); s.snapshot([], claimedAt + 2000);
  assert.equal(hub.revocations(id).length, 0);
  assert.equal(hub.data.revocations[0].state, "executing");
  s.advance(1000); s.snapshot([]);
  assert.equal(hub.data.revocations[0].state, "confirmed");
  const message = hub.data.notices.at(-1).message;
  assert.match(message, /ACCESO SIN CÓDIGO REGISTRADO CERRADO/);
  assert.match(message, /Windows/); assert.match(message, /WhatsApp: no identificado/);
  assert.match(message, /Cierre confirmado: .*\(Lima\)/);
  assert.ok(message.split("\n").length <= 6);
  assert.equal(hub.revocations(id).length, 0); assert.deepEqual(hub.readRequests(id), []);
});

test("una página anterior al acceso requiere recargar, sin esperar el fin del minuto", t => {
  const s = setup(t);
  s.advance(1); s.snapshot([s.row], s.source - 1);
  assert.equal(s.hub.revocations(s.id).length, 0);
  assert.deepEqual(s.hub.readRequests(s.id), [{accountId: "account01", notBefore: new Date(s.source).toISOString()}]);
  s.advance(1); s.snapshot();
  assert.equal(s.hub.revocations(s.id).length, 1);
});

test("no repite el cierre con la misma página ni con el permiso anterior aún vigente", t => {
  const s = setup(t), { hub, id } = s;
  const [job] = hub.revocations(id);
  hub.claimRevocation(id, job.id);
  const first = s.now();
  s.advance(5000); s.snapshot();
  assert.equal(hub.revocations(id).length, 0);
  assert.deepEqual(hub.readRequests(id), [{accountId: "account01", notBefore: new Date(first + 10001).toISOString()}]);
  s.advance(8000); s.snapshot([s.row], first + 5000);
  assert.equal(hub.revocations(id).length, 0);
  s.advance(1); s.snapshot();
  assert.equal(hub.claimRevocation(id, job.id).allowed, true);
  assert.equal(hub.data.revocations[0].attempts, 2);
});

test("recupera una orden antigua en revisión solo una vez por actualización con la misma fila y sin código", t => {
  const s = setup(t), {hub,id} = s;
  const [job] = hub.revocations(id);
  hub.change(d => {
    const j = d.revocations[0];
    Object.assign(j,{state:"review", attempts:2, claimedAt:s.now()});
    delete j.closeVersion;
  });
  s.advance(70000);
  assert.equal(hub.revocations(id).length, 0);
  s.snapshot();
  assert.equal(hub.claimRevocation(id, job.id).allowed, true);
  s.advance(20000); s.snapshot();
  assert.equal(hub.revocations(id).length, 0);
  assert.equal(hub.revocations(id).length, 0);
  s.advance(20000); s.snapshot([s.row],s.now(),2);
  assert.equal(hub.revocations(id).length, 1);
  s.emission();
  assert.equal(hub.claimRevocation(id, job.id).allowed, false);
});

test("el nuevo observador recupera la sesión sin código y revalida antes de confirmar", t => {
  const s = setup(t), { hub, id } = s;
  s.advance(100); s.snapshot([s.row],s.now(),2);
  const [job]=hub.revocations(id);
  for (let i=0;i<2;i++) {
    hub.claimRevocation(id,job.id);
    hub.reportRevocation(id,job.id,"awaiting_confirmation","unconfirmed_ui");
    s.advance(15000); s.snapshot([s.row],s.now(),2);
  }
  assert.equal(hub.revocations(id).length,0);
  s.advance(20000); s.snapshot([s.row],s.now(),3);
  const permission=hub.claimRevocation(id,job.id);
  assert.equal(permission.attempt,3);
  assert.equal(hub.recheckRevocation(id,job.id,3).allowed,true);
  s.emission();
  assert.equal(hub.recheckRevocation(id,job.id,3).allowed,false);
  s.advance(360000); s.snapshot([s.row],s.now(),3);
  assert.equal(hub.revocations(id).length,0);
});

test("la nueva confirmación adelanta un solo reintento pendiente, tras recargar y revalidar", t => {
  const s = setup(t, {}, {device:"TestPhone"}), {hub,id} = s;
  s.advance(100); s.snapshot([s.row],s.now(),3);
  const [job] = hub.revocations(id);
  assert.equal(hub.claimRevocation(id,job.id).attempt,1);
  hub.reportRevocation(id,job.id,"review","dialog_unrecognized",1);
  const before = s.now();
  s.advance(16000); s.snapshot([s.row],s.now(),3);
  assert.equal(hub.revocations(id).length,0);
  s.advance(1000); s.snapshot([s.row],before,3,true);
  assert.equal(hub.revocations(id).length,0);
  s.advance(1000); s.snapshot([s.row],s.now(),3,true);
  assert.equal(hub.claimRevocation(id,job.id).attempt,2);
  assert.equal(hub.recheckRevocation(id,job.id,2).allowed,true);
  hub.reportRevocation(id,job.id,"review","dialog_unrecognized",2);
  s.advance(20000); s.snapshot([s.row],s.now(),3,true);
  assert.equal(hub.revocations(id).length,0);
});

test("la nueva confirmación respeta la espera de otros errores y las emisiones posteriores",t=>{
  for (const outcome of ["row_unavailable","dialog_unrecognized"]) {
    const s=setup(t), {hub,id}=s;
    s.advance(100); s.snapshot([s.row],s.now(),3);
    const [job]=hub.revocations(id);
    hub.claimRevocation(id,job.id);
    hub.reportRevocation(id,job.id,"review",outcome,1);
    if (outcome==="dialog_unrecognized") s.emission();
    s.advance(20000); s.snapshot([s.row],s.now(),3,true);
    assert.equal(hub.claimRevocation(id,job.id).allowed,false);
  }
});

test("una emisión tardía de cliente o propietario cancela el cierre antes de concederlo", t => {
  const s = setup(t); s.ready();
  const [job] = s.hub.revocations(s.id); assert.ok(job);
  s.emission();
  assert.equal(s.hub.data.revocations[0].state, "cancelled");
  assert.equal(s.hub.claimRevocation(s.id, job.id).allowed, false);
  assert.deepEqual(s.hub.readRequests(s.id), []);
  s.advance(1000); s.snapshot();
  assert.equal(s.hub.revocations(s.id).length, 0);
});

test("una coincidencia ambigua y un envío aún sin confirmar impiden declarar el acceso no autorizado", async t => {
  await t.test("dos posibles miembros", t => {
    const s = setup(t); s.emission(); s.emission({ memberId: "member002" }); s.ready();
    assert.match(s.hub.data.events[0].correlation, /AMBIGUA/);
    assert.equal(s.hub.revocations(s.id).length, 0);
  });
  await t.test("envío en curso", t => {
    const s = setup(t);
    s.hub.change(d => d.grants.push({ id: "grant001", command: "/gpt01", memberId: "member001", until: s.source + 180000 }));
    s.ready(); assert.equal(s.hub.revocations(s.id).length, 0);
  });
  await t.test("envío sin vencimiento registrado", t => {
    const s = setup(t); s.emission({ expiresAt:null });
    assert.equal(s.hub.revocations(s.id).length, 0);
  });
  await t.test("el dispositivo no coincide con el evento", t => {
    const s = setup(t,{device:"Android"});
    assert.equal(s.hub.revocations(s.id).length, 0);
  });
});

test("no cierra referencias iniciales, sesiones del observador, simulaciones ni datos incompletos", async t => {
  for (const patch of [{ eventType: "referencia_inicial" }, { eventType: "sesion_observador" }, { source: "manual" },
    { simulated: true }, { occurredAt: null }, { occurredAt: "2000-01-01T00:00:00Z" }]) await t.test(JSON.stringify(patch), t => {
    const s = setup(t, patch); s.ready();
    assert.equal(s.hub.revocations(s.id).length, 0); assert.deepEqual(s.hub.readRequests(s.id), []);
  });
  await t.test("fila ambigua", t => {
    const s = setup(t, {}, { ambiguous: true }); s.ready(); assert.equal(s.hub.revocations(s.id).length, 0);
  });
  await t.test("la fila se vuelve la sesión actual", t => {
    const s = setup(t); s.ready();
    const [job] = s.hub.revocations(s.id);
    s.advance(1);
    s.hub.setSnapshots(s.id, [{ accountId: "account01", capturedAt: new Date(s.now()).toISOString(),
      refreshedAt: new Date(s.now()).toISOString(), sessions: [{ ...s.row, current: true }] }]);
    assert.equal(s.hub.claimRevocation(s.id, job.id).allowed, false);
  });
  await t.test("evento anterior a esta función", t => {
    const s = setup(t); s.hub.change(d => { delete d.events[0].receivedAt; }); s.ready();
    assert.equal(s.hub.revocations(s.id).length, 0);
  });
});

test("rechaza una lectura antigua al reclamar y se recupera con evidencia nueva", t => {
  const s = setup(t); s.ready();
  const [job] = s.hub.revocations(s.id);
  s.advance(301000);
  assert.equal(s.hub.claimRevocation(s.id, job.id).allowed, false);
  s.snapshot();
  assert.equal(s.hub.claimRevocation(s.id, job.id).allowed, true);
});

test("un cierre fallido se intenta como máximo dos veces y avisa sin afirmar éxito", t => {
  const s = setup(t); s.ready();
  const [job] = s.hub.revocations(s.id);
  assert.equal(s.hub.claimRevocation(s.id, job.id).allowed, true);
  s.hub.reportRevocation(s.id, job.id, "awaiting_confirmation", "unconfirmed_ui");
  s.advance(121000); s.snapshot();
  assert.equal(s.hub.claimRevocation(s.id, job.id).allowed, true);
  s.hub.reportRevocation(s.id, job.id, "awaiting_confirmation", "unconfirmed_ui");
  s.advance(121000); s.snapshot();
  assert.equal(s.hub.revocations(s.id).length, 0);
  assert.equal(s.hub.data.revocations[0].state, "review");
  const message = s.hub.data.notices.at(-1).message;
  assert.match(message, /CIERRE DE ACCESO SIN CÓDIGO PENDIENTE/);
  assert.match(message, /Chrome no confirmó la acción/);
  assert.match(message, /Dispositivo: Windows/);
  assert.doesNotMatch(message, /Cierre confirmado/);
  const count = s.hub.data.notices.length;
  s.hub.revocations(s.id); assert.equal(s.hub.data.notices.length, count);
});
