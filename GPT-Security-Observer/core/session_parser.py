"""Lectura de la lista visible de sesiones; sin cookies ni API privada."""
import re
from datetime import datetime

SESSION_URL = "https://chatgpt.com/settings/security?view=sessions"
SERVICE_NAME = r"ChatGPT (?:Web|Android App|iOS App|Windows App|macOS App|Desktop|macOS|Windows)"
SERVICE_TITLE = re.compile(SERVICE_NAME + r"(?:\s*,\s*" + SERVICE_NAME + r")*")
# A single visible title may list multiple applications for one device. Split
# on title lines, not on each occurrence of ChatGPT inside that same title.
TITLE = re.compile(r"(?=^[ \t]*ChatGPT )", re.M)
DATE = re.compile(r"(?P<day>\d{1,2})\s+(?:de\s+)?(?P<month>\w+)\.?\s+(?:de\s+)?(?P<year>\d{4}),?\s+(?:a las\s+)?(?P<hour>\d{1,2}):(?P<minute>\d{2})(?:\s*(?P<period>[ap])\.?\s*m\.?)?",re.I)
ENGLISH_DATE = re.compile(r"(?P<month>[A-Za-z]+)\.?\s+(?P<day>\d{1,2}),\s+(?P<year>\d{4})\s+at\s+(?P<hour>\d{1,2}):(?P<minute>\d{2})(?:\s*(?P<period>[ap])\.?\s*m\.?)?",re.I)
MONTHS = {"ene": 1, "feb": 2, "mar": 3, "abr": 4, "may": 5, "jun": 6,
          "jul": 7, "ago": 8, "sep": 9, "sept": 9, "oct": 10, "nov": 11, "dic": 12,
          "jan": 1, "apr": 4, "aug": 8, "dec": 12,
          "january": 1, "february": 2, "march": 3, "april": 4, "june": 6,
          "july": 7, "august": 8, "september": 9, "october": 10, "november": 11, "december": 12,
          "enero": 1, "febrero": 2, "marzo": 3, "abril": 4, "mayo": 5, "junio": 6,
          "julio": 7, "agosto": 8, "septiembre": 9, "octubre": 10, "noviembre": 11, "diciembre": 12}


def session_datetime(value):
    """Parse the visible minute in either UI language, without guessing locale."""
    match = DATE.fullmatch(value.strip()) or ENGLISH_DATE.fullmatch(value.strip())
    if not match:
        return None
    parts = match.groupdict()
    try:
        hour = int(parts["hour"])
        period = parts["period"]
        if period:
            if not 1 <= hour <= 12:
                return None
            hour = hour % 12 + (12 if period.lower() == "p" else 0)
        return datetime(int(parts["year"]), MONTHS[parts["month"].lower()], int(parts["day"]), hour, int(parts["minute"]))
    except (ValueError, KeyError):
        return None


def parse_sessions(content):
    headings=list(re.finditer(r"Sesiones activas|Active sessions", content))
    if not headings:
        raise ValueError("No está abierta la pantalla de sesiones")
    # Ignore navigation outside the actual sessions heading (e.g. sidebar Show more).
    content=content[headings[-1].start():]
    if re.search(r"Cargando|Loading",content):
        raise ValueError("La lista todavía está cargando")
    if re.search(r"Mostrar m[aá]s|Show more",content):
        raise ValueError("La lista tiene más resultados sin mostrar")
    chunks = TITLE.split(content)[1:]
    if not 1 <= len(chunks) <= 200:
        raise ValueError("Listado incompleto")
    rows=[]
    for chunk in chunks:
        lines=chunk.splitlines()
        title=lines[0].strip()
        if not SERVICE_TITLE.fullmatch(title):
            raise ValueError("Tipo de sesión no reconocido")
        parts=[p.strip() for p in re.split(r"\n|[·•]","\n".join(lines[1:])) if p.strip()]
        index=next((i for i,p in enumerate(parts) if session_datetime(p) is not None),None)
        if index is None or index<2:raise ValueError("Formato de sesión no reconocido")
        location=parts[index+1] if index+1<len(parts) else ""
        if re.match(r"Cerrar sesi[oó]n|Log out|Sign out|Sesi[oó]n actual|Current session|Dispositivo de confianza|Trusted device",location):location=""
        rows.append({"service":title,"device":parts[index-2],"os":parts[index-1],"sourceTime":parts[index],"location":location,
                     "current":bool(re.search(r"Sesi[oó]n actual|Current session",chunk))})
    if sum(r["current"] for r in rows)!=1:raise ValueError("No se identifica la sesión del observador")
    return rows
