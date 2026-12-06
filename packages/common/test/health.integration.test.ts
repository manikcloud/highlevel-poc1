import test from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { ApiError, errorHandler, registerHealthRoutes, incCounter, resetCounters } from "../src/index.ts";

function buildApp(checks: Record<string, () => boolean | Promise<boolean>> = {}) {
  const app = Fastify();
  app.setErrorHandler(errorHandler);
  registerHealthRoutes(app, checks);
  app.get("/boom", async () => {
    throw new ApiError(403, "not yours");
  });
  app.get("/crash", async () => {
    throw new Error("unexpected");
  });
  return app;
}

test("integration: /healthz always 200 {status: ok}", async () => {
  const app = buildApp({ db: () => false });
  const res = await app.inject({ method: "GET", url: "/healthz" });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { status: "ok" });
});

test("integration: /readyz 200 when all checks pass, 503 naming failures otherwise", async () => {
  const app = buildApp({ db: async () => true, redis: () => true });
  const ok = await app.inject({ method: "GET", url: "/readyz" });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(ok.json(), { status: "ready" });

  const app2 = buildApp({ db: () => true, redis: () => false, nats: async () => { throw new Error("down"); } });
  const bad = await app2.inject({ method: "GET", url: "/readyz" });
  assert.equal(bad.statusCode, 503);
  const body = bad.json() as { status: string; failed: string[] };
  assert.equal(body.status, "not_ready");
  assert.deepEqual([...body.failed].sort(), ["nats", "redis"]);
});

test("integration: /metrics is plain text with prom-client series and registered counters", async () => {
  resetCounters();
  incCounter("leads_accepted_total", { locationId: "loc-1" });
  incCounter("leads_accepted_total", { locationId: "loc-1" });
  incCounter("leads_accepted_total", { locationId: "loc-2" });
  const app = buildApp();
  const res = await app.inject({ method: "GET", url: "/metrics" });
  assert.equal(res.statusCode, 200);
  assert.ok(res.headers["content-type"]?.includes("text/plain"));
  assert.match(res.body, /# TYPE http_request_duration_seconds histogram/);
  assert.match(res.body, /# TYPE http_requests_total counter/);
  assert.match(res.body, /leads_accepted_total\{locationId="loc-1"\} 2/);
  assert.match(res.body, /leads_accepted_total\{locationId="loc-2"\} 1/);
});

test("integration: errorHandler maps ApiError and unknown errors over HTTP", async () => {
  const app = buildApp();
  const forbidden = await app.inject({ method: "GET", url: "/boom" });
  assert.equal(forbidden.statusCode, 403);
  assert.deepEqual(forbidden.json(), { error: "forbidden", message: "not yours" });

  const crash = await app.inject({ method: "GET", url: "/crash" });
  assert.equal(crash.statusCode, 500);
  assert.deepEqual(crash.json(), { error: "internal_error", message: "internal error" });
});
