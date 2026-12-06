/**
 * POC #1 v5 — demo UI server (port 8090). Node built-ins only, no dependencies.
 *
 * The browser never calls localhost:3000-3008 directly (no CORS in the
 * services). Every action goes through this server as a proxy: the page
 * POSTs to /api/*, this server calls the service on localhost and returns
 * the JSON. Tokens live in the page (localStorage, local demo only).
 *
 * Run:  node ui/server.mjs        (start-all.sh does this for you)
 * Open: http://localhost:8090
 */
import http from "node:http";

const PORT = Number(process.env.PORT ?? "8090");

const SERVICES = [
  ["control-api", 3000],
  ["lead-ingest", 3001],
  ["contact-crm", 3002],
  ["workflow-engine", 3003],
  ["messaging-dispatcher", 3004],
  ["carrier-simulator", 3005],
  ["calendar-svc", 3006],
  ["billing-meter", 3007],
  ["dora-exporter", 3008],
];
const HOSTS = JSON.parse(process.env.SERVICE_HOSTS ?? "{}");
const PORT_TO_HOST = Object.fromEntries(SERVICES.map(([name, port]) => [port, HOSTS[name] ?? "localhost"]));

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > 1024 * 1024) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

/** Call a poc1 service on localhost; returns { status, body } (body parsed as JSON when possible). */
async function callService(port, path, { method = "GET", body, token } = {}) {
  // const headers = { "content-type": "application/json" };
const HOSTS = JSON.parse(process.env.SERVICE_HOSTS ?? "{}");
const PORT_TO_HOST = Object.fromEntries(SERVICES.map(([name, port]) => [port, HOSTS[name] ?? "localhost"]));  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`http://localhost:${port}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  const text = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text };
  }
  return { status: res.status, body: parsed };
}

const HTML = `<!DOCTYPE html>
<html lang="hi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>POC #1 Demo UI — HighLevel</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: system-ui, sans-serif; margin: 0; padding: 16px; background: #f6f3ec; color: #222; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  p.sub { margin: 0 0 16px; color: #555; font-size: 14px; }
  section { background: #fff; border: 1px solid #ddd; border-radius: 8px; padding: 12px; margin-bottom: 12px; }
  h2 { font-size: 16px; margin: 0 0 8px; }
  label { display: block; font-size: 13px; color: #444; margin: 6px 0 2px; }
  input { width: 100%; padding: 8px; font-size: 14px; border: 1px solid #bbb; border-radius: 6px; }
  button { margin-top: 10px; padding: 8px 14px; font-size: 14px; border: 0; border-radius: 6px; background: #e8590c; color: #fff; cursor: pointer; }
  button.secondary { background: #555; }
  pre { background: #111; color: #cfc; padding: 10px; border-radius: 6px; font-size: 12px; white-space: pre-wrap; word-break: break-word; max-height: 260px; overflow: auto; }
  table { border-collapse: collapse; width: 100%; font-size: 13px; }
  td, th { border: 1px solid #ddd; padding: 6px; text-align: left; }
  .ok { color: green; font-weight: bold; }
  .bad { color: red; font-weight: bold; }
  .hint { font-size: 12px; color: #666; }
</style>
</head>
<body>
<h1>POC #1 Demo UI</h1>
<p class="sub">Multi-tenant messaging + durable workflow engine — local demo only. Tokens इस page में save होते हैं (localStorage)।</p>

<section>
  <h2>7. Services health</h2>
  <button onclick="loadHealth()">Refresh health</button>
  <div id="health" style="margin-top:8px">Loading…</div>
</section>

<section>
  <h2>1. Agency बनाएँ (Manik Cloud)</h2>
  <label>Agency name</label>
  <input id="agencyName" value="Manik Cloud">
  <button onclick="createAgency()">Create agency</button>
  <pre id="outAgency">—</pre>
  <p class="hint">Response में agencyId और companyToken मिलेगा — वह नीचे auto-fill हो जाएगा।</p>
</section>

<section>
  <h2>2. Location बनाएँ (Gorakhpur)</h2>
  <label>Agency ID</label><input id="agencyId" placeholder="ag_…">
  <label>Location name</label><input id="locationName" value="Gorakhpur">
  <button onclick="createLocation()">Create location</button>
  <pre id="outLocation">—</pre>
</section>

<section>
  <h2>3. Location token लें</h2>
  <label>Location ID</label><input id="locationId" placeholder="loc_…">
  <label>Company token</label><input id="companyToken" placeholder="eyJ…">
  <button onclick="mintToken()">Mint location token</button>
  <pre id="outToken">—</pre>
</section>

<section>
  <h2>4. Lead भेजें</h2>
  <label>Name</label><input id="leadName" value="Rohit">
  <label>Email</label><input id="leadEmail" value="rohit@example.com">
  <label>Phone</label><input id="leadPhone" value="+919999999999">
  <label>Idempotency-Key (हर नए lead के लिए नया रखें)</label><input id="idemKey" value="ui-1">
  <button onclick="sendLead()">Send lead</button>
  <pre id="outLead">—</pre>
  <p class="hint">Lead → NATS → contact-crm (contact बनता है) + workflow-engine (SMS workflow) — दोनों durable consumers हैं।</p>
</section>

<section>
  <h2>5. Contacts देखें (email से)</h2>
  <label>Email</label><input id="contactEmail" value="rohit@example.com">
  <button onclick="listContacts()">List contacts</button>
  <pre id="outContacts">—</pre>
</section>

<section>
  <h2>6. Carrier inbox (SMS)</h2>
  <button onclick="loadInbox()">Refresh inbox</button>
  <pre id="outInbox">—</pre>
  <p class="hint">Workflow में 10 second wait है, इसलिए lead भेजने के ~30 second बाद inbox check करें। Inbox अब file में save होता है, restart पर नहीं मिटता।</p>
</section>

<section>
  <h2>7b. Workflow executions</h2>
  <button onclick="loadExecutions()">Refresh executions</button>
  <pre id="outExecutions">—</pre>
</section>

<script>
const $ = (id) => document.getElementById(id);
const store = {
  get(k) { try { return localStorage.getItem(k) || ""; } catch { return ""; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
};
function show(id, obj) { $(id).textContent = typeof obj === "string" ? obj : JSON.stringify(obj, null, 2); }
function fillFromStore() {
  $("agencyId").value = store.get("agencyId");
  $("locationId").value = store.get("locationId");
  $("companyToken").value = store.get("companyToken");
}
async function api(path, opts) {
  const res = await fetch(path, opts);
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { status: res.status, raw: text }; }
}
async function loadHealth() {
  const data = await api("/api/health");
  const rows = (data.services || []).map((s) => {
    const hz = s.healthz && s.healthz.status === "ok" ? '<span class="ok">ok</span>' : '<span class="bad">' + (s.healthzError || "down") + "</span>";
    const rz = s.readyz === null ? "—" : (s.readyz && s.readyz.status === "ready" ? '<span class="ok">ready</span>' : '<span class="bad">' + JSON.stringify(s.readyz) + "</span>");
    return "<tr><td>" + s.name + "</td><td>" + s.port + "</td><td>" + hz + "</td><td>" + rz + "</td></tr>";
  }).join("");
  $("health").innerHTML = "<table><tr><th>Service</th><th>Port</th><th>/healthz</th><th>/readyz</th></tr>" + rows + "</table>";
}
async function createAgency() {
  const data = await api("/api/agency", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: $("agencyName").value }) });
  show("outAgency", data);
  if (data.agencyId) { store.set("agencyId", data.agencyId); $("agencyId").value = data.agencyId; }
  if (data.companyToken) { store.set("companyToken", data.companyToken); $("companyToken").value = data.companyToken; }
}
async function createLocation() {
  const data = await api("/api/location", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agencyId: $("agencyId").value, name: $("locationName").value }) });
  show("outLocation", data);
  if (data.locationId) { store.set("locationId", data.locationId); $("locationId").value = data.locationId; }
}
async function mintToken() {
  const data = await api("/api/token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ locationId: $("locationId").value, companyToken: $("companyToken").value }) });
  show("outToken", data);
  if (data.token) store.set("locationToken", data.token);
}
function locationToken() { return store.get("locationToken"); }
async function sendLead() {
  const data = await api("/api/lead", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
    locationId: $("locationId").value, token: locationToken(),
    name: $("leadName").value, email: $("leadEmail").value, phone: $("leadPhone").value,
    idempotencyKey: $("idemKey").value,
  }) });
  show("outLead", data);
}
async function listContacts() {
  const q = new URLSearchParams({ locationId: $("locationId").value, token: locationToken(), email: $("contactEmail").value });
  show("outContacts", await api("/api/contacts?" + q));
}
async function loadInbox() { show("outInbox", await api("/api/inbox")); }
async function loadExecutions() {
  const q = new URLSearchParams({ locationId: $("locationId").value, token: locationToken() });
  const data = await api("/api/executions?" + q);
  if (data.executions) show("outExecutions", { count: data.executions.length, executions: data.executions });
  else show("outExecutions", data);
}
fillFromStore();
loadHealth();
</script>
</body>
</html>`;

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
    const path = url.pathname;

    if (req.method === "GET" && path === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(HTML);
      return;
    }

    if (req.method === "GET" && path === "/api/health") {
      const services = [];
      for (const [name, port] of SERVICES) {
        let healthz = null;
        let healthzError = null;
        let readyz = null;
        try {
          healthz = (await callService(port, "/healthz")).body;
        } catch (e) {
          healthzError = String(e.message ?? e);
        }
        if (name !== "carrier-simulator") {
          try {
            readyz = (await callService(port, "/readyz")).body;
          } catch {
            readyz = { status: "down" };
          }
        }
        services.push({ name, port, healthz, healthzError, readyz });
      }
      sendJson(res, 200, { services });
      return;
    }

    if (req.method === "GET" && path === "/api/inbox") {
      const r = await callService(3005, "/inbox");
      sendJson(res, r.status, r.body);
      return;
    }

    if (req.method === "GET" && path === "/api/contacts") {
      const locationId = url.searchParams.get("locationId") ?? "";
      const token = url.searchParams.get("token") ?? "";
      const email = url.searchParams.get("email") ?? "";
      if (!locationId || !token) return sendJson(res, 400, { error: "locationId and token are required" });
      const q = email ? `?email=${encodeURIComponent(email)}` : "";
      const r = await callService(3002, `/v1/locations/${encodeURIComponent(locationId)}/contacts${q}`, { token });
      sendJson(res, r.status, r.body);
      return;
    }

    if (req.method === "GET" && path === "/api/executions") {
      const locationId = url.searchParams.get("locationId") ?? "";
      const token = url.searchParams.get("token") ?? "";
      if (!locationId || !token) return sendJson(res, 400, { error: "locationId and token are required" });
      const r = await callService(3003, `/v1/locations/${encodeURIComponent(locationId)}/executions`, { token });
      sendJson(res, r.status, r.body);
      return;
    }

    if (req.method === "POST" && path === "/api/agency") {
      const body = await readBody(req);
      if (!body.name) return sendJson(res, 400, { error: "name is required" });
      const r = await callService(3000, "/v1/agencies", { method: "POST", body: { name: body.name } });
      sendJson(res, r.status, r.body);
      return;
    }

    if (req.method === "POST" && path === "/api/location") {
      const body = await readBody(req);
      if (!body.agencyId || !body.name) return sendJson(res, 400, { error: "agencyId and name are required" });
      const r = await callService(3000, "/v1/locations", { method: "POST", body: { agencyId: body.agencyId, name: body.name } });
      sendJson(res, r.status, r.body);
      return;
    }

    if (req.method === "POST" && path === "/api/token") {
      const body = await readBody(req);
      if (!body.locationId || !body.companyToken) return sendJson(res, 400, { error: "locationId and companyToken are required" });
      const r = await callService(3000, `/v1/locations/${encodeURIComponent(body.locationId)}/tokens`, { method: "POST", body: {}, token: body.companyToken });
      sendJson(res, r.status, r.body);
      return;
    }

    if (req.method === "POST" && path === "/api/lead") {
      const body = await readBody(req);
      if (!body.locationId || !body.token || !body.email || !body.phone) {
        return sendJson(res, 400, { error: "locationId, token, email and phone are required" });
      }
      const headers = { "content-type": "application/json", authorization: `Bearer ${body.token}` };
      if (body.idempotencyKey) headers["idempotency-key"] = body.idempotencyKey;
      const r = await fetch(`http://localhost:3001/v1/locations/${encodeURIComponent(body.locationId)}/leads`, {
        method: "POST",
        headers,
        body: JSON.stringify({ name: body.name, email: body.email, phone: body.phone }),
        signal: AbortSignal.timeout(5000),
      });
      const text = await r.text();
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text };
      }
      sendJson(res, r.status, parsed);
      return;
    }

    sendJson(res, 404, { error: "not found" });
  } catch (err) {
    sendJson(res, 500, { error: String(err?.message ?? err) });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`poc1 demo UI listening on http://localhost:${PORT}`);
});
