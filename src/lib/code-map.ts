/**
 * Pure view logic for the Visual Code Map (no React, no DOM) so it can be unit tested.
 * Mirrors the server contract in server/project-code-map.ts.
 */
export type CodeMapLayer = 'frontend' | 'backend' | 'shared' | 'other';
export type CodeMapRole =
  | 'entry' | 'page' | 'component' | 'api-client' | 'hook' | 'style' | 'contract'
  | 'route' | 'security' | 'service' | 'repository' | 'model' | 'schema' | 'test' | 'config' | 'module';
export type CodeMapFile = { id: string; path: string; name: string; layer: CodeMapLayer; role: CodeMapRole; symbols: number; lines: number };
export type CodeMapSymbol = { id: string; label: string; file: string };
export type CodeMapLinkKind = 'extracted' | 'inferred';
export type CodeMapLink = { source: string; target: string; kind: CodeMapLinkKind; relation: 'import' | 'http' | 'symbol'; weight: number; detail?: string };
export type CodeMap = {
  projectId: string;
  versionId: string;
  versionNumber: number;
  sourceHash: string;
  graph: { status: 'ready' | 'warning'; message: string; nodes?: number; edges?: number };
  files: CodeMapFile[];
  symbols: CodeMapSymbol[];
  links: CodeMapLink[];
  symbolLinks: Array<{ source: string; target: string }>;
  relationships: { extracted: number; inferred: number; symbolLinks: number };
  limits: { truncated: boolean; maxFiles: number; maxSymbols: number; maxLinks: number; maxSymbolLinks: number };
  routes: Array<{ method: string; path: string; file: string }>;
};

export const LAYERS: CodeMapLayer[] = ['frontend', 'shared', 'backend', 'other'];
export const LAYER_LABELS: Record<CodeMapLayer, string> = { frontend: 'Frontend', backend: 'Backend', shared: 'Shared', other: 'Other' };
export const ROLE_LABELS: Record<CodeMapRole, string> = {
  entry: 'Entry point', page: 'Page', component: 'Component', 'api-client': 'API client', hook: 'Hook', style: 'Styles', contract: 'Contract',
  route: 'API route', security: 'Security', service: 'Service', repository: 'Data access', model: 'Model', schema: 'Schema', test: 'Test', config: 'Config', module: 'Module',
};

/**
 * Columns run left to right in the order a user action travels through the app:
 * screen → API client → shared contract → API route → logic → data.
 */
export type MapColumn = { id: string; layer: CodeMapLayer; title: string; hint: string; roles: CodeMapRole[] };
export const COLUMNS: MapColumn[] = [
  { id: 'start', layer: 'frontend', title: 'Start', hint: 'Where the app opens', roles: ['entry'] },
  { id: 'screens', layer: 'frontend', title: 'Screens', hint: 'Pages people see', roles: ['page'] },
  { id: 'parts', layer: 'frontend', title: 'Building blocks', hint: 'Layout, styles and helpers', roles: ['component', 'hook', 'style', 'module', 'config', 'test'] },
  { id: 'client', layer: 'frontend', title: 'Server calls', hint: 'Sends requests to the backend', roles: ['api-client', 'contract'] },
  { id: 'shared', layer: 'shared', title: 'Shared rules', hint: 'What both sides agree on', roles: [] },
  { id: 'routes', layer: 'backend', title: 'API', hint: 'Receives the requests', roles: ['entry', 'route', 'security'] },
  { id: 'logic', layer: 'backend', title: 'Logic', hint: 'Decides what happens', roles: ['service', 'module', 'config'] },
  { id: 'data', layer: 'backend', title: 'Data', hint: 'Shapes and stores records', roles: ['repository', 'model', 'schema', 'test'] },
  { id: 'other', layer: 'other', title: 'Other', hint: 'Everything else', roles: [] },
];
const ROLE_SEQUENCE = Object.keys(ROLE_LABELS) as CodeMapRole[];
/** The column a file belongs to; a role its layer has no column for goes to that layer's last one. */
export function columnOf(file: CodeMapFile): MapColumn {
  const own = COLUMNS.filter(column => column.layer === file.layer);
  return own.find(column => column.roles.includes(file.role)) ?? own[own.length - 1];
}

