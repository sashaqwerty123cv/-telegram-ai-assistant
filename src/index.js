import http from "node:http";
import { timingSafeEqual, createHash, randomBytes, randomInt, createHmac } from "node:crypto";

const PORT = Number(process.env.PORT || 10000);
const TELEGRAM_API = "https://api.telegram.org";
const histories = new Map();
const models = new Map();
let pcLastSeen = 0;
let pcInfo = null;
const pcPairCodes = new Map();
const pairRequestLimits = new Map();
const pcCommands = new Map();
const pcPowerConfirmations = new Map();
const processedUpdateIds = new Map();
const stickerFailureUntil = new Map();
const stickerErrorSentAt = new Map();
const stickerProcessing = new Set();
const aiFailureUntil = new Map();
const aiErrorSentAt = new Map();

function shouldProcessUpdate(updateId) {
  if (!Number.isSafeInteger(updateId)) return true;
  const now = Date.now();
  for (const [id, expiresAt] of processedUpdateIds) if (expiresAt <= now) processedUpdateIds.delete(id);
  if (processedUpdateIds.has(updateId)) return false;
  processedUpdateIds.set(updateId, now + 10 * 60_000);
  if (processedUpdateIds.size > 5000) processedUpdateIds.delete(processedUpdateIds.keys().next().value);
  return true;
}
async function sendStickerErrorOnce(chatId, userId, message) {
  const now = Date.now();
  if (now - (stickerErrorSentAt.get(userId) || 0) < 10 * 60_000) return;
  stickerErrorSentAt.set(userId, now);
  await sendMessage(chatId, message);
}

async function sendAiErrorOnce(chatId, userId, message) {
  const now = Date.now();
  if (now - (aiErrorSentAt.get(userId) || 0) < 10 * 60_000) return;
  aiErrorSentAt.set(userId, now);
  await sendMessage(chatId, message);
}

function aiCooldownMs(error, fallbackMs = 2 * 60_000) {
  const message = String(error?.message || error || "");
  if (/tokens per day|\bTPD\b/i.test(message)) return 6 * 60 * 60_000;
  const match = message.match(/try again in ([0-9.]+)s/i);
  if (match) return Math.min(Math.max(Number(match[1]) * 1000 + 5000, fallbackMs), 30 * 60_000);
  return fallbackMs;
}


