"""Credenciales cifradas localmente mediante DPAPI del usuario de Windows."""
import json
import os
import re
import subprocess
from pathlib import Path


def data_dir():
    target = Path(os.environ.get("GSO_DATA_DIR") or Path(os.environ.get("LOCALAPPDATA", Path.home())) / "GPT Security Observer")
    first = not target.exists()
    target.mkdir(parents=True, exist_ok=True)
    if first and os.name == "nt":
        user = f"{os.environ['USERDOMAIN']}\\{os.environ['USERNAME']}"
        result = subprocess.run(["icacls", str(target), "/inheritance:r", "/grant:r", f"{user}:(OI)(CI)F", "*S-1-5-18:(OI)(CI)F"],
                                capture_output=True, creationflags=subprocess.CREATE_NO_WINDOW)
        if result.returncode:
            raise RuntimeError("No se pudieron proteger los permisos de la carpeta local.")
    return target


def clean(value, maximum=160):
    value = str(value or "").strip()
    if len(value) > maximum or re.search(r"[\x00-\x1f]|otpauth:|bearer\s|password\s*[:=]|secret\s*[:=]|[A-Za-z0-9_+/=-]{45,}|\b\d{6}\b", value, re.I):
        raise ValueError("Texto inválido; no introduzcas contraseñas, tokens ni códigos.")
    return value


class Vault:
    def __init__(self, directory=None):
        self.directory = Path(directory or data_dir())

    def _path(self, name):
        if name not in {"render", "gmail"} and not re.fullmatch(r"login-[a-f0-9-]{36}", name):
            raise ValueError("Credencial desconocida")
        return self.directory / f"{name}.dpapi"

    def put(self, name, value):
        if os.name != "nt":
            raise RuntimeError("Las credenciales requieren DPAPI en Windows.")
        import win32crypt
        encrypted = win32crypt.CryptProtectData(json.dumps(value).encode(), "GPT Security Observer", None, None, None, 1)
        target = self._path(name)
        temporary = target.with_suffix(".tmp")
        temporary.write_bytes(encrypted)
        temporary.replace(target)

    def get(self, name):
        target = self._path(name)
        if not target.exists():
            return None
        if os.name != "nt":
            raise RuntimeError("DPAPI requiere Windows.")
        import win32crypt
        return json.loads(win32crypt.CryptUnprotectData(target.read_bytes(), None, None, None, 1)[1])

    def remove(self, name):
        self._path(name).unlink(missing_ok=True)


class LoginVault:
    """Opt-in por cuenta. Nunca se incorpora a eventos, SQLite ni sincronización."""
    def __init__(self, directory=None):
        self.vault = Vault(directory)

    @staticmethod
    def name(account_id):
        import uuid
        return "login-" + str(uuid.UUID(account_id))

    def save(self, account_id, email, password, secret):
        import base64
        email = str(email).strip()
        secret = re.sub(r"\s+", "", str(secret)).upper().rstrip("=")
        if not re.fullmatch(r"[^\s@|]+@[^\s@|]+\.[^\s@|]+", email) or len(email) > 254:
            raise ValueError("Correo inválido")
        if not isinstance(password, str) or not 1 <= len(password) <= 1024:
            raise ValueError("Contraseña inválida")
        if not re.fullmatch(r"[A-Z2-7]{16,128}", secret):
            raise ValueError("Se necesita la clave permanente Base32, no el código de seis dígitos")
        try:
            base64.b32decode(secret + "=" * (-len(secret) % 8))
        except Exception:
            raise ValueError("Clave del autenticador inválida") from None
        self.vault.put(self.name(account_id), {"email": email, "password": password, "secret": secret})

    def get(self, account_id):
        return self.vault.get(self.name(account_id))

    def exists(self, account_id):
        return self.vault._path(self.name(account_id)).exists()

    def remove(self, account_id):
        self.vault.remove(self.name(account_id))


def current_totp(secret, timestamp=None):
    """TOTP estándar, SHA1/6 dígitos/30 s. Resultado solo para el formulario local."""
    import base64
    import hashlib
    import hmac
    import struct
    import time
    timestamp = time.time() if timestamp is None else timestamp
    key = base64.b32decode(secret + "=" * (-len(secret) % 8))
    digest = hmac.new(key, struct.pack(">Q", int(timestamp // 30)), hashlib.sha1).digest()
    offset = digest[-1] & 15
    number = (struct.unpack(">I", digest[offset:offset + 4])[0] & 0x7fffffff) % 1000000
    return {"code": f"{number:06d}", "expiresAt": (int(timestamp // 30) + 1) * 30}


class InstanceLock:
    def __init__(self, filename):
        self.filename, self.handle = filename, None

    def acquire(self):
        import msvcrt
        self.handle = open(self.filename, "a+b")
        self.handle.seek(0)
        if not self.handle.read(1):
            self.handle.write(b"0")
            self.handle.flush()
        self.handle.seek(0)
        try:
            msvcrt.locking(self.handle.fileno(), msvcrt.LK_NBLCK, 1)
            return True
        except OSError:
            self.handle.close()
            self.handle = None
            return False

    def close(self):
        if self.handle:
            self.handle.close()
            self.handle = None
