const counters = new Map<string, number>();
const startedAt = Date.now();

export function incCounter(name: string, labels?: Record<string, string>): void {
  const key = labels && Object.keys(labels).length > 0 ? `${name}{${formatLabels(labels)}}` : name;
  counters.set(key, (counters.get(key) ?? 0) + 1);
}

function formatLabels(labels: Record<string, string>): string {
  return Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}="${String(v).replace(/["\\]/g, "\\$&")}"`)
    .join(",");
}

/** Plain-text counters in Prometheus exposition format. */
export function renderMetrics(): string {
  const lines: string[] = [];
  const uptimeSeconds = (Date.now() - startedAt) / 1000;
  lines.push("# HELP process_uptime_seconds Process uptime in seconds");
  lines.push("# TYPE process_uptime_seconds gauge");
  lines.push(`process_uptime_seconds ${uptimeSeconds.toFixed(3)}`);
  for (const [key, value] of [...counters.entries()].sort()) {
    lines.push(`${key} ${value}`);
  }
  return lines.join("\n") + "\n";
}

/** Test seam: reset the counter registry. */
export function resetCounters(): void {
  counters.clear();
}
