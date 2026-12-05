# POC #1 — Build Log (coordinator-owned)

## 2026-12-05 — Rules, contract, Wave 1
- RULES.md + CONTRACT.md written. Ports: postgres 5432, redis 6379, nats 4222/8222,
  jenkins 8080, services 3000–3008. NATS subjects, 6 DB schemas, auth model
  (JWT + control-api /internal/verify), DORA targets.
- Agent B (@poc1/common): done. Typecheck clean, 15/15 tests pass (in-VM fakes).
  8 self-attack notes recorded points-only (see final ATTACK-REPORT.md later).
- Agent A (infra): done. 11/11 compose validation tests pass; 6 migrations run
  twice each against real Postgres (PGlite), 15 tables, 6 UNIQUE constraints.
  Live `docker compose up` NOT run anywhere (no Docker in VM) — Mac run pending.

## 2026-12-05 — Delivery mode change: step-by-step in chat, user builds on Mac
- User builds in VS Code on his Mac in his own folder. One step at a time in
  chat; each step verified by 2 checkers BEFORE handover; next step only after
  the user confirms the previous step ran.
- Step numbering (user): Step 1 = folder + Docker + Node (done, user confirmed).
  Step 2 = Phase 0 docker-compose.yml (this file's steps/step-02/).
- Honest timeline: Phase 0+1 core demo in a couple of hours is realistic; the
  full POC (Phases 0–4) is not — a few focused sessions.

## 2026-12-05 — Step 2 verification round 1: BOTH CHECKERS FAILED
- Checker 2 (LLD continuity) FAIL: 2 blockers + 4 should-fix + 3 notes.
  Root causes: staging file drifted from Agent A's root compose (volumes/network
  naming, Jenkins wizard flag, NATS healthcheck, migrations mount, env form,
  port 50000, redis persistence, wording).
- Checker 1 (Mac/Docker compat) FAIL: two issues, but its full report text never
  reached the coordinator (only the verdict in subagent.list). Treated as
  unknown — a fresh full re-verification was ordered instead of assuming.
- Fixes applied (coordinator, staging files steps/step-02/ + root compose):
  - Explicit network poc1 {name: poc1} + named volumes poc1-pgdata /
    poc1-redisdata / poc1-jenkins-home in BOTH files.
  - Jenkins wizard stays ON: JAVA_OPTS runSetupWizard=false REMOVED from root
    compose; healthcheck start_period 60s + retries 12 in both files.
  - NATS healthcheck REMOVED from step file (scratch image, no shell); host-side
    :8222/jsz JetStream proof added to STEP-02.md; expect nats "running".
  - Postgres mounts ./db/migrations in step file; STEP-02.md states Step 3
    creates schemas via `docker compose down -v && docker compose up -d`.
  - Env vars in ${VAR:-default} form everywhere; "What comes next" reworded;
    "full POC (Phases 0–4)"; port lists include 4222/8222/8080/50000.
  - Parent pins applied: NATS image `nats:2.10` (was nats:2); Jenkins port
    50000:50000 re-added (parent explicitly requires it); CONTRACT.md Jenkins
    row updated to "8080 (UI), 50000 (agent)".
  - Redis persistence (--appendonly + redisdata) added to root compose too.
  - Staging dir renamed steps/step-01 → steps/step-02 (user numbering).
- Re-verification round 2 spawned (fresh full pass, both checkers). Handover of
  Step 2 waits for PASS from both.
- Checker 1 round-1 report arrived late (after round 2 was spawned): FAIL.
  Two issues, both still open in the round-2 files and queued for the fix pass
  after round 2 lands: (1) BLOCKER — NATS JetStream has no `-sd` flag, so the
  default store_dir /tmp/nats/jetstream wipes stream data on recreate, breaking
  at-least-once replay; fix is `-sd /data` + a natsdata volume (the round-1
  file HAD the volume but no -sd; the current file has neither — both must be
  added); (2) SHOULD-FIX — Jenkins healthcheck needs start_period 120s +
  retries 30 (first boot commonly 2–4 min; current 60s/12 = ~3 min is
  borderline). Notes recorded, not blockers: docker.sock mount is unusable
  as-is (jenkins image has no Docker CLI; Jenkins runs as uid 1000 vs
  root-owned socket) — flag for the CI step; floating major tags drift over
  time (acceptable for a POC; nats is now pinned 2.10). Verified clean in
  round 1: YAML valid, all four tags ship arm64, pg_isready/redis-cli/curl
  present in-image, ports conflict-free on macOS, /varz returns JSON,
  initialAdminPassword path correct, resource ask sane.

