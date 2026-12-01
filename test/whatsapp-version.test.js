"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createVersionResolver } = require("../src/whatsapp-version");

test("HTTP 429 devuelto por Baileys usa la fuente alternativa sin repetir consultas por bot", async () => {
  let calls = 0;
  let registryCalls = 0;
  let time = 0;
  const baileys = { fetchLatestWaWebVersion: async () => {
    calls++;
    return { version: [2, 3000, 1035194821], isLatest: false, error: { message: "Too Many Requests" } };
  } };
  const resolve = createVersionResolver({ now: () => time, retryTtlMs: 100, fetchRegistryVersion: async () => {
    registryCalls++;
    return [2, 3000, 1056616254];
  } });
  const results = await Promise.all([resolve(baileys), resolve(baileys), resolve(baileys)]);
  assert.equal(calls, 1);
  assert.equal(registryCalls, 1);
  assert.ok(results.every(r => r.source === "Baileys oficial" && r.error === "Too Many Requests"));
  await resolve(baileys);
  assert.equal(calls, 1);
  time = 101;
  await resolve(baileys);
  assert.equal(calls, 2);
});

test("una versión en vivo no consulta el respaldo y se refresca tras rechazo sin bucle de solicitudes", async () => {
  let time = 0;
  let calls = 0;
  const version = [2, 3000, 1056616254];
  const baileys = { fetchLatestWaWebVersion: async () => { calls++; return { version, isLatest: true }; } };
  const resolve = createVersionResolver({ now: () => time, retryTtlMs: 100, fetchRegistryVersion: async () => assert.fail("respaldo innecesario") });
  assert.deepEqual((await resolve(baileys)).version, version);
  resolve.invalidate(baileys, version);
  await resolve(baileys);
  assert.equal(calls, 1);
  time = 101;
  resolve.invalidate(baileys, version);
  await resolve(baileys);
  assert.equal(calls, 2);
});

test("consultas bloqueadas y resultados inválidos terminan sin impedir el arranque", async () => {
  const resolve = createVersionResolver({ timeoutMs: 10, fetchRegistryVersion: async () => ["2", 3000, 123] });
  const result = await resolve({ fetchLatestWaWebVersion: () => new Promise(() => {}) });
  assert.equal(result.version, null);
  assert.match(result.error, /tiempo/);
});
