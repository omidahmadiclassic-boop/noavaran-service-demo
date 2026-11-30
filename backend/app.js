const http = require("node:http");
const { URL } = require("node:url");
const { Pool } = require("pg");
const multer = require("multer");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { promisify } = require("node:util");
const scrypt = promisify(crypto.scrypt);

const PORT = Number(process.env.PORT || 3000);
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const OWNER_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET;
const ADMIN_SETUP_KEY = String(process.env.ADMIN_SETUP_KEY || "");
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "https://noavaranservice.ir").replace(/\/+$/, "");
const uploadDir = path.join(__dirname, "uploads");
fs.mkdirSync(uploadDir, { recursive: true });

let databaseInitialized = false;
let databaseInitError = null;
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

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": PUBLIC_BASE_URL,
    "vary": "Origin",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "strict-origin-when-cross-origin",
    "cache-control": "no-store",
    ...extraHeaders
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
    CREATE TABLE IF NOT EXISTS admin_setup_tokens (
      id BIGSERIAL PRIMARY KEY,
      token_hash CHAR(64) NOT NULL UNIQUE,
      expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS admin_sessions (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL,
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
    ALTER TABLE service_prices ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS estimated_visit_start TIMESTAMPTZ;
    ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS estimated_visit_end TIMESTAMPTZ;
    ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS estimated_duration TEXT;
    ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS estimated_completion TIMESTAMPTZ;
    ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS schedule_note TEXT;
    ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS assigned_to_user_id BIGINT;
    ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS schedule_approved_at TIMESTAMPTZ;
    ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS schedule_approved_by BIGINT;
    CREATE INDEX IF NOT EXISTS idx_requests_assigned_staff ON service_requests(assigned_to_user_id);
    CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_requests_status ON service_requests(status);
    CREATE INDEX IF NOT EXISTS idx_requests_customer ON service_requests(customer_id);
    CREATE INDEX IF NOT EXISTS idx_requests_created ON service_requests(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_history_request ON request_status_history(request_id);
    CREATE INDEX IF NOT EXISTS idx_notifications_status ON telegram_notifications(status);
    CREATE INDEX IF NOT EXISTS request_attachments_request_id_idx ON request_attachments(request_id);
    CREATE INDEX IF NOT EXISTS idx_customer_accounts_phone ON customer_accounts(phone);
    CREATE INDEX IF NOT EXISTS idx_auth_sessions_expiry ON auth_sessions(expires_at);
    CREATE INDEX IF NOT EXISTS idx_admin_sessions_expiry ON admin_sessions(expires_at);
  `);

  await pool.query(`
    INSERT INTO roles (name, description) VALUES
      ('owner', 'مالک اصلی سیستم'),
      ('admin', 'مدیر سیستم'),
      ('technician', 'تکنسین'),
      ('viewer', 'فقط مشاهده'),
      ('receptionist', 'منشی')
    ON CONFLICT (name) DO NOTHING;
  `);
  // Seed the initial catalog only when the existing services table is empty
  // or missing an individual item. Detect legacy column names rather than
  // imposing a new schema on the hosting database.
  try {
    const meta = await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='services'");
    const cols = new Set(meta.rows.map(row => row.column_name));
    const faCol = ["title_fa","title","name","service_name","service_title","label"].find(name => cols.has(name));
    const enCol = ["title_en","name_en","service_name_en"].find(name => cols.has(name));
    const descFaCol = ["description_fa","description","details"].find(name => cols.has(name));
    const descEnCol = ["description_en","details_en"].find(name => cols.has(name));
    if (faCol) {
      const defaults = [
        ["تعمیر یخچال خانگی و فروشگاهی","Home & commercial refrigerator repair","تعمیر و عیب‌یابی انواع یخچال و فریزر خانگی و تجاری","Diagnostics and repair for domestic and commercial refrigerators."],
        ["تعمیر سردخانه","Cold room repair","بررسی و تعمیر سیستم‌های سردخانه و تجهیزات برودتی","Service and repair for cold-storage systems."],
        ["تعمیر کولر گازی","Air conditioner repair","عیب‌یابی و سرویس سیستم‌های تهویه مطبوع","Diagnostics and maintenance for air-conditioning systems."],
        ["تعمیر کمپرسور اسکرو و پیستونی","Screw & piston compressor repair","تعمیر تخصصی کمپرسورهای صنعتی اسکرو و پیستونی","Specialist repair for industrial screw and piston compressors."],
        ["تعمیر درایر تبریدی","Refrigerated air dryer repair","بررسی و تعمیر درایرهای تبریدی و سیستم هوای فشرده","Repair for refrigerated air dryers and compressed-air systems."],
        ["تعمیر لوازم گازسوز","Gas appliance repair","تعمیر اجاق گاز، فر، بخاری و آبگرمکن","Repair for cookers, ovens, heaters and water heaters."],
        ["تعمیر لباسشویی","Washing machine repair","عیب‌یابی و تعمیر ماشین‌های لباسشویی","Diagnostics and repair for washing machines."],
        ["تعمیر فر برقی، هود و توستر","Electric oven, hood & toaster repair","تعمیر لوازم برقی آشپزخانه","Repair for electric kitchen appliances."],
        ["تعمیر ماشین‌آلات بسته‌بندی","Packaging machinery repair","تعمیر دستگاه‌های حجمی، توزین‌دار، ساشه و پیلوپک","Repair for volumetric, weighing, sachet and flow-pack machines."],
        ["نصب و تعویض سینک و روشویی","Sink & washbasin installation","نصب، بازکردن و جایگزینی سینک ظرفشویی و روشویی","Installation, removal and replacement of kitchen sinks and washbasins."],
        ["نصب و تعویض شیرآلات و تجهیزات تأسیساتی","Plumbing fixture installation","نصب و جایگزینی شیرآلات و تجهیزات مرتبط با خدمات تأسیساتی","Installation and replacement of plumbing fixtures and related fittings."]
      ];
      for (const item of defaults) {
        const exists = await pool.query("SELECT id FROM services WHERE \"" + faCol + "\"=$1 LIMIT 1",[item[0]]);
        if (exists.rowCount) continue;
        const names = ['"' + faCol + '"'], values = [item[0]];
        if (enCol) { names.push('"' + enCol + '"'); values.push(item[1]); }
        if (descFaCol) { names.push('"' + descFaCol + '"'); values.push(item[2]); }
        if (descEnCol) { names.push('"' + descEnCol + '"'); values.push(item[3]); }
        if (cols.has("is_active")) { names.push('"is_active"'); values.push(true); }
        const params = values.map((_,i) => "$" + (i+1)).join(",");
        try { await pool.query("INSERT INTO services(" + names.join(",") + ") VALUES(" + params + ")",values); }
        catch (seedError) { console.error("Service seed skipped:",seedError.message); }
      }
    }
  } catch (seedError) {
    console.error("Service catalog initialization skipped:",seedError.message);
  }

  databaseInitialized = true;
  console.log("DATABASE_SCHEMA_READY");
}


const loginAttempts = new Map();
const SESSION_DAYS = 30;

function normalizeMobile(value) {
  let digits = String(value || "").replace(/\D/g, "");
  if (digits.startsWith("0098")) digits = "0" + digits.slice(4);
  else if (digits.startsWith("98")) digits = "0" + digits.slice(2);
  return digits;
}

function requestOriginAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === new URL(PUBLIC_BASE_URL).host; }
  catch { return false; }
}

function sessionCookie(token, maxAge = SESSION_DAYS * 86400) {
  return `noavaran_session=${token}; Path=/api/v1; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

function getSessionToken(req) {
  const auth = String(req.headers.authorization || "");
  if (auth.startsWith("Bearer ")) return auth.slice(7).trim();
  const cookies = String(req.headers.cookie || "").split(";");
  const item = cookies.map(x => x.trim()).find(x => x.startsWith("noavaran_session="));
  return item ? decodeURIComponent(item.slice("noavaran_session=".length)) : "";
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = await scrypt(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `scrypt${salt.toString("hex")}${Buffer.from(derived).toString("hex")}`;
}

async function verifyPassword(password, stored) {
  const value = String(stored || "");
  let saltHex, hashHex;
  const parts = value.split("$");
  if (parts.length === 3 && parts[0] === "scrypt") {
    saltHex = parts[1];
    hashHex = parts[2];
  } else if (/^scrypt[0-9a-f]{160}$/i.test(value)) {
    // Backward compatibility with hashes created by the original formatter:
    // "scrypt" + 16-byte salt + 64-byte derived key, without separators.
    saltHex = value.slice(6, 38);
    hashHex = value.slice(38);
  } else {
    return false;
  }
  try {
    const expected = Buffer.from(hashHex, "hex");
    const actual = Buffer.from(await scrypt(password, Buffer.from(saltHex, "hex"), expected.length, {
      N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024
    }));
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch { return false; }
}

function rateLimitKey(req, suffix) {
  return `${req.socket.remoteAddress || "unknown"}:${suffix}`;
}

function checkRateLimit(req, suffix, limit, windowMs) {
  const key = rateLimitKey(req, suffix);
  const now = Date.now();
  const recent = (loginAttempts.get(key) || []).filter(t => now - t < windowMs);
  if (recent.length >= limit) return false;
  recent.push(now);
  loginAttempts.set(key, recent);
  return true;
}

async function createCustomerSession(accountId) {
  const token = crypto.randomBytes(32).toString("base64url");
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  await pool.query(
    "INSERT INTO auth_sessions(account_id, token_hash, expires_at) VALUES($1,$2,NOW()+INTERVAL '30 days')",
    [accountId, tokenHash]
  );
  return token;
}

async function authenticateCustomer(req) {
  const token = getSessionToken(req);
  if (!token || token.length > 200) return null;
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const result = await pool.query(
    `SELECT a.id AS account_id, a.customer_id, a.phone, c.full_name
     FROM auth_sessions s
     JOIN customer_accounts a ON a.id=s.account_id
     LEFT JOIN customers c ON c.id=a.customer_id
     WHERE s.token_hash=$1 AND s.revoked_at IS NULL
       AND s.expires_at > NOW() AND a.is_active=TRUE
     LIMIT 1`,
    [tokenHash]
  );
  return result.rows[0] || null;
}

async function handleCustomerAuth(req, res, pathName) {
  if (!pathName.endsWith("/auth/register") &&
      !pathName.endsWith("/auth/login") &&
      !pathName.endsWith("/auth/logout") &&
      !pathName.endsWith("/auth/change-password") &&
      !pathName.endsWith("/auth/me") &&
      !pathName.endsWith("/customer/requests")) return false;

  if (!requestOriginAllowed(req)) {
    sendJson(res, 403, { ok: false, error: "Origin not allowed." });
    return true;
  }

  if (req.method === "POST" && pathName.endsWith("/auth/register")) {
    if (!checkRateLimit(req, "register", 4, 60 * 60 * 1000)) {
      sendJson(res, 429, { ok: false, error: "تعداد تلاش‌ها زیاد است. کمی بعد دوباره امتحان کنید." });
      return true;
    }
    let client;
    try {
      const data = JSON.parse(await readBody(req) || "{}");
      const fullName = String(data.fullName || data.name || "").trim();
      const phone = normalizeMobile(data.phone);
      const password = String(data.password || "");
      if (fullName.length < 2 || fullName.length > 150 || !/^09\d{9}$/.test(phone) ||
          password.length < 10 || password.length > 128) {
        sendJson(res, 400, { ok: false, error: "نام، شماره موبایل معتبر و رمز عبور حداقل ۱۰ کاراکتری وارد کنید." });
        return true;
      }
      const passwordHash = await hashPassword(password);
      client = await pool.connect();
      await client.query("BEGIN");
      const existingAccount = await client.query(
        "SELECT id FROM customer_accounts WHERE phone=$1 LIMIT 1", [phone]
      );
      if (existingAccount.rowCount) {
        await client.query("ROLLBACK");
        sendJson(res, 409, { ok: false, error: "برای این شماره موبایل قبلاً حساب ساخته شده است." });
        return true;
      }
      const customer = await client.query(
        "INSERT INTO customers(full_name, phone, city, address) VALUES($1,$2,'','') RETURNING id",
        [fullName, phone]
      );
      const account = await client.query(
        "INSERT INTO customer_accounts(customer_id, phone, password_hash) VALUES($1,$2,$3) RETURNING id, customer_id, phone",
        [customer.rows[0].id, phone, passwordHash]
      );
      await client.query("COMMIT");
      const token = await createCustomerSession(account.rows[0].id);
      sendJson(res, 201, { ok: true, customer: { fullName, phone }, message: "حساب کاربری ساخته شد." },
        { "set-cookie": sessionCookie(token) });
      return true;
    } catch (err) {
      if (client) { try { await client.query("ROLLBACK"); } catch {} }
      console.error("Customer registration failed:", err.message);
      sendJson(res, 400, { ok: false, error: "ثبت‌نام انجام نشد. اطلاعات را بررسی کنید." });
      return true;
    } finally { if (client) client.release(); }
  }

  if (req.method === "POST" && pathName.endsWith("/auth/login")) {
    if (!checkRateLimit(req, "login", 8, 15 * 60 * 1000)) {
      sendJson(res, 429, { ok: false, error: "تلاش‌های ورود بیش از حد مجاز است. ۱۵ دقیقه بعد دوباره امتحان کنید." });
      return true;
    }
    try {
      const data = JSON.parse(await readBody(req) || "{}");
      const phone = normalizeMobile(data.phone);
      const password = String(data.password || "");
      const result = await pool.query(
        "SELECT id, customer_id, phone, password_hash FROM customer_accounts WHERE phone=$1 AND is_active=TRUE LIMIT 1",
        [phone]
      );
      if (!result.rowCount || !(await verifyPassword(password, result.rows[0].password_hash))) {
        sendJson(res, 401, { ok: false, error: "شماره موبایل یا رمز عبور اشتباه است." });
        return true;
      }
      const token = await createCustomerSession(result.rows[0].id);
      sendJson(res, 200, { ok: true, message: "ورود موفق بود." },
        { "set-cookie": sessionCookie(token) });
      return true;
    } catch (err) {
      console.error("Customer login failed:", err.message);
      sendJson(res, 400, { ok: false, error: "ورود انجام نشد." });
      return true;
    }
  }

  if (req.method === "POST" && pathName.endsWith("/auth/change-password")) {
    const customer = await authenticateCustomer(req);
    if (!customer) { sendJson(res,401,{ok:false,error:"ابتدا وارد حساب شوید."}); return true; }
    try {
      const data=JSON.parse(await readBody(req)||"{}");
      const current=String(data.currentPassword||""),next=String(data.newPassword||"");
      if(next.length<10||next.length>128){sendJson(res,400,{ok:false,error:"رمز جدید باید حداقل ۱۰ کاراکتر باشد."});return true;}
      const q=await pool.query("SELECT password_hash FROM customer_accounts WHERE id=$1",[customer.account_id]);
      if(!q.rowCount||!(await verifyPassword(current,q.rows[0].password_hash))){
        sendJson(res,401,{ok:false,error:"رمز فعلی صحیح نیست."});return true;
      }
      const passwordHash=await hashPassword(next);
      await pool.query("UPDATE customer_accounts SET password_hash=$1,updated_at=NOW() WHERE id=$2",[passwordHash,customer.account_id]);
      await pool.query("UPDATE auth_sessions SET revoked_at=NOW() WHERE account_id=$1 AND revoked_at IS NULL",[customer.account_id]);
      const token=await createCustomerSession(customer.account_id);
      sendJson(res,200,{ok:true,message:"رمز عبور تغییر کرد."},{"set-cookie":sessionCookie(token)});
      return true;
    } catch(err) {
      console.error("Password change failed:",err.message);
      sendJson(res,400,{ok:false,error:"تغییر رمز انجام نشد."});return true;
    }
  }

  if (req.method === "POST" && pathName.endsWith("/auth/logout")) {
    const token = getSessionToken(req);
    if (token) {
      const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
      await pool.query("UPDATE auth_sessions SET revoked_at=NOW() WHERE token_hash=$1 AND revoked_at IS NULL", [tokenHash]);
    }
    sendJson(res, 200, { ok: true }, { "set-cookie": sessionCookie("", 0) });
    return true;
  }

  if (req.method === "GET" && pathName.endsWith("/auth/me")) {
    const customer = await authenticateCustomer(req);
    if (!customer) sendJson(res, 401, { ok: false, error: "برای ادامه وارد حساب کاربری شوید." });
    else sendJson(res, 200, { ok: true, customer: { fullName: customer.full_name, phone: customer.phone } });
    return true;
  }

  if (req.method === "GET" && pathName.endsWith("/customer/requests")) {
    const customer = await authenticateCustomer(req);
    if (!customer) {
      sendJson(res, 401, { ok: false, error: "برای مشاهده درخواست‌ها وارد حساب کاربری شوید." });
      return true;
    }
    const result = await pool.query(
      `SELECT r.id, r.tracking_code, r.status, r.description, r.created_at,
              r.estimated_visit_start, r.estimated_visit_end, r.estimated_duration,
              r.estimated_completion, r.schedule_note,
              COALESCE(to_jsonb(s)->>'title_fa', to_jsonb(s)->>'title',
                       to_jsonb(s)->>'name', to_jsonb(s)->>'service_name') AS service_title
              ,(SELECT COALESCE(json_agg(json_build_object(
                'id',a.id,'name',a.original_name,'url','/api/v1/attachments/'||a.id
              )), '[]'::json) FROM request_attachments a WHERE a.request_id=r.id) AS attachments
       FROM service_requests r
       LEFT JOIN services s ON s.id=r.service_id
       LEFT JOIN customers c ON c.id=r.customer_id
       WHERE r.customer_id=$1
       ORDER BY r.created_at DESC LIMIT 100`,
      [customer.customer_id]
    );
    sendJson(res, 200, { ok: true, requests: result.rows });
    return true;
  }
  return false;
}


function adminCookie(token, age = 43200) {
  return `noavaran_admin_session=${token}; Path=/api/v1/admin; HttpOnly; Secure; SameSite=Lax; Max-Age=${age}`;
}
function getAdminToken(req) {
  const auth=String(req.headers.authorization||"");
  if(auth.startsWith("Bearer ")) return auth.slice(7).trim();
  const c=String(req.headers.cookie||"").split(";").map(v=>v.trim()).find(v=>v.startsWith("noavaran_admin_session="));
  return c?decodeURIComponent(c.slice("noavaran_admin_session=".length)):"";
}
async function createAdminSession(userId) {
  const token=crypto.randomBytes(32).toString("base64url");
  const hash=crypto.createHash("sha256").update(token).digest("hex");
  await pool.query("INSERT INTO admin_sessions(user_id,token_hash,expires_at) VALUES($1,$2,NOW()+INTERVAL '12 hours')",[userId,hash]);
  return token;
}
async function authenticateAdmin(req) {
  const token=getAdminToken(req); if(!token||token.length>200)return null;
  const hash=crypto.createHash("sha256").update(token).digest("hex");
  const q=await pool.query(`SELECT u.id,u.full_name,u.phone,r.name AS role FROM admin_sessions a
    JOIN users u ON u.id=a.user_id JOIN user_roles ur ON ur.user_id=u.id
    JOIN roles r ON r.id=ur.role_id
    WHERE a.token_hash=$1 AND a.revoked_at IS NULL AND a.expires_at>NOW()
    AND u.is_active=TRUE AND r.name IN ('owner','admin','receptionist','technician') LIMIT 1`,[hash]);
  return q.rows[0]||null;
}
async function handleAdminRoutes(req,res,pathName) {
  if(!pathName.includes("/admin/"))return false;
  if(!requestOriginAllowed(req)){sendJson(res,403,{ok:false,error:"Origin not allowed."});return true;}

  if(req.method==="GET"&&pathName.endsWith("/admin/setup-status")){
    const q=await pool.query("SELECT COUNT(*)::int AS n FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE r.name IN ('owner','admin')");
    sendJson(res,200,{ok:true,setupRequired:q.rows[0].n===0,secureSetupAvailable:ADMIN_SETUP_KEY.length>=32});return true;
  }

  if(req.method==="POST"&&pathName.endsWith("/admin/bootstrap")){
    let client;
    try{
      const d=JSON.parse(await readBody(req)||"{}");
      const token=String(d.setupToken||""),name=String(d.fullName||"").trim(),phone=normalizeMobile(d.phone),password=String(d.password||"");
      if(token.length<20||name.length<2||!/^09\d{9}$/.test(phone)||password.length<12||password.length>128){
        sendJson(res,400,{ok:false,error:"کد راه‌اندازی، نام، موبایل معتبر و رمز حداقل ۱۲ کاراکتری لازم است."});return true;
      }
      client=await pool.connect();await client.query("BEGIN");
      const owners=await client.query("SELECT COUNT(*)::int AS n FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE r.name IN ('owner','admin')");
      if(owners.rows[0].n){await client.query("ROLLBACK");sendJson(res,409,{ok:false,error:"حساب مدیر قبلاً ساخته شده است."});return true;}
      const envKeyValid=ADMIN_SETUP_KEY.length>=32 && token.length===ADMIN_SETUP_KEY.length &&
        crypto.timingSafeEqual(Buffer.from(token),Buffer.from(ADMIN_SETUP_KEY));
      let setupId=null;
      if(!envKeyValid){
        const hash=crypto.createHash("sha256").update(token).digest("hex");
        const setup=await client.query("SELECT id FROM admin_setup_tokens WHERE token_hash=$1 AND used_at IS NULL AND expires_at>NOW() FOR UPDATE",[hash]);
        if(!setup.rowCount){await client.query("ROLLBACK");sendJson(res,401,{ok:false,error:"کد راه‌اندازی نامعتبر یا منقضی شده است."});return true;}
        setupId=setup.rows[0].id;
      }
      const pw=await hashPassword(password);
      const u=await client.query("INSERT INTO users(full_name,phone,password_hash) VALUES($1,$2,$3) RETURNING id",[name,phone,pw]);
      const role=await client.query("SELECT id FROM roles WHERE name='owner' LIMIT 1");
      await client.query("INSERT INTO user_roles(user_id,role_id) VALUES($1,$2)",[u.rows[0].id,role.rows[0].id]);
      if(setupId) await client.query("UPDATE admin_setup_tokens SET used_at=NOW() WHERE id=$1",[setupId]);
      await client.query("COMMIT");
      const session=await createAdminSession(u.rows[0].id);
      sendJson(res,201,{ok:true,message:"حساب مدیریت ساخته شد."},{"set-cookie":adminCookie(session)});return true;
    }catch(e){if(client){try{await client.query("ROLLBACK")}catch{}}console.error("Admin bootstrap:",e.message);sendJson(res,400,{ok:false,error:"راه‌اندازی مدیریت انجام نشد."});return true;}
    finally{if(client)client.release();}
  }

  if(req.method==="POST"&&pathName.endsWith("/admin/recover")){
    if(!checkRateLimit(req,"admin-recovery",4,15*60*1000)){sendJson(res,429,{ok:false,error:"تلاش‌های بازیابی بیش از حد مجاز است."});return true;}
    try{
      const d=JSON.parse(await readBody(req)||"{}"),token=String(d.recoveryKey||""),phone=normalizeMobile(d.phone),password=String(d.newPassword||"");
      if(ADMIN_SETUP_KEY.length<32||token.length!==ADMIN_SETUP_KEY.length||!crypto.timingSafeEqual(Buffer.from(token),Buffer.from(ADMIN_SETUP_KEY))){
        sendJson(res,401,{ok:false,error:"کلید بازیابی معتبر نیست."});return true;
      }
      if(!/^09\d{9}$/.test(phone)||password.length<12||password.length>128){sendJson(res,400,{ok:false,error:"موبایل معتبر و رمز حداقل ۱۲ کاراکتری لازم است."});return true;}
      const q=await pool.query("SELECT u.id FROM users u JOIN user_roles ur ON ur.user_id=u.id JOIN roles r ON r.id=ur.role_id WHERE u.phone=$1 AND r.name IN ('owner','admin') LIMIT 1",[phone]);
      if(!q.rowCount){sendJson(res,404,{ok:false,error:"حساب مدیر با این شماره پیدا نشد."});return true;}
      const pw=await hashPassword(password);
      await pool.query("UPDATE users SET password_hash=$1,updated_at=NOW() WHERE id=$2",[pw,q.rows[0].id]);
      await pool.query("UPDATE admin_sessions SET revoked_at=NOW() WHERE user_id=$1 AND revoked_at IS NULL",[q.rows[0].id]);
      sendJson(res,200,{ok:true,message:"رمز مدیر بازیابی شد؛ اکنون وارد شوید."});return true;
    }catch(e){console.error("Admin recovery:",e.message);sendJson(res,400,{ok:false,error:"بازیابی انجام نشد."});return true;}
  }

  if(req.method==="POST"&&pathName.endsWith("/admin/login")){
    if(!checkRateLimit(req,"admin-login",6,15*60*1000)){sendJson(res,429,{ok:false,error:"تلاش‌های ورود مدیریت بیش از حد مجاز است."});return true;}
    try{
      const d=JSON.parse(await readBody(req)||"{}"),phone=normalizeMobile(d.phone);
      const q=await pool.query(`SELECT u.id,u.password_hash FROM users u JOIN user_roles ur ON ur.user_id=u.id
        JOIN roles r ON r.id=ur.role_id WHERE u.phone=$1 AND u.is_active=TRUE
        AND r.name IN ('owner','admin','receptionist','technician') LIMIT 1`,[phone]);
      if(!q.rowCount||!(await verifyPassword(String(d.password||""),q.rows[0].password_hash))){
        sendJson(res,401,{ok:false,error:"شماره موبایل یا رمز مدیریت اشتباه است."});return true;
      }
      const session=await createAdminSession(q.rows[0].id);
      sendJson(res,200,{ok:true},{"set-cookie":adminCookie(session)});return true;
    }catch(e){console.error("Admin login:",e.message);sendJson(res,400,{ok:false,error:"ورود مدیریت انجام نشد."});return true;}
  }

  if(req.method==="POST"&&pathName.endsWith("/admin/logout")){
    const token=getAdminToken(req);if(token){const hash=crypto.createHash("sha256").update(token).digest("hex");await pool.query("UPDATE admin_sessions SET revoked_at=NOW() WHERE token_hash=$1 AND revoked_at IS NULL",[hash]);}
    sendJson(res,200,{ok:true},{"set-cookie":adminCookie("",0)});return true;
  }

  const admin=await authenticateAdmin(req);
  if(!admin){sendJson(res,401,{ok:false,error:"دسترسی مدیریت لازم است."});return true;}
  if(req.method==="GET"&&pathName.endsWith("/admin/me")){
    sendJson(res,200,{ok:true,admin:{id:admin.id,fullName:admin.full_name,phone:admin.phone,role:admin.role}});return true;
  }
  if(req.method==="GET"&&pathName.endsWith("/admin/requests")){
    const q=await pool.query(`SELECT r.id,r.tracking_code,r.status,r.description,r.created_at,
      r.assigned_to_user_id,r.schedule_approved_at,r.schedule_approved_by,au.full_name AS assigned_to_name,
      r.estimated_visit_start,r.estimated_visit_end,r.estimated_duration,r.estimated_completion,r.schedule_note,
      c.full_name,c.phone,c.city,c.address,
      COALESCE(to_jsonb(s)->>'title_fa',to_jsonb(s)->>'title',to_jsonb(s)->>'name',to_jsonb(s)->>'service_name') AS service_title,
      COALESCE((SELECT json_agg(json_build_object('id',a.id,'name',a.original_name,'url','/api/v1/admin/attachments/'||a.id))
        FROM request_attachments a WHERE a.request_id=r.id),'[]'::json) AS attachments
      FROM service_requests r LEFT JOIN customers c ON c.id=r.customer_id
      LEFT JOIN services s ON s.id=r.service_id
      LEFT JOIN users au ON au.id=r.assigned_to_user_id
      WHERE ($1='owner' OR $1='admin' OR ($1='receptionist') OR r.assigned_to_user_id=$2)
      ORDER BY r.created_at DESC LIMIT 500`,[admin.role,admin.id]);
    sendJson(res,200,{ok:true,requests:q.rows});return true;
  }
  const isOwner=admin.role==='owner';
  const canSchedule=['owner','admin','receptionist'].includes(admin.role);
  const canAssign=['owner','admin','receptionist'].includes(admin.role);
  async function audit(action,entityType,entityId,details={}) {
    await pool.query("INSERT INTO audit_logs(actor_user_id,action,entity_type,entity_id,details) VALUES($1,$2,$3,$4,$5::jsonb)",[admin.id,action,entityType,entityId||null,JSON.stringify(details)]);
  }
  if(req.method==='GET'&&pathName.endsWith('/admin/staff')){
    if(!isOwner){sendJson(res,403,{ok:false,error:'فقط مدیر اصلی به مدیریت کاربران دسترسی دارد.'});return true;}
    const q=await pool.query(`SELECT u.id,u.full_name,u.phone,u.is_active,u.created_at,r.name AS role
      FROM users u JOIN user_roles ur ON ur.user_id=u.id JOIN roles r ON r.id=ur.role_id
      WHERE r.name IN ('receptionist','technician') ORDER BY u.created_at DESC`);
    sendJson(res,200,{ok:true,staff:q.rows});return true;
  }
  if(req.method==='POST'&&pathName.endsWith('/admin/staff')){
    if(!isOwner){sendJson(res,403,{ok:false,error:'فقط مدیر اصلی می‌تواند کاربر جدید بسازد.'});return true;}
    let client;
    try{
      const d=JSON.parse(await readBody(req)||'{}'),name=String(d.fullName||'').trim(),phone=normalizeMobile(d.phone),password=String(d.password||''),role=String(d.role||'');
      if(name.length<2||name.length>150||!/^09\\d{9}$/.test(phone)||password.length<12||password.length>128||!['receptionist','technician'].includes(role)){
        sendJson(res,400,{ok:false,error:'نام، موبایل معتبر، رمز حداقل ۱۲ کاراکتری و نقش معتبر لازم است.'});return true;
      }
      client=await pool.connect();await client.query('BEGIN');
      const exists=await client.query('SELECT id FROM users WHERE phone=$1 FOR UPDATE',[phone]);
      if(exists.rowCount){await client.query('ROLLBACK');sendJson(res,409,{ok:false,error:'این شماره قبلاً ثبت شده است.'});return true;}
      const u=await client.query('INSERT INTO users(full_name,phone,password_hash) VALUES($1,$2,$3) RETURNING id',[name,phone,await hashPassword(password)]);
      const rr=await client.query('SELECT id FROM roles WHERE name=$1',[role]);
      await client.query('INSERT INTO user_roles(user_id,role_id) VALUES($1,$2)',[u.rows[0].id,rr.rows[0].id]);
      await client.query('INSERT INTO audit_logs(actor_user_id,action,entity_type,entity_id,details) VALUES($1,$2,$3,$4,$5::jsonb)',[admin.id,'staff_created','user',u.rows[0].id,JSON.stringify({name,phone,role})]);
      await client.query('COMMIT');sendJson(res,201,{ok:true,staffId:u.rows[0].id});return true;
    }catch(e){if(client){try{await client.query('ROLLBACK')}catch{}}console.error('Staff create:',e.message);sendJson(res,400,{ok:false,error:'ساخت کاربر انجام نشد.'});return true;}finally{if(client)client.release();}
  }
  const staffDeleteMatch=pathName.match(new RegExp('/admin/staff/([0-9]+)$'));
  if(req.method==='DELETE'&&staffDeleteMatch){
    if(!isOwner){sendJson(res,403,{ok:false,error:'فقط مدیر اصلی می‌تواند کاربر را حذف کند.'});return true;}
    const id=Number(staffDeleteMatch[1]);
    const q=await pool.query(`UPDATE users u SET is_active=FALSE,updated_at=NOW() WHERE u.id=$1 AND EXISTS(SELECT 1 FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE ur.user_id=u.id AND r.name IN ('receptionist','technician')) RETURNING id,full_name`,[id]);
    if(q.rowCount){await pool.query('UPDATE admin_sessions SET revoked_at=NOW() WHERE user_id=$1 AND revoked_at IS NULL',[id]);await audit('staff_deactivated','user',id,{name:q.rows[0].full_name});}
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount)});return true;
  }
  if(req.method==='GET'&&pathName.endsWith('/admin/technicians')){
    if(!canAssign){sendJson(res,403,{ok:false,error:'دسترسی ندارید.'});return true;}
    const q=await pool.query(`SELECT u.id,u.full_name FROM users u JOIN user_roles ur ON ur.user_id=u.id JOIN roles r ON r.id=ur.role_id WHERE r.name='technician' AND u.is_active=TRUE ORDER BY u.full_name`);
    sendJson(res,200,{ok:true,technicians:q.rows});return true;
  }
  const approveScheduleMatch=pathName.match(new RegExp('/admin/requests/([0-9]+)/approve-schedule$'));
  if(req.method==='PUT'&&approveScheduleMatch){
    if(!canSchedule){sendJson(res,403,{ok:false,error:'اجازه تأیید زمان را ندارید.'});return true;}
    const q=await pool.query(`UPDATE service_requests SET schedule_approved_at=NOW(),schedule_approved_by=$2,status=CASE WHEN status='pending' THEN 'approved' ELSE status END,updated_at=NOW() WHERE id=$1 AND estimated_visit_start IS NOT NULL AND estimated_visit_end IS NOT NULL RETURNING tracking_code`,[approveScheduleMatch[1],admin.id]);
    if(!q.rowCount){sendJson(res,409,{ok:false,error:'ابتدا تاریخ و ساعت معتبر ثبت شود.'});return true;}
    await audit('schedule_approved','service_request',Number(approveScheduleMatch[1]),{trackingCode:q.rows[0].tracking_code});
    sendJson(res,200,{ok:true});return true;
  }
  const assignMatch=pathName.match(new RegExp('/admin/requests/([0-9]+)/assign$'));
  if(req.method==='PUT'&&assignMatch){
    if(!canAssign){sendJson(res,403,{ok:false,error:'اجازه ارجاع درخواست را ندارید.'});return true;}
    const d=JSON.parse(await readBody(req)||'{}'),staffId=Number(d.staffId);
    const staff=await pool.query(`SELECT u.id,u.full_name FROM users u JOIN user_roles ur ON ur.user_id=u.id JOIN roles r ON r.id=ur.role_id WHERE u.id=$1 AND u.is_active=TRUE AND r.name='technician' LIMIT 1`,[staffId]);
    if(!staff.rowCount){sendJson(res,400,{ok:false,error:'سرویس‌کار فعال انتخاب نشده است.'});return true;}
    const q=await pool.query("UPDATE service_requests SET assigned_to_user_id=$2,updated_at=NOW() WHERE id=$1 AND schedule_approved_at IS NOT NULL RETURNING tracking_code",[assignMatch[1],staffId]);
    if(!q.rowCount){sendJson(res,409,{ok:false,error:'ابتدا زمان درخواست باید تأیید شود یا درخواست پیدا نشد.'});return true;}
    await audit('request_assigned','service_request',Number(assignMatch[1]),{staffId,staffName:staff.rows[0].full_name,trackingCode:q.rows[0].tracking_code});
    sendJson(res,200,{ok:true});return true;
  }
  const historyMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/history$"));
  if(req.method==="GET"&&historyMatch){
    if(admin.role==='technician'){
      const owned=await pool.query('SELECT 1 FROM service_requests WHERE id=$1 AND assigned_to_user_id=$2',[historyMatch[1],admin.id]);
      if(!owned.rowCount){sendJson(res,403,{ok:false,error:'به سوابق این درخواست دسترسی ندارید.'});return true;}
    }
    const q=await pool.query(`SELECT h.old_status,h.new_status,h.note,h.created_at,u.full_name AS changed_by
      FROM request_status_history h LEFT JOIN users u ON u.id=h.changed_by
      WHERE h.request_id=$1 ORDER BY h.created_at DESC LIMIT 100`,[historyMatch[1]]);
    sendJson(res,200,{ok:true,history:q.rows});return true;
  }
  const adminAttachmentMatch=pathName.match(new RegExp("(?:/api)?/v1/admin/attachments/([0-9a-f-]{36})$","i"));
  if(req.method==="GET"&&adminAttachmentMatch){
    const q=await pool.query("SELECT original_name,mime_type,size_bytes,storage_name FROM request_attachments WHERE id=$1",[adminAttachmentMatch[1]]);
    if(!q.rowCount){sendJson(res,404,{ok:false,error:"فایل پیدا نشد."});return true;}
    const file=q.rows[0],filePath=path.join(uploadDir,file.storage_name);
    if(!fs.existsSync(filePath)){sendJson(res,404,{ok:false,error:"فایل در دسترس نیست."});return true;}
    res.writeHead(200,{"content-type":file.mime_type,"content-length":file.size_bytes,
      "content-disposition":`attachment; filename*=UTF-8''${encodeURIComponent(file.original_name)}`,
      "cache-control":"private, no-store","x-content-type-options":"nosniff"});
    fs.createReadStream(filePath).pipe(res);return true;
  }
  const statusMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/status$"));
  if(req.method==="PUT"&&statusMatch){
    const d=JSON.parse(await readBody(req)||"{}"),allowed=["pending","approved","in_progress","completed","cancelled"];
    if(admin.role==='receptionist'&&!['pending','approved','cancelled'].includes(d.status)){sendJson(res,403,{ok:false,error:'منشی فقط می‌تواند درخواست را تأیید یا لغو کند.'});return true;}
    if(admin.role==='technician'&&!['in_progress','completed'].includes(d.status)){sendJson(res,403,{ok:false,error:'سرویس‌کار فقط می‌تواند وضعیت کار ارجاع‌شده را تغییر دهد.'});return true;}
    if(!allowed.includes(d.status)){sendJson(res,400,{ok:false,error:"وضعیت معتبر نیست."});return true;}
    const client=await pool.connect();
    try{
      await client.query("BEGIN");
      const old=await client.query("SELECT status,assigned_to_user_id,tracking_code FROM service_requests WHERE id=$1 FOR UPDATE",[statusMatch[1]]);
      if(admin.role==='technician'&&String(old.rows[0]?.assigned_to_user_id)!==String(admin.id)){await client.query('ROLLBACK');sendJson(res,403,{ok:false,error:'این درخواست به شما ارجاع نشده است.'});return true;}
      if(!old.rowCount){await client.query("ROLLBACK");sendJson(res,404,{ok:false,error:"درخواست پیدا نشد."});return true;}
      await client.query("UPDATE service_requests SET status=$2,updated_at=NOW() WHERE id=$1",[statusMatch[1],d.status]);
      await client.query("INSERT INTO request_status_history(request_id,old_status,new_status,changed_by,note) VALUES($1,$2,$3,$4,$5)",
        [statusMatch[1],old.rows[0].status,d.status,admin.id,String(d.note||"تغییر از پنل مدیریت").slice(0,1000)]);
      await client.query("COMMIT");await audit('request_status_changed','service_request',Number(statusMatch[1]),{oldStatus:old.rows[0].status,newStatus:d.status,note:String(d.note||'').slice(0,1000),trackingCode:old.rows[0].tracking_code});sendJson(res,200,{ok:true});return true;
    }catch(e){await client.query("ROLLBACK");console.error("Status update:",e.message);sendJson(res,500,{ok:false,error:"تغییر وضعیت انجام نشد."});return true;}
    finally{client.release();}
  }
  const scheduleMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/schedule$"));
  if(req.method==="PUT"&&scheduleMatch){
    if(!canSchedule){sendJson(res,403,{ok:false,error:'سرویس‌کار اجازه تغییر زمان‌بندی را ندارد.'});return true;}
    const d=JSON.parse(await readBody(req)||"{}"),start=d.visitStart?new Date(d.visitStart):null,end=d.visitEnd?new Date(d.visitEnd):null,done=d.completion?new Date(d.completion):null;
    if((start&&!Number.isFinite(start.getTime()))||(end&&!Number.isFinite(end.getTime()))||(done&&!Number.isFinite(done.getTime()))||
      (start&&end&&end<=start)||(done&&start&&done<start)||String(d.duration||"").length>80||String(d.note||"").length>1000){
      sendJson(res,400,{ok:false,error:"زمان‌بندی معتبر نیست."});return true;
    }
    const q=await pool.query(`UPDATE service_requests SET estimated_visit_start=$2,estimated_visit_end=$3,
      estimated_duration=$4,estimated_completion=$5,schedule_note=$6,updated_at=NOW()
      WHERE id=$1 RETURNING tracking_code`,[scheduleMatch[1],start,end,String(d.duration||""),done,String(d.note||"")]);
    if(q.rowCount)await audit('request_schedule_updated','service_request',Number(scheduleMatch[1]),{trackingCode:q.rows[0].tracking_code});
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount),trackingCode:q.rows[0]?.tracking_code});return true;
  }
  if(admin.role!=='owner'&&admin.role!=='admin'&&(pathName.includes('/admin/services')||pathName.includes('/admin/prices'))){sendJson(res,403,{ok:false,error:'به مدیریت خدمات و قیمت‌ها دسترسی ندارید.'});return true;}
  const serviceUpdateMatch=pathName.match(new RegExp("/admin/services/([0-9]+)$"));
  if(req.method==="PUT"&&serviceUpdateMatch){
    const d=JSON.parse(await readBody(req)||"{}");
    const fa=String(d.titleFa||"").trim(),en=String(d.titleEn||"").trim(),desc=String(d.descriptionFa||"").trim();
    if(fa.length<2||fa.length>200||en.length>200||desc.length>2000){sendJson(res,400,{ok:false,error:"اطلاعات خدمت معتبر نیست."});return true;}
    const meta=await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='services'");
    const cols=new Set(meta.rows.map(x=>x.column_name));
    const candidates=[["title_fa",fa],["title",fa],["name",fa],["service_name",fa],["service_title",fa],["label",fa],["title_en",en],["name_en",en],["service_name_en",en],["description_fa",desc],["description",desc],["details",desc],["is_active",d.isActive!==false]];
    const chosen=[];for(const [col,val] of candidates){if(cols.has(col)&&!chosen.some(x=>x[0]===col))chosen.push([col,val]);}
    if(!chosen.length){sendJson(res,400,{ok:false,error:"فیلدی برای ویرایش خدمت پیدا نشد."});return true;}
    const sets=chosen.map((x,i)=>String.fromCharCode(34)+x[0]+String.fromCharCode(34)+"=$"+(i+1)).join(",");
    const vals=chosen.map(x=>x[1]);vals.push(serviceUpdateMatch[1]);
    const q=await pool.query("UPDATE services SET "+sets+" WHERE id=$"+vals.length+" RETURNING id",vals);
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount)});return true;
  }
  if(req.method==="POST"&&pathName.endsWith("/admin/services")){
    const d=JSON.parse(await readBody(req)||"{}");
    const fa=String(d.titleFa||"").trim(),en=String(d.titleEn||"").trim(),desc=String(d.descriptionFa||"").trim();
    if(fa.length<2||fa.length>200||en.length>200||desc.length>2000){
      sendJson(res,400,{ok:false,error:"عنوان فارسی خدمت الزامی است."});return true;
    }
    const meta=await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='services'");
    const cols=new Set(meta.rows.map(x=>x.column_name));
    const candidates=[["title_fa",fa],["title",fa],["name",fa],["service_name",fa],["service_title",fa],["label",fa],
      ["title_en",en],["name_en",en],["service_name_en",en],["description_fa",desc],["description",desc],["details",desc],["is_active",true]];
    const chosen=[],values=[];
    for(const [col,val] of candidates){if(cols.has(col)&&!chosen.some(x=>x[0]===col)){chosen.push([col,val]);values.push(val);}}
    if(!chosen.some(x=>["title_fa","title","name","service_name","service_title","label"].includes(x[0]))){
      sendJson(res,500,{ok:false,error:"ساختار جدول خدمات نیاز به بررسی مدیر فنی دارد."});return true;
    }
    const names=chosen.map(x=>'"'+x[0]+'"').join(",");
    const params=values.map((_,i)=>"$"+(i+1)).join(",");
    const q=await pool.query("INSERT INTO services("+names+") VALUES("+params+") RETURNING id",values);
    sendJson(res,201,{ok:true,serviceId:q.rows[0].id});return true;
  }
  if(req.method==="GET"&&pathName.endsWith("/admin/services")){
    const q=await pool.query("SELECT to_jsonb(s) AS service FROM services s ORDER BY id");
    sendJson(res,200,{ok:true,services:q.rows.map(x=>x.service)});return true;
  }
  const priceUpdateMatch=pathName.match(new RegExp("/admin/prices/([0-9]+)$"));
  if(req.method==="PUT"&&priceUpdateMatch){
    const d=JSON.parse(await readBody(req)||"{}");
    const title=String(d.itemTitle||"").trim();
    const min=d.minPrice===""||d.minPrice==null?null:Number(d.minPrice);
    const max=d.maxPrice===""||d.maxPrice==null?null:Number(d.maxPrice);
    if(!title||title.length>200||(min!==null&&(!Number.isFinite(min)||min<0))||
      (max!==null&&(!Number.isFinite(max)||max<0))||(min!==null&&max!==null&&min>max)){
      sendJson(res,400,{ok:false,error:"اطلاعات قیمت معتبر نیست."});return true;
    }
    const q=await pool.query(
      "UPDATE service_prices SET item_title=$2,min_price=$3,max_price=$4,currency=$5,note=$6,updated_at=NOW() WHERE id=$1 RETURNING id",
      [priceUpdateMatch[1],title,min,max,String(d.currency||"IRR").slice(0,10),String(d.note||"").slice(0,1000)]
    );
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount),priceId:q.rows[0]?.id});return true;
  }
  if(req.method==="GET"&&pathName.endsWith("/admin/prices")){
    const q=await pool.query("SELECT * FROM service_prices ORDER BY updated_at DESC");
    sendJson(res,200,{ok:true,prices:q.rows});return true;
  }
  if(req.method==="POST"&&pathName.endsWith("/admin/prices")){
    const d=JSON.parse(await readBody(req)||"{}"),title=String(d.itemTitle||"").trim();
    const min=d.minPrice===""||d.minPrice==null?null:Number(d.minPrice),max=d.maxPrice===""||d.maxPrice==null?null:Number(d.maxPrice);
    if(!Number.isInteger(Number(d.serviceId))||!title||title.length>200||(min!==null&&(!Number.isFinite(min)||min<0))||
      (max!==null&&(!Number.isFinite(max)||max<0))||(min!==null&&max!==null&&min>max)){
      sendJson(res,400,{ok:false,error:"اطلاعات قیمت معتبر نیست."});return true;
    }
    const q=await pool.query("INSERT INTO service_prices(service_id,item_title,min_price,max_price,currency,note) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",
      [Number(d.serviceId),title,min,max,String(d.currency||"IRR").slice(0,10),String(d.note||"").slice(0,1000)]);
    sendJson(res,201,{ok:true,price:q.rows[0]});return true;
  }
  sendJson(res,404,{ok:false,error:"مسیر مدیریت پیدا نشد."});return true;
}

async function handleTelegramUpdate(update) {
  const message = update && update.message;
  if (!message || !message.chat) return;
  const chatId = String(message.chat.id);
  const command = String(message.text || "").trim();
  let role = chatId === String(OWNER_CHAT_ID || "") ? "owner" : null;
  if (!role) {
    const access = await pool.query(
      "SELECT role FROM telegram_users WHERE chat_id=$1 AND is_active=TRUE LIMIT 1",
      [chatId]
    );
    role = access.rows[0]?.role || null;
  }
  if (!role) {
    await telegram("sendMessage", { chat_id: chatId, text: "این ربات خصوصی نوآوران سرویس است و شما هنوز دسترسی ندارید." });
    return;
  }
  if (command === "/start" || command === "/help") {
    await telegram("sendMessage", {
      chat_id: chatId,
      text: "ربات نوآوران سرویس متصل است.\n/status - وضعیت اتصال\n/id - شناسه تلگرام\n/schedule - ثبت زمان مراجعه\n/users - فهرست کاربران (مالک)\n/adduser - افزودن کاربر (مالک)\n/removeuser - حذف دسترسی (مالک)\n/role - تغییر نقش (مالک)\n/adminsetup - ساخت کد پنل مدیریت (مالک)"
    });
  } else if (command === "/status") {
    const result = await pool.query("SELECT COUNT(*)::int AS total FROM service_requests");
    await telegram("sendMessage", {
      chat_id: chatId,
      text: `اتصال برقرار است.\nتعداد درخواست‌های ثبت‌شده: ${result.rows[0].total}`
    });
  } else if (command === "/adminsetup" && role === "owner") {
    const setupToken = crypto.randomBytes(24).toString("base64url");
    const setupHash = crypto.createHash("sha256").update(setupToken).digest("hex");
    await pool.query("INSERT INTO admin_setup_tokens(token_hash,expires_at) VALUES($1,NOW()+INTERVAL '15 minutes')",[setupHash]);
    await telegram("sendMessage",{chat_id:chatId,text:`کد یک‌بارمصرف راه‌اندازی پنل مدیریت (اعتبار ۱۵ دقیقه):\n${setupToken}\n\nاین کد را محرمانه نگه دارید.`});
  } else if (command === "/users" && role === "owner") {
    const result = await pool.query("SELECT chat_id,display_name,role,is_active FROM telegram_users ORDER BY created_at DESC LIMIT 100");
    const rows = result.rows.map(u => `${u.chat_id} — ${u.display_name || "بدون نام"} — ${u.role} — ${u.is_active ? "فعال" : "غیرفعال"}`);
    await telegram("sendMessage", { chat_id: chatId, text: rows.length ? "کاربران ربات:\n" + rows.join("\n") : "هنوز کاربری اضافه نشده است." });
  } else if (command.startsWith("/adduser ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length >= 3 && /^-?\d+$/.test(parts[1]) && ["admin","technician","viewer"].includes(parts[2]) ? [command,parts[1],parts[2],parts.slice(3).join(" ")] : null;
    if (!m) await telegram("sendMessage", { chat_id: chatId, text: "فرمت: /adduser شناسه admin|technician|viewer نام" });
    else {
      await pool.query(`INSERT INTO telegram_users(chat_id,display_name,role,is_active)
        VALUES($1,$2,$3,TRUE) ON CONFLICT(chat_id) DO UPDATE
        SET display_name=EXCLUDED.display_name,role=EXCLUDED.role,is_active=TRUE`,
        [m[1],m[3].slice(0,150)||null,m[2]]);
      await telegram("sendMessage", { chat_id: chatId, text: `دسترسی ${m[1]} با نقش ${m[2]} فعال شد.` });
    }
  } else if (command.startsWith("/removeuser ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length === 2 && /^-?\d+$/.test(parts[1]) ? [command,parts[1]] : null;
    if (!m || m[1] === chatId || m[1] === String(OWNER_CHAT_ID)) {
      await telegram("sendMessage", { chat_id: chatId, text: "شناسه کاربر معتبر نیست یا حذف مالک مجاز نیست." });
    } else {
      const result = await pool.query("UPDATE telegram_users SET is_active=FALSE WHERE chat_id=$1 RETURNING chat_id",[m[1]]);
      await telegram("sendMessage", { chat_id: chatId, text: result.rowCount ? `دسترسی ${m[1]} غیرفعال شد.` : "کاربر پیدا نشد." });
    }
  } else if (command.startsWith("/role ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length === 3 && /^-?\d+$/.test(parts[1]) && ["admin","technician","viewer"].includes(parts[2]) ? [command,parts[1],parts[2]] : null;
    if (!m || m[1] === String(OWNER_CHAT_ID)) {
      await telegram("sendMessage", { chat_id: chatId, text: "فرمت: /role شناسه admin|technician|viewer" });
    } else {
      const result = await pool.query("UPDATE telegram_users SET role=$2 WHERE chat_id=$1 AND is_active=TRUE RETURNING chat_id",[m[1],m[2]]);
      await telegram("sendMessage", { chat_id: chatId, text: result.rowCount ? `نقش ${m[1]} به ${m[2]} تغییر کرد.` : "کاربر فعال پیدا نشد." });
    }
  } else if (command === "/id") {
    await telegram("sendMessage", { chat_id: chatId, text: `شناسه تلگرام شما: ${chatId}` });
  } else if (command.startsWith("/schedule ") && ["owner","admin","technician"].includes(role)) {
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
        ? `زمان‌بندی درخواست ${updated.rows[0].tracking_code} ثبت شد.\nمراجعه: ${visitStart} تا ${visitEnd}\nمدت تخمینی: ${duration}\nاتمام تقریبی: ${completion}\nتوضیح: ${note}`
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
  if (!requestOriginAllowed(req)) return sendJson(res,403,{ok:false,error:"Origin not allowed."});
  if (!checkRateLimit(req,"public-request",10,60*60*1000)) return sendJson(res,429,{ok:false,error:"تعداد درخواست‌ها زیاد است. یک ساعت بعد دوباره تلاش کنید."});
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
    const signedInCustomer = await authenticateCustomer(req);
    let customerId;
    if (signedInCustomer) {
      const updatedCustomer = await client.query(
        "UPDATE customers SET full_name=$1, city=$2 WHERE id=$3 RETURNING id",
        [name, city || "", signedInCustomer.customer_id]
      );
      if (!updatedCustomer.rowCount) throw new Error("حساب مشتری پیدا نشد.");
      customerId = updatedCustomer.rows[0].id;
    } else {
      const customerResult = await client.query(
        `INSERT INTO customers(full_name, phone, city, address)
         VALUES($1, $2, $3, '')
         RETURNING id`,
        [name, phone, city || ""]
      );
      customerId = customerResult.rows[0].id;
    }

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
        `SELECT
          to_regclass('public.services') IS NOT NULL AS services,
          to_regclass('public.service_requests') IS NOT NULL AS service_requests,
          to_regclass('public.request_attachments') IS NOT NULL AS request_attachments,
          to_regclass('public.customer_accounts') IS NOT NULL AS customer_accounts,
          to_regclass('public.admin_setup_tokens') IS NOT NULL AS admin_setup_tokens,
          to_regclass('public.auth_sessions') IS NOT NULL AS auth_sessions,
          to_regclass('public.admin_sessions') IS NOT NULL AS admin_sessions`
      );
      const checks = schema.rows[0] || {};
      schemaReady = Object.values(checks).every(Boolean);
      return sendJson(res,200,{
        ok:true,service:"Noavaran Service API",database,schemaReady,
        schemaChecks:checks,
        initialization:databaseInitialized?"complete":(databaseInitError?"failed":"running"),
        initializationError:databaseInitError,
        telegramConfigured:Boolean(BOT_TOKEN && OWNER_CHAT_ID)
      });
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

  if (req.method==="GET" && pathName.endsWith("/v1/services")) {
    try {
      const result=await pool.query("SELECT to_jsonb(s) AS service FROM services s WHERE COALESCE((to_jsonb(s)->>'is_active')::boolean,TRUE)=TRUE ORDER BY id");
      return sendJson(res,200,{ok:true,services:result.rows.map(row=>row.service)});
    } catch(err) {
      console.error("Public services failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت خدمات انجام نشد."});
    }
  }
  if (req.method==="GET" && pathName.endsWith("/v1/prices")) {
    try {
      const result=await pool.query(`SELECT p.id,p.service_id,p.item_title,p.min_price,p.max_price,p.currency,p.note,
        COALESCE(to_jsonb(s)->>'title_fa',to_jsonb(s)->>'title',to_jsonb(s)->>'name',to_jsonb(s)->>'service_name') AS service_title
        FROM service_prices p LEFT JOIN services s ON s.id=p.service_id
        WHERE COALESCE(p.is_active,TRUE)=TRUE ORDER BY p.updated_at DESC`);
      return sendJson(res,200,{ok:true,prices:result.rows});
    } catch(err) {
      console.error("Public prices failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت قیمت‌ها انجام نشد."});
    }
  }

  try {
    if (await handleAdminRoutes(req, res, pathName)) return;
    if (await handleCustomerAuth(req, res, pathName)) return;
  } catch (err) {
    console.error("Customer API failed:", err.message);
    return sendJson(res, 500, { ok: false, error: "خطای داخلی سرور." });
  }

  // cPanel Passenger may strip the /api mount prefix, so match both forms.
  const attachmentMatch = pathName.match(new RegExp("(?:/api)?/v1/attachments/([0-9a-f-]{36})$","i"));
  if (req.method === "GET" && attachmentMatch) {
    try {
      const customer = await authenticateCustomer(req);
      if (!customer) return sendJson(res,401,{ok:false,error:"برای دریافت فایل وارد حساب کاربری شوید."});
      const result = await pool.query(
        `SELECT a.original_name,a.mime_type,a.size_bytes,a.storage_name
         FROM request_attachments a
         JOIN service_requests r ON r.id=a.request_id
         WHERE a.id=$1 AND r.customer_id=$2 LIMIT 1`,
        [attachmentMatch[1],customer.customer_id]
      );
      if (!result.rowCount) return sendJson(res,404,{ok:false,error:"فایل پیدا نشد."});
      const file=result.rows[0],filePath=path.join(uploadDir,file.storage_name);
      if (!fs.existsSync(filePath)) return sendJson(res,404,{ok:false,error:"فایل در دسترس نیست."});
      res.writeHead(200,{
        "content-type":file.mime_type,
        "content-length":file.size_bytes,
        "content-disposition":`attachment; filename*=UTF-8''${encodeURIComponent(file.original_name)}`,
        "cache-control":"private, no-store",
        "x-content-type-options":"nosniff",
        "access-control-allow-origin":PUBLIC_BASE_URL,
        "vary":"Origin"
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    } catch(err) {
      console.error("Attachment download failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت فایل انجام نشد."});
    }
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

async function configureTelegramWebhook() {
  if (!BOT_TOKEN || !WEBHOOK_SECRET || !PUBLIC_BASE_URL || !databaseInitialized) return;
  try {
    await telegram("setMyCommands", {
      commands: [
        { command: "start", description: "شروع و نمایش راهنما" },
        { command: "help", description: "راهنمای ربات" },
        { command: "status", description: "وضعیت اتصال و تعداد درخواست‌ها" },
        { command: "id", description: "نمایش شناسه تلگرام من" },
        { command: "schedule", description: "راهنمای زمان‌بندی مراجعه" },
        { command: "users", description: "فهرست کاربران (ویژه مالک)" },
        { command: "adduser", description: "افزودن کاربر (ویژه مالک)" },
        { command: "removeuser", description: "حذف دسترسی کاربر (ویژه مالک)" },
        { command: "role", description: "تغییر نقش کاربر (ویژه مالک)" },
        { command: "adminsetup", description: "کد ورود پنل مدیریت (ویژه مالک)" }
      ]
    });
    await telegram("setChatMenuButton", { menu_button: { type: "commands" } });
    await telegram("setWebhook", {
      url: `${PUBLIC_BASE_URL}/api/telegram/webhook`,
      secret_token: WEBHOOK_SECRET,
      allowed_updates: ["message"]
    });
    const info = await telegram("getWebhookInfo");
    console.log("TELEGRAM_WEBHOOK_CONFIGURED", JSON.stringify({
      urlConfigured: Boolean(info.result && info.result.url),
      pendingUpdates: info.result?.pending_update_count || 0,
      lastErrorDate: info.result?.last_error_date || null,
      lastErrorMessage: info.result?.last_error_message || null
    }));
  } catch (err) {
    console.error("Telegram webhook setup failed:", err.message);
  }
}

server.listen(PORT, "0.0.0.0", async () => {
  console.log(`Noavaran Service API listening on port ${PORT}`);
  try {
    await initializeDatabase();
    await configureTelegramWebhook();
  } catch (err) {
    databaseInitError = String(err.message || err).slice(0,500);
    console.error("Startup initialization failed:", err.message);
  }
});

// Retry webhook registration periodically so DNS/SSL recovery does not require
// a manual Node application restart.
const webhookRetryTimer = setInterval(() => {
  configureTelegramWebhook().catch(err => console.error("Webhook retry failed:", err.message));
}, 5 * 60 * 1000);
if (webhookRetryTimer.unref) webhookRetryTimer.unref();

process.on("SIGTERM", async () => {
  await pool.end();
  process.exit(0);
});));
  if(req.method==='DELETE'&&staffDeleteMatch){
    if(!isOwner){sendJson(res,403,{ok:false,error:'فقط مدیر اصلی می‌تواند کاربر را حذف کند.'});return true;}
    const id=Number(staffDeleteMatch[1]);
    const q=await pool.query(`UPDATE users u SET is_active=FALSE,updated_at=NOW() WHERE u.id=$1
      AND EXISTS(SELECT 1 FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE ur.user_id=u.id AND r.name IN ('receptionist','technician')) RETURNING id,full_name`,[id]);
    if(q.rowCount){await pool.query('UPDATE admin_sessions SET revoked_at=NOW() WHERE user_id=$1 AND revoked_at IS NULL',[id]);await audit('staff_deactivated','user',id,{name:q.rows[0].full_name});}
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount)});return true;
  }
  if(req.method==='GET'&&pathName.endsWith('/admin/reports')){
    if(!isOwner){sendJson(res,403,{ok:false,error:'فقط مدیر اصلی گزارش فعالیت‌ها را می‌بیند.'});return true;}
    const q=await pool.query(`SELECT a.id,a.action,a.entity_type,a.entity_id,a.details,a.created_at,u.full_name AS actor_name
      FROM audit_logs a LEFT JOIN users u ON u.id=a.actor_user_id ORDER BY a.created_at DESC LIMIT 300`);
    sendJson(res,200,{ok:true,reports:q.rows});return true;
  }
  const assignMatch=pathName.match(new RegExp('/admin/requests/([0-9]+)/assign
  if(req.method==="GET"&&historyMatch){
    const q=await pool.query(`SELECT h.old_status,h.new_status,h.note,h.created_at,u.full_name AS changed_by
      FROM request_status_history h LEFT JOIN users u ON u.id=h.changed_by
      WHERE h.request_id=$1 ORDER BY h.created_at DESC LIMIT 100`,[historyMatch[1]]);
    sendJson(res,200,{ok:true,history:q.rows});return true;
  }
  const adminAttachmentMatch=pathName.match(new RegExp("(?:/api)?/v1/admin/attachments/([0-9a-f-]{36})$","i"));
  if(req.method==="GET"&&adminAttachmentMatch){
    const q=await pool.query("SELECT original_name,mime_type,size_bytes,storage_name FROM request_attachments WHERE id=$1",[adminAttachmentMatch[1]]);
    if(!q.rowCount){sendJson(res,404,{ok:false,error:"فایل پیدا نشد."});return true;}
    const file=q.rows[0],filePath=path.join(uploadDir,file.storage_name);
    if(!fs.existsSync(filePath)){sendJson(res,404,{ok:false,error:"فایل در دسترس نیست."});return true;}
    res.writeHead(200,{"content-type":file.mime_type,"content-length":file.size_bytes,
      "content-disposition":`attachment; filename*=UTF-8''${encodeURIComponent(file.original_name)}`,
      "cache-control":"private, no-store","x-content-type-options":"nosniff"});
    fs.createReadStream(filePath).pipe(res);return true;
  }
  const statusMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/status$"));
  if(req.method==="PUT"&&statusMatch){
    const d=JSON.parse(await readBody(req)||"{}"),allowed=["pending","approved","in_progress","completed","cancelled"];
    if(!allowed.includes(d.status)){sendJson(res,400,{ok:false,error:"وضعیت معتبر نیست."});return true;}
    const client=await pool.connect();
    try{
      await client.query("BEGIN");
      const old=await client.query("SELECT status FROM service_requests WHERE id=$1 FOR UPDATE",[statusMatch[1]]);
      if(!old.rowCount){await client.query("ROLLBACK");sendJson(res,404,{ok:false,error:"درخواست پیدا نشد."});return true;}
      await client.query("UPDATE service_requests SET status=$2,updated_at=NOW() WHERE id=$1",[statusMatch[1],d.status]);
      await client.query("INSERT INTO request_status_history(request_id,old_status,new_status,changed_by,note) VALUES($1,$2,$3,$4,$5)",
        [statusMatch[1],old.rows[0].status,d.status,admin.id,String(d.note||"تغییر از پنل مدیریت").slice(0,1000)]);
      await client.query("COMMIT");sendJson(res,200,{ok:true});return true;
    }catch(e){await client.query("ROLLBACK");console.error("Status update:",e.message);sendJson(res,500,{ok:false,error:"تغییر وضعیت انجام نشد."});return true;}
    finally{client.release();}
  }
  const scheduleMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/schedule$"));
  if(req.method==="PUT"&&scheduleMatch){
    const d=JSON.parse(await readBody(req)||"{}"),start=d.visitStart?new Date(d.visitStart):null,end=d.visitEnd?new Date(d.visitEnd):null,done=d.completion?new Date(d.completion):null;
    if((start&&!Number.isFinite(start.getTime()))||(end&&!Number.isFinite(end.getTime()))||(done&&!Number.isFinite(done.getTime()))||
      (start&&end&&end<=start)||(done&&start&&done<start)||String(d.duration||"").length>80||String(d.note||"").length>1000){
      sendJson(res,400,{ok:false,error:"زمان‌بندی معتبر نیست."});return true;
    }
    const q=await pool.query(`UPDATE service_requests SET estimated_visit_start=$2,estimated_visit_end=$3,
      estimated_duration=$4,estimated_completion=$5,schedule_note=$6,updated_at=NOW()
      WHERE id=$1 RETURNING tracking_code`,[scheduleMatch[1],start,end,String(d.duration||""),done,String(d.note||"")]);
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount),trackingCode:q.rows[0]?.tracking_code});return true;
  }
  const serviceUpdateMatch=pathName.match(new RegExp("/admin/services/([0-9]+)$"));
  if(req.method==="PUT"&&serviceUpdateMatch){
    const d=JSON.parse(await readBody(req)||"{}");
    const fa=String(d.titleFa||"").trim(),en=String(d.titleEn||"").trim(),desc=String(d.descriptionFa||"").trim();
    if(fa.length<2||fa.length>200||en.length>200||desc.length>2000){sendJson(res,400,{ok:false,error:"اطلاعات خدمت معتبر نیست."});return true;}
    const meta=await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='services'");
    const cols=new Set(meta.rows.map(x=>x.column_name));
    const candidates=[["title_fa",fa],["title",fa],["name",fa],["service_name",fa],["service_title",fa],["label",fa],["title_en",en],["name_en",en],["service_name_en",en],["description_fa",desc],["description",desc],["details",desc],["is_active",d.isActive!==false]];
    const chosen=[];for(const [col,val] of candidates){if(cols.has(col)&&!chosen.some(x=>x[0]===col))chosen.push([col,val]);}
    if(!chosen.length){sendJson(res,400,{ok:false,error:"فیلدی برای ویرایش خدمت پیدا نشد."});return true;}
    const sets=chosen.map((x,i)=>String.fromCharCode(34)+x[0]+String.fromCharCode(34)+"=$"+(i+1)).join(",");
    const vals=chosen.map(x=>x[1]);vals.push(serviceUpdateMatch[1]);
    const q=await pool.query("UPDATE services SET "+sets+" WHERE id=$"+vals.length+" RETURNING id",vals);
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount)});return true;
  }
  if(req.method==="POST"&&pathName.endsWith("/admin/services")){
    const d=JSON.parse(await readBody(req)||"{}");
    const fa=String(d.titleFa||"").trim(),en=String(d.titleEn||"").trim(),desc=String(d.descriptionFa||"").trim();
    if(fa.length<2||fa.length>200||en.length>200||desc.length>2000){
      sendJson(res,400,{ok:false,error:"عنوان فارسی خدمت الزامی است."});return true;
    }
    const meta=await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='services'");
    const cols=new Set(meta.rows.map(x=>x.column_name));
    const candidates=[["title_fa",fa],["title",fa],["name",fa],["service_name",fa],["service_title",fa],["label",fa],
      ["title_en",en],["name_en",en],["service_name_en",en],["description_fa",desc],["description",desc],["details",desc],["is_active",true]];
    const chosen=[],values=[];
    for(const [col,val] of candidates){if(cols.has(col)&&!chosen.some(x=>x[0]===col)){chosen.push([col,val]);values.push(val);}}
    if(!chosen.some(x=>["title_fa","title","name","service_name","service_title","label"].includes(x[0]))){
      sendJson(res,500,{ok:false,error:"ساختار جدول خدمات نیاز به بررسی مدیر فنی دارد."});return true;
    }
    const names=chosen.map(x=>'"'+x[0]+'"').join(",");
    const params=values.map((_,i)=>"$"+(i+1)).join(",");
    const q=await pool.query("INSERT INTO services("+names+") VALUES("+params+") RETURNING id",values);
    sendJson(res,201,{ok:true,serviceId:q.rows[0].id});return true;
  }
  if(req.method==="GET"&&pathName.endsWith("/admin/services")){
    const q=await pool.query("SELECT to_jsonb(s) AS service FROM services s ORDER BY id");
    sendJson(res,200,{ok:true,services:q.rows.map(x=>x.service)});return true;
  }
  const priceUpdateMatch=pathName.match(new RegExp("/admin/prices/([0-9]+)$"));
  if(req.method==="PUT"&&priceUpdateMatch){
    const d=JSON.parse(await readBody(req)||"{}");
    const title=String(d.itemTitle||"").trim();
    const min=d.minPrice===""||d.minPrice==null?null:Number(d.minPrice);
    const max=d.maxPrice===""||d.maxPrice==null?null:Number(d.maxPrice);
    if(!title||title.length>200||(min!==null&&(!Number.isFinite(min)||min<0))||
      (max!==null&&(!Number.isFinite(max)||max<0))||(min!==null&&max!==null&&min>max)){
      sendJson(res,400,{ok:false,error:"اطلاعات قیمت معتبر نیست."});return true;
    }
    const q=await pool.query(
      "UPDATE service_prices SET item_title=$2,min_price=$3,max_price=$4,currency=$5,note=$6,updated_at=NOW() WHERE id=$1 RETURNING id",
      [priceUpdateMatch[1],title,min,max,String(d.currency||"IRR").slice(0,10),String(d.note||"").slice(0,1000)]
    );
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount),priceId:q.rows[0]?.id});return true;
  }
  if(req.method==="GET"&&pathName.endsWith("/admin/prices")){
    const q=await pool.query("SELECT * FROM service_prices ORDER BY updated_at DESC");
    sendJson(res,200,{ok:true,prices:q.rows});return true;
  }
  if(req.method==="POST"&&pathName.endsWith("/admin/prices")){
    const d=JSON.parse(await readBody(req)||"{}"),title=String(d.itemTitle||"").trim();
    const min=d.minPrice===""||d.minPrice==null?null:Number(d.minPrice),max=d.maxPrice===""||d.maxPrice==null?null:Number(d.maxPrice);
    if(!Number.isInteger(Number(d.serviceId))||!title||title.length>200||(min!==null&&(!Number.isFinite(min)||min<0))||
      (max!==null&&(!Number.isFinite(max)||max<0))||(min!==null&&max!==null&&min>max)){
      sendJson(res,400,{ok:false,error:"اطلاعات قیمت معتبر نیست."});return true;
    }
    const q=await pool.query("INSERT INTO service_prices(service_id,item_title,min_price,max_price,currency,note) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",
      [Number(d.serviceId),title,min,max,String(d.currency||"IRR").slice(0,10),String(d.note||"").slice(0,1000)]);
    sendJson(res,201,{ok:true,price:q.rows[0]});return true;
  }
  sendJson(res,404,{ok:false,error:"مسیر مدیریت پیدا نشد."});return true;
}

async function handleTelegramUpdate(update) {
  const message = update && update.message;
  if (!message || !message.chat) return;
  const chatId = String(message.chat.id);
  const command = String(message.text || "").trim();
  let role = chatId === String(OWNER_CHAT_ID || "") ? "owner" : null;
  if (!role) {
    const access = await pool.query(
      "SELECT role FROM telegram_users WHERE chat_id=$1 AND is_active=TRUE LIMIT 1",
      [chatId]
    );
    role = access.rows[0]?.role || null;
  }
  if (!role) {
    await telegram("sendMessage", { chat_id: chatId, text: "این ربات خصوصی نوآوران سرویس است و شما هنوز دسترسی ندارید." });
    return;
  }
  if (command === "/start" || command === "/help") {
    await telegram("sendMessage", {
      chat_id: chatId,
      text: "ربات نوآوران سرویس متصل است.\n/status - وضعیت اتصال\n/id - شناسه تلگرام\n/schedule - ثبت زمان مراجعه\n/users - فهرست کاربران (مالک)\n/adduser - افزودن کاربر (مالک)\n/removeuser - حذف دسترسی (مالک)\n/role - تغییر نقش (مالک)\n/adminsetup - ساخت کد پنل مدیریت (مالک)"
    });
  } else if (command === "/status") {
    const result = await pool.query("SELECT COUNT(*)::int AS total FROM service_requests");
    await telegram("sendMessage", {
      chat_id: chatId,
      text: `اتصال برقرار است.\nتعداد درخواست‌های ثبت‌شده: ${result.rows[0].total}`
    });
  } else if (command === "/adminsetup" && role === "owner") {
    const setupToken = crypto.randomBytes(24).toString("base64url");
    const setupHash = crypto.createHash("sha256").update(setupToken).digest("hex");
    await pool.query("INSERT INTO admin_setup_tokens(token_hash,expires_at) VALUES($1,NOW()+INTERVAL '15 minutes')",[setupHash]);
    await telegram("sendMessage",{chat_id:chatId,text:`کد یک‌بارمصرف راه‌اندازی پنل مدیریت (اعتبار ۱۵ دقیقه):\n${setupToken}\n\nاین کد را محرمانه نگه دارید.`});
  } else if (command === "/users" && role === "owner") {
    const result = await pool.query("SELECT chat_id,display_name,role,is_active FROM telegram_users ORDER BY created_at DESC LIMIT 100");
    const rows = result.rows.map(u => `${u.chat_id} — ${u.display_name || "بدون نام"} — ${u.role} — ${u.is_active ? "فعال" : "غیرفعال"}`);
    await telegram("sendMessage", { chat_id: chatId, text: rows.length ? "کاربران ربات:\n" + rows.join("\n") : "هنوز کاربری اضافه نشده است." });
  } else if (command.startsWith("/adduser ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length >= 3 && /^-?\d+$/.test(parts[1]) && ["admin","technician","viewer"].includes(parts[2]) ? [command,parts[1],parts[2],parts.slice(3).join(" ")] : null;
    if (!m) await telegram("sendMessage", { chat_id: chatId, text: "فرمت: /adduser شناسه admin|technician|viewer نام" });
    else {
      await pool.query(`INSERT INTO telegram_users(chat_id,display_name,role,is_active)
        VALUES($1,$2,$3,TRUE) ON CONFLICT(chat_id) DO UPDATE
        SET display_name=EXCLUDED.display_name,role=EXCLUDED.role,is_active=TRUE`,
        [m[1],m[3].slice(0,150)||null,m[2]]);
      await telegram("sendMessage", { chat_id: chatId, text: `دسترسی ${m[1]} با نقش ${m[2]} فعال شد.` });
    }
  } else if (command.startsWith("/removeuser ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length === 2 && /^-?\d+$/.test(parts[1]) ? [command,parts[1]] : null;
    if (!m || m[1] === chatId || m[1] === String(OWNER_CHAT_ID)) {
      await telegram("sendMessage", { chat_id: chatId, text: "شناسه کاربر معتبر نیست یا حذف مالک مجاز نیست." });
    } else {
      const result = await pool.query("UPDATE telegram_users SET is_active=FALSE WHERE chat_id=$1 RETURNING chat_id",[m[1]]);
      await telegram("sendMessage", { chat_id: chatId, text: result.rowCount ? `دسترسی ${m[1]} غیرفعال شد.` : "کاربر پیدا نشد." });
    }
  } else if (command.startsWith("/role ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length === 3 && /^-?\d+$/.test(parts[1]) && ["admin","technician","viewer"].includes(parts[2]) ? [command,parts[1],parts[2]] : null;
    if (!m || m[1] === String(OWNER_CHAT_ID)) {
      await telegram("sendMessage", { chat_id: chatId, text: "فرمت: /role شناسه admin|technician|viewer" });
    } else {
      const result = await pool.query("UPDATE telegram_users SET role=$2 WHERE chat_id=$1 AND is_active=TRUE RETURNING chat_id",[m[1],m[2]]);
      await telegram("sendMessage", { chat_id: chatId, text: result.rowCount ? `نقش ${m[1]} به ${m[2]} تغییر کرد.` : "کاربر فعال پیدا نشد." });
    }
  } else if (command === "/id") {
    await telegram("sendMessage", { chat_id: chatId, text: `شناسه تلگرام شما: ${chatId}` });
  } else if (command.startsWith("/schedule ") && ["owner","admin","technician"].includes(role)) {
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
        ? `زمان‌بندی درخواست ${updated.rows[0].tracking_code} ثبت شد.\nمراجعه: ${visitStart} تا ${visitEnd}\nمدت تخمینی: ${duration}\nاتمام تقریبی: ${completion}\nتوضیح: ${note}`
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
  if (!requestOriginAllowed(req)) return sendJson(res,403,{ok:false,error:"Origin not allowed."});
  if (!checkRateLimit(req,"public-request",10,60*60*1000)) return sendJson(res,429,{ok:false,error:"تعداد درخواست‌ها زیاد است. یک ساعت بعد دوباره تلاش کنید."});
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
    const signedInCustomer = await authenticateCustomer(req);
    let customerId;
    if (signedInCustomer) {
      const updatedCustomer = await client.query(
        "UPDATE customers SET full_name=$1, city=$2 WHERE id=$3 RETURNING id",
        [name, city || "", signedInCustomer.customer_id]
      );
      if (!updatedCustomer.rowCount) throw new Error("حساب مشتری پیدا نشد.");
      customerId = updatedCustomer.rows[0].id;
    } else {
      const customerResult = await client.query(
        `INSERT INTO customers(full_name, phone, city, address)
         VALUES($1, $2, $3, '')
         RETURNING id`,
        [name, phone, city || ""]
      );
      customerId = customerResult.rows[0].id;
    }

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
        `SELECT
          to_regclass('public.services') IS NOT NULL AS services,
          to_regclass('public.service_requests') IS NOT NULL AS service_requests,
          to_regclass('public.request_attachments') IS NOT NULL AS request_attachments,
          to_regclass('public.customer_accounts') IS NOT NULL AS customer_accounts,
          to_regclass('public.admin_setup_tokens') IS NOT NULL AS admin_setup_tokens,
          to_regclass('public.auth_sessions') IS NOT NULL AS auth_sessions,
          to_regclass('public.admin_sessions') IS NOT NULL AS admin_sessions`
      );
      const checks = schema.rows[0] || {};
      schemaReady = Object.values(checks).every(Boolean);
      return sendJson(res,200,{
        ok:true,service:"Noavaran Service API",database,schemaReady,
        schemaChecks:checks,
        initialization:databaseInitialized?"complete":(databaseInitError?"failed":"running"),
        initializationError:databaseInitError,
        telegramConfigured:Boolean(BOT_TOKEN && OWNER_CHAT_ID)
      });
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

  if (req.method==="GET" && pathName.endsWith("/v1/services")) {
    try {
      const result=await pool.query("SELECT to_jsonb(s) AS service FROM services s WHERE COALESCE((to_jsonb(s)->>'is_active')::boolean,TRUE)=TRUE ORDER BY id");
      return sendJson(res,200,{ok:true,services:result.rows.map(row=>row.service)});
    } catch(err) {
      console.error("Public services failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت خدمات انجام نشد."});
    }
  }
  if (req.method==="GET" && pathName.endsWith("/v1/prices")) {
    try {
      const result=await pool.query(`SELECT p.id,p.service_id,p.item_title,p.min_price,p.max_price,p.currency,p.note,
        COALESCE(to_jsonb(s)->>'title_fa',to_jsonb(s)->>'title',to_jsonb(s)->>'name',to_jsonb(s)->>'service_name') AS service_title
        FROM service_prices p LEFT JOIN services s ON s.id=p.service_id
        WHERE COALESCE(p.is_active,TRUE)=TRUE ORDER BY p.updated_at DESC`);
      return sendJson(res,200,{ok:true,prices:result.rows});
    } catch(err) {
      console.error("Public prices failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت قیمت‌ها انجام نشد."});
    }
  }

  try {
    if (await handleAdminRoutes(req, res, pathName)) return;
    if (await handleCustomerAuth(req, res, pathName)) return;
  } catch (err) {
    console.error("Customer API failed:", err.message);
    return sendJson(res, 500, { ok: false, error: "خطای داخلی سرور." });
  }

  // cPanel Passenger may strip the /api mount prefix, so match both forms.
  const attachmentMatch = pathName.match(new RegExp("(?:/api)?/v1/attachments/([0-9a-f-]{36})$","i"));
  if (req.method === "GET" && attachmentMatch) {
    try {
      const customer = await authenticateCustomer(req);
      if (!customer) return sendJson(res,401,{ok:false,error:"برای دریافت فایل وارد حساب کاربری شوید."});
      const result = await pool.query(
        `SELECT a.original_name,a.mime_type,a.size_bytes,a.storage_name
         FROM request_attachments a
         JOIN service_requests r ON r.id=a.request_id
         WHERE a.id=$1 AND r.customer_id=$2 LIMIT 1`,
        [attachmentMatch[1],customer.customer_id]
      );
      if (!result.rowCount) return sendJson(res,404,{ok:false,error:"فایل پیدا نشد."});
      const file=result.rows[0],filePath=path.join(uploadDir,file.storage_name);
      if (!fs.existsSync(filePath)) return sendJson(res,404,{ok:false,error:"فایل در دسترس نیست."});
      res.writeHead(200,{
        "content-type":file.mime_type,
        "content-length":file.size_bytes,
        "content-disposition":`attachment; filename*=UTF-8''${encodeURIComponent(file.original_name)}`,
        "cache-control":"private, no-store",
        "x-content-type-options":"nosniff",
        "access-control-allow-origin":PUBLIC_BASE_URL,
        "vary":"Origin"
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    } catch(err) {
      console.error("Attachment download failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت فایل انجام نشد."});
    }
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

async function configureTelegramWebhook() {
  if (!BOT_TOKEN || !WEBHOOK_SECRET || !PUBLIC_BASE_URL || !databaseInitialized) return;
  try {
    await telegram("setMyCommands", {
      commands: [
        { command: "start", description: "شروع و نمایش راهنما" },
        { command: "help", description: "راهنمای ربات" },
        { command: "status", description: "وضعیت اتصال و تعداد درخواست‌ها" },
        { command: "id", description: "نمایش شناسه تلگرام من" },
        { command: "schedule", description: "راهنمای زمان‌بندی مراجعه" },
        { command: "users", description: "فهرست کاربران (ویژه مالک)" },
        { command: "adduser", description: "افزودن کاربر (ویژه مالک)" },
        { command: "removeuser", description: "حذف دسترسی کاربر (ویژه مالک)" },
        { command: "role", description: "تغییر نقش کاربر (ویژه مالک)" },
        { command: "adminsetup", description: "کد ورود پنل مدیریت (ویژه مالک)" }
      ]
    });
    await telegram("setChatMenuButton", { menu_button: { type: "commands" } });
    await telegram("setWebhook", {
      url: `${PUBLIC_BASE_URL}/api/telegram/webhook`,
      secret_token: WEBHOOK_SECRET,
      allowed_updates: ["message"]
    });
    const info = await telegram("getWebhookInfo");
    console.log("TELEGRAM_WEBHOOK_CONFIGURED", JSON.stringify({
      urlConfigured: Boolean(info.result && info.result.url),
      pendingUpdates: info.result?.pending_update_count || 0,
      lastErrorDate: info.result?.last_error_date || null,
      lastErrorMessage: info.result?.last_error_message || null
    }));
  } catch (err) {
    console.error("Telegram webhook setup failed:", err.message);
  }
}

server.listen(PORT, "0.0.0.0", async () => {
  console.log(`Noavaran Service API listening on port ${PORT}`);
  try {
    await initializeDatabase();
    await configureTelegramWebhook();
  } catch (err) {
    databaseInitError = String(err.message || err).slice(0,500);
    console.error("Startup initialization failed:", err.message);
  }
});

// Retry webhook registration periodically so DNS/SSL recovery does not require
// a manual Node application restart.
const webhookRetryTimer = setInterval(() => {
  configureTelegramWebhook().catch(err => console.error("Webhook retry failed:", err.message));
}, 5 * 60 * 1000);
if (webhookRetryTimer.unref) webhookRetryTimer.unref();

process.on("SIGTERM", async () => {
  await pool.end();
  process.exit(0);
});));
  if(req.method==='PUT'&&assignMatch){
    if(!canAssign){sendJson(res,403,{ok:false,error:'اجازه ارجاع درخواست را ندارید.'});return true;}
    const d=JSON.parse(await readBody(req)||'{}'),staffId=Number(d.staffId);
    const staff=await pool.query(`SELECT u.id,u.full_name FROM users u JOIN user_roles ur ON ur.user_id=u.id JOIN roles r ON r.id=ur.role_id
      WHERE u.id=$1 AND u.is_active=TRUE AND r.name='technician' LIMIT 1`,[staffId]);
    if(!staff.rowCount){sendJson(res,400,{ok:false,error:'سرویس‌کار فعال انتخاب نشده است.'});return true;}
    const q=await pool.query("UPDATE service_requests SET assigned_to_user_id=$2,updated_at=NOW() WHERE id=$1 AND schedule_approved_at IS NOT NULL RETURNING tracking_code",[assignMatch[1],staffId]);
    if(!q.rowCount){sendJson(res,409,{ok:false,error:'ابتدا زمان درخواست باید تأیید شود یا درخواست پیدا نشد.'});return true;}
    await audit('request_assigned','service_request',Number(assignMatch[1]),{staffId,staffName:staff.rows[0].full_name,trackingCode:q.rows[0].tracking_code});
    sendJson(res,200,{ok:true});return true;
  }
  const historyMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/history$"));
  if(req.method==="GET"&&historyMatch){
    const q=await pool.query(`SELECT h.old_status,h.new_status,h.note,h.created_at,u.full_name AS changed_by
      FROM request_status_history h LEFT JOIN users u ON u.id=h.changed_by
      WHERE h.request_id=$1 ORDER BY h.created_at DESC LIMIT 100`,[historyMatch[1]]);
    sendJson(res,200,{ok:true,history:q.rows});return true;
  }
  const adminAttachmentMatch=pathName.match(new RegExp("(?:/api)?/v1/admin/attachments/([0-9a-f-]{36})$","i"));
  if(req.method==="GET"&&adminAttachmentMatch){
    const q=await pool.query("SELECT original_name,mime_type,size_bytes,storage_name FROM request_attachments WHERE id=$1",[adminAttachmentMatch[1]]);
    if(!q.rowCount){sendJson(res,404,{ok:false,error:"فایل پیدا نشد."});return true;}
    const file=q.rows[0],filePath=path.join(uploadDir,file.storage_name);
    if(!fs.existsSync(filePath)){sendJson(res,404,{ok:false,error:"فایل در دسترس نیست."});return true;}
    res.writeHead(200,{"content-type":file.mime_type,"content-length":file.size_bytes,
      "content-disposition":`attachment; filename*=UTF-8''${encodeURIComponent(file.original_name)}`,
      "cache-control":"private, no-store","x-content-type-options":"nosniff"});
    fs.createReadStream(filePath).pipe(res);return true;
  }
  const statusMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/status$"));
  if(req.method==="PUT"&&statusMatch){
    const d=JSON.parse(await readBody(req)||"{}"),allowed=["pending","approved","in_progress","completed","cancelled"];
    if(!allowed.includes(d.status)){sendJson(res,400,{ok:false,error:"وضعیت معتبر نیست."});return true;}
    const client=await pool.connect();
    try{
      await client.query("BEGIN");
      const old=await client.query("SELECT status FROM service_requests WHERE id=$1 FOR UPDATE",[statusMatch[1]]);
      if(!old.rowCount){await client.query("ROLLBACK");sendJson(res,404,{ok:false,error:"درخواست پیدا نشد."});return true;}
      await client.query("UPDATE service_requests SET status=$2,updated_at=NOW() WHERE id=$1",[statusMatch[1],d.status]);
      await client.query("INSERT INTO request_status_history(request_id,old_status,new_status,changed_by,note) VALUES($1,$2,$3,$4,$5)",
        [statusMatch[1],old.rows[0].status,d.status,admin.id,String(d.note||"تغییر از پنل مدیریت").slice(0,1000)]);
      await client.query("COMMIT");sendJson(res,200,{ok:true});return true;
    }catch(e){await client.query("ROLLBACK");console.error("Status update:",e.message);sendJson(res,500,{ok:false,error:"تغییر وضعیت انجام نشد."});return true;}
    finally{client.release();}
  }
  const scheduleMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/schedule$"));
  if(req.method==="PUT"&&scheduleMatch){
    const d=JSON.parse(await readBody(req)||"{}"),start=d.visitStart?new Date(d.visitStart):null,end=d.visitEnd?new Date(d.visitEnd):null,done=d.completion?new Date(d.completion):null;
    if((start&&!Number.isFinite(start.getTime()))||(end&&!Number.isFinite(end.getTime()))||(done&&!Number.isFinite(done.getTime()))||
      (start&&end&&end<=start)||(done&&start&&done<start)||String(d.duration||"").length>80||String(d.note||"").length>1000){
      sendJson(res,400,{ok:false,error:"زمان‌بندی معتبر نیست."});return true;
    }
    const q=await pool.query(`UPDATE service_requests SET estimated_visit_start=$2,estimated_visit_end=$3,
      estimated_duration=$4,estimated_completion=$5,schedule_note=$6,updated_at=NOW()
      WHERE id=$1 RETURNING tracking_code`,[scheduleMatch[1],start,end,String(d.duration||""),done,String(d.note||"")]);
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount),trackingCode:q.rows[0]?.tracking_code});return true;
  }
  const serviceUpdateMatch=pathName.match(new RegExp("/admin/services/([0-9]+)$"));
  if(req.method==="PUT"&&serviceUpdateMatch){
    const d=JSON.parse(await readBody(req)||"{}");
    const fa=String(d.titleFa||"").trim(),en=String(d.titleEn||"").trim(),desc=String(d.descriptionFa||"").trim();
    if(fa.length<2||fa.length>200||en.length>200||desc.length>2000){sendJson(res,400,{ok:false,error:"اطلاعات خدمت معتبر نیست."});return true;}
    const meta=await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='services'");
    const cols=new Set(meta.rows.map(x=>x.column_name));
    const candidates=[["title_fa",fa],["title",fa],["name",fa],["service_name",fa],["service_title",fa],["label",fa],["title_en",en],["name_en",en],["service_name_en",en],["description_fa",desc],["description",desc],["details",desc],["is_active",d.isActive!==false]];
    const chosen=[];for(const [col,val] of candidates){if(cols.has(col)&&!chosen.some(x=>x[0]===col))chosen.push([col,val]);}
    if(!chosen.length){sendJson(res,400,{ok:false,error:"فیلدی برای ویرایش خدمت پیدا نشد."});return true;}
    const sets=chosen.map((x,i)=>String.fromCharCode(34)+x[0]+String.fromCharCode(34)+"=$"+(i+1)).join(",");
    const vals=chosen.map(x=>x[1]);vals.push(serviceUpdateMatch[1]);
    const q=await pool.query("UPDATE services SET "+sets+" WHERE id=$"+vals.length+" RETURNING id",vals);
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount)});return true;
  }
  if(req.method==="POST"&&pathName.endsWith("/admin/services")){
    const d=JSON.parse(await readBody(req)||"{}");
    const fa=String(d.titleFa||"").trim(),en=String(d.titleEn||"").trim(),desc=String(d.descriptionFa||"").trim();
    if(fa.length<2||fa.length>200||en.length>200||desc.length>2000){
      sendJson(res,400,{ok:false,error:"عنوان فارسی خدمت الزامی است."});return true;
    }
    const meta=await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='services'");
    const cols=new Set(meta.rows.map(x=>x.column_name));
    const candidates=[["title_fa",fa],["title",fa],["name",fa],["service_name",fa],["service_title",fa],["label",fa],
      ["title_en",en],["name_en",en],["service_name_en",en],["description_fa",desc],["description",desc],["details",desc],["is_active",true]];
    const chosen=[],values=[];
    for(const [col,val] of candidates){if(cols.has(col)&&!chosen.some(x=>x[0]===col)){chosen.push([col,val]);values.push(val);}}
    if(!chosen.some(x=>["title_fa","title","name","service_name","service_title","label"].includes(x[0]))){
      sendJson(res,500,{ok:false,error:"ساختار جدول خدمات نیاز به بررسی مدیر فنی دارد."});return true;
    }
    const names=chosen.map(x=>'"'+x[0]+'"').join(",");
    const params=values.map((_,i)=>"$"+(i+1)).join(",");
    const q=await pool.query("INSERT INTO services("+names+") VALUES("+params+") RETURNING id",values);
    sendJson(res,201,{ok:true,serviceId:q.rows[0].id});return true;
  }
  if(req.method==="GET"&&pathName.endsWith("/admin/services")){
    const q=await pool.query("SELECT to_jsonb(s) AS service FROM services s ORDER BY id");
    sendJson(res,200,{ok:true,services:q.rows.map(x=>x.service)});return true;
  }
  const priceUpdateMatch=pathName.match(new RegExp("/admin/prices/([0-9]+)$"));
  if(req.method==="PUT"&&priceUpdateMatch){
    const d=JSON.parse(await readBody(req)||"{}");
    const title=String(d.itemTitle||"").trim();
    const min=d.minPrice===""||d.minPrice==null?null:Number(d.minPrice);
    const max=d.maxPrice===""||d.maxPrice==null?null:Number(d.maxPrice);
    if(!title||title.length>200||(min!==null&&(!Number.isFinite(min)||min<0))||
      (max!==null&&(!Number.isFinite(max)||max<0))||(min!==null&&max!==null&&min>max)){
      sendJson(res,400,{ok:false,error:"اطلاعات قیمت معتبر نیست."});return true;
    }
    const q=await pool.query(
      "UPDATE service_prices SET item_title=$2,min_price=$3,max_price=$4,currency=$5,note=$6,updated_at=NOW() WHERE id=$1 RETURNING id",
      [priceUpdateMatch[1],title,min,max,String(d.currency||"IRR").slice(0,10),String(d.note||"").slice(0,1000)]
    );
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount),priceId:q.rows[0]?.id});return true;
  }
  if(req.method==="GET"&&pathName.endsWith("/admin/prices")){
    const q=await pool.query("SELECT * FROM service_prices ORDER BY updated_at DESC");
    sendJson(res,200,{ok:true,prices:q.rows});return true;
  }
  if(req.method==="POST"&&pathName.endsWith("/admin/prices")){
    const d=JSON.parse(await readBody(req)||"{}"),title=String(d.itemTitle||"").trim();
    const min=d.minPrice===""||d.minPrice==null?null:Number(d.minPrice),max=d.maxPrice===""||d.maxPrice==null?null:Number(d.maxPrice);
    if(!Number.isInteger(Number(d.serviceId))||!title||title.length>200||(min!==null&&(!Number.isFinite(min)||min<0))||
      (max!==null&&(!Number.isFinite(max)||max<0))||(min!==null&&max!==null&&min>max)){
      sendJson(res,400,{ok:false,error:"اطلاعات قیمت معتبر نیست."});return true;
    }
    const q=await pool.query("INSERT INTO service_prices(service_id,item_title,min_price,max_price,currency,note) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",
      [Number(d.serviceId),title,min,max,String(d.currency||"IRR").slice(0,10),String(d.note||"").slice(0,1000)]);
    sendJson(res,201,{ok:true,price:q.rows[0]});return true;
  }
  sendJson(res,404,{ok:false,error:"مسیر مدیریت پیدا نشد."});return true;
}

async function handleTelegramUpdate(update) {
  const message = update && update.message;
  if (!message || !message.chat) return;
  const chatId = String(message.chat.id);
  const command = String(message.text || "").trim();
  let role = chatId === String(OWNER_CHAT_ID || "") ? "owner" : null;
  if (!role) {
    const access = await pool.query(
      "SELECT role FROM telegram_users WHERE chat_id=$1 AND is_active=TRUE LIMIT 1",
      [chatId]
    );
    role = access.rows[0]?.role || null;
  }
  if (!role) {
    await telegram("sendMessage", { chat_id: chatId, text: "این ربات خصوصی نوآوران سرویس است و شما هنوز دسترسی ندارید." });
    return;
  }
  if (command === "/start" || command === "/help") {
    await telegram("sendMessage", {
      chat_id: chatId,
      text: "ربات نوآوران سرویس متصل است.\n/status - وضعیت اتصال\n/id - شناسه تلگرام\n/schedule - ثبت زمان مراجعه\n/users - فهرست کاربران (مالک)\n/adduser - افزودن کاربر (مالک)\n/removeuser - حذف دسترسی (مالک)\n/role - تغییر نقش (مالک)\n/adminsetup - ساخت کد پنل مدیریت (مالک)"
    });
  } else if (command === "/status") {
    const result = await pool.query("SELECT COUNT(*)::int AS total FROM service_requests");
    await telegram("sendMessage", {
      chat_id: chatId,
      text: `اتصال برقرار است.\nتعداد درخواست‌های ثبت‌شده: ${result.rows[0].total}`
    });
  } else if (command === "/adminsetup" && role === "owner") {
    const setupToken = crypto.randomBytes(24).toString("base64url");
    const setupHash = crypto.createHash("sha256").update(setupToken).digest("hex");
    await pool.query("INSERT INTO admin_setup_tokens(token_hash,expires_at) VALUES($1,NOW()+INTERVAL '15 minutes')",[setupHash]);
    await telegram("sendMessage",{chat_id:chatId,text:`کد یک‌بارمصرف راه‌اندازی پنل مدیریت (اعتبار ۱۵ دقیقه):\n${setupToken}\n\nاین کد را محرمانه نگه دارید.`});
  } else if (command === "/users" && role === "owner") {
    const result = await pool.query("SELECT chat_id,display_name,role,is_active FROM telegram_users ORDER BY created_at DESC LIMIT 100");
    const rows = result.rows.map(u => `${u.chat_id} — ${u.display_name || "بدون نام"} — ${u.role} — ${u.is_active ? "فعال" : "غیرفعال"}`);
    await telegram("sendMessage", { chat_id: chatId, text: rows.length ? "کاربران ربات:\n" + rows.join("\n") : "هنوز کاربری اضافه نشده است." });
  } else if (command.startsWith("/adduser ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length >= 3 && /^-?\d+$/.test(parts[1]) && ["admin","technician","viewer"].includes(parts[2]) ? [command,parts[1],parts[2],parts.slice(3).join(" ")] : null;
    if (!m) await telegram("sendMessage", { chat_id: chatId, text: "فرمت: /adduser شناسه admin|technician|viewer نام" });
    else {
      await pool.query(`INSERT INTO telegram_users(chat_id,display_name,role,is_active)
        VALUES($1,$2,$3,TRUE) ON CONFLICT(chat_id) DO UPDATE
        SET display_name=EXCLUDED.display_name,role=EXCLUDED.role,is_active=TRUE`,
        [m[1],m[3].slice(0,150)||null,m[2]]);
      await telegram("sendMessage", { chat_id: chatId, text: `دسترسی ${m[1]} با نقش ${m[2]} فعال شد.` });
    }
  } else if (command.startsWith("/removeuser ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length === 2 && /^-?\d+$/.test(parts[1]) ? [command,parts[1]] : null;
    if (!m || m[1] === chatId || m[1] === String(OWNER_CHAT_ID)) {
      await telegram("sendMessage", { chat_id: chatId, text: "شناسه کاربر معتبر نیست یا حذف مالک مجاز نیست." });
    } else {
      const result = await pool.query("UPDATE telegram_users SET is_active=FALSE WHERE chat_id=$1 RETURNING chat_id",[m[1]]);
      await telegram("sendMessage", { chat_id: chatId, text: result.rowCount ? `دسترسی ${m[1]} غیرفعال شد.` : "کاربر پیدا نشد." });
    }
  } else if (command.startsWith("/role ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length === 3 && /^-?\d+$/.test(parts[1]) && ["admin","technician","viewer"].includes(parts[2]) ? [command,parts[1],parts[2]] : null;
    if (!m || m[1] === String(OWNER_CHAT_ID)) {
      await telegram("sendMessage", { chat_id: chatId, text: "فرمت: /role شناسه admin|technician|viewer" });
    } else {
      const result = await pool.query("UPDATE telegram_users SET role=$2 WHERE chat_id=$1 AND is_active=TRUE RETURNING chat_id",[m[1],m[2]]);
      await telegram("sendMessage", { chat_id: chatId, text: result.rowCount ? `نقش ${m[1]} به ${m[2]} تغییر کرد.` : "کاربر فعال پیدا نشد." });
    }
  } else if (command === "/id") {
    await telegram("sendMessage", { chat_id: chatId, text: `شناسه تلگرام شما: ${chatId}` });
  } else if (command.startsWith("/schedule ") && ["owner","admin","technician"].includes(role)) {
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
        ? `زمان‌بندی درخواست ${updated.rows[0].tracking_code} ثبت شد.\nمراجعه: ${visitStart} تا ${visitEnd}\nمدت تخمینی: ${duration}\nاتمام تقریبی: ${completion}\nتوضیح: ${note}`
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
  if (!requestOriginAllowed(req)) return sendJson(res,403,{ok:false,error:"Origin not allowed."});
  if (!checkRateLimit(req,"public-request",10,60*60*1000)) return sendJson(res,429,{ok:false,error:"تعداد درخواست‌ها زیاد است. یک ساعت بعد دوباره تلاش کنید."});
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
    const signedInCustomer = await authenticateCustomer(req);
    let customerId;
    if (signedInCustomer) {
      const updatedCustomer = await client.query(
        "UPDATE customers SET full_name=$1, city=$2 WHERE id=$3 RETURNING id",
        [name, city || "", signedInCustomer.customer_id]
      );
      if (!updatedCustomer.rowCount) throw new Error("حساب مشتری پیدا نشد.");
      customerId = updatedCustomer.rows[0].id;
    } else {
      const customerResult = await client.query(
        `INSERT INTO customers(full_name, phone, city, address)
         VALUES($1, $2, $3, '')
         RETURNING id`,
        [name, phone, city || ""]
      );
      customerId = customerResult.rows[0].id;
    }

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
        `SELECT
          to_regclass('public.services') IS NOT NULL AS services,
          to_regclass('public.service_requests') IS NOT NULL AS service_requests,
          to_regclass('public.request_attachments') IS NOT NULL AS request_attachments,
          to_regclass('public.customer_accounts') IS NOT NULL AS customer_accounts,
          to_regclass('public.admin_setup_tokens') IS NOT NULL AS admin_setup_tokens,
          to_regclass('public.auth_sessions') IS NOT NULL AS auth_sessions,
          to_regclass('public.admin_sessions') IS NOT NULL AS admin_sessions`
      );
      const checks = schema.rows[0] || {};
      schemaReady = Object.values(checks).every(Boolean);
      return sendJson(res,200,{
        ok:true,service:"Noavaran Service API",database,schemaReady,
        schemaChecks:checks,
        initialization:databaseInitialized?"complete":(databaseInitError?"failed":"running"),
        initializationError:databaseInitError,
        telegramConfigured:Boolean(BOT_TOKEN && OWNER_CHAT_ID)
      });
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

  if (req.method==="GET" && pathName.endsWith("/v1/services")) {
    try {
      const result=await pool.query("SELECT to_jsonb(s) AS service FROM services s WHERE COALESCE((to_jsonb(s)->>'is_active')::boolean,TRUE)=TRUE ORDER BY id");
      return sendJson(res,200,{ok:true,services:result.rows.map(row=>row.service)});
    } catch(err) {
      console.error("Public services failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت خدمات انجام نشد."});
    }
  }
  if (req.method==="GET" && pathName.endsWith("/v1/prices")) {
    try {
      const result=await pool.query(`SELECT p.id,p.service_id,p.item_title,p.min_price,p.max_price,p.currency,p.note,
        COALESCE(to_jsonb(s)->>'title_fa',to_jsonb(s)->>'title',to_jsonb(s)->>'name',to_jsonb(s)->>'service_name') AS service_title
        FROM service_prices p LEFT JOIN services s ON s.id=p.service_id
        WHERE COALESCE(p.is_active,TRUE)=TRUE ORDER BY p.updated_at DESC`);
      return sendJson(res,200,{ok:true,prices:result.rows});
    } catch(err) {
      console.error("Public prices failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت قیمت‌ها انجام نشد."});
    }
  }

  try {
    if (await handleAdminRoutes(req, res, pathName)) return;
    if (await handleCustomerAuth(req, res, pathName)) return;
  } catch (err) {
    console.error("Customer API failed:", err.message);
    return sendJson(res, 500, { ok: false, error: "خطای داخلی سرور." });
  }

  // cPanel Passenger may strip the /api mount prefix, so match both forms.
  const attachmentMatch = pathName.match(new RegExp("(?:/api)?/v1/attachments/([0-9a-f-]{36})$","i"));
  if (req.method === "GET" && attachmentMatch) {
    try {
      const customer = await authenticateCustomer(req);
      if (!customer) return sendJson(res,401,{ok:false,error:"برای دریافت فایل وارد حساب کاربری شوید."});
      const result = await pool.query(
        `SELECT a.original_name,a.mime_type,a.size_bytes,a.storage_name
         FROM request_attachments a
         JOIN service_requests r ON r.id=a.request_id
         WHERE a.id=$1 AND r.customer_id=$2 LIMIT 1`,
        [attachmentMatch[1],customer.customer_id]
      );
      if (!result.rowCount) return sendJson(res,404,{ok:false,error:"فایل پیدا نشد."});
      const file=result.rows[0],filePath=path.join(uploadDir,file.storage_name);
      if (!fs.existsSync(filePath)) return sendJson(res,404,{ok:false,error:"فایل در دسترس نیست."});
      res.writeHead(200,{
        "content-type":file.mime_type,
        "content-length":file.size_bytes,
        "content-disposition":`attachment; filename*=UTF-8''${encodeURIComponent(file.original_name)}`,
        "cache-control":"private, no-store",
        "x-content-type-options":"nosniff",
        "access-control-allow-origin":PUBLIC_BASE_URL,
        "vary":"Origin"
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    } catch(err) {
      console.error("Attachment download failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت فایل انجام نشد."});
    }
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

async function configureTelegramWebhook() {
  if (!BOT_TOKEN || !WEBHOOK_SECRET || !PUBLIC_BASE_URL || !databaseInitialized) return;
  try {
    await telegram("setMyCommands", {
      commands: [
        { command: "start", description: "شروع و نمایش راهنما" },
        { command: "help", description: "راهنمای ربات" },
        { command: "status", description: "وضعیت اتصال و تعداد درخواست‌ها" },
        { command: "id", description: "نمایش شناسه تلگرام من" },
        { command: "schedule", description: "راهنمای زمان‌بندی مراجعه" },
        { command: "users", description: "فهرست کاربران (ویژه مالک)" },
        { command: "adduser", description: "افزودن کاربر (ویژه مالک)" },
        { command: "removeuser", description: "حذف دسترسی کاربر (ویژه مالک)" },
        { command: "role", description: "تغییر نقش کاربر (ویژه مالک)" },
        { command: "adminsetup", description: "کد ورود پنل مدیریت (ویژه مالک)" }
      ]
    });
    await telegram("setChatMenuButton", { menu_button: { type: "commands" } });
    await telegram("setWebhook", {
      url: `${PUBLIC_BASE_URL}/api/telegram/webhook`,
      secret_token: WEBHOOK_SECRET,
      allowed_updates: ["message"]
    });
    const info = await telegram("getWebhookInfo");
    console.log("TELEGRAM_WEBHOOK_CONFIGURED", JSON.stringify({
      urlConfigured: Boolean(info.result && info.result.url),
      pendingUpdates: info.result?.pending_update_count || 0,
      lastErrorDate: info.result?.last_error_date || null,
      lastErrorMessage: info.result?.last_error_message || null
    }));
  } catch (err) {
    console.error("Telegram webhook setup failed:", err.message);
  }
}

server.listen(PORT, "0.0.0.0", async () => {
  console.log(`Noavaran Service API listening on port ${PORT}`);
  try {
    await initializeDatabase();
    await configureTelegramWebhook();
  } catch (err) {
    databaseInitError = String(err.message || err).slice(0,500);
    console.error("Startup initialization failed:", err.message);
  }
});

// Retry webhook registration periodically so DNS/SSL recovery does not require
// a manual Node application restart.
const webhookRetryTimer = setInterval(() => {
  configureTelegramWebhook().catch(err => console.error("Webhook retry failed:", err.message));
}, 5 * 60 * 1000);
if (webhookRetryTimer.unref) webhookRetryTimer.unref();

process.on("SIGTERM", async () => {
  await pool.end();
  process.exit(0);
});));
  if(req.method==='DELETE'&&staffDeleteMatch){
    if(!isOwner){sendJson(res,403,{ok:false,error:'فقط مدیر اصلی می‌تواند کاربر را حذف کند.'});return true;}
    const id=Number(staffDeleteMatch[1]);
    const q=await pool.query(`UPDATE users u SET is_active=FALSE,updated_at=NOW() WHERE u.id=$1
      AND EXISTS(SELECT 1 FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE ur.user_id=u.id AND r.name IN ('receptionist','technician')) RETURNING id,full_name`,[id]);
    if(q.rowCount){await pool.query('UPDATE admin_sessions SET revoked_at=NOW() WHERE user_id=$1 AND revoked_at IS NULL',[id]);await audit('staff_deactivated','user',id,{name:q.rows[0].full_name});}
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount)});return true;
  }
  if(req.method==='GET'&&pathName.endsWith('/admin/technicians')){
    if(!canAssign){sendJson(res,403,{ok:false,error:'دسترسی ندارید.'});return true;}
    const q=await pool.query(`SELECT u.id,u.full_name FROM users u JOIN user_roles ur ON ur.user_id=u.id JOIN roles r ON r.id=ur.role_id WHERE r.name='technician' AND u.is_active=TRUE ORDER BY u.full_name`);
    sendJson(res,200,{ok:true,technicians:q.rows});return true;
  }
  const approveScheduleMatch=pathName.match(new RegExp('/admin/requests/([0-9]+)/approve-schedule
  if(req.method==="GET"&&historyMatch){
    const q=await pool.query(`SELECT h.old_status,h.new_status,h.note,h.created_at,u.full_name AS changed_by
      FROM request_status_history h LEFT JOIN users u ON u.id=h.changed_by
      WHERE h.request_id=$1 ORDER BY h.created_at DESC LIMIT 100`,[historyMatch[1]]);
    sendJson(res,200,{ok:true,history:q.rows});return true;
  }
  const adminAttachmentMatch=pathName.match(new RegExp("(?:/api)?/v1/admin/attachments/([0-9a-f-]{36})$","i"));
  if(req.method==="GET"&&adminAttachmentMatch){
    const q=await pool.query("SELECT original_name,mime_type,size_bytes,storage_name FROM request_attachments WHERE id=$1",[adminAttachmentMatch[1]]);
    if(!q.rowCount){sendJson(res,404,{ok:false,error:"فایل پیدا نشد."});return true;}
    const file=q.rows[0],filePath=path.join(uploadDir,file.storage_name);
    if(!fs.existsSync(filePath)){sendJson(res,404,{ok:false,error:"فایل در دسترس نیست."});return true;}
    res.writeHead(200,{"content-type":file.mime_type,"content-length":file.size_bytes,
      "content-disposition":`attachment; filename*=UTF-8''${encodeURIComponent(file.original_name)}`,
      "cache-control":"private, no-store","x-content-type-options":"nosniff"});
    fs.createReadStream(filePath).pipe(res);return true;
  }
  const statusMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/status$"));
  if(req.method==="PUT"&&statusMatch){
    const d=JSON.parse(await readBody(req)||"{}"),allowed=["pending","approved","in_progress","completed","cancelled"];
    if(admin.role==='receptionist'&&!['pending','approved','cancelled'].includes(d.status)){sendJson(res,403,{ok:false,error:'منشی فقط می‌تواند درخواست را تأیید یا لغو کند.'});return true;}
    if(admin.role==='technician'&&!['in_progress','completed'].includes(d.status)){sendJson(res,403,{ok:false,error:'سرویس‌کار فقط می‌تواند وضعیت کار ارجاع‌شده را تغییر دهد.'});return true;}
    if(!allowed.includes(d.status)){sendJson(res,400,{ok:false,error:"وضعیت معتبر نیست."});return true;}
    const client=await pool.connect();
    try{
      await client.query("BEGIN");
      const old=await client.query("SELECT status,assigned_to_user_id,tracking_code FROM service_requests WHERE id=$1 FOR UPDATE",[statusMatch[1]]);
      if(admin.role==='technician'&&String(old.rows[0]?.assigned_to_user_id)!==String(admin.id)){await client.query('ROLLBACK');sendJson(res,403,{ok:false,error:'این درخواست به شما ارجاع نشده است.'});return true;}
      if(!old.rowCount){await client.query("ROLLBACK");sendJson(res,404,{ok:false,error:"درخواست پیدا نشد."});return true;}
      await client.query("UPDATE service_requests SET status=$2,updated_at=NOW() WHERE id=$1",[statusMatch[1],d.status]);
      await client.query("INSERT INTO request_status_history(request_id,old_status,new_status,changed_by,note) VALUES($1,$2,$3,$4,$5)",
        [statusMatch[1],old.rows[0].status,d.status,admin.id,String(d.note||"تغییر از پنل مدیریت").slice(0,1000)]);
      await client.query("COMMIT");await audit('request_status_changed','service_request',Number(statusMatch[1]),{oldStatus:old.rows[0].status,newStatus:d.status,note:String(d.note||'').slice(0,1000),trackingCode:old.rows[0].tracking_code});sendJson(res,200,{ok:true});return true;
    }catch(e){await client.query("ROLLBACK");console.error("Status update:",e.message);sendJson(res,500,{ok:false,error:"تغییر وضعیت انجام نشد."});return true;}
    finally{client.release();}
  }
  const scheduleMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/schedule$"));
  if(req.method==="PUT"&&scheduleMatch){
    if(!canSchedule){sendJson(res,403,{ok:false,error:'سرویس‌کار اجازه تغییر زمان‌بندی را ندارد.'});return true;}
    const d=JSON.parse(await readBody(req)||"{}"),start=d.visitStart?new Date(d.visitStart):null,end=d.visitEnd?new Date(d.visitEnd):null,done=d.completion?new Date(d.completion):null;
    if((start&&!Number.isFinite(start.getTime()))||(end&&!Number.isFinite(end.getTime()))||(done&&!Number.isFinite(done.getTime()))||
      (start&&end&&end<=start)||(done&&start&&done<start)||String(d.duration||"").length>80||String(d.note||"").length>1000){
      sendJson(res,400,{ok:false,error:"زمان‌بندی معتبر نیست."});return true;
    }
    const q=await pool.query(`UPDATE service_requests SET estimated_visit_start=$2,estimated_visit_end=$3,
      estimated_duration=$4,estimated_completion=$5,schedule_note=$6,updated_at=NOW()
      WHERE id=$1 RETURNING tracking_code`,[scheduleMatch[1],start,end,String(d.duration||""),done,String(d.note||"")]);
    if(q.rowCount)await audit('request_schedule_updated','service_request',Number(scheduleMatch[1]),{trackingCode:q.rows[0].tracking_code});
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount),trackingCode:q.rows[0]?.tracking_code});return true;
  }
  if(admin.role!=='owner'&&admin.role!=='admin'&&(pathName.includes('/admin/services')||pathName.includes('/admin/prices'))){sendJson(res,403,{ok:false,error:'به مدیریت خدمات و قیمت‌ها دسترسی ندارید.'});return true;}
  const serviceUpdateMatch=pathName.match(new RegExp("/admin/services/([0-9]+)$"));
  if(req.method==="PUT"&&serviceUpdateMatch){
    const d=JSON.parse(await readBody(req)||"{}");
    const fa=String(d.titleFa||"").trim(),en=String(d.titleEn||"").trim(),desc=String(d.descriptionFa||"").trim();
    if(fa.length<2||fa.length>200||en.length>200||desc.length>2000){sendJson(res,400,{ok:false,error:"اطلاعات خدمت معتبر نیست."});return true;}
    const meta=await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='services'");
    const cols=new Set(meta.rows.map(x=>x.column_name));
    const candidates=[["title_fa",fa],["title",fa],["name",fa],["service_name",fa],["service_title",fa],["label",fa],["title_en",en],["name_en",en],["service_name_en",en],["description_fa",desc],["description",desc],["details",desc],["is_active",d.isActive!==false]];
    const chosen=[];for(const [col,val] of candidates){if(cols.has(col)&&!chosen.some(x=>x[0]===col))chosen.push([col,val]);}
    if(!chosen.length){sendJson(res,400,{ok:false,error:"فیلدی برای ویرایش خدمت پیدا نشد."});return true;}
    const sets=chosen.map((x,i)=>String.fromCharCode(34)+x[0]+String.fromCharCode(34)+"=$"+(i+1)).join(",");
    const vals=chosen.map(x=>x[1]);vals.push(serviceUpdateMatch[1]);
    const q=await pool.query("UPDATE services SET "+sets+" WHERE id=$"+vals.length+" RETURNING id",vals);
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount)});return true;
  }
  if(req.method==="POST"&&pathName.endsWith("/admin/services")){
    const d=JSON.parse(await readBody(req)||"{}");
    const fa=String(d.titleFa||"").trim(),en=String(d.titleEn||"").trim(),desc=String(d.descriptionFa||"").trim();
    if(fa.length<2||fa.length>200||en.length>200||desc.length>2000){
      sendJson(res,400,{ok:false,error:"عنوان فارسی خدمت الزامی است."});return true;
    }
    const meta=await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='services'");
    const cols=new Set(meta.rows.map(x=>x.column_name));
    const candidates=[["title_fa",fa],["title",fa],["name",fa],["service_name",fa],["service_title",fa],["label",fa],
      ["title_en",en],["name_en",en],["service_name_en",en],["description_fa",desc],["description",desc],["details",desc],["is_active",true]];
    const chosen=[],values=[];
    for(const [col,val] of candidates){if(cols.has(col)&&!chosen.some(x=>x[0]===col)){chosen.push([col,val]);values.push(val);}}
    if(!chosen.some(x=>["title_fa","title","name","service_name","service_title","label"].includes(x[0]))){
      sendJson(res,500,{ok:false,error:"ساختار جدول خدمات نیاز به بررسی مدیر فنی دارد."});return true;
    }
    const names=chosen.map(x=>'"'+x[0]+'"').join(",");
    const params=values.map((_,i)=>"$"+(i+1)).join(",");
    const q=await pool.query("INSERT INTO services("+names+") VALUES("+params+") RETURNING id",values);
    sendJson(res,201,{ok:true,serviceId:q.rows[0].id});return true;
  }
  if(req.method==="GET"&&pathName.endsWith("/admin/services")){
    const q=await pool.query("SELECT to_jsonb(s) AS service FROM services s ORDER BY id");
    sendJson(res,200,{ok:true,services:q.rows.map(x=>x.service)});return true;
  }
  const priceUpdateMatch=pathName.match(new RegExp("/admin/prices/([0-9]+)$"));
  if(req.method==="PUT"&&priceUpdateMatch){
    const d=JSON.parse(await readBody(req)||"{}");
    const title=String(d.itemTitle||"").trim();
    const min=d.minPrice===""||d.minPrice==null?null:Number(d.minPrice);
    const max=d.maxPrice===""||d.maxPrice==null?null:Number(d.maxPrice);
    if(!title||title.length>200||(min!==null&&(!Number.isFinite(min)||min<0))||
      (max!==null&&(!Number.isFinite(max)||max<0))||(min!==null&&max!==null&&min>max)){
      sendJson(res,400,{ok:false,error:"اطلاعات قیمت معتبر نیست."});return true;
    }
    const q=await pool.query(
      "UPDATE service_prices SET item_title=$2,min_price=$3,max_price=$4,currency=$5,note=$6,updated_at=NOW() WHERE id=$1 RETURNING id",
      [priceUpdateMatch[1],title,min,max,String(d.currency||"IRR").slice(0,10),String(d.note||"").slice(0,1000)]
    );
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount),priceId:q.rows[0]?.id});return true;
  }
  if(req.method==="GET"&&pathName.endsWith("/admin/prices")){
    const q=await pool.query("SELECT * FROM service_prices ORDER BY updated_at DESC");
    sendJson(res,200,{ok:true,prices:q.rows});return true;
  }
  if(req.method==="POST"&&pathName.endsWith("/admin/prices")){
    const d=JSON.parse(await readBody(req)||"{}"),title=String(d.itemTitle||"").trim();
    const min=d.minPrice===""||d.minPrice==null?null:Number(d.minPrice),max=d.maxPrice===""||d.maxPrice==null?null:Number(d.maxPrice);
    if(!Number.isInteger(Number(d.serviceId))||!title||title.length>200||(min!==null&&(!Number.isFinite(min)||min<0))||
      (max!==null&&(!Number.isFinite(max)||max<0))||(min!==null&&max!==null&&min>max)){
      sendJson(res,400,{ok:false,error:"اطلاعات قیمت معتبر نیست."});return true;
    }
    const q=await pool.query("INSERT INTO service_prices(service_id,item_title,min_price,max_price,currency,note) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",
      [Number(d.serviceId),title,min,max,String(d.currency||"IRR").slice(0,10),String(d.note||"").slice(0,1000)]);
    sendJson(res,201,{ok:true,price:q.rows[0]});return true;
  }
  sendJson(res,404,{ok:false,error:"مسیر مدیریت پیدا نشد."});return true;
}

async function handleTelegramUpdate(update) {
  const message = update && update.message;
  if (!message || !message.chat) return;
  const chatId = String(message.chat.id);
  const command = String(message.text || "").trim();
  let role = chatId === String(OWNER_CHAT_ID || "") ? "owner" : null;
  if (!role) {
    const access = await pool.query(
      "SELECT role FROM telegram_users WHERE chat_id=$1 AND is_active=TRUE LIMIT 1",
      [chatId]
    );
    role = access.rows[0]?.role || null;
  }
  if (!role) {
    await telegram("sendMessage", { chat_id: chatId, text: "این ربات خصوصی نوآوران سرویس است و شما هنوز دسترسی ندارید." });
    return;
  }
  if (command === "/start" || command === "/help") {
    await telegram("sendMessage", {
      chat_id: chatId,
      text: "ربات نوآوران سرویس متصل است.\n/status - وضعیت اتصال\n/id - شناسه تلگرام\n/schedule - ثبت زمان مراجعه\n/users - فهرست کاربران (مالک)\n/adduser - افزودن کاربر (مالک)\n/removeuser - حذف دسترسی (مالک)\n/role - تغییر نقش (مالک)\n/adminsetup - ساخت کد پنل مدیریت (مالک)"
    });
  } else if (command === "/status") {
    const result = await pool.query("SELECT COUNT(*)::int AS total FROM service_requests");
    await telegram("sendMessage", {
      chat_id: chatId,
      text: `اتصال برقرار است.\nتعداد درخواست‌های ثبت‌شده: ${result.rows[0].total}`
    });
  } else if (command === "/adminsetup" && role === "owner") {
    const setupToken = crypto.randomBytes(24).toString("base64url");
    const setupHash = crypto.createHash("sha256").update(setupToken).digest("hex");
    await pool.query("INSERT INTO admin_setup_tokens(token_hash,expires_at) VALUES($1,NOW()+INTERVAL '15 minutes')",[setupHash]);
    await telegram("sendMessage",{chat_id:chatId,text:`کد یک‌بارمصرف راه‌اندازی پنل مدیریت (اعتبار ۱۵ دقیقه):\n${setupToken}\n\nاین کد را محرمانه نگه دارید.`});
  } else if (command === "/users" && role === "owner") {
    const result = await pool.query("SELECT chat_id,display_name,role,is_active FROM telegram_users ORDER BY created_at DESC LIMIT 100");
    const rows = result.rows.map(u => `${u.chat_id} — ${u.display_name || "بدون نام"} — ${u.role} — ${u.is_active ? "فعال" : "غیرفعال"}`);
    await telegram("sendMessage", { chat_id: chatId, text: rows.length ? "کاربران ربات:\n" + rows.join("\n") : "هنوز کاربری اضافه نشده است." });
  } else if (command.startsWith("/adduser ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length >= 3 && /^-?\d+$/.test(parts[1]) && ["admin","technician","viewer"].includes(parts[2]) ? [command,parts[1],parts[2],parts.slice(3).join(" ")] : null;
    if (!m) await telegram("sendMessage", { chat_id: chatId, text: "فرمت: /adduser شناسه admin|technician|viewer نام" });
    else {
      await pool.query(`INSERT INTO telegram_users(chat_id,display_name,role,is_active)
        VALUES($1,$2,$3,TRUE) ON CONFLICT(chat_id) DO UPDATE
        SET display_name=EXCLUDED.display_name,role=EXCLUDED.role,is_active=TRUE`,
        [m[1],m[3].slice(0,150)||null,m[2]]);
      await telegram("sendMessage", { chat_id: chatId, text: `دسترسی ${m[1]} با نقش ${m[2]} فعال شد.` });
    }
  } else if (command.startsWith("/removeuser ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length === 2 && /^-?\d+$/.test(parts[1]) ? [command,parts[1]] : null;
    if (!m || m[1] === chatId || m[1] === String(OWNER_CHAT_ID)) {
      await telegram("sendMessage", { chat_id: chatId, text: "شناسه کاربر معتبر نیست یا حذف مالک مجاز نیست." });
    } else {
      const result = await pool.query("UPDATE telegram_users SET is_active=FALSE WHERE chat_id=$1 RETURNING chat_id",[m[1]]);
      await telegram("sendMessage", { chat_id: chatId, text: result.rowCount ? `دسترسی ${m[1]} غیرفعال شد.` : "کاربر پیدا نشد." });
    }
  } else if (command.startsWith("/role ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length === 3 && /^-?\d+$/.test(parts[1]) && ["admin","technician","viewer"].includes(parts[2]) ? [command,parts[1],parts[2]] : null;
    if (!m || m[1] === String(OWNER_CHAT_ID)) {
      await telegram("sendMessage", { chat_id: chatId, text: "فرمت: /role شناسه admin|technician|viewer" });
    } else {
      const result = await pool.query("UPDATE telegram_users SET role=$2 WHERE chat_id=$1 AND is_active=TRUE RETURNING chat_id",[m[1],m[2]]);
      await telegram("sendMessage", { chat_id: chatId, text: result.rowCount ? `نقش ${m[1]} به ${m[2]} تغییر کرد.` : "کاربر فعال پیدا نشد." });
    }
  } else if (command === "/id") {
    await telegram("sendMessage", { chat_id: chatId, text: `شناسه تلگرام شما: ${chatId}` });
  } else if (command.startsWith("/schedule ") && ["owner","admin","technician"].includes(role)) {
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
        ? `زمان‌بندی درخواست ${updated.rows[0].tracking_code} ثبت شد.\nمراجعه: ${visitStart} تا ${visitEnd}\nمدت تخمینی: ${duration}\nاتمام تقریبی: ${completion}\nتوضیح: ${note}`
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
  if (!requestOriginAllowed(req)) return sendJson(res,403,{ok:false,error:"Origin not allowed."});
  if (!checkRateLimit(req,"public-request",10,60*60*1000)) return sendJson(res,429,{ok:false,error:"تعداد درخواست‌ها زیاد است. یک ساعت بعد دوباره تلاش کنید."});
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
    const signedInCustomer = await authenticateCustomer(req);
    let customerId;
    if (signedInCustomer) {
      const updatedCustomer = await client.query(
        "UPDATE customers SET full_name=$1, city=$2 WHERE id=$3 RETURNING id",
        [name, city || "", signedInCustomer.customer_id]
      );
      if (!updatedCustomer.rowCount) throw new Error("حساب مشتری پیدا نشد.");
      customerId = updatedCustomer.rows[0].id;
    } else {
      const customerResult = await client.query(
        `INSERT INTO customers(full_name, phone, city, address)
         VALUES($1, $2, $3, '')
         RETURNING id`,
        [name, phone, city || ""]
      );
      customerId = customerResult.rows[0].id;
    }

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
        `SELECT
          to_regclass('public.services') IS NOT NULL AS services,
          to_regclass('public.service_requests') IS NOT NULL AS service_requests,
          to_regclass('public.request_attachments') IS NOT NULL AS request_attachments,
          to_regclass('public.customer_accounts') IS NOT NULL AS customer_accounts,
          to_regclass('public.admin_setup_tokens') IS NOT NULL AS admin_setup_tokens,
          to_regclass('public.auth_sessions') IS NOT NULL AS auth_sessions,
          to_regclass('public.admin_sessions') IS NOT NULL AS admin_sessions`
      );
      const checks = schema.rows[0] || {};
      schemaReady = Object.values(checks).every(Boolean);
      return sendJson(res,200,{
        ok:true,service:"Noavaran Service API",database,schemaReady,
        schemaChecks:checks,
        initialization:databaseInitialized?"complete":(databaseInitError?"failed":"running"),
        initializationError:databaseInitError,
        telegramConfigured:Boolean(BOT_TOKEN && OWNER_CHAT_ID)
      });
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

  if (req.method==="GET" && pathName.endsWith("/v1/services")) {
    try {
      const result=await pool.query("SELECT to_jsonb(s) AS service FROM services s WHERE COALESCE((to_jsonb(s)->>'is_active')::boolean,TRUE)=TRUE ORDER BY id");
      return sendJson(res,200,{ok:true,services:result.rows.map(row=>row.service)});
    } catch(err) {
      console.error("Public services failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت خدمات انجام نشد."});
    }
  }
  if (req.method==="GET" && pathName.endsWith("/v1/prices")) {
    try {
      const result=await pool.query(`SELECT p.id,p.service_id,p.item_title,p.min_price,p.max_price,p.currency,p.note,
        COALESCE(to_jsonb(s)->>'title_fa',to_jsonb(s)->>'title',to_jsonb(s)->>'name',to_jsonb(s)->>'service_name') AS service_title
        FROM service_prices p LEFT JOIN services s ON s.id=p.service_id
        WHERE COALESCE(p.is_active,TRUE)=TRUE ORDER BY p.updated_at DESC`);
      return sendJson(res,200,{ok:true,prices:result.rows});
    } catch(err) {
      console.error("Public prices failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت قیمت‌ها انجام نشد."});
    }
  }

  try {
    if (await handleAdminRoutes(req, res, pathName)) return;
    if (await handleCustomerAuth(req, res, pathName)) return;
  } catch (err) {
    console.error("Customer API failed:", err.message);
    return sendJson(res, 500, { ok: false, error: "خطای داخلی سرور." });
  }

  // cPanel Passenger may strip the /api mount prefix, so match both forms.
  const attachmentMatch = pathName.match(new RegExp("(?:/api)?/v1/attachments/([0-9a-f-]{36})$","i"));
  if (req.method === "GET" && attachmentMatch) {
    try {
      const customer = await authenticateCustomer(req);
      if (!customer) return sendJson(res,401,{ok:false,error:"برای دریافت فایل وارد حساب کاربری شوید."});
      const result = await pool.query(
        `SELECT a.original_name,a.mime_type,a.size_bytes,a.storage_name
         FROM request_attachments a
         JOIN service_requests r ON r.id=a.request_id
         WHERE a.id=$1 AND r.customer_id=$2 LIMIT 1`,
        [attachmentMatch[1],customer.customer_id]
      );
      if (!result.rowCount) return sendJson(res,404,{ok:false,error:"فایل پیدا نشد."});
      const file=result.rows[0],filePath=path.join(uploadDir,file.storage_name);
      if (!fs.existsSync(filePath)) return sendJson(res,404,{ok:false,error:"فایل در دسترس نیست."});
      res.writeHead(200,{
        "content-type":file.mime_type,
        "content-length":file.size_bytes,
        "content-disposition":`attachment; filename*=UTF-8''${encodeURIComponent(file.original_name)}`,
        "cache-control":"private, no-store",
        "x-content-type-options":"nosniff",
        "access-control-allow-origin":PUBLIC_BASE_URL,
        "vary":"Origin"
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    } catch(err) {
      console.error("Attachment download failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت فایل انجام نشد."});
    }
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

async function configureTelegramWebhook() {
  if (!BOT_TOKEN || !WEBHOOK_SECRET || !PUBLIC_BASE_URL || !databaseInitialized) return;
  try {
    await telegram("setMyCommands", {
      commands: [
        { command: "start", description: "شروع و نمایش راهنما" },
        { command: "help", description: "راهنمای ربات" },
        { command: "status", description: "وضعیت اتصال و تعداد درخواست‌ها" },
        { command: "id", description: "نمایش شناسه تلگرام من" },
        { command: "schedule", description: "راهنمای زمان‌بندی مراجعه" },
        { command: "users", description: "فهرست کاربران (ویژه مالک)" },
        { command: "adduser", description: "افزودن کاربر (ویژه مالک)" },
        { command: "removeuser", description: "حذف دسترسی کاربر (ویژه مالک)" },
        { command: "role", description: "تغییر نقش کاربر (ویژه مالک)" },
        { command: "adminsetup", description: "کد ورود پنل مدیریت (ویژه مالک)" }
      ]
    });
    await telegram("setChatMenuButton", { menu_button: { type: "commands" } });
    await telegram("setWebhook", {
      url: `${PUBLIC_BASE_URL}/api/telegram/webhook`,
      secret_token: WEBHOOK_SECRET,
      allowed_updates: ["message"]
    });
    const info = await telegram("getWebhookInfo");
    console.log("TELEGRAM_WEBHOOK_CONFIGURED", JSON.stringify({
      urlConfigured: Boolean(info.result && info.result.url),
      pendingUpdates: info.result?.pending_update_count || 0,
      lastErrorDate: info.result?.last_error_date || null,
      lastErrorMessage: info.result?.last_error_message || null
    }));
  } catch (err) {
    console.error("Telegram webhook setup failed:", err.message);
  }
}

server.listen(PORT, "0.0.0.0", async () => {
  console.log(`Noavaran Service API listening on port ${PORT}`);
  try {
    await initializeDatabase();
    await configureTelegramWebhook();
  } catch (err) {
    databaseInitError = String(err.message || err).slice(0,500);
    console.error("Startup initialization failed:", err.message);
  }
});

// Retry webhook registration periodically so DNS/SSL recovery does not require
// a manual Node application restart.
const webhookRetryTimer = setInterval(() => {
  configureTelegramWebhook().catch(err => console.error("Webhook retry failed:", err.message));
}, 5 * 60 * 1000);
if (webhookRetryTimer.unref) webhookRetryTimer.unref();

process.on("SIGTERM", async () => {
  await pool.end();
  process.exit(0);
});));
  if(req.method==='DELETE'&&staffDeleteMatch){
    if(!isOwner){sendJson(res,403,{ok:false,error:'فقط مدیر اصلی می‌تواند کاربر را حذف کند.'});return true;}
    const id=Number(staffDeleteMatch[1]);
    const q=await pool.query(`UPDATE users u SET is_active=FALSE,updated_at=NOW() WHERE u.id=$1
      AND EXISTS(SELECT 1 FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE ur.user_id=u.id AND r.name IN ('receptionist','technician')) RETURNING id,full_name`,[id]);
    if(q.rowCount){await pool.query('UPDATE admin_sessions SET revoked_at=NOW() WHERE user_id=$1 AND revoked_at IS NULL',[id]);await audit('staff_deactivated','user',id,{name:q.rows[0].full_name});}
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount)});return true;
  }
  if(req.method==='GET'&&pathName.endsWith('/admin/reports')){
    if(!isOwner){sendJson(res,403,{ok:false,error:'فقط مدیر اصلی گزارش فعالیت‌ها را می‌بیند.'});return true;}
    const q=await pool.query(`SELECT a.id,a.action,a.entity_type,a.entity_id,a.details,a.created_at,u.full_name AS actor_name
      FROM audit_logs a LEFT JOIN users u ON u.id=a.actor_user_id ORDER BY a.created_at DESC LIMIT 300`);
    sendJson(res,200,{ok:true,reports:q.rows});return true;
  }
  const assignMatch=pathName.match(new RegExp('/admin/requests/([0-9]+)/assign
  if(req.method==="GET"&&historyMatch){
    const q=await pool.query(`SELECT h.old_status,h.new_status,h.note,h.created_at,u.full_name AS changed_by
      FROM request_status_history h LEFT JOIN users u ON u.id=h.changed_by
      WHERE h.request_id=$1 ORDER BY h.created_at DESC LIMIT 100`,[historyMatch[1]]);
    sendJson(res,200,{ok:true,history:q.rows});return true;
  }
  const adminAttachmentMatch=pathName.match(new RegExp("(?:/api)?/v1/admin/attachments/([0-9a-f-]{36})$","i"));
  if(req.method==="GET"&&adminAttachmentMatch){
    const q=await pool.query("SELECT original_name,mime_type,size_bytes,storage_name FROM request_attachments WHERE id=$1",[adminAttachmentMatch[1]]);
    if(!q.rowCount){sendJson(res,404,{ok:false,error:"فایل پیدا نشد."});return true;}
    const file=q.rows[0],filePath=path.join(uploadDir,file.storage_name);
    if(!fs.existsSync(filePath)){sendJson(res,404,{ok:false,error:"فایل در دسترس نیست."});return true;}
    res.writeHead(200,{"content-type":file.mime_type,"content-length":file.size_bytes,
      "content-disposition":`attachment; filename*=UTF-8''${encodeURIComponent(file.original_name)}`,
      "cache-control":"private, no-store","x-content-type-options":"nosniff"});
    fs.createReadStream(filePath).pipe(res);return true;
  }
  const statusMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/status$"));
  if(req.method==="PUT"&&statusMatch){
    const d=JSON.parse(await readBody(req)||"{}"),allowed=["pending","approved","in_progress","completed","cancelled"];
    if(!allowed.includes(d.status)){sendJson(res,400,{ok:false,error:"وضعیت معتبر نیست."});return true;}
    const client=await pool.connect();
    try{
      await client.query("BEGIN");
      const old=await client.query("SELECT status FROM service_requests WHERE id=$1 FOR UPDATE",[statusMatch[1]]);
      if(!old.rowCount){await client.query("ROLLBACK");sendJson(res,404,{ok:false,error:"درخواست پیدا نشد."});return true;}
      await client.query("UPDATE service_requests SET status=$2,updated_at=NOW() WHERE id=$1",[statusMatch[1],d.status]);
      await client.query("INSERT INTO request_status_history(request_id,old_status,new_status,changed_by,note) VALUES($1,$2,$3,$4,$5)",
        [statusMatch[1],old.rows[0].status,d.status,admin.id,String(d.note||"تغییر از پنل مدیریت").slice(0,1000)]);
      await client.query("COMMIT");sendJson(res,200,{ok:true});return true;
    }catch(e){await client.query("ROLLBACK");console.error("Status update:",e.message);sendJson(res,500,{ok:false,error:"تغییر وضعیت انجام نشد."});return true;}
    finally{client.release();}
  }
  const scheduleMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/schedule$"));
  if(req.method==="PUT"&&scheduleMatch){
    const d=JSON.parse(await readBody(req)||"{}"),start=d.visitStart?new Date(d.visitStart):null,end=d.visitEnd?new Date(d.visitEnd):null,done=d.completion?new Date(d.completion):null;
    if((start&&!Number.isFinite(start.getTime()))||(end&&!Number.isFinite(end.getTime()))||(done&&!Number.isFinite(done.getTime()))||
      (start&&end&&end<=start)||(done&&start&&done<start)||String(d.duration||"").length>80||String(d.note||"").length>1000){
      sendJson(res,400,{ok:false,error:"زمان‌بندی معتبر نیست."});return true;
    }
    const q=await pool.query(`UPDATE service_requests SET estimated_visit_start=$2,estimated_visit_end=$3,
      estimated_duration=$4,estimated_completion=$5,schedule_note=$6,updated_at=NOW()
      WHERE id=$1 RETURNING tracking_code`,[scheduleMatch[1],start,end,String(d.duration||""),done,String(d.note||"")]);
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount),trackingCode:q.rows[0]?.tracking_code});return true;
  }
  const serviceUpdateMatch=pathName.match(new RegExp("/admin/services/([0-9]+)$"));
  if(req.method==="PUT"&&serviceUpdateMatch){
    const d=JSON.parse(await readBody(req)||"{}");
    const fa=String(d.titleFa||"").trim(),en=String(d.titleEn||"").trim(),desc=String(d.descriptionFa||"").trim();
    if(fa.length<2||fa.length>200||en.length>200||desc.length>2000){sendJson(res,400,{ok:false,error:"اطلاعات خدمت معتبر نیست."});return true;}
    const meta=await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='services'");
    const cols=new Set(meta.rows.map(x=>x.column_name));
    const candidates=[["title_fa",fa],["title",fa],["name",fa],["service_name",fa],["service_title",fa],["label",fa],["title_en",en],["name_en",en],["service_name_en",en],["description_fa",desc],["description",desc],["details",desc],["is_active",d.isActive!==false]];
    const chosen=[];for(const [col,val] of candidates){if(cols.has(col)&&!chosen.some(x=>x[0]===col))chosen.push([col,val]);}
    if(!chosen.length){sendJson(res,400,{ok:false,error:"فیلدی برای ویرایش خدمت پیدا نشد."});return true;}
    const sets=chosen.map((x,i)=>String.fromCharCode(34)+x[0]+String.fromCharCode(34)+"=$"+(i+1)).join(",");
    const vals=chosen.map(x=>x[1]);vals.push(serviceUpdateMatch[1]);
    const q=await pool.query("UPDATE services SET "+sets+" WHERE id=$"+vals.length+" RETURNING id",vals);
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount)});return true;
  }
  if(req.method==="POST"&&pathName.endsWith("/admin/services")){
    const d=JSON.parse(await readBody(req)||"{}");
    const fa=String(d.titleFa||"").trim(),en=String(d.titleEn||"").trim(),desc=String(d.descriptionFa||"").trim();
    if(fa.length<2||fa.length>200||en.length>200||desc.length>2000){
      sendJson(res,400,{ok:false,error:"عنوان فارسی خدمت الزامی است."});return true;
    }
    const meta=await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='services'");
    const cols=new Set(meta.rows.map(x=>x.column_name));
    const candidates=[["title_fa",fa],["title",fa],["name",fa],["service_name",fa],["service_title",fa],["label",fa],
      ["title_en",en],["name_en",en],["service_name_en",en],["description_fa",desc],["description",desc],["details",desc],["is_active",true]];
    const chosen=[],values=[];
    for(const [col,val] of candidates){if(cols.has(col)&&!chosen.some(x=>x[0]===col)){chosen.push([col,val]);values.push(val);}}
    if(!chosen.some(x=>["title_fa","title","name","service_name","service_title","label"].includes(x[0]))){
      sendJson(res,500,{ok:false,error:"ساختار جدول خدمات نیاز به بررسی مدیر فنی دارد."});return true;
    }
    const names=chosen.map(x=>'"'+x[0]+'"').join(",");
    const params=values.map((_,i)=>"$"+(i+1)).join(",");
    const q=await pool.query("INSERT INTO services("+names+") VALUES("+params+") RETURNING id",values);
    sendJson(res,201,{ok:true,serviceId:q.rows[0].id});return true;
  }
  if(req.method==="GET"&&pathName.endsWith("/admin/services")){
    const q=await pool.query("SELECT to_jsonb(s) AS service FROM services s ORDER BY id");
    sendJson(res,200,{ok:true,services:q.rows.map(x=>x.service)});return true;
  }
  const priceUpdateMatch=pathName.match(new RegExp("/admin/prices/([0-9]+)$"));
  if(req.method==="PUT"&&priceUpdateMatch){
    const d=JSON.parse(await readBody(req)||"{}");
    const title=String(d.itemTitle||"").trim();
    const min=d.minPrice===""||d.minPrice==null?null:Number(d.minPrice);
    const max=d.maxPrice===""||d.maxPrice==null?null:Number(d.maxPrice);
    if(!title||title.length>200||(min!==null&&(!Number.isFinite(min)||min<0))||
      (max!==null&&(!Number.isFinite(max)||max<0))||(min!==null&&max!==null&&min>max)){
      sendJson(res,400,{ok:false,error:"اطلاعات قیمت معتبر نیست."});return true;
    }
    const q=await pool.query(
      "UPDATE service_prices SET item_title=$2,min_price=$3,max_price=$4,currency=$5,note=$6,updated_at=NOW() WHERE id=$1 RETURNING id",
      [priceUpdateMatch[1],title,min,max,String(d.currency||"IRR").slice(0,10),String(d.note||"").slice(0,1000)]
    );
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount),priceId:q.rows[0]?.id});return true;
  }
  if(req.method==="GET"&&pathName.endsWith("/admin/prices")){
    const q=await pool.query("SELECT * FROM service_prices ORDER BY updated_at DESC");
    sendJson(res,200,{ok:true,prices:q.rows});return true;
  }
  if(req.method==="POST"&&pathName.endsWith("/admin/prices")){
    const d=JSON.parse(await readBody(req)||"{}"),title=String(d.itemTitle||"").trim();
    const min=d.minPrice===""||d.minPrice==null?null:Number(d.minPrice),max=d.maxPrice===""||d.maxPrice==null?null:Number(d.maxPrice);
    if(!Number.isInteger(Number(d.serviceId))||!title||title.length>200||(min!==null&&(!Number.isFinite(min)||min<0))||
      (max!==null&&(!Number.isFinite(max)||max<0))||(min!==null&&max!==null&&min>max)){
      sendJson(res,400,{ok:false,error:"اطلاعات قیمت معتبر نیست."});return true;
    }
    const q=await pool.query("INSERT INTO service_prices(service_id,item_title,min_price,max_price,currency,note) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",
      [Number(d.serviceId),title,min,max,String(d.currency||"IRR").slice(0,10),String(d.note||"").slice(0,1000)]);
    sendJson(res,201,{ok:true,price:q.rows[0]});return true;
  }
  sendJson(res,404,{ok:false,error:"مسیر مدیریت پیدا نشد."});return true;
}

async function handleTelegramUpdate(update) {
  const message = update && update.message;
  if (!message || !message.chat) return;
  const chatId = String(message.chat.id);
  const command = String(message.text || "").trim();
  let role = chatId === String(OWNER_CHAT_ID || "") ? "owner" : null;
  if (!role) {
    const access = await pool.query(
      "SELECT role FROM telegram_users WHERE chat_id=$1 AND is_active=TRUE LIMIT 1",
      [chatId]
    );
    role = access.rows[0]?.role || null;
  }
  if (!role) {
    await telegram("sendMessage", { chat_id: chatId, text: "این ربات خصوصی نوآوران سرویس است و شما هنوز دسترسی ندارید." });
    return;
  }
  if (command === "/start" || command === "/help") {
    await telegram("sendMessage", {
      chat_id: chatId,
      text: "ربات نوآوران سرویس متصل است.\n/status - وضعیت اتصال\n/id - شناسه تلگرام\n/schedule - ثبت زمان مراجعه\n/users - فهرست کاربران (مالک)\n/adduser - افزودن کاربر (مالک)\n/removeuser - حذف دسترسی (مالک)\n/role - تغییر نقش (مالک)\n/adminsetup - ساخت کد پنل مدیریت (مالک)"
    });
  } else if (command === "/status") {
    const result = await pool.query("SELECT COUNT(*)::int AS total FROM service_requests");
    await telegram("sendMessage", {
      chat_id: chatId,
      text: `اتصال برقرار است.\nتعداد درخواست‌های ثبت‌شده: ${result.rows[0].total}`
    });
  } else if (command === "/adminsetup" && role === "owner") {
    const setupToken = crypto.randomBytes(24).toString("base64url");
    const setupHash = crypto.createHash("sha256").update(setupToken).digest("hex");
    await pool.query("INSERT INTO admin_setup_tokens(token_hash,expires_at) VALUES($1,NOW()+INTERVAL '15 minutes')",[setupHash]);
    await telegram("sendMessage",{chat_id:chatId,text:`کد یک‌بارمصرف راه‌اندازی پنل مدیریت (اعتبار ۱۵ دقیقه):\n${setupToken}\n\nاین کد را محرمانه نگه دارید.`});
  } else if (command === "/users" && role === "owner") {
    const result = await pool.query("SELECT chat_id,display_name,role,is_active FROM telegram_users ORDER BY created_at DESC LIMIT 100");
    const rows = result.rows.map(u => `${u.chat_id} — ${u.display_name || "بدون نام"} — ${u.role} — ${u.is_active ? "فعال" : "غیرفعال"}`);
    await telegram("sendMessage", { chat_id: chatId, text: rows.length ? "کاربران ربات:\n" + rows.join("\n") : "هنوز کاربری اضافه نشده است." });
  } else if (command.startsWith("/adduser ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length >= 3 && /^-?\d+$/.test(parts[1]) && ["admin","technician","viewer"].includes(parts[2]) ? [command,parts[1],parts[2],parts.slice(3).join(" ")] : null;
    if (!m) await telegram("sendMessage", { chat_id: chatId, text: "فرمت: /adduser شناسه admin|technician|viewer نام" });
    else {
      await pool.query(`INSERT INTO telegram_users(chat_id,display_name,role,is_active)
        VALUES($1,$2,$3,TRUE) ON CONFLICT(chat_id) DO UPDATE
        SET display_name=EXCLUDED.display_name,role=EXCLUDED.role,is_active=TRUE`,
        [m[1],m[3].slice(0,150)||null,m[2]]);
      await telegram("sendMessage", { chat_id: chatId, text: `دسترسی ${m[1]} با نقش ${m[2]} فعال شد.` });
    }
  } else if (command.startsWith("/removeuser ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length === 2 && /^-?\d+$/.test(parts[1]) ? [command,parts[1]] : null;
    if (!m || m[1] === chatId || m[1] === String(OWNER_CHAT_ID)) {
      await telegram("sendMessage", { chat_id: chatId, text: "شناسه کاربر معتبر نیست یا حذف مالک مجاز نیست." });
    } else {
      const result = await pool.query("UPDATE telegram_users SET is_active=FALSE WHERE chat_id=$1 RETURNING chat_id",[m[1]]);
      await telegram("sendMessage", { chat_id: chatId, text: result.rowCount ? `دسترسی ${m[1]} غیرفعال شد.` : "کاربر پیدا نشد." });
    }
  } else if (command.startsWith("/role ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length === 3 && /^-?\d+$/.test(parts[1]) && ["admin","technician","viewer"].includes(parts[2]) ? [command,parts[1],parts[2]] : null;
    if (!m || m[1] === String(OWNER_CHAT_ID)) {
      await telegram("sendMessage", { chat_id: chatId, text: "فرمت: /role شناسه admin|technician|viewer" });
    } else {
      const result = await pool.query("UPDATE telegram_users SET role=$2 WHERE chat_id=$1 AND is_active=TRUE RETURNING chat_id",[m[1],m[2]]);
      await telegram("sendMessage", { chat_id: chatId, text: result.rowCount ? `نقش ${m[1]} به ${m[2]} تغییر کرد.` : "کاربر فعال پیدا نشد." });
    }
  } else if (command === "/id") {
    await telegram("sendMessage", { chat_id: chatId, text: `شناسه تلگرام شما: ${chatId}` });
  } else if (command.startsWith("/schedule ") && ["owner","admin","technician"].includes(role)) {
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
        ? `زمان‌بندی درخواست ${updated.rows[0].tracking_code} ثبت شد.\nمراجعه: ${visitStart} تا ${visitEnd}\nمدت تخمینی: ${duration}\nاتمام تقریبی: ${completion}\nتوضیح: ${note}`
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
  if (!requestOriginAllowed(req)) return sendJson(res,403,{ok:false,error:"Origin not allowed."});
  if (!checkRateLimit(req,"public-request",10,60*60*1000)) return sendJson(res,429,{ok:false,error:"تعداد درخواست‌ها زیاد است. یک ساعت بعد دوباره تلاش کنید."});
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
    const signedInCustomer = await authenticateCustomer(req);
    let customerId;
    if (signedInCustomer) {
      const updatedCustomer = await client.query(
        "UPDATE customers SET full_name=$1, city=$2 WHERE id=$3 RETURNING id",
        [name, city || "", signedInCustomer.customer_id]
      );
      if (!updatedCustomer.rowCount) throw new Error("حساب مشتری پیدا نشد.");
      customerId = updatedCustomer.rows[0].id;
    } else {
      const customerResult = await client.query(
        `INSERT INTO customers(full_name, phone, city, address)
         VALUES($1, $2, $3, '')
         RETURNING id`,
        [name, phone, city || ""]
      );
      customerId = customerResult.rows[0].id;
    }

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
        `SELECT
          to_regclass('public.services') IS NOT NULL AS services,
          to_regclass('public.service_requests') IS NOT NULL AS service_requests,
          to_regclass('public.request_attachments') IS NOT NULL AS request_attachments,
          to_regclass('public.customer_accounts') IS NOT NULL AS customer_accounts,
          to_regclass('public.admin_setup_tokens') IS NOT NULL AS admin_setup_tokens,
          to_regclass('public.auth_sessions') IS NOT NULL AS auth_sessions,
          to_regclass('public.admin_sessions') IS NOT NULL AS admin_sessions`
      );
      const checks = schema.rows[0] || {};
      schemaReady = Object.values(checks).every(Boolean);
      return sendJson(res,200,{
        ok:true,service:"Noavaran Service API",database,schemaReady,
        schemaChecks:checks,
        initialization:databaseInitialized?"complete":(databaseInitError?"failed":"running"),
        initializationError:databaseInitError,
        telegramConfigured:Boolean(BOT_TOKEN && OWNER_CHAT_ID)
      });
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

  if (req.method==="GET" && pathName.endsWith("/v1/services")) {
    try {
      const result=await pool.query("SELECT to_jsonb(s) AS service FROM services s WHERE COALESCE((to_jsonb(s)->>'is_active')::boolean,TRUE)=TRUE ORDER BY id");
      return sendJson(res,200,{ok:true,services:result.rows.map(row=>row.service)});
    } catch(err) {
      console.error("Public services failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت خدمات انجام نشد."});
    }
  }
  if (req.method==="GET" && pathName.endsWith("/v1/prices")) {
    try {
      const result=await pool.query(`SELECT p.id,p.service_id,p.item_title,p.min_price,p.max_price,p.currency,p.note,
        COALESCE(to_jsonb(s)->>'title_fa',to_jsonb(s)->>'title',to_jsonb(s)->>'name',to_jsonb(s)->>'service_name') AS service_title
        FROM service_prices p LEFT JOIN services s ON s.id=p.service_id
        WHERE COALESCE(p.is_active,TRUE)=TRUE ORDER BY p.updated_at DESC`);
      return sendJson(res,200,{ok:true,prices:result.rows});
    } catch(err) {
      console.error("Public prices failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت قیمت‌ها انجام نشد."});
    }
  }

  try {
    if (await handleAdminRoutes(req, res, pathName)) return;
    if (await handleCustomerAuth(req, res, pathName)) return;
  } catch (err) {
    console.error("Customer API failed:", err.message);
    return sendJson(res, 500, { ok: false, error: "خطای داخلی سرور." });
  }

  // cPanel Passenger may strip the /api mount prefix, so match both forms.
  const attachmentMatch = pathName.match(new RegExp("(?:/api)?/v1/attachments/([0-9a-f-]{36})$","i"));
  if (req.method === "GET" && attachmentMatch) {
    try {
      const customer = await authenticateCustomer(req);
      if (!customer) return sendJson(res,401,{ok:false,error:"برای دریافت فایل وارد حساب کاربری شوید."});
      const result = await pool.query(
        `SELECT a.original_name,a.mime_type,a.size_bytes,a.storage_name
         FROM request_attachments a
         JOIN service_requests r ON r.id=a.request_id
         WHERE a.id=$1 AND r.customer_id=$2 LIMIT 1`,
        [attachmentMatch[1],customer.customer_id]
      );
      if (!result.rowCount) return sendJson(res,404,{ok:false,error:"فایل پیدا نشد."});
      const file=result.rows[0],filePath=path.join(uploadDir,file.storage_name);
      if (!fs.existsSync(filePath)) return sendJson(res,404,{ok:false,error:"فایل در دسترس نیست."});
      res.writeHead(200,{
        "content-type":file.mime_type,
        "content-length":file.size_bytes,
        "content-disposition":`attachment; filename*=UTF-8''${encodeURIComponent(file.original_name)}`,
        "cache-control":"private, no-store",
        "x-content-type-options":"nosniff",
        "access-control-allow-origin":PUBLIC_BASE_URL,
        "vary":"Origin"
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    } catch(err) {
      console.error("Attachment download failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت فایل انجام نشد."});
    }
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

async function configureTelegramWebhook() {
  if (!BOT_TOKEN || !WEBHOOK_SECRET || !PUBLIC_BASE_URL || !databaseInitialized) return;
  try {
    await telegram("setMyCommands", {
      commands: [
        { command: "start", description: "شروع و نمایش راهنما" },
        { command: "help", description: "راهنمای ربات" },
        { command: "status", description: "وضعیت اتصال و تعداد درخواست‌ها" },
        { command: "id", description: "نمایش شناسه تلگرام من" },
        { command: "schedule", description: "راهنمای زمان‌بندی مراجعه" },
        { command: "users", description: "فهرست کاربران (ویژه مالک)" },
        { command: "adduser", description: "افزودن کاربر (ویژه مالک)" },
        { command: "removeuser", description: "حذف دسترسی کاربر (ویژه مالک)" },
        { command: "role", description: "تغییر نقش کاربر (ویژه مالک)" },
        { command: "adminsetup", description: "کد ورود پنل مدیریت (ویژه مالک)" }
      ]
    });
    await telegram("setChatMenuButton", { menu_button: { type: "commands" } });
    await telegram("setWebhook", {
      url: `${PUBLIC_BASE_URL}/api/telegram/webhook`,
      secret_token: WEBHOOK_SECRET,
      allowed_updates: ["message"]
    });
    const info = await telegram("getWebhookInfo");
    console.log("TELEGRAM_WEBHOOK_CONFIGURED", JSON.stringify({
      urlConfigured: Boolean(info.result && info.result.url),
      pendingUpdates: info.result?.pending_update_count || 0,
      lastErrorDate: info.result?.last_error_date || null,
      lastErrorMessage: info.result?.last_error_message || null
    }));
  } catch (err) {
    console.error("Telegram webhook setup failed:", err.message);
  }
}

server.listen(PORT, "0.0.0.0", async () => {
  console.log(`Noavaran Service API listening on port ${PORT}`);
  try {
    await initializeDatabase();
    await configureTelegramWebhook();
  } catch (err) {
    databaseInitError = String(err.message || err).slice(0,500);
    console.error("Startup initialization failed:", err.message);
  }
});

// Retry webhook registration periodically so DNS/SSL recovery does not require
// a manual Node application restart.
const webhookRetryTimer = setInterval(() => {
  configureTelegramWebhook().catch(err => console.error("Webhook retry failed:", err.message));
}, 5 * 60 * 1000);
if (webhookRetryTimer.unref) webhookRetryTimer.unref();

process.on("SIGTERM", async () => {
  await pool.end();
  process.exit(0);
});));
  if(req.method==='PUT'&&assignMatch){
    if(!canAssign){sendJson(res,403,{ok:false,error:'اجازه ارجاع درخواست را ندارید.'});return true;}
    const d=JSON.parse(await readBody(req)||'{}'),staffId=Number(d.staffId);
    const staff=await pool.query(`SELECT u.id,u.full_name FROM users u JOIN user_roles ur ON ur.user_id=u.id JOIN roles r ON r.id=ur.role_id
      WHERE u.id=$1 AND u.is_active=TRUE AND r.name='technician' LIMIT 1`,[staffId]);
    if(!staff.rowCount){sendJson(res,400,{ok:false,error:'سرویس‌کار فعال انتخاب نشده است.'});return true;}
    const q=await pool.query("UPDATE service_requests SET assigned_to_user_id=$2,updated_at=NOW() WHERE id=$1 AND schedule_approved_at IS NOT NULL RETURNING tracking_code",[assignMatch[1],staffId]);
    if(!q.rowCount){sendJson(res,409,{ok:false,error:'ابتدا زمان درخواست باید تأیید شود یا درخواست پیدا نشد.'});return true;}
    await audit('request_assigned','service_request',Number(assignMatch[1]),{staffId,staffName:staff.rows[0].full_name,trackingCode:q.rows[0].tracking_code});
    sendJson(res,200,{ok:true});return true;
  }
  const historyMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/history$"));
  if(req.method==="GET"&&historyMatch){
    const q=await pool.query(`SELECT h.old_status,h.new_status,h.note,h.created_at,u.full_name AS changed_by
      FROM request_status_history h LEFT JOIN users u ON u.id=h.changed_by
      WHERE h.request_id=$1 ORDER BY h.created_at DESC LIMIT 100`,[historyMatch[1]]);
    sendJson(res,200,{ok:true,history:q.rows});return true;
  }
  const adminAttachmentMatch=pathName.match(new RegExp("(?:/api)?/v1/admin/attachments/([0-9a-f-]{36})$","i"));
  if(req.method==="GET"&&adminAttachmentMatch){
    const q=await pool.query("SELECT original_name,mime_type,size_bytes,storage_name FROM request_attachments WHERE id=$1",[adminAttachmentMatch[1]]);
    if(!q.rowCount){sendJson(res,404,{ok:false,error:"فایل پیدا نشد."});return true;}
    const file=q.rows[0],filePath=path.join(uploadDir,file.storage_name);
    if(!fs.existsSync(filePath)){sendJson(res,404,{ok:false,error:"فایل در دسترس نیست."});return true;}
    res.writeHead(200,{"content-type":file.mime_type,"content-length":file.size_bytes,
      "content-disposition":`attachment; filename*=UTF-8''${encodeURIComponent(file.original_name)}`,
      "cache-control":"private, no-store","x-content-type-options":"nosniff"});
    fs.createReadStream(filePath).pipe(res);return true;
  }
  const statusMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/status$"));
  if(req.method==="PUT"&&statusMatch){
    const d=JSON.parse(await readBody(req)||"{}"),allowed=["pending","approved","in_progress","completed","cancelled"];
    if(!allowed.includes(d.status)){sendJson(res,400,{ok:false,error:"وضعیت معتبر نیست."});return true;}
    const client=await pool.connect();
    try{
      await client.query("BEGIN");
      const old=await client.query("SELECT status FROM service_requests WHERE id=$1 FOR UPDATE",[statusMatch[1]]);
      if(!old.rowCount){await client.query("ROLLBACK");sendJson(res,404,{ok:false,error:"درخواست پیدا نشد."});return true;}
      await client.query("UPDATE service_requests SET status=$2,updated_at=NOW() WHERE id=$1",[statusMatch[1],d.status]);
      await client.query("INSERT INTO request_status_history(request_id,old_status,new_status,changed_by,note) VALUES($1,$2,$3,$4,$5)",
        [statusMatch[1],old.rows[0].status,d.status,admin.id,String(d.note||"تغییر از پنل مدیریت").slice(0,1000)]);
      await client.query("COMMIT");sendJson(res,200,{ok:true});return true;
    }catch(e){await client.query("ROLLBACK");console.error("Status update:",e.message);sendJson(res,500,{ok:false,error:"تغییر وضعیت انجام نشد."});return true;}
    finally{client.release();}
  }
  const scheduleMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/schedule$"));
  if(req.method==="PUT"&&scheduleMatch){
    const d=JSON.parse(await readBody(req)||"{}"),start=d.visitStart?new Date(d.visitStart):null,end=d.visitEnd?new Date(d.visitEnd):null,done=d.completion?new Date(d.completion):null;
    if((start&&!Number.isFinite(start.getTime()))||(end&&!Number.isFinite(end.getTime()))||(done&&!Number.isFinite(done.getTime()))||
      (start&&end&&end<=start)||(done&&start&&done<start)||String(d.duration||"").length>80||String(d.note||"").length>1000){
      sendJson(res,400,{ok:false,error:"زمان‌بندی معتبر نیست."});return true;
    }
    const q=await pool.query(`UPDATE service_requests SET estimated_visit_start=$2,estimated_visit_end=$3,
      estimated_duration=$4,estimated_completion=$5,schedule_note=$6,updated_at=NOW()
      WHERE id=$1 RETURNING tracking_code`,[scheduleMatch[1],start,end,String(d.duration||""),done,String(d.note||"")]);
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount),trackingCode:q.rows[0]?.tracking_code});return true;
  }
  const serviceUpdateMatch=pathName.match(new RegExp("/admin/services/([0-9]+)$"));
  if(req.method==="PUT"&&serviceUpdateMatch){
    const d=JSON.parse(await readBody(req)||"{}");
    const fa=String(d.titleFa||"").trim(),en=String(d.titleEn||"").trim(),desc=String(d.descriptionFa||"").trim();
    if(fa.length<2||fa.length>200||en.length>200||desc.length>2000){sendJson(res,400,{ok:false,error:"اطلاعات خدمت معتبر نیست."});return true;}
    const meta=await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='services'");
    const cols=new Set(meta.rows.map(x=>x.column_name));
    const candidates=[["title_fa",fa],["title",fa],["name",fa],["service_name",fa],["service_title",fa],["label",fa],["title_en",en],["name_en",en],["service_name_en",en],["description_fa",desc],["description",desc],["details",desc],["is_active",d.isActive!==false]];
    const chosen=[];for(const [col,val] of candidates){if(cols.has(col)&&!chosen.some(x=>x[0]===col))chosen.push([col,val]);}
    if(!chosen.length){sendJson(res,400,{ok:false,error:"فیلدی برای ویرایش خدمت پیدا نشد."});return true;}
    const sets=chosen.map((x,i)=>String.fromCharCode(34)+x[0]+String.fromCharCode(34)+"=$"+(i+1)).join(",");
    const vals=chosen.map(x=>x[1]);vals.push(serviceUpdateMatch[1]);
    const q=await pool.query("UPDATE services SET "+sets+" WHERE id=$"+vals.length+" RETURNING id",vals);
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount)});return true;
  }
  if(req.method==="POST"&&pathName.endsWith("/admin/services")){
    const d=JSON.parse(await readBody(req)||"{}");
    const fa=String(d.titleFa||"").trim(),en=String(d.titleEn||"").trim(),desc=String(d.descriptionFa||"").trim();
    if(fa.length<2||fa.length>200||en.length>200||desc.length>2000){
      sendJson(res,400,{ok:false,error:"عنوان فارسی خدمت الزامی است."});return true;
    }
    const meta=await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='services'");
    const cols=new Set(meta.rows.map(x=>x.column_name));
    const candidates=[["title_fa",fa],["title",fa],["name",fa],["service_name",fa],["service_title",fa],["label",fa],
      ["title_en",en],["name_en",en],["service_name_en",en],["description_fa",desc],["description",desc],["details",desc],["is_active",true]];
    const chosen=[],values=[];
    for(const [col,val] of candidates){if(cols.has(col)&&!chosen.some(x=>x[0]===col)){chosen.push([col,val]);values.push(val);}}
    if(!chosen.some(x=>["title_fa","title","name","service_name","service_title","label"].includes(x[0]))){
      sendJson(res,500,{ok:false,error:"ساختار جدول خدمات نیاز به بررسی مدیر فنی دارد."});return true;
    }
    const names=chosen.map(x=>'"'+x[0]+'"').join(",");
    const params=values.map((_,i)=>"$"+(i+1)).join(",");
    const q=await pool.query("INSERT INTO services("+names+") VALUES("+params+") RETURNING id",values);
    sendJson(res,201,{ok:true,serviceId:q.rows[0].id});return true;
  }
  if(req.method==="GET"&&pathName.endsWith("/admin/services")){
    const q=await pool.query("SELECT to_jsonb(s) AS service FROM services s ORDER BY id");
    sendJson(res,200,{ok:true,services:q.rows.map(x=>x.service)});return true;
  }
  const priceUpdateMatch=pathName.match(new RegExp("/admin/prices/([0-9]+)$"));
  if(req.method==="PUT"&&priceUpdateMatch){
    const d=JSON.parse(await readBody(req)||"{}");
    const title=String(d.itemTitle||"").trim();
    const min=d.minPrice===""||d.minPrice==null?null:Number(d.minPrice);
    const max=d.maxPrice===""||d.maxPrice==null?null:Number(d.maxPrice);
    if(!title||title.length>200||(min!==null&&(!Number.isFinite(min)||min<0))||
      (max!==null&&(!Number.isFinite(max)||max<0))||(min!==null&&max!==null&&min>max)){
      sendJson(res,400,{ok:false,error:"اطلاعات قیمت معتبر نیست."});return true;
    }
    const q=await pool.query(
      "UPDATE service_prices SET item_title=$2,min_price=$3,max_price=$4,currency=$5,note=$6,updated_at=NOW() WHERE id=$1 RETURNING id",
      [priceUpdateMatch[1],title,min,max,String(d.currency||"IRR").slice(0,10),String(d.note||"").slice(0,1000)]
    );
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount),priceId:q.rows[0]?.id});return true;
  }
  if(req.method==="GET"&&pathName.endsWith("/admin/prices")){
    const q=await pool.query("SELECT * FROM service_prices ORDER BY updated_at DESC");
    sendJson(res,200,{ok:true,prices:q.rows});return true;
  }
  if(req.method==="POST"&&pathName.endsWith("/admin/prices")){
    const d=JSON.parse(await readBody(req)||"{}"),title=String(d.itemTitle||"").trim();
    const min=d.minPrice===""||d.minPrice==null?null:Number(d.minPrice),max=d.maxPrice===""||d.maxPrice==null?null:Number(d.maxPrice);
    if(!Number.isInteger(Number(d.serviceId))||!title||title.length>200||(min!==null&&(!Number.isFinite(min)||min<0))||
      (max!==null&&(!Number.isFinite(max)||max<0))||(min!==null&&max!==null&&min>max)){
      sendJson(res,400,{ok:false,error:"اطلاعات قیمت معتبر نیست."});return true;
    }
    const q=await pool.query("INSERT INTO service_prices(service_id,item_title,min_price,max_price,currency,note) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",
      [Number(d.serviceId),title,min,max,String(d.currency||"IRR").slice(0,10),String(d.note||"").slice(0,1000)]);
    sendJson(res,201,{ok:true,price:q.rows[0]});return true;
  }
  sendJson(res,404,{ok:false,error:"مسیر مدیریت پیدا نشد."});return true;
}

async function handleTelegramUpdate(update) {
  const message = update && update.message;
  if (!message || !message.chat) return;
  const chatId = String(message.chat.id);
  const command = String(message.text || "").trim();
  let role = chatId === String(OWNER_CHAT_ID || "") ? "owner" : null;
  if (!role) {
    const access = await pool.query(
      "SELECT role FROM telegram_users WHERE chat_id=$1 AND is_active=TRUE LIMIT 1",
      [chatId]
    );
    role = access.rows[0]?.role || null;
  }
  if (!role) {
    await telegram("sendMessage", { chat_id: chatId, text: "این ربات خصوصی نوآوران سرویس است و شما هنوز دسترسی ندارید." });
    return;
  }
  if (command === "/start" || command === "/help") {
    await telegram("sendMessage", {
      chat_id: chatId,
      text: "ربات نوآوران سرویس متصل است.\n/status - وضعیت اتصال\n/id - شناسه تلگرام\n/schedule - ثبت زمان مراجعه\n/users - فهرست کاربران (مالک)\n/adduser - افزودن کاربر (مالک)\n/removeuser - حذف دسترسی (مالک)\n/role - تغییر نقش (مالک)\n/adminsetup - ساخت کد پنل مدیریت (مالک)"
    });
  } else if (command === "/status") {
    const result = await pool.query("SELECT COUNT(*)::int AS total FROM service_requests");
    await telegram("sendMessage", {
      chat_id: chatId,
      text: `اتصال برقرار است.\nتعداد درخواست‌های ثبت‌شده: ${result.rows[0].total}`
    });
  } else if (command === "/adminsetup" && role === "owner") {
    const setupToken = crypto.randomBytes(24).toString("base64url");
    const setupHash = crypto.createHash("sha256").update(setupToken).digest("hex");
    await pool.query("INSERT INTO admin_setup_tokens(token_hash,expires_at) VALUES($1,NOW()+INTERVAL '15 minutes')",[setupHash]);
    await telegram("sendMessage",{chat_id:chatId,text:`کد یک‌بارمصرف راه‌اندازی پنل مدیریت (اعتبار ۱۵ دقیقه):\n${setupToken}\n\nاین کد را محرمانه نگه دارید.`});
  } else if (command === "/users" && role === "owner") {
    const result = await pool.query("SELECT chat_id,display_name,role,is_active FROM telegram_users ORDER BY created_at DESC LIMIT 100");
    const rows = result.rows.map(u => `${u.chat_id} — ${u.display_name || "بدون نام"} — ${u.role} — ${u.is_active ? "فعال" : "غیرفعال"}`);
    await telegram("sendMessage", { chat_id: chatId, text: rows.length ? "کاربران ربات:\n" + rows.join("\n") : "هنوز کاربری اضافه نشده است." });
  } else if (command.startsWith("/adduser ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length >= 3 && /^-?\d+$/.test(parts[1]) && ["admin","technician","viewer"].includes(parts[2]) ? [command,parts[1],parts[2],parts.slice(3).join(" ")] : null;
    if (!m) await telegram("sendMessage", { chat_id: chatId, text: "فرمت: /adduser شناسه admin|technician|viewer نام" });
    else {
      await pool.query(`INSERT INTO telegram_users(chat_id,display_name,role,is_active)
        VALUES($1,$2,$3,TRUE) ON CONFLICT(chat_id) DO UPDATE
        SET display_name=EXCLUDED.display_name,role=EXCLUDED.role,is_active=TRUE`,
        [m[1],m[3].slice(0,150)||null,m[2]]);
      await telegram("sendMessage", { chat_id: chatId, text: `دسترسی ${m[1]} با نقش ${m[2]} فعال شد.` });
    }
  } else if (command.startsWith("/removeuser ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length === 2 && /^-?\d+$/.test(parts[1]) ? [command,parts[1]] : null;
    if (!m || m[1] === chatId || m[1] === String(OWNER_CHAT_ID)) {
      await telegram("sendMessage", { chat_id: chatId, text: "شناسه کاربر معتبر نیست یا حذف مالک مجاز نیست." });
    } else {
      const result = await pool.query("UPDATE telegram_users SET is_active=FALSE WHERE chat_id=$1 RETURNING chat_id",[m[1]]);
      await telegram("sendMessage", { chat_id: chatId, text: result.rowCount ? `دسترسی ${m[1]} غیرفعال شد.` : "کاربر پیدا نشد." });
    }
  } else if (command.startsWith("/role ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length === 3 && /^-?\d+$/.test(parts[1]) && ["admin","technician","viewer"].includes(parts[2]) ? [command,parts[1],parts[2]] : null;
    if (!m || m[1] === String(OWNER_CHAT_ID)) {
      await telegram("sendMessage", { chat_id: chatId, text: "فرمت: /role شناسه admin|technician|viewer" });
    } else {
      const result = await pool.query("UPDATE telegram_users SET role=$2 WHERE chat_id=$1 AND is_active=TRUE RETURNING chat_id",[m[1],m[2]]);
      await telegram("sendMessage", { chat_id: chatId, text: result.rowCount ? `نقش ${m[1]} به ${m[2]} تغییر کرد.` : "کاربر فعال پیدا نشد." });
    }
  } else if (command === "/id") {
    await telegram("sendMessage", { chat_id: chatId, text: `شناسه تلگرام شما: ${chatId}` });
  } else if (command.startsWith("/schedule ") && ["owner","admin","technician"].includes(role)) {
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
        ? `زمان‌بندی درخواست ${updated.rows[0].tracking_code} ثبت شد.\nمراجعه: ${visitStart} تا ${visitEnd}\nمدت تخمینی: ${duration}\nاتمام تقریبی: ${completion}\nتوضیح: ${note}`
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
  if (!requestOriginAllowed(req)) return sendJson(res,403,{ok:false,error:"Origin not allowed."});
  if (!checkRateLimit(req,"public-request",10,60*60*1000)) return sendJson(res,429,{ok:false,error:"تعداد درخواست‌ها زیاد است. یک ساعت بعد دوباره تلاش کنید."});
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
    const signedInCustomer = await authenticateCustomer(req);
    let customerId;
    if (signedInCustomer) {
      const updatedCustomer = await client.query(
        "UPDATE customers SET full_name=$1, city=$2 WHERE id=$3 RETURNING id",
        [name, city || "", signedInCustomer.customer_id]
      );
      if (!updatedCustomer.rowCount) throw new Error("حساب مشتری پیدا نشد.");
      customerId = updatedCustomer.rows[0].id;
    } else {
      const customerResult = await client.query(
        `INSERT INTO customers(full_name, phone, city, address)
         VALUES($1, $2, $3, '')
         RETURNING id`,
        [name, phone, city || ""]
      );
      customerId = customerResult.rows[0].id;
    }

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
        `SELECT
          to_regclass('public.services') IS NOT NULL AS services,
          to_regclass('public.service_requests') IS NOT NULL AS service_requests,
          to_regclass('public.request_attachments') IS NOT NULL AS request_attachments,
          to_regclass('public.customer_accounts') IS NOT NULL AS customer_accounts,
          to_regclass('public.admin_setup_tokens') IS NOT NULL AS admin_setup_tokens,
          to_regclass('public.auth_sessions') IS NOT NULL AS auth_sessions,
          to_regclass('public.admin_sessions') IS NOT NULL AS admin_sessions`
      );
      const checks = schema.rows[0] || {};
      schemaReady = Object.values(checks).every(Boolean);
      return sendJson(res,200,{
        ok:true,service:"Noavaran Service API",database,schemaReady,
        schemaChecks:checks,
        initialization:databaseInitialized?"complete":(databaseInitError?"failed":"running"),
        initializationError:databaseInitError,
        telegramConfigured:Boolean(BOT_TOKEN && OWNER_CHAT_ID)
      });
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

  if (req.method==="GET" && pathName.endsWith("/v1/services")) {
    try {
      const result=await pool.query("SELECT to_jsonb(s) AS service FROM services s WHERE COALESCE((to_jsonb(s)->>'is_active')::boolean,TRUE)=TRUE ORDER BY id");
      return sendJson(res,200,{ok:true,services:result.rows.map(row=>row.service)});
    } catch(err) {
      console.error("Public services failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت خدمات انجام نشد."});
    }
  }
  if (req.method==="GET" && pathName.endsWith("/v1/prices")) {
    try {
      const result=await pool.query(`SELECT p.id,p.service_id,p.item_title,p.min_price,p.max_price,p.currency,p.note,
        COALESCE(to_jsonb(s)->>'title_fa',to_jsonb(s)->>'title',to_jsonb(s)->>'name',to_jsonb(s)->>'service_name') AS service_title
        FROM service_prices p LEFT JOIN services s ON s.id=p.service_id
        WHERE COALESCE(p.is_active,TRUE)=TRUE ORDER BY p.updated_at DESC`);
      return sendJson(res,200,{ok:true,prices:result.rows});
    } catch(err) {
      console.error("Public prices failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت قیمت‌ها انجام نشد."});
    }
  }

  try {
    if (await handleAdminRoutes(req, res, pathName)) return;
    if (await handleCustomerAuth(req, res, pathName)) return;
  } catch (err) {
    console.error("Customer API failed:", err.message);
    return sendJson(res, 500, { ok: false, error: "خطای داخلی سرور." });
  }

  // cPanel Passenger may strip the /api mount prefix, so match both forms.
  const attachmentMatch = pathName.match(new RegExp("(?:/api)?/v1/attachments/([0-9a-f-]{36})$","i"));
  if (req.method === "GET" && attachmentMatch) {
    try {
      const customer = await authenticateCustomer(req);
      if (!customer) return sendJson(res,401,{ok:false,error:"برای دریافت فایل وارد حساب کاربری شوید."});
      const result = await pool.query(
        `SELECT a.original_name,a.mime_type,a.size_bytes,a.storage_name
         FROM request_attachments a
         JOIN service_requests r ON r.id=a.request_id
         WHERE a.id=$1 AND r.customer_id=$2 LIMIT 1`,
        [attachmentMatch[1],customer.customer_id]
      );
      if (!result.rowCount) return sendJson(res,404,{ok:false,error:"فایل پیدا نشد."});
      const file=result.rows[0],filePath=path.join(uploadDir,file.storage_name);
      if (!fs.existsSync(filePath)) return sendJson(res,404,{ok:false,error:"فایل در دسترس نیست."});
      res.writeHead(200,{
        "content-type":file.mime_type,
        "content-length":file.size_bytes,
        "content-disposition":`attachment; filename*=UTF-8''${encodeURIComponent(file.original_name)}`,
        "cache-control":"private, no-store",
        "x-content-type-options":"nosniff",
        "access-control-allow-origin":PUBLIC_BASE_URL,
        "vary":"Origin"
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    } catch(err) {
      console.error("Attachment download failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت فایل انجام نشد."});
    }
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

async function configureTelegramWebhook() {
  if (!BOT_TOKEN || !WEBHOOK_SECRET || !PUBLIC_BASE_URL || !databaseInitialized) return;
  try {
    await telegram("setMyCommands", {
      commands: [
        { command: "start", description: "شروع و نمایش راهنما" },
        { command: "help", description: "راهنمای ربات" },
        { command: "status", description: "وضعیت اتصال و تعداد درخواست‌ها" },
        { command: "id", description: "نمایش شناسه تلگرام من" },
        { command: "schedule", description: "راهنمای زمان‌بندی مراجعه" },
        { command: "users", description: "فهرست کاربران (ویژه مالک)" },
        { command: "adduser", description: "افزودن کاربر (ویژه مالک)" },
        { command: "removeuser", description: "حذف دسترسی کاربر (ویژه مالک)" },
        { command: "role", description: "تغییر نقش کاربر (ویژه مالک)" },
        { command: "adminsetup", description: "کد ورود پنل مدیریت (ویژه مالک)" }
      ]
    });
    await telegram("setChatMenuButton", { menu_button: { type: "commands" } });
    await telegram("setWebhook", {
      url: `${PUBLIC_BASE_URL}/api/telegram/webhook`,
      secret_token: WEBHOOK_SECRET,
      allowed_updates: ["message"]
    });
    const info = await telegram("getWebhookInfo");
    console.log("TELEGRAM_WEBHOOK_CONFIGURED", JSON.stringify({
      urlConfigured: Boolean(info.result && info.result.url),
      pendingUpdates: info.result?.pending_update_count || 0,
      lastErrorDate: info.result?.last_error_date || null,
      lastErrorMessage: info.result?.last_error_message || null
    }));
  } catch (err) {
    console.error("Telegram webhook setup failed:", err.message);
  }
}

server.listen(PORT, "0.0.0.0", async () => {
  console.log(`Noavaran Service API listening on port ${PORT}`);
  try {
    await initializeDatabase();
    await configureTelegramWebhook();
  } catch (err) {
    databaseInitError = String(err.message || err).slice(0,500);
    console.error("Startup initialization failed:", err.message);
  }
});

// Retry webhook registration periodically so DNS/SSL recovery does not require
// a manual Node application restart.
const webhookRetryTimer = setInterval(() => {
  configureTelegramWebhook().catch(err => console.error("Webhook retry failed:", err.message));
}, 5 * 60 * 1000);
if (webhookRetryTimer.unref) webhookRetryTimer.unref();

process.on("SIGTERM", async () => {
  await pool.end();
  process.exit(0);
});));
  if(req.method==='PUT'&&approveScheduleMatch){
    if(!canSchedule){sendJson(res,403,{ok:false,error:'اجازه تأیید زمان را ندارید.'});return true;}
    const q=await pool.query(`UPDATE service_requests SET schedule_approved_at=NOW(),schedule_approved_by=$2,status=CASE WHEN status='pending' THEN 'approved' ELSE status END,updated_at=NOW() WHERE id=$1 AND estimated_visit_start IS NOT NULL AND estimated_visit_end IS NOT NULL RETURNING tracking_code`,[approveScheduleMatch[1],admin.id]);
    if(!q.rowCount){sendJson(res,409,{ok:false,error:'ابتدا تاریخ و ساعت معتبر ثبت شود.'});return true;}
    await audit('schedule_approved','service_request',Number(approveScheduleMatch[1]),{trackingCode:q.rows[0].tracking_code});
    sendJson(res,200,{ok:true});return true;
  }
  const assignMatch=pathName.match(new RegExp('/admin/requests/([0-9]+)/assign
  if(req.method==="GET"&&historyMatch){
    const q=await pool.query(`SELECT h.old_status,h.new_status,h.note,h.created_at,u.full_name AS changed_by
      FROM request_status_history h LEFT JOIN users u ON u.id=h.changed_by
      WHERE h.request_id=$1 ORDER BY h.created_at DESC LIMIT 100`,[historyMatch[1]]);
    sendJson(res,200,{ok:true,history:q.rows});return true;
  }
  const adminAttachmentMatch=pathName.match(new RegExp("(?:/api)?/v1/admin/attachments/([0-9a-f-]{36})$","i"));
  if(req.method==="GET"&&adminAttachmentMatch){
    const q=await pool.query("SELECT original_name,mime_type,size_bytes,storage_name FROM request_attachments WHERE id=$1",[adminAttachmentMatch[1]]);
    if(!q.rowCount){sendJson(res,404,{ok:false,error:"فایل پیدا نشد."});return true;}
    const file=q.rows[0],filePath=path.join(uploadDir,file.storage_name);
    if(!fs.existsSync(filePath)){sendJson(res,404,{ok:false,error:"فایل در دسترس نیست."});return true;}
    res.writeHead(200,{"content-type":file.mime_type,"content-length":file.size_bytes,
      "content-disposition":`attachment; filename*=UTF-8''${encodeURIComponent(file.original_name)}`,
      "cache-control":"private, no-store","x-content-type-options":"nosniff"});
    fs.createReadStream(filePath).pipe(res);return true;
  }
  const statusMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/status$"));
  if(req.method==="PUT"&&statusMatch){
    const d=JSON.parse(await readBody(req)||"{}"),allowed=["pending","approved","in_progress","completed","cancelled"];
    if(admin.role==='receptionist'&&!['pending','approved','cancelled'].includes(d.status)){sendJson(res,403,{ok:false,error:'منشی فقط می‌تواند درخواست را تأیید یا لغو کند.'});return true;}
    if(admin.role==='technician'&&!['in_progress','completed'].includes(d.status)){sendJson(res,403,{ok:false,error:'سرویس‌کار فقط می‌تواند وضعیت کار ارجاع‌شده را تغییر دهد.'});return true;}
    if(!allowed.includes(d.status)){sendJson(res,400,{ok:false,error:"وضعیت معتبر نیست."});return true;}
    const client=await pool.connect();
    try{
      await client.query("BEGIN");
      const old=await client.query("SELECT status,assigned_to_user_id,tracking_code FROM service_requests WHERE id=$1 FOR UPDATE",[statusMatch[1]]);
      if(admin.role==='technician'&&String(old.rows[0]?.assigned_to_user_id)!==String(admin.id)){await client.query('ROLLBACK');sendJson(res,403,{ok:false,error:'این درخواست به شما ارجاع نشده است.'});return true;}
      if(!old.rowCount){await client.query("ROLLBACK");sendJson(res,404,{ok:false,error:"درخواست پیدا نشد."});return true;}
      await client.query("UPDATE service_requests SET status=$2,updated_at=NOW() WHERE id=$1",[statusMatch[1],d.status]);
      await client.query("INSERT INTO request_status_history(request_id,old_status,new_status,changed_by,note) VALUES($1,$2,$3,$4,$5)",
        [statusMatch[1],old.rows[0].status,d.status,admin.id,String(d.note||"تغییر از پنل مدیریت").slice(0,1000)]);
      await client.query("COMMIT");await audit('request_status_changed','service_request',Number(statusMatch[1]),{oldStatus:old.rows[0].status,newStatus:d.status,note:String(d.note||'').slice(0,1000),trackingCode:old.rows[0].tracking_code});sendJson(res,200,{ok:true});return true;
    }catch(e){await client.query("ROLLBACK");console.error("Status update:",e.message);sendJson(res,500,{ok:false,error:"تغییر وضعیت انجام نشد."});return true;}
    finally{client.release();}
  }
  const scheduleMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/schedule$"));
  if(req.method==="PUT"&&scheduleMatch){
    if(!canSchedule){sendJson(res,403,{ok:false,error:'سرویس‌کار اجازه تغییر زمان‌بندی را ندارد.'});return true;}
    const d=JSON.parse(await readBody(req)||"{}"),start=d.visitStart?new Date(d.visitStart):null,end=d.visitEnd?new Date(d.visitEnd):null,done=d.completion?new Date(d.completion):null;
    if((start&&!Number.isFinite(start.getTime()))||(end&&!Number.isFinite(end.getTime()))||(done&&!Number.isFinite(done.getTime()))||
      (start&&end&&end<=start)||(done&&start&&done<start)||String(d.duration||"").length>80||String(d.note||"").length>1000){
      sendJson(res,400,{ok:false,error:"زمان‌بندی معتبر نیست."});return true;
    }
    const q=await pool.query(`UPDATE service_requests SET estimated_visit_start=$2,estimated_visit_end=$3,
      estimated_duration=$4,estimated_completion=$5,schedule_note=$6,updated_at=NOW()
      WHERE id=$1 RETURNING tracking_code`,[scheduleMatch[1],start,end,String(d.duration||""),done,String(d.note||"")]);
    if(q.rowCount)await audit('request_schedule_updated','service_request',Number(scheduleMatch[1]),{trackingCode:q.rows[0].tracking_code});
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount),trackingCode:q.rows[0]?.tracking_code});return true;
  }
  if(admin.role!=='owner'&&admin.role!=='admin'&&(pathName.includes('/admin/services')||pathName.includes('/admin/prices'))){sendJson(res,403,{ok:false,error:'به مدیریت خدمات و قیمت‌ها دسترسی ندارید.'});return true;}
  const serviceUpdateMatch=pathName.match(new RegExp("/admin/services/([0-9]+)$"));
  if(req.method==="PUT"&&serviceUpdateMatch){
    const d=JSON.parse(await readBody(req)||"{}");
    const fa=String(d.titleFa||"").trim(),en=String(d.titleEn||"").trim(),desc=String(d.descriptionFa||"").trim();
    if(fa.length<2||fa.length>200||en.length>200||desc.length>2000){sendJson(res,400,{ok:false,error:"اطلاعات خدمت معتبر نیست."});return true;}
    const meta=await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='services'");
    const cols=new Set(meta.rows.map(x=>x.column_name));
    const candidates=[["title_fa",fa],["title",fa],["name",fa],["service_name",fa],["service_title",fa],["label",fa],["title_en",en],["name_en",en],["service_name_en",en],["description_fa",desc],["description",desc],["details",desc],["is_active",d.isActive!==false]];
    const chosen=[];for(const [col,val] of candidates){if(cols.has(col)&&!chosen.some(x=>x[0]===col))chosen.push([col,val]);}
    if(!chosen.length){sendJson(res,400,{ok:false,error:"فیلدی برای ویرایش خدمت پیدا نشد."});return true;}
    const sets=chosen.map((x,i)=>String.fromCharCode(34)+x[0]+String.fromCharCode(34)+"=$"+(i+1)).join(",");
    const vals=chosen.map(x=>x[1]);vals.push(serviceUpdateMatch[1]);
    const q=await pool.query("UPDATE services SET "+sets+" WHERE id=$"+vals.length+" RETURNING id",vals);
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount)});return true;
  }
  if(req.method==="POST"&&pathName.endsWith("/admin/services")){
    const d=JSON.parse(await readBody(req)||"{}");
    const fa=String(d.titleFa||"").trim(),en=String(d.titleEn||"").trim(),desc=String(d.descriptionFa||"").trim();
    if(fa.length<2||fa.length>200||en.length>200||desc.length>2000){
      sendJson(res,400,{ok:false,error:"عنوان فارسی خدمت الزامی است."});return true;
    }
    const meta=await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='services'");
    const cols=new Set(meta.rows.map(x=>x.column_name));
    const candidates=[["title_fa",fa],["title",fa],["name",fa],["service_name",fa],["service_title",fa],["label",fa],
      ["title_en",en],["name_en",en],["service_name_en",en],["description_fa",desc],["description",desc],["details",desc],["is_active",true]];
    const chosen=[],values=[];
    for(const [col,val] of candidates){if(cols.has(col)&&!chosen.some(x=>x[0]===col)){chosen.push([col,val]);values.push(val);}}
    if(!chosen.some(x=>["title_fa","title","name","service_name","service_title","label"].includes(x[0]))){
      sendJson(res,500,{ok:false,error:"ساختار جدول خدمات نیاز به بررسی مدیر فنی دارد."});return true;
    }
    const names=chosen.map(x=>'"'+x[0]+'"').join(",");
    const params=values.map((_,i)=>"$"+(i+1)).join(",");
    const q=await pool.query("INSERT INTO services("+names+") VALUES("+params+") RETURNING id",values);
    sendJson(res,201,{ok:true,serviceId:q.rows[0].id});return true;
  }
  if(req.method==="GET"&&pathName.endsWith("/admin/services")){
    const q=await pool.query("SELECT to_jsonb(s) AS service FROM services s ORDER BY id");
    sendJson(res,200,{ok:true,services:q.rows.map(x=>x.service)});return true;
  }
  const priceUpdateMatch=pathName.match(new RegExp("/admin/prices/([0-9]+)$"));
  if(req.method==="PUT"&&priceUpdateMatch){
    const d=JSON.parse(await readBody(req)||"{}");
    const title=String(d.itemTitle||"").trim();
    const min=d.minPrice===""||d.minPrice==null?null:Number(d.minPrice);
    const max=d.maxPrice===""||d.maxPrice==null?null:Number(d.maxPrice);
    if(!title||title.length>200||(min!==null&&(!Number.isFinite(min)||min<0))||
      (max!==null&&(!Number.isFinite(max)||max<0))||(min!==null&&max!==null&&min>max)){
      sendJson(res,400,{ok:false,error:"اطلاعات قیمت معتبر نیست."});return true;
    }
    const q=await pool.query(
      "UPDATE service_prices SET item_title=$2,min_price=$3,max_price=$4,currency=$5,note=$6,updated_at=NOW() WHERE id=$1 RETURNING id",
      [priceUpdateMatch[1],title,min,max,String(d.currency||"IRR").slice(0,10),String(d.note||"").slice(0,1000)]
    );
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount),priceId:q.rows[0]?.id});return true;
  }
  if(req.method==="GET"&&pathName.endsWith("/admin/prices")){
    const q=await pool.query("SELECT * FROM service_prices ORDER BY updated_at DESC");
    sendJson(res,200,{ok:true,prices:q.rows});return true;
  }
  if(req.method==="POST"&&pathName.endsWith("/admin/prices")){
    const d=JSON.parse(await readBody(req)||"{}"),title=String(d.itemTitle||"").trim();
    const min=d.minPrice===""||d.minPrice==null?null:Number(d.minPrice),max=d.maxPrice===""||d.maxPrice==null?null:Number(d.maxPrice);
    if(!Number.isInteger(Number(d.serviceId))||!title||title.length>200||(min!==null&&(!Number.isFinite(min)||min<0))||
      (max!==null&&(!Number.isFinite(max)||max<0))||(min!==null&&max!==null&&min>max)){
      sendJson(res,400,{ok:false,error:"اطلاعات قیمت معتبر نیست."});return true;
    }
    const q=await pool.query("INSERT INTO service_prices(service_id,item_title,min_price,max_price,currency,note) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",
      [Number(d.serviceId),title,min,max,String(d.currency||"IRR").slice(0,10),String(d.note||"").slice(0,1000)]);
    sendJson(res,201,{ok:true,price:q.rows[0]});return true;
  }
  sendJson(res,404,{ok:false,error:"مسیر مدیریت پیدا نشد."});return true;
}

async function handleTelegramUpdate(update) {
  const message = update && update.message;
  if (!message || !message.chat) return;
  const chatId = String(message.chat.id);
  const command = String(message.text || "").trim();
  let role = chatId === String(OWNER_CHAT_ID || "") ? "owner" : null;
  if (!role) {
    const access = await pool.query(
      "SELECT role FROM telegram_users WHERE chat_id=$1 AND is_active=TRUE LIMIT 1",
      [chatId]
    );
    role = access.rows[0]?.role || null;
  }
  if (!role) {
    await telegram("sendMessage", { chat_id: chatId, text: "این ربات خصوصی نوآوران سرویس است و شما هنوز دسترسی ندارید." });
    return;
  }
  if (command === "/start" || command === "/help") {
    await telegram("sendMessage", {
      chat_id: chatId,
      text: "ربات نوآوران سرویس متصل است.\n/status - وضعیت اتصال\n/id - شناسه تلگرام\n/schedule - ثبت زمان مراجعه\n/users - فهرست کاربران (مالک)\n/adduser - افزودن کاربر (مالک)\n/removeuser - حذف دسترسی (مالک)\n/role - تغییر نقش (مالک)\n/adminsetup - ساخت کد پنل مدیریت (مالک)"
    });
  } else if (command === "/status") {
    const result = await pool.query("SELECT COUNT(*)::int AS total FROM service_requests");
    await telegram("sendMessage", {
      chat_id: chatId,
      text: `اتصال برقرار است.\nتعداد درخواست‌های ثبت‌شده: ${result.rows[0].total}`
    });
  } else if (command === "/adminsetup" && role === "owner") {
    const setupToken = crypto.randomBytes(24).toString("base64url");
    const setupHash = crypto.createHash("sha256").update(setupToken).digest("hex");
    await pool.query("INSERT INTO admin_setup_tokens(token_hash,expires_at) VALUES($1,NOW()+INTERVAL '15 minutes')",[setupHash]);
    await telegram("sendMessage",{chat_id:chatId,text:`کد یک‌بارمصرف راه‌اندازی پنل مدیریت (اعتبار ۱۵ دقیقه):\n${setupToken}\n\nاین کد را محرمانه نگه دارید.`});
  } else if (command === "/users" && role === "owner") {
    const result = await pool.query("SELECT chat_id,display_name,role,is_active FROM telegram_users ORDER BY created_at DESC LIMIT 100");
    const rows = result.rows.map(u => `${u.chat_id} — ${u.display_name || "بدون نام"} — ${u.role} — ${u.is_active ? "فعال" : "غیرفعال"}`);
    await telegram("sendMessage", { chat_id: chatId, text: rows.length ? "کاربران ربات:\n" + rows.join("\n") : "هنوز کاربری اضافه نشده است." });
  } else if (command.startsWith("/adduser ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length >= 3 && /^-?\d+$/.test(parts[1]) && ["admin","technician","viewer"].includes(parts[2]) ? [command,parts[1],parts[2],parts.slice(3).join(" ")] : null;
    if (!m) await telegram("sendMessage", { chat_id: chatId, text: "فرمت: /adduser شناسه admin|technician|viewer نام" });
    else {
      await pool.query(`INSERT INTO telegram_users(chat_id,display_name,role,is_active)
        VALUES($1,$2,$3,TRUE) ON CONFLICT(chat_id) DO UPDATE
        SET display_name=EXCLUDED.display_name,role=EXCLUDED.role,is_active=TRUE`,
        [m[1],m[3].slice(0,150)||null,m[2]]);
      await telegram("sendMessage", { chat_id: chatId, text: `دسترسی ${m[1]} با نقش ${m[2]} فعال شد.` });
    }
  } else if (command.startsWith("/removeuser ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length === 2 && /^-?\d+$/.test(parts[1]) ? [command,parts[1]] : null;
    if (!m || m[1] === chatId || m[1] === String(OWNER_CHAT_ID)) {
      await telegram("sendMessage", { chat_id: chatId, text: "شناسه کاربر معتبر نیست یا حذف مالک مجاز نیست." });
    } else {
      const result = await pool.query("UPDATE telegram_users SET is_active=FALSE WHERE chat_id=$1 RETURNING chat_id",[m[1]]);
      await telegram("sendMessage", { chat_id: chatId, text: result.rowCount ? `دسترسی ${m[1]} غیرفعال شد.` : "کاربر پیدا نشد." });
    }
  } else if (command.startsWith("/role ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length === 3 && /^-?\d+$/.test(parts[1]) && ["admin","technician","viewer"].includes(parts[2]) ? [command,parts[1],parts[2]] : null;
    if (!m || m[1] === String(OWNER_CHAT_ID)) {
      await telegram("sendMessage", { chat_id: chatId, text: "فرمت: /role شناسه admin|technician|viewer" });
    } else {
      const result = await pool.query("UPDATE telegram_users SET role=$2 WHERE chat_id=$1 AND is_active=TRUE RETURNING chat_id",[m[1],m[2]]);
      await telegram("sendMessage", { chat_id: chatId, text: result.rowCount ? `نقش ${m[1]} به ${m[2]} تغییر کرد.` : "کاربر فعال پیدا نشد." });
    }
  } else if (command === "/id") {
    await telegram("sendMessage", { chat_id: chatId, text: `شناسه تلگرام شما: ${chatId}` });
  } else if (command.startsWith("/schedule ") && ["owner","admin","technician"].includes(role)) {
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
        ? `زمان‌بندی درخواست ${updated.rows[0].tracking_code} ثبت شد.\nمراجعه: ${visitStart} تا ${visitEnd}\nمدت تخمینی: ${duration}\nاتمام تقریبی: ${completion}\nتوضیح: ${note}`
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
  if (!requestOriginAllowed(req)) return sendJson(res,403,{ok:false,error:"Origin not allowed."});
  if (!checkRateLimit(req,"public-request",10,60*60*1000)) return sendJson(res,429,{ok:false,error:"تعداد درخواست‌ها زیاد است. یک ساعت بعد دوباره تلاش کنید."});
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
    const signedInCustomer = await authenticateCustomer(req);
    let customerId;
    if (signedInCustomer) {
      const updatedCustomer = await client.query(
        "UPDATE customers SET full_name=$1, city=$2 WHERE id=$3 RETURNING id",
        [name, city || "", signedInCustomer.customer_id]
      );
      if (!updatedCustomer.rowCount) throw new Error("حساب مشتری پیدا نشد.");
      customerId = updatedCustomer.rows[0].id;
    } else {
      const customerResult = await client.query(
        `INSERT INTO customers(full_name, phone, city, address)
         VALUES($1, $2, $3, '')
         RETURNING id`,
        [name, phone, city || ""]
      );
      customerId = customerResult.rows[0].id;
    }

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
        `SELECT
          to_regclass('public.services') IS NOT NULL AS services,
          to_regclass('public.service_requests') IS NOT NULL AS service_requests,
          to_regclass('public.request_attachments') IS NOT NULL AS request_attachments,
          to_regclass('public.customer_accounts') IS NOT NULL AS customer_accounts,
          to_regclass('public.admin_setup_tokens') IS NOT NULL AS admin_setup_tokens,
          to_regclass('public.auth_sessions') IS NOT NULL AS auth_sessions,
          to_regclass('public.admin_sessions') IS NOT NULL AS admin_sessions`
      );
      const checks = schema.rows[0] || {};
      schemaReady = Object.values(checks).every(Boolean);
      return sendJson(res,200,{
        ok:true,service:"Noavaran Service API",database,schemaReady,
        schemaChecks:checks,
        initialization:databaseInitialized?"complete":(databaseInitError?"failed":"running"),
        initializationError:databaseInitError,
        telegramConfigured:Boolean(BOT_TOKEN && OWNER_CHAT_ID)
      });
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

  if (req.method==="GET" && pathName.endsWith("/v1/services")) {
    try {
      const result=await pool.query("SELECT to_jsonb(s) AS service FROM services s WHERE COALESCE((to_jsonb(s)->>'is_active')::boolean,TRUE)=TRUE ORDER BY id");
      return sendJson(res,200,{ok:true,services:result.rows.map(row=>row.service)});
    } catch(err) {
      console.error("Public services failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت خدمات انجام نشد."});
    }
  }
  if (req.method==="GET" && pathName.endsWith("/v1/prices")) {
    try {
      const result=await pool.query(`SELECT p.id,p.service_id,p.item_title,p.min_price,p.max_price,p.currency,p.note,
        COALESCE(to_jsonb(s)->>'title_fa',to_jsonb(s)->>'title',to_jsonb(s)->>'name',to_jsonb(s)->>'service_name') AS service_title
        FROM service_prices p LEFT JOIN services s ON s.id=p.service_id
        WHERE COALESCE(p.is_active,TRUE)=TRUE ORDER BY p.updated_at DESC`);
      return sendJson(res,200,{ok:true,prices:result.rows});
    } catch(err) {
      console.error("Public prices failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت قیمت‌ها انجام نشد."});
    }
  }

  try {
    if (await handleAdminRoutes(req, res, pathName)) return;
    if (await handleCustomerAuth(req, res, pathName)) return;
  } catch (err) {
    console.error("Customer API failed:", err.message);
    return sendJson(res, 500, { ok: false, error: "خطای داخلی سرور." });
  }

  // cPanel Passenger may strip the /api mount prefix, so match both forms.
  const attachmentMatch = pathName.match(new RegExp("(?:/api)?/v1/attachments/([0-9a-f-]{36})$","i"));
  if (req.method === "GET" && attachmentMatch) {
    try {
      const customer = await authenticateCustomer(req);
      if (!customer) return sendJson(res,401,{ok:false,error:"برای دریافت فایل وارد حساب کاربری شوید."});
      const result = await pool.query(
        `SELECT a.original_name,a.mime_type,a.size_bytes,a.storage_name
         FROM request_attachments a
         JOIN service_requests r ON r.id=a.request_id
         WHERE a.id=$1 AND r.customer_id=$2 LIMIT 1`,
        [attachmentMatch[1],customer.customer_id]
      );
      if (!result.rowCount) return sendJson(res,404,{ok:false,error:"فایل پیدا نشد."});
      const file=result.rows[0],filePath=path.join(uploadDir,file.storage_name);
      if (!fs.existsSync(filePath)) return sendJson(res,404,{ok:false,error:"فایل در دسترس نیست."});
      res.writeHead(200,{
        "content-type":file.mime_type,
        "content-length":file.size_bytes,
        "content-disposition":`attachment; filename*=UTF-8''${encodeURIComponent(file.original_name)}`,
        "cache-control":"private, no-store",
        "x-content-type-options":"nosniff",
        "access-control-allow-origin":PUBLIC_BASE_URL,
        "vary":"Origin"
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    } catch(err) {
      console.error("Attachment download failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت فایل انجام نشد."});
    }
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

async function configureTelegramWebhook() {
  if (!BOT_TOKEN || !WEBHOOK_SECRET || !PUBLIC_BASE_URL || !databaseInitialized) return;
  try {
    await telegram("setMyCommands", {
      commands: [
        { command: "start", description: "شروع و نمایش راهنما" },
        { command: "help", description: "راهنمای ربات" },
        { command: "status", description: "وضعیت اتصال و تعداد درخواست‌ها" },
        { command: "id", description: "نمایش شناسه تلگرام من" },
        { command: "schedule", description: "راهنمای زمان‌بندی مراجعه" },
        { command: "users", description: "فهرست کاربران (ویژه مالک)" },
        { command: "adduser", description: "افزودن کاربر (ویژه مالک)" },
        { command: "removeuser", description: "حذف دسترسی کاربر (ویژه مالک)" },
        { command: "role", description: "تغییر نقش کاربر (ویژه مالک)" },
        { command: "adminsetup", description: "کد ورود پنل مدیریت (ویژه مالک)" }
      ]
    });
    await telegram("setChatMenuButton", { menu_button: { type: "commands" } });
    await telegram("setWebhook", {
      url: `${PUBLIC_BASE_URL}/api/telegram/webhook`,
      secret_token: WEBHOOK_SECRET,
      allowed_updates: ["message"]
    });
    const info = await telegram("getWebhookInfo");
    console.log("TELEGRAM_WEBHOOK_CONFIGURED", JSON.stringify({
      urlConfigured: Boolean(info.result && info.result.url),
      pendingUpdates: info.result?.pending_update_count || 0,
      lastErrorDate: info.result?.last_error_date || null,
      lastErrorMessage: info.result?.last_error_message || null
    }));
  } catch (err) {
    console.error("Telegram webhook setup failed:", err.message);
  }
}

server.listen(PORT, "0.0.0.0", async () => {
  console.log(`Noavaran Service API listening on port ${PORT}`);
  try {
    await initializeDatabase();
    await configureTelegramWebhook();
  } catch (err) {
    databaseInitError = String(err.message || err).slice(0,500);
    console.error("Startup initialization failed:", err.message);
  }
});

// Retry webhook registration periodically so DNS/SSL recovery does not require
// a manual Node application restart.
const webhookRetryTimer = setInterval(() => {
  configureTelegramWebhook().catch(err => console.error("Webhook retry failed:", err.message));
}, 5 * 60 * 1000);
if (webhookRetryTimer.unref) webhookRetryTimer.unref();

process.on("SIGTERM", async () => {
  await pool.end();
  process.exit(0);
});));
  if(req.method==='DELETE'&&staffDeleteMatch){
    if(!isOwner){sendJson(res,403,{ok:false,error:'فقط مدیر اصلی می‌تواند کاربر را حذف کند.'});return true;}
    const id=Number(staffDeleteMatch[1]);
    const q=await pool.query(`UPDATE users u SET is_active=FALSE,updated_at=NOW() WHERE u.id=$1
      AND EXISTS(SELECT 1 FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE ur.user_id=u.id AND r.name IN ('receptionist','technician')) RETURNING id,full_name`,[id]);
    if(q.rowCount){await pool.query('UPDATE admin_sessions SET revoked_at=NOW() WHERE user_id=$1 AND revoked_at IS NULL',[id]);await audit('staff_deactivated','user',id,{name:q.rows[0].full_name});}
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount)});return true;
  }
  if(req.method==='GET'&&pathName.endsWith('/admin/reports')){
    if(!isOwner){sendJson(res,403,{ok:false,error:'فقط مدیر اصلی گزارش فعالیت‌ها را می‌بیند.'});return true;}
    const q=await pool.query(`SELECT a.id,a.action,a.entity_type,a.entity_id,a.details,a.created_at,u.full_name AS actor_name
      FROM audit_logs a LEFT JOIN users u ON u.id=a.actor_user_id ORDER BY a.created_at DESC LIMIT 300`);
    sendJson(res,200,{ok:true,reports:q.rows});return true;
  }
  const assignMatch=pathName.match(new RegExp('/admin/requests/([0-9]+)/assign
  if(req.method==="GET"&&historyMatch){
    const q=await pool.query(`SELECT h.old_status,h.new_status,h.note,h.created_at,u.full_name AS changed_by
      FROM request_status_history h LEFT JOIN users u ON u.id=h.changed_by
      WHERE h.request_id=$1 ORDER BY h.created_at DESC LIMIT 100`,[historyMatch[1]]);
    sendJson(res,200,{ok:true,history:q.rows});return true;
  }
  const adminAttachmentMatch=pathName.match(new RegExp("(?:/api)?/v1/admin/attachments/([0-9a-f-]{36})$","i"));
  if(req.method==="GET"&&adminAttachmentMatch){
    const q=await pool.query("SELECT original_name,mime_type,size_bytes,storage_name FROM request_attachments WHERE id=$1",[adminAttachmentMatch[1]]);
    if(!q.rowCount){sendJson(res,404,{ok:false,error:"فایل پیدا نشد."});return true;}
    const file=q.rows[0],filePath=path.join(uploadDir,file.storage_name);
    if(!fs.existsSync(filePath)){sendJson(res,404,{ok:false,error:"فایل در دسترس نیست."});return true;}
    res.writeHead(200,{"content-type":file.mime_type,"content-length":file.size_bytes,
      "content-disposition":`attachment; filename*=UTF-8''${encodeURIComponent(file.original_name)}`,
      "cache-control":"private, no-store","x-content-type-options":"nosniff"});
    fs.createReadStream(filePath).pipe(res);return true;
  }
  const statusMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/status$"));
  if(req.method==="PUT"&&statusMatch){
    const d=JSON.parse(await readBody(req)||"{}"),allowed=["pending","approved","in_progress","completed","cancelled"];
    if(!allowed.includes(d.status)){sendJson(res,400,{ok:false,error:"وضعیت معتبر نیست."});return true;}
    const client=await pool.connect();
    try{
      await client.query("BEGIN");
      const old=await client.query("SELECT status FROM service_requests WHERE id=$1 FOR UPDATE",[statusMatch[1]]);
      if(!old.rowCount){await client.query("ROLLBACK");sendJson(res,404,{ok:false,error:"درخواست پیدا نشد."});return true;}
      await client.query("UPDATE service_requests SET status=$2,updated_at=NOW() WHERE id=$1",[statusMatch[1],d.status]);
      await client.query("INSERT INTO request_status_history(request_id,old_status,new_status,changed_by,note) VALUES($1,$2,$3,$4,$5)",
        [statusMatch[1],old.rows[0].status,d.status,admin.id,String(d.note||"تغییر از پنل مدیریت").slice(0,1000)]);
      await client.query("COMMIT");sendJson(res,200,{ok:true});return true;
    }catch(e){await client.query("ROLLBACK");console.error("Status update:",e.message);sendJson(res,500,{ok:false,error:"تغییر وضعیت انجام نشد."});return true;}
    finally{client.release();}
  }
  const scheduleMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/schedule$"));
  if(req.method==="PUT"&&scheduleMatch){
    const d=JSON.parse(await readBody(req)||"{}"),start=d.visitStart?new Date(d.visitStart):null,end=d.visitEnd?new Date(d.visitEnd):null,done=d.completion?new Date(d.completion):null;
    if((start&&!Number.isFinite(start.getTime()))||(end&&!Number.isFinite(end.getTime()))||(done&&!Number.isFinite(done.getTime()))||
      (start&&end&&end<=start)||(done&&start&&done<start)||String(d.duration||"").length>80||String(d.note||"").length>1000){
      sendJson(res,400,{ok:false,error:"زمان‌بندی معتبر نیست."});return true;
    }
    const q=await pool.query(`UPDATE service_requests SET estimated_visit_start=$2,estimated_visit_end=$3,
      estimated_duration=$4,estimated_completion=$5,schedule_note=$6,updated_at=NOW()
      WHERE id=$1 RETURNING tracking_code`,[scheduleMatch[1],start,end,String(d.duration||""),done,String(d.note||"")]);
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount),trackingCode:q.rows[0]?.tracking_code});return true;
  }
  const serviceUpdateMatch=pathName.match(new RegExp("/admin/services/([0-9]+)$"));
  if(req.method==="PUT"&&serviceUpdateMatch){
    const d=JSON.parse(await readBody(req)||"{}");
    const fa=String(d.titleFa||"").trim(),en=String(d.titleEn||"").trim(),desc=String(d.descriptionFa||"").trim();
    if(fa.length<2||fa.length>200||en.length>200||desc.length>2000){sendJson(res,400,{ok:false,error:"اطلاعات خدمت معتبر نیست."});return true;}
    const meta=await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='services'");
    const cols=new Set(meta.rows.map(x=>x.column_name));
    const candidates=[["title_fa",fa],["title",fa],["name",fa],["service_name",fa],["service_title",fa],["label",fa],["title_en",en],["name_en",en],["service_name_en",en],["description_fa",desc],["description",desc],["details",desc],["is_active",d.isActive!==false]];
    const chosen=[];for(const [col,val] of candidates){if(cols.has(col)&&!chosen.some(x=>x[0]===col))chosen.push([col,val]);}
    if(!chosen.length){sendJson(res,400,{ok:false,error:"فیلدی برای ویرایش خدمت پیدا نشد."});return true;}
    const sets=chosen.map((x,i)=>String.fromCharCode(34)+x[0]+String.fromCharCode(34)+"=$"+(i+1)).join(",");
    const vals=chosen.map(x=>x[1]);vals.push(serviceUpdateMatch[1]);
    const q=await pool.query("UPDATE services SET "+sets+" WHERE id=$"+vals.length+" RETURNING id",vals);
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount)});return true;
  }
  if(req.method==="POST"&&pathName.endsWith("/admin/services")){
    const d=JSON.parse(await readBody(req)||"{}");
    const fa=String(d.titleFa||"").trim(),en=String(d.titleEn||"").trim(),desc=String(d.descriptionFa||"").trim();
    if(fa.length<2||fa.length>200||en.length>200||desc.length>2000){
      sendJson(res,400,{ok:false,error:"عنوان فارسی خدمت الزامی است."});return true;
    }
    const meta=await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='services'");
    const cols=new Set(meta.rows.map(x=>x.column_name));
    const candidates=[["title_fa",fa],["title",fa],["name",fa],["service_name",fa],["service_title",fa],["label",fa],
      ["title_en",en],["name_en",en],["service_name_en",en],["description_fa",desc],["description",desc],["details",desc],["is_active",true]];
    const chosen=[],values=[];
    for(const [col,val] of candidates){if(cols.has(col)&&!chosen.some(x=>x[0]===col)){chosen.push([col,val]);values.push(val);}}
    if(!chosen.some(x=>["title_fa","title","name","service_name","service_title","label"].includes(x[0]))){
      sendJson(res,500,{ok:false,error:"ساختار جدول خدمات نیاز به بررسی مدیر فنی دارد."});return true;
    }
    const names=chosen.map(x=>'"'+x[0]+'"').join(",");
    const params=values.map((_,i)=>"$"+(i+1)).join(",");
    const q=await pool.query("INSERT INTO services("+names+") VALUES("+params+") RETURNING id",values);
    sendJson(res,201,{ok:true,serviceId:q.rows[0].id});return true;
  }
  if(req.method==="GET"&&pathName.endsWith("/admin/services")){
    const q=await pool.query("SELECT to_jsonb(s) AS service FROM services s ORDER BY id");
    sendJson(res,200,{ok:true,services:q.rows.map(x=>x.service)});return true;
  }
  const priceUpdateMatch=pathName.match(new RegExp("/admin/prices/([0-9]+)$"));
  if(req.method==="PUT"&&priceUpdateMatch){
    const d=JSON.parse(await readBody(req)||"{}");
    const title=String(d.itemTitle||"").trim();
    const min=d.minPrice===""||d.minPrice==null?null:Number(d.minPrice);
    const max=d.maxPrice===""||d.maxPrice==null?null:Number(d.maxPrice);
    if(!title||title.length>200||(min!==null&&(!Number.isFinite(min)||min<0))||
      (max!==null&&(!Number.isFinite(max)||max<0))||(min!==null&&max!==null&&min>max)){
      sendJson(res,400,{ok:false,error:"اطلاعات قیمت معتبر نیست."});return true;
    }
    const q=await pool.query(
      "UPDATE service_prices SET item_title=$2,min_price=$3,max_price=$4,currency=$5,note=$6,updated_at=NOW() WHERE id=$1 RETURNING id",
      [priceUpdateMatch[1],title,min,max,String(d.currency||"IRR").slice(0,10),String(d.note||"").slice(0,1000)]
    );
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount),priceId:q.rows[0]?.id});return true;
  }
  if(req.method==="GET"&&pathName.endsWith("/admin/prices")){
    const q=await pool.query("SELECT * FROM service_prices ORDER BY updated_at DESC");
    sendJson(res,200,{ok:true,prices:q.rows});return true;
  }
  if(req.method==="POST"&&pathName.endsWith("/admin/prices")){
    const d=JSON.parse(await readBody(req)||"{}"),title=String(d.itemTitle||"").trim();
    const min=d.minPrice===""||d.minPrice==null?null:Number(d.minPrice),max=d.maxPrice===""||d.maxPrice==null?null:Number(d.maxPrice);
    if(!Number.isInteger(Number(d.serviceId))||!title||title.length>200||(min!==null&&(!Number.isFinite(min)||min<0))||
      (max!==null&&(!Number.isFinite(max)||max<0))||(min!==null&&max!==null&&min>max)){
      sendJson(res,400,{ok:false,error:"اطلاعات قیمت معتبر نیست."});return true;
    }
    const q=await pool.query("INSERT INTO service_prices(service_id,item_title,min_price,max_price,currency,note) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",
      [Number(d.serviceId),title,min,max,String(d.currency||"IRR").slice(0,10),String(d.note||"").slice(0,1000)]);
    sendJson(res,201,{ok:true,price:q.rows[0]});return true;
  }
  sendJson(res,404,{ok:false,error:"مسیر مدیریت پیدا نشد."});return true;
}

async function handleTelegramUpdate(update) {
  const message = update && update.message;
  if (!message || !message.chat) return;
  const chatId = String(message.chat.id);
  const command = String(message.text || "").trim();
  let role = chatId === String(OWNER_CHAT_ID || "") ? "owner" : null;
  if (!role) {
    const access = await pool.query(
      "SELECT role FROM telegram_users WHERE chat_id=$1 AND is_active=TRUE LIMIT 1",
      [chatId]
    );
    role = access.rows[0]?.role || null;
  }
  if (!role) {
    await telegram("sendMessage", { chat_id: chatId, text: "این ربات خصوصی نوآوران سرویس است و شما هنوز دسترسی ندارید." });
    return;
  }
  if (command === "/start" || command === "/help") {
    await telegram("sendMessage", {
      chat_id: chatId,
      text: "ربات نوآوران سرویس متصل است.\n/status - وضعیت اتصال\n/id - شناسه تلگرام\n/schedule - ثبت زمان مراجعه\n/users - فهرست کاربران (مالک)\n/adduser - افزودن کاربر (مالک)\n/removeuser - حذف دسترسی (مالک)\n/role - تغییر نقش (مالک)\n/adminsetup - ساخت کد پنل مدیریت (مالک)"
    });
  } else if (command === "/status") {
    const result = await pool.query("SELECT COUNT(*)::int AS total FROM service_requests");
    await telegram("sendMessage", {
      chat_id: chatId,
      text: `اتصال برقرار است.\nتعداد درخواست‌های ثبت‌شده: ${result.rows[0].total}`
    });
  } else if (command === "/adminsetup" && role === "owner") {
    const setupToken = crypto.randomBytes(24).toString("base64url");
    const setupHash = crypto.createHash("sha256").update(setupToken).digest("hex");
    await pool.query("INSERT INTO admin_setup_tokens(token_hash,expires_at) VALUES($1,NOW()+INTERVAL '15 minutes')",[setupHash]);
    await telegram("sendMessage",{chat_id:chatId,text:`کد یک‌بارمصرف راه‌اندازی پنل مدیریت (اعتبار ۱۵ دقیقه):\n${setupToken}\n\nاین کد را محرمانه نگه دارید.`});
  } else if (command === "/users" && role === "owner") {
    const result = await pool.query("SELECT chat_id,display_name,role,is_active FROM telegram_users ORDER BY created_at DESC LIMIT 100");
    const rows = result.rows.map(u => `${u.chat_id} — ${u.display_name || "بدون نام"} — ${u.role} — ${u.is_active ? "فعال" : "غیرفعال"}`);
    await telegram("sendMessage", { chat_id: chatId, text: rows.length ? "کاربران ربات:\n" + rows.join("\n") : "هنوز کاربری اضافه نشده است." });
  } else if (command.startsWith("/adduser ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length >= 3 && /^-?\d+$/.test(parts[1]) && ["admin","technician","viewer"].includes(parts[2]) ? [command,parts[1],parts[2],parts.slice(3).join(" ")] : null;
    if (!m) await telegram("sendMessage", { chat_id: chatId, text: "فرمت: /adduser شناسه admin|technician|viewer نام" });
    else {
      await pool.query(`INSERT INTO telegram_users(chat_id,display_name,role,is_active)
        VALUES($1,$2,$3,TRUE) ON CONFLICT(chat_id) DO UPDATE
        SET display_name=EXCLUDED.display_name,role=EXCLUDED.role,is_active=TRUE`,
        [m[1],m[3].slice(0,150)||null,m[2]]);
      await telegram("sendMessage", { chat_id: chatId, text: `دسترسی ${m[1]} با نقش ${m[2]} فعال شد.` });
    }
  } else if (command.startsWith("/removeuser ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length === 2 && /^-?\d+$/.test(parts[1]) ? [command,parts[1]] : null;
    if (!m || m[1] === chatId || m[1] === String(OWNER_CHAT_ID)) {
      await telegram("sendMessage", { chat_id: chatId, text: "شناسه کاربر معتبر نیست یا حذف مالک مجاز نیست." });
    } else {
      const result = await pool.query("UPDATE telegram_users SET is_active=FALSE WHERE chat_id=$1 RETURNING chat_id",[m[1]]);
      await telegram("sendMessage", { chat_id: chatId, text: result.rowCount ? `دسترسی ${m[1]} غیرفعال شد.` : "کاربر پیدا نشد." });
    }
  } else if (command.startsWith("/role ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length === 3 && /^-?\d+$/.test(parts[1]) && ["admin","technician","viewer"].includes(parts[2]) ? [command,parts[1],parts[2]] : null;
    if (!m || m[1] === String(OWNER_CHAT_ID)) {
      await telegram("sendMessage", { chat_id: chatId, text: "فرمت: /role شناسه admin|technician|viewer" });
    } else {
      const result = await pool.query("UPDATE telegram_users SET role=$2 WHERE chat_id=$1 AND is_active=TRUE RETURNING chat_id",[m[1],m[2]]);
      await telegram("sendMessage", { chat_id: chatId, text: result.rowCount ? `نقش ${m[1]} به ${m[2]} تغییر کرد.` : "کاربر فعال پیدا نشد." });
    }
  } else if (command === "/id") {
    await telegram("sendMessage", { chat_id: chatId, text: `شناسه تلگرام شما: ${chatId}` });
  } else if (command.startsWith("/schedule ") && ["owner","admin","technician"].includes(role)) {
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
        ? `زمان‌بندی درخواست ${updated.rows[0].tracking_code} ثبت شد.\nمراجعه: ${visitStart} تا ${visitEnd}\nمدت تخمینی: ${duration}\nاتمام تقریبی: ${completion}\nتوضیح: ${note}`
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
  if (!requestOriginAllowed(req)) return sendJson(res,403,{ok:false,error:"Origin not allowed."});
  if (!checkRateLimit(req,"public-request",10,60*60*1000)) return sendJson(res,429,{ok:false,error:"تعداد درخواست‌ها زیاد است. یک ساعت بعد دوباره تلاش کنید."});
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
    const signedInCustomer = await authenticateCustomer(req);
    let customerId;
    if (signedInCustomer) {
      const updatedCustomer = await client.query(
        "UPDATE customers SET full_name=$1, city=$2 WHERE id=$3 RETURNING id",
        [name, city || "", signedInCustomer.customer_id]
      );
      if (!updatedCustomer.rowCount) throw new Error("حساب مشتری پیدا نشد.");
      customerId = updatedCustomer.rows[0].id;
    } else {
      const customerResult = await client.query(
        `INSERT INTO customers(full_name, phone, city, address)
         VALUES($1, $2, $3, '')
         RETURNING id`,
        [name, phone, city || ""]
      );
      customerId = customerResult.rows[0].id;
    }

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
        `SELECT
          to_regclass('public.services') IS NOT NULL AS services,
          to_regclass('public.service_requests') IS NOT NULL AS service_requests,
          to_regclass('public.request_attachments') IS NOT NULL AS request_attachments,
          to_regclass('public.customer_accounts') IS NOT NULL AS customer_accounts,
          to_regclass('public.admin_setup_tokens') IS NOT NULL AS admin_setup_tokens,
          to_regclass('public.auth_sessions') IS NOT NULL AS auth_sessions,
          to_regclass('public.admin_sessions') IS NOT NULL AS admin_sessions`
      );
      const checks = schema.rows[0] || {};
      schemaReady = Object.values(checks).every(Boolean);
      return sendJson(res,200,{
        ok:true,service:"Noavaran Service API",database,schemaReady,
        schemaChecks:checks,
        initialization:databaseInitialized?"complete":(databaseInitError?"failed":"running"),
        initializationError:databaseInitError,
        telegramConfigured:Boolean(BOT_TOKEN && OWNER_CHAT_ID)
      });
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

  if (req.method==="GET" && pathName.endsWith("/v1/services")) {
    try {
      const result=await pool.query("SELECT to_jsonb(s) AS service FROM services s WHERE COALESCE((to_jsonb(s)->>'is_active')::boolean,TRUE)=TRUE ORDER BY id");
      return sendJson(res,200,{ok:true,services:result.rows.map(row=>row.service)});
    } catch(err) {
      console.error("Public services failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت خدمات انجام نشد."});
    }
  }
  if (req.method==="GET" && pathName.endsWith("/v1/prices")) {
    try {
      const result=await pool.query(`SELECT p.id,p.service_id,p.item_title,p.min_price,p.max_price,p.currency,p.note,
        COALESCE(to_jsonb(s)->>'title_fa',to_jsonb(s)->>'title',to_jsonb(s)->>'name',to_jsonb(s)->>'service_name') AS service_title
        FROM service_prices p LEFT JOIN services s ON s.id=p.service_id
        WHERE COALESCE(p.is_active,TRUE)=TRUE ORDER BY p.updated_at DESC`);
      return sendJson(res,200,{ok:true,prices:result.rows});
    } catch(err) {
      console.error("Public prices failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت قیمت‌ها انجام نشد."});
    }
  }

  try {
    if (await handleAdminRoutes(req, res, pathName)) return;
    if (await handleCustomerAuth(req, res, pathName)) return;
  } catch (err) {
    console.error("Customer API failed:", err.message);
    return sendJson(res, 500, { ok: false, error: "خطای داخلی سرور." });
  }

  // cPanel Passenger may strip the /api mount prefix, so match both forms.
  const attachmentMatch = pathName.match(new RegExp("(?:/api)?/v1/attachments/([0-9a-f-]{36})$","i"));
  if (req.method === "GET" && attachmentMatch) {
    try {
      const customer = await authenticateCustomer(req);
      if (!customer) return sendJson(res,401,{ok:false,error:"برای دریافت فایل وارد حساب کاربری شوید."});
      const result = await pool.query(
        `SELECT a.original_name,a.mime_type,a.size_bytes,a.storage_name
         FROM request_attachments a
         JOIN service_requests r ON r.id=a.request_id
         WHERE a.id=$1 AND r.customer_id=$2 LIMIT 1`,
        [attachmentMatch[1],customer.customer_id]
      );
      if (!result.rowCount) return sendJson(res,404,{ok:false,error:"فایل پیدا نشد."});
      const file=result.rows[0],filePath=path.join(uploadDir,file.storage_name);
      if (!fs.existsSync(filePath)) return sendJson(res,404,{ok:false,error:"فایل در دسترس نیست."});
      res.writeHead(200,{
        "content-type":file.mime_type,
        "content-length":file.size_bytes,
        "content-disposition":`attachment; filename*=UTF-8''${encodeURIComponent(file.original_name)}`,
        "cache-control":"private, no-store",
        "x-content-type-options":"nosniff",
        "access-control-allow-origin":PUBLIC_BASE_URL,
        "vary":"Origin"
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    } catch(err) {
      console.error("Attachment download failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت فایل انجام نشد."});
    }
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

async function configureTelegramWebhook() {
  if (!BOT_TOKEN || !WEBHOOK_SECRET || !PUBLIC_BASE_URL || !databaseInitialized) return;
  try {
    await telegram("setMyCommands", {
      commands: [
        { command: "start", description: "شروع و نمایش راهنما" },
        { command: "help", description: "راهنمای ربات" },
        { command: "status", description: "وضعیت اتصال و تعداد درخواست‌ها" },
        { command: "id", description: "نمایش شناسه تلگرام من" },
        { command: "schedule", description: "راهنمای زمان‌بندی مراجعه" },
        { command: "users", description: "فهرست کاربران (ویژه مالک)" },
        { command: "adduser", description: "افزودن کاربر (ویژه مالک)" },
        { command: "removeuser", description: "حذف دسترسی کاربر (ویژه مالک)" },
        { command: "role", description: "تغییر نقش کاربر (ویژه مالک)" },
        { command: "adminsetup", description: "کد ورود پنل مدیریت (ویژه مالک)" }
      ]
    });
    await telegram("setChatMenuButton", { menu_button: { type: "commands" } });
    await telegram("setWebhook", {
      url: `${PUBLIC_BASE_URL}/api/telegram/webhook`,
      secret_token: WEBHOOK_SECRET,
      allowed_updates: ["message"]
    });
    const info = await telegram("getWebhookInfo");
    console.log("TELEGRAM_WEBHOOK_CONFIGURED", JSON.stringify({
      urlConfigured: Boolean(info.result && info.result.url),
      pendingUpdates: info.result?.pending_update_count || 0,
      lastErrorDate: info.result?.last_error_date || null,
      lastErrorMessage: info.result?.last_error_message || null
    }));
  } catch (err) {
    console.error("Telegram webhook setup failed:", err.message);
  }
}

server.listen(PORT, "0.0.0.0", async () => {
  console.log(`Noavaran Service API listening on port ${PORT}`);
  try {
    await initializeDatabase();
    await configureTelegramWebhook();
  } catch (err) {
    databaseInitError = String(err.message || err).slice(0,500);
    console.error("Startup initialization failed:", err.message);
  }
});

// Retry webhook registration periodically so DNS/SSL recovery does not require
// a manual Node application restart.
const webhookRetryTimer = setInterval(() => {
  configureTelegramWebhook().catch(err => console.error("Webhook retry failed:", err.message));
}, 5 * 60 * 1000);
if (webhookRetryTimer.unref) webhookRetryTimer.unref();

process.on("SIGTERM", async () => {
  await pool.end();
  process.exit(0);
});));
  if(req.method==='PUT'&&assignMatch){
    if(!canAssign){sendJson(res,403,{ok:false,error:'اجازه ارجاع درخواست را ندارید.'});return true;}
    const d=JSON.parse(await readBody(req)||'{}'),staffId=Number(d.staffId);
    const staff=await pool.query(`SELECT u.id,u.full_name FROM users u JOIN user_roles ur ON ur.user_id=u.id JOIN roles r ON r.id=ur.role_id
      WHERE u.id=$1 AND u.is_active=TRUE AND r.name='technician' LIMIT 1`,[staffId]);
    if(!staff.rowCount){sendJson(res,400,{ok:false,error:'سرویس‌کار فعال انتخاب نشده است.'});return true;}
    const q=await pool.query("UPDATE service_requests SET assigned_to_user_id=$2,updated_at=NOW() WHERE id=$1 AND schedule_approved_at IS NOT NULL RETURNING tracking_code",[assignMatch[1],staffId]);
    if(!q.rowCount){sendJson(res,409,{ok:false,error:'ابتدا زمان درخواست باید تأیید شود یا درخواست پیدا نشد.'});return true;}
    await audit('request_assigned','service_request',Number(assignMatch[1]),{staffId,staffName:staff.rows[0].full_name,trackingCode:q.rows[0].tracking_code});
    sendJson(res,200,{ok:true});return true;
  }
  const historyMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/history$"));
  if(req.method==="GET"&&historyMatch){
    const q=await pool.query(`SELECT h.old_status,h.new_status,h.note,h.created_at,u.full_name AS changed_by
      FROM request_status_history h LEFT JOIN users u ON u.id=h.changed_by
      WHERE h.request_id=$1 ORDER BY h.created_at DESC LIMIT 100`,[historyMatch[1]]);
    sendJson(res,200,{ok:true,history:q.rows});return true;
  }
  const adminAttachmentMatch=pathName.match(new RegExp("(?:/api)?/v1/admin/attachments/([0-9a-f-]{36})$","i"));
  if(req.method==="GET"&&adminAttachmentMatch){
    const q=await pool.query("SELECT original_name,mime_type,size_bytes,storage_name FROM request_attachments WHERE id=$1",[adminAttachmentMatch[1]]);
    if(!q.rowCount){sendJson(res,404,{ok:false,error:"فایل پیدا نشد."});return true;}
    const file=q.rows[0],filePath=path.join(uploadDir,file.storage_name);
    if(!fs.existsSync(filePath)){sendJson(res,404,{ok:false,error:"فایل در دسترس نیست."});return true;}
    res.writeHead(200,{"content-type":file.mime_type,"content-length":file.size_bytes,
      "content-disposition":`attachment; filename*=UTF-8''${encodeURIComponent(file.original_name)}`,
      "cache-control":"private, no-store","x-content-type-options":"nosniff"});
    fs.createReadStream(filePath).pipe(res);return true;
  }
  const statusMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/status$"));
  if(req.method==="PUT"&&statusMatch){
    const d=JSON.parse(await readBody(req)||"{}"),allowed=["pending","approved","in_progress","completed","cancelled"];
    if(!allowed.includes(d.status)){sendJson(res,400,{ok:false,error:"وضعیت معتبر نیست."});return true;}
    const client=await pool.connect();
    try{
      await client.query("BEGIN");
      const old=await client.query("SELECT status FROM service_requests WHERE id=$1 FOR UPDATE",[statusMatch[1]]);
      if(!old.rowCount){await client.query("ROLLBACK");sendJson(res,404,{ok:false,error:"درخواست پیدا نشد."});return true;}
      await client.query("UPDATE service_requests SET status=$2,updated_at=NOW() WHERE id=$1",[statusMatch[1],d.status]);
      await client.query("INSERT INTO request_status_history(request_id,old_status,new_status,changed_by,note) VALUES($1,$2,$3,$4,$5)",
        [statusMatch[1],old.rows[0].status,d.status,admin.id,String(d.note||"تغییر از پنل مدیریت").slice(0,1000)]);
      await client.query("COMMIT");sendJson(res,200,{ok:true});return true;
    }catch(e){await client.query("ROLLBACK");console.error("Status update:",e.message);sendJson(res,500,{ok:false,error:"تغییر وضعیت انجام نشد."});return true;}
    finally{client.release();}
  }
  const scheduleMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/schedule$"));
  if(req.method==="PUT"&&scheduleMatch){
    const d=JSON.parse(await readBody(req)||"{}"),start=d.visitStart?new Date(d.visitStart):null,end=d.visitEnd?new Date(d.visitEnd):null,done=d.completion?new Date(d.completion):null;
    if((start&&!Number.isFinite(start.getTime()))||(end&&!Number.isFinite(end.getTime()))||(done&&!Number.isFinite(done.getTime()))||
      (start&&end&&end<=start)||(done&&start&&done<start)||String(d.duration||"").length>80||String(d.note||"").length>1000){
      sendJson(res,400,{ok:false,error:"زمان‌بندی معتبر نیست."});return true;
    }
    const q=await pool.query(`UPDATE service_requests SET estimated_visit_start=$2,estimated_visit_end=$3,
      estimated_duration=$4,estimated_completion=$5,schedule_note=$6,updated_at=NOW()
      WHERE id=$1 RETURNING tracking_code`,[scheduleMatch[1],start,end,String(d.duration||""),done,String(d.note||"")]);
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount),trackingCode:q.rows[0]?.tracking_code});return true;
  }
  const serviceUpdateMatch=pathName.match(new RegExp("/admin/services/([0-9]+)$"));
  if(req.method==="PUT"&&serviceUpdateMatch){
    const d=JSON.parse(await readBody(req)||"{}");
    const fa=String(d.titleFa||"").trim(),en=String(d.titleEn||"").trim(),desc=String(d.descriptionFa||"").trim();
    if(fa.length<2||fa.length>200||en.length>200||desc.length>2000){sendJson(res,400,{ok:false,error:"اطلاعات خدمت معتبر نیست."});return true;}
    const meta=await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='services'");
    const cols=new Set(meta.rows.map(x=>x.column_name));
    const candidates=[["title_fa",fa],["title",fa],["name",fa],["service_name",fa],["service_title",fa],["label",fa],["title_en",en],["name_en",en],["service_name_en",en],["description_fa",desc],["description",desc],["details",desc],["is_active",d.isActive!==false]];
    const chosen=[];for(const [col,val] of candidates){if(cols.has(col)&&!chosen.some(x=>x[0]===col))chosen.push([col,val]);}
    if(!chosen.length){sendJson(res,400,{ok:false,error:"فیلدی برای ویرایش خدمت پیدا نشد."});return true;}
    const sets=chosen.map((x,i)=>String.fromCharCode(34)+x[0]+String.fromCharCode(34)+"=$"+(i+1)).join(",");
    const vals=chosen.map(x=>x[1]);vals.push(serviceUpdateMatch[1]);
    const q=await pool.query("UPDATE services SET "+sets+" WHERE id=$"+vals.length+" RETURNING id",vals);
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount)});return true;
  }
  if(req.method==="POST"&&pathName.endsWith("/admin/services")){
    const d=JSON.parse(await readBody(req)||"{}");
    const fa=String(d.titleFa||"").trim(),en=String(d.titleEn||"").trim(),desc=String(d.descriptionFa||"").trim();
    if(fa.length<2||fa.length>200||en.length>200||desc.length>2000){
      sendJson(res,400,{ok:false,error:"عنوان فارسی خدمت الزامی است."});return true;
    }
    const meta=await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='services'");
    const cols=new Set(meta.rows.map(x=>x.column_name));
    const candidates=[["title_fa",fa],["title",fa],["name",fa],["service_name",fa],["service_title",fa],["label",fa],
      ["title_en",en],["name_en",en],["service_name_en",en],["description_fa",desc],["description",desc],["details",desc],["is_active",true]];
    const chosen=[],values=[];
    for(const [col,val] of candidates){if(cols.has(col)&&!chosen.some(x=>x[0]===col)){chosen.push([col,val]);values.push(val);}}
    if(!chosen.some(x=>["title_fa","title","name","service_name","service_title","label"].includes(x[0]))){
      sendJson(res,500,{ok:false,error:"ساختار جدول خدمات نیاز به بررسی مدیر فنی دارد."});return true;
    }
    const names=chosen.map(x=>'"'+x[0]+'"').join(",");
    const params=values.map((_,i)=>"$"+(i+1)).join(",");
    const q=await pool.query("INSERT INTO services("+names+") VALUES("+params+") RETURNING id",values);
    sendJson(res,201,{ok:true,serviceId:q.rows[0].id});return true;
  }
  if(req.method==="GET"&&pathName.endsWith("/admin/services")){
    const q=await pool.query("SELECT to_jsonb(s) AS service FROM services s ORDER BY id");
    sendJson(res,200,{ok:true,services:q.rows.map(x=>x.service)});return true;
  }
  const priceUpdateMatch=pathName.match(new RegExp("/admin/prices/([0-9]+)$"));
  if(req.method==="PUT"&&priceUpdateMatch){
    const d=JSON.parse(await readBody(req)||"{}");
    const title=String(d.itemTitle||"").trim();
    const min=d.minPrice===""||d.minPrice==null?null:Number(d.minPrice);
    const max=d.maxPrice===""||d.maxPrice==null?null:Number(d.maxPrice);
    if(!title||title.length>200||(min!==null&&(!Number.isFinite(min)||min<0))||
      (max!==null&&(!Number.isFinite(max)||max<0))||(min!==null&&max!==null&&min>max)){
      sendJson(res,400,{ok:false,error:"اطلاعات قیمت معتبر نیست."});return true;
    }
    const q=await pool.query(
      "UPDATE service_prices SET item_title=$2,min_price=$3,max_price=$4,currency=$5,note=$6,updated_at=NOW() WHERE id=$1 RETURNING id",
      [priceUpdateMatch[1],title,min,max,String(d.currency||"IRR").slice(0,10),String(d.note||"").slice(0,1000)]
    );
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount),priceId:q.rows[0]?.id});return true;
  }
  if(req.method==="GET"&&pathName.endsWith("/admin/prices")){
    const q=await pool.query("SELECT * FROM service_prices ORDER BY updated_at DESC");
    sendJson(res,200,{ok:true,prices:q.rows});return true;
  }
  if(req.method==="POST"&&pathName.endsWith("/admin/prices")){
    const d=JSON.parse(await readBody(req)||"{}"),title=String(d.itemTitle||"").trim();
    const min=d.minPrice===""||d.minPrice==null?null:Number(d.minPrice),max=d.maxPrice===""||d.maxPrice==null?null:Number(d.maxPrice);
    if(!Number.isInteger(Number(d.serviceId))||!title||title.length>200||(min!==null&&(!Number.isFinite(min)||min<0))||
      (max!==null&&(!Number.isFinite(max)||max<0))||(min!==null&&max!==null&&min>max)){
      sendJson(res,400,{ok:false,error:"اطلاعات قیمت معتبر نیست."});return true;
    }
    const q=await pool.query("INSERT INTO service_prices(service_id,item_title,min_price,max_price,currency,note) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",
      [Number(d.serviceId),title,min,max,String(d.currency||"IRR").slice(0,10),String(d.note||"").slice(0,1000)]);
    sendJson(res,201,{ok:true,price:q.rows[0]});return true;
  }
  sendJson(res,404,{ok:false,error:"مسیر مدیریت پیدا نشد."});return true;
}

async function handleTelegramUpdate(update) {
  const message = update && update.message;
  if (!message || !message.chat) return;
  const chatId = String(message.chat.id);
  const command = String(message.text || "").trim();
  let role = chatId === String(OWNER_CHAT_ID || "") ? "owner" : null;
  if (!role) {
    const access = await pool.query(
      "SELECT role FROM telegram_users WHERE chat_id=$1 AND is_active=TRUE LIMIT 1",
      [chatId]
    );
    role = access.rows[0]?.role || null;
  }
  if (!role) {
    await telegram("sendMessage", { chat_id: chatId, text: "این ربات خصوصی نوآوران سرویس است و شما هنوز دسترسی ندارید." });
    return;
  }
  if (command === "/start" || command === "/help") {
    await telegram("sendMessage", {
      chat_id: chatId,
      text: "ربات نوآوران سرویس متصل است.\n/status - وضعیت اتصال\n/id - شناسه تلگرام\n/schedule - ثبت زمان مراجعه\n/users - فهرست کاربران (مالک)\n/adduser - افزودن کاربر (مالک)\n/removeuser - حذف دسترسی (مالک)\n/role - تغییر نقش (مالک)\n/adminsetup - ساخت کد پنل مدیریت (مالک)"
    });
  } else if (command === "/status") {
    const result = await pool.query("SELECT COUNT(*)::int AS total FROM service_requests");
    await telegram("sendMessage", {
      chat_id: chatId,
      text: `اتصال برقرار است.\nتعداد درخواست‌های ثبت‌شده: ${result.rows[0].total}`
    });
  } else if (command === "/adminsetup" && role === "owner") {
    const setupToken = crypto.randomBytes(24).toString("base64url");
    const setupHash = crypto.createHash("sha256").update(setupToken).digest("hex");
    await pool.query("INSERT INTO admin_setup_tokens(token_hash,expires_at) VALUES($1,NOW()+INTERVAL '15 minutes')",[setupHash]);
    await telegram("sendMessage",{chat_id:chatId,text:`کد یک‌بارمصرف راه‌اندازی پنل مدیریت (اعتبار ۱۵ دقیقه):\n${setupToken}\n\nاین کد را محرمانه نگه دارید.`});
  } else if (command === "/users" && role === "owner") {
    const result = await pool.query("SELECT chat_id,display_name,role,is_active FROM telegram_users ORDER BY created_at DESC LIMIT 100");
    const rows = result.rows.map(u => `${u.chat_id} — ${u.display_name || "بدون نام"} — ${u.role} — ${u.is_active ? "فعال" : "غیرفعال"}`);
    await telegram("sendMessage", { chat_id: chatId, text: rows.length ? "کاربران ربات:\n" + rows.join("\n") : "هنوز کاربری اضافه نشده است." });
  } else if (command.startsWith("/adduser ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length >= 3 && /^-?\d+$/.test(parts[1]) && ["admin","technician","viewer"].includes(parts[2]) ? [command,parts[1],parts[2],parts.slice(3).join(" ")] : null;
    if (!m) await telegram("sendMessage", { chat_id: chatId, text: "فرمت: /adduser شناسه admin|technician|viewer نام" });
    else {
      await pool.query(`INSERT INTO telegram_users(chat_id,display_name,role,is_active)
        VALUES($1,$2,$3,TRUE) ON CONFLICT(chat_id) DO UPDATE
        SET display_name=EXCLUDED.display_name,role=EXCLUDED.role,is_active=TRUE`,
        [m[1],m[3].slice(0,150)||null,m[2]]);
      await telegram("sendMessage", { chat_id: chatId, text: `دسترسی ${m[1]} با نقش ${m[2]} فعال شد.` });
    }
  } else if (command.startsWith("/removeuser ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length === 2 && /^-?\d+$/.test(parts[1]) ? [command,parts[1]] : null;
    if (!m || m[1] === chatId || m[1] === String(OWNER_CHAT_ID)) {
      await telegram("sendMessage", { chat_id: chatId, text: "شناسه کاربر معتبر نیست یا حذف مالک مجاز نیست." });
    } else {
      const result = await pool.query("UPDATE telegram_users SET is_active=FALSE WHERE chat_id=$1 RETURNING chat_id",[m[1]]);
      await telegram("sendMessage", { chat_id: chatId, text: result.rowCount ? `دسترسی ${m[1]} غیرفعال شد.` : "کاربر پیدا نشد." });
    }
  } else if (command.startsWith("/role ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length === 3 && /^-?\d+$/.test(parts[1]) && ["admin","technician","viewer"].includes(parts[2]) ? [command,parts[1],parts[2]] : null;
    if (!m || m[1] === String(OWNER_CHAT_ID)) {
      await telegram("sendMessage", { chat_id: chatId, text: "فرمت: /role شناسه admin|technician|viewer" });
    } else {
      const result = await pool.query("UPDATE telegram_users SET role=$2 WHERE chat_id=$1 AND is_active=TRUE RETURNING chat_id",[m[1],m[2]]);
      await telegram("sendMessage", { chat_id: chatId, text: result.rowCount ? `نقش ${m[1]} به ${m[2]} تغییر کرد.` : "کاربر فعال پیدا نشد." });
    }
  } else if (command === "/id") {
    await telegram("sendMessage", { chat_id: chatId, text: `شناسه تلگرام شما: ${chatId}` });
  } else if (command.startsWith("/schedule ") && ["owner","admin","technician"].includes(role)) {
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
        ? `زمان‌بندی درخواست ${updated.rows[0].tracking_code} ثبت شد.\nمراجعه: ${visitStart} تا ${visitEnd}\nمدت تخمینی: ${duration}\nاتمام تقریبی: ${completion}\nتوضیح: ${note}`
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
  if (!requestOriginAllowed(req)) return sendJson(res,403,{ok:false,error:"Origin not allowed."});
  if (!checkRateLimit(req,"public-request",10,60*60*1000)) return sendJson(res,429,{ok:false,error:"تعداد درخواست‌ها زیاد است. یک ساعت بعد دوباره تلاش کنید."});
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
    const signedInCustomer = await authenticateCustomer(req);
    let customerId;
    if (signedInCustomer) {
      const updatedCustomer = await client.query(
        "UPDATE customers SET full_name=$1, city=$2 WHERE id=$3 RETURNING id",
        [name, city || "", signedInCustomer.customer_id]
      );
      if (!updatedCustomer.rowCount) throw new Error("حساب مشتری پیدا نشد.");
      customerId = updatedCustomer.rows[0].id;
    } else {
      const customerResult = await client.query(
        `INSERT INTO customers(full_name, phone, city, address)
         VALUES($1, $2, $3, '')
         RETURNING id`,
        [name, phone, city || ""]
      );
      customerId = customerResult.rows[0].id;
    }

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
        `SELECT
          to_regclass('public.services') IS NOT NULL AS services,
          to_regclass('public.service_requests') IS NOT NULL AS service_requests,
          to_regclass('public.request_attachments') IS NOT NULL AS request_attachments,
          to_regclass('public.customer_accounts') IS NOT NULL AS customer_accounts,
          to_regclass('public.admin_setup_tokens') IS NOT NULL AS admin_setup_tokens,
          to_regclass('public.auth_sessions') IS NOT NULL AS auth_sessions,
          to_regclass('public.admin_sessions') IS NOT NULL AS admin_sessions`
      );
      const checks = schema.rows[0] || {};
      schemaReady = Object.values(checks).every(Boolean);
      return sendJson(res,200,{
        ok:true,service:"Noavaran Service API",database,schemaReady,
        schemaChecks:checks,
        initialization:databaseInitialized?"complete":(databaseInitError?"failed":"running"),
        initializationError:databaseInitError,
        telegramConfigured:Boolean(BOT_TOKEN && OWNER_CHAT_ID)
      });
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

  if (req.method==="GET" && pathName.endsWith("/v1/services")) {
    try {
      const result=await pool.query("SELECT to_jsonb(s) AS service FROM services s WHERE COALESCE((to_jsonb(s)->>'is_active')::boolean,TRUE)=TRUE ORDER BY id");
      return sendJson(res,200,{ok:true,services:result.rows.map(row=>row.service)});
    } catch(err) {
      console.error("Public services failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت خدمات انجام نشد."});
    }
  }
  if (req.method==="GET" && pathName.endsWith("/v1/prices")) {
    try {
      const result=await pool.query(`SELECT p.id,p.service_id,p.item_title,p.min_price,p.max_price,p.currency,p.note,
        COALESCE(to_jsonb(s)->>'title_fa',to_jsonb(s)->>'title',to_jsonb(s)->>'name',to_jsonb(s)->>'service_name') AS service_title
        FROM service_prices p LEFT JOIN services s ON s.id=p.service_id
        WHERE COALESCE(p.is_active,TRUE)=TRUE ORDER BY p.updated_at DESC`);
      return sendJson(res,200,{ok:true,prices:result.rows});
    } catch(err) {
      console.error("Public prices failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت قیمت‌ها انجام نشد."});
    }
  }

  try {
    if (await handleAdminRoutes(req, res, pathName)) return;
    if (await handleCustomerAuth(req, res, pathName)) return;
  } catch (err) {
    console.error("Customer API failed:", err.message);
    return sendJson(res, 500, { ok: false, error: "خطای داخلی سرور." });
  }

  // cPanel Passenger may strip the /api mount prefix, so match both forms.
  const attachmentMatch = pathName.match(new RegExp("(?:/api)?/v1/attachments/([0-9a-f-]{36})$","i"));
  if (req.method === "GET" && attachmentMatch) {
    try {
      const customer = await authenticateCustomer(req);
      if (!customer) return sendJson(res,401,{ok:false,error:"برای دریافت فایل وارد حساب کاربری شوید."});
      const result = await pool.query(
        `SELECT a.original_name,a.mime_type,a.size_bytes,a.storage_name
         FROM request_attachments a
         JOIN service_requests r ON r.id=a.request_id
         WHERE a.id=$1 AND r.customer_id=$2 LIMIT 1`,
        [attachmentMatch[1],customer.customer_id]
      );
      if (!result.rowCount) return sendJson(res,404,{ok:false,error:"فایل پیدا نشد."});
      const file=result.rows[0],filePath=path.join(uploadDir,file.storage_name);
      if (!fs.existsSync(filePath)) return sendJson(res,404,{ok:false,error:"فایل در دسترس نیست."});
      res.writeHead(200,{
        "content-type":file.mime_type,
        "content-length":file.size_bytes,
        "content-disposition":`attachment; filename*=UTF-8''${encodeURIComponent(file.original_name)}`,
        "cache-control":"private, no-store",
        "x-content-type-options":"nosniff",
        "access-control-allow-origin":PUBLIC_BASE_URL,
        "vary":"Origin"
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    } catch(err) {
      console.error("Attachment download failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت فایل انجام نشد."});
    }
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

async function configureTelegramWebhook() {
  if (!BOT_TOKEN || !WEBHOOK_SECRET || !PUBLIC_BASE_URL || !databaseInitialized) return;
  try {
    await telegram("setMyCommands", {
      commands: [
        { command: "start", description: "شروع و نمایش راهنما" },
        { command: "help", description: "راهنمای ربات" },
        { command: "status", description: "وضعیت اتصال و تعداد درخواست‌ها" },
        { command: "id", description: "نمایش شناسه تلگرام من" },
        { command: "schedule", description: "راهنمای زمان‌بندی مراجعه" },
        { command: "users", description: "فهرست کاربران (ویژه مالک)" },
        { command: "adduser", description: "افزودن کاربر (ویژه مالک)" },
        { command: "removeuser", description: "حذف دسترسی کاربر (ویژه مالک)" },
        { command: "role", description: "تغییر نقش کاربر (ویژه مالک)" },
        { command: "adminsetup", description: "کد ورود پنل مدیریت (ویژه مالک)" }
      ]
    });
    await telegram("setChatMenuButton", { menu_button: { type: "commands" } });
    await telegram("setWebhook", {
      url: `${PUBLIC_BASE_URL}/api/telegram/webhook`,
      secret_token: WEBHOOK_SECRET,
      allowed_updates: ["message"]
    });
    const info = await telegram("getWebhookInfo");
    console.log("TELEGRAM_WEBHOOK_CONFIGURED", JSON.stringify({
      urlConfigured: Boolean(info.result && info.result.url),
      pendingUpdates: info.result?.pending_update_count || 0,
      lastErrorDate: info.result?.last_error_date || null,
      lastErrorMessage: info.result?.last_error_message || null
    }));
  } catch (err) {
    console.error("Telegram webhook setup failed:", err.message);
  }
}

server.listen(PORT, "0.0.0.0", async () => {
  console.log(`Noavaran Service API listening on port ${PORT}`);
  try {
    await initializeDatabase();
    await configureTelegramWebhook();
  } catch (err) {
    databaseInitError = String(err.message || err).slice(0,500);
    console.error("Startup initialization failed:", err.message);
  }
});

// Retry webhook registration periodically so DNS/SSL recovery does not require
// a manual Node application restart.
const webhookRetryTimer = setInterval(() => {
  configureTelegramWebhook().catch(err => console.error("Webhook retry failed:", err.message));
}, 5 * 60 * 1000);
if (webhookRetryTimer.unref) webhookRetryTimer.unref();

process.on("SIGTERM", async () => {
  await pool.end();
  process.exit(0);
});));
  if(req.method==='PUT'&&assignMatch){
    if(!canAssign){sendJson(res,403,{ok:false,error:'اجازه ارجاع درخواست را ندارید.'});return true;}
    const d=JSON.parse(await readBody(req)||'{}'),staffId=Number(d.staffId);
    const staff=await pool.query(`SELECT u.id,u.full_name FROM users u JOIN user_roles ur ON ur.user_id=u.id JOIN roles r ON r.id=ur.role_id WHERE u.id=$1 AND u.is_active=TRUE AND r.name='technician' LIMIT 1`,[staffId]);
    if(!staff.rowCount){sendJson(res,400,{ok:false,error:'سرویس‌کار فعال انتخاب نشده است.'});return true;}
    const q=await pool.query("UPDATE service_requests SET assigned_to_user_id=$2,updated_at=NOW() WHERE id=$1 AND schedule_approved_at IS NOT NULL RETURNING tracking_code",[assignMatch[1],staffId]);
    if(!q.rowCount){sendJson(res,409,{ok:false,error:'ابتدا زمان درخواست باید تأیید شود یا درخواست پیدا نشد.'});return true;}
    await audit('request_assigned','service_request',Number(assignMatch[1]),{staffId,staffName:staff.rows[0].full_name,trackingCode:q.rows[0].tracking_code});
    sendJson(res,200,{ok:true});return true;
  }
  const historyMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/history$"));

  if(req.method==="GET"&&historyMatch){
    const q=await pool.query(`SELECT h.old_status,h.new_status,h.note,h.created_at,u.full_name AS changed_by
      FROM request_status_history h LEFT JOIN users u ON u.id=h.changed_by
      WHERE h.request_id=$1 ORDER BY h.created_at DESC LIMIT 100`,[historyMatch[1]]);
    sendJson(res,200,{ok:true,history:q.rows});return true;
  }
  const adminAttachmentMatch=pathName.match(new RegExp("(?:/api)?/v1/admin/attachments/([0-9a-f-]{36})$","i"));
  if(req.method==="GET"&&adminAttachmentMatch){
    const q=await pool.query("SELECT original_name,mime_type,size_bytes,storage_name FROM request_attachments WHERE id=$1",[adminAttachmentMatch[1]]);
    if(!q.rowCount){sendJson(res,404,{ok:false,error:"فایل پیدا نشد."});return true;}
    const file=q.rows[0],filePath=path.join(uploadDir,file.storage_name);
    if(!fs.existsSync(filePath)){sendJson(res,404,{ok:false,error:"فایل در دسترس نیست."});return true;}
    res.writeHead(200,{"content-type":file.mime_type,"content-length":file.size_bytes,
      "content-disposition":`attachment; filename*=UTF-8''${encodeURIComponent(file.original_name)}`,
      "cache-control":"private, no-store","x-content-type-options":"nosniff"});
    fs.createReadStream(filePath).pipe(res);return true;
  }
  const statusMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/status$"));
  if(req.method==="PUT"&&statusMatch){
    const d=JSON.parse(await readBody(req)||"{}"),allowed=["pending","approved","in_progress","completed","cancelled"];
    if(admin.role==='receptionist'&&!['pending','approved','cancelled'].includes(d.status)){sendJson(res,403,{ok:false,error:'منشی فقط می‌تواند درخواست را تأیید یا لغو کند.'});return true;}
    if(admin.role==='technician'&&!['in_progress','completed'].includes(d.status)){sendJson(res,403,{ok:false,error:'سرویس‌کار فقط می‌تواند وضعیت کار ارجاع‌شده را تغییر دهد.'});return true;}
    if(!allowed.includes(d.status)){sendJson(res,400,{ok:false,error:"وضعیت معتبر نیست."});return true;}
    const client=await pool.connect();
    try{
      await client.query("BEGIN");
      const old=await client.query("SELECT status,assigned_to_user_id,tracking_code FROM service_requests WHERE id=$1 FOR UPDATE",[statusMatch[1]]);
      if(admin.role==='technician'&&String(old.rows[0]?.assigned_to_user_id)!==String(admin.id)){await client.query('ROLLBACK');sendJson(res,403,{ok:false,error:'این درخواست به شما ارجاع نشده است.'});return true;}
      if(!old.rowCount){await client.query("ROLLBACK");sendJson(res,404,{ok:false,error:"درخواست پیدا نشد."});return true;}
      await client.query("UPDATE service_requests SET status=$2,updated_at=NOW() WHERE id=$1",[statusMatch[1],d.status]);
      await client.query("INSERT INTO request_status_history(request_id,old_status,new_status,changed_by,note) VALUES($1,$2,$3,$4,$5)",
        [statusMatch[1],old.rows[0].status,d.status,admin.id,String(d.note||"تغییر از پنل مدیریت").slice(0,1000)]);
      await client.query("COMMIT");await audit('request_status_changed','service_request',Number(statusMatch[1]),{oldStatus:old.rows[0].status,newStatus:d.status,note:String(d.note||'').slice(0,1000),trackingCode:old.rows[0].tracking_code});sendJson(res,200,{ok:true});return true;
    }catch(e){await client.query("ROLLBACK");console.error("Status update:",e.message);sendJson(res,500,{ok:false,error:"تغییر وضعیت انجام نشد."});return true;}
    finally{client.release();}
  }
  const scheduleMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/schedule$"));
  if(req.method==="PUT"&&scheduleMatch){
    if(!canSchedule){sendJson(res,403,{ok:false,error:'سرویس‌کار اجازه تغییر زمان‌بندی را ندارد.'});return true;}
    const d=JSON.parse(await readBody(req)||"{}"),start=d.visitStart?new Date(d.visitStart):null,end=d.visitEnd?new Date(d.visitEnd):null,done=d.completion?new Date(d.completion):null;
    if((start&&!Number.isFinite(start.getTime()))||(end&&!Number.isFinite(end.getTime()))||(done&&!Number.isFinite(done.getTime()))||
      (start&&end&&end<=start)||(done&&start&&done<start)||String(d.duration||"").length>80||String(d.note||"").length>1000){
      sendJson(res,400,{ok:false,error:"زمان‌بندی معتبر نیست."});return true;
    }
    const q=await pool.query(`UPDATE service_requests SET estimated_visit_start=$2,estimated_visit_end=$3,
      estimated_duration=$4,estimated_completion=$5,schedule_note=$6,updated_at=NOW()
      WHERE id=$1 RETURNING tracking_code`,[scheduleMatch[1],start,end,String(d.duration||""),done,String(d.note||"")]);
    if(q.rowCount)await audit('request_schedule_updated','service_request',Number(scheduleMatch[1]),{trackingCode:q.rows[0].tracking_code});
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount),trackingCode:q.rows[0]?.tracking_code});return true;
  }
  if(admin.role!=='owner'&&admin.role!=='admin'&&(pathName.includes('/admin/services')||pathName.includes('/admin/prices'))){sendJson(res,403,{ok:false,error:'به مدیریت خدمات و قیمت‌ها دسترسی ندارید.'});return true;}
  const serviceUpdateMatch=pathName.match(new RegExp("/admin/services/([0-9]+)$"));
  if(req.method==="PUT"&&serviceUpdateMatch){
    const d=JSON.parse(await readBody(req)||"{}");
    const fa=String(d.titleFa||"").trim(),en=String(d.titleEn||"").trim(),desc=String(d.descriptionFa||"").trim();
    if(fa.length<2||fa.length>200||en.length>200||desc.length>2000){sendJson(res,400,{ok:false,error:"اطلاعات خدمت معتبر نیست."});return true;}
    const meta=await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='services'");
    const cols=new Set(meta.rows.map(x=>x.column_name));
    const candidates=[["title_fa",fa],["title",fa],["name",fa],["service_name",fa],["service_title",fa],["label",fa],["title_en",en],["name_en",en],["service_name_en",en],["description_fa",desc],["description",desc],["details",desc],["is_active",d.isActive!==false]];
    const chosen=[];for(const [col,val] of candidates){if(cols.has(col)&&!chosen.some(x=>x[0]===col))chosen.push([col,val]);}
    if(!chosen.length){sendJson(res,400,{ok:false,error:"فیلدی برای ویرایش خدمت پیدا نشد."});return true;}
    const sets=chosen.map((x,i)=>String.fromCharCode(34)+x[0]+String.fromCharCode(34)+"=$"+(i+1)).join(",");
    const vals=chosen.map(x=>x[1]);vals.push(serviceUpdateMatch[1]);
    const q=await pool.query("UPDATE services SET "+sets+" WHERE id=$"+vals.length+" RETURNING id",vals);
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount)});return true;
  }
  if(req.method==="POST"&&pathName.endsWith("/admin/services")){
    const d=JSON.parse(await readBody(req)||"{}");
    const fa=String(d.titleFa||"").trim(),en=String(d.titleEn||"").trim(),desc=String(d.descriptionFa||"").trim();
    if(fa.length<2||fa.length>200||en.length>200||desc.length>2000){
      sendJson(res,400,{ok:false,error:"عنوان فارسی خدمت الزامی است."});return true;
    }
    const meta=await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='services'");
    const cols=new Set(meta.rows.map(x=>x.column_name));
    const candidates=[["title_fa",fa],["title",fa],["name",fa],["service_name",fa],["service_title",fa],["label",fa],
      ["title_en",en],["name_en",en],["service_name_en",en],["description_fa",desc],["description",desc],["details",desc],["is_active",true]];
    const chosen=[],values=[];
    for(const [col,val] of candidates){if(cols.has(col)&&!chosen.some(x=>x[0]===col)){chosen.push([col,val]);values.push(val);}}
    if(!chosen.some(x=>["title_fa","title","name","service_name","service_title","label"].includes(x[0]))){
      sendJson(res,500,{ok:false,error:"ساختار جدول خدمات نیاز به بررسی مدیر فنی دارد."});return true;
    }
    const names=chosen.map(x=>'"'+x[0]+'"').join(",");
    const params=values.map((_,i)=>"$"+(i+1)).join(",");
    const q=await pool.query("INSERT INTO services("+names+") VALUES("+params+") RETURNING id",values);
    sendJson(res,201,{ok:true,serviceId:q.rows[0].id});return true;
  }
  if(req.method==="GET"&&pathName.endsWith("/admin/services")){
    const q=await pool.query("SELECT to_jsonb(s) AS service FROM services s ORDER BY id");
    sendJson(res,200,{ok:true,services:q.rows.map(x=>x.service)});return true;
  }
  const priceUpdateMatch=pathName.match(new RegExp("/admin/prices/([0-9]+)$"));
  if(req.method==="PUT"&&priceUpdateMatch){
    const d=JSON.parse(await readBody(req)||"{}");
    const title=String(d.itemTitle||"").trim();
    const min=d.minPrice===""||d.minPrice==null?null:Number(d.minPrice);
    const max=d.maxPrice===""||d.maxPrice==null?null:Number(d.maxPrice);
    if(!title||title.length>200||(min!==null&&(!Number.isFinite(min)||min<0))||
      (max!==null&&(!Number.isFinite(max)||max<0))||(min!==null&&max!==null&&min>max)){
      sendJson(res,400,{ok:false,error:"اطلاعات قیمت معتبر نیست."});return true;
    }
    const q=await pool.query(
      "UPDATE service_prices SET item_title=$2,min_price=$3,max_price=$4,currency=$5,note=$6,updated_at=NOW() WHERE id=$1 RETURNING id",
      [priceUpdateMatch[1],title,min,max,String(d.currency||"IRR").slice(0,10),String(d.note||"").slice(0,1000)]
    );
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount),priceId:q.rows[0]?.id});return true;
  }
  if(req.method==="GET"&&pathName.endsWith("/admin/prices")){
    const q=await pool.query("SELECT * FROM service_prices ORDER BY updated_at DESC");
    sendJson(res,200,{ok:true,prices:q.rows});return true;
  }
  if(req.method==="POST"&&pathName.endsWith("/admin/prices")){
    const d=JSON.parse(await readBody(req)||"{}"),title=String(d.itemTitle||"").trim();
    const min=d.minPrice===""||d.minPrice==null?null:Number(d.minPrice),max=d.maxPrice===""||d.maxPrice==null?null:Number(d.maxPrice);
    if(!Number.isInteger(Number(d.serviceId))||!title||title.length>200||(min!==null&&(!Number.isFinite(min)||min<0))||
      (max!==null&&(!Number.isFinite(max)||max<0))||(min!==null&&max!==null&&min>max)){
      sendJson(res,400,{ok:false,error:"اطلاعات قیمت معتبر نیست."});return true;
    }
    const q=await pool.query("INSERT INTO service_prices(service_id,item_title,min_price,max_price,currency,note) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",
      [Number(d.serviceId),title,min,max,String(d.currency||"IRR").slice(0,10),String(d.note||"").slice(0,1000)]);
    sendJson(res,201,{ok:true,price:q.rows[0]});return true;
  }
  sendJson(res,404,{ok:false,error:"مسیر مدیریت پیدا نشد."});return true;
}

async function handleTelegramUpdate(update) {
  const message = update && update.message;
  if (!message || !message.chat) return;
  const chatId = String(message.chat.id);
  const command = String(message.text || "").trim();
  let role = chatId === String(OWNER_CHAT_ID || "") ? "owner" : null;
  if (!role) {
    const access = await pool.query(
      "SELECT role FROM telegram_users WHERE chat_id=$1 AND is_active=TRUE LIMIT 1",
      [chatId]
    );
    role = access.rows[0]?.role || null;
  }
  if (!role) {
    await telegram("sendMessage", { chat_id: chatId, text: "این ربات خصوصی نوآوران سرویس است و شما هنوز دسترسی ندارید." });
    return;
  }
  if (command === "/start" || command === "/help") {
    await telegram("sendMessage", {
      chat_id: chatId,
      text: "ربات نوآوران سرویس متصل است.\n/status - وضعیت اتصال\n/id - شناسه تلگرام\n/schedule - ثبت زمان مراجعه\n/users - فهرست کاربران (مالک)\n/adduser - افزودن کاربر (مالک)\n/removeuser - حذف دسترسی (مالک)\n/role - تغییر نقش (مالک)\n/adminsetup - ساخت کد پنل مدیریت (مالک)"
    });
  } else if (command === "/status") {
    const result = await pool.query("SELECT COUNT(*)::int AS total FROM service_requests");
    await telegram("sendMessage", {
      chat_id: chatId,
      text: `اتصال برقرار است.\nتعداد درخواست‌های ثبت‌شده: ${result.rows[0].total}`
    });
  } else if (command === "/adminsetup" && role === "owner") {
    const setupToken = crypto.randomBytes(24).toString("base64url");
    const setupHash = crypto.createHash("sha256").update(setupToken).digest("hex");
    await pool.query("INSERT INTO admin_setup_tokens(token_hash,expires_at) VALUES($1,NOW()+INTERVAL '15 minutes')",[setupHash]);
    await telegram("sendMessage",{chat_id:chatId,text:`کد یک‌بارمصرف راه‌اندازی پنل مدیریت (اعتبار ۱۵ دقیقه):\n${setupToken}\n\nاین کد را محرمانه نگه دارید.`});
  } else if (command === "/users" && role === "owner") {
    const result = await pool.query("SELECT chat_id,display_name,role,is_active FROM telegram_users ORDER BY created_at DESC LIMIT 100");
    const rows = result.rows.map(u => `${u.chat_id} — ${u.display_name || "بدون نام"} — ${u.role} — ${u.is_active ? "فعال" : "غیرفعال"}`);
    await telegram("sendMessage", { chat_id: chatId, text: rows.length ? "کاربران ربات:\n" + rows.join("\n") : "هنوز کاربری اضافه نشده است." });
  } else if (command.startsWith("/adduser ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length >= 3 && /^-?\d+$/.test(parts[1]) && ["admin","technician","viewer"].includes(parts[2]) ? [command,parts[1],parts[2],parts.slice(3).join(" ")] : null;
    if (!m) await telegram("sendMessage", { chat_id: chatId, text: "فرمت: /adduser شناسه admin|technician|viewer نام" });
    else {
      await pool.query(`INSERT INTO telegram_users(chat_id,display_name,role,is_active)
        VALUES($1,$2,$3,TRUE) ON CONFLICT(chat_id) DO UPDATE
        SET display_name=EXCLUDED.display_name,role=EXCLUDED.role,is_active=TRUE`,
        [m[1],m[3].slice(0,150)||null,m[2]]);
      await telegram("sendMessage", { chat_id: chatId, text: `دسترسی ${m[1]} با نقش ${m[2]} فعال شد.` });
    }
  } else if (command.startsWith("/removeuser ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length === 2 && /^-?\d+$/.test(parts[1]) ? [command,parts[1]] : null;
    if (!m || m[1] === chatId || m[1] === String(OWNER_CHAT_ID)) {
      await telegram("sendMessage", { chat_id: chatId, text: "شناسه کاربر معتبر نیست یا حذف مالک مجاز نیست." });
    } else {
      const result = await pool.query("UPDATE telegram_users SET is_active=FALSE WHERE chat_id=$1 RETURNING chat_id",[m[1]]);
      await telegram("sendMessage", { chat_id: chatId, text: result.rowCount ? `دسترسی ${m[1]} غیرفعال شد.` : "کاربر پیدا نشد." });
    }
  } else if (command.startsWith("/role ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length === 3 && /^-?\d+$/.test(parts[1]) && ["admin","technician","viewer"].includes(parts[2]) ? [command,parts[1],parts[2]] : null;
    if (!m || m[1] === String(OWNER_CHAT_ID)) {
      await telegram("sendMessage", { chat_id: chatId, text: "فرمت: /role شناسه admin|technician|viewer" });
    } else {
      const result = await pool.query("UPDATE telegram_users SET role=$2 WHERE chat_id=$1 AND is_active=TRUE RETURNING chat_id",[m[1],m[2]]);
      await telegram("sendMessage", { chat_id: chatId, text: result.rowCount ? `نقش ${m[1]} به ${m[2]} تغییر کرد.` : "کاربر فعال پیدا نشد." });
    }
  } else if (command === "/id") {
    await telegram("sendMessage", { chat_id: chatId, text: `شناسه تلگرام شما: ${chatId}` });
  } else if (command.startsWith("/schedule ") && ["owner","admin","technician"].includes(role)) {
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
        ? `زمان‌بندی درخواست ${updated.rows[0].tracking_code} ثبت شد.\nمراجعه: ${visitStart} تا ${visitEnd}\nمدت تخمینی: ${duration}\nاتمام تقریبی: ${completion}\nتوضیح: ${note}`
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
  if (!requestOriginAllowed(req)) return sendJson(res,403,{ok:false,error:"Origin not allowed."});
  if (!checkRateLimit(req,"public-request",10,60*60*1000)) return sendJson(res,429,{ok:false,error:"تعداد درخواست‌ها زیاد است. یک ساعت بعد دوباره تلاش کنید."});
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
    const signedInCustomer = await authenticateCustomer(req);
    let customerId;
    if (signedInCustomer) {
      const updatedCustomer = await client.query(
        "UPDATE customers SET full_name=$1, city=$2 WHERE id=$3 RETURNING id",
        [name, city || "", signedInCustomer.customer_id]
      );
      if (!updatedCustomer.rowCount) throw new Error("حساب مشتری پیدا نشد.");
      customerId = updatedCustomer.rows[0].id;
    } else {
      const customerResult = await client.query(
        `INSERT INTO customers(full_name, phone, city, address)
         VALUES($1, $2, $3, '')
         RETURNING id`,
        [name, phone, city || ""]
      );
      customerId = customerResult.rows[0].id;
    }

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
        `SELECT
          to_regclass('public.services') IS NOT NULL AS services,
          to_regclass('public.service_requests') IS NOT NULL AS service_requests,
          to_regclass('public.request_attachments') IS NOT NULL AS request_attachments,
          to_regclass('public.customer_accounts') IS NOT NULL AS customer_accounts,
          to_regclass('public.admin_setup_tokens') IS NOT NULL AS admin_setup_tokens,
          to_regclass('public.auth_sessions') IS NOT NULL AS auth_sessions,
          to_regclass('public.admin_sessions') IS NOT NULL AS admin_sessions`
      );
      const checks = schema.rows[0] || {};
      schemaReady = Object.values(checks).every(Boolean);
      return sendJson(res,200,{
        ok:true,service:"Noavaran Service API",database,schemaReady,
        schemaChecks:checks,
        initialization:databaseInitialized?"complete":(databaseInitError?"failed":"running"),
        initializationError:databaseInitError,
        telegramConfigured:Boolean(BOT_TOKEN && OWNER_CHAT_ID)
      });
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

  if (req.method==="GET" && pathName.endsWith("/v1/services")) {
    try {
      const result=await pool.query("SELECT to_jsonb(s) AS service FROM services s WHERE COALESCE((to_jsonb(s)->>'is_active')::boolean,TRUE)=TRUE ORDER BY id");
      return sendJson(res,200,{ok:true,services:result.rows.map(row=>row.service)});
    } catch(err) {
      console.error("Public services failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت خدمات انجام نشد."});
    }
  }
  if (req.method==="GET" && pathName.endsWith("/v1/prices")) {
    try {
      const result=await pool.query(`SELECT p.id,p.service_id,p.item_title,p.min_price,p.max_price,p.currency,p.note,
        COALESCE(to_jsonb(s)->>'title_fa',to_jsonb(s)->>'title',to_jsonb(s)->>'name',to_jsonb(s)->>'service_name') AS service_title
        FROM service_prices p LEFT JOIN services s ON s.id=p.service_id
        WHERE COALESCE(p.is_active,TRUE)=TRUE ORDER BY p.updated_at DESC`);
      return sendJson(res,200,{ok:true,prices:result.rows});
    } catch(err) {
      console.error("Public prices failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت قیمت‌ها انجام نشد."});
    }
  }

  try {
    if (await handleAdminRoutes(req, res, pathName)) return;
    if (await handleCustomerAuth(req, res, pathName)) return;
  } catch (err) {
    console.error("Customer API failed:", err.message);
    return sendJson(res, 500, { ok: false, error: "خطای داخلی سرور." });
  }

  // cPanel Passenger may strip the /api mount prefix, so match both forms.
  const attachmentMatch = pathName.match(new RegExp("(?:/api)?/v1/attachments/([0-9a-f-]{36})$","i"));
  if (req.method === "GET" && attachmentMatch) {
    try {
      const customer = await authenticateCustomer(req);
      if (!customer) return sendJson(res,401,{ok:false,error:"برای دریافت فایل وارد حساب کاربری شوید."});
      const result = await pool.query(
        `SELECT a.original_name,a.mime_type,a.size_bytes,a.storage_name
         FROM request_attachments a
         JOIN service_requests r ON r.id=a.request_id
         WHERE a.id=$1 AND r.customer_id=$2 LIMIT 1`,
        [attachmentMatch[1],customer.customer_id]
      );
      if (!result.rowCount) return sendJson(res,404,{ok:false,error:"فایل پیدا نشد."});
      const file=result.rows[0],filePath=path.join(uploadDir,file.storage_name);
      if (!fs.existsSync(filePath)) return sendJson(res,404,{ok:false,error:"فایل در دسترس نیست."});
      res.writeHead(200,{
        "content-type":file.mime_type,
        "content-length":file.size_bytes,
        "content-disposition":`attachment; filename*=UTF-8''${encodeURIComponent(file.original_name)}`,
        "cache-control":"private, no-store",
        "x-content-type-options":"nosniff",
        "access-control-allow-origin":PUBLIC_BASE_URL,
        "vary":"Origin"
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    } catch(err) {
      console.error("Attachment download failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت فایل انجام نشد."});
    }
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

async function configureTelegramWebhook() {
  if (!BOT_TOKEN || !WEBHOOK_SECRET || !PUBLIC_BASE_URL || !databaseInitialized) return;
  try {
    await telegram("setMyCommands", {
      commands: [
        { command: "start", description: "شروع و نمایش راهنما" },
        { command: "help", description: "راهنمای ربات" },
        { command: "status", description: "وضعیت اتصال و تعداد درخواست‌ها" },
        { command: "id", description: "نمایش شناسه تلگرام من" },
        { command: "schedule", description: "راهنمای زمان‌بندی مراجعه" },
        { command: "users", description: "فهرست کاربران (ویژه مالک)" },
        { command: "adduser", description: "افزودن کاربر (ویژه مالک)" },
        { command: "removeuser", description: "حذف دسترسی کاربر (ویژه مالک)" },
        { command: "role", description: "تغییر نقش کاربر (ویژه مالک)" },
        { command: "adminsetup", description: "کد ورود پنل مدیریت (ویژه مالک)" }
      ]
    });
    await telegram("setChatMenuButton", { menu_button: { type: "commands" } });
    await telegram("setWebhook", {
      url: `${PUBLIC_BASE_URL}/api/telegram/webhook`,
      secret_token: WEBHOOK_SECRET,
      allowed_updates: ["message"]
    });
    const info = await telegram("getWebhookInfo");
    console.log("TELEGRAM_WEBHOOK_CONFIGURED", JSON.stringify({
      urlConfigured: Boolean(info.result && info.result.url),
      pendingUpdates: info.result?.pending_update_count || 0,
      lastErrorDate: info.result?.last_error_date || null,
      lastErrorMessage: info.result?.last_error_message || null
    }));
  } catch (err) {
    console.error("Telegram webhook setup failed:", err.message);
  }
}

server.listen(PORT, "0.0.0.0", async () => {
  console.log(`Noavaran Service API listening on port ${PORT}`);
  try {
    await initializeDatabase();
    await configureTelegramWebhook();
  } catch (err) {
    databaseInitError = String(err.message || err).slice(0,500);
    console.error("Startup initialization failed:", err.message);
  }
});

// Retry webhook registration periodically so DNS/SSL recovery does not require
// a manual Node application restart.
const webhookRetryTimer = setInterval(() => {
  configureTelegramWebhook().catch(err => console.error("Webhook retry failed:", err.message));
}, 5 * 60 * 1000);
if (webhookRetryTimer.unref) webhookRetryTimer.unref();

process.on("SIGTERM", async () => {
  await pool.end();
  process.exit(0);
});));
  if(req.method==='DELETE'&&staffDeleteMatch){
    if(!isOwner){sendJson(res,403,{ok:false,error:'فقط مدیر اصلی می‌تواند کاربر را حذف کند.'});return true;}
    const id=Number(staffDeleteMatch[1]);
    const q=await pool.query(`UPDATE users u SET is_active=FALSE,updated_at=NOW() WHERE u.id=$1
      AND EXISTS(SELECT 1 FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE ur.user_id=u.id AND r.name IN ('receptionist','technician')) RETURNING id,full_name`,[id]);
    if(q.rowCount){await pool.query('UPDATE admin_sessions SET revoked_at=NOW() WHERE user_id=$1 AND revoked_at IS NULL',[id]);await audit('staff_deactivated','user',id,{name:q.rows[0].full_name});}
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount)});return true;
  }
  if(req.method==='GET'&&pathName.endsWith('/admin/reports')){
    if(!isOwner){sendJson(res,403,{ok:false,error:'فقط مدیر اصلی گزارش فعالیت‌ها را می‌بیند.'});return true;}
    const q=await pool.query(`SELECT a.id,a.action,a.entity_type,a.entity_id,a.details,a.created_at,u.full_name AS actor_name
      FROM audit_logs a LEFT JOIN users u ON u.id=a.actor_user_id ORDER BY a.created_at DESC LIMIT 300`);
    sendJson(res,200,{ok:true,reports:q.rows});return true;
  }
  const assignMatch=pathName.match(new RegExp('/admin/requests/([0-9]+)/assign
  if(req.method==="GET"&&historyMatch){
    const q=await pool.query(`SELECT h.old_status,h.new_status,h.note,h.created_at,u.full_name AS changed_by
      FROM request_status_history h LEFT JOIN users u ON u.id=h.changed_by
      WHERE h.request_id=$1 ORDER BY h.created_at DESC LIMIT 100`,[historyMatch[1]]);
    sendJson(res,200,{ok:true,history:q.rows});return true;
  }
  const adminAttachmentMatch=pathName.match(new RegExp("(?:/api)?/v1/admin/attachments/([0-9a-f-]{36})$","i"));
  if(req.method==="GET"&&adminAttachmentMatch){
    const q=await pool.query("SELECT original_name,mime_type,size_bytes,storage_name FROM request_attachments WHERE id=$1",[adminAttachmentMatch[1]]);
    if(!q.rowCount){sendJson(res,404,{ok:false,error:"فایل پیدا نشد."});return true;}
    const file=q.rows[0],filePath=path.join(uploadDir,file.storage_name);
    if(!fs.existsSync(filePath)){sendJson(res,404,{ok:false,error:"فایل در دسترس نیست."});return true;}
    res.writeHead(200,{"content-type":file.mime_type,"content-length":file.size_bytes,
      "content-disposition":`attachment; filename*=UTF-8''${encodeURIComponent(file.original_name)}`,
      "cache-control":"private, no-store","x-content-type-options":"nosniff"});
    fs.createReadStream(filePath).pipe(res);return true;
  }
  const statusMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/status$"));
  if(req.method==="PUT"&&statusMatch){
    const d=JSON.parse(await readBody(req)||"{}"),allowed=["pending","approved","in_progress","completed","cancelled"];
    if(!allowed.includes(d.status)){sendJson(res,400,{ok:false,error:"وضعیت معتبر نیست."});return true;}
    const client=await pool.connect();
    try{
      await client.query("BEGIN");
      const old=await client.query("SELECT status FROM service_requests WHERE id=$1 FOR UPDATE",[statusMatch[1]]);
      if(!old.rowCount){await client.query("ROLLBACK");sendJson(res,404,{ok:false,error:"درخواست پیدا نشد."});return true;}
      await client.query("UPDATE service_requests SET status=$2,updated_at=NOW() WHERE id=$1",[statusMatch[1],d.status]);
      await client.query("INSERT INTO request_status_history(request_id,old_status,new_status,changed_by,note) VALUES($1,$2,$3,$4,$5)",
        [statusMatch[1],old.rows[0].status,d.status,admin.id,String(d.note||"تغییر از پنل مدیریت").slice(0,1000)]);
      await client.query("COMMIT");sendJson(res,200,{ok:true});return true;
    }catch(e){await client.query("ROLLBACK");console.error("Status update:",e.message);sendJson(res,500,{ok:false,error:"تغییر وضعیت انجام نشد."});return true;}
    finally{client.release();}
  }
  const scheduleMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/schedule$"));
  if(req.method==="PUT"&&scheduleMatch){
    const d=JSON.parse(await readBody(req)||"{}"),start=d.visitStart?new Date(d.visitStart):null,end=d.visitEnd?new Date(d.visitEnd):null,done=d.completion?new Date(d.completion):null;
    if((start&&!Number.isFinite(start.getTime()))||(end&&!Number.isFinite(end.getTime()))||(done&&!Number.isFinite(done.getTime()))||
      (start&&end&&end<=start)||(done&&start&&done<start)||String(d.duration||"").length>80||String(d.note||"").length>1000){
      sendJson(res,400,{ok:false,error:"زمان‌بندی معتبر نیست."});return true;
    }
    const q=await pool.query(`UPDATE service_requests SET estimated_visit_start=$2,estimated_visit_end=$3,
      estimated_duration=$4,estimated_completion=$5,schedule_note=$6,updated_at=NOW()
      WHERE id=$1 RETURNING tracking_code`,[scheduleMatch[1],start,end,String(d.duration||""),done,String(d.note||"")]);
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount),trackingCode:q.rows[0]?.tracking_code});return true;
  }
  const serviceUpdateMatch=pathName.match(new RegExp("/admin/services/([0-9]+)$"));
  if(req.method==="PUT"&&serviceUpdateMatch){
    const d=JSON.parse(await readBody(req)||"{}");
    const fa=String(d.titleFa||"").trim(),en=String(d.titleEn||"").trim(),desc=String(d.descriptionFa||"").trim();
    if(fa.length<2||fa.length>200||en.length>200||desc.length>2000){sendJson(res,400,{ok:false,error:"اطلاعات خدمت معتبر نیست."});return true;}
    const meta=await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='services'");
    const cols=new Set(meta.rows.map(x=>x.column_name));
    const candidates=[["title_fa",fa],["title",fa],["name",fa],["service_name",fa],["service_title",fa],["label",fa],["title_en",en],["name_en",en],["service_name_en",en],["description_fa",desc],["description",desc],["details",desc],["is_active",d.isActive!==false]];
    const chosen=[];for(const [col,val] of candidates){if(cols.has(col)&&!chosen.some(x=>x[0]===col))chosen.push([col,val]);}
    if(!chosen.length){sendJson(res,400,{ok:false,error:"فیلدی برای ویرایش خدمت پیدا نشد."});return true;}
    const sets=chosen.map((x,i)=>String.fromCharCode(34)+x[0]+String.fromCharCode(34)+"=$"+(i+1)).join(",");
    const vals=chosen.map(x=>x[1]);vals.push(serviceUpdateMatch[1]);
    const q=await pool.query("UPDATE services SET "+sets+" WHERE id=$"+vals.length+" RETURNING id",vals);
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount)});return true;
  }
  if(req.method==="POST"&&pathName.endsWith("/admin/services")){
    const d=JSON.parse(await readBody(req)||"{}");
    const fa=String(d.titleFa||"").trim(),en=String(d.titleEn||"").trim(),desc=String(d.descriptionFa||"").trim();
    if(fa.length<2||fa.length>200||en.length>200||desc.length>2000){
      sendJson(res,400,{ok:false,error:"عنوان فارسی خدمت الزامی است."});return true;
    }
    const meta=await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='services'");
    const cols=new Set(meta.rows.map(x=>x.column_name));
    const candidates=[["title_fa",fa],["title",fa],["name",fa],["service_name",fa],["service_title",fa],["label",fa],
      ["title_en",en],["name_en",en],["service_name_en",en],["description_fa",desc],["description",desc],["details",desc],["is_active",true]];
    const chosen=[],values=[];
    for(const [col,val] of candidates){if(cols.has(col)&&!chosen.some(x=>x[0]===col)){chosen.push([col,val]);values.push(val);}}
    if(!chosen.some(x=>["title_fa","title","name","service_name","service_title","label"].includes(x[0]))){
      sendJson(res,500,{ok:false,error:"ساختار جدول خدمات نیاز به بررسی مدیر فنی دارد."});return true;
    }
    const names=chosen.map(x=>'"'+x[0]+'"').join(",");
    const params=values.map((_,i)=>"$"+(i+1)).join(",");
    const q=await pool.query("INSERT INTO services("+names+") VALUES("+params+") RETURNING id",values);
    sendJson(res,201,{ok:true,serviceId:q.rows[0].id});return true;
  }
  if(req.method==="GET"&&pathName.endsWith("/admin/services")){
    const q=await pool.query("SELECT to_jsonb(s) AS service FROM services s ORDER BY id");
    sendJson(res,200,{ok:true,services:q.rows.map(x=>x.service)});return true;
  }
  const priceUpdateMatch=pathName.match(new RegExp("/admin/prices/([0-9]+)$"));
  if(req.method==="PUT"&&priceUpdateMatch){
    const d=JSON.parse(await readBody(req)||"{}");
    const title=String(d.itemTitle||"").trim();
    const min=d.minPrice===""||d.minPrice==null?null:Number(d.minPrice);
    const max=d.maxPrice===""||d.maxPrice==null?null:Number(d.maxPrice);
    if(!title||title.length>200||(min!==null&&(!Number.isFinite(min)||min<0))||
      (max!==null&&(!Number.isFinite(max)||max<0))||(min!==null&&max!==null&&min>max)){
      sendJson(res,400,{ok:false,error:"اطلاعات قیمت معتبر نیست."});return true;
    }
    const q=await pool.query(
      "UPDATE service_prices SET item_title=$2,min_price=$3,max_price=$4,currency=$5,note=$6,updated_at=NOW() WHERE id=$1 RETURNING id",
      [priceUpdateMatch[1],title,min,max,String(d.currency||"IRR").slice(0,10),String(d.note||"").slice(0,1000)]
    );
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount),priceId:q.rows[0]?.id});return true;
  }
  if(req.method==="GET"&&pathName.endsWith("/admin/prices")){
    const q=await pool.query("SELECT * FROM service_prices ORDER BY updated_at DESC");
    sendJson(res,200,{ok:true,prices:q.rows});return true;
  }
  if(req.method==="POST"&&pathName.endsWith("/admin/prices")){
    const d=JSON.parse(await readBody(req)||"{}"),title=String(d.itemTitle||"").trim();
    const min=d.minPrice===""||d.minPrice==null?null:Number(d.minPrice),max=d.maxPrice===""||d.maxPrice==null?null:Number(d.maxPrice);
    if(!Number.isInteger(Number(d.serviceId))||!title||title.length>200||(min!==null&&(!Number.isFinite(min)||min<0))||
      (max!==null&&(!Number.isFinite(max)||max<0))||(min!==null&&max!==null&&min>max)){
      sendJson(res,400,{ok:false,error:"اطلاعات قیمت معتبر نیست."});return true;
    }
    const q=await pool.query("INSERT INTO service_prices(service_id,item_title,min_price,max_price,currency,note) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",
      [Number(d.serviceId),title,min,max,String(d.currency||"IRR").slice(0,10),String(d.note||"").slice(0,1000)]);
    sendJson(res,201,{ok:true,price:q.rows[0]});return true;
  }
  sendJson(res,404,{ok:false,error:"مسیر مدیریت پیدا نشد."});return true;
}

async function handleTelegramUpdate(update) {
  const message = update && update.message;
  if (!message || !message.chat) return;
  const chatId = String(message.chat.id);
  const command = String(message.text || "").trim();
  let role = chatId === String(OWNER_CHAT_ID || "") ? "owner" : null;
  if (!role) {
    const access = await pool.query(
      "SELECT role FROM telegram_users WHERE chat_id=$1 AND is_active=TRUE LIMIT 1",
      [chatId]
    );
    role = access.rows[0]?.role || null;
  }
  if (!role) {
    await telegram("sendMessage", { chat_id: chatId, text: "این ربات خصوصی نوآوران سرویس است و شما هنوز دسترسی ندارید." });
    return;
  }
  if (command === "/start" || command === "/help") {
    await telegram("sendMessage", {
      chat_id: chatId,
      text: "ربات نوآوران سرویس متصل است.\n/status - وضعیت اتصال\n/id - شناسه تلگرام\n/schedule - ثبت زمان مراجعه\n/users - فهرست کاربران (مالک)\n/adduser - افزودن کاربر (مالک)\n/removeuser - حذف دسترسی (مالک)\n/role - تغییر نقش (مالک)\n/adminsetup - ساخت کد پنل مدیریت (مالک)"
    });
  } else if (command === "/status") {
    const result = await pool.query("SELECT COUNT(*)::int AS total FROM service_requests");
    await telegram("sendMessage", {
      chat_id: chatId,
      text: `اتصال برقرار است.\nتعداد درخواست‌های ثبت‌شده: ${result.rows[0].total}`
    });
  } else if (command === "/adminsetup" && role === "owner") {
    const setupToken = crypto.randomBytes(24).toString("base64url");
    const setupHash = crypto.createHash("sha256").update(setupToken).digest("hex");
    await pool.query("INSERT INTO admin_setup_tokens(token_hash,expires_at) VALUES($1,NOW()+INTERVAL '15 minutes')",[setupHash]);
    await telegram("sendMessage",{chat_id:chatId,text:`کد یک‌بارمصرف راه‌اندازی پنل مدیریت (اعتبار ۱۵ دقیقه):\n${setupToken}\n\nاین کد را محرمانه نگه دارید.`});
  } else if (command === "/users" && role === "owner") {
    const result = await pool.query("SELECT chat_id,display_name,role,is_active FROM telegram_users ORDER BY created_at DESC LIMIT 100");
    const rows = result.rows.map(u => `${u.chat_id} — ${u.display_name || "بدون نام"} — ${u.role} — ${u.is_active ? "فعال" : "غیرفعال"}`);
    await telegram("sendMessage", { chat_id: chatId, text: rows.length ? "کاربران ربات:\n" + rows.join("\n") : "هنوز کاربری اضافه نشده است." });
  } else if (command.startsWith("/adduser ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length >= 3 && /^-?\d+$/.test(parts[1]) && ["admin","technician","viewer"].includes(parts[2]) ? [command,parts[1],parts[2],parts.slice(3).join(" ")] : null;
    if (!m) await telegram("sendMessage", { chat_id: chatId, text: "فرمت: /adduser شناسه admin|technician|viewer نام" });
    else {
      await pool.query(`INSERT INTO telegram_users(chat_id,display_name,role,is_active)
        VALUES($1,$2,$3,TRUE) ON CONFLICT(chat_id) DO UPDATE
        SET display_name=EXCLUDED.display_name,role=EXCLUDED.role,is_active=TRUE`,
        [m[1],m[3].slice(0,150)||null,m[2]]);
      await telegram("sendMessage", { chat_id: chatId, text: `دسترسی ${m[1]} با نقش ${m[2]} فعال شد.` });
    }
  } else if (command.startsWith("/removeuser ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length === 2 && /^-?\d+$/.test(parts[1]) ? [command,parts[1]] : null;
    if (!m || m[1] === chatId || m[1] === String(OWNER_CHAT_ID)) {
      await telegram("sendMessage", { chat_id: chatId, text: "شناسه کاربر معتبر نیست یا حذف مالک مجاز نیست." });
    } else {
      const result = await pool.query("UPDATE telegram_users SET is_active=FALSE WHERE chat_id=$1 RETURNING chat_id",[m[1]]);
      await telegram("sendMessage", { chat_id: chatId, text: result.rowCount ? `دسترسی ${m[1]} غیرفعال شد.` : "کاربر پیدا نشد." });
    }
  } else if (command.startsWith("/role ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length === 3 && /^-?\d+$/.test(parts[1]) && ["admin","technician","viewer"].includes(parts[2]) ? [command,parts[1],parts[2]] : null;
    if (!m || m[1] === String(OWNER_CHAT_ID)) {
      await telegram("sendMessage", { chat_id: chatId, text: "فرمت: /role شناسه admin|technician|viewer" });
    } else {
      const result = await pool.query("UPDATE telegram_users SET role=$2 WHERE chat_id=$1 AND is_active=TRUE RETURNING chat_id",[m[1],m[2]]);
      await telegram("sendMessage", { chat_id: chatId, text: result.rowCount ? `نقش ${m[1]} به ${m[2]} تغییر کرد.` : "کاربر فعال پیدا نشد." });
    }
  } else if (command === "/id") {
    await telegram("sendMessage", { chat_id: chatId, text: `شناسه تلگرام شما: ${chatId}` });
  } else if (command.startsWith("/schedule ") && ["owner","admin","technician"].includes(role)) {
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
        ? `زمان‌بندی درخواست ${updated.rows[0].tracking_code} ثبت شد.\nمراجعه: ${visitStart} تا ${visitEnd}\nمدت تخمینی: ${duration}\nاتمام تقریبی: ${completion}\nتوضیح: ${note}`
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
  if (!requestOriginAllowed(req)) return sendJson(res,403,{ok:false,error:"Origin not allowed."});
  if (!checkRateLimit(req,"public-request",10,60*60*1000)) return sendJson(res,429,{ok:false,error:"تعداد درخواست‌ها زیاد است. یک ساعت بعد دوباره تلاش کنید."});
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
    const signedInCustomer = await authenticateCustomer(req);
    let customerId;
    if (signedInCustomer) {
      const updatedCustomer = await client.query(
        "UPDATE customers SET full_name=$1, city=$2 WHERE id=$3 RETURNING id",
        [name, city || "", signedInCustomer.customer_id]
      );
      if (!updatedCustomer.rowCount) throw new Error("حساب مشتری پیدا نشد.");
      customerId = updatedCustomer.rows[0].id;
    } else {
      const customerResult = await client.query(
        `INSERT INTO customers(full_name, phone, city, address)
         VALUES($1, $2, $3, '')
         RETURNING id`,
        [name, phone, city || ""]
      );
      customerId = customerResult.rows[0].id;
    }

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
        `SELECT
          to_regclass('public.services') IS NOT NULL AS services,
          to_regclass('public.service_requests') IS NOT NULL AS service_requests,
          to_regclass('public.request_attachments') IS NOT NULL AS request_attachments,
          to_regclass('public.customer_accounts') IS NOT NULL AS customer_accounts,
          to_regclass('public.admin_setup_tokens') IS NOT NULL AS admin_setup_tokens,
          to_regclass('public.auth_sessions') IS NOT NULL AS auth_sessions,
          to_regclass('public.admin_sessions') IS NOT NULL AS admin_sessions`
      );
      const checks = schema.rows[0] || {};
      schemaReady = Object.values(checks).every(Boolean);
      return sendJson(res,200,{
        ok:true,service:"Noavaran Service API",database,schemaReady,
        schemaChecks:checks,
        initialization:databaseInitialized?"complete":(databaseInitError?"failed":"running"),
        initializationError:databaseInitError,
        telegramConfigured:Boolean(BOT_TOKEN && OWNER_CHAT_ID)
      });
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

  if (req.method==="GET" && pathName.endsWith("/v1/services")) {
    try {
      const result=await pool.query("SELECT to_jsonb(s) AS service FROM services s WHERE COALESCE((to_jsonb(s)->>'is_active')::boolean,TRUE)=TRUE ORDER BY id");
      return sendJson(res,200,{ok:true,services:result.rows.map(row=>row.service)});
    } catch(err) {
      console.error("Public services failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت خدمات انجام نشد."});
    }
  }
  if (req.method==="GET" && pathName.endsWith("/v1/prices")) {
    try {
      const result=await pool.query(`SELECT p.id,p.service_id,p.item_title,p.min_price,p.max_price,p.currency,p.note,
        COALESCE(to_jsonb(s)->>'title_fa',to_jsonb(s)->>'title',to_jsonb(s)->>'name',to_jsonb(s)->>'service_name') AS service_title
        FROM service_prices p LEFT JOIN services s ON s.id=p.service_id
        WHERE COALESCE(p.is_active,TRUE)=TRUE ORDER BY p.updated_at DESC`);
      return sendJson(res,200,{ok:true,prices:result.rows});
    } catch(err) {
      console.error("Public prices failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت قیمت‌ها انجام نشد."});
    }
  }

  try {
    if (await handleAdminRoutes(req, res, pathName)) return;
    if (await handleCustomerAuth(req, res, pathName)) return;
  } catch (err) {
    console.error("Customer API failed:", err.message);
    return sendJson(res, 500, { ok: false, error: "خطای داخلی سرور." });
  }

  // cPanel Passenger may strip the /api mount prefix, so match both forms.
  const attachmentMatch = pathName.match(new RegExp("(?:/api)?/v1/attachments/([0-9a-f-]{36})$","i"));
  if (req.method === "GET" && attachmentMatch) {
    try {
      const customer = await authenticateCustomer(req);
      if (!customer) return sendJson(res,401,{ok:false,error:"برای دریافت فایل وارد حساب کاربری شوید."});
      const result = await pool.query(
        `SELECT a.original_name,a.mime_type,a.size_bytes,a.storage_name
         FROM request_attachments a
         JOIN service_requests r ON r.id=a.request_id
         WHERE a.id=$1 AND r.customer_id=$2 LIMIT 1`,
        [attachmentMatch[1],customer.customer_id]
      );
      if (!result.rowCount) return sendJson(res,404,{ok:false,error:"فایل پیدا نشد."});
      const file=result.rows[0],filePath=path.join(uploadDir,file.storage_name);
      if (!fs.existsSync(filePath)) return sendJson(res,404,{ok:false,error:"فایل در دسترس نیست."});
      res.writeHead(200,{
        "content-type":file.mime_type,
        "content-length":file.size_bytes,
        "content-disposition":`attachment; filename*=UTF-8''${encodeURIComponent(file.original_name)}`,
        "cache-control":"private, no-store",
        "x-content-type-options":"nosniff",
        "access-control-allow-origin":PUBLIC_BASE_URL,
        "vary":"Origin"
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    } catch(err) {
      console.error("Attachment download failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت فایل انجام نشد."});
    }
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

async function configureTelegramWebhook() {
  if (!BOT_TOKEN || !WEBHOOK_SECRET || !PUBLIC_BASE_URL || !databaseInitialized) return;
  try {
    await telegram("setMyCommands", {
      commands: [
        { command: "start", description: "شروع و نمایش راهنما" },
        { command: "help", description: "راهنمای ربات" },
        { command: "status", description: "وضعیت اتصال و تعداد درخواست‌ها" },
        { command: "id", description: "نمایش شناسه تلگرام من" },
        { command: "schedule", description: "راهنمای زمان‌بندی مراجعه" },
        { command: "users", description: "فهرست کاربران (ویژه مالک)" },
        { command: "adduser", description: "افزودن کاربر (ویژه مالک)" },
        { command: "removeuser", description: "حذف دسترسی کاربر (ویژه مالک)" },
        { command: "role", description: "تغییر نقش کاربر (ویژه مالک)" },
        { command: "adminsetup", description: "کد ورود پنل مدیریت (ویژه مالک)" }
      ]
    });
    await telegram("setChatMenuButton", { menu_button: { type: "commands" } });
    await telegram("setWebhook", {
      url: `${PUBLIC_BASE_URL}/api/telegram/webhook`,
      secret_token: WEBHOOK_SECRET,
      allowed_updates: ["message"]
    });
    const info = await telegram("getWebhookInfo");
    console.log("TELEGRAM_WEBHOOK_CONFIGURED", JSON.stringify({
      urlConfigured: Boolean(info.result && info.result.url),
      pendingUpdates: info.result?.pending_update_count || 0,
      lastErrorDate: info.result?.last_error_date || null,
      lastErrorMessage: info.result?.last_error_message || null
    }));
  } catch (err) {
    console.error("Telegram webhook setup failed:", err.message);
  }
}

server.listen(PORT, "0.0.0.0", async () => {
  console.log(`Noavaran Service API listening on port ${PORT}`);
  try {
    await initializeDatabase();
    await configureTelegramWebhook();
  } catch (err) {
    databaseInitError = String(err.message || err).slice(0,500);
    console.error("Startup initialization failed:", err.message);
  }
});

// Retry webhook registration periodically so DNS/SSL recovery does not require
// a manual Node application restart.
const webhookRetryTimer = setInterval(() => {
  configureTelegramWebhook().catch(err => console.error("Webhook retry failed:", err.message));
}, 5 * 60 * 1000);
if (webhookRetryTimer.unref) webhookRetryTimer.unref();

process.on("SIGTERM", async () => {
  await pool.end();
  process.exit(0);
});));
  if(req.method==='PUT'&&assignMatch){
    if(!canAssign){sendJson(res,403,{ok:false,error:'اجازه ارجاع درخواست را ندارید.'});return true;}
    const d=JSON.parse(await readBody(req)||'{}'),staffId=Number(d.staffId);
    const staff=await pool.query(`SELECT u.id,u.full_name FROM users u JOIN user_roles ur ON ur.user_id=u.id JOIN roles r ON r.id=ur.role_id
      WHERE u.id=$1 AND u.is_active=TRUE AND r.name='technician' LIMIT 1`,[staffId]);
    if(!staff.rowCount){sendJson(res,400,{ok:false,error:'سرویس‌کار فعال انتخاب نشده است.'});return true;}
    const q=await pool.query("UPDATE service_requests SET assigned_to_user_id=$2,updated_at=NOW() WHERE id=$1 AND schedule_approved_at IS NOT NULL RETURNING tracking_code",[assignMatch[1],staffId]);
    if(!q.rowCount){sendJson(res,409,{ok:false,error:'ابتدا زمان درخواست باید تأیید شود یا درخواست پیدا نشد.'});return true;}
    await audit('request_assigned','service_request',Number(assignMatch[1]),{staffId,staffName:staff.rows[0].full_name,trackingCode:q.rows[0].tracking_code});
    sendJson(res,200,{ok:true});return true;
  }
  const historyMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/history$"));
  if(req.method==="GET"&&historyMatch){
    const q=await pool.query(`SELECT h.old_status,h.new_status,h.note,h.created_at,u.full_name AS changed_by
      FROM request_status_history h LEFT JOIN users u ON u.id=h.changed_by
      WHERE h.request_id=$1 ORDER BY h.created_at DESC LIMIT 100`,[historyMatch[1]]);
    sendJson(res,200,{ok:true,history:q.rows});return true;
  }
  const adminAttachmentMatch=pathName.match(new RegExp("(?:/api)?/v1/admin/attachments/([0-9a-f-]{36})$","i"));
  if(req.method==="GET"&&adminAttachmentMatch){
    const q=await pool.query("SELECT original_name,mime_type,size_bytes,storage_name FROM request_attachments WHERE id=$1",[adminAttachmentMatch[1]]);
    if(!q.rowCount){sendJson(res,404,{ok:false,error:"فایل پیدا نشد."});return true;}
    const file=q.rows[0],filePath=path.join(uploadDir,file.storage_name);
    if(!fs.existsSync(filePath)){sendJson(res,404,{ok:false,error:"فایل در دسترس نیست."});return true;}
    res.writeHead(200,{"content-type":file.mime_type,"content-length":file.size_bytes,
      "content-disposition":`attachment; filename*=UTF-8''${encodeURIComponent(file.original_name)}`,
      "cache-control":"private, no-store","x-content-type-options":"nosniff"});
    fs.createReadStream(filePath).pipe(res);return true;
  }
  const statusMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/status$"));
  if(req.method==="PUT"&&statusMatch){
    const d=JSON.parse(await readBody(req)||"{}"),allowed=["pending","approved","in_progress","completed","cancelled"];
    if(!allowed.includes(d.status)){sendJson(res,400,{ok:false,error:"وضعیت معتبر نیست."});return true;}
    const client=await pool.connect();
    try{
      await client.query("BEGIN");
      const old=await client.query("SELECT status FROM service_requests WHERE id=$1 FOR UPDATE",[statusMatch[1]]);
      if(!old.rowCount){await client.query("ROLLBACK");sendJson(res,404,{ok:false,error:"درخواست پیدا نشد."});return true;}
      await client.query("UPDATE service_requests SET status=$2,updated_at=NOW() WHERE id=$1",[statusMatch[1],d.status]);
      await client.query("INSERT INTO request_status_history(request_id,old_status,new_status,changed_by,note) VALUES($1,$2,$3,$4,$5)",
        [statusMatch[1],old.rows[0].status,d.status,admin.id,String(d.note||"تغییر از پنل مدیریت").slice(0,1000)]);
      await client.query("COMMIT");sendJson(res,200,{ok:true});return true;
    }catch(e){await client.query("ROLLBACK");console.error("Status update:",e.message);sendJson(res,500,{ok:false,error:"تغییر وضعیت انجام نشد."});return true;}
    finally{client.release();}
  }
  const scheduleMatch=pathName.match(new RegExp("/admin/requests/([0-9]+)/schedule$"));
  if(req.method==="PUT"&&scheduleMatch){
    const d=JSON.parse(await readBody(req)||"{}"),start=d.visitStart?new Date(d.visitStart):null,end=d.visitEnd?new Date(d.visitEnd):null,done=d.completion?new Date(d.completion):null;
    if((start&&!Number.isFinite(start.getTime()))||(end&&!Number.isFinite(end.getTime()))||(done&&!Number.isFinite(done.getTime()))||
      (start&&end&&end<=start)||(done&&start&&done<start)||String(d.duration||"").length>80||String(d.note||"").length>1000){
      sendJson(res,400,{ok:false,error:"زمان‌بندی معتبر نیست."});return true;
    }
    const q=await pool.query(`UPDATE service_requests SET estimated_visit_start=$2,estimated_visit_end=$3,
      estimated_duration=$4,estimated_completion=$5,schedule_note=$6,updated_at=NOW()
      WHERE id=$1 RETURNING tracking_code`,[scheduleMatch[1],start,end,String(d.duration||""),done,String(d.note||"")]);
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount),trackingCode:q.rows[0]?.tracking_code});return true;
  }
  const serviceUpdateMatch=pathName.match(new RegExp("/admin/services/([0-9]+)$"));
  if(req.method==="PUT"&&serviceUpdateMatch){
    const d=JSON.parse(await readBody(req)||"{}");
    const fa=String(d.titleFa||"").trim(),en=String(d.titleEn||"").trim(),desc=String(d.descriptionFa||"").trim();
    if(fa.length<2||fa.length>200||en.length>200||desc.length>2000){sendJson(res,400,{ok:false,error:"اطلاعات خدمت معتبر نیست."});return true;}
    const meta=await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='services'");
    const cols=new Set(meta.rows.map(x=>x.column_name));
    const candidates=[["title_fa",fa],["title",fa],["name",fa],["service_name",fa],["service_title",fa],["label",fa],["title_en",en],["name_en",en],["service_name_en",en],["description_fa",desc],["description",desc],["details",desc],["is_active",d.isActive!==false]];
    const chosen=[];for(const [col,val] of candidates){if(cols.has(col)&&!chosen.some(x=>x[0]===col))chosen.push([col,val]);}
    if(!chosen.length){sendJson(res,400,{ok:false,error:"فیلدی برای ویرایش خدمت پیدا نشد."});return true;}
    const sets=chosen.map((x,i)=>String.fromCharCode(34)+x[0]+String.fromCharCode(34)+"=$"+(i+1)).join(",");
    const vals=chosen.map(x=>x[1]);vals.push(serviceUpdateMatch[1]);
    const q=await pool.query("UPDATE services SET "+sets+" WHERE id=$"+vals.length+" RETURNING id",vals);
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount)});return true;
  }
  if(req.method==="POST"&&pathName.endsWith("/admin/services")){
    const d=JSON.parse(await readBody(req)||"{}");
    const fa=String(d.titleFa||"").trim(),en=String(d.titleEn||"").trim(),desc=String(d.descriptionFa||"").trim();
    if(fa.length<2||fa.length>200||en.length>200||desc.length>2000){
      sendJson(res,400,{ok:false,error:"عنوان فارسی خدمت الزامی است."});return true;
    }
    const meta=await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='services'");
    const cols=new Set(meta.rows.map(x=>x.column_name));
    const candidates=[["title_fa",fa],["title",fa],["name",fa],["service_name",fa],["service_title",fa],["label",fa],
      ["title_en",en],["name_en",en],["service_name_en",en],["description_fa",desc],["description",desc],["details",desc],["is_active",true]];
    const chosen=[],values=[];
    for(const [col,val] of candidates){if(cols.has(col)&&!chosen.some(x=>x[0]===col)){chosen.push([col,val]);values.push(val);}}
    if(!chosen.some(x=>["title_fa","title","name","service_name","service_title","label"].includes(x[0]))){
      sendJson(res,500,{ok:false,error:"ساختار جدول خدمات نیاز به بررسی مدیر فنی دارد."});return true;
    }
    const names=chosen.map(x=>'"'+x[0]+'"').join(",");
    const params=values.map((_,i)=>"$"+(i+1)).join(",");
    const q=await pool.query("INSERT INTO services("+names+") VALUES("+params+") RETURNING id",values);
    sendJson(res,201,{ok:true,serviceId:q.rows[0].id});return true;
  }
  if(req.method==="GET"&&pathName.endsWith("/admin/services")){
    const q=await pool.query("SELECT to_jsonb(s) AS service FROM services s ORDER BY id");
    sendJson(res,200,{ok:true,services:q.rows.map(x=>x.service)});return true;
  }
  const priceUpdateMatch=pathName.match(new RegExp("/admin/prices/([0-9]+)$"));
  if(req.method==="PUT"&&priceUpdateMatch){
    const d=JSON.parse(await readBody(req)||"{}");
    const title=String(d.itemTitle||"").trim();
    const min=d.minPrice===""||d.minPrice==null?null:Number(d.minPrice);
    const max=d.maxPrice===""||d.maxPrice==null?null:Number(d.maxPrice);
    if(!title||title.length>200||(min!==null&&(!Number.isFinite(min)||min<0))||
      (max!==null&&(!Number.isFinite(max)||max<0))||(min!==null&&max!==null&&min>max)){
      sendJson(res,400,{ok:false,error:"اطلاعات قیمت معتبر نیست."});return true;
    }
    const q=await pool.query(
      "UPDATE service_prices SET item_title=$2,min_price=$3,max_price=$4,currency=$5,note=$6,updated_at=NOW() WHERE id=$1 RETURNING id",
      [priceUpdateMatch[1],title,min,max,String(d.currency||"IRR").slice(0,10),String(d.note||"").slice(0,1000)]
    );
    sendJson(res,q.rowCount?200:404,{ok:Boolean(q.rowCount),priceId:q.rows[0]?.id});return true;
  }
  if(req.method==="GET"&&pathName.endsWith("/admin/prices")){
    const q=await pool.query("SELECT * FROM service_prices ORDER BY updated_at DESC");
    sendJson(res,200,{ok:true,prices:q.rows});return true;
  }
  if(req.method==="POST"&&pathName.endsWith("/admin/prices")){
    const d=JSON.parse(await readBody(req)||"{}"),title=String(d.itemTitle||"").trim();
    const min=d.minPrice===""||d.minPrice==null?null:Number(d.minPrice),max=d.maxPrice===""||d.maxPrice==null?null:Number(d.maxPrice);
    if(!Number.isInteger(Number(d.serviceId))||!title||title.length>200||(min!==null&&(!Number.isFinite(min)||min<0))||
      (max!==null&&(!Number.isFinite(max)||max<0))||(min!==null&&max!==null&&min>max)){
      sendJson(res,400,{ok:false,error:"اطلاعات قیمت معتبر نیست."});return true;
    }
    const q=await pool.query("INSERT INTO service_prices(service_id,item_title,min_price,max_price,currency,note) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",
      [Number(d.serviceId),title,min,max,String(d.currency||"IRR").slice(0,10),String(d.note||"").slice(0,1000)]);
    sendJson(res,201,{ok:true,price:q.rows[0]});return true;
  }
  sendJson(res,404,{ok:false,error:"مسیر مدیریت پیدا نشد."});return true;
}

async function handleTelegramUpdate(update) {
  const message = update && update.message;
  if (!message || !message.chat) return;
  const chatId = String(message.chat.id);
  const command = String(message.text || "").trim();
  let role = chatId === String(OWNER_CHAT_ID || "") ? "owner" : null;
  if (!role) {
    const access = await pool.query(
      "SELECT role FROM telegram_users WHERE chat_id=$1 AND is_active=TRUE LIMIT 1",
      [chatId]
    );
    role = access.rows[0]?.role || null;
  }
  if (!role) {
    await telegram("sendMessage", { chat_id: chatId, text: "این ربات خصوصی نوآوران سرویس است و شما هنوز دسترسی ندارید." });
    return;
  }
  if (command === "/start" || command === "/help") {
    await telegram("sendMessage", {
      chat_id: chatId,
      text: "ربات نوآوران سرویس متصل است.\n/status - وضعیت اتصال\n/id - شناسه تلگرام\n/schedule - ثبت زمان مراجعه\n/users - فهرست کاربران (مالک)\n/adduser - افزودن کاربر (مالک)\n/removeuser - حذف دسترسی (مالک)\n/role - تغییر نقش (مالک)\n/adminsetup - ساخت کد پنل مدیریت (مالک)"
    });
  } else if (command === "/status") {
    const result = await pool.query("SELECT COUNT(*)::int AS total FROM service_requests");
    await telegram("sendMessage", {
      chat_id: chatId,
      text: `اتصال برقرار است.\nتعداد درخواست‌های ثبت‌شده: ${result.rows[0].total}`
    });
  } else if (command === "/adminsetup" && role === "owner") {
    const setupToken = crypto.randomBytes(24).toString("base64url");
    const setupHash = crypto.createHash("sha256").update(setupToken).digest("hex");
    await pool.query("INSERT INTO admin_setup_tokens(token_hash,expires_at) VALUES($1,NOW()+INTERVAL '15 minutes')",[setupHash]);
    await telegram("sendMessage",{chat_id:chatId,text:`کد یک‌بارمصرف راه‌اندازی پنل مدیریت (اعتبار ۱۵ دقیقه):\n${setupToken}\n\nاین کد را محرمانه نگه دارید.`});
  } else if (command === "/users" && role === "owner") {
    const result = await pool.query("SELECT chat_id,display_name,role,is_active FROM telegram_users ORDER BY created_at DESC LIMIT 100");
    const rows = result.rows.map(u => `${u.chat_id} — ${u.display_name || "بدون نام"} — ${u.role} — ${u.is_active ? "فعال" : "غیرفعال"}`);
    await telegram("sendMessage", { chat_id: chatId, text: rows.length ? "کاربران ربات:\n" + rows.join("\n") : "هنوز کاربری اضافه نشده است." });
  } else if (command.startsWith("/adduser ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length >= 3 && /^-?\d+$/.test(parts[1]) && ["admin","technician","viewer"].includes(parts[2]) ? [command,parts[1],parts[2],parts.slice(3).join(" ")] : null;
    if (!m) await telegram("sendMessage", { chat_id: chatId, text: "فرمت: /adduser شناسه admin|technician|viewer نام" });
    else {
      await pool.query(`INSERT INTO telegram_users(chat_id,display_name,role,is_active)
        VALUES($1,$2,$3,TRUE) ON CONFLICT(chat_id) DO UPDATE
        SET display_name=EXCLUDED.display_name,role=EXCLUDED.role,is_active=TRUE`,
        [m[1],m[3].slice(0,150)||null,m[2]]);
      await telegram("sendMessage", { chat_id: chatId, text: `دسترسی ${m[1]} با نقش ${m[2]} فعال شد.` });
    }
  } else if (command.startsWith("/removeuser ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length === 2 && /^-?\d+$/.test(parts[1]) ? [command,parts[1]] : null;
    if (!m || m[1] === chatId || m[1] === String(OWNER_CHAT_ID)) {
      await telegram("sendMessage", { chat_id: chatId, text: "شناسه کاربر معتبر نیست یا حذف مالک مجاز نیست." });
    } else {
      const result = await pool.query("UPDATE telegram_users SET is_active=FALSE WHERE chat_id=$1 RETURNING chat_id",[m[1]]);
      await telegram("sendMessage", { chat_id: chatId, text: result.rowCount ? `دسترسی ${m[1]} غیرفعال شد.` : "کاربر پیدا نشد." });
    }
  } else if (command.startsWith("/role ") && role === "owner") {
    const parts = command.split(/\s+/); const m = parts.length === 3 && /^-?\d+$/.test(parts[1]) && ["admin","technician","viewer"].includes(parts[2]) ? [command,parts[1],parts[2]] : null;
    if (!m || m[1] === String(OWNER_CHAT_ID)) {
      await telegram("sendMessage", { chat_id: chatId, text: "فرمت: /role شناسه admin|technician|viewer" });
    } else {
      const result = await pool.query("UPDATE telegram_users SET role=$2 WHERE chat_id=$1 AND is_active=TRUE RETURNING chat_id",[m[1],m[2]]);
      await telegram("sendMessage", { chat_id: chatId, text: result.rowCount ? `نقش ${m[1]} به ${m[2]} تغییر کرد.` : "کاربر فعال پیدا نشد." });
    }
  } else if (command === "/id") {
    await telegram("sendMessage", { chat_id: chatId, text: `شناسه تلگرام شما: ${chatId}` });
  } else if (command.startsWith("/schedule ") && ["owner","admin","technician"].includes(role)) {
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
        ? `زمان‌بندی درخواست ${updated.rows[0].tracking_code} ثبت شد.\nمراجعه: ${visitStart} تا ${visitEnd}\nمدت تخمینی: ${duration}\nاتمام تقریبی: ${completion}\nتوضیح: ${note}`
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
  if (!requestOriginAllowed(req)) return sendJson(res,403,{ok:false,error:"Origin not allowed."});
  if (!checkRateLimit(req,"public-request",10,60*60*1000)) return sendJson(res,429,{ok:false,error:"تعداد درخواست‌ها زیاد است. یک ساعت بعد دوباره تلاش کنید."});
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
    const signedInCustomer = await authenticateCustomer(req);
    let customerId;
    if (signedInCustomer) {
      const updatedCustomer = await client.query(
        "UPDATE customers SET full_name=$1, city=$2 WHERE id=$3 RETURNING id",
        [name, city || "", signedInCustomer.customer_id]
      );
      if (!updatedCustomer.rowCount) throw new Error("حساب مشتری پیدا نشد.");
      customerId = updatedCustomer.rows[0].id;
    } else {
      const customerResult = await client.query(
        `INSERT INTO customers(full_name, phone, city, address)
         VALUES($1, $2, $3, '')
         RETURNING id`,
        [name, phone, city || ""]
      );
      customerId = customerResult.rows[0].id;
    }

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
        `SELECT
          to_regclass('public.services') IS NOT NULL AS services,
          to_regclass('public.service_requests') IS NOT NULL AS service_requests,
          to_regclass('public.request_attachments') IS NOT NULL AS request_attachments,
          to_regclass('public.customer_accounts') IS NOT NULL AS customer_accounts,
          to_regclass('public.admin_setup_tokens') IS NOT NULL AS admin_setup_tokens,
          to_regclass('public.auth_sessions') IS NOT NULL AS auth_sessions,
          to_regclass('public.admin_sessions') IS NOT NULL AS admin_sessions`
      );
      const checks = schema.rows[0] || {};
      schemaReady = Object.values(checks).every(Boolean);
      return sendJson(res,200,{
        ok:true,service:"Noavaran Service API",database,schemaReady,
        schemaChecks:checks,
        initialization:databaseInitialized?"complete":(databaseInitError?"failed":"running"),
        initializationError:databaseInitError,
        telegramConfigured:Boolean(BOT_TOKEN && OWNER_CHAT_ID)
      });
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

  if (req.method==="GET" && pathName.endsWith("/v1/services")) {
    try {
      const result=await pool.query("SELECT to_jsonb(s) AS service FROM services s WHERE COALESCE((to_jsonb(s)->>'is_active')::boolean,TRUE)=TRUE ORDER BY id");
      return sendJson(res,200,{ok:true,services:result.rows.map(row=>row.service)});
    } catch(err) {
      console.error("Public services failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت خدمات انجام نشد."});
    }
  }
  if (req.method==="GET" && pathName.endsWith("/v1/prices")) {
    try {
      const result=await pool.query(`SELECT p.id,p.service_id,p.item_title,p.min_price,p.max_price,p.currency,p.note,
        COALESCE(to_jsonb(s)->>'title_fa',to_jsonb(s)->>'title',to_jsonb(s)->>'name',to_jsonb(s)->>'service_name') AS service_title
        FROM service_prices p LEFT JOIN services s ON s.id=p.service_id
        WHERE COALESCE(p.is_active,TRUE)=TRUE ORDER BY p.updated_at DESC`);
      return sendJson(res,200,{ok:true,prices:result.rows});
    } catch(err) {
      console.error("Public prices failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت قیمت‌ها انجام نشد."});
    }
  }

  try {
    if (await handleAdminRoutes(req, res, pathName)) return;
    if (await handleCustomerAuth(req, res, pathName)) return;
  } catch (err) {
    console.error("Customer API failed:", err.message);
    return sendJson(res, 500, { ok: false, error: "خطای داخلی سرور." });
  }

  // cPanel Passenger may strip the /api mount prefix, so match both forms.
  const attachmentMatch = pathName.match(new RegExp("(?:/api)?/v1/attachments/([0-9a-f-]{36})$","i"));
  if (req.method === "GET" && attachmentMatch) {
    try {
      const customer = await authenticateCustomer(req);
      if (!customer) return sendJson(res,401,{ok:false,error:"برای دریافت فایل وارد حساب کاربری شوید."});
      const result = await pool.query(
        `SELECT a.original_name,a.mime_type,a.size_bytes,a.storage_name
         FROM request_attachments a
         JOIN service_requests r ON r.id=a.request_id
         WHERE a.id=$1 AND r.customer_id=$2 LIMIT 1`,
        [attachmentMatch[1],customer.customer_id]
      );
      if (!result.rowCount) return sendJson(res,404,{ok:false,error:"فایل پیدا نشد."});
      const file=result.rows[0],filePath=path.join(uploadDir,file.storage_name);
      if (!fs.existsSync(filePath)) return sendJson(res,404,{ok:false,error:"فایل در دسترس نیست."});
      res.writeHead(200,{
        "content-type":file.mime_type,
        "content-length":file.size_bytes,
        "content-disposition":`attachment; filename*=UTF-8''${encodeURIComponent(file.original_name)}`,
        "cache-control":"private, no-store",
        "x-content-type-options":"nosniff",
        "access-control-allow-origin":PUBLIC_BASE_URL,
        "vary":"Origin"
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    } catch(err) {
      console.error("Attachment download failed:",err.message);
      return sendJson(res,500,{ok:false,error:"دریافت فایل انجام نشد."});
    }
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

async function configureTelegramWebhook() {
  if (!BOT_TOKEN || !WEBHOOK_SECRET || !PUBLIC_BASE_URL || !databaseInitialized) return;
  try {
    await telegram("setMyCommands", {
      commands: [
        { command: "start", description: "شروع و نمایش راهنما" },
        { command: "help", description: "راهنمای ربات" },
        { command: "status", description: "وضعیت اتصال و تعداد درخواست‌ها" },
        { command: "id", description: "نمایش شناسه تلگرام من" },
        { command: "schedule", description: "راهنمای زمان‌بندی مراجعه" },
        { command: "users", description: "فهرست کاربران (ویژه مالک)" },
        { command: "adduser", description: "افزودن کاربر (ویژه مالک)" },
        { command: "removeuser", description: "حذف دسترسی کاربر (ویژه مالک)" },
        { command: "role", description: "تغییر نقش کاربر (ویژه مالک)" },
        { command: "adminsetup", description: "کد ورود پنل مدیریت (ویژه مالک)" }
      ]
    });
    await telegram("setChatMenuButton", { menu_button: { type: "commands" } });
    await telegram("setWebhook", {
      url: `${PUBLIC_BASE_URL}/api/telegram/webhook`,
      secret_token: WEBHOOK_SECRET,
      allowed_updates: ["message"]
    });
    const info = await telegram("getWebhookInfo");
    console.log("TELEGRAM_WEBHOOK_CONFIGURED", JSON.stringify({
      urlConfigured: Boolean(info.result && info.result.url),
      pendingUpdates: info.result?.pending_update_count || 0,
      lastErrorDate: info.result?.last_error_date || null,
      lastErrorMessage: info.result?.last_error_message || null
    }));
  } catch (err) {
    console.error("Telegram webhook setup failed:", err.message);
  }
}

server.listen(PORT, "0.0.0.0", async () => {
  console.log(`Noavaran Service API listening on port ${PORT}`);
  try {
    await initializeDatabase();
    await configureTelegramWebhook();
  } catch (err) {
    databaseInitError = String(err.message || err).slice(0,500);
    console.error("Startup initialization failed:", err.message);
  }
});

// Retry webhook registration periodically so DNS/SSL recovery does not require
// a manual Node application restart.
const webhookRetryTimer = setInterval(() => {
  configureTelegramWebhook().catch(err => console.error("Webhook retry failed:", err.message));
}, 5 * 60 * 1000);
if (webhookRetryTimer.unref) webhookRetryTimer.unref();

process.on("SIGTERM", async () => {
  await pool.end();
  process.exit(0);
});