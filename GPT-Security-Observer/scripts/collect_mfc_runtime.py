"""Collect a pinned, Microsoft-signed x64 MFC runtime without installing it.

Microsoft permits app-local deployment of the retail MFC/CRT DLLs:
https://learn.microsoft.com/cpp/windows/redistributing-the-mfc-library
The source is the official vc_redist.x64.exe; only CAB extraction is used.
Update URL and hashes together when updating the runtime release.
"""
import hashlib
import json
import os
import re
import shutil
import struct
import subprocess
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import urlopen

import pefile


VERSION = "14.52.37029.0"
SOURCE_URL = "https://download.visualstudio.microsoft.com/download/pr/78d061c5-9ef3-42ab-98ed-3309d1095dc4/9C02C9ED120F671B900E6B9471D890E3B2414117A7E53F4AE2E855466FA2B7C9/VC_redist.x64.exe"
SOURCE_SHA256 = "9c02c9ed120f671b900e6b9471d890e3b2414117a7e53f4ae2e855466fa2b7c9"
# These hashes were verified against the signed package above, not System32.
RUNTIME_SHA256 = {
    "mfc140u.dll": "13e800455cd723159edc954082b25ab89e203e5f028b11b81d434dd8c2e7422b",
    "VCRUNTIME140.dll": "eb1ee979bf02324712346e5bdbfc59c785388bc50d18cc2688aae4b0734915a0",
    "VCRUNTIME140_1.dll": "a14b4a42a2c6df04d6d53a8340816023d953406f7f3d94996c7cab30c414ff63",
}
RUNTIME_ROOT = Path(__file__).resolve().parent.parent / "build" / "msvc-runtime" / VERSION


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def verify_microsoft_signatures(paths):
    literals = ",".join("'" + str(path.resolve()).replace("'", "''") + "'" for path in paths)
    command = """$ErrorActionPreference='Stop'
foreach ($file in @(%s)) {
    $signature=Get-AuthenticodeSignature -LiteralPath $file
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(^|, )O=Microsoft Corporation(,|$)') {
        throw ('Firma Microsoft no válida: '+[IO.Path]::GetFileName($file))
    }
}
""" % literals
    environment = dict(os.environ)
    # A build started from PowerShell 7 can export a module path that is not
    # compatible with Windows PowerShell 5. Let the child use its own modules.
    environment.pop("PSModulePath", None)
    shell = shutil.which("pwsh") or str(Path(os.environ["WINDIR"]) / "System32" / "WindowsPowerShell" / "v1.0" / "powershell.exe")
    result = subprocess.run([str(shell), "-NoProfile", "-NonInteractive", "-Command", command],
                            env=environment, capture_output=True, text=True, creationflags=subprocess.CREATE_NO_WINDOW)
    if result.returncode:
        raise RuntimeError("El runtime no tiene una firma Microsoft válida; se canceló la compilación")


def cabinet_slices(data):
    start = 0
    while True:
        start = data.find(b"MSCF", start)
        if start < 0:
            return
        if start + 36 <= len(data) and data[start + 4:start + 8] == b"\0" * 4:
            size = struct.unpack_from("<I", data, start + 8)[0]
            if size > 36 and start + size <= len(data):
                yield data[start:start + size]
        start += 4


def expand_cabinet(cabinet, destination):
    destination.mkdir(parents=True, exist_ok=True)
    result = subprocess.run([str(Path(os.environ["WINDIR"]) / "System32" / "expand.exe"),
                             str(cabinet), "-F:*", str(destination)], capture_output=True,
                            creationflags=subprocess.CREATE_NO_WINDOW)
    if result.returncode:
        raise RuntimeError("No se pudo extraer el runtime oficial de Microsoft")


def prepare_runtime(root):
    root.mkdir(parents=True, exist_ok=True)
    source = root / "vc_redist.x64.exe"
    if not source.is_file():
        with urlopen(SOURCE_URL, timeout=60) as response:
            if urlsplit(response.geturl()).hostname not in {"download.visualstudio.microsoft.com", "download.microsoft.com"}:
                raise RuntimeError("El runtime debe proceder del servidor oficial de Microsoft")
            data = response.read(64 * 1024 * 1024 + 1)
        if len(data) > 64 * 1024 * 1024 or hashlib.sha256(data).hexdigest() != SOURCE_SHA256:
            raise RuntimeError("El paquete Microsoft no coincide con la versión verificada")
        source.write_bytes(data)
    if sha256(source) != SOURCE_SHA256:
        raise RuntimeError("El paquete Microsoft fue modificado; se canceló la compilación")
    verify_microsoft_signatures([source])
    candidates = []
    # Burn bundles contain CAB containers and nested CAB payloads. Never run
    # the EXE or MSI; expand.exe only extracts the verified source's files.
    for index, data in enumerate(cabinet_slices(source.read_bytes())):
        cabinet = root / f"container-{index}.cab"
        cabinet.write_bytes(data)
        destination = root / f"container-{index}"
        expand_cabinet(cabinet, destination)
        for payload in destination.iterdir():
            if payload.is_file() and payload.read_bytes()[:4] == b"MSCF":
                nested = root / f"container-{index}-{payload.name}"
                expand_cabinet(payload, nested)
                candidates.extend(path for path in nested.iterdir() if path.is_file())
    for name, expected_hash in RUNTIME_SHA256.items():
        matches = [path for path in candidates if path.name.lower() == name.lower() + "_amd64"
                   and sha256(path) == expected_hash]
        if not matches:
            raise RuntimeError("No se encontró el DLL x64 oficial esperado: " + name)
        (root / name).write_bytes(matches[0].read_bytes())


def validate_runtime(root):
    paths = [root / name for name in RUNTIME_SHA256]
    for path in paths:
        if not path.is_file() or sha256(path) != RUNTIME_SHA256[path.name]:
            raise RuntimeError("Runtime oficial ausente o modificado: " + path.name)
        pe = pefile.PE(str(path))
        try:
            if pe.FILE_HEADER.Machine != 0x8664:
                raise RuntimeError("Se requiere el runtime Microsoft x64")
            dependencies = [entry.dll.decode("ascii") for entry in pe.DIRECTORY_ENTRY_IMPORT]
            dependencies += [entry.dll.decode("ascii") for entry in getattr(pe, "DIRECTORY_ENTRY_DELAY_IMPORT", [])]
            runtime_names = {name.lower() for name in RUNTIME_SHA256}
            for dependency in dependencies:
                if re.match(r"^(?:mfc|msvcp|vcruntime|concrt|vcomp|vcamp|vccorlib)\d.*\.dll$", dependency, re.I) and dependency.lower() not in runtime_names:
                    raise RuntimeError("Falta una dependencia transitiva del runtime: " + dependency)
        finally:
            pe.close()
    verify_microsoft_signatures(paths)
    return paths


def collect_mfc_runtime():
    if os.name != "nt":
        raise RuntimeError("Este paquete requiere Windows x64")
    if not all((RUNTIME_ROOT / name).is_file() for name in RUNTIME_SHA256):
        prepare_runtime(RUNTIME_ROOT)
    paths = validate_runtime(RUNTIME_ROOT)
    manifest = {"version": VERSION, "source": SOURCE_URL, "sourceSha256": SOURCE_SHA256,
                "architecture": "x64", "publisher": "Microsoft Corporation", "files": RUNTIME_SHA256}
    (RUNTIME_ROOT / "provenance.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    return [(str(path), ".") for path in paths]


if __name__ == "__main__":
    print(json.dumps(collect_mfc_runtime(), indent=2))
