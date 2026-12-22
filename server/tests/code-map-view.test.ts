import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCodeMap } from '../project-code-map.ts';
import { digest } from '../lib.ts';
import { COLUMNS, LAYERS, LAYOUT, columnHeadings, columnOf, displayName, layerBands, lineSides, downstreamChains, indexCodeMap, layerCounts, layoutFiles, layoutSymbols, nodeDetails, symbolView, tracePath, unlinkedFiles, visibleGraph, type CodeMap, type CodeMapLayer, type CodeMapLinkKind } from '../../src/lib/code-map.ts';
import { highlightLine, previewLines } from '../../src/lib/code-preview.ts';
import { resolveSourceSelection, workspaceFileEntries, workspaceFileGroup } from '../../src/lib/workspace-file-entries.ts';
import { WORKSPACE_TABS } from '../../src/lib/workspace-tabs.ts';

const file = (path: string, content = '') => ({ path, content, digest: digest(content), requirementIds: [] as string[] });
const all = { layers: new Set<CodeMapLayer>(LAYERS), kinds: new Set<CodeMapLinkKind>(['extracted', 'inferred']) };

/** The same small full-stack shape the generator emits, run through the real server builder. */
function sampleMap(): CodeMap {
  return buildCodeMap({
    projectId: 'p', versionId: 'v1', versionNumber: 1,
    files: [
      file('frontend/src/main.tsx', 'import App from "./App.js";'),
      file('frontend/src/App.tsx', 'import "./styles.css";\nimport { RecordList } from "./components/RecordList";'),
      file('frontend/src/styles.css', 'body{}'),
      file('frontend/src/components/RecordList.tsx', 'import { listRecords } from "../lib/api";'),
      file('frontend/src/components/Orphan.tsx', 'export const Orphan = () => null;'),
      file('frontend/src/lib/api.ts', 'export const listRecords = () => fetch(`${BASE}/api/records`);'),
      file('backend/app/main.py', 'from app.api.routes import router'),
      file('backend/app/api/routes.py', 'from app.services.record_service import svc\nrouter = APIRouter(prefix="/api")\n@router.get("/records")\ndef r(): ...'),
      file('backend/app/services/record_service.py', 'from app.repositories.record_repository import repo'),
      file('backend/app/repositories/record_repository.py', ''),
      file('shared/api-contract.json', '{}'),
    ],
    snapshot: undefined,
  }) as CodeMap;
}

test('workspace tabs keep every existing tab and add the Visual Code Map after Files', () => {
  assert.deepEqual(WORKSPACE_TABS.map(t => t.label), ['Files', 'Visual Code Map', 'Preview', 'Database', 'Versions']);
  assert.deepEqual(WORKSPACE_TABS.filter(t => t.secondary).map(t => t.id), ['database', 'versions']);
  assert.equal(new Set(WORKSPACE_TABS.map(t => t.id)).size, 5);
});

test('opening a file from a graph node resolves to that exact stored source in the Files viewer', () => {
  const files = [file('frontend/src/App.tsx', 'app source'), file('backend/app/main.py', 'main source'), file('README.md', 'readme')];
  const entries = workspaceFileEntries(files);
  assert.deepEqual(entries.map(e => e.path), ['Frontend', 'Backend', 'README.md'], 'combined Files-tab view is unchanged');
  const opened = resolveSourceSelection(entries, files, 'frontend/src/App.tsx')!;
  assert.equal(opened.path, 'frontend/src/App.tsx'); assert.equal(opened.content, 'app source');
  assert.equal(resolveSourceSelection(entries, files, 'Frontend')!.digest, 'Combined view', 'group entries still win');
  assert.equal(resolveSourceSelection(entries, files, 'frontend/src/Missing.tsx'), undefined);
  assert.equal(workspaceFileGroup('backend/app/main.py'), 'Backend');
  assert.equal(workspaceFileGroup('shared/x.json'), undefined);
});

