export type BuildStatus =
  | "queued"
  | "specifying"
  | "planning"
  | "awaiting_confirmation"
  | "generating"
  | "reviewing"
  | "validating"
  | "completed"
  | "failed"
  | "needs_context";

export type BuildStage = {
  index: number;
  key: BuildStatus;
  label: string;
  detail: string;
  startedAt: string;
  completedAt?: string;
};

export type Requirement = {
  id: string;
  title: string;
  description: string;
  acceptanceCriteria: string[];
  priority: "P0" | "P1";
};

export type ProductKind = "commerce" | "restaurant" | "inventory" | "scheduler" | "portal" | "generic";

export type BuildCapability = {
  id: "react" | "git" | "gsap" | "animejs" | "react-bits";
  name: string;
  kind: "framework" | "source-control" | "motion" | "component-source";
  sourceUrl: string;
  usage: string;
  boundary: string;
};

export type ArchitecturePlan = {
  systemShape: string;
  frontend: { framework: string; pages: string[]; components: string[]; motion: string[]; visualDirection?: string };
  backend: { runtime: string; modules: string[]; apiStyle: string; jobs: string[]; routes?: string[] };
  data: { database: string; entities: string[]; rules: string[] };
  security: string[];
  delivery: string[];
  diagram: string;
  markdown: string;
  capabilities: BuildCapability[];
};

export type MasterSpecification = {
  crud?: import('./crud/plan.ts').CrudPlan;
  id: string;
  projectId: string;
  version: number;
  status: "proposed" | "approved";
  prompt: string;
  mcpReferences?:Array<{serverId:string;kind:'stitch'|'supabase';data:string;readAt:string}>;
  designContext?: {
    seed: string;
    recentCompositions: string[];
    revisionFeedback?: string;
  };
  productKind: ProductKind;
  productName: string;
  summary: string;
  roles: string[];
  entities: string[];
  requirements: Requirement[];
  assumptions: string[];
  architecture: ArchitecturePlan;
  generator?: {
    mode: "ai" | "gemini" | "deterministic";
    provider: "gemini-python" | "groq-openrouter" | "openrouter" | "groq" | "google-gemini" | "forgeweb-local" | "freellmapi" | "openai" | "ollama";
    model: string;
    message: string;
  };
  createdAt: string;
  confirmedAt?: string;
  stitchDesign?: { projectId: string; screenId: string; html: string; createdAt: string; source?: "zip" | "api"; pageCount?: number };
  stitchRequest?: { projectId: string; screenId?: string; generationStarted?: boolean };
  /** Accepted follow-up prompts in order (optional for legacy records). */
  changeHistory?: ChangeRecord[];
  implementationContext?: {frontendTypes:Record<string,Record<string,{type:string;optional:boolean}>>;applicationSchema?:import('./generation/application-schema.ts').ApplicationSchema;/** Query names the frontend sends, by route such as "GET /api/tasks". */queryParameters?:Record<string,string[]>};
};

export type AgentRole = "engineering_planner" | "implementation" | "engineering_reviewer" | "validator";

export type AgentTask = {
  id: string;
  buildId: string;
  role: AgentRole;
  objective: string;
  requirementIds: string[];
  allowedPaths: string[];
  forbiddenPaths: string[];
  behaviorToPreserve: string[];
  assumptions: string[];
  simplestSufficientApproach: string;
  changeBudget: { maxFiles: number; maxAddedLines: number; maxDeletedLines: number };
  acceptanceCriteria: string[];
  validationPlan: string[];
  policyPackVersion: string;
  policySourceRevision: string;
  policySourceDigest: string;
  status: "ready" | "completed" | "failed";
};

export type GeneratedFile = {
  path: string;
  content: string;
  requirementIds: string[];
  digest: string;
};

export type VersionValidationStatus = "pending" | "passed" | "failed";

export type ProjectVersion = {
  id: string;
  projectId: string;
  buildId: string;
  versionNumber: number;
  label: string;
  editPrompt: string;
  modifiedFiles: string[];
  sourceVersionId?: string;
  restoredFromVersionId?: string;
  validationStatus: VersionValidationStatus;
  validationSourceHash?: string;
  validationChecks: ValidationCheck[];
  createdAt: string;
  /** The application's name in this version (optional for legacy records). */
  productName?: string;
  /** Provider usage for an AI edit version (optional for legacy records). */
  usage?: import('./providers/usage.ts').UsageTotals;
};

