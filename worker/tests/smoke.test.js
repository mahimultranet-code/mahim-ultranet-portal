import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { encryptHotspotPassword, queuePendingHotspotProvisioning, queuePendingPackageActivations } from "../src/router-agent.js";

const PORTAL_ORIGIN = "https://mahimultranet-code.github.io";
const HOTSPOT_TEST_ENV = { HOTSPOT_CREDENTIAL_ENCRYPTION_KEY: "A".repeat(43) };

test("health reports a connected staging database", async () => {
  const env = {
    DB: {
      prepare(sql) {
        assert.equal(sql, "SELECT 1 AS healthy");
        return { first: async () => ({ healthy: 1 }) };
      },
    },
  };
  const response = await worker.fetch(
    new Request("https://staging.example/health", { method: "GET", headers: { Origin: PORTAL_ORIGIN } }),
    env,
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), PORTAL_ORIGIN);
  assert.deepEqual(await response.json(), {
    ok: true,
    service: "mahim-ultranet-api-v2-staging",
    database: "connected",
  });
});

test("health fails closed when the D1 binding is missing", async () => {
  const response = await worker.fetch(
    new Request("https://staging.example/health", { method: "GET" }),
    {},
  );
  assert.equal(response.status, 503);
  assert.equal((await response.json()).database, "not_configured");
});

test("portal preflight is allowed only for the configured portal origin", async () => {
  const allowed = await worker.fetch(
    new Request("https://staging.example/auth/login", {
      method: "OPTIONS",
      headers: { Origin: PORTAL_ORIGIN, "Access-Control-Request-Method": "POST" },
    }),
    {},
  );
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get("access-control-allow-origin"), PORTAL_ORIGIN);

  const denied = await worker.fetch(
    new Request("https://staging.example/auth/login", {
      method: "OPTIONS",
      headers: { Origin: "https://untrusted.example", "Access-Control-Request-Method": "POST" },
    }),
    {},
  );
  assert.equal(denied.status, 403);
});

test("authenticated API routes reject an untrusted browser origin", async () => {
  const response = await worker.fetch(
    new Request("https://staging.example/auth/me", {
      method: "GET",
      headers: { Origin: "https://untrusted.example" },
    }),
    { DB: {} },
  );
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error, "origin_not_allowed");
});


function routerDb({ enrollmentAttempts = 1, router = null } = {}) {
  return {
    prepare(sql) {
      return {
        bind(...values) {
          return {
            first: async () => {
              if (sql.includes("SELECT attempts FROM rate_limits")) return { attempts: enrollmentAttempts };
              if (sql.includes("SELECT id, router_key FROM routers")) return router;
              return null;
            },
            run: async () => ({ meta: { changes: 1 } }),
          };
        },
      };
    },
  };
}

test("router poll requires a valid enrolled router token", async () => {
  const response = await worker.fetch(
    new Request("https://staging.example/router/poll", { method: "GET" }),
    { DB: routerDb() },
  );
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error, "unauthorized");
});

test("router job acknowledgement requires a valid enrolled router token", async () => {
  const response = await worker.fetch(
    new Request("https://staging.example/router/jobs/123/ack", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "applied" }),
    }),
    { DB: routerDb() },
  );
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error, "unauthorized");
});

test("router enrollment fails closed when its secret is not configured", async () => {
  const response = await worker.fetch(
    new Request("https://staging.example/router/enroll", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.10" },
      body: JSON.stringify({ router_key: "lab-router-01", router_name: "Lab Router" }),
    }),
    { DB: routerDb(), ROUTER_ENROLLMENT_SECRET: "" },
  );
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, "router_enrollment_unavailable");
});

test("router enrollment rate limit blocks excessive attempts", async () => {
  const response = await worker.fetch(
    new Request("https://staging.example/router/enroll", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.11" },
      body: JSON.stringify({ router_key: "lab-router-01", router_name: "Lab Router" }),
    }),
    { DB: routerDb({ enrollmentAttempts: 6 }), ROUTER_ENROLLMENT_SECRET: "x".repeat(40) },
  );
  assert.equal(response.status, 429);
  assert.equal((await response.json()).error, "too_many_attempts");
});


