import client from "prom-client";

export const registry = new client.Registry();

export function initMetrics(serviceName: string): void {
  registry.setDefaultLabels({ service: serviceName });
  client.collectDefaultMetrics({ register: registry });
}

export const httpRequestDuration = new client.Histogram({
  name: "http_request_duration_seconds",
  help: "HTTP request duration in seconds",
  labelNames: ["method", "route", "status"],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [registry],
});

export const httpRequestsTotal = new client.Counter({
  name: "http_requests_total",
  help: "Total HTTP requests",
  labelNames: ["method", "route", "status"],
  registers: [registry],
});

const counters = new Map<string, client.Counter<string>>();

/** Business counter, e.g. incCounter("leads_received_total", { locationId }). */
export function incCounter(name: string, labels?: Record<string, string>): void {
  let counter = counters.get(name);
  if (!counter) {
    counter = new client.Counter({
      name,
      help: `${name} (business counter)`,
      labelNames: labels ? Object.keys(labels) : [],
      registers: [registry],
    });
    counters.set(name, counter);
  }
  counter.inc(labels ?? {});
}

export async function renderMetrics(): Promise<string> {
  return registry.metrics();
}

export function resetCounters(): void {
  registry.resetMetrics();
}