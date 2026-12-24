"use strict";

const THEME_STORAGE_KEY = "jadrixservs-theme";

const state = {
  user: null,
  clients: [],
  settings: null,
  products: [],
  plans: [],
  dicloakRules: [],
  lookupClients: [],
  authenticatorAccounts: [],
  catalog: [],
  quickReplies: [],
  knowledgeBase: [],
  countryPriceBooks: [],
  aiStatus: null,
  quickReplyPendingFiles: [],
  welcomeEditors: {
    general: [],
    country: [],
    ad: []
  },
  accessEntries: [],
  accessAccountId: null,
  authenticatorUsage: { summary: [], events: [] },
  authenticatorUsageAccountId: null,
  authenticatorSecurity: null,
  activeSection: "dashboard",
  loadedSections: new Set(),
  poller: null,
  dicloakBotPoller: null,
  clientBroadcastJobPoller: null,
  clientBroadcastPreviewToken: 0,
  clientBroadcastPreview: null,
  clientBroadcastSubmitting: false,
  authenticatorTicker: null,
  authenticatorRefreshPending: false,
  copyWhatsappClientId: null,
  copyWhatsappRefreshToken: 0
};

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

function preferredTheme() {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "dark" || saved === "light") return saved;
  } catch {
    // El panel continúa aunque el navegador bloquee el almacenamiento local.
  }
  if (document.documentElement.dataset.theme === "light") return "light";
  return "dark";
}

function applyTheme(theme, persist = false) {
  const nextTheme = theme === "dark" ? "dark" : "light";
  const isDark = nextTheme === "dark";
  document.documentElement.dataset.theme = nextTheme;
  document.documentElement.style.colorScheme = nextTheme;

  const themeMeta = $("#themeColorMeta");
  if (themeMeta) themeMeta.setAttribute("content", isDark ? "#07080f" : "#f3f6fc");

  $$('[data-theme-toggle]').forEach((button) => {
    button.setAttribute("aria-pressed", String(isDark));
    button.setAttribute("aria-label", isDark ? "Activar modo día" : "Activar modo noche");
    button.title = isDark ? "Cambiar a modo día" : "Cambiar a modo noche";
    const icon = $(".theme-icon", button);
    const label = $(".theme-label", button);
    if (icon) icon.textContent = isDark ? "☀" : "☾";
    if (label) label.textContent = isDark ? "Modo día" : "Modo noche";
  });

  if (persist) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, nextTheme);
    } catch {
      // La preferencia solo durará hasta recargar si el almacenamiento está bloqueado.
    }
  }
}

function toggleTheme() {
  const current = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  const nextTheme = current === "dark" ? "light" : "dark";
  applyTheme(nextTheme, true);
  showToast(nextTheme === "dark" ? "Modo noche activado." : "Modo día activado.");
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function showToast(message, error = false) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.toggle("error", error);
  toast.classList.add("show");
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toast.classList.remove("show"), 3500);
}

async function api(url, options = {}) {
  const isBinary = options.body instanceof Blob;
  const request = {
    credentials: "same-origin",
    headers: { ...((options.body instanceof FormData || isBinary) ? {} : { "Content-Type": "application/json" }), ...(options.headers || {}) },
    ...options
  };
  if (request.body && !(request.body instanceof FormData) && !isBinary && typeof request.body !== "string") {
    request.body = JSON.stringify(request.body);
  }
  const response = await fetch(url, request);
  const contentType = response.headers.get("content-type") || "";
  const payload = contentType.includes("application/json") ? await response.json() : await response.text();
  if (
    response.status === 401 &&
    url !== "/api/auth/login" &&
    !(typeof payload === "object" && payload?.code)
  ) {
    showLogin();
    throw new Error("La sesión terminó. Vuelve a ingresar.");
  }
  if (!response.ok) {
    const error = new Error(
      (typeof payload === "object" && payload?.error) ||
        (typeof payload === "string" && payload) ||
        "No se pudo completar la operación."
    );
    error.code = typeof payload === "object" ? payload?.code : undefined;
    error.status = response.status;
    throw error;
  }
  return payload;
}

function showLogin() {
  resetFinance();
  resetDicloak();
  state.user = null;
  document.querySelectorAll("dialog[open]").forEach(dialog => dialog.close());
  $("#loginView").classList.remove("hidden");
  $("#appView").classList.add("hidden");
  document.body.classList.remove("app-active", "menu-open");
  setSidebarOpen(false);
  clearInterval(state.poller);
  clearInterval(state.dicloakBotPoller);
  clearInterval(state.clientBroadcastJobPoller);
  state.clientBroadcastJobPoller = null;
  state.clientBroadcastSubmitting = false;
  clearInterval(state.authenticatorTicker);
  state.loadedSections.clear();
}

async function showApp(user) {
  state.user = user;
  $("#sessionUsername").textContent = user.username;
  $("#sidebarUsername").textContent = user.username;
  $("#sessionRole").textContent = user.role === "admin" ? "Administrador" : user.role === "dicloak" ? "Ingresos de Dicloak" : "Mi espacio";
  $("#sessionAvatar").textContent = user.username.slice(0, 1).toUpperCase();
  $("#usersNavButton").classList.toggle("hidden", user.role !== "admin");
  $$(".nav-button").forEach(button => button.classList.toggle("hidden", user.role === "dicloak" ? button.dataset.section !== "dicloak" : button.dataset.section === "users" && user.role !== "admin"));
  $$(".nav-caption").forEach(label => label.classList.toggle("hidden", user.role === "dicloak"));
  updateActiveSection(user.role === "dicloak" ? "dicloak" : "dashboard");
  $("#loginView").classList.add("hidden");
  $("#appView").classList.remove("hidden");
  document.body.classList.add("app-active");
  clearInterval(state.poller);
  if (user.role === "dicloak") {
    $("#sidebarStatusText").textContent = "Ingresos compartidos";
    await loadDicloak();
    return;
  }
  await refreshAll();
  await refreshDicloakBotStatus();
  clearInterval(state.poller);
  state.poller = setInterval(refreshWhatsAppStatus, 4000);
  clearInterval(state.dicloakBotPoller);
  state.dicloakBotPoller = setInterval(refreshDicloakBotStatus, 4000);
}

function setSidebarOpen(open) {
  const sidebar = $(".sidebar");
  const backdrop = $("#sidebarBackdrop");
  const menuButton = $("#mobileMenu");
  sidebar.classList.toggle("open", open);
  backdrop.classList.toggle("visible", open);
  document.body.classList.toggle("menu-open", open);
  menuButton.setAttribute("aria-expanded", String(open));
  menuButton.setAttribute("aria-label", open ? "Cerrar menú" : "Abrir menú");
}

function updateActiveSection(section) {
  state.activeSection = section;
  $$(".page-section").forEach((element) => element.classList.toggle("active", element.id === `section-${section}`));
  $$(".nav-button").forEach((button) => {
    const active = button.dataset.section === section;
    button.classList.toggle("active", active);
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });
  const titles = {
    dashboard: "Resumen",
    whatsapp: "WhatsApp",
    clients: "Clientes y cobros",
    finance: "Ventas y finanzas",
    dicloak: "Pago a Dicloak",
    lookup: "Buscar celular",
    messages: "Mensajes automáticos",
    "ai-training": "IA y entrenamiento",
    "quick-replies": "Respuestas rápidas",
    afk: "Modo AFK",
    catalog: "Catálogo y comandos",
    authenticator: "Autenticador",
    activity: "Actividad",
    users: "Usuarios"
  };
  $("#pageTitle").textContent = titles[section] || "JadrixServs";
}

function loadSectionData(section) {
  const reportError = (error) => showToast(error.message, true);
  if (section === "finance") loadFinance().catch(reportError);
  if (section === "dicloak") loadDicloak().catch(reportError);
  if (section === "users" && state.user?.role === "admin") loadUsers().catch(reportError);
  if (section === "clients" && !state.loadedSections.has("clients")) {
    loadClients().catch(reportError);
  }
  if (section === "catalog" && !state.loadedSections.has("catalog")) {
    loadCatalog().catch(reportError);
  }
  if (
    section === "quick-replies" &&
    !state.loadedSections.has("quick-replies")
  ) {
    loadQuickReplies().catch(reportError);
  }
  if (section === "ai-training" && !state.loadedSections.has("settings")) {
    loadSettings().catch(reportError);
  }
  if (section === "activity" && !state.loadedSections.has("activity")) {
    loadLogs().catch(reportError);
  }
  if (
    (section === "messages" || section === "afk") &&
    !state.loadedSections.has("settings")
  ) {
    loadSettings().catch(reportError);
  }
  if (section === "authenticator") {
    loadAuthenticator().catch(reportError);
  } else {
    clearInterval(state.authenticatorTicker);
  }
}

function navigate(section) {
  if (state.user?.role === "dicloak" && section !== "dicloak") return;
  if (section === "users" && state.user?.role !== "admin") return;
  const currentSection = state.activeSection;
  const target = $(`#section-${section}`);
  if (!target) return;

  setSidebarOpen(false);
  if (currentSection !== section) {
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!reducedMotion && typeof document.startViewTransition === "function") {
      document.startViewTransition(() => updateActiveSection(section));
    } else {
      updateActiveSection(section);
    }
    window.scrollTo({ top: 0, behavior: "auto" });
  }
  loadSectionData(section);
}

function statusPresentation(status) {
  const map = {
    ready: ["Conectado", "green", "WhatsApp está listo para bienvenidas, recordatorios y cobranzas."],
    qr: ["Escanea el QR", "amber", "Abre WhatsApp en tu celular y vincula este dispositivo."],
    authenticated: ["Autenticando", "blue", "WhatsApp aceptó el QR. Espera unos segundos."],
    loading: ["Sincronizando", "blue", `WhatsApp está cargando${status.loadingPercent !== null ? ` (${status.loadingPercent}%)` : ""}.`],
    reconnecting: ["Completando conexión", "blue", status.loadingMessage || "Reabriendo la sesión aceptada."],
    recovering: ["Recuperando", "amber", status.error || "Completando la conexión automáticamente."],
    stalled: ["Conexión detenida", "red", status.error || "WhatsApp vinculó la sesión, pero no terminó de cargar."],
    initializing: ["Iniciando", "neutral", status.loadingMessage || "Preparando la conexión con WhatsApp."],
    starting: ["Iniciando", "neutral", "Preparando el servicio."],
    restarting: ["Reiniciando", "neutral", "Cerrando y abriendo la conexión."],
    resetting: ["Cerrando sesión", "amber", status.loadingMessage || "Eliminando las credenciales anteriores."],
    reset: ["Sesión cerrada", "amber", "Preparando un código QR nuevo."],
    disconnected: ["Desconectado", "red", "La sesión se desconectó. Reinicia o vincula nuevamente."],
    auth_failure: ["Error de sesión", "red", "La autenticación falló. Cierra la sesión y escanea un QR nuevo."],
    error: ["Error", "red", status.error || "No se pudo iniciar WhatsApp."],
    disabled: ["Desactivado", "neutral", "WhatsApp está desactivado en este entorno."]
  };
  return map[status.state] || ["Procesando", "neutral", "Esperando el estado de WhatsApp."];
}

function renderWhatsApp(status) {
  const [label, tone, description] = statusPresentation(status);
  for (const id of ["waPill", "dashboardWaPill", "heroBadge"]) {
    const element = $(`#${id}`);
    element.textContent = label;
    element.className = `pill ${tone}`;
  }
  $("#sidebarStatus").className = `status-dot ${status.ready ? "online" : status.state === "qr" ? "waiting" : "offline"}`;
  $("#sidebarStatusText").textContent = status.ready ? "WhatsApp activo" : label;
  $("#heroText").textContent = description;
  $("#waTitle").textContent = status.ready ? `Conectado${status.name ? ` como ${status.name}` : ""}` : label;
  $("#waDescription").textContent = status.error || description;
  const diagnosticParts = [
    status.updatedAt ? `Actualizado ${formatRelative(status.updatedAt)}` : "",
    status.waState ? `Estado: ${status.waState}` : "",
    status.webVersion ? `Motor: ${status.webVersion}` : ""
  ].filter(Boolean);
  $("#waUpdated").textContent = diagnosticParts.join(" · ");

  const visual = $("#waVisual");
  if (status.ready) {
    visual.innerHTML = `<div class="success-orb">✓</div><strong>Bot en línea</strong><p>${escapeHtml(status.phone || "")}</p>`;
  } else if (status.qrDataUrl) {
    visual.innerHTML = `<img src="${escapeHtml(status.qrDataUrl)}" alt="Código QR de WhatsApp"><strong>Escanéalo desde tu celular</strong>`;
  } else if (["error", "auth_failure", "disconnected"].includes(status.state)) {
    visual.innerHTML = `<div class="error-orb">!</div><strong>${escapeHtml(label)}</strong><p>${escapeHtml(status.error || description)}</p>`;
  } else {
    const progress = status.loadingPercent !== null && status.loadingPercent !== undefined
      ? `<progress class="loading-progress" max="100" value="${Math.max(0, Math.min(100, Number(status.loadingPercent) || 0))}"></progress>`
      : "";
    visual.innerHTML = `<div class="loader-ring"></div><p>${escapeHtml(description)}</p>${progress}`;
  }

  $("#dashboardWaBody").innerHTML = status.ready
    ? `<span class="dashboard-status-icon success">✓</span><div><strong>Bot conectado</strong><p class="muted">${escapeHtml(status.phone || "Sesión activa")} · Bienvenidas y renovaciones automáticas disponibles.</p></div>`
    : status.qrDataUrl
      ? `<span class="dashboard-status-icon warning">⌁</span><div><strong>Falta escanear el QR</strong><p class="muted">Ve a la sección WhatsApp para vincular tu celular.</p></div>`
      : `<span class="dashboard-status-icon neutral">••</span><div><strong>${escapeHtml(label)}</strong><p class="muted">${escapeHtml(status.error || description)}</p></div>`;
}