function secretMatches(received, expected) {
  if (typeof received !== "string" || typeof expected !== "string") return false;
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/healthz")) {
    return sendJson(res, 200, { ok: true, service: "telegram-ai-assistant" });
  }
  if (req.method === "POST" && url.pathname === "/pc/pair") {
    const now = Date.now();
    const clientKey = req.socket.remoteAddress || "unknown";
    const attempts = (pairRequestLimits.get(clientKey) || []).filter(time => now - time < 60_000);
    if (attempts.length >= 12)
      return sendJson(res, 429, { ok: false, error: "Too many pairing attempts. Try again in a minute." });
    attempts.push(now);
    pairRequestLimits.set(clientKey, attempts);
    try {
      const data = await readJson(req);
      const code = String(data.code || "").trim();
      const codeHash = createHash("sha256").update(code).digest("hex");
      const pending = pcPairCodes.get(codeHash);
      if (!pending || pending.expiresAt < Date.now()) {
        pcPairCodes.delete(codeHash);
        return sendJson(res, 401, { ok: false, error: "Invalid or expired pairing code" });
      }
      pcPairCodes.delete(codeHash);
      if (!process.env.TELEGRAM_BOT_TOKEN)
        return sendJson(res, 503, { ok: false, error: "Pairing is temporarily unavailable" });
      const payload = Buffer.from(JSON.stringify({
        userId: pending.userId,
        hostname: String(data.hostname || "Windows PC").slice(0, 100),
        nonce: randomBytes(16).toString("hex")
      })).toString("base64url");
      const signature = createHmac("sha256", process.env.TELEGRAM_BOT_TOKEN)
        .update(payload).digest("base64url");
      return sendJson(res, 200, { ok: true, token: `${payload}.${signature}` });
    } catch {
      return sendJson(res, 400, { ok: false, error: "Invalid pairing request" });
    }
  }
  if (req.method === "POST" && url.pathname === "/pc/heartbeat") {
    const received = req.headers.authorization?.startsWith("Bearer ")
      ? req.headers.authorization.slice(7) : "";
    const tokenParts = received.split(".");
    if (tokenParts.length !== 2 || !process.env.TELEGRAM_BOT_TOKEN)
      return sendJson(res, 401, { ok: false, error: "Unauthorized" });
    const expectedSignature = createHmac("sha256", process.env.TELEGRAM_BOT_TOKEN)
      .update(tokenParts[0]).digest();
    let suppliedSignature;
    try { suppliedSignature = Buffer.from(tokenParts[1], "base64url"); } catch { suppliedSignature = Buffer.alloc(0); }
    if (suppliedSignature.length !== expectedSignature.length ||
        !timingSafeEqual(suppliedSignature, expectedSignature))
      return sendJson(res, 401, { ok: false, error: "Unauthorized" });
    let device;
    try { device = JSON.parse(Buffer.from(tokenParts[0], "base64url").toString("utf8")); }
    catch { return sendJson(res, 401, { ok: false, error: "Unauthorized" }); }
    if (!device?.userId || !device?.nonce || !process.env.PC_AGENT_ALLOWED_USER_ID || device.userId !== process.env.PC_AGENT_ALLOWED_USER_ID)
      return sendJson(res, 401, { ok: false, error: "Unauthorized" });
    try {
      const data = await readJson(req);
      pcInfo = {
        hostname: String(data.hostname || device.hostname || "Windows PC").slice(0, 100),
        os: String(data.os || "Windows").slice(0, 100),
        agentVersion: String(data.agentVersion || "неизвестно").slice(0, 40),
        uptimeSeconds: Number.isFinite(data.uptimeSeconds) ? Math.max(0, data.uptimeSeconds) : null,
        cpuPercent: finiteMetric(data.cpuPercent, 0, 100),
        memoryUsedGb: finiteMetric(data.memoryUsedGb, 0, 4096),
        memoryTotalGb: finiteMetric(data.memoryTotalGb, 0, 4096),
        diskFreeGb: finiteMetric(data.diskFreeGb, 0, 1_000_000),
        diskTotalGb: finiteMetric(data.diskTotalGb, 0, 1_000_000)
      };
      pcLastSeen = Date.now();
      return sendJson(res, 200, { ok: true });
    } catch {
      return sendJson(res, 400, { ok: false, error: "Invalid heartbeat" });
    }
  }
  if (req.method === "POST" && url.pathname.startsWith("/pc/")) {
    const device = verifyPcToken(req.headers.authorization);
    if (!device) return sendJson(res, 401, { ok: false, error: "Unauthorized" });
    if (url.pathname === "/pc/commands") {
      const queue = pcCommands.get(device.userId) || [];
      pcCommands.set(device.userId, []);
      return sendJson(res, 200, { ok: true, commands: queue });
    }
    if (url.pathname === "/pc/result") {
      try {
        const data = await readJson(req);
        if (typeof data.commandId !== "string" || typeof data.ok !== "boolean")
          return sendJson(res, 400, { ok: false, error: "Invalid command result" });
        await sendMessage(device.userId, data.ok
          ? (data.type === "lock" ? "🔒 Компьютер заблокирован." :
            data.type === "update" ? "⬆️ Архив обновления загружен, установка запущена. Проверь версию агента командой /pc." : "Команда выполнена.")
          : `Не удалось выполнить команду (${String(data.type || "тип неизвестен")}): ${String(data.message || "ошибка").slice(0, 300)}`);
        return sendJson(res, 200, { ok: true });
      } catch {
        return sendJson(res, 400, { ok: false, error: "Invalid command result" });
      }
    }
    if (url.pathname === "/pc/screenshot") {
      try {
        const bytes = await readBuffer(req, 8 * 1024 * 1024);
        if (!bytes.length) return sendJson(res, 400, { ok: false, error: "Empty screenshot" });
        const form = new FormData();
        form.append("chat_id", device.userId);
        form.append("caption", "📸 Скриншот твоего компьютера");
        form.append("photo", new Blob([bytes], { type: "image/png" }), "desktop.png");
        const response = await fetch(`${TELEGRAM_API}/bot${process.env.TELEGRAM_BOT_TOKEN}/sendPhoto`, {
          method: "POST", body: form
        });
        const result = await response.json();
        if (!response.ok || !result.ok) return sendJson(res, 502, { ok: false, error: "Telegram could not send screenshot" });
        return sendJson(res, 200, { ok: true });
      } catch (error) {
        console.error("Screenshot upload failed:", error?.message || error);
        return sendJson(res, 400, { ok: false, error: "Screenshot upload failed" });
      }
    }
    return sendJson(res, 404, { ok: false, error: "Not found" });
  }
  if (req.method === "POST" && url.pathname === "/webhook") {
    if (process.env.TELEGRAM_WEBHOOK_SECRET &&
      req.headers["x-telegram-bot-api-secret-token"] !== process.env.TELEGRAM_WEBHOOK_SECRET) {
      return sendJson(res, 401, { ok: false, error: "Unauthorized" });
    }
    try {
      const update = await readJson(req);
      if (!shouldProcessUpdate(update.update_id)) return sendJson(res, 200, { ok: true, duplicate: true });
      if (update.callback_query) await handlePcCallback(update.callback_query);
      else await handleUpdate(update);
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
        allowed_updates: ["message", "callback_query"],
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
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      const response = await fetch(`${TELEGRAM_API}/bot${botToken}/setWebhook`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({
          url: `${baseUrl}/webhook`,
          ...(webhookSecret ? { secret_token: webhookSecret } : {}),
          allowed_updates: ["message", "callback_query"],
          drop_pending_updates: true
        })
      });
      const data = await response.json();
      if (response.ok && data.ok) {
        console.log("Telegram webhook configured successfully");
        return;
      }
      console.error(`Webhook setup attempt ${attempt} failed:`, data);
    } catch (error) {
      console.error(`Webhook setup attempt ${attempt} failed:`, error?.message || error);
    }
    if (attempt < 6) await new Promise(resolve => setTimeout(resolve, Math.min(2000 * attempt, 10000)));
  }
  console.error("Webhook setup failed after all retries; service remains online and will need another restart to retry");
}