## 2026-12-05 — Step 2 done on user's Mac; Step 3 done
- Step 2: user confirmed all 4 Phase 0 containers running. Step 2 fixes
  (NATS `-sd /data` + natsdata volume; Jenkins start_period 120s + retries 30)
  were applied to the staging/root files AFTER the user ran the pre-patch file
  — the NATS patch must be applied to his live docker-compose.yml before any
  stream data exists (Step 4 opens with it).
- Step 3 (lead-ingest skeleton): user confirmed passed — /health postgres ok,
  redis ok, nats ok; POST /v1/locations/loc_123/leads returned 201 with
  leadId lead_1796504277155, status received. DEVIATION: LLD-2 specified 202 +
  contactId; actual is 201 + leadId. Step 4 is designed against the actual shape.

## 2026-12-05 — Step 4 staged (contact-crm), VM-verified, awaiting checkers
- contact-crm: event-driven NATS consumer (lead.created) + Postgres upsert with
  per-location dedupe; read API GET by id / leadId / email / phone.
- Deviations from LLD (documented in STEP-04.md): NOT synchronously called by
  lead-ingest over HTTP (event-driven instead); added crm.contact_leads mapping
  table (location_id, lead_id) PK -> contact_id, written in the same transaction
  as the upsert, so at-least-once redelivery is a no-op.
- SCHEMA FIX (found during Step 4 VM verification): location/agency ids are
  STRING ids (loc_123), not UUIDs. All migrations + CONTRACT.md changed:
  location_id/agency_id uuid -> text; control.agencies.id / control.locations.id
  uuid PK -> text PK. Root 002_crm.sql also gained the contact_leads table
  (was missing there) and now diff-identical to the step-04 copy.
- VM verification (scratch /tmp/step4-test): typecheck clean; unit tests
  14/14 pass (normalize 4 + dedupe 7 + routes 3); all 6 migrations run + re-run
  against real Postgres (PGlite, 16 tables); dup-email 23505, cross-location
  same email OK, upsert same id, dup lead mapping 23505 — all confirmed.