export type GeneratedDatabaseInfo = {
  engine: string;
  schemaSource: string;
  tables: Array<{ name: string; purpose: string }>;
  separationNote: string;
};

export type ExportSummary = {
  projectId: string;
  projectName: string;
  versionId: string;
  versionNumber: number;
  frontend: "generated" | "missing";
  backend: "generated" | "missing";
  database: "configured" | "not-required";
  validation: "passed" | "failed";
  fileCount: number;
  checks: ValidationCheck[];
};

export type ReviewFinding = {
  id: string;
  severity: "info" | "warning" | "error";
  message: string;
  path?: string;
};

export type ValidationCheck = {
  id: string;
  name: string;
  status: "passed" | "failed";
  evidence: string;
};

export type GraphNode = {
  id: string;
  type: "project" | "requirement" | "task" | "file" | "validation" | "commit";
  label: string;
  metadata?: Record<string, string | number | boolean>;
};

export type GraphEdge = {
  id: string;
  type: "CONTAINS" | "SATISFIED_BY" | "PERFORMED_BY" | "VALIDATED_BY" | "SNAPSHOT_OF";
  from: string;
  to: string;
};

export type GraphSnapshot = {
  id: string;
  projectId: string;
  buildId: string;
  mode: "authoritative";
  engine: "forgeweb-structural-adapter";
  upstreamTarget: "code-review-graph@2.3.7";
  nodes: GraphNode[];
  edges: GraphEdge[];
  createdAt: string;
};

export type Project = {
  id: string;
  slug: string;
  name: string;
  status: "planning" | "awaiting_confirmation" | "building" | "editing" | "ready" | "validation_failed" | "ready_to_export" | "failed";
  originalPrompt?: string;
  createdAt: string;
  updatedAt: string;
  currentSpecificationId?: string;
  currentBuildId?: string;
  currentGraphSnapshotId?: string;
  currentVersionId?: string;
  currentVersionNumber?: number;
};

export type BuildEvent = {
  id: string;
  buildId: string;
  type: "build.created" | "build.stage.started" | "build.stage.completed" | "build.awaiting_confirmation" | "build.confirmed" | "build.retry.requested" | "build.completed" | "build.failed";
  message: string;
  timestamp: string;
  data?: Record<string, string | number | boolean>;
};

export type Build = {
  id: string;
  projectId: string;
  specificationId?: string;
  status: BuildStatus;
  currentStageIndex: number;
  stageDetail: string;
  stages: BuildStage[];
  taskIds: string[];
  filePaths: string[];
  reviewFindings: ReviewFinding[];
  validationChecks: ValidationCheck[];
  graphSnapshotId?: string;
  error?: { code: string; message: string; kind?: string; action?: string; resumable?: boolean };
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  confirmedAt?: string;
  /** Provider calls, tokens and estimated cost recorded for this build (optional for legacy records). */
  usage?: import('./providers/usage.ts').UsageTotals;
  /** Validation-driven targeted repair attempts (optional for legacy records). */
  repairs?: RepairAttempt[];
};

export type RepairAttempt = {
  attempt: number;
  check: string;
  evidence: string;
  modifiedFiles: string[];
  status: "repaired" | "failed" | "no_change";
  message: string;
  at: string;
};

/** One accepted follow-up prompt, kept on the specification as project memory. */
export type ChangeRecord = {
  id: string;
  prompt: string;
  versionId: string;
  versionNumber: number;
  modifiedFiles: string[];
  requirementId: string;
  at: string;
};

export type ForgeDatabase = {
  schemaVersion: 2;
  projects: Record<string, Project>;
  specifications: Record<string, MasterSpecification>;
  builds: Record<string, Build>;
  tasks: Record<string, AgentTask>;
  files: Record<string, GeneratedFile[]>;
  events: Record<string, BuildEvent[]>;
  graphs: Record<string, GraphSnapshot>;
  versions: Record<string, ProjectVersion>;
  versionFiles: Record<string, GeneratedFile[]>;
};

export type BuildView = Build & {
  project: Project;
  specification?: MasterSpecification;
  events: BuildEvent[];
};

export type ProjectWorkspace = {
  editingMode?:'ai'|'local-style'|'crud';
  graphify?: import('./project-graphify.ts').GraphifyStatus;
  project: Project;
  specification?: MasterSpecification;
  currentVersion?: ProjectVersion;
  versions: ProjectVersion[];
  files: GeneratedFile[];
  database: GeneratedDatabaseInfo;
};
