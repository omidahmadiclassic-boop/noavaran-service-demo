const http = require("node:http");
const { URL } = require("node:url");
const { Pool } = require("pg");

const PORT = Number(process.env.PORT || 3000);
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const OWNER_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET;
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || "https://noavaranservice.ir";
const pool = new Pool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 5432),
  database: process.env.DB_NAME,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  ssl: process.env.DB_SSL === "true" ? { rejectUnauthorized: false } : false,
  connectionTimeoutMillis: 10000
});

function sendJson(res, status, data) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*" });
  res.end(JSON.stringify(data));
}
async function telegram(method, payload = {}) {
  if (!BOT_TOKEN) return null;
  const response = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload)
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
async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS service_requests (
      id BIGSERIAL PRIMARY KEY,
      customer_name VARCHAR(160) NOT NULL,
      phone VARCHAR(40) NOT NULL,
      service VARCHAR(200) NOT NULL,
      city VARCHAR(120),
      description TEXT,
      status VARCHAR(30) NOT NULL DEFAULT 'new',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS service_requests_created_at_idx ON service_requests(created_at DESC);
    CREATE INDEX IF NOT EXISTS service_requests_status_idx ON service_requests(status);
  `);
  console.log("DATABASE_READY");
}
async function handleTelegramUpdate(update) {
  const message = update && update.message;
  if (!message || !message.chat) return;
  const chatId = String(message.chat.id);
  const command = String(message.text || "").trim();
  if (!OWNER_CHAT_ID || chatId !== String(OWNER_CHAT_ID)) {
    await telegram("sendMessage", { chat_id: chatId, text: "این ربات خصوصی نوآوران سرویس است و شما هنوز دسترسی ندارید." });
    return;
  }
  if (command === "/start" || command === "/help") {
    await telegram("sendMessage", { chat_id: chatId, text: "ربات نوآوران سرویس متصل است.\n/status - وضعیت اتصال\n/id - شناسه تلگرام" });
  } else if (command === "/status") {
    const result = await pool.query("SELECT COUNT(*)::int AS total FROM service_requests");
    await telegram("sendMessage", { chat_id: chatId, text: `اتصال برقرار است.\nتعداد درخواست‌های ثبت‌شده: ${result.rows[0].total}` });
  } else if (command === "/id") {
    await telegram("sendMessage", { chat_id: chatId, text: `شناسه تلگرام شما: ${chatId}` });
  } else {
    await telegram("sendMessage", { chat_id: chatId, text: "دستور شناخته نشد. /help" });
  }
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (req.method === "OPTIONS") {
    res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-methods": "GET,POST,OPTIONS", "access-control-allow-headers": "content-type,x-telegram-bot-api-secret-token" });
    return res.end();
  }
  if (req.method === "GET" && (path === "/" || path.endsWith("/api") || path.endsWith("/health"))) {
    let database = "not_checked";
    try { await pool.query("SELECT 1"); database = "connected"; } catch { database = "disconnected"; }
    return sendJson(res, 200, { ok: true, service: "Noavaran Service API", database, telegramConfigured: Boolean(BOT_TOKEN && OWNER_CHAT_ID) });
  }
  if (req.method === "POST" && path.endsWith("/api/v1/requests")) {
    try {
      const data = JSON.parse(await readBody(req));
      const name = String(data.name || "").trim();
      const phone = String(data.phone || "").trim();
      const service = String(data.service || "").trim();
      const city = String(data.city || "").trim();
      const description = String(data.description || "").trim();
      if (name.length < 2 || phone.length < 7 || !service) return sendJson(res, 400, { ok: false, error: "نام، شماره تماس و نوع خدمت الزامی است." });
      if (name.length > 160 || phone.length > 40 || service.length > 200 || city.length > 120 || description.length > 5000) return sendJson(res, 400, { ok: false, error: "طول یکی از فیلدها بیش از حد مجاز است." });
      const result = await pool.query(
        "INSERT INTO service_requests(customer_name, phone, service, city, description) VALUES($1,$2,$3,$4,$5) RETURNING id, created_at",
        [name, phone, service, city || null, description || null]
      );
      const row = result.rows[0];
      if (BOT_TOKEN && OWNER_CHAT_ID) {
        const message = `🔔 درخواست جدید نوآوران سرویس\n\nشماره: #${row.id}\nنام: ${name}\nتلفن: ${phone}\nخدمت: ${service}\nشهر: ${city || "—"}\nشرح: ${description || "—"}\nزمان: ${row.created_at.toISOString()}`;
        telegram("sendMessage", { chat_id: OWNER_CHAT_ID, text: message }).catch(err => console.error("Telegram notification failed:", err.message));
      }
      return sendJson(res, 201, { ok: true, request: { id: row.id, createdAt: row.created_at }, message: "درخواست شما با موفقیت ثبت شد." });
    } catch (err) {
      console.error("Request creation failed:", err.message);
      return sendJson(res, 400, { ok: false, error: "ثبت درخواست انجام نشد. لطفاً دوباره تلاش کنید." });
    }
  }
  if (req.method === "POST" && path.endsWith("/telegram/webhook")) {
    if (!WEBHOOK_SECRET || req.headers["x-telegram-bot-api-secret-token"] !== WEBHOOK_SECRET) return sendJson(res, 403, { ok: false, error: "Forbidden" });
    try {
      const update = JSON.parse(await readBody(req) || "{}");
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true }));
      handleTelegramUpdate(update).catch(err => console.error("Telegram update failed:", err.message));
    } catch { return sendJson(res, 400, { ok: false, error: "Invalid request" }); }
    return;
  }
  return sendJson(res, 404, { ok: false, error: "Not found" });
});
server.listen(PORT, "0.0.0.0", async () => {
  console.log(`Noavaran Service API listening on port ${PORT}`);
  try {
    await initializeDatabase();
    if (BOT_TOKEN && WEBHOOK_SECRET && PUBLIC_BASE_URL) {
      await telegram("setWebhook", { url: `${PUBLIC_BASE_URL.replace(/\/+$/, "")}/api/telegram/webhook`, secret_token: WEBHOOK_SECRET, allowed_updates: ["message"] });
      console.log("TELEGRAM_WEBHOOK_CONFIGURED");
    }
  } catch (err) {
    console.error("Startup initialization failed:", err.message);
  }
});
process.on("SIGTERM", async () => { await pool.end(); process.exit(0); });
