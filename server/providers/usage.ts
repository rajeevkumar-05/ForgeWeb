import { AsyncLocalStorage } from "node:async_hooks";
import { ApiError } from "../lib.ts";

/**
 * Per-build provider usage. The workflow runs each build's provider calls inside
 * `withUsage`, so concurrent builds sharing one provider instance never mix totals.
 * Calls made outside a build context (for example unit tests) are not metered.
 */
export type ModelCall = {
  provider: string;
  model: string;
  task: string;
  status: "ok" | "error";
  inputTokens?: number;
  outputTokens?: number;
  thinkingTokens?: number;
  latencyMs: number;
  errorCode?: string;
  at: string;
};

export type UsageTotals = {
  calls: number;
  failedCalls: number;
  inputTokens: number;
  outputTokens: number;
  /** Included in outputTokens when the provider reports it; shown separately for transparency. */
  thinkingTokens: number;
  /** null when any metered call used a model without a verified price. */
  estimatedCostUsd: number | null;
  lastProvider?: string;
  lastModel?: string;
  lastTask?: string;
  recent: ModelCall[];
};

type Meter = { totals: UsageTotals; maxOutputTokens: number; maxInputTokens: number; onChange?: (totals: UsageTotals) => void; reserved: { calls: number; output: number; input: number }; released: Array<() => void> };

const storage = new AsyncLocalStorage<Meter>();
let defaultMaxOutputTokens = 200_000;
let defaultMaxInputTokens = 0;

type Price = { input: number; output: number; until?: string };
/**
 * Standard paid-tier prices per 1M tokens, USD, from the official Gemini API pricing
 * page (output prices include thinking tokens). Entries are date-aware where Google
 * publishes a price change: the first entry whose `until` is still in the future
 * applies. Unlisted models report no estimate rather than a guess.
 */
const PRICES: Record<string, Price[]> = {
  "gemini-3.8-flash": [{ input: 0.75, output: 3.75, until: "2027-01-01T00:00:00Z" }, { input: 1.5, output: 7.5 }],
  "gemini-3.6-flash": [{ input: 0.75, output: 3.75, until: "2027-01-01T00:00:00Z" }, { input: 1.5, output: 7.5 }],
  "gemini-3.5-flash-lite": [{ input: 0.3, output: 2.5 }],
  "gemini-4-hydrogen": [{ input: 1.5, output: 7.5 }],
};

export function priceFor(model: string, at = new Date()): { input: number; output: number } | undefined {
  const price = PRICES[model]?.find((entry) => !entry.until || at < new Date(entry.until));
  return price ? { input: price.input, output: price.output } : undefined;
}

/** Estimated USD cost; thinking tokens must already be included in outputTokens. */
export function estimateCostUsd(model: string, inputTokens: number, outputTokens: number, at = new Date()): number | null {
  const price = priceFor(model, at);
  return price ? Number(((inputTokens * price.input + outputTokens * price.output) / 1_000_000).toFixed(6)) : null;
}