/** A readable title: "Page2_TaskListManagerView.tsx" is shown as "Task List Manager". Other files keep their name. */
export function displayName(file: Pick<CodeMapFile, 'name' | 'role'>): string {
  if (file.role !== 'page') return file.name;
  const words = file.name.replace(/\.\w+$/, '').replace(/^Page\d+_/, '').replace(/[_-]+/g, ' ').replace(/([a-z\d])([A-Z])/g, '$1 $2').trim();
  return words.replace(/ (?:Page|View|Screen)$/i, '') || file.name;
}

/** Sides of the two cards a line connects, so it never loops around a card. */
export type LineSides = { source: 'left' | 'right' | 'top' | 'bottom'; target: 'left' | 'right' | 'top' | 'bottom' };
export function lineSides(from: { x: number; y: number }, to: { x: number; y: number }): LineSides {
  if (Math.abs(to.x - from.x) < LAYOUT.nodeWidth) return to.y >= from.y ? { source: 'bottom', target: 'top' } : { source: 'top', target: 'bottom' };
  return to.x > from.x ? { source: 'right', target: 'left' } : { source: 'left', target: 'right' };
}

export const LAYOUT = { nodeWidth: 300, nodeHeight: 216, columnGap: 100, layerGap: 90, rowGap: 34, maxRows: 6 } as const;
export type LayerBand = { layer: CodeMapLayer; x: number; y: number; width: number; height: number };
export type ColumnHeading = { id: string; title: string; hint: string; layer: CodeMapLayer; x: number; y: number; width: number };

/** main.tsx starts App.tsx, so it comes first. */
const bootstraps = (file: CodeMapFile) => file.role === 'entry' && /^(main|index|start)\.[cm]?[jt]sx?$/.test(file.name);
function arrange(files: CodeMapFile[]) {
  const positions = new Map<string, { x: number; y: number }>(), headings: ColumnHeading[] = [];
  const step = LAYOUT.nodeWidth + LAYOUT.columnGap, rowStep = LAYOUT.nodeHeight + LAYOUT.rowGap;
  const groups = COLUMNS.map(column => ({ column, members: files.filter(file => columnOf(file) === column)
    .sort((a, b) => ROLE_SEQUENCE.indexOf(a.role) - ROLE_SEQUENCE.indexOf(b.role) || Number(bootstraps(b)) - Number(bootstraps(a)) || a.path.localeCompare(b.path)) })).filter(group => group.members.length);
  // Tall columns wrap into neighbours, so large projects grow wide as well as tall.
  const rowsOf = (count: number) => Math.min(count, Math.max(LAYOUT.maxRows, Math.ceil(Math.sqrt(count))));
  const tallest = Math.max(0, ...groups.map(group => rowsOf(group.members.length)));
  let x = 0, layer: CodeMapLayer | undefined;
  for (const { column, members } of groups) {
    if (layer && layer !== column.layer) x += LAYOUT.layerGap;
    layer = column.layer;
    const rows = rowsOf(members.length), wraps = Math.ceil(members.length / rows);
    // Short columns are centred, which keeps the lines between columns short.
    const top = ((tallest - rows) * rowStep) / 2;
    members.forEach((file, index) => positions.set(file.id, { x: x + Math.floor(index / rows) * step, y: top + (index % rows) * rowStep }));
    headings.push({ id: column.id, title: column.title, hint: column.hint, layer: column.layer, x, y: 0, width: wraps * step - LAYOUT.columnGap });
    x += wraps * step;
  }
  return { positions, headings };
}

/** Deterministic layout. Same input → same coordinates; no layout library. */
export function layoutFiles(files: CodeMapFile[]): Map<string, { x: number; y: number }> { return arrange(files).positions; }
/** One heading per column that has files, for the same layout. */
export function columnHeadings(files: CodeMapFile[]): ColumnHeading[] { return arrange(files).headings; }

