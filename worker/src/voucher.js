import { encryptHotspotPassword, decryptHotspotPassword, queuePendingPackageActivations } from "./router-agent.js";

function json(data, status = 200, cors = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...cors },
  });
}
function fail(error, status, cors) { return json({ ok: false, error }, status, cors); }
function token(bytes = 18) {
  const raw = crypto.getRandomValues(new Uint8Array(bytes));
  let s = "";
  for (const b of raw) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "").toUpperCase();
}
async function hash(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}
function cookie(request, name) {
  for (const part of (request.headers.get("Cookie") || "").split(";")) {
    const i = part.indexOf("=");
    if (i >= 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}
async function customerFor(db, request) {
  const raw = cookie(request, "__Host-ultranet_session");
  if (!raw || raw.length > 128) return null;
  const id = await hash(raw);
  return db.prepare(
    "SELECT c.id, c.name, c.mobile, c.role, c.mikrotik_username FROM sessions s JOIN customers c ON c.id=s.customer_id WHERE s.id=? AND s.expires_at>? LIMIT 1"
  ).bind(id, new Date().toISOString()).first();
}
async function issueOrRecoverVoucher(db, env, customerId, reference, voucherCode = null) {
  const row = await db.prepare("SELECT voucher_ciphertext, voucher_iv FROM package_vouchers WHERE customer_id=? AND purchase_reference=? LIMIT 1").bind(customerId, reference).first();
  if (row) {
    const code = await decryptHotspotPassword(env, row.voucher_ciphertext, row.voucher_iv);
    return code;
  }
  return voucherCode;
}
async function makePurchase(request, env, cors) {
  const customer = await customerFor(env.DB, request);
  if (!customer) return fail("unauthorized", 401, cors);
  let body;
  try { body = await request.json(); } catch { return fail("invalid_request", 400, cors); }
  const packageId = Number(body.package_id);
  const key = request.headers.get("Idempotency-Key") || body.idempotency_key || "";
  if (!Number.isSafeInteger(packageId) || packageId < 1) return fail("invalid_package_id", 400, cors);
  if (typeof key !== "string" || !/^[A-Za-z0-9_-]{16,80}$/.test(key)) return fail("valid_idempotency_key_required", 400, cors);
  const pkg = await env.DB.prepare("SELECT id,price_taka,duration,duration_minutes,speed_mbps,service_type FROM packages WHERE id=? AND is_active=1 LIMIT 1").bind(packageId).first();
  if (!pkg) return fail("package_not_available", 404, cors);
  const reference = "pkg:" + customer.id + ":" + key;
  const existing = await env.DB.prepare("SELECT id FROM wallet_transactions WHERE customer_id=? AND reference=? LIMIT 1").bind(customer.id, reference).first();
  if (existing) {
    const voucher = await env.DB.prepare("SELECT order_id,voucher_ciphertext,voucher_iv,consumed_at,expires_at FROM package_vouchers WHERE customer_id=? AND purchase_reference=? LIMIT 1").bind(customer.id, reference).first();
    if (!voucher) return fail("voucher_recovery_pending_contact_support", 409, cors);
    const code = await decryptHotspotPassword(env, voucher.voucher_ciphertext, voucher.voucher_iv);
    return json({ ok: true, replayed: true, order_id: Number(voucher.order_id), voucher_code: code, voucher_used: Boolean(voucher.consumed_at), voucher_expires_at: voucher.expires_at }, 200, cors);
  }
  const conflict = await env.DB.prepare(
    "SELECT 1 AS conflict FROM customer_packages WHERE customer_id=? AND service_type=? AND status IN ('pending','active','expiring') UNION ALL SELECT 1 FROM emergency_requests WHERE customer_id=? AND status IN ('pending','approved') AND access_status IN ('pending','active','expiring') AND ?='hotspot' LIMIT 1"
  ).bind(customer.id, pkg.service_type, customer.id, pkg.service_type).first();
  if (conflict) return fail("active_or_pending_access_exists", 409, cors);

  const code = "MU-" + token(15);
  const voucherHash = await hash(code);
  let encrypted;
  try { encrypted = await encryptHotspotPassword(env, code); }
  catch { return fail("voucher_service_unavailable", 503, cors); }
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  let results;
  try {
    results = await env.DB.batch([
      env.DB.prepare("INSERT INTO wallet_transactions (customer_id,type,amount_taka,status,reference) SELECT ?,'package_purchase',?,'success',? WHERE EXISTS (SELECT 1 FROM wallets WHERE customer_id=? AND balance_taka>=?) AND NOT EXISTS (SELECT 1 FROM wallet_transactions WHERE reference=?) AND NOT EXISTS (SELECT 1 FROM customer_packages WHERE customer_id=? AND service_type=? AND status IN ('pending','active','expiring'))").bind(customer.id,pkg.price_taka,reference,customer.id,pkg.price_taka,reference,customer.id,pkg.service_type),
      env.DB.prepare("UPDATE wallets SET balance_taka=balance_taka-? WHERE customer_id=? AND changes()=1").bind(pkg.price_taka,customer.id),
      env.DB.prepare("INSERT INTO customer_packages (customer_id,package_id,service_type,price_taka,speed_mbps,status) SELECT ?,?,?,?,?, 'pending' WHERE changes()=1").bind(customer.id,pkg.id,pkg.service_type,pkg.price_taka,pkg.speed_mbps),
      env.DB.prepare("INSERT INTO package_vouchers (order_id,customer_id,purchase_reference,voucher_hash,voucher_ciphertext,voucher_iv,expires_at) SELECT last_insert_rowid(),?,?,?,?,?,? WHERE changes()=1").bind(customer.id,reference,voucherHash,encrypted.ciphertext,encrypted.iv,expiresAt),
    ]);
  } catch {
    return fail("package_purchase_failed", 409, cors);
  }
  if (Number(results?.[0]?.meta?.changes || 0) !== 1) return fail("insufficient_wallet_balance_or_active_order", 409, cors);
  const orderId = Number(results?.[2]?.meta?.last_row_id || 0);
  if (!orderId || Number(results?.[3]?.meta?.changes || 0) !== 1) return fail("voucher_issue_failed_contact_support", 500, cors);
  const wallet = await env.DB.prepare("SELECT balance_taka FROM wallets WHERE customer_id=?").bind(customer.id).first();
  return json({ ok: true, order_id: orderId, package: { id: pkg.id, duration: pkg.duration, service_type: pkg.service_type }, balance_taka: Number(wallet?.balance_taka || 0), voucher_code: code, voucher_expires_at: expiresAt, activation_status: "awaiting_voucher_confirmation" }, 201, cors);
}
async function confirmVoucher(request, env, cors) {
  const customer = await customerFor(env.DB, request);
  if (!customer) return fail("unauthorized", 401, cors);
  let body;
  try { body = await request.json(); } catch { return fail("invalid_voucher", 400, cors); }
  const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
  if (!/^MU-[A-Z0-9_-]{20,40}$/.test(code)) return fail("invalid_voucher", 400, cors);
  const now = new Date().toISOString();
  const voucherHash = await hash(code);
  const voucher = await env.DB.prepare("SELECT id,order_id FROM package_vouchers WHERE customer_id=? AND voucher_hash=? AND consumed_at IS NULL AND expires_at>? LIMIT 1").bind(customer.id,voucherHash,now).first();
  if (!voucher) return fail("voucher_invalid_used_or_expired", 409, cors);
  const consumed = await env.DB.prepare("UPDATE package_vouchers SET consumed_at=? WHERE id=? AND customer_id=? AND consumed_at IS NULL AND expires_at>?").bind(now,voucher.id,customer.id,now).run();
  if (Number(consumed.meta?.changes || 0) !== 1) return fail("voucher_invalid_used_or_expired", 409, cors);
  const confirmed = await env.DB.prepare("UPDATE customer_packages SET voucher_confirmed_at=? WHERE id=? AND customer_id=? AND status='pending' AND voucher_confirmed_at IS NULL").bind(now,voucher.order_id,customer.id).run();
  if (Number(confirmed.meta?.changes || 0) !== 1) return fail("package_order_not_confirmable", 409, cors);
  const router = await env.DB.prepare("SELECT id FROM routers WHERE enabled=1 ORDER BY id ASC LIMIT 1").first();
  let queued = 0;
  if (router) queued = await queuePendingPackageActivations(env.DB, Number(router.id));
  return json({ ok: true, order_id: Number(voucher.order_id), voucher_used: true, activation_status: queued ? "queued_for_router" : "waiting_for_router", message: "voucher_confirmed_router_activation_pending" }, 200, cors);
}
async function listAdminVouchers(request, env, cors) {
  const admin = await customerFor(env.DB, request);
  if (!admin) return fail("unauthorized", 401, cors);
  if (admin.role !== "admin") return fail("forbidden", 403, cors);
  const result = await env.DB.prepare(
    "SELECT v.id,v.order_id,v.customer_id,c.name AS customer_name,c.mobile AS customer_mobile,cp.package_id,cp.price_taka,cp.service_type,cp.status AS package_status,v.consumed_at,v.expires_at,v.created_at FROM package_vouchers v JOIN customers c ON c.id=v.customer_id JOIN customer_packages cp ON cp.id=v.order_id ORDER BY v.id DESC LIMIT 100"
  ).all();
  return json({ ok: true, vouchers: result.results || [] }, 200, cors);
}
export async function handleVoucherRoutes(request, env, url, cors) {
  if (!env.DB) return null;
  if (url.pathname === "/packages/purchase" && request.method === "POST") return makePurchase(request, env, cors);
  if (url.pathname === "/packages/voucher/confirm" && request.method === "POST") return confirmVoucher(request, env, cors);
  if (url.pathname === "/packages/voucher/current" && request.method === "GET") {
    const customer = await customerFor(env.DB, request);
    if (!customer) return fail("unauthorized", 401, cors);
    const row = await env.DB.prepare("SELECT order_id,voucher_ciphertext,voucher_iv,consumed_at,expires_at FROM package_vouchers WHERE customer_id=? ORDER BY id DESC LIMIT 1").bind(customer.id).first();
    if (!row) return json({ ok: true, voucher: null }, 200, cors);
    const code = row.consumed_at ? null : await decryptHotspotPassword(env, row.voucher_ciphertext, row.voucher_iv);
    return json({ ok: true, voucher: { order_id: Number(row.order_id), code, consumed: Boolean(row.consumed_at), expires_at: row.expires_at } }, 200, cors);
  }
  if (url.pathname === "/admin/vouchers" && request.method === "GET") return listAdminVouchers(request, env, cors);
  return null;
}