test('nodes and edges render from real relationships; layout is deterministic and layered', () => {
  const map = sampleMap(), index = indexCodeMap(map);
  const view = visibleGraph(map, index, { query: '', ...all });
  assert.equal(view.mode, 'all'); assert.equal(view.files.length, map.files.length); assert.equal(view.links.length, map.links.length);
  const ids = new Set(view.files.map(f => f.id));
  assert.ok(view.links.every(l => ids.has(l.source) && ids.has(l.target)), 'no dangling edges');
  const layout = layoutFiles(view.files);
  assert.deepEqual(layout, layoutFiles([...view.files].reverse()), 'order independent');
  assert.equal(new Set([...layout.values()].map(p => `${p.x},${p.y}`)).size, view.files.length, 'no overlapping nodes');
  assert.ok([...layout.values()].every(p => Number.isFinite(p.x) && Number.isFinite(p.y)));
  const at = (path: string) => layout.get(`file:${path}`)!;
  // One left-to-right flow through the whole app: frontend, shared, backend.
  assert.ok(at('frontend/src/lib/api.ts').x < at('shared/api-contract.json').x);
  assert.ok(at('shared/api-contract.json').x < at('backend/app/api/routes.py').x);
  assert.ok(at('frontend/src/main.tsx').x < at('frontend/src/components/RecordList.tsx').x);
  assert.ok(at('frontend/src/components/RecordList.tsx').x < at('frontend/src/lib/api.ts').x);
  assert.ok(at('backend/app/api/routes.py').x < at('backend/app/services/record_service.py').x);
  assert.ok(at('backend/app/services/record_service.py').x < at('backend/app/repositories/record_repository.py').x);
  const bands = layerBands(view.files, layout);
  assert.deepEqual(bands.map(b => b.layer), ['frontend', 'shared', 'backend']);
  for (const band of bands) for (const f of view.files.filter(f => f.layer === band.layer)) { const p = layout.get(f.id)!; assert.ok(p.x >= band.x && p.y >= band.y && p.x + LAYOUT.nodeWidth <= band.x + band.width && p.y + LAYOUT.nodeHeight <= band.y + band.height, 'band encloses its files'); }
  for (let i = 1; i < bands.length; i++) assert.ok(bands[i - 1].x + bands[i - 1].width <= bands[i].x, 'bands do not overlap');
  assert.equal(new Set(bands.map(b => `${b.y}:${b.height}`)).size, 1, 'layers form one row');
  assert.ok(at('frontend/src/main.tsx').y < at('frontend/src/App.tsx').y, 'main.tsx starts App.tsx');
  assert.deepEqual(layerCounts(map), { frontend: 6, backend: 4, shared: 1, other: 0 });
});

test('selecting a node exposes its path, direct connections and the static cross-stack chain', () => {
  const map = sampleMap(), index = indexCodeMap(map);
  const details = nodeDetails(index, 'file:frontend/src/lib/api.ts')!;
  assert.equal(details.file.path, 'frontend/src/lib/api.ts'); assert.equal(details.file.role, 'api-client');
  assert.deepEqual(details.incoming.map(c => c.file.path), ['frontend/src/components/RecordList.tsx']);
  assert.deepEqual(details.outgoing.map(c => [c.file.path, c.link.relation, c.link.kind]), [['backend/app/api/routes.py', 'http', 'inferred']]);
  const chain = downstreamChains(index, 'file:frontend/src/components/RecordList.tsx')[0].map(f => f.role);
  assert.deepEqual(chain, ['component', 'api-client', 'route', 'service', 'repository'], 'component → API client → route → service → data access');
  assert.equal(nodeDetails(index, 'file:missing'), undefined);
  assert.equal(nodeDetails(index, 'file:frontend/src/components/Orphan.tsx')!.chains.length, 0);
});

test('search, layer and relationship filters narrow the canvas without inventing edges', () => {
  const map = sampleMap(), index = indexCodeMap(map);
  const search = visibleGraph(map, index, { query: 'routes', ...all });
  assert.equal(search.mode, 'search');
  assert.deepEqual([...search.matches], ['file:backend/app/api/routes.py']);
  assert.deepEqual(search.files.map(f => f.path).sort(), ['backend/app/api/routes.py', 'backend/app/main.py', 'backend/app/services/record_service.py', 'frontend/src/lib/api.ts']);
  const role = visibleGraph(map, index, { query: 'data access', ...all });
  assert.ok(role.matches.has('file:backend/app/repositories/record_repository.py'), 'role labels are searchable');
  const backendOnly = visibleGraph(map, index, { query: '', layers: new Set<CodeMapLayer>(['backend']), kinds: all.kinds });
  assert.ok(backendOnly.files.every(f => f.layer === 'backend'));
  assert.ok(backendOnly.links.every(l => l.source.startsWith('file:backend/') && l.target.startsWith('file:backend/')));
  assert.equal(backendOnly.hiddenLinks, map.links.length - backendOnly.links.length);
  const extractedOnly = visibleGraph(map, index, { query: '', layers: all.layers, kinds: new Set<CodeMapLinkKind>(['extracted']) });
  assert.equal(extractedOnly.links.length, 0, 'no Graphify data → no extracted edges are shown');
  const none = visibleGraph(map, index, { query: 'zzz-no-match', ...all });
  assert.equal(none.files.length, 0);
});

