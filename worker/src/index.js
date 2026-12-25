import { handleRouterAgent, encryptHotspotPassword, queuePendingHotspotProvisioning } from "./router-agent.js";
const ALLOWED_ORIGIN = "https://mahimultranet-code.github.io";
const SESSION_COOKIE = "__Host-ultranet_session";
const SESSION_SECONDS = 7 * 24 * 60 * 60;
const PASSWORD_ITERATIONS = 100000;
const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

function corsHeaders(request) {
  const origin = request.headers.get("Origin");
  if (origin !== ALLOWED_ORIGIN) return {};
  return {
    "access-control-allow-origin": ALLOWED_ORIGIN,
    "access-control-allow-credentials": "true",
    "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
    "access-control-allow-headers": "Content-Type, Idempotency-Key, X-Admin-Setup-Secret, X-Router-Enroll-Secret",
    "access-control-max-age": "600",
    "vary": "Origin",
  };
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...JSON_HEADERS, ...headers },
  });
}

function fail(error, status, headers) {
  return json({ ok: false, error }, status, headers);
}

function randomToken(bytes = 32) {
  const value = crypto.getRandomValues(new Uint8Array(bytes));
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function sha256(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function hashPassword(password, salt = randomToken(16)) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(salt), iterations: PASSWORD_ITERATIONS },
    key,
    256,
  );
  const hash = Array.from(new Uint8Array(bits), (b) => b.toString(16).padStart(2, "0")).join("");
  return `pbkdf2_sha256$${PASSWORD_ITERATIONS}$${salt}$${hash}`;
}

async function verifyPassword(password, stored) {
  if (typeof stored !== "string") return false;
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations !== 100000) return false;
  const expected = parts[3];
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(parts[2]), iterations },
    key,
    256,
  );
  const actual = Array.from(new Uint8Array(bits), (b) => b.toString(16).padStart(2, "0")).join("");
  if (actual.length !== expected.length) return false;
  let mismatch = 0;
  for (let i = 0; i < actual.length; i++) mismatch |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return mismatch === 0;
}

async function readJson(request) {
  const declared = Number(request.headers.get("Content-Length") || 0);
  if (declared > 4096) throw new Error("payload_too_large");
  const raw = await request.text();
  if (raw.length > 4096) throw new Error("payload_too_large");
  return JSON.parse(raw);
}

