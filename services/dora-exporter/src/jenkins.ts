/**
 * Jenkins/Git ingestion — BEST-EFFORT ONLY.
 *
 * If JENKINS_URL is set, the poller periodically reads the Jenkins job list
 * (GET /api/json?tree=jobs[name,lastBuild[number,result,timestamp,duration]])
 * and records each job's latest build as a deployment (SUCCESS -> "success",
 * FAILURE -> "failure"; ABORTED/UNSTABLE/other results are skipped; the
 * commit is not exposed by that API shape, so commit_sha is recorded NULL).
 * Builds already seen (by job name + build number, in-memory) are not
 * re-recorded, so a poll cycle never inflates the counts. A restart forgets
 * the seen set and may re-record the latest build once — accepted for a
 * local demo; the counts stay correct to within one duplicate per restart.
 *
 * When JENKINS_URL is unset, or Jenkins is unreachable / returns an error,
 * the poller logs and continues: it is NEVER required for /v1/dora or
 * /metrics to work. Nothing here throws to the caller.
 */
import { createLogger } from "@poc1/common";
import type { RecordDeploymentInput } from "./store.ts";

const log = createLogger("dora-exporter");

export interface JenkinsPollerDeps {
  jenkinsUrl?: string;
  recordDeployment: (input: RecordDeploymentInput) => Promise<void>;
  pollIntervalMs?: number;
}

export interface JenkinsPoller {
  pollOnce(): Promise<{ recorded: number }>;
  start(): void;
  stop(): void;
}

interface JenkinsJob {
  name?: string;
  lastBuild?: {
    number?: number;
    result?: string;
    timestamp?: number;
    duration?: number;
  } | null;
}

export function createJenkinsPoller(deps: JenkinsPollerDeps): JenkinsPoller {
  const seen = new Map<string, number>();
  let timer: NodeJS.Timeout | undefined;

  async function pollOnce(): Promise<{ recorded: number }> {
    const baseUrl = deps.jenkinsUrl;
    if (!baseUrl) {
      return { recorded: 0 };
    }
    let res: Response;
    try {
      res = await fetch(
        `${baseUrl.replace(/\/$/, "")}/api/json?tree=jobs[name,lastBuild[number,result,timestamp,duration]]`,
        { signal: AbortSignal.timeout(5000) },
      );
    } catch (err) {
      log.warn("jenkins poll failed: unreachable", { error: String(err) });
      return { recorded: 0 };
    }
    if (!res.ok) {
      log.warn("jenkins poll failed: non-200 response", { status: res.status });
      return { recorded: 0 };
    }
    let body: { jobs?: JenkinsJob[] };
    try {
      body = (await res.json()) as { jobs?: JenkinsJob[] };
    } catch (err) {
      log.warn("jenkins poll failed: bad JSON", { error: String(err) });
      return { recorded: 0 };
    }
    let recorded = 0;
    for (const job of body.jobs ?? []) {
      if (!job?.name || !job.lastBuild || typeof job.lastBuild.number !== "number") {
        continue;
      }
      if (seen.get(job.name) === job.lastBuild.number) {
        continue;
      }
      const result = job.lastBuild.result;
      if (result !== "SUCCESS" && result !== "FAILURE") {
        continue;
      }
      const startedMs = job.lastBuild.timestamp;
      if (typeof startedMs !== "number") {
        continue;
      }
      const durationMs = job.lastBuild.duration ?? 0;
      try {
        await deps.recordDeployment({
          service: job.name,
          commit: null,
          status: result === "SUCCESS" ? "success" : "failure",
          startedAt: new Date(startedMs).toISOString(),
          finishedAt: new Date(startedMs + durationMs).toISOString(),
        });
      } catch (err) {
        log.warn("jenkins poll failed: could not record deployment", {
          service: job.name,
          error: String(err),
        });
        continue;
      }
      seen.set(job.name, job.lastBuild.number);
      recorded += 1;
    }
    return { recorded };
  }

  return {
    pollOnce,
    start(): void {
      if (!deps.jenkinsUrl || timer) {
        return;
      }
      void pollOnce();
      timer = setInterval(() => {
        void pollOnce();
      }, deps.pollIntervalMs ?? 60000);
      timer.unref();
    },
    stop(): void {
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
    },
  };
}
