// Lead -> CRM -> workflow -> simulated inbox smoke test
// Run: node tests/smoke-test.mjs
// Test env: TEST_HOST=host.docker.internal TEST_PORT_OFFSET=100
const HOST = process.env.TEST_HOST ?? "localhost";
const OFF = Number(process.env.TEST_PORT_OFFSET ?? "0");
const u = (port, path) => `http://${HOST}:${port + OFF}${path}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function assert(cond, msg) { if (!cond) throw new Error("FAIL: " + msg); console.log("ok - " + msg); }
async function req(port, path, { method = "GET", token, body, idem } = {}) {
  const headers = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  if (idem) headers["Idempotency-Key"] = idem;
  const res = await fetch(u(port, path), { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: res.status, data };
}
async function poll(fn, timeoutMs, label) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(3000); }
  throw new Error("TIMEOUT: " + label);
}
const stamp = Date.now();
const email = `smoke-${stamp}@example.com`;
const phone = "+919999990001";
for (const p of [3000,3001,3002,3003,3004,3005,3006,3007,3008]) {
  const r = await req(p, "/healthz"); assert(r.status === 200, `healthz :${p + OFF}`);
}
const ag = await req(3000, "/v1/agencies", { method: "POST", body: { name: "Smoke Agency" } });
assert(ag.status === 201, "agency created");
const loc = await req(3000, "/v1/locations", { method: "POST", body: { agencyId: ag.data.agencyId, name: "Smoke Location" } });
assert(loc.status === 201, "location created");
const tok = await req(3000, `/v1/locations/${loc.data.locationId}/tokens`, { method: "POST", token: ag.data.companyToken });
assert(tok.status === 201 && tok.data.token, "location token minted");
const token = tok.data.token, locationId = loc.data.locationId;
const lead = await req(3001, `/v1/locations/${locationId}/leads`, { method: "POST", token, idem: `smoke-${stamp}`, body: { name: "Smoke Lead", email, phone, source: "smoke-test" } });
assert(lead.status === 201 && lead.data.leadId, "lead received: " + lead.data.leadId);
const contact = await poll(async () => {
  const r = await req(3002, `/v1/locations/${locationId}/contacts/lead/${lead.data.leadId}`, { token });
  return r.status === 200 ? (r.data.contact ?? r.data) : null;
}, 120000, "contact in CRM");
assert(contact.email === email, "contact created in CRM");
const exec = await poll(async () => {
  const r = await req(3003, `/v1/locations/${locationId}/executions`, { token });
  const list = r.data.executions ?? [];
  return list.find((e) => e.contactId === contact.id && e.status === "completed") ?? null;
}, 120000, "workflow completed");
assert(exec, "workflow execution completed");
const sms = await poll(async () => {
  const r = await req(3005, "/inbox");
  return (r.data.messages ?? []).find((m) => m.to === phone && m.channel === "sms" && m.status === "delivered") ?? null;
}, 60000, "SMS in carrier inbox");
assert(sms, "SMS delivered to simulated inbox");
console.log("SMOKE TEST PASSED");