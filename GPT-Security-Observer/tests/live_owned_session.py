"""Prueba manual explícita sobre un segundo perfil creado por el observador.

No forma parte de unittest ni se incluye en los ejecutables. No acepta IDs de
sesiones de clientes: deriva el destino de la sesión actual del perfil de prueba.
"""
import sys
import time
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parent.parent))
from core.repository import Repository
from core.observer_service import ObserverService
from core.session_revoker import SessionRevoker,find_close_target,request_individual_logout


def install_probe():
    original=SessionRevoker.check
    def check(self,document,account_id,dialog_root=None):
        if original(self,document,account_id,dialog_root=dialog_root):return True
        test=self.repo.state("local_closure_test",{})
        if account_id!=test.get("controller") or test.get("phase") in {"complete","failed"}:return
        accounts={a["id"]:a for a in self.repo.accounts()}
        secondary=accounts.get(test.get("temporaryAccount"))
        controller=accounts.get(account_id)
        if not secondary or not controller or secondary["alias"]!="PRUEBA CIERRE LOCAL" or secondary["email"]!=controller["email"]:return
        main_state=self.repo.browser_state(account_id)
        if main_state.get("status")!="OBSERVANDO":return
        if test.get("phase")=="waiting_for_login":
            other=self.repo.browser_state(secondary["id"])
            current=[r for r in other.get("rows",[]) if r.get("current")]
            if other.get("status")!="OBSERVANDO" or len(current)!=1:return
            keys=("service","device","os","sourceTime")
            match=[r for r in main_state.get("rows",[]) if not r.get("current") and not r.get("ambiguousIdentity") and all(r[k]==current[0][k] for k in keys)]
            if len(match)!=1:return
            target=find_close_target(document,match[0])
            if target is None:return
            self.repo.set_state("recovery_config_"+secondary["id"],{"enabled":False})
            self.repo.save_account({**secondary,"enabled":False},secondary["id"])
            test.update({"phase":"invoking","target":match[0]["fingerprint"],"before":len(main_state["rows"]),"startedAt":time.time()})
            self.repo.set_state("local_closure_test",test)
            if not request_individual_logout(document,match[0]):
                test["phase"]="failed";self.repo.set_state("local_closure_test",test);return
            test["phase"]="clicked";self.repo.set_state("local_closure_test",test)
            self.repo.log("Prueba de cierre: solicitado exclusivamente sobre el perfil temporal propio")
        elif test.get("phase") in {"clicked","invoking"} and test.get("target") not in main_state.get("sessions",[]):
            test.update({"phase":"complete","after":len(main_state["rows"]),"confirmedAt":time.time()})
            self.repo.set_state("local_closure_test",test)
            self.repo.log("Prueba de cierre del perfil temporal confirmada por la lista de sesiones")
    SessionRevoker.check=check


if __name__=="__main__":
    if sys.argv[1:]!=["--execute-owned-session-test"]:raise SystemExit("Se requiere iniciar explícitamente la prueba de perfil propio")
    install_probe()
    ObserverService().run()
