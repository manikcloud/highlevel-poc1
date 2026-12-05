# POC #1 — Build Rules + Checklist (coordinator-owned)

Scope: **Phase 0 + Phase 1 only**, per the LLD page (`poc-1-lld-scope-and-containers`).
Phase 0: PostgreSQL 16, Redis 7, NATS JetStream, Jenkins (`jenkins/jenkins:lts`).
Phase 1 services: control-api, lead-ingest, contact-crm, workflow-engine,
messaging-dispatcher, carrier-simulator, calendar-svc, billing-meter, dora-exporter.
NOT in this run (Phases 2–4): k3d/Helm, Prometheus/Grafana, canary deploys,
multi-region, real SMS/WhatsApp, Stripe, product UI, production-scale claims.

## Standing rules (from the founder)

1. **Parallel subagents, one coordinator.** Each subagent touches ONLY its own
   files (see Ownership below). No overlapping files. Coordinator integrates.
2. **Rules + checklist BEFORE building** — this file. Follow it on every build.
3. **Three test rungs, alongside the work:**
   - UNIT — isolated functions, with in-memory fakes (no Docker needed in VM).
   - INTEGRATION/E2E — handlers + store paths + boundaries (compose scripts
     that run on the user's Mac; plus contract tests in-VM where possible).
   - ATTACKER — self-attack at the end (separate agent, points-only report).
4. **Done is never accepted at face value.** After building, a self-attack pass
   reports POINTS ONLY first (no silent fixing). Fixes land only after the
   founder's word.
5. **Plug-and-play, no breakage.** Same module shape, same endpoints, same
   gating. A change that breaks an unrelated service is not done.
6. **Build exactly what the LLD states. No extra scope.** Local only until the
   user taps it. No deploy, no GitHub push, no public posting.
7. **No GitHub Actions.** CI/CD is Jenkins only.
8. **Per-tenant isolation is the core:** `locationId` on every row and every
   query; per-location token bucket 100 req/10s (mirrors HighLevel's public
   limit); cross-tenant test in every service's suite.
9. **DORA is measured, not asserted:** dora-exporter reads Jenkins + Git +
   incident table and computes deploy frequency, lead time, change failure
   rate, time to restore.
10. **No real SMS/email.** Carrier-simulator only. No secrets in code; env
    vars only; `.env.example` carries dummy values.
11. **Stack:** Node.js 20+ (Docker image `node:24-alpine`), TypeScript with
    **erasable syntax only** (no enums, no parameter properties, no
    namespaces — Node 24 runs `.ts` directly, no build step), Fastify 5,
    `node:test` + `node:assert` (no other test framework).
12. **One Dockerfile per service, same shape** (only the service name differs).

## Environment facts (verified by coordinator, 2026-12-05)

- VM has Node v24.22.1, npm 10.9.4, npm registry reachable.
- VM has **NO Docker / podman / kubectl / psql / redis-cli**. Live
  `docker compose up` CANNOT be verified in this VM. Unit tests must pass
  in-VM with fakes; compose-based integration is verified by static checks
  here and runs on the user's Mac (documented in README with exact commands).
- Do NOT claim `docker compose up` was run here. Report it as unverified here.

## Runtime rules (2026-12-05 — contact-crm `npm run dev` failure; supersedes the tsx-era tsconfig rule)
- NO tsx anywhere. Dev runs on Node native: `node --watch src/index.ts`
  (Node 22.18+ / 24; type stripping is built in). No tsx dependency in any package.json.
- NEVER `import { Pool } from "pg"` (or any value import from "pg"). The only
  pg import in the repo is in `packages/common/src/db.ts`, via createRequire:
  `const require = createRequire(import.meta.url); const { Pool } = require("pg") as typeof import("pg");`
  Reason: with `moduleResolution: NodeNext`, tsx could resolve the pg import to
  the types-only @types/pg stub (ERR_MODULE_NOT_FOUND). createRequire always
  loads the real driver. Services never import "pg" directly — they use
  getPool() from @poc1/common and local structural PoolLike types.
- Service tsconfigs stay plain `{"extends": "../../tsconfig.base.json", "include": [...]}` (NodeNext, from the base). No per-service module/moduleResolution override.
- Every service package.json has scripts: `dev` (`node --watch src/index.ts`), `test` (`node --test test/*.test.ts`), `typecheck` (`tsc --noEmit -p tsconfig.json`).

## Ownership (no overlaps)

| Agent | Owns (only) |
|---|---|
| A — infra | `docker-compose.yml`, `.env.example`, `.dockerignore`, `db/migrations/*.sql`, `jenkins/Jenkinsfile`, `scripts/wait-for.sh` |
| B — common | `tsconfig.base.json`, `packages/common/**` |
| C — ingest+crm | `services/lead-ingest/**`, `services/contact-crm/**` |
| D — workflow+dispatch | `services/workflow-engine/**`, `services/messaging-dispatcher/**` |
| E — carrier+cal+bill | `services/carrier-simulator/**`, `services/calendar-svc/**`, `services/billing-meter/**` |
| F — control+dora | `services/control-api/**`, `services/dora-exporter/**` |
| G — integration | `tests/**`, `scripts/e2e.sh`, `scripts/seed.sh`, `poc1/TEST-REPORT.md` |
| H — attacker | `poc1/ATTACK-REPORT.md`, `tests/attack/**` (probe scripts only, NO source fixes) |
| Coordinator | `RULES.md`, `CONTRACT.md`, `README.md`, `BUILD-LOG.md` |

Each service is standalone (own `package.json`, own lockfile, `file:../../packages/common`
dependency on `@poc1/common`). No root workspace, no shared lockfile — this is
what makes parallel work safe.

## Per-agent done checklist (every build agent must complete and report)

- [ ] Only my owned files were created/changed.
- [ ] No `import ... from "pg"` anywhere except common/src/db.ts (createRequire); dev script is `node --watch src/index.ts` (no tsx).
- [ ] `npm install` runs clean in each of my services (in-VM).
- [ ] `npm test` passes in each of my services (in-VM, fakes only, no Docker).
- [ ] Every endpoint from CONTRACT.md implemented; no extra endpoints.
- [ ] Every DB query carries `location_id`; cross-tenant test present and passing.
- [ ] `/healthz`, `/readyz`, `/metrics` present (except carrier-simulator: `/healthz` only + `/inbox`).
- [ ] JSON logs carry `locationId` + `traceId` where applicable.
- [ ] No secrets in code; config from env only.
- [ ] Report back: files created, test command + pass/fail counts, what is NOT done.
