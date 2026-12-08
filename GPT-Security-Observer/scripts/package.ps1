param([switch]$SkipZip)
$ErrorActionPreference = 'Stop'
$observerRoot = Split-Path -Parent $PSScriptRoot
$installerRoot = Join-Path $observerRoot 'installer'
$releaseRoot = Join-Path $observerRoot 'release'
$buildRoot = Join-Path $observerRoot 'build\installer'
$python = Join-Path $observerRoot '.venv\Scripts\python.exe'
& $python (Join-Path $PSScriptRoot 'verify_worker.py') (Join-Path $releaseRoot 'Observador.exe') --test-payment
if ($LASTEXITCODE -ne 0) { throw 'El código del ejecutable no coincide con las fuentes; no se generó el instalador.' }
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $compiler)) { throw 'No se encontró el compilador C# de .NET Framework para Windows x64.' }
New-Item -ItemType Directory -Path $buildRoot,$releaseRoot -Force | Out-Null
$payload = @(
    @{ Name='Administrador.exe'; Path=(Join-Path $releaseRoot 'Administrador.exe'); Resource='package.file0' },
    @{ Name='Observador.exe'; Path=(Join-Path $releaseRoot 'Observador.exe'); Resource='package.file1' },
    @{ Name='Guia.txt'; Path=(Join-Path $installerRoot 'Guia.txt'); Resource='package.file2' }
)
$hashLines = @()
foreach ($item in $payload) {
    if (-not (Test-Path -LiteralPath $item.Path -PathType Leaf)) { throw ('Falta el archivo actualizado: ' + $item.Path) }
    $item.Hash = (Get-FileHash -LiteralPath $item.Path -Algorithm SHA256).Hash.ToLowerInvariant()
    $hashLines += ($item.Hash + '|' + $item.Resource + '|' + $item.Name)
}
$hashManifest = Join-Path $buildRoot 'payload.sha256'
[IO.File]::WriteAllLines($hashManifest, $hashLines, (New-Object Text.UTF8Encoding($false)))
$installer = Join-Path $releaseRoot 'GPT-Security-Observer-Instalador-1.0.10.exe'
$arguments = @('/nologo','/target:winexe','/platform:x64','/optimize+',('/out:' + $installer),('/win32manifest:' + (Join-Path $installerRoot 'app.manifest')),
    '/reference:System.dll','/reference:System.Core.dll','/reference:System.Drawing.dll','/reference:System.Windows.Forms.dll',
    ('/resource:' + $hashManifest + ',package.hashes'))
foreach ($item in $payload) { $arguments += ('/resource:' + $item.Path + ',' + $item.Resource) }
$arguments += (Join-Path $installerRoot 'Installer.cs')
& $compiler @arguments
if ($LASTEXITCODE -ne 0) { throw 'No se pudo compilar el instalador.' }
$verifyOut = Join-Path $buildRoot 'verify.stdout.txt'
$verifyError = Join-Path $buildRoot 'verify.stderr.txt'
$verify = Start-Process -FilePath $installer -ArgumentList '/verificar' -Wait -PassThru -WindowStyle Hidden -RedirectStandardOutput $verifyOut -RedirectStandardError $verifyError
if ($verify.ExitCode -ne 0) { throw ('Falló la verificación del instalador: ' + (Get-Content -LiteralPath $verifyError -Raw)) }
& (Join-Path $installerRoot 'Test-Launch.ps1') -InstallerPath $installer
Copy-Item -LiteralPath (Join-Path $installerRoot 'Guia.txt') -Destination (Join-Path $releaseRoot 'Guia.txt') -Force
$installerHash = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash.ToLowerInvariant()
$checksumPath = Join-Path $releaseRoot 'GPT-Security-Observer-SHA256.txt'
$checksums = @($installerHash + '  ' + [IO.Path]::GetFileName($installer))
foreach ($item in $payload) { $checksums += ($item.Hash + '  ' + $item.Name) }
[IO.File]::WriteAllLines($checksumPath, $checksums, (New-Object Text.UTF8Encoding($false)))
if (-not $SkipZip) {
    $zipPath = Join-Path $releaseRoot 'GPT-Security-Observer-Windows-x64-1.0.10.zip'
    Compress-Archive -LiteralPath $installer,(Join-Path $releaseRoot 'Guia.txt'),$checksumPath -DestinationPath $zipPath -CompressionLevel Optimal -Force
    Write-Output ('ZIP: ' + $zipPath)
}
Write-Output ('Instalador: ' + $installer)
Write-Output ('SHA256: ' + $installerHash)
Write-Output (Get-Content -LiteralPath $verifyOut -Raw)
