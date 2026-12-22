import {
  Background,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  useViewportStore,
  type Edge,
  type Node,
  type OnNodesChange,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { ArrowRight, Braces, Crosshair, Database, FileCode2, FileText, FlaskConical, Info, LoaderCircle, Maximize2, Minimize2, Minus, Monitor, Palette, Plus, Puzzle, RefreshCw, Rocket, Route, Scan, Search, Send, Settings2, Shield, Waypoints, X, type LucideIcon } from "lucide-react";
import { Fragment, memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { getCodeMap } from "../lib/forgeweb-api";
import { highlightLine, previewLines, type CodePreview } from "../lib/code-preview";
import {
  LAYERS,
  LAYER_LABELS,
  LAYOUT,
  ROLE_LABELS,
  columnHeadings,
  displayName,
  indexCodeMap,
  layerBands,
  layerCounts,
  layoutFiles,
  layoutSymbols,
  lineSides,
  nodeDetails,
  symbolView,
  tracePath,
  unlinkedFiles,
  visibleGraph,
  type CodeMap,
  type CodeMapFile,
  type CodeMapLayer,
  type CodeMapLinkKind,
  type CodeMapRole,
  type ColumnHeading,
} from "../lib/code-map";

type VisualCodeMapProps = { projectId: string; versionId?: string; files: ReadonlyArray<{ path: string; content: string }>; onOpenFile: (path: string) => void };
type NodeState = "selected" | "related" | "dimmed" | "match" | "normal";
type FileNodeData = { file: CodeMapFile; preview?: CodePreview; step: number; state: NodeState };
type SymbolNodeData = { label: string; file: string; own: boolean; state: "selected" | "normal" };
type Point = { x: number; y: number };

const ROLE_ICONS: Record<CodeMapRole, LucideIcon> = {
  entry: Rocket, page: Monitor, component: Puzzle, "api-client": Send, hook: Waypoints, style: Palette, contract: Braces, route: Route, security: Shield,
  service: Settings2, repository: Database, model: Braces, schema: Braces, test: FlaskConical, config: Settings2, module: FileText,
};
const layerColour: Record<CodeMapLayer, string> = { frontend: "#50c7f0", backend: "#dfff68", shared: "#b49bff", other: "#9ca69f" };
const SIDES = [["left", Position.Left], ["right", Position.Right], ["top", Position.Top], ["bottom", Position.Bottom]] as const;
/** Below this zoom code is unreadable, so cards show a large name instead. */
const FAR_ZOOM = 0.55;

function CodeLines({ preview, path }: { preview: CodePreview; path: string }) {
  return <>{preview.lines.map((line, index) => (
    <div key={index} className="code-map-line"><i>{preview.start + index}</i><span>{highlightLine(line, path).map((token, part) => token.kind === "plain" ? token.text : <b key={part} className={`tok-${token.kind}`}>{token.text}</b>)}</span></div>
  ))}</>;
}

const BandNode = memo(function BandNode({ data }: NodeProps<Node<{ layer: CodeMapLayer }>>) {
  return <div className={`code-map-band layer-${data.layer}`}><span>{LAYER_LABELS[data.layer]}</span></div>;
});

const HeadingNode = memo(function HeadingNode({ data }: NodeProps<Node<{ heading: ColumnHeading }>>) {
  return <div className={`code-map-heading layer-${data.heading.layer}`} style={{ width: data.heading.width }}><strong>{data.heading.title}</strong><span>{data.heading.hint}</span></div>;
});

const FileNode = memo(function FileNode({ data }: NodeProps<Node<FileNodeData>>) {
  const { file, preview, step, state } = data;
  const far = useViewportStore((store) => store.transform[2] < FAR_ZOOM);
  const Icon = ROLE_ICONS[file.role];
  return (
    <div className={`code-map-node layer-${file.layer} is-${state}${far ? " is-far" : ""}`} title={file.path}>
      {SIDES.map(([side, position]) => <Handle key={side} id={side} type="target" position={position} isConnectable={false} />)}
      {step > 0 && <span className="code-map-step">{step}</span>}
      <header><Icon aria-hidden /><strong>{displayName(file).split(/(?<=[_.])/).map((part, position) => <Fragment key={position}>{position > 0 && <wbr />}{part}</Fragment>)}</strong><small>{ROLE_LABELS[file.role]}</small></header>
      {!far && <div className="code-map-code">{preview?.lines.length ? <CodeLines preview={preview} path={file.path} /> : <p>This file is empty.</p>}</div>}
      {!far && <footer>{file.lines} lines<span>{file.path}</span></footer>}
      {SIDES.map(([side, position]) => <Handle key={side} id={side} type="source" position={position} isConnectable={false} />)}
    </div>
  );
});

const SymbolNode = memo(function SymbolNode({ data }: NodeProps<Node<SymbolNodeData>>) {
  return (
    <div className={`code-map-symbol ${data.own ? "is-own" : ""} is-${data.state}`} title={`${data.label} · ${data.file}`}>
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <strong>{data.label}</strong>
      <code>{data.file}</code>
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
  );
});

// Defined once at module scope so React Flow never re-registers node types.
const nodeTypes = { file: FileNode, symbol: SymbolNode, band: BandNode, heading: HeadingNode };
const FIT = { padding: 0.07, duration: 300, maxZoom: 1 };

/** Fits the viewport whenever the visible graph changes (not on every selection), or to the traced files. */
function FitOnChange({ signature, only }: { signature: string; only?: string[] }) {
  const flow = useReactFlow();
  const target = only?.join("|") ?? "";
  useEffect(() => {
    // A second pass covers the size change when full screen is entered or left.
    const fit = () => void flow.fitView(target ? { ...FIT, padding: 0.12, nodes: target.split("|").map((id) => ({ id })) } : FIT);
    const timers = [window.setTimeout(fit, 30), window.setTimeout(fit, 280)];
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [flow, signature, target]);
  return null;
}

/** Keeps a selected card in view when the side panel opens over the space it was in. */
function KeepInView({ target }: { target: Point | null }) {
  const flow = useReactFlow();
  const { x, y } = target ?? {};
  useEffect(() => {
    if (x === undefined || y === undefined) return;
    const timer = window.setTimeout(() => {
      const pane = document.querySelector(".code-map-flow")?.getBoundingClientRect();
      if (!pane) return;
      const start = flow.flowToScreenPosition({ x, y }), end = flow.flowToScreenPosition({ x: x + LAYOUT.nodeWidth, y: y + LAYOUT.nodeHeight });
      if (start.x < pane.left || end.x > pane.right || start.y < pane.top || end.y > pane.bottom) void flow.setCenter(x + LAYOUT.nodeWidth / 2, y + LAYOUT.nodeHeight / 2, { zoom: flow.getZoom(), duration: 300 });
    }, 80);
    return () => window.clearTimeout(timer);
  }, [flow, x, y]);
  return null;
}

function ZoomButtons() {
  const flow = useReactFlow();
  return (
    <div className="code-map-zoom" role="group" aria-label="Zoom">
      <button type="button" aria-label="Zoom out" title="Zoom out" onClick={() => void flow.zoomOut({ duration: 200 })}><Minus /></button>
      <button type="button" aria-label="Zoom in" title="Zoom in" onClick={() => void flow.zoomIn({ duration: 200 })}><Plus /></button>
      <button type="button" aria-label="Fit to view" title="Fit to view" onClick={() => void flow.fitView(FIT)}><Scan /></button>
    </div>
  );
}

export default function VisualCodeMap(props: VisualCodeMapProps) {
  return <ReactFlowProvider><CodeMapCanvas {...props} /></ReactFlowProvider>;
}

function CodeMapCanvas({ projectId, versionId, files, onOpenFile }: VisualCodeMapProps) {
  const root = useRef<HTMLDivElement>(null);
  const [map, setMap] = useState<CodeMap | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [reload, setReload] = useState(0);
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [layers, setLayers] = useState<ReadonlySet<CodeMapLayer>>(() => new Set(LAYERS));
  const [kinds, setKinds] = useState<ReadonlySet<CodeMapLinkKind>>(() => new Set<CodeMapLinkKind>(["extracted", "inferred"]));
  const [selectedId, setSelectedId] = useState("");
  const [mode, setMode] = useState<"all" | "focus" | "trace">("all");
  const [depth, setDepth] = useState(1);
  const [view, setView] = useState<"files" | "symbols">("files");
  const [showUnlinked, setShowUnlinked] = useState(false);
  const [moved, setMoved] = useState<ReadonlyMap<string, Point>>(() => new Map());
  const [fullscreen, setFullscreen] = useState(false);

  useEffect(() => {
    if (!versionId) return;
    let active = true;
    setLoading(true); setError(""); setMap(null); setSelectedId(""); setMode("all"); setView("files");
    getCodeMap(projectId, versionId)
      .then((result) => { if (active) setMap(result.versionId === versionId ? result : null); })
      .catch((reason: unknown) => { if (active) setError(reason instanceof Error ? reason.message : "The code map could not be loaded."); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [projectId, versionId, reload]);

  // Full screen uses the browser's top layer, so it covers the page without a permission and
  // whatever transforms the surrounding workspace has.
  useEffect(() => {
    const element = root.current;
    if (!fullscreen || !element) return;
    const { overflow } = document.documentElement.style;
    element.setAttribute("popover", "manual");
    element.showPopover?.();
    document.documentElement.style.overflow = "hidden";
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setFullscreen(false); };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.documentElement.style.overflow = overflow;
      element.hidePopover?.();
      element.removeAttribute("popover");
    };
  }, [fullscreen]);

  const index = useMemo(() => map ? indexCodeMap(map) : null, [map]);
  const counts = useMemo(() => map ? layerCounts(map) : null, [map]);
  const unlinked = useMemo(() => map ? unlinkedFiles(map) : new Set<string>(), [map]);
  const contents = useMemo(() => new Map(files.map((file) => [file.path, file.content])), [files]);
  const focus = mode === "focus";
  const visible = useMemo(() => map && index ? visibleGraph(map, index, { query: deferredQuery, layers, kinds, focusId: focus ? selectedId : undefined, depth, hide: showUnlinked ? undefined : unlinked }) : null, [map, index, deferredQuery, layers, kinds, focus, selectedId, depth, showUnlinked, unlinked]);
  const details = useMemo(() => index && selectedId ? nodeDetails(index, selectedId) : undefined, [index, selectedId]);
  const symbols = useMemo(() => map && view === "symbols" && selectedId ? symbolView(map, selectedId) : null, [map, view, selectedId]);
  const previews = useMemo(() => new Map((visible?.files ?? []).map((file) => [file.id, previewLines(contents.get(file.path) ?? "", file.path)])), [visible, contents]);

  // Layout depends only on which files are visible, never on selection; dragged cards keep their place on top of it.
  const shown = useMemo(() => visible?.files.map((file) => file.id).join("|") ?? "", [visible]);
  const layout = useMemo(() => visible ? layoutFiles(visible.files) : new Map<string, Point>(), [visible]);
  const headings = useMemo(() => visible ? columnHeadings(visible.files) : [], [visible]);
  useEffect(() => setMoved(new Map()), [shown]);
  const positions = useMemo(() => new Map([...layout].map(([id, point]) => [id, moved.get(id) ?? point])), [layout, moved]);

  const trace = useMemo(() => index && mode === "trace" && selectedId ? tracePath(index, selectedId).filter((id) => layout.has(id)) : [], [index, mode, selectedId, layout]);
  const canTrace = useMemo(() => Boolean(index && selectedId && tracePath(index, selectedId).length > 1), [index, selectedId]);
  const related = useMemo(() => new Set(trace.length ? trace : [...(details?.incoming ?? []), ...(details?.outgoing ?? [])].map((item) => item.file.id)), [trace, details]);

  const { nodes, edges } = useMemo((): { nodes: Node[]; edges: Edge[] } => {
    if (!map || !visible || !index) return { nodes: [], edges: [] };
    if (symbols && details) {
      const symbolPositions = layoutSymbols(symbols.symbols, details.file.path);
      return {
        nodes: symbols.symbols.map((symbol) => ({ id: symbol.id, type: "symbol", position: symbolPositions.get(symbol.id)!, data: { label: symbol.label, file: symbol.file, own: symbol.file === details.file.path, state: "normal" } satisfies SymbolNodeData })),
        edges: symbols.links.map((link) => ({ id: `${link.source}>${link.target}`, source: link.source, target: link.target, className: "code-map-edge is-extracted" })),
      };
    }
    const hasSelection = Boolean(selectedId && positions.has(selectedId));
    const fixed = { selectable: false, focusable: false, draggable: false } as const;
    const traced = new Set(trace.slice(1).map((id, position) => `${trace[position]}>${id}`));
    return {
      nodes: [
        ...layerBands(visible.files, positions).map((band): Node => ({ id: `band:${band.layer}`, type: "band", position: { x: band.x, y: band.y }, data: { layer: band.layer }, style: { width: band.width, height: band.height }, width: band.width, height: band.height, zIndex: -2, ...fixed })),
        ...headings.map((heading): Node => ({ id: `heading:${heading.id}`, type: "heading", position: { x: heading.x, y: heading.y - 78 }, data: { heading }, zIndex: -1, ...fixed })),
        ...visible.files.map((file): Node => {
          const state: NodeState = file.id === selectedId ? "selected" : hasSelection ? (related.has(file.id) ? "related" : "dimmed") : visible.mode === "search" && visible.matches.has(file.id) ? "match" : "normal";
          return { id: file.id, type: "file", position: positions.get(file.id)!, width: LAYOUT.nodeWidth, height: LAYOUT.nodeHeight, ariaLabel: `${displayName(file)}, ${ROLE_LABELS[file.role]}`, data: { file, state, preview: previews.get(file.id), step: trace.indexOf(file.id) + 1 } satisfies FileNodeData };
        }),
      ],
      edges: visible.links.map((link) => {
        const touches = trace.length ? traced.has(`${link.source}>${link.target}`) : hasSelection && (link.source === selectedId || link.target === selectedId);
        const sides = lineSides(positions.get(link.source)!, positions.get(link.target)!);
        const requests = link.detail?.split(", ").length ?? 0;
        const colour = link.relation === "http" ? "#ff9fcf" : link.kind === "extracted" ? "#dfff68" : "#50c7f0";
        return {
          id: `${link.kind}:${link.relation}:${link.source}>${link.target}`,
          source: link.source,
          target: link.target,
          sourceHandle: sides.source,
          targetHandle: sides.target,
          animated: touches,
          zIndex: touches ? 5 : 0,
          label: link.relation === "http" && (touches || !hasSelection) ? (requests > 1 ? `${requests} API requests` : link.detail) : undefined,
          markerEnd: { type: MarkerType.ArrowClosed, color: colour, width: 18, height: 18 },
          className: `code-map-edge is-${link.kind} is-${link.relation}${touches ? " is-highlighted" : hasSelection ? " is-dimmed" : ""}`,
        };
      }),
    };
  }, [map, visible, index, positions, headings, previews, selectedId, related, trace, symbols, details]);

  const signature = `${view}|${shown}|${mode === "focus" ? selectedId : ""}|${fullscreen}`;
  const choose = useCallback((id: string) => { setSelectedId(id); setView("files"); setMode((current) => current === "trace" ? "all" : current); }, []);
  const clear = () => { setSelectedId(""); setMode("all"); setView("files"); };
  const onNodeClick = useCallback((_: unknown, node: Node) => { if (node.type === "file") choose(node.id); }, [choose]);
  const onNodesChange = useCallback<OnNodesChange>((changeset) => {
    const changes = [...changeset];
    const dragged = changes.filter((change) => change.type === "position" && change.position && change.id.startsWith("file:")) as Array<{ id: string; position: Point }>;
    if (dragged.length) setMoved((current) => { const next = new Map(current); for (const change of dragged) next.set(change.id, change.position); return next; });
    // Keyboard: Enter on a focused card selects it.
    const picked = changes.find((change) => change.type === "select" && change.selected && change.id.startsWith("file:"));
    if (picked && "id" in picked) choose(picked.id);
  }, [choose]);
  const toggle = <T,>(current: ReadonlySet<T>, value: T) => { const next = new Set(current); if (next.has(value)) next.delete(value); else next.add(value); return next; };

  if (!versionId) return <div className="code-map-state" role="status"><LoaderCircle className="animate-spin" /> Waiting for the project version…</div>;
  if (error) return <div className="workspace-error" role="alert"><strong>Visual Code Map unavailable.</strong><p>{error}</p><button type="button" onClick={() => setReload((value) => value + 1)}><RefreshCw /> Retry</button></div>;
  if (loading || !map || !visible) return <div className="code-map-state" role="status"><LoaderCircle className="animate-spin" /> Building the code map from stored source…</div>;

  const hiddenUnlinked = showUnlinked || visible.mode === "search" || visible.mode === "focus" ? 0 : unlinked.size;
  const summary = view === "symbols" && details ? `Symbols of ${details.file.name}${symbols?.truncated ? " (first 150)" : ""}`
    : trace.length ? `Path from ${displayName(index!.files.get(trace[0])!)} through ${trace.length} files`
    : visible.mode === "priority" ? `${visible.files.length} most connected of ${visible.files.length + visible.hiddenFiles} files. Search or filter to see others`
    : visible.mode === "focus" ? `${details ? displayName(details.file) : "Selection"} and its ${depth === 1 ? "direct" : "2-step"} connections`
    : visible.mode === "search" ? `${visible.matches.size} matching ${visible.matches.size === 1 ? "file" : "files"} and direct connections`
    : `${visible.files.length} files · ${visible.links.length} connections`;
  return (
    <div ref={root} className={`code-map${fullscreen ? " is-fullscreen" : ""}`} aria-label="Visual Code Map">
      <div className="code-map-toolbar">
        <label className="code-map-search"><Search /><span className="sr-only">Search files and symbols</span>
          <input type="search" value={query} placeholder="Search files, roles or symbols" onChange={(event) => { setQuery(event.target.value); setMode("all"); }} />
          {query && <button type="button" aria-label="Clear search" onClick={() => setQuery("")}><X /></button>}
        </label>
        <div className="code-map-chips" role="group" aria-label="Layers">
          {LAYERS.filter((layer) => counts![layer] > 0).map((layer) => (
            <button type="button" key={layer} aria-pressed={layers.has(layer)} className={`code-map-chip layer-${layer}`} onClick={() => setLayers(toggle(layers, layer))}><span className="code-map-layer-dot" />{LAYER_LABELS[layer]} <b>{counts![layer]}</b></button>
          ))}
          {map.relationships.extracted > 0 && <button type="button" aria-pressed={kinds.has("extracted")} className="code-map-chip kind-extracted" onClick={() => setKinds(toggle(kinds, "extracted" as const))}><i />Extracted <b>{map.relationships.extracted}</b></button>}
          {map.relationships.extracted > 0 && <button type="button" aria-pressed={kinds.has("inferred")} className="code-map-chip kind-inferred" onClick={() => setKinds(toggle(kinds, "inferred" as const))}><i />Inferred <b>{map.relationships.inferred}</b></button>}
          {unlinked.size > 0 && <button type="button" aria-pressed={showUnlinked} className="code-map-chip" onClick={() => setShowUnlinked((value) => !value)} title="Files nothing else connects to, such as type stubs, tests and package markers">Unconnected files <b>{unlinked.size}</b></button>}
        </div>
      </div>

      <div className="code-map-canvas">
        <div className="code-map-canvas-bar">
          <span role="status">{summary}{hiddenUnlinked > 0 && ` · ${hiddenUnlinked} unconnected hidden`}</span>
          {map.limits.truncated && <span>Large project: at most {map.limits.maxFiles} files are loaded</span>}
          <details className="code-map-help">
            <summary><Info /> How to read this</summary>
            <div>
              <p>Read it left to right: a screen asks the API, the API uses the logic, and the logic reads or saves data. Click a card to see its code and connections. Drag cards to rearrange them.</p>
              <ul><li><i className="is-import" />One file uses another</li><li><i className="is-http" />A screen's request reaches the backend</li>{map.relationships.extracted > 0 && <li><i className="is-extracted" />Found by the Graphify index</li>}</ul>
              <p className="code-map-muted">{map.graph.status === "ready" ? `Graphify index ready: ${map.graph.nodes ?? 0} symbols.` : "Lines come from import statements and API paths. The optional Graphify tool isn't available, so links between single functions are not shown."} The map shows how files are connected, not a recording of the app running.</p>
            </div>
          </details>
          {moved.size > 0 && <button type="button" className="code-map-text-button" onClick={() => setMoved(new Map())}>Tidy up</button>}
          <ZoomButtons />
          <button type="button" className="code-map-text-button" onClick={() => setFullscreen((value) => !value)}>{fullscreen ? <><Minimize2 /> Exit full screen</> : <><Maximize2 /> Full screen</>}</button>
        </div>

        <div className={`code-map-stage${details ? " has-details" : ""}`}>
          {nodes.length === 0 ? (
            <div className="code-map-state" role="status">{map.files.length === 0 ? "This version has no graphable source files (frontend/, backend/ or shared/)." : "No files match the current search and filters."}</div>
          ) : (
            <div className="code-map-flow"><ReactFlow
              nodes={nodes}
              edges={edges}
              nodeTypes={nodeTypes}
              onNodeClick={onNodeClick}
              onNodesChange={onNodesChange}
              onPaneClick={() => { if (mode !== "focus") clear(); }}
              nodesConnectable={false}
              selectNodesOnDrag={false}
              edgesFocusable={false}
              deleteKeyCode={null}
              onlyRenderVisibleElements={nodes.length > 80}
              minZoom={0.08}
              maxZoom={2}
              className="dark"
            >
              <FitOnChange signature={signature} only={trace.length ? trace : undefined} />
              <KeepInView target={mode === "all" && view === "files" ? layout.get(selectedId) ?? null : null} />
              <Background gap={28} size={1.2} color="rgba(255,255,255,.07)" />
              {visible.files.length > 40 && <MiniMap pannable zoomable position="bottom-left" style={{ width: 170, height: 96 }} nodeColor={(node) => node.type === "file" ? layerColour[(node.data as FileNodeData).file.layer] : "transparent"} maskColor="rgba(5,7,8,.72)" />}
            </ReactFlow></div>
          )}

          {details && (
            <aside className="code-map-details" aria-label="Selected file">
              <header>
                <span className={`code-map-badge layer-${details.file.layer}`}>{LAYER_LABELS[details.file.layer]} · {ROLE_LABELS[details.file.role]}</span>
                <button type="button" className="code-map-close" aria-label="Close" onClick={clear}><X /></button>
                <h4>{displayName(details.file)}</h4>
                <code className="code-map-path">{details.file.path}</code>
                <div className="code-map-actions">
                  {canTrace && <button type="button" className="button button-acid" aria-pressed={mode === "trace"} onClick={() => { setView("files"); setMode(mode === "trace" ? "all" : "trace"); }}><Route /> {mode === "trace" ? "Stop tracing" : "Trace to data"}</button>}
                  <button type="button" className="button workspace-button" aria-pressed={focus} onClick={() => setMode(focus ? "all" : "focus")}><Crosshair /> {focus ? "Show all" : "Focus"}</button>
                  {focus && <button type="button" className="button workspace-button" onClick={() => setDepth((value) => value === 1 ? 2 : 1)}>{depth === 1 ? "Expand to 2 steps" : "Direct only"}</button>}
                  <button type="button" className="button workspace-button" onClick={() => { setFullscreen(false); onOpenFile(details.file.path); }}><FileCode2 /> Open in Files</button>
                </div>
              </header>

              {trace.length > 0 && (
                <section>
                  <h5>Path</h5>
                  <ol className="code-map-chain">{trace.map((id) => { const file = index!.files.get(id)!; return <li key={id}><button type="button" className={`layer-${file.layer}`} onClick={() => choose(id)} title={file.path}>{displayName(file)}<small>{ROLE_LABELS[file.role]}</small></button><ArrowRight aria-hidden /></li>; })}</ol>
                </section>
              )}
              <FullCode key={details.file.id} content={contents.get(details.file.path) ?? ""} path={details.file.path} />
              <ConnectionList title="Uses" items={details.outgoing} onSelect={choose} />
              <ConnectionList title="Used by" items={details.incoming} onSelect={choose} />
              {details.symbols.length > 0 && (
                <section>
                  <h5>Symbols <b>{details.symbols.length}</b></h5>
                  <ul className="code-map-symbols">{details.symbols.slice(0, 40).map((symbol) => <li key={symbol.id}><code>{symbol.label}</code></li>)}</ul>
                  {details.symbols.length > 40 && <p className="code-map-muted">+{details.symbols.length - 40} more</p>}
                  <button type="button" className="button workspace-button" aria-pressed={view === "symbols"} onClick={() => { setMode("all"); setView((value) => value === "symbols" ? "files" : "symbols"); }}>{view === "symbols" ? "Back to file map" : "Show symbol graph"}</button>
                </section>
              )}
            </aside>
          )}
        </div>
      </div>
    </div>
  );
}

/** The selected file's source, read-only. Long files start with their first lines. */
function FullCode({ content, path }: { content: string; path: string }) {
  const [all, setAll] = useState(false);
  const total = useMemo(() => content.split("\n").length, [content]);
  const preview = useMemo<CodePreview>(() => ({ start: 1, total, lines: content.replace(/\r\n/g, "\n").split("\n").slice(0, all ? 2_000 : 150) }), [content, all, total]);
  return (
    <section>
      <h5>Code <b>{total} lines</b></h5>
      <div className="code-map-code is-full" tabIndex={0} aria-label={`Source of ${path}`}><CodeLines preview={preview} path={path} /></div>
      {!all && total > 150 && <button type="button" className="button workspace-button" onClick={() => setAll(true)}>Show all {total} lines</button>}
    </section>
  );
}

function ConnectionList({ title, items, onSelect }: { title: string; items: Array<{ file: CodeMapFile; link: { kind: CodeMapLinkKind; relation: string; weight: number; detail?: string } }>; onSelect: (id: string) => void }) {
  if (!items.length) return null;
  return (
    <section>
      <h5>{title} <b>{items.length}</b></h5>
      <ul className="code-map-connections">
        {items.map(({ file, link }) => (
          <li key={`${file.id}:${link.kind}:${link.relation}`}>
            <button type="button" onClick={() => onSelect(file.id)} title={file.path}><span className={`code-map-layer-dot layer-${file.layer}`} />{displayName(file)}<small>{ROLE_LABELS[file.role]}</small></button>
            {link.relation === "http" && link.detail && <p>{link.detail.split(", ").map((request) => <code key={request}>{request}</code>)}</p>}
            {link.kind === "extracted" && <p>{link.weight} symbol link{link.weight === 1 ? "" : "s"}</p>}
          </li>
        ))}
      </ul>
    </section>
  );
}