/** Files no relationship touches (type stubs, package markers, tests). None when nothing at all is linked. */
export function unlinkedFiles(map: CodeMap): Set<string> {
  if (!map.links.length) return new Set();
  const linked = new Set(map.links.flatMap(link => [link.source, link.target]));
  return new Set(map.files.filter(file => !linked.has(file.id)).map(file => file.id));
}

/** Background areas that group each layer around its files, wherever they were moved. */
export function layerBands(files: CodeMapFile[], positions: Map<string, { x: number; y: number }>): LayerBand[] {
  const pad = 34, heading = 96;
  const placed = files.flatMap(file => { const point = positions.get(file.id); return point ? [{ layer: file.layer, ...point }] : []; });
  // All areas share one top and bottom, so they read as one row.
  const top = Math.min(0, ...placed.map(p => p.y)) - pad - heading, bottom = Math.max(0, ...placed.map(p => p.y)) + LAYOUT.nodeHeight + pad;
  return LAYERS.flatMap(layer => {
    const xs = placed.filter(p => p.layer === layer).map(p => p.x);
    if (!xs.length) return [];
    const left = Math.min(...xs) - pad;
    return [{ layer, x: left, y: top, width: Math.max(...xs) + LAYOUT.nodeWidth + pad - left, height: bottom - top }];
  });
}

export type CodeMapIndex = {
  files: Map<string, CodeMapFile>;
  outgoing: Map<string, CodeMapLink[]>;
  incoming: Map<string, CodeMapLink[]>;
  symbolsByFile: Map<string, CodeMapSymbol[]>;
};

export function indexCodeMap(map: CodeMap): CodeMapIndex {
  const files = new Map(map.files.map(file => [file.id, file]));
  const outgoing = new Map<string, CodeMapLink[]>(), incoming = new Map<string, CodeMapLink[]>();
  for (const link of map.links) {
    if (!files.has(link.source) || !files.has(link.target)) continue;
    outgoing.set(link.source, [...(outgoing.get(link.source) ?? []), link]);
    incoming.set(link.target, [...(incoming.get(link.target) ?? []), link]);
  }
  const symbolsByFile = new Map<string, CodeMapSymbol[]>();
  for (const symbol of map.symbols) { const id = `file:${symbol.file}`; symbolsByFile.set(id, [...(symbolsByFile.get(id) ?? []), symbol]); }
  return { files, outgoing, incoming, symbolsByFile };
}

export type CodeMapFilter = { query: string; layers: ReadonlySet<CodeMapLayer>; kinds: ReadonlySet<CodeMapLinkKind>; focusId?: string; depth?: number; limit?: number; edgeLimit?: number; /** Left out of the overview; search and focus still find them. */ hide?: ReadonlySet<string> };
export type VisibleGraph = { files: CodeMapFile[]; links: CodeMapLink[]; mode: 'all' | 'priority' | 'search' | 'focus'; hiddenFiles: number; hiddenLinks: number; matches: Set<string> };

const ROLE_PRIORITY: Partial<Record<CodeMapRole, number>> = { entry: 6, route: 6, 'api-client': 6, service: 5, repository: 5, page: 4, model: 3, schema: 3, contract: 3, security: 3, component: 2 };

/** Importance used to choose the initial overview for large graphs: connectivity plus architectural role. */
export function importance(file: CodeMapFile, index: CodeMapIndex): number {
  const degree = (index.outgoing.get(file.id)?.length ?? 0) + (index.incoming.get(file.id)?.length ?? 0);
  return degree * 2 + (ROLE_PRIORITY[file.role] ?? 0) + (file.role === 'test' ? -4 : 0);
}

