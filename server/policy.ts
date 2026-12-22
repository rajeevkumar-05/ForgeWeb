import type { AgentTask, GeneratedFile, MasterSpecification } from "./domain.ts";
import { ApiError, digest, id } from "./lib.ts";
import { RUFLO_DISCIPLINE } from "./generation/ruflo-discipline.ts";

const principles = [
  "Think before coding: expose material assumptions and ambiguity.",
  "Simplicity first: implement the smallest sufficient solution.",
  "Surgical changes: touch only task-scoped paths and behavior.",
  "Goal-driven execution: acceptance requires observable evidence.",
] as const;

export const AGENT_POLICY = Object.freeze({
  version: "forgeweb-karpathy-1.0.0",
  sourceRepository: "https://github.com/multica-ai/andrej-karpathy-skills",
  sourceRevision: "2c60614",
  sourceDigest: digest(principles.join("\n")),
  workflowReference: "https://github.com/garrytan/gstack",
  orchestrationDiscipline: RUFLO_DISCIPLINE,
  principles,
});

export function createTasks(buildId: string, specification: MasterSpecification): AgentTask[] {
  const requirementIds = specification.requirements.map((requirement) => requirement.id);
  const common = {
    buildId,
    requirementIds,
    forbiddenPaths: [".env", ".git", "node_modules", "../"],
    behaviorToPreserve: ["Approved specification intent", "Authorization boundaries", "Deterministic and reviewable output"],
    assumptions: specification.assumptions,
    policyPackVersion: AGENT_POLICY.version,
    policySourceRevision: AGENT_POLICY.sourceRevision,
    policySourceDigest: AGENT_POLICY.sourceDigest,
    status: "ready" as const,
  };
  return [
    {
      ...common,
      id: id("task"),
      role: "engineering_planner",
      objective: "Convert the approved specification into a minimal, ordered implementation plan.",
      allowedPaths: [],
      simplestSufficientApproach: "Freeze the shared route and persistence contracts before the React frontend and Python backend handoff.",
      changeBudget: { maxFiles: 0, maxAddedLines: 0, maxDeletedLines: 0 },
      acceptanceCriteria: ["Every P0 requirement is assigned to generated code and validation."],
      validationPlan: ["Check requirement coverage before generation."],
    },
    {
      ...common,
      id: id("task"),
      role: "implementation",
      objective: "Generate the smallest secure application skeleton satisfying the approved requirements.",
      allowedPaths: ["README.md", "REQUIREMENTS.md", "ARCHITECTURE.md", "INTERACTIONS.md", "shared/", "package.json", "index.html", "tsconfig.json", "postcss.config.cjs", "tailwind.config.cjs", "frontend/", "backend/", "tests/"],
      simplestSufficientApproach: "Generate a prompt-specific React frontend, typed backend boundaries, access control, architecture, and acceptance tests without speculative services.",
      changeBudget: { maxFiles: implementationFileBudget(specification), maxAddedLines: 12_000, maxDeletedLines: 0 },
      acceptanceCriteria: ["All files map to requirements.", "No generated path escapes the project.", "No unapproved dependency is introduced."],
      validationPlan: ["Verify paths and digests.", "Check requirement traceability."],
    },
    {
      ...common,
      id: id("task"),
      role: "engineering_reviewer",
      objective: "Independently review scope, simplicity, security boundaries, and requirement coverage.",
      allowedPaths: [],
      simplestSufficientApproach: "Review the immutable generated manifest and report evidence-linked findings.",
      changeBudget: { maxFiles: 0, maxAddedLines: 0, maxDeletedLines: 0 },
      acceptanceCriteria: ["Implementation does not self-approve.", "Unrelated or speculative files are rejected."],
      validationPlan: ["Run policy and manifest review."],
    },
    {
      ...common,
      id: id("task"),
      role: "validator",
      objective: "Validate generated artifacts and produce acceptance evidence.",
      allowedPaths: [],
      simplestSufficientApproach: "Run deterministic structural, security, and traceability checks.",
      changeBudget: { maxFiles: 0, maxAddedLines: 0, maxDeletedLines: 0 },
      acceptanceCriteria: ["Every required check passes with current evidence."],
      validationPlan: ["Validate file safety, required artifacts, policy provenance, and graph integrity."],
    },
  ];
}

/**
 * Every generated application has 29 fixed files (schema and bindings, app shell, backend,
 * support files and documents) and one file per approved page; a Tailwind stylesheet adds
 * two configuration files. At most 12 pages can be approved.
 */
const FIXED_FILES = 29, STYLE_CONFIGURATION_FILES = 2, MAX_PAGES = 12;
export const MAX_GENERATED_FILES = FIXED_FILES + STYLE_CONFIGURATION_FILES + MAX_PAGES;
export function implementationFileBudget(specification: MasterSpecification): number {
  return Math.min(MAX_GENERATED_FILES, Math.max(32, FIXED_FILES + STYLE_CONFIGURATION_FILES + specification.architecture.frontend.pages.length));
}

export function enforceImplementationTask(task: AgentTask, files: GeneratedFile[]): void {
  if (task.role !== "implementation") throw new ApiError(500, "WRONG_TASK_ROLE", "Policy enforcement requires an implementation task.");
  if (files.length > task.changeBudget.maxFiles) throw new ApiError(422, "CHANGE_BUDGET_EXCEEDED", "Generated file count exceeds the approved task budget.");
  const allowed = task.allowedPaths;
  for (const file of files) {
    const permitted = allowed.some((path) => path.endsWith("/") ? file.path.startsWith(path) : file.path === path);
    if (!permitted) throw new ApiError(422, "PATH_SCOPE_VIOLATION", `Generated path is outside task scope: ${file.path}`);
    if (file.requirementIds.length === 0) throw new ApiError(422, "MISSING_TRACEABILITY", `Generated file has no requirement traceability: ${file.path}`);
  }
}
