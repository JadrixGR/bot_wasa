"""Recuperación limitada al perfil vinculado; los desafíos se dejan al propietario."""
import time
from urllib.parse import urlsplit
from .security import LoginVault, current_totp


class Recovery:
    def __init__(self, repo, vault=None, now=time.time):
        self.repo, self.vault, self.now = repo, vault or LoginVault(repo.directory), now

    def action(self, payload):
        account_id = payload.get("accountId")
        account = next((a for a in self.repo.accounts() if a["id"] == account_id and a["enabled"]), None)
        browser = self.repo.browser_state(account_id)
        if not account or not browser.get("clientId") or browser["clientId"] != payload.get("clientId"):
            return {"status": "REQUIERE_INTERVENCION"}
        config = self.repo.state("recovery_config_" + account_id, {})
        if not config.get("enabled"):
            return {"status": "RECUPERACION_DESACTIVADA"}
        now = self.now()
        key = "recovery_" + account_id
        state = self.repo.state(key, {})
        phase = payload.get("phase")
        if phase == "challenge":
            self.repo.set_state(key, {**state, "status": "REQUIERE_INTERVENCION", "blocked": True})
            self.repo.log("La recuperación requiere intervención del propietario")
            return {"status": "REQUIERE_INTERVENCION"}
        if phase == "recovered":
            # Only the sessions provider may declare recovery after a stable read.
            return {"status": "ESPERANDO_LECTURA_DE_SESIONES"}
        if state.get("blocked"):
            return {"status": "REQUIERE_INTERVENCION"}
        url = urlsplit(str(payload.get("url", "")))
        official_auth = url.netloc == "auth.openai.com" or (url.netloc == "chatgpt.com" and url.path == "/auth/login" and phase == "email")
        if url.scheme != "https" or not official_auth or phase not in {"email", "password", "totp"}:
            return {"status": "REQUIERE_INTERVENCION"}
        attempts = [t for t in state.get("attempts", []) if now - t < 1800]
        active = state.get("until", 0) > now
        if not active:
            if len(attempts) >= 2:
                return {"status": "ESPERANDO", "retryAt": attempts[0] + 1800}
            attempts.append(now)
            state = {"attempts": attempts, "until": now + 180, "steps": [], "status": "RECONECTANDO"}
        if phase in state.get("steps", []):
            # Never repeatedly submit the same step or spin through invalid passwords.
            return {"status": "ESPERANDO"}
        credential = self.vault.get(account_id)
        if not credential:
            return {"status": "SIN_CREDENCIALES"}
        registered_email = str(account.get("email", "")).strip().casefold()
        credential_email = str(credential.get("email", "")).strip().casefold()
        if not registered_email or credential_email != registered_email:
            # Never sign this profile into a different account, including when
            # credentials change between already completed recovery steps.
            return {"status": "REQUIERE_INTERVENCION"}
        if phase == "password" and "email" not in state.get("steps", []):
            # A resumed official form may already identify its remembered account.
            # Only accept that prior step when the UI, registered account and
            # encrypted credential all identify the same email address.
            remembered = str(payload.get("rememberedEmail", "")).strip().casefold()
            if remembered and remembered == account.get("email", "").strip().casefold() == credential.get("email", "").strip().casefold():
                state["steps"].append("email")
        prerequisites = {"email": [], "password": ["email"], "totp": ["email", "password"]}
        if not set(prerequisites[phase]) <= set(state.get("steps", [])):
            return {"status": "REQUIERE_INTERVENCION"}
        if phase == "totp":
            code = current_totp(credential["secret"], now)
            if code["expiresAt"] - now < 8:
                return {"status": "ESPERANDO", "retryAt": code["expiresAt"] + 1}
            value = code["code"]
        else:
            value = credential[phase]
        state["steps"].append(phase)
        self.repo.set_state(key, state)
        # Only the field on the verified official page in this account's profile receives it.
        return {"status": "CONTINUAR", "phase": phase, "value": value}