function neighbourhood(start: Iterable<string>, links: CodeMapLink[], depth: number): Set<string> {
  const result = new Set(start);
  let frontier = new Set(result);
  for (let level = 0; level < depth && frontier.size; level++) {
    const next = new Set<string>();
    for (const link of links) {
      if (frontier.has(link.source) && !result.has(link.target)) next.add(link.target);
      if (frontier.has(link.target) && !result.has(link.source)) next.add(link.source);
    }
    for (const id of next) result.add(id);
    frontier = next;
  }
  return result;
}

export function matchesQuery(file: CodeMapFile, query: string, symbols: CodeMapSymbol[] = []): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return file.path.toLowerCase().includes(q) || ROLE_LABELS[file.role].toLowerCase().includes(q) || symbols.some(symbol => symbol.label.toLowerCase().includes(q));
}

/**
 * Chooses what the canvas renders. Never renders everything for large graphs: the initial
 * overview is capped to the most important files; search and focus give progressive detail.
 */
export function visibleGraph(map: CodeMap, index: CodeMapIndex, filter: CodeMapFilter): VisibleGraph {
  const limit = filter.limit ?? 60, edgeLimit = filter.edgeLimit ?? 600;
  const exploring = Boolean(filter.focusId || filter.query.trim());
  const base = map.files.filter(file => filter.layers.has(file.layer) && (exploring || !filter.hide?.has(file.id)));
  const baseIds = new Set(base.map(file => file.id));
  const links = map.links.filter(link => filter.kinds.has(link.kind) && baseIds.has(link.source) && baseIds.has(link.target));
  let chosen: Set<string>, mode: VisibleGraph['mode'];
  const matches = new Set<string>();
  if (filter.focusId && baseIds.has(filter.focusId)) {
    chosen = neighbourhood([filter.focusId], links, filter.depth ?? 1); mode = 'focus';
  } else if (filter.query.trim()) {
    for (const file of base) if (matchesQuery(file, filter.query, index.symbolsByFile.get(file.id))) matches.add(file.id);
    chosen = neighbourhood(matches, links, 1); mode = 'search';
  } else if (base.length > limit) {
    chosen = new Set([...base].sort((a, b) => importance(b, index) - importance(a, index) || a.path.localeCompare(b.path)).slice(0, limit).map(file => file.id)); mode = 'priority';
  } else { chosen = baseIds; mode = 'all'; }
  if (chosen.size > limit * 3) {
    // Keep matches/focus first, then the most important neighbours.
    const keep = [...chosen].sort((a, b) => Number(matches.has(b) || b === filter.focusId) - Number(matches.has(a) || a === filter.focusId) || importance(index.files.get(b)!, index) - importance(index.files.get(a)!, index));
    chosen = new Set(keep.slice(0, limit * 3));
  }
  const files = base.filter(file => chosen.has(file.id));
  let visibleLinks = links.filter(link => chosen.has(link.source) && chosen.has(link.target));
  if (visibleLinks.length > edgeLimit) visibleLinks = [...visibleLinks].sort((a, b) => b.weight - a.weight).slice(0, edgeLimit);
  return { files, links: visibleLinks, mode, hiddenFiles: base.length - files.length, hiddenLinks: map.links.length - visibleLinks.length, matches };
}

export type Connection = { file: CodeMapFile; link: CodeMapLink };
export type NodeDetails = { file: CodeMapFile; symbols: CodeMapSymbol[]; incoming: Connection[]; outgoing: Connection[]; chains: CodeMapFile[][] };

const connectionOrder = (a: Connection, b: Connection) => a.file.path.localeCompare(b.file.path) || a.link.kind.localeCompare(b.link.kind);

export function nodeDetails(index: CodeMapIndex, id: string): NodeDetails | undefined {
  const file = index.files.get(id);
  if (!file) return undefined;
  const outgoing = (index.outgoing.get(id) ?? []).map(link => ({ file: index.files.get(link.target)!, link })).sort(connectionOrder);
  const incoming = (index.incoming.get(id) ?? []).map(link => ({ file: index.files.get(link.source)!, link })).sort(connectionOrder);
  return { file, symbols: index.symbolsByFile.get(id) ?? [], incoming, outgoing, chains: downstreamChains(index, id) };
}

