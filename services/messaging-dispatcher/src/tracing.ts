import { initTracing } from "@poc1/common";

// MUST be the first import in index.ts — OTEL auto-instrumentation
// sirf uske baad load hone wale modules ko patch karta hai.
initTracing("messaging-dispatcher");
