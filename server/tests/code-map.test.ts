import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { graphifySources } from '../project-graphify.ts';
import { buildCodeMap, classifyLayer, classifyRole, pythonImports, scriptImports, backendRoutes, frontendApiPaths, CODE_MAP_LIMITS } from '../project-code-map.ts';
import { graphifyHash, type GraphifySnapshot } from '../project-graphify.ts';
import { digest } from '../lib.ts';
import { JsonStore } from '../store.ts';
import { BuildWorkflow } from '../workflow.ts';
import { createForgeWebServer } from '../app.ts';
import type { GeneratedFile } from '../domain.ts';

const file = (path: string, content = ''): GeneratedFile => ({ path, content, digest: digest(content), requirementIds: [] });

/** A small full-stack app: component → API client → route → service → repository → model. */
const appFiles = (): GeneratedFile[] => [
  file('frontend/src/main.tsx', 'import { createRoot } from "react-dom/client";\nimport App from "./App.js";\ncreateRoot(document.body).render(<App/>);'),
  file('frontend/src/App.tsx', 'import "./styles.css";\nimport { RecordList } from "./components/RecordList";\nexport default function App(){return <RecordList/>}'),
  file('frontend/src/styles.css', 'body{color:red}'),
  file('frontend/src/components/RecordList.tsx', 'import { listRecords } from "../lib/api";\n// import { ghost } from "./Ghost";\nexport function RecordList(){ void listRecords(); return null; }'),
  file('frontend/src/lib/api.ts', 'export const listRecords = () => fetch(`${BASE}/api/records`);\nexport const getRecord = (id: string) => fetch(`${BASE}/api/records/${id}`);'),
  file('backend/app/__init__.py', ''),
  file('backend/app/main.py', 'from fastapi import FastAPI\nfrom app.api.routes import router\napp = FastAPI()\napp.include_router(router)\n@app.get("/health")\ndef health(): return {}'),
  file('backend/app/api/routes.py', 'from fastapi import APIRouter\nfrom app.services.record_service import (\n    record_service,\n)\nrouter = APIRouter(prefix="/api")\n@router.get("/records")\ndef list_records(): ...\n@router.get("/records/{record_id}")\ndef get_record(record_id: str): ...'),
  file('backend/app/services/record_service.py', 'from ..repositories import record_repository\nfrom app.models.record import Record'),
  file('backend/app/repositories/record_repository.py', 'import sqlite3'),
  file('backend/app/models/record.py', 'class Record: ...'),
  file('backend/tests/test_api.py', 'from app.main import app'),
  file('shared/application-schema.json', '{}'),
  file('.env', 'GEMINI_API_KEY=secret'),
  file('backend/credentials.json', '{"token":"secret"}'),
  file('README.md', '# readme'),
];

const linkSet = (map: ReturnType<typeof buildCodeMap>) => new Set(map.links.map(l => `${l.kind}:${l.relation}:${l.source.slice(5)}>${l.target.slice(5)}`));

test('classifies layers and architectural roles from paths', () => {
  assert.equal(classifyLayer('frontend/src/App.tsx'), 'frontend');
  assert.equal(classifyLayer('backend/app/main.py'), 'backend');
  assert.equal(classifyLayer('shared/api-contract.json'), 'shared');
  assert.equal(classifyRole('frontend/src/lib/api.ts'), 'api-client');
  assert.equal(classifyRole('frontend/src/pages/HomePage.tsx'), 'page');
  assert.equal(classifyRole('frontend/src/components/Nav.tsx'), 'component');
  assert.equal(classifyRole('backend/app/api/routes.py'), 'route');
  assert.equal(classifyRole('backend/app/services/application_service.py'), 'service');
  assert.equal(classifyRole('backend/app/repositories/application_repository.py'), 'repository');
  assert.equal(classifyRole('backend/app/models/domain.py'), 'model');
  assert.equal(classifyRole('backend/tests/test_api.py'), 'test');
  assert.equal(classifyRole('frontend/src/styles.css'), 'style');
});

