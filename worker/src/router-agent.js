const TOKEN_PREFIX = "Bearer ";

function response(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...(status === 401 ? { "www-authenticate": 'Bearer realm="Mahim UltraNet Router API"' } : {}),
    },
  });
}

function token() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function digest(value) {
  const data = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(data), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

async function readBody(request) {
  const text = await request.text();
  if (text.length > 4096) throw new Error("payload_too_large");
  return JSON.parse(text);
}

function encode64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function decode64(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function credentialKey(env) {
  const configured = env.HOTSPOT_CREDENTIAL_ENCRYPTION_KEY;
  if (typeof configured !== "string") throw new Error("credential_encryption_key_missing");

  let raw;
  if (/^[A-Za-z0-9_-]{43}$/.test(configured)) {
    // Keep compatibility with the existing 32-byte Base64URL key format.
    raw = decode64(configured);
  } else if (/^[\x21-\x7E]{32}$/.test(configured)) {
    // Also accept a 32-character printable ASCII secret as its exact 32 key bytes.
    // Do not trim or normalize it: every character is part of the encryption key.
    raw = new TextEncoder().encode(configured);
  } else {
    throw new Error("credential_encryption_key_invalid");
  }

  if (raw.length !== 32) throw new Error("credential_encryption_key_invalid");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptHotspotPassword(env, password) {
  const key = await credentialKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(password));
  return { ciphertext: encode64(new Uint8Array(encrypted)), iv: encode64(iv) };
}

export async function decryptHotspotPassword(env, ciphertext, iv) {
  const key = await credentialKey(env);
  const clear = await crypto.subtle.decrypt({ name: "AES-GCM", iv: decode64(iv) }, key, decode64(ciphertext));
  return new TextDecoder().decode(clear);
}

async function retryFailedJobOnce(db, idempotencyKey) {
  // A terminal failed job otherwise blocks its idempotency key forever.
  // Permit two bounded recoveries so a corrected protocol contract can recover an older terminal job.
  const result = await db.prepare(
    `UPDATE router_jobs
     SET status = 'queued',
         attempts = 0,
         lease_until = NULL,
         completed_at = NULL,
         result_json = json_set(
           CASE WHEN json_valid(result_json) THEN result_json ELSE '{}' END,
           '$.automatic_recovery_count', COALESCE(json_extract(result_json, '$.automatic_recovery_count'), 0) + 1
         )
     WHERE idempotency_key = ?
       AND status = 'failed'
       AND COALESCE(json_extract(result_json, '$.automatic_recovery_count'), 0) < 2`,
  ).bind(idempotencyKey).run();
  return Number(result.meta?.changes || 0) === 1;
}

export async function queuePendingHotspotProvisioning(db, routerId, customerId = null, env = null) {
  const rows = await db.prepare(
    `SELECT hp.customer_id, c.mobile, hp.password_ciphertext, hp.password_iv
     FROM hotspot_provisioning hp
     JOIN customers c ON c.id = hp.customer_id
     WHERE hp.status IN ('pending', 'queued', 'failed') AND (? IS NULL OR hp.customer_id = ?)
     ORDER BY hp.customer_id ASC LIMIT 100`,
  ).bind(customerId, customerId).all();
  let queued = 0;
  for (const row of rows.results || []) {
    const mobile = typeof row.mobile === "string" ? row.mobile.trim() : "";
    if (!/^01[3-9]\d{8}$/.test(mobile)) continue;
    const username = mobile.replace(/^0/, "");
    await db.prepare(
      "UPDATE customers SET mikrotik_username = ? WHERE id = ? AND mobile = ?"
    ).bind(username, row.customer_id, mobile).run();

    // Keep the independently generated Hotspot password encrypted at rest.
    // It is exposed only to the authenticated router poll and one-time login-ticket redemption.
    if (!env) throw new Error("hotspot_provisioning_environment_missing");
    const needsCredential = !row.password_ciphertext || !row.password_iv;
    const hotspotPassword = needsCredential
      ? encode64(crypto.getRandomValues(new Uint8Array(24)))
      : null;
    const encrypted = hotspotPassword ? await encryptHotspotPassword(env, hotspotPassword) : null;
    const passwordCiphertext = encrypted?.ciphertext ?? row.password_ciphertext;
    const passwordIv = encrypted?.iv ?? row.password_iv;
    if (!passwordCiphertext || !passwordIv) throw new Error("hotspot_provisioning_credentials_missing");
    // RouterOS must receive the clear password inside its authenticated, short-lived job
    // so it can create the Hotspot user. Keep only the encrypted copy in D1.
    const routerPassword = hotspotPassword ?? await decryptHotspotPassword(env, passwordCiphertext, passwordIv);
    await db.prepare(
      `UPDATE hotspot_provisioning
       SET mikrotik_username = ?,
           password_ciphertext = CASE WHEN password_ciphertext IS NULL OR password_ciphertext = '' THEN ? ELSE password_ciphertext END,
           password_iv = CASE WHEN password_iv IS NULL OR password_iv = '' THEN ? ELSE password_iv END,
           updated_at = CURRENT_TIMESTAMP
       WHERE customer_id = ? AND status IN ('pending', 'queued', 'failed')`,
    ).bind(username, passwordCiphertext, passwordIv, row.customer_id).run();

    const payload = JSON.stringify({
      provisioning_id: Number(row.customer_id),
      username,
      password: routerPassword,
      service_type: "hotspot",
      profile: "Mahim-Hotspot-5M",
      create_user: true,
    });
    const idempotencyKey = "provision:hotspot:v2:" + row.customer_id;
    const result = await db.prepare(
      "INSERT OR IGNORE INTO router_jobs (router_id, job_type, payload_json, idempotency_key) VALUES (?, 'activate_hotspot', ?, ?)",
    ).bind(routerId, payload, idempotencyKey).run();

    let job;
    if (Number(result.meta?.changes || 0) === 1) {
      job = { router_id: routerId, status: "queued" };
    } else {
      job = await db.prepare(
        "SELECT router_id, status FROM router_jobs WHERE idempotency_key = ? LIMIT 1",
      ).bind(idempotencyKey).first();
      if (job?.status === "failed" && await retryFailedJobOnce(db, idempotencyKey)) {
        job = { ...job, status: "queued" };
      }
    }
    if (!job || Number(job.router_id) !== Number(routerId)) continue;

    if (["queued", "leased"].includes(job.status)) {
      const updated = await db.prepare(
        "UPDATE hotspot_provisioning SET status = 'queued', router_id = ?, updated_at = CURRENT_TIMESTAMP WHERE customer_id = ? AND status IN ('pending', 'queued', 'failed')",
      ).bind(routerId, row.customer_id).run();
      if (Number(updated.meta?.changes || 0) === 1) queued++;
    } else if (job.status === "applied") {
      await db.prepare(
        "UPDATE hotspot_provisioning SET status = 'active', router_id = ?, updated_at = CURRENT_TIMESTAMP WHERE customer_id = ? AND status IN ('pending', 'queued', 'failed')",
      ).bind(routerId, row.customer_id).run();
    } else if (["failed", "cancelled"].includes(job.status)) {
      await db.prepare(
        "UPDATE hotspot_provisioning SET status = 'failed', router_id = ?, updated_at = CURRENT_TIMESTAMP WHERE customer_id = ? AND status IN ('pending', 'queued', 'failed')",
      ).bind(routerId, row.customer_id).run();
    }
  }
  return queued;
}

export async function queuePendingPackageActivations(db, routerId) {
  const rows = await db.prepare(
    `SELECT cp.id, cp.service_type, cp.speed_mbps, p.duration_minutes,
            c.id AS customer_id, c.mobile, c.mikrotik_username
     FROM customer_packages cp
     JOIN customers c ON c.id = cp.customer_id
     JOIN packages p ON p.id = cp.package_id
     WHERE cp.status = 'pending' AND (cp.router_id IS NULL OR cp.router_id = ?)
       AND (cp.service_type <> 'hotspot' OR NOT EXISTS (
         SELECT 1 FROM hotspot_provisioning hp
         WHERE hp.customer_id = cp.customer_id AND hp.status IN ('pending', 'queued', 'failed')
       ))
     ORDER BY cp.id ASC LIMIT 100`,
  ).bind(routerId).all();
  let queued = 0;
  for (const row of rows.results || []) {
    let username = typeof row.mikrotik_username === "string" ? row.mikrotik_username.trim() : "";
    if (row.service_type === "hotspot") {
      const mobile = typeof row.mobile === "string" ? row.mobile.trim() : "";
      if (!/^01[3-9]\d{8}$/.test(mobile)) continue;
      username = mobile.replace(/^0/, "");
      await db.prepare(
        "UPDATE customers SET mikrotik_username = ? WHERE id = ? AND mobile = ? AND role = 'customer'",
      ).bind(username, row.customer_id, mobile).run();
    }
    if (!/^[A-Za-z0-9_.@-]{1,64}$/.test(username) ||
        !["hotspot", "pppoe"].includes(row.service_type) ||
        !Number.isSafeInteger(Number(row.duration_minutes)) || Number(row.duration_minutes) < 1 ||
        !Number.isSafeInteger(Number(row.speed_mbps)) || Number(row.speed_mbps) < 1) continue;
    const jobType = row.service_type === "pppoe" ? "activate_pppoe" : "activate_hotspot";
    const profile = row.service_type === "pppoe" ? "Mahim-PPPoE-10M" : "Mahim-Hotspot-5M";
    const payload = JSON.stringify({
      customer_package_id: Number(row.id),
      username,
      // RouterOS Agent requires an explicit service discriminator; keep it in every job.
      service_type: row.service_type,
      profile,
      speed_mbps: Number(row.speed_mbps),
      duration_minutes: Number(row.duration_minutes),
    });
    const idempotencyKey = "activate:package:" + row.id;
    const inserted = await db.prepare(
      "INSERT OR IGNORE INTO router_jobs (router_id, job_type, payload_json, idempotency_key) VALUES (?, ?, ?, ?)",
    ).bind(routerId, jobType, payload, idempotencyKey).run();
    let job;
    if (Number(inserted.meta?.changes || 0) === 1) {
      job = { router_id: routerId, status: "queued" };
    } else {
      job = await db.prepare(
        "SELECT router_id, status FROM router_jobs WHERE idempotency_key = ? LIMIT 1",
      ).bind(idempotencyKey).first();
      if (job?.status === "failed" && await retryFailedJobOnce(db, idempotencyKey)) {
        job = { ...job, status: "queued" };
      }
    }
    if (!job || Number(job.router_id) !== Number(routerId) ||
        !["queued", "leased", "applied"].includes(job.status)) continue;
    const assigned = await db.prepare(
      "UPDATE customer_packages SET router_id = ? WHERE id = ? AND status = 'pending' AND router_id IS NULL",
    ).bind(routerId, row.id).run();
    if (Number(assigned.meta?.changes || 0) === 1) queued++;
  }
  return queued;
}

async function enrollmentRateLimit(db, request) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const key = await digest("router-enroll|" + ip);
  const now = Math.floor(Date.now() / 1000);
  await db.prepare(
    `INSERT INTO rate_limits (rate_key, window_started_at, attempts) VALUES (?, ?, 1)
     ON CONFLICT(rate_key) DO UPDATE SET
       attempts = CASE WHEN window_started_at <= ? THEN 1 ELSE attempts + 1 END,
       window_started_at = CASE WHEN window_started_at <= ? THEN ? ELSE window_started_at END`,
  ).bind(key, now, now - 900, now - 900, now).run();
  const row = await db.prepare("SELECT attempts FROM rate_limits WHERE rate_key = ?").bind(key).first();
  return Number(row?.attempts || 0) <= 5;
}

async function authenticate(request, db) {
  const authorization = request.headers.get("Authorization") || "";
  if (!authorization.startsWith(TOKEN_PREFIX)) return null;
  const raw = authorization.slice(TOKEN_PREFIX.length);
  if (!/^[A-Za-z0-9_-]{40,64}$/.test(raw)) return null;
  const row = await db.prepare(
    "SELECT id, router_key FROM routers WHERE token_hash = ? AND enabled = 1 LIMIT 1",
  ).bind(await digest(raw)).first();
  return row || null;
}

export async function handleRouterAgent(request, env, url) {
  if (!url.pathname.startsWith("/router/")) return null;
  if (!env.DB) return response({ ok: false, error: "service_unavailable" }, 503);

  try {
    if (url.pathname === "/router/enroll" && request.method === "POST") {
      if (!(await enrollmentRateLimit(env.DB, request))) return response({ ok: false, error: "too_many_attempts" }, 429);
      if (typeof env.ROUTER_ENROLLMENT_SECRET !== "string" || env.ROUTER_ENROLLMENT_SECRET.length < 32) {
        return response({ ok: false, error: "router_enrollment_unavailable" }, 503);
      }
      const supplied = request.headers.get("X-Router-Enroll-Secret") || "";
      const expectedHash = await digest(env.ROUTER_ENROLLMENT_SECRET);
      const suppliedHash = await digest(supplied);
      if (!safeEqual(expectedHash, suppliedHash)) return response({ ok: false, error: "unauthorized" }, 403);
      const body = await readBody(request);
      const routerKey = typeof body.router_key === "string" ? body.router_key.trim() : "";
      const routerName = typeof body.router_name === "string" ? body.router_name.trim() : "";
      const version = typeof body.routeros_version === "string" ? body.routeros_version.trim().slice(0, 40) : null;
      if (!/^[A-Za-z0-9_-]{3,64}$/.test(routerKey) || routerName.length < 2 || routerName.length > 80) {
        return response({ ok: false, error: "invalid_router_details" }, 400);
      }
      const plainToken = token();
      await env.DB.prepare(
        `INSERT INTO routers (name, router_key, router_name, routeros_version, token_hash, enabled)
         VALUES (?, ?, ?, ?, ?, 1)
         ON CONFLICT(router_key) DO UPDATE SET
           name = excluded.name,
           router_name = excluded.router_name,
           routeros_version = excluded.routeros_version,
           token_hash = excluded.token_hash,
           enabled = 1`,
      ).bind(routerName, routerKey, routerName, version, await digest(plainToken)).run();
      // Enrollment is deliberately side-effect free: do not assign pending customer,
      // emergency, or Hotspot provisioning work to a newly enrolled router.
      // A separate, explicit operator-controlled workflow must authorize job dispatch.
      return response({ ok: true, router_key: routerKey, router_token: plainToken, queued_orders: 0, message: "store_token_securely_once_no_jobs_dispatched" }, 201);
    }

    if (url.pathname === "/router/hotspot-credential-sync" && request.method === "POST") {
      const router = await authenticate(request, env.DB);
      if (!router) return response({ ok: false, error: "unauthorized" }, 401);
      const body = await readBody(request);
      const packageId = Number(body.customer_package_id);
      const username = typeof body.username === "string" ? body.username.trim() : "";
      const password = typeof body.password === "string" ? body.password : "";
      if (!Number.isSafeInteger(packageId) || packageId < 1 ||
          !/^[A-Za-z0-9_.@-]{1,64}$/.test(username) ||
          password.length < 1 || password.length > 128) {
        return response({ ok: false, error: "invalid_credential_sync_payload" }, 400);
      }
      const target = await env.DB.prepare(
        `SELECT cp.customer_id, cp.router_id, c.mobile
         FROM customer_packages cp
         JOIN customers c ON c.id = cp.customer_id
         WHERE cp.id = ? AND cp.service_type = 'hotspot'
           AND cp.status = 'pending' AND cp.router_id = ?
         LIMIT 1`,
      ).bind(packageId, router.id).first();
      if (!target || !/^01[3-9]\d{8}$/.test(target.mobile || "") ||
          target.mobile.replace(/^0/, "") !== username) {
        return response({ ok: false, error: "package_customer_mismatch" }, 403);
      }
      const encrypted = await encryptHotspotPassword(env, password);
      await env.DB.prepare(
        `INSERT INTO hotspot_provisioning
           (customer_id, mikrotik_username, password_ciphertext, password_iv, status, router_id)
         VALUES (?, ?, ?, ?, 'active', ?)
         ON CONFLICT(customer_id) DO UPDATE SET
           mikrotik_username = excluded.mikrotik_username,
           password_ciphertext = excluded.password_ciphertext,
           password_iv = excluded.password_iv,
           status = 'active',
           router_id = excluded.router_id,
           updated_at = CURRENT_TIMESTAMP`,
      ).bind(target.customer_id, username, encrypted.ciphertext, encrypted.iv, router.id).run();
      return response({ ok: true, synced: true, customer_id: Number(target.customer_id) });
    }

    if (url.pathname === "/router/status" && request.method === "GET") {
      const router = await authenticate(request, env.DB);
      if (!router) return response({ ok: false, error: "unauthorized" }, 401);
      return response({ ok: true, router_key: router.router_key });
    }

    if (url.pathname === "/router/poll" && request.method === "GET") {
      const router = await authenticate(request, env.DB);
      if (!router) return response({ ok: false, error: "unauthorized" }, 401);
      const now = new Date().toISOString();
      await env.DB.prepare("UPDATE routers SET last_seen_at = ? WHERE id = ?").bind(now, router.id).run();
      // Automatically reconcile signup provisioning and wallet-paid package orders.
      // Router polling is the recurring trigger; no separate admin dispatch is needed.
      await queuePendingHotspotProvisioning(env.DB, router.id, null, env);
      await queuePendingPackageActivations(env.DB, router.id);
      await env.DB.prepare(
        "UPDATE router_jobs SET status = 'failed', completed_at = CURRENT_TIMESTAMP WHERE router_id = ? AND status = 'leased' AND attempts >= 8 AND lease_until < datetime('now')",
      ).bind(router.id).run();
      // Queue expired customer packages for RouterOS disablement during the regular poll.
      // The poll scheduler is the only recurring worker in this deployment.
      const expiredPackages = await env.DB.prepare(
        `SELECT cp.id, cp.service_type, c.mikrotik_username, c.mobile
         FROM customer_packages cp
         JOIN customers c ON c.id = cp.customer_id
         WHERE cp.router_id = ? AND cp.status = 'active'
           AND cp.expires_at IS NOT NULL AND cp.expires_at <= ?
         ORDER BY cp.id ASC LIMIT 100`,
      ).bind(router.id, now).all();
      for (const item of expiredPackages.results || []) {
        let username = typeof item.mikrotik_username === "string" ? item.mikrotik_username : "";
        if (item.service_type === "hotspot" && /^01[3-9]\d{8}$/.test(item.mobile || "")) username = item.mobile.replace(/^0/, "");
        if (!/^[A-Za-z0-9_.@-]{1,64}$/.test(username) ||
            !["hotspot", "pppoe"].includes(item.service_type)) continue;
        const idempotencyKey = "expire:package:" + item.id;
        await env.DB.prepare(
          "INSERT OR IGNORE INTO router_jobs (router_id, job_type, payload_json, idempotency_key) VALUES (?, 'disable_access', ?, ?)",
        ).bind(router.id, JSON.stringify({
          customer_package_id: Number(item.id),
          username,
          service_type: item.service_type,
        }), idempotencyKey).run();
        await env.DB.prepare(
          `UPDATE customer_packages SET status = 'expiring'
           WHERE id = ? AND router_id = ? AND status = 'active'
             AND EXISTS (SELECT 1 FROM router_jobs WHERE idempotency_key = ? AND router_id = ? AND status IN ('queued', 'leased', 'applied'))`,
        ).bind(Number(item.id), router.id, idempotencyKey, router.id).run();
      }

      const job = await env.DB.prepare(
        `UPDATE router_jobs
         SET status = 'leased', attempts = attempts + 1,
             lease_until = datetime('now', '+90 seconds')
         WHERE id = (
           SELECT id FROM router_jobs
           WHERE router_id = ? AND attempts < 8
             AND (status = 'queued' OR (status = 'leased' AND lease_until < datetime('now')))
           ORDER BY id ASC LIMIT 1
         )
         RETURNING id, job_type, payload_json, idempotency_key, attempts`,
      ).bind(router.id).first();
      if (!job) return response({ ok: true, job: null, server_time: now });
      const payload = JSON.parse(job.payload_json);
      if (payload.create_user === true) {
        const credential = await env.DB.prepare(
          "SELECT password_ciphertext, password_iv FROM hotspot_provisioning WHERE customer_id = ? AND router_id = ? AND status = 'queued' LIMIT 1",
        ).bind(Number(payload.provisioning_id), router.id).first();
        if (!credential) return response({ ok: false, error: "hotspot_provisioning_credential_missing" }, 409);
        payload.password = await decryptHotspotPassword(env, credential.password_ciphertext, credential.password_iv);
      }
      return response({
        ok: true,
        server_time: now,
        job: {
          id: Number(job.id),
          type: job.job_type,
          payload,
          idempotency_key: job.idempotency_key,
          attempt: Number(job.attempts),
        },
      });
    }

    const ack = url.pathname.match(/^\/router\/jobs\/(\d+)\/ack$/);
    if (ack && request.method === "POST") {
      const router = await authenticate(request, env.DB);
      if (!router) return response({ ok: false, error: "unauthorized" }, 401);
      const jobId = Number(ack[1]);
      const body = await readBody(request);
      const status = body.status;
      if (!Number.isSafeInteger(jobId) || !["applied", "failed"].includes(status)) {
        return response({ ok: false, error: "invalid_acknowledgement" }, 400);
      }
      const leasedJob = await env.DB.prepare(
        "SELECT job_type, payload_json, attempts FROM router_jobs WHERE id = ? AND router_id = ? AND status = 'leased' LIMIT 1",
      ).bind(jobId, router.id).first();
      if (!leasedJob) return response({ ok: false, error: "job_not_leased_or_not_found" }, 409);
      let jobPayload;
      try { jobPayload = JSON.parse(leasedJob.payload_json); } catch { return response({ ok: false, error: "invalid_job_payload" }, 500); }
      // Backward compatibility for already-queued jobs created before service_type was included.
      const activationServiceType = jobPayload.service_type ||
        (leasedJob.job_type === "activate_hotspot" ? "hotspot" :
          leasedJob.job_type === "activate_pppoe" ? "pppoe" : null);
      if (status === "applied" && ["activate_hotspot", "activate_pppoe"].includes(leasedJob.job_type) && jobPayload.create_user !== true) {
        if (!Number.isSafeInteger(Number(jobPayload.customer_package_id)) ||
            !Number.isSafeInteger(Number(jobPayload.duration_minutes)) ||
            Number(jobPayload.duration_minutes) < 1 ||
            !["hotspot", "pppoe"].includes(activationServiceType)) {
          return response({ ok: false, error: "invalid_activation_job_payload" }, 422);
        }
      }
      if (status === "applied" && jobPayload.create_user === true) {
        if (!Number.isSafeInteger(Number(jobPayload.provisioning_id)) ||
            jobPayload.service_type !== "hotspot" ||
            jobPayload.profile !== "Mahim-Hotspot-5M") {
          return response({ ok: false, error: "invalid_hotspot_provisioning_payload" }, 422);
        }
      }
      if (status === "applied" && leasedJob.job_type === "emergency_activate") {
        if (!Number.isSafeInteger(Number(jobPayload.emergency_request_id)) ||
            Number(jobPayload.duration_minutes) !== 300 ||
            jobPayload.service_type !== "hotspot" ||
            jobPayload.profile !== "Mahim-Hotspot-5M") {
          return response({ ok: false, error: "invalid_emergency_job_payload" }, 422);
        }
      }
      if (status === "applied" && leasedJob.job_type === "emergency_expire") {
        if (!Number.isSafeInteger(Number(jobPayload.emergency_request_id)) ||
            jobPayload.service_type !== "hotspot") {
          return response({ ok: false, error: "invalid_emergency_expiry_payload" }, 422);
        }
      }
      const details = JSON.stringify(body.details ?? {}).slice(0, 2000);
      // Failed executions are retried with a bounded attempt count. A failure
      // never activates access or creates emergency debt.
      const retry = status === "failed" && Number(leasedJob.attempts || 0) < 8;
      const storedStatus = retry ? "queued" : status;
      const result = await env.DB.prepare(
        `UPDATE router_jobs
         SET status = ?, result_json = ?, completed_at = ?, lease_until = NULL
         WHERE id = ? AND router_id = ? AND status = 'leased'`,
      ).bind(storedStatus, details, retry ? null : new Date().toISOString(), jobId, router.id).run();
      if (Number(result.meta?.changes || 0) !== 1) return response({ ok: false, error: "job_not_leased_or_not_found" }, 409);
      if (status === "applied" && ["activate_hotspot", "activate_pppoe"].includes(leasedJob.job_type) && jobPayload.create_user !== true) {
        await env.DB.prepare(
          `UPDATE customer_packages
           SET status = 'active',
               started_at = COALESCE(started_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
               expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+' || ? || ' minutes')
           WHERE id = ? AND status = 'pending' AND router_id = ?`,
        ).bind(Number(jobPayload.duration_minutes), Number(jobPayload.customer_package_id), router.id).run();
      } else if (status === "applied" && jobPayload.create_user === true) {
        await env.DB.prepare(
          "UPDATE hotspot_provisioning SET status = 'active', updated_at = CURRENT_TIMESTAMP WHERE customer_id = ? AND router_id = ? AND status = 'queued'",
        ).bind(Number(jobPayload.provisioning_id), router.id).run();
      } else if (status === "applied" && leasedJob.job_type === "disable_access") {
        await env.DB.prepare(
          "UPDATE customer_packages SET status = 'expired' WHERE id = ? AND router_id = ? AND status IN ('active', 'expiring')",
        ).bind(Number(jobPayload.customer_package_id), router.id).run();
      } else if (status === "applied" && leasedJob.job_type === "emergency_activate") {
        await env.DB.batch([
          env.DB.prepare(
            "UPDATE emergency_requests SET router_id = ?, access_status = 'active', expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+300 minutes') WHERE id = ? AND status = 'approved' AND access_status = 'pending' AND approved_by IS NOT NULL",
          ).bind(router.id, Number(jobPayload.emergency_request_id)),
          env.DB.prepare(
            "INSERT INTO emergency_activation_confirmations (request_id, customer_id, confirmed_by) SELECT id, customer_id, approved_by FROM emergency_requests WHERE id = ? AND status = 'approved' AND access_status = 'active' AND NOT EXISTS (SELECT 1 FROM emergency_activation_confirmations a WHERE a.request_id = emergency_requests.id)",
          ).bind(Number(jobPayload.emergency_request_id)),
          env.DB.prepare(
            "INSERT INTO emergency_debts (customer_id, amount_due_taka) SELECT e.customer_id, e.fee_taka FROM emergency_requests e JOIN emergency_activation_confirmations a ON a.request_id = e.id WHERE e.id = ? ON CONFLICT(customer_id) DO UPDATE SET amount_due_taka = emergency_debts.amount_due_taka + excluded.amount_due_taka, updated_at = CURRENT_TIMESTAMP",
          ).bind(Number(jobPayload.emergency_request_id)),
          env.DB.prepare(
            "INSERT INTO admin_logs (admin_id, action, details) SELECT approved_by, 'emergency_routeros_activation_confirmed', 'emergency_request_id=' || id FROM emergency_requests WHERE id = ? AND access_status = 'active'",
          ).bind(Number(jobPayload.emergency_request_id)),
        ]);
      } else if (status === "applied" && leasedJob.job_type === "emergency_expire") {
        await env.DB.prepare(
          "UPDATE emergency_requests SET access_status = 'expired' WHERE id = ? AND router_id = ? AND access_status IN ('active', 'expiring')",
        ).bind(Number(jobPayload.emergency_request_id), router.id).run();
      }
      if (jobPayload.create_user === true && storedStatus !== "retry_queued") {
        // Remove the cleartext provisioning password from the durable job record after final ACK.
        await env.DB.prepare(
          "UPDATE router_jobs SET payload_json = json_remove(payload_json, '$.password') WHERE id = ? AND router_id = ?",
        ).bind(jobId, router.id).run();
      }
      await env.DB.prepare(
        "INSERT INTO router_events (router_id, job_id, event_type, details_json) VALUES (?, ?, ?, ?)",
      ).bind(router.id, jobId, retry ? "retry_queued" : storedStatus, details).run();
      return response({ ok: true, job_id: jobId, status: storedStatus, retrying: retry });
    }

    return response({ ok: false, error: "not_found" }, 404);
  } catch (error) {
    // Log only the route and sanitized error metadata. Never log headers, tokens,
    // request bodies, or decrypted Hotspot credentials.
    console.error("router_agent_error", {
      path: url.pathname,
      method: request.method,
      name: typeof error?.name === "string" ? error.name.slice(0, 80) : "Error",
      message: typeof error?.message === "string" ? error.message.slice(0, 240) : "unknown_error",
    });
    if (error?.message === "payload_too_large") return response({ ok: false, error: "payload_too_large" }, 413);
    if (error instanceof SyntaxError) return response({ ok: false, error: "invalid_json" }, 400);
    return response({ ok: false, error: "internal_error" }, 500);
  }
}
