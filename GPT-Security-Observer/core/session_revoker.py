"""Cierre individual autorizado por Render; nunca cerrar todas las sesiones."""
import re
import time
from .render_client import RenderClient
from .security import Vault
from .session_parser import SERVICE_TITLE


def normalized(value):return " ".join(value.split()).casefold()


# The trusted-device prompt can have a longer title than the web-session
# prompt. Accept only individual actions inside a newly opened confirmation.
_INDIVIDUAL = re.compile(
    r"(?:log ?out|sign ?out)(?: of chatgpt)?(?: (?:of |on |from )?(?:(?:this|the) )?(?:trusted )?(?:device|session))?"
    r"|cerrar (?:la )?sesi[oó]n(?: de chatgpt)?(?: (?:en |de )(?:este dispositivo(?: de confianza)?|esta sesi[oó]n))?", re.I)
_BULK = re.compile(r"\b(?:all|every|everywhere|tod[ao]s?|devices|sessions|sesiones|dispositivos)\b", re.I)
_CURRENT = re.compile(r"\b(?:current session|current device|sesión actual|dispositivo actual)\b", re.I)
_TRUSTED_BADGE = re.compile(r"trusted device|dispositivo de confianza", re.I)
_TRUSTED_SUBMIT = re.compile(r"log out and remove|cerrar sesi[oó]n y (?:eliminar|quitar)", re.I)
_TRUSTED_LIST = re.compile(r"\b(?:from (?:your |the list of )?trusted devices|de (?:tus |la lista de )?dispositivos de confianza)\b",re.I)
_TRUSTED_LOGOUT = re.compile(
    r"log out and remove (?:this )?trusted device"
    r"|cerrar sesi[oó]n y (?:eliminar|quitar) (?:(?:este|el) )?dispositivo de confianza",re.I)
_TRUSTED_TITLE = re.compile(
    r"(?:log out and remove|remove)(?: (?:this )?(?:trusted )?device)?"
    r"|(?:cerrar sesi[oó]n y )?(?:eliminar|quitar)(?: (?:este )?dispositivo(?: de confianza)?)?",re.I)
_DETAIL = re.compile(
    r"\b(?:(?:log(?:ged)?|sign(?:ed)?) (?:you )?out|(?:cerrar[aá]?|cerrarás) (?:la |tu )?sesi[oó]n)\b"
    r".{0,120}\b(?:(?:this|that) (?:trusted )?(?:device|session)|este dispositivo|ese dispositivo|esta sesi[oó]n)\b", re.I)
_DISMISS = {"close", "close dialog", "close modal", "dismiss", "cerrar", "cerrar diálogo", "cerrar ventana", "×", "x"}


def individual_prompt(label):
    title=normalized(label).strip("¿?. ")
    title=re.sub(r"^(?:are you sure you want to |do you want to |seguro que quieres |estás seguro de que quieres |quieres |deseas )","",title)
    return bool(_INDIVIDUAL.fullmatch(title) or _DETAIL.search(title))


def prompt_title(node):
    if node.element_info.control_type not in {"Text","Heading","Group","Pane"}:return False
    if not individual_prompt(node.element_info.name or ""):return False
    # A button may expose its own caption as another Text node.
    for _ in range(16):
        node=node.parent()
        kind=node.element_info.control_type
        if kind=="Button":return False
        if kind in {"Document","Window"}:return True
    return False


def matches_prompt_row(labels,row):
    """Reject the sessions list or a dialog naming another device."""
    if any(_CURRENT.search(s) for s in labels):return False
    services=[s for s in labels if SERVICE_TITLE.fullmatch(s.strip())]
    if services and (not row or any(normalized(s)!=normalized(row["service"]) for s in services)):
        return False
    for label in labels:
        parts=[normalized(part) for part in re.split(r"[·•]",label)]
        if len(parts)>=3 and (not row or parts[:3]!=[normalized(row[k]) for k in ("device","os","sourceTime")]):
            return False
    return True


