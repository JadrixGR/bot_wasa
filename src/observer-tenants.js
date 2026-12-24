"use strict";
const crypto = require("node:crypto");
const { deviceLimitKey, whatsappIdentityKeys } = require("./store");

const emailKey = value => String(value || "").trim().toLowerCase();
const serviceKey = value => /chat\s*gpt/i.test(value || "") ? "chatgpt" : String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const memberKey = (ownerId, memberId) => crypto.createHash("sha256").update(JSON.stringify([ownerId, memberId])).digest("hex");
const observerMemberId = (ownerId, id) => ownerId === "owner" ? id : memberKey(ownerId, id);

// Translate each bot's local account/member to the observer's owner catalog.
// Identical command text alone never proves that two bots use the same account.
class ObserverTenants {
  constructor({ listUsers, getStore }) { this.listUsers = listUsers; this.getStore = getStore; }
  users() { return this.listUsers().filter(user => user.role !== "dicloak"); }
  store(ownerId) {
    const user = this.users().find(user => user.id === ownerId);
    return user ? this.getStore(user) : null;
  }
  deviceIndex(ownerId = "owner") {
    // Build once per list or request. Only aggregate quotas, never share a
    // tenant's permissions, names, expiry dates or customer rows with another.
    const stores = this.users().map(user => ({id:user.id, data:this.getStore(user).data}));
    const aliases = new Map(), groups = new Map();
    // An alias or a chat id is local until that store links it to a single
    // phone. Conflicting aliases never join two different numbers.
    const scoped = (id,key) => key.startsWith("phone:") ? key : id + ":" + key;
    for (const {id,data} of stores) {
      for (const row of [...(data.authenticatorAccess || []), ...(data.clients || [])]) {
        const phone = deviceLimitKey(row);
        if (!phone?.startsWith("phone:") || !(row.whatsappUsername || row.whatsappChatId)) continue;
        for (const alias of whatsappIdentityKeys(row)) {
          if (alias === phone) continue;
          const key = scoped(id,alias);
          aliases.set(key, !aliases.has(key) || aliases.get(key) === phone ? phone : null);
        }
      }
    }
    const group = (id,key) => {
      const local = scoped(id,key);
      const canonical = aliases.get(local) || local;
      if (!groups.has(canonical)) groups.set(canonical, {key:canonical, memberIds:[], limit:1, changedAt:0});
      return groups.get(canonical);
    };
    for (const {id,data} of stores) {
      for (const entry of data.authenticatorAccess || []) {
        const key = deviceLimitKey(entry);
        if (!key) continue;
        const item = group(id,key);
        item.memberIds.push(observerMemberId(id,entry.id));
        // Legacy per-account allowances are alternatives, never additive.
        if (!item.changedAt && Number.isInteger(entry.maxSessions) && entry.maxSessions <= 20)
          item.limit = Math.max(item.limit,entry.maxSessions);
      }
      for (const [key,setting] of Object.entries(data.memberDeviceLimits || {})) {
        const item = group(id,key);
        if (setting?.changedAt > 0 && setting.changedAt >= item.changedAt &&
            Number.isInteger(setting.limit) && setting.limit >= 1 && setting.limit <= 20) {
          item.limit = setting.limit;
          item.changedAt = setting.changedAt;
        }
      }
    }
    return identity => {
      const key = deviceLimitKey(identity);
      return key ? group(ownerId,key) : null;
    };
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
    const mapped = { ...input, command, memberId: observerMemberId(ownerId, input.memberId) };
    if (input.sentAt) return mapped;
    const entry = this.store(ownerId)?.data.authenticatorAccess?.find(a => a.id === input.memberId);
    const lookup = this.deviceIndex(ownerId);
    const quota = input.whatsappPhone ? lookup(input) : lookup(entry) || lookup(input);
    if (quota) {
      mapped.quotaKey = quota.key;
      mapped.quotaMemberIds = quota.memberIds;
      if (quota.changedAt || quota.memberIds.length) mapped.maxSessions = quota.limit;
    }
    return mapped;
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
