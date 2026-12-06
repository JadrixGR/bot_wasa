$observerRoot = Split-Path -Parent $PSScriptRoot
Start-Process -FilePath (Join-Path $observerRoot 'dist\Administrador.exe') -WindowStyle Hidden
