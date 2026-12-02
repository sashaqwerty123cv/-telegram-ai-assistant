import http from "node:http";

const PORT = Number(process.env.PORT || 10000);
const TELEGRAM_API = "https://api.telegram.org";
const histories = new Map();
const models = new Map();

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/healthz")) {
    return sendJson(res, 200, { ok: true, service: "telegram-ai-assistant" });
  }
  if (req.method === "POST" && url.pathname === "/webhook") {
    if (process.env.TELEGRAM_WEBHOOK_SECRET &&
      req.headers["x-telegram-bot-api-secret-token"] !== process.env.TELEGRAM_WEBHOOK_SECRET) {
      return sendJson(res, 401, { ok: false, error: "Unauthorized" });
    }
    try {
      const update = await readJson(req);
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
  if (!process.env.TELEGRAM_WEBHOOK_SECRET || key !== process.env.TELEGRAM_WEBHOOK_SECRET)
    return sendJson(res, 403, { ok: false, error: "Forbidden" });
  if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.RENDER_EXTERNAL_URL)
    return sendJson(res, 500, { ok: false, error: "Missing bot token or Render URL" });
  try {
    const response = await fetch(`${TELEGRAM_API}/bot${process.env.TELEGRAM_BOT_TOKEN}/setWebhook`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url: `${process.env.RENDER_EXTERNAL_URL}/webhook`,
        secret_token: process.env.TELEGRAM_WEBHOOK_SECRET,
        allowed_updates: ["message"],
        drop_pending_updates: false
      })
    });
    return sendJson(res, response.ok ? 200 : 502, await response.json());
  } catch (error) {
    console.error("Webhook setup failed:", error);
    return sendJson(res, 502, { ok: false, error: "Could not contact Telegram" });
  }
}

async function configureWebhook() {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const webhookSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
  const baseUrl = process.env.RENDER_EXTERNAL_URL || "https://telegram-ai-assistant-8ucg.onrender.com";
  if (!botToken) {
    console.error("Webhook setup skipped: TELEGRAM_BOT_TOKEN is missing");
    return;
  }
  try {
    const response = await fetch(`${TELEGRAM_API}/bot${botToken}/setWebhook`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url: `${baseUrl}/webhook`,
        ...(webhookSecret ? { secret_token: webhookSecret } : {}),
        allowed_updates: ["message"],
        drop_pending_updates: false
      })
    });
    const data = await response.json();
    if (!response.ok || !data.ok) console.error("Webhook setup failed:", data);
    else console.log("Telegram webhook configured successfully");
  } catch (error) {
    console.error("Webhook setup failed:", error?.message || error);
  }
}

async function handleUpdate(update) {
  const message = update.message;
  if (!message?.chat?.id || !message.from?.id || typeof message.text !== "string") return;
  const chatId = message.chat.id;
  const userId = String(message.from.id);
  const text = message.text.trim();
  if (!text) return;
  if (!models.has(userId)) models.set(userId, "gemini");
  if (!histories.has(userId)) histories.set(userId, []);

  if (text.startsWith("/start")) {
    return sendMessage(chatId, "Привет! Я ИИ-помощник. Просто напиши сообщение, и я отвечу.\n\nКоманды:\n/help — помощь\n/model — выбрать модель\n/memory — показать память\n/clear — очистить историю");
  }
  if (text.startsWith("/help")) {
    return sendMessage(chatId, "Я общаюсь с помощью Gemini и Groq.\n/model gemini — Gemini\n/model groq — Groq\n/memory — размер истории\n/clear — очистить историю");
  }
  if (text.startsWith("/model")) {
    const choice = text.split(/\s+/)[1]?.toLowerCase();
    if (!choice) return sendMessage(chatId, `Сейчас выбрана модель: ${models.get(userId)}. Напиши /model gemini или /model groq.`);
    if (!["gemini", "groq"].includes(choice)) return sendMessage(chatId, "Доступно: /model gemini или /model groq");
    models.set(userId, choice);
    return sendMessage(chatId, `Готово! Теперь используется модель: ${choice}.`);
  }
  if (text.startsWith("/memory")) {
    return sendMessage(chatId, `Память включена до перезапуска сервиса.\nМодель: ${models.get(userId)}\nСохранено сообщений: ${histories.get(userId).length}\n\n/clear — очистить историю`);
  }
  if (text.startsWith("/clear")) {
    histories.set(userId, []);
    return sendMessage(chatId, "История переписки очищена.");
  }

  const history = histories.get(userId);
  const promptHistory = [...history, { role: "user", content: text }];
  await sendChatAction(chatId, "typing");
  let answer;
  try {
    answer = models.get(userId) === "groq" ? await askGroq(promptHistory) : await askGemini(promptHistory);
  } catch (error) {
    console.error("AI provider error:", error?.message || error);
    answer = "Не получилось получить ответ от ИИ. Проверь API-ключ выбранной модели в настройках Render.";
  }
  history.push({ role: "user", content: text }, { role: "assistant", content: answer });
  if (history.length > 40) history.splice(0, history.length - 40);
  await sendLongMessage(chatId, answer);
}

async function askGemini(messages) {
  if (!process.env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY is missing");
  const response = await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=" + encodeURIComponent(process.env.GEMINI_API_KEY), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: "Ты полезный ИИ-помощник. Отвечай на языке пользователя, ясно и дружелюбно." }] },
      contents: messages.map(m => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] })),
      generationConfig: { temperature: 0.7, maxOutputTokens: 2048 }
    })
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data?.error?.message || "Gemini request failed");
  return data?.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("") || "Не удалось получить ответ от Gemini.";
}

async function askGroq(messages) {
  if (!process.env.GROQ_API_KEY) throw new Error("GROQ_API_KEY is missing");
  const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${process.env.GROQ_API_KEY}` },
    body: JSON.stringify({
      model: "llama-3.3-70b-versatile",
      messages: [{ role: "system", content: "Ты полезный ИИ-помощник. Отвечай на языке пользователя, ясно и дружелюбно." }, ...messages],
      temperature: 0.7,
      max_tokens: 2048
    })
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data?.error?.message || "Groq request failed");
  return data?.choices?.[0]?.message?.content || "Не удалось получить ответ от Groq.";
}

async function sendMessage(chatId, text) {
  if (!process.env.TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN is missing");
  const response = await fetch(`${TELEGRAM_API}/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text })
  });
  if (!response.ok) console.error("Telegram sendMessage failed:", await response.text());
}
async function sendLongMessage(chatId, text) {
  for (let i = 0; i < text.length; i += 4000) await sendMessage(chatId, text.slice(i, i + 4000));
}
async function sendChatAction(chatId, action) {
  await fetch(`${TELEGRAM_API}/bot${process.env.TELEGRAM_BOT_TOKEN}/sendChatAction`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, action })
  });
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", chunk => {
      body += chunk;
      if (body.length > 1_000_000) { reject(new Error("Request body too large")); req.destroy(); }
    });
    req.on("end", () => { try { resolve(JSON.parse(body || "{}")); } catch (error) { reject(error); } });
    req.on("error", reject);
  });
}
function sendJson(res, status, data) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}
server.listen(PORT, "0.0.0.0", () => {
  console.log(`Telegram AI Assistant listening on port ${PORT}`);
  configureWebhook();
});
