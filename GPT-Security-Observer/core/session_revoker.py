"""Cierre individual por vencimiento validado por Render; nunca cerrar todas."""
import re
import time
from .render_client import RenderClient
from .security import Vault


def normalized(value):return " ".join(value.split()).casefold()


def find_close_target(document,row):
    if row.get("current") or row.get("ambiguousIdentity"):return None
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
    return matches[0] if len(matches)==1 else None


def request_individual_logout(document,row,valid=lambda:True,pause=time.sleep):
    target=find_close_target(document,row)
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
    def __init__(self,repo):self.repo=repo

    def check(self,document,account_id):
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
        jobs=client.request("GET","revocations").get("jobs",[])
        for job in jobs:
            if job.get("accountId")!=account_id:continue
            rows=[row for row in state.get("rows",[]) if row["fingerprint"]==job.get("sessionKey")]
            target=find_close_target(document,rows[0]) if len(rows)==1 else None
            if target is None:
                client.request("POST",f"revocations/{job['id']}/result",{"state":"review"})
                self.repo.set_state("browser_diagnostic_"+account_id,"Cierre por vencimiento pendiente de revisión: sesión no identificada de forma única")
                continue
            permission=client.request("POST",f"revocations/{job['id']}/claim",{})
            if not permission.get("allowed") or permission.get("sessionKey")!=job["sessionKey"] or permission.get("accountId")!=account_id:continue
            if permission.get("validUntil",0)<=time.time()*1000:continue
            # Rebind the exact visible row after the renewal check, not a stale button.
            target=find_close_target(document,rows[0])
            if target is None or permission["validUntil"]<=time.time()*1000:
                client.request("POST",f"revocations/{job['id']}/result",{"state":"review"});continue
            if not request_individual_logout(document,rows[0],valid=lambda:permission["validUntil"]>time.time()*1000):
                client.request("POST",f"revocations/{job['id']}/result",{"state":"review"});continue
            client.request("POST",f"revocations/{job['id']}/result",{"state":"awaiting_confirmation"})
            self.repo.log("Cierre individual solicitado por vencimiento; falta confirmar con una lectura posterior")
            self.repo.set_state("sync_now",True)
            # A subsequent stable list confirms disappearance. Never claim success from a click.
            return