async function handleUpdate(update) {
  const message = update.message;
  if (!message?.chat?.id || !message.from?.id) return;
  const chatId = message.chat.id;
  const userId = String(message.from.id);
  const text = typeof message.text === "string" ? message.text.trim() : "";
  const sticker = message.sticker;
  if (!text && !sticker) return;
  if (!models.has(userId)) models.set(userId, "groq");
  if (!histories.has(userId)) histories.set(userId, []);

  if (text.startsWith("/id")) {
    return sendMessage(chatId, `Твой Telegram ID: ${userId}`);
  }
  if (text.startsWith("/pair")) {
    if (!process.env.PC_AGENT_ALLOWED_USER_ID || userId !== process.env.PC_AGENT_ALLOWED_USER_ID)
      return sendMessage(chatId, "Привязка ПК для этого аккаунта не разрешена.");
    for (const [hash, pending] of pcPairCodes) {
      if (pending.userId === userId || pending.expiresAt < Date.now()) pcPairCodes.delete(hash);
    }
    const code = String(randomInt(100000, 1000000));
    pcPairCodes.set(createHash("sha256").update(code).digest("hex"), {
      userId, expiresAt: Date.now() + 5 * 60 * 1000
    });
    return sendMessage(chatId, `Код привязки: ${code}\nВведи его в окне PC Agent на компьютере. Код действует 5 минут.`);
  }
  if (text === "/pc" || text.startsWith("/pc@") || text === "🔄 Обновить") {
    if (!process.env.PC_AGENT_ALLOWED_USER_ID || userId !== process.env.PC_AGENT_ALLOWED_USER_ID)
      return sendMessage(chatId, "Команда управления ПК для этого аккаунта не разрешена.");
    const age = pcLastSeen ? Math.floor((Date.now() - pcLastSeen) / 1000) : Infinity;
    if (age > 45) return sendMessage(chatId, "ПК не в сети. Проверь, включён ли компьютер и запущен ли агент.");
    const uptime = pcInfo?.uptimeSeconds == null ? "" : `\\nВремя работы: ${Math.floor(pcInfo.uptimeSeconds / 3600)} ч.`;
    return sendMessage(chatId, `ПК в сети 🟢\\nИмя: ${pcInfo?.hostname || "Windows PC"}\\nСистема: ${pcInfo?.os || "Windows"}\\nАгент: ${pcInfo?.agentVersion || "старая версия / неизвестно"}${uptime}\\nСвязь: ${age} сек. назад`, pcKeyboard());
  }
  if (text.startsWith("/pc_screen") || text === "📸 Скриншот") {
    if (!process.env.PC_AGENT_ALLOWED_USER_ID || userId !== process.env.PC_AGENT_ALLOWED_USER_ID)
      return sendMessage(chatId, "Команда управления ПК для этого аккаунта не разрешена.");
    if (!isPcOnline()) return sendMessage(chatId, "ПК не в сети. Проверь, включён ли компьютер и выполнен ли вход в Windows.");
    enqueuePcCommand(userId, "screenshot");
    return sendMessage(chatId, "📸 Запросил скриншот. Сейчас пришлю его сюда.");
  }
  if (text === "⬆️ Обновить агента" || text.startsWith("/pc_update")) {
    if (!process.env.PC_AGENT_ALLOWED_USER_ID || userId !== process.env.PC_AGENT_ALLOWED_USER_ID)
      return sendMessage(chatId, "Команда управления ПК для этого аккаунта не разрешена.");
    if (!isPcOnline()) return sendMessage(chatId, "ПК не в сети.");
    enqueuePcCommand(userId, "update");
    return sendMessage(chatId, "⬆️ Отправил запрос на безопасное обновление агента. ПК перезапустит агент автоматически.");
  }
  if (text.startsWith("/pc_lock") || text === "🔒 Заблокировать") {
    if (!process.env.PC_AGENT_ALLOWED_USER_ID || userId !== process.env.PC_AGENT_ALLOWED_USER_ID)
      return sendMessage(chatId, "Команда управления ПК для этого аккаунта не разрешена.");
    if (!isPcOnline()) return sendMessage(chatId, "ПК не в сети. Проверь, включён ли компьютер и выполнен ли вход в Windows.");
    enqueuePcCommand(userId, "lock");
    return sendMessage(chatId, "🔒 Отправил команду блокировки компьютера.");
  }
  if (text === "🌐 Microsoft Edge" || text === "/edge" || text === "/pc_edge") {
    if (!process.env.PC_AGENT_ALLOWED_USER_ID || userId !== process.env.PC_AGENT_ALLOWED_USER_ID)
      return sendMessage(chatId, "Команда управления ПК для этого аккаунта не разрешена.");
    if (!isPcOnline()) return sendMessage(chatId, "ПК не в сети.");
    enqueuePcCommand(userId, "launch_edge");
    return sendMessage(chatId, "🌐 Отправил команду открыть Microsoft Edge.");
  }
  if (text.startsWith("/search ") || text.startsWith("/edge ")) {
    if (!process.env.PC_AGENT_ALLOWED_USER_ID || userId !== process.env.PC_AGENT_ALLOWED_USER_ID)
      return sendMessage(chatId, "Команда управления ПК для этого аккаунта не разрешена.");
    if (!isPcOnline()) return sendMessage(chatId, "ПК не в сети.");
    const query = text.replace(/^\/(?:search|edge)\s+/i, "").trim();
    if (!query) return sendMessage(chatId, "Напиши запрос после команды, например: /search погода в Амстердаме");
    enqueuePcCommand(userId, "search_web", { query: query.slice(0, 500) });
    return sendMessage(chatId, `🔎 Отправил запрос в Edge: ${query.slice(0, 300)}`);
  }
  const appCommands = new Map([
    ["🌐 Microsoft Edge", "launch_edge"], ["/pc_edge", "launch_edge"],
    ["💬 Discord", "launch_discord"], ["/pc_discord", "launch_discord"],
    ["🎮 Steam", "launch_steam"], ["/pc_steam", "launch_steam"],
    ["📝 Блокнот", "launch_notepad"], ["/pc_notepad", "launch_notepad"],
    ["🧮 Калькулятор", "launch_calculator"], ["/pc_calculator", "launch_calculator"],
    ["🔊 Громче", "volume_up"], ["/pc_volume_up", "volume_up"],
    ["🔉 Тише", "volume_down"], ["/pc_volume_down", "volume_down"],
    ["🔇 Выкл/вкл звук", "volume_mute"], ["/pc_mute", "volume_mute"]
  ]);
  if (appCommands.has(text)) {
    if (!process.env.PC_AGENT_ALLOWED_USER_ID || userId !== process.env.PC_AGENT_ALLOWED_USER_ID)
      return sendMessage(chatId, "Команда управления ПК для этого аккаунта не разрешена.");
    if (!isPcOnline()) return sendMessage(chatId, "ПК не в сети.");
    const type = appCommands.get(text);
    enqueuePcCommand(userId, type);
    return sendMessage(chatId, "Отправил команду на ПК.");
  }
  if (text === "⏻ Выключить ПК" || text.startsWith("/pc_shutdown"))
    return requestPcPowerConfirmation(chatId, userId, "shutdown");
  if (text === "🔄 Перезагрузить ПК" || text.startsWith("/pc_restart"))
    return requestPcPowerConfirmation(chatId, userId, "restart");
  if (text === "❌ Отменить выключение" || text.startsWith("/pc_cancel_power")) {
    if (!process.env.PC_AGENT_ALLOWED_USER_ID || userId !== process.env.PC_AGENT_ALLOWED_USER_ID)
      return sendMessage(chatId, "Команда управления ПК для этого аккаунта не разрешена.");
    if (!isPcOnline()) return sendMessage(chatId, "ПК не в сети.");
    enqueuePcCommand(userId, "cancel_power");
    return sendMessage(chatId, "Отправил отмену запланированного выключения.");
  }
  if (text === "📊 Характеристики" || text.startsWith("/pc_info")) {
    if (!process.env.PC_AGENT_ALLOWED_USER_ID || userId !== process.env.PC_AGENT_ALLOWED_USER_ID)
      return sendMessage(chatId, "Команда управления ПК для этого аккаунта не разрешена.");
    if (!isPcOnline()) return sendMessage(chatId, "ПК не в сети. Проверь, включён ли компьютер и выполнен ли вход в Windows.");
    const info = pcInfo || {};
    const gb = value => Number.isFinite(value) ? value.toFixed(1) : "н/д";
    const uptimeHours = Number.isFinite(info.uptimeSeconds) ? Math.floor(info.uptimeSeconds / 3600) : null;
    return sendMessage(chatId,
      `📊 Характеристики ${info.hostname || "ПК"}\\nПроцессор: ${gb(info.cpuPercent)}%\\nОЗУ: ${gb(info.memoryUsedGb)} / ${gb(info.memoryTotalGb)} ГБ\\nДиск C: свободно ${gb(info.diskFreeGb)} из ${gb(info.diskTotalGb)} ГБ\\nВремя работы: ${uptimeHours == null ? "н/д" : uptimeHours + " ч."}`,
      pcKeyboard());
  }
  if (text.startsWith("/start")) {
    return sendMessage(chatId, "Привет! Я ИИ-помощник. Просто напиши сообщение, и я отвечу.\n\nКоманды:\n/help — помощь\n/model — выбрать модель\n/memory — показать память\n/clear — очистить историю");
  }
  if (text.startsWith("/help")) {
    return sendMessage(chatId, "Я работаю на Groq.\n/model — показать выбранную модель\n/memory — размер истории\n/clear — очистить историю");
  }
  if (text.startsWith("/model")) {
    const choice = text.split(/\s+/)[1]?.toLowerCase();
    if (!choice) return sendMessage(chatId, "Сейчас используется Groq.");
    if (choice !== "groq") return sendMessage(chatId, "Доступна только модель Groq. Напиши /model groq.");
    models.set(userId, "groq");
    return sendMessage(chatId, "Готово! Теперь используется Groq.");
  }
  if (text.startsWith("/memory")) {
    return sendMessage(chatId, `Память включена до перезапуска сервиса.\nМодель: Groq\nСохранено сообщений: ${histories.get(userId).length}\n\n/clear — очистить историю`);
  }
  if (text.startsWith("/clear")) {
    histories.set(userId, []);
    return sendMessage(chatId, "История переписки очищена.");
  }

  const history = histories.get(userId);
  if (sticker) {
    if ((stickerFailureUntil.get(userId) || 0) > Date.now() || stickerProcessing.has(userId)) return;
    stickerProcessing.add(userId);
    try {
      await sendChatAction(chatId, "typing");
      // Static stickers are WebP images. Animated/video stickers are analyzed
      // through Telegram's still thumbnail when one is available.
      const fileId = (!sticker.is_animated && !sticker.is_video)
        ? sticker.file_id
        : sticker.thumbnail?.file_id;
      if (!fileId) {
        stickerFailureUntil.set(userId, Date.now() + 2 * 60_000);
        stickerProcessing.delete(userId);
        return sendStickerErrorOnce(chatId, userId, "Пока не могу разобрать этот анимированный стикер. Отправь, пожалуйста, обычный статичный стикер.");
      }
      const imageUrl = await getTelegramImage(fileId);
      const stickerLabel = sticker.is_animated ? "анимированный стикер (по превью)" :
        sticker.is_video ? "видеостикер (по превью)" : "стикер";
      const promptHistory = [...history, {
        role: "user",
        content: [
          { type: "text", text: "Пользователь отправил тебе стикер. НЕ описывай картинку, НЕ объясняй, что означает стикер, и не говори фразы вроде \"На стикере изображено...\". Вместо этого воспринимай стикер как эмоциональную реплику в живом диалоге: определи настроение и ответь пользователю естественно, как друг в переписке, учитывая предыдущий контекст разговора. Например, на грустный стикер мягко спроси \"Эй, ты чего? Что случилось? 🥺\", на злой — \"Ого, кто тебя разозлил?\", на смешной — посмейся или поддержи шутку, на сердечко — тепло ответь. Ответ короткий, обычно одно предложение, по-русски. Не выдумывай причины эмоции; если смысл неоднозначен, отреагируй нейтрально и дружелюбно." },
          { type: "image_url", image_url: { url: imageUrl } }
        ]
      }];
      const answer = await askGroqVision(promptHistory);
      history.push(
        { role: "user", content: "Пользователь отправил стикер: " + (sticker.emoji || "без подписи") },
        { role: "assistant", content: answer }
      );
      if (history.length > 40) history.splice(0, history.length - 40);
      await sendLongMessage(chatId, answer);
      stickerProcessing.delete(userId);
    } catch (error) {
      console.error("Sticker analysis error:", error?.stack || error);
      stickerFailureUntil.set(userId, Date.now() + aiCooldownMs(error));
      stickerProcessing.delete(userId);
      await sendStickerErrorOnce(chatId, userId, "Не получилось распознать стикер. Пока продолжай общаться текстом — попробуй стикер позже.");
    }
    return;
  }

  if ((aiFailureUntil.get(userId) || 0) > Date.now()) return;
  const promptHistory = [...history, { role: "user", content: text }];
  await sendChatAction(chatId, "typing");
  let answer;
  try {
    answer = await askGroq(promptHistory);
  } catch (error) {
    console.error("AI provider error:", error?.message || error);
    aiFailureUntil.set(userId, Date.now() + aiCooldownMs(error));
    await sendAiErrorOnce(chatId, userId, "Сейчас ИИ временно перегружен. Я не буду повторять ошибку сообщениями — попробуй написать позже.");
    return;
  }
  history.push({ role: "user", content: text }, { role: "assistant", content: answer });
  if (history.length > 40) history.splice(0, history.length - 40);
  await sendLongMessage(chatId, answer);
}

