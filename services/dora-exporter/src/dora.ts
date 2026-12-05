/**
 * DORA metric computation (pure functions over deployment/incident rows).
 * Definitions (CONTRACT.md):
 * - deployFrequencyPerDay: successful deployments finished in the last 24h
 *   (a count, i.e. the per-day rate over the trailing day).
 * - leadTimeSeconds: median (finishedAt - startedAt) over successful
 *   deployments, 0 when there are none.
 * - changeFailureRate: failed deployments / all deployments, 0 when none.
 * - timeToRestoreSeconds: median (resolvedAt - startedAt) over resolved
 *   incidents, 0 when there are none.
 * - deployments / incidents: raw row counts.
 * Median of an even count is the mean of the two middle values. All
 * divisions are guarded: empty tables yield all zeros, never NaN.
 * LLD-10 targets (lead time < 1h, CFR elite 0-15%, restore < 5 min) are
 * documentation only — nothing here gates on them.
 */

export interface DeploymentInput {
  status: string;
  startedAt: string | Date | null;
  finishedAt: string | Date | null;
}

export interface IncidentInput {
  startedAt: string | Date | null;
  resolvedAt: string | Date | null;
}

export interface DoraMetrics {
  deployFrequencyPerDay: number;
  leadTimeSeconds: number;
  changeFailureRate: number;
  timeToRestoreSeconds: number;
  deployments: number;
  incidents: number;
}

function toMs(value: string | Date | null): number {
  if (value === null || value === undefined) {
    return NaN;
  }
  if (value instanceof Date) {
    return value.getTime();
  }
  return Date.parse(value);
}

function median(values: number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

export function computeDoraMetrics(
  deployments: DeploymentInput[],
  incidents: IncidentInput[],
  now: Date = new Date(),
): DoraMetrics {
  const cutoffMs = now.getTime() - 24 * 60 * 60 * 1000;

  const successful = deployments.filter((d) => d.status === "success");
  const failed = deployments.filter((d) => d.status === "failure");

  const deployFrequencyPerDay = successful.filter((d) => {
    const finishedMs = toMs(d.finishedAt);
    return !Number.isNaN(finishedMs) && finishedMs >= cutoffMs;
  }).length;

  const leadTimesSeconds = successful
    .map((d) => (toMs(d.finishedAt) - toMs(d.startedAt)) / 1000)
    .filter((seconds) => !Number.isNaN(seconds) && seconds >= 0);

  const restoreSeconds = incidents
    .map((i) => (toMs(i.resolvedAt) - toMs(i.startedAt)) / 1000)
    .filter((seconds) => !Number.isNaN(seconds) && seconds >= 0);

  return {
    deployFrequencyPerDay,
    leadTimeSeconds: median(leadTimesSeconds),
    changeFailureRate: deployments.length === 0 ? 0 : failed.length / deployments.length,
    timeToRestoreSeconds: median(restoreSeconds),
    deployments: deployments.length,
    incidents: incidents.length,
  };
}
