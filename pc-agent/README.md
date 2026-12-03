# Windows PC Agent (planned)

This folder is a separate, opt-in companion for the Telegram AI assistant. It is intentionally developed on the `feature/windows-pc-agent` branch and is not deployed to the existing Render service.

## Target experience

A small Windows 10 tray/background agent that the user can install once, pair with their own Telegram account, and then control through the existing bot.

## First release scope

- Pairing flow using a short-lived one-time code.
- Agent initiates an outbound secure connection; no router port-forwarding or inbound firewall opening.
- Telegram account/user ID allowlist on the server.
- `/pc` status and connection check.
- Request a screenshot, with a clear privacy indicator/consent.
- Open a small allowlist of applications.
- Lock the Windows session.
- Shutdown/restart only after an explicit confirmation step.

## Security rules

- Never expose a general-purpose shell or arbitrary PowerShell execution to Telegram messages.
- Never accept commands from unpaired Telegram users.
- Keep pairing secrets and session tokens out of source control and logs.
- Use short-lived pairing codes and revocable device credentials.
- Require a second confirmation for shutdown/restart and other disruptive actions.
- Do not enable hidden webcam, microphone, keystroke, or file-exfiltration features.
- The PC agent must be able to disconnect/revoke locally.

## Implementation direction

Prefer a small .NET Windows application/service with a simple installer. It should connect outbound to a backend over HTTPS/WebSocket, authenticate the paired device, and execute only explicitly implemented commands. The Render bot should relay typed, validated actions; it must not run PC commands itself.

## Installation goal

The eventual release should provide a signed installer (or a clearly documented installer package), perform prerequisite checks, register startup only with the user's consent, and include an uninstall path. The installer is not ready yet; this file records the design before implementation.
