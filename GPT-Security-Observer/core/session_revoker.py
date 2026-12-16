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
    r"(?:log out|sign out)(?: (?:of |from )?(?:(?:this|the) )?(?:trusted )?(?:device|session))?"
    r"|cerrar sesi[oó]n(?: (?:en |de )(?:este dispositivo(?: de confianza)?|esta sesi[oó]n))?", re.I)
_BULK = re.compile(r"\b(?:all|every|everywhere|other devices|tod[ao]s?|otros dispositivos)\b", re.I)


def individual_prompt(label):
    title=normalized(label).strip("¿?")
    title=re.sub(r"^(?:are you sure you want to |seguro que quieres |estás seguro de que quieres )","",title)
    return _INDIVIDUAL.fullmatch(title)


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


def confirmation(window):
    """Return a single, scoped logout action, or fail closed on other prompts."""
    cancels=[b for b in window.descendants(control_type="Button")
             if normalized(b.element_info.name or "") in {"cancel","cancelar"} and b.is_enabled()]
    if not cancels:return None
    if len(cancels)!=1:return False
    parent=cancels[0].parent()
    for _ in range(8):
        info=parent.element_info
        if info.control_type in {"Window","Document"}:return False
        nodes=parent.descendants()
        labels=[info.name or ""]+[n.element_info.name or "" for n in nodes
            if n.element_info.control_type in {"Text","Heading","Button","Group","Pane"}]
        if any(_BULK.search(s) or SERVICE_TITLE.fullmatch(s.strip()) for s in labels):
            return False
        buttons=[n for n in nodes if n.element_info.control_type=="Button" and n.is_enabled()]
        confirm=[b for b in buttons if _INDIVIDUAL.fullmatch(normalized(b.element_info.name or ""))]
        if len(confirm)==1 and (individual_prompt(info.name or "") or any(prompt_title(n) for n in nodes)):
            others=[b for b in buttons if b is not confirm[0] and
                    normalized(b.element_info.name or "") not in {"cancel","cancelar","close","cerrar"}]
            return False if others else confirm[0]
        if len(confirm)>1:return False
        parent=parent.parent()
    return False


def find_close_target(document,row,allow_matching_duplicates=False):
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
            if len(buttons)==1:matches.append(buttons[0])
    return matches[0] if len(matches)==1 or matches and allow_matching_duplicates else None


def request_individual_logout(document,row,valid=lambda:True,pause=time.sleep,allow_matching_duplicates=False):
    target=find_close_target(document,row,allow_matching_duplicates=allow_matching_duplicates)
    if target is None or not valid():return False
    window=target.top_level_parent()
    if confirmation(window) is not None:return False
    if not valid():return False
    target.iface_invoke.Invoke()
    # The dialog may arrive late or render its buttons before the heading.
    for _ in range(12):
        pause(0.3)
        if not valid():return False
        button=confirmation(window)
        if button:
            if not valid():return False
            button.iface_invoke.Invoke()
            return True
    # A direct logout can remove the row without a modal. A still-present
    # button is not a submission. Render must verify disappearance either way.
    if confirmation(window) is not None or not valid():return False
    return find_close_target(document,row,allow_matching_duplicates=allow_matching_duplicates) is None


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
            "accountId":account_id,"capturedAt":state["capturedAt"],"closeVersion":2,
            **({"refreshedAt":state["refreshedAt"]} if state.get("refreshedAt") else {}),
            "sessions":[{"key":row["fingerprint"],"current":row["current"],
                         "ambiguous":row.get("ambiguousIdentity",False),"device":row.get("device","")}
                        for row in state["rows"]]}]})
        self.last_synchronized[account_id] = state["capturedAt"]

    @staticmethod
    def matches_blocked_device(row,job):
        model=normalized(str(job.get("blockedDevice") or ""))
        return bool(model) and job.get("reason")=="blocked_device" and normalized(str(row.get("device") or ""))==model

    def check(self,document,account_id):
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
                client.request("POST",f"revocations/{job['id']}/result",{"state":"review"})
                self.repo.set_state("browser_diagnostic_"+account_id,"Cierre individual pendiente de revisión: no se pudo identificar el dispositivo autorizado")
                continue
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
            if permission.get("validUntil",0)<=time.time()*1000:continue
            # request_individual_logout rebinds the exact row after the claim.
            if not request_individual_logout(document,rows[0],valid=lambda:self.can_act(account_id) and permission["validUntil"]>time.time()*1000,allow_matching_duplicates=blocked):
                if not self.can_act(account_id):return
                if job.get("reason")=="unrecognized_access":
                    client.request("POST",f"revocations/{job['id']}/result",{"state":"awaiting_confirmation","outcome":"unconfirmed_ui"})
                    self.repo.log("No se confirmó la acción individual en Chrome. Se comprobará con una recarga.")
                    return True
                client.request("POST",f"revocations/{job['id']}/result",{"state":"review"});continue
            client.request("POST",f"revocations/{job['id']}/result",{"state":"awaiting_confirmation"})
            reason="dispositivo bloqueado" if blocked else "acceso sin código" if job.get("reason")=="unrecognized_access" else "vencimiento"
            self.repo.log("Cierre individual solicitado por "+reason+". Falta confirmar con una lectura posterior.")
            self.repo.set_state("sync_now",True)
            # A subsequent stable list confirms disappearance. Never claim success from a click.
            return True
