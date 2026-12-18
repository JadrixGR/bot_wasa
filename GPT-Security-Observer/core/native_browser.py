"""Perfiles de Chrome normales y lectura de accesibilidad de Windows.

No abre puertos de depuración, no modifica indicadores del navegador ni resuelve
desafíos de seguridad. Solo actúa sobre procesos iniciados para sus propios perfiles.
"""
import os
import re
import subprocess
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit, parse_qs
from .browser_provider import BrowserProvider
from .session_parser import parse_sessions, SESSION_URL
from .recovery import Recovery
from .security import InstanceLock
from .session_revoker import SessionRevoker
from .background_window import WindowBackground, CHROME_BACKGROUND_ARGUMENTS
from .browser_health import BrowserHealth, LoadGate, memory_status, window_failure
from .repository import utc_now, utc


def chrome_executable():
    import winreg
    for hive in [winreg.HKEY_CURRENT_USER,winreg.HKEY_LOCAL_MACHINE]:
        try:
            with winreg.OpenKey(hive,r"Software\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe") as key:
                result=Path(winreg.QueryValueEx(key,"")[0])
                if result.is_file():return result
        except OSError:pass
    for base in [os.environ.get("PROGRAMFILES"),os.environ.get("PROGRAMFILES(X86)"),os.environ.get("LOCALAPPDATA")]:
        if base:
            candidate=Path(base)/"Google"/"Chrome"/"Application"/"chrome.exe"
            if candidate.is_file():return candidate
    raise RuntimeError("Instala Google Chrome desde su sitio oficial")


def page_url(document):
    # Use the document URL, never an address bar value that can be edited.
    try:return str(document.iface_value.CurrentValue)
    except Exception:
        try:return str(document.legacy_properties().get("Value", ""))
        except Exception:return ""


def enter_gradually(field, value, is_current, pause=time.sleep):
    """Entrada gradual sobre el campo vinculado, sin teclado global ni portapapeles."""
    for length in range(1, len(value) + 1):
        if not is_current():
            raise RuntimeError("El formulario cambió durante la entrada")
        field.iface_value.SetValue(value[:length])
        pause(0.12)


def document_identity(document):
    try:
        identity = tuple(document.element_info.runtime_id)
        return identity if identity and all(isinstance(part, int) for part in identity) else None
    except Exception:
        return None


def expired_session_login_target(document):
    """Recognize only the official expired-session dialog on known settings pages."""
    try:
        url = urlsplit(page_url(document))
        if url.scheme != "https" or url.netloc != "chatgpt.com" or url.path not in {
            "/settings/general-settings", "/settings/security"
        }:
            return None
        identity = document_identity(document)
        if not identity:
            return None
        texts = document.descendants(control_type="Text")
        content = "\n".join(node.window_text() for node in texts)
        if re.search(r"Verifique que es un ser humano|Verify you are human|Un momento|Just a moment", content + document.window_text(), re.I):
            return None
        title = r"Your session has expired|Tu sesi[oó]n (?:ha expirado|ha caducado)"
        instruction = r"Please log in again to continue\.?|(?:Por favor,? )?[Vv]uelve a iniciar sesi[oó]n para continuar\.?"
        headings = [node for node in texts if re.fullmatch(title, node.window_text().strip(), re.I)]
        if len(headings) != 1:
            return None
        # Follow the heading's own ancestry, and prove it stays inside this
        # document before considering any button. Dialogs may be Groups or Panes.
        ancestors, parent = [], headings[0].parent()
        for _ in range(12):
            if document_identity(parent) == identity:
                break
            if parent.element_info.control_type == "Document":
                return None
            ancestors.append(parent)
            parent = parent.parent()
        else:
            return None
        for scope in ancestors:
            scoped_texts = [node.window_text().strip() for node in scope.descendants(control_type="Text")]
            if not any(re.fullmatch(instruction, text, re.I) for text in scoped_texts):
                continue
            if any(text and not re.fullmatch(f"{title}|{instruction}|Log in|Iniciar sesi[oó]n|!", text, re.I)
                   for text in scoped_texts):
                return None
            buttons = scope.descendants(control_type="Button")
            if not buttons:
                continue
            if len(buttons) == 1 and not scope.descendants(control_type="Edit"):
                button = buttons[0]
                if button.is_enabled() and re.fullmatch(r"Log in|Iniciar sesi[oó]n", (button.element_info.name or "").strip(), re.I):
                    return button
            # Stop once the dialog includes an action, or unrelated page text.
            # Never climb past it to a different page-level login button.
            return None
    except Exception:
        # A changing accessibility tree is not permission to act on stale UI.
        return None
    return None


