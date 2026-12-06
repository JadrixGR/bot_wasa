$observerRoot = Split-Path -Parent $PSScriptRoot
& (Join-Path $observerRoot 'dist\Observador.exe') --stop
