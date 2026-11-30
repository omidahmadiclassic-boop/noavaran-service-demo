const http = require("node:http");
const { URL } = require("node:url");
const { Pool } = require("pg");
const multer = require("multer");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const PORT = Number(process.env.PORT || 3000);
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const OWNER_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET;
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "https://noavaranservice.ir").replace(/\/+$/, "");
const uploadDir = path.join(__dirname, "uploads");
fs.mkdirSync(uploadDir, { recursive: true });

const pool = new Pool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 5432),
  database: process.env.DB_NAME,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  ssl: process.env.DB_SSL === "true" ? { rejectUnauthorized: false } : false,
  connectionTimeoutMillis: 10000
});

const allowedMime = new Set([
  "image/jpeg", "image/png", "image/webp",
  "video/mp4", "video/quicktime", "video/webm",
  "audio/mpeg", "audio/mp4", "audio/ogg", "audio/wav", "audio/webm", "audio/x-m4a"
]);
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadDir),
  filename: (_req, file, cb) => cb(null, crypto.randomUUID() + path.extname(file.originalname).toLowerCase().slice(0, 10))
});
const upload = multer({
  storage,
  limits: { files: 5, fileSize: 25 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!allowedMime.has(file.mimetype)) return cb(new Error("فرمت فایل مجاز نیست."));
    cb(null, true);
  }
});

function sendJson(res, status, data) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": PUBLIC_BASE_URL,
    "vary": "Origin",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "strict-origin-when-cross-origin",
    "cache-control": "no-store"
  });
  res.end(JSON.stringify(data));
}

