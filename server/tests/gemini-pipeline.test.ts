import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonStore } from "../store.ts";
import { BuildWorkflow, explicitCrudPlan } from "../workflow.ts";
import { ApiError } from "../lib.ts";
import { missingProviderMessage } from "../config.ts";
import { createGenerationProviderFromEnv, GeminiGenerationProvider, type ApplicationGenerationProvider, type ProviderPlan } from "../providers/generation-provider.ts";
import { GenerationEvidence } from "../providers/generation-evidence.ts";
import { emptyUsage, estimateCostUsd, priceFor, withUsage } from "../providers/usage.ts";
import { DEFAULT_GEMINI_MODEL } from "../providers/model-registry.ts";
import { generateFrontendPages } from "../generation/page-generation.ts";
import {apiModuleFixture,applicationSchemaFixture,packageManifestFixture} from "./fixtures/application-schema.ts";
import type { MasterSpecification } from "../domain.ts";

// Every test here is offline: fetch is mocked or never reached. No paid request is made.

const TASK_PROMPT = "Build a task management application with a React and TypeScript frontend, a Python FastAPI backend and SQLite database. Users should be able to create, view, update and delete tasks. Include a clean dashboard, task status filters and responsive layout. Connect all frontend operations to real backend endpoints and persist task data.";

const plan: ProviderPlan = {
  productName: "Task Board", productKind: "generic", summary: "Task management with status filters.", roles: ["Member"], entities: ["Task"],
  requirements: [{ title: "Manage tasks", description: "Create, view, update and delete tasks.", acceptanceCriteria: ["Tasks persist."], priority: "P0" }],
  frontendPages: ["Dashboard"], frontendComponents: ["TaskList"], visualDirection: "Clean dashboard", designFingerprint: "fp", navigationPattern: "sidebar",
  interactionMap: ["Filter by status"], backendModules: ["tasks"], apiRoutes: ["GET /api/tasks"], dataRules: ["title required"], security: ["validate input"],
} as unknown as ProviderPlan;

function fakeProvider(overrides: Partial<ApplicationGenerationProvider> & { staged?: boolean } = {}) {
  const calls = { plan: 0, generate: 0 };
  const provider = {
    id: "google-gemini", mode: "gemini", model: "gemini-3.8-flash",
    async plan() { calls.plan++; return plan; },
    async generate() { calls.generate++; throw new ApiError(422, "MODEL_FRONTEND_FILE_INVALID", "fixture rejection"); },
    ...overrides,
  } as unknown as ApplicationGenerationProvider;
  return { provider, calls };
}

async function withWorkflow<T>(provider: ApplicationGenerationProvider | undefined, run: (workflow: BuildWorkflow) => Promise<T>, options: ConstructorParameters<typeof BuildWorkflow>[5] = {}): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "gemini-pipeline-"));
  const store = new JsonStore(dir);
  try { await store.initialize(); return await run(new BuildWorkflow(store, 0, provider, undefined, false, options)); }
  finally { store.close(); await rm(dir, { recursive: true, force: true }); }
}

async function settle(workflow: BuildWorkflow, id: string, statuses: string[]) {
  for (let i = 0; i < 2000; i++) { const view = workflow.get(id); if (statuses.includes(view.status)) return view; await new Promise((resolve) => setTimeout(resolve, 5)); }
  throw new Error(`Build timeout: ${workflow.get(id).status}`);
}

