import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateSchemaStage, normalizeWorkflowSteps } from "../generation/schema-stage.ts";
import { validateApplicationSchema } from "../generation/application-schema.ts";
import { GenerationEvidence } from "../providers/generation-evidence.ts";
import { applicationSchemaFixture } from "./fixtures/application-schema.ts";
import type { MasterSpecification } from "../domain.ts";

// Offline: the model is a local function; no network request is made.

type Schema = typeof applicationSchemaFixture & { workflows: Array<{ name: string; steps: Array<Record<string, unknown>> }> };

/** The fixture plus a status-only negative step that omits `assertions`, as Gemini returned live. */
function schemaWithStatusOnlyStep(): Schema {
  const schema = structuredClone(applicationSchemaFixture) as Schema;
  schema.workflows[0].steps.unshift({ method: "POST", path: "/api/items", body: { name: "" }, expectedStatus: 422 });
  return schema;
}

test("a status-only workflow step without assertions is treated as an empty list, not a rejected schema", () => {
  const raw = JSON.stringify(schemaWithStatusOnlyStep());
  assert.throws(() => validateApplicationSchema(JSON.parse(raw)), /Step assertions must be an array/);
  const fixed = JSON.parse(normalizeWorkflowSteps(raw)) as Schema;
  assert.deepEqual(fixed.workflows[0].steps[0].assertions, []);
  assert.doesNotThrow(() => validateApplicationSchema(fixed));
  assert.equal(normalizeWorkflowSteps(JSON.stringify(applicationSchemaFixture)), JSON.stringify(applicationSchemaFixture), "a complete schema is left byte-for-byte unchanged");
  const wrongType = schemaWithStatusOnlyStep();
  (wrongType.workflows[0].steps[0] as Record<string, unknown>).assertions = "status only";
  assert.throws(() => validateApplicationSchema(JSON.parse(normalizeWorkflowSteps(JSON.stringify(wrongType)))), /Step assertions must be an array/, "a present but invalid value is still rejected");
  assert.equal(normalizeWorkflowSteps("not json"), "not json");
});

