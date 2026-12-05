// POC #1 — UNIT test (Agent A): docker-compose.yml static validation.
// Runnable with plain `node --test` (no Docker needed in the VM).
// Needs js-yaml, installed OUTSIDE poc1 so it never lands in an image:
//   mkdir -p /tmp/poc1-validate && cd /tmp/poc1-validate && npm install js-yaml
// then run:  node --test scripts/validate-compose.test.mjs
// (The test also falls back to /tmp/poc1-validate/node_modules/js-yaml.)
// On the Mac, `docker compose config -q` is the additional live check
// (see the INTEGRATION note in the report / README).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let yaml;
try {
  yaml = require('js-yaml');
} catch {
  try {
    yaml = require('/tmp/poc1-validate/node_modules/js-yaml');
  } catch {
    throw new Error(
      'js-yaml not found. Install it outside poc1: mkdir -p /tmp/poc1-validate && cd /tmp/poc1-validate && npm install js-yaml',
    );
  }
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const compose = yaml.load(readFileSync(join(root, 'docker-compose.yml'), 'utf8'));

// CONTRACT.md ports table: 4 infra + 9 app = 13 services total.
// (The task brief said "12 / 8 app" but named all nine app services;
// CONTRACT.md is authoritative — see the note in docker-compose.yml.)
const EXPECTED = {
  postgres: { image: 'postgres:16', port: 5432 },
  redis: { image: 'redis:7', port: 6379 },
  nats: { image: 'nats:2', ports: [4222, 8222] },
  jenkins: { image: 'jenkins/jenkins:lts', port: 8080 },
  'control-api': { port: 3000 },
  'lead-ingest': { port: 3001 },
  'contact-crm': { port: 3002 },
  'workflow-engine': { port: 3003 },
  'messaging-dispatcher': { port: 3004 },
  'carrier-simulator': { port: 3005 },
  'calendar-svc': { port: 3006 },
  'billing-meter': { port: 3007 },
  'dora-exporter': { port: 3008 },
};

const APP_SERVICES = [
  'control-api', 'lead-ingest', 'contact-crm', 'workflow-engine',
  'messaging-dispatcher', 'carrier-simulator', 'calendar-svc',
  'billing-meter', 'dora-exporter',
];

const CONTRACT_ENV = [
  'DATABASE_URL', 'REDIS_URL', 'NATS_URL', 'TOKEN_SECRET',
  'CONTROL_API_URL', 'CONTACT_CRM_URL', 'DISPATCHER_URL', 'CARRIER_URL',
  'BILLING_URL', 'CALENDAR_URL', 'DORA_URL', 'DEMO_WAIT_SECONDS', 'PORT',
];

function hostPorts(svc) {
  return (svc.ports ?? []).map((p) => Number(String(p).split(':')[0]));
}

function envNames(svc) {
  const env = svc.environment ?? {};
  if (Array.isArray(env)) return env.map((e) => String(e).split('=')[0]);
  return Object.keys(env);
}

test('compose has exactly the 13 services from CONTRACT.md', () => {
  assert.deepEqual(Object.keys(compose.services).sort(), Object.keys(EXPECTED).sort());
});

test('infra images and ports match CONTRACT.md', () => {
  for (const [name, want] of Object.entries(EXPECTED)) {
    const svc = compose.services[name];
    if (want.image) assert.equal(svc.image, want.image, `${name} image`);
    if (want.port) assert.ok(hostPorts(svc).includes(want.port), `${name} port ${want.port}`);
    if (want.ports) for (const p of want.ports) assert.ok(hostPorts(svc).includes(p), `${name} port ${p}`);
  }
});

test('nats runs JetStream with -js -m 8222', () => {
  const cmd = compose.services.nats.command;
  assert.ok(Array.isArray(cmd) && cmd.includes('-js') && cmd.includes('-m') && cmd.includes('8222'));
});

test('postgres has pg_isready healthcheck and a volume; migrations mounted', () => {
  const pg = compose.services.postgres;
  assert.match(JSON.stringify(pg.healthcheck), /pg_isready/);
  assert.ok(pg.volumes.some((v) => String(v).includes('pgdata')));
  assert.ok(pg.volumes.some((v) => String(v).includes('docker-entrypoint-initdb.d')));
});

test('redis and jenkins have healthchecks', () => {
  assert.match(JSON.stringify(compose.services.redis.healthcheck), /redis-cli/);
  assert.match(JSON.stringify(compose.services.jenkins.healthcheck), /8080/);
});

test('app services build from ./services/<name> and share one network', () => {
  for (const name of APP_SERVICES) {
    const svc = compose.services[name];
    assert.equal(svc.build?.context, '.', `${name} build context`);
    assert.equal(svc.build?.dockerfile, `services/${name}/Dockerfile`, `${name} dockerfile`);
    assert.deepEqual(svc.networks, ['poc1'], `${name} network`);
  }
  assert.ok(compose.networks?.poc1, 'poc1 network defined');
});

test('app services depend on healthy postgres/redis and started nats', () => {
  // NATS is service_started, NOT service_healthy: plain nats:2 is a scratch
  // image with no wget/curl, so a health-gated dependency would never start.
  for (const name of APP_SERVICES) {
    const dep = compose.services[name].depends_on;
    assert.equal(dep?.postgres?.condition, 'service_healthy', `${name} -> postgres`);
    assert.equal(dep?.redis?.condition, 'service_healthy', `${name} -> redis`);
    assert.equal(dep?.nats?.condition, 'service_started', `${name} -> nats`);
  }
});

test('app services carry every CONTRACT.md env var name', () => {
  for (const name of APP_SERVICES) {
    const names = envNames(compose.services[name]);
    for (const v of CONTRACT_ENV) assert.ok(names.includes(v), `${name} missing ${v}`);
  }
});

test('PG_SCHEMA matches CONTRACT.md per service', () => {
  const want = {
    'control-api': 'control', 'contact-crm': 'crm', 'workflow-engine': 'workflow',
    'calendar-svc': 'calendar', 'billing-meter': 'billing', 'dora-exporter': 'dora',
  };
  for (const [name, schema] of Object.entries(want)) {
    assert.match(String(compose.services[name].environment.PG_SCHEMA), new RegExp(`^${schema}$`), name);
  }
  for (const name of ['lead-ingest', 'messaging-dispatcher', 'carrier-simulator']) {
    assert.ok(!('PG_SCHEMA' in (compose.services[name].environment ?? {})), `${name} has no PG_SCHEMA`);
  }
});

test('jenkins mounts docker.sock (builds) — known risk, documented', () => {
  const vols = compose.services.jenkins.volumes.map(String);
  assert.ok(vols.some((v) => v.includes('/var/run/docker.sock')), 'docker.sock mount present');
  assert.ok(vols.some((v) => v.includes('jenkins_home')), 'jenkins_home volume present');
});

test('no prometheus/grafana or Phase 2-4 services present', () => {
  for (const banned of ['prometheus', 'grafana', 'k3d', 'canary']) {
    assert.ok(!(banned in compose.services), `${banned} must not be present`);
  }
});
