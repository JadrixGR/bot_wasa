param([Parameter(Mandatory=$true)][string]$InstallerPath)
$ErrorActionPreference = 'Stop'

# Invoke only the argument selector. Never start the administrator or touch real data.
$assembly = [Reflection.Assembly]::LoadFrom((Resolve-Path -LiteralPath $InstallerPath).Path)
$package = $assembly.GetType('GptSecurityObserverInstaller.Package', $true)
$flags = [Reflection.BindingFlags]'NonPublic,Static'
$selector = $package.GetMethod('AdministratorArguments', $flags)
if (-not $selector) { throw 'No se encontró el selector de apertura del administrador.' }
$testRoot = Join-Path ([IO.Path]::GetTempPath()) ('GPTSecurityObserver-InstallerTests\launch-' + [Guid]::NewGuid().ToString('N'))
[string]$newData = Join-Path $testRoot 'sin-vinculacion'
if ($selector.Invoke($null, [object[]]@([string]$newData)) -ne '--connect') { throw 'Una PC nueva debe abrir Conexión con Render.' }
New-Item -ItemType Directory -Path $newData -Force | Out-Null
if ($selector.Invoke($null, [object[]]@([string]$newData)) -ne '--connect') { throw 'Una carpeta vacía debe abrir Conexión con Render.' }
$savedLink = Join-Path $newData 'render.dpapi'
[IO.File]::WriteAllBytes($savedLink, [byte[]]@(0,1,2,3,255))
$before = (Get-FileHash -LiteralPath $savedLink -Algorithm SHA256).Hash
$lockedFile = [IO.File]::Open($savedLink, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
try {
    if ($selector.Invoke($null, [object[]]@([string]$newData)) -ne '') { throw 'Una PC vinculada debe abrir el panel principal.' }
} finally { $lockedFile.Dispose() }
if ((Get-FileHash -LiteralPath $savedLink -Algorithm SHA256).Hash -ne $before) { throw 'El archivo de prueba fue modificado.' }
$dataDirectory = $package.GetProperty('DataDirectory', $flags)
$installDirectory = $package.GetProperty('InstallDirectory', $flags).GetValue($null, $null)
$originalDataOverride = [Environment]::GetEnvironmentVariable('GSO_DATA_DIR')
try {
    [Environment]::SetEnvironmentVariable('GSO_DATA_DIR', $newData)
    if ($dataDirectory.GetValue($null, $null) -ne $newData) { throw 'La ruta de datos absoluta no se conservó.' }
    [Environment]::SetEnvironmentVariable('GSO_DATA_DIR', 'datos-relativos')
    $expectedDataDirectory = [IO.Path]::GetFullPath((Join-Path $installDirectory 'datos-relativos'))
    if ($dataDirectory.GetValue($null, $null) -ne $expectedDataDirectory) { throw 'La ruta relativa debe resolverse desde el directorio del administrador.' }
    [Environment]::SetEnvironmentVariable('GSO_DATA_DIR', $null)
    $defaultDataDirectory = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'GPT Security Observer'
    if ($dataDirectory.GetValue($null, $null) -ne $defaultDataDirectory) { throw 'La ruta predeterminada debe pertenecer al usuario actual.' }
} finally { [Environment]::SetEnvironmentVariable('GSO_DATA_DIR', $originalDataOverride) }
Write-Output 'Apertura del administrador: PASS (PC nueva, vínculo existente sin lectura, rutas predeterminada/absoluta/relativa).'