function limit(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

export function configureUsageLimits(environment: Record<string, string | undefined>): void {
  defaultMaxOutputTokens = limit(environment.FORGEWEB_MAX_OUTPUT_TOKENS_PER_BUILD) ?? defaultMaxOutputTokens;
  defaultMaxInputTokens = limit(environment.FORGEWEB_MAX_INPUT_TOKENS_PER_BUILD) ?? defaultMaxInputTokens;
}

export function emptyUsage(): UsageTotals {
  return { calls: 0, failedCalls: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, estimatedCostUsd: 0, recent: [] };
}

export function withUsage<T>(totals: UsageTotals, operation: () => Promise<T>, onChange?: (totals: UsageTotals) => void, maxOutputTokens = defaultMaxOutputTokens, maxInputTokens = defaultMaxInputTokens): Promise<T> {
  return storage.run({ totals, maxOutputTokens, maxInputTokens, onChange, reserved: { calls: 0, output: 0, input: 0 }, released: [] }, operation);
}

/**
 * Throws before a paid request when the current build has spent its output budget,
 * or when the request's estimated input would take the build past its input budget.
 * 0 disables a limit.
 */
export function assertWithinBudget(provider: string, estimatedInputTokens = 0): void {
  const meter = storage.getStore();
  if (!meter) return;
  const { totals, maxOutputTokens, maxInputTokens } = meter;
  if (maxOutputTokens > 0 && totals.outputTokens >= maxOutputTokens) {
    throw new ApiError(429, "GENERATION_BUDGET_EXCEEDED", `This build reached its output-token budget (${totals.outputTokens}/${maxOutputTokens}, FORGEWEB_MAX_OUTPUT_TOKENS_PER_BUILD). No further ${provider} request was made; saved files are kept and the build can be resumed after raising the limit.`);
  }
  if (maxInputTokens > 0 && totals.inputTokens + estimatedInputTokens > maxInputTokens) {
    throw new ApiError(429, "GENERATION_BUDGET_EXCEEDED", `The next ${provider} request (about ${estimatedInputTokens} input tokens) would exceed this build's input-token budget (${totals.inputTokens}/${maxInputTokens} used, FORGEWEB_MAX_INPUT_TOKENS_PER_BUILD). It was not sent; saved files are kept and the build can be resumed after raising the limit.`);
  }
}

/**
 * The output cap for the next request: never more than the build has left, so one
 * response (thinking included) cannot overshoot the budget.
 */
export function outputTokenCap(requested: number, provider = "provider"): number {
  const meter = storage.getStore();
  if (!meter || meter.maxOutputTokens === 0) return requested;
  const cap = Math.max(0, Math.min(requested, meter.maxOutputTokens - meter.totals.outputTokens));
  // A request whose cap was cut below a useful size would only truncate while its
  // input is still billed, so it is not sent at all.
  if (cap < requested && cap < MIN_USEFUL_OUTPUT_TOKENS) {
    throw new ApiError(429, "GENERATION_BUDGET_EXCEEDED", `Only ${cap} output tokens remain in this build's budget (${meter.totals.outputTokens}/${meter.maxOutputTokens}, FORGEWEB_MAX_OUTPUT_TOKENS_PER_BUILD), too few for a complete response. No ${provider} request was sent; saved files are kept and the build can be resumed after raising the limit.`);
  }
  return cap;
}

/**
 * Reserves the budget of one request while it is running, so requests sent at the same time
 * cannot overshoot the build's limits together. A request that does not fit beside the
 * running ones waits for them; one that does not fit on its own is clamped or refused by
 * the two rules above. `release` must be called after the request has been recorded.
 */
export async function reserveModelCall(requestedOutput: number, provider: string, estimatedInputTokens: number): Promise<{ cap: number; release: () => void }> {
  const meter = storage.getStore();
  if (!meter) return { cap: requestedOutput, release: () => undefined };
  const { totals, maxOutputTokens, maxInputTokens, reserved } = meter;
  const fits = () => (maxOutputTokens === 0 || totals.outputTokens + reserved.output + requestedOutput <= maxOutputTokens)
    && (maxInputTokens === 0 || totals.inputTokens + reserved.input + estimatedInputTokens <= maxInputTokens);
  while (reserved.calls > 0 && !fits()) await new Promise<void>((resolve) => { meter.released.push(resolve); });
  assertWithinBudget(provider, estimatedInputTokens);
  const cap = outputTokenCap(requestedOutput, provider);
  reserved.calls++; reserved.output += cap; reserved.input += estimatedInputTokens;
  let open = true;
  return { cap, release: () => {
    if (!open) return;
    open = false;
    reserved.calls--; reserved.output -= cap; reserved.input -= estimatedInputTokens;
    for (const wake of meter.released.splice(0)) wake();
  } };
}

/** Below this, a clamped request would truncate rather than return usable output. */
export const MIN_USEFUL_OUTPUT_TOKENS = 1_024;

export function recordModelCall(call: Omit<ModelCall, "at">): void {
  const meter = storage.getStore();
  if (!meter) return;
  const totals = meter.totals;
  totals.calls++;
  if (call.status === "error") totals.failedCalls++;
  totals.inputTokens += call.inputTokens ?? 0;
  totals.outputTokens += call.outputTokens ?? 0;
  totals.thinkingTokens += call.thinkingTokens ?? 0;
  if (call.inputTokens || call.outputTokens) {
    const cost = estimateCostUsd(call.model, call.inputTokens ?? 0, call.outputTokens ?? 0);
    totals.estimatedCostUsd = cost !== null && totals.estimatedCostUsd !== null ? Number((totals.estimatedCostUsd + cost).toFixed(6)) : null;
  }
  totals.lastProvider = call.provider;
  totals.lastModel = call.model;
  totals.lastTask = call.task;
  totals.recent = [...totals.recent, { ...call, at: new Date().toISOString() }].slice(-40);
  meter.onChange?.(totals);
}

export function currentUsage(): UsageTotals | undefined {
  return storage.getStore()?.totals;
}