test("package order cancellation requires an authenticated admin session", async () => {
  const response = await worker.fetch(
    new Request("https://staging.example/admin/package-orders/22/cancel", {
      method: "POST",
      headers: { Origin: PORTAL_ORIGIN, "Content-Type": "application/json" },
      body: "{}",
    }),
    { DB: {} },
  );
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error, "unauthorized");
});

test("admin cannot manually confirm emergency activation or create debt", async () => {
  let batchCalled = false;
  const db = {
    prepare(sql) {
      return {
        bind() {
          return {
            first: async () => {
              if (sql.includes("FROM sessions s JOIN customers c")) {
                return { id: 7, name: "Admin", mobile: "01900000000", role: "admin", is_verified: 1 };
              }
              return null;
            },
          };
        },
      };
    },
    batch() {
      batchCalled = true;
      throw new Error("manual activation must not write to the database");
    },
  };
  const response = await worker.fetch(
    new Request("https://staging.example/admin/emergency/42/activated", {
      method: "POST",
      headers: {
        Origin: PORTAL_ORIGIN,
        Cookie: "__Host-ultranet_session=test-session-token",
        "Content-Type": "application/json",
      },
      body: "{}",
    }),
    { DB: db },
  );
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, "router_confirmation_required");
  assert.equal(batchCalled, false);
});



test("hotspot provisioning recovers an existing queued idempotent router job", async () => {
  const updates = [];
  const db = {
    prepare(sql) {
      return {
        bind(...values) {
          return {
            all: async () => ({ results: [{ customer_id: 41, mobile: "01700000041" }] }),
            first: async () => ({ router_id: 9, status: "queued" }),
            run: async () => {
              if (sql.startsWith("UPDATE hotspot_provisioning")) updates.push({ sql, values });
              return { meta: { changes: sql.startsWith("INSERT OR IGNORE INTO router_jobs") ? 0 : 1 } };
            },
          };
        },
      };
    },
  };

  const queued = await queuePendingHotspotProvisioning(db, 9, 41, HOTSPOT_TEST_ENV);
  assert.equal(queued, 1);
  assert.equal(updates.length, 2);
  assert.match(updates[0].sql, /SET mikrotik_username = \\?/);
  assert.equal(updates[0].values[0], "1700000041");
  assert.ok(typeof updates[0].values[1] === "string" && updates[0].values[1].length > 20);
  assert.ok(typeof updates[0].values[2] === "string" && updates[0].values[2].length === 16);
  assert.equal(updates[0].values[3], 41);
  assert.match(updates[1].sql, /status = 'queued'/);
  assert.deepEqual(updates[1].values, [9, 41]);
});

test("hotspot provisioning reconciles an already-applied router job and retains encrypted credential", async () => {
  const updates = [];
  const db = {
    prepare(sql) {
      return {
        bind(...values) {
          return {
            all: async () => ({ results: [{ customer_id: 42, mobile: "01700000042" }] }),
            first: async () => ({ router_id: 9, status: "applied" }),
            run: async () => {
              if (sql.startsWith("UPDATE hotspot_provisioning")) updates.push({ sql, values });
              return { meta: { changes: sql.startsWith("INSERT OR IGNORE INTO router_jobs") ? 0 : 1 } };
            },
          };
        },
      };
    },
  };

  const queued = await queuePendingHotspotProvisioning(db, 9, 42, HOTSPOT_TEST_ENV);
  assert.equal(queued, 0);
  assert.equal(updates.length, 2);
  assert.match(updates[0].sql, /SET mikrotik_username = \\?/);
  assert.equal(updates[0].values[0], "1700000042");
  assert.ok(typeof updates[0].values[1] === "string" && updates[0].values[1].length > 20);
  assert.ok(typeof updates[0].values[2] === "string" && updates[0].values[2].length === 16);
  assert.equal(updates[0].values[3], 42);
  assert.match(updates[1].sql, /status = 'active'/);
  assert.doesNotMatch(updates[1].sql, /password_ciphertext = ''/);
  assert.doesNotMatch(updates[1].sql, /password_iv = ''/);
});