function formatRelative(value) {
  const seconds = Math.max(0, Math.round((Date.now() - new Date(value).getTime()) / 1000));
  if (seconds < 60) return "hace unos segundos";
  if (seconds < 3600) return `hace ${Math.floor(seconds / 60)} min`;
  if (seconds < 86400) return `hace ${Math.floor(seconds / 3600)} h`;
  return new Intl.DateTimeFormat("es-PE", { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
}

function formatDate(value) {
  if (!value) return "—";
  const [year, month, day] = value.split("-").map(Number);
  return new Intl.DateTimeFormat("es-PE", { day: "2-digit", month: "short", year: "numeric" })
    .format(new Date(year, month - 1, day));
}

function formatDateTime(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("es-PE", {
    timeZone: "America/Lima",
    dateStyle: "medium",
    timeStyle: "medium"
  }).format(date);
}

function whatsappPhoneLabel(entry) {
  const phone = String(entry?.whatsappPhone || entry?.whatsapp || "").trim();
  if (/^\d{10,15}$/.test(phone)) return `+${phone}`;
  return /^\+\d{10,15}$/.test(phone) ? phone : "";
}

function whatsappIdentityLabel(entry) {
  if (entry?.whatsappUsername) return entry.whatsappUsername;
  return whatsappPhoneLabel(entry) || entry?.whatsappChatId || "Identidad no disponible";
}

function whatsappIdentityDetail(entry) {
  const phone = whatsappPhoneLabel(entry);
  const username = String(entry?.whatsappUsername || "").trim();
  if (phone && username) return `${phone} · Elige qué copiar`;
  if (username) return "Haz clic para copiar el @usuario";
  if (phone) return "Buscar @usuario o copiar número";
  return "Haz clic para revisar la identidad";
}

function addMonths(value, months) {
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(year, month - 1 + Number(months), 1);
  const lastDay = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
  date.setDate(Math.min(day, lastDay));
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0")
  ].join("-");
}

function today() {
  const now = new Date();
  return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0")].join("-");
}

async function refreshAll() {
  try {
    const [dashboard] = await Promise.all([api("/api/dashboard"), loadSettings(), loadClients()]);
    renderDashboard(dashboard);
    renderWhatsApp(dashboard.whatsapp);
  } catch (error) {
    showToast(error.message, true);
  }
}

async function refreshWhatsAppStatus() {
  try {
    renderWhatsApp(await api("/api/whatsapp/status"));
  } catch {
    // api() ya actualiza la interfaz cuando la sesión termina.
  }
}

function renderDicloakBotStatus(status) {
  const [label, tone, description] = statusPresentation(status);
  const pill = $("#dicloakBotPill");
  if (!pill) return;
  pill.textContent = label;
  pill.className = `pill ${tone}`;
  $("#dicloakBotTitle").textContent = status.ready ? `Conectado${status.name ? ` como ${status.name}` : ""}` : label;
  $("#dicloakBotDescription").textContent = status.error || description;
  $("#dicloakBotUpdated").textContent = [status.updatedAt ? `Actualizado ${formatRelative(status.updatedAt)}` : "", status.waState ? `Estado: ${status.waState}` : ""].filter(Boolean).join(" · ");
  const visual = $("#dicloakBotVisual");
  if (status.ready) visual.innerHTML = `<div class="success-orb">✓</div><strong>Bot Dicloak en línea</strong><p>${escapeHtml(status.phone || "Sesión activa")}</p>`;
  else if (status.qrDataUrl) visual.innerHTML = `<img src="${escapeHtml(status.qrDataUrl)}" alt="Código QR del Bot Dicloak"><strong>Escanea este QR con el número del Bot Dicloak</strong>`;
  else if (["error", "auth_failure", "disconnected"].includes(status.state)) visual.innerHTML = `<div class="error-orb">!</div><strong>${escapeHtml(label)}</strong><p>${escapeHtml(status.error || description)}</p>`;
  else visual.innerHTML = `<div class="loader-ring"></div><p>${escapeHtml(description)}</p>`;
}

async function refreshDicloakBotStatus() {
  try { renderDicloakBotStatus(await api("/api/dicloak-bot/status")); } catch { /* Puede no estar disponible para otros roles. */ }
}

function renderDashboard(dashboard) {
  animateStatValue($("#statActive"), dashboard.stats.active);
  animateStatValue($("#statDue"), dashboard.stats.dueSoon);
  animateStatValue($("#statToday"), dashboard.stats.dueToday);
  animateStatValue($("#statExpired"), dashboard.stats.expired);
  const storageNotice = $("#storageNotice");
  if (storageNotice) {
    const protectedStorage = Boolean(
      dashboard.storage?.persistentDiskConfigured
    );
    storageNotice.className = `notice ${protectedStorage ? "success" : "error"}`;
    storageNotice.innerHTML = protectedStorage
      ? "<strong>Datos protegidos:</strong> la sesión de WhatsApp, los clientes y la copia automática se guardan en el disco persistente <code>/data</code>."
      : "<strong>Atención:</strong> DATA_DIR no apunta a <code>/data</code>. Corrígelo en Render antes de actualizar para no perder la sesión ni los clientes al reiniciar.";
  }
  renderLogs(dashboard.recentLogs, $("#recentLogs"), true);
}

function animateStatValue(element, value) {
  const target = Number(value) || 0;
  const start = Number(element.textContent) || 0;
  if (start === target || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    element.textContent = target;
    return;
  }
  const startedAt = performance.now();
  const duration = 520;
  const tick = (time) => {
    const progress = Math.min(1, (time - startedAt) / duration);
    const eased = 1 - Math.pow(1 - progress, 3);
    element.textContent = Math.round(start + (target - start) * eased);
    if (progress < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

async function loadClients() {
  state.clients = await api("/api/clients");
  state.loadedSections.add("clients");
  renderClients();
}

function clientStatusTone(status) {
  return status === "activo" ? "green" : status === "vencido" ? "red" : "amber";
}

function daysRemainingPresentation(client) {
  const days = Number(client.daysRemaining);
  if (!Number.isFinite(days)) {
    return { tone: "neutral", label: "Sin cálculo", detail: "Revisa la fecha" };
  }
  if (client.status === "vencido" || days < 0) {
    const overdue = Math.abs(days);
    return {
      tone: "red",
      label: "Vencido",
      detail: overdue === 1 ? "Hace 1 día" : `Hace ${overdue} días`
    };
  }
  if (days === 0) {
    return { tone: "yellow", label: "Vence hoy", detail: "Cobrar hoy" };
  }
  if (days === 1) {
    return { tone: "yellow", label: "1 día", detail: "Falta 1 día" };
  }
  if (days === 2) {
    return { tone: "yellow", label: "2 días", detail: "Faltan 2 días" };
  }
  if (days >= 3 && days <= 30) {
    return { tone: "green", label: `${days} días`, detail: `Faltan ${days} días` };
  }
  return { tone: "neutral", label: `${days} días`, detail: `Faltan ${days} días` };
}

async function copyTextToClipboard(value) {
  const text = String(value || "").trim();
  if (!text) throw new Error("No hay contenido para copiar.");
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const input = document.createElement("textarea");
  input.value = text;
  input.setAttribute("readonly", "");
  input.style.position = "fixed";
  input.style.opacity = "0";
  document.body.appendChild(input);
  input.select();
  const copied = document.execCommand("copy");
  input.remove();
  if (!copied) throw new Error("No se pudo copiar el contenido.");
}

async function copyPhoneToClipboard(phone) {
  const value = String(phone || "").trim();
  if (!value) throw new Error("No hay una identidad de WhatsApp para copiar.");
  await copyTextToClipboard(value);
}

function renderCopyWhatsappDialog(client, { loading = false, message = "", error = false } = {}) {
  if (!client) return;
  const phone = whatsappPhoneLabel(client);
  const username = String(client.whatsappUsername || "").trim();
  const phoneButton = $("#copyWhatsappPhoneButton");
  const usernameButton = $("#copyWhatsappUsernameButton");
  const refreshButton = $("#refreshWhatsappUsernameButton");
  const notice = $("#copyWhatsappIdentityNotice");

  $("#copyWhatsappClientLabel").textContent = [client.name, client.product]
    .filter(Boolean)
    .join(" · ");
  $("#copyWhatsappPhoneValue").textContent = phone || "No disponible";
  $("#copyWhatsappUsernameValue").textContent = username || (loading ? "Buscando…" : "No encontrado");
  phoneButton.dataset.copyValue = phone;
  usernameButton.dataset.copyValue = username;
  phoneButton.disabled = !phone;
  usernameButton.disabled = !username;
  refreshButton.disabled = loading;
  refreshButton.textContent = loading ? "Buscando @usuario…" : "Actualizar @usuario";

  notice.className = `notice${error ? " error" : username && !loading ? " success" : ""}`;
  notice.textContent = loading
    ? "🔎 Estoy consultando WhatsApp para encontrar y guardar el @usuario de este cliente…"
    : message || (username
      ? `✅ ${username} está guardado. Ahora puedes elegir qué dato copiar.`
      : "Aún no tenemos el @usuario. Puedes copiar el número o volver a buscarlo en WhatsApp.");
}

async function refreshCopyWhatsappIdentity(clientId, { automatic = false } = {}) {
  const client = state.clients.find((item) => item.id === clientId);
  if (!client) return;
  const token = ++state.copyWhatsappRefreshToken;
  renderCopyWhatsappDialog(client, { loading: true });
  try {
    const result = await api(`/api/clients/${encodeURIComponent(clientId)}/whatsapp-identity/refresh`, {
      method: "POST"
    });
    const updatedClient = result.client || client;
    state.clients = state.clients.map((item) => {
      const sameContact =
        item.id === clientId ||
        (updatedClient.whatsappPhone && item.whatsappPhone === updatedClient.whatsappPhone) ||
        (updatedClient.whatsappChatId && item.whatsappChatId === updatedClient.whatsappChatId);
      return sameContact
        ? {
            ...item,
            whatsappPhone: updatedClient.whatsappPhone || item.whatsappPhone,
            whatsappUsername: updatedClient.whatsappUsername || item.whatsappUsername,
            whatsappChatId: updatedClient.whatsappChatId || item.whatsappChatId,
            ...(item.id === clientId ? updatedClient : {})
          }
        : item;
    });
    renderClients();
    if (token !== state.copyWhatsappRefreshToken) return;
    if (state.copyWhatsappClientId === clientId && $("#copyWhatsappDialog").open) {
      renderCopyWhatsappDialog(updatedClient, { message: result.message || "" });
    }
    if (!automatic && result.foundUsername) {
      showToast(`${updatedClient.whatsappUsername} encontrado y guardado.`);
    }
  } catch (error) {
    if (token !== state.copyWhatsappRefreshToken) return;
    if (state.copyWhatsappClientId === clientId && $("#copyWhatsappDialog").open) {
      renderCopyWhatsappDialog(client, { message: error.message, error: true });
    }
    if (!automatic) showToast(error.message, true);
  }
}

function openCopyWhatsappDialog(client) {
  state.copyWhatsappClientId = client.id;
  renderCopyWhatsappDialog(client);
  $("#copyWhatsappDialog").showModal();
  if (!client.whatsappUsername) {
    void refreshCopyWhatsappIdentity(client.id, { automatic: true });
  }
}

function formatAuthenticatorCode(code) {
  const value = String(code || "");
  if (value.length === 6) return `${value.slice(0, 3)} ${value.slice(3)}`;
  if (value.length === 8) return `${value.slice(0, 4)} ${value.slice(4)}`;
  return value.replace(/(\d{3})(?=\d)/g, "$1 ");
}

function deriveAuthenticatorCommand(value) {
  const slug = String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "")
    .slice(0, 32);
  return `/${slug.length >= 2 ? slug : "2fa"}`;
}

function authenticatorInitials(account) {
  const source = String(account.service || account.name || "2FA").trim();
  return source
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part.charAt(0))
    .join("")
    .toUpperCase() || "2F";
}

function renderAuthenticator() {
  const search = $("#authenticatorSearch").value.trim().toLowerCase();
  const accounts = state.authenticatorAccounts.filter((account) =>
    `${account.name} ${account.service} ${account.email} ${account.command}`
      .toLowerCase()
      .includes(search)
  );
  const total = state.authenticatorAccounts.length;
  $("#authenticatorCount").textContent =
    `${total} cuenta${total === 1 ? "" : "s"}`;

  const grid = $("#authenticatorGrid");
  const empty = $("#authenticatorEmpty");
  empty.classList.toggle("hidden", total > 0);

  if (total > 0 && accounts.length === 0) {
    grid.innerHTML = `
      <article class="panel empty-state authenticator-no-results">
        <strong>No hay coincidencias.</strong>
        <span>Prueba con otro nombre, servicio o correo.</span>
      </article>`;
    return;
  }

  grid.innerHTML = accounts.map((account, index) => {
    const code = account.available
      ? formatAuthenticatorCode(account.code)
      : "No disponible";
    const remaining = Number(account.secondsRemaining) || 0;
    return `
      <article class="authenticator-card ${account.available ? "" : "has-error"}" style="--auth-index:${index}">
        <div class="authenticator-card-heading">
          <span class="authenticator-avatar">${escapeHtml(authenticatorInitials(account))}</span>
          <div>
            <span class="pill blue">${escapeHtml(account.service)}</span>
            <h3>${escapeHtml(account.name)}</h3>
            <p>${escapeHtml(account.email)}</p>
          </div>
          <button class="authenticator-menu-button" data-auth-action="edit" data-id="${escapeHtml(account.id)}" type="button" title="Editar cuenta" aria-label="Editar ${escapeHtml(account.name)}">•••</button>
        </div>
        <div class="authenticator-command-row">
          <span>COMANDO PRIVADO</span>
          <code>${escapeHtml(account.command)}</code>
          <button data-auth-action="copy-command" data-id="${escapeHtml(account.id)}" type="button" aria-label="Copiar comando ${escapeHtml(account.command)}">Copiar</button>
        </div>
        <div class="authenticator-code-panel">
          <div class="authenticator-code-label">
            <span>CÓDIGO ACTUAL</span>
            ${account.available
              ? `<span class="authenticator-live"><i></i> En vivo</span>`
              : `<span class="pill red">Revisar clave</span>`}
          </div>
          <div class="authenticator-code-row">
            <strong class="authenticator-code" data-auth-code="${escapeHtml(account.id)}">${escapeHtml(code)}</strong>
            <button class="authenticator-copy" data-auth-action="copy" data-id="${escapeHtml(account.id)}" type="button" ${account.available ? "" : "disabled"} aria-label="Copiar código">
              <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="11" height="11" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/></svg>
            </button>
          </div>
          ${account.available
            ? `<div class="authenticator-timer">
                <progress data-auth-progress="${escapeHtml(account.id)}" max="${escapeHtml(account.period)}" value="${escapeHtml(remaining)}"></progress>
                <span>Nuevo código en <strong data-auth-seconds="${escapeHtml(account.id)}">${escapeHtml(remaining)} s</strong></span>
              </div>`
            : `<p class="authenticator-error">${escapeHtml(account.error || "No se pudo generar el código.")}</p>`}
        </div>
        <div class="authenticator-card-footer">
          <span>${escapeHtml(account.algorithm)} · ${escapeHtml(account.digits)} dígitos · ${escapeHtml(account.period)} s</span>
          <div>
            <button data-auth-action="access" data-id="${escapeHtml(account.id)}" type="button">Accesos</button>
            <button data-auth-action="usage" data-id="${escapeHtml(account.id)}" type="button">Historial</button>
            <button data-auth-action="edit" data-id="${escapeHtml(account.id)}" type="button">Editar</button>
            <button class="danger" data-auth-action="delete" data-id="${escapeHtml(account.id)}" type="button">Eliminar</button>
          </div>
        </div>
      </article>`;
  }).join("");
}

function updateAuthenticatorCountdowns() {
  if (state.activeSection !== "authenticator") return;
  let expired = false;

  for (const account of state.authenticatorAccounts) {
    if (!account.available || !account.expiresAt) continue;
    const seconds = Math.max(
      0,
      Math.ceil((new Date(account.expiresAt).getTime() - Date.now()) / 1000)
    );
    const secondsElement = $(`[data-auth-seconds="${account.id}"]`);
    const progress = $(`[data-auth-progress="${account.id}"]`);
    if (secondsElement) secondsElement.textContent = `${seconds} s`;
    if (progress) progress.value = seconds;
    if (seconds === 0) expired = true;
  }

  if (expired && !state.authenticatorRefreshPending) {
    state.authenticatorRefreshPending = true;
    loadAuthenticator({ silent: true })
      .catch((error) => showToast(error.message, true))
      .finally(() => {
        state.authenticatorRefreshPending = false;
      });
  }
}

function startAuthenticatorTicker() {
  clearInterval(state.authenticatorTicker);
  state.authenticatorTicker = setInterval(updateAuthenticatorCountdowns, 1000);
}

async function loadAuthenticator({ silent = false } = {}) {
  const button = $("#refreshAuthenticatorButton");
  if (!silent) {
    button.disabled = true;
    button.textContent = "Actualizando…";
  }
  try {
    const payload = await api("/api/authenticator");
    state.authenticatorAccounts = payload.accounts || [];
    state.authenticatorSecurity = payload.security || null;
    const securityPill = $("#authenticatorSecurityPill");
    securityPill.textContent = payload.security?.dedicatedKeyConfigured
      ? "Clave dedicada activa"
      : "Cifrado con clave del panel";
    securityPill.className = "pill green";
    const keyNotice = $("#authenticatorKeyNotice");
    const dedicatedKey = Boolean(
      payload.security?.dedicatedKeyConfigured
    );
    keyNotice.classList.toggle("hidden", dedicatedKey);
    keyNotice.innerHTML = dedicatedKey
      ? ""
      : "<strong>Recomendación para Render:</strong> agrega una variable estable llamada <code>AUTHENTICATOR_ENCRYPTION_KEY</code> antes de guardar cuentas. Si no la agregas, el cifrado utiliza tu <code>COOKIE_SECRET</code> actual; no debes cambiarlo después.";
    renderAuthenticator();
    startAuthenticatorTicker();
  } finally {
    if (!silent) {
      button.disabled = false;
      button.textContent = "Actualizar códigos";
    }
  }
}

function openAuthenticatorDialog(account = null) {
  const secretInput = $("#authenticatorSecret");
  $("#authenticatorDialogTitle").textContent = account
    ? "Editar cuenta 2FA"
    : "Nueva cuenta 2FA";
  $("#authenticatorId").value = account?.id || "";
  $("#authenticatorName").value = account?.name || "";
  $("#authenticatorService").value = account?.service || "";
  $("#authenticatorEmail").value = account?.email || "";
  const commandInput = $("#authenticatorCommand");
  commandInput.value =
    account?.command ||
    deriveAuthenticatorCommand(account?.name || "");
  commandInput.dataset.manual = account ? "true" : "false";
  secretInput.value = "";
  secretInput.type = "password";
  secretInput.required = !account;
  secretInput.placeholder = account
    ? "Déjala vacía para conservar la clave actual"
    : "Pega la clave Base32 o el enlace otpauth://";
  $("#authenticatorSecretHelp").textContent = account
    ? "Déjala vacía para conservar la clave actual. Pega una nueva solo si deseas reemplazarla."
    : "Usa la clave de configuración que entrega el servicio, no el código temporal de 6 dígitos.";
  $("#toggleAuthenticatorSecret").textContent = "Mostrar";
  $("#toggleAuthenticatorSecret").setAttribute(
    "aria-label",
    "Mostrar clave secreta"
  );
  $("#authenticatorDialog").showModal();
}

async function saveAuthenticator(event) {
  event.preventDefault();
  const id = $("#authenticatorId").value;
  const button = $("#saveAuthenticatorButton");
  const payload = {
    name: $("#authenticatorName").value,
    service: $("#authenticatorService").value,
    email: $("#authenticatorEmail").value,
    command: $("#authenticatorCommand").value
  };
  const secret = $("#authenticatorSecret").value.trim();
  if (secret) payload.secret = secret;

  button.disabled = true;
  button.textContent = "Guardando…";
  try {
    await api(id ? `/api/authenticator/${id}` : "/api/authenticator", {
      method: id ? "PUT" : "POST",
      body: payload
    });
    $("#authenticatorDialog").close();
    await loadAuthenticator({ silent: true });
    showToast(id ? "Cuenta 2FA actualizada." : "Cuenta 2FA protegida y agregada.");
  } catch (error) {
    showToast(error.message, true);
  } finally {
    button.disabled = false;
    button.textContent = "Guardar cuenta";
  }
}

// ─── Respuestas rápidas ────────────────────────────────────────────────
function normalizeQuickReplyCommandInput(value) {
  const raw = String(value || "").trim().toLowerCase();
  const body = raw.startsWith("/") ? raw.slice(1) : raw;
  const clean = body
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9_-]/g, "");
  return clean ? `/${clean.slice(0, 32)}` : "";
}