function verifyPcToken(authorization) {
  const received = typeof authorization === "string" && authorization.startsWith("Bearer ")
    ? authorization.slice(7) : "";
  const parts = received.split(".");
  if (parts.length !== 2 || !process.env.TELEGRAM_BOT_TOKEN) return null;
  const expected = createHmac("sha256", process.env.TELEGRAM_BOT_TOKEN).update(parts[0]).digest();
  const supplied = Buffer.from(parts[1], "base64url");
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;
  try {
    const device = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    if (!device?.userId || !device?.nonce ||
        !process.env.PC_AGENT_ALLOWED_USER_ID ||
        device.userId !== process.env.PC_AGENT_ALLOWED_USER_ID) return null;
    return device;
  } catch { return null; }
}
function finiteMetric(value, min, max) {
  return Number.isFinite(value) && value >= min && value <= max ? value : null;
}
function pcKeyboard() {
  return {
    keyboard: [
      [{ text: "📊 Характеристики" }, { text: "📸 Скриншот" }],
      [{ text: "🔒 Заблокировать" }, { text: "🔄 Обновить" }],
      [{ text: "🌐 Microsoft Edge" }, { text: "💬 Discord" }, { text: "🎮 Steam" }],
      [{ text: "📝 Блокнот" }, { text: "🧮 Калькулятор" }],
      [{ text: "🔊 Громче" }, { text: "🔉 Тише" }, { text: "🔇 Выкл/вкл звук" }],
      [{ text: "⏻ Выключить ПК" }, { text: "🔄 Перезагрузить ПК" }],
      [{ text: "⬆️ Обновить агента" }]
    ],
    resize_keyboard: true,
    is_persistent: true
  };
}
function isPcOnline() {
  return pcLastSeen > 0 && Date.now() - pcLastSeen <= 45_000;
}