test("pending package orders include service_type and are automatically queued to the polling router", async () => {
  const statements = [];
  const insertedPayloads = [];
  const db = {
    prepare(sql) {
      statements.push(sql);
      return {
        bind(...values) {
          return {
            all: async () => ({ results: [{ id: 88, service_type: "hotspot", speed_mbps: 5, duration_minutes: 1440, customer_id: 41, mobile: "01700000041", mikrotik_username: "1700000041" }] }),
            first: async () => null,
            run: async () => {
              if (sql.startsWith("INSERT OR IGNORE INTO router_jobs")) insertedPayloads.push(JSON.parse(values[2]));
              return { meta: { changes: 1 } };
            },
          };
        },
      };
    },
  };
  const queued = await queuePendingPackageActivations(db, 9);
  assert.equal(queued, 1);
  assert.equal(insertedPayloads.length, 1);
  assert.equal(insertedPayloads[0].service_type, "hotspot");
  assert.ok(statements.some((sql) => sql.includes("cp.router_id = ?")));
  assert.ok(statements.some((sql) => sql.includes("INSERT OR IGNORE INTO router_jobs")));
  assert.ok(statements.some((sql) => sql.includes("UPDATE customer_packages SET router_id")));
});

test("a terminal failed package job is recovered within the bounded retry allowance", async () => {
  const statements = [];
  const db = {
    prepare(sql) {
      statements.push(sql);
      return {
        bind(...values) {
          return {
            all: async () => ({ results: [{
              id: 89, service_type: "hotspot", speed_mbps: 5,
              duration_minutes: 1440, customer_id: 41,
              mobile: "01700000041", mikrotik_username: "1700000041",
            }] }),
            first: async () => ({ router_id: 9, status: "failed" }),
            run: async () => ({
              meta: {
                changes: sql.includes("json_set") ? 1
                  : sql.startsWith("INSERT OR IGNORE INTO router_jobs") ? 0 : 1,
              },
            }),
          };
        },
      };
    },
  };
  const queued = await queuePendingPackageActivations(db, 9);
  assert.equal(queued, 1);
  assert.ok(statements.some((sql) => sql.includes("automatic_recovery_count")));
  assert.ok(statements.some((sql) => sql.includes("cp.router_id = ?")));
  assert.ok(statements.some((sql) => sql.includes("UPDATE customer_packages SET router_id")));
});

test("Hotspot credentials are encrypted with a 32-byte AES-GCM key", async () => {
  const key = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
  const base64url = btoa(String.fromCharCode(...key)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  const cleartext = "WiFi-secret-2026!";
  const encrypted = await encryptHotspotPassword({ HOTSPOT_CREDENTIAL_ENCRYPTION_KEY: base64url }, cleartext);
  assert.match(encrypted.ciphertext, /^[A-Za-z0-9_-]+$/);
  assert.match(encrypted.iv, /^[A-Za-z0-9_-]{16}$/);
  assert.equal(encrypted.ciphertext.includes(cleartext), false);
  await assert.rejects(
    encryptHotspotPassword({ HOTSPOT_CREDENTIAL_ENCRYPTION_KEY: "not-a-32-byte-key" }, cleartext),
    /credential_encryption_key_invalid/,
  );
});


test("captive RouterOS login ticket endpoint allows cross-origin preflight only on redemption", async () => {
  const response = await worker.fetch(
    new Request("https://staging.example/hotspot/login-ticket/redeem", {
      method: "OPTIONS",
      headers: { Origin: "http://192.168.88.1", "Access-Control-Request-Method": "POST" },
    }),
    {},
  );
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.match(response.headers.get("access-control-allow-methods"), /POST/);
});

test("legacy Hotspot credential repair requires an authenticated admin session", async () => {
  const response = await worker.fetch(
    new Request("https://staging.example/admin/customers/16/hotspot-reprovision", {
      method: "POST",
      headers: { Origin: PORTAL_ORIGIN, "Content-Type": "application/json" },
      body: "{}",
    }),
    { DB: {} },
  );
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error, "unauthorized");
});

