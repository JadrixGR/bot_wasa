"""Cierre individual autorizado por Render; nunca cerrar todas las sesiones."""
import re
import time
from .render_client import RenderClient
from .security import Vault


def normalized(value):return " ".join(value.split()).casefold()


def find_close_target(document,row,allow_matching_duplicates=False):
    if row.get("current") or row.get("ambiguousIdentity") and not allow_matching_duplicates:return None
    required={normalized(row[key]) for key in ("service","device","os","sourceTime")}
    matches=[]
    nodes=document.descendants()
    starts=[i for i,node in enumerate(nodes) if node.element_info.control_type=="Text" and re.fullmatch(r"ChatGPT (?:Web|Android App|iOS App|Desktop|macOS|Windows)",(node.element_info.name or "").strip())]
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
    target.iface_invoke.Invoke()
    # The official UI asks a second, individual confirmation. Bind the buttons
    # to that dialog's exact heading; never use a global "log out all" action.
    for _ in range(4):
        pause(0.4)
        if not valid():return False
        headings=[n for n in window.descendants(control_type="Text") if re.fullmatch(r"¿?Cerrar sesi[oó]n\?|Log out\?|Sign out\?",(n.element_info.name or "").strip(),re.I)]
        for heading in headings:
            parent=heading.parent()
            for _ in range(8):
                texts="\n".join(n.window_text() for n in parent.descendants(control_type="Text"))
                if re.search(r"todas.{0,30}sesiones|todos.{0,30}dispositivos|all.{0,30}(?:sessions|devices)",texts,re.I):return False
                buttons=[n for n in parent.descendants(control_type="Button") if n.is_enabled()]
                confirm=[n for n in buttons if re.fullmatch(r"Cerrar sesi[oó]n|Log out|Sign out",(n.element_info.name or "").strip(),re.I)]
                cancel=[n for n in buttons if re.fullmatch(r"Cancelar|Cancel",(n.element_info.name or "").strip(),re.I)]
                if len(confirm)==1 and len(cancel)==1:
                    if not valid():return False
                    confirm[0].iface_invoke.Invoke()
                    return True
                if parent.element_info.control_type in {"Document","Window"}:break
                parent=parent.parent()
    # Some versions close directly. Only the following snapshot can confirm it.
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
            "accountId":account_id,"capturedAt":state["capturedAt"],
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
        audit_key="revocation_targets_"+account_id
        previous=self.repo.state(audit_key,{})
        if previous.get("snapshot")!=state.get("candidate") or previous.get("version")!=2:
            candidates=[row for row in state.get("rows",[]) if not row.get("current") and not row.get("ambiguousIdentity")]
            matched=sum(find_close_target(document,row) is not None for row in candidates)
            self.repo.set_state(audit_key,{"snapshot":state.get("candidate"),"candidates":len(candidates),"matched":matched,"readOnly":True,"version":2})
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
            # Rebind the exact visible row after the renewal check, not a stale button.
            target=find_close_target(document,rows[0],allow_matching_duplicates=blocked)
            if target is None or permission["validUntil"]<=time.time()*1000:
                client.request("POST",f"revocations/{job['id']}/result",{"state":"review"});continue
            if not request_individual_logout(document,rows[0],valid=lambda:self.can_act(account_id) and permission["validUntil"]>time.time()*1000,allow_matching_duplicates=blocked):
                if not self.can_act(account_id):return
                client.request("POST",f"revocations/{job['id']}/result",{"state":"review"});continue
            client.request("POST",f"revocations/{job['id']}/result",{"state":"awaiting_confirmation"})
            reason="dispositivo bloqueado" if blocked else "vencimiento"
            self.repo.log("Cierre individual solicitado por "+reason+"; falta confirmar con una lectura posterior")
            self.repo.set_state("sync_now",True)
            # A subsequent stable list confirms disappearance. Never claim success from a click.
            return True
