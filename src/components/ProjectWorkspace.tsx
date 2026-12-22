import {
  Check,
  Copy,
  Code2,
  Database,
  Download,
  Expand,
  FileCode2,
  History,
  Laptop,
  LoaderCircle,
  Monitor,
  Network,
  PencilLine,
  RefreshCw,
  RotateCcw,
  Smartphone,
  Tablet,
  X,
} from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { WORKSPACE_TABS, type WorkspaceTab } from "../lib/workspace-tabs";
import { resolveSourceSelection, workspaceFileEntries, workspaceFileGroup } from "../lib/workspace-file-entries";
import {LiveRuntime,StorageViewer} from './RuntimeStorage';
import {
  applyProjectEdit,
  downloadProjectZip,
  getProjectWorkspace,
  restoreProjectVersion,
  validateProjectExport,
  type ExportSummary,
  type ProjectWorkspace as Workspace,
} from "../lib/forgeweb-api";

// Loaded on demand so the graph canvas never weighs on the Files/Preview tabs.
const VisualCodeMap = lazy(() => import('./VisualCodeMap'));

type ProjectWorkspaceProps = {
  projectId: string;
  initialFilePaths: string[];
  validationCount: number;
  onProjectUpdated?: () => void;
};

const TAB_ICONS: Record<WorkspaceTab, typeof FileCode2> = { files: FileCode2, map: Network, preview: Monitor, database: Database, versions: History };
type PreviewMode = "desktop" | "tablet" | "mobile";

const viewportWidths: Record<PreviewMode, string> = { desktop: "100%", tablet: "768px", mobile: "390px" };

