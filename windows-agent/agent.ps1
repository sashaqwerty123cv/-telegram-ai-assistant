# Windows PC Agent scaffold
# Not operational yet: the authenticated Render bridge is not implemented.
# Never accept arbitrary shell commands or PowerShell text from Telegram/AI.

$ErrorActionPreference = "Stop"

function Get-AgentStatus {
    [pscustomobject]@{
        computerName = $env:COMPUTERNAME
        platform = [System.Environment]::OSVersion.VersionString
        timestampUtc = (Get-Date).ToUniversalTime().ToString("o")
    }
}

$AllowedActions = @("status", "screenshot", "open_app", "lock", "shutdown", "restart")

Write-Host "Windows PC agent scaffold"
Write-Host "Local status:"
Get-AgentStatus | ConvertTo-Json
Write-Host ("Reserved allowlist: " + ($AllowedActions -join ", "))
Write-Host "No network polling or local control is enabled yet."
Write-Host "Wait until the authenticated Render bridge and owner authorization are implemented."
