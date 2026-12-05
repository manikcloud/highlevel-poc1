// Diagnostic only: prints each lead.created event exactly as lead-ingest publishes it.
// Run from the repo root AFTER `npm install`, and AFTER contact-crm is up
// (contact-crm creates the LEADS stream on boot):
//   node steps/step-04/peek-lead-created.mjs
// Then POST a lead (Step 3 curl) in another terminal. Ctrl-C to stop.
// If nothing prints after a 201 from lead-ingest, lead-ingest is publishing
// with core NATS (not JetStream) — report that back, do not debug alone.
import { connect, StringCodec } from "nats";

const sc = StringCodec();
const nc = await connect({ servers: process.env.NATS_URL ?? "nats://localhost:4222" });
const js = nc.jetstream();
const sub = await js.subscribe("lead.created");
console.log("listening for lead.created — POST a lead now, then Ctrl-C");
for await (const m of sub) {
  console.log(JSON.stringify(JSON.parse(sc.decode(m.data)), null, 2));
  m.ack();
}