async function requestPcPowerConfirmation(chatId, userId, action) {
  if (!process.env.PC_AGENT_ALLOWED_USER_ID || userId !== process.env.PC_AGENT_ALLOWED_USER_ID)
    return sendMessage(chatId, "Команда управления ПК для этого аккаунта не разрешена.");
  if (!isPcOnline()) return sendMessage(chatId, "ПК не в сети.");
  const id = randomBytes(8).toString("hex");
  pcPowerConfirmations.set(id, { userId, chatId, action, expiresAt: Date.now() + 60_000 });
  const label = action === "shutdown" ? "выключить" : "перезагрузить";
  return sendMessage(chatId, `⚠️ Подтверди: действительно ${label} компьютер? Действие начнётся через 30 секунд после подтверждения.`, {
    inline_keyboard: [[
      { text: "✅ Да, подтверждаю", callback_data: `pcpower:${id}` },
      { text: "❌ Отмена", callback_data: `pccancel:${id}` }
    ]]
  });
}

async function handlePcCallback(query) {
  const userId = String(query.from?.id || "");
  const chatId = query.message?.chat?.id;
  const data = String(query.data || "");
  const match = data.match(/^pc(power|cancel):([a-f0-9]{16})$/);
  if (!match || !chatId) return answerCallbackQuery(query.id, "Кнопка устарела.");
  const pending = pcPowerConfirmations.get(match[2]);
  if (!pending || pending.expiresAt < Date.now() || pending.userId !== userId ||
      userId !== process.env.PC_AGENT_ALLOWED_USER_ID) {
    pcPowerConfirmations.delete(match[2]);
    return answerCallbackQuery(query.id, "Подтверждение истекло или недействительно.");
  }
  pcPowerConfirmations.delete(match[2]);
  if (match[1] === "cancel") {
    await answerCallbackQuery(query.id, "Отменено.");
    return sendMessage(chatId, "Действие отменено. ПК продолжает работать.");
  }
  if (!isPcOnline()) {
    await answerCallbackQuery(query.id, "ПК сейчас не в сети.");
    return sendMessage(chatId, "ПК не в сети. Команда не отправлена.");
  }
  enqueuePcCommand(userId, pending.action);
  await answerCallbackQuery(query.id, "Подтверждено.");
  return sendMessage(chatId, pending.action === "shutdown"
    ? "⏻ Выключение подтверждено. ПК выключится через 30 секунд."
    : "🔄 Перезагрузка подтверждена. ПК перезагрузится через 30 секунд.");
}

