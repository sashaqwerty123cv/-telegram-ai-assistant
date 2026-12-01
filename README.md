# Telegram AI Assistant

Telegram-бот с Gemini и Groq, командами и сохранением истории переписки. Развёртывание: Render, база данных: PostgreSQL (например, Neon). Cloudflare больше не используется.

## Возможности

- Общение с Gemini 2.5 Flash и Groq
- Отдельная история для каждого пользователя
- Выбор модели: `/model gemini` или `/model groq`
- Команды `/start`, `/help`, `/model`, `/memory`, `/clear`
- Автоматический деплой после push в GitHub

## Переменные окружения

Добавьте в Render → ваш сервис → Environment:

- `DATABASE_URL` — строка подключения PostgreSQL (Neon или другой PostgreSQL)
- `TELEGRAM_BOT_TOKEN` — токен Telegram-бота
- `TELEGRAM_WEBHOOK_SECRET` — случайная строка из 32–64 символов
- `GEMINI_API_KEY` — ключ Gemini
- `GROQ_API_KEY` — ключ Groq

Не добавляйте реальные ключи в GitHub.

## Деплой

1. В Render выберите **New → Blueprint** и подключите этот GitHub-репозиторий.
2. Render прочитает `render.yaml` и создаст Web Service.
3. Создайте бесплатный PostgreSQL-проект в [Neon](https://neon.com/) и скопируйте строку подключения (connection string) из раздела Connect. Используйте pooled connection string, если Neon предлагает такой вариант. В Render заполните все переменные окружения; для `DATABASE_URL` вставьте строку Neon целиком.
4. После успешного деплоя откройте `https://ВАШ-СЕРВИС.onrender.com/` — должен появиться JSON `{"ok":true,...}`.
5. Один раз откройте адрес `https://ВАШ-СЕРВИС.onrender.com/setup?key=ВАШ_TELEGRAM_WEBHOOK_SECRET`. Он автоматически зарегистрирует Telegram webhook. Не отправляйте эту ссылку и секрет другим людям.
6. Напишите боту `/start`.

## Важно о бесплатном Render

Бесплатный Web Service засыпает после 15 минут без запросов и может просыпаться около минуты. Для Telegram это означает задержку первого сообщения после простоя. Бесплатная база PostgreSQL самого Render удаляется через 30 дней, поэтому для постоянной памяти используйте внешний PostgreSQL с подходящим тарифом (например, бесплатный Neon) или платную базу. Файловая система бесплатного сервиса временная — историю нельзя хранить в локальном файле.

## Локальный запуск

Node.js 20+:

```bash
npm install
DATABASE_URL=... TELEGRAM_BOT_TOKEN=... TELEGRAM_WEBHOOK_SECRET=... GEMINI_API_KEY=... GROQ_API_KEY=... npm start
```
