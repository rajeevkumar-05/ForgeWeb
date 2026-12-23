import { ApiError } from "../lib.ts";

/**
 * Provider failure categories. The category decides what happens next:
 * - auth / permission / model_not_found / bad_request: permanent for this
 *   configuration; never retried, the provider is skipped until the cooldown ends.
 * - quota / rate_limited: skipped until the provider's Retry-After (or a default).
 * - overloaded / network / timeout: transient; short cooldown after repeated failures.
 * - invalid_output / truncated / safety: the request worked but the answer is unusable.
 */
export type ProviderErrorKind = "auth" | "permission" | "model_not_found" | "bad_request" | "quota" | "rate_limited" | "overloaded" | "timeout" | "network" | "invalid_output" | "truncated" | "safety" | "budget" | "circuit_open" | "unknown";

export function classifyHttpFailure(status: number, body = ""): ProviderErrorKind {
  const text = body.toLowerCase();
  if (status === 401 || /api[_ ]key[_ ]invalid|api key not valid|invalid api key|unauthenticated/.test(text)) return "auth";
  if (status === 403) return "permission";
  // Used-up prepaid credits also arrive as 429, but no amount of waiting brings them back.
  if (/credits? (?:are|is|have been) depleted/.test(text)) return "permission";
  if (status === 404) return "model_not_found";
  if (status === 402) return "quota";
  if (status === 429) return /quota|resource_exhausted|billing|exceeded your current/.test(text) ? "quota" : "rate_limited";
  if (status === 408 || status === 504) return "timeout";
  if (status === 500 || status === 502 || status === 503) return "overloaded";
  if (status === 400 || status === 413 || status === 422) return "bad_request";
  return "unknown";
}

export function classifyApiError(error: unknown): ProviderErrorKind {
  if (!(error instanceof ApiError)) return "unknown";
  const kind = (error as ApiError & { kind?: ProviderErrorKind }).kind;
  if (kind) return kind;
  if (/TRUNCATED/.test(error.code)) return "truncated";
  if (/INVALID_JSON|EMPTY_RESPONSE|MANIFEST_INVALID|FILE_INVALID|PYTHON|INTERACTIONS|PREVIEW|APPLICATION_SCHEMA_INVALID|MODEL_PLAN_INVALID/.test(error.code)) return "invalid_output";
  if (/OUTPUT_STOPPED/.test(error.code)) return "safety";
  if (/TIMEOUT/.test(error.code)) return "timeout";
  if (/UNAVAILABLE/.test(error.code)) return "network";
  if (error.code === "GENERATION_BUDGET_EXCEEDED") return "budget";
  const status = /status (\d{3})/.exec(error.message)?.[1];
  return status ? classifyHttpFailure(Number(status), error.message) : "unknown";
}

export class ProviderError extends ApiError {
  readonly kind: ProviderErrorKind;
  readonly retryAfterMs?: number;
  /** The service may have accepted, and billed, the request before the connection failed. */
  readonly mayBeBilled: boolean;
  constructor(status: number, code: string, message: string, kind: ProviderErrorKind, retryAfterMs?: number, mayBeBilled = false) {
    super(status, code, message);
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
    this.mayBeBilled = mayBeBilled;
  }
}

/** User-facing next step for a failure category. */
export function actionFor(kind: ProviderErrorKind, provider: string): string {
  switch (kind) {
    case "auth": return `Check the ${provider} API key in .env.local; it was rejected. ForgeWeb will not retry it.`;
    case "permission": return `The ${provider} key lacks access to this model or API. Check the project's API enablement and billing.`;
    case "model_not_found": return `The configured ${provider} model is not available to this key. Run scripts/verify-gemini.ts and set a listed model ID.`;
    case "quota": return `The ${provider} quota or billing limit is exhausted. Wait for the reset or raise the limit; saved files are kept.`;
    case "rate_limited": return `${provider} is rate limiting requests. ForgeWeb waits before using it again.`;
    case "overloaded": return `${provider} is temporarily overloaded. Resume later; saved files are kept.`;
    case "timeout": return `${provider} did not answer in time. Resume to retry only the unfinished files.`;
    case "network": return `${provider} could not be reached. Check the internet connection, proxy and firewall.`;
    default: return "";
  }
}

/** Parses Retry-After seconds/date headers or Google RetryInfo ("retryDelay":"12s"). */
export function retryAfterMs(headerValue: string | null | undefined, body = ""): number | undefined {
  if (headerValue) {
    const seconds = Number(headerValue);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 3_600_000);
    const date = Date.parse(headerValue);
    if (Number.isFinite(date)) return Math.max(0, Math.min(date - Date.now(), 3_600_000));
  }
  const delay = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(body)?.[1];
  return delay ? Math.min(Number(delay) * 1000, 3_600_000) : undefined;
}

const PERMANENT: ProviderErrorKind[] = ["auth", "permission", "model_not_found"];
const TRANSIENT: ProviderErrorKind[] = ["overloaded", "timeout", "network"];

/**
 * Per provider-instance circuit breaker. Open circuits make the call fail
 * immediately (no network, no cost) so a failover chain moves on.
 */
export class CircuitBreaker {
  private openUntil = 0;
  private reason = "";
  private transientFailures = 0;
  private readonly clock: () => number;
  constructor(clock: () => number = Date.now) { this.clock = clock; }

  check(provider: string): void {
    if (this.clock() < this.openUntil) {
      throw new ProviderError(503, "PROVIDER_CIRCUIT_OPEN", `${provider} is paused after a recent failure (${this.reason}); retry after ${new Date(this.openUntil).toISOString()}. No request was sent.`, "circuit_open");
    }
  }

  success(): void { this.transientFailures = 0; this.openUntil = 0; }

  failure(kind: ProviderErrorKind, message: string, retryAfter?: number): void {
    const now = this.clock();
    this.reason = message.slice(0, 160);
    if (PERMANENT.includes(kind)) { this.openUntil = now + 10 * 60_000; return; }
    if (kind === "quota" || kind === "rate_limited") { this.openUntil = now + (retryAfter ?? (kind === "quota" ? 10 * 60_000 : 60_000)); return; }
    if (TRANSIENT.includes(kind)) {
      this.transientFailures++;
      // Exponential cooldown after the second consecutive transient failure: 30s, 60s, ... max 5 min.
      if (this.transientFailures >= 2) this.openUntil = now + Math.min(30_000 * 2 ** (this.transientFailures - 2), 5 * 60_000);
    }
  }

  state(): { open: boolean; until?: string; reason?: string } {
    return this.clock() < this.openUntil ? { open: true, until: new Date(this.openUntil).toISOString(), reason: this.reason } : { open: false };
  }
}
