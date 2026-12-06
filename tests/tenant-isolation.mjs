// Tenant isolation: location A token must NOT read location B data
// Run: node tests/tenant-isolation.mjs
const HOST = process.env.TEST_HOST ?? "localhost";
const OFF = Number(process.env.TEST_PORT_OFFSET ?? "0");
const u = (port, path) => `http://${HOST}:${port + OFF}${path}`;
function assert(cond, msg) { if (!cond) throw new Error("FAIL: " + msg); console.log("ok - " + msg); }
async function req(port, path, { method = "GET", token, body } = {}) {
  const headers = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(u(port, path), { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: res.status, data };
}
async function makeLocation(name) {
  const ag = await req(3000, "/v1/agencies", { method: "POST", body: { name: "Iso " + name } });
  const loc = await req(3000, "/v1/locations", { method: "POST", body: { agencyId: ag.data.agencyId, name } });
  const tok = await req(3000, `/v1/locations/${loc.data.locationId}/tokens`, { method: "POST", token: ag.data.companyToken });
  return { locationId: loc.data.locationId, token: tok.data.token };
}
const A = await makeLocation("Location A");
const B = await makeLocation("Location B");
const stamp = Date.now();
const lead = await req(3001, `/v1/locations/${B.locationId}/leads`, { method: "POST", token: B.token, body: { name: "Iso Lead", email: `iso-${stamp}@example.com`, phone: "+919999990002", source: "iso-test" } });
assert(lead.status === 201, "lead created in location B");
const own = await req(3002, `/v1/locations/${B.locationId}/contacts/lead/${lead.data.leadId}`, { token: B.token });
assert(own.status === 200, "own token reads own contact (200)");
const cross = await req(3002, `/v1/locations/${B.locationId}/contacts/lead/${lead.data.leadId}`, { token: A.token });
assert(cross.status === 403, `location A token denied on location B data (got ${cross.status}, want 403)`);
const crossList = await req(3002, `/v1/locations/${B.locationId}/contacts?email=iso-${stamp}@example.com`, { token: A.token });
assert(crossList.status === 403, `location A token denied on location B contacts list (got ${crossList.status}, want 403)`);
console.log("TENANT ISOLATION TEST PASSED");