import { connect, consumerOpts, createInbox, StringCodec } from "nats";
import type { JetStreamClient, JetStreamSubscription, NatsConnection } from "nats";
import { propagation, context } from "@opentelemetry/api";

export interface NatsMessage {
  eventId: string;
  locationId: string;
  traceId: string;
  at: string;
  traceparent?: string;
  [key: string]: unknown;
}

export interface NatsClient {
  publish(subject: string, msg: NatsMessage): Promise<void>;
  subscribe(
    subject: string,
    handler: (msg: NatsMessage) => Promise<void> | void,
    opts?: { durable?: string },
  ): Promise<void>;
  close(): Promise<void>;
}

const sc = StringCodec();

function assertEnvelope(msg: NatsMessage): void {
  for (const field of ["eventId", "locationId", "traceId", "at"] as const) {
    const value = msg[field];
    if (typeof value !== "string" || value.length === 0) {
      throw new Error(`nats publish: message is missing required field "${field}"`);
    }
  }
}

/**
 * Wraps a JetStream client with the POC envelope rules. `js` may be a real
 * JetStreamClient or a test fake with the same publish/subscribe shape.
 */
export function createNatsClient(js: JetStreamClient): NatsClient {
  return {
    async publish(subject: string, msg: NatsMessage): Promise<void> {
      assertEnvelope(msg);
      const carrier: Record<string, string> = {};
      propagation.inject(context.active(), carrier);
      const out = { ...msg, traceparent: carrier.traceparent ?? msg.traceparent };
      await js.publish(subject, sc.encode(JSON.stringify(out)));
    },

    async subscribe(
      subject: string,
      handler: (msg: NatsMessage) => Promise<void> | void,
      opts?: { durable?: string },
    ): Promise<void> {
      // Durable name MUST be unique per consuming service: two services
      // consuming the same subject with the same durable become competing
      // consumers (each event delivered to only one of them). Pass an
      // explicit durable per service; the default is subject-derived.
      const durable = opts?.durable ?? `poc1-${subject.replace(/[^a-zA-Z0-9]/g, "-")}`;
      const consumerOptions = consumerOpts();
      consumerOptions.durable(durable);
      // Push consumer needs an explicit deliver subject, otherwise NATS
      // 2.10 rejects a re-used durable with "push consumer requires
      // deliver_subject". Use a fresh inbox per subscription.
      consumerOptions.deliverTo(createInbox());
      consumerOptions.manualAck();
      // v5: a handler may legitimately take up to 120s waiting for a
      // contact (workflow-engine poll), so ackWait must exceed that, and
      // maxDeliver 20 gives slow/down consumers many more chances before
      // JetStream drops a message (was 30s / 5 — too tight).
      consumerOptions.ackWait(60 * 1000); // 60s
      consumerOptions.maxDeliver(20);
      const sub: JetStreamSubscription = await js.subscribe(subject, consumerOptions);
      void (async () => {
        for await (const m of sub) {
          let payload: NatsMessage;
          try {
            payload = JSON.parse(sc.decode(m.data)) as NatsMessage;
          } catch {
            m.ack();
            continue;
          }
          try {
            // Trace context restore karo: publisher ne envelope mein
            // traceparent inject kiya tha — handler usi trace ke andar
            // chale, taaki spans/logs ek hi traceId se juden.
            const carrier = payload.traceparent ? { traceparent: payload.traceparent } : {};
            const ctx = propagation.extract(context.active(), carrier);
            await context.with(ctx, () => handler(payload));
            m.ack();
          } catch {
            // At-least-once: nack so JetStream redelivers (up to maxDeliver).
            m.nak();
          }
        }
      })();
    },

    async close(): Promise<void> {
      // No-op: the underlying connection is owned by connectNats().
    },
  };
}

export async function connectNats(): Promise<NatsClient & { close(): Promise<void> }> {
  const url = process.env.NATS_URL;
  if (!url) {
    throw new Error("NATS_URL is not configured");
  }
  const nc: NatsConnection = await connect({ servers: url });
  const js: JetStreamClient = nc.jetstream();
  const client = createNatsClient(js);
  return {
    ...client,
    async close(): Promise<void> {
      await nc.close();
    },
  };
}