/** Static dependency chains leaving a file (e.g. component → API client → route → service). Not a runtime trace. */
export function downstreamChains(index: CodeMapIndex, start: string, maxDepth = 5, maxChains = 6): CodeMapFile[][] {
  const chains: string[][] = [];
  const walk = (path: string[]) => {
    if (chains.length >= 200) return;
    const tail = path[path.length - 1];
    const next = [...new Set((index.outgoing.get(tail) ?? []).map(link => link.target))].filter(target => !path.includes(target) && index.files.get(target)?.role !== 'style').sort();
    if (!next.length || path.length > maxDepth) { if (path.length > 1) chains.push(path); return; }
    for (const target of next) walk([...path, target]);
  };
  walk([start]);
  const crossesLayers = (chain: string[]) => new Set(chain.map(id => index.files.get(id)!.layer)).size;
  return chains
    .sort((a, b) => crossesLayers(b) - crossesLayers(a) || b.length - a.length || a.join().localeCompare(b.join()))
    .slice(0, maxChains)
    .map(chain => chain.map(id => index.files.get(id)!));
}

/**
 * The static path from a file through the layers, for example screen → API → logic → data
 * store. It stops at the file that stores data when one is reachable. Not a runtime trace.
 */
export function tracePath(index: CodeMapIndex, start: string): string[] {
  const chains = downstreamChains(index, start, 8, 200).map(chain => {
    const store = chain.findIndex((file, position) => position > 0 && file.role === 'repository');
    return { stored: store > 0, files: store > 0 ? chain.slice(0, store + 1) : chain };
  });
  return (chains.find(chain => chain.stored) ?? chains[0])?.files.map(file => file.id) ?? [];
}

export type SymbolView = { symbols: CodeMapSymbol[]; links: Array<{ source: string; target: string }>; truncated: boolean };

/** Symbol-level subgraph for one file: its own symbols plus directly linked symbols. Capped. */
export function symbolView(map: CodeMap, fileId: string, cap = 150): SymbolView {
  const path = fileId.replace(/^file:/, '');
  const own = map.symbols.filter(symbol => symbol.file === path);
  const ownIds = new Set(own.map(symbol => symbol.id));
  const related = new Set(ownIds);
  for (const link of map.symbolLinks) { if (ownIds.has(link.source)) related.add(link.target); if (ownIds.has(link.target)) related.add(link.source); }
  const byId = new Map(map.symbols.map(symbol => [symbol.id, symbol]));
  const ordered = [...own, ...[...related].filter(id => !ownIds.has(id)).map(id => byId.get(id)!).filter(Boolean).sort((a, b) => a.file.localeCompare(b.file) || a.label.localeCompare(b.label))];
  const symbols = ordered.slice(0, cap), kept = new Set(symbols.map(symbol => symbol.id));
  return { symbols, links: map.symbolLinks.filter(link => kept.has(link.source) && kept.has(link.target)), truncated: ordered.length > cap };
}

/** Symbol layout: one column per file, the focused file first. */
export function layoutSymbols(symbols: CodeMapSymbol[], focusPath: string): Map<string, { x: number; y: number }> {
  const files = [...new Set(symbols.map(symbol => symbol.file))].sort((a, b) => Number(b === focusPath) - Number(a === focusPath) || a.localeCompare(b));
  const result = new Map<string, { x: number; y: number }>();
  files.forEach((file, column) => {
    const members = symbols.filter(symbol => symbol.file === file);
    members.forEach((symbol, row) => result.set(symbol.id, { x: column * 250, y: row * 64 - ((members.length - 1) * 64) / 2 }));
  });
  return result;
}

/** Layer counts for the filter chips. */
export function layerCounts(map: CodeMap): Record<CodeMapLayer, number> {
  const counts: Record<CodeMapLayer, number> = { frontend: 0, backend: 0, shared: 0, other: 0 };
  for (const file of map.files) counts[file.layer]++;
  return counts;
}
