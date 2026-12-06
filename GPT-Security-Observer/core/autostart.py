"""Tarea de Windows del observador, limitada al usuario actual."""
import subprocess
import sys
from pathlib import Path


def configure(enabled, executable):
    executable=Path(executable).resolve()
    if enabled and (not executable.is_file() or executable.name!="Observador.exe"):
        raise ValueError("Primero genera Observador.exe con el instalador")
    base=Path(getattr(sys,"_MEIPASS",Path(__file__).resolve().parent.parent))
    script=base/"scripts"/"startup.ps1"
    command=["powershell.exe","-NoProfile","-NonInteractive","-File",str(script),"-ExecutablePath",str(executable)]
    if not enabled:command.append("-Disable")
    result=subprocess.run(command,capture_output=True,timeout=30,creationflags=subprocess.CREATE_NO_WINDOW)
    if result.returncode:raise RuntimeError("Windows no pudo guardar el inicio automático")
