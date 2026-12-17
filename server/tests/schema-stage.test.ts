import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateSchemaStage, withDefaultAssertions } from "../generation/schema-stage.ts";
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
  const fixed = JSON.parse(withDefaultAssertions(raw)) as Schema;
  assert.deepEqual(fixed.workflows[0].steps[0].assertions, []);
  assert.doesNotThrow(() => validateApplicationSchema(fixed));
  assert.equal(withDefaultAssertions(JSON.stringify(applicationSchemaFixture)), JSON.stringify(applicationSchemaFixture), "a complete schema is left byte-for-byte unchanged");
  const wrongType = schemaWithStatusOnlyStep();
  (wrongType.workflows[0].steps[0] as Record<string, unknown>).assertions = "status only";
  assert.throws(() => validateApplicationSchema(JSON.parse(withDefaultAssertions(JSON.stringify(wrongType)))), /Step assertions must be an array/, "a present but invalid value is still rejected");
  assert.equal(withDefaultAssertions("not json"), "not json");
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
