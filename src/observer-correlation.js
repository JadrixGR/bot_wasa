"use strict";

// Source timestamps are minute-granular. Never invent an exact login second.
function correlateSession(event, account, emissions, coverageStart) {
  if (event.source !== "browser" || event.eventType !== "sesion_nueva") return { label: "NO APLICA", candidates: [] };
  const start = Date.parse(event.occurredAt);
  if (!account.command || !Number.isFinite(start)) return { label: "SIN DATOS SUFICIENTES", candidates: [] };
  const end = start + 60000;
  const candidates = emissions.filter(e => e.command === account.command &&
    Number.isFinite(Date.parse(e.expiresAt)) && Date.parse(e.sentAt) < end && Date.parse(e.expiresAt) > start)
    .map(e => ({ emissionId: e.id, memberId: e.memberId || null, memberName: e.memberName || "Desconocido",
      whatsappPhone: e.whatsappPhone || null, whatsappUsername: e.whatsappUsername || null,
      sentAt: e.sentAt, expiresAt: e.expiresAt }));
  const people = new Set(candidates.map(c => c.memberId || c.whatsappPhone).filter(Boolean));
  const knownAll = candidates.every(c => c.memberId || c.whatsappPhone);
  if (candidates.length) return {
    label: people.size === 1 && knownAll ? "ASOCIACIÓN PROBABLE; USO NO VERIFICABLE" : "COINCIDENCIA AMBIGUA; REQUIERE REVISIÓN",
    candidates, timePrecision: "minute", sourceInterval: { start: new Date(start).toISOString(), end: new Date(end).toISOString() },
    memberId: people.size === 1 && knownAll ? [...people][0] : null
  };
  return { label: start < coverageStart ? "SIN DATOS SUFICIENTES" : "SIN EMISIÓN RECIENTE REGISTRADA", candidates: [], timePrecision: "minute" };
}
module.exports = { correlateSession };