async function telegram(method, payload = {}) {
  if (!BOT_TOKEN) return null;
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
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error("Request body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/*
 * The hosting database already has the normalized schema:
 * customers, services, service_requests and request_status_history.
 * Do not create or replace those core tables here. Only add the
 * attachment table that is new to this API.
 */
async function initializeDatabase() {
  // Additive-only migration. Preserve the pre-existing normalized business
  // schema; do not recreate or assume columns on customers/services/requests.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGSERIAL PRIMARY KEY,
      full_name VARCHAR(150) NOT NULL,
      phone VARCHAR(30) UNIQUE,
      email VARCHAR(255) UNIQUE,
      password_hash TEXT,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS roles (
      id BIGSERIAL PRIMARY KEY,
      name VARCHAR(50) NOT NULL UNIQUE,
      description TEXT
    );
    CREATE TABLE IF NOT EXISTS user_roles (
      user_id BIGINT NOT NULL,
      role_id BIGINT NOT NULL,
      PRIMARY KEY (user_id, role_id)
    );
    CREATE TABLE IF NOT EXISTS customer_accounts (
      id BIGSERIAL PRIMARY KEY,
      customer_id BIGINT NOT NULL UNIQUE,
      phone VARCHAR(30) NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS auth_sessions (
      id BIGSERIAL PRIMARY KEY,
      account_id BIGINT NOT NULL,
      token_hash CHAR(64) NOT NULL UNIQUE,
      expires_at TIMESTAMPTZ NOT NULL,
      revoked_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS service_prices (
      id BIGSERIAL PRIMARY KEY,
      service_id BIGINT NOT NULL,
      item_title VARCHAR(200) NOT NULL,
      min_price NUMERIC(14,2),
      max_price NUMERIC(14,2),
      currency VARCHAR(10) NOT NULL DEFAULT 'IRR',
      note TEXT,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CHECK (min_price IS NULL OR min_price >= 0),
      CHECK (max_price IS NULL OR max_price >= 0),
      CHECK (min_price IS NULL OR max_price IS NULL OR min_price <= max_price)
    );
    CREATE TABLE IF NOT EXISTS telegram_users (
      id BIGSERIAL PRIMARY KEY,
      chat_id BIGINT NOT NULL UNIQUE,
      display_name VARCHAR(150),
      role VARCHAR(30) NOT NULL DEFAULT 'viewer'
        CHECK (role IN ('owner', 'admin', 'technician', 'viewer')),
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS ownership_transfers (
      id BIGSERIAL PRIMARY KEY,
      current_owner_chat_id BIGINT NOT NULL,
      new_owner_chat_id BIGINT NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'accepted', 'rejected', 'cancelled')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      confirmed_at TIMESTAMPTZ,
      CHECK (current_owner_chat_id <> new_owner_chat_id)
    );
    CREATE TABLE IF NOT EXISTS telegram_notifications (
      id BIGSERIAL PRIMARY KEY,
      request_id BIGINT,
      chat_id BIGINT NOT NULL,
      message_type VARCHAR(50) NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'sent', 'failed')),
      error_message TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      sent_at TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS audit_logs (
      id BIGSERIAL PRIMARY KEY,
      actor_user_id BIGINT,
      action VARCHAR(100) NOT NULL,
      entity_type VARCHAR(80),
      entity_id BIGINT,
      details JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS request_attachments (
      id UUID PRIMARY KEY,
      request_id BIGINT NOT NULL,
      original_name VARCHAR(255) NOT NULL,
      mime_type VARCHAR(120) NOT NULL,
      size_bytes BIGINT NOT NULL,
      storage_name VARCHAR(255) NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS estimated_visit_start TIMESTAMPTZ;
    ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS estimated_visit_end TIMESTAMPTZ;
    ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS estimated_duration TEXT;
    ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS estimated_completion TIMESTAMPTZ;
    ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS schedule_note TEXT;
    CREATE INDEX IF NOT EXISTS idx_requests_status ON service_requests(status);
    CREATE INDEX IF NOT EXISTS idx_requests_customer ON service_requests(customer_id);
    CREATE INDEX IF NOT EXISTS idx_requests_created ON service_requests(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_history_request ON request_status_history(request_id);
    CREATE INDEX IF NOT EXISTS idx_notifications_status ON telegram_notifications(status);
    CREATE INDEX IF NOT EXISTS request_attachments_request_id_idx ON request_attachments(request_id);
    CREATE INDEX IF NOT EXISTS idx_customer_accounts_phone ON customer_accounts(phone);
    CREATE INDEX IF NOT EXISTS idx_auth_sessions_expiry ON auth_sessions(expires_at);
  `);

  await pool.query(`
    INSERT INTO roles (name, description) VALUES
      ('owner', 'مالک اصلی سیستم'),
      ('admin', 'مدیر سیستم'),
      ('technician', 'تکنسین'),
      ('viewer', 'فقط مشاهده')
    ON CONFLICT (name) DO NOTHING;
  `);
  console.log("DATABASE_SCHEMA_READY");
}

async function handleTelegramUpdate(update) {
  const message = update && update.message;
  if (!message || !message.chat) return;
  const chatId = String(message.chat.id);
  const command = String(message.text || "").trim();
  if (!OWNER_CHAT_ID || chatId !== String(OWNER_CHAT_ID)) {
    await telegram("sendMessage", {
      chat_id: chatId,
      text: "این ربات خصوصی نوآوران سرویس است و شما هنوز دسترسی ندارید."
    });
    return;
  }
  if (command === "/start" || command === "/help") {
    await telegram("sendMessage", {
      chat_id: chatId,
      text: "ربات نوآوران سرویس متصل است.\n/status - وضعیت اتصال\n/id - شناسه تلگرام\n/schedule - ثبت زمان تقریبی مراجعه"
    });
  } else if (command === "/status") {
    const result = await pool.query("SELECT COUNT(*)::int AS total FROM service_requests");
    await telegram("sendMessage", {
      chat_id: chatId,
      text: `اتصال برقرار است.\nتعداد درخواست‌های ثبت‌شده: ${result.rows[0].total}`
    });
  } else if (command === "/id") {
    await telegram("sendMessage", { chat_id: chatId, text: `شناسه تلگرام شما: ${chatId}` });
  } else if (command.startsWith("/schedule ")) {
    const parts = command.match(/^\/schedule\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+([\s\S]+)$/);
    if (!parts) {
      await telegram("sendMessage", { chat_id: chatId, text: "فرمت زمان‌بندی (تاریخ‌ها با منطقه زمانی +03:30):\n/schedule شناسه شروع‌مراجعه پایان‌مراجعه مدت زمان‌اتمام توضیح\nنمونه:\n/schedule 25 2026-12-01T10:00:00+03:30 2026-12-01T12:00:00+03:30 2-3ساعت 2026-12-01T18:00:00+03:30 نیاز به بررسی قطعه دارد" });
      return;
    }
    const [, requestId, visitStart, visitEnd, duration, completion, note] = parts;
    const startDate = new Date(visitStart);
    const endDate = new Date(visitEnd);
    const completionDate = new Date(completion);
    if (!Number.isFinite(startDate.getTime()) || !Number.isFinite(endDate.getTime()) ||
        !Number.isFinite(completionDate.getTime()) || endDate <= startDate ||
        completionDate < startDate || duration.length > 80 || note.length > 1000) {
      await telegram("sendMessage", { chat_id: chatId, text: "تاریخ‌ها یا اطلاعات زمان‌بندی معتبر نیستند." });
      return;
    }
    const updated = await pool.query(
      `UPDATE service_requests
       SET estimated_visit_start=$2, estimated_visit_end=$3,
           estimated_duration=$4, estimated_completion=$5,
           schedule_note=$6, updated_at=NOW()
       WHERE id=$1
       RETURNING tracking_code`,
      [requestId, startDate, endDate, duration, completionDate, note]
    );
    await telegram("sendMessage", {
      chat_id: chatId,
      text: updated.rowCount
        ? `زمان‌بندی درخواست ${updated.rows[0].tracking_code} ثبت شد.\\nمراجعه: ${visitStart} تا ${visitEnd}\\nمدت تخمینی: ${duration}\\nاتمام تقریبی: ${completion}\\nتوضیح: ${note}`
        : "درخواستی با این شناسه پیدا نشد."
    });
  } else {
    await telegram("sendMessage", { chat_id: chatId, text: "دستور شناخته نشد. /help" });
  }
}

function receiveAttachments(req, res) {
  return new Promise((resolve, reject) => {
    upload.array("attachments", 5)(req, res, err => err ? reject(err) : resolve());
  });
}

async function createRequest(req, res) {
  let files = [];
  let client;
  try {
    const contentType = String(req.headers["content-type"] || "");
    let data;
    if (contentType.includes("multipart/form-data")) {
      await receiveAttachments(req, res);
      files = req.files || [];
      data = req.body || {};
    } else {
      data = JSON.parse(await readBody(req) || "{}");
    }

    const name = String(data.name || "").trim();
    const phone = String(data.phone || "").trim();
    const service = String(data.service || "").trim();
    const city = String(data.city || "").trim();
    const description = String(data.description || "").trim();

    if (name.length < 2 || phone.length < 7 || !service) {
      throw new Error("نام، شماره تماس و نوع خدمت الزامی است.");
    }
    if (name.length > 150 || phone.length > 30 || service.length > 200 ||
        city.length > 100 || description.length > 5000) {
      throw new Error("طول یکی از فیلدها بیش از حد مجاز است.");
    }

    client = await pool.connect();
    await client.query("BEGIN");

    // Keep the existing normalized customer/request schema intact.
    const customerResult = await client.query(
      `INSERT INTO customers(full_name, phone, city)
       VALUES($1, $2, $3)
       RETURNING id`,
      [name, phone, city || null]
    );
    const customerId = customerResult.rows[0].id;

    // Service is optional in the database; the public form may contain
    // a service label that has not yet been seeded into the services table.
    const serviceColumnsResult = await client.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='services'"
    );
    const availableServiceColumns = new Set(serviceColumnsResult.rows.map(row => row.column_name));
    const serviceLabelColumn = ["title_fa", "title", "name", "service_name", "service_title", "label"]
      .find(column => availableServiceColumns.has(column));
    let serviceId = null;
    if (serviceLabelColumn) {
      const serviceResult = await client.query(
        `SELECT id FROM services WHERE ${serviceLabelColumn} = $1 LIMIT 1`,
        [service]
      );
      serviceId = serviceResult.rowCount ? serviceResult.rows[0].id : null;
    }

    const trackingCode = `NS-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
    const requestResult = await client.query(
      `INSERT INTO service_requests
         (tracking_code, customer_id, service_id, description, status)
       VALUES($1, $2, $3, $4, 'pending')
       RETURNING id, tracking_code, created_at`,
      [trackingCode, customerId, serviceId, description || null]
    );
    const request = requestResult.rows[0];

    // Record the initial state when the history table is available.
    await client.query(
      `INSERT INTO request_status_history(request_id, old_status, new_status, note)
       VALUES($1, NULL, 'pending', 'ثبت درخواست از طریق وب‌سایت')`,
      [request.id]
    );

    const attachments = [];
    for (const file of files) {
      const attachmentId = crypto.randomUUID();
      await client.query(
        `INSERT INTO request_attachments
          (id, request_id, original_name, mime_type, size_bytes, storage_name)
         VALUES($1, $2, $3, $4, $5, $6)`,
        [
          attachmentId,
          request.id,
          path.basename(file.originalname).slice(0, 255),
          file.mimetype,
          file.size,
          file.filename
        ]
      );
      attachments.push({
        id: attachmentId,
        name: path.basename(file.originalname),
        type: file.mimetype,
        url: `${PUBLIC_BASE_URL}/api/v1/attachments/${attachmentId}`
      });
    }

    await client.query("COMMIT");

    if (BOT_TOKEN && OWNER_CHAT_ID) {
      const message =
        `🔔 درخواست جدید نوآوران سرویس\n\nکد پیگیری: ${request.tracking_code}\nشماره داخلی: #${request.id}\nنام: ${name}\nتلفن: ${phone}\nخدمت: ${service}\nشهر: ${city || "—"}\nشرح: ${description || "—"}\nپیوست‌ها: ${attachments.length}\n${attachments.map((a, i) => `${i + 1}. ${a.name}: ${a.url}`).join("\n")}\nزمان: ${request.created_at.toISOString()}`;
      telegram("sendMessage", {
        chat_id: OWNER_CHAT_ID,
        text: message,
        disable_web_page_preview: true
      }).catch(err => console.error("Telegram notification failed:", err.message));
    }

    return sendJson(res, 201, {
      ok: true,
      request: {
        id: request.id,
        trackingCode: request.tracking_code,
        createdAt: request.created_at,
        attachments
      },
      message: "درخواست شما با موفقیت ثبت شد."
    });
  } catch (err) {
    if (client) {
      try { await client.query("ROLLBACK"); } catch {}
    }
    for (const file of (files.length ? files : (req.files || []))) {
      try { fs.unlinkSync(file.path); } catch {}
    }
    console.error("Request creation failed:", err.message);
    const status = err instanceof multer.MulterError ? 413 :
      (err.message === "Request body too large" ? 413 : 400);
    return sendJson(res, status, {
      ok: false,
      error: err.message || "ثبت درخواست انجام نشد."
    });
  } finally {
    if (client) client.release();
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const pathName = url.pathname.replace(/\/+$/, "") || "/";

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": PUBLIC_BASE_URL,
      "vary": "Origin",
      "access-control-allow-methods": "GET,POST,OPTIONS",
      "access-control-allow-headers": "content-type,x-telegram-bot-api-secret-token",
      "access-control-max-age": "600"
    });
    return res.end();
  }

  if (req.method === "GET" &&
      (pathName === "/" || pathName.endsWith("/api") || pathName.endsWith("/health"))) {
    let database = "not_checked";
    let schemaReady = false;
    try {
      await pool.query("SELECT 1");
      database = "connected";
      const schema = await pool.query(
        "SELECT to_regclass('public.services') IS NOT NULL AND to_regclass('public.service_requests') IS NOT NULL AND to_regclass('public.request_attachments') IS NOT NULL AS ready"
      );
      schemaReady = Boolean(schema.rows[0] && schema.rows[0].ready);
    } catch {
      database = "disconnected";
    }
    return sendJson(res, 200, {
      ok: true,
      service: "Noavaran Service API",
      database,
      schemaReady,
      telegramConfigured: Boolean(BOT_TOKEN && OWNER_CHAT_ID)
    });
  }

  // cPanel Passenger may strip the /api mount prefix, so match both forms.
  const attachmentMatch = pathName.match(/(?:\/api)?\/v1\/attachments\/([0-9a-f-]{36})$/i);
  if (req.method === "GET" && attachmentMatch) {
    // Customer files must never be publicly downloadable by UUID alone.
    // Keep downloads blocked until authenticated customer/admin authorization is implemented.
    return sendJson(res, 403, {
      ok: false,
      error: "Attachment access requires an authenticated account."
    });
  }

  if (req.method === "POST" &&
      (pathName.endsWith("/api/v1/requests") || pathName.endsWith("/v1/requests"))) {
    return createRequest(req, res);
  }

  if (req.method === "POST" && pathName.endsWith("/telegram/webhook")) {
    if (!WEBHOOK_SECRET ||
        req.headers["x-telegram-bot-api-secret-token"] !== WEBHOOK_SECRET) {
      return sendJson(res, 403, { ok: false, error: "Forbidden" });
    }
    try {
      const update = JSON.parse(await readBody(req) || "{}");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      handleTelegramUpdate(update).catch(err =>
        console.error("Telegram update failed:", err.message)
      );
    } catch {
      return sendJson(res, 400, { ok: false, error: "Invalid request" });
    }
    return;
  }

  return sendJson(res, 404, { ok: false, error: "Not found" });
});

server.listen(PORT, "0.0.0.0", async () => {
  console.log(`Noavaran Service API listening on port ${PORT}`);
  try {
    await initializeDatabase();
    if (BOT_TOKEN && WEBHOOK_SECRET && PUBLIC_BASE_URL) {
      await telegram("setWebhook", {
        url: `${PUBLIC_BASE_URL}/api/telegram/webhook`,
        secret_token: WEBHOOK_SECRET,
        allowed_updates: ["message"]
      });
      console.log("TELEGRAM_WEBHOOK_CONFIGURED");
    }
  } catch (err) {
    console.error("Startup initialization failed:", err.message);
  }
});

process.on("SIGTERM", async () => {
  await pool.end();
  process.exit(0);
});