def safe_startup_error(error):
    """Describe an initialization failure without exception text or local secrets."""
    kind = re.sub(r"[^A-Za-z0-9_]", "", type(error).__name__)[:32] or "Error"
    if isinstance(error, ImportError):
        module = getattr(error, "name", None)
        if isinstance(module, str) and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_.]{0,119}", module):
            # Bound each component as well as the whole name. Generated COM
            # module names can be long; no arbitrary exception message is logged.
            module = ".".join(part[:28] for part in module.split(".")[:5])[:48]
            return f"{kind}: no se pudo importar {module}"
        return f"{kind}: fallo de importación"
    code = getattr(error, "winerror", None)
    if not isinstance(code, int):
        code = getattr(error, "hresult", None)
    if isinstance(code, int) and -(2 ** 31) <= code < 2 ** 32:
        return f"{kind}: código Windows {code & 0xffffffff:#010x}"
    return kind


PAYMENT_REVIEW_HEADING = r"Review (?:your )?payment method[.!]?|Revis(?:a|ar) (?:tu |el )?m[eé]todo de pago[.!]?"
PAYMENT_RENEWAL_HEADING = r"Plus plan failed to renew[.!]?|(?:No se pudo|No pudimos) renovar (?:el |tu )?plan Plus[.!]?"
PAYMENT_DECLINED_BODY = r"(?:Your )?renewal payment (?:was|has been) declined|(?:El |Tu )?pago de renovaci[oó]n (?:fue|ha sido) rechazado"
PAYMENT_NOTICE_HEADING = (r"(?:Please )?Update (?:your )?payment(?: method| details| information)?[.!]?|"
                          r"Actualiz(?:a|ar) (?:tu |el |la )?(?:m[eé]todo de |informaci[oó]n de )?pago[.!]?|"
                          r"(?:Your )?payment (?:failed|was unsuccessful|could not be processed)[.!]?|"
                          r"(?:We (?:couldn't|could not) process your payment)[.!]?|"
                          r"(?:No (?:pudimos|se pudo) procesar (?:tu|el) pago|Tu pago ha fallado)[.!]?|"
                          + PAYMENT_REVIEW_HEADING)


def payment_notice_heading(document):
    """Recognize the notice independently of whether a safe close is available."""
    try:
        url = urlsplit(page_url(document))
        if url.scheme != "https" or url.netloc != "chatgpt.com" or url.path not in {
            "/settings/general-settings", "/settings/security"
        }:
            return None
        identity = document_identity(document)
        if not identity:
            return None
        texts = document.descendants(control_type="Text")
        content = "\n".join(node.window_text() for node in texts)
        if re.search(r"Verify you are human|Verifique que es un ser humano|Just a moment|Un momento", content + document.window_text(), re.I):
            return None
        headings = [node for node in texts if re.fullmatch(PAYMENT_NOTICE_HEADING, node.window_text().strip(), re.I)]
        # The review modal also contains "Plus plan failed to renew" as a
        # subtitle. Prefer its outer title; only use the failure title when
        # there is no review/update title. This handles both observed layouts.
        if not headings:
            headings = [node for node in texts if re.fullmatch(PAYMENT_RENEWAL_HEADING, node.window_text().strip(), re.I)]
        return headings[0] if len(headings) == 1 else None
    except Exception:
        return None


