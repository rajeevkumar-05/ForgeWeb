/**
 * Central Gemini model configuration. ForgeWeb uses ONE model for every task by
 * default (FORGEWEB_GEMINI_MODEL). A per-task override exists only so a task can be
 * moved to another verified model if measurements show the primary model cannot
 * handle it; nothing else in the codebase names a Gemini model directly.
 */
export type GenerationTask = "planning" | "frontend" | "backend" | "repair" | "edit";
export type TaskModels = Partial<Record<GenerationTask, string>>;

// Stable on the Gemini Developer API (models page, checked 2026-12-03); thinking levels low|medium|high.
export const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
export const GENERATION_TASKS: GenerationTask[] = ["planning", "frontend", "backend", "repair", "edit"];
const MODEL_ID = /^[a-z0-9][a-z0-9.-]{1,79}$/;

/** Files requested from Gemini at the same time. More than an app has independent files gains nothing. */
export const DEFAULT_PARALLEL_REQUESTS = 12;
/** Writes single files while the build's own model is limited or overloaded; stable, cheaper, with limits of its own. */
export const DEFAULT_FALLBACK_MODEL = "gemini-3.5-flash-lite";

export function geminiModelConfiguration(environment: Record<string, string | undefined>): { model: string; models: TaskModels; timeoutMs: number; parallel: number; fallbackModel?: string } {
  const model = validModel(environment.FORGEWEB_GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL, "FORGEWEB_GEMINI_MODEL");
  const models: TaskModels = {};
  for (const task of GENERATION_TASKS) {
    const name = `GEMINI_MODEL_${task.toUpperCase()}`;
    const value = environment[name]?.trim();
    if (value && value !== model) models[task] = validModel(value, name);
  }
  const seconds = Number(environment.FORGEWEB_GEMINI_TIMEOUT_SECONDS);
  const timeoutMs = Number.isFinite(seconds) && seconds >= 10 ? Math.min(seconds, 290) * 1000 : 180_000;
  const requests = Number(environment.FORGEWEB_PARALLEL_REQUESTS || DEFAULT_PARALLEL_REQUESTS);
  const parallel = Number.isInteger(requests) && requests >= 1 ? Math.min(requests, 24) : DEFAULT_PARALLEL_REQUESTS;
  const fallback = environment.FORGEWEB_GEMINI_FALLBACK_MODEL?.trim() || DEFAULT_FALLBACK_MODEL;
  const fallbackModel = /^(?:none|off)$/i.test(fallback) || fallback === model ? undefined : validModel(fallback, "FORGEWEB_GEMINI_FALLBACK_MODEL");
  return { model, models, timeoutMs, parallel, ...(fallbackModel ? { fallbackModel } : {}) };
}

function validModel(value: string, name: string): string {
  if (!MODEL_ID.test(value)) throw new Error(`${name} must be a Gemini model ID such as gemini-4-hydrogen (lowercase letters, digits, dots and hyphens).`);
  return value;
}
