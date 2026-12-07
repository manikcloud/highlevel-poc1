import { NodeSDK } from "@opentelemetry/sdk-node";
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http";
import { IORedisInstrumentation } from "@opentelemetry/instrumentation-ioredis";
import { PgInstrumentation } from "@opentelemetry/instrumentation-pg";
import { UndiciInstrumentation } from "@opentelemetry/instrumentation-undici";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { trace, context } from "@opentelemetry/api";

let started = false;

/**
 * OTEL SDK start karta hai. Endpoint unset ho to no-op hai — Tempo ke
 * bina bhi services normal chalti rahengi, traces sirf drop honge.
 * Har service ke index.ts mein sabse pehle import hone wali
 * src/tracing.ts se call hota hai, taaki auto-instrumentation Fastify /
 * pg / ioredis load hone se pehle patch kar sake.
 */
export function initTracing(serviceName: string): void {
  if (started) return;
  started = true;
  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!endpoint) return;
  const exporter = new OTLPTraceExporter({ url: `${endpoint}/v1/traces` });
  const sdk = new NodeSDK({
    serviceName,
    traceExporter: exporter,
    instrumentations: [
      new HttpInstrumentation(),
      new IORedisInstrumentation(),
      new PgInstrumentation(),
      new UndiciInstrumentation(),
    ],
  });
  sdk.start();
  process.on("SIGTERM", () => void sdk.shutdown().catch(() => undefined));
}

/** Active span ka traceId (32 hex chars) — NATS envelope + logs ke liye. */
export function currentTraceId(): string | undefined {
  return trace.getSpan(context.active())?.spanContext().traceId;
}