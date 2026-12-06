"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const express = require("express");
const { SecurityObserver } = require("../src/security-observer");

test("diagnóstico scoped cuenta duplicados sin revelar otras PCs ni cambiar selección o datos", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "observer-diagnostics-"));
  const now = Date.now() - 60000;
  const hub = new SecurityObserver({ directory, now: () => now, getBot: () => null });
  const source = hub.register("Propia"), target = hub.register("Nombre privado ajeno"), orphan = hub.register("Huérfana privada");
  hub.setAccounts(source.observerId, [{ id: "source01", alias: "GPT1", command: "/gpt1" }]);
  hub.setAccounts(target.observerId, [{ id: "target01", alias: "Alias privado ajeno", command: "/gpt1" },
    { id: "target02", alias: "Otra cuenta privada", command: "/gpt2" }]);
  hub.setAccounts(orphan.observerId, [{ id: "orphan01", alias: "GPT1 huérfana", command: "/gpt1" }]);
  for (const [observerId, accountId] of [[source.observerId, "source01"], [target.observerId, "target01"]]) {
    hub.setSnapshots(observerId, [{ accountId, capturedAt: new Date(now).toISOString(),
      sessions: [{ key: "a".repeat(64), current: true, device: "Computer" }] }]);
  }
  // The same pending state that can hold a slot is visible only to its observer.
  hub.change(data => data.grants.push({ id: "reserved01", observerId: source.observerId, accountId: "source01",
    command: "/gpt1", memberId: "member01", until: now + 180000 }));
  const before = structuredClone(hub.data), bytes = fs.readFileSync(hub.file, "utf8");
  const app = express(); app.use(express.json()); app.use("/api/observer", hub.router(() => null));
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => { server.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/observer/status`,
    { headers: { authorization: `Bearer ${source.token}` } });
  assert.equal(response.status, 200);
  const status = await response.json();
  assert.equal(status.length, 1); assert.equal(status[0].id, source.observerId);
  assert.deepEqual(status[0].accounts[0].diagnostics, { enabledCopies: 3, recentReaders: 2, ownSnapshotAgeMs: 0,
    ownActiveBindings: 0, ownGrantStates: { reserved: 1 }, conflictReason: "duplicate_command" });
  const serialized = JSON.stringify(status);
  for (const secret of [target.observerId, orphan.observerId, target.token, orphan.token, "target01", "orphan01",
    "Nombre privado ajeno", "Alias privado ajeno", "/gpt2", "member01"])
    assert.equal(serialized.includes(secret), false, `no expone ${secret}`);
  assert.equal(hub.reserveSession("owner", { command: "/gpt1", memberId: "another01" }).allowed, false);
  assert.deepEqual(hub.data, before); assert.equal(fs.readFileSync(hub.file, "utf8"), bytes);
});

test("diagnóstico no cuenta lecturas antiguas o futuras como recientes y no reconcilia grants", t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "observer-diagnostics-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const now = Date.now() - 600000;
  const hub = new SecurityObserver({ directory, now: () => now, getBot: () => null });
  const source = hub.register("Propia");
  hub.setAccounts(source.observerId, [{ id: "source01", alias: "GPT1", command: "/gpt1" }]);
  hub.setSnapshots(source.observerId, [{ accountId: "source01", capturedAt: new Date(now - 300001).toISOString(),
    sessions: [{ key: "a".repeat(64), current: true }] }]);
  hub.change(data => data.grants.push({ id: "expired01", observerId: source.observerId, accountId: "source01",
    command: "/gpt1", memberId: "member01", until: now - 1 }));
  const before = structuredClone(hub.data);
  let diagnostic = hub.publicStatus(source.observerId)[0].accounts[0].diagnostics;
  assert.equal(diagnostic.recentReaders, 0); assert.equal(diagnostic.conflictReason, "snapshot_unavailable");
  assert.deepEqual(diagnostic.ownGrantStates, { expired_reservation: 1 });
  assert.deepEqual(hub.data, before);
  hub.setSnapshots(source.observerId, [{ accountId: "source01", capturedAt: new Date(now + 1).toISOString(),
    sessions: [{ key: "a".repeat(64), current: true }] }]);
  diagnostic = hub.publicStatus(source.observerId)[0].accounts[0].diagnostics;
  assert.equal(diagnostic.recentReaders, 0); assert.equal(diagnostic.ownSnapshotAgeMs, -1);
});