def payment_notice_target(document):
    """Find a named dismiss action within the notice, never a payment action."""
    try:
        title = payment_notice_heading(document)
        if title is None:
            return None
        identity = document_identity(document)
        review = bool(re.fullmatch(PAYMENT_REVIEW_HEADING, title.window_text().strip(), re.I))
        declined = bool(re.fullmatch(PAYMENT_RENEWAL_HEADING, title.window_text().strip(), re.I))
        ancestors, parent = [], title.parent()
        for _ in range(12):
            if document_identity(parent) == identity:
                break
            if parent.element_info.control_type == "Document":
                return None
            ancestors.append(parent)
            parent = parent.parent()
        else:
            return None
        dismiss = r"Close(?: dialog| modal)?|Dismiss|Not now|Maybe later|Remind me later|Later|Cerrar(?: di[aá]logo| ventana)?|Descartar|Ahora no|M[aá]s tarde|Record[aá]rmelo m[aá]s tarde|En otro momento"
        payment = r"Update (?:your )?payment(?: method| details| information)?|Actualiz(?:a|ar) (?:tu |el |la )?(?:m[eé]todo de |informaci[oó]n de )?pago"
        for scope in ancestors:
            scoped_text = "\n".join(node.window_text() for node in scope.descendants(control_type="Text"))
            # Never climb into the whole settings page, another session dialog,
            # or a payment form when the notice has no dismiss button.
            if re.search(r"Active sessions|Sesiones activas|Current session|Sesi[oó]n actual|ChatGPT (?:Web|Android App|iOS App)", scoped_text, re.I) or scope.descendants(control_type="Edit"):
                return None
            buttons = scope.descendants(control_type="Button")
            names = [(button, (button.element_info.name or "").strip()) for button in buttons]
            closers = [button for button, name in names if re.fullmatch(dismiss, name, re.I)]
            if len(closers) > 1:
                return None
            if review or declined:
                # Payment buttons vary (Pay now/Add new or Try again/Change).
                # Identify the notice by its title + failure explanation, and
                # select only its explicit close. No billing action is invoked
                # or required just to dismiss the warning.
                context = PAYMENT_RENEWAL_HEADING if review else PAYMENT_DECLINED_BODY
                failure = re.search(context, " ".join(scoped_text.split()), re.I)
                if len(closers) == 1 and failure:
                    return closers[0] if closers[0].is_enabled() else None
                continue
            if any(not re.fullmatch(f"{dismiss}|{payment}", name, re.I) for _, name in names):
                return None
            if len(closers) == 1 and any(re.fullmatch(payment, name, re.I) for _, name in names):
                return closers[0] if closers[0].is_enabled() else None
    except Exception:
        return None
    return None


class RequestedSessionRead:
    """One bounded reload per request, then fresh, stable UI evidence only."""
    def __init__(self, repo, account_id, can_act, now=time.time, permit_reload=None):
        self.repo, self.account_id, self.can_act, self.now = repo, account_id, can_act, now
        self.active = None
        self.permit_reload = permit_reload or (lambda: True)

    @staticmethod
    def timestamp(value):
        return datetime.fromisoformat(utc(value).replace("Z", "+00:00")).timestamp()

    def reset_candidate(self):
        state = self.repo.browser_state(self.account_id)
        self.repo.set_browser_state(self.account_id, {**state, "status": "LEYENDO", "candidate": None})

    def verify_close(self):
        # Don't wait for the next server poll. Keep any later read requested
        # by Render in the repository until its own timestamp is satisfied.
        mark = datetime.fromtimestamp(self.now(), timezone.utc).isoformat().replace("+00:00", "Z")
        self.active = {"notBefore": mark, "attempts": 0}

    def before_read(self, window, document, owned_handles, blocked=False):
        if not self.can_act():
            return "wait"
        if self.active is None:
            request = self.repo.state("session_read_request_" + self.account_id, {})
            mark = request.get("notBefore")
            completed = self.repo.state("session_read_completed_" + self.account_id, "")
            if not mark or completed and self.timestamp(mark) <= self.timestamp(completed):
                return "normal"
            if self.now() < self.timestamp(mark):
                return "normal"
            self.active = {"notBefore": mark, "attempts": 0}
        url = urlsplit(page_url(document))
        if blocked or window.handle not in owned_handles or url.scheme != "https" or url.netloc != "chatgpt.com" or url.path != "/settings/security" or parse_qs(url.query).get("view") != ["sessions"]:
            return "wait"
        progress = self.active
        identity = document_identity(document)
        if not identity:
            return "wait"
        if progress.get("phase") == "reading":
            if window.handle != progress["window"]:
                return "wait"
            if identity != progress["document"]:
                self.reset_candidate()
                progress["document"] = identity
            return "read"
        if progress["attempts"]:
            elapsed = self.now() - progress["started"]
            if window.handle == progress["window"] and identity != progress["oldDocument"] and elapsed >= 5:
                progress.update({"phase": "reading", "document": identity})
                return "read"
            if progress["attempts"] >= 2:
                state = self.repo.browser_state(self.account_id)
                if state.get("status") != "SIN CONFIRMAR":
                    self.repo.set_browser_state(self.account_id, {**state, "status": "SIN CONFIRMAR", "candidate": None})
                if elapsed < 120:
                    return "wait"
                # A transient accessibility failure must not suspend this
                # account forever. Retry a bounded pair after a quiet period.
                progress["attempts"] = 0
            elif elapsed < 30:
                return "wait"
        reloads = [b for b in window.descendants(control_type="Button")
                   if b.element_info.automation_id == "view_1003" and b.is_enabled()]
        if len(reloads) != 1 or not self.can_act() or not self.permit_reload():
            return "wait"
        self.reset_candidate()
        if not self.can_act():
            return "wait"
        started = self.now()
        progress.update({"window": window.handle, "oldDocument": identity, "started": started,
                         "refreshedAt": datetime.fromtimestamp(started, timezone.utc).isoformat().replace("+00:00", "Z"),
                         "attempts": progress["attempts"] + 1, "phase": "waiting"})
        try:
            reloads[0].iface_invoke.Invoke()
        except Exception:
            return "wait"
        return "reload"

    def complete(self, state, synchronized):
        if not self.can_act() or not self.active or self.active.get("phase") != "reading" or not synchronized or state.get("status") != "OBSERVANDO":
            return False
        mark = self.active["notBefore"]
        if self.timestamp(state.get("refreshedAt")) < self.timestamp(mark):
            return False
        previous = self.repo.state("session_read_completed_" + self.account_id, "")
        if not previous or self.timestamp(mark) > self.timestamp(previous):
            self.repo.set_state("session_read_completed_" + self.account_id, mark)
        self.active = None
        return True