function cookieValue(request, name) {
  const cookie = request.headers.get("Cookie") || "";
  for (const part of cookie.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

function sessionCookie(token) {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=None; Max-Age=${SESSION_SECONDS}`;
}

function clearSessionCookie() {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=None; Max-Age=0`;
}

async function rateLimit(db, request, action, identity = "", maxAttempts = 8) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const key = await sha256(`${action}|${ip}|${identity}`);
  const now = Math.floor(Date.now() / 1000);
  const windowSeconds = 15 * 60;
  await db.prepare(
    `INSERT INTO rate_limits (rate_key, window_started_at, attempts)
     VALUES (?, ?, 1)
     ON CONFLICT(rate_key) DO UPDATE SET
       attempts = CASE WHEN window_started_at <= ? THEN 1 ELSE attempts + 1 END,
       window_started_at = CASE WHEN window_started_at <= ? THEN ? ELSE window_started_at END`,
  ).bind(key, now, now - windowSeconds, now - windowSeconds, now).run();
  const row = await db.prepare("SELECT attempts FROM rate_limits WHERE rate_key = ?").bind(key).first();
  return Number(row?.attempts || 0) <= maxAttempts;
}

async function createSession(db, customerId) {
  const token = randomToken(32);
  const tokenHash = await sha256(token);
  const expiresAt = new Date(Date.now() + SESSION_SECONDS * 1000).toISOString();
  await db.prepare(
    "INSERT INTO sessions (id, customer_id, expires_at) VALUES (?, ?, ?)",
  ).bind(tokenHash, customerId, expiresAt).run();
  return token;
}

async function getSessionCustomer(db, request) {
  const token = cookieValue(request, SESSION_COOKIE);
  if (!token || token.length > 128) return null;
  const tokenHash = await sha256(token);
  const row = await db.prepare(
    `SELECT c.id, c.name, c.mobile, c.email, c.role, c.is_verified, c.mikrotik_username
     FROM sessions s JOIN customers c ON c.id = s.customer_id
     WHERE s.id = ? AND s.expires_at > ? LIMIT 1`,
  ).bind(tokenHash, new Date().toISOString()).first();
  return row || null;
}

function publicCustomer(row) {
  return {
    id: row.id,
    name: row.name,
    mobile: row.mobile,
    email: row.email || null,
    role: row.role,
    is_verified: Boolean(row.is_verified),
    mikrotik_username: /^01[3-9]\d{8}$/.test(row.mobile || "") ? row.mobile.replace(/^0/, "") : (row.mikrotik_username || null),
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/router/")) {
      return handleRouterAgent(request, env, url);
    }
    const cors = corsHeaders(request);
    const origin = request.headers.get("Origin");

    if (url.pathname === "/hotspot/login-ticket/redeem" && request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "POST, OPTIONS",
        "access-control-allow-headers": "Content-Type",
        "access-control-max-age": "60",
      }});
    }
    if (request.method === "OPTIONS") {
      if (origin !== ALLOWED_ORIGIN) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: cors });
    }

    if (url.pathname === "/health" && request.method === "GET") {
      if (!env.DB) return json({ ok: false, service: (env.SERVICE_NAME || "mahim-ultranet-api-v2-staging"), database: "not_configured" }, 503, cors);
      try {
        await env.DB.prepare("SELECT 1 AS healthy").first();
        return json({ ok: true, service: (env.SERVICE_NAME || "mahim-ultranet-api-v2-staging"), database: "connected" }, 200, cors);
      } catch {
        return json({ ok: false, service: (env.SERVICE_NAME || "mahim-ultranet-api-v2-staging"), database: "unavailable" }, 503, cors);
      }
    }

    const adminPaymentAction = url.pathname.match(/^\/admin\/payments\/(\d+)\/(approve|reject)$/);
    const adminWalletCreditAction = url.pathname.match(/^\/admin\/customers\/(\d+)\/wallet-credit$/);
    const adminCustomerDeleteAction = url.pathname.match(/^\/admin\/customers\/(\d+)$/);
    const adminHotspotReprovisionAction = url.pathname.match(/^\/admin\/customers\/(\d+)\/hotspot-reprovision$/);
    const adminComplaintReply = url.pathname.match(/^\/admin\/complaints\/(\d+)\/reply$/);
    const adminComplaintAllowed = Boolean(adminComplaintReply);
    const adminPackageAction = url.pathname.match(/^\/admin\/packages\/(\d+)$/);
    const adminRouterUsernameAction = url.pathname.match(/^\/admin\/customers\/(\d+)\/mikrotik-username$/);
    const adminRouterToggleAction = url.pathname.match(/^\/admin\/routers\/(\d+)\/enabled$/);
    const adminPackageDispatchAction = url.pathname.match(/^\/admin\/package-orders\/(\d+)\/dispatch$/);
    const adminPackageCancelAction = url.pathname.match(/^\/admin\/package-orders\/(\d+)\/cancel$/);
    const adminEmergencyAction = url.pathname.match(/^\/admin\/emergency\/(\d+)\/(approve|reject|activated)$/);
    const adminPasswordResetAction = url.pathname.match(/^\/admin\/password-resets\/(\d+)\/complete$/);
    const adminPackageAllowed = url.pathname === "/admin/packages" || Boolean(adminPackageAction);
    if (!["/auth/register", "/auth/login", "/auth/me", "/auth/logout", "/wallet", "/wallet/transactions", "/packages", "/payments/request", "/payments/mine", "/admin/payments", "/packages/purchase", "/packages/mine", "/hotspot/login-ticket", "/hotspot/login-ticket/redeem", "/admin/bootstrap", "/admin/replace", "/admin/password-recovery", "/admin/dashboard", "/admin/routers", "/admin/customers", "/admin/package-orders", "/complaints", "/complaints/mine", "/admin/complaints", "/emergency/request", "/emergency/mine", "/admin/emergency", "/password-reset/request", "/admin/password-resets"].includes(url.pathname) && !adminPaymentAction && !adminWalletCreditAction && !adminComplaintAllowed && !adminPackageAllowed && !adminEmergencyAction && !adminPasswordResetAction && !adminRouterUsernameAction && !adminRouterToggleAction && !adminPackageDispatchAction && !adminPackageCancelAction && !adminHotspotReprovisionAction && !(adminCustomerDeleteAction && request.method === "DELETE")) {
      return fail("not_found", 404, cors);
    }
    if (!env.DB) return fail("service_unavailable", 503, cors);
    const isHotspotTicketRedeem = url.pathname === "/hotspot/login-ticket/redeem" && request.method === "POST";
    const allowOriginlessPublicRead = (origin === null || origin === "null") && request.method === "GET" && url.pathname === "/packages";
    if (origin !== ALLOWED_ORIGIN && !allowOriginlessPublicRead && !isHotspotTicketRedeem) return fail("origin_not_allowed", 403, cors);
    if (!["GET", "POST", "DELETE"].includes(request.method)) return fail("method_not_allowed", 405, cors);

    try {
      if (url.pathname === "/admin/password-recovery" && request.method === "POST") {
        if (typeof env.ADMIN_SETUP_SECRET !== "string" || env.ADMIN_SETUP_SECRET.length < 16) {
          return fail("admin_recovery_unavailable", 503, cors);
        }
        const body = await readJson(request);
        const mobile = typeof body.mobile === "string" ? body.mobile.trim() : "";
        const password = typeof body.password === "string" ? body.password : "";
        if (!/^01[3-9]\d{8}$/.test(mobile) || password.length < 12 || password.length > 128) {
          return fail("invalid_recovery_details", 400, cors);
        }
        if (!(await rateLimit(env.DB, request, "admin-password-recovery", mobile))) {
          return fail("too_many_attempts", 429, cors);
        }
        const suppliedSecret = request.headers.get("X-Admin-Setup-Secret") || "";
        const expectedHash = await sha256(env.ADMIN_SETUP_SECRET);
        const suppliedHash = await sha256(suppliedSecret);
        let secretMismatch = expectedHash.length ^ suppliedHash.length;
        for (let i = 0; i < Math.min(expectedHash.length, suppliedHash.length); i++) {
          secretMismatch |= expectedHash.charCodeAt(i) ^ suppliedHash.charCodeAt(i);
        }
        if (secretMismatch !== 0) return fail("invalid_setup_secret", 403, cors);
        const admin = await env.DB.prepare(
          "SELECT id FROM customers WHERE mobile = ? AND role = 'admin' LIMIT 1",
        ).bind(mobile).first();
        if (!admin) return fail("admin_account_not_found", 404, cors);
        const passwordHash = await hashPassword(password);
        const updated = await env.DB.prepare(
          "UPDATE customers SET password_hash = ? WHERE id = ? AND role = 'admin'",
        ).bind(passwordHash, admin.id).run();
        if (Number(updated.meta?.changes || 0) !== 1) return fail("admin_recovery_failed", 500, cors);
        await env.DB.prepare("DELETE FROM sessions WHERE customer_id = ?").bind(admin.id).run();
        return json({ ok: true, message: "admin_password_reset" }, 200, cors);
      }

      if (url.pathname === "/admin/replace" && request.method === "POST") {
        if (typeof env.ADMIN_SETUP_SECRET !== "string" || env.ADMIN_SETUP_SECRET.length < 16) {
          return fail("admin_replacement_unavailable", 503, cors);
        }
        if (!(await rateLimit(env.DB, request, "admin-replacement"))) {
          return fail("too_many_attempts", 429, cors);
        }
        const suppliedSecret = request.headers.get("X-Admin-Setup-Secret") || "";
        const expectedHash = await sha256(env.ADMIN_SETUP_SECRET);
        const suppliedHash = await sha256(suppliedSecret);
        let secretMismatch = expectedHash.length ^ suppliedHash.length;
        for (let i = 0; i < Math.min(expectedHash.length, suppliedHash.length); i++) {
          secretMismatch |= expectedHash.charCodeAt(i) ^ suppliedHash.charCodeAt(i);
        }
        if (secretMismatch !== 0) return fail("invalid_setup_secret", 403, cors);

        const body = await readJson(request);
        const name = typeof body.name === "string" ? body.name.trim() : "";
        const mobile = typeof body.mobile === "string" ? body.mobile.trim() : "";
        const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
        const password = typeof body.password === "string" ? body.password : "";
        if (name.length < 2 || name.length > 80) return fail("invalid_name", 400, cors);
        if (!/^01[3-9]\d{8}$/.test(mobile)) return fail("invalid_mobile", 400, cors);
        if (email && (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254)) {
          return fail("invalid_email", 400, cors);
        }
        if (password.length < 12 || password.length > 128) return fail("weak_password", 400, cors);

        const admins = await env.DB.prepare(
          "SELECT id FROM customers WHERE role = 'admin' ORDER BY id LIMIT 2",
        ).all();
        const adminRows = admins.results || [];
        if (adminRows.length > 1) return fail("admin_account_missing_or_ambiguous", 409, cors);

        const passwordHash = await hashPassword(password);
        if (adminRows.length === 0) {
          // First-admin setup: insert only if no admin exists at write time.
          const existingMobile = await env.DB.prepare(
            "SELECT id FROM customers WHERE mobile = ? LIMIT 1",
          ).bind(mobile).first();
          if (existingMobile) return fail("mobile_already_registered", 409, cors);
          const inserted = await env.DB.prepare(
            "INSERT INTO customers (name, mobile, password_hash, role, email, is_verified) SELECT ?, ?, ?, 'admin', ?, 1 WHERE NOT EXISTS (SELECT 1 FROM customers WHERE role = 'admin')",
          ).bind(name, mobile, passwordHash, email || null).run();
          const newAdminId = Number(inserted.meta?.last_row_id || 0);
          if (Number(inserted.meta?.changes || 0) !== 1 || !Number.isSafeInteger(newAdminId) || newAdminId < 1) {
            return fail("admin_account_missing_or_ambiguous", 409, cors);
          }
          await env.DB.prepare(
            "INSERT OR IGNORE INTO wallets (customer_id, balance_taka) VALUES (?, 0)",
          ).bind(newAdminId).run();
          const token = await createSession(env.DB, newAdminId);
          const created = await env.DB.prepare(
            "SELECT id, name, mobile, email, role, is_verified, mikrotik_username FROM customers WHERE id = ?",
          ).bind(newAdminId).first();
          if (!created) return fail("admin_replacement_failed", 500, cors);
          return json({ ok: true, message: "admin_created", customer: publicCustomer(created) }, 201, {
            ...cors,
            "set-cookie": sessionCookie(token),
          });
        }

        const adminId = adminRows[0].id;
        const existingMobile = await env.DB.prepare(
          "SELECT id FROM customers WHERE mobile = ? AND id != ? LIMIT 1",
        ).bind(mobile, adminId).first();
        if (existingMobile) return fail("mobile_already_registered", 409, cors);

        const updated = await env.DB.prepare(
          "UPDATE customers SET name = ?, mobile = ?, email = ?, password_hash = ?, is_verified = 1 WHERE id = ? AND role = 'admin'",
        ).bind(name, mobile, email || null, passwordHash, adminId).run();
        if (Number(updated.meta?.changes || 0) !== 1) return fail("admin_replacement_failed", 500, cors);
        await env.DB.prepare("DELETE FROM sessions WHERE customer_id = ?").bind(adminId).run();
        return json({ ok: true, message: "admin_replaced" }, 200, cors);
      }

      if (url.pathname === "/admin/bootstrap" && request.method === "POST") {
        if (typeof env.ADMIN_SETUP_SECRET !== "string" || env.ADMIN_SETUP_SECRET.length < 16) {
          return fail("admin_setup_unavailable", 503, cors);
        }

        // Give bootstrap failures a safe, stage-specific code without logging secrets or request data.
        const bootstrapStep = async (stage, operation) => {
          try {
            return await operation();
          } catch (error) {
            console.error("admin_bootstrap_failed", {
              stage,
              error_name: error instanceof Error ? error.name : "UnknownError",
              error_message: error instanceof Error ? String(error.message).slice(0, 180) : "Unknown failure",
            });
            throw new Error("admin_bootstrap_" + stage);
          }
        };

        const allowed = await bootstrapStep("rate_limit", () => rateLimit(env.DB, request, "admin-bootstrap"));
        if (!allowed) return fail("too_many_attempts", 429, cors);

        const suppliedSecret = request.headers.get("X-Admin-Setup-Secret") || "";
        const expectedHash = await bootstrapStep("secret_check", () => sha256(env.ADMIN_SETUP_SECRET));
        const suppliedHash = await bootstrapStep("secret_check", () => sha256(suppliedSecret));
        let secretMismatch = expectedHash.length ^ suppliedHash.length;
        for (let i = 0; i < Math.min(expectedHash.length, suppliedHash.length); i++) {
          secretMismatch |= expectedHash.charCodeAt(i) ^ suppliedHash.charCodeAt(i);
        }
        if (secretMismatch !== 0) return fail("invalid_setup_secret", 403, cors);

        const body = await readJson(request);
        const name = typeof body.name === "string" ? body.name.trim() : "";
        const mobile = typeof body.mobile === "string" ? body.mobile.trim() : "";
        const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
        const password = typeof body.password === "string" ? body.password : "";
        if (name.length < 2 || name.length > 80) return fail("invalid_name", 400, cors);
        if (!/^01[3-9]\d{8}$/.test(mobile)) return fail("invalid_mobile", 400, cors);
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
          return fail("invalid_email", 400, cors);
        }
        if (password.length < 12 || password.length > 128) return fail("weak_password", 400, cors);

        const existingMobile = await bootstrapStep("mobile_check", () =>
          env.DB.prepare("SELECT id, role FROM customers WHERE mobile = ? LIMIT 1").bind(mobile).first()
        );
        if (existingMobile) return fail("mobile_already_registered", 409, cors);

        const passwordHash = await bootstrapStep("password_hash", () => hashPassword(password));
        const inserted = await bootstrapStep("customer_insert", () => env.DB.prepare(
          "INSERT INTO customers (name, mobile, password_hash, role, email, is_verified) SELECT ?, ?, ?, 'admin', ?, 1 WHERE NOT EXISTS (SELECT 1 FROM customers WHERE role = 'admin')",
        ).bind(name, mobile, passwordHash, email).run());
        const adminId = Number(inserted.meta?.last_row_id || 0);
        if (Number(inserted.meta?.changes || 0) !== 1 || !Number.isSafeInteger(adminId) || adminId < 1) {
          return fail("admin_already_initialized_or_mobile_unavailable", 409, cors);
        }

        await bootstrapStep("wallet_create", () => env.DB.prepare(
          "INSERT OR IGNORE INTO wallets (customer_id, balance_taka) VALUES (?, 0)",
        ).bind(adminId).run());
        const token = await bootstrapStep("session_create", () => createSession(env.DB, adminId));
        const admin = await bootstrapStep("admin_readback", () => env.DB.prepare(
          "SELECT id, name, mobile, email, role, is_verified, mikrotik_username FROM customers WHERE id = ?",
        ).bind(adminId).first());
        if (!admin) throw new Error("admin_bootstrap_admin_readback");
        return json({ ok: true, customer: publicCustomer(admin) }, 201, {
          ...cors,
          "set-cookie": sessionCookie(token),
        });
      }

      if (url.pathname === "/password-reset/request" && request.method === "POST") {
        const body = await readJson(request);
        const mobile = typeof body.mobile === "string" ? body.mobile.trim() : "";
        if (!/^01[3-9]\d{8}$/.test(mobile)) return fail("invalid_mobile", 400, cors);
        if (!(await rateLimit(env.DB, request, "password-reset-request", mobile))) return fail("too_many_attempts", 429, cors);
        await env.DB.prepare(
          "INSERT INTO password_reset_requests (customer_id, status) SELECT id, 'pending' FROM customers WHERE mobile = ? AND role = 'customer' AND NOT EXISTS (SELECT 1 FROM password_reset_requests WHERE customer_id = customers.id AND status = 'pending')",
        ).bind(mobile).run();
        return json({ ok: true, message: "if_account_exists_reset_request_submitted" }, 202, cors);
      }

      if (url.pathname === "/auth/register" && request.method === "POST") {
        const body = await readJson(request);
        const name = typeof body.name === "string" ? body.name.trim() : "";
        const mobile = typeof body.mobile === "string" ? body.mobile.trim() : "";
        const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
        const password = typeof body.password === "string" ? body.password : "";
        const confirmPassword = typeof body.confirmPassword === "string" ? body.confirmPassword : "";
        
        if (name.length < 2 || name.length > 80) return fail("invalid_name", 400, cors);
        if (!/^01[3-9]\d{8}$/.test(mobile)) return fail("invalid_mobile", 400, cors);
        if (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
          return fail("invalid_email", 400, cors);
        }
        if (password.length !== 8) return fail("weak_password", 400, cors);
        if (password !== confirmPassword) return fail("password_mismatch", 400, cors);

        // Tell existing customers to sign in instead of attempting duplicate registration.
        const existingCustomer = await env.DB.prepare(
          "SELECT id FROM customers WHERE mobile = ? LIMIT 1",
        ).bind(mobile).first();
        if (existingCustomer) return fail("mobile_already_registered", 409, cors);

        if (!(await rateLimit(env.DB, request, "register", mobile))) {
          return json({ ok: false, error: "too_many_attempts", retry_after_seconds: 900 }, 429, cors);
        }

        // RouterOS Hotspot username is the mobile without its leading zero.
        // Generate an independent high-entropy password; the portal password is separate.
        // The Hotspot password is encrypted at rest and never returned to the portal.
        let encryptedHotspotPassword;
        try {
          const hotspotPassword = randomToken(24);
          encryptedHotspotPassword = await encryptHotspotPassword(env, hotspotPassword);
        } catch (error) {
          const reason = error instanceof Error ? error.message : "unknown_encryption_error";
          const safeReason = reason === "credential_encryption_key_missing"
            ? "hotspot_key_missing"
            : reason === "credential_encryption_key_invalid"
              ? "hotspot_key_invalid"
              : "hotspot_encryption_failed";
          // Never log or return the key or customer password.
          console.error("hotspot_credential_encryption_failed", { reason: safeReason });
          return fail(safeReason, 503, cors);
        }
        const passwordHash = await hashPassword(password);
        let customer;
        try {
          customer = await env.DB.prepare(
            `INSERT INTO customers (name, mobile, password_hash, role, email)
             VALUES (?, ?, ?, 'customer', ?)`,
          ).bind(name, mobile, passwordHash, email || null).run();
        } catch {
          return fail("registration_unavailable", 409, cors);
        }

        const customerId = Number(customer.meta?.last_row_id);
        if (!Number.isSafeInteger(customerId) || customerId < 1) {
          return fail("registration_unavailable", 500, cors);
        }
        // Portal keeps the 11-digit mobile; RouterOS Hotspot username omits its leading zero.
        const mikrotikUsername = mobile.replace(/^0/, "");
        try {
          const usernameUpdate = await env.DB.prepare(
            "UPDATE customers SET mikrotik_username = ? WHERE id = ? AND mobile = ?",
          ).bind(mikrotikUsername, customerId, mobile).run();
          if (Number(usernameUpdate.meta?.changes || 0) !== 1) throw new Error("username_update_failed");
        } catch {
          // Preserve the customer record; report the username conflict without deleting account data.
          return fail("registration_unavailable", 409, cors);
        }
        try {
          await env.DB.batch([
            env.DB.prepare("INSERT INTO wallets (customer_id, balance_taka) VALUES (?, 0)").bind(customerId),
            env.DB.prepare(
              "INSERT INTO hotspot_provisioning (customer_id, mikrotik_username, password_ciphertext, password_iv, status) VALUES (?, ?, ?, ?, 'pending')",
            ).bind(customerId, mikrotikUsername, encryptedHotspotPassword.ciphertext, encryptedHotspotPassword.iv),
          ]);
        } catch {
          await env.DB.prepare("DELETE FROM customers WHERE id = ?").bind(customerId).run();
          return fail("registration_unavailable", 500, cors);
        }
        let hotspotProvisioningStatus = "pending_router_enrollment";
        const router = await env.DB.prepare("SELECT id FROM routers WHERE enabled = 1 ORDER BY id ASC LIMIT 1").first();
        if (router) {
          const queued = await queuePendingHotspotProvisioning(env.DB, router.id, customerId, env);
          if (queued === 1) hotspotProvisioningStatus = "queued_for_router";
        }
        const token = await createSession(env.DB, customerId);
        const row = await env.DB.prepare(
          "SELECT id, name, mobile, email, role, is_verified, mikrotik_username FROM customers WHERE id = ?",
        ).bind(customerId).first();
        return json({ ok: true, customer: publicCustomer(row), hotspot_provisioning_status: hotspotProvisioningStatus }, 201, {
          ...cors,
          "set-cookie": sessionCookie(token),
        });
      }

      if (url.pathname === "/auth/login" && request.method === "POST") {
        const body = await readJson(request);
        const mobile = typeof body.mobile === "string" ? body.mobile.trim() : "";
        const password = typeof body.password === "string" ? body.password : "";
        if (!/^01[3-9]\d{8}$/.test(mobile) || password.length < 1 || password.length > 128) return fail("invalid_credentials", 401, cors);
        if (!(await rateLimit(env.DB, request, "login", mobile))) return fail("too_many_attempts", 429, cors);
        const key = await sha256("login-account|" + mobile);
        const prior = await env.DB.prepare("SELECT attempts FROM rate_limits WHERE rate_key = ? LIMIT 1").bind(key).first();
        if (Number(prior?.attempts || 0) >= 5) return json({ ok: false, error: "account_locked" }, 423, cors);
        const row = await env.DB.prepare("SELECT id, name, mobile, email, role, is_verified, mikrotik_username, password_hash FROM customers WHERE mobile = ? LIMIT 1").bind(mobile).first();
        if (!row || !(await verifyPassword(password, row.password_hash))) {
          const now = Math.floor(Date.now() / 1000);
          await env.DB.prepare("INSERT INTO rate_limits (rate_key, window_started_at, attempts) VALUES (?, ?, 1) ON CONFLICT(rate_key) DO UPDATE SET attempts = attempts + 1").bind(key, now).run();
          const current = await env.DB.prepare("SELECT attempts FROM rate_limits WHERE rate_key = ? LIMIT 1").bind(key).first();
          const attempts = Number(current?.attempts || 0);
          if (attempts >= 5) return json({ ok: false, error: "account_locked" }, 423, cors);
          return json({ ok: false, error: row ? "wrong_password" : "mobile_not_registered", attempts_remaining: 5 - attempts, wait_seconds: 5 }, 401, cors);
        }
        await env.DB.prepare("DELETE FROM rate_limits WHERE rate_key = ?").bind(key).run();
        const token = await createSession(env.DB, row.id);
        return json({ ok: true, customer: publicCustomer(row) }, 200, { ...cors, "set-cookie": sessionCookie(token) });
      }

      if (url.pathname === "/auth/me" && request.method === "GET") {
        const customer = await getSessionCustomer(env.DB, request);
        if (!customer) return fail("unauthorized", 401, cors);
        return json({ ok: true, customer: publicCustomer(customer) }, 200, cors);
      }

      if (url.pathname === "/auth/logout" && request.method === "POST") {
        const token = cookieValue(request, SESSION_COOKIE);
        if (token && token.length <= 128) {
          await env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(await sha256(token)).run();
        }
        return json({ ok: true }, 200, { ...cors, "set-cookie": clearSessionCookie() });
      }

      if (url.pathname === "/packages" && request.method === "GET") {
        const result = await env.DB.prepare(
          "SELECT id, price_taka, duration, duration_minutes, speed_mbps, service_type FROM packages WHERE is_active = 1 AND NOT (service_type = 'hotspot' AND duration_minutes = 300 AND duration = '৫ ঘণ্টা') ORDER BY price_taka ASC, id ASC",
        ).all();
        return json({ ok: true, packages: result.results || [] }, 200, cors);
      }

      if (url.pathname === "/packages/purchase" && request.method === "POST") {
        const customer = await getSessionCustomer(env.DB, request);
        if (!customer) return fail("unauthorized", 401, cors);
        const body = await readJson(request);
        const packageId = Number(body.package_id);
        const idempotencyKey = request.headers.get("Idempotency-Key") || body.idempotency_key || "";
        if (!Number.isSafeInteger(packageId) || packageId < 1) return fail("invalid_package_id", 400, cors);
        if (typeof idempotencyKey !== "string" || !/^[A-Za-z0-9_-]{16,80}$/.test(idempotencyKey)) {
          return fail("valid_idempotency_key_required", 400, cors);
        }
        if (!(await rateLimit(env.DB, request, "package-purchase", String(customer.id)))) {
          return fail("too_many_attempts", 429, cors);
        }
        const pkg = await env.DB.prepare(
          "SELECT id, price_taka, duration, duration_minutes, speed_mbps, service_type FROM packages WHERE id = ? AND is_active = 1 AND NOT (service_type = 'hotspot' AND duration_minutes = 300 AND duration = '৫ ঘণ্টা') LIMIT 1",
        ).bind(packageId).first();
        if (!pkg) return fail("package_not_available", 404, cors);
        const reference = "pkg:" + customer.id + ":" + idempotencyKey;
        const existing = await env.DB.prepare(
          "SELECT id, type, amount_taka, status, reference, created_at FROM wallet_transactions WHERE customer_id = ? AND reference = ? LIMIT 1",
        ).bind(customer.id, reference).first();
        if (existing) {
          const priorOrder = await env.DB.prepare(
            "SELECT id, package_id, service_type, price_taka, speed_mbps, status, created_at FROM customer_packages WHERE customer_id = ? ORDER BY id DESC LIMIT 1",
          ).bind(customer.id).first();
          const priorActivationStatus = priorOrder?.status === "active" ? "active"
            : priorOrder?.status === "expired" ? "expired"
            : priorOrder?.status === "expiring" ? "expiring"
            : priorOrder?.status === "pending" ? "pending"
            : "not_found";
          return json({
            ok: true,
            replayed: true,
            transaction: existing,
            order: priorOrder || null,
            activation_status: priorActivationStatus,
          }, 200, cors);
        }

        // Do not overlap a customer's access windows. The RouterOS executor disables
        // an account at expiry, so a second package/emergency session on the same
        // service could otherwise be cut off by the first session's expiry job.
        const accessConflict = await env.DB.prepare(
          `SELECT 1 AS conflict
           FROM customer_packages
           WHERE customer_id = ? AND service_type = ?
             AND status IN ('pending', 'active', 'expiring')
           UNION ALL
           SELECT 1 AS conflict
           FROM emergency_requests
           WHERE customer_id = ? AND status IN ('pending', 'approved')
             AND access_status IN ('pending', 'active', 'expiring')
             AND ? = 'hotspot'
           LIMIT 1`,
        ).bind(customer.id, pkg.service_type, customer.id, pkg.service_type).first();
        if (accessConflict) return fail("active_or_pending_access_exists", 409, cors);

        const results = await env.DB.batch([
          env.DB.prepare(
            "INSERT INTO wallet_transactions (customer_id, type, amount_taka, status, reference) SELECT ?, 'package_purchase', ?, 'success', ? WHERE EXISTS (SELECT 1 FROM wallets WHERE customer_id = ? AND balance_taka >= ?) AND NOT EXISTS (SELECT 1 FROM wallet_transactions WHERE reference = ?) AND NOT EXISTS (SELECT 1 FROM customer_packages WHERE customer_id = ? AND service_type = ? AND status IN ('pending', 'active', 'expiring')) AND NOT EXISTS (SELECT 1 FROM emergency_requests WHERE customer_id = ? AND status IN ('pending', 'approved') AND access_status IN ('pending', 'active', 'expiring') AND ? = 'hotspot')",
          ).bind(customer.id, pkg.price_taka, reference, customer.id, pkg.price_taka, reference, customer.id, pkg.service_type, customer.id, pkg.service_type),
          env.DB.prepare(
            "UPDATE wallets SET balance_taka = balance_taka - ? WHERE customer_id = ? AND changes() = 1",
          ).bind(pkg.price_taka, customer.id),
          env.DB.prepare(
            "INSERT INTO customer_packages (customer_id, package_id, service_type, price_taka, speed_mbps, status) SELECT ?, ?, ?, ?, ?, 'pending' WHERE changes() = 1",
          ).bind(customer.id, pkg.id, pkg.service_type, pkg.price_taka, pkg.speed_mbps),
        ]);
        const ledgerInserted = Number(results?.[0]?.meta?.changes || 0);
        if (ledgerInserted !== 1) {
          const [balance, latestConflict] = await Promise.all([
            env.DB.prepare("SELECT balance_taka FROM wallets WHERE customer_id = ? LIMIT 1").bind(customer.id).first(),
            env.DB.prepare(
              `SELECT 1 AS conflict
               FROM customer_packages
               WHERE customer_id = ? AND service_type = ?
                 AND status IN ('pending', 'active', 'expiring')
               UNION ALL
               SELECT 1 AS conflict
               FROM emergency_requests
               WHERE customer_id = ? AND status IN ('pending', 'approved')
                 AND access_status IN ('pending', 'active', 'expiring')
                 AND ? = 'hotspot'
               LIMIT 1`,
            ).bind(customer.id, pkg.service_type, customer.id, pkg.service_type).first(),
          ]);
          if (latestConflict) return fail("active_or_pending_access_exists", 409, cors);
          return fail(balance ? "insufficient_wallet_balance_or_duplicate_request" : "wallet_not_found", 409, cors);
        }
        const orderId = Number(results?.[2]?.meta?.last_row_id || 0);
        let routerJobQueued = false;
        let activationUsername = typeof customer.mikrotik_username === "string"
          ? customer.mikrotik_username.trim()
          : "";
        if (pkg.service_type === "hotspot") {
          const mobile = typeof customer.mobile === "string" ? customer.mobile.trim() : "";
          if (/^01[3-9]\d{8}$/.test(mobile)) {
            activationUsername = mobile.replace(/^0/, "");
            await env.DB.prepare(
              "UPDATE customers SET mikrotik_username = ? WHERE id = ? AND role = 'customer'",
            ).bind(activationUsername, customer.id).run();
          } else {
            activationUsername = "";
          }
        }
        if (orderId && /^[A-Za-z0-9_.@-]{1,64}$/.test(activationUsername)) {
          const router = await env.DB.prepare(
            "SELECT id FROM routers WHERE enabled = 1 ORDER BY id ASC LIMIT 1",
          ).first();
          if (router) {
            // A Hotspot package must not be leased before the customer's
            // encrypted credentials have been provisioned and ACKed by RouterOS.
            // The regular poll will queue this package after provisioning becomes active.
            const hotspotReady = pkg.service_type !== "hotspot" || await env.DB.prepare(
              "SELECT 1 AS ready FROM hotspot_provisioning WHERE customer_id = ? AND router_id = ? AND status = 'active' AND password_ciphertext IS NOT NULL AND password_iv IS NOT NULL LIMIT 1",
            ).bind(customer.id, router.id).first();
            if (hotspotReady) {
            const jobType = pkg.service_type === "pppoe" ? "activate_pppoe" : "activate_hotspot";
            const profile = pkg.service_type === "pppoe" ? "Mahim-PPPoE-10M" : "Mahim-Hotspot-5M";
            const payload = JSON.stringify({
              customer_package_id: orderId,
              username: activationUsername,
              service_type: pkg.service_type,
              profile,
              speed_mbps: Number(pkg.speed_mbps),
              duration_minutes: Number(pkg.duration_minutes),
            });
            const queued = await env.DB.prepare(
              "INSERT OR IGNORE INTO router_jobs (router_id, job_type, payload_json, idempotency_key) VALUES (?, ?, ?, ?)",
            ).bind(router.id, jobType, payload, "activate:package:" + orderId).run();
            if (Number(queued.meta?.changes || 0) === 1) {
              await env.DB.prepare(
                "UPDATE customer_packages SET router_id = ? WHERE id = ? AND customer_id = ? AND status = 'pending'",
              ).bind(router.id, orderId, customer.id).run();
              routerJobQueued = true;
            }
            }
          }
        }
        const order = orderId ? await env.DB.prepare(
          "SELECT id, package_id, service_type, price_taka, speed_mbps, status, created_at FROM customer_packages WHERE id = ? AND customer_id = ? LIMIT 1",
        ).bind(orderId, customer.id).first() : null;
        const wallet = await env.DB.prepare(
          "SELECT balance_taka FROM wallets WHERE customer_id = ? LIMIT 1",
        ).bind(customer.id).first();
        return json({
          ok: true,
          order,
          balance_taka: Number(wallet?.balance_taka || 0),
          activation_status: routerJobQueued ? "queued_for_router" : "pending_router_setup",
          message: routerJobQueued
            ? "payment_deducted_router_activation_queued"
            : "payment_deducted_waiting_for_router_username_and_enrollment",
        }, 201, cors);
      }

      if (url.pathname === "/hotspot/login-ticket/redeem" && request.method === "POST") {
        const raw = await request.text();
        if (raw.length > 2048) return fail("invalid_ticket", 400, { "access-control-allow-origin": "*" });
        let body;
        try { body = JSON.parse(raw); } catch { return fail("invalid_ticket", 400, { "access-control-allow-origin": "*" }); }
        const ticket = typeof body.ticket === "string" ? body.ticket : "";
        if (!/^[A-Za-z0-9_-]{40,64}$/.test(ticket)) return fail("invalid_ticket", 400, { "access-control-allow-origin": "*" });
        const redeemCors = { "access-control-allow-origin": "*", "vary": "Origin" };
        if (!(await rateLimit(env.DB, request, "hotspot-ticket-redeem", "", 120))) {
          return fail("too_many_attempts", 429, redeemCors);
        }
        const ticketHash = await sha256(ticket);
        const now = new Date().toISOString();
        const consumed = await env.DB.prepare(
          "UPDATE hotspot_login_tickets SET consumed_at = ? WHERE ticket_hash = ? AND consumed_at IS NULL AND expires_at > ?",
        ).bind(now, ticketHash, now).run();
        if (Number(consumed.meta?.changes || 0) !== 1) return fail("ticket_expired_or_used", 410, redeemCors);
        const credential = await env.DB.prepare(
          `SELECT hp.mikrotik_username, hp.password_ciphertext, hp.password_iv
           FROM hotspot_login_tickets t
           JOIN hotspot_provisioning hp ON hp.customer_id = t.customer_id AND hp.router_id = t.router_id
           JOIN customer_packages cp ON cp.customer_id = t.customer_id
           WHERE t.ticket_hash = ? AND hp.status = 'active'
             AND cp.service_type = 'hotspot' AND cp.status = 'active'
             AND (cp.expires_at IS NULL OR cp.expires_at > ?)
           ORDER BY cp.expires_at DESC LIMIT 1`,
        ).bind(ticketHash, now).first();
        if (!credential || !credential.password_ciphertext || !credential.password_iv) {
          return fail("active_hotspot_access_not_found", 403, redeemCors);
        }
        try {
          const { decryptHotspotPassword } = await import("./router-agent.js");
          const hotspotPassword = await decryptHotspotPassword(env, credential.password_ciphertext, credential.password_iv);
          return json({ ok: true, username: credential.mikrotik_username, password: hotspotPassword }, 200, redeemCors);
        } catch {
          return fail("hotspot_credentials_unavailable", 503, redeemCors);
        }
      }

      if (url.pathname === "/hotspot/login-ticket" && request.method === "POST") {
        const customer = await getSessionCustomer(env.DB, request);
        if (!customer) return fail("unauthorized", 401, cors);
        if (!(await rateLimit(env.DB, request, "hotspot-login-ticket", String(customer.id)))) {
          return fail("too_many_attempts", 429, cors);
        }
        const active = await env.DB.prepare(
          `SELECT hp.router_id
           FROM hotspot_provisioning hp
           JOIN customer_packages cp ON cp.customer_id = hp.customer_id
           WHERE hp.customer_id = ? AND hp.status = 'active' AND hp.router_id IS NOT NULL
             AND cp.service_type = 'hotspot' AND cp.status = 'active'
             AND (cp.expires_at IS NULL OR cp.expires_at > ?)
           ORDER BY cp.expires_at DESC LIMIT 1`,
        ).bind(customer.id, new Date().toISOString()).first();
        if (!active) return fail("active_hotspot_access_not_found", 403, cors);
        const ticket = randomToken(32);
        const ticketHash = await sha256(ticket);
        const now = Date.now();
        const expiresAt = new Date(now + 90_000).toISOString();
        await env.DB.prepare(
          "INSERT INTO hotspot_login_tickets (ticket_hash, customer_id, router_id, expires_at) VALUES (?, ?, ?, ?)",
        ).bind(ticketHash, customer.id, Number(active.router_id), expiresAt).run();
        return json({ ok: true, ticket, expires_at: expiresAt }, 201, cors);
      }

      if (url.pathname === "/packages/mine" && request.method === "GET") {
        const customer = await getSessionCustomer(env.DB, request);
        if (!customer) return fail("unauthorized", 401, cors);
        const rawLimit = Number(url.searchParams.get("limit") || 20);
        const limit = Number.isInteger(rawLimit) ? Math.min(50, Math.max(1, rawLimit)) : 20;
        const result = await env.DB.prepare(
          "SELECT cp.id, cp.package_id, cp.service_type, cp.price_taka, cp.speed_mbps, cp.started_at, cp.expires_at, cp.status, cp.created_at, p.duration FROM customer_packages cp LEFT JOIN packages p ON p.id = cp.package_id WHERE cp.customer_id = ? ORDER BY cp.id DESC LIMIT ?",
        ).bind(customer.id, limit).all();
        return json({ ok: true, packages: result.results || [] }, 200, cors);
      }

      if (url.pathname === "/wallet" && request.method === "GET") {
        const customer = await getSessionCustomer(env.DB, request);
        if (!customer) return fail("unauthorized", 401, cors);
        const wallet = await env.DB.prepare(
          "SELECT balance_taka FROM wallets WHERE customer_id = ? LIMIT 1",
        ).bind(customer.id).first();
        if (!wallet) return fail("wallet_not_found", 404, cors);
        return json({ ok: true, balance_taka: Number(wallet.balance_taka) }, 200, cors);
      }

      if (url.pathname === "/wallet/transactions" && request.method === "GET") {
        const customer = await getSessionCustomer(env.DB, request);
        if (!customer) return fail("unauthorized", 401, cors);
        const rawLimit = Number(url.searchParams.get("limit") || 20);
        const limit = Number.isInteger(rawLimit) ? Math.min(50, Math.max(1, rawLimit)) : 20;
        const result = await env.DB.prepare(
          "SELECT id, type, amount_taka, status, reference, created_at FROM wallet_transactions WHERE customer_id = ? ORDER BY id DESC LIMIT ?",
        ).bind(customer.id, limit).all();
        return json({ ok: true, transactions: result.results || [] }, 200, cors);
      }

      if (url.pathname === "/payments/request" && request.method === "POST") {
        const customer = await getSessionCustomer(env.DB, request);
        if (!customer) return fail("unauthorized", 401, cors);
        const body = await readJson(request);
        const method = typeof body.method === "string" ? body.method.trim().toLowerCase() : "";
        const senderMobile = typeof body.sender_mobile === "string" ? body.sender_mobile.trim() : "";
        const transactionId = typeof body.transaction_id === "string" ? body.transaction_id.trim().toUpperCase() : "";
        const amount = Number(body.amount_taka);
        if (!["bkash", "nagad"].includes(method)) return fail("invalid_payment_method", 400, cors);
        if (!/^01[3-9]\d{8}$/.test(senderMobile)) return fail("invalid_sender_mobile", 400, cors);
        if (!/^[A-Z0-9-]{6,32}$/.test(transactionId)) return fail("invalid_transaction_id", 400, cors);
        if (!Number.isSafeInteger(amount) || amount < 10 || amount > 50000) return fail("minimum_recharge_is_10_taka", 400, cors);
        if (!(await rateLimit(env.DB, request, "payment-request", String(customer.id)))) {
          return fail("too_many_attempts", 429, cors);
        }
        try {
          const inserted = await env.DB.prepare(
            "INSERT INTO payment_requests (customer_id, method, sender_mobile, transaction_id, amount_taka, status) VALUES (?, ?, ?, ?, ?, 'pending')",
          ).bind(customer.id, method, senderMobile, transactionId, amount).run();
          return json({
            ok: true,
            payment: {
              id: Number(inserted.meta?.last_row_id),
              method,
              sender_mobile: senderMobile,
              transaction_id: transactionId,
              amount_taka: amount,
              status: "pending",
            },
            message: "payment_submitted_for_manual_review",
          }, 201, cors);
        } catch {
          return fail("transaction_id_already_used_or_request_invalid", 409, cors);
        }
      }

      if (url.pathname === "/payments/mine" && request.method === "GET") {
        const customer = await getSessionCustomer(env.DB, request);
        if (!customer) return fail("unauthorized", 401, cors);
        const rawLimit = Number(url.searchParams.get("limit") || 20);
        const limit = Number.isInteger(rawLimit) ? Math.min(50, Math.max(1, rawLimit)) : 20;
        const result = await env.DB.prepare(
          "SELECT p.id, p.method, p.sender_mobile, p.transaction_id, p.amount_taka, p.status, p.created_at, COALESCE(t.amount_taka, 0) AS debt_paid_taka, p.amount_taka - COALESCE(t.amount_taka, 0) AS wallet_credited_taka FROM payment_requests p LEFT JOIN emergency_debt_transactions t ON t.payment_id = p.id WHERE p.customer_id = ? ORDER BY p.id DESC LIMIT ?",
        ).bind(customer.id, limit).all();
        return json({ ok: true, payments: result.results || [] }, 200, cors);
      }

      if (url.pathname === "/emergency/request" && request.method === "POST") {
        const customer = await getSessionCustomer(env.DB, request);
        if (!customer) return fail("unauthorized", 401, cors);
        if (customer.role !== "customer") return fail("customer_account_required", 403, cors);
        if (!(await rateLimit(env.DB, request, "emergency-request", String(customer.id)))) return fail("too_many_attempts", 429, cors);
        const result = await env.DB.prepare(
          "INSERT INTO emergency_requests (customer_id, fee_taka, status) SELECT ?, 20, 'pending' WHERE (SELECT created_at FROM customers WHERE id = ?) <= datetime('now', '-3 months') AND (SELECT COUNT(*) FROM payment_requests WHERE customer_id = ? AND status = 'approved' AND amount_taka >= 10) >= 10 AND NOT EXISTS (SELECT 1 FROM emergency_debts WHERE customer_id = ? AND amount_due_taka > 0) AND NOT EXISTS (SELECT 1 FROM emergency_requests e2 WHERE e2.customer_id = ? AND (e2.status = 'pending' OR (e2.status = 'approved' AND NOT EXISTS (SELECT 1 FROM emergency_activation_confirmations a2 WHERE a2.request_id = e2.id)))) AND NOT EXISTS (SELECT 1 FROM customer_packages cp WHERE cp.customer_id = ? AND cp.service_type = 'hotspot' AND cp.status IN ('pending', 'active', 'expiring'))",
        ).bind(customer.id, customer.id, customer.id, customer.id, customer.id, customer.id).run();
        if (Number(result.meta?.changes || 0) !== 1) return fail("not_eligible_or_existing_debt_or_pending_request", 409, cors);
        return json({ ok: true, request_id: Number(result.meta?.last_row_id), fee_taka: 20, duration_minutes: 300, duration_hours: 5, status: "pending", activation_status: "pending_routeros_verification" }, 201, cors);
      }

      if (url.pathname === "/emergency/mine" && request.method === "GET") {
        const customer = await getSessionCustomer(env.DB, request);
        if (!customer) return fail("unauthorized", 401, cors);
        const [requests, debt] = await Promise.all([
          env.DB.prepare("SELECT e.id, e.fee_taka, e.status, e.created_at, CASE WHEN a.request_id IS NULL THEN 0 ELSE 1 END AS activation_confirmed FROM emergency_requests e LEFT JOIN emergency_activation_confirmations a ON a.request_id = e.id WHERE e.customer_id = ? ORDER BY e.id DESC LIMIT 20").bind(customer.id).all(),
          env.DB.prepare("SELECT amount_due_taka FROM emergency_debts WHERE customer_id = ?").bind(customer.id).first(),
        ]);
        return json({ ok: true, requests: requests.results || [], amount_due_taka: Number(debt?.amount_due_taka || 0) }, 200, cors);
      }

      if (url.pathname === "/admin/emergency" && request.method === "GET") {
        const admin = await getSessionCustomer(env.DB, request);
        if (!admin) return fail("unauthorized", 401, cors);
        if (admin.role !== "admin") return fail("forbidden", 403, cors);
        const status = url.searchParams.get("status") || "pending";
        if (!["pending", "approved", "rejected"].includes(status)) return fail("invalid_status", 400, cors);
        const result = await env.DB.prepare(
          "SELECT e.id, e.customer_id, c.name AS customer_name, c.mobile AS customer_mobile, e.fee_taka, e.status, e.created_at, CASE WHEN a.request_id IS NULL THEN 0 ELSE 1 END AS activation_confirmed FROM emergency_requests e JOIN customers c ON c.id = e.customer_id LEFT JOIN emergency_activation_confirmations a ON a.request_id = e.id WHERE e.status = ? ORDER BY e.id DESC LIMIT 100",
        ).bind(status).all();
        return json({ ok: true, requests: result.results || [] }, 200, cors);
      }

      if (url.pathname === "/complaints" && request.method === "POST") {
        const customer = await getSessionCustomer(env.DB, request);
        if (!customer) return fail("unauthorized", 401, cors);
        const body = await readJson(request);
        const subject = typeof body.subject === "string" ? body.subject.trim() : "";
        const message = typeof body.message === "string" ? body.message.trim() : "";
        if (subject.length < 3 || subject.length > 120) return fail("invalid_subject", 400, cors);
        if (message.length < 10 || message.length > 2000) return fail("invalid_message", 400, cors);
        if (!(await rateLimit(env.DB, request, "complaint", String(customer.id)))) {
          return fail("too_many_attempts", 429, cors);
        }
        const inserted = await env.DB.prepare(
          "INSERT INTO complaints (customer_id, subject, message, status) VALUES (?, ?, ?, 'pending')",
        ).bind(customer.id, subject, message).run();
        return json({ ok: true, complaint_id: Number(inserted.meta?.last_row_id), status: "pending" }, 201, cors);
      }

      if (url.pathname === "/complaints/mine" && request.method === "GET") {
        const customer = await getSessionCustomer(env.DB, request);
        if (!customer) return fail("unauthorized", 401, cors);
        const rawLimit = Number(url.searchParams.get("limit") || 30);
        const limit = Number.isInteger(rawLimit) ? Math.min(50, Math.max(1, rawLimit)) : 30;
        const result = await env.DB.prepare(
          "SELECT id, subject, message, status, admin_reply, created_at FROM complaints WHERE customer_id = ? ORDER BY id DESC LIMIT ?",
        ).bind(customer.id, limit).all();
        return json({ ok: true, complaints: result.results || [] }, 200, cors);
      }

      if (url.pathname === "/admin/packages" && request.method === "GET") {
        const admin = await getSessionCustomer(env.DB, request);
        if (!admin) return fail("unauthorized", 401, cors);
        if (admin.role !== "admin") return fail("forbidden", 403, cors);
        const result = await env.DB.prepare(
          "SELECT id, price_taka, duration, duration_minutes, speed_mbps, service_type, is_active FROM packages ORDER BY service_type ASC, price_taka ASC, id ASC",
        ).all();
        return json({ ok: true, packages: result.results || [] }, 200, cors);
      }

      if (url.pathname === "/admin/packages" && request.method === "POST") {
        const admin = await getSessionCustomer(env.DB, request);
        if (!admin) return fail("unauthorized", 401, cors);
        if (admin.role !== "admin") return fail("forbidden", 403, cors);
        const body = await readJson(request);
        const price = Number(body.price_taka);
        const durationMinutes = Number(body.duration_minutes);
        const speed = Number(body.speed_mbps);
        const duration = typeof body.duration === "string" ? body.duration.trim() : "";
        const serviceType = typeof body.service_type === "string" ? body.service_type : "";
        if (!Number.isSafeInteger(price) || price < 1 || price > 100000) return fail("invalid_price", 400, cors);
        if (!Number.isSafeInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 525600) return fail("invalid_duration", 400, cors);
        if (!Number.isSafeInteger(speed) || speed < 1 || speed > 1000) return fail("invalid_speed", 400, cors);
        if (!duration || duration.length > 40) return fail("invalid_duration_label", 400, cors);
        if (!["hotspot", "pppoe"].includes(serviceType)) return fail("invalid_service_type", 400, cors);
        const active = body.is_active === false || body.is_active === 0 ? 0 : 1;
        const result = await env.DB.batch([
          env.DB.prepare(
            "INSERT INTO packages (price_taka, duration, duration_minutes, speed_mbps, service_type, is_active) VALUES (?, ?, ?, ?, ?, ?)",
          ).bind(price, duration, durationMinutes, speed, serviceType, active),
          env.DB.prepare(
            "INSERT INTO admin_logs (admin_id, action, details) VALUES (?, 'package_created', ?)",
          ).bind(admin.id, JSON.stringify({ price_taka: price, duration, duration_minutes: durationMinutes, speed_mbps: speed, service_type: serviceType, is_active: active })),
        ]);
        const packageId = Number(result?.[0]?.meta?.last_row_id || 0);
        return json({ ok: true, package_id: packageId }, 201, cors);
      }

      if (adminPackageAction && request.method === "POST") {
        const admin = await getSessionCustomer(env.DB, request);
        if (!admin) return fail("unauthorized", 401, cors);
        if (admin.role !== "admin") return fail("forbidden", 403, cors);
        const packageId = Number(adminPackageAction[1]);
        if (!Number.isSafeInteger(packageId) || packageId < 1) return fail("invalid_package_id", 400, cors);
        const body = await readJson(request);
        const price = Number(body.price_taka);
        const durationMinutes = Number(body.duration_minutes);
        const speed = Number(body.speed_mbps);
        const duration = typeof body.duration === "string" ? body.duration.trim() : "";
        const serviceType = typeof body.service_type === "string" ? body.service_type : "";
        if (!Number.isSafeInteger(price) || price < 1 || price > 100000) return fail("invalid_price", 400, cors);
        if (!Number.isSafeInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 525600) return fail("invalid_duration", 400, cors);
        if (!Number.isSafeInteger(speed) || speed < 1 || speed > 1000) return fail("invalid_speed", 400, cors);
        if (!duration || duration.length > 40) return fail("invalid_duration_label", 400, cors);
        if (!["hotspot", "pppoe"].includes(serviceType)) return fail("invalid_service_type", 400, cors);
        const active = body.is_active === false || body.is_active === 0 ? 0 : 1;
        const result = await env.DB.batch([
          env.DB.prepare(
            "UPDATE packages SET price_taka = ?, duration = ?, duration_minutes = ?, speed_mbps = ?, service_type = ?, is_active = ? WHERE id = ?",
          ).bind(price, duration, durationMinutes, speed, serviceType, active, packageId),
          env.DB.prepare(
            "INSERT INTO admin_logs (admin_id, action, details) SELECT ?, 'package_updated', 'package_id=' || ? WHERE changes() = 1",
          ).bind(admin.id, packageId),
        ]);
        if (Number(result?.[0]?.meta?.changes || 0) !== 1) return fail("package_not_found", 404, cors);
        return json({ ok: true, package_id: packageId, is_active: active }, 200, cors);
      }

      if (adminPackageCancelAction && request.method === "POST") {
        const admin = await getSessionCustomer(env.DB, request);
        if (!admin) return fail("unauthorized", 401, cors);
        if (admin.role !== "admin") return fail("forbidden", 403, cors);
        const packageOrderId = Number(adminPackageCancelAction[1]);
        if (!Number.isSafeInteger(packageOrderId) || packageOrderId < 1) return fail("invalid_package_order_id", 400, cors);
        if (!(await rateLimit(env.DB, request, "admin-package-cancel", String(admin.id)))) {
          return fail("too_many_attempts", 429, cors);
        }
        const results = await env.DB.batch([
          env.DB.prepare("UPDATE customer_packages SET status = 'rejected' WHERE id = ? AND status = 'pending' AND NOT EXISTS (SELECT 1 FROM router_jobs WHERE idempotency_key = 'activate:package:' || customer_packages.id AND status IN ('leased', 'applied'))").bind(packageOrderId),
          env.DB.prepare("UPDATE router_jobs SET status = 'cancelled', completed_at = CURRENT_TIMESTAMP WHERE idempotency_key = 'activate:package:' || ? AND status IN ('queued', 'failed')").bind(packageOrderId),
        ]);
        if (Number(results?.[0]?.meta?.changes || 0) !== 1) {
          const current = await env.DB.prepare("SELECT status FROM customer_packages WHERE id = ? LIMIT 1").bind(packageOrderId).first();
          if (!current) return fail("package_order_not_found", 404, cors);
          if (current.status !== "pending") return fail("package_order_not_pending", 409, cors);
          return fail("package_order_job_in_progress", 409, cors);
        }
        await env.DB.prepare("INSERT INTO admin_logs (admin_id, action, details) VALUES (?, 'package_order_cancelled', ?)").bind(admin.id, "package_order_id=" + packageOrderId).run();
        return json({ ok: true, package_order_id: packageOrderId, status: "rejected" }, 200, cors);
      }

      if (adminPackageDispatchAction && request.method === "POST") {
        const admin = await getSessionCustomer(env.DB, request);
        if (!admin) return fail("unauthorized", 401, cors);
        if (admin.role !== "admin") return fail("forbidden", 403, cors);
        const packageOrderId = Number(adminPackageDispatchAction[1]);
        if (!Number.isSafeInteger(packageOrderId) || packageOrderId < 1) return fail("invalid_package_order_id", 400, cors);
        if (!(await rateLimit(env.DB, request, "admin-package-dispatch", String(admin.id)))) {
          return fail("too_many_attempts", 429, cors);
        }
        const order = await env.DB.prepare(
          `SELECT cp.id, cp.customer_id, cp.service_type, cp.speed_mbps, cp.status, cp.router_id,
                  c.mikrotik_username, c.mobile, p.duration_minutes
           FROM customer_packages cp
           JOIN customers c ON c.id = cp.customer_id
           JOIN packages p ON p.id = cp.package_id
           WHERE cp.id = ? AND c.role = 'customer' LIMIT 1`,
        ).bind(packageOrderId).first();
        if (!order) return fail("package_order_not_found", 404, cors);
        if (order.status !== "pending") return fail("package_order_not_pending", 409, cors);
        if (order.router_id !== null && order.router_id !== undefined) return fail("package_order_already_assigned", 409, cors);
        let username = typeof order.mikrotik_username === "string" ? order.mikrotik_username.trim() : "";
        if (order.service_type === "hotspot") {
          const mobile = typeof order.mobile === "string" ? order.mobile.trim() : "";
          if (!/^01[3-9]\d{8}$/.test(mobile)) return fail("customer_mobile_invalid", 409, cors);
          username = mobile.replace(/^0/, "");
          const normalized = await env.DB.prepare(
            "UPDATE customers SET mikrotik_username = ? WHERE id = ? AND mobile = ? AND role = 'customer'"
          ).bind(username, order.customer_id, mobile).run();
          if (Number(normalized.meta?.changes || 0) !== 1) return fail("customer_mikrotik_username_update_failed", 409, cors);
        }
        if (!/^[A-Za-z0-9_.@-]{1,64}$/.test(username)) return fail("customer_mikrotik_username_required", 409, cors);
        if (!["hotspot", "pppoe"].includes(order.service_type) ||
            !Number.isSafeInteger(Number(order.duration_minutes)) || Number(order.duration_minutes) < 1 ||
            !Number.isSafeInteger(Number(order.speed_mbps)) || Number(order.speed_mbps) < 1) {
          return fail("package_order_configuration_invalid", 409, cors);
        }
        const router = await env.DB.prepare(
          "SELECT id FROM routers WHERE enabled = 1 ORDER BY id ASC LIMIT 1",
        ).first();
        if (!router) return fail("no_enabled_router", 409, cors);
        const jobType = order.service_type === "pppoe" ? "activate_pppoe" : "activate_hotspot";
        const profile = order.service_type === "pppoe" ? "Mahim-PPPoE-10M" : "Mahim-Hotspot-5M";
        const payload = JSON.stringify({
          customer_package_id: Number(order.id),
          username,
          service_type: order.service_type,
          profile,
          speed_mbps: Number(order.speed_mbps),
          duration_minutes: Number(order.duration_minutes),
        });
        const queued = await env.DB.prepare(
          "INSERT OR IGNORE INTO router_jobs (router_id, job_type, payload_json, idempotency_key) VALUES (?, ?, ?, ?)",
        ).bind(router.id, jobType, payload, "activate:package:" + order.id).run();
        if (Number(queued.meta?.changes || 0) !== 1) {
          const existing = await env.DB.prepare(
            "SELECT router_id, status FROM router_jobs WHERE idempotency_key = ? LIMIT 1",
          ).bind("activate:package:" + order.id).first();
          if (!existing || Number(existing.router_id) !== Number(router.id)) {
            return fail("package_dispatch_conflict", 409, cors);
          }
          return json({ ok: true, package_order_id: Number(order.id), status: existing.status, replayed: true }, 200, cors);
        }
        const assigned = await env.DB.prepare(
          "UPDATE customer_packages SET router_id = ? WHERE id = ? AND status = 'pending' AND router_id IS NULL",
        ).bind(router.id, order.id).run();
        if (Number(assigned.meta?.changes || 0) !== 1) {
          await env.DB.prepare(
            "UPDATE router_jobs SET status = 'cancelled', completed_at = CURRENT_TIMESTAMP WHERE idempotency_key = ? AND status = 'queued'",
          ).bind("activate:package:" + order.id).run();
          return fail("package_order_changed_retry", 409, cors);
        }
        await env.DB.prepare(
          "INSERT INTO admin_logs (admin_id, action, details) VALUES (?, 'package_order_dispatch_approved', ?)",
        ).bind(admin.id, "package_order_id=" + order.id + ";router_id=" + router.id).run();
        return json({ ok: true, package_order_id: Number(order.id), router_id: Number(router.id), status: "queued" }, 202, cors);
      }

      if (url.pathname === "/admin/package-orders" && request.method === "GET") {
        const admin = await getSessionCustomer(env.DB, request);
        if (!admin) return fail("unauthorized", 401, cors);
        if (admin.role !== "admin") return fail("forbidden", 403, cors);
        const status = url.searchParams.get("status") || "pending";
        if (!["pending", "active", "rejected", "expired"].includes(status)) return fail("invalid_status", 400, cors);
        const rawLimit = Number(url.searchParams.get("limit") || 50);
        const limit = Number.isInteger(rawLimit) ? Math.min(100, Math.max(1, rawLimit)) : 50;
        const result = await env.DB.prepare(
          "SELECT cp.id, cp.customer_id, c.name AS customer_name, c.mobile AS customer_mobile, c.mikrotik_username, cp.package_id, p.duration, cp.service_type, cp.price_taka, cp.speed_mbps, cp.status, cp.started_at, cp.expires_at, p.duration_minutes, cp.created_at FROM customer_packages cp JOIN customers c ON c.id = cp.customer_id LEFT JOIN packages p ON p.id = cp.package_id WHERE cp.status = ? ORDER BY cp.id DESC LIMIT ?",
        ).bind(status, limit).all();
        return json({ ok: true, orders: result.results || [] }, 200, cors);
      }

      if (url.pathname === "/admin/complaints" && request.method === "GET") {
        const admin = await getSessionCustomer(env.DB, request);
        if (!admin) return fail("unauthorized", 401, cors);
        if (admin.role !== "admin") return fail("forbidden", 403, cors);
        const status = url.searchParams.get("status") || "pending";
        if (!["pending", "in_progress", "resolved"].includes(status)) return fail("invalid_status", 400, cors);
        const rawLimit = Number(url.searchParams.get("limit") || 50);
        const limit = Number.isInteger(rawLimit) ? Math.min(100, Math.max(1, rawLimit)) : 50;
        const result = await env.DB.prepare(
          "SELECT x.id, x.customer_id, c.name AS customer_name, c.mobile AS customer_mobile, x.subject, x.message, x.status, x.admin_reply, x.created_at FROM complaints x JOIN customers c ON c.id = x.customer_id WHERE x.status = ? ORDER BY x.id DESC LIMIT ?",
        ).bind(status, limit).all();
        return json({ ok: true, complaints: result.results || [] }, 200, cors);
      }

      if (adminComplaintReply && request.method === "POST") {
        const admin = await getSessionCustomer(env.DB, request);
        if (!admin) return fail("unauthorized", 401, cors);
        if (admin.role !== "admin") return fail("forbidden", 403, cors);
        const complaintId = Number(adminComplaintReply[1]);
        if (!Number.isSafeInteger(complaintId) || complaintId < 1) return fail("invalid_complaint_id", 400, cors);
        const body = await readJson(request);
        const reply = typeof body.reply === "string" ? body.reply.trim() : "";
        const status = typeof body.status === "string" ? body.status : "resolved";
        if (reply.length < 2 || reply.length > 2000) return fail("invalid_reply", 400, cors);
        if (!["in_progress", "resolved"].includes(status)) return fail("invalid_status", 400, cors);
        const results = await env.DB.batch([
          env.DB.prepare(
            "UPDATE complaints SET admin_reply = ?, status = ? WHERE id = ?",
          ).bind(reply, status, complaintId),
          env.DB.prepare(
            "INSERT INTO admin_logs (admin_id, action, details) SELECT ?, 'complaint_replied', 'complaint_id=' || ? WHERE changes() = 1",
          ).bind(admin.id, complaintId),
        ]);
        if (Number(results?.[0]?.meta?.changes || 0) !== 1) return fail("complaint_not_found", 404, cors);
        return json({ ok: true, complaint_id: complaintId, status }, 200, cors);
      }

      if (adminEmergencyAction && request.method === "POST") {
        const admin = await getSessionCustomer(env.DB, request);
        if (!admin) return fail("unauthorized", 401, cors);
        if (admin.role !== "admin") return fail("forbidden", 403, cors);
        const requestId = Number(adminEmergencyAction[1]);
        const action = adminEmergencyAction[2];
        if (!Number.isSafeInteger(requestId) || requestId < 1) return fail("invalid_emergency_request_id", 400, cors);
        if (action === "approve") {
          const results = await env.DB.batch([
            env.DB.prepare(
              "UPDATE emergency_requests SET status = 'approved', approved_by = ? WHERE id = ? AND status = 'pending' AND (SELECT created_at FROM customers WHERE id = emergency_requests.customer_id) <= datetime('now', '-3 months') AND (SELECT COUNT(*) FROM payment_requests WHERE customer_id = emergency_requests.customer_id AND status = 'approved' AND amount_taka >= 10) >= 10 AND NOT EXISTS (SELECT 1 FROM emergency_debts WHERE customer_id = emergency_requests.customer_id AND amount_due_taka > 0) AND NOT EXISTS (SELECT 1 FROM emergency_requests e2 WHERE e2.customer_id = emergency_requests.customer_id AND e2.status = 'approved' AND NOT EXISTS (SELECT 1 FROM emergency_activation_confirmations a2 WHERE a2.request_id = e2.id))",
            ).bind(admin.id, requestId),
            env.DB.prepare(
              "INSERT INTO admin_logs (admin_id, action, details) SELECT ?, 'emergency_request_approved', 'emergency_request_id=' || ? WHERE changes() = 1",
            ).bind(admin.id, requestId),
          ]);
          if (Number(results?.[0]?.meta?.changes || 0) !== 1) return fail("request_not_pending_or_not_eligible_or_debt_exists", 409, cors);
          const emergency = await env.DB.prepare(
            "SELECT e.customer_id, c.mikrotik_username, c.mobile FROM emergency_requests e JOIN customers c ON c.id = e.customer_id WHERE e.id = ? LIMIT 1",
          ).bind(requestId).first();
          const router = await env.DB.prepare("SELECT id FROM routers WHERE enabled = 1 ORDER BY id ASC LIMIT 1").first();
          let queued = false;
          if (router && /^01[3-9]\d{8}$/.test(emergency?.mobile || "")) {
            const emergencyUsername = emergency.mobile.replace(/^0/, "");
            await env.DB.prepare("UPDATE customers SET mikrotik_username = ? WHERE id = ? AND mobile = ?").bind(emergencyUsername, emergency.customer_id, emergency.mobile).run();
            const payload = JSON.stringify({
              emergency_request_id: requestId,
              username: emergencyUsername,
              service_type: "hotspot",
              profile: "Mahim-Hotspot-5M",
              duration_minutes: 300,
            });
            const job = await env.DB.prepare(
              "INSERT OR IGNORE INTO router_jobs (router_id, job_type, payload_json, idempotency_key) VALUES (?, 'emergency_activate', ?, ?)",
            ).bind(router.id, payload, "activate:emergency:" + requestId).run();
            if (Number(job.meta?.changes || 0) === 1) {
              await env.DB.prepare("UPDATE emergency_requests SET router_id = ? WHERE id = ? AND status = 'approved'").bind(router.id, requestId).run();
              queued = true;
            }
          }
          return json({ ok: true, request_id: requestId, status: "approved", fee_taka: 20, duration_minutes: 300, duration_hours: 5, activation_status: queued ? "queued_for_router" : "pending_router_setup", debt_created: false }, 200, cors);
        }
        if (action === "activated") {
          // Activation and emergency debt are confirmed only by an authenticated RouterOS ACK.
          return fail("router_confirmation_required", 409, cors);
        }
        const results = await env.DB.batch([
          env.DB.prepare("UPDATE emergency_requests SET status = 'rejected' WHERE id = ? AND status = 'pending'").bind(requestId),
          env.DB.prepare("INSERT INTO admin_logs (admin_id, action, details) SELECT ?, 'emergency_request_rejected', 'emergency_request_id=' || ? WHERE changes() = 1").bind(admin.id, requestId),
        ]);
        if (Number(results?.[0]?.meta?.changes || 0) !== 1) return fail("request_not_pending_or_not_found", 409, cors);
        return json({ ok: true, request_id: requestId, status: "rejected" }, 200, cors);
      }

      if (url.pathname === "/admin/password-resets" && request.method === "GET") {
        const admin = await getSessionCustomer(env.DB, request);
        if (!admin) return fail("unauthorized", 401, cors);
        if (admin.role !== "admin") return fail("forbidden", 403, cors);
        const status = url.searchParams.get("status") || "pending";
        if (!["pending", "resolved"].includes(status)) return fail("invalid_status", 400, cors);
        const result = await env.DB.prepare(
          "SELECT r.id, r.customer_id, c.name AS customer_name, c.mobile AS customer_mobile, r.status, r.admin_note, r.created_at FROM password_reset_requests r JOIN customers c ON c.id = r.customer_id WHERE r.status = ? ORDER BY r.id DESC LIMIT 100",
        ).bind(status).all();
        return json({ ok: true, requests: result.results || [] }, 200, cors);
      }

      if (adminPasswordResetAction && request.method === "POST") {
        const admin = await getSessionCustomer(env.DB, request);
        if (!admin) return fail("unauthorized", 401, cors);
        if (admin.role !== "admin") return fail("forbidden", 403, cors);
        const resetId = Number(adminPasswordResetAction[1]);
        if (!Number.isSafeInteger(resetId) || resetId < 1) return fail("invalid_reset_id", 400, cors);
        const body = await readJson(request);
        const password = typeof body.new_password === "string" ? body.new_password : "";
        if (password.length < 10 || password.length > 128) return fail("weak_password", 400, cors);
        const passwordHash = await hashPassword(password);
        const results = await env.DB.batch([
          env.DB.prepare("UPDATE customers SET password_hash = ? WHERE id = (SELECT customer_id FROM password_reset_requests WHERE id = ? AND status = 'pending')").bind(passwordHash, resetId),
          env.DB.prepare("UPDATE password_reset_requests SET status = 'resolved', admin_note = 'Password reset completed; administrator must share the new password securely' WHERE id = ? AND status = 'pending' AND changes() = 1").bind(resetId),
          env.DB.prepare("INSERT INTO admin_logs (admin_id, action, details) SELECT ?, 'password_reset_completed', 'reset_request_id=' || ? WHERE changes() = 1").bind(admin.id, resetId),
          env.DB.prepare("DELETE FROM sessions WHERE customer_id = (SELECT customer_id FROM password_reset_requests WHERE id = ? AND status = 'resolved') AND changes() = 1").bind(resetId),
        ]);
        if (Number(results?.[0]?.meta?.changes || 0) !== 1 || Number(results?.[1]?.meta?.changes || 0) !== 1) return fail("reset_request_not_pending_or_not_found", 409, cors);
        return json({ ok: true, reset_request_id: resetId, status: "resolved", sessions_revoked: true, message: "share_the_new_password_with_customer_securely" }, 200, cors);
      }

      if (adminRouterToggleAction && request.method === "POST") {
        const admin = await getSessionCustomer(env.DB, request);
        if (!admin) return fail("unauthorized", 401, cors);
        if (admin.role !== "admin") return fail("forbidden", 403, cors);
        const routerId = Number(adminRouterToggleAction[1]);
        const body = await readJson(request);
        if (typeof body.enabled !== "boolean") return fail("invalid_enabled_value", 400, cors);
        const result = await env.DB.prepare(
          "UPDATE routers SET enabled = ? WHERE id = ?",
        ).bind(body.enabled ? 1 : 0, routerId).run();
        if (Number(result?.meta?.changes || 0) !== 1) return fail("router_not_found", 404, cors);
        await env.DB.prepare(
          "INSERT INTO admin_logs (admin_id, action, details) VALUES (?, ?, ?)",
        ).bind(admin.id, body.enabled ? "router_enabled" : "router_disabled", "router_id=" + routerId).run();
        return json({ ok: true, router_id: routerId, enabled: body.enabled }, 200, cors);
      }

      if (url.pathname === "/admin/routers" && request.method === "GET") {
        const admin = await getSessionCustomer(env.DB, request);
        if (!admin) return fail("unauthorized", 401, cors);
        if (admin.role !== "admin") return fail("forbidden", 403, cors);
        const result = await env.DB.prepare(
          `SELECT r.id, r.router_key, r.router_name, r.routeros_version, r.enabled,
             r.last_seen_at,
             (SELECT COUNT(*) FROM router_jobs j WHERE j.router_id = r.id AND j.status = 'queued') AS queued_jobs,
             (SELECT COUNT(*) FROM router_jobs j WHERE j.router_id = r.id AND j.status = 'leased') AS leased_jobs,
             (SELECT COUNT(*) FROM router_jobs j WHERE j.router_id = r.id AND j.status = 'applied') AS applied_jobs,
             (SELECT COUNT(*) FROM router_jobs j WHERE j.router_id = r.id AND j.status = 'failed') AS failed_jobs
           FROM routers r ORDER BY r.id DESC LIMIT 50`,
        ).all();
        return json({ ok: true, routers: result.results || [] }, 200, cors);
      }

      if (url.pathname === "/admin/dashboard" && request.method === "GET") {
        const admin = await getSessionCustomer(env.DB, request);
        if (!admin) return fail("unauthorized", 401, cors);
        if (admin.role !== "admin") return fail("forbidden", 403, cors);
        const [customers, pendingPayments, pendingPackages, pendingComplaints, pendingEmergency, pendingPasswordResets, emergencyDebtTotal, walletTotal] = await Promise.all([
          env.DB.prepare("SELECT COUNT(*) AS total FROM customers WHERE role = 'customer'").first(),
          env.DB.prepare("SELECT COUNT(*) AS total FROM payment_requests WHERE status = 'pending'").first(),
          env.DB.prepare("SELECT COUNT(*) AS total FROM customer_packages WHERE status = 'pending'").first(),
          env.DB.prepare("SELECT COUNT(*) AS total FROM complaints WHERE status = 'pending'").first(),
          env.DB.prepare("SELECT COUNT(*) AS total FROM emergency_requests WHERE status = 'pending'").first(),
          env.DB.prepare("SELECT COUNT(*) AS total FROM password_reset_requests WHERE status = 'pending'").first(),
          env.DB.prepare("SELECT COALESCE(SUM(amount_due_taka), 0) AS total FROM emergency_debts").first(),
          env.DB.prepare("SELECT COALESCE(SUM(balance_taka), 0) AS total FROM wallets").first(),
        ]);
        return json({
          ok: true,
          summary: {
            total_customers: Number(customers?.total || 0),
            pending_payments: Number(pendingPayments?.total || 0),
            pending_package_orders: Number(pendingPackages?.total || 0),
            pending_complaints: Number(pendingComplaints?.total || 0),
            pending_emergency_requests: Number(pendingEmergency?.total || 0),
            pending_password_resets: Number(pendingPasswordResets?.total || 0),
            emergency_debt_total_taka: Number(emergencyDebtTotal?.total || 0),
            wallet_balance_total_taka: Number(walletTotal?.total || 0),
          },
        }, 200, cors);
      }

      if (adminCustomerDeleteAction && request.method === "DELETE") {
        const admin = await getSessionCustomer(env.DB, request);
        if (!admin) return fail("unauthorized", 401, cors);
        if (admin.role !== "admin") return fail("forbidden", 403, cors);
        const customerId = Number(adminCustomerDeleteAction[1]);
        if (!Number.isSafeInteger(customerId) || customerId < 1) return fail("invalid_customer_id", 400, cors);
        if (customerId === Number(admin.id)) return fail("cannot_delete_self", 403, cors);
        const customer = await env.DB.prepare("SELECT id, name, mobile, role FROM customers WHERE id = ? LIMIT 1").bind(customerId).first();
        if (!customer || customer.role !== "customer") return fail("customer_not_found", 404, cors);
        const statements = [
          env.DB.prepare("DELETE FROM emergency_activation_confirmations WHERE customer_id = ? OR confirmed_by = ? OR request_id IN (SELECT id FROM emergency_requests WHERE customer_id = ?)").bind(customerId, customerId, customerId),
          env.DB.prepare("DELETE FROM emergency_debt_transactions WHERE customer_id = ? OR payment_id IN (SELECT id FROM payment_requests WHERE customer_id = ?)").bind(customerId, customerId),
          env.DB.prepare("DELETE FROM emergency_debts WHERE customer_id = ?").bind(customerId),
          env.DB.prepare("DELETE FROM emergency_requests WHERE customer_id = ?").bind(customerId),
          env.DB.prepare("DELETE FROM customer_packages WHERE customer_id = ?").bind(customerId),
          env.DB.prepare("DELETE FROM wallet_transactions WHERE customer_id = ?").bind(customerId),
          env.DB.prepare("DELETE FROM payment_requests WHERE customer_id = ?").bind(customerId),
          env.DB.prepare("DELETE FROM complaints WHERE customer_id = ?").bind(customerId),
          env.DB.prepare("DELETE FROM password_reset_requests WHERE customer_id = ?").bind(customerId),
          env.DB.prepare("DELETE FROM admin_logs WHERE admin_id = ?").bind(customerId),
          env.DB.prepare("DELETE FROM sessions WHERE customer_id = ?").bind(customerId),
          env.DB.prepare("DELETE FROM hotspot_provisioning WHERE customer_id = ?").bind(customerId),
          env.DB.prepare("DELETE FROM wallets WHERE customer_id = ?").bind(customerId),
          env.DB.prepare("DELETE FROM customers WHERE id = ? AND role = 'customer'").bind(customerId),
          env.DB.prepare("INSERT INTO admin_logs (admin_id, action, details) VALUES (?, 'customer_deleted', ?)").bind(admin.id, JSON.stringify({ customer_id: customerId, name: customer.name, mobile: customer.mobile })),
        ];
        try {
          await env.DB.batch(statements);
        } catch (error) {
          console.error("admin_customer_delete_failed", { customer_id: customerId, error_name: error instanceof Error ? error.name : "UnknownError" });
          return fail("customer_delete_failed_check_dependencies", 409, cors);
        }
        return json({ ok: true, deleted_customer_id: customerId }, 200, cors);
      }

      const unlockLoginMatch = url.pathname.match(/^\/admin\/customers\/(\d+)\/unlock-login$/);
      if (unlockLoginMatch && request.method === "POST") {
        const admin = await getSessionCustomer(env.DB, request);
        if (!admin) return fail("unauthorized", 401, cors);
        if (admin.role !== "admin") return fail("forbidden", 403, cors);
        const id = Number(unlockLoginMatch[1]);
        const customer = await env.DB.prepare("SELECT id, mobile FROM customers WHERE id = ? AND role = 'customer' LIMIT 1").bind(id).first();
        if (!customer) return fail("customer_not_found", 404, cors);
        const key = await sha256("login-account|" + customer.mobile);
        await env.DB.batch([
          env.DB.prepare("DELETE FROM rate_limits WHERE rate_key = ?").bind(key),
          env.DB.prepare("INSERT INTO admin_logs (admin_id, action, details) VALUES (?, 'customer_login_unlocked', ?)").bind(admin.id, "customer_id=" + id)
        ]);
        return json({ ok: true, customer_id: id }, 200, cors);
      }

      if (adminHotspotReprovisionAction && request.method === "POST") {
        const admin = await getSessionCustomer(env.DB, request);
        if (!admin) return fail("unauthorized", 401, cors);
        if (admin.role !== "admin") return fail("forbidden", 403, cors);
        const customerId = Number(adminHotspotReprovisionAction[1]);
        if (!Number.isSafeInteger(customerId) || customerId < 1) return fail("invalid_customer_id", 400, cors);
        if (!(await rateLimit(env.DB, request, "hotspot-reprovision", String(customerId)))) {
          return fail("too_many_attempts", 429, cors);
        }
        const provisioning = await env.DB.prepare(
          `SELECT hp.customer_id, hp.router_id, hp.status, hp.password_ciphertext, hp.password_iv,
                  c.mikrotik_username
           FROM hotspot_provisioning hp
           JOIN customers c ON c.id = hp.customer_id
           WHERE hp.customer_id = ? AND c.role = 'customer' LIMIT 1`,
        ).bind(customerId).first();
        if (!provisioning) return fail("hotspot_provisioning_not_found", 404, cors);
        if (!["active", "failed"].includes(provisioning.status)) return fail("hotspot_provisioning_not_reusable", 409, cors);
        const jobKey = "provision:hotspot:v2:" + customerId;
        const existingJob = await env.DB.prepare(
          "SELECT id FROM router_jobs WHERE idempotency_key = ? AND router_id = ? AND status IN ('applied', 'failed', 'cancelled') LIMIT 1",
        ).bind(jobKey, Number(provisioning.router_id)).first();
        if (!existingJob) return fail("hotspot_reprovision_job_not_reusable", 409, cors);
        const username = typeof provisioning.mikrotik_username === "string" ? provisioning.mikrotik_username : "";
        if (!/^[A-Za-z0-9_.@-]{1,64}$/.test(username)) return fail("invalid_mikrotik_username", 409, cors);
        const router = await env.DB.prepare(
          "SELECT id FROM routers WHERE id = ? AND enabled = 1 LIMIT 1",
        ).bind(Number(provisioning.router_id)).first();
        if (!router) return fail("router_not_connected", 409, cors);
        let encrypted;
        try {
          encrypted = await encryptHotspotPassword(env, randomToken(24));
        } catch {
          return fail("hotspot_credentials_unavailable", 503, cors);
        }
        const updated = await env.DB.prepare(
          `UPDATE hotspot_provisioning
           SET password_ciphertext = ?, password_iv = ?, status = 'failed', updated_at = CURRENT_TIMESTAMP
           WHERE customer_id = ? AND status = 'active'`,
        ).bind(encrypted.ciphertext, encrypted.iv, customerId).run();
        if (Number(updated.meta?.changes || 0) !== 1) return fail("hotspot_reprovision_conflict", 409, cors);
        const payload = JSON.stringify({
          provisioning_id: customerId,
          username,
          service_type: "hotspot",
          profile: "Mahim-Hotspot-5M",
          create_user: true,
        });
        try {
          await env.DB.batch([
            env.DB.prepare(
              "UPDATE router_jobs SET status = 'queued', payload_json = ?, attempts = 0, lease_until = NULL, result_json = NULL, completed_at = NULL WHERE id = ? AND router_id = ? AND status IN ('applied', 'failed', 'cancelled')",
            ).bind(payload, Number(existingJob.id), Number(router.id)),
            env.DB.prepare(
              "UPDATE hotspot_provisioning SET status = 'queued', updated_at = CURRENT_TIMESTAMP WHERE customer_id = ? AND status = 'failed'",
            ).bind(customerId),
            env.DB.prepare(
              "INSERT INTO admin_logs (admin_id, action, details) VALUES (?, 'hotspot_credential_reprovision_queued', ?)",
            ).bind(admin.id, "customer_id=" + customerId + "; router_id=" + router.id),
          ]);
        } catch {
          await env.DB.prepare(
            "UPDATE hotspot_provisioning SET password_ciphertext = ?, password_iv = ?, status = 'active', updated_at = CURRENT_TIMESTAMP WHERE customer_id = ? AND status IN ('failed', 'queued')",
          ).bind(provisioning.password_ciphertext || '', provisioning.password_iv || '', customerId).run();
          return fail("hotspot_reprovision_queue_failed", 503, cors);
        }
        return json({ ok: true, customer_id: customerId, status: "queued_for_router" }, 202, cors);
      }

      if (url.pathname === "/admin/customers" && request.method === "GET") {
        const admin = await getSessionCustomer(env.DB, request);
        if (!admin) return fail("unauthorized", 401, cors);
        if (admin.role !== "admin") return fail("forbidden", 403, cors);
        const search = (url.searchParams.get("q") || "").trim().slice(0, 80);
        const rawLimit = Number(url.searchParams.get("limit") || 50);
        const limit = Number.isInteger(rawLimit) ? Math.min(100, Math.max(1, rawLimit)) : 50;
        const result = await env.DB.prepare(
          "SELECT c.id, c.name, c.mobile, c.email, c.is_verified, c.mikrotik_username, c.created_at, COALESCE(w.balance_taka, 0) AS balance_taka, hp.customer_id AS hotspot_provisioning_exists, CASE WHEN hp.password_ciphertext IS NOT NULL AND hp.password_ciphertext <> '' AND hp.password_iv IS NOT NULL AND hp.password_iv <> '' THEN 1 ELSE 0 END AS hotspot_credential_available FROM customers c LEFT JOIN wallets w ON w.customer_id = c.id LEFT JOIN hotspot_provisioning hp ON hp.customer_id = c.id WHERE c.role = 'customer' AND (? = '' OR c.name LIKE '%' || ? || '%' OR c.mobile LIKE '%' || ? || '%') ORDER BY c.id DESC LIMIT ?",
        ).bind(search, search, search, limit).all();
        return json({ ok: true, customers: result.results || [] }, 200, cors);
      }

      if (adminWalletCreditAction && request.method === "POST") {
        const admin = await getSessionCustomer(env.DB, request);
        if (!admin) return fail("unauthorized", 401, cors);
        if (admin.role !== "admin") return fail("forbidden", 403, cors);
        const customerId = Number(adminWalletCreditAction[1]);
        if (!Number.isSafeInteger(customerId) || customerId < 1) return fail("invalid_customer_id", 400, cors);
        const body = await readJson(request);
        const amount = Number(body.amount_taka);
        const note = typeof body.note === "string" ? body.note.trim() : "";
        if (!Number.isSafeInteger(amount) || amount < 1 || amount > 100000) return fail("invalid_amount", 400, cors);
        if (note.length < 3 || note.length > 200) return fail("invalid_note", 400, cors);
        const customer = await env.DB.prepare("SELECT id FROM customers WHERE id = ? AND role = 'customer' LIMIT 1").bind(customerId).first();
        if (!customer) return fail("customer_not_found", 404, cors);
        const idempotencyKey = request.headers.get("Idempotency-Key") || "";
        if (!/^[A-Za-z0-9_-]{16,80}$/.test(idempotencyKey)) return fail("invalid_idempotency_key", 400, cors);
        const reference = "admin-credit:" + admin.id + ":" + idempotencyKey;
        const results = await env.DB.batch([
          env.DB.prepare("INSERT INTO wallet_transactions (customer_id, type, amount_taka, status, reference) VALUES (?, 'admin_credit', ?, 'success', ?) ON CONFLICT(reference) WHERE reference IS NOT NULL DO NOTHING").bind(customerId, amount, reference),
          env.DB.prepare("UPDATE wallets SET balance_taka = balance_taka + ? WHERE customer_id = ? AND changes() = 1").bind(amount, customerId),
          env.DB.prepare("INSERT INTO admin_logs (admin_id, action, details) SELECT ?, 'wallet_admin_credit', 'customer_id=' || ? || ';amount_taka=' || ? || ';note=' || ? WHERE changes() = 1").bind(admin.id, customerId, amount, note),
        ]);
        if (Number(results?.[0]?.meta?.changes || 0) !== 1) {
          const prior = await env.DB.prepare("SELECT customer_id, amount_taka, status FROM wallet_transactions WHERE reference = ? LIMIT 1").bind(reference).first();
          if (!prior || Number(prior.customer_id) !== customerId || Number(prior.amount_taka) !== amount || prior.status !== "success") return fail("idempotency_key_conflict", 409, cors);
        } else if (Number(results?.[1]?.meta?.changes || 0) !== 1) {
          return fail("wallet_credit_failed", 409, cors);
        }
        const balance = await env.DB.prepare("SELECT balance_taka FROM wallets WHERE customer_id = ?").bind(customerId).first();
        return json({ ok: true, customer_id: customerId, credited_taka: amount, balance_taka: Number(balance?.balance_taka || 0) }, 200, cors);
      }

      if (adminRouterUsernameAction && request.method === "POST") {
        const admin = await getSessionCustomer(env.DB, request);
        if (!admin) return fail("unauthorized", 401, cors);
        if (admin.role !== "admin") return fail("forbidden", 403, cors);
        const customerId = Number(adminRouterUsernameAction[1]);
        if (!Number.isSafeInteger(customerId) || customerId < 1) return fail("invalid_customer_id", 400, cors);
        const body = await readJson(request);
        const suppliedUsername = typeof body.mikrotik_username === "string" ? body.mikrotik_username.trim() : "";
        if (!/^01[3-9]\d{8}$/.test(suppliedUsername)) return fail("invalid_mikrotik_username", 400, cors);
        const targetCustomer = await env.DB.prepare(
          "SELECT id, mobile FROM customers WHERE id = ? AND role = 'customer' LIMIT 1",
        ).bind(customerId).first();
        if (!targetCustomer) return fail("customer_not_found", 404, cors);
        if (suppliedUsername !== targetCustomer.mobile) return fail("mikrotik_username_must_match_mobile", 400, cors);
        const username = targetCustomer.mobile.replace(/^0/, "");
        const duplicate = await env.DB.prepare(
          "SELECT id FROM customers WHERE mikrotik_username = ? AND id <> ? LIMIT 1",
        ).bind(username, customerId).first();
        if (duplicate) return fail("mikrotik_username_already_in_use", 409, cors);
        const results = await env.DB.batch([
          env.DB.prepare("UPDATE customers SET mikrotik_username = ? WHERE id = ? AND role = 'customer'").bind(username, customerId),
          env.DB.prepare("INSERT INTO admin_logs (admin_id, action, details) SELECT ?, 'customer_mikrotik_username_set', 'customer_id=' || ? WHERE changes() = 1").bind(admin.id, customerId),
        ]);
        if (Number(results?.[0]?.meta?.changes || 0) !== 1) return fail("customer_not_found_or_username_already_in_use", 409, cors);
        return json({ ok: true, customer_id: customerId, mikrotik_username: username, queued_orders: 0, message: "username_saved_dispatch_requires_explicit_order_approval" }, 200, cors);
      }

      if (url.pathname === "/admin/payments" && request.method === "GET") {
        const admin = await getSessionCustomer(env.DB, request);
        if (!admin) return fail("unauthorized", 401, cors);
        if (admin.role !== "admin") return fail("forbidden", 403, cors);
        const status = url.searchParams.get("status") || "pending";
        if (!["pending", "approved", "rejected"].includes(status)) return fail("invalid_status", 400, cors);
        const rawLimit = Number(url.searchParams.get("limit") || 50);
        const limit = Number.isInteger(rawLimit) ? Math.min(100, Math.max(1, rawLimit)) : 50;
        const result = await env.DB.prepare(
          "SELECT p.id, p.customer_id, c.name AS customer_name, c.mobile AS customer_mobile, p.method, p.sender_mobile, p.transaction_id, p.amount_taka, p.status, p.created_at FROM payment_requests p JOIN customers c ON c.id = p.customer_id WHERE p.status = ? ORDER BY p.id DESC LIMIT ?",
        ).bind(status, limit).all();
        return json({ ok: true, payments: result.results || [] }, 200, cors);
      }

      if (adminPaymentAction && request.method === "POST") {
        const admin = await getSessionCustomer(env.DB, request);
        if (!admin) return fail("unauthorized", 401, cors);
        if (admin.role !== "admin") return fail("forbidden", 403, cors);
        const paymentId = Number(adminPaymentAction[1]);
        const action = adminPaymentAction[2];
        if (!Number.isSafeInteger(paymentId) || paymentId < 1) return fail("invalid_payment_id", 400, cors);
        if (!(await rateLimit(env.DB, request, "admin-payment-action", String(admin.id)))) {
          return fail("too_many_attempts", 429, cors);
        }

        if (action === "approve") {
          const results = await env.DB.batch([
            env.DB.prepare(
              "UPDATE payment_requests SET status = 'approved' WHERE id = ? AND status = 'pending'",
            ).bind(paymentId),
            env.DB.prepare(
              "INSERT OR IGNORE INTO wallets (customer_id, balance_taka) SELECT customer_id, 0 FROM payment_requests WHERE id = ? AND status = 'approved'",
            ).bind(paymentId),
            env.DB.prepare(
              "INSERT INTO emergency_debt_transactions (payment_id, customer_id, amount_taka) SELECT p.id, p.customer_id, MIN(d.amount_due_taka, p.amount_taka) FROM payment_requests p JOIN emergency_debts d ON d.customer_id = p.customer_id WHERE p.id = ? AND p.status = 'approved' AND d.amount_due_taka > 0 AND NOT EXISTS (SELECT 1 FROM emergency_debt_transactions WHERE payment_id = p.id)",
            ).bind(paymentId),
            env.DB.prepare(
              "UPDATE emergency_debts SET amount_due_taka = amount_due_taka - (SELECT amount_taka FROM emergency_debt_transactions WHERE payment_id = ?) , updated_at = CURRENT_TIMESTAMP WHERE customer_id = (SELECT customer_id FROM payment_requests WHERE id = ?) AND changes() = 1",
            ).bind(paymentId, paymentId),
            env.DB.prepare(
              "INSERT OR IGNORE INTO wallet_transactions (customer_id, type, amount_taka, status, reference) SELECT p.customer_id, 'recharge', p.amount_taka - COALESCE((SELECT amount_taka FROM emergency_debt_transactions WHERE payment_id = p.id), 0), 'success', 'payment:' || p.id FROM payment_requests p WHERE p.id = ? AND p.status = 'approved' AND p.amount_taka > COALESCE((SELECT amount_taka FROM emergency_debt_transactions WHERE payment_id = p.id), 0)",
            ).bind(paymentId),
            env.DB.prepare(
              "UPDATE wallets SET balance_taka = balance_taka + (SELECT p.amount_taka - COALESCE((SELECT amount_taka FROM emergency_debt_transactions WHERE payment_id = p.id), 0) FROM payment_requests p WHERE p.id = ?) WHERE customer_id = (SELECT customer_id FROM payment_requests WHERE id = ?) AND changes() = 1",
            ).bind(paymentId, paymentId),
            env.DB.prepare(
              "INSERT INTO admin_logs (admin_id, action, details) SELECT ?, 'payment_approved', 'payment_id=' || ? WHERE changes() = 1",
            ).bind(admin.id, paymentId),
          ]);
          const changed = Number(results?.[0]?.meta?.changes || 0);
          if (changed !== 1) return fail("payment_not_pending_or_not_found", 409, cors);
          const settlement = await env.DB.prepare(
            "SELECT p.amount_taka, COALESCE(t.amount_taka, 0) AS debt_paid_taka, p.amount_taka - COALESCE(t.amount_taka, 0) AS wallet_credited_taka FROM payment_requests p LEFT JOIN emergency_debt_transactions t ON t.payment_id = p.id WHERE p.id = ?",
          ).bind(paymentId).first();
          return json({ ok: true, payment_id: paymentId, status: "approved", debt_paid_taka: Number(settlement?.debt_paid_taka || 0), wallet_credited_taka: Number(settlement?.wallet_credited_taka || 0) }, 200, cors);
        }

        const results = await env.DB.batch([
          env.DB.prepare(
            "UPDATE payment_requests SET status = 'rejected' WHERE id = ? AND status = 'pending'",
          ).bind(paymentId),
          env.DB.prepare(
            "INSERT INTO admin_logs (admin_id, action, details) SELECT ?, 'payment_rejected', 'payment_id=' || ? WHERE changes() = 1",
          ).bind(admin.id, paymentId),
        ]);
        const changed = Number(results?.[0]?.meta?.changes || 0);
        if (changed !== 1) return fail("payment_not_pending_or_not_found", 409, cors);
        return json({ ok: true, payment_id: paymentId, status: "rejected" }, 200, cors);
      }
    } catch (error) {
      if (error?.message === "payload_too_large") return fail("payload_too_large", 413, cors);
      if (error instanceof SyntaxError) return fail("invalid_json", 400, cors);
      if (error instanceof Error && error.message.startsWith("admin_bootstrap_")) {
        return fail(error.message, 500, cors);
      }
      // Log only server-side diagnostic metadata; never log request bodies, cookies, or secrets.
      console.error("worker_request_failed", {
        path: url.pathname,
        method: request.method,
        error_name: error instanceof Error ? error.name : "UnknownError",
        error_message: error instanceof Error ? String(error.message).slice(0, 240) : "Unknown failure",
      });
      return fail("internal_error", 500, cors);
    }

    return fail("not_found", 404, cors);
  },
  async scheduled(controller, env, ctx) {
    if (!env.DB) return;
    const expired = await env.DB.prepare(
      `SELECT cp.id, cp.router_id, cp.service_type, c.mikrotik_username
       FROM customer_packages cp
       JOIN customers c ON c.id = cp.customer_id
       WHERE cp.status = 'active' AND cp.router_id IS NOT NULL
         AND cp.expires_at IS NOT NULL
         AND cp.expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       ORDER BY cp.expires_at ASC LIMIT 100`,
    ).all();
    for (const item of expired.results || []) {
      if (typeof item.mikrotik_username !== "string" ||
          !/^[A-Za-z0-9_.@-]{1,64}$/.test(item.mikrotik_username)) continue;
      const payload = JSON.stringify({
        customer_package_id: Number(item.id),
        username: item.mikrotik_username,
        service_type: item.service_type,
      });
      const queued = await env.DB.prepare(
        "INSERT OR IGNORE INTO router_jobs (router_id, job_type, payload_json, idempotency_key) VALUES (?, 'disable_access', ?, ?)",
      ).bind(item.router_id, payload, "expire:package:" + item.id).run();
      if (Number(queued.meta?.changes || 0) === 1) {
        await env.DB.prepare(
          "UPDATE customer_packages SET status = 'expiring' WHERE id = ? AND status = 'active'",
        ).bind(item.id).run();
      }
    }
    const emergencyExpired = await env.DB.prepare(
      `SELECT e.id, e.router_id, c.mikrotik_username
       FROM emergency_requests e
       JOIN customers c ON c.id = e.customer_id
       WHERE e.status = 'approved' AND e.access_status = 'active'
         AND e.router_id IS NOT NULL AND e.expires_at IS NOT NULL
         AND e.expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       ORDER BY e.expires_at ASC LIMIT 100`,
    ).all();
    for (const item of emergencyExpired.results || []) {
      if (typeof item.mikrotik_username !== "string" ||
          !/^[A-Za-z0-9_.@-]{1,64}$/.test(item.mikrotik_username)) continue;
      const payload = JSON.stringify({
        emergency_request_id: Number(item.id),
        username: item.mikrotik_username,
        service_type: "hotspot",
      });
      const queued = await env.DB.prepare(
        "INSERT OR IGNORE INTO router_jobs (router_id, job_type, payload_json, idempotency_key) VALUES (?, 'emergency_expire', ?, ?)",
      ).bind(item.router_id, payload, "expire:emergency:" + item.id).run();
      if (Number(queued.meta?.changes || 0) === 1) {
        await env.DB.prepare(
          "UPDATE emergency_requests SET access_status = 'expiring' WHERE id = ? AND access_status = 'active'",
        ).bind(item.id).run();
      }
    }
  },
};
