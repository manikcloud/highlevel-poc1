/**
 * dora-exporter unit tests (in-VM, no Docker/Postgres/Jenkins needed).
 * FakePool mirrors the real SQL semantics for dora.deployments and
 * dora.incidents. DORA expectations below are hand-computed from the
 * seeded rows (see the "metrics" test).
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { errorHandler } from "@poc1/common";
import type { PoolClientLike, PoolLike } from "../src/store.ts";
import { registerDoraRoutes } from "../src/routes.ts";
import { computeDoraMetrics } from "../src/dora.ts";
import { createJenkinsPoller } from "../src/jenkins.ts";
import type { RecordDeploymentInput } from "../src/store.ts";

type Row = Record<string, any>;

class FakePool implements PoolLike {
  deployments: Row[] = [];
  incidents: Row[] = [];

  private now(): string {
    return new Date().toISOString();
  }

  async query(text: string, params: unknown[] = []): Promise<{ rows: Row[]; rowCount: number | null }> {
    if (text.includes("SELECT 1")) {
      return { rows: [{ "?column?": 1 }], rowCount: 1 };
    }
    if (text.includes("INSERT INTO dora.deployments")) {
      const [service, commitSha, status, startedAt, finishedAt] = params as [
        string,
        string | null,
        string,
        string,
        string,
      ];
      const row = {
        id: randomUUID(),
        service,
        commit_sha: commitSha,
        status,
        started_at: startedAt,
        finished_at: finishedAt,
        created_at: this.now(),
      };
      this.deployments.push(row);
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (text.includes("INSERT INTO dora.incidents")) {
      const [service, title, startedAt, resolvedAt] = params as [
        string,
        string,
        string,
        string | null,
      ];
      const row = {
        id: randomUUID(),
        service,
        title,
        started_at: startedAt,
        resolved_at: resolvedAt,
        created_at: this.now(),
      };
      this.incidents.push(row);
      return { rows: [{ ...row }], rowCount: 1 };
    }
    // Incident lookup by id must come before the list branch (both
    // contain "FROM dora.incidents").
    if (text.includes("FROM dora.incidents WHERE id")) {
      const [id] = params as [string];
      const row = this.incidents.find((i) => i.id === id);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (text.includes("FROM dora.deployments")) {
      return { rows: this.deployments.map((r) => ({ ...r })), rowCount: this.deployments.length };
    }
    if (text.includes("FROM dora.incidents")) {
      return { rows: this.incidents.map((r) => ({ ...r })), rowCount: this.incidents.length };
    }
    if (text.includes("UPDATE dora.incidents")) {
      const [resolvedAt, id] = params as [string, string];
      const row = this.incidents.find((i) => i.id === id);
      if (!row) {
        return { rows: [], rowCount: 0 };
      }
      row.resolved_at = resolvedAt;
      return { rows: [{ ...row }], rowCount: 1 };
    }
    throw new Error(`FakePool: unhandled SQL: ${text}`);
  }

  async connect(): Promise<PoolClientLike> {
    return {
      query: (text: string, params?: unknown[]) => this.query(text, params),
      release: () => undefined,
    };
  }
}

// All test timestamps derive from one fixed base instant, so durations
// (finishedAt - startedAt) are exact and never off by a millisecond.
const T0 = Date.now();

function iso(offsetMs: number): string {
  return new Date(T0 + offsetMs).toISOString();
}

describe("computeDoraMetrics (pure)", () => {
  it("empty tables give all zeros, no NaN", () => {
    const m = computeDoraMetrics([], []);
    assert.deepEqual(m, {
      deployFrequencyPerDay: 0,
      leadTimeSeconds: 0,
      changeFailureRate: 0,
      timeToRestoreSeconds: 0,
      deployments: 0,
      incidents: 0,
    });
    for (const value of Object.values(m)) {
      assert.ok(!Number.isNaN(value));
    }
  });

  it("median of an even count is the mean of the two middles", () => {
    const now = new Date();
    const m = computeDoraMetrics(
      [
        { status: "success", startedAt: iso(-600_000), finishedAt: iso(-480_000) }, // 120s
        { status: "success", startedAt: iso(-600_000), finishedAt: iso(-420_000) }, // 180s
      ],
      [],
      now,
    );
    assert.equal(m.leadTimeSeconds, 150);
  });

  it("only successful deployments count for frequency and lead time", () => {
    const now = new Date();
    const m = computeDoraMetrics(
      [
        { status: "success", startedAt: iso(-3600_000), finishedAt: iso(-3540_000) },
        { status: "failure", startedAt: iso(-3600_000), finishedAt: iso(-3540_000) },
      ],
      [],
      now,
    );
    assert.equal(m.deployFrequencyPerDay, 1);
    assert.equal(m.leadTimeSeconds, 60);
    assert.equal(m.changeFailureRate, 0.5);
  });
});

describe("dora-exporter routes", () => {
  let pool: FakePool;

  beforeEach(() => {
    pool = new FakePool();
  });

  function app() {
    const fastify = Fastify();
    fastify.setErrorHandler(errorHandler);
    registerDoraRoutes(fastify, pool);
    return fastify;
  }

  async function postDeployment(
    fastify: ReturnType<typeof app>,
    body: Record<string, unknown>,
  ) {
    const res = await fastify.inject({ method: "POST", url: "/v1/deployments", payload: body });
    assert.equal(res.statusCode, 201, res.body);
    return JSON.parse(res.body) as { id: string };
  }

  async function postIncident(fastify: ReturnType<typeof app>, body: Record<string, unknown>) {
    const res = await fastify.inject({ method: "POST", url: "/v1/incidents", payload: body });
    assert.equal(res.statusCode, 201, res.body);
    return JSON.parse(res.body) as { id: string; resolvedAt: string | null };
  }

  async function getDora(fastify: ReturnType<typeof app>) {
    const res = await fastify.inject({ method: "GET", url: "/v1/dora" });
    assert.equal(res.statusCode, 200, res.body);
    return JSON.parse(res.body) as {
      deployFrequencyPerDay: number;
      leadTimeSeconds: number;
      changeFailureRate: number;
      timeToRestoreSeconds: number;
      deployments: number;
      incidents: number;
    };
  }

  it("empty tables: GET /v1/dora is all zeros", async () => {
    const fastify = app();
    assert.deepEqual(await getDora(fastify), {
      deployFrequencyPerDay: 0,
      leadTimeSeconds: 0,
      changeFailureRate: 0,
      timeToRestoreSeconds: 0,
      deployments: 0,
      incidents: 0,
    });
    await fastify.close();
  });

  it("recorded deployments + incidents compute frequency / lead time / CFR / restore", async () => {
    const fastify = app();
    // Hand-computed expectations:
    // - successes: 120s (1h ago), 180s (2h ago), 600s (48h ago, too old
    //   for frequency but counts for lead-time median).
    //   frequency = 2 (only the two recent successes finished < 24h ago).
    //   lead-time median = median(120, 180, 600) = 180.
    // - failures: 1 of 4 deployments -> CFR = 0.25.
    // - incidents: resolved after 300s and after 600s -> restore median
    //   = (300 + 600) / 2 = 450. One incident left unresolved (excluded).
    await postDeployment(fastify, {
      service: "control-api",
      commit: "aaa111",
      status: "success",
      startedAt: iso(-3600_000),
      finishedAt: iso(-3600_000 + 120_000),
    });
    await postDeployment(fastify, {
      service: "control-api",
      commit: "bbb222",
      status: "success",
      startedAt: iso(-7200_000),
      finishedAt: iso(-7200_000 + 180_000),
    });
    await postDeployment(fastify, {
      service: "control-api",
      commit: "ccc333",
      status: "success",
      startedAt: iso(-48 * 3600_000),
      finishedAt: iso(-48 * 3600_000 + 600_000),
    });
    await postDeployment(fastify, {
      service: "control-api",
      commit: "ddd444",
      status: "failure",
      startedAt: iso(-1800_000),
      finishedAt: iso(-1800_000 + 60_000),
    });
    const incident1 = await postIncident(fastify, {
      service: "control-api",
      title: "outage 1",
      startedAt: iso(-7200_000),
      resolvedAt: iso(-7200_000 + 300_000),
    });
    assert.ok(incident1.id);
    await postIncident(fastify, {
      service: "lead-ingest",
      title: "outage 2",
      startedAt: iso(-3600_000),
      resolvedAt: iso(-3600_000 + 600_000),
    });
    await postIncident(fastify, {
      service: "lead-ingest",
      title: "open incident",
      startedAt: iso(-1800_000),
    });

    const metrics = await getDora(fastify);
    assert.equal(metrics.deployFrequencyPerDay, 2);
    assert.equal(metrics.leadTimeSeconds, 180);
    assert.equal(metrics.changeFailureRate, 0.25);
    assert.equal(metrics.timeToRestoreSeconds, 450);
    assert.equal(metrics.deployments, 4);
    assert.equal(metrics.incidents, 3);
    await fastify.close();
  });

  it("record + resolve incident feeds time-to-restore; resolve twice is 400", async () => {
    const fastify = app();
    const incident = await postIncident(fastify, {
      service: "billing-meter",
      title: "ledger stuck",
      startedAt: iso(-3600_000),
    });
    assert.equal(incident.resolvedAt, null);

    const resolved = await fastify.inject({
      method: "POST",
      url: `/v1/incidents/${incident.id}/resolve`,
      payload: { resolvedAt: iso(-3600_000 + 240_000) },
    });
    assert.equal(resolved.statusCode, 200, resolved.body);
    assert.equal(JSON.parse(resolved.body).resolvedAt, iso(-3600_000 + 240_000));

    const metrics = await getDora(fastify);
    assert.equal(metrics.timeToRestoreSeconds, 240);
    assert.equal(metrics.incidents, 1);

    const again = await fastify.inject({
      method: "POST",
      url: `/v1/incidents/${incident.id}/resolve`,
      payload: { resolvedAt: iso(-3600_000 + 300_000) },
    });
    assert.equal(again.statusCode, 400);
    await fastify.close();
  });

  it("resolve on an unknown incident is 404", async () => {
    const fastify = app();
    const res = await fastify.inject({
      method: "POST",
      url: "/v1/incidents/does-not-exist/resolve",
      payload: { resolvedAt: new Date().toISOString() },
    });
    assert.equal(res.statusCode, 404);
    await fastify.close();
  });

  it("bad deployment/incident bodies are 400", async () => {
    const fastify = app();
    const badStatus = await fastify.inject({
      method: "POST",
      url: "/v1/deployments",
      payload: {
        service: "x",
        commit: "abc",
        status: "pending",
        startedAt: iso(-1000),
        finishedAt: iso(0),
      },
    });
    assert.equal(badStatus.statusCode, 400);
    const badDate = await fastify.inject({
      method: "POST",
      url: "/v1/deployments",
      payload: {
        service: "x",
        commit: "abc",
        status: "success",
        startedAt: "not-a-date",
        finishedAt: iso(0),
      },
    });
    assert.equal(badDate.statusCode, 400);
    const badIncident = await fastify.inject({
      method: "POST",
      url: "/v1/incidents",
      payload: { service: "x", title: "", startedAt: iso(-1000) },
    });
    assert.equal(badIncident.statusCode, 400);
    const badResolve = await fastify.inject({
      method: "POST",
      url: "/v1/incidents/whatever/resolve",
      payload: { resolvedAt: "nope" },
    });
    assert.equal(badResolve.statusCode, 400);
    await fastify.close();
  });

  it("/metrics contains all six dora_* series with numbers", async () => {
    const fastify = app();
    await postDeployment(fastify, {
      service: "control-api",
      commit: "aaa111",
      status: "success",
      startedAt: iso(-3600_000),
      finishedAt: iso(-3600_000 + 120_000),
    });
    await postIncident(fastify, {
      service: "control-api",
      title: "t",
      startedAt: iso(-3600_000),
      resolvedAt: iso(-3600_000 + 60_000),
    });
    const res = await fastify.inject({ method: "GET", url: "/metrics" });
    assert.equal(res.statusCode, 200);
    assert.match(res.headers["content-type"] as string, /text\/plain/);
    for (const series of [
      "dora_deployment_frequency",
      "dora_lead_time_seconds",
      "dora_change_failure_rate",
      "dora_time_to_restore_seconds",
      "dora_deployments_total",
      "dora_incidents_total",
    ]) {
      assert.match(res.body, new RegExp(`^${series} [0-9.]+$`, "m"), `missing ${series}`);
    }
    assert.match(res.body, /^dora_deployment_frequency 1$/m);
    assert.match(res.body, /^dora_lead_time_seconds 120$/m);
    assert.match(res.body, /^dora_deployments_total 1$/m);
    assert.match(res.body, /^dora_incidents_total 1$/m);
    await fastify.close();
  });

  it("/healthz is 200 and /readyz is 200 with a working pool", async () => {
    const fastify = app();
    assert.equal((await fastify.inject({ method: "GET", url: "/healthz" })).statusCode, 200);
    assert.equal((await fastify.inject({ method: "GET", url: "/readyz" })).statusCode, 200);
    await fastify.close();
  });
});

describe("jenkins poller (best-effort)", () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("no-op when JENKINS_URL is unset (never fetches)", async () => {
    let fetched = false;
    globalThis.fetch = (async () => {
      fetched = true;
      throw new Error("must not fetch");
    }) as unknown as typeof fetch;
    const poller = createJenkinsPoller({
      recordDeployment: async () => {
        throw new Error("must not record");
      },
    });
    assert.deepEqual(await poller.pollOnce(), { recorded: 0 });
    assert.equal(fetched, false);
  });

  it("unreachable Jenkins logs and returns 0, never throws", async () => {
    globalThis.fetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const poller = createJenkinsPoller({
      jenkinsUrl: "http://jenkins:8080",
      recordDeployment: async () => {
        throw new Error("must not record");
      },
    });
    assert.deepEqual(await poller.pollOnce(), { recorded: 0 });
  });

  it("records each latest build once; a second poll records nothing", async () => {
    const recorded: RecordDeploymentInput[] = [];
    globalThis.fetch = (async () => {
      return {
        ok: true,
        json: async () => ({
          jobs: [
            {
              name: "control-api",
              lastBuild: { number: 7, result: "SUCCESS", timestamp: 1700000000000, duration: 120000 },
            },
            {
              name: "lead-ingest",
              lastBuild: { number: 3, result: "FAILURE", timestamp: 1700000100000, duration: 60000 },
            },
            { name: "aborted-job", lastBuild: { number: 1, result: "ABORTED", timestamp: 1, duration: 1 } },
            { name: "no-build-yet", lastBuild: null },
          ],
        }),
      };
    }) as unknown as typeof fetch;
    const poller = createJenkinsPoller({
      jenkinsUrl: "http://jenkins:8080",
      recordDeployment: async (input) => {
        recorded.push(input);
      },
    });
    assert.deepEqual(await poller.pollOnce(), { recorded: 2 });
    assert.equal(recorded.length, 2);
    assert.equal(recorded[0].service, "control-api");
    assert.equal(recorded[0].status, "success");
    assert.equal(recorded[0].startedAt, new Date(1700000000000).toISOString());
    assert.equal(recorded[0].finishedAt, new Date(1700000120000).toISOString());
    assert.equal(recorded[0].commit, null);
    assert.equal(recorded[1].status, "failure");
    assert.deepEqual(await poller.pollOnce(), { recorded: 0 });
    assert.equal(recorded.length, 2);
  });
});