test('focused subgraph navigation expands one step at a time', () => {
  const map = sampleMap(), index = indexCodeMap(map);
  const one = visibleGraph(map, index, { query: '', ...all, focusId: 'file:backend/app/api/routes.py', depth: 1 });
  assert.equal(one.mode, 'focus');
  assert.deepEqual(one.files.map(f => f.path).sort(), ['backend/app/api/routes.py', 'backend/app/main.py', 'backend/app/services/record_service.py', 'frontend/src/lib/api.ts']);
  const two = visibleGraph(map, index, { query: '', ...all, focusId: 'file:backend/app/api/routes.py', depth: 2 });
  assert.ok(two.files.length > one.files.length);
  assert.ok(two.files.some(f => f.path === 'frontend/src/components/RecordList.tsx'));
});

test('large graphs open on a bounded overview of the most important modules', () => {
  const files = [file('frontend/src/lib/api.ts', 'fetch("/api/items")'), file('backend/app/api/routes.py', 'router = APIRouter(prefix="/api")\n@router.get("/items")\ndef x(): ...')];
  for (let i = 0; i < 480; i++) files.push(file(`frontend/src/components/C${String(i).padStart(3, '0')}.tsx`, `import { a } from "../lib/api";${i ? `\nimport { C } from "./C${String(i - 1).padStart(3, '0')}";` : ''}`));
  const map = buildCodeMap({ projectId: 'p', versionId: 'v', versionNumber: 1, files }) as CodeMap;
  const index = indexCodeMap(map);
  const started = performance.now();
  const overview = visibleGraph(map, index, { query: '', ...all });
  assert.ok(performance.now() - started < 1_000);
  assert.equal(overview.mode, 'priority');
  assert.equal(overview.files.length, 60);
  assert.equal(overview.hiddenFiles, map.files.length - 60);
  assert.ok(overview.files.some(f => f.path === 'frontend/src/lib/api.ts'), 'hub modules are prioritised');
  assert.ok(overview.links.length <= 600);
  const search = visibleGraph(map, index, { query: 'components/C', ...all });
  assert.ok(search.files.length <= 180, 'search results are capped too');
  const edgeCapped = visibleGraph(map, index, { query: '', ...all, limit: 1_000, edgeLimit: 50 });
  assert.equal(edgeCapped.links.length, 50);
});

test('symbol view shows a capped symbol subgraph for the selected file', () => {
  const base = sampleMap();
  const symbols = Array.from({ length: 200 }, (_, i) => ({ id: `sym:${i}`, label: `fn${i}`, file: i < 5 ? 'frontend/src/lib/api.ts' : 'backend/app/api/routes.py' }));
  const map: CodeMap = { ...base, symbols, symbolLinks: [{ source: 'sym:0', target: 'sym:10' }, { source: 'sym:50', target: 'sym:1' }, { source: 'sym:60', target: 'sym:70' }] };
  const view = symbolView(map, 'file:frontend/src/lib/api.ts');
  assert.deepEqual(view.symbols.map(s => s.id).slice(0, 5), ['sym:0', 'sym:1', 'sym:2', 'sym:3', 'sym:4']);
  assert.equal(view.symbols.length, 7); assert.equal(view.links.length, 2); assert.equal(view.truncated, false);
  const capped = symbolView({ ...map, symbols: symbols.map(s => ({ ...s, file: 'frontend/src/lib/api.ts' })) }, 'file:frontend/src/lib/api.ts', 150);
  assert.equal(capped.symbols.length, 150); assert.equal(capped.truncated, true);
  const layout = layoutSymbols(view.symbols, 'frontend/src/lib/api.ts');
  assert.equal(layout.get('sym:0')!.x, 0, 'focused file is the first column');
  assert.ok(layout.get('sym:10')!.x > 0);
});

