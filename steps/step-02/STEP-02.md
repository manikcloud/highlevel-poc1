# Step 2 — Phase 0 docker-compose.yml (Postgres, Redis, NATS, Jenkins)

## What this step does
Starts ONLY the 4 foundation containers. No app code yet. Done = all 4
containers are up and `docker compose ps` shows postgres/redis/jenkins
healthy and NATS running — confirmed by the user before Step 3 is given.

## Honest timeline
Phase 0 + Phase 1 core demo (first message end-to-end) in a couple of hours is
realistic. The full POC (Phases 0–4: workflow brain, billing/calendar, k3d,
DORA wall, chaos tests) is NOT a couple-of-hours job — it is a few focused
sessions. This step is ~20 minutes including Docker image downloads.

## 1. Prerequisites (already done in Step 1 — just confirm)
- Docker Desktop for Mac (Apple Silicon build) installed and running.
  Docker Desktop > Settings > Resources: at least 4 CPUs and 10 GB RAM.
- VS Code + Node.js 20+ installed. Folder `~/highlevel-poc1` open in VS Code.
- No local Postgres/Redis running on ports 5432 / 6379 / 4222 / 8222 / 8080 /
  50000 — stop them or Step 2 will fail on port conflicts.

## 2. Commands (macOS Terminal, exact)
```bash
cd ~/highlevel-poc1
mkdir -p db/migrations
```
In VS Code, create a file named exactly `docker-compose.yml` in the folder
root and paste the full contents of `docker-compose.yml` from this step
(no edits — images, ports and volume names are fixed by the LLD).
Then back in Terminal:
```bash
docker compose version
docker compose up -d
docker compose ps
```

## 3. Verify (all must pass)
```bash
docker exec poc1-postgres pg_isready -U poc -d poc1
# expect: /var/run/postgresql:5432 - accepting connections

docker exec poc1-redis redis-cli ping
# expect: PONG

curl -s http://localhost:8222/varz | head -c 300; echo
# expect: JSON starting with {"server_id": ... } — NATS monitor answering

curl -s http://localhost:8222/jsz | head -c 300; echo
# expect: JSON with JetStream fields — proves -js (JetStream) took effect

docker compose ps
# expect: 4 services, all "running";
# postgres / redis / jenkins "(healthy)", nats "running" (no healthcheck by design)
```
Jenkins first run:
```bash
docker exec poc1-jenkins cat /var/jenkins_home/secrets/initialAdminPassword
# expect: a long password string — copy it
```
Open http://localhost:8080 in the browser — the Jenkins "Unlock Jenkins"
page appears. Paste the password, click Continue, then choose
"Install suggested plugins", then create the admin user when asked.
(Plugin install takes a few minutes. Jenkins is needed from the CI/CD step on.)

## 4. Stop / restart (for later)
```bash
docker compose stop     # stop, keep data
docker compose start    # start again
docker compose down -v  # FULL reset: deletes all data — only when told to
```

## 5. If something fails
- `port is already allocated` on 5432 / 6379 / 4222 / 8222 / 8080 / 50000:
  a local service is using the port. Stop it and re-run `docker compose up -d`.
- Jenkins shows `(health: starting)` for up to ~2 minutes on first boot:
  normal. Wait and re-run `docker compose ps` until it shows `(healthy)`.
- `docker: command not found`: Docker Desktop is not running — start it and wait
  for the whale icon to stop animating.
- Do NOT edit ports, image tags or volume names to "fix" things — tell the
  coordinator what failed instead.

## What comes next (Step 3, only after this step is confirmed)
The 4 foundation services keep the same images, ports and credentials in
Step 3; Step 3 extends this file with the app services (starting with
control-api on port 3000, connecting to this Postgres) plus env vars and DB
migrations. No foundation container needs rebuilding. Schemas get created in
Step 3 by `docker compose down` then `docker volume rm poc1-pgdata` (only the
Postgres volume — do NOT use `down -v`, which would also delete
`poc1-jenkins-home` and `poc1-redisdata` and wipe the Jenkins setup from this
step) `&& docker compose up -d`, so initdb runs the migrations on a fresh
volume (no real data yet). Do NOT run Step 3 until `docker compose ps` shows
postgres/redis/jenkins `(healthy)` and nats `running`.
