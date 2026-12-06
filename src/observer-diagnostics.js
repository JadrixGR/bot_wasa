"use strict";

function freshSnapshot(data, observerId, accountId, now) {
  const snapshot = data.snapshots.find(value => value.observerId === observerId && value.accountId === accountId);
  const age = now - Date.parse(snapshot?.capturedAt);
  return snapshot && Number.isFinite(age) && age >= 0 && age <= 300000 ? snapshot : null;
}

// Read only. A device may see counts for its own commands, never the identity
// or telemetry of another observer. Selection and device limits stay unchanged.
function accountDiagnostics(hub, observerId, account, data = hub.data) {
  const enabled = data.observers.filter(observer => !observer.revoked).flatMap(observer => observer.accounts
    .filter(value => account.command && value.enabled && value.command === account.command).map(value => ({ observer, account: value })));
  const snapshot = data.snapshots.find(value => value.observerId === observerId && value.accountId === account.id);
  const age = hub.now() - Date.parse(snapshot?.capturedAt);
  const activeBindings = (snapshot?.sessions || []).filter(session => !session.current &&
    hub.sessionMember(observerId, account, session, data)).length;
  const context = hub.grantContext(data), states = {};
  for (const grant of data.grants.filter(value => value.observerId === observerId && value.accountId === account.id)) {
    const state = grant.emissionId ? hub.grantState(grant, context.snapshots.get(`${observerId}:${account.id}`), context).kind
      : Number.isFinite(grant.until) && grant.until <= hub.now() ? "expired_reservation" : "reserved";
    states[state] = (states[state] || 0) + 1;
  }
  return { enabledCopies: enabled.length,
    recentReaders: enabled.filter(value => freshSnapshot(data, value.observer.id, value.account.id, hub.now())).length,
    ownSnapshotAgeMs: Number.isFinite(age) ? age : null,
    ownActiveBindings: activeBindings, ownGrantStates: states,
    conflictReason: enabled.length > 1 ? "duplicate_command" : !freshSnapshot(data, observerId, account.id, hub.now()) ? "snapshot_unavailable" : null };
}

module.exports = { accountDiagnostics, freshSnapshot };
