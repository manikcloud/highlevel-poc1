/**
 * Per-location concurrency limiter. One semaphore per locationId, so a
 * noisy tenant can never starve another tenant: the cap is per tenant,
 * never global. FIFO waiters within a location.
 */
export class PerLocationSemaphore {
  private counts = new Map<string, number>();
  private waiters = new Map<string, Array<() => void>>();
  private max: number;

  constructor(max = 5) {
    this.max = max;
  }

  /** Current in-flight sends for a location (test seam + observability). */
  count(locationId: string): number {
    return this.counts.get(locationId) ?? 0;
  }

  /** Acquires one slot for the location; resolves to a release function. */
  async acquire(locationId: string): Promise<() => void> {
    const current = this.counts.get(locationId) ?? 0;
    if (current < this.max) {
      this.counts.set(locationId, current + 1);
      return this.release.bind(this, locationId);
    }
    await new Promise<void>((resolve) => {
      const queue = this.waiters.get(locationId) ?? [];
      queue.push(resolve);
      this.waiters.set(locationId, queue);
    });
    // A slot was handed to us by a release (count already incremented there).
    return this.release.bind(this, locationId);
  }

  private release(locationId: string): void {
    const queue = this.waiters.get(locationId) ?? [];
    const next = queue.shift();
    if (next) {
      // Hand the freed slot straight to the waiter: count stays the same.
      if (queue.length === 0) {
        this.waiters.delete(locationId);
      }
      next();
      return;
    }
    const current = this.counts.get(locationId) ?? 0;
    if (current <= 1) {
      this.counts.delete(locationId);
    } else {
      this.counts.set(locationId, current - 1);
    }
  }
}