export default function ProjectWorkspace({ projectId, initialFilePaths, validationCount, onProjectUpdated }: ProjectWorkspaceProps) {
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [tab, setTab] = useState<WorkspaceTab>("files");
  const [mode, setMode] = useState<PreviewMode>("desktop");
  const [refreshKey, setRefreshKey] = useState(0);
  const [previewError, setPreviewError] = useState("");
  const [workspaceError, setWorkspaceError] = useState("");
  const [loading, setLoading] = useState(true);
  const [editOpen, setEditOpen] = useState(false);
  const [editPrompt, setEditPrompt] = useState("");
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState("");
  const [changedFiles, setChangedFiles] = useState<string[]>([]);
  const [completedPhases, setCompletedPhases] = useState<string[]>([]);
  const [restoring, setRestoring] = useState("");
  const [exportBusy, setExportBusy] = useState(false);
  const [exportError, setExportError] = useState("");
  const [exportSummary, setExportSummary] = useState<ExportSummary | null>(null);
  const [selectedPath, setSelectedPath] = useState("");
  const [copied, setCopied] = useState(false);
  const [liveUrl,setLiveUrl]=useState('');

  const loadWorkspace = useCallback(async () => {
    setLoading(true);
    setWorkspaceError("");
    try {
      setWorkspace(await getProjectWorkspace(projectId));
    } catch (error) {
      setWorkspaceError(error instanceof Error ? error.message : "The stored project workspace could not be loaded.");
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => { void loadWorkspace(); }, [loadWorkspace]);

  const fileEntries = useMemo(() => workspaceFileEntries(workspace?.files ?? initialFilePaths.map((path) => ({ path, content: "", digest: "", requirementIds: [] }))), [workspace, initialFilePaths]);
  useEffect(() => {
    if (!fileEntries.length || fileEntries.some((file) => file.path === selectedPath) || workspace?.files.some((file) => file.path === selectedPath)) return;
    setSelectedPath(fileEntries.find((file) => file.path === "Frontend")?.path ?? fileEntries[0].path);
  }, [selectedPath, fileEntries, workspace]);

  const currentVersionId = workspace?.currentVersion?.id;
  const previewSrc = useMemo(
    () => `/api/projects/${encodeURIComponent(projectId)}/preview?v=${encodeURIComponent(currentVersionId ?? "current")}&refresh=${refreshKey}`,
    [currentVersionId, projectId, refreshKey],
  );

  useEffect(() => {
    if (tab !== "preview") return;
    let active = true;
    setPreviewError("");
    void fetch(previewSrc).then((response) => {
      if (!active) return;
      if (!response.ok) throw new Error("Preview could not start for this project version.");
    }).catch((error) => {
      if (active) setPreviewError(error instanceof Error ? error.message : "Preview could not start.");
    });
    return () => { active = false; };
  }, [previewSrc, tab]);

  const files = fileEntries.map((file) => file.path);
  const selectedFile = workspace ? resolveSourceSelection(fileEntries, workspace.files, selectedPath) : undefined;
  const selectedGroup = workspaceFileGroup(selectedPath);
  // Opens one stored source file (from the Visual Code Map) in the existing Files viewer.
  const openSourceFile = useCallback((path: string) => { setSelectedPath(path); setCopied(false); setTab("files"); }, []);
  const applyEdit = async () => {
    if (editBusy || editPrompt.trim().length < 12) return;
    setEditBusy(true);
    setEditError("");
    setChangedFiles([]);
    setCompletedPhases([]);
    try {
      const result = await applyProjectEdit(projectId, editPrompt);
      setCompletedPhases(result.phases);
      setWorkspace(result.workspace);
      setChangedFiles(result.modifiedFiles);
      setEditPrompt("");
      setRefreshKey((value) => value + 1);
      setTab("preview");
      onProjectUpdated?.();
    } catch (error) {
      setEditError(error instanceof Error ? error.message : "Changes could not be applied. Your previous version is safe.");
      await loadWorkspace();
    } finally {
      setEditBusy(false);
    }
  };

  const restore = async (versionId: string) => {
    if (restoring) return;
    setRestoring(versionId);
    setEditError("");
    try {
      const restored = await restoreProjectVersion(projectId, versionId);
      setWorkspace(restored);
      setRefreshKey((value) => value + 1);
      setChangedFiles([]);
      onProjectUpdated?.();
    } catch (error) {
      setEditError(error instanceof Error ? error.message : "The version could not be restored.");
    } finally {
      setRestoring("");
    }
  };

  const prepareExport = async () => {
    setExportBusy(true);
    setExportError("");
    try {
      setExportSummary(await validateProjectExport(projectId));
      await loadWorkspace();
    } catch (error) {
      setExportError(error instanceof Error ? error.message : "Project validation failed.");
    } finally {
      setExportBusy(false);
    }
  };

  const makeZip = async () => {
    setExportBusy(true);
    setExportError("");
    try {
      await downloadProjectZip(projectId);
    } catch (error) {
      setExportError(error instanceof Error ? error.message : "ZIP creation failed.");
    } finally {
      setExportBusy(false);
    }
  };

  const versionLabel = workspace?.currentVersion ? `Version ${workspace.currentVersion.versionNumber}` : "Loading version";
  const copySource = async () => {
    if (!selectedFile) return;
    try {
      await navigator.clipboard.writeText(selectedFile.content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1_600);
    } catch {
      setWorkspaceError("The browser could not copy this file. You can still select the code manually.");
    }
  };

  return (
    <div className="project-workspace">
      <div className="workspace-tabs" role="tablist" aria-label="Generated project workspace">
        {WORKSPACE_TABS.map(({ id, label, secondary }) => {
          const Icon = TAB_ICONS[id];
          return (
          <button
            type="button"
            role="tab"
            aria-selected={tab === id}
            className={tab === id ? "is-active" : secondary ? "is-secondary" : ""}
            onClick={() => setTab(id)}
            key={id}
          >
            <Icon />{label}
          </button>
          );
        })}
        <span>{versionLabel} · {workspace?.project.status.replaceAll("_", " ") ?? "loading"}</span>
      </div>

      {workspaceError && <div className="workspace-error"><strong>Project workspace unavailable.</strong><p>{workspaceError}</p><button type="button" onClick={() => void loadWorkspace()}><RefreshCw /> Retry workspace</button></div>}
      {workspace?.graphify && tab !== "map" && <p className="workspace-muted" role="status">{workspace.graphify.status==='ready' ? `Graphify · ${workspace.graphify.nodes} symbols · ${workspace.graphify.edges} connections` : 'Graphify warning'} — {workspace.graphify.message}</p>}

      {tab === "files" && (
        <div className="workspace-files" role="tabpanel">
          <aside className="workspace-file-list" aria-label="Generated files">
            <div className="workspace-file-list-heading"><span>Project entries</span><b>{files.length}</b></div>
            {files.map((path) => (
              <button type="button" className={path === selectedPath || path === selectedGroup ? "is-active" : ""} aria-pressed={path === selectedPath} onClick={() => { setSelectedPath(path); setCopied(false); }} key={path}>
                <FileCode2 /><span>{path}</span>
              </button>
            ))}
          </aside>
          <section className="workspace-code-viewer" aria-label={selectedFile ? `${selectedFile.path} source code` : "Generated source code"}>
            <header>
              <div><span>{selectedFile?.path ?? "Select a generated file"}</span>{selectedFile && <small>{selectedFile.content.split("\n").length} lines · {selectedFile.digest === "Combined view" ? "Combined source view · ZIP keeps original files" : selectedFile.digest.slice(0, 10)}</small>}</div>
              <button type="button" onClick={() => void copySource()} disabled={!selectedFile}><Copy />{copied ? "Copied" : "Copy"}</button>
            </header>
            {selectedFile ? <pre tabIndex={0}><code>{selectedFile.content}</code></pre> : <div className="workspace-code-empty"><FileCode2 /><p>Select a file to inspect its complete stored source.</p></div>}
            {selectedFile && <footer><span>Requirements</span>{selectedFile.requirementIds.map((requirementId) => <code key={requirementId}>{requirementId}</code>)}</footer>}
          </section>
          {loading && <p className="workspace-muted"><LoaderCircle className="animate-spin" /> Loading stored project source…</p>}
        </div>
      )}

      {tab === "map" && (
        <div className="workspace-code-map" role="tabpanel" aria-label="Visual Code Map">
          <Suspense fallback={<p className="workspace-muted" role="status"><LoaderCircle className="animate-spin" /> Loading Visual Code Map…</p>}>
            <VisualCodeMap key={`${projectId}:${currentVersionId ?? "none"}`} projectId={projectId} versionId={currentVersionId} files={workspace?.files ?? []} onOpenFile={openSourceFile} />
          </Suspense>
        </div>
      )}

      {tab === "preview" && (
        <div className="workspace-preview" role="tabpanel">
          <LiveRuntime key={`${projectId}:${currentVersionId}`} projectId={projectId} versionId={currentVersionId} validationStatus={workspace?.currentVersion?.validationStatus} checks={workspace?.currentVersion?.validationChecks} onValidated={setWorkspace} onUrl={setLiveUrl}/>
          <div className="preview-toolbar">
            <div className="preview-modes" aria-label="Preview viewport">
              {([
                ["desktop", "Desktop", Laptop],
                ["tablet", "Tablet", Tablet],
                ["mobile", "Mobile", Smartphone],
              ] as const).map(([id, label, Icon]) => (
                <button type="button" className={mode === id ? "is-active" : ""} aria-pressed={mode === id} onClick={() => setMode(id)} key={id}><Icon />{label}</button>
              ))}
            </div>
            <button type="button" onClick={() => setRefreshKey((value) => value + 1)}><RefreshCw /> Refresh preview</button>
          </div>
          {previewError ? (
            <div className="workspace-error"><strong>Preview could not start.</strong><p>{previewError}</p><button type="button" onClick={() => setRefreshKey((value) => value + 1)}><RefreshCw /> Retry preview</button></div>
          ) : (
            <div className={`preview-stage is-${mode}`}>
              <iframe
                key={`${previewSrc}:${liveUrl}`}
                title={`${workspace?.project.name ?? "Generated project"} preview`}
                src={liveUrl || previewSrc || "about:blank"}
                sandbox={liveUrl?'allow-scripts allow-forms allow-modals allow-same-origin':'allow-scripts allow-forms allow-modals'}
                style={{ width: viewportWidths[mode] }}
              />
            </div>
          )}
          <div className="preview-actions">
            {workspace?.editingMode!=='crud' && <button type="button" className="button button-acid" disabled={loading} onClick={() => setEditOpen(true)}><PencilLine /> {workspace?.editingMode==='ai'?'Edit with AI':'Edit styling'}</button>}
            <button type="button" className="button workspace-button" onClick={() => { setTab("preview"); document.querySelector(".workspace-preview")?.scrollIntoView({ behavior: "smooth", block: "start" }); }}><Expand /> Preview project</button>
          </div>
        </div>
      )}

      {tab === "database" && (
        <div className="workspace-database" role="tabpanel">
          <StorageViewer projectId={projectId}/>
          <div className="database-heading"><div><span>Generated application database</span><h3>{workspace?.database.engine ?? "Loading…"}</h3></div><strong>{workspace?.database.tables.length ?? 0} tables</strong></div>
          <div className="database-tables">
            {workspace?.database.tables.map((table) => <article key={table.name}><Database /><div><code>{table.name}</code><p>{table.purpose}</p></div></article>)}
          </div>
          <p className="database-separation">{workspace?.database.separationNote}</p>
        </div>
      )}

      {tab === "versions" && (
        <div className="workspace-versions" role="tabpanel">
          {workspace?.versions.map((version) => {
            const current = version.id === currentVersionId;
            return (
              <article className={current ? "is-current" : ""} key={version.id}>
                <div className="version-number"><span>Version {version.versionNumber}</span>{current ? <strong><Check /> Current</strong> : <button type="button" onClick={() => void restore(version.id)} disabled={Boolean(restoring)}>{restoring === version.id ? <LoaderCircle className="animate-spin" /> : <RotateCcw />} Restore</button>}</div>
                <h3>{version.label}</h3>
                <p>{version.editPrompt}</p>
                <div className="version-meta"><span>{version.modifiedFiles.length} files</span><span>{version.validationStatus}</span><time>{new Date(version.createdAt).toLocaleString()}</time></div>
                <div className="version-files">{version.modifiedFiles.map((path) => <code key={path}>{path}</code>)}</div>
              </article>
            );
          })}
        </div>
      )}

      {editOpen && (
        <div className="workspace-edit-panel" aria-label="Edit generated project with AI">
          <div className="workspace-panel-heading"><div><span>Scoped project change</span><h3>{workspace?.editingMode==='ai'?'Edit with AI':'Edit styling'}</h3></div><button type="button" aria-label="Close edit panel" onClick={() => setEditOpen(false)}><X /></button></div>
          <p>{workspace?.editingMode==='ai'?'Uses your configured AI providers. Changes must pass source checks and isolated compilation before a new version is saved. Existing data and your previous version are preserved.':'Local styling only. Functional changes require a configured AI provider; unsupported requests are rejected.'}</p>
          <label htmlFor={`edit-prompt-${projectId}`}>What would you like to change?</label>
          <textarea id={`edit-prompt-${projectId}`} value={editPrompt} onChange={(event) => setEditPrompt(event.target.value)} rows={4} placeholder="Make the navbar smaller, add a glass effect, and keep everything else unchanged." />
          {/* While running only an honest busy state is shown; the steps listed afterwards are the server's record of what happened. */}
          {editBusy && <div className="edit-progress"><span className="is-running"><LoaderCircle className="animate-spin" />Editing, validating and (if needed) repairing — this can take a few minutes</span></div>}
          {!editBusy && completedPhases.length > 0 && <div className="edit-progress">{completedPhases.map((phase) => <span className="is-complete" key={phase}><Check />{phase}</span>)}</div>}
          {editError && <div className="workspace-error"><strong>Changes could not be applied.</strong><p>{editError}</p><small>Your previous working version remains safe.</small></div>}
          {changedFiles.length > 0 && <div className="changed-files"><strong><Check /> Changes applied · {changedFiles.length} files updated</strong>{changedFiles.map((path) => <code key={path}>{path}</code>)}</div>}
          <div className="workspace-panel-actions"><button type="button" className="button workspace-button" onClick={() => setEditOpen(false)}>Cancel</button><button type="button" className="button button-acid" disabled={editBusy || editPrompt.trim().length < 12} onClick={() => void applyEdit()}>{editBusy ? <LoaderCircle className="animate-spin" /> : <Code2 />}{editBusy ? "Applying changes…" : "Apply changes"}</button></div>
        </div>
      )}

      <div className="workspace-footer">
        <div><strong><Check /> Saved automatically</strong><span>{validationCount} generation checks passed · {workspace?.currentVersion?.validationStatus ?? "loading"}</span></div>
        <button type="button" className="button button-acid" onClick={() => void prepareExport()} disabled={exportBusy}>{exportBusy ? <LoaderCircle className="animate-spin" /> : <Download />} Make ZIP</button>
      </div>

      {exportError && <div className="workspace-error export-error"><strong>Project validation failed.</strong><p>{exportError}</p><small>Fix the issues before exporting this version.</small></div>}
      {exportSummary && (
        <div className="export-summary">
          <div className="workspace-panel-heading"><div><span>Validation passed</span><h3>Ready to export</h3></div><button type="button" aria-label="Close export summary" onClick={() => setExportSummary(null)}><X /></button></div>
          <dl><div><dt>Project</dt><dd>{exportSummary.projectName}</dd></div><div><dt>Current version</dt><dd>Version {exportSummary.versionNumber}</dd></div><div><dt>Frontend</dt><dd><Check /> {exportSummary.frontend}</dd></div><div><dt>Backend</dt><dd><Check /> {exportSummary.backend}</dd></div><div><dt>Database</dt><dd><Check /> {exportSummary.database}</dd></div><div><dt>Files</dt><dd>{exportSummary.fileCount}</dd></div></dl>
          <div className="workspace-panel-actions"><button type="button" className="button workspace-button" onClick={() => setExportSummary(null)}>Back to project</button><button type="button" className="button button-acid" disabled={exportBusy} onClick={() => void makeZip()}><Download /> Make ZIP</button></div>
        </div>
      )}
    </div>
  );
}
