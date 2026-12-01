# Telegram AI Assistant

Telegram bot with AI chat, conversation memory, and selectable AI providers.

## Planned features

- Telegram webhook integration
- Gemini and Groq model providers
- Per-user conversation history
- Commands: `/start`, `/help`, `/model`, `/memory`, `/clear`

## Deployment

Designed for Cloudflare Workers with Cloudflare D1 for persistent conversation history.

## Secrets

Configure `TELEGRAM_BOT_TOKEN`, `GEMINI_API_KEY`, and `GROQ_API_KEY` as Cloudflare Worker secrets. Never commit API keys or bot tokens to this repository.
