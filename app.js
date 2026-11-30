const http = require("node:http");
const { URL } = require("node:url");

const PORT = Number(process.env.PORT || 3000);
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const OWNER_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET;

function sendJson(res, status, data) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

async function telegram(method, payload = {}) {
  if (!BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN is not configured");
  const response = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(result.description || "Telegram API request failed");
  return result;
}

async function readBody(req) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 1024 * 1024) throw new Error("Request body too large");
  }
  return body;
}

async function handleTelegramUpdate(update) {
  const message = update && update.message;
  if (!message || !message.chat) return;
  const chatId = String(message.chat.id);
  const text = String(message.text || "").trim();

  // Until database-backed user management is deployed, only the configured owner is authorized.
  if (!OWNER_CHAT_ID || chatId !== String(OWNER_CHAT_ID)) {
    await telegram("sendMessage", {
      chat_id: chatId,
      text: "این ربات خصوصی نوآوران سرویس است و شما هنوز دسترسی ندارید."
    });
    return;
  }

  if (text === "/start" || text === "/help") {
    await telegram("sendMessage", {
      chat_id: chatId,
      text: "ربات نوآوران سرویس متصل شد.\n\nدستورها:\n/status - بررسی وضعیت اتصال\n/id - نمایش شناسه تلگرام\n/help - راهنما"
    });
  } else if (text === "/status") {
    await telegram("sendMessage", {
      chat_id: chatId,
      text: "اتصال ربات به سرور برقرار است.\nمدیریت کاربران و دریافت درخواست‌های سایت در مرحله بعد به پایگاه داده متصل می‌شود."
    });
  } else if (text === "/id") {
    await telegram("sendMessage", { chat_id: chatId, text: `شناسه تلگرام شما: ${chatId}` });
  } else {
    await telegram("sendMessage", {
      chat_id: chatId,
      text: "دستور شناخته نشد. برای مشاهده راهنما /help را بفرستید."
    });
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (req.method === "GET" && (path === "/health" || path.endsWith("/health"))) {
    return sendJson(res, 200, {
      ok: true,
      service: "noavaran-service-api",
      telegramConfigured: Boolean(BOT_TOKEN && OWNER_CHAT_ID)
    });
  }

  if (req.method === "POST" && (path.endsWith("/telegram/webhook") || path === "/telegram/webhook")) {
    if (WEBHOOK_SECRET && req.headers["x-telegram-bot-api-secret-token"] !== WEBHOOK_SECRET) {
      return sendJson(res, 403, { ok: false, error: "Forbidden" });
    }
    try {
      const raw = await readBody(req);
      const update = raw ? JSON.parse(raw) : {};
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      handleTelegramUpdate(update).catch(err => {
        console.error("Telegram update handling failed:", err.message);
      });
      return;
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: "Invalid request" });
    }
  }

  if (req.method === "GET" && path.endsWith("/")) {
    return sendJson(res, 200, { service: "Noavaran Service API", health: "/health" });
  }

  return sendJson(res, 404, { ok: false, error: "Not found" });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Noavaran Service API listening on port ${PORT}`);
  configureTelegramWebhook().catch(err => {
    console.error("Telegram webhook setup failed:", err.message);
  });
});

async function configureTelegramWebhook() {
  const baseUrl = process.env.PUBLIC_BASE_URL;
  if (!BOT_TOKEN || !baseUrl || !WEBHOOK_SECRET) {
    console.log("Telegram webhook setup skipped: configure TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET and PUBLIC_BASE_URL.");
    return;
  }
  const webhookUrl = `${baseUrl.replace(/\\/+$/, "")}/api/telegram/webhook`;
  await telegram("setWebhook", {
    url: webhookUrl,
    secret_token: WEBHOOK_SECRET,
    allowed_updates: ["message"]
  });
  console.log("Telegram webhook configured.");
}