async function answerCallbackQuery(callbackQueryId, text) {
  await fetch(`${TELEGRAM_API}/bot${process.env.TELEGRAM_BOT_TOKEN}/answerCallbackQuery`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ callback_query_id: callbackQueryId, text })
  });
}
function enqueuePcCommand(userId, type, extra = {}) {
  const queue = pcCommands.get(userId) || [];
  if (queue.length >= 5) queue.shift();
  queue.push({ id: randomBytes(8).toString("hex"), type, ...extra });
  pcCommands.set(userId, queue);
}
function readBuffer(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", chunk => {
      size += chunk.length;
      if (size > maxBytes) { reject(new Error("Request body too large")); req.destroy(); }
      else chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function getTelegramImage(fileId) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN is missing");
  const metaResponse = await fetch(`${TELEGRAM_API}/bot${token}/getFile?file_id=${encodeURIComponent(fileId)}`);
  const meta = await metaResponse.json();
  if (!metaResponse.ok || !meta.ok || !meta.result?.file_path) {
    throw new Error(meta?.description || "Telegram getFile failed");
  }
  if (meta.result.file_size && meta.result.file_size > 20 * 1024 * 1024) {
    throw new Error("Sticker image exceeds Groq's 20 MB limit");
  }
  const fileResponse = await fetch(`${TELEGRAM_API}/file/bot${token}/${meta.result.file_path}`);
  if (!fileResponse.ok) throw new Error("Could not download sticker from Telegram");
  const bytes = Buffer.from(await fileResponse.arrayBuffer());
  if (bytes.length > 20 * 1024 * 1024) throw new Error("Sticker image exceeds Groq's 20 MB limit");

  // Telegram may serve WebP sticker files as application/octet-stream.
  // Detect the actual image format from its file signature instead of trusting
  // the response Content-Type header.
  let contentType = "";
  if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" &&
      bytes.toString("ascii", 8, 12) === "WEBP") contentType = "image/webp";
  else if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) contentType = "image/png";
  else if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) contentType = "image/jpeg";
  else if (bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6))) contentType = "image/gif";
  else throw new Error("Downloaded sticker file is not a supported image");

  return `data:${contentType};base64,${bytes.toString("base64")}`;
}

