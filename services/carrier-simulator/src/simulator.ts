/**
 * carrier-simulator — fake carrier for the POC #1 demo.
 *
 * NO AUTH (local demo only): every endpoint here is unauthenticated by
 * design. This service must never be exposed outside the local poc1 Docker
 * network / demo environment — it accepts arbitrary sends and records them.
 *
 * No Postgres, no Redis, no NATS. v5: the inbox is persisted to a JSON
 * file (see inboxFile below) on every send and reloaded on startup, so a
 * restart no longer loses delivered messages. A corrupt/unreadable file
 * starts with an empty inbox instead of crashing the service.
 *
 * Failure split (so the dispatcher's 429 handling gets exercised): when a
 * send fails, ~10% of failures are reported as "rate_limited" and the rest
 * as "simulated_failure". Both are failures; only the reason differs.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";

export interface SimConfig {
  failureRate: number;
  latencyMs: number;
  rejectA2P: boolean;
}

export type SendStatus = "delivered" | "failed" | "rejected";

export interface InboxMessage {
  messageId: string;
  locationId: string;
  to: string;
  channel: string;
  body: string;
  status: SendStatus;
  reason?: string;
  at: string;
}

export interface SendInput {
  to: string;
  channel: string;
  body: string;
  messageId: string;
  locationId: string;
}

const DEFAULT_CONFIG: SimConfig = { failureRate: 0, latencyMs: 0, rejectA2P: false };
const INBOX_CAP = 200;
/** Share of simulated failures reported as "rate_limited" (rest: "simulated_failure"). */
const RATE_LIMITED_SHARE = 0.1;

export interface SimulatorDeps {
  /** Injectable randomness (default Math.random); tests pass a stub for determinism. */
  random?: () => number;
  /**
   * v5: JSON file the inbox is persisted to on every send and loaded from
   * on startup. Omit (or pass null) for a purely in-memory inbox — that is
   * what the unit tests use, so a stray file can never leak into a test.
   * The production entrypoint passes a path under the service directory.
   */
  inboxFile?: string | null;
}

export function createSimulator(deps: SimulatorDeps = {}) {
  const random = deps.random ?? Math.random;
  let config: SimConfig = { ...DEFAULT_CONFIG };
  // Newest first; capped at INBOX_CAP entries.
  const inbox: InboxMessage[] = [];

  // v5: reload a previously persisted inbox (best effort — a missing or
  // corrupt file just means an empty inbox, never a failed start).
  if (deps.inboxFile) {
    try {
      if (existsSync(deps.inboxFile)) {
        const saved = JSON.parse(readFileSync(deps.inboxFile, "utf8")) as unknown;
        if (Array.isArray(saved)) {
          for (const m of saved.slice(0, INBOX_CAP)) {
            if (m && typeof m === "object" && typeof (m as InboxMessage).messageId === "string") {
              inbox.push(m as InboxMessage);
            }
          }
        }
      }
    } catch {
      // Corrupt inbox file: start empty.
    }
  }

  function persistInbox(): void {
    if (!deps.inboxFile) {
      return;
    }
    try {
      writeFileSync(deps.inboxFile, JSON.stringify(inbox, null, 2), "utf8");
    } catch {
      // A failed persist must never fail a send.
    }
  }

  function getConfig(): SimConfig {
    return { ...config };
  }

  function setConfig(patch: Partial<SimConfig>): SimConfig {
    config = { ...config, ...patch };
    return getConfig();
  }

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function send(input: SendInput): Promise<{ status: SendStatus; reason?: string }> {
    await sleep(config.latencyMs);
    let status: SendStatus;
    let reason: string | undefined;
    if (config.rejectA2P && input.channel === "sms") {
      status = "rejected";
      reason = "A2P";
    } else if (random() < config.failureRate) {
      status = "failed";
      reason = random() < RATE_LIMITED_SHARE ? "rate_limited" : "simulated_failure";
    } else {
      status = "delivered";
    }
    const record: InboxMessage = {
      messageId: input.messageId,
      locationId: input.locationId,
      to: input.to,
      channel: input.channel,
      body: input.body,
      status,
      ...(reason ? { reason } : {}),
      at: new Date().toISOString(),
    };
    inbox.unshift(record);
    if (inbox.length > INBOX_CAP) {
      inbox.length = INBOX_CAP;
    }
    persistInbox();
    return reason ? { status, reason } : { status };
  }

  function listInbox(): InboxMessage[] {
    return [...inbox];
  }

  function findInbox(messageId: string): InboxMessage | null {
    return inbox.find((m) => m.messageId === messageId) ?? null;
  }

  return { getConfig, setConfig, send, listInbox, findInbox };
}

export type Simulator = ReturnType<typeof createSimulator>;