test('import, route and API path readers handle the generated-code forms', () => {
  assert.deepEqual(scriptImports('import a from "./a.js";\nimport type { B } from \'../b\';\nexport * from "./c";\nimport "./d.css";\nconst e = await import("./e");\n// import x from "./commented";\n/* import y from "./block" */').sort(), ['../b', './a.js', './c', './d.css', './e']);
  assert.deepEqual(pythonImports('from app.x import (\n  a,\n  b as c,\n)\nimport os, app.y as y\nfrom . import sibling'), [['app.x', ['a', 'b']], ['os', []], ['app.y', []], ['.', ['sibling']]]);
  assert.deepEqual(backendRoutes('backend/app/api/routes.py', 'router = APIRouter(prefix="/api")\n@router.post("/records", status_code=201)\n@router.delete("/records/{id}")').map(r => `${r.method} ${r.path}`), ['POST /api/records', 'DELETE /api/records/*']);
  assert.deepEqual(frontendApiPaths('fetch("/api/records"); fetch(`/api/records/${id}?x=1`); const u = "/apis/not"; // "/api/commented"'), ['/api/records', '/api/records/*']);
});

test('relationship scanners stay linear on malformed generated source', () => {
  // Before the fix each of these took 7–43 s at 200 KiB and blocked the control plane.
  const n = 200 * 1024;
  const files = [
    file('frontend/src/a.ts', 'export a '.repeat(n / 9)),
    file('frontend/src/b.ts', '"${'.repeat(n / 3)),
    file('frontend/src/c.ts', '/* '.repeat(n / 3)),
    file('backend/app/r.py', 'APIRouter( '.repeat(n / 11)),
    file('backend/app/p.py', 'from a import ('.repeat(n / 15)),
  ];
  const started = performance.now();
  buildCodeMap({ projectId: 'p', versionId: 'v', versionNumber: 1, files });
  assert.ok(performance.now() - started < 2_000, `took ${Math.round(performance.now() - started)} ms`);
});

