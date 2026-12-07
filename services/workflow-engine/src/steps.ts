/**
 * Workflow step validation + the default "new-lead" workflow definition.
 * Step shape (CONTRACT.md): {kind, seconds?|to?|body?|stage?|url?}.
 */
import { ApiError } from "@poc1/common";
import type { WorkflowStep } from "./store.ts";

export const STEP_KINDS = ["wait", "send_sms", "send_email", "move_pipeline", "webhook"] as const;

export const DEFAULT_WORKFLOW_NAME = "new-lead";

export const REVIEW_SMS_BODY =
  "Thanks for visiting our demo! We would love your feedback — please leave us a review.";

function fail(message: string): never {
  throw new ApiError(400, message);
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** Validates a POST /workflows steps array; returns the normalised steps. */
export function validateSteps(input: unknown): WorkflowStep[] {
  if (!Array.isArray(input) || input.length === 0) {
    fail("steps must be a non-empty array");
  }
  return (input as unknown[]).map((raw, i) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      fail(`steps[${i}] must be an object`);
    }
    const step = raw as Record<string, unknown>;
    const kind = step.kind;
    if (typeof kind !== "string" || !(STEP_KINDS as readonly string[]).includes(kind)) {
      fail(`steps[${i}].kind must be one of ${STEP_KINDS.join(", ")}`);
    }
    switch (kind) {
      case "wait": {
        const seconds = step.seconds;
        if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
          fail(`steps[${i}].seconds must be a positive number for a wait step`);
        }
        return { kind, seconds };
      }
      case "send_sms":
      case "send_email": {
        const body = asNonEmptyString(step.body);
        if (!body) {
          fail(`steps[${i}].body must be a non-empty string for a ${kind} step`);
        }
        const to = asNonEmptyString(step.to);
        return to ? { kind, body, to } : { kind, body };
      }
      case "move_pipeline": {
        const stage = asNonEmptyString(step.stage);
        if (!stage) {
          fail(`steps[${i}].stage must be a non-empty string for a move_pipeline step`);
        }
        return { kind, stage };
      }
      case "webhook": {
        const url = asNonEmptyString(step.url);
        if (!url) {
          fail(`steps[${i}].url must be a non-empty string for a webhook step`);
        }
        return { kind, url };
      }
      default:
        return fail(`steps[${i}].kind is not supported`);
    }
  });
}

/**
 * Default workflow (CONTRACT.md): wait DEMO_WAIT_SECONDS → send SMS → wait
 * → send email. The second wait reuses DEMO_WAIT_SECONDS — the contract
 * does not give it its own duration.
 */
export function defaultNewLeadSteps(demoWaitSeconds: number): WorkflowStep[] {
  return [
    { kind: "wait", seconds: demoWaitSeconds },
    {
      kind: "send_sms",
      body: "Hi! Thanks for reaching out — we will be in touch shortly.",
    },
    { kind: "wait", seconds: demoWaitSeconds },
    {
      kind: "send_email",
      body: "Hello! Thanks for reaching out — here is a little more about what we do.",
    },
  ];
}
