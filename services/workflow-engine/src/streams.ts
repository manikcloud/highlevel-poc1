/**
 * JetStream stream setup. Runs once at boot, before subscribing.
 * Idempotent: existing streams are left alone.
 */
import { connect, RetentionPolicy, StorageType } from "nats";
import { createLogger } from "@poc1/common";

const STREAMS: Array<{ name: string; subjects: string[] }> = [
  { name: "LEADS", subjects: ["lead.created"] },
  { name: "APPTS", subjects: ["appointment.booked", "appointment.completed"] },
  { name: "MESSAGING", subjects: ["message.send.requested", "message.delivered", "message.failed"] },
  { name: "WORKFLOW", subjects: ["workflow.step.due"] },
  { name: "DLQ", subjects: ["dlq.>"] },
];

export async function ensureStreams(): Promise<void> {
  const log = createLogger("workflow-engine");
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
