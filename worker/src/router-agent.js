const TOKEN_PREFIX = "Bearer ";

function response(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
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

async function decryptHotspotPassword(env, ciphertext, iv) {
  const key = await credentialKey(env);
  const clear = await crypto.subtle.decrypt({ name: "AES-GCM", iv: decode64(iv) }, key, decode64(ciphertext));
  return new TextDecoder().decode(clear);
}

export async function queuePendingHotspotProvisioning(db, routerId, customerId = null) {
  const rows = await db.prepare(
    `SELECT customer_id, mikrotik_username FROM hotspot_provisioning
     WHERE status = 'pending' AND (? IS NULL OR customer_id = ?)
     ORDER BY customer_id ASC LIMIT 100`,
  ).bind(customerId, customerId).all();
  let queued = 0;
  for (const row of rows.results || []) {
    const payload = JSON.stringify({
      provisioning_id: Number(row.customer_id),
      username: row.mikrotik_username,
      service_type: "hotspot",
      profile: "Mahim-Hotspot-5M",
      create_user: true,
    });
    const idempotencyKey = "provision:hotspot:" + row.customer_id;
    const result = await db.prepare(
      "INSERT OR IGNORE INTO router_jobs (router_id, job_type, payload_json, idempotency_key) VALUES (?, 'activate_hotspot', ?, ?)",
    ).bind(routerId, payload, idempotencyKey).run();

    let job;
    if (Number(result.meta?.changes || 0) === 1) {
      job = { router_id: routerId, status: "queued" };
    } else {
      // Recover the narrow failure window where the job was inserted but the
      // provisioning row was not updated before the previous request stopped.
      job = await db.prepare(
        "SELECT router_id, status FROM router_jobs WHERE idempotency_key = ? LIMIT 1",
      ).bind(idempotencyKey).first();
    }

    // An idempotency key is global. Never attach a customer's provisioning
    // record to a job owned by a different router.
    if (!job || Number(job.router_id) !== Number(routerId)) continue;

    if (["queued", "leased"].includes(job.status)) {
      const updated = await db.prepare(
        "UPDATE hotspot_provisioning SET status = 'queued', router_id = ?, updated_at = CURRENT_TIMESTAMP WHERE customer_id = ? AND status = 'pending'",
      ).bind(routerId, row.customer_id).run();
      if (Number(updated.meta?.changes || 0) === 1) queued++;
    } else if (job.status === "applied") {
      // The router already confirmed this job; finish the database side of
      // the acknowledgement and erase the one-time encrypted credential.
      await db.prepare(
        "UPDATE hotspot_provisioning SET status = 'active', password_ciphertext = '', password_iv = '', router_id = ?, updated_at = CURRENT_TIMESTAMP WHERE customer_id = ? AND status IN ('pending', 'queued')",
      ).bind(routerId, row.customer_id).run();
    } else if (["failed", "cancelled"].includes(job.status)) {
      await db.prepare(
        "UPDATE hotspot_provisioning SET status = 'failed', router_id = ?, updated_at = CURRENT_TIMESTAMP WHERE customer_id = ? AND status = 'pending'",
      ).bind(routerId, row.customer_id).run();
    }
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

    // Read-only router authentication/status check. This route never leases or mutates jobs.
    if (url.pathname === "/router/status" && request.method === "GET") {
      const router = await authenticate(request, env.DB);
      if (!router) return response({ ok: false, error: "unauthorized" }, 401);
      const counts = await env.DB.prepare(
        "SELECT status, COUNT(*) AS count FROM router_jobs WHERE router_id = ? GROUP BY status",
      ).bind(router.id).all();
      const jobs = Object.fromEntries((counts.results || []).map((row) => [row.status, Number(row.count)]));
      return response({
        ok: true,
        router_key: router.router_key,
        jobs,
        check: "read_only",
      });
    }

    // Explicit one-job provisioning test endpoint. It can only lease a caller-selected
    // create_user Hotspot activation job; it never leases expiry, disable, PPPoE,
    // emergency, or any other job type.
    if (url.pathname === "/router/provision-poll" && request.method === "GET") {
      const router = await authenticate(request, env.DB);
      if (!router) return response({ ok: false, error: "unauthorized" }, 401);
      const rawJobId = url.searchParams.get("job_id") || "";
      if (!/^\d{1,10}$/.test(rawJobId) || Number(rawJobId) < 1) {
        return response({ ok: false, error: "valid_job_id_required" }, 400);
      }
      const jobId = Number(rawJobId);
      const candidate = await env.DB.prepare(
        "SELECT id, payload_json, idempotency_key, attempts FROM router_jobs WHERE id = ? AND router_id = ? AND job_type = 'activate_hotspot' AND status = 'queued' AND attempts < 8 LIMIT 1",
      ).bind(jobId, router.id).first();
      if (!candidate) return response({ ok: true, job: null, check: "provision_only" });
      let payload;
      try { payload = JSON.parse(candidate.payload_json); } catch {
        return response({ ok: false, error: "invalid_job_payload" }, 500);
      }
      if (payload.create_user !== true || payload.service_type !== "hotspot" ||
          payload.profile !== "Mahim-Hotspot-5M" ||
          !Number.isSafeInteger(Number(payload.provisioning_id)) ||
          typeof payload.username !== "string" ||
          !/^[0-9]{11}$/.test(payload.username)) {
        return response({ ok: false, error: "job_not_allowed_for_provision_test" }, 422);
      }
      const credential = await env.DB.prepare(
        "SELECT password_ciphertext, password_iv FROM hotspot_provisioning WHERE customer_id = ? AND router_id = ? AND mikrotik_username = ? AND status = 'queued' LIMIT 1",
      ).bind(Number(payload.provisioning_id), router.id, payload.username).first();
      if (!credential || !credential.password_ciphertext || !credential.password_iv) {
        return response({ ok: false, error: "hotspot_provisioning_credential_missing" }, 409);
      }
      payload.password = await decryptHotspotPassword(env, credential.password_ciphertext, credential.password_iv);
      const leased = await env.DB.prepare(
        "UPDATE router_jobs SET status = 'leased', attempts = attempts + 1, lease_until = datetime('now', '+90 seconds') WHERE id = ? AND router_id = ? AND job_type = 'activate_hotspot' AND status = 'queued' AND attempts < 8 RETURNING id, attempts",
      ).bind(jobId, router.id).first();
      if (!leased) return response({ ok: true, job: null, check: "already_claimed" });
      return response({
        ok: true,
        check: "provision_only",
        job: {
          id: Number(leased.id),
          type: "activate_hotspot",
          payload,
          idempotency_key: candidate.idempotency_key,
          attempt: Number(leased.attempts),
        },
      });
    }

    if (url.pathname === "/router/poll" && request.method === "GET") {
      const router = await authenticate(request, env.DB);
      if (!router) return response({ ok: false, error: "unauthorized" }, 401);
      const now = new Date().toISOString();
      await env.DB.prepare("UPDATE routers SET last_seen_at = ? WHERE id = ?").bind(now, router.id).run();
      await env.DB.prepare(
        "UPDATE router_jobs SET status = 'failed', completed_at = CURRENT_TIMESTAMP WHERE router_id = ? AND status = 'leased' AND attempts >= 8 AND lease_until < datetime('now')",
      ).bind(router.id).run();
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
      if (status === "applied" && ["activate_hotspot", "activate_pppoe"].includes(leasedJob.job_type) && jobPayload.create_user !== true) {
        if (!Number.isSafeInteger(Number(jobPayload.customer_package_id)) ||
            !Number.isSafeInteger(Number(jobPayload.duration_minutes)) ||
            Number(jobPayload.duration_minutes) < 1 ||
            !["hotspot", "pppoe"].includes(jobPayload.service_type)) {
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
          "UPDATE hotspot_provisioning SET status = 'active', password_ciphertext = '', password_iv = '', updated_at = CURRENT_TIMESTAMP WHERE customer_id = ? AND router_id = ? AND status = 'queued'",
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
      await env.DB.prepare(
        "INSERT INTO router_events (router_id, job_id, event_type, details_json) VALUES (?, ?, ?, ?)",
      ).bind(router.id, jobId, retry ? "retry_queued" : storedStatus, details).run();
      return response({ ok: true, job_id: jobId, status: storedStatus, retrying: retry });
    }

    return response({ ok: false, error: "not_found" }, 404);
  } catch (error) {
    if (error?.message === "payload_too_large") return response({ ok: false, error: "payload_too_large" }, 413);
    if (error instanceof SyntaxError) return response({ ok: false, error: "invalid_json" }, 400);
    return response({ ok: false, error: "internal_error" }, 500);
  }
}