test("the schema stage accepts that schema on the first request instead of paying for a retry", async () => {
  const dir = await mkdtemp(join(tmpdir(), "schema-stage-"));
  try {
    const spec = { projectId: "project_x", productName: "Items", prompt: "items", requirements: [{ id: "REQ-001", title: "t", description: "d", acceptanceCriteria: [], priority: "P0" }], architecture: { backend: {} } } as unknown as MasterSpecification;
    let requests = 0;
    const files = await generateSchemaStage(spec, async (_prompt, path) => { requests++; return { files: [{ path, content: JSON.stringify(schemaWithStatusOnlyStep()), requirementIds: ["REQ-001"] }] }; }, new GenerationEvidence(dir));
    assert.equal(requests, 1);
    const saved = JSON.parse(files[0].content) as Schema;
    assert.deepEqual(saved.workflows[0].steps[0].assertions, [], "the saved canonical schema carries the explicit empty list");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a corrected schema is reported as progress, with the reason", async () => {
  const dir = await mkdtemp(join(tmpdir(), "schema-progress-"));
  try {
    const spec = { projectId: "project_y", productName: "Items", prompt: "items", requirements: [{ id: "REQ-001", title: "t", description: "d", acceptanceCriteria: [], priority: "P0" }], architecture: { backend: {} } } as unknown as MasterSpecification;
    const reported: string[] = []; let requests = 0;
    const wrong = schemaWithStatusOnlyStep(); (wrong as unknown as { version: string }).version = "7";
    await generateSchemaStage(spec, async (_prompt, path) => ({ files: [{ path, content: JSON.stringify(requests++ ? schemaWithStatusOnlyStep() : wrong), requirementIds: ["REQ-001"] }] }), new GenerationEvidence(dir), async (text) => { reported.push(text); });
    assert.equal(requests, 2);
    assert.equal(reported.length, 1);
    assert.match(reported[0], /^Repairing shared\/application-schema\.json only \(.+\)\.$/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

/** Same shape as the live rebuild: a parameter route beside a literal one, and two workflows. */
function taskSchema() {
  return {
    version: "1",
    models: { TaskWrite: { fields: { title: { type: "string", minLength: 1 } } }, Task: { fields: { id: { type: "integer" }, title: { type: "string" } } }, Metrics: { fields: { total: { type: "integer" } } } },
    routes: [
      { method: "GET", path: "/api/tasks", responseModel: "Task", responseArray: true, successStatus: 200 },
      { method: "POST", path: "/api/tasks", requestModel: "TaskWrite", responseModel: "Task", successStatus: 201 },
      { method: "GET", path: "/api/tasks/{task_id}", responseModel: "Task", successStatus: 200 },
      { method: "GET", path: "/api/tasks/metrics", responseModel: "Metrics", successStatus: 200 },
    ],
    workflows: [
      { name: "Lifecycle", steps: [
        { method: "POST", path: "/api/tasks", body: { title: "QA" }, expectedStatus: 201, assertions: [{ pointer: "/title", equals: "QA" }], capture: { id: "/id" } },
        { method: "GET", path: "/api/tasks/{task_id}", pathParams: { task_id: "{{id}}" }, expectedStatus: 200, assertions: [{ pointer: "/title", equals: "QA" }] },
        { method: "GET", path: "/api/tasks/metrics", expectedStatus: 200, assertions: [{ pointer: "/total", equals: 1 }] },
      ] },
      { name: "Rejections", steps: [
        { method: "POST", path: "/api/tasks", body: {}, expectedStatus: 422, assertions: [] },
        { method: "GET", path: "/api/tasks/999999", expectedStatus: 404, assertions: [] },
      ] },
    ],
  } as { version: string; models: object; routes: Array<Record<string, unknown>>; workflows: Array<{ name: string; steps: Array<Record<string, unknown>> }> };
}

test("the variations the live rebuild produced are accepted without a paid retry", () => {
  const fixed = JSON.parse(normalizeWorkflowSteps(JSON.stringify(taskSchema()))) as ReturnType<typeof taskSchema>;
  assert.doesNotThrow(() => validateApplicationSchema(fixed));
  const steps = fixed.workflows[0].steps;
  assert.deepEqual(steps.map((step) => step.path), ["/api/tasks", "/api/tasks", "/api/tasks/{{id}}", "/api/tasks/metrics"], "the missing list read follows the first create");
  assert.deepEqual(steps[1], { method: "GET", path: "/api/tasks", expectedStatus: 200, assertions: [] });
  assert.ok(!("pathParams" in steps[2]));
});

test("schemas that are really wrong are still rejected, with the detail a retry needs", () => {
  const rejected = (change: (schema: ReturnType<typeof taskSchema>) => void, expected: RegExp) => {
    const schema = taskSchema(); change(schema);
    assert.throws(() => validateApplicationSchema(JSON.parse(normalizeWorkflowSteps(JSON.stringify(schema)))), expected);
  };
  rejected((schema) => { schema.workflows[0].steps[1] = { method: "GET", path: "/api/tasks/1", expectedStatus: 200, assertions: [] }; }, /undeclared route: GET \/api\/tasks\/1\./);
  rejected((schema) => { schema.workflows[1].steps[1].path = "/api/projects/999999"; }, /undeclared route: GET \/api\/projects\/999999\./);
  rejected((schema) => { schema.workflows[0].steps[1].pathParams = { other: "{{id}}" }; }, /step contains unsupported keys: pathParams\. Allowed keys: method, path/);
  rejected((schema) => { schema.workflows[0].steps[1].pathParams = { task_id: "../admin" }; }, /unsupported keys: pathParams/);
  rejected((schema) => { schema.workflows[0].steps.splice(1, 1); }, /successful workflow step\. Missing: GET \/api\/tasks\/\{\}\./);
  rejected((schema) => { schema.workflows.push({ name: "Status only", steps: [{ method: "GET", path: "/api/tasks", expectedStatus: 200, assertions: [] }] }); }, /Each workflow needs response assertions/);
});
