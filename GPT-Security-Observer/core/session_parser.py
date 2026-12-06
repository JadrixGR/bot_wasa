"""Lectura de la lista visible de sesiones; sin cookies ni API privada."""
import re

SESSION_URL = "https://chatgpt.com/settings/security?view=sessions"
TITLE = re.compile(r"(?=ChatGPT (?:Web|Android App|iOS App|Desktop|macOS|Windows))")
DATE = re.compile(r"^\d{1,2}\s+(?:de\s+)?\w+\.?\s+(?:de\s+)?\d{4},?\s+(?:a las\s+)?\d{1,2}:\d{2}(?:\s*[ap]\.?\s*m\.?)?$",re.I)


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
        title=re.match(r"ChatGPT (?:Web|Android App|iOS App|Desktop|macOS|Windows)",chunk).group()
        parts=[p.strip() for p in re.split(r"\n|[·•]",chunk[len(title):]) if p.strip()]
        index=next((i for i,p in enumerate(parts) if DATE.fullmatch(p)),None)
        if index is None or index<2:raise ValueError("Formato de sesión no reconocido")
        location=parts[index+1] if index+1<len(parts) else ""
        if re.match(r"Cerrar sesi[oó]n|Log out|Sign out|Sesi[oó]n actual|Current session|Dispositivo de confianza|Trusted device",location):location=""
        rows.append({"service":title,"device":parts[index-2],"os":parts[index-1],"sourceTime":parts[index],"location":location,
                     "current":bool(re.search(r"Sesi[oó]n actual|Current session",chunk))})
    if sum(r["current"] for r in rows)!=1:raise ValueError("No se identifica la sesión del observador")
    return rows