class NativeBrowsers:
    def __init__(self,repo):
        self.repo=repo
        self.workers={}
        self.provider=BrowserProvider(repo)
        self.recovery=Recovery(repo)
        self.revoker=SessionRevoker(repo,should_continue=self.worker_active)
        self.expired_login_attempts={}
        self.payment_dismiss_attempts={}
        self.load_gate=LoadGate()
        self.health=BrowserHealth(self.load_gate)

    def worker_active(self,account_id):
        worker=self.workers.get(account_id)
        return bool(worker and not worker[1].is_set())

    def run(self):
        while not self.repo.state("stop",False):
            enabled={a["id"]:a for a in self.repo.accounts() if a["enabled"]}
            for aid,(thread,stop) in list(self.workers.items()):
                if aid not in enabled:stop.set()
                if not thread.is_alive():self.workers.pop(aid,None)
            for aid,account in enabled.items():
                if aid not in self.workers:
                    stop=threading.Event()
                    worker=threading.Thread(target=self.account_loop,args=(account,stop),daemon=True)
                    self.workers[aid]=(worker,stop);worker.start()
            time.sleep(2)
        for thread,stop in self.workers.values():stop.set()
        for thread,stop in self.workers.values():thread.join(timeout=5)

    def account_loop(self,account,stop):
        aid=str(account["id"])
        pythoncom=None
        com_initialized=False
        lock=None
        stage="importar pythoncom"
        try:
            import pythoncom
            stage="importar psutil"
            import psutil
            stage="inicializar COM"
            pythoncom.CoInitialize()
            com_initialized=True
            # Import UI Automation after initializing this worker's COM apartment.
            stage="importar pywinauto"
            from pywinauto import Desktop
            stage="preparar el perfil"
            aid=str(uuid.UUID(account["id"]))
            profile=self.repo.directory/"profiles"/aid/"normal-chrome"
            profile.mkdir(parents=True,exist_ok=True)
            lock=InstanceLock(profile/"observer-profile.lock")
            process=None
            window=None
            presentation=WindowBackground()
            if not lock.acquire():
                self.diagnostic(aid,"El perfil ya está en uso por otro proceso del observador; se esperará a que quede disponible")
                return
            state=self.repo.browser_state(aid)
            client_id=state.get("clientId") or str(uuid.uuid4())
            self.repo.set_browser_state(aid,{**state,"clientId":client_id,"status":"ABRIENDO NAVEGADOR"})
            last_poll=0
            last_content=None
            requested_read=RequestedSessionRead(self.repo,aid,lambda:self.revoker.can_act(aid),
                permit_reload=lambda:self.permit_load(aid))
            refreshed_at=state.get("refreshedAt") or state.get("capturedAt") or "1970-01-01T00:00:00Z"
            launch_time=0
            last_navigation=0
            stage="leer el perfil"
            while not stop.is_set() and not self.repo.state("stop",False):
                browser_pid=None
                for candidate in psutil.process_iter(["pid","name"]):
                    if str(candidate.info.get("name","")).lower()!="chrome.exe":continue
                    try:
                        arguments=candidate.cmdline()
                        if any(arg.startswith("--type=") for arg in arguments):continue
                        if "--user-data-dir="+str(profile) in arguments:browser_pid=candidate.pid;break
                    except (psutil.Error,OSError):continue
                if browser_pid is None:
                    if time.monotonic()-launch_time<30:
                        stop.wait(3);continue
                    if not self.permit_load(aid):
                        self.unavailable(aid,client_id,"unavailable");stop.wait(3);continue
                    process=subprocess.Popen([str(chrome_executable()),*CHROME_BACKGROUND_ARGUMENTS,"--user-data-dir="+str(profile),"--force-renderer-accessibility","--no-first-run","--new-window",SESSION_URL],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
                    refreshed_at=utc_now()
                    launch_time=time.monotonic();window=None;stop.wait(5);continue
                pids={browser_pid}
                try:pids.update(p.pid for p in psutil.Process(browser_pid).children(recursive=True))
                except psutil.Error:pass
                matches=[w for w in Desktop(backend="uia").windows(class_name="Chrome_WidgetWin_1",visible_only=False) if w.process_id() in pids]
                if not matches:
                    self.unavailable(aid,client_id,"unavailable")
                    if time.monotonic()-launch_time>=30:
                        if not self.permit_load(aid):stop.wait(3);continue
                        subprocess.Popen([str(chrome_executable()),*CHROME_BACKGROUND_ARGUMENTS,"--user-data-dir="+str(profile),"--force-renderer-accessibility","--new-window",SESSION_URL],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
                        launch_time=time.monotonic()
                    self.diagnostic(aid,"Esperando la ventana del perfil propio")
                    stop.wait(3);continue
                pages=[]
                faults=[]
                background=self.repo.config()["background_browser"] and not self.repo.state("browser_visible_"+aid,False)
                for candidate_window in matches:
                    view=presentation.apply(candidate_window.handle,background)
                    self.repo.set_state("browser_window_"+aid,{**view,"checkedAt":time.time()})
                    fault=window_failure(candidate_window)
                    if fault and fault!="login":
                        faults.append((candidate_window,fault))
                        continue
                    docs=[]
                    for candidate_doc in candidate_window.descendants(control_type="Document"):
                        u=urlsplit(page_url(candidate_doc))
                        if u.scheme=="https" and u.netloc in {"chatgpt.com","auth.openai.com"}:docs.append((candidate_doc,u))
                    if len(docs)==1:pages.append((candidate_window,*docs[0]))
                self.repo.set_state("profile_windows_"+aid,{"owned":len(matches),"officialPages":len(pages)})
                if not pages:
                    self.unavailable(aid,client_id,"unavailable")
                    failing,reason=next(((w,r) for w,r in faults if r not in {"protected","foreign"}),
                        faults[0] if faults else (matches[0],"unavailable"))
                    self.diagnostic(aid,{"memory":"Chrome sin memoria; preparando recuperación del perfil",
                        "crash":"La pestaña de Chrome falló; preparando recuperación",
                        "network":"Error de red; se reintentará sin borrar el perfil",
                        "protected":"Chrome requiere revisión manual de una verificación o aviso de seguridad",
                        "foreign":"El perfil no muestra la página oficial de sesiones",
                        "unavailable":"Esperando la página de sesiones; se recuperará si no vuelve"}[reason])
                    action=self.recover_browser(aid,failing,reason,profile)
                    if action:
                        last_poll=0;requested_read.active=None
                        refreshed_at=utc_now()
                        if action=="restart":launch_time=time.monotonic();window=None
                    stop.wait(5);continue
                selected=next((page for page in pages if window is not None and page[0].handle==window.handle),None)
                if selected is None:
                    selected=next((page for page in pages if page[2].path=="/settings/security"),pages[0])
                    last_poll=0
                window,doc,url=selected
                is_sessions=url.netloc=="chatgpt.com" and url.path=="/settings/security" and parse_qs(url.query).get("view")==["sessions"]
                is_login=url.netloc=="auth.openai.com" or url.netloc=="chatgpt.com" and url.path=="/auth/login"
                # Do not read conversations or other account pages.
                content_root=doc
                if is_sessions:
                    headings=[e for e in doc.descendants(control_type="Text") if re.fullmatch(r"Sesiones activas|Active sessions",e.element_info.name or "",re.I)]
                    if headings:
                        parent=headings[-1].parent()
                        for _ in range(8):
                            if parent.element_info.control_type=="Document":break
                            section="\n".join(e.window_text() for e in parent.descendants(control_type="Text"))
                            if re.search(r"ChatGPT (?:Web|Android App|iOS App|Desktop|macOS|Windows)",section) and re.search(r"Sesi[oó]n actual|Current session",section):
                                content_root=parent;break
                            parent=parent.parent()
                content="\n".join(e.window_text() for e in content_root.descendants(control_type="Text")) if is_sessions or is_login else ""
                if re.search(r"Verifique que es un ser humano|Verify you are human|Un momento|Just a moment",content+doc.window_text(),re.I):
                    self.repo.set_state("browser_visible_"+aid,True)
                    self.diagnostic(aid,"Verificación del sitio pendiente; requiere intervención")
                    self.unavailable(aid,client_id,"unavailable");stop.wait(10);continue
                # Expiration can leave a modal over either settings route,
                # including the sessions list. Handle it before parsing/reload.
                if self.resume_expired_session(doc,url,aid):
                    self.unavailable(aid,client_id,"signed_out")
                    last_poll=0
                    stop.wait(3);continue
                if self.dismiss_payment_notice(doc,url,aid):
                    # The pre-dismiss tree cannot prove which sessions remain.
                    # Let the next pass read the exposed list, then reload it.
                    self.unavailable(aid,client_id,"unavailable")
                    last_poll=0
                    stop.wait(3);continue
                if is_sessions:
                    requested_action=requested_read.before_read(window,doc,{owned.handle for owned in matches})
                    if requested_action in {"reload","wait"}:
                        self.diagnostic(aid,"Actualizando la lista de sesiones")
                        stop.wait(3);continue
                    forced=requested_action=="read"
                    if forced:
                        refreshed_at=requested_read.active["refreshedAt"]
                    # Read changed lists immediately. Do not reload over a
                    # newly visible session while collecting the stable pair.
                    changed=last_content is not None and content!=last_content
                    interval=int(self.repo.config()["poll_seconds"])
                    if forced or changed or not last_poll or time.monotonic()-last_poll>=interval:
                        if last_poll and not forced and not changed:
                            reload=[b for b in window.descendants(control_type="Button") if b.element_info.automation_id=="view_1003"]
                            if len(reload)==1:
                                if not self.revoker.can_act(aid):break
                                if not self.permit_load(aid):stop.wait(3);continue
                                refreshed_at=utc_now();reload[0].iface_invoke.Invoke();stop.wait(5);last_poll=0;continue
                        try:
                            rows=parse_sessions(content)
                            self.provider.ingest({"accountId":aid,"clientId":client_id,"url":SESSION_URL,"rows":rows,"timezone":self.repo.config()["source_timezone"],"refreshedAt":refreshed_at})
                            last_content=content
                            self.diagnostic(aid,"Lista de sesiones recibida desde Chrome")
                            # Provider requires two stable observations before reporting success.
                            if self.repo.browser_state(aid).get("status")=="OBSERVANDO":
                                last_poll=time.monotonic()
                                self.health.healthy(aid)
                                try:
                                    verify_close=self.revoker.check(content_root,aid,dialog_root=doc)
                                    stable_state=self.repo.browser_state(aid)
                                    requested_read.complete(stable_state,self.revoker.last_synchronized.get(aid)==stable_state.get("capturedAt"))
                                    if verify_close:
                                        requested_read.verify_close()
                                        last_poll=0
                                    self.repo.set_state("revocation_diagnostic_"+aid,"")
                                except Exception:
                                    self.repo.set_state("revocation_diagnostic_"+aid,"No se pudo confirmar la revisión de cierres individuales. Se reintentará.")
                                    # Retry transport errors without triggering a reload loop.
                                    last_poll=time.monotonic()-interval+15
                            else:last_poll=0
                        except ValueError as error:
                            self.diagnostic(aid,"Lectura pendiente: "+str(error))
                            self.repo.set_state("browser_read_diagnostic_"+aid,{"sessionTitles":len(re.findall(r"ChatGPT (?:Web|Android App|iOS App|Desktop|macOS|Windows)",content)),
                                "currentLabel":bool(re.search(r"Sesi[oó]n actual|Current session",content)),"scoped":content_root is not doc})
                            self.unavailable(aid,client_id,"unavailable")
                            action=self.recover_browser(aid,window,"unavailable",profile)
                            if action:
                                last_poll=0;requested_read.active=None;refreshed_at=utc_now()
                                if action=="restart":launch_time=time.monotonic();window=None
                elif is_login:
                    self.unavailable(aid,client_id,"signed_out")
                    self.login_step(doc,url,content,aid,client_id)
                else:
                    if url.netloc=="chatgpt.com" and url.path in {"/","/auth/callback"} and time.monotonic()-last_navigation>60:
                        # The normal browser routes this URL to this dedicated profile.
                        # No debugging connection or global keyboard input is required.
                        if not self.permit_load(aid):stop.wait(3);continue
                        subprocess.Popen([str(chrome_executable()),*CHROME_BACKGROUND_ARGUMENTS,"--user-data-dir="+str(profile),SESSION_URL],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
                        last_navigation=time.monotonic()
                        self.diagnostic(aid,"Abriendo la lista de sesiones después del acceso")
                    else:self.diagnostic(aid,"Esperando la pantalla de sesiones activas")
                    self.unavailable(aid,client_id,"unavailable")
                stop.wait(3)
        except Exception as error:
            detail=safe_startup_error(error)
            self.diagnostic(aid,f"Error al {stage}: {detail}. Se reintentará.")
            state=self.repo.browser_state(aid)
            self.repo.set_browser_state(aid,{**state,"status":"SIN CONFIRMAR","candidate":None})
            self.repo.log(f"Perfil: {stage}; {detail}")
            stop.wait(30)
        finally:
            # Close only windows belonging to this exact dedicated profile.
            for owned_window in locals().get("matches",[]):
                try:owned_window.close()
                except Exception:pass
            if lock is not None:
                try:lock.close()
                except Exception:pass
            if com_initialized:
                try:pythoncom.CoUninitialize()
                except Exception:pass

    def diagnostic(self,aid,message):self.repo.set_state("browser_diagnostic_"+aid,message)

    def permit_load(self,aid):
        memory=memory_status()
        self.repo.set_state("memory_status",{**memory,"checkedAt":utc_now()})
        if memory["low"]:
            self.diagnostic(aid,f"Memoria baja en esta PC: {memory['availableMB']} MB libres; esperando antes de cargar Chrome")
            return False
        return self.load_gate.claim()

    def recover_browser(self,aid,window,reason,profile):
        def still_owned():
            if not self.revoker.can_act(aid):return False
            try:
                import psutil
                process=psutil.Process(window.process_id())
                for _ in range(8):
                    if process.name().lower()=="chrome.exe" and "--user-data-dir="+str(profile) in process.cmdline():
                        return process.is_running()
                    process=process.parent()
                    if process is None:return False
            except Exception:pass
            return False
        memory=memory_status()
        self.repo.set_state("memory_status",{**memory,"checkedAt":utc_now()})
        return self.health.recover(aid,window,reason,still_owned,lambda message:self.diagnostic(aid,message),memory["low"])

    def unavailable(self,aid,client_id,reason):
        self.provider.ingest({"accountId":aid,"clientId":client_id,"url":SESSION_URL,"error":reason})

    def resume_expired_session(self,doc,url,aid):
        target=expired_session_login_target(doc)
        if target is None:return False
        if not self.revoker.can_act(aid):return True
        if not self.repo.state("recovery_config_"+aid,{}).get("enabled") or self.repo.state("recovery_"+aid,{}).get("blocked"):
            self.diagnostic(aid,"Sesión vencida; la recuperación local requiere revisión")
            return True
        now=time.monotonic()
        previous=self.expired_login_attempts.get(aid)
        if previous is not None and now-previous<30:return True
        identity=document_identity(doc)
        target_identity=document_identity(target)
        if not identity or not target_identity:return True
        # Revalidate the URL, tree, account state and exact modal target directly
        # before navigating. No credentials are read or sent at this step.
        latest=expired_session_login_target(doc)
        if (latest is None or document_identity(doc)!=identity or document_identity(latest)!=target_identity
            or page_url(doc)!=url.geturl() or not self.revoker.can_act(aid)):
            return True
        self.expired_login_attempts[aid]=now
        try:
            latest.iface_invoke.Invoke()
            self.diagnostic(aid,"Sesión vencida; abriendo el inicio de sesión oficial")
        except Exception:
            self.diagnostic(aid,"No se pudo abrir el acceso; se reintentará")
        return True

    def dismiss_payment_notice(self,doc,url,aid):
        target=payment_notice_target(doc)
        if target is None:
            if payment_notice_heading(doc) is None:
                self.payment_dismiss_attempts.pop(aid,None)
                return False
            # The covered tree must not be published as a fresh session list.
            self.diagnostic(aid,"Aviso de pago pendiente: no se identificó un botón de cierre seguro")
            return True
        if not self.revoker.can_act(aid):return True
        now=time.monotonic()
        previous=self.payment_dismiss_attempts.get(aid)
        identity=document_identity(doc)
        target_identity=document_identity(target)
        if not identity or not target_identity:return True
        # Throttle only repeated attempts on the same still-open dialog.
        # A newly rendered dialog, or one appearing after the last disappeared,
        # must be dismissed on its first observation rather than waiting 30s.
        if (previous and previous["document"]==identity and previous["target"]==target_identity
            and now-previous["at"]<30):return True
        latest=payment_notice_target(doc)
        if (latest is None or document_identity(doc)!=identity or document_identity(latest)!=target_identity
            or page_url(doc)!=url.geturl() or not self.revoker.can_act(aid)):
            return True
        self.payment_dismiss_attempts[aid]={"document":identity,"target":target_identity,"at":now}
        try:
            latest.iface_invoke.Invoke()
            self.diagnostic(aid,"Cierre del aviso de pago solicitado; comprobando que desaparezca")
        except Exception:
            self.diagnostic(aid,"No se pudo descartar el aviso de pago; se reintentará")
        return True

    def login_step(self,doc,url,content,aid,client_id):
        if url.scheme!="https" or not (url.netloc=="auth.openai.com" or url.netloc=="chatgpt.com" and url.path=="/auth/login"):
            return
        if not self.repo.state("recovery_config_"+aid,{}).get("enabled") or self.repo.state("recovery_"+aid,{}).get("blocked"):
            return
        self.repo.set_state("login_stage_"+aid,"autenticador" if "mfa" in url.path else "contraseña" if "password" in url.path else "correo" if "email-verification" in url.path else "acceso")
        if re.search(r"(?:incorrect|invalid|expired).{0,40}code|code.{0,40}(?:incorrect|invalid|expired)|c[oó]digo.{0,50}(?:incorrecto|inv[aá]lido|no es v[aá]lido|caduc|expir)|(?:incorrecto|inv[aá]lido).{0,30}c[oó]digo",content,re.I):
            self.recovery.action({"accountId":aid,"clientId":client_id,"phase":"challenge"})
            self.diagnostic(aid,"El sitio rechazó el código de verificación; revisa la clave del autenticador y la hora de Windows");return
        # The email verification page offers an official password alternative.
        # Prefer it before interpreting the email prompt as a mandatory challenge.
        alternatives=[e for kind in ("Hyperlink","Button") for e in doc.descendants(control_type=kind)
                      if e.is_enabled() and re.fullmatch(r"Continuar con contrase[nñ]a|Continue with password",e.element_info.name,re.I)]
        if len(alternatives)==1 and url.netloc=="auth.openai.com":
            alternatives[0].iface_invoke.Invoke()
            self.diagnostic(aid,"Continuando con contraseña");return
        if re.search(r"check your (?:email|inbox)|revisa tu (?:correo|bandeja)|busca en tu bandeja|approve.*(?:app|device)|aprueba.*(?:aplicaci[oó]n|dispositivo)|incorrect password|contrase[nñ]a incorrecta",content,re.I):
            self.recovery.action({"accountId":aid,"clientId":client_id,"phase":"challenge"})
            self.diagnostic(aid,"Verificación adicional pendiente del propietario");return
        phase,field=None,None
        fields=[candidate for candidate in doc.descendants(control_type="Edit") if candidate.is_enabled()]
        # Password pages retain a read-only email field. Never choose that earlier step.
        for name,pattern in [("password",r"contrase[nñ]a|password"),("totp",r"c[oó]digo|code"),("email",r"correo|email")]:
            if name=="totp" and not re.search(r"authenticator|autenticador|aplicaci[oó]n de autenticaci[oó]n",content,re.I):continue
            matches=[candidate for candidate in fields if re.search(pattern,candidate.element_info.name,re.I)]
            if len(matches)==1:phase,field=name,matches[0];break
        if field is None:self.diagnostic(aid,"Formulario de acceso no reconocido");return
        buttons=[b for b in doc.descendants(control_type="Button") if re.fullmatch(r"Continuar|Continue|Verify|Verificar|Log in|Iniciar sesi[oó]n|Sign in",b.element_info.name,re.I)]
        if len(buttons)!=1:return
        payload={"accountId":aid,"clientId":client_id,"url":url.geturl(),"phase":phase}
        if phase=="password":
            # A restored official form can remember the account without an email
            # submission in this run. Bind that form to one visible email only.
            addresses=set(re.findall(r"[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}",content))
            for candidate in doc.descendants(control_type="Edit"):
                if re.search(r"correo|email",candidate.element_info.name,re.I):
                    try:
                        value=str(candidate.iface_value.CurrentValue).strip()
                        if re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+",value):addresses.add(value)
                    except Exception:pass
            if len(addresses)==1:payload["rememberedEmail"]=next(iter(addresses))
        result=self.recovery.action(payload)
        if result.get("status")!="CONTINUAR":self.diagnostic(aid,"Recuperación: "+result.get("status","SIN CONFIRMAR"));return
        try:
            # COM ValuePattern avoids clipboard, global keystrokes and action logging.
            enter_gradually(field,result["value"],lambda:not self.repo.state("stop",False) and page_url(doc)==url.geturl())
            # Protected password fields may deliberately refuse read-back.
            if phase!="password" and str(field.iface_value.CurrentValue)!=result["value"]:
                self.diagnostic(aid,"El formulario no confirmó la entrada; requiere revisión");return
            result["value"]=""
            buttons[0].iface_invoke.Invoke()
            self.diagnostic(aid,"Paso de acceso enviado; esperando respuesta")
        except Exception:
            self.diagnostic(aid,"Chrome requiere completar este paso manualmente")
        finally:result.clear()