test('column headings name each step, and every file has a column', () => {
  const map = sampleMap(), layout = layoutFiles(map.files), headings = columnHeadings(map.files);
  assert.deepEqual(headings.map(h => h.title), ['Start', 'Building blocks', 'Server calls', 'Shared rules', 'API', 'Logic', 'Data'], 'empty columns are left out');
  for (const file of map.files) { const column = columnOf(file); assert.ok(COLUMNS.includes(column) && column.layer === file.layer); const heading = headings.find(h => h.id === column.id)!, x = layout.get(file.id)!.x; assert.ok(x >= heading.x && x + LAYOUT.nodeWidth <= heading.x + heading.width, file.path); }
  const many = Array.from({ length: 30 }, (_, i) => ({ id: `file:p${i}`, path: `frontend/src/pages/P${i}.tsx`, name: `P${i}.tsx`, layer: 'frontend' as const, role: 'page' as const, symbols: 0, lines: 1 }));
  const wrapped = layoutFiles(many);
  assert.equal(new Set([...wrapped.values()].map(p => `${p.x},${p.y}`)).size, 30); assert.equal(new Set([...wrapped.values()].map(p => p.x)).size, 5, 'a tall column wraps');
});

test('tracing a screen follows the request to the file that stores data', () => {
  const map = sampleMap(), index = indexCodeMap(map);
  assert.deepEqual(tracePath(index, 'file:frontend/src/components/RecordList.tsx').map(id => index.files.get(id)!.role), ['component', 'api-client', 'route', 'service', 'repository']);
  assert.deepEqual(tracePath(index, 'file:backend/app/repositories/record_repository.py'), []);
});

test('unconnected files are left out of the overview but search still finds them', () => {
  const map = sampleMap(), index = indexCodeMap(map), hide = unlinkedFiles(map);
  assert.deepEqual([...hide].sort(), ['file:frontend/src/components/Orphan.tsx', 'file:shared/api-contract.json']);
  assert.equal(visibleGraph(map, index, { query: '', ...all, hide }).files.length, map.files.length - 2);
  assert.deepEqual(visibleGraph(map, index, { query: 'orphan', ...all, hide }).files.map(f => f.name), ['Orphan.tsx']);
  assert.equal(unlinkedFiles({ ...map, links: [] }).size, 0, 'a project without any links still shows its files');
});

test('names are readable and lines leave the side that faces the other card', () => {
  assert.equal(displayName({ name: 'Page2_TaskListManagerView.tsx', role: 'page' }), 'Task List Manager');
  assert.equal(displayName({ name: 'Page1_Page.tsx', role: 'page' }), 'Page'); assert.equal(displayName({ name: 'api.ts', role: 'api-client' }), 'api.ts');
  const from = { x: 0, y: 0 };
  assert.deepEqual(lineSides(from, { x: 400, y: 0 }), { source: 'right', target: 'left' }); assert.deepEqual(lineSides(from, { x: -400, y: 0 }), { source: 'left', target: 'right' });
  assert.deepEqual(lineSides(from, { x: 0, y: 250 }), { source: 'bottom', target: 'top' }); assert.deepEqual(lineSides(from, { x: 0, y: -250 }), { source: 'top', target: 'bottom' });
});

test('card code skips imports, and highlighting never changes the text', () => {
  const tsx = "import React, {\n  useState,\n} from 'react';\nimport './a.css';\n\n// note\nexport function Page() {\n\treturn <main>it's 5</main>;\n}\n";
  assert.deepEqual(previewLines(tsx, 'frontend/src/pages/Page.tsx'), { start: 7, lines: ['export function Page() {', "  return <main>it's 5</main>;", '}'], total: 10 });
  assert.equal(previewLines('from a import (\n    b,\n)\nimport c\n\nrouter = APIRouter()\n', 'backend/app/api/routes.py').lines[0], 'router = APIRouter()');
  assert.equal(previewLines("import './a.css';\n", 'frontend/src/main.tsx').start, 1, 'a file of imports only shows its start');
  assert.deepEqual(previewLines('', 'backend/app/__init__.py').lines, []);
  for (const [line, path] of [["const a = `x${b}` / 2; // it's", 'a.ts'], ['@router.get("/x")  # it\'s', 'a.py'], ['url: "http://x" <b> \\ é 😀', 'a.html'], ["color: #fff; /* open", 'a.css'], ["it's an unclosed \"quote", 'a.md']]) assert.equal(highlightLine(line, path).map(token => token.text).join(''), line);
  const kinds = (line: string, path: string) => Object.fromEntries(highlightLine(line, path).map(token => [token.text, token.kind]));
  assert.equal(kinds('# note', 'a.py')['# note'], 'comment'); assert.equal(kinds('a = b // c', 'a.py')['// c'], undefined);
  assert.equal(kinds('return load("x");', 'a.ts').load, 'call'); assert.equal(kinds('return load("x");', 'a.ts').return, 'keyword');
  const started = performance.now(); highlightLine('"'.repeat(20_000) + '<'.repeat(20_000), 'a.tsx'); assert.ok(performance.now() - started < 1_000);
});
