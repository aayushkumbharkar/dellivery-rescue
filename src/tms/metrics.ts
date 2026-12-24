/** Per-client TMS request counters. Contains no key material, paths or bodies. */
export class TmsMetrics {
  requests = 0;
  responses2xx = 0;
  responses4xx = 0;
  responses5xx = 0;
  rateLimited = 0;
  timeouts = 0;
  networkErrors = 0;
  invalidResponses = 0;
  retries = 0;
  /** Requests not sent because the next rate slot was beyond the caller's wait limit. */
  deferred = 0;
  rateWaitMs = 0;
  maxRateWaitMs = 0;
  latencyMsTotal = 0;

  recordWait(ms: number): void {
    this.requests++;
    this.rateWaitMs += ms;
    this.maxRateWaitMs = Math.max(this.maxRateWaitMs, ms);
  }

  recordResponse(status: number, latencyMs: number): void {
    this.latencyMsTotal += latencyMs;
    if (status >= 500) this.responses5xx++;
    else if (status >= 400) this.responses4xx++;
    else if (status >= 200 && status < 300) this.responses2xx++;
  }

  snapshot(): Record<string, number> {
    return { ...this } as unknown as Record<string, number>;
  }
}
