import hashlib
import json
import re
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from .security import clean, data_dir

STATES = ["VERIFICADO", "ALERTA RECIBIDA", "PENDIENTE", "SIN CONFIRMAR", "REQUIERE REVISIÓN"]
DEFAULTS = {"url": "https://whatsapp-qr-render-bot.onrender.com", "timezone": "America/Lima", "source_timezone": "America/Lima",
            "heartbeat_seconds": 60, "poll_seconds": 120, "timeout_seconds": 15, "retries": 5,
            "retention_days": 180, "notifications": True, "background_browser": True}


def utc_now():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def utc(value, optional=False):
    if not value and optional:
        return None
    parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise ValueError("La fecha necesita zona horaria")
    return parsed.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


class Repository:
    def __init__(self, directory=None):
        self.directory = Path(directory or data_dir())
        self.directory.mkdir(parents=True, exist_ok=True)
        self.path = self.directory / "observer.sqlite3"
        with self.connect() as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript("""
              CREATE TABLE IF NOT EXISTS accounts(id TEXT PRIMARY KEY,alias TEXT NOT NULL UNIQUE COLLATE NOCASE,
                email TEXT NOT NULL,service TEXT NOT NULL,command TEXT NOT NULL,enabled INTEGER NOT NULL,deleted INTEGER NOT NULL DEFAULT 0);
              CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
              CREATE TABLE IF NOT EXISTS runtime(key TEXT PRIMARY KEY,value TEXT NOT NULL);
              CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY,fingerprint TEXT UNIQUE NOT NULL,payload TEXT NOT NULL,
                synced INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,next_attempt REAL NOT NULL DEFAULT 0);
              CREATE TABLE IF NOT EXISTS browser_state(account_id TEXT PRIMARY KEY,payload TEXT NOT NULL);
              CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY,at TEXT NOT NULL,action TEXT NOT NULL);
            """)

    @contextmanager
    def connect(self):
        db = sqlite3.connect(self.path, timeout=15)
        db.row_factory = sqlite3.Row
        try:
            with db:
                yield db
        finally:
            db.close()

    def config(self):
        with self.connect() as db:
            return {**DEFAULTS, **{r["key"]: json.loads(r["value"]) for r in db.execute("SELECT * FROM settings")}}

    @staticmethod
    def validate_configuration(values):
        from zoneinfo import ZoneInfo
        from .render_client import validate_url
        values = dict(values)
        allowed = set(DEFAULTS) | {"observer_id", "autostart"}
        if not set(values) <= allowed:
            raise ValueError("Configuración desconocida")
        if "url" in values:
            values["url"] = validate_url(values["url"])
        for key in ("timezone", "source_timezone"):
            if key in values:
                ZoneInfo(values[key])
        ranges = {"heartbeat_seconds": (30, 60), "poll_seconds": (60, 3600), "timeout_seconds": (5, 60), "retries": (1, 10), "retention_days": (30, 3650)}
        for key, (low, high) in ranges.items():
            if key in values and not low <= int(values[key]) <= high:
                raise ValueError(f"{key}: usa un valor de {low} a {high}")
        return values

    def configure(self, values):
        values = self.validate_configuration(values)
        with self.connect() as db:
            db.executemany("INSERT OR REPLACE INTO settings VALUES(?,?)", [(k, json.dumps(v)) for k, v in values.items()])

    def state(self, key, default=None):
        with self.connect() as db:
            row = db.execute("SELECT value FROM runtime WHERE key=?", (key,)).fetchone()
            return json.loads(row[0]) if row else default

    def set_state(self, key, value):
        with self.connect() as db:
            db.execute("INSERT OR REPLACE INTO runtime VALUES(?,?)", (key, json.dumps(value)))

    def accounts(self, include_deleted=False):
        with self.connect() as db:
            return [dict(row) for row in db.execute("SELECT * FROM accounts WHERE deleted=0 OR ? ORDER BY alias", (include_deleted,))]

    def save_account(self, values, account_id=None):
        alias, email = clean(values.get("alias"), 60), str(values.get("email", "")).strip()
        if not alias or len(email) > 254 or email and not re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", email):
            raise ValueError("Alias o correo inválido")
        command = clean(values.get("command"), 34).lower()
        if command and not re.fullmatch(r"/[a-z0-9_-]{2,32}", command):
            raise ValueError("Usa el comando exacto del autenticador, por ejemplo /gpt01")
        account_id = account_id or str(uuid.uuid4())
        with self.connect() as db:
            db.execute("INSERT INTO accounts VALUES(?,?,?,?,?,?,0) ON CONFLICT(id) DO UPDATE SET alias=excluded.alias,email=excluded.email,service=excluded.service,command=excluded.command,enabled=excluded.enabled,deleted=0",
                       (account_id, alias, email, clean(values.get("service") or "ChatGPT Plus", 60), command, int(bool(values.get("enabled", True)))))
        self.log("Cuenta guardada")
        return account_id

    def delete_account(self, account_id):
        # Archive preserves the evidence history and pending delivery; revocable.
        with self.connect() as db:
            db.execute("UPDATE accounts SET deleted=1,enabled=0 WHERE id=?", (account_id,))
        self.log("Cuenta archivada")

    def event(self, values, fingerprint=None):
        account = next((a for a in self.accounts(True) if a["id"] == values.get("accountId")), None)
        if not account:
            raise ValueError("Cuenta no encontrada")
        source = values.get("source", "manual")
        state = values.get("state", "SIN CONFIRMAR")
        if source not in {"browser", "manual", "import"} or state not in STATES:
            raise ValueError("Fuente o estado inválido")
        if state == "VERIFICADO" and not (source == "manual" and values.get("evidenceReviewed") is True):
            raise ValueError("Para verificar necesitas revisar la evidencia oficial")
        event = {"id": str(uuid.uuid4()), "accountId": account["id"], "alias": account["alias"], "source": source,
                 "state": state, "eventType": clean(values.get("eventType") or "revision_manual", 40),
                 "occurredAt": utc(values.get("occurredAt"), True), "detectedAt": utc(values.get("detectedAt") or utc_now()),
                 "evidenceReviewed": values.get("evidenceReviewed") is True, "simulated": values.get("simulated") is True}
        if values.get("sessionKey"):
            if not re.fullmatch(r"[a-f0-9]{64}",values["sessionKey"]):raise ValueError("Referencia de sesión inválida")
            event["sessionKey"]=values["sessionKey"]
        for field, maximum in [("device", 100), ("os", 60), ("browser", 60), ("location", 100), ("sourceTime", 100)]:
            event[field] = clean(values.get(field), maximum)
        identity = fingerprint or hashlib.sha256(json.dumps({k: v for k, v in event.items() if k not in {"id", "detectedAt"}}, sort_keys=True).encode()).hexdigest()
        with self.connect() as db:
            db.execute("INSERT OR IGNORE INTO events(id,fingerprint,payload) VALUES(?,?,?)", (event["id"], identity, json.dumps(event)))
            row = db.execute("SELECT id FROM events WHERE fingerprint=?", (identity,)).fetchone()
        return row[0]

    def events(self, limit=1000, pending=False):
        with self.connect() as db:
            order="ASC" if pending else "DESC"
            rows = db.execute("SELECT * FROM events WHERE (?=0 OR synced=0) ORDER BY rowid "+order+" LIMIT ?", (pending, limit))
            return [{**json.loads(r["payload"]), "synced": bool(r["synced"]), "attempts": r["attempts"]} for r in rows]

    def acknowledge(self, ids):
        with self.connect() as db:
            db.executemany("UPDATE events SET synced=1 WHERE id=?", [(item,) for item in ids])

    def prune(self):
        days=int(self.config()["retention_days"])
        with self.connect() as db:
            db.execute("DELETE FROM events WHERE synced=1 AND julianday(json_extract(payload,'$.detectedAt')) < julianday('now', ?)", (f"-{days} days",))

    def stats(self):
        with self.connect() as db:
            return {"total":db.execute("SELECT COUNT(*) FROM events").fetchone()[0],
                    "pending":db.execute("SELECT COUNT(*) FROM events WHERE synced=0").fetchone()[0]}

    def browser_state(self, account_id):
        with self.connect() as db:
            row = db.execute("SELECT payload FROM browser_state WHERE account_id=?", (account_id,)).fetchone()
            return json.loads(row[0]) if row else {}

    def set_browser_state(self, account_id, value):
        with self.connect() as db:
            db.execute("INSERT OR REPLACE INTO browser_state VALUES(?,?)", (account_id, json.dumps(value)))

    def log(self, action):
        # Callers supply fixed operational messages, never network payloads.
        with self.connect() as db:
            db.execute("INSERT INTO audit(at,action) VALUES(?,?)", (utc_now(), clean(action, 160)))
            db.execute("DELETE FROM audit WHERE id NOT IN (SELECT id FROM audit ORDER BY id DESC LIMIT 2000)")

    def logs(self):
        with self.connect() as db:
            return [dict(row) for row in db.execute("SELECT at,action FROM audit ORDER BY id DESC LIMIT 200")]
