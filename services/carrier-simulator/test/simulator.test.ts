/**
 * carrier-simulator tests (in-VM, no Docker needed — all state is in-memory).
 * Covers: default config delivers, failureRate 1 always fails (with the
 * documented rate_limited split), rejectA2P rejects sms but not email,
 * latencyMs is honoured, inbox records every send, /inbox/:messageId 404s,
 * and /sim/config validation 400s.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { errorHandler } from "@poc1/common";
import { createSimulator } from "../src/simulator.ts";
import type { Simulator } from "../src/simulator.ts";
import { registerSimulatorRoutes } from "../src/routes.ts";

import type { FastifyInstance } from "fastify";

async function buildApp(sim?: Simulator): Promise<FastifyInstance> {
  const app = Fastify();
  app.setErrorHandler(errorHandler);
  app.get("/healthz", async () => ({ status: "ok" }));
  registerSimulatorRoutes(app, sim ?? createSimulator());
  return app;
}

async function send(app: FastifyInstance, overrides: Record<string, unknown> = {}) {
  return app.inject({
    method: "POST",
    url: "/send",
    payload: {
      to: "+15550001111",
      channel: "sms",
      body: "hello",
      messageId: "msg-1",
      locationId: "loc_123",
      ...overrides,
    },
  });
}

describe("carrier-simulator", () => {
  it("default config delivers and /healthz is ok", async () => {
    const app = await buildApp();
    const health = await app.inject({ method: "GET", url: "/healthz" });
    assert.equal(health.statusCode, 200);
    const res = await send(app);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(JSON.parse(res.body), { status: "delivered" });
    await app.close();
  });

  it("failureRate 1 always fails (reason simulated_failure or rate_limited)", async () => {
    const app = await buildApp();
    await app.inject({
      method: "POST",
      url: "/sim/config",
      payload: { failureRate: 1 },
    });
    for (let i = 0; i < 10; i++) {
      const res = await send(app, { messageId: `msg-fail-${i}` });
      assert.equal(res.statusCode, 200);
      const body = JSON.parse(res.body) as { status: string; reason?: string };
      assert.equal(body.status, "failed");
      assert.ok(body.reason === "simulated_failure" || body.reason === "rate_limited");
    }
    await app.close();
  });

  it("rate_limited split: a stubbed random sequence produces rate_limited", async () => {
    // First random() call: failure check (0.5 < 1 -> fails).
    // Second random() call: rate_limited split (0.05 < 0.1 -> rate_limited).
    const values = [0.5, 0.05];
    const sim = createSimulator({ random: () => values.shift() ?? 0.99 });
    const app = await buildApp(sim);
    await app.inject({ method: "POST", url: "/sim/config", payload: { failureRate: 1 } });
    const res = await send(app);
    assert.deepEqual(JSON.parse(res.body), { status: "failed", reason: "rate_limited" });
    await app.close();
  });

  it("simulated_failure split: same stub with a high second draw", async () => {
    const values = [0.5, 0.5];
    const sim = createSimulator({ random: () => values.shift() ?? 0.99 });
    const app = await buildApp(sim);
    await app.inject({ method: "POST", url: "/sim/config", payload: { failureRate: 1 } });
    const res = await send(app);
    assert.deepEqual(JSON.parse(res.body), { status: "failed", reason: "simulated_failure" });
    await app.close();
  });

  it("rejectA2P rejects sms but not email", async () => {
    const app = await buildApp();
    await app.inject({
      method: "POST",
      url: "/sim/config",
      payload: { rejectA2P: true },
    });
    const sms = await send(app, { messageId: "msg-sms" });
    assert.deepEqual(JSON.parse(sms.body), { status: "rejected", reason: "A2P" });
    const email = await send(app, { messageId: "msg-email", channel: "email", to: "a@example.com" });
    assert.deepEqual(JSON.parse(email.body), { status: "delivered" });
    await app.close();
  });

  it("waits for the configured latency before delivering", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const sim = createSimulator();
    sim.setConfig({ latencyMs: 120 });

    let delivered = false;
    const result = sim.send({
      to: "+15550001111",
      channel: "sms",
      body: "hello",
      messageId: "msg-1",
      locationId: "loc_123",
    }).then((response) => {
      delivered = true;
      return response;
    });

    t.mock.timers.tick(119);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(delivered, false);

    t.mock.timers.tick(1);
    assert.deepEqual(await result, { status: "delivered" });
  });

  it("inbox records every send (all outcomes) newest first; unknown id 404s", async () => {
    const app = await buildApp();
    await app.inject({ method: "POST", url: "/sim/config", payload: { failureRate: 1 } });
    await send(app, { messageId: "msg-a" });
    await app.inject({ method: "POST", url: "/sim/config", payload: { failureRate: 0 } });
    await send(app, { messageId: "msg-b" });
    const inbox = await app.inject({ method: "GET", url: "/inbox" });
    const messages = JSON.parse(inbox.body).messages as Array<{ messageId: string; status: string }>;
    assert.equal(messages.length, 2);
    assert.equal(messages[0].messageId, "msg-b"); // newest first
    assert.equal(messages[0].status, "delivered");
    assert.equal(messages[1].messageId, "msg-a");
    assert.equal(messages[1].status, "failed");
    const one = await app.inject({ method: "GET", url: "/inbox/msg-a" });
    assert.equal(one.statusCode, 200);
    assert.equal(JSON.parse(one.body).message.messageId, "msg-a");
    const missing = await app.inject({ method: "GET", url: "/inbox/nope" });
    assert.equal(missing.statusCode, 404);
    await app.close();
  });

  it("inbox is capped at 200 entries", async () => {
    const sim = createSimulator();
    const app = await buildApp(sim);
    for (let i = 0; i < 205; i++) {
      await sim.send({
        to: "+15550001111",
        channel: "sms",
        body: "x",
        messageId: `msg-${i}`,
        locationId: "loc_123",
      });
    }
    const inbox = await app.inject({ method: "GET", url: "/inbox" });
    const messages = JSON.parse(inbox.body).messages as Array<{ messageId: string }>;
    assert.equal(messages.length, 200);
    assert.equal(messages[0].messageId, "msg-204");
    await app.close();
  });

  it("/sim/config returns the merged config and validates ranges (400)", async () => {
    const app = await buildApp();
    const ok = await app.inject({
      method: "POST",
      url: "/sim/config",
      payload: { failureRate: 0.3, latencyMs: 50, rejectA2P: true },
    });
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(JSON.parse(ok.body), {
      config: { failureRate: 0.3, latencyMs: 50, rejectA2P: true },
    });
    for (const bad of [
      { failureRate: -0.1 },
      { failureRate: 1.5 },
      { failureRate: "high" },
      { latencyMs: -1 },
      { latencyMs: "slow" },
      { rejectA2P: "yes" },
    ]) {
      const res = await app.inject({ method: "POST", url: "/sim/config", payload: bad });
      assert.equal(res.statusCode, 400, JSON.stringify(bad));
    }
    await app.close();
  });

  it("/send validates required fields (400)", async () => {
    const app = await buildApp();
    for (const bad of [
      { channel: "sms", body: "hi", messageId: "m", locationId: "loc_123" },
      { to: "+1", body: "hi", messageId: "m", locationId: "loc_123" },
      { to: "+1", channel: "sms", messageId: "m", locationId: "loc_123" },
      { to: "+1", channel: "sms", body: "hi", locationId: "loc_123" },
      { to: "+1", channel: "sms", body: "hi", messageId: "m" },
      { to: "   ", channel: "sms", body: "hi", messageId: "m", locationId: "loc_123" },
    ]) {
      const res = await app.inject({ method: "POST", url: "/send", payload: bad });
      assert.equal(res.statusCode, 400, JSON.stringify(bad));
    }
    await app.close();
  });

  it("inbox persists to a file and reloads on restart (v5)", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "poc1-inbox-"));
    try {
      const file = join(dir, "inbox.json");
      const sim1 = createSimulator({ inboxFile: file });
      await sim1.send({ to: "+15550001111", channel: "sms", body: "hello", messageId: "msg-p", locationId: "loc_123" });
      assert.equal(sim1.listInbox().length, 1);
      const sim2 = createSimulator({ inboxFile: file });
      assert.equal(sim2.listInbox().length, 1);
      assert.equal(sim2.listInbox()[0].messageId, "msg-p");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("no /readyz or /metrics routes exist (healthz only)", async () => {
    const app = await buildApp();
    assert.equal((await app.inject({ method: "GET", url: "/readyz" })).statusCode, 404);
    assert.equal((await app.inject({ method: "GET", url: "/metrics" })).statusCode, 404);
    await app.close();
  });
});
