import { posix } from 'node:path';
import type { GeneratedFile } from './domain.ts';
import { graphifySources, graphifyHash, type GraphifySnapshot } from './project-graphify.ts';

/**
 * Visual Code Map data for one stored project version.
 *
 * Two clearly separated relationship sources are combined:
 *  - "extracted": symbol nodes/links produced by the existing local Graphify index
 *    (ProjectGraphify). Nothing here re-implements that extraction.
 *  - "inferred": file-level relationships read statically from import statements and
 *    from string API paths matched against declared backend route decorators.
 * Neither is a runtime execution trace. No model/LLM is involved.
 */

export type CodeMapLayer = 'frontend' | 'backend' | 'shared' | 'other';
export type CodeMapRole =
  | 'entry' | 'page' | 'component' | 'api-client' | 'hook' | 'style' | 'contract'
  | 'route' | 'security' | 'service' | 'repository' | 'model' | 'schema' | 'test' | 'config' | 'module';
export type CodeMapFile = { id: string; path: string; name: string; layer: CodeMapLayer; role: CodeMapRole; symbols: number; lines: number };
export type CodeMapSymbol = { id: string; label: string; file: string };
export type CodeMapLinkKind = 'extracted' | 'inferred';
export type CodeMapRelation = 'import' | 'http' | 'symbol';
export type CodeMapLink = { source: string; target: string; kind: CodeMapLinkKind; relation: CodeMapRelation; weight: number; detail?: string };
export type CodeMapSymbolLink = { source: string; target: string };
export type CodeMapGraphStatus = { status: 'ready' | 'warning'; message: string; nodes?: number; edges?: number };
export type CodeMap = {
  projectId: string;
  versionId: string;
  versionNumber: number;
  sourceHash: string;
  graph: CodeMapGraphStatus;
  files: CodeMapFile[];
  symbols: CodeMapSymbol[];
  links: CodeMapLink[];
  symbolLinks: CodeMapSymbolLink[];
  relationships: { extracted: number; inferred: number; symbolLinks: number };
  limits: { truncated: boolean; maxFiles: number; maxSymbols: number; maxLinks: number; maxSymbolLinks: number };
  routes: Array<{ method: string; path: string; file: string }>;
};

export const CODE_MAP_LIMITS = { maxFiles: 500, maxSymbols: 4_000, maxLinks: 4_000, maxSymbolLinks: 8_000 } as const;

const fileId = (path: string) => `file:${path}`;
const basename = (path: string) => path.slice(path.lastIndexOf('/') + 1);
// Labels are display text only. Strip control characters and any absolute filesystem path.
function safeLabel(value: unknown, fallback: string): string {
  let label = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : '';
  if (/^[A-Za-z]:[\\/]|^[\\/]{1,2}[^\s]/.test(label) || /[A-Za-z]:\\/.test(label)) label = basename(label.replaceAll('\\', '/'));
  return (label || fallback).slice(0, 160);
}

export function classifyLayer(path: string): CodeMapLayer {
  return path.startsWith('frontend/') ? 'frontend' : path.startsWith('backend/') ? 'backend' : path.startsWith('shared/') ? 'shared' : 'other';
}

