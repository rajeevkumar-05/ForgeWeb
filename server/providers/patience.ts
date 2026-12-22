import type { ProviderErrorKind } from "./errors.ts";

/** Trouble of the service, not of the request: the same request can succeed a moment later. */
const TEMPORARY: ProviderErrorKind[] = ["rate_limited", "quota", "overloaded", "timeout", "network"];
export const isTemporary = (kind: ProviderErrorKind): boolean => TEMPORARY.includes(kind);

/** The longest one request waits for the service before the build stops as resumable. */
export const MAX_SERVICE_WAIT_MS = 5 * 60_000;
/** Pauses longer than this are bridged with the fallback model, which has its own limits. */
export const FALLBACK_AFTER_MS = 5_000;
const FIRST_PAUSE_MS = 2_000, SLOW_PAUSE_MS = 12_000, LONGEST_PAUSE_MS = 30_000;

type Pause = { until: number; failures: number; since: number };

/**
 * Decides which model to ask next, and when, while the service is limited or overloaded.
 * All requests of a build share it: when one is refused the others wait too, instead of
 * each being refused in turn. The build's own model is used again as soon as its pause ends.
 */
export class ServicePauses {
  private readonly pauses = new Map<string, Pause>();
  private fallback?: string;
  private readonly clock: () => number;
  constructor(fallback?: string, clock: () => number = Date.now) { this.fallback = fallback; this.clock = clock; }

  private remaining(model: string): number { return Math.max(0, (this.pauses.get(model)?.until ?? 0) - this.clock()); }

  next(model: string): { model: string; waitMs: number } {
    const own = this.remaining(model);
    if (own <= FALLBACK_AFTER_MS || !this.fallback || this.fallback === model) return { model, waitMs: own };
    const other = this.remaining(this.fallback);
    return other < own ? { model: this.fallback, waitMs: other } : { model, waitMs: own };
  }

  failed(model: string, kind: ProviderErrorKind, startedAt: number, retryAfterMs?: number): void {
    // Without a connection no model can be reached, so switching would not help.
    for (const name of kind === "network" && this.fallback ? new Set([model, this.fallback]) : [model]) {
      const now = this.clock(), current = this.pauses.get(name);
      // Requests that were already running when the pause began report the same incident.
      const same = current !== undefined && startedAt < current.since;
      const failures = same ? current.failures : (current?.failures ?? 0) + 1;
      const growing = Math.min((kind === "quota" || kind === "timeout" ? SLOW_PAUSE_MS : FIRST_PAUSE_MS) * (kind === "overloaded" ? 6 : 2) ** (failures - 1), kind === "network" ? FALLBACK_AFTER_MS : LONGEST_PAUSE_MS);
      const until = same && retryAfterMs === undefined ? current.until : Math.max(now + (retryAfterMs ?? growing), same ? current.until : 0);
      this.pauses.set(name, { until, failures, since: same ? current.since : now });
    }
  }

  /** The fallback model cannot serve this key or request; the build waits for its own model instead. */
  withoutFallback(): void { this.fallback = undefined; }

  succeeded(model: string, startedAt: number): void {
    const current = this.pauses.get(model);
    // An answer to a request sent before the pause says nothing about the service now.
    if (current && startedAt >= current.since) this.pauses.delete(model);
  }
}