def flat_confirmation(parent,row,trusted):
    """Chrome sometimes exposes only the text and footer under Document."""
    items=[node for node in parent.descendants() if node.element_info.control_type in {"Button","Text","Heading"}]
    # Require the actual individual-device explanation and a contiguous
    # Cancel / Log out pair. Never pick a Log out from the underlying list.
    cancels=[i for i,n in enumerate(items) if n.element_info.control_type=="Button"
             and normalized(n.element_info.name or "") in {"cancel","cancelar"}]
    if len(cancels)!=1:return False
    i=cancels[0]
    before=items[max(0,i-10):i]
    def is_title(node):
        if node.element_info.control_type=="Button":return False
        label=normalized(node.element_info.name or "")
        return label in {"log out?","¿cerrar sesión?"} or (
            trusted and label.endswith("?") and _TRUSTED_TITLE.fullmatch(label.strip("¿? ")))
    titles=[k for k,node in enumerate(before) if is_title(node)]
    # A Chrome heading may repeat its name in one child Text element.
    if len(titles)==2:
        first,second=(before[k] for k in titles)
        if (second.parent()==first and first.element_info.control_type=="Heading" and
                normalized(first.element_info.name)==normalized(second.element_info.name)):
            titles=titles[:1]
    if len(titles)!=1:return False
    prompt=before[titles[0]:]
    names=[n.element_info.name or "" for n in prompt]
    if not matches_prompt_row(names,row):return False
    labels=[normalized(name) for name in names]
    text=" ".join(labels[1:])
    if any(n.element_info.control_type=="Button" and normalized(n.element_info.name or "") not in _DISMISS|{""}
           for n in prompt):return False
    for node in items[i+1:i+4]:
        label=normalized(node.element_info.name or "")
        if node.element_info.control_type=="Button":
            combined=bool(_TRUSTED_SUBMIT.fullmatch(label))
            if not node.is_enabled() or not (combined or label in {"log out","cerrar sesión"}):return False
            # Chrome can use a short "Log out" button even when the heading
            # explicitly says it also removes this device from the trusted list.
            removal=combined or bool(_TRUSTED_LOGOUT.fullmatch(labels[0].strip("¿? ")))
            if removal and not trusted:return False
            if _BULK.search(_TRUSTED_LIST.sub("",text) if removal else text):return False
            if not _DETAIL.search(text) and not (removal and _TRUSTED_LIST.search(text) and
                    re.search(r"\b(?:(?:this|the) device|este dispositivo)\b",text)):return False
            return node
        if label not in {"cancel","cancelar"}:return False
    return False


def confirmation(window,row=None,trusted=False):
    """Return a single, scoped logout action, or fail closed on other prompts."""
    cancels=[b for b in window.descendants(control_type="Button")
             if normalized(b.element_info.name or "") in {"cancel","cancelar"} and b.is_enabled()]
    if not cancels:return None
    if len(cancels)!=1:return False
    parent=cancels[0].parent()
    for _ in range(8):
        info=parent.element_info
        if info.control_type=="Document":return flat_confirmation(parent,row,trusted)
        # Web dialogs can themselves have UIA control type Window. Stop at
        # the outer Chrome window, not at the inner modal.
        if parent==window or getattr(info,"class_name","")=="Chrome_WidgetWin_1":return False
        nodes=parent.descendants()
        labels=[info.name or ""]+[n.element_info.name or "" for n in nodes]
        if not matches_prompt_row(labels,row):return False
        buttons=[n for n in nodes if n.element_info.control_type=="Button" and n.is_enabled()]
        trusted_action=[b for b in buttons if _TRUSTED_SUBMIT.fullmatch(normalized(b.element_info.name or ""))]
        titles=[info.name or ""]+[n.element_info.name or "" for n in nodes
                if n.element_info.control_type in {"Text","Heading"} and n.parent().element_info.control_type!="Button"]
        trusted_heading=any(_TRUSTED_LOGOUT.fullmatch(normalized(s).strip("¿?. ")) for s in titles)
        removal=bool(trusted_action or trusted_heading)
        if len(trusted_action)>1 or (removal and not trusted):return False
        # A singular trusted-device dialog can name the *list* being updated.
        # Never exempt a bulk action, even if its caption mentions trust.
        if any(_BULK.search(b.element_info.name or "") for b in buttons):return False
        if any(_BULK.search(_TRUSTED_LIST.sub("",s) if removal else s) for s in labels):return False
        confirm=trusted_action+[b for b in buttons if _INDIVIDUAL.fullmatch(normalized(b.element_info.name or ""))]
        described=trusted_heading or individual_prompt(info.name or "") or any(prompt_title(n) for n in nodes)
        if trusted_action:
            described=described or any(_TRUSTED_TITLE.fullmatch(normalized(t).strip("¿?. ")) or
                                        _TRUSTED_LIST.search(t) for t in titles)
        if len(confirm)==1 and described:
            others=[b for b in buttons if b is not confirm[0] and
                    normalized(b.element_info.name or "") not in {"cancel","cancelar"}]
            if len(others)>1:return False
            if others and normalized(others[0].element_info.name or "") not in _DISMISS|{""}:return False
            return confirm[0]
        if len(confirm)>1:return False
        parent=parent.parent()
    return False