- Step 4 files: poc1/steps/step-04/ (STEP-04.md, compose-block.txt,
  db/migrations/002_crm.sql, peek-lead-created.mjs, services/contact-crm/*).
- Open risks: (1) control-api does not exist yet — GET endpoints 401 until it
  lands; consumer + psql proof is the graded path. (2) JetStream vs core publish
  interop — diagnose via :8222/jsz + peek script if the contact never appears.
- Checker 2 (continuity) FAIL, fixed in the same pass: §5 GET expected 200 but
  provably 401 until control-api lands (now expected-401 + LEAD_ID capture +
  Done restated to healthz/readyz + 201s + psql proofs); /jsz diagnostic now
  uses ?streams=true; §0 shows old → new + pre-edit checks; §4 replace-if-exists
  + stream created/exists notes; §2 Redis-idempotency warning; CONTRACT.md
  updated to Step 4 reality (201 + leadId, event-driven, contact_leads in schema,
  GET /contacts/lead/:leadId added, POST /contacts + POST /timeline deferred).
- Forward notes: (a) durable-consumer name is derived from the subject only
  (poc1-lead-created) — workflow-engine also consumes lead.created, so its
  durable MUST include the service name or the two services become competing
  consumers. (b) RULES.md:66 "No root workspace, no shared lockfile" is
  contradicted by Step 3's actual Node workspace shape — recorded, not changed
  in Step 4; Step 4 follows Step 3's actual shape.
- tsx fix (2026-12-05, user-reported): `npm run dev` in contact-crm crashed
  with `ERR_MODULE_NOT_FOUND .../@types/pg/index.js` (tsx + NodeNext resolving
  the `pg` import via @poc1/common/src/db.ts to the types-only @types stub).
  Fix: both service tsconfigs get `module ESNext, moduleResolution bundler,
  types node` + clean reinstall from repo root. VM verification (fresh scratch,
  clean install): effective config esnext/bundler/node; typecheck clean
  (contact-crm AND common); 14/14 unit tests pass; tsx boot passes imports and
  fails only on NATS connect (no infra); `pg` resolves to the real driver
  (Pool is function); clean install hoists @types/pg to root (no nested copy).
  HONEST CAVEAT: the exact error did NOT reproduce in the VM in 3 variants
  (pg 8.23.1 + tsx 4.23.15, pg 8.23.1 + tsx 4.19.4, pg 8.13.3 no-exports +
  tsx latest, all NodeNext) — so the fix's effect on the user's exact instance
  is not directly proven here; the fix removes the implicated resolution path
  and the reinstall removes the nested @types/pg layout in the error path. If
  it persists on his Mac, next step is his lockfile (pg/tsx versions) + layout.
  RULES.md now carries the service-tsconfig rule so Step 5 (workflow-engine)
  and every future service ship with the override from the start.
- Step 4 handover waits for PASS from both checkers, then user confirmation
  before Step 5 (carrier-simulator next per LLD Phase 1 order; control-api
  order to clarify with the user/parent at Step 5).

## 2026-12-05 — APPROACH CHANGE (user): full build in VM, deliver a ZIP
- Step-by-step chat delivery STOPPED. The coordinator now builds the ENTIRE
  POC #1 (Phase 0+1) in the VM and delivers a ZIP:
  `files/highlevel-poc1.zip` (no node_modules, no .git).
- pg fix (user's order, supersedes the tsx-era tsconfig-bundler workaround):
  NO `import { Pool } from "pg"` anywhere — `packages/common/src/db.ts` loads
  pg via createRequire (`const { Pool } = require("pg") as typeof import("pg")`).
  NO tsx anywhere — dev is Node native `node --watch src/index.ts`
  (Node 22.18+/24). Service tsconfigs are plain extends of the base (NodeNext).
  RULES.md updated (Runtime rules section); contact-crm tsconfig reverted.
- Canonical service code now lives at `services/<name>/` (contact-crm copied
  from steps/step-04 staging, tsconfig reverted, dev script added). `steps/`
  is coordinator staging only and is EXCLUDED from the ZIP. Root package.json
  (workspaces) created.
- Build split across 4 builder subagents (C: lead-ingest; D: workflow-engine +
  messaging-dispatcher; E: carrier-simulator + calendar-svc + billing-meter;
  F: control-api + dora-exporter), then 4 tester subagents (unit, integration/
  E2E, attacker, Mac/Docker compat). ZIP only after all testers pass.
- Agent C (lead-ingest) DONE 2026-12-05: 23/23 tests pass (201+envelope, 429 on
  101st, idempotency replay same leadId + 1 publish, 400/401/403, /readyz 503
  on redis failure). JetStream check: common publish IS JetStream-backed.
  BLOCKER found by C (my own edits): common/src/nats.ts `const opts =
  consumerOpts()` redeclared the subscribe `opts` param (SyntaxError at load)
  + db.ts `Pool` used as a type (TS2749). BOTH FIXED by coordinator:
  inner var renamed to consumerOptions; added `type Pool =
  import("pg").Pool`. Verified after fix: typecheck clean (common, lead-ingest,
  contact-crm); tests common 15/15, lead-ingest 23/23, contact-crm 21/21.
  Also exported createNatsClient from common/src/index.ts (C's secondary gap:
  tests could not wrap a fake JetStream client through the real wrapper).
  /tmp was 100% full (512M tmpfs, other agents' scratch) — old scratch dirs
  removed; now 21% used.
- Agent E (carrier-simulator + calendar-svc + billing-meter) DONE 2026-12-05:
  27/27 tests pass (carrier 11, calendar 9, billing 7). Boot smoke: carrier
  /healthz 200 + /send delivered + inbox; billing /readyz 503 without Postgres
  (expected); calendar fails only on NATS connect (no NATS in VM). E's reported
  common blocker (nats.ts opts redeclare + db.ts TS2749) was ALREADY FIXED by
  the coordinator before E's report landed — coordinator re-verified E's three
  services against the fixed repo common: typecheck clean x3, tests 11/11,
  9/9, 7/7. Notes: nats@2.29.3 prints a "Package moved, use
  @nats-io/transport-node" warning on install (all nats services; left as-is);
  carrier failure split ~10% rate_limited; wallet with no entries returns 1000.
- Agent D (workflow-engine + messaging-dispatcher) DONE 2026-12-05: 31/31
  tests pass (workflow 15, dispatcher 16). Coordinator re-verified against the
  fixed repo common: typecheck clean x2, tests 15/15, 16/16.
- GAP FOUND BY D (fix agent spawned): dispatcher contact lookup will 401 live
  (contact-crm needs a location token; no service-to-service credential in the
  contract). Fix: workflow-engine must put `to` in the message.send.requested
  envelope (step.to ?? contact phone/email by channel); dispatcher already has
  the envelope-`to` fallback. Other D notes: DLQ replay has no locationId
  (operator route, documented); move_pipeline is a direct qualified UPDATE on
  crm.contacts; second wait reuses DEMO_WAIT_SECONDS; workflow = 1+3 retries,
  dispatcher = 3 attempts; billing type for whatsapp sent as "whatsapp"
  (unverified); scheduler defines a local SchedulerRedis extension (common's
  RedisClientLike lacks zrangebyscore/zrem) — no common change.
- `to` fix DONE 2026-12-05: workflow-engine send steps now include `to` in
  message.send.requested (step.to ?? contact phone/email via new
  findContactAddress; no-address step fails via retry/DLQ with no sent_actions
  row). Tests 17/17 (15 + 2 new), typecheck clean. FOLLOW-UP spawned: the
  review SMS in consumer.ts handleAppointmentCompleted publishes with no `to`
  — same treatment needed (contact phone via resolveSendTo).
- Review-SMS `to` fix DONE 2026-12-05: resolveSendTo() exported + generalized
  (pool, locationId, contactId, channel, explicitTo?); handleAppointmentCompleted
  resolves the contact phone before the sent_actions row and includes `to` in
  the review-SMS envelope; no-phone contact throws (redelivery, no row, no
  publish). Tests 18/18 (17 + 1 new), typecheck clean. Coordinator re-verified:
  workflow-engine 18/18, messaging-dispatcher 16/16 (unchanged, regression).
- Agent F (control-api + dora-exporter) DONE 2026-12-05: 25/25 tests pass
  (control-api 12, dora-exporter 13). Coordinator re-verified against the
  fixed repo common: typecheck clean x2, tests 12/12, 13/13. Boot smoke: both
  listen, /healthz 200, /readyz honestly 503 without Postgres.
- GAP FOUND BY F (fix agent spawned): company tokens cannot be stored —
  001_control.sql makes location_tokens.location_id NOT NULL + FK, but a
  company token has no location. F's workaround verifies company tokens by
  signature + agency-row-exists only (not individually revocable; unknown-jti
  company tokens not rejected). Fix: make location_id NULLABLE in 001 and
  store + verify ALL tokens via DB lookup. F's other notes: dora /metrics is
  hand-rolled (not via registerHealthRoutes — documented choice); resolve
  already-resolved → 400; deploy frequency uses finished_at trailing 24h.
- Step 4 Checker 1 (code) FAIL fixed in the same pass (see below); its
  re-verification is folded into the 4 testers. The 2 tsx-fix checkers were
  still running when the approach changed — their verdicts concern the
  superseded bundler workaround; fold in anything still relevant, do not wait.
- tsx checkers LANDED (both FAIL on the superseded fix — recorded, no action):
  Checker A: tsconfig mechanism disproven (`tsc --traceResolution` identical
  under NodeNext/bundler — pg resolves to @types/pg/index.d.mts in both);
  7 non-reproducing variants total; no dev script/pinned tsx in shipped files;
  lead-ingest tsconfig + root package.json missing. Checker B: same gaps plus
  handover blockers (workspace-shape contradiction, evidence must be captured
  BEFORE lockfile deletion, STEP-04.md vs fix, snippet not copy-pasteable).
  ALL of these are resolved by the new approach, not by patching the old one:
  createRequire (Node require level — TS traceResolution is irrelevant),
  node --watch (no tsx, dev script in every service package.json), root
  package.json with workspaces now exists, lead-ingest is being built by
  Agent C, step-by-step delivery (STEP-04.md) is replaced by the ZIP+README.
  The checkers' one durable lesson is kept: never claim a fix is proven until
  it is reproduced or verified on the user's exact install.

## 2026-12-05 — Step 4 Checker 1 (code) FAIL: 1 blocker + 6 should-fix + 5 notes, ALL FIXED
- [blocker] index.ts discarded the handler promise (`void handle(msg)`) so
  common acked before the upsert ran — fixed: `async (msg) => { await handle(msg); }`
  (async wrapper keeps the callback type Promise<void>).
- Orphan-mapping infinite recursion — fixed: DELETE the stale mapping in the
  SAME transaction and continue (no recurse). PGlite proved the orphan state
  is unreachable through normal SQL anyway (FK 23503 both directions).
- Three-way collision (email->A, phone->B) — fixed: new UnretryableLeadError;
  merge only when the email is unowned, else DLQ via the consumer (no silent
  overwrite, no 5x nak then silent drop). Merge UPDATE's own 23505 also DLQs.
- created/updated label race — fixed: label now from `(xmax = 0) AS inserted`
  on the upserts (PGlite: insert true / update false / same id confirmed).
- normalizeLeadEvent threw on null — fixed: null/non-object/array guard,
  per-field empty-string fallthrough, nested leadId, email lowercased+trimmed.
- FakePool now enforces UNIQUE on the merge UPDATE (23505) + DELETE mapping
  branch + `inserted` flags; 7 new tests (three-way DLQ, null/array normalize,
  empty-string fallthrough, email case, orphan recovery, bad-token 401,
  both-filters 400). Suite now 21 tests.
- streams.ts tolerates already-exists on add (concurrent boot). routes.ts 400
  when both email+phone filters. store.ts rejects both-null input + `?? null`
  on the phone-only branch. .dockerignore gained `**/test` (test files no
  longer ride into images). closePools NOT added (not exported by common;
  shutdown calls process.exit(0) right after — accepted as harmless).
- VM verification after fixes: typecheck clean, 21/21 tests pass, node boot
  passes imports (fails only on NATS connect, no infra), PGlite xmax + merge
  23505 + FK checks all green.

## Fix 4 — company token stored + revocable (2026-12-05, fix agent 18/19)

- Gap (found by Agent F): `001_control.sql` made `location_tokens.location_id`
  NOT NULL + FK, so a company token (no location) could not be stored; F's
  workaround verified company tokens by signature + agency-row-exists only —
  not individually revocable, unknown-jti company tokens not rejected.
- Fix: `location_id` nullable in 001 (FK kept); `POST /v1/agencies` stores the
  company-token row (locationId null, type "company"); `/internal/verify` is
  one unified path for both types (signature -> row by sha256(jti) -> exists,
  not revoked, type matches, location rules match -> 200; unknown jti -> 401,
  revoked -> 401); `authenticateCompanyToken` (mint/rotate auth) now also
  requires the company-token row to exist and be live, so revocation is not
  half-effective. `revokeTokenByHash` added to the store; no revoke endpoint
  added (none exists in the contract). Company verify returns
  `{type:"company", agencyId, locationId:null}`.
- Tests: 14/14 (was 12; +2 new — stored company token verifies + unknown-jti
  company token 401 on verify AND mint; revoked company token 401 on verify
  AND mint). Coordinator re-verified in a clean scratch: typecheck clean,
  14/14, 001 line confirmed nullable. Fix agent also ran 001+002 twice in
  PGlite: 7/7 (nullable, FK kept, NULL company row inserts, FK rejects bogus
  non-NULL location_id, revoked_at settable on a company row).
- Scratch caveat from the fix agent: first scratch carried nested
  `node_modules`, making npm prune oddly and boot fail with a bogus nats
  resolution error; rebuilt excluding nested node_modules and everything
  passed — a scratch artifact, not the fix.

## Test phase — 4 tester subagents (user order 2026-12-05 16:21 EST)

Spawned in parallel after all builders + fixes landed: (a) unit — full-repo
run; (b) integration/E2E — lead -> contact -> workflow -> dispatcher ->
carrier; (c) attacker/self-attack — cross-tenant, idempotency, DLQ, noisy
tenant, bad inputs (POINTS ONLY, no silent fixing); (d) Mac/Docker Desktop
compat — ports, volumes, Apple Silicon, docker-compose config. ZIP handover
only after all testers pass.

## Pending
- 4 tester subagents: results pending.
- ZIP assembly + README after all testers pass.
- Self-attack pass + ATTACK-REPORT.md (points only) — folded into the tester
  phase (attacker tester).
- NOT built yet: k3d/Helm manifests, Jenkins deploy pipeline execution,
  Prometheus/Grafana, chaos (Phase 4 beyond the dora-exporter service).


## v3 fixes (2026-12-05, after Mac run)
- NATS: subscribe() now uses deliverTo(createInbox()) — fixes 'push consumer requires deliver_subject'.
- Dockerfiles (all 9): RUN apk add --no-cache wget — compose healthcheck uses wget, node:24-alpine has none.
- Health route is /healthz + /readyz only, never /health — scripts fixed to use /healthz.
- Start scripts: only postgres/redis/nats/jenkins in Docker; app services run via npm on host with localhost env from .env.local; docker compose down -v clears stale NATS durable.


## v4 fix (2026-12-05)
- Root cause of postgres auth failure: Postgres init password and DATABASE_URL password did not match (volume persisted from an earlier run with a different password). Fix: explicit dev-only .env with POSTGRES_PASSWORD=pocpass AND matching DATABASE_URL, plus .env.local localhost variant with same password. Fresh start must do `docker compose down -v` so Postgres re-initialises with this password.


## v5 fixes (2026-12-05, after Mac run — Priya/Amit SMS lost)
- Root cause 1 (workflow race): handleLeadCreated threw immediately when
  crm.contact_leads had no row yet; NATS maxDeliver 5 burned out while
  contact-crm was down/slow, so Priya/Amit never got an execution. Fix:
  handleLeadCreated now polls findContactIdByLeadId every 5s for up to
  120s before throwing (configurable via contactPollIntervalMs /
  contactWaitTimeoutMs deps; enrolment dedupe unchanged). The unknown-
  contact unit test now passes short timeouts so the suite stays fast.
- Root cause 2 (NATS): maxDeliver 5 -> 20, ackWait 30s -> 60s in
  packages/common/src/nats.ts. deliverTo(createInbox()) fix from v3 kept.
  Note: 60s ackWait is shorter than the 120s poll — a redelivery during a
  long poll is safe because enrolment dedupe returns "duplicate".
- Root cause 3 (carrier inbox): inbox was in-memory only; a carrier
  restart lost delivered SMS. Fix: createSimulator({ inboxFile }) persists
  inbox to inbox.json on every send and reloads it on startup (corrupt
  file -> empty inbox, never a crash). Production entrypoint passes
  CARRIER_INBOX_FILE or <cwd>/inbox.json; unit tests use in-memory only
  so no file can leak into a test. New test: persistence round-trip.
- Start-all: poc1/start-all.sh (zsh) — stops old services, docker compose
  up postgres/redis/nats/jenkins, waits for Postgres (pg_isready), sources
  .env.local, root npm install once (per-service install breaks the
  @poc1/common workspace link), starts all 9 services + demo UI (8090) in
  background with nohup, logs to logs/<service>.log, prints a
  /healthz + /readyz table. poc1/stop-all.sh (keeps volumes) and
  poc1/logs.sh (tail all, or ./logs.sh <service>) added. Scripts use
  /healthz only, never /health. zsh gotcha fixed during review: plain
  $SERVICES does not word-split in zsh, so arrays + "${SERVICES[@]}".
- Demo UI: poc1/ui/server.mjs (Node built-ins only, port 8090). Single
  page: create agency, create location, mint location token, send lead,
  list contacts by email, carrier inbox, workflow executions + health
  table for all 9 services. All calls go through server-side /api/*
  proxy endpoints, so the browser never calls :3000-3008 directly and
  CORS is not an issue. Tokens in localStorage (local demo only).
- Verification in VM: typecheck clean (all workspaces); full unit suite
  148/148 pass (common 15, billing 7, calendar 9, carrier 12, contact-crm
  21, control-api 14, dora 13, lead-ingest 23, dispatcher 16, workflow 18);
  node --check on changed TS files + ui/server.mjs; zsh -n on all 3
  scripts; UI server live-tested: GET / returns 200 HTML, /api/health
  returns per-service status (down in VM, graceful), /api/inbox and
  /api/agency return JSON 500 when services are down (no crash).
- NOT tested: live Docker run on the Mac (no Docker in VM) — start-all.sh,
  the full lead -> contact -> workflow -> SMS flow with the new polling,
  and inbox survival across a carrier restart still need a Mac run.
