import time
import threading
from datetime import datetime
from .repository import Repository, utc_now, utc
from .render_client import RenderClient, SyncError
from .security import Vault, InstanceLock


class ObserverService:
    def __init__(self, repo=None, vault=None, client_factory=RenderClient):
        self.repo = repo or Repository()
        self.vault = vault or Vault(self.repo.directory)
        self.client_factory = client_factory

    def supervise_browsers(self, manager):
        failures = 0
        while not self.repo.state("stop", False):
            try:
                manager.run()
                if self.repo.state("stop", False):
                    return
            except Exception:
                pass
            failures += 1
            self.repo.log("El administrador de perfiles se reiniciará; se conservan sus perfiles y sesiones")
            # Reuse this manager: surviving account workers remain tracked and
            # are not duplicated by recovery of the manager loop itself.
            for _ in range(min(60, 2 ** min(failures, 6))):
                if self.repo.state("stop", False):
                    return
                time.sleep(1)

    def poll_read_requests(self):
        if self.repo.state("stop", False):
            return
        credential = self.vault.get("render")
        if not credential:
            return
        client = self.client_factory(self.repo.config(), credential)
        requests = client.request("GET", "read-requests").get("requests", [])
        if not isinstance(requests, list) or len(requests) > 1000:
            raise SyncError("Solicitudes de lectura inválidas")
        enabled = {a["id"] for a in self.repo.accounts() if a["enabled"]}
        for item in requests:
            if not isinstance(item, dict) or item.get("accountId") not in enabled:
                continue
            try:
                not_before = utc(item.get("notBefore"))
            except (TypeError, ValueError):
                continue
            aid = item["accountId"]
            completed = self.repo.state("session_read_completed_" + aid, "")
            # Completion has a separate key so finishing A cannot erase a
            # newly received B, even while this request is in flight.
            if completed and datetime.fromisoformat(not_before.replace("Z", "+00:00")) <= datetime.fromisoformat(completed.replace("Z", "+00:00")):
                continue
            self.repo.set_state("session_read_request_" + aid, {"notBefore": not_before})

    def watch_read_requests(self, stop):
        while not stop.is_set() and not self.repo.state("stop", False):
            try:
                self.poll_read_requests()
                self.repo.set_state("read_request_error", "")
            except Exception:
                # Keep ordinary synchronization and its durable queue running,
                # including while an older server lacks this optional route.
                self.repo.set_state("read_request_error", "La comprobación rápida se reintentará")
            stop.wait(5)

    def synchronize(self):
        config = self.repo.config()
        client = self.client_factory(config, self.vault.get("render"))
        # A failed event/preferences upload must not hide a reachable PC.
        client.request("POST", "heartbeat", {"running": True})
        accounts = [{**{k: a[k] for k in ["id", "alias", "service", "command"]},
                     "enabled": bool(a["enabled"]) and not bool(a["deleted"])} for a in self.repo.accounts(True)]
        client.request("PUT", "accounts", {"accounts": accounts})
        client.request("PATCH", "preferences", {"notifications": bool(config["notifications"])})
        pending = self.repo.events(100, pending=True)
        if pending:
            result = client.request("POST", "events", {"events": pending})
            accepted = result.get("accepted", [])
            if not isinstance(accepted, list) or not set(accepted) <= {e["id"] for e in pending}:
                raise SyncError("Confirmación de eventos inválida")
            self.repo.acknowledge(accepted)
        snapshots=[]
        for account in accounts:
            state=self.repo.browser_state(account["id"])
            if account["enabled"] and state.get("status")=="OBSERVANDO":
                snapshots.append({"accountId":account["id"],"capturedAt":state["capturedAt"],"closeVersion":3,"shortTrustedLogout":True,
                                  **({"refreshedAt":state["refreshedAt"]} if state.get("refreshedAt") else {}),
                                  "sessions":[{"key":row["fingerprint"],"current":row["current"],"ambiguous":row.get("ambiguousIdentity",False),"device":row.get("device","")} for row in state["rows"]]})
        client.request("PUT", "snapshots", {"snapshots":snapshots})
        try:
            policy=client.request("GET","policies")
            models=policy.get("blockedDevices")
            if isinstance(models,list) and len(models)<=100 and all(isinstance(model,str) and 1<=len(model)<=100 for model in models):
                self.repo.set_state("security_policy",{"blockedDevices":models,"updatedAt":utc_now()})
        except SyncError:
            pass  # An older server can still synchronize during a rolling update.
        self.repo.set_state("connection", "CONECTADO")
        self.repo.set_state("last_sync", utc_now())
        self.repo.set_state("last_error", "")
        self.repo.prune()

    def run(self):
        lock = InstanceLock(self.repo.directory / "observer.lock")
        if not lock.acquire():
            return
        self.repo.set_state("stop", False)
        self.repo.set_state("started_at", utc_now())
        self.repo.log("Observador iniciado")
        from .native_browser import NativeBrowsers
        browsers=threading.Thread(target=self.supervise_browsers,args=(NativeBrowsers(self.repo),),daemon=True)
        browsers.start()
        reads_stop = threading.Event()
        reads = threading.Thread(target=self.watch_read_requests, args=(reads_stop,), daemon=True)
        reads.start()
        next_sync, failures = 0, 0
        try:
            while not self.repo.state("stop", False):
                self.repo.set_state("worker_seen", time.time())
                if self.repo.state("sync_now", False):
                    next_sync = 0
                    self.repo.set_state("sync_now", False)
                if time.time() >= next_sync:
                    try:
                        self.synchronize()
                        failures = 0
                    except Exception as error:
                        failures += 1
                        self.repo.set_state("connection", "SIN CONEXIÓN")
                        self.repo.set_state("last_error", str(error) if isinstance(error, SyncError) else "Error local recuperable; los eventos siguen guardados.")
                        if failures == 1:
                            self.repo.log("La sincronización falló; se conserva la cola para reintentar")
                    config = self.repo.config()
                    delay = min(60, 5 * 2 ** min(failures, int(config["retries"]))) if failures else int(config["heartbeat_seconds"])
                    next_sync = time.time() + delay
                    self.repo.set_state("next_sync", next_sync)
                time.sleep(1)
        finally:
            self.repo.set_state("stop", True)
            reads_stop.set()
            reads.join(timeout=5)
            browsers.join(timeout=15)
            try:
                config = self.repo.config()
                self.client_factory(config, self.vault.get("render")).request("POST", "heartbeat", {"running": False})
            except Exception:
                pass
            self.repo.set_state("worker_seen", 0)
            self.repo.log("Observador detenido voluntariamente")
            lock.close()