def find_close_target(document,row,allow_matching_duplicates=False,metadata=None):
    if row.get("current") or row.get("ambiguousIdentity") and not allow_matching_duplicates:return None
    required={normalized(row[key]) for key in ("service","device","os","sourceTime")}
    matches=[]
    nodes=document.descendants()
    starts=[i for i,node in enumerate(nodes) if node.element_info.control_type=="Text" and SERVICE_TITLE.fullmatch((node.element_info.name or "").strip())]
    # Chrome can flatten presentational row containers. Accessibility order still
    # groups each title, its metadata and its button before the next session title.
    for index,start in enumerate(starts):
        fragment=nodes[start:starts[index+1] if index+1<len(starts) else len(nodes)]
        texts=[e.window_text() for e in fragment if e.element_info.control_type=="Text"]
        parts={normalized(p) for text in texts for p in re.split(r"[·•\n]",text) if p.strip()}
        if required<=parts and not re.search(r"Sesi[oó]n actual|Current session","\n".join(texts),re.I):
            buttons=[b for b in fragment if b.element_info.control_type=="Button" and b.is_enabled() and re.fullmatch(r"Cerrar sesi[oó]n|Log out|Sign out",(b.element_info.name or "").strip(),re.I)]
            if len(buttons)==1:
                trusted=any(_TRUSTED_BADGE.fullmatch(normalized(item.element_info.name or "")) for item in fragment)
                matches.append((buttons[0],trusted))
    if len(matches)!=1 and not (matches and allow_matching_duplicates):return None
    if metadata is not None:metadata["trusted"]=matches[0][1]
    return matches[0][0]


def invoke_control(button,alternate):
    # On a later, separately authorized attempt, use the Windows accessibility
    # default action if Chrome ignored Invoke. Never synthesize a screen click.
    if alternate:
        try:
            from pywinauto import uia_defines
            pattern=uia_defines.get_elem_interface(button.element_info.element,"LegacyIAccessible")
        except Exception:
            pattern=None
        if pattern is not None:
            pattern.DoDefaultAction()
            return
    button.iface_invoke.Invoke()


def request_individual_logout(document,row,valid=lambda:True,pause=time.sleep,allow_matching_duplicates=False,
                              recheck=lambda:True,alternate=False,diagnostic=None,dialog_root=None):
    def failed(reason):
        if diagnostic is not None:diagnostic["outcome"]=reason
        return False
    metadata={}
    target=find_close_target(document,row,allow_matching_duplicates=allow_matching_duplicates,metadata=metadata)
    if target is None:return failed("row_unavailable")
    if not valid():return failed("permission_expired")
    window=dialog_root if dialog_root is not None else target.top_level_parent()
    if confirmation(window,row) is not None:return failed("dialog_unrecognized")
    if not valid():return failed("permission_expired")
    invoke_control(target,alternate)
    # The dialog may arrive late or render its buttons before the heading.
    for _ in range(12):
        pause(0.3)
        if not valid():return failed("permission_expired")
        button=confirmation(window,row,metadata["trusted"])
        if button:
            if not valid() or not recheck() or not valid():return failed("permission_expired")
            # Keep the same button handle. Don't submit a replacement dialog.
            if not button.is_enabled() or confirmation(window,row,metadata["trusted"])!=button:
                return failed("button_unavailable")
            if not valid():return failed("permission_expired")
            invoke_control(button,alternate)
            return True
    # A direct logout can remove the row without a modal. A still-present
    # button is not a submission. Render must verify disappearance either way.
    if confirmation(window,row) is not None:return failed("dialog_unrecognized")
    if not valid():return failed("permission_expired")
    if find_close_target(document,row,allow_matching_duplicates=allow_matching_duplicates) is not None:
        return failed("row_unchanged")
    return True