test("Hotspot login ticket redemption rejects malformed tickets without exposing credentials", async () => {
  const response = await worker.fetch(
    new Request("https://staging.example/hotspot/login-ticket/redeem", {
      method: "POST",
      headers: { Origin: "http://192.168.88.1", "Content-Type": "text/plain" },
      body: "not-json",
    }),
    { DB: {} },
  );
  assert.equal(response.status, 400);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.equal((await response.json()).error, "invalid_ticket");
});

test("Hotspot provisioning generates and retains a random encrypted credential when missing", async () => {
  const updates = [];
  const db = {
    prepare(sql) {
      return {
        bind(...values) {
          return {
            all: async () => ({ results: [{ customer_id: 43, mobile: "01700000043", password_ciphertext: "", password_iv: "" }] }),
            first: async () => ({ router_id: 9, status: "queued" }),
            run: async () => {
              if (sql.includes("password_ciphertext = CASE")) updates.push({ sql, values });
              return { meta: { changes: sql.startsWith("INSERT OR IGNORE INTO router_jobs") ? 0 : 1 } };
            },
          };
        },
      };
    },
  };
  const key = Uint8Array.from({ length: 32 }, (_, index) => index + 2);
  const base64url = btoa(String.fromCharCode(...key)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  await queuePendingHotspotProvisioning(db, 9, 43, { HOTSPOT_CREDENTIAL_ENCRYPTION_KEY: base64url });
  assert.equal(updates.length, 1);
  assert.ok(typeof updates[0].values[1] === "string" && updates[0].values[1].length > 20);
  assert.ok(typeof updates[0].values[2] === "string" && updates[0].values[2].length === 16);
  assert.notEqual(updates[0].values[1], "1700000043");
});

test("router enrollment registers the router but never dispatches pending customer jobs", async () => {
  const statements = [];
  const db = {
    prepare(sql) {
      statements.push(sql);
      return {
        bind(...values) {
          return {
            first: async () => {
              if (sql.includes("SELECT attempts FROM rate_limits")) return { attempts: 1 };
              if (sql.includes("SELECT id FROM routers WHERE router_key")) return { id: 77 };
              return null;
            },
            run: async () => ({ meta: { changes: 1 } }),
            all: async () => ({ results: [] }),
          };
        },
      };
    },
  };
  const response = await worker.fetch(
    new Request("https://staging.example/router/enroll", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": "192.0.2.12",
        "X-Router-Enroll-Secret": "enrollment-secret-".padEnd(40, "x"),
      },
      body: JSON.stringify({
        router_key: "mahim-hapac2-main",
        router_name: "Mahim UltraNet hAP ac2",
        routeros_version: "7.24",
      }),
    }),
    { DB: db, ROUTER_ENROLLMENT_SECRET: "enrollment-secret-".padEnd(40, "x") },
  );
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.queued_orders, 0);
  assert.equal(body.message, "store_token_securely_once_no_jobs_dispatched");
  assert.ok(body.router_token);
  assert.equal(statements.some((sql) => sql.includes("INSERT OR IGNORE INTO router_jobs")), false);
  assert.equal(statements.some((sql) => sql.includes("FROM customer_packages")), false);
  assert.equal(statements.some((sql) => sql.includes("FROM emergency_requests")), false);
  assert.equal(statements.some((sql) => sql.includes("FROM hotspot_provisioning")), false);
});
