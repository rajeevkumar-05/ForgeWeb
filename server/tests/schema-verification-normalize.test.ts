import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { schemaWorkflowVerification } from "../generation/schema-workflow-verification.ts";

const execute = promisify(execFile);

/** The verifier's own `normalized` function, taken from the script it runs in Docker. */
function normalizer(): string {
  const start = schemaWorkflowVerification.indexOf("def normalized(");
  const end = schemaWorkflowVerification.indexOf("def expected_schema(");
  assert.ok(start >= 0 && end > start, "normalized() must exist in the verifier script");
  return schemaWorkflowVerification.slice(start, end);
}

// Offline Docker check with the same image and dependency volume as the verifier; no network.
test("the canonical-binding check ignores FastAPI's dropped null default but still compares fields named title and description", { skip: process.env.FORGEWEB_RUN_CONTAINER_TESTS !== "1" }, async () => {
  const script = `${normalizer()}
import json
from fastapi import FastAPI
from pydantic import BaseModel, Field

class Canonical(BaseModel):
    title: str = Field(min_length=1, max_length=200)
    description: str | None = Field(default=None, max_length=2000)
    due_date: str | None = Field(default=None)

class Different(BaseModel):
    title: str = Field(min_length=1, max_length=50)
    description: str | None = Field(default=None, max_length=10)
    due_date: str | None = Field(default=None)

app = FastAPI()
@app.post('/same')
def same(body: Canonical) -> dict: return {}
@app.post('/different')
def different(body: Different) -> dict: return {}

openapi = app.openapi()
components = openapi['components']['schemas']
def declared(path): return normalized(openapi['paths'][path]['post']['requestBody']['content']['application/json']['schema'], components)
model = Canonical.model_json_schema()
want = normalized(model, model.get('$defs', {}))
print(json.dumps({
  'pydanticHasNullDefault': Canonical.model_json_schema()['properties']['due_date'].get('default', 'absent') is None,
  'openapiHasNullDefault': components['Canonical']['properties']['due_date'].get('default', 'absent') is None,
  'sameMatches': declared('/same') == want,
  'differentMatches': declared('/different') == want,
  'titleCompared': 'title' in want.get('properties', {}) and 'description' in want.get('properties', {}),
}))
`;
  const { stdout } = await execute("docker", ["run", "--rm", "--network", "none", "--mount", "type=volume,src=forgeweb-runtime-python-deps-v1,dst=/deps,readonly", "-e", "PYTHONPATH=/deps", "python:3.12-slim", "python", "-c", script], { timeout: 120_000 });
  const result = JSON.parse(stdout.trim().split("\n").at(-1)!);
  assert.equal(result.pydanticHasNullDefault, true, "fixture premise: Pydantic emits default null");
  assert.equal(result.openapiHasNullDefault, false, "fixture premise: FastAPI OpenAPI omits it");
  assert.equal(result.sameMatches, true, "a correct binding is not rejected over the dropped null default");
  assert.equal(result.titleCompared, true, "fields named title and description are kept for comparison");
  assert.equal(result.differentMatches, false, "different limits on title/description are still caught");
});
