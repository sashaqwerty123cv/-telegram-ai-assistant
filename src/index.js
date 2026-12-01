const TELEGRAM_API = "https://api.telegram.org";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return json({ ok: true, service: "telegram-ai-assistant" });
    }

    if (request.method === "POST" && url.pathname === "/webhook") {
      let update;
      try {
        update = await request.json();
      } catch {
        return new Response("Bad JSON", { status: 400 });
      }

      // Telegram's webhook secret is optional, but strongly recommended.
      const suppliedSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
      if (env.TELEGRAM_WEBHOOK_SECRET && suppliedSecret !== env.TELEGRAM_WEBHOOK_SECRET) {
        return new Response("Unauthorized", { status: 401 });
      }

      // Acknowledge Telegram quickly; process the update in the background.
      const task = handleUpdate(update, env);
      if (request.cf && typeof request.waitUntil === "function") {
        request.waitUntil(task);
      } else {
        await task;
      }
      return json({ ok: true });
    }

    return new Response("Not found", { status: 404 });
  },
};

async function handleUpdate(update, env) {
  const message = update.message;
  if (!message?.chat?.id || !message.from?.id || typeof message.text !== "string") return;

  const chatId = message.chat.id;
  const userId = message.from.id;
  const text = message.text.trim();
  if (!text) return;

  try {
    await ensureUser(env.DB, userId);

    if (text.startsWith("/start")) {
      await sendMessage(env, chatId,
        "Привет! Я ИИ-помощник. Просто напиши сообщение, и я отвечу.\n\n" +
        "Команды:\n/help — помощь\n/model — выбрать модель\n/memory — показать память\n/clear — очистить историю"
      );
      return;
    }

    if (text.startsWith("/help")) {
      await sendMessage(env, chatId,
        "Я умею общаться с помощью Gemini и Groq и запоминать историю переписки.\n\n" +
        "/model gemini — использовать Gemini\n/model groq — использовать Groq\n" +
        "/memory — показать выбранную модель и размер истории\n/clear — удалить историю диалога"
      );
      return;
    }

    if (text.startsWith("/model")) {
      const choice = text.split(/\s+/)[1]?.toLowerCase();
      if (!choice) {
        const user = await getUser(env.DB, userId);
        await sendMessage(env, chatId, `Сейчас выбрана модель: ${user?.model || "gemini"}.\nНапиши /model gemini или /model groq.`);
        return;
      }
      if (!["gemini", "groq"].includes(choice)) {
        await sendMessage(env, chatId, "Доступные варианты: /model gemini или /model groq");
        return;
      }
      await env.DB.prepare("UPDATE users SET model = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?")
        .bind(choice, userId).run();
      await sendMessage(env, chatId, `Готово! Теперь используется модель: ${choice}.`);
      return;
    }

    if (text.startsWith("/memory")) {
      const user = await getUser(env.DB, userId);
      const count = await env.DB.prepare("SELECT COUNT(*) AS count FROM messages WHERE user_id = ?")
        .bind(userId).first();
      await sendMessage(env, chatId,
        `Память включена.\nМодель: ${user?.model || "gemini"}\nСохранено сообщений: ${count?.count || 0}\n\nЧтобы очистить историю: /clear`
      );
      return;
    }

    if (text.startsWith("/clear")) {
      await env.DB.prepare("DELETE FROM messages WHERE user_id = ?").bind(userId).run();
      await sendMessage(env, chatId, "История переписки очищена.");
      return;
    }

    const user = await getUser(env.DB, userId);
    const model = user?.model || "gemini";
    const historyRows = await env.DB.prepare(
      "SELECT role, content FROM messages WHERE user_id = ? ORDER BY id DESC LIMIT 20"
    ).bind(userId).all();
    const history = (historyRows.results || []).reverse();

    await sendChatAction(env, chatId, "typing");
    await saveMessage(env.DB, userId, "user", text);

    const promptHistory = [...history, { role: "user", content: text }];
    let answer;
    try {
      answer = model === "groq"
        ? await askGroq(env, promptHistory)
        : await askGemini(env, promptHistory);
    } catch (error) {
      console.error("AI provider error:", error?.message || error);
      answer = "Не получилось получить ответ от ИИ. Проверь API-ключ выбранной модели в настройках Cloudflare.";
    }

    await saveMessage(env.DB, userId, "assistant", answer);
    await sendLongMessage(env, chatId, answer);
  } catch (error) {
    console.error("Update handler error:", error?.stack || error);
    await sendMessage(env, chatId, "Произошла ошибка. Попробуй ещё раз чуть позже.");
  }
}

async function askGemini(env, messages) {
  if (!env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY is missing");
  const contents = messages.map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: m.content }],
  }));
  const response = await fetch(
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=" +
      encodeURIComponent(env.GEMINI_API_KEY),
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: "Ты полезный ИИ-помощник. Отвечай на языке пользователя, ясно и дружелюбно." }],
        },
        contents,
        generationConfig: { temperature: 0.7, maxOutputTokens: 2048 },
      }),
    }
  );
  const data = await response.json();
  if (!response.ok) throw new Error(data?.error?.message || "Gemini request failed");
  return data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") ||
    "Не удалось получить текстовый ответ от Gemini.";
}

async function askGroq(env, messages) {
  if (!env.GROQ_API_KEY) throw new Error("GROQ_API_KEY is missing");
  const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${env.GROQ_API_KEY}`,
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

async function ensureUser(db, userId) {
  await db.prepare("INSERT OR IGNORE INTO users (user_id, model) VALUES (?, 'gemini')")
    .bind(userId).run();
}

async function getUser(db, userId) {
  return db.prepare("SELECT user_id, model FROM users WHERE user_id = ?").bind(userId).first();
}

async function saveMessage(db, userId, role, content) {
  await db.prepare("INSERT INTO messages (user_id, role, content) VALUES (?, ?, ?)")
    .bind(userId, role, content).run();
  // Keep the most recent 40 messages per user.
  await db.prepare(
    "DELETE FROM messages WHERE user_id = ? AND id NOT IN " +
    "(SELECT id FROM messages WHERE user_id = ? ORDER BY id DESC LIMIT 40)"
  ).bind(userId, userId).run();
}

async function sendMessage(env, chatId, text) {
  const response = await fetch(`${TELEGRAM_API}/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text }),
  });
  if (!response.ok) console.error("Telegram sendMessage failed:", await response.text());
}

async function sendLongMessage(env, chatId, text) {
  const chunks = [];
  for (let i = 0; i < text.length; i += 4000) chunks.push(text.slice(i, i + 4000));
  for (const chunk of chunks) await sendMessage(env, chatId, chunk);
}

async function sendChatAction(env, chatId, action) {
  await fetch(`${TELEGRAM_API}/bot${env.TELEGRAM_BOT_TOKEN}/sendChatAction`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, action }),
  });
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}
