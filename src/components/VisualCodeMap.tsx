import {
  Background,
  Controls,
  Handle,
  MiniMap,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { ArrowRight, Crosshair, FileCode2, LoaderCircle, Maximize2, RefreshCw, Search, X } from "lucide-react";
import { memo, useCallback, useDeferredValue, useEffect, useMemo, useState } from "react";
import { getCodeMap } from "../lib/forgeweb-api";
import {
  LAYERS,
  LAYER_LABELS,
  LAYOUT,
  ROLE_LABELS,
  indexCodeMap,
  layerBands,
  layerCounts,
  layoutFiles,
  layoutSymbols,
  nodeDetails,
  symbolView,
  visibleGraph,
  type CodeMap,
  type CodeMapFile,
  type CodeMapLayer,
  type CodeMapLinkKind,
} from "../lib/code-map";

type VisualCodeMapProps = { projectId: string; versionId?: string; onOpenFile: (path: string) => void };
type FileNodeData = { file: CodeMapFile; incoming: number; outgoing: number; state: "selected" | "related" | "dimmed" | "match" | "normal" };
type SymbolNodeData = { label: string; file: string; own: boolean; state: "selected" | "normal" };
type BandNodeData = { layer: CodeMapLayer; count: number };

const BandNode = memo(function BandNode({ data }: NodeProps<Node<BandNodeData>>) {
  return <div className={`code-map-band layer-${data.layer}`}><span>{LAYER_LABELS[data.layer]} · {data.count} {data.count === 1 ? "file" : "files"}</span></div>;
});

const FileNode = memo(function FileNode({ data }: NodeProps<Node<FileNodeData>>) {
  const { file, incoming, outgoing, state } = data;
  return (
    <div className={`code-map-node layer-${file.layer} is-${state}`} title={file.path}>
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div className="code-map-node-top"><span className="code-map-layer-dot" /><strong>{file.name}</strong></div>
      <code>{file.path}</code>
      <div className="code-map-node-meta">
        <span>{LAYER_LABELS[file.layer]} · {ROLE_LABELS[file.role]}</span>
        <span title="Incoming / outgoing relationships">↘{incoming} ↗{outgoing}{file.symbols ? ` · ${file.symbols} sym` : ""}</span>
      </div>
      <Handle type="source" position={Position.Right} isConnectable={false} />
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
const nodeTypes = { file: FileNode, symbol: SymbolNode, band: BandNode };
const layerColour: Record<CodeMapLayer, string> = { frontend: "#50c7f0", backend: "#dfff68", shared: "#b49bff", other: "#9ca69f" };

/** Fits the viewport whenever the visible graph changes (not on every selection). */
function FitOnChange({ signature }: { signature: string }) {
  const flow = useReactFlow();
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => void flow.fitView({ padding: 0.18, duration: 250, maxZoom: 1.2 }));
    return () => window.cancelAnimationFrame(frame);
  }, [flow, signature]);
  return null;
}

/** Centres a newly selected file at a readable zoom ("Focus" then shows its neighbourhood compactly). */
function FocusOnSelection({ target }: { target: { id: string; x: number; y: number } | null }) {
  const flow = useReactFlow();
  const { id = "", x = 0, y = 0 } = target ?? {};
  useEffect(() => {
    if (!id) return;
    const frame = window.requestAnimationFrame(() => void flow.setCenter(x + LAYOUT.nodeWidth / 2, y + LAYOUT.nodeHeight / 2, { zoom: Math.max(flow.getZoom(), 0.85), duration: 300 }));
    return () => window.cancelAnimationFrame(frame);
  }, [flow, id, x, y]);
  return null;
}

function FitButton() {
  const flow = useReactFlow();
  return <button type="button" className="code-map-fit" onClick={() => void flow.fitView({ padding: 0.18, duration: 250, maxZoom: 1.2 })}><Maximize2 /> Fit to view</button>;
}

export default function VisualCodeMap(props: VisualCodeMapProps) {
  return <ReactFlowProvider><CodeMapCanvas {...props} /></ReactFlowProvider>;
}

function CodeMapCanvas({ projectId, versionId, onOpenFile }: VisualCodeMapProps) {
  const [map, setMap] = useState<CodeMap | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [reload, setReload] = useState(0);
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [layers, setLayers] = useState<ReadonlySet<CodeMapLayer>>(() => new Set(LAYERS));
  const [kinds, setKinds] = useState<ReadonlySet<CodeMapLinkKind>>(() => new Set<CodeMapLinkKind>(["extracted", "inferred"]));
  const [selectedId, setSelectedId] = useState("");
  const [focus, setFocus] = useState(false);
  const [depth, setDepth] = useState(1);
  const [view, setView] = useState<"files" | "symbols">("files");

  useEffect(() => {
    if (!versionId) return;
    let active = true;
    setLoading(true); setError(""); setMap(null); setSelectedId(""); setFocus(false); setView("files");
    getCodeMap(projectId, versionId)
      .then((result) => { if (active) setMap(result.versionId === versionId ? result : null); })
      .catch((reason: unknown) => { if (active) setError(reason instanceof Error ? reason.message : "The code map could not be loaded."); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [projectId, versionId, reload]);

  const index = useMemo(() => map ? indexCodeMap(map) : null, [map]);
  const counts = useMemo(() => map ? layerCounts(map) : null, [map]);
  const visible = useMemo(() => map && index ? visibleGraph(map, index, { query: deferredQuery, layers, kinds, focusId: focus ? selectedId : undefined, depth }) : null, [map, index, deferredQuery, layers, kinds, focus, selectedId, depth]);
  const details = useMemo(() => index && selectedId ? nodeDetails(index, selectedId) : undefined, [index, selectedId]);
  const symbols = useMemo(() => map && view === "symbols" && selectedId ? symbolView(map, selectedId) : null, [map, view, selectedId]);

  // Layout depends only on which files are visible, never on selection.
  const positions = useMemo(() => visible ? layoutFiles(visible.files) : new Map<string, { x: number; y: number }>(), [visible]);
  const related = useMemo(() => {
    const ids = new Set<string>();
    if (!details) return ids;
    for (const item of [...details.incoming, ...details.outgoing]) ids.add(item.file.id);
    return ids;
  }, [details]);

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
    const bands: Node[] = layerBands(visible.files, positions).map((band) => ({
      id: `band:${band.layer}`, type: "band", position: { x: band.x, y: band.y }, data: { layer: band.layer, count: visible.files.filter((file) => file.layer === band.layer).length } satisfies BandNodeData,
      style: { width: band.width, height: band.height }, width: band.width, height: band.height, selectable: false, focusable: false, draggable: false, zIndex: -1,
    }));
    return {
      nodes: [...bands, ...visible.files.map((file) => {
        const state: FileNodeData["state"] = file.id === selectedId ? "selected" : hasSelection ? (related.has(file.id) ? "related" : "dimmed") : visible.mode === "search" && visible.matches.has(file.id) ? "match" : "normal";
        return { id: file.id, type: "file", position: positions.get(file.id)!, data: { file, state, incoming: index.incoming.get(file.id)?.length ?? 0, outgoing: index.outgoing.get(file.id)?.length ?? 0 } satisfies FileNodeData };
      })],
      edges: visible.links.map((link) => {
        const touches = hasSelection && (link.source === selectedId || link.target === selectedId);
        return {
          id: `${link.kind}:${link.relation}:${link.source}>${link.target}`,
          source: link.source,
          target: link.target,
          animated: touches,
          label: touches && link.relation === "http" ? link.detail : undefined,
          className: `code-map-edge is-${link.kind} is-${link.relation}${touches ? " is-highlighted" : hasSelection ? " is-dimmed" : ""}`,
        };
      }),
    };
  }, [map, visible, index, positions, selectedId, related, symbols, details]);

  const focusTarget = useMemo(() => view === "files" && !focus && selectedId && positions.has(selectedId) ? { id: selectedId, ...positions.get(selectedId)! } : null, [view, focus, selectedId, positions]);
  const signature = useMemo(() => `${view}|${nodes.length}|${visible?.mode}|${[...layers].join()}|${focus ? selectedId : ""}|${deferredQuery}`, [view, nodes.length, visible?.mode, layers, focus, selectedId, deferredQuery]);
  const onNodeClick = useCallback((_: unknown, node: Node) => { if (node.type === "file") setSelectedId(node.id); }, []);
  const toggleLayer = (layer: CodeMapLayer) => setLayers((current) => { const next = new Set(current); if (next.has(layer)) next.delete(layer); else next.add(layer); return next; });
  const toggleKind = (kind: CodeMapLinkKind) => setKinds((current) => { const next = new Set(current); if (next.has(kind)) next.delete(kind); else next.add(kind); return next; });
  const select = (id: string) => { setSelectedId(id); setView("files"); };

  if (!versionId) return <div className="code-map-state" role="status"><LoaderCircle className="animate-spin" /> Waiting for the project version…</div>;
  if (error) return <div className="workspace-error" role="alert"><strong>Visual Code Map unavailable.</strong><p>{error}</p><button type="button" onClick={() => setReload((value) => value + 1)}><RefreshCw /> Retry</button></div>;
  if (loading || !map || !visible) return <div className="code-map-state" role="status"><LoaderCircle className="animate-spin" /> Building the code map from stored source…</div>;

  const noRelationships = map.links.length === 0;
  return (
    <div className="code-map" aria-label="Visual Code Map">
      <div className="code-map-toolbar">
        <label className="code-map-search"><Search /><span className="sr-only">Search files and symbols</span>
          <input type="search" value={query} placeholder="Search files, roles or symbols" onChange={(event) => { setQuery(event.target.value); setFocus(false); }} />
          {query && <button type="button" aria-label="Clear search" onClick={() => setQuery("")}><X /></button>}
        </label>
        <div className="code-map-chips" role="group" aria-label="Layers">
          {LAYERS.filter((layer) => counts![layer] > 0).map((layer) => (
            <button type="button" key={layer} aria-pressed={layers.has(layer)} className={`code-map-chip layer-${layer}`} onClick={() => toggleLayer(layer)}><span className="code-map-layer-dot" />{LAYER_LABELS[layer]} <b>{counts![layer]}</b></button>
          ))}
        </div>
        <div className="code-map-chips" role="group" aria-label="Relationship sources">
          <button type="button" aria-pressed={kinds.has("extracted")} className="code-map-chip kind-extracted" onClick={() => toggleKind("extracted")} disabled={!map.relationships.extracted}><i />Extracted <b>{map.relationships.extracted}</b></button>
          <button type="button" aria-pressed={kinds.has("inferred")} className="code-map-chip kind-inferred" onClick={() => toggleKind("inferred")} disabled={!map.relationships.inferred}><i />Statically inferred <b>{map.relationships.inferred}</b></button>
        </div>
      </div>

      <div className={`code-map-notice is-${map.graph.status}`} role="status">
        <strong>{map.graph.status === "ready" ? `Graphify index ready · ${map.graph.nodes ?? 0} symbols · ${map.graph.edges ?? 0} symbol links` : "Graphify symbol index unavailable"}</strong>
        <span>{map.graph.status === "ready" ? "Solid edges are extracted by the local Graphify index. Dashed edges are statically inferred from import statements and API paths matched to declared routes." : `${map.graph.message} Symbol-level relationships are unavailable for this version; dashed edges are statically inferred from import statements and API paths matched to declared routes.`} Neither is a runtime execution trace.</span>
      </div>
      {noRelationships && <p className="code-map-notice is-warning" role="status"><strong>No relationships detected.</strong><span>Showing the generated file and module structure only. No local imports, route matches or Graphify links were found for this version.</span></p>}
      {map.limits.truncated && <p className="code-map-notice is-warning" role="status"><strong>Large project.</strong><span>The server returned at most {map.limits.maxFiles} files, {map.limits.maxSymbols} symbols and {map.limits.maxLinks} file relationships.</span></p>}

      <div className="code-map-body">
        <div className="code-map-canvas">
          <div className="code-map-canvas-bar">
            <span>{view === "symbols" && details ? `Symbols of ${details.file.name}${symbols?.truncated ? " (first 150)" : ""}` : visible.mode === "priority" ? `Overview · ${visible.files.length} most connected of ${visible.files.length + visible.hiddenFiles} files — search, filter or select a file to explore` : visible.mode === "focus" ? `Focused on ${details?.file.name ?? "selection"} · ${depth === 1 ? "direct" : "2-step"} connections` : visible.mode === "search" ? `${visible.matches.size} matching files and their direct connections` : `${visible.files.length} files · ${visible.links.length} relationships`}</span>
            {visible.hiddenLinks > 0 && view === "files" && <span>{visible.hiddenLinks} {visible.hiddenLinks === 1 ? "relationship" : "relationships"} outside this view</span>}
            <FitButton />
          </div>
          {nodes.length === 0 ? (
            <div className="code-map-state" role="status">{map.files.length === 0 ? "This version has no graphable source files (frontend/, backend/ or shared/)." : "No files match the current search and filters."}</div>
          ) : (
            <ReactFlow
              nodes={nodes}
              edges={edges}
              nodeTypes={nodeTypes}
              onNodeClick={onNodeClick}
              onPaneClick={() => { if (!focus) setSelectedId(""); }}
              nodesDraggable={false}
              nodesConnectable={false}
              edgesFocusable={false}
              onlyRenderVisibleElements={nodes.length > 80}
              minZoom={0.08}
              maxZoom={2}
              fitView
              className="dark"
            >
              <FitOnChange signature={signature} />
              <FocusOnSelection target={focusTarget} />
              <Background gap={24} size={1} color="rgba(255,255,255,.06)" />
              <Controls showInteractive={false} position="bottom-left" />
              <MiniMap pannable zoomable position="bottom-right" style={{ width: 150, height: 100 }} nodeColor={(node) => node.type === "file" ? layerColour[(node.data as FileNodeData).file.layer] : node.type === "band" ? "rgba(255,255,255,.04)" : "#dfff68"} maskColor="rgba(5,7,8,.72)" />
            </ReactFlow>
          )}
        </div>

        <aside className="code-map-details" aria-label="Selected node details">
          {!details ? (
            <div className="code-map-details-empty">
              <FileCode2 />
              <p>Select a file to see its path, symbols, direct connections and static dependency chains.</p>
              <dl>
                <div><dt>Files</dt><dd>{map.files.length}</dd></div>
                <div><dt>File relationships</dt><dd>{map.links.length}</dd></div>
                <div><dt>Declared API routes</dt><dd>{map.routes.length}</dd></div>
                <div><dt>Version</dt><dd>{map.versionNumber}</dd></div>
              </dl>
            </div>
          ) : (
            <>
              <header>
                <span className={`code-map-badge layer-${details.file.layer}`}>{LAYER_LABELS[details.file.layer]} · {ROLE_LABELS[details.file.role]}</span>
                <h4>{details.file.name}</h4>
                <code className="code-map-path">{details.file.path}</code>
                <small>{details.file.lines} lines · role inferred from path</small>
                <div className="code-map-actions">
                  <button type="button" className="button button-acid" onClick={() => onOpenFile(details.file.path)}><FileCode2 /> Open in Files</button>
                  <button type="button" className="button workspace-button" aria-pressed={focus} onClick={() => setFocus((value) => !value)}><Crosshair /> {focus ? "Show all" : "Focus"}</button>
                  {focus && <button type="button" className="button workspace-button" onClick={() => setDepth((value) => value === 1 ? 2 : 1)}>{depth === 1 ? "Expand to 2 steps" : "Direct only"}</button>}
                  <button type="button" className="code-map-close" aria-label="Clear selection" onClick={() => { setSelectedId(""); setFocus(false); setView("files"); }}><X /></button>
                </div>
              </header>

              <section>
                <h5>Symbols <b>{details.symbols.length}</b></h5>
                {map.graph.status !== "ready" ? <p className="code-map-muted">Symbol data unavailable: the local Graphify index is not ready for this version.</p>
                  : details.symbols.length === 0 ? <p className="code-map-muted">No symbols extracted for this file.</p>
                  : <>
                    <ul className="code-map-symbols">{details.symbols.slice(0, 40).map((symbol) => <li key={symbol.id}><code>{symbol.label}</code></li>)}</ul>
                    {details.symbols.length > 40 && <p className="code-map-muted">+{details.symbols.length - 40} more</p>}
                    <button type="button" className="button workspace-button" aria-pressed={view === "symbols"} onClick={() => setView((value) => value === "symbols" ? "files" : "symbols")}>{view === "symbols" ? "Back to file map" : "Show symbol graph"}</button>
                  </>}
              </section>

              <ConnectionList title="Depends on" items={details.outgoing} onSelect={select} />
              <ConnectionList title="Used by" items={details.incoming} onSelect={select} />

              <section>
                <h5>Static dependency chains</h5>
                {details.chains.length === 0 ? <p className="code-map-muted">No outgoing chains found from this file.</p> : (
                  <ol className="code-map-chains">
                    {details.chains.map((chain) => (
                      <li key={chain.map((file) => file.id).join(">")}>
                        {chain.map((file, position) => <span key={file.id}>{position > 0 && <ArrowRight />}<button type="button" className={`layer-${file.layer}`} onClick={() => select(file.id)} title={file.path}>{file.name}</button></span>)}
                      </li>
                    ))}
                  </ol>
                )}
                <p className="code-map-muted">Derived from static relationships only; not a verified runtime execution path.</p>
              </section>
            </>
          )}
        </aside>
      </div>
    </div>
  );
}

function ConnectionList({ title, items, onSelect }: { title: string; items: Array<{ file: CodeMapFile; link: { kind: CodeMapLinkKind; relation: string; weight: number; detail?: string } }>; onSelect: (id: string) => void }) {
  return (
    <section>
      <h5>{title} <b>{items.length}</b></h5>
      {items.length === 0 ? <p className="code-map-muted">None found in the available graph data.</p> : (
        <ul className="code-map-connections">
          {items.map(({ file, link }) => (
            <li key={`${file.id}:${link.kind}:${link.relation}`}>
              <button type="button" onClick={() => onSelect(file.id)} title={file.path}><span className={`code-map-layer-dot layer-${file.layer}`} />{file.path}</button>
              <small className={`kind-${link.kind}`}>{link.kind === "extracted" ? `extracted · ${link.weight} symbol link${link.weight === 1 ? "" : "s"}` : link.relation === "http" ? `inferred · HTTP ${link.detail ?? ""}` : "inferred · import"}</small>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