function formatFileSize(bytes) {
  const size = Number(bytes) || 0;
  if (size < 1024 * 1024) return `${Math.max(1, Math.round(size / 1024))} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function renderQuickReplies() {
  const search = $("#quickReplySearch").value.trim().toLowerCase();
  const items = state.quickReplies.filter((item) =>
    `${item.name} ${item.command} ${(item.texts || []).join(" ")}`
      .toLowerCase()
      .includes(search)
  );
  const total = state.quickReplies.length;
  $("#quickReplyCount").textContent = `${total} respuesta${total === 1 ? "" : "s"}`;
  $("#quickReplyEmpty").classList.toggle("hidden", total > 0);

  const grid = $("#quickReplyGrid");
  if (total > 0 && items.length === 0) {
    grid.innerHTML = `
      <article class="panel empty-state">
        <strong>No hay coincidencias.</strong>
        <span>Prueba con otro nombre, comando o fragmento de texto.</span>
      </article>`;
    return;
  }

  grid.innerHTML = items
    .map((item) => {
      const images = item.images || [];
      const texts = item.texts || [];
      return `
        <article class="quick-reply-card ${item.enabled ? "" : "is-disabled"}">
          <div class="quick-reply-card-top">
            <div>
              <span class="pill ${item.enabled ? "green" : "neutral"}">${item.enabled ? "Activo" : "Inactivo"}</span>
              <h3>${escapeHtml(item.name)}</h3>
            </div>
            <div class="quick-reply-command">
              <code>${escapeHtml(item.command)}</code>
              <button data-quick-reply-action="copy" data-id="${escapeHtml(item.id)}" type="button" aria-label="Copiar ${escapeHtml(item.command)}">Copiar</button>
            </div>
          </div>
          <div class="quick-reply-card-media ${images.length ? "" : "is-empty"}">
            ${images.length
              ? images.slice(0, 3).map((image, index) => `
                  <figure>
                    <img src="${escapeHtml(image.url)}" alt="Vista previa ${index + 1} de ${escapeHtml(item.name)}" loading="lazy">
                    <figcaption>${index + 1}</figcaption>
                  </figure>`).join("")
              : `<span>Sin imágenes</span>`}
            ${images.length > 3 ? `<strong>+${images.length - 3}</strong>` : ""}
          </div>
          <div class="quick-reply-card-sequence">
            <span>${images.length} ${images.length === 1 ? "imagen" : "imágenes"}</span>
            <i aria-hidden="true">+</i>
            <span>primer texto</span>
            ${texts.length > 1 ? `<i aria-hidden="true">→</i><span>${texts.length - 1} separado${texts.length - 1 === 1 ? "" : "s"}</span>` : ""}
          </div>
          <div class="quick-reply-card-copy">
            ${texts.slice(0, 2).map((text, index) => `<p><b>${index === 0 ? "↳" : index + 1}</b><span>${escapeHtml(text)}</span></p>`).join("")}
            ${texts.length > 2 ? `<small>+ ${texts.length - 2} mensaje${texts.length - 2 === 1 ? "" : "s"} más</small>` : ""}
          </div>
          <div class="quick-reply-card-footer">
            <span>Primer texto unido a la última imagen</span>
            <div>
              <button data-quick-reply-action="edit" data-id="${escapeHtml(item.id)}" type="button">Editar</button>
              <button class="danger" data-quick-reply-action="delete" data-id="${escapeHtml(item.id)}" type="button">Eliminar</button>
            </div>
          </div>
        </article>`;
    })
    .join("");
}

async function loadQuickReplies() {
  const payload = await api("/api/quick-replies");
  state.quickReplies = payload.items || [];
  state.loadedSections.add("quick-replies");
  renderQuickReplies();
}

function clearQuickReplyPendingFiles() {
  for (const entry of state.quickReplyPendingFiles) {
    if (entry.url) URL.revokeObjectURL(entry.url);
  }
  state.quickReplyPendingFiles = [];
}

function quickReplyTextValues() {
  return $$("textarea[data-quick-reply-text]", $("#quickReplyTexts")).map(
    (textarea) => textarea.value
  );
}

function renderQuickReplyTextRows(texts = [""]) {
  const values = texts.length ? texts : [""];
  $("#quickReplyTexts").innerHTML = values
    .map(
      (text, index) => `
        <div class="quick-reply-text-row">
          <div class="quick-reply-text-number">${index + 1}</div>
          <label>
            ${index === 0 ? "Mensaje 1 · pie de la imagen" : `Mensaje ${index + 1} · separado`}
            <textarea data-quick-reply-text rows="4" maxlength="4096" placeholder="${index === 0 ? "Este texto aparecerá dentro de la última imagen…" : "Este texto se enviará como un mensaje separado…"}" required>${escapeHtml(text)}</textarea>
            <small>${index === 0 ? "WhatsApp lo mostrará en la misma burbuja que la última imagen." : "Se enviará después de la imagen y de los textos anteriores."}</small>
          </label>
          <div class="quick-reply-text-actions">
            <button data-quick-text-action="up" data-index="${index}" type="button" aria-label="Subir mensaje ${index + 1}" ${index === 0 ? "disabled" : ""}>↑</button>
            <button data-quick-text-action="down" data-index="${index}" type="button" aria-label="Bajar mensaje ${index + 1}" ${index === values.length - 1 ? "disabled" : ""}>↓</button>
            <button class="danger" data-quick-text-action="remove" data-index="${index}" type="button" aria-label="Eliminar mensaje ${index + 1}" ${values.length === 1 ? "disabled" : ""}>×</button>
          </div>
        </div>`
    )
    .join("");
}

function currentQuickReply() {
  const id = $("#quickReplyId").value;
  return state.quickReplies.find((item) => item.id === id) || null;
}

function renderQuickReplyImages() {
  const existing = currentQuickReply()?.images || [];
  $("#quickReplyExistingImages").innerHTML = existing
    .map(
      (image, index) => `
        <figure class="quick-reply-image-item">
          <img src="${escapeHtml(image.url)}" alt="Imagen guardada ${index + 1}" loading="lazy">
          <figcaption><strong>${index + 1}. ${escapeHtml(image.originalName)}</strong><span>${escapeHtml(formatFileSize(image.size))}</span></figcaption>
          <button data-existing-image-delete="${escapeHtml(image.id)}" type="button" aria-label="Eliminar ${escapeHtml(image.originalName)}">×</button>
        </figure>`
    )
    .join("");
  $("#quickReplyPendingImages").innerHTML = state.quickReplyPendingFiles
    .map(
      (entry, index) => `
        <figure class="quick-reply-pending-item">
          <img src="${escapeHtml(entry.url)}" alt="Nueva imagen ${index + 1}">
          <figcaption><strong>${escapeHtml(entry.file.name)}</strong><span>Nueva · ${escapeHtml(formatFileSize(entry.file.size))}</span></figcaption>
          <button data-pending-image-delete="${index}" type="button" aria-label="Quitar ${escapeHtml(entry.file.name)}">×</button>
        </figure>`
    )
    .join("");
  const total = existing.length + state.quickReplyPendingFiles.length;
  $("#quickReplyImageCounter").textContent = `${total} / 6`;
  $("#quickReplyImages").disabled = total >= 6;
}

function openQuickReplyDialog(item = null) {
  clearQuickReplyPendingFiles();
  $("#quickReplyDialogTitle").textContent = item ? "Editar respuesta" : "Nueva respuesta";
  $("#quickReplyId").value = item?.id || "";
  $("#quickReplyName").value = item?.name || "";
  const commandInput = $("#quickReplyCommand");
  commandInput.value = item?.command || "";
  commandInput.dataset.manual = item ? "true" : "false";
  $("#quickReplyEnabled").checked = item ? item.enabled !== false : true;
  $("#quickReplyImages").value = "";
  renderQuickReplyTextRows(item?.texts || [""]);
  renderQuickReplyImages();
  $("#quickReplyDialog").showModal();
}

function closeQuickReplyDialog() {
  clearQuickReplyPendingFiles();
  $("#quickReplyDialog").close();
}

function addQuickReplyFiles(fileList) {
  const existingCount = currentQuickReply()?.images?.length || 0;
  const remaining = 6 - existingCount - state.quickReplyPendingFiles.length;
  const files = [...(fileList || [])];
  if (!files.length || remaining <= 0) return;
  const accepted = [];
  for (const file of files.slice(0, remaining)) {
    if (!new Set(["image/png", "image/jpeg", "image/webp"]).has(file.type)) {
      showToast(`${file.name} no es PNG, JPG ni WEBP.`, true);
      continue;
    }
    if (file.size > 8 * 1024 * 1024) {
      showToast(`${file.name} supera los 8 MB.`, true);
      continue;
    }
    accepted.push({ file, url: URL.createObjectURL(file) });
  }
  state.quickReplyPendingFiles.push(...accepted);
  $("#quickReplyImages").value = "";
  renderQuickReplyImages();
  if (files.length > remaining) {
    showToast("Solo se agregaron las imágenes que caben dentro del límite de 6.", true);
  }
}

async function uploadQuickReplyImage(replyId, file) {
  return api(`/api/quick-replies/${encodeURIComponent(replyId)}/images`, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "X-File-Name": encodeURIComponent(file.name)
    },
    body: file
  });
}

async function saveQuickReply(event) {
  event.preventDefault();
  const existingId = $("#quickReplyId").value;
  const existing = currentQuickReply();
  const texts = quickReplyTextValues().map((text) => text.trim()).filter(Boolean);
  const command = normalizeQuickReplyCommandInput($("#quickReplyCommand").value);
  const finalImageCount = (existing?.images?.length || 0) + state.quickReplyPendingFiles.length;
  if (!command || !/^\/[a-z0-9][a-z0-9_-]{1,31}$/.test(command)) {
    showToast("Ingresa un comando válido, por ejemplo /diferencia.", true);
    return;
  }
  if (!finalImageCount) {
    showToast("Agrega al menos una imagen o captura.", true);
    return;
  }
  if (!texts.length) {
    showToast("Agrega al menos un mensaje de texto.", true);
    return;
  }

  const button = $("#saveQuickReplyButton");
  const desiredEnabled = $("#quickReplyEnabled").checked;
  const payload = {
    name: $("#quickReplyName").value,
    command,
    texts,
    enabled: existing?.images?.length ? desiredEnabled : false
  };
  button.disabled = true;
  button.textContent = "Guardando…";
  let replyId = existingId;
  let uploadedCount = 0;
  const pendingEntries = [...state.quickReplyPendingFiles];
  try {
    const saved = await api(
      existingId ? `/api/quick-replies/${encodeURIComponent(existingId)}` : "/api/quick-replies",
      { method: existingId ? "PUT" : "POST", body: payload }
    );
    replyId = saved.id;
    for (let index = 0; index < pendingEntries.length; index += 1) {
      button.textContent = `Subiendo imagen ${index + 1} de ${pendingEntries.length}…`;
      await uploadQuickReplyImage(replyId, pendingEntries[index].file);
      uploadedCount += 1;
    }
    if (desiredEnabled && !payload.enabled) {
      button.textContent = "Activando…";
      await api(`/api/quick-replies/${encodeURIComponent(replyId)}`, {
        method: "PUT",
        body: { ...payload, enabled: true }
      });
    }
    closeQuickReplyDialog();
    await loadQuickReplies();
    showToast(existingId ? "Respuesta rápida actualizada." : "Respuesta rápida creada y activada.");
  } catch (error) {
    if (uploadedCount) {
      const uploaded = state.quickReplyPendingFiles.splice(0, uploadedCount);
      uploaded.forEach((entry) => entry.url && URL.revokeObjectURL(entry.url));
    }
    await loadQuickReplies().catch(() => undefined);
    if (replyId) {
      $("#quickReplyId").value = replyId;
      $("#quickReplyDialogTitle").textContent = "Editar respuesta";
      $("#quickReplyEnabled").checked = false;
      renderQuickReplyImages();
    }
    showToast(
      replyId && !existingId
        ? `${error.message} La respuesta quedó guardada como inactiva para que puedas completarla.`
        : error.message,
      true
    );
  } finally {
    button.disabled = false;
    button.textContent = "Guardar respuesta";
  }
}

// ─── Catálogo y comandos ───────────────────────────────────────────────
function normalizeCommandInput(value) {
  const raw = String(value || "").trim().toLowerCase();
  const body = raw.startsWith("/") ? raw.slice(1) : raw;
  const clean = body
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, "");
  return clean ? `/${clean.slice(0, 32)}` : "";
}

function renderCatalog() {
  const search = $("#catalogSearch").value.trim().toLowerCase();
  const items = state.catalog.filter((item) =>
    `${item.name} ${item.command} ${item.price} ${item.period}`
      .toLowerCase()
      .includes(search)
  );
  const total = state.catalog.length;
  $("#catalogCount").textContent = `${total} producto${total === 1 ? "" : "s"}`;
  $("#catalogEmpty").classList.toggle("hidden", total > 0);

  const grid = $("#catalogGrid");
  if (total > 0 && items.length === 0) {
    grid.innerHTML = `
      <article class="panel empty-state">
        <strong>No hay coincidencias.</strong>
        <span>Prueba con otro nombre o comando.</span>
      </article>`;
    return;
  }

  grid.innerHTML = items
    .map(
      (item) => `
      <article class="catalog-card ${item.commandEnabled === false ? "is-disabled" : ""}">
        <div class="catalog-card-heading">
          <div>
            <span class="pill ${item.itemType === "plan" ? "violet" : "blue"}">${item.itemType === "plan" ? "Plan" : "Producto"}</span>
            <h3>${escapeHtml(item.name)}</h3>
            <p>${escapeHtml(item.period || "Sin vigencia definida")}</p>
          </div>
          <strong class="catalog-price">${escapeHtml(item.price || "—")}</strong>
        </div>
        <div class="authenticator-command-row">
          <span>COMANDO</span>
          <code>${escapeHtml(item.command)}</code>
          <button data-catalog-action="copy" data-id="${escapeHtml(item.id)}" type="button">Copiar</button>
        </div>
        ${item.details ? `<p class="catalog-details">${escapeHtml(item.details)}</p>` : ""}
        ${Array.isArray(item.includes) && item.includes.length
          ? `<ul class="catalog-includes">${item.includes.map((entry) => `<li>${escapeHtml(entry)}</li>`).join("")}</ul>`
          : ""}
        <div class="authenticator-card-footer">
          <span>${item.commandEnabled === false ? "Comando desactivado" : "Comando activo"}</span>
          <div>
            <button data-catalog-action="edit" data-id="${escapeHtml(item.id)}" type="button">Editar</button>
            <button class="danger" data-catalog-action="delete" data-id="${escapeHtml(item.id)}" type="button">Eliminar</button>
          </div>
        </div>
      </article>`
    )
    .join("");
}

async function loadCatalog() {
  const payload = await api("/api/catalog");
  state.catalog = payload.items || [];
  state.loadedSections.add("catalog");
  renderCatalog();
}

function openCatalogDialog(item = null) {
  $("#catalogDialogTitle").textContent = item ? "Editar producto" : "Nuevo producto";
  $("#catalogItemId").value = item?.id || "";
  $("#catalogName").value = item?.name || "";
  $("#catalogType").value = item?.itemType === "plan" ? "plan" : "product";
  $("#catalogPrice").value = item?.price || "";
  $("#catalogPeriod").value = item?.period || "1 mes";
  const commandInput = $("#catalogCommand");
  commandInput.value = item?.command || "";
  commandInput.dataset.manual = item ? "true" : "false";
  $("#catalogAliases").value = Array.isArray(item?.aliases) ? item.aliases.join(", ") : "";
  $("#catalogDetails").value = item?.details || "";
  $("#catalogIncludes").value = Array.isArray(item?.includes) ? item.includes.join(", ") : "";
  $("#catalogEnabled").checked = item ? item.commandEnabled !== false : true;
  $("#catalogDialog").showModal();
}

async function saveCatalogItem(event) {
  event.preventDefault();
  const id = $("#catalogItemId").value;
  const button = $("#saveCatalogButton");
  const splitList = (value) =>
    String(value || "")
      .split(/[,\n]/)
      .map((entry) => entry.trim())
      .filter(Boolean);
  const payload = {
    name: $("#catalogName").value,
    itemType: $("#catalogType").value,
    price: $("#catalogPrice").value,
    period: $("#catalogPeriod").value,
    command: normalizeCommandInput($("#catalogCommand").value),
    aliases: splitList($("#catalogAliases").value),
    details: $("#catalogDetails").value,
    includes: splitList($("#catalogIncludes").value),
    commandEnabled: $("#catalogEnabled").checked
  };
  if (!payload.command) {
    showToast("Ingresa un comando válido, por ejemplo /claudepro.", true);
    return;
  }
  button.disabled = true;
  button.textContent = "Guardando…";
  try {
    await api(id ? `/api/catalog/${id}` : "/api/catalog", {
      method: id ? "PUT" : "POST",
      body: payload
    });
    $("#catalogDialog").close();
    await loadCatalog();
    await loadSettings().catch(() => undefined);
    showToast(id ? "Producto actualizado." : "Producto agregado al catálogo.");
  } catch (error) {
    showToast(error.message, true);
  } finally {
    button.disabled = false;
    button.textContent = "Guardar producto";
  }
}

// ─── Accesos 2FA de clientes ───────────────────────────────────────────
function renderAccessList() {
  const list = $("#accessList");
  if (!state.accessEntries.length) {
    list.innerHTML = `<p class="muted access-empty">Todavía no hay clientes autorizados en esta cuenta.</p>`;
    return;
  }
  list.innerHTML = state.accessEntries
    .map(
      (entry) => `
      <div class="access-row ${entry.active ? "" : "is-off"}">
        <div>
          <strong>${escapeHtml(entry.name || "Cliente")}</strong>
          <span class="muted">${escapeHtml(whatsappIdentityLabel(entry))}</span>
          <span class="muted">${entry.dailyLimit ? `${escapeHtml(entry.dailyLimit)} códigos/día` : "Sin límite diario"}${entry.expiresAt ? ` · vence ${escapeHtml(entry.expiresAt)}` : ""}</span>
          <span class="muted">${deviceLimitLabel(entry)} en total entre todas las cuentas</span>
          <span class="muted">Vencimiento del observador: ${escapeHtml(entry.observerMembership?.expiryDate || "requiere vincular un registro")} · ${escapeHtml(entry.observerMembership?.source || "")}</span>
          <span class="muted">${escapeHtml(entry.totalSent || 0)} enviados en total${entry.lastSentAt ? ` · último ${escapeHtml(formatDateTime(entry.lastSentAt))}` : ""}</span>
          ${entry.urgentAllowance ? `<span class="muted">⚡ ${escapeHtml(entry.urgentAllowance)} código urgente pendiente</span>` : ""}
        </div>
        <div class="access-row-actions">
          <span class="pill ${entry.active ? "green" : "red"}">${entry.active ? "Activo" : "Inactivo"}</span>
          <button data-access-action="edit" data-id="${escapeHtml(entry.id)}" type="button">Editar</button>
          <button class="danger" data-access-action="delete" data-id="${escapeHtml(entry.id)}" type="button">Quitar</button>
        </div>
      </div>`
    )
    .join("");
}

function deviceLimitLabel(record) {
  const count = Number(record.maxSessions) || 1;
  return count + (count === 1 ? " dispositivo" : " dispositivos");
}

function setDeviceLimit(prefix, limit = 1) {
  const field = $("#" + prefix + "MaxSessions");
  field.value = limit || 1;
  field.dataset.edited = "0";
  field.dataset.revision = String(Number(field.dataset.revision || 0) + 1);
}

function deviceLimitInput(prefix) {
  const field = $("#" + prefix + "MaxSessions");
  // Do not overwrite a shared allowance on a sale, renewal or stale form.
  return field.dataset.edited === "1" ? {maxSessions: Number(field.value)} : {};
}

function bindDeviceLimit(prefix) {
  const field = $("#" + prefix + "MaxSessions");
  const whatsapp = $("#" + prefix + "Whatsapp");
  let timer;
  field.addEventListener("input", () => { field.dataset.edited = "1"; });
  whatsapp.addEventListener("input", () => {
    clearTimeout(timer);
    if (field.dataset.edited === "1") return;
    setDeviceLimit(prefix);
    const revision = field.dataset.revision;
    const identity = whatsapp.value.trim();
    if (!identity) return;
    timer = setTimeout(async () => {
      if (revision !== field.dataset.revision || field.dataset.edited === "1") return;
      try {
        const result = await api("/api/clients/device-limit", {method:"POST", body:{whatsapp:identity}});
        if (revision === field.dataset.revision && field.dataset.edited !== "1") field.value = result.maxSessions;
      } catch (error) {
        if (revision === field.dataset.revision) showToast(error.message, true);
      }
    }, 300);
  });
}

function resetAccessForm() {
  $("#accessId").value = "";
  $("#accessName").value = "";
  $("#accessWhatsapp").value = "";
  $("#accessExpiresAt").value = "";
  $("#accessDailyLimit").value = "";
  setDeviceLimit("access");
  $("#accessClientId").innerHTML = '<option value="">Detectar coincidencia única</option>' + state.clients.filter(c=>!c.archived).map(c=>`<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)} · ${escapeHtml(whatsappIdentityLabel(c))} · ${escapeHtml(c.product)} · ${escapeHtml(c.expiryDate)}</option>`).join("");
  $("#accessNotes").value = "";
  $("#accessActive").checked = true;
  $("#saveAccessButton").textContent = "Autorizar cliente";
  $("#accessCancelEditButton").classList.add("hidden");
}

async function loadAccess(accountId) {
  const payload = await api(`/api/authenticator/access?accountId=${encodeURIComponent(accountId)}`);
  state.accessEntries = payload.access || [];
  renderAccessList();
}

async function openAccessDialog(account) {
  state.accessAccountId = account.id;
  $("#accessAccountId").value = account.id;
  $("#accessDialogTitle").textContent = `Accesos · ${account.name}`;
  $("#accessCommandHint").textContent = account.command;
  resetAccessForm();
  state.accessEntries = [];
  renderAccessList();
  $("#accessDialog").showModal();
  try {
    await loadAccess(account.id);
  } catch (error) {
    showToast(error.message, true);
  }
}

async function saveAccess(event) {
  event.preventDefault();
  const accountId = $("#accessAccountId").value;
  const id = $("#accessId").value;
  const button = $("#saveAccessButton");
  const payload = {
    name: $("#accessName").value,
    whatsapp: $("#accessWhatsapp").value,
    expiresAt: $("#accessExpiresAt").value || null,
    dailyLimit: Number($("#accessDailyLimit").value) || 0,
    ...deviceLimitInput("access"),
    clientId: $("#accessClientId").value,
    active: $("#accessActive").checked,
    notes: $("#accessNotes").value
  };
  button.disabled = true;
  button.textContent = "Guardando…";
  try {
    await api(
      id ? `/api/authenticator/access/${id}` : `/api/authenticator/${accountId}/access`,
      { method: id ? "PUT" : "POST", body: payload }
    );
    resetAccessForm();
    await Promise.all([loadAccess(accountId), loadClients()]);
    showToast(id ? "Acceso actualizado." : "Cliente autorizado para pedir el código 2FA.");
  } catch (error) {
    showToast(error.message, true);
  } finally {
    button.disabled = false;
    button.textContent = $("#accessId").value ? "Guardar cambios" : "Autorizar cliente";
  }
}

function renderAuthenticatorUsage() {
  const report = state.authenticatorUsage || { summary: [], events: [] };
  const summary = report.summary || [];
  const events = report.events || [];
  $("#usageClientCount").textContent =
    `${summary.length} cliente${summary.length === 1 ? "" : "s"}`;
  $("#usageEventCount").textContent =
    `${events.length} envío${events.length === 1 ? "" : "s"}`;

  $("#authenticatorUsageSummary").innerHTML = summary.length
    ? summary.map((client) => `
        <article class="usage-summary-card">
          <div class="usage-summary-heading">
            <div>
              <strong>${escapeHtml(client.name || "Cliente")}</strong>
              <span>${escapeHtml(whatsappIdentityLabel(client))}</span>
            </div>
            <span class="usage-total"><b>${escapeHtml(client.totalSent || 0)}</b> códigos</span>
          </div>
          <div class="usage-metrics">
            <span><small>Hoy</small><strong>${escapeHtml(client.usedToday || 0)}</strong></span>
            <span><small>Último envío</small><strong>${escapeHtml(formatDateTime(client.lastSentAt))}</strong></span>
          </div>
          <div class="usage-authorizations">
            ${(client.authorizations || []).map((authorization) => `
              <div>
                <code>${escapeHtml(authorization.command || "Cuenta eliminada")}</code>
                <span>${escapeHtml(authorization.service || authorization.accountName || "Cuenta 2FA")}</span>
                <span class="pill ${authorization.urgentAllowance ? "violet" : authorization.active ? "green" : "red"}">${authorization.urgentAllowance ? "Urgente pendiente" : authorization.active ? "Autorizado" : "Inactivo"}</span>
              </div>`).join("")}
          </div>
        </article>`).join("")
    : `<p class="muted usage-empty">Todavía no hay clientes autorizados ni envíos registrados.</p>`;

  $("#authenticatorUsageHistory").innerHTML = events.length
    ? events.map((entry) => `
        <div class="usage-history-row">
          <span class="usage-history-dot" aria-hidden="true"></span>
          <div>
            <strong>${escapeHtml(entry.clientName || "Cliente")}</strong>
            <span>${escapeHtml(whatsappIdentityLabel(entry))} · <code>${escapeHtml(entry.command || "Cuenta eliminada")}</code> · ${escapeHtml(entry.service || entry.accountName || "Cuenta 2FA")}${entry.urgent ? " · ⚡ Urgencia" : ""}</span>
          </div>
          <time datetime="${escapeHtml(entry.sentAt)}">${escapeHtml(formatDateTime(entry.sentAt))}</time>
        </div>`).join("")
    : `<p class="muted usage-empty">Aún no se ha entregado ningún código a clientes autorizados.</p>`;
}

async function openAuthenticatorUsageDialog(account = null) {
  state.authenticatorUsageAccountId = account?.id || null;
  $("#authenticatorUsageTitle").textContent = account
    ? `Uso · ${account.name}`
    : "Uso de códigos por cliente";
  state.authenticatorUsage = { summary: [], events: [] };
  renderAuthenticatorUsage();
  $("#authenticatorUsageDialog").showModal();
  try {
    const query = account?.id
      ? `?accountId=${encodeURIComponent(account.id)}`
      : "";
    state.authenticatorUsage = await api(`/api/authenticator/usage${query}`);
    renderAuthenticatorUsage();
  } catch (error) {
    showToast(error.message, true);
  }
}

function renderLookupResults(clients, identity = "") {
  state.lookupClients = clients;
  const target = $("#lookupResults");
  if (!clients.length) {
    target.innerHTML = `
      <article class="panel empty-state compact">
        <strong>No encontramos servicios para ${escapeHtml(identity || "ese contacto")}.</strong>
        <span>Revisa el número o @usuario, o registra al cliente desde Clientes y cobros.</span>
      </article>`;
    return;
  }

  target.innerHTML = `
    <div class="lookup-summary">
      <strong>${clients.length} servicio${clients.length === 1 ? "" : "s"} encontrado${clients.length === 1 ? "" : "s"}</strong>
      <span>${escapeHtml(clients[0].name)} · ${escapeHtml(clients[0].whatsapp)}</span>
    </div>
    <div class="lookup-grid">
      ${clients.map((client) => `
        <article class="panel lookup-card">
          <div class="panel-heading">
            <div>
              <p class="eyebrow">SERVICIO</p>
              <h3>${escapeHtml(client.product)}</h3>
            </div>
            <span class="pill ${clientStatusTone(client.status)}">${escapeHtml(client.status)}</span>
          </div>
          <dl class="client-details">
            <div><dt>Vencimiento</dt><dd>${escapeHtml(formatDate(client.expiryDate))}</dd></div>
            <div><dt>Días restantes</dt><dd>${escapeHtml(daysRemainingPresentation(client).detail)}</dd></div>
            <div><dt>Activación</dt><dd>${escapeHtml(formatDate(client.startDate))}</dd></div>
            <div><dt>Precio</dt><dd>${escapeHtml(client.price || "Sin registrar")}</dd></div>
            <div><dt>Cuenta</dt><dd>${escapeHtml(client.accountReference || "Sin registrar")}</dd></div>
          </dl>
          <button class="button secondary wide" data-lookup-edit="${client.id}" type="button">Abrir ficha del cliente</button>
        </article>`).join("")}
    </div>`;
}

async function lookupClient(event) {
  event.preventDefault();
  const identity = $("#lookupPhone").value.trim();
  const button = $("#lookupButton");
  button.disabled = true;
  button.textContent = "Buscando…";
  try {
    const result = await api(`/api/clients/lookup?identity=${encodeURIComponent(identity)}`);
    renderLookupResults(result.clients, result.identity || identity);
  } catch (error) {
    renderLookupResults([], identity);
    showToast(error.message, true);
  } finally {
    button.disabled = false;
    button.textContent = "Buscar cliente";
  }
}

function renderClients() {
  const query = $("#clientSearch").value.trim().toLowerCase();
  const status = $("#clientStatusFilter").value;
  const clients = state.clients.filter((client) => {
    const haystack = `${client.whatsapp} ${client.whatsappPhone || ""} ${client.whatsappUsername || ""} ${client.product} ${client.accountReference || ""}`.toLowerCase();
    return (!query || haystack.includes(query)) && (!status || client.status === status);
  });
  const table = $("#clientsTable");
  table.innerHTML = clients.map((client, index) => {
    const remaining = daysRemainingPresentation(client);
    return `
    <tr class="client-row tone-${remaining.tone}" style="--row-index:${index}">
      <td>
        <button class="phone-copy" data-action="copy-phone" data-id="${client.id}" type="button" title="Copiar identidad de WhatsApp al portapapeles">
          ${escapeHtml(whatsappIdentityLabel(client))}
          <span>${escapeHtml(whatsappIdentityDetail(client))}</span>
        </button>
      </td>
      <td><strong>${escapeHtml(client.product)}</strong><span>${escapeHtml(client.price || "Sin precio")}${client.durationDays ? ` · ${escapeHtml(client.durationDays)} días` : ""}</span></td>
      <td><strong>${escapeHtml(client.accountReference || "Sin registrar")}</strong><span>${deviceLimitLabel(client)} por WhatsApp</span></td>
      <td><strong>${escapeHtml(formatDate(client.expiryDate))}</strong><span>Desde ${escapeHtml(formatDate(client.startDate))}</span></td>
      <td><span class="days-badge ${remaining.tone}">${escapeHtml(remaining.label)}</span><span>${escapeHtml(remaining.detail)}</span></td>
      <td><div class="automation-flags"><span class="mini-flag on">Aviso 2d</span><span class="mini-flag on">Cobro</span></div></td>
      <td><span class="pill ${clientStatusTone(client.status)}">${escapeHtml(client.status)}</span></td>
      <td><div class="row-actions">
        <button class="action-remind" data-action="remind" data-id="${client.id}" type="button" title="Enviar recordatorio manual">Recordar</button>
        <button class="action-charge" data-action="charge" data-id="${client.id}" type="button" title="Enviar cobranza ahora">Cobrar</button>
        <button class="action-renew" data-action="renew" data-id="${client.id}" type="button" title="Registrar renovación">Renovar</button>
        <button class="action-edit" data-action="edit" data-id="${client.id}" type="button" title="Editar este registro">Editar</button>
        <button class="danger" data-action="delete-record" data-id="${client.id}" type="button" title="Eliminar únicamente esta compra">Eliminar registro</button>
        <button class="danger" data-action="delete-client" data-id="${client.id}" type="button" title="Eliminar todas las compras de este número">Eliminar cliente</button>
      </div></td>
    </tr>`;
  }).join("");
  $("#clientsEmpty").classList.toggle("hidden", clients.length > 0);
  $(".table-wrap").classList.toggle("hidden", clients.length === 0);
}

function normalizeClientBroadcastValue(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ");
}

function activeClientBroadcastClients() {
  return state.clients.filter(
    (client) => !client.archived && client.status === "activo"
  );
}

function uniqueClientBroadcastValues(values) {
  const unique = new Map();
  for (const value of values) {
    const display = String(value || "").trim();
    const key = normalizeClientBroadcastValue(display);
    if (key && !unique.has(key)) unique.set(key, display);
  }
  return [...unique.values()].sort((a, b) =>
    a.localeCompare(b, "es", { numeric: true, sensitivity: "base" })
  );
}

function populateClientBroadcastProducts(preferred = "") {
  const select = $("#clientBroadcastProduct");
  const products = uniqueClientBroadcastValues(
    activeClientBroadcastClients().map((client) => client.product)
  );
  select.innerHTML = products.length
    ? products.map((product) => `<option value="${escapeHtml(product)}">${escapeHtml(product)}</option>`).join("")
    : '<option value="">No hay servicios activos</option>';
  select.disabled = products.length === 0;
  const preferredKey = normalizeClientBroadcastValue(preferred);
  const match = products.find(
    (product) => normalizeClientBroadcastValue(product) === preferredKey
  );
  select.value = match || products[0] || "";
}

function populateClientBroadcastPrices(preferred = "") {
  const productKey = normalizeClientBroadcastValue($("#clientBroadcastProduct").value);
  const select = $("#clientBroadcastPrice");
  const prices = uniqueClientBroadcastValues(
    activeClientBroadcastClients()
      .filter(
        (client) => normalizeClientBroadcastValue(client.product) === productKey
      )
      .map((client) => client.price)
  );
  select.innerHTML = [
    '<option value="">Todos los precios</option>',
    ...prices.map(
      (price) => `<option value="${escapeHtml(price)}">${escapeHtml(price)}</option>`
    )
  ].join("");
  select.disabled = !productKey;
  const preferredKey = normalizeClientBroadcastValue(preferred);
  const match = prices.find(
    (price) => normalizeClientBroadcastValue(price) === preferredKey
  );
  select.value = match || "";
}

function setClientBroadcastFormBusy(busy) {
  state.clientBroadcastSubmitting = busy;
  const hasProducts = activeClientBroadcastClients().some(
    (client) => String(client.product || "").trim()
  );
  $("#clientBroadcastProduct").disabled = busy || !hasProducts;
  $("#clientBroadcastPrice").disabled =
    busy || !$("#clientBroadcastProduct").value;
  $("#clientBroadcastMessage").disabled = busy;
  $("#sendClientBroadcastButton").disabled = busy || !state.clientBroadcastPreview?.total;
  $("#sendClientBroadcastButton").textContent = busy ? "Enviando…" : "Revisar y enviar";
}

async function updateClientBroadcastPreview() {
  const product = $("#clientBroadcastProduct").value.trim();
  const price = $("#clientBroadcastPrice").value.trim();
  const preview = $("#clientBroadcastPreview");
  const token = ++state.clientBroadcastPreviewToken;
  state.clientBroadcastPreview = null;
  $("#sendClientBroadcastButton").disabled = true;
  preview.className = "notice client-broadcast-preview span-2";

  if (!product) {
    preview.textContent = activeClientBroadcastClients().length
      ? "Selecciona un servicio con clientes activos."
      : "No hay clientes activos con un servicio registrado.";
    return;
  }

  preview.textContent = "Buscando clientes que coincidan…";
  try {
    const result = await api(
      `/api/clients/broadcast/preview?product=${encodeURIComponent(product)}&price=${encodeURIComponent(price)}`
    );
    if (token !== state.clientBroadcastPreviewToken) return;
    state.clientBroadcastPreview = result;
    const names = result.recipients.slice(0, 5).map((client) => client.name).filter(Boolean);
    const remainder = Math.max(0, result.total - names.length);
    preview.className = `notice client-broadcast-preview span-2 ${result.total ? "success" : "error"}`;
    preview.innerHTML = result.total
      ? `<strong>${result.total} cliente${result.total === 1 ? "" : "s"} recibirá${result.total === 1 ? "" : "n"} el mensaje.</strong><span>${escapeHtml(names.join(", "))}${remainder ? ` y ${remainder} más` : ""}.</span>`
      : "<strong>No hay destinatarios.</strong><span>Revisa el servicio y que los clientes estén activos.</span>";
    $("#sendClientBroadcastButton").disabled =
      result.total === 0 ||
      state.clientBroadcastSubmitting ||
      Boolean(state.clientBroadcastJobPoller);
  } catch (error) {
    if (token !== state.clientBroadcastPreviewToken) return;
    preview.className = "notice client-broadcast-preview span-2 error";
    preview.textContent = error.message;
  }
}

function openClientBroadcastDialog() {
  populateClientBroadcastProducts();
  populateClientBroadcastPrices();
  state.clientBroadcastPreview = null;
  $("#clientBroadcastProgress").classList.toggle(
    "hidden",
    !state.clientBroadcastJobPoller
  );
  $("#clientBroadcastDialog").showModal();
  setClientBroadcastFormBusy(Boolean(state.clientBroadcastJobPoller));
  updateClientBroadcastPreview();
}

function renderClientBroadcastJob(job) {
  const progress = $("#clientBroadcastProgress");
  const processed = Number(job.processed) || 0;
  const total = Math.max(1, Number(job.total) || 0);
  const running = ["queued", "running"].includes(job.status);
  progress.classList.remove("hidden");
  $("#clientBroadcastProgressBar").max = total;
  $("#clientBroadcastProgressBar").value = Math.min(total, processed);
  $("#clientBroadcastProgressCount").textContent = `${processed} de ${job.total}`;
  $("#clientBroadcastProgressTitle").textContent = running
    ? "Enviando mensajes…"
    : job.status === "completed"
      ? "Envío completado"
      : job.status === "completed-with-errors"
        ? "Envío completado con algunos errores"
        : "El envío se interrumpió";
  $("#clientBroadcastProgressDetail").textContent = running
    ? `${job.sent} enviado${job.sent === 1 ? "" : "s"}${job.failed ? ` · ${job.failed} con error` : ""}`
    : `${job.sent} enviado${job.sent === 1 ? "" : "s"} · ${job.failed} con error${job.failed === 1 ? "" : "es"}`;
  return running;
}

function watchClientBroadcastJob(jobId) {
  clearInterval(state.clientBroadcastJobPoller);
  let refreshing = false;
  const refresh = async () => {
    if (refreshing) return;
    refreshing = true;
    try {
      const result = await api(`/api/clients/broadcast/status/${encodeURIComponent(jobId)}`);
      const running = renderClientBroadcastJob(result.job);
      if (running) return;
      clearInterval(state.clientBroadcastJobPoller);
      state.clientBroadcastJobPoller = null;
      setClientBroadcastFormBusy(false);
      await loadLogs().catch(() => {});
      showToast(
        result.job.failed
          ? `Envío finalizado: ${result.job.sent} enviados y ${result.job.failed} con error.`
          : `Listo: ${result.job.sent} mensaje${result.job.sent === 1 ? "" : "s"} enviado${result.job.sent === 1 ? "" : "s"}.`,
        result.job.failed > 0
      );
    } catch (error) {
      clearInterval(state.clientBroadcastJobPoller);
      state.clientBroadcastJobPoller = null;
      setClientBroadcastFormBusy(false);
      showToast(error.message, true);
    } finally {
      refreshing = false;
    }
  };
  state.clientBroadcastJobPoller = setInterval(refresh, 1500);
  refresh();
}

async function sendClientBroadcast(event) {
  event.preventDefault();
  const product = $("#clientBroadcastProduct").value.trim();
  const price = $("#clientBroadcastPrice").value.trim();
  const message = $("#clientBroadcastMessage").value.trim();
  if (!product || !message) {
    showToast("Selecciona el servicio y escribe el mensaje.", true);
    return;
  }

  const button = $("#sendClientBroadcastButton");
  setClientBroadcastFormBusy(true);
  button.textContent = "Verificando…";
  try {
    const preview = await api(
      `/api/clients/broadcast/preview?product=${encodeURIComponent(product)}&price=${encodeURIComponent(price)}`
    );
    if (!preview.total) throw new Error("No hay clientes activos para ese servicio.");
    const groupDescription = price
      ? `con precio “${price}”`
      : "sin importar el precio";
    if (!confirm(
      `Se enviará este mensaje a ${preview.total} cliente${preview.total === 1 ? "" : "s"} de “${product}” ${groupDescription}. ¿Deseas continuar?`
    )) {
      setClientBroadcastFormBusy(false);
      return;
    }

    $("#clientBroadcastProgress").classList.remove("hidden");
    const result = await api("/api/clients/broadcast", {
      method: "POST",
      body: { product, price, message }
    });
    renderClientBroadcastJob(result.job);
    watchClientBroadcastJob(result.job.id);
  } catch (error) {
    setClientBroadcastFormBusy(false);
    showToast(error.message, true);
  }
}

function clientIdentityKey(client) {
  return (
    client?.whatsappChatId ||
    client?.whatsappPhone ||
    client?.whatsappUsername ||
    client?.whatsapp ||
    ""
  );
}

function openClientDialog(client = null) {
  $("#clientDialogTitle").textContent = client ? "Editar cliente" : "Nuevo registro";
  $("#clientId").value = client?.id || "";
  $("#clientName").value = client?.name || "";
  $("#clientWhatsapp").value = client?.whatsapp || "";
  setDeviceLimit("client", client?.maxSessions);
  $("#clientProduct").value = client?.product || "";
  $("#clientAccountReference").value = client?.accountReference || "";
  $("#clientPrice").value = client?.price || "";
  $("#clientPaymentMethod").value = client?.paymentMethod || "";
  $("#clientStatus").value = client?.status || "activo";
  $("#clientStartDate").value = client?.startDate || today();
  $("#clientTermMonths").value = String(client?.termMonths || 1);
  $("#clientExpiryDate").value = client?.expiryDate || addMonths(today(), 1);
  $("#clientNotes").value = client?.notes || "";
  $("#clientDialog").showModal();
}

async function saveClient(event) {
  event.preventDefault();
  const id = $("#clientId").value;
  const payload = {
    name: $("#clientName").value,
    whatsapp: $("#clientWhatsapp").value,
    ...deviceLimitInput("client"),
    product: $("#clientProduct").value,
    accountReference: $("#clientAccountReference").value,
    price: $("#clientPrice").value,
    paymentMethod: $("#clientPaymentMethod").value,
    status: $("#clientStatus").value,
    startDate: $("#clientStartDate").value,
    expiryDate: $("#clientExpiryDate").value,
    termMonths: Number($("#clientTermMonths").value),
    reminderDays: 2,
    notes: $("#clientNotes").value
  };
  try {
    await api(id ? `/api/clients/${id}` : "/api/clients", { method: id ? "PUT" : "POST", body: payload });
    $("#clientDialog").close();
    await Promise.all([loadClients(), refreshDashboardOnly()]);
    showToast(id ? "Cliente actualizado." : "Cliente registrado.");
  } catch (error) {
    showToast(error.message, true);
  }
}

function openRenewDialog(client) {
  $("#renewDialogTitle").textContent = `Renovar a ${client.name}`;
  $("#renewClientId").value = client.id;
  $("#renewPaymentDate").value = today();
  $("#renewTermMonths").value = String(client.termMonths || 1);
  const key = value => String(value).toLowerCase().replace(/[^a-z0-9]/g, "");
  const rule = state.dicloakRules.find(r => [r.name, ...r.aliases].some(name => key(name) === key(client.product)));
  $("#renewPrice").value = rule && (!client.price || /^(S\/\.?|PEN)\s*\d/i.test(client.price)) ? `S/${(rule.priceMinor / 100).toFixed(2)}` : client.price || "";
  $("#renewPaymentMethod").value = client.paymentMethod || "";
  $("#renewAccountReference").value = client.accountReference || "";
  $("#renewDialog").showModal();
}

async function saveRenewal(event) {
  event.preventDefault();
  const id = $("#renewClientId").value;
  try {
    const renewed = await api(`/api/clients/${id}/renew`, {
      method: "POST",
      body: {
        paymentDate: $("#renewPaymentDate").value,
        termMonths: Number($("#renewTermMonths").value),
        price: $("#renewPrice").value,
        paymentMethod: $("#renewPaymentMethod").value,
        accountReference: $("#renewAccountReference").value
      }
    });
    $("#renewDialog").close();
    await Promise.all([loadClients(), refreshDashboardOnly()]);
    showToast(`Renovado hasta ${formatDate(renewed.expiryDate)} sin perder días.`);
  } catch (error) {
    showToast(error.message, true);
  }
}

function renderAfkStatus(settings) {
  const notice = $("#afkStatusNotice");
  if (!notice) return;
  const enabled = Boolean(settings.afkEnabled);
  notice.className = `notice ${enabled ? "success" : ""}`;
  notice.innerHTML = enabled
    ? "<strong>AFK activo:</strong> los contactos recibirán una respuesta fuera de horario una sola vez durante esta ausencia."
    : "<strong>AFK desactivado:</strong> el bot mantiene el funcionamiento normal de bienvenida y renovaciones.";
}

const COUNTRY_GREETING_PRESETS = {
  peru: { country: "Perú", callingCode: "+51", currency: "PEN (S/)" },
  argentina: { country: "Argentina", callingCode: "+54", currency: "ARS ($)" },
  mexico: { country: "México", callingCode: "+52", currency: "MXN ($)" },
  colombia: { country: "Colombia", callingCode: "+57", currency: "COP ($)" },
  chile: { country: "Chile", callingCode: "+56", currency: "CLP ($)" },
  ecuador: { country: "Ecuador", callingCode: "+593", currency: "USD ($)" },
  bolivia: { country: "Bolivia", callingCode: "+591", currency: "BOB (Bs)" },
  brasil: { country: "Brasil", callingCode: "+55", currency: "BRL (R$)" },
  uruguay: { country: "Uruguay", callingCode: "+598", currency: "UYU ($)" },
  paraguay: { country: "Paraguay", callingCode: "+595", currency: "PYG (₲)" },
  venezuela: { country: "Venezuela", callingCode: "+58", currency: "USD ($)" },
  guatemala: { country: "Guatemala", callingCode: "+502", currency: "GTQ (Q)" },
  "el salvador": { country: "El Salvador", callingCode: "+503", currency: "USD ($)" },
  honduras: { country: "Honduras", callingCode: "+504", currency: "HNL (L)" },
  nicaragua: { country: "Nicaragua", callingCode: "+505", currency: "NIO (C$)" },
  "costa rica": { country: "Costa Rica", callingCode: "+506", currency: "CRC (₡)" },
  panama: { country: "Panamá", callingCode: "+507", currency: "USD ($)" },
  "republica dominicana": { country: "República Dominicana", callingCode: "+1809", currency: "DOP (RD$)" },
  "estados unidos": { country: "Estados Unidos", callingCode: "+1", currency: "USD ($)" },
  espana: { country: "España", callingCode: "+34", currency: "EUR (€)" }
};

const WELCOME_EDITOR_CONTAINERS = {
  general: "#generalGreetingMessages",
  country: "#countryGreetingMessages",
  ad: "#adGreetingMessages"
};

function createWelcomeMessage(text = "", image = null, id = "", audio = null) {
  return {
    id: id || crypto.randomUUID(),
    text: String(text || ""),
    image: image || null,
    audio: audio || null,
    pendingFile: null,
    pendingUrl: "",
    pendingAudioFile: null,
    pendingAudioUrl: ""
  };
}

function normalizeWelcomeEditorItems(sequence, fallbackMessages = []) {
  const source = Array.isArray(sequence) && sequence.length
    ? sequence
    : (Array.isArray(fallbackMessages) ? fallbackMessages : []);
  const items = source.map((entry) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? createWelcomeMessage(entry.text, entry.image, entry.id, entry.audio)
      : createWelcomeMessage(entry)
  );
  return items.length ? items : [createWelcomeMessage()];
}

function clearWelcomeEditor(kind) {
  for (const item of state.welcomeEditors[kind] || []) {
    if (item.pendingUrl) URL.revokeObjectURL(item.pendingUrl);
    if (item.pendingAudioUrl) URL.revokeObjectURL(item.pendingAudioUrl);
  }
  state.welcomeEditors[kind] = [];
}

function setWelcomeEditor(kind, sequence, fallbackMessages = []) {
  clearWelcomeEditor(kind);
  state.welcomeEditors[kind] = normalizeWelcomeEditorItems(
    sequence,
    fallbackMessages
  );
  renderWelcomeEditor(kind);
}

function welcomeEditorImageMarkup(item, index) {
  const url = item.pendingUrl || item.image?.url || "";
  const name = item.pendingFile?.name || item.image?.originalName || "";
  if (!url) {
    return `<div class="welcome-message-image-empty"><span>Sin imagen</span><small>Opcional</small></div>`;
  }
  return `
    <figure class="welcome-message-image-preview">
      <img src="${escapeHtml(url)}" alt="Imagen del mensaje ${index + 1}">
      <figcaption><strong>${escapeHtml(name || `Imagen ${index + 1}`)}</strong><small>${item.pendingFile ? "Nueva imagen" : formatFileSize(item.image?.size)}</small></figcaption>
      <button data-welcome-action="remove-image" data-message-id="${escapeHtml(item.id)}" type="button" aria-label="Quitar imagen del mensaje ${index + 1}">×</button>
    </figure>`;
}

function welcomeEditorAudioMarkup(item, index) {
  const url = item.pendingAudioUrl || item.audio?.url || "";
  const name = item.pendingAudioFile?.name || item.audio?.originalName || "";
  if (!url) {
    return `<div class="welcome-message-audio-empty"><span>🎙️ Sin audio</span><small>Opcional para anuncios</small></div>`;
  }
  return `
    <div class="welcome-message-audio-preview">
      <audio controls preload="metadata" src="${escapeHtml(url)}" aria-label="Audio del mensaje ${index + 1}"></audio>
      <div><strong>${escapeHtml(name || `Audio ${index + 1}`)}</strong><small>${item.pendingAudioFile ? "Nuevo audio" : formatFileSize(item.audio?.size)}</small></div>
      <button data-welcome-action="remove-audio" data-message-id="${escapeHtml(item.id)}" type="button" aria-label="Quitar audio del mensaje ${index + 1}">×</button>
    </div>`;
}

function renderWelcomeEditor(kind) {
  const container = $(WELCOME_EDITOR_CONTAINERS[kind]);
  if (!container) return;
  const items = state.welcomeEditors[kind] || [];
  container.innerHTML = items.map((item, index) => `
    <article class="welcome-message-row" data-message-id="${escapeHtml(item.id)}">
      <div class="welcome-message-number">${index + 1}</div>
      <div class="welcome-message-content">
        <label>
          Mensaje ${index + 1}
          <textarea data-welcome-text data-message-id="${escapeHtml(item.id)}" rows="5" maxlength="4096" placeholder="Escribe el contenido que recibirá el cliente…" required>${escapeHtml(item.text)}</textarea>
        </label>
        <div class="welcome-message-media">
          ${welcomeEditorImageMarkup(item, index)}
          <label class="welcome-image-picker">
            <input data-welcome-file data-message-id="${escapeHtml(item.id)}" type="file" accept="image/png,image/jpeg,image/webp">
            <span>${item.pendingFile || item.image ? "Cambiar imagen" : "+ Agregar imagen"}</span>
            <small>PNG, JPG o WEBP · máx. 8 MB</small>
          </label>
        </div>
        ${kind === "ad" ? `
          <div class="welcome-message-audio">
            ${welcomeEditorAudioMarkup(item, index)}
            <label class="welcome-audio-picker">
              <input data-welcome-audio-file data-message-id="${escapeHtml(item.id)}" type="file" accept=".ogg,.opus,.mp3,.wav,.m4a,audio/ogg,audio/opus,audio/mpeg,audio/wav,audio/mp4">
              <span>${item.pendingAudioFile || item.audio ? "Cambiar audio" : "+ Agregar audio"}</span>
              <small>Se enviará como nota de voz · máx. 20 MB</small>
            </label>
          </div>` : ""}
      </div>
      <div class="welcome-message-actions">
        <button data-welcome-action="up" data-message-id="${escapeHtml(item.id)}" type="button" aria-label="Subir mensaje ${index + 1}" ${index === 0 ? "disabled" : ""}>↑</button>
        <button data-welcome-action="down" data-message-id="${escapeHtml(item.id)}" type="button" aria-label="Bajar mensaje ${index + 1}" ${index === items.length - 1 ? "disabled" : ""}>↓</button>
        <button class="danger" data-welcome-action="remove" data-message-id="${escapeHtml(item.id)}" type="button" aria-label="Eliminar mensaje ${index + 1}" ${items.length === 1 ? "disabled" : ""}>×</button>
      </div>
    </article>`).join("");
}

function addWelcomeEditorMessage(kind) {
  const items = state.welcomeEditors[kind] || [];
  if (items.length >= 20) {
    showToast("Puedes agregar como máximo 20 mensajes de bienvenida.", true);
    return;
  }
  items.push(createWelcomeMessage());
  renderWelcomeEditor(kind);
  $$('textarea[data-welcome-text]', $(WELCOME_EDITOR_CONTAINERS[kind])).at(-1)?.focus();
}

function handleWelcomeEditorInput(kind, event) {
  const textarea = event.target.closest("textarea[data-welcome-text]");
  if (!textarea) return;
  const item = state.welcomeEditors[kind].find(
    (entry) => entry.id === textarea.dataset.messageId
  );
  if (item) item.text = textarea.value;
}

function handleWelcomeEditorAction(kind, event) {
  const button = event.target.closest("button[data-welcome-action]");
  if (!button) return;
  const items = state.welcomeEditors[kind];
  const index = items.findIndex(
    (entry) => entry.id === button.dataset.messageId
  );
  if (index < 0) return;
  const action = button.dataset.welcomeAction;
  if (action === "remove-image") {
    const item = items[index];
    if (item.pendingUrl) URL.revokeObjectURL(item.pendingUrl);
    item.pendingFile = null;
    item.pendingUrl = "";
    item.image = null;
  }
  if (action === "remove-audio") {
    const item = items[index];
    if (item.pendingAudioUrl) URL.revokeObjectURL(item.pendingAudioUrl);
    item.pendingAudioFile = null;
    item.pendingAudioUrl = "";
    item.audio = null;
  }
  if (action === "remove" && items.length > 1) {
    const [removed] = items.splice(index, 1);
    if (removed.pendingUrl) URL.revokeObjectURL(removed.pendingUrl);
    if (removed.pendingAudioUrl) URL.revokeObjectURL(removed.pendingAudioUrl);
  }
  if (action === "up" && index > 0) {
    [items[index - 1], items[index]] = [items[index], items[index - 1]];
  }
  if (action === "down" && index < items.length - 1) {
    [items[index + 1], items[index]] = [items[index], items[index + 1]];
  }
  renderWelcomeEditor(kind);
}

function handleWelcomeEditorFile(kind, event) {
  const audioInput = event.target.closest("input[data-welcome-audio-file]");
  if (audioInput) {
    const file = audioInput.files?.[0];
    if (!file) return;
    const extension = file.name.toLowerCase().match(/\.[^.]+$/)?.[0] || "";
    if (!new Set([".ogg", ".opus", ".mp3", ".wav", ".m4a"]).has(extension)) {
      showToast(`${file.name} no es un audio OGG, OPUS, MP3, WAV ni M4A.`, true);
      audioInput.value = "";
      return;
    }
    if (file.size > 20 * 1024 * 1024) {
      showToast(`${file.name} supera los 20 MB.`, true);
      audioInput.value = "";
      return;
    }
    const item = state.welcomeEditors[kind].find(
      (entry) => entry.id === audioInput.dataset.messageId
    );
    if (!item) return;
    if (item.pendingAudioUrl) URL.revokeObjectURL(item.pendingAudioUrl);
    item.pendingAudioFile = file;
    item.pendingAudioUrl = URL.createObjectURL(file);
    renderWelcomeEditor(kind);
    return;
  }

  const input = event.target.closest("input[data-welcome-file]");
  if (!input) return;
  const file = input.files?.[0];
  if (!file) return;
  if (!new Set(["image/png", "image/jpeg", "image/webp"]).has(file.type)) {
    showToast(`${file.name} no es PNG, JPG ni WEBP.`, true);
    input.value = "";
    return;
  }
  if (file.size > 8 * 1024 * 1024) {
    showToast(`${file.name} supera los 8 MB.`, true);
    input.value = "";
    return;
  }
  const item = state.welcomeEditors[kind].find(
    (entry) => entry.id === input.dataset.messageId
  );
  if (!item) return;
  if (item.pendingUrl) URL.revokeObjectURL(item.pendingUrl);
  item.pendingFile = file;
  item.pendingUrl = URL.createObjectURL(file);
  renderWelcomeEditor(kind);
}

function welcomeEditorSequence(kind) {
  const items = state.welcomeEditors[kind] || [];
  if (!items.length || items.length > 20) {
    throw new Error("La bienvenida debe contener entre 1 y 20 mensajes.");
  }
  return items.map((item, index) => {
    const text = String(item.text || "").trim();
    if (!text) throw new Error(`El mensaje ${index + 1} está vacío.`);
    return {
      id: item.id,
      text,
      image: item.image
        ? {
            id: item.image.id,
            originalName: item.image.originalName,
            mimetype: item.image.mimetype,
            size: item.image.size,
            uploadedAt: item.image.uploadedAt
          }
        : null,
      audio: item.audio
        ? {
            id: item.audio.id,
            originalName: item.audio.originalName,
            mimetype: item.audio.mimetype,
            size: item.audio.size,
            uploadedAt: item.audio.uploadedAt
          }
        : null
    };
  });
}

async function uploadWelcomeEditorImages(kind, profileId, button) {
  const pending = (state.welcomeEditors[kind] || []).filter(
    (item) => item.pendingFile
  );
  for (let index = 0; index < pending.length; index += 1) {
    const item = pending[index];
    if (button) {
      button.textContent = `Subiendo imagen ${index + 1} de ${pending.length}…`;
    }
    await api(
      `/api/welcome-images/${encodeURIComponent(kind)}/${encodeURIComponent(profileId || "general")}/${encodeURIComponent(item.id)}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-File-Name": encodeURIComponent(item.pendingFile.name)
        },
        body: item.pendingFile
      }
    );
  }
}

