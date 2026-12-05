# Telegram PC Agent (Windows)

## Install

1. Pull the `feature/pc-remote-controls-background` branch.
2. Open PowerShell in the repository's `pc-agent` folder.
3. Run:

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\Install-Agent.ps1
```

On first install, send `/pair` to your Telegram bot and enter the one-time code when prompted. The installer publishes a self-contained Windows x64 app, registers a per-user Task Scheduler task, and starts it hidden.

After installation, PowerShell can be closed. The agent starts automatically at each Windows sign-in. The user must be signed in for desktop screenshots; the PC must be powered on and connected to the internet.

## Telegram commands

- `/pc` — opens the PC control keyboard and shows connection status
- `📊 Характеристики` or `/pc_info` — CPU load, RAM usage, and free/total space on drive C:
- `📸 Скриншот` or `/pc_screen` — send a screenshot of the current desktop to the paired Telegram account
- `🔒 Заблокировать` or `/pc_lock` — lock the Windows session
- `🔄 Обновить` — refresh PC connection status

Commands are restricted to `PC_AGENT_ALLOWED_USER_ID` and authenticated using the paired device token. No arbitrary shell commands are exposed.

## Stop or remove

Stop the background task:

```powershell
Stop-ScheduledTask -TaskName "Telegram PC Agent"
```

Remove automatic startup:

```powershell
Unregister-ScheduledTask -TaskName "Telegram PC Agent" -Confirm:$false
```

To remove local agent files, delete `%LOCALAPPDATA%\TelegramPcAgent`. This also deletes the local pairing token.
