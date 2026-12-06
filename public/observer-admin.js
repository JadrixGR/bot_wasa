"use strict";

(() => {
  const list = document.getElementById("observer-list");
  const message = document.getElementById("observer-message");
  const sessionLabel = document.getElementById("observer-session");
  const updated = document.getElementById("observer-updated");
  const refreshButton = document.getElementById("observer-refresh");
  const MIN_AGE_MS = 30 * 60000;
  const KNOWN_STATES = new Set(["SIN CONFIRMAR", "SIN CONEXIÓN", "DETENIDO", "CONECTADO", "REVOCADO"]);
  let busy = false;
  let current = null;

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function dateLabel(value) {
    const date = new Date(value);
    return value && Number.isFinite(date.getTime()) ? `${date.toLocaleString("es-PE")} (${date.toISOString()})` : "Sin registro";
  }

  function ageLabel(value) {
    if (value === null) return "Sin lectura registrada";
    if (!Number.isFinite(value) || value < 0) return "Fecha no confiable";
    if (value < 60000) return "Hace menos de 1 minuto";
    if (value < 3600000) return `Hace ${Math.floor(value / 60000)} minutos`;
    return `Hace ${Math.floor(value / 3600000)} horas`;
  }

  async function request(path, options = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);
    try {
      const response = await fetch(path, { ...options, credentials: "same-origin", cache: "no-store",
        signal: controller.signal, headers: { Accept: "application/json", ...options.headers } });
      if (response.status === 401 || response.status === 403)
        throw Object.assign(new Error("Necesitas la cuenta propietaria. Abre el panel principal, inicia sesión con ella y vuelve a esta página."), { status: response.status });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "No se pudo consultar el observador.");
      return { data, serverTime: Date.parse(response.headers.get("date") || "") };
    } finally { clearTimeout(timeout); }
  }

  async function readEvidence() {
    const { data: auth } = await request("/api/auth/session");
    if (!auth.authenticated || auth.user?.id !== "owner")
      throw new Error("Necesitas la cuenta propietaria. Abre el panel principal, inicia sesión con ella y vuelve a esta página.");
    sessionLabel.textContent = `Sesión propietaria: ${auth.user.username || "Propietario"}`;
    const [status, history] = await Promise.all([request("/api/observer/status"), request("/api/observer/history")]);
    if (!Array.isArray(status.data) || !Array.isArray(history.data)) throw new Error("La respuesta no contiene evidencia suficiente para revisar las PCs.");
    const ids = status.data.map(observer => observer?.id);
    if (ids.some(id => typeof id !== "string" || !/^[a-zA-Z0-9_-]{8,80}$/.test(id)) || new Set(ids).size !== ids.length)
      throw new Error("El listado de observadores no se pudo validar.");
    const historyComplete = history.data.length < 1000 && history.data.every(event => event && typeof event.observerId === "string");
    const historyCounts = new Map();
    for (const event of history.data) {
      if (event && typeof event.observerId === "string") historyCounts.set(event.observerId, (historyCounts.get(event.observerId) || 0) + 1);
    }
    return { observers: status.data, historyComplete, historyCounts, serverTime: status.serverTime };
  }

  function retirementReason(observer, evidence) {
    if (observer.revoked === true || observer.state === "REVOCADO") return "Este registro ya fue retirado.";
    if (observer.revoked !== false || !KNOWN_STATES.has(observer.state)) return "Falta un estado confiable de esta PC.";
    if (!Number.isFinite(evidence.serverTime)) return "No se pudo confirmar la hora del servidor.";
    const age = evidence.serverTime - Date.parse(observer.createdAt);
    if (!Number.isFinite(age) || age < MIN_AGE_MS) return "El registro debe tener al menos 30 minutos de antigüedad.";
    if (observer.lastSeen !== null) {
      const connectionAge = evidence.serverTime - Date.parse(observer.lastSeen);
      if (!Number.isFinite(connectionAge) || connectionAge < MIN_AGE_MS) return "La PC tuvo actividad reciente o su fecha no es confiable.";
    }
    if (observer.state === "CONECTADO") return "La PC figura conectada.";
    if (!evidence.historyComplete) return "El historial disponible está incompleto; no se puede confirmar que sea un registro sin uso.";
    if (evidence.historyCounts.get(observer.id)) return "Esta PC tiene eventos guardados; conserva su registro.";
    if (!Array.isArray(observer.accounts) || observer.accounts.length === 0)
      return "No hay diagnósticos de cuentas que permitan comprobar la ausencia de cupos.";
    for (const account of observer.accounts) {
      const diagnostic = account?.diagnostics;
      if (!diagnostic || !Number.isInteger(diagnostic.ownActiveBindings) || diagnostic.ownActiveBindings < 0 ||
          !Object.hasOwn(diagnostic, "ownSnapshotAgeMs") || !diagnostic.ownGrantStates ||
          typeof diagnostic.ownGrantStates !== "object" || Array.isArray(diagnostic.ownGrantStates))
        return "Faltan diagnósticos completos de una cuenta.";
      if (diagnostic.ownActiveBindings > 0) return "Hay una asociación activa con un miembro.";
      const grants = Object.values(diagnostic.ownGrantStates);
      if (grants.some(count => !Number.isInteger(count) || count < 0)) return "No se pudieron validar los cupos de una cuenta.";
      if (grants.some(count => count > 0)) return "Hay cupos registrados o pendientes; esta PC requiere una revisión separada.";
      if (diagnostic.ownSnapshotAgeMs !== null) return "Esta PC tiene lecturas registradas; no es un registro vacío.";
    }
    return null;
  }

  function render(evidence) {
    list.replaceChildren();
    for (const observer of evidence.observers) {
      const card = element("article", undefined, "panel");
      const heading = element("div", undefined, "panel-heading");
      const identity = element("div");
      identity.append(element("h2", observer.name || "PC sin nombre"), element("p", `ID: ${observer.id}`, "microcopy"));
      heading.append(identity, element("span", observer.state || "Desconocido", "pill"));
      card.append(heading, element("p", `Registrada: ${dateLabel(observer.createdAt)}`, "muted"),
        element("p", `Última conexión: ${dateLabel(observer.lastSeen)}`, "muted"));
      const wrap = element("div", undefined, "table-wrap");
      const table = element("table"), head = element("thead"), headerRow = element("tr"), body = element("tbody");
      for (const title of ["Cuenta / ID", "Habilitada", "Última lectura", "Asociaciones", "Cupos", "Diagnóstico"])
        headerRow.append(element("th", title));
      head.append(headerRow);
      for (const account of Array.isArray(observer.accounts) ? observer.accounts : []) {
        const row = element("tr"), name = element("td"), diagnostic = account.diagnostics;
        name.append(element("strong", `${account.alias || "Sin alias"} · ${account.command || "Sin comando"}`), element("span", account.id || "Sin ID"));
        const grants = diagnostic?.ownGrantStates;
        const grantLabel = grants && typeof grants === "object" && !Array.isArray(grants)
          ? Object.entries(grants).map(([state, count]) => `${state}: ${count}`).join(" · ") || "Ninguno" : "Sin datos";
        const conflict = diagnostic?.conflictReason === "duplicate_command" ? `Comando duplicado (${diagnostic.enabledCopies} copias)`
          : diagnostic?.conflictReason === "snapshot_unavailable" ? "Sin lectura reciente" : diagnostic ? "Sin conflicto informado" : "Sin diagnóstico";
        row.append(name, element("td", account.enabled === true ? "Sí" : account.enabled === false ? "No" : "Sin datos"),
          element("td", ageLabel(diagnostic?.ownSnapshotAgeMs)), element("td", String(diagnostic?.ownActiveBindings ?? "Sin datos")),
          element("td", grantLabel), element("td", conflict));
        body.append(row);
      }
      table.append(head, body); wrap.append(table); card.append(wrap);
      const reason = retirementReason(observer, evidence);
      card.append(element("p", reason || "Registro antiguo sin lecturas, eventos, asociaciones ni cupos en la evidencia disponible.", "microcopy"));
      const button = element("button", observer.revoked ? "Registro retirado" : "Retirar registro sin uso", "button danger-ghost");
      button.type = "button";
      button.disabled = busy || reason !== null;
      button.addEventListener("click", () => retire(observer.id));
      card.append(button); list.append(card);
    }
    if (!evidence.observers.length) list.append(element("p", "No hay PCs registradas.", "empty-state"));
  }

  function setBusy(value) {
    busy = value;
    refreshButton.disabled = value;
    list.setAttribute("aria-busy", String(value));
    if (value) for (const button of list.querySelectorAll("button")) button.disabled = true;
  }

  async function refresh() {
    if (busy) return;
    setBusy(true);
    message.textContent = "Consultando PCs, diagnósticos e historial…";
    try {
      current = await readEvidence();
      message.textContent = "Consulta completada. Revisa el nombre y el ID antes de retirar un registro.";
      updated.textContent = `Actualizado: ${dateLabel(current.serverTime)}`;
    } catch (error) {
      current = null; list.replaceChildren(); updated.textContent = "";
      message.textContent = error.name === "AbortError" ? "La consulta tardó demasiado. Vuelve a actualizar." : error.message;
    } finally { setBusy(false); if (current) render(current); }
  }

  function identityOf(observer) {
    return JSON.stringify([observer.id, observer.name, observer.createdAt,
      observer.accounts.map(account => [account.id, account.command]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))]);
  }

  async function retire(id) {
    if (busy) return;
    setBusy(true);
    let submitted = false;
    try {
      current = await readEvidence();
      const candidate = current.observers.find(observer => observer.id === id);
      if (!candidate) throw new Error("La PC ya no aparece. Actualiza la lista.");
      const reason = retirementReason(candidate, current);
      if (reason) throw new Error(`Retiro bloqueado: ${reason}`);
      const identity = identityOf(candidate);
      if (!window.confirm(`¿Retirar únicamente este registro sin uso?\n\nPC: ${candidate.name || "Sin nombre"}\nID: ${candidate.id}\nRegistrada: ${dateLabel(candidate.createdAt)}\n\nSe revocará el acceso de esta PC al observador. No se borran clientes ni historial.`)) {
        message.textContent = "Retiro cancelado. No se cambió ningún registro.";
        return;
      }
      // Refresh after the confirmation too: a dialog may remain open for minutes.
      current = await readEvidence();
      const latest = current.observers.find(observer => observer.id === id);
      if (!latest || retirementReason(latest, current) || identityOf(latest) !== identity)
        throw new Error("La evidencia de esta PC cambió. El retiro está bloqueado; revisa la lista actualizada.");
      submitted = true;
      const { data: result } = await request(`/api/observer/${encodeURIComponent(id)}/revoke`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: "{}"
      });
      if (result.revoked !== true) throw new Error("El servidor no confirmó el retiro.");
      current = await readEvidence();
      message.textContent = `Registro retirado: ${latest.name || "Sin nombre"} · ${id}. Los clientes y el historial se conservan.`;
      updated.textContent = `Actualizado: ${dateLabel(current.serverTime)}`;
    } catch (error) {
      if (error.status === 401 || error.status === 403) {
        current = null; list.replaceChildren();
        message.textContent = error.message;
      } else if (submitted) {
        current = null; list.replaceChildren();
        message.textContent = "No se pudo confirmar el resultado final. Pulsa Actualizar y revisa el estado antes de reintentar.";
      } else {
        current = null; list.replaceChildren();
        message.textContent = error.name === "AbortError" ? "No se pudo obtener evidencia reciente. El retiro quedó bloqueado." : error.message;
      }
    } finally { setBusy(false); if (current) render(current); }
  }

  refreshButton.addEventListener("click", refresh);
  refresh();
})();
