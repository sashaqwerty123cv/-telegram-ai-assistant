# Telegram AI Assistant

A Telegram AI assistant deployed on Cloudflare Workers. It supports Gemini and Groq, per-user conversation history in Cloudflare D1, and bot commands.

## Commands

- `/start` — start the bot
- `/help` — show commands
- `/model gemini` or `/model groq` — choose the AI provider
- `/memory` — show whether conversation memory is enabled
- `/clear` — clear your saved conversation history

## Cloudflare setup

1. Create a D1 database named `telegram-ai-assistant-db`.
2. Copy its database ID into `wrangler.toml`.
3. Add Worker secrets: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `GEMINI_API_KEY`, and `GROQ_API_KEY`.
4. Deploy the Worker.
5. Set the Telegram webhook to `https://YOUR-WORKER.workers.dev/webhook` and use the same webhook secret.

See `schema.sql` and `.dev.vars.example`. Never commit real tokens or API keys.