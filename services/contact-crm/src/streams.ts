/**
 * JetStream stream setup. Runs once at boot, before subscribing.
 * Idempotent: existing streams are left alone. The LEADS stream must exist
 * for the durable "lead.created" consumer to receive anything, and the DLQ
 * stream must exist for dlq.lead.created publishes to land anywhere.
 */
import { connect, RetentionPolicy, StorageType } from "nats";
import { createLogger } from "@poc1/common";

const STREAMS: Array<{ name: string; subjects: string[] }> = [
  { name: "LEADS", subjects: ["lead.created"] },
  { name: "DLQ", subjects: ["dlq.>"] },
];

export async function ensureStreams(): Promise<void> {
  const log = createLogger("contact-crm");
  const url = process.env.NATS_URL;
  if (!url) {
    throw new Error("NATS_URL is not configured");
  }
  const nc = await connect({ servers: url });
  try {
    const jsm = await nc.jetstreamManager();
    for (const stream of STREAMS) {
      try {
        await jsm.streams.get(stream.name);
        log.info(`stream exists: ${stream.name}`);
      } catch {
        // get failed (usually: the stream does not exist). Create it; if a
        // concurrent boot created it first, "already exists" is fine.
        try {
          await jsm.streams.add({
            name: stream.name,
            subjects: stream.subjects,
            retention: RetentionPolicy.Limits,
            storage: StorageType.File,
          });
          log.info(`stream created: ${stream.name}`);
        } catch (addErr: any) {
          if (String(addErr?.message ?? "").includes("already exists")) {
            log.info(`stream exists: ${stream.name}`);
          } else {
            throw addErr;
          }
        }
      }
    }
  } finally {
    await nc.close();
  }
}
