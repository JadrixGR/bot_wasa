$observerRoot = Split-Path -Parent $PSScriptRoot
Start-Process -FilePath (Join-Path $observerRoot 'dist\Observador.exe') -WindowStyle Hidden