test('builds extracted vs statically inferred relationships without leaking unsafe files', () => {
  const files = appFiles();
  const snapshot: GraphifySnapshot = {
    status: 'ready', message: 'Local code graph ready.', sourceHash: graphifyHash(files), nodes: 3, edges: 2,
    nodesData: [
      { id: 'C:\\Users\\dev\\tmp\\RecordList', label: 'C:\\Users\\dev\\tmp\\extract-1\\source\\RecordList', source_file: 'frontend/src/components/RecordList.tsx' },
      { id: 'listRecords', label: 'listRecords()', source_file: 'frontend/src/lib/api.ts' },
      { id: 'secret', label: 'secret', source_file: '.env' },
      { id: 'list_records', label: 'list_records()', source_file: 'backend/app/api/routes.py' },
    ],
    linksData: [{ source: 'C:\\Users\\dev\\tmp\\RecordList', target: 'listRecords' }, { source: 'listRecords', target: 'secret' }, { source: 'listRecords', target: 'missing' }, { source: 'listRecords', target: 'listRecords' }],
  };
  const map = buildCodeMap({ projectId: 'p', versionId: 'v', versionNumber: 2, files, snapshot });
  const links = linkSet(map);
  // Inferred import chain across the stack and HTTP path ↔ declared route.
  for (const expected of [
    'inferred:import:frontend/src/main.tsx>frontend/src/App.tsx',
    'inferred:import:frontend/src/App.tsx>frontend/src/styles.css',
    'inferred:import:frontend/src/App.tsx>frontend/src/components/RecordList.tsx',
    'inferred:import:frontend/src/components/RecordList.tsx>frontend/src/lib/api.ts',
    'inferred:http:frontend/src/lib/api.ts>backend/app/api/routes.py',
    'inferred:import:backend/app/main.py>backend/app/api/routes.py',
    'inferred:import:backend/app/api/routes.py>backend/app/services/record_service.py',
    'inferred:import:backend/app/services/record_service.py>backend/app/repositories/record_repository.py',
    'inferred:import:backend/app/services/record_service.py>backend/app/models/record.py',
    'extracted:symbol:frontend/src/components/RecordList.tsx>frontend/src/lib/api.ts',
  ]) assert.ok(links.has(expected), `missing ${expected}`);
  assert.ok(![...links].some(l => l.includes('Ghost')), 'commented imports are ignored');
  const http = map.links.find(l => l.relation === 'http')!;
  assert.match(http.detail!, /GET \/api\/records/);
  assert.equal(map.graph.status, 'ready');
  assert.equal(map.symbols.length, 3);
  assert.equal(map.symbolLinks.length, 1);
  const json = JSON.stringify(map);
  assert.equal(json.includes('.env'), false);
  assert.equal(json.includes('credentials'), false);
  assert.equal(json.includes('secret'), false);
  assert.equal(json.includes('C:\\'), false, 'absolute symbol ids and labels never leave the server');
  assert.equal(json.includes('README'), false);
  assert.ok(map.files.every(f => /^(frontend|backend|shared)\//.test(f.path)));
  assert.deepEqual(map.symbols.find(s => s.file.endsWith('RecordList.tsx'))!.label, 'RecordList');
});

test('built-in CRUD projects map their .mjs backend without changing Graphify\'s own source set', () => {
  const files = [
    file('backend/start.mjs', "import { open } from './application.mjs';\nimport { startServer } from './engine.mjs';"),
    file('backend/application.mjs', "import { createCrudServer, openRecords } from './engine.mjs';"),
    file('backend/engine.mjs', "import { createServer } from 'node:http';\nexport function createCrudServer() {}"),
    file('frontend/app.js', "await request('/api/' + active.key);"),
    file('shared/crud.json', '{}'),
    file('tests/verify.mjs', 'outside the mapped layers'),
  ];
  const map = buildCodeMap({ projectId: 'p', versionId: 'v', versionNumber: 1, files });
  assert.deepEqual(map.files.map(f => f.path), ['backend/application.mjs', 'backend/engine.mjs', 'backend/start.mjs', 'frontend/app.js', 'shared/crud.json']);
  assert.equal(map.files.find(f => f.path === 'backend/start.mjs')!.role, 'entry');
  const links = linkSet(map);
  assert.ok(links.has('inferred:import:backend/start.mjs>backend/application.mjs'));
  assert.ok(links.has('inferred:import:backend/start.mjs>backend/engine.mjs'));
  assert.ok(links.has('inferred:import:backend/application.mjs>backend/engine.mjs'));
  assert.equal(map.links.some(l => l.relation === 'http'), false, 'dynamic API paths without declared routes are not guessed');
  // Graphify indexing (and its hashes) keep their original file types.
  assert.equal(graphifySources(files).some(f => f.path.endsWith('.mjs')), false);
});

test('empty, invalid and stale graph data degrade to file structure with a clear status', () => {
  const empty = buildCodeMap({ projectId: 'p', versionId: 'v', versionNumber: 1, files: [] });
  assert.equal(empty.files.length, 0); assert.equal(empty.links.length, 0); assert.equal(empty.graph.status, 'warning');
  const files = appFiles();
  const invalid = buildCodeMap({ projectId: 'p', versionId: 'v', versionNumber: 1, files, snapshot: { status: 'ready', message: 'ok', sourceHash: graphifyHash(files), nodesData: 'nope' as never, linksData: [null, { source: 1 }] as never } });
  assert.equal(invalid.symbols.length, 0); assert.ok(invalid.files.length > 5); assert.ok(invalid.relationships.inferred > 0);
  const stale = buildCodeMap({ projectId: 'p', versionId: 'v', versionNumber: 1, files, snapshot: { status: 'ready', message: 'ok', sourceHash: 'other', nodesData: [{ id: 'a', label: 'a', source_file: 'frontend/src/App.tsx' }], linksData: [] } });
  assert.equal(stale.graph.status, 'warning'); assert.equal(stale.symbols.length, 0); assert.match(stale.graph.message, /different source revision/);
  const failed = buildCodeMap({ projectId: 'p', versionId: 'v', versionNumber: 1, files, snapshot: { status: 'warning', message: 'Local graph unavailable; edits use bounded source inspection.', sourceHash: graphifyHash(files), nodesData: [], linksData: [] } });
  assert.equal(failed.graph.status, 'warning'); assert.match(failed.graph.message, /unavailable/); assert.equal(failed.graph.nodes, undefined);
  const isolated = buildCodeMap({ projectId: 'p', versionId: 'v', versionNumber: 1, files: [file('frontend/src/a.ts', 'export const a = 1'), file('backend/app/b.py', 'x = 1')] });
  assert.equal(isolated.files.length, 2); assert.equal(isolated.links.length, 0);
});

test('large graphs are bounded by response-size limits and flagged as truncated', () => {
  const files = Array.from({ length: 620 }, (_, i) => file(`frontend/src/components/C${String(i).padStart(4, '0')}.tsx`, i ? `import { C } from "./C${String(i - 1).padStart(4, '0')}";` : 'export const C = 1;'));
  const nodesData = Array.from({ length: 5_000 }, (_, i) => ({ id: `n${i}`, label: `sym${i}`, source_file: files[i % 400].path }));
  const linksData = Array.from({ length: 9_000 }, (_, i) => ({ source: `n${i % 3_999}`, target: `n${(i * 7 + 1) % 3_999}` }));
  const started = performance.now();
  const map = buildCodeMap({ projectId: 'p', versionId: 'v', versionNumber: 1, files: files.slice(0, 500).concat(files.slice(500)), snapshot: { status: 'ready', message: 'ok', sourceHash: graphifyHash(files), nodesData, linksData } });
  assert.ok(performance.now() - started < 5_000);
  assert.equal(map.limits.truncated, true);
  assert.ok(map.files.length <= CODE_MAP_LIMITS.maxFiles);
  assert.ok(map.symbols.length <= CODE_MAP_LIMITS.maxSymbols);
  assert.ok(map.symbolLinks.length <= CODE_MAP_LIMITS.maxSymbolLinks);
  assert.ok(map.links.length <= CODE_MAP_LIMITS.maxLinks);
  assert.ok(JSON.stringify(map).length < 4_000_000);
});

async function completedProject(workflow: BuildWorkflow, prompt: string) {
  const created = await workflow.create(prompt);
  const wait = async (status: string) => { for (let i = 0; i < 4000; i++) { const build = workflow.get(created.id); if (build.status === status) return; if (build.status === 'failed') throw new Error(build.error?.message); await new Promise(r => setTimeout(r, 5)); } throw new Error('Workflow timeout'); };
  await wait('awaiting_confirmation'); await workflow.confirm(created.id); await wait('completed');
  return created.projectId;
}

test('service is version-aware, project-isolated, cached and survives graph extraction failure', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'forgeweb-code-map-'));
  const store = new JsonStore(directory); await store.initialize();
  const workflow = new BuildWorkflow(store, 0, undefined, undefined, true);
  let ensureCalls = 0, fail = true;
  workflow.workspace.graphify.ensure = async (_project, _version, files) => {
    ensureCalls++;
    if (fail) return { status: 'warning', message: 'Local graph unavailable; edits use bounded source inspection.', sourceHash: graphifyHash(files), nodesData: [], linksData: [] };
    const source = files.find(f => f.path.startsWith('frontend/'))!.path;
    return { status: 'ready', message: 'Local code graph ready.', sourceHash: graphifyHash(files), nodes: 1, edges: 0, nodesData: [{ id: 'x', label: 'App', source_file: source }], linksData: [] };
  };
  try {
    const first = await completedProject(workflow, 'Build a client portal with projects and files.');
    const second = await completedProject(workflow, 'Build a recipe tracker with ingredients and ratings.');
    const v1 = workflow.workspace.get(first).currentVersion!;
    const map = await workflow.workspace.codeMap(first);
    assert.equal(map.versionId, v1.id); assert.equal(map.projectId, first);
    assert.ok(map.files.length > 5, 'real generated source is mapped');
    assert.ok(map.links.some(l => l.kind === 'inferred'), 'generated imports produce inferred relationships');
    assert.equal(map.graph.status, 'warning', 'extraction failure is reported, not hidden');
    const before = ensureCalls;
    await workflow.workspace.codeMap(first, v1.id); await workflow.workspace.codeMap(first, v1.id);
    assert.equal(ensureCalls, before, 'repeat requests (tab switches) reuse the cached map');

    // Project isolation: another project's version is never served under this project.
    const otherVersion = workflow.workspace.get(second).currentVersion!.id;
    await assert.rejects(workflow.workspace.codeMap(first, otherVersion), (e: { status: number; code: string }) => e.status === 404 && e.code === 'VERSION_NOT_FOUND');
    await assert.rejects(workflow.workspace.codeMap('missing_project'), (e: { status: number }) => e.status === 404);
    await assert.rejects(workflow.workspace.codeMap('../etc', undefined), (e: { status: number; code: string }) => e.status === 400 && e.code === 'INVALID_PROJECT_ID');
    await assert.rejects(workflow.workspace.codeMap(first, 'v/../x'), (e: { status: number; code: string }) => e.status === 400);

    // Version isolation: an edit creates v2; v1 stays addressable with its own source hash.
    fail = false;
    // A second stored version with different source (as an edit would create), made directly so the
    // test does not depend on a local Python toolchain for edit validation.
    const v2 = 'version_codemap_v2';
    await store.mutate(database => {
      const files = (database.versionFiles[v1.id] ?? []).map(f => f.path === 'frontend/src/main.tsx' ? { ...f, content: f.content + '\nexport const changed = true;' } : f);
      database.versions[v2] = { ...structuredClone(database.versions[v1.id]), id: v2, versionNumber: v1.versionNumber + 1, sourceVersionId: v1.id, modifiedFiles: ['frontend/src/main.tsx'] };
      database.versionFiles[v2] = files;
      database.projects[first].currentVersionId = v2;
    });
    assert.notEqual(v2, v1.id);
    const [old, current] = await Promise.all([workflow.workspace.codeMap(first, v1.id), workflow.workspace.codeMap(first, v2)]);
    assert.equal(old.versionId, v1.id); assert.equal(current.versionId, v2);
    assert.notEqual(old.sourceHash, current.sourceHash);
    assert.equal(current.graph.status, 'ready'); assert.equal(current.symbols.length, 1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('HTTP code-map endpoint is safe, version-aware and returns only relative paths', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'forgeweb-code-map-http-'));
  const previous = process.env.FORGEWEB_GRAPHIFY_ENABLED; process.env.FORGEWEB_GRAPHIFY_ENABLED = 'false';
  const store = new JsonStore(directory); await store.initialize();
  const workflow = new BuildWorkflow(store, 0, undefined, undefined, true);
  const server = createForgeWebServer(workflow);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const projectId = await completedProject(workflow, 'Build a client portal with projects and files.');
    const otherId = await completedProject(workflow, 'Build a recipe tracker with ingredients and ratings.');
    const versionId = workflow.workspace.get(projectId).currentVersion!.id;
    const response = await fetch(`${base}/api/projects/${projectId}/code-map?versionId=${versionId}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const { codeMap } = await response.json() as { codeMap: ReturnType<typeof buildCodeMap> };
    assert.equal(codeMap.versionId, versionId);
    assert.equal(codeMap.graph.status, 'warning'); assert.match(codeMap.graph.message, /disabled/);
    assert.ok(codeMap.files.length > 0 && codeMap.files.every(f => !f.path.startsWith('/') && !f.path.includes('..') && !f.path.includes(':') && !f.path.includes('\\')));
    const text = JSON.stringify(codeMap);
    assert.equal(text.includes(directory.replaceAll('\\', '\\\\')), false); assert.equal(text.includes(directory), false);
    assert.equal(text.includes('"content"'), false, 'source bodies are not part of the map');
    // Without versionId the current version is used.
    assert.equal(((await (await fetch(`${base}/api/projects/${projectId}/code-map`)).json()) as { codeMap: { versionId: string } }).codeMap.versionId, versionId);
    const otherVersion = workflow.workspace.get(otherId).currentVersion!.id;
    assert.equal((await fetch(`${base}/api/projects/${projectId}/code-map?versionId=${otherVersion}`)).status, 404);
    assert.equal((await fetch(`${base}/api/projects/missing/code-map`)).status, 404);
    assert.equal((await fetch(`${base}/api/projects/${encodeURIComponent('bad id!')}/code-map`)).status, 400);
    assert.equal((await fetch(`${base}/api/projects/${projectId}/code-map?versionId=${encodeURIComponent('../x')}`)).status, 400);
    assert.equal((await fetch(`${base}/api/projects/${projectId}/code-map`, { headers: { origin: 'https://evil.example' } })).status, 403);
    assert.equal((await fetch(`${base}/api/projects/${projectId}/code-map`, { method: 'POST' })).status, 404);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (previous === undefined) delete process.env.FORGEWEB_GRAPHIFY_ENABLED; else process.env.FORGEWEB_GRAPHIFY_ENABLED = previous;
    await rm(directory, { recursive: true, force: true });
  }
});
