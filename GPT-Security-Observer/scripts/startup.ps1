param([Parameter(Mandatory=$true)][string]$ExecutablePath,[switch]$Disable)
$ErrorActionPreference = 'Stop'
$taskName = 'GPT Security Observer'
if ($Disable) {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
    exit
}
$resolvedObserver = (Resolve-Path -LiteralPath $ExecutablePath).Path
if ([IO.Path]::GetFileName($resolvedObserver) -ne 'Observador.exe') { throw 'Ejecutable no válido.' }
$currentObserverUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute $resolvedObserver -WorkingDirectory (Split-Path -Parent $resolvedObserver)
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $currentObserverUser
$principal = New-ScheduledTaskPrincipal -UserId $currentObserverUser -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Write-Host 'Inicio automático configurado al iniciar sesión en Windows.'