class SessionRevoker:
    def __init__(self,repo,should_continue=None):
        self.repo=repo
        self.should_continue=should_continue or (lambda account_id:True)
        self.last_synchronized = {}

    def can_act(self,account_id):
        if self.repo.state("stop",False) or not self.should_continue(account_id):return False
        account=next((a for a in self.repo.accounts(True) if a["id"]==account_id),None)
        return bool(account and account.get("enabled") and not account.get("deleted"))

    def synchronize_current_read(self,client,account_id,state):
        # Upload this new evidence before asking for jobs. The service can submit
        # the same IDs concurrently: acknowledgements and server writes are
        # idempotent, and unsent rows are never discarded.
        for _ in range(3):
            pending=self.repo.events(100,pending=True)
            if not pending:break
            accepted=client.request("POST","events",{"events":pending}).get("accepted",[])
            if not isinstance(accepted,list) or not set(accepted)<={e["id"] for e in pending}:
                raise ValueError("Confirmación de eventos inválida")
            self.repo.acknowledge(accepted)
            if not accepted:break
        client.request("PUT","snapshots",{"snapshots":[{
            "accountId":account_id,"capturedAt":state["capturedAt"],"closeVersion":3,"shortTrustedLogout":True,
            **({"refreshedAt":state["refreshedAt"]} if state.get("refreshedAt") else {}),
            "sessions":[{"key":row["fingerprint"],"current":row["current"],
                         "ambiguous":row.get("ambiguousIdentity",False),"device":row.get("device","")}
                        for row in state["rows"]]}]})
        self.last_synchronized[account_id] = state["capturedAt"]

    @staticmethod
    def matches_blocked_device(row,job):
        model=normalized(str(job.get("blockedDevice") or ""))
        return bool(model) and job.get("reason")=="blocked_device" and normalized(str(row.get("device") or ""))==model

    def check(self,document,account_id,dialog_root=None):
        if not self.can_act(account_id):return
        state=self.repo.browser_state(account_id)
        if state.get("status")!="OBSERVANDO":return
        # Send stable evidence first. Scan the UI only for actual orders, not
        # once for every session every time a single new row appears.
        credential=Vault(self.repo.directory).get("render")
        if not credential:return
        client=RenderClient(self.repo.config(),credential)
        self.synchronize_current_read(client,account_id,state)
        if not self.can_act(account_id):return
        jobs=client.request("GET","revocations").get("jobs",[])
        for job in jobs:
            if not self.can_act(account_id):return
            if job.get("accountId")!=account_id:continue
            rows=[row for row in state.get("rows",[]) if row["fingerprint"]==job.get("sessionKey")]
            blocked=job.get("reason")=="blocked_device"
            target=find_close_target(document,rows[0],allow_matching_duplicates=blocked) if len(rows)==1 and (not blocked or self.matches_blocked_device(rows[0],job)) else None
            if target is None:
                client.request("POST",f"revocations/{job['id']}/result",{"state":"review",**({} if blocked else {"outcome":"row_unavailable"})})
                self.repo.set_state("browser_diagnostic_"+account_id,"Cierre individual pendiente de revisión: no se pudo identificar el dispositivo autorizado")
                continue
            try:
                target.iface_scroll_item.ScrollIntoView()
            except Exception:
                pass  # Some versions of Chrome don't implement ScrollItem.
            if not self.can_act(account_id):return
            permission=client.request("POST",f"revocations/{job['id']}/claim",{})
            if not self.can_act(account_id):return
            if not permission.get("allowed"):continue
            valid_permission=permission.get("sessionKey")==job["sessionKey"] and permission.get("accountId")==account_id and permission.get("reason")==job.get("reason")
            if blocked:
                valid_permission=valid_permission and self.matches_blocked_device(rows[0],permission) and normalized(str(permission.get("blockedDevice") or ""))==normalized(str(job.get("blockedDevice") or ""))
            if not valid_permission:
                client.request("POST",f"revocations/{job['id']}/result",{"state":"review"})
                self.repo.set_state("browser_diagnostic_"+account_id,"Cierre pendiente de revisión: el permiso no coincide con el dispositivo identificado")
                continue
            attempt=permission.get("attempt")
            tag={} if attempt is None else {"attempt":attempt}
            def recheck():
                if attempt is None:return True  # legacy server or blocked model
                return client.request("POST",f"revocations/{job['id']}/recheck",tag).get("allowed") is True
            diagnostic={}
            # request_individual_logout rebinds the exact row after the claim.
            try:
                submitted=request_individual_logout(document,rows[0],
                    valid=lambda:self.can_act(account_id) and permission.get("validUntil",0)>time.time()*1000,
                    allow_matching_duplicates=blocked,recheck=recheck,alternate=bool(job.get("attempts",0)%2),
                    diagnostic=diagnostic,dialog_root=dialog_root)
            except Exception:
                submitted=False
                diagnostic["outcome"]="action_failed"
            if not submitted:
                if not self.can_act(account_id):return
                if not blocked:
                    client.request("POST",f"revocations/{job['id']}/result",{"state":"awaiting_confirmation",**tag,**diagnostic})
                    self.repo.log("No se confirmó la acción individual en Chrome. Se comprobará con una recarga.")
                    return True
                client.request("POST",f"revocations/{job['id']}/result",{"state":"review"});continue
            client.request("POST",f"revocations/{job['id']}/result",{"state":"awaiting_confirmation",**tag})
            reason="dispositivo bloqueado" if blocked else "acceso sin código" if job.get("reason")=="unrecognized_access" else "vencimiento"
            self.repo.log("Cierre individual solicitado por "+reason+". Falta confirmar con una lectura posterior.")
            self.repo.set_state("sync_now",True)
            # A subsequent stable list confirms disappearance. Never claim success from a click.
            return True
