"use strict";
const crypto = require("node:crypto");

const emailKey = value => String(value || "").trim().toLowerCase();
const serviceKey = value => /chat\s*gpt/i.test(value || "") ? "chatgpt" : String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const memberKey = (ownerId, memberId) => crypto.createHash("sha256").update(JSON.stringify([ownerId, memberId])).digest("hex");

// Translate each bot's local account/member to the observer's owner catalog.
// Identical command text alone never proves that two bots use the same account.
class ObserverTenants {
  constructor({ listUsers, getStore }) { this.listUsers = listUsers; this.getStore = getStore; }
  users() { return this.listUsers().filter(user => user.role !== "dicloak"); }
  store(ownerId) {
    const user = this.users().find(user => user.id === ownerId);
    return user ? this.getStore(user) : null;
  }
  command(ownerId, command) {
    if (ownerId === "owner") return command;
    const local = (this.store(ownerId)?.data.authenticatorAccounts || []).filter(a => a.command === command);
    if (local.length !== 1) return null;
    const email = emailKey(local[0].email), service = serviceKey(local[0].service);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !service) return null;
    const canonical = (this.store("owner")?.data.authenticatorAccounts || []).filter(a =>
      emailKey(a.email) === email && serviceKey(a.service) === service);
    return canonical.length === 1 ? canonical[0].command : null;
  }
  input(ownerId, input) {
    const command = this.command(ownerId, input.command);
    if (!command) return null;
    return { ...input, command, memberId: ownerId === "owner" ? input.memberId : memberKey(ownerId, input.memberId) };
  }
  membership(command, memberId) {
    const own = this.store("owner")?.observerMembership(command, memberId);
    if (own) return own;
    for (const user of this.users().filter(user => user.id !== "owner")) {
      const store = this.getStore(user);
      const entry = (store.data.authenticatorAccess || []).find(entry => memberKey(user.id, entry.id) === memberId);
      if (!entry) continue;
      const account = (store.data.authenticatorAccounts || []).find(a => a.id === entry.accountId);
      if (account && this.command(user.id, account.command) === command) return store.observerMembership(account.command, entry.id);
    }
    return null;
  }
  status(ownerId, observedAccounts) {
    return (this.store(ownerId)?.data.authenticatorAccounts || []).map(account => {
      const command = this.command(ownerId, account.command);
      return { accountId: account.id, command: account.command,
        linked: Boolean(command && observedAccounts.filter(a => a.enabled && a.command === command).length === 1) };
    });
  }
}
module.exports = { ObserverTenants };