/** Path-based (not semantic) role classification; deterministic and local. */
export function classifyRole(path: string): CodeMapRole {
  const p = path.toLowerCase(), name = basename(p);
  if (/(^|\/)tests?\/|(^|\/)test_[^/]+\.py$|\.(test|spec)\.[jt]sx?$/.test(p)) return 'test';
  if (/\.(css|scss)$/.test(p)) return 'style';
  if (/\.html$/.test(p)) return 'entry';
  if (/\.json$/.test(p)) return p.startsWith('shared/') ? 'contract' : 'config';
  if (/(^|\/)(vite|tailwind|postcss)\.config\.|vite-env\.d\.ts$|(^|\/)settings\.py$|(^|\/)config\.py$/.test(p)) return 'config';
  if (p.startsWith('frontend/')) {
    if (/^(main|index)\.(tsx?|jsx?)$/.test(name) || name === 'app.tsx' || name === 'app.jsx') return 'entry';
    if (/\/(lib|api|services|clients?)\//.test(p) && /(api|client|http|fetch|request)/.test(name)) return 'api-client';
    if (/\/pages?\/|\/routes?\/|\/views?\//.test(p)) return 'page';
    if (/\/hooks?\//.test(p) || /^use[a-z0-9]/i.test(name)) return 'hook';
    if (/\/components?\//.test(p) || /\.(tsx|jsx)$/.test(p)) return 'component';
    if (/contracts?|types?|schema/.test(name)) return 'contract';
    return 'module';
  }
  if (p.startsWith('backend/')) {
    if (/(^|\/)(main|app|server|index|start)\.(py|[cm]?[jt]s)$/.test(p) && !/\/(api|routes?|services?)\//.test(p)) return 'entry';
    if (/\/(api|routes?|routers?|controllers?|endpoints?)\//.test(p) || /routes?|router|controller/.test(name)) return 'route';
    if (/\/(security|auth|middleware)\//.test(p) || /auth|access|permission/.test(name)) return 'security';
    if (/\/services?\//.test(p) || /service/.test(name)) return 'service';
    if (/\/(repositories|repository|db|database|persistence|storage|dal)\//.test(p) || /repositor|database|_db\b|db\./.test(name)) return 'repository';
    if (/\/(models?|entities|domain)\//.test(p)) return 'model';
    if (/\/(schemas?|contracts?|dto)\//.test(p)) return 'schema';
    return 'module';
  }
  if (p.startsWith('shared/')) return /\.(ts|js)$/.test(p) ? 'contract' : 'module';
  return 'module';
}

const SCRIPT = /\.(tsx?|jsx?|mjs|cjs)$/;
const scriptCandidates = (base: string) => {
  const stem = base.replace(/\.(m?js|jsx|cjs)$/, '');
  return [base, `${stem}.ts`, `${stem}.tsx`, `${stem}.js`, `${stem}.jsx`, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.jsx`, `${base}.json`, `${base}/index.ts`, `${base}/index.tsx`, `${base}/index.js`, `${base}/index.jsx`];
};
// Linear-time scanning only: generated source is untrusted, so no pattern may backtrack across a whole file.
const MAX_SCAN = 512 * 1024;
function stripComments(source: string): string {
  let text = '', at = 0;
  for (let open = source.indexOf('/*'); open !== -1; open = source.indexOf('/*', at)) {
    const close = source.indexOf('*/', open + 2);
    text += source.slice(at, open) + ' ';
    if (close === -1) { at = source.length; break; }
    at = close + 2;
  }
  text += source.slice(at);
  return text.replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
}

/** Relative import/export/require/dynamic import specifiers in a JS/TS module. */
export function scriptImports(source: string): string[] {
  const text = stripComments(source), found = new Set<string>();
  // `from '<spec>'` only occurs in import/export declarations, so it is matched directly (no clause scan).
  const pattern = /\bfrom\s*['"]([^'"\n]+)['"]|\bimport\s*['"]([^'"\n]+)['"]|\bimport\(\s*['"]([^'"\n]+)['"]\s*\)|\brequire\(\s*['"]([^'"\n]+)['"]\s*\)/g;
  for (const match of text.matchAll(pattern)) { const spec = match[1] ?? match[2] ?? match[3] ?? match[4]; if (spec) found.add(spec); }
  return [...found];
}

/** Python import statements as [module, importedNames]. Relative modules keep their leading dots. */
export function pythonImports(source: string): Array<[string, string[]]> {
  const result: Array<[string, string[]]> = [];
  const text = source.replace(/\\\n/g, ' ').replace(/\(([^()]{0,4000})\)/g, (_, inner: string) => inner.replace(/\n/g, ' '));
  for (const line of text.split('\n')) {
    const from = line.match(/^\s*from\s+([.\w]+)\s+import\s+(.+)$/);
    if (from) { result.push([from[1], from[2].split('#')[0].split(',').map(n => n.trim().split(/\s+as\s+/)[0].trim()).filter(n => /^\w+$/.test(n))]); continue; }
    const plain = line.match(/^\s*import\s+([\w.]+(?:\s*(?:as\s+\w+)?\s*,\s*[\w.]+)*)/);
    if (plain) for (const part of plain[1].split(',')) { const module = part.trim().split(/\s+as\s+/)[0].trim(); if (module) result.push([module, []]); }
  }
  return result;
}

function resolveScript(from: string, spec: string, paths: Set<string>): string | undefined {
  if (!spec.startsWith('.')) return undefined;
  const base = posix.normalize(posix.join(posix.dirname(from), spec));
  if (base.startsWith('..')) return undefined;
  return scriptCandidates(base).find(candidate => paths.has(candidate) && candidate !== from);
}

function resolvePython(from: string, module: string, names: string[], paths: Set<string>): string[] {
  const roots = new Set<string>(['']);
  const layerRoot = from.split('/')[0];
  if (layerRoot === 'backend') roots.add('backend/');
  let bases: string[];
  if (module.startsWith('.')) {
    const dots = module.match(/^\.+/)![0].length, rest = module.slice(dots);
    let dir = posix.dirname(from);
    for (let i = 1; i < dots; i++) dir = posix.dirname(dir);
    bases = [posix.join(dir, rest.replaceAll('.', '/'))];
  } else bases = [...roots].map(root => `${root}${module.replaceAll('.', '/')}`);
  const resolved = new Set<string>();
  for (const base of bases) {
    const clean = base.replace(/\/$/, '');
    const direct = [`${clean}.py`, `${clean}/__init__.py`].find(candidate => paths.has(candidate));
    let submodule = false;
    for (const name of names) { const candidate = `${clean}/${name}.py`; if (paths.has(candidate)) { resolved.add(candidate); submodule = true; } }
    if (direct && (!submodule || direct.endsWith('.py') && !direct.endsWith('__init__.py'))) resolved.add(direct);
  }
  resolved.delete(from);
  return [...resolved];
}

const HTTP_METHODS = 'get|post|put|patch|delete';
const normalizeRoute = (path: string) => {
  const clean = path.split(/[?#]/)[0].replace(/\$\{[^}]*\}/g, '*').replace(/\{[^}]*\}/g, '*').replace(/(^|\/):[\w]+/g, '$1*').replace(/\/+/g, '/').replace(/\/$/, '');
  return clean || '/';
};
const routeMatches = (route: string, call: string) => {
  const a = route.split('/'), b = call.split('/');
  return a.length === b.length && a.every((segment, i) => segment === b[i] || segment === '*' || b[i] === '*');
};

/** Declared backend routes (FastAPI/Flask/Express style decorators or calls with literal paths). */
export function backendRoutes(path: string, source: string): Array<{ method: string; path: string; file: string }> {
  const prefix = source.match(/APIRouter\([^)]{0,400}?prefix\s*=\s*['"]([^'"\n]{0,200})['"]/)?.[1] ?? source.match(/Blueprint\([^)]{0,400}?url_prefix\s*=\s*['"]([^'"\n]{0,200})['"]/)?.[1] ?? '';
  const routes: Array<{ method: string; path: string; file: string }> = [];
  const pattern = new RegExp(String.raw`(?:@\s*)?\b(\w+)\.(${HTTP_METHODS}|route)\(\s*['"]([^'"]*)['"]`, 'gi');
  for (const match of source.matchAll(pattern)) {
    if (!/^(router|app|api|bp|blueprint|server|routes?)$/i.test(match[1]) && !/router|blueprint|app/i.test(match[1])) continue;
    const routePath = match[3].startsWith('/') || !match[3] ? match[3] : `/${match[3]}`;
    const owner = match[1].toLowerCase();
    routes.push({ method: match[2].toLowerCase() === 'route' ? 'ANY' : match[2].toUpperCase(), path: normalizeRoute((owner === 'app' ? '' : prefix) + routePath), file: path });
  }
  return routes;
}

/** String literals in frontend code that look like calls to this application's API. */
export function frontendApiPaths(source: string): string[] {
  const found = new Set<string>();
  // Also accepts a leading base-URL interpolation: `${API_BASE}/api/records`.
  for (const match of stripComments(source).matchAll(/['"`](?:\$\{[^}\n]{0,120}\})?(\/api(?:\/[^'"`\s]{0,300})?)['"`]/g)) found.add(normalizeRoute(match[1]));
  return [...found];
}

type BuildInput = { projectId: string; versionId: string; versionNumber: number; files: GeneratedFile[]; snapshot?: Pick<GraphifySnapshot, 'status' | 'message' | 'nodes' | 'edges' | 'nodesData' | 'linksData' | 'sourceHash'> };

/** Graphify's safe source set plus ES/CommonJS modules (.mjs/.cjs), which the built-in CRUD builder emits for its backend. */
export const CODE_MAP_EXTENSIONS = /\.(tsx?|jsx?|mjs|cjs|py|css|html|json)$/;

export function buildCodeMap(input: BuildInput): CodeMap {
  const sources = graphifySources(input.files, CODE_MAP_EXTENSIONS);
  const sourceHash = graphifyHash(input.files);
  let truncated = sources.length > CODE_MAP_LIMITS.maxFiles;
  const kept = [...sources].sort((a, b) => a.path.localeCompare(b.path)).slice(0, CODE_MAP_LIMITS.maxFiles);
  const paths = new Set(kept.map(file => file.path));

  // ----- Extracted symbols (Graphify), remapped to opaque ids so no raw ids leave the server.
  const snapshot = input.snapshot && input.snapshot.sourceHash === sourceHash ? input.snapshot : undefined;
  const rawNodes = Array.isArray(snapshot?.nodesData) ? snapshot!.nodesData : [];
  const rawLinks = Array.isArray(snapshot?.linksData) ? snapshot!.linksData : [];
  const symbolIds = new Map<string, string>(), symbolFile = new Map<string, string>();
  const symbols: CodeMapSymbol[] = [];
  for (const node of rawNodes) {
    if (!node || typeof node.id !== 'string' || typeof node.source_file !== 'string') continue;
    const file = node.source_file.replaceAll('\\', '/');
    if (!paths.has(file) || symbolIds.has(node.id)) continue;
    if (symbols.length >= CODE_MAP_LIMITS.maxSymbols) { truncated = true; break; }
    const id = `sym:${symbols.length}`;
    symbolIds.set(node.id, id); symbolFile.set(id, file);
    symbols.push({ id, label: safeLabel(node.label, basename(file)), file });
  }
  const symbolLinks: CodeMapSymbolLink[] = [], seenSymbolLinks = new Set<string>();
  const extracted = new Map<string, CodeMapLink>();
  for (const link of rawLinks) {
    if (!link || typeof link.source !== 'string' || typeof link.target !== 'string') continue;
    const source = symbolIds.get(link.source), target = symbolIds.get(link.target);
    if (!source || !target || source === target) continue;
    const key = `${source}>${target}`;
    if (seenSymbolLinks.has(key)) continue;
    seenSymbolLinks.add(key);
    if (symbolLinks.length < CODE_MAP_LIMITS.maxSymbolLinks) symbolLinks.push({ source, target }); else truncated = true;
    const from = symbolFile.get(source)!, to = symbolFile.get(target)!;
    if (from === to) continue;
    const fileKey = `${from}>${to}`, existing = extracted.get(fileKey);
    if (existing) existing.weight++;
    else extracted.set(fileKey, { source: fileId(from), target: fileId(to), kind: 'extracted', relation: 'symbol', weight: 1 });
  }

  // ----- Statically inferred file relationships (imports + API path ↔ declared route).
  const inferred = new Map<string, CodeMapLink>();
  const addInferred = (from: string, to: string, relation: CodeMapRelation, detail?: string) => {
    if (from === to) return;
    const key = `${from}>${to}>${relation}`, existing = inferred.get(key);
    if (existing) { existing.weight++; if (detail && existing.detail && !existing.detail.split(', ').includes(detail) && existing.detail.length < 200) existing.detail += `, ${detail}`; return; }
    inferred.set(key, { source: fileId(from), target: fileId(to), kind: 'inferred', relation, weight: 1, ...(detail ? { detail } : {}) });
  };
  const routes = kept.filter(file => classifyLayer(file.path) === 'backend' && /\.(py|[cm]?[jt]s)$/.test(file.path) && classifyRole(file.path) !== 'test').flatMap(file => backendRoutes(file.path, file.content.slice(0, MAX_SCAN)));
  for (const file of kept) {
    if (SCRIPT.test(file.path)) for (const spec of scriptImports(file.content.slice(0, MAX_SCAN))) { const target = resolveScript(file.path, spec, paths); if (target) addInferred(file.path, target, 'import'); }
    if (file.path.endsWith('.py')) for (const [module, names] of pythonImports(file.content.slice(0, MAX_SCAN))) for (const target of resolvePython(file.path, module, names, paths)) addInferred(file.path, target, 'import');
    if (classifyLayer(file.path) === 'frontend' && SCRIPT.test(file.path)) for (const call of frontendApiPaths(file.content.slice(0, MAX_SCAN))) for (const route of routes) if (routeMatches(route.path, call)) addInferred(file.path, route.file, 'http', `${route.method} ${route.path}`);
  }

  const symbolCounts = new Map<string, number>();
  for (const symbol of symbols) symbolCounts.set(symbol.file, (symbolCounts.get(symbol.file) ?? 0) + 1);
  const files: CodeMapFile[] = kept.map(file => ({ id: fileId(file.path), path: file.path, name: basename(file.path), layer: classifyLayer(file.path), role: classifyRole(file.path), symbols: symbolCounts.get(file.path) ?? 0, lines: file.content ? file.content.split('\n').length : 0 }));

  let links = [...extracted.values(), ...inferred.values()].sort((a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target) || a.kind.localeCompare(b.kind));
  if (links.length > CODE_MAP_LIMITS.maxLinks) { links = links.slice(0, CODE_MAP_LIMITS.maxLinks); truncated = true; }

  const graph: CodeMapGraphStatus = input.snapshot
    ? { status: input.snapshot.status === 'ready' && snapshot ? 'ready' : 'warning', message: snapshot ? String(input.snapshot.message).slice(0, 240) : 'Graph index belongs to a different source revision; showing statically inferred structure only.', ...(snapshot?.status === 'ready' ? { nodes: symbols.length, edges: symbolLinks.length } : {}) }
    : { status: 'warning', message: 'Local graph index was not requested.' };

  return {
    projectId: input.projectId,
    versionId: input.versionId,
    versionNumber: input.versionNumber,
    sourceHash,
    graph,
    files,
    symbols,
    links,
    symbolLinks,
    relationships: { extracted: links.filter(l => l.kind === 'extracted').length, inferred: links.filter(l => l.kind === 'inferred').length, symbolLinks: symbolLinks.length },
    limits: { truncated, ...CODE_MAP_LIMITS },
    routes: routes.slice(0, 500).map(route => ({ ...route })),
  };
}
