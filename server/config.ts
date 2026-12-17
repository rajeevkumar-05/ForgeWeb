import { resolve } from "node:path";
import { loadEnvFile } from "node:process";
import { DEFAULT_GEMINI_MODEL } from "./providers/model-registry.ts";

export type Environment = Record<string, string | undefined>;

/**
 * Values copied from .env.example (or typical tutorials) that are clearly not real
 * credentials. They must never create a provider: a fake key turns every failover
 * into a guaranteed 401 that hides the real error.
 */
const PLACEHOLDER = /^(?:replace[_-]|your[_-]|change[_-]?me|placeholder|example|dummy|xxx+$|<[^>]*>$|\.\.\.$|todo$)/i;
const SECRET_NAME = /(?:_API_KEY|_TOKEN|_SECRET|^GEMINI_FALLBACK_API_KEY_\d)$/;

export function configuredSecret(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || PLACEHOLDER.test(trimmed)) return undefined;
  return trimmed;
}

export function isPlaceholderSecret(value: string | undefined): boolean {
  return Boolean(value?.trim()) && !configuredSecret(value);
}

/** Copy of the environment with blank or placeholder credentials removed. */
export function sanitizeEnvironment(environment: Environment): Environment {
  const clean: Environment = { ...environment };
  for (const [name, value] of Object.entries(environment)) {
    if (SECRET_NAME.test(name)) clean[name] = configuredSecret(value);
  }
  return clean;
}

/**
 * GEMINI_API_KEY is the documented setting. GOOGLE_API_KEY is accepted only as a
 * fallback so an unrelated machine-wide Google key cannot silently override it.
 */
export function geminiApiKey(environment: Environment): string | undefined {
  return configuredSecret(environment.GEMINI_API_KEY) ?? configuredSecret(environment.GOOGLE_API_KEY);
}

/** Every credential value, for redaction. Never returned to clients or logged. */
export function secretValues(environment: Environment): string[] {
  return Object.entries(environment)
    .filter(([name, value]) => /KEY|TOKEN|SECRET|PASSWORD/i.test(name) && configuredSecret(value) && value!.trim().length > 5)
    .map(([, value]) => value!.trim());
}

/**
 * Loads server-side configuration the same way for `npm run dev:api` as Vite does
 * for `npm run dev`: .env.local first, then .env. Already-set process variables
 * win, and earlier files win over later ones (Node never overwrites a set variable).
 */
export function loadServerEnvironment(directory = process.cwd()): string[] {
  const loaded: string[] = [];
  for (const name of [".env.local", ".env"]) {
    try { loadEnvFile(resolve(directory, name)); loaded.push(name); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return loaded;
}

export type ProviderConfigurationReport = {
  mode: string;
  providers: Array<{ id: string; configured: boolean; model?: string; note?: string }>;
  warnings: string[];
  /** An explicitly selected AI mode that cannot run; builds are refused, never downgraded. */
  error?: string;
};

/** Credentials each explicitly selected AI mode needs (names only, never values). */
const REQUIRED_CREDENTIALS: Record<string, string> = {
  gemini: "GEMINI_API_KEY",
  groq: "GROQ_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  dual: "GROQ_API_KEY and OPENROUTER_API_KEY",
  split: "GEMINI_API_KEY plus GROQ_API_KEY or OPENROUTER_API_KEY",
  "gemini-python": "GEMINI_API_KEY plus GROQ_API_KEY or OPENROUTER_API_KEY",
};

/**
 * The message shown when FORGEWEB_GENERATION_MODE names an AI mode but no provider
 * could be created. `auto` may fall back to the labelled built-in CRUD builder;
 * an explicit AI mode never does.
 */
export function missingProviderMessage(raw: Environment, reason?: string): string | undefined {
  const mode = (raw.FORGEWEB_GENERATION_MODE?.trim() || "auto").toLowerCase();
  if (mode === "auto" || mode === "deterministic") return undefined;
  const needed = REQUIRED_CREDENTIALS[mode];
  const placeholder = needed && needed.split(/ and | plus | or /).some((name) => isPlaceholderSecret(raw[name.trim()]));
  return [
    `FORGEWEB_GENERATION_MODE=${mode} is selected but cannot run${reason ? `: ${reason}` : "."}`,
    needed ? `Set ${needed} in .env.local (server-side, git-ignored)${placeholder ? "; the current value is a placeholder" : ""}, then restart the API server.` : "Check that mode's settings in .env.local, then restart the API server.",
    "Builds are refused rather than silently using the built-in CRUD builder. Set FORGEWEB_GENERATION_MODE=deterministic to use that builder on purpose.",
  ].join(" ");
}

/** Safe, secret-free description of the generation configuration for /api/health. */
export function describeConfiguration(raw: Environment): ProviderConfigurationReport {
  const environment = sanitizeEnvironment(raw);
  const warnings: string[] = [];
  for (const [name, value] of Object.entries(raw)) {
    if (SECRET_NAME.test(name) && isPlaceholderSecret(value)) warnings.push(`${name} contains a placeholder value and is ignored.`);
  }
  if (configuredSecret(raw.GEMINI_API_KEY) && configuredSecret(raw.GOOGLE_API_KEY)) warnings.push("Both GEMINI_API_KEY and GOOGLE_API_KEY are set; GEMINI_API_KEY is used.");
  const mode = (environment.FORGEWEB_GENERATION_MODE ?? "auto").toLowerCase();
  const gemini = Boolean(geminiApiKey(environment));
  if (mode === "deterministic") warnings.push("FORGEWEB_GENERATION_MODE=deterministic: AI generation is disabled and only the built-in CRUD builder runs.");
  else if (mode === "auto" && !gemini && !environment.GROQ_API_KEY && !environment.OPENROUTER_API_KEY && !environment.FREELLMAPI_API_KEY && !environment.OPENAI_API_KEY) warnings.push("No AI provider credential is configured; the built-in CRUD builder is used. Add GEMINI_API_KEY to .env.local to enable Gemini.");
  return {
    mode,
    providers: [
      { id: "gemini", configured: gemini, model: environment.FORGEWEB_GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL },
      { id: "groq", configured: Boolean(environment.GROQ_API_KEY), model: environment.FORGEWEB_GROQ_MODEL ?? "qwen/qwen3.8-27b" },
      { id: "openrouter", configured: Boolean(environment.OPENROUTER_API_KEY), model: environment.FORGEWEB_OPENROUTER_MODEL ?? "openai/gpt-5.3-codex" },
      { id: "freellmapi", configured: Boolean(environment.FREELLMAPI_API_KEY), model: environment.FREELLMAPI_MODEL ?? "auto", note: environment.FORGEWEB_FREELLMAPI_ENABLED === "true" ? "enabled" : "disabled" },
      { id: "ollama", configured: Boolean(environment.OLLAMA_MODEL), model: environment.OLLAMA_MODEL, note: "local, used only by freellmapi-frontend-local-backend mode" },
    ],
    warnings,
  };
}
