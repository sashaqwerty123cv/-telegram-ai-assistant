$ErrorActionPreference = "Stop"
$AppDir = Join-Path $env:LOCALAPPDATA "TelegramPcAgent"
$Project = Join-Path $PSScriptRoot "app\PcAgent.csproj"
$Exe = Join-Path $AppDir "PcAgent.exe"
$TaskName = "Telegram PC Agent"

Write-Host "Building Telegram PC Agent..."
New-Item -ItemType Directory -Force -Path $AppDir | Out-Null
dotnet publish $Project -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -o $AppDir
if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed." }

$VbsPath = Join-Path $AppDir "run-hidden.vbs"
@'
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
exe = fso.BuildPath(fso.GetParentFolderName(WScript.ScriptFullName), "PcAgent.exe")
shell.CurrentDirectory = fso.GetParentFolderName(exe)
shell.Run """" & exe & """", 0, False
'@ | Set-Content -Path $VbsPath -Encoding ASCII

if (-not (Test-Path (Join-Path $AppDir "device-token.txt"))) {
    Write-Host ""
    Write-Host "First-time pairing. Send /pair to your Telegram bot."
    & $Exe --pair-only
    if ($LASTEXITCODE -ne 0) { throw "Pairing step failed." }
    if (-not (Test-Path (Join-Path $AppDir "device-token.txt"))) {
        throw "Device token was not created. Run the installer again after pairing."
    }
}

$Action = New-ScheduledTaskAction -Execute "$env:WINDIR\System32\wscript.exe" -Argument ('//B //NoLogo "' + $VbsPath + '"')
$Trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$Principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
$Settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -RestartInterval (New-TimeSpan -Minutes 1) -RestartCount 999 -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Principal $Principal -Settings $Settings -Description "Runs the Telegram PC Agent in the background for this Windows user." -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName

Write-Host ""
Write-Host "Installed. The agent now runs hidden after Windows sign-in."
Write-Host "You can close this PowerShell window."