async function fullSpecification(): Promise<MasterSpecification> {
  const dir = await mkdtemp(join(tmpdir(), "gemini-spec-"));
  const store = new JsonStore(dir);
  try {
    await store.initialize();
    const workflow = new BuildWorkflow(store, 0, undefined, undefined, true);
    const build = await workflow.create("Build a cafe website with menu and reservations.");
    const view = await settle(workflow, build.id, ["awaiting_confirmation"]);
    const spec = structuredClone(view.specification!);
    spec.architecture.backend.routes = undefined;
    spec.architecture.frontend.pages = ["Home", "Menu"];
    spec.productName = "Cafe Fixture";
    return spec;
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
}

const geminiReply = (body: object, usage = { promptTokenCount: 200, candidatesTokenCount: 80, thoughtsTokenCount: 20 }, finishReason = "STOP") =>
  new Response(JSON.stringify({ usageMetadata: usage, candidates: [{ finishReason, content: { parts: [{ text: JSON.stringify(body) }] } }] }));

test("prompts the CRUD parser cannot map go to the AI provider; complete field definitions keep the built-in builder", async () => {
  assert.equal(explicitCrudPlan(TASK_PROMPT), undefined, "the task-manager prompt must not be captured by the CRUD parser");
  assert.equal(explicitCrudPlan("Build an inventory management application."), undefined);
  assert.equal(explicitCrudPlan("Build a library CRUD website."), undefined, "an incomplete CRUD prompt goes to AI instead of failing");
  assert.equal(explicitCrudPlan("Build an inventory CRUD website. Items: name, SKU (unique), quantity (integer, min 0).")?.resources[0].key, "items");
  assert.ok(explicitCrudPlan("Build a student management system with student name, fees, USN and branch."), "complete field definitions stay with the built-in builder");

  const ai = fakeProvider();
  await withWorkflow(ai.provider, async (workflow) => {
    const build = await workflow.create(TASK_PROMPT);
    const view = await settle(workflow, build.id, ["awaiting_confirmation", "failed"]);
    assert.equal(view.status, "awaiting_confirmation", view.error?.message);
    assert.equal(ai.calls.plan, 1, "Gemini planned the architecture");
    assert.equal(view.specification?.crud, undefined);
    assert.equal(view.specification?.generator?.provider, "google-gemini");
    assert.equal(view.specification?.generator?.model, "gemini-3.8-flash");
  });

  const crud = fakeProvider();
  await withWorkflow(crud.provider, async (workflow) => {
    const build = await workflow.create("Build an inventory CRUD website. Items: name, SKU (unique), quantity (integer, min 0).");
    const view = await settle(workflow, build.id, ["awaiting_confirmation", "failed"]);
    assert.equal(view.status, "awaiting_confirmation");
    assert.equal(crud.calls.plan, 0, "an explicit CRUD prompt makes no paid request");
    assert.ok(view.specification?.crud);
    assert.equal(view.specification?.generator?.mode, "deterministic", "the proposal says the built-in builder handles it");
  });
});

test("an explicit AI mode without a usable key refuses builds instead of using the CRUD builder", async () => {
  assert.equal(missingProviderMessage({ FORGEWEB_GENERATION_MODE: "auto" }), undefined);
  assert.equal(missingProviderMessage({ FORGEWEB_GENERATION_MODE: "deterministic" }), undefined);
  const message = missingProviderMessage({ FORGEWEB_GENERATION_MODE: "gemini", GEMINI_API_KEY: "replace_with_your_key" })!;
  assert.match(message, /GEMINI_API_KEY/);
  assert.match(message, /\.env\.local/);
  assert.match(message, /placeholder/);
  assert.doesNotMatch(message, /replace_with_your_key/, "never echoes the configured value");
  assert.equal(createGenerationProviderFromEnv({ FORGEWEB_GENERATION_MODE: "gemini", GEMINI_API_KEY: "replace_with_your_key" }), undefined);

  await withWorkflow(undefined, async (workflow) => {
    assert.equal(workflow.generationStatus().configurationError, message);
    const build = await workflow.create("Build an inventory CRUD website. Items: name, SKU (unique), quantity (integer, min 0).");
    const view = await settle(workflow, build.id, ["awaiting_confirmation", "failed"]);
    assert.equal(view.status, "failed");
    assert.equal(view.error?.code, "PROVIDER_NOT_CONFIGURED");
    assert.equal(view.specification?.crud, undefined, "no CRUD proposal was substituted");
  }, { configurationError: message });
});

test("the server's Gemini provider uses one stable model and the schema-first staged pipeline", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gemini-staged-"));
  try {
    assert.equal(DEFAULT_GEMINI_MODEL, "gemini-3.8-flash");
    const provider = createGenerationProviderFromEnv({ FORGEWEB_GENERATION_MODE: "gemini", GEMINI_API_KEY: "AIzaTestKeyForStagedPipeline000000" }, { evidence: new GenerationEvidence(dir) }) as GeminiGenerationProvider;
    assert.ok(provider instanceof GeminiGenerationProvider);
    assert.equal(provider.model, "gemini-3.8-flash");
    assert.equal(provider.staged, true);
    assert.equal(new GeminiGenerationProvider("key").staged, false, "direct construction keeps the single-manifest path");

    const spec = await fullSpecification();
    const seen: Array<{ url: string; headers: Record<string, string>; body: { generationConfig: { maxOutputTokens: number; thinkingConfig?: object; responseJsonSchema: { properties: { files: { items: { properties: { path: { enum: string[] } } } } } } } } }> = [];
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      seen.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) });
      return geminiReply({ files: [{ path: "frontend/wrong.json", content: "{}", requirementIds: ["REQ-001"] }] });
    });
    await assert.rejects(provider.generate(spec), { code: "APPLICATION_SCHEMA_INVALID" });
    assert.equal(seen.length, 1, "an invalid canonical schema stops before any source file is requested");
    const [first] = seen;
    assert.match(first.url, /\/v1beta\/models\/gemini-3\.8-flash:generateContent$/);
    assert.doesNotMatch(first.url, /key=/, "the key is sent in a header, never in the URL");
    assert.equal(first.headers["x-goog-api-key"], "AIzaTestKeyForStagedPipeline000000");
    assert.deepEqual(first.body.generationConfig.thinkingConfig, { thinkingLevel: "low" });
    assert.deepEqual(first.body.generationConfig.responseJsonSchema.properties.files.items.properties.path.enum, ["shared/application-schema.json"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("per-request output caps are clamped to the remaining build budget and the input budget is checked before sending", async (t) => {
  const sentCaps: number[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    sentCaps.push(JSON.parse(init.body as string).generationConfig.maxOutputTokens);
    return geminiReply({ status: "needs_context", message: "fixture", edits: [] }, { promptTokenCount: 300, candidatesTokenCount: 500, thoughtsTokenCount: 100 });
  });
  const provider = new GeminiGenerationProvider("key", "gemini-3.8-flash");
  const spec = { productName: "Probe", prompt: "probe", requirements: [{ id: "REQ-1", title: "t", description: "d", acceptanceCriteria: [], priority: "P0" }], architecture: { backend: { modules: [], routes: [] }, data: { rules: [] }, frontend: { pages: [] } } } as unknown as MasterSpecification;
  const edit = { prompt: "Change the headline", files: [], context: { paths: [], snippets: [] } };
  const totals = emptyUsage();
  await withUsage(totals, () => provider.edit(spec, edit), undefined, 2_000, 0);
  await withUsage(totals, () => provider.edit(spec, edit), undefined, 2_000, 0);
  assert.deepEqual(sentCaps, [2_000, 1_400], "the second request may only use the 1,400 output tokens that remain");
  assert.equal(totals.outputTokens, 1_200, "thinking is billed as output");
  await assert.rejects(withUsage(totals, () => provider.edit(spec, edit), undefined, 2_000, 0), { code: "GENERATION_BUDGET_EXCEEDED" });
  await assert.rejects(withUsage(emptyUsage(), () => provider.edit(spec, edit), undefined, 0, 100), (error: Error & { code: string }) => { assert.equal(error.code, "GENERATION_BUDGET_EXCEEDED"); assert.match(error.message, /input-token budget/); return true; });
  assert.equal(sentCaps.length, 2, "refused requests never reach the network");
});

test("staged Gemini files start at the cap the truncation retry used, never repeat a truncation at the ceiling, and stay inside the build budget", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gemini-caps-"));
  try {
    const spec = await fullSpecification();
    const content = (path: string) => path === "shared/application-schema.json" ? JSON.stringify(applicationSchemaFixture)
      : path === "frontend/preview.html" ? '<!doctype html><html><body><header>Cafe Fixture</header><main><button data-action="open">Open</button></main><script>document.body.dataset.ready="1"</script></body></html>'
      : path === "package.json" ? packageManifestFixture
      : path.endsWith("/lib/api.ts") ? apiModuleFixture
      : path === "frontend/src/lib/api.ts" ? 'import { contractRoute1 } from "./contracts";\nexport const listItems = () => contractRoute1({}, undefined);\n'
      : path.endsWith(".tsx") ? "export default function View(){return <main>Test</main>}" : path.endsWith(".ts") ? "export const value=1;" : "fixture";
    const sent: Array<{ path: string; cap: number }> = [];
    let truncatePreview = false;
    t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      const path = body.generationConfig.responseJsonSchema.properties.files.items.properties.path.enum[0] as string;
      sent.push({ path, cap: body.generationConfig.maxOutputTokens });
      if (truncatePreview && path === "frontend/preview.html") return geminiReply({ files: [] }, { promptTokenCount: 200, candidatesTokenCount: 15_900, thoughtsTokenCount: 100 }, "MAX_TOKENS");
      return geminiReply({ files: [{ path, content: content(path), requirementIds: ["REQ-001"] }] });
    });
    const provider = () => new GeminiGenerationProvider("key", "gemini-3.8-flash", new GenerationEvidence(dir), { staged: true });

    await provider().generateFrontendManifest(spec);
    assert.equal(sent.length, 11, "one request per file; nothing was repeated");
    assert.deepEqual(sent.filter(({ path }) => path !== "frontend/preview.html").map(({ cap }) => cap), Array(10).fill(12_000), "schema and source files: 2 × 6,000");
    assert.deepEqual(sent.filter(({ path }) => path === "frontend/preview.html").map(({ cap }) => cap), [16_000], "preview: 2 × 8,000");

    // A truncation at the 16,000 ceiling is billed once and stops; it is not sent again at the same cap.
    sent.length = 0; truncatePreview = true;
    await assert.rejects(provider().generateFrontendManifest({ ...spec, prompt: `${spec.prompt} (truncated preview)` }), (error: ApiError) => { assert.equal(error.code, "GEMINI_TRUNCATED"); assert.match(error.message, /not repeated/); return true; });
    assert.deepEqual(sent.filter(({ path }) => path === "frontend/preview.html").map(({ cap }) => cap), [16_000]);

    // The per-build clamp still applies to the larger caps.
    sent.length = 0; truncatePreview = false;
    await withUsage(emptyUsage(), () => provider().generateFrontendManifest({ ...spec, prompt: `${spec.prompt} (clamped)` }), undefined, 10_000, 0);
    assert.equal(sent[0].cap, 10_000, "the first request is clamped to the 10,000 tokens left in the build");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("gemini-3.8-flash cost estimates follow the published price change and unknown models are not guessed", () => {
  assert.deepEqual(priceFor("gemini-3.8-flash", new Date("2026-12-03T12:00:00Z")), { input: 0.75, output: 3.75 });
  assert.deepEqual(priceFor("gemini-3.8-flash", new Date("2027-01-02T00:00:00Z")), { input: 1.5, output: 7.5 });
  assert.equal(estimateCostUsd("gemini-3.8-flash", 1_000_000, 1_000_000, new Date("2026-12-03T12:00:00Z")), 4.5);
  assert.equal(estimateCostUsd("gemini-unpriced", 10, 10), null);
});

test("a rejected staged frontend file is retried on its own with its source, twice at most, and accepted files are never re-requested", async () => {
  const dir = await mkdtemp(join(tmpdir(), "page-retry-"));
  try {
    const spec = await fullSpecification();
    const good = (path: string) => ({ path, content: path === "shared/application-schema.json" ? JSON.stringify(applicationSchemaFixture) : path === "frontend/preview.html" ? '<!doctype html><html><body><header>Cafe Fixture</header><main><button data-action="open">Open</button></main><script>document.body.dataset.ready="1"</script></body></html>' : path === "package.json" ? packageManifestFixture : path.endsWith("/lib/api.ts") ? apiModuleFixture : path.endsWith(".tsx") ? "export default function View(){return <main>Test</main>}" : path.endsWith(".ts") ? "export const value=1;" : "fixture", requirementIds: ["REQ-001"] });
    const requested: string[] = [];
    let broken = 1;
    const result = await generateFrontendPages(spec, async (prompt, path) => {
      requested.push(path);
      if (path.endsWith("Shell.tsx") && broken > 0) { broken--; return { files: [{ ...good(path), content: "export default function Shell(){return <main>" }] }; }
      if (path.endsWith("Shell.tsx")) assert.match(prompt, /THE PREVIOUS frontend\/src\/components\/Shell\.tsx WAS REJECTED[\s\S]*Previous source: "export default function Shell/);
      if (path.endsWith("preview.html")) assert.match(prompt, /PREVIEW CHECKS: [^\n]*data-action/);
      return { files: [good(path)] };
    }, new GenerationEvidence(dir));
    assert.equal(requested.filter((path) => path.endsWith("Shell.tsx")).length, 2, "one bounded retry of the rejected file");
    assert.equal(new Set(requested).size, requested.length - 1, "no other file was requested twice");
    assert.ok(result.files.some((file) => file.path.endsWith("Shell.tsx")));

    const again: string[] = [];
    await assert.rejects(generateFrontendPages({ ...spec, prompt: `${spec.prompt} (second run)` }, async (_prompt, path) => {
      again.push(path);
      return { files: [path.endsWith("App.tsx") ? { ...good(path), content: "export default function App(){return <main>" } : good(path)] };
    }, new GenerationEvidence(dir)), { code: "MODEL_FRONTEND_FILE_INVALID" });
    assert.equal(again.filter((path) => path.endsWith("App.tsx")).length, 3, "a third rejection stops instead of looping");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a staged provider's file-level rejection fails as resumable instead of regenerating the whole application", async () => {
  const staged = fakeProvider({ staged: true } as never);
  (staged.provider as unknown as { staged: boolean }).staged = true;
  await withWorkflow(staged.provider, async (workflow) => {
    const build = await workflow.create(TASK_PROMPT);
    await settle(workflow, build.id, ["awaiting_confirmation"]);
    await workflow.confirm(build.id);
    const view = await settle(workflow, build.id, ["failed", "completed"]);
    assert.equal(view.status, "failed");
    assert.equal(view.error?.code, "MODEL_FRONTEND_FILE_INVALID");
    assert.equal(staged.calls.generate, 1, "no second whole-application generation was paid for");
  });
});

test("a backend file that redeclares a canonical contract model is rejected and retried once with the reason", async (t) => {
  const paths = ["backend/app/models/domain.py", "backend/app/schemas/contracts.py", "backend/app/services/application_service.py", "backend/app/api/routes.py", "backend/app/main.py"];
  const spec = { productName: "Probe", prompt: "probe", requirements: [{ id: "REQ-1", title: "t", description: "d", acceptanceCriteria: [], priority: "P0" }], architecture: { backend: { modules: [], routes: [] }, data: { rules: [] }, frontend: { pages: [] } }, implementationContext: { frontendTypes: {}, applicationSchema: { version: "1", models: { TaskResponse: { fields: {} } }, routes: [], workflows: [] } } } as unknown as MasterSpecification;
  const prompts: string[] = [];
  let contractsCalls = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const request = JSON.parse(init.body as string);
    const path = request.generationConfig.responseJsonSchema.properties.files.items.properties.path.enum[0];
    prompts.push(request.contents[0].parts[0].text);
    let content = path.endsWith("main.py") ? "from fastapi import FastAPI\napp = FastAPI()\n" : "VALUE = 1\n";
    if (path.endsWith("contracts.py") && contractsCalls++ === 0) content = "from pydantic import BaseModel\n\nclass TaskResponse(BaseModel):\n    id: str\n";
    return geminiReply({ files: [{ path, content, requirementIds: ["REQ-1"] }] });
  });
  const result = await new GeminiGenerationProvider("key").generateBackendManifest(spec);
  assert.deepEqual(result.files.map((file) => file.path), paths);
  assert.equal(contractsCalls, 2, "only the offending file was requested again");
  assert.equal(prompts.length, 6);
  assert.match(prompts[2], /redefines canonical contract model\(s\) TaskResponse/);
  assert.doesNotMatch(result.files[1].content, /class TaskResponse/);
});

test("a canonical-contract mismatch that names no file targets the contract and route modules", async () => {
  const { affectedPaths, repairPrompt } = await import("../generation/repair-loop.ts");
  const files = ["backend/app/schemas/contracts.py", "backend/app/api/routes.py", "backend/app/main.py"].map((path) => ({ path, content: "", digest: "", requirementIds: [] }));
  const evidence = "Docker run failed or timed out. AssertionError: Response model disagrees with canonical binding: /api/tasks";
  assert.deepEqual(affectedPaths(evidence, files as never), ["backend/app/schemas/contracts.py", "backend/app/api/routes.py"]);
  assert.match(repairPrompt({ name: "Isolated frontend and backend verification", status: "failed", evidence } as never, [], 1, 3), /import those models from app\.schemas\.generated_contracts/);
});

test("the export check accepts every standard way App.tsx default-exports App", async () => {
  const { exportsDefaultApp } = await import("../project-workspace.ts");
  assert.ok(exportsDefaultApp("export default function App() { return null; }"));
  assert.ok(exportsDefaultApp("import React from 'react';\nexport const App: React.FC = () => {\n  return null;\n};\nexport default App;\n"), "the form the live Gemini build used");
  assert.ok(exportsDefaultApp("const App = () => null;\nexport { App as default };"));
  assert.ok(exportsDefaultApp("export default class App extends React.Component {}"));
  assert.ok(!exportsDefaultApp("export const App = () => null;"), "a named export alone has no default");
  assert.ok(!exportsDefaultApp("export default Shell;"), "a different default export is not App");
  assert.ok(!exportsDefaultApp("export default App;"), "a default export of an undeclared App is rejected");
});
