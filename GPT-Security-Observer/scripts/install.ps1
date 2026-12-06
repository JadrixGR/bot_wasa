$ErrorActionPreference = 'Stop'
$observerRoot = Split-Path -Parent $PSScriptRoot
$observerPython = Join-Path $observerRoot '.venv\Scripts\python.exe'
if (-not (Test-Path -LiteralPath $observerPython)) { python -m venv (Join-Path $observerRoot '.venv') }
& $observerPython -m pip install -r (Join-Path $observerRoot 'requirements.txt')
if ($LASTEXITCODE -ne 0) { throw 'No se pudieron instalar las dependencias.' }
Push-Location -LiteralPath $observerRoot
try {
    & $observerPython -m PyInstaller --noconfirm Administrador.spec
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo compilar el administrador.' }
    & $observerPython -m PyInstaller --noconfirm Observador.spec
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo compilar el observador.' }
} finally { Pop-Location }
Write-Host 'Instalación terminada. Abre dist\Administrador.exe.'
