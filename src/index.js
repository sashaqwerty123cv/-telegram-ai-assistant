import http from "node:http";
import pg from "pg";

const { Pool } = pg;
const PORT = Number(process.env.PORT || 10000);
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes("localhost")
    ? false
    : { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});

const TELEGRAM_API = "https://api.telegram.org";
let schemaReady;

async function ensureSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS users (
          user_id BIGINT PRIMARY KEY,
          model TEXT NOT NULL DEFAULT 'gemini',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS messages (
          id BIGSERIAL PRIMARY KEY,
          user_id BIGINT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
          content TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_messages_user_id_id
          ON messages(user_id, id DESC);
      `);
    })().catch((error) => {
      schemaReady = undefined;
      throw error;
    });
  }
  return schemaReady;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://localhost");

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/healthz")) {
    return sendJson(res, 200, { ok: true, service: "telegram-ai-assistant" });
  }

  if (req.method === "GET" && url.pathname === "/setup") {
    return setupWebhook(url, res);
  }

  if (req.method === "POST" && url.pathname === "/webhook") {
    if (
      process.env.TELEGRAM_WEBHOOK_SECRET &&
      req.headers["x-telegram-bot-api-secret-token"] !== process.env.TELEGRAM_WEBHOOK_SECRET
    ) {
      return sendJson(res, 401, { ok: false, error: "Unauthorized" });
    }

    try {
      const update = await readJson(req);
      await ensureSchema();
      await handleUpdate(update);
      return sendJson(res, 200, { ok: true });
    } catch (error) {
      console.error("Webhook error:", error?.stack || error);
      return sendJson(res, 200, { ok: false });
    }
  }

  return sendJson(res, 404, { ok: false, error: "Not found" });
});

async function setupWebhook(url, res) {
  const key = url.searchParams.get("key");
  if (!process.env.TELEGRAM_WEBHOOK_SECRET || key !== process.env.TELEGRAM_WEBHOOK_SECRET) {
    return sendJson(res, 403, { ok: false, error: "Forbidden" });
  }
  if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.RENDER_EXTERNAL_URL) {
    return sendJson(res, 500, { ok: false, error: "Missing bot token or Render URL" });
  }

  try {
    const response = await fetch(`${TELEGRAM_API}/bot${process.env.TELEGRAM_BOT_TOKEN}/setWebhook`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url: `${process.env.RENDER_EXTERNAL_URL}/webhook`,
        secret_token: process.env.TELEGRAM_WEBHOOK_SECRET,
        allowed_updates: ["message"],
        drop_pending_updates: false,
      }),
    });
    const data = await response.json();
    return sendJson(res, response.ok ? 200 : 502, data);
  } catch (error) {
    console.error("Webhook setup failed:", error);
    return sendJson(res, 502, { ok: false, error: "Could not contact Telegram" });
  }
}

async function handleUpdate(update) {
  const message = update.message;
  if (!message?.chat?.id || !message.from?.id || typeof message.text !== "string") return;

  const chatId = message.chat.id;
  const userId = String(message.from.id);
  const text = message.text.trim();
  if (!text) return;

  await pool.query(
    "INSERT INTO users (user_id, model) VALUES ($1, 'gemini') ON CONFLICT (user_id) DO NOTHING",
    [userId]
  );

  if (text.startsWith("/start")) {
    await sendMessage(chatId,
      "Привет! Я ИИ-помощник. Просто напиши сообщение, и я отвечу.\\n\\n" +
      "Команды:\\n/help — помощь\\n/model — выбрать модель\\n/memory — показать память\\n/clear — очистить историю"
    );
    return;
  }

  if (text.startsWith("/help")) {
    await sendMessage(chatId,
      "Я умею общаться с помощью Gemini и Groq и запоминать историю переписки.\\n\\n" +
      "/model gemini — использовать Gemini\\n/model groq — использовать Groq\\n" +
      "/memory — показать выбранную модель и размер истории\\n/clear — удалить историю диалога"
    );
    return;
  }

  if (text.startsWith("/model")) {
    const choice = text.split(/\\s+/)[1]?.toLowerCase();
    if (!choice) {
      const user = await getUser(userId);
      await sendMessage(chatId, `Сейчас выбрана модель: ${user?.model || "gemini"}.\\nНапиши /model gemini или /model groq.`);
      return;
    }
    if (!["gemini", "groq"].includes(choice)) {
      await sendMessage(chatId, "Доступные варианты: /model gemini или /model groq");
      return;
    }
    await pool.query("UPDATE users SET model = $1, updated_at = NOW() WHERE user_id = $2", [choice, userId]);
    await sendMessage(chatId, `Готово! Теперь используется модель: ${choice}.`);
    return;
  }

  if (text.startsWith("/memory")) {
    const user = await getUser(userId);
    const count = await pool.query("SELECT COUNT(*)::int AS count FROM messages WHERE user_id = $1", [userId]);
    await sendMessage(chatId,
      `Память включена.\\nМодель: ${user?.model || "gemini"}\\nСохранено сообщений: ${count.rows[0]?.count || 0}\\n\\nЧтобы очистить историю: /clear`
    );
    return;
  }

  if (text.startsWith("/clear")) {
    await pool.query("DELETE FROM messages WHERE user_id = $1", [userId]);
    await sendMessage(chatId, "История переписки очищена.");
    return;
  }

  const user = await getUser(userId);
  const model = user?.model || "gemini";
  const historyResult = await pool.query(
    "SELECT role, content FROM messages WHERE user_id = $1 ORDER BY id DESC LIMIT 20",
    [userId]
  );
  const history = historyResult.rows.reverse();

  await pool.query("INSERT INTO messages (user_id, role, content) VALUES ($1, 'user', $2)", [userId, text]);
  await sendChatAction(chatId, "typing");

  let answer;
  try {
    const promptHistory = [...history, { role: "user", content: text }];
    answer = model === "groq"
      ? await askGroq(promptHistory)
      : await askGemini(promptHistory);
  } catch (error) {
    console.error("AI provider error:", error?.message || error);
    answer = "Не получилось получить ответ от ИИ. Проверь API-ключ выбранной модели в настройках Render.";
  }

  await pool.query("INSERT INTO messages (user_id, role, content) VALUES ($1, 'assistant', $2)", [userId, answer]);
  await pool.query(
    "DELETE FROM messages WHERE user_id = $1 AND id NOT IN " +
    "(SELECT id FROM messages WHERE user_id = $1 ORDER BY id DESC LIMIT 40)",
    [userId]
  );
  await sendLongMessage(chatId, answer);
}

async function askGemini(messages) {
  if (!process.env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY is missing");
  const response = await fetch(
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=" +
      encodeURIComponent(process.env.GEMINI_API_KEY),
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: "Ты полезный ИИ-помощник. Отвечай на языке пользователя, ясно и дружелюбно." }],
        },
        contents: messages.map((m) => ({
          role: m.role === "assistant" ? "model" : "user",
          parts: [{ text: m.content }],
        })),
        generationConfig: { temperature: 0.7, maxOutputTokens: 2048 },
      }),
    }
  );
  const data = await response.json();
  if (!response.ok) throw new Error(data?.error?.message || "Gemini request failed");
  return data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") ||
    "Не удалось получить текстовый ответ от Gemini.";
}

async function askGroq(messages) {
  if (!process.env.GROQ_API_KEY) throw new Error("GROQ_API_KEY is missing");
  const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${process.env.GROQ_API_KEY}`,
    },
    body: JSON.stringify({
      model: "llama-3.3-70b-versatile",
      messages: [
        { role: "system", content: "Ты полезный ИИ-помощник. Отвечай на языке пользователя, ясно и дружелюбно." },
        ...messages.map((m) => ({ role: m.role, content: m.content })),
      ],
      temperature: 0.7,
      max_tokens: 2048,
    }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data?.error?.message || "Groq request failed");
  return data?.choices?.[0]?.message?.content || "Не удалось получить ответ от Groq.";
}

async function getUser(userId) {
  const result = await pool.query("SELECT user_id, model FROM users WHERE user_id = $1", [userId]);
  return result.rows[0];
}

async function sendMessage(chatId, text) {
  const response = await fetch(`${TELEGRAM_API}/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text }),
  });
  if (!response.ok) console.error("Telegram sendMessage failed:", await response.text());
}

async function sendLongMessage(chatId, text) {
  for (let i = 0; i < text.length; i += 4000) {
    await sendMessage(chatId, text.slice(i, i + 4000));
  }
}

async function sendChatAction(chatId, action) {
  await fetch(`${TELEGRAM_API}/bot${process.env.TELEGRAM_BOT_TOKEN}/sendChatAction`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, action }),
  });
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1_000_000) {
        reject(new Error("Request body too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      try { resolve(JSON.parse(body || "{}")); }
      catch (error) { reject(error); }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Telegram AI Assistant listening on port ${PORT}`);
});