async function askGroqVision(messages) {
  if (!process.env.GROQ_API_KEY) throw new Error("GROQ_API_KEY is missing");
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${process.env.GROQ_API_KEY}` },
      body: JSON.stringify({
        model: "qwen/qwen3.8-27b",
        messages: [{ role: "system", content: "Ты живой, дружелюбный собеседник в переписке. Когда пользователь присылает стикер, воспринимай его как эмоциональную реплику и отвечай по-человечески, как друг: реагируй на настроение и контекст, а не описывай изображение и не объясняй значение стикера. Будь кратким, естественным и эмпатичным. Не придумывай факты о ситуации пользователя. Для обычных вопросов отвечай как полезный ИИ-помощник." }, ...messages],
        temperature: 0.7,
        max_completion_tokens: 256
      })
    });
    const data = await response.json();
    if (response.ok) return data?.choices?.[0]?.message?.content || "Не удалось распознать стикер.";
    const message = data?.error?.message || "Groq vision request failed";
    if (response.status !== 429 || attempt === 2 || /tokens per day|TPD/i.test(message)) throw new Error(message);
    const retryMatch = message.match(/try again in ([0-9.]+)s/i);
    const retryHeader = Number(response.headers.get("retry-after"));
    const waitSeconds = retryHeader > 0 ? retryHeader : (retryMatch ? Number(retryMatch[1]) : 10);
    console.warn(`Groq vision rate limit; retrying in ${waitSeconds} seconds`);
    await new Promise(resolve => setTimeout(resolve, Math.min(Math.max(waitSeconds, 1), 30) * 1000 + 300));
  }
  throw new Error("Groq vision request failed after retries");
}

async function askGroq(messages) {
  if (!process.env.GROQ_API_KEY) throw new Error("GROQ_API_KEY is missing");
  const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${process.env.GROQ_API_KEY}` },
    body: JSON.stringify({
      model: "openai/gpt-oss-120b",
      messages: [{ role: "system", content: "Ты полезный ИИ-помощник. Отвечай на языке пользователя, ясно и дружелюбно." }, ...messages],
      temperature: 0.7,
      max_tokens: 2048
    })
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data?.error?.message || "Groq request failed");
  return data?.choices?.[0]?.message?.content || "Не удалось получить ответ от Groq.";
}

async function sendMessage(chatId, text, replyMarkup = null) {
  if (!process.env.TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN is missing");
  const response = await fetch(`${TELEGRAM_API}/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, ...(replyMarkup ? { reply_markup: replyMarkup } : {}) })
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
