import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configuredSecret, describeConfiguration, geminiApiKey, loadServerEnvironment, sanitizeEnvironment, secretValues } from "../config.ts";
import { createGenerationProviderFromEnv } from "../providers/generation-provider.ts";
import { redactProviderDetail } from "../providers/transport.ts";

const SENTINEL = "AIzaSENTINEL-real-looking-key-0123456789";

test("placeholder and blank credentials are treated as unconfigured", () => {
  for (const value of [undefined, "", "  ", "replace_with_your_google_ai_studio_key", "replace_with_your_rotated_groq_key", "your_paid_api_key", "YOUR-KEY", "changeme", "<your key>", "..."]) {
    assert.equal(configuredSecret(value), undefined, String(value));
  }
  assert.equal(configuredSecret("  gemini-test-key  "), "gemini-test-key");
  const clean = sanitizeEnvironment({ GROQ_API_KEY: "replace_with_your_rotated_groq_key", GEMINI_API_KEY: "real-key", GEMINI_FALLBACK_API_KEY_1: "your_key", FORGEWEB_GENERATION_MODE: "auto" });
  assert.equal(clean.GROQ_API_KEY, undefined);
  assert.equal(clean.GEMINI_FALLBACK_API_KEY_1, undefined);
  assert.equal(clean.GEMINI_API_KEY, "real-key");
  assert.equal(clean.FORGEWEB_GENERATION_MODE, "auto");
});

test("GEMINI_API_KEY takes precedence over a machine-wide GOOGLE_API_KEY", () => {
  assert.equal(geminiApiKey({ GEMINI_API_KEY: "gemini-key", GOOGLE_API_KEY: "google-key" }), "gemini-key");
  assert.equal(geminiApiKey({ GOOGLE_API_KEY: "google-key" }), "google-key");
  assert.equal(geminiApiKey({ GEMINI_API_KEY: "replace_with_your_google_ai_studio_key", GOOGLE_API_KEY: "google-key" }), "google-key");
  assert.equal(geminiApiKey({ GEMINI_API_KEY: "" }), undefined);
});

test("copied .env.example placeholders never create providers or fake failover chains", () => {
  const placeholders = { FORGEWEB_GENERATION_MODE: "auto", GROQ_API_KEY: "replace_with_your_rotated_groq_key", OPENROUTER_API_KEY: "replace_with_your_rotated_openrouter_key", GEMINI_API_KEY: "replace_with_your_google_ai_studio_key" };
  assert.equal(createGenerationProviderFromEnv(placeholders), undefined);
  const geminiOnly = createGenerationProviderFromEnv({ ...placeholders, GEMINI_API_KEY: "gemini-test-key" });
  assert.equal(geminiOnly?.id, "google-gemini");
  assert.equal(createGenerationProviderFromEnv({ ...placeholders, GEMINI_API_KEY: "gemini-test-key", FORGEWEB_GENERATION_MODE: "deterministic" }), undefined);
});

test("configuration report is secret-free and explains disabled or missing AI", () => {
  const report = describeConfiguration({ GEMINI_API_KEY: SENTINEL, GOOGLE_API_KEY: "AIzaOTHER-machine-key-0123456789", GROQ_API_KEY: "replace_with_your_rotated_groq_key" });
  const json = JSON.stringify(report);
  assert.ok(!json.includes(SENTINEL));
  assert.ok(!json.includes("AIzaOTHER"));
  assert.equal(report.providers.find((provider) => provider.id === "gemini")?.configured, true);
  assert.equal(report.providers.find((provider) => provider.id === "groq")?.configured, false);
  assert.ok(report.warnings.some((warning) => /GROQ_API_KEY contains a placeholder/.test(warning)));
  assert.ok(report.warnings.some((warning) => /GEMINI_API_KEY is used/.test(warning)));
  assert.ok(describeConfiguration({ FORGEWEB_GENERATION_MODE: "deterministic" }).warnings.some((warning) => /AI generation is disabled/.test(warning)));
  assert.ok(describeConfiguration({}).warnings.some((warning) => /No AI provider credential/.test(warning)));
});

test("provider error details redact configured keys, bearer tokens and key query parameters", () => {
  const detail = redactProviderDetail(`bad key ${SENTINEL} url=https://x.test/v1?key=abc123secret&x=1 Authorization: Bearer sk-or-v1-abcdefghijk "x-goog-api-key": "plainsecretvalue"`, [SENTINEL]);
  assert.ok(!detail.includes(SENTINEL));
  assert.ok(!detail.includes("abc123secret"));
  assert.ok(!detail.includes("abcdefghijk"));
  assert.ok(!detail.includes("plainsecretvalue"));
  assert.deepEqual(secretValues({ GEMINI_API_KEY: SENTINEL, GROQ_API_KEY: "replace_x", FORGEWEB_GENERATION_MODE: "auto" }), [SENTINEL]);
});

test("server configuration loads .env.local before .env and never overrides set variables", async () => {
  const directory = await mkdtemp(join(tmpdir(), "forgeweb-env-"));
  const names = ["FORGEWEB_TEST_LOCAL_WINS", "FORGEWEB_TEST_ENV_ONLY", "FORGEWEB_TEST_PROCESS_WINS"];
  try {
    process.env.FORGEWEB_TEST_PROCESS_WINS = "process";
    await writeFile(join(directory, ".env.local"), "FORGEWEB_TEST_LOCAL_WINS=local\nFORGEWEB_TEST_PROCESS_WINS=local\n");
    await writeFile(join(directory, ".env"), "FORGEWEB_TEST_LOCAL_WINS=env\nFORGEWEB_TEST_ENV_ONLY=env\n");
    assert.deepEqual(loadServerEnvironment(directory), [".env.local", ".env"]);
    assert.equal(process.env.FORGEWEB_TEST_LOCAL_WINS, "local");
    assert.equal(process.env.FORGEWEB_TEST_ENV_ONLY, "env");
    assert.equal(process.env.FORGEWEB_TEST_PROCESS_WINS, "process");
    assert.deepEqual(loadServerEnvironment(join(directory, "missing")), []);
  } finally {
    for (const name of names) delete process.env[name];
    await rm(directory, { recursive: true, force: true });
  }
});
