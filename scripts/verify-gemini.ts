/**
 * Minimal Gemini API verification (Stage 3). Never prints the API key.
 *
 *   node --experimental-strip-types scripts/verify-gemini.ts --metadata-only
 *       Free metadata calls only: confirms authentication and that the configured
 *       model(s) exist and support generateContent. No tokens are generated.
 *   node --experimental-strip-types scripts/verify-gemini.ts
 *       Additionally sends ONE tiny "Return only the word OK." request per distinct
 *       configured model (256-token output cap, thinking included) and records tokens, latency and cost.
 *
 * Results are written to .forgeweb-data/gemini-verification.json (git-ignored).
 */
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { geminiApiKey, loadServerEnvironment, sanitizeEnvironment } from "../server/config.ts";
import { geminiModelConfiguration } from "../server/providers/model-registry.ts";
import { classifyHttpFailure, actionFor } from "../server/providers/errors.ts";
import { redactProviderDetail } from "../server/providers/transport.ts";
import { estimateCostUsd } from "../server/providers/usage.ts";

loadServerEnvironment();
const environment = sanitizeEnvironment(process.env);
const key = geminiApiKey(environment);
const metadataOnly = process.argv.includes("--metadata-only");
const base = "https://generativelanguage.googleapis.com/v1beta";

if (!key) {
  console.error("GEMINI_API_KEY is not configured (blank or placeholder). Add it to .env.local; nothing was sent.");
  process.exit(2);
}
console.log(`API key: present (${key.length} characters; value not shown).`);

const { model, models } = geminiModelConfiguration(environment);
const distinct = [...new Set([model, ...Object.values(models)])];
const report: Record<string, unknown> = { checkedAt: new Date().toISOString(), endpoint: base, metadataOnly, models: [] as unknown[] };

async function call(path: string, init?: RequestInit) {
  const started = Date.now();
  const response = await fetch(`${base}/${path}`, { ...init, headers: { "content-type": "application/json", "x-goog-api-key": key!, ...(init?.headers ?? {}) } });
  const text = redactProviderDetail(await response.text(), key!);
  return { status: response.status, ok: response.ok, latencyMs: Date.now() - started, body: text };
}

let failed = false;
for (const id of distinct) {
  const entry: Record<string, unknown> = { model: id };
  (report.models as unknown[]).push(entry);
  const meta = await call(`models/${encodeURIComponent(id)}`);
  entry.metadataStatus = meta.status;
  if (!meta.ok) {
    const kind = classifyHttpFailure(meta.status, meta.body);
    entry.available = false; entry.error = `${kind}: ${meta.body.replace(/\s+/g, " ").slice(0, 300)}`; entry.action = actionFor(kind, "Gemini");
    console.log(`✖ ${id}: HTTP ${meta.status} (${kind}). ${entry.action}`);
    failed = true;
    continue;
  }
  const info = JSON.parse(meta.body) as { supportedGenerationMethods?: string[]; outputTokenLimit?: number; inputTokenLimit?: number; thinking?: boolean };
  entry.available = true;
  entry.supportsGenerateContent = info.supportedGenerationMethods?.includes("generateContent") ?? null;
  entry.inputTokenLimit = info.inputTokenLimit; entry.outputTokenLimit = info.outputTokenLimit;
  console.log(`✔ ${id}: available; generateContent ${entry.supportsGenerateContent === false ? "NOT supported" : "supported"}; limits in/out ${info.inputTokenLimit ?? "?"}/${info.outputTokenLimit ?? "?"}.`);
  if (entry.supportsGenerateContent === false) { failed = true; continue; }
  if (metadataOnly) continue;
  const generation = await call(`models/${encodeURIComponent(id)}:generateContent`, { method: "POST", body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Return only the word OK." }] }], generationConfig: { maxOutputTokens: 256, temperature: 0, ...(/^gemini-[34](?:[.-]|$)/.test(id) ? { thinkingConfig: { thinkingLevel: "low" } } : {}) } }) });
  entry.generationStatus = generation.status; entry.latencyMs = generation.latencyMs;
  if (!generation.ok) {
    const kind = classifyHttpFailure(generation.status, generation.body);
    entry.error = `${kind}: ${generation.body.replace(/\s+/g, " ").slice(0, 300)}`;
    console.log(`✖ ${id}: test request HTTP ${generation.status} (${kind}). ${actionFor(kind, "Gemini")}`);
    failed = true;
    continue;
  }
  const payload = JSON.parse(generation.body) as { usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number; totalTokenCount?: number }; candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string; thought?: boolean }> } }> };
  const text = payload.candidates?.[0]?.content?.parts?.filter((part) => !part.thought).map((part) => part.text ?? "").join("").trim();
  const usage = payload.usageMetadata ?? {};
  const output = (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0);
  entry.reply = text?.slice(0, 40); entry.finishReason = payload.candidates?.[0]?.finishReason;
  entry.usage = usage;
  entry.estimatedCostUsd = estimateCostUsd(id, usage.promptTokenCount ?? 0, output);
  const passed = /^ok\.?$/i.test(text ?? "");
  entry.result = passed ? "pass" : "unexpected-reply";
  if (!passed) failed = true;
  console.log(`${passed ? "✔" : "✖"} ${id}: replied "${text?.slice(0, 20)}" in ${generation.latencyMs} ms; tokens in ${usage.promptTokenCount ?? "?"}, out ${usage.candidatesTokenCount ?? "?"}, thinking ${usage.thoughtsTokenCount ?? 0}; estimated cost ${entry.estimatedCostUsd === null ? "unavailable (no verified price)" : `$${entry.estimatedCostUsd}`}.`);
}

const directory = resolve(environment.FORGEWEB_DATA_DIR ?? ".forgeweb-data");
await mkdir(directory, { recursive: true });
await writeFile(resolve(directory, "gemini-verification.json"), JSON.stringify(report, null, 2), { mode: 0o600 });
console.log(`Report: ${resolve(directory, "gemini-verification.json")}`);
process.exit(failed ? 1 : 0);
