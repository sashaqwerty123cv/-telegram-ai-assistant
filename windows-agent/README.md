# Windows PC Agent (prototype scaffold)

This folder is a separate, not-yet-connected prototype for controlling the owner's Windows 10 PC through the Telegram assistant.

## Current status

**Scaffold only. It does not connect to Telegram, receive commands, capture screenshots, or execute anything yet.** The existing bot and Render deployment are unchanged because this work lives on the `feature/windows-pc-control` branch.

## Planned architecture

1. The Windows agent runs on the owner's PC and makes outbound HTTPS requests to the bot service. No inbound port forwarding or router exposure is required.
2. The Telegram bot authenticates the Telegram owner ID and queues a narrowly defined command.
3. The PC agent polls for commands, validates each command against a strict allowlist, and returns a result.
4. High-impact actions (shutdown/restart) require a separate confirmation from the owner in Telegram. The agent must reject arbitrary shell, PowerShell, or command strings.

## Planned first commands

- `status`: report whether the agent is connected.
- `screenshot`: capture the desktop and send it only to the authenticated owner.
- `open_app`: launch only a configured application (initially a small fixed allowlist).
- `lock`: lock the Windows session.
- `shutdown` / `restart`: require an expiring, one-time confirmation.

## Security requirements

- Never put Telegram bot tokens, API keys, or agent secrets in source control.
- Use a per-install random agent secret, stored locally with Windows user-only permissions.
- Authenticate every agent request over HTTPS and rotate/revoke the secret if the PC is lost.
- Authorize the Telegram owner by numeric Telegram user ID on the server; usernames are not sufficient.
- Use one-time command IDs, short expirations, replay protection, and audit logs.
- Do not implement arbitrary terminal access, arbitrary file download, or unrestricted file browsing.
- Do not run the agent as Administrator. Start with the normal Windows user account.
- The agent must fail closed: unknown commands, missing credentials, and server errors must never trigger local actions.

## Next implementation steps (when a Windows PC is available)

1. Implement authenticated agent registration and heartbeat endpoints in the bot.
2. Add a Telegram-only owner control menu and command queue.
3. Implement the Windows polling client and status command.
4. Add screenshot and allowlisted app launch.
5. Add lock and confirmed shutdown/restart last.
6. Test on the owner's PC before merging this branch into `main`.

Do not deploy this branch to the production Render service until the server integration and security checks are complete.
