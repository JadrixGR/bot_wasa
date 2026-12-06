"""Consume únicamente los campos visibles del perfil propio del observador."""
import hashlib
import json
import re
from collections import Counter
from datetime import datetime
from urllib.parse import urlsplit, parse_qs
from zoneinfo import ZoneInfo
from .repository import utc_now, utc
from .security import clean

MONTHS = {"ene": 1, "feb": 2, "mar": 3, "abr": 4, "may": 5, "jun": 6,
          "jul": 7, "ago": 8, "sep": 9, "sept": 9, "oct": 10, "nov": 11, "dic": 12,
          "jan": 1, "apr": 4, "aug": 8, "dec": 12}


def source_date(value, zone):
    match = re.fullmatch(r"(\d{1,2})\s+(?:de\s+)?(\w+)\.?\s+(?:de\s+)?(\d{4}),?\s+(?:a las\s+)?(\d{1,2}):(\d{2})(?:\s*([ap])\.?\s*m\.?)?", value.strip(), re.I)
    if not match:
        return None
    try:
        day, month, year, hour, minute, period = match.groups()
        hour=int(hour)
        if period:
            if not 1<=hour<=12:return None
            hour=hour%12+(12 if period.lower()=="p" else 0)
        dt = datetime(int(year), MONTHS[month.lower()], int(day), hour, int(minute), tzinfo=ZoneInfo(zone))
        return utc(dt.isoformat())
    except (ValueError, KeyError):
        return None


class BrowserProvider:
    capabilities = "Lee sesiones visibles. Resolución temporal: un minuto. No demuestra uso de TOTP."

    def __init__(self, repository):
        self.repo = repository

    def ingest(self, payload):
        account = next((a for a in self.repo.accounts() if a["id"] == payload.get("accountId") and a["enabled"]), None)
        if not account:
            raise ValueError("Cuenta no habilitada")
        url = urlsplit(str(payload.get("url", "")))
        if url.scheme != "https" or url.netloc != "chatgpt.com" or url.path != "/settings/security" or parse_qs(url.query).get("view") != ["sessions"]:
            raise ValueError("La fuente debe ser la pantalla oficial de sesiones")
        state = self.repo.browser_state(account["id"])
        if state.get("clientId") and state["clientId"] != payload.get("clientId"):
            raise ValueError("Esta cuenta ya está vinculada a otro perfil de navegador")
        now = utc_now()
        refreshed_at = utc(payload["refreshedAt"]) if payload.get("refreshedAt") else None
        if refreshed_at and datetime.fromisoformat(refreshed_at.replace("Z", "+00:00")) > datetime.fromisoformat(now.replace("Z", "+00:00")):
            raise ValueError("La recarga no puede ser posterior a la lectura")
        client_id = str(payload.get("clientId", ""))
        if not re.fullmatch(r"[a-f0-9-]{36}", client_id):
            raise ValueError("Perfil de navegador inválido")
        if payload.get("error"):
            status = "SESION CERRADA" if payload.get("error") == "signed_out" else "SIN CONFIRMAR"
            if state.get("status") != status:
                self.repo.event({"accountId": account["id"], "source": "browser", "state": "REQUIERE REVISIÓN",
                                 "eventType": "observador_sin_sesion" if status == "SESION CERRADA" else "fuente_no_disponible",
                                 "detectedAt": now}, f"source:{account['id']}:{now}")
            self.repo.set_browser_state(account["id"], {**state, "clientId": client_id, "lastSeen": now, "status": status, "candidate": None})
            return {"status": status}
        rows = payload.get("rows")
        if not isinstance(rows, list) or not 1 <= len(rows) <= 200:
            raise ValueError("Listado vacío o incompleto: no se interpretará como cierre de sesión")
        zone = str(payload.get("timezone", ""))
        ZoneInfo(zone)
        normalized, seen = [], Counter()
        # The source exposes no stable session ID. Once identical visible rows
        # collide, an ordinal cannot tell which one survives or later returns.
        # Keep that identity quarantined across reads and restarts instead of
        # silently assigning the survivor to the old ordinal's member.
        quarantined = set(state.get("ambiguousIdentities", []))
        for previous_row in state.get("rows", []):
            if previous_row.get("ambiguousIdentity"):
                identity = json.dumps([account["id"], *(previous_row[k] for k in ["service", "device", "os", "sourceTime"])])
                quarantined.add(hashlib.sha256(identity.encode()).hexdigest())
        for row in rows:
            item = {k: clean(row.get(k), 100) for k in ["service", "device", "os", "sourceTime", "location"]}
            if not item["sourceTime"] or not item["service"].startswith("ChatGPT"):
                raise ValueError("No se reconoce el formato de la sesión")
            # Location may change for an existing session. It is not its identity.
            identity = json.dumps([account["id"], item["service"], item["device"], item["os"], item["sourceTime"]])
            seen[identity] += 1
            item["fingerprint"] = hashlib.sha256(f"{identity}:{seen[identity]}".encode()).hexdigest()
            item["identity"] = identity
            item["occurredAt"] = source_date(item["sourceTime"], zone)
            item["current"] = row.get("current") is True
            normalized.append(item)
        for identity, count in seen.items():
            if count > 1:
                quarantined.add(hashlib.sha256(identity.encode()).hexdigest())
        for item in normalized:
            identity_hash = hashlib.sha256(item.pop("identity").encode()).hexdigest()
            item["ambiguousIdentity"] = identity_hash in quarantined
        signatures = sorted(r["fingerprint"] for r in normalized)
        digest = hashlib.sha256(json.dumps(signatures).encode()).hexdigest()
        candidate_at = state.get("candidateAt", now)
        stable = state.get("candidate") == digest and (datetime.fromisoformat(now.replace("Z", "+00:00")) - datetime.fromisoformat(candidate_at.replace("Z", "+00:00"))).total_seconds() >= 2
        next_state = {**state, "clientId": client_id, "lastSeen": now, "timezone": zone, "status": "LEYENDO",
                      "candidate": digest, "candidateAt": candidate_at if state.get("candidate") == digest else now,
                      "ambiguousIdentities": sorted(quarantined)}
        if stable:
            previous = set(state.get("sessions", []))
            baseline = "sessions" not in state
            for row in normalized:
                if row["fingerprint"] not in previous:
                    self.repo.event({"accountId": account["id"], "source": "browser", "state": "SIN CONFIRMAR" if baseline else "REQUIERE REVISIÓN",
                                     "eventType": "referencia_inicial" if baseline else "sesion_observador" if row["current"] else "sesion_nueva", "sessionKey":row["fingerprint"], **row},
                                    "browser:" + row["fingerprint"])
            next_state.update({"sessions": signatures, "rows": normalized, "capturedAt": now,
                               "status": "OBSERVANDO", "missing": sorted(previous - set(signatures))})
            if refreshed_at:
                next_state["refreshedAt"] = refreshed_at
            recovery_key = "recovery_" + account["id"]
            recovery = self.repo.state(recovery_key, {})
            if recovery.get("status") == "RECONECTANDO":
                self.repo.set_state(recovery_key, {"status": "RECUPERADA", "at": now})
                self.repo.log("Sesión recuperada y lectura de sesiones reanudada")
        self.repo.set_browser_state(account["id"], next_state)
        return {"status": next_state["status"], "sessions": len(normalized)}