async function uploadWelcomeEditorAudios(kind, profileId, button) {
  const pending = (state.welcomeEditors[kind] || []).filter(
    (item) => item.pendingAudioFile
  );
  for (let index = 0; index < pending.length; index += 1) {
    const item = pending[index];
    if (button) {
      button.textContent = `Subiendo audio ${index + 1} de ${pending.length}…`;
    }
    await api(
      `/api/welcome-audios/${encodeURIComponent(kind)}/${encodeURIComponent(profileId || "general")}/${encodeURIComponent(item.id)}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-File-Name": encodeURIComponent(item.pendingAudioFile.name)
        },
        body: item.pendingAudioFile
      }
    );
  }
}

function countryGreetingKey(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "");
}

function normalizeCallingCodeInput(value) {
  const digits = String(value || "").replace(/\D/g, "").slice(0, 6);
  return digits ? `+${digits}` : "";
}

function countryGreetings() {
  return Array.isArray(state.settings?.countryGreetings)
    ? state.settings.countryGreetings
    : [];
}

function adGreetings() {
  return Array.isArray(state.settings?.adGreetings)
    ? state.settings.adGreetings
    : [];
}

function renderWelcomeRouting() {
  const toggle = $("#adGreetingRoutingEnabled");
  const panel = $("#adGreetingsPanel");
  const status = $("#welcomeRoutingStatus");
  if (!toggle || !panel || !status) return;
  const smartMode = toggle.checked;
  panel.classList.toggle("is-general-mode", !smartMode);
  status.textContent = smartMode ? "Detección activa" : "General para todos";
  status.className = `pill ${smartMode ? "green" : "neutral"}`;
}

function renderAdGreetings() {
  const grid = $("#adGreetingGrid");
  const empty = $("#adGreetingEmpty");
  if (!grid || !empty) return;
  const profiles = adGreetings();
  empty.classList.toggle("hidden", profiles.length > 0);
  grid.classList.toggle("hidden", profiles.length === 0);
  grid.innerHTML = profiles.map((profile) => {
    const terms = (profile.matchTerms || []).slice(0, 3).join(" · ");
    const sequence = normalizeWelcomeEditorItems(
      profile.sequence,
      profile.messages
    );
    const preview = sequence[0]?.text || "";
    const imageCount = sequence.filter((message) => message.image).length;
    const audioCount = sequence.filter((message) => message.audio).length;
    return `
      <article class="ad-greeting-card ${profile.enabled === false ? "is-disabled" : ""}">
        <div class="ad-greeting-card-top">
          <span class="ad-source-icon" aria-hidden="true">AD</span>
          <span class="pill ${profile.enabled === false ? "neutral" : "green"}">${profile.enabled === false ? "Inactiva" : "Activa"}</span>
        </div>
        <h4>${escapeHtml(profile.name)}</h4>
        <p class="ad-match-preview"><strong>Reconoce:</strong> ${escapeHtml(terms || "Sin identificadores")}</p>
        <p class="country-message-preview">${escapeHtml(preview)}</p>
        <div class="country-greeting-card-footer">
          <span>${sequence.length} mensaje${sequence.length === 1 ? "" : "s"} · ${imageCount} ${imageCount === 1 ? "imagen" : "imágenes"} · ${audioCount} ${audioCount === 1 ? "audio" : "audios"} · ${(profile.matchTerms || []).length} coincidencia${(profile.matchTerms || []).length === 1 ? "" : "s"}</span>
          <div>
            <button class="button secondary compact-button" data-ad-greeting-action="edit" data-id="${escapeHtml(profile.id)}" type="button">Editar</button>
            <button class="button danger-ghost compact-button" data-ad-greeting-action="delete" data-id="${escapeHtml(profile.id)}" type="button">Eliminar</button>
          </div>
        </div>
      </article>`;
  }).join("");
  renderWelcomeRouting();
}

function openAdGreetingDialog(profile = null) {
  if (!state.settings) {
    showToast("Espera a que termine de cargar la configuración.", true);
    return;
  }
  const fallback = state.settings.greetingSequence || [];
  $("#adGreetingDialogTitle").textContent = profile
    ? `Editar ${profile.name}`
    : "Agregar anuncio";
  $("#adGreetingId").value = profile?.id || "";
  $("#adGreetingName").value = profile?.name || "";
  $("#adGreetingMatchTerms").value = (profile?.matchTerms || []).join("\n");
  setWelcomeEditor(
    "ad",
    profile?.sequence || fallback,
    profile?.messages || state.settings.greetingMessages
  );
  $("#adGreetingEnabled").checked = profile?.enabled !== false;
  $("#saveAdGreetingButton").textContent = profile
    ? "Guardar cambios"
    : "Guardar anuncio";
  $("#adGreetingDialog").showModal();
  requestAnimationFrame(() => $("#adGreetingName").focus());
}

async function saveAdGreeting(event) {
  event.preventDefault();
  const id = $("#adGreetingId").value || crypto.randomUUID();
  const previous = adGreetings().find((profile) => profile.id === id);
  const now = new Date().toISOString();
  let sequence;
  try {
    sequence = welcomeEditorSequence("ad");
  } catch (error) {
    showToast(error.message, true);
    return;
  }
  const nextProfile = {
    ...(previous || {}),
    id,
    name: $("#adGreetingName").value.trim(),
    enabled: $("#adGreetingEnabled").checked,
    matchTerms: $("#adGreetingMatchTerms").value
      .split(/\r?\n/)
      .map((term) => term.trim())
      .filter(Boolean),
    messages: sequence.map((message) => message.text),
    sequence,
    createdAt: previous?.createdAt || now,
    updatedAt: now
  };
  const profiles = previous
    ? adGreetings().map((profile) =>
        profile.id === previous.id ? nextProfile : profile
      )
    : [...adGreetings(), nextProfile];
  const button = $("#saveAdGreetingButton");
  button.disabled = true;
  button.textContent = "Guardando…";
  try {
    const payload = await api("/api/settings", {
      method: "PUT",
      body: { adGreetings: profiles }
    });
    state.settings = payload.settings;
    await uploadWelcomeEditorImages("ad", id, button);
    await uploadWelcomeEditorAudios("ad", id, button);
    clearWelcomeEditor("ad");
    $("#adGreetingDialog").close();
    const refreshed = await api("/api/settings");
    state.settings = refreshed.settings;
    renderAdGreetings();
    renderCountryGreetings();
    showToast(
      previous
        ? `Bienvenida de ${nextProfile.name} actualizada.`
        : `Bienvenida de ${nextProfile.name} creada.`
    );
  } catch (error) {
    showToast(error.message, true);
  } finally {
    button.disabled = false;
    button.textContent = previous ? "Guardar cambios" : "Guardar anuncio";
  }
}

async function deleteAdGreeting(profile) {
  if (!confirm(`¿Eliminar la bienvenida del anuncio ${profile.name}?`)) return;
  try {
    const payload = await api("/api/settings", {
      method: "PUT",
      body: {
        adGreetings: adGreetings().filter((item) => item.id !== profile.id)
      }
    });
    state.settings = payload.settings;
    renderAdGreetings();
    showToast(`Bienvenida de ${profile.name} eliminada.`);
  } catch (error) {
    showToast(error.message, true);
  }
}

function renderCountryGreetings() {
  const grid = $("#countryGreetingGrid");
  const empty = $("#countryGreetingEmpty");
  if (!grid || !empty) return;
  const profiles = [...countryGreetings()].sort((first, second) =>
    String(first.country).localeCompare(String(second.country), "es")
  );
  empty.classList.toggle("hidden", profiles.length > 0);
  grid.classList.toggle("hidden", profiles.length === 0);
  grid.innerHTML = profiles.map((profile) => {
    const sequence = normalizeWelcomeEditorItems(
      profile.sequence,
      profile.messages
    );
    const preview = sequence[0]?.text || "";
    const imageCount = sequence.filter((message) => message.image).length;
    return `
      <article class="country-greeting-card ${profile.enabled === false ? "is-disabled" : ""}">
        <div class="country-greeting-card-top">
          <span class="country-prefix">${escapeHtml(profile.callingCode)}</span>
          <span class="pill ${profile.enabled === false ? "neutral" : "green"}">${profile.enabled === false ? "Inactiva" : "Activa"}</span>
        </div>
        <div class="country-greeting-card-title">
          <div class="country-monogram" aria-hidden="true">${escapeHtml(String(profile.country || "P").charAt(0).toUpperCase())}</div>
          <div><h4>${escapeHtml(profile.country)}</h4><span>${escapeHtml(profile.currency)}</span></div>
        </div>
        <p class="country-message-preview">${escapeHtml(preview)}</p>
        <div class="country-greeting-card-footer">
          <span>${sequence.length} mensaje${sequence.length === 1 ? "" : "s"} · ${imageCount} ${imageCount === 1 ? "imagen" : "imágenes"} · coincidencia ${escapeHtml(profile.callingCode)}</span>
          <div>
            <button class="button secondary compact-button" data-country-greeting-action="edit" data-id="${escapeHtml(profile.id)}" type="button">Editar</button>
            <button class="button danger-ghost compact-button" data-country-greeting-action="delete" data-id="${escapeHtml(profile.id)}" type="button">Eliminar</button>
          </div>
        </div>
      </article>`;
  }).join("");
}

function applyCountryGreetingPreset() {
  const preset = COUNTRY_GREETING_PRESETS[
    countryGreetingKey($("#countryGreetingCountry").value)
  ];
  if (!preset) return;
  $("#countryGreetingCountry").value = preset.country;
  $("#countryGreetingCallingCode").value = preset.callingCode;
  $("#countryGreetingCurrency").value = preset.currency;
}

function openCountryGreetingDialog(profile = null) {
  if (!state.settings) {
    showToast("Espera a que termine de cargar la configuración.", true);
    return;
  }
  const fallback = state.welcomeEditors.general?.length
    ? state.welcomeEditors.general
    : normalizeWelcomeEditorItems(
        state.settings.greetingSequence,
        state.settings.greetingMessages
      );
  $("#countryGreetingDialogTitle").textContent = profile
    ? `Editar ${profile.country}`
    : "Agregar país";
  $("#countryGreetingId").value = profile?.id || "";
  $("#countryGreetingCountry").value = profile?.country || "";
  $("#countryGreetingCallingCode").value = profile?.callingCode || "";
  $("#countryGreetingCurrency").value = profile?.currency || "";
  setWelcomeEditor(
    "country",
    profile?.sequence || fallback,
    profile?.messages || fallback.map((message) => message.text)
  );
  $("#countryGreetingEnabled").checked = profile?.enabled !== false;
  $("#saveCountryGreetingButton").textContent = profile
    ? "Guardar cambios"
    : "Guardar país";
  $("#countryGreetingDialog").showModal();
  requestAnimationFrame(() => $("#countryGreetingCountry").focus());
}

async function saveCountryGreeting(event) {
  event.preventDefault();
  const id = $("#countryGreetingId").value;
  const callingCode = normalizeCallingCodeInput(
    $("#countryGreetingCallingCode").value
  );
  $("#countryGreetingCallingCode").value = callingCode;
  const duplicate = countryGreetings().find(
    (profile) => profile.id !== id && profile.callingCode === callingCode
  );
  if (duplicate) {
    showToast(`El prefijo ${callingCode} ya pertenece a ${duplicate.country}.`, true);
    return;
  }
  const previous = countryGreetings().find((profile) => profile.id === id);
  const now = new Date().toISOString();
  let sequence;
  try {
    sequence = welcomeEditorSequence("country");
  } catch (error) {
    showToast(error.message, true);
    return;
  }
  const profileId = id || crypto.randomUUID();
  const nextProfile = {
    ...(previous || {}),
    id: profileId,
    country: $("#countryGreetingCountry").value.trim(),
    callingCode,
    currency: $("#countryGreetingCurrency").value.trim(),
    enabled: $("#countryGreetingEnabled").checked,
    messages: sequence.map((message) => message.text),
    sequence,
    createdAt: previous?.createdAt || now,
    updatedAt: now
  };
  const profiles = previous
    ? countryGreetings().map((profile) =>
        profile.id === previous.id ? nextProfile : profile
      )
    : [...countryGreetings(), nextProfile];
  const button = $("#saveCountryGreetingButton");
  button.disabled = true;
  button.textContent = "Guardando…";
  try {
    const payload = await api("/api/settings", {
      method: "PUT",
      body: { countryGreetings: profiles }
    });
    state.settings = payload.settings;
    await uploadWelcomeEditorImages("country", profileId, button);
    clearWelcomeEditor("country");
    $("#countryGreetingDialog").close();
    const refreshed = await api("/api/settings");
    state.settings = refreshed.settings;
    renderAdGreetings();
    renderCountryGreetings();
    showToast(
      previous
        ? `Bienvenida de ${nextProfile.country} actualizada.`
        : `Bienvenida de ${nextProfile.country} creada.`
    );
  } catch (error) {
    showToast(error.message, true);
  } finally {
    button.disabled = false;
    button.textContent = previous ? "Guardar cambios" : "Guardar país";
  }
}

async function deleteCountryGreeting(profile) {
  if (!confirm(`¿Eliminar la bienvenida de ${profile.country} (${profile.callingCode})? Los contactos de ese país recibirán la bienvenida predeterminada.`)) return;
  try {
    const payload = await api("/api/settings", {
      method: "PUT",
      body: {
        countryGreetings: countryGreetings().filter(
          (item) => item.id !== profile.id
        )
      }
    });
    state.settings = payload.settings;
    renderCountryGreetings();
    showToast(`Bienvenida de ${profile.country} eliminada.`);
  } catch (error) {
    showToast(error.message, true);
  }
}

function renderAiStatus(ai = {}) {
  if (!$("#aiStatusPill")) return;
  state.aiStatus = ai;
  const provider = ai.provider === "claude" ? "claude" : "gemini";
  const providerName = provider === "claude" ? "Claude API" : "Google Gemini";
  const active = Boolean(ai.replyEnabled);
  const configured = Boolean(ai.configured || ai.keyConfigured);
  const hasError = Boolean(ai.lastError);
  const pill = $("#aiStatusPill");
  pill.className = `pill ${hasError ? "red" : active ? "green" : configured ? "blue" : "violet"}`;
  pill.textContent = hasError
    ? "Requiere atención"
    : active
      ? "Respuestas activas"
      : configured
        ? "Listo para activar"
        : "Falta API key";
  $("#aiProviderText").textContent = ai.provider === "openai" ? "OpenAI" : providerName;
  $("#aiModelText").textContent = ai.model || (provider === "claude"
    ? "claude-sonnet-4-6"
    : "gemini-3.6-flash");
  $("#aiKeyText").textContent = ai.keyConfigured
    ? ai.encryptedAtRest
      ? "Cifrada en el panel"
      : "Variable de entorno"
    : "Sin configurar";
  $("#aiProviderSelect").value = provider;
  $("#aiModel").value = ai.model || (provider === "claude"
    ? "claude-sonnet-4-6"
    : "gemini-3.6-flash");
  $("#claudeBaseUrl").value = ai.baseUrl || "https://api.mwapi.dev/v1";
  renderAiProviderFields(provider);
  $("#aiReplyEnabled").checked = active || Boolean(ai.requestedEnabled);
  $("#aiPaymentRecognitionEnabled").checked = ai.autoRegisterPayments !== false;
  $("#deleteAiKeyButton").classList.toggle(
    "hidden",
    !ai.keyConfigured || ai.keySource !== "panel_encrypted"
  );
  $("#aiKeyHelp").textContent = ai.keyConfigured
    ? "Ya existe una clave configurada. Deja este campo vacío para conservarla."
    : "La clave se cifra antes de guardarse y nunca vuelve al navegador.";
  const notice = $("#aiConfigurationNotice");
  notice.classList.toggle("error-notice", hasError);
  notice.classList.toggle("success-notice", active && !hasError);
  notice.textContent = hasError
    ? ai.lastError
    : active
      ? `${providerName} está activo y responderá desde el primer mensaje.`
      : configured
        ? "La conexión está configurada. Activa el interruptor y guarda cuando quieras usarla."
        : "Guarda una API key para habilitar las respuestas con IA.";
}

function renderAiProviderFields(provider, { resetModel = false } = {}) {
  const selected = provider === "claude" ? "claude" : "gemini";
  const isClaude = selected === "claude";
  if (resetModel) {
    $("#aiModel").value = isClaude
      ? "claude-sonnet-4-6"
      : "gemini-3.6-flash";
  }
  $("#claudeBaseUrlRow").classList.toggle("hidden", !isClaude);
  $("#aiPaymentRecognitionRow").classList.toggle("hidden", !isClaude);
  $("#aiProviderText").textContent = isClaude ? "Claude API" : "Google Gemini";
  $("#aiModelText").textContent = $("#aiModel").value;
  $("#aiConnectionTitle").textContent = isClaude
    ? "Claude API"
    : "API de Gemini";
  $("#aiApiKeyLabel").textContent = isClaude
    ? "API key de Claude"
    : "API key de Gemini";
  $("#aiHeroTitle").textContent = `${isClaude ? "Claude" : "Gemini"} responde con el contexto de JadrixServs`;
  $("#aiModelHelp").textContent = isClaude
    ? "Recomendado para atención: claude-sonnet-4-6."
    : "Usa un nombre de modelo disponible para tu proyecto de Google AI.";
  $("#aiToggleHelp").textContent = `${isClaude ? "Claude" : "Gemini"} responderá desde el primer mensaje. El modo AFK mantiene prioridad.`;
}

function renderKnowledgeBase() {
  if (!$("#knowledgeList")) return;
  const entries = Array.isArray(state.knowledgeBase) ? state.knowledgeBase : [];
  $("#knowledgeCount").textContent = `${entries.length} recuerdo${entries.length === 1 ? "" : "s"}`;
  $("#knowledgeEmpty").classList.toggle("hidden", entries.length > 0);
  $("#knowledgeList").innerHTML = entries.map((entry, index) => `
    <article class="knowledge-card" data-knowledge-id="${escapeHtml(entry.id || "")}">
      <div class="knowledge-card-heading">
        <span class="knowledge-number">${index + 1}</span>
        <strong>${escapeHtml(entry.title || "Nueva respuesta")}</strong>
        <label class="knowledge-enabled">
          <input data-knowledge-enabled type="checkbox" ${entry.enabled === false ? "" : "checked"}>
          Activa
        </label>
        <button class="button danger-ghost knowledge-remove" data-knowledge-remove type="button">Eliminar</button>
      </div>
      <div class="knowledge-fields">
        <label>Pregunta o tema<input data-knowledge-title type="text" maxlength="120" value="${escapeHtml(entry.title || "")}" placeholder="Ejemplo: Precio y entrega de ChatGPT Pro"></label>
        <label>Frases parecidas del cliente<textarea data-knowledge-triggers rows="4" placeholder="cuánto cuesta, precio, cómo lo entregan">${escapeHtml((entry.triggers || []).join(", "))}</textarea><small>Sepáralas con comas o saltos de línea.</small></label>
        <label>Respuesta modelo completa<textarea data-knowledge-answer rows="5" maxlength="3000" placeholder="Escribe exactamente cómo debe responder la IA...">${escapeHtml(entry.answer || "")}</textarea><small>Incluye todos los detalles que no deben quedar incompletos.</small></label>
      </div>
    </article>
  `).join("");
}

function renderCountryPriceBooks() {
  const container = $("#countryPriceBookList");
  if (!container) return;
  const books = Array.isArray(state.countryPriceBooks)
    ? [...state.countryPriceBooks].sort((first, second) =>
        String(first.callingCode || "").localeCompare(String(second.callingCode || ""))
      )
    : [];
  const catalogItems = [
    ...state.products.map((item) => ({ ...item, itemType: "Producto" })),
    ...state.plans.map((item) => ({ ...item, itemType: "Plan" }))
  ];
  $("#countryPriceBookCount").textContent = `${books.length} país${books.length === 1 ? "" : "es"}`;
  container.innerHTML = books.map((book, index) => `
    <details class="country-price-book" data-price-book-id="${escapeHtml(book.id)}" ${index === 0 ? "open" : ""}>
      <summary>
        <span class="country-prefix">${escapeHtml(book.callingCode)}</span>
        <span class="country-price-title"><strong>${escapeHtml(book.country)}</strong><small>${escapeHtml(book.currency)} · ${escapeHtml(book.symbol)}</small></span>
        <span class="pill ${book.enabled === false ? "red" : "green"}">${book.enabled === false ? "Desactivada" : "Activa"}</span>
        <span class="country-price-chevron" aria-hidden="true">›</span>
      </summary>
      <div class="country-price-body">
        <label class="toggle-row country-price-toggle">
          <input data-price-book-enabled type="checkbox" ${book.enabled === false ? "" : "checked"}>
          <span><strong>Usar precios de ${escapeHtml(book.country)}</strong><small>Se aplican a clientes cuyo número empieza con ${escapeHtml(book.callingCode)}.</small></span>
        </label>
        <div class="country-price-table" role="table" aria-label="Precios de ${escapeHtml(book.country)}">
          <div class="country-price-row country-price-header" role="row">
            <span role="columnheader">Servicio</span><span role="columnheader">Duración</span><span role="columnheader">Precio local exacto</span>
          </div>
          ${catalogItems.map((item) => `
            <label class="country-price-row" role="row">
              <span role="cell"><small>${escapeHtml(item.itemType)}</small><strong>${escapeHtml(item.name)}</strong></span>
              <span role="cell">${escapeHtml(item.period || "")}</span>
              <input role="cell" data-price-item-id="${escapeHtml(item.id)}" type="text" maxlength="160" value="${escapeHtml(book.prices?.[item.id] || "")}" placeholder="${escapeHtml(book.symbol)}0">
            </label>
          `).join("")}
        </div>
      </div>
    </details>
  `).join("");
}

function countryPriceBooksFromForm() {
  return $$(".country-price-book", $("#countryPriceBookList")).map((card) => {
    const original = state.countryPriceBooks.find(
      (book) => String(book.id) === String(card.dataset.priceBookId)
    ) || {};
    const prices = Object.fromEntries(
      $$("[data-price-item-id]", card)
        .map((input) => [input.dataset.priceItemId, input.value.trim()])
        .filter(([, price]) => price)
    );
    return {
      id: original.id,
      country: original.country,
      callingCode: original.callingCode,
      currency: original.currency,
      symbol: original.symbol,
      enabled: $("[data-price-book-enabled]", card).checked,
      prices
    };
  });
}

function knowledgeFromForm() {
  return $$(".knowledge-card", $("#knowledgeList")).map((card) => ({
    id: card.dataset.knowledgeId || undefined,
    title: $("[data-knowledge-title]", card).value.trim(),
    triggers: $("[data-knowledge-triggers]", card).value
      .split(/[\n,]+/)
      .map((value) => value.trim())
      .filter(Boolean),
    answer: $("[data-knowledge-answer]", card).value.trim(),
    enabled: $("[data-knowledge-enabled]", card).checked
  }));
}

function addKnowledgeEntry(entry = {}) {
  state.knowledgeBase = knowledgeFromForm();
  state.knowledgeBase.push({
    id: entry.id || (globalThis.crypto?.randomUUID?.() || `knowledge-${Date.now()}`),
    title: entry.title || "",
    triggers: entry.triggers || [],
    answer: entry.answer || "",
    enabled: entry.enabled !== false
  });
  renderKnowledgeBase();
  const lastCard = $$(".knowledge-card", $("#knowledgeList")).at(-1);
  lastCard?.scrollIntoView({ behavior: "smooth", block: "center" });
  $("[data-knowledge-title]", lastCard)?.focus();
}

async function saveAiConfiguration() {
  const provider = $("#aiProviderSelect").value === "claude" ? "claude" : "gemini";
  const apiKey = $("#aiApiKey").value.trim();
  const body = {
    provider,
    model: $("#aiModel").value.trim() || (provider === "claude"
      ? "claude-sonnet-4-6"
      : "gemini-3.6-flash"),
    enabled: $("#aiReplyEnabled").checked,
    autoRegisterPayments:
      provider === "claude" && $("#aiPaymentRecognitionEnabled").checked
  };
  if (provider === "claude") {
    body.baseUrl = $("#claudeBaseUrl").value.trim() || "https://api.mwapi.dev/v1";
  }
  if (apiKey) body.apiKey = apiKey;
  const payload = await api("/api/ai/config", { method: "PUT", body });
  $("#aiApiKey").value = "";
  renderAiStatus(payload.ai);
  return payload.ai;
}

async function saveAiSettings() {
  const button = $("#saveAiButton");
  button.disabled = true;
  button.textContent = "Guardando…";
  try {
    const settingsPayload = await api("/api/settings", {
      method: "PUT",
      body: {
        peruPayment: $("#aiPeruPayment").value,
        internationalPayment: $("#aiInternationalPayment").value,
        aiInstructions: $("#aiInstructions").value,
        knowledgeBase: knowledgeFromForm(),
        countryPriceBooks: countryPriceBooksFromForm()
      }
    });
    state.settings = settingsPayload.settings;
    state.knowledgeBase = settingsPayload.knowledgeBase;
    state.countryPriceBooks = settingsPayload.countryPriceBooks || [];
    renderKnowledgeBase();
    renderCountryPriceBooks();
    const aiStatus = await saveAiConfiguration();
    showToast(`Configuración y entrenamiento de ${aiStatus.provider === "claude" ? "Claude" : "Gemini"} guardados.`);
  } catch (error) {
    showToast(error.message, true);
  } finally {
    button.disabled = false;
    button.textContent = "Guardar configuración";
  }
}

async function testAiConnection() {
  const button = $("#testAiButton");
  button.disabled = true;
  button.textContent = "Probando…";
  try {
    await saveAiConfiguration();
    const result = await api("/api/ai/test", { method: "POST" });
    renderAiStatus({
      ...(state.aiStatus || {}),
      provider: result.provider || state.aiStatus?.provider,
      model: result.model || state.aiStatus?.model,
      lastSuccessAt: result.testedAt,
      lastError: null,
      lastErrorType: null,
      health: "ready"
    });
    showToast(`Conexión correcta con ${result.model || "la IA"}.`);
  } catch (error) {
    showToast(error.message, true);
    await loadSettings().catch(() => undefined);
  } finally {
    button.disabled = false;
    button.textContent = "Probar conexión";
  }
}

async function deleteAiKey() {
  if (!confirm("¿Eliminar la API key guardada? Las respuestas con IA quedarán desactivadas.")) return;
  try {
    const payload = await api("/api/ai/key", { method: "DELETE" });
    $("#aiApiKey").value = "";
    renderAiStatus(payload.ai);
    showToast("API key de IA eliminada.");
  } catch (error) {
    showToast(error.message, true);
  }
}

async function loadSettings() {
  const payload = await api("/api/settings");
  state.settings = payload.settings;
  state.products = payload.products;
  state.plans = payload.plans;
  state.dicloakRules = payload.dicloakRules || [];
  state.knowledgeBase = payload.knowledgeBase || [];
  state.countryPriceBooks = payload.countryPriceBooks || [];
  state.aiStatus = payload.ai || null;
  state.loadedSections.add("settings");
  setWelcomeEditor(
    "general",
    payload.settings.greetingSequence,
    payload.settings.greetingMessages
  );
  $("#adGreetingRoutingEnabled").checked =
    payload.settings.welcomeRoutingMode !== "general";
  $("#reminderTemplate").value = payload.settings.reminderTemplate || "";
  $("#chargeTemplate").value = payload.settings.chargeTemplate || "";
  $("#chargeStartTime").value = payload.settings.chargeStartTime || "09:00";
  if ($("#reminderStartTime")) {
    $("#reminderStartTime").value =
      payload.settings.reminderStartTime || payload.settings.chargeStartTime || "09:00";
  }
  $("#afkEnabled").checked = Boolean(payload.settings.afkEnabled);
  $("#afkMessage").value = payload.settings.afkMessage || "";
  renderAfkStatus(payload.settings);
  renderAdGreetings();
  renderCountryGreetings();
  $("#aiPeruPayment").value = payload.settings.peruPayment || "";
  $("#aiInternationalPayment").value = payload.settings.internationalPayment || "";
  $("#aiInstructions").value = payload.settings.aiInstructions || "";
  renderAiStatus(payload.ai || {});
  renderKnowledgeBase();
  renderCountryPriceBooks();
  $("#productOptions").innerHTML = [...payload.products, ...payload.plans]
    .map((item) => `<option value="${escapeHtml(item.name)}"></option>`).join("");
}

async function saveSettings() {
  let greetingSequence;
  try {
    greetingSequence = welcomeEditorSequence("general");
  } catch (error) {
    showToast(error.message, true);
    return;
  }
  const button = $("#saveSettingsButton");
  button.disabled = true;
  button.textContent = "Guardando…";
  try {
    const payload = await api("/api/settings", {
      method: "PUT",
      body: {
        inboundMode: "welcome_once",
        welcomeRoutingMode: $("#adGreetingRoutingEnabled").checked
          ? "smart"
          : "general",
        greetingMessages: greetingSequence.map((message) => message.text),
        greetingSequence,
        reminderTemplate: $("#reminderTemplate").value,
        chargeTemplate: $("#chargeTemplate").value,
        chargeStartTime: $("#chargeStartTime").value,
        reminderStartTime: $("#reminderStartTime")
          ? $("#reminderStartTime").value
          : $("#chargeStartTime").value
      }
    });
    state.settings = payload.settings;
    await uploadWelcomeEditorImages("general", "general", button);
    clearWelcomeEditor("general");
    await loadSettings();
    showToast(
      payload.settings.welcomeRoutingMode === "general"
        ? "Bienvenida general activada para todos y mensajes guardados."
        : "Detección por anuncio activada y mensajes guardados."
    );
  } catch (error) {
    await loadSettings().catch(() => undefined);
    showToast(error.message, true);
  } finally {
    button.disabled = false;
    button.textContent = "Guardar cambios";
  }
}

async function saveAfkSettings() {
  const button = $("#saveAfkButton");
  button.disabled = true;
  button.textContent = "Guardando…";
  try {
    const payload = await api("/api/settings", {
      method: "PUT",
      body: {
        afkEnabled: $("#afkEnabled").checked,
        afkMessage: $("#afkMessage").value
      }
    });
    state.settings = payload.settings;
    renderAfkStatus(payload.settings);
    showToast(payload.settings.afkEnabled ? "Modo AFK activado." : "Modo AFK desactivado.");
  } catch (error) {
    showToast(error.message, true);
  } finally {
    button.disabled = false;
    button.textContent = "Guardar modo AFK";
  }
}

function logLabel(type) {
  return {
    incoming: "Mensaje recibido",
    outgoing: "Mensaje enviado",
    welcome: "Bienvenida",
    afk: "Modo AFK",
    whatsapp: "WhatsApp",
    reminder: "Recordatorio",
    charge: "Cobranza",
    command: "Comando",
    "quick-reply": "Respuesta rápida",
    ai: "IA",
    training: "Entrenamiento IA",
    pricing: "Precios por país",
    client: "Cliente",
    authenticator: "Autenticador",
    security: "Seguridad",
    broadcast: "Aviso por servicio",
    error: "Error"
  }[type] || type;
}

function renderLogs(logs, target, compact = false) {
  if (!logs.length) {
    target.innerHTML = `<div class="empty-state compact"><span>No hay actividad todavía.</span></div>`;
    return;
  }
  target.innerHTML = logs.map((log) => `
    <div class="timeline-item">
      <span class="timeline-marker"></span>
      <p><strong>${escapeHtml(logLabel(log.type))}</strong>${compact ? "<br>" : " · "}${escapeHtml(log.message)}</p>
      <time>${escapeHtml(formatRelative(log.createdAt))}</time>
    </div>
  `).join("");
}

async function loadLogs() {
  renderLogs(await api("/api/logs?limit=250"), $("#allLogs"));
  state.loadedSections.add("activity");
}

async function refreshDashboardOnly() {
  const dashboard = await api("/api/dashboard");
  renderDashboard(dashboard);
  renderWhatsApp(dashboard.whatsapp);
}

async function loadUsers() {
  const users = await api("/api/admin/users");
  $("#usersList").innerHTML = users.map(user => `
    <div class="user-account-row">
      <div><strong>${escapeHtml(user.username)}</strong><small>Creado: ${escapeHtml(formatDateTime(user.createdAt))}</small></div>
      <span class="pill ${user.role === "admin" ? "blue" : "green"}">${user.role === "admin" ? "Administrador" : user.role === "dicloak" ? "Ingresos de Dicloak" : "Usuario"}</span>
    </div>`).join("");
}

function bindEvents() {
  $$(`[data-theme-toggle]`).forEach((button) => button.addEventListener("click", toggleTheme));
  $("#loginForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await api("/api/auth/login", { method: "POST", body: {
        username: $("#loginUsername").value, password: $("#loginPassword").value
      } });
      // A full reload clears all previous account data and pending requests.
      window.location.reload();
    } catch (error) {
      showToast(error.message, true);
    }
  });
  $("#logoutButton").addEventListener("click", async () => {
    await api("/api/auth/logout", { method: "POST" });
    window.location.reload();
  });
  $("#createUserForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = $("#createUserButton");
    button.disabled = true;
    try {
      const user = await api("/api/admin/users", { method: "POST", body: {
        username: $("#newUsername").value, password: $("#newUserPassword").value
      } });
      $("#createUserForm").reset();
      await loadUsers();
      showToast(`Usuario ${user.username} creado. Ya puede iniciar sesión y conectar su WhatsApp.`);
    } catch (error) { showToast(error.message, true); }
    finally { button.disabled = false; }
  });
  $$(".nav-button").forEach((button) => button.addEventListener("click", () => navigate(button.dataset.section)));
  $$("[data-go]").forEach((button) => button.addEventListener("click", () => navigate(button.dataset.go)));
  $("#mobileMenu").addEventListener("click", () => setSidebarOpen(!$(".sidebar").classList.contains("open")));
  $("#sidebarBackdrop").addEventListener("click", () => setSidebarOpen(false));
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && $(".sidebar").classList.contains("open")) setSidebarOpen(false);
  });
  $("#restartWaButton").addEventListener("click", async () => {
    try {
      await api("/api/whatsapp/restart", { method: "POST" });
      showToast("WhatsApp se está reiniciando.");
      setTimeout(refreshWhatsAppStatus, 1500);
    } catch (error) { showToast(error.message, true); }
  });
  $("#recoverWaButton").addEventListener("click", async () => {
    try {
      await api("/api/whatsapp/recover", { method: "POST" });
      showToast("Estamos completando la conexión. Espera unos segundos.");
      setTimeout(refreshWhatsAppStatus, 1500);
    } catch (error) { showToast(error.message, true); }
  });
  $("#resetWaButton").addEventListener("click", async () => {
    if (!confirm("Se cerrará únicamente la sesión de WhatsApp y se generará un QR nuevo. Tus clientes, planes y mensajes no se eliminarán. ¿Continuar?")) return;
    const button = $("#resetWaButton");
    button.disabled = true;
    button.textContent = "Cerrando sesión…";
    try {
      const result = await api("/api/whatsapp/reset", { method: "POST" });
      if (result.status) renderWhatsApp(result.status);
      showToast(result.message || "Sesión cerrada. Esperando QR nuevo.");
      for (const delay of [500, 1500, 3000, 6000]) {
        setTimeout(refreshWhatsAppStatus, delay);
      }
    } catch (error) {
      showToast(error.message, true);
    } finally {
      button.disabled = false;
      button.textContent = "Cerrar sesión";
    }
  });
  $("#restartDicloakBotButton")?.addEventListener("click", async () => {
    try { await api("/api/dicloak-bot/restart", { method: "POST" }); showToast("El Bot Dicloak se está reiniciando."); setTimeout(refreshDicloakBotStatus, 1500); }
    catch (error) { showToast(error.message, true); }
  });
  $("#resetDicloakBotButton")?.addEventListener("click", async () => {
    if (!confirm("Se cerrará únicamente la sesión del Bot Dicloak y se generará un QR nuevo. ¿Continuar?")) return;
    const button = $("#resetDicloakBotButton"); button.disabled = true;
    try { const result = await api("/api/dicloak-bot/reset", { method: "POST" }); if (result.status) renderDicloakBotStatus(result.status); showToast(result.message || "QR nuevo en preparación."); [500, 1500, 3000, 6000].forEach((delay) => setTimeout(refreshDicloakBotStatus, delay)); }
    catch (error) { showToast(error.message, true); }
    finally { button.disabled = false; }
  });
  $("#newClientButton").addEventListener("click", () => openClientDialog());
  $("#openClientBroadcastButton").addEventListener(
    "click",
    openClientBroadcastDialog
  );
  $("#clientBroadcastForm").addEventListener("submit", sendClientBroadcast);
  $$(".client-broadcast-close").forEach((button) =>
    button.addEventListener("click", () => $("#clientBroadcastDialog").close())
  );
  $("#clientBroadcastProduct").addEventListener("change", () => {
    populateClientBroadcastPrices();
    updateClientBroadcastPreview();
  });
  $("#clientBroadcastPrice").addEventListener(
    "change",
    updateClientBroadcastPreview
  );
  $("#newAuthenticatorButton").addEventListener("click", () =>
    openAuthenticatorDialog()
  );
  $("#authenticatorUsageButton").addEventListener("click", () =>
    openAuthenticatorUsageDialog()
  );
  $$("[data-authenticator-new]").forEach((button) =>
    button.addEventListener("click", () => openAuthenticatorDialog())
  );
  $("#refreshAuthenticatorButton").addEventListener("click", async () => {
    try {
      await loadAuthenticator();
      showToast("Códigos 2FA actualizados.");
    } catch (error) {
      showToast(error.message, true);
    }
  });
  $("#authenticatorSearch").addEventListener("input", renderAuthenticator);
  $("#authenticatorForm").addEventListener("submit", saveAuthenticator);
  $("#authenticatorName").addEventListener("input", () => {
    const commandInput = $("#authenticatorCommand");
    if (
      $("#authenticatorId").value ||
      commandInput.dataset.manual === "true"
    ) {
      return;
    }
    commandInput.value = deriveAuthenticatorCommand(
      $("#authenticatorName").value
    );
  });
  $("#authenticatorCommand").addEventListener("input", () => {
    $("#authenticatorCommand").dataset.manual = "true";
  });
  $$(".authenticator-close").forEach((button) =>
    button.addEventListener("click", () => $("#authenticatorDialog").close())
  );
  $("#toggleAuthenticatorSecret").addEventListener("click", () => {
    const input = $("#authenticatorSecret");
    const showing = input.type === "text";
    input.type = showing ? "password" : "text";
    $("#toggleAuthenticatorSecret").textContent = showing ? "Mostrar" : "Ocultar";
    $("#toggleAuthenticatorSecret").setAttribute(
      "aria-label",
      showing ? "Mostrar clave secreta" : "Ocultar clave secreta"
    );
  });
  $("#authenticatorGrid").addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-auth-action]");
    if (!button) return;
    const account = state.authenticatorAccounts.find(
      (item) => item.id === button.dataset.id
    );
    if (!account) return;

    if (button.dataset.authAction === "copy") {
      try {
        await copyTextToClipboard(account.code);
        showToast(`Código de ${account.service} copiado.`);
      } catch (error) {
        showToast(error.message, true);
      }
      return;
    }

    if (button.dataset.authAction === "copy-command") {
      try {
        await copyTextToClipboard(account.command);
        showToast(`Comando ${account.command} copiado.`);
      } catch (error) {
        showToast(error.message, true);
      }
      return;
    }

    if (button.dataset.authAction === "access") {
      await openAccessDialog(account);
      return;
    }

    if (button.dataset.authAction === "usage") {
      await openAuthenticatorUsageDialog(account);
      return;
    }

    if (button.dataset.authAction === "edit") {
      openAuthenticatorDialog(account);
      return;
    }

    if (button.dataset.authAction === "delete") {
      if (
        !confirm(
          `¿Eliminar la cuenta 2FA “${account.name}” de ${account.service}? Esta acción elimina su clave cifrada del Autenticador.`
        )
      ) {
        return;
      }
      try {
        await api(`/api/authenticator/${account.id}`, { method: "DELETE" });
        await loadAuthenticator({ silent: true });
        showToast("Cuenta 2FA eliminada.");
      } catch (error) {
        showToast(error.message, true);
      }
    }
  });
  $("#lookupForm").addEventListener("submit", lookupClient);
  $("#lookupResults").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-lookup-edit]");
    if (!button) return;
    const client = state.lookupClients.find((item) => item.id === button.dataset.lookupEdit);
    if (!client) return;
    navigate("clients");
    openClientDialog(client);
  });
  $("#clientForm").addEventListener("submit", saveClient);
  bindDeviceLimit("client");
  bindDeviceLimit("access");
  $("#renewForm").addEventListener("submit", saveRenewal);
  $$(".dialog-close").forEach((button) => button.addEventListener("click", () => $("#clientDialog").close()));
  $$(".renew-close").forEach((button) => button.addEventListener("click", () => $("#renewDialog").close()));
  $$(".whatsapp-copy-close").forEach((button) =>
    button.addEventListener("click", () => $("#copyWhatsappDialog").close())
  );
  $("#copyWhatsappPhoneButton").addEventListener("click", async (event) => {
    const value = event.currentTarget.dataset.copyValue;
    try {
      await copyPhoneToClipboard(value);
      showToast(`Número ${value} copiado.`);
    } catch (error) {
      showToast(error.message, true);
    }
  });
  $("#copyWhatsappUsernameButton").addEventListener("click", async (event) => {
    const value = event.currentTarget.dataset.copyValue;
    try {
      await copyTextToClipboard(value);
      showToast(`${value} copiado.`);
    } catch (error) {
      showToast(error.message, true);
    }
  });
  $("#refreshWhatsappUsernameButton").addEventListener("click", () => {
    if (state.copyWhatsappClientId) {
      void refreshCopyWhatsappIdentity(state.copyWhatsappClientId);
    }
  });
  $("#clientSearch").addEventListener("input", renderClients);
  $("#clientStatusFilter").addEventListener("change", renderClients);
  $("#clientStartDate").addEventListener("change", () => {
    if ($("#clientStartDate").value) $("#clientExpiryDate").value = addMonths($("#clientStartDate").value, $("#clientTermMonths").value);
  });
  $("#clientTermMonths").addEventListener("change", () => {
    if ($("#clientStartDate").value) $("#clientExpiryDate").value = addMonths($("#clientStartDate").value, $("#clientTermMonths").value);
  });
  $("#clientsTable").addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-action]");
    if (!button) return;
    const client = state.clients.find((item) => item.id === button.dataset.id);
    if (!client) return;
    if (button.dataset.action === "copy-phone") {
      openCopyWhatsappDialog(client);
      return;
    }
    if (button.dataset.action === "edit") openClientDialog(client);
    if (button.dataset.action === "renew") openRenewDialog(client);
    if (button.dataset.action === "delete-record") {
      if (!confirm(`¿Eliminar solo el registro “${client.product}” del contacto ${client.whatsapp}? Esta acción no elimina sus otras compras.`)) return;
      try {
        await api(`/api/clients/${client.id}`, { method: "DELETE" });
        await Promise.all([loadClients(), refreshDashboardOnly()]);
        showToast("Registro eliminado. La copia automática conserva el estado anterior.");
      } catch (error) { showToast(error.message, true); }
      return;
    }
    if (button.dataset.action === "delete-client") {
      const identityKey = clientIdentityKey(client);
      const purchases = state.clients.filter((item) => clientIdentityKey(item) === identityKey).length;
      if (!confirm(`¿Eliminar por completo al contacto ${client.whatsapp} y sus ${purchases} compra${purchases === 1 ? "" : "s"}? Esta acción elimina todos sus registros.`)) return;
      try {
        const result = await api(`/api/clients/by-phone/${encodeURIComponent(client.whatsapp)}`, { method: "DELETE" });
        await Promise.all([loadClients(), refreshDashboardOnly()]);
        showToast(`Cliente eliminado: ${result.deleted} registro${result.deleted === 1 ? "" : "s"}.`);
      } catch (error) { showToast(error.message, true); }
      return;
    }
    if (button.dataset.action === "remind") {
      try {
        await api(`/api/clients/${client.id}/reminder`, { method: "POST" });
        showToast(`Recordatorio enviado a ${client.name}.`);
        await loadClients();
      } catch (error) { showToast(error.message, true); }
    }
    if (button.dataset.action === "charge") {
      if (!confirm(`¿Enviar ahora el mensaje de cobranza a ${client.name}?`)) return;
      try {
        await api(`/api/clients/${client.id}/charge`, { method: "POST" });
        showToast(`Cobranza enviada a ${client.name}.`);
        await loadClients();
      } catch (error) { showToast(error.message, true); }
    }
  });
  $("#restoreBackupButton").addEventListener("click", () => {
    $("#restoreBackupInput").value = "";
    $("#restoreBackupInput").click();
  });
  $("#restoreBackupInput").addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (!confirm("Restaurar este respaldo reemplazará la base actual de clientes y configuración. La sesión de WhatsApp no se modifica. ¿Continuar?")) return;
    const button = $("#restoreBackupButton");
    button.disabled = true;
    button.textContent = "Restaurando…";
    try {
      const snapshot = JSON.parse(await file.text());
      const result = await api("/api/backup/restore", {
        method: "POST",
        body: snapshot
      });
      await refreshAll();
      showToast(`Respaldo restaurado: ${result.clients} cliente${result.clients === 1 ? "" : "s"}.`);
    } catch (error) {
      showToast(error instanceof SyntaxError ? "El archivo no contiene un JSON válido." : error.message, true);
    } finally {
      button.disabled = false;
      button.textContent = "Restaurar respaldo JSON";
    }
  });
  $("#saveSettingsButton").addEventListener("click", saveSettings);
  $("#saveAiButton").addEventListener("click", saveAiSettings);
  $("#testAiButton").addEventListener("click", testAiConnection);
  $("#deleteAiKeyButton").addEventListener("click", deleteAiKey);
  $("#aiProviderSelect").addEventListener("change", () => {
    const provider = $("#aiProviderSelect").value === "claude" ? "claude" : "gemini";
    const providerChanged = provider !== state.aiStatus?.provider;
    renderAiProviderFields(provider, { resetModel: providerChanged });
    if (providerChanged) {
      $("#aiApiKey").value = "";
      $("#aiReplyEnabled").checked = false;
      $("#aiPaymentRecognitionEnabled").checked = provider === "claude";
      $("#deleteAiKeyButton").classList.add("hidden");
      $("#aiKeyHelp").textContent = "Pega una clave del nuevo proveedor para guardar el cambio.";
    }
  });
  $("#toggleAiKeyButton").addEventListener("click", () => {
    const field = $("#aiApiKey");
    const button = $("#toggleAiKeyButton");
    const visible = field.type === "password";
    field.type = visible ? "text" : "password";
    button.textContent = visible ? "Ocultar" : "Mostrar";
    button.setAttribute("aria-pressed", String(visible));
    field.focus();
  });
  $("#addKnowledgeButton").addEventListener("click", () => addKnowledgeEntry());
  $("#countryPriceBookList").addEventListener("change", (event) => {
    if (!event.target.matches("[data-price-book-enabled]")) return;
    const card = event.target.closest(".country-price-book");
    const status = card?.querySelector("summary .pill");
    if (!status) return;
    status.textContent = event.target.checked ? "Activa" : "Desactivada";
    status.className = `pill ${event.target.checked ? "green" : "red"}`;
  });
  $("#knowledgeList").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-knowledge-remove]");
    if (!button) return;
    const cards = $$(".knowledge-card", $("#knowledgeList"));
    const card = button.closest(".knowledge-card");
    const index = cards.indexOf(card);
    state.knowledgeBase = knowledgeFromForm();
    if (index >= 0) state.knowledgeBase.splice(index, 1);
    renderKnowledgeBase();
  });
  $("#knowledgeList").addEventListener("input", (event) => {
    if (!event.target.matches("[data-knowledge-title]")) return;
    const heading = event.target.closest(".knowledge-card")?.querySelector(".knowledge-card-heading strong");
    if (heading) heading.textContent = event.target.value.trim() || "Nueva respuesta";
  });
  $("#adGreetingRoutingEnabled").addEventListener(
    "change",
    renderWelcomeRouting
  );
  $("#newAdGreetingButton").addEventListener("click", () =>
    openAdGreetingDialog()
  );
  $$('[data-ad-greeting-new]').forEach((button) =>
    button.addEventListener("click", () => openAdGreetingDialog())
  );
  $("#adGreetingForm").addEventListener("submit", saveAdGreeting);
  $$(".ad-greeting-close").forEach((button) =>
    button.addEventListener("click", () => {
      clearWelcomeEditor("ad");
      $("#adGreetingDialog").close();
    })
  );
  $("#adGreetingDialog").addEventListener("close", () =>
    clearWelcomeEditor("ad")
  );
  $("#addAdGreetingMessage").addEventListener("click", () =>
    addWelcomeEditorMessage("ad")
  );
  $("#adGreetingGrid").addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-ad-greeting-action]");
    if (!button) return;
    const profile = adGreetings().find((item) => item.id === button.dataset.id);
    if (!profile) return;
    if (button.dataset.adGreetingAction === "edit") {
      openAdGreetingDialog(profile);
      return;
    }
    if (button.dataset.adGreetingAction === "delete") {
      await deleteAdGreeting(profile);
    }
  });
  $("#newCountryGreetingButton").addEventListener("click", () =>
    openCountryGreetingDialog()
  );
  $$('[data-country-greeting-new]').forEach((button) =>
    button.addEventListener("click", () => openCountryGreetingDialog())
  );
  $("#countryGreetingForm").addEventListener("submit", saveCountryGreeting);
  $$(".country-greeting-close").forEach((button) =>
    button.addEventListener("click", () => {
      clearWelcomeEditor("country");
      $("#countryGreetingDialog").close();
    })
  );
  $("#countryGreetingDialog").addEventListener("close", () =>
    clearWelcomeEditor("country")
  );
  $("#addCountryGreetingMessage").addEventListener("click", () =>
    addWelcomeEditorMessage("country")
  );
  $("#countryGreetingCountry").addEventListener(
    "input",
    applyCountryGreetingPreset
  );
  $("#countryGreetingCallingCode").addEventListener("blur", () => {
    $("#countryGreetingCallingCode").value = normalizeCallingCodeInput(
      $("#countryGreetingCallingCode").value
    );
  });
  $("#countryGreetingGrid").addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-country-greeting-action]");
    if (!button) return;
    const profile = countryGreetings().find(
      (item) => item.id === button.dataset.id
    );
    if (!profile) return;
    if (button.dataset.countryGreetingAction === "edit") {
      openCountryGreetingDialog(profile);
      return;
    }
    if (button.dataset.countryGreetingAction === "delete") {
      await deleteCountryGreeting(profile);
    }
  });
  $("#addGeneralGreetingMessage").addEventListener("click", () =>
    addWelcomeEditorMessage("general")
  );
  for (const kind of ["general", "country", "ad"]) {
    const container = $(WELCOME_EDITOR_CONTAINERS[kind]);
    container.addEventListener("input", (event) =>
      handleWelcomeEditorInput(kind, event)
    );
    container.addEventListener("change", (event) =>
      handleWelcomeEditorFile(kind, event)
    );
    container.addEventListener("click", (event) =>
      handleWelcomeEditorAction(kind, event)
    );
  }
  $("#saveAfkButton").addEventListener("click", saveAfkSettings);
  $("#afkEnabled").addEventListener("change", () => {
    renderAfkStatus({ ...state.settings, afkEnabled: $("#afkEnabled").checked });
  });
  $("#chargeTodayButton").addEventListener("click", async () => {
    if (!confirm("Se enviará la cobranza a todos los clientes activos que vencen hoy y que todavía no fueron cobrados. ¿Continuar?")) return;
    const button = $("#chargeTodayButton");
    button.disabled = true;
    button.textContent = "Enviando cobranzas…";
    try {
      const result = await api("/api/clients/charge-due-today", { method: "POST" });
      const errorText = result.errors.length ? ` ${result.errors.length} no pudieron enviarse.` : "";
      showToast(
        result.totalDue === 0
          ? "No hay clientes que venzan hoy."
          : `${result.sent} cobranza${result.sent === 1 ? "" : "s"} enviada${result.sent === 1 ? "" : "s"}. ${result.alreadyCharged} ya estaba${result.alreadyCharged === 1 ? "" : "n"} cobrada${result.alreadyCharged === 1 ? "" : "s"}.${errorText}`,
        result.errors.length > 0
      );
      await Promise.all([loadClients(), refreshDashboardOnly()]);
    } catch (error) {
      showToast(error.message, true);
    } finally {
      button.disabled = false;
      button.textContent = "Cobrar a los que vencen hoy";
    }
  });
  $("#runSchedulerButton").addEventListener("click", async () => {
    const button = $("#runSchedulerButton");
    button.disabled = true;
    button.textContent = "Procesando…";
    try {
      const result = await api("/api/scheduler/run", { method: "POST" });
      showToast(
        result.skipped
          ? "WhatsApp debe estar conectado para procesar vencimientos."
          : `${result.sent} mensaje${result.sent === 1 ? "" : "s"} enviado${result.sent === 1 ? "" : "s"}.`
      );
      await Promise.all([loadClients(), refreshDashboardOnly()]);
    } catch (error) {
      showToast(error.message, true);
    } finally {
      button.disabled = false;
      button.textContent = "Procesar vencimientos";
    }
  });
  $("#refreshLogsButton").addEventListener("click", loadLogs);

  $("#newQuickReplyButton").addEventListener("click", () =>
    openQuickReplyDialog()
  );
  $$('[data-quick-reply-new]').forEach((button) =>
    button.addEventListener("click", () => openQuickReplyDialog())
  );
  $("#refreshQuickRepliesButton").addEventListener("click", async () => {
    try {
      await loadQuickReplies();
      showToast("Respuestas rápidas actualizadas.");
    } catch (error) {
      showToast(error.message, true);
    }
  });
  $("#quickReplySearch").addEventListener("input", renderQuickReplies);
  $("#quickReplyForm").addEventListener("submit", saveQuickReply);
  $("#quickReplyName").addEventListener("input", () => {
    const commandInput = $("#quickReplyCommand");
    if ($("#quickReplyId").value || commandInput.dataset.manual === "true") return;
    commandInput.value = normalizeQuickReplyCommandInput(
      $("#quickReplyName").value
    );
  });
  $("#quickReplyCommand").addEventListener("input", () => {
    $("#quickReplyCommand").dataset.manual = "true";
  });
  $$(".quick-reply-close").forEach((button) =>
    button.addEventListener("click", closeQuickReplyDialog)
  );
  $("#quickReplyImages").addEventListener("change", (event) =>
    addQuickReplyFiles(event.target.files)
  );
  $("#quickReplyPendingImages").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-pending-image-delete]");
    if (!button) return;
    const index = Number(button.dataset.pendingImageDelete);
    const [deleted] = state.quickReplyPendingFiles.splice(index, 1);
    if (deleted?.url) URL.revokeObjectURL(deleted.url);
    renderQuickReplyImages();
  });
  $("#quickReplyExistingImages").addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-existing-image-delete]");
    const reply = currentQuickReply();
    if (!button || !reply) return;
    if (!confirm("¿Eliminar esta imagen de la secuencia?")) return;
    button.disabled = true;
    try {
      await api(
        `/api/quick-replies/${encodeURIComponent(reply.id)}/images/${encodeURIComponent(button.dataset.existingImageDelete)}`,
        { method: "DELETE" }
      );
      await loadQuickReplies();
      renderQuickReplyImages();
      const refreshed = currentQuickReply();
      if (refreshed && !refreshed.images.length) {
        $("#quickReplyEnabled").checked = false;
      }
      showToast("Imagen eliminada de la secuencia.");
    } catch (error) {
      showToast(error.message, true);
    } finally {
      button.disabled = false;
    }
  });
  $("#addQuickReplyTextButton").addEventListener("click", () => {
    const values = quickReplyTextValues();
    if (values.length >= 10) {
      showToast("Puedes agregar hasta 10 mensajes de texto.", true);
      return;
    }
    renderQuickReplyTextRows([...values, ""]);
    $$('textarea[data-quick-reply-text]').at(-1)?.focus();
  });
  $("#quickReplyTexts").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-quick-text-action]");
    if (!button) return;
    const values = quickReplyTextValues();
    const index = Number(button.dataset.index);
    const action = button.dataset.quickTextAction;
    if (action === "remove" && values.length > 1) values.splice(index, 1);
    if (action === "up" && index > 0) {
      [values[index - 1], values[index]] = [values[index], values[index - 1]];
    }
    if (action === "down" && index < values.length - 1) {
      [values[index + 1], values[index]] = [values[index], values[index + 1]];
    }
    renderQuickReplyTextRows(values);
  });
  $("#quickReplyGrid").addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-quick-reply-action]");
    if (!button) return;
    const item = state.quickReplies.find((entry) => entry.id === button.dataset.id);
    if (!item) return;
    const action = button.dataset.quickReplyAction;
    if (action === "copy") {
      try {
        await copyTextToClipboard(item.command);
        showToast(`Comando ${item.command} copiado.`);
      } catch (error) {
        showToast(error.message, true);
      }
      return;
    }
    if (action === "edit") {
      openQuickReplyDialog(item);
      return;
    }
    if (action === "delete") {
      if (!confirm(`¿Eliminar la respuesta “${item.name}” y todas sus imágenes?`)) return;
      try {
        await api(`/api/quick-replies/${encodeURIComponent(item.id)}`, {
          method: "DELETE"
        });
        await loadQuickReplies();
        showToast("Respuesta rápida eliminada.");
      } catch (error) {
        showToast(error.message, true);
      }
    }
  });

  $("#newCatalogButton").addEventListener("click", () => openCatalogDialog());
  $$("[data-catalog-new]").forEach((button) =>
    button.addEventListener("click", () => openCatalogDialog())
  );
  $("#refreshCatalogButton").addEventListener("click", async () => {
    try {
      await loadCatalog();
      showToast("Catálogo actualizado.");
    } catch (error) {
      showToast(error.message, true);
    }
  });
  $("#catalogSearch").addEventListener("input", renderCatalog);
  $("#catalogForm").addEventListener("submit", saveCatalogItem);
  $("#catalogName").addEventListener("input", () => {
    const commandInput = $("#catalogCommand");
    if ($("#catalogItemId").value || commandInput.dataset.manual === "true") return;
    commandInput.value = normalizeCommandInput($("#catalogName").value);
  });
  $("#catalogCommand").addEventListener("input", () => {
    $("#catalogCommand").dataset.manual = "true";
  });
  $$(".catalog-close").forEach((button) =>
    button.addEventListener("click", () => $("#catalogDialog").close())
  );
  $("#catalogGrid").addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-catalog-action]");
    if (!button) return;
    const item = state.catalog.find((entry) => entry.id === button.dataset.id);
    if (!item) return;
    const action = button.dataset.catalogAction;
    if (action === "copy") {
      try {
        await copyTextToClipboard(item.command);
        showToast(`Comando ${item.command} copiado.`);
      } catch (error) {
        showToast(error.message, true);
      }
      return;
    }
    if (action === "edit") {
      openCatalogDialog(item);
      return;
    }
    if (action === "delete") {
      if (!confirm(`¿Eliminar “${item.name}” del catálogo?`)) return;
      try {
        await api(`/api/catalog/${item.id}`, { method: "DELETE" });
        await loadCatalog();
        showToast("Producto eliminado.");
      } catch (error) {
        showToast(error.message, true);
      }
    }
  });

  $("#accessForm").addEventListener("submit", saveAccess);
  $$(".authenticator-usage-close").forEach((button) =>
    button.addEventListener("click", () => $("#authenticatorUsageDialog").close())
  );
  $$(".access-close").forEach((button) =>
    button.addEventListener("click", () => $("#accessDialog").close())
  );
  $("#accessCancelEditButton").addEventListener("click", resetAccessForm);
  $("#accessList").addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-access-action]");
    if (!button) return;
    const entry = state.accessEntries.find((item) => item.id === button.dataset.id);
    if (!entry) return;
    if (button.dataset.accessAction === "edit") {
      $("#accessId").value = entry.id;
      $("#accessName").value = entry.name || "";
      $("#accessWhatsapp").value = entry.whatsapp || "";
      $("#accessExpiresAt").value = entry.expiresAt || "";
      $("#accessDailyLimit").value = entry.dailyLimit || "";
      setDeviceLimit("access", entry.maxSessions);
      $("#accessClientId").value = entry.clientId || "";
      $("#accessNotes").value = entry.notes || "";
      $("#accessActive").checked = entry.active !== false;
      $("#saveAccessButton").textContent = "Guardar cambios";
      $("#accessCancelEditButton").classList.remove("hidden");
      return;
    }
    if (button.dataset.accessAction === "delete") {
      if (!confirm(`¿Quitar el acceso de ${entry.name || entry.whatsapp}?`)) return;
      try {
        await api(`/api/authenticator/access/${entry.id}`, { method: "DELETE" });
        await loadAccess(state.accessAccountId);
        showToast("Acceso revocado.");
      } catch (error) {
        showToast(error.message, true);
      }
    }
  });
}

async function init() {
  applyTheme(preferredTheme());
  bindEvents();
  const date = new Intl.DateTimeFormat("es-PE", { dateStyle: "full" }).format(new Date());
  $("#clockText").textContent = date.charAt(0).toUpperCase() + date.slice(1);
  try {
    const session = await api("/api/auth/session");
    if (session.authenticated) await showApp(session.user);
    else showLogin();
  } catch (error) {
    showToast(error.message, true);
  } finally {
    requestAnimationFrame(() => document.body.classList.add("ui-ready"));
  }
}

document.addEventListener("DOMContentLoaded", init);

/* V4.9.3 — mejoras visuales (sin lógica de negocio) */
(() => {
  const toggle = document.getElementById("togglePassword");
  const field = document.getElementById("loginPassword");
  if (toggle && field) {
    toggle.addEventListener("click", () => {
      const show = field.type === "password";
      field.type = show ? "text" : "password";
      toggle.textContent = show ? "Ocultar" : "Mostrar";
      toggle.setAttribute("aria-pressed", String(show));
      toggle.setAttribute("aria-label", show ? "Ocultar contraseña" : "Mostrar contraseña");
      field.focus();
    });
  }
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    const sidebar = document.querySelector(".sidebar");
    if (sidebar && sidebar.classList.contains("open")) {
      sidebar.classList.remove("open");
      document.getElementById("sidebarBackdrop")?.classList.remove("visible");
      document.getElementById("mobileMenu")?.setAttribute("aria-expanded", "false");
    }
  });
})();
