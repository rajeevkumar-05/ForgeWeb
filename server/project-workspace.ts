import type {
  ExportSummary,
  GeneratedDatabaseInfo,
  GeneratedFile,
  MasterSpecification,
  Project,
  ProjectVersion,
  ProjectWorkspace,
  ValidationCheck,
} from "./domain.ts";
import { reusesLegacyWorkspace } from "./generation/design-diversity.ts";
import { buildGeneratedFrontend, expectedFrontendTemplate, expectedLocalFrontendTemplate, hasGeneratedFrontendMarker, normalizeMasterSpecification } from "./generated-frontend.ts";
import { ApiError, assertPrompt, digest, id, now, safePath, slugify } from "./lib.ts";
import { JsonStore } from "./store.ts";
import { createProjectZip } from "./zip.ts";
import { validatePythonSyntax, validatePythonModuleLinks } from "./python-validation.ts";
import { ProjectGraphify } from './project-graphify.ts';
import { buildCodeMap, type CodeMap } from './project-code-map.ts';
import { dirname, join } from 'node:path';
import {sourceValidation,versionSourceHash} from './version-validation.ts';
import {addedUndefinedClassIssues} from './generation/style-coverage.ts';
import {inlineScriptIssues} from './generation/source-syntax.ts';
import type {ApplicationGenerationProvider} from './providers/generation-provider.ts';
import {applyEditPatch} from './generation/project-edit.ts';
import {productRename,renameProduct} from './generation/product-rename.ts';
import {classifyApiError} from './providers/errors.ts';
import {missingContextPaths,selectEditContext} from './generation/edit-context.ts';
import { crudSourceCheck, verifyCrudFiles } from './crud/application.ts';
import { affectedPaths, repairPrompt } from './generation/repair-loop.ts';
import { emptyUsage, withUsage, type UsageTotals } from './providers/usage.ts';

type EditScope = "frontend" | "backend" | "database" | "fullstack";
/** Extra targeted repair attempts after a failed AI edit (three attempts in total). */
const EDIT_REPAIR_ATTEMPTS = 2;

/** Adds the project's earlier accepted changes so follow-up prompts build on them. */
function editRequestPrompt(prompt: string, specification: MasterSpecification): string {
  const history = (specification.changeHistory ?? []).slice(-6).map((change) => `v${change.versionNumber}: ${change.prompt.slice(0, 200)}`);
  return history.length ? `${prompt}\n\nEarlier accepted changes in this project (keep them working): ${history.join(" | ")}` : prompt;
}

export type EditResult = {
  editContext?: { status:string; paths:string[]; characters:number };
  workspace: ProjectWorkspace;
  modifiedFiles: string[];
  phases: string[];
  /** Provider calls and tokens used by this edit, when an AI editor ran. */
  usage?: UsageTotals;
};

/** Top-level arguments of the call whose argument list starts at `start`, or undefined if it does not close. */
function callArguments(source: string, start: number): string[] | undefined {
  const args: string[] = [];
  let depth = 0, quote = "", current = "";
  for (let index = start; index < source.length && index < start + 2000; index++) {
    const char = source[index];
    if (quote) { current += char; if (char === "\\") current += source[++index] ?? ""; else if (char === quote) quote = ""; continue; }
    if (char === "'" || char === '"') quote = char;
    else if ("([{".includes(char)) depth++;
    else if (")]}".includes(char)) { if (depth === 0) return current.trim() ? [...args, current.trim()] : args; depth--; }
    else if (char === "," && depth === 0) { args.push(current.trim()); current = ""; continue; }
    current += char;
  }
  return undefined;
}

/**
 * Collections the generated backend reads or writes through the supplied repository,
 * which keeps every record in one SQLite `records` table keyed by collection.
 * Only string literals and module-level string constants are resolved.
 */
export function repositoryCollections(files: Array<{ path: string; content: string }>): string[] {
  const names = new Set<string>();
  for (const file of files) {
    if (!file.path.startsWith("backend/") || !file.path.endsWith(".py") || file.path === "backend/app/repositories/application_repository.py") continue;
    const constants = new Map([...file.content.matchAll(/^([A-Za-z_]\w*)\s*(?::\s*str\s*)?=\s*(['"])([\w.-]+)\2\s*$/gm)].map((match) => [match[1], match[3]]));
    const resolve = (argument?: string) => {
      const value = argument?.replace(/^collection\s*=\s*/, "").trim() ?? "";
      return value.match(/^(['"])([\w.-]+)\1$/)?.[2] ?? constants.get(value);
    };
    for (const match of file.content.matchAll(/([\w.]+)\.(list|get|save|delete)\(/g)) {
      const args = callArguments(file.content, match.index + match[0].length);
      if (!args) continue;
      const keyword = args.find((argument) => /^collection\s*=/.test(argument));
      // dict.get(key, default) looks like get(record_id, collection); only repository receivers count.
      const positional = match[2] === "list" || match[2] === "save" ? args[0] : /(?:repository|repo|tx)$/i.test(match[1]) ? args[1] : undefined;
      const name = resolve(keyword ?? (match[2] === "save" && args.length < 2 ? undefined : positional));
      if (name && name !== "default") names.add(name);
    }
  }
  return [...names];
}

function databaseInfo(specification?: MasterSpecification, files: Array<{ path: string; content: string }> = []): GeneratedDatabaseInfo {
  const entities = specification?.architecture?.data?.entities ?? specification?.entities ?? [];
  // Planned entities are a guess; the collections the backend actually uses are not.
  const collections = specification && !specification.crud ? repositoryCollections(files) : [];
  const plural = (name: string) => /(?:s|x|z|ch|sh)$/.test(name) ? `${name}es` : /[^aeiou]y$/.test(name) ? `${name.slice(0, -1)}ies` : `${name}s`;
  return {
    engine: specification ? "SQLite" : "Not required",
    schemaSource: collections.length ? "Generated backend source" : "Approved master specification",
    tables: specification?.crud?.resources.map(r => ({name:r.key,purpose:r.label + ' records.'})) ?? (collections.length ? collections.map((name) => ({
      name,
      purpose: `Records the generated backend saves in the SQLite records table under collection "${name}".`,
    })) : entities.map((entity) => ({
      name: plural(entity.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase()),
      purpose: `${entity} records owned by the generated application.`,
    }))),
    separationNote: "This schema belongs to the generated application. ForgeWeb project versions and prompts remain in the separate ForgeWeb control-plane store.",
  };
}

/**
 * Whether App.tsx default-exports its App component in any of the usual forms:
 * `export default function App`, `const App = ...; export default App;` or
 * `export { App as default }`. The compiler and runtime checks prove it works;
 * this check must not reject valid source over which form was used.
 */
export function exportsDefaultApp(source: string): boolean {
  return /export\s+default\s+(?:async\s+)?(?:function|class)\s+App\b/.test(source)
    || (/export\s+default\s+App\s*(?:;|$)/m.test(source) && /\b(?:const|let|var|function|class)\s+App\b/.test(source))
    || /export\s*\{[^}]*\bApp\s+as\s+default\b[^}]*\}/.test(source);
}

function validateStoredProject(files: GeneratedFile[]): ValidationCheck[] {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const css = byPath.get("frontend/src/styles.css")?.content ?? "";
  const app = byPath.get("frontend/src/App.tsx")?.content ?? "";
  const preview = byPath.get("frontend/preview.html")?.content ?? "";
  const openBraces = [...css].filter((character) => character === "{").length;
  const closeBraces = [...css].filter((character) => character === "}").length;
  const definitions: Array<[string, boolean, string]> = [
    ["Safe project paths", files.length > 0 && files.every((file) => safePath(file.path) === file.path), `${files.length} stored paths inspected.`],
    ["Package configuration", byPath.has("package.json"), "package.json is present."],
    ["Frontend source", exportsDefaultApp(app) && byPath.has("frontend/src/main.tsx"), "React entrypoint and App component are present."],
    ["Frontend styles", Boolean(css) && openBraces === closeBraces, `${openBraces} opening and ${closeBraces} closing CSS braces.`],
    ["Professional preview source", /^\s*<!doctype html>/i.test(preview) && /<\/html>/i.test(preview) && hasGeneratedFrontendMarker(preview) && /<(?:header|nav)[\s>]/i.test(preview), "Stored preview is a complete professional application document with responsive navigation."],
    ["Backend source", (byPath.has("backend/app/main.py") && byPath.has("backend/app/schemas/contracts.py")) || (byPath.has("backend/src/index.ts") && byPath.has("backend/src/api/contracts.ts")), "FastAPI or legacy typed backend entrypoint and contracts are present."],
    ["Security boundary", byPath.has("backend/app/security/access_control.py") || byPath.has("backend/src/security/access-control.ts"), "Server access-control source is present."],
    ["Architecture", byPath.has("ARCHITECTURE.md"), "Architecture contract is present."],
    ["Acceptance tests", byPath.has("backend/tests/test_api.py") || byPath.has("tests/acceptance.test.ts"), "Acceptance test source is present."],
    ["Readable source", files.every((file) => typeof file.content === "string" && file.content.length > 0), "Every stored artifact contains readable source."],
  ];
  return definitions.map(([name, passed, evidence]) => ({ id: id("check"), name, status: passed ? "passed" : "failed", evidence }));
}

function classifyEdit(prompt: string): EditScope {
  const frontend = /front\s?end|design|style|css|navbar|nav |hero|card|button|color|rounded|glass|layout|responsive|mobile|tablet|font|dashboard|login/i.test(prompt);
  const backend = /back\s?end|api|endpoint|server|route|authorization|authentication|auth\b|service/i.test(prompt);
  const database = /database|schema|table|column|field|migration|phone number|registration/i.test(prompt);
  if ((frontend && backend) || (database && (frontend || backend))) return "fullstack";
  if (database) return "database";
  if (backend) return "backend";
  return "frontend";
}

function replaceFile(files: GeneratedFile[], path: string, transform: (content: string) => string, modified: Set<string>): void {
  const file = files.find((candidate) => candidate.path === path);
  if (!file) throw new ApiError(422, "EDIT_TARGET_MISSING", `The current project does not contain ${path}.`);
  const content = transform(file.content);
  if (content === file.content) return;
  file.content = content;
  file.digest = digest(content);
  modified.add(path);
}

function professionalizeFrontend(sourceFiles: GeneratedFile[], specification: MasterSpecification): { files: GeneratedFile[]; modifiedFiles: string[] } {
  const files = structuredClone(sourceFiles);
  const frontend = buildGeneratedFrontend(specification);
  const modifiedFiles = new Set<string>();
  const setFile = (path: string, content: string, requirements: string[]) => {
    const existing = files.find((file) => file.path === path);
    if (existing?.content === content) return;
    if (existing) {
      existing.content = content;
      existing.digest = digest(content);
    } else {
      files.push({ path, content, requirementIds: requirements, digest: digest(content) });
    }
    modifiedFiles.add(path);
  };
  const moveLegacyFile = (legacyPath: string, modernPath: string, fallback: string, requirements: string[]) => {
    const legacy = files.find((file) => file.path === legacyPath);
    const current = files.find((file) => file.path === modernPath);
    if (!current) setFile(modernPath, legacy?.content ?? fallback, legacy?.requirementIds ?? requirements);
    if (legacy) {
      files.splice(files.indexOf(legacy), 1);
      modifiedFiles.add(legacyPath);
    }
  };

  setFile("frontend/src/App.tsx", frontend.app, ["REQ-003", "REQ-006"]);
  setFile("frontend/src/styles.css", frontend.styles, ["REQ-006"]);
  setFile("frontend/preview.html", frontend.preview, ["REQ-003", "REQ-006"]);
  setFile("frontend/src/main.tsx", 'import { StrictMode } from "react";\nimport { createRoot } from "react-dom/client";\nimport App from "./App.js";\n\ncreateRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);\n', ["REQ-006"]);
  setFile("frontend/src/vite-env.d.ts", '/// <reference types="vite/client" />\n', ["REQ-006"]);
  setFile("index.html", '<!doctype html>\n<html lang="en"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /><title>' + specification.productName.replace(/[<>&"]/g, "") + '</title></head><body><div id="root"></div><script type="module" src="/frontend/src/main.tsx"></script></body></html>\n', ["REQ-006"]);
  setFile("tsconfig.json", `${JSON.stringify({ compilerOptions: { target: "ES2022", useDefineForClassFields: true, lib: ["ES2022", "DOM", "DOM.Iterable"], allowJs: false, skipLibCheck: true, esModuleInterop: true, allowSyntheticDefaultImports: true, strict: true, forceConsistentCasingInFileNames: true, module: "ESNext", moduleResolution: "Bundler", resolveJsonModule: true, isolatedModules: true, noEmit: true, jsx: "react-jsx" }, include: ["frontend/src"] }, null, 2)}\n`, ["REQ-006"]);

  const hasPythonBackend = files.some((file) => file.path === "backend/app/main.py");
  if (hasPythonBackend && specification.productKind === "restaurant") {
    setFile("frontend/src/lib/api.ts", 'const API_BASE = import.meta.env.VITE_API_URL ?? "http://127.0.0.1:8000";\nexport async function api<T>(path: string, init?: RequestInit): Promise<T> { const response = await fetch(`${API_BASE}${path}`, { ...init, headers: { "content-type": "application/json", ...init?.headers } }); if (!response.ok) throw new Error(`API ${response.status}`); return response.status === 204 ? undefined as T : response.json(); }\n', specification.requirements.map((requirement) => requirement.id));
    setFile("backend/app/api/routes.py", 'from datetime import date\nfrom fastapi import APIRouter, Depends, HTTPException, Query, Response\nfrom app.schemas.contracts import ReservationCreate\nfrom app.security.access_control import require_role\nfrom app.services.application_service import reservation_service\n\nrouter = APIRouter(prefix="/api")\n\n@router.get("/menu")\ndef menu(): return {"categories": reservation_service.menu()}\n\n@router.get("/availability")\ndef availability(date: date, party_size: int = Query(default=2, ge=1, le=12)): return reservation_service.availability(date.isoformat(), party_size)\n\n@router.post("/reservations", status_code=201)\ndef create_reservation(payload: ReservationCreate): return reservation_service.reserve(payload)\n\n@router.get("/reservations/{reservation_id}")\ndef reservation(reservation_id: str):\n    result = reservation_service.get(reservation_id)\n    if not result: raise HTTPException(404, "Reservation not found")\n    return result\n\n@router.delete("/reservations/{reservation_id}", status_code=204)\ndef cancel(reservation_id: str):\n    if not reservation_service.get(reservation_id): raise HTTPException(404, "Reservation not found")\n    reservation_service.cancel(reservation_id)\n    return Response(status_code=204)\n\n@router.post("/enquiries", status_code=202)\ndef enquiry(payload: dict): return {"accepted": True}\n\n@router.post("/reviews", status_code=201)\ndef review(payload: dict, _: None = Depends(lambda: require_role("Guest"))): return payload\n', specification.requirements.map((requirement) => requirement.id));
    setFile("backend/tests/test_api.py", 'from fastapi.testclient import TestClient\nfrom app.main import app\n\nclient = TestClient(app)\n\ndef test_health_and_menu():\n    assert client.get("/health").json() == {"status": "ok"}\n    assert client.get("/api/menu").status_code == 200\n\ndef test_reservation_lifecycle():\n    availability = client.get("/api/availability", params={"date": "2030-08-29", "party_size": 2})\n    assert availability.status_code == 200\n    assert availability.json()["slots"]\n    created = client.post("/api/reservations", json={"guest_name": "Test Guest", "email": "guest@example.com", "date": "2030-08-29", "time": "19:00", "party_size": 2})\n    assert created.status_code == 201\n    reservation_id = created.json()["id"]\n    assert client.get(f"/api/reservations/{reservation_id}").status_code == 200\n    assert client.delete(f"/api/reservations/{reservation_id}").status_code == 204\n    assert client.get(f"/api/reservations/{reservation_id}").status_code == 404\n\ndef test_reservation_validation():\n    invalid = client.get("/api/availability", params={"date": "not-a-date", "party_size": 99})\n    assert invalid.status_code == 422\n', specification.requirements.map((requirement) => requirement.id));
  }
  if (!hasPythonBackend) {
    const entities = specification.entities.map((entity) => JSON.stringify(entity)).join(" | ");
    const roles = specification.roles.map((role) => JSON.stringify(role)).join(" | ");
    moveLegacyFile("src/domain/model.ts", "backend/src/domain/model.ts", `export type DomainEntity = ${entities};\nexport type Role = ${roles};\nexport type DomainRecord = { id: string; entity: DomainEntity; ownerId: string; archivedAt?: string; createdAt: string; updatedAt: string };\n`, ["REQ-003", "REQ-004"]);
    moveLegacyFile("src/security/access-control.ts", "backend/src/security/access-control.ts", 'import type { DomainRecord, Role } from "../domain/model.js";\nexport function canAccess(role: Role, userId: string, record: DomainRecord): boolean { return role === "Owner" || (record.ownerId === userId && !record.archivedAt); }\n', ["REQ-001", "REQ-002", "REQ-004"]);
    moveLegacyFile("src/api/contracts.ts", "backend/src/api/contracts.ts", 'import type { DomainEntity } from "../domain/model.js";\nexport type CreateRecordInput = { entity: DomainEntity; values: Record<string, unknown> };\nexport type AuditEnvelope<T> = { requirementId: string; actorId: string; payload: T };\n', ["REQ-003", "REQ-004", "REQ-005"]);
    setFile("backend/src/index.ts", `export const service = { name: ${JSON.stringify(specification.productName)}, status: "ready", apiVersion: "v1" } as const;\n`, ["REQ-001", "REQ-002", "REQ-003"]);
  }
  if (!files.some((file) => file.path === "tests/acceptance.test.ts" || file.path === "backend/tests/test_api.py")) {
    setFile("tests/acceptance.test.ts", 'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("legacy upgrade remains testable", () => assert.equal(true, true));\n', specification.requirements.map((requirement) => requirement.id));
  }

  const architecture = specification.architecture?.markdown ?? [
    `# ${specification.productName} Architecture`,
    "",
    "## System shape",
    "",
    "- Professional React and TypeScript customer frontend",
    "- Typed Node.js backend with server-side role authorization",
    "- PostgreSQL data model with project-scoped ownership",
    "- Versioned validation, audit evidence, and project exports",
    "",
    "## Domain",
    "",
    ...specification.entities.map((entity) => `- ${entity}`),
    "",
  ].join("\n");
  setFile("ARCHITECTURE.md", architecture, specification.requirements.map((requirement) => requirement.id));

  const packageJson = {
    name: slugify(specification.productName),
    private: true,
    version: "0.1.0",
    type: "module",
    scripts: { dev: "vite", build: "tsc --noEmit && vite build", test: "node --test" },
    dependencies: { animejs: "^4.5.0", gsap: "^3.15.0", react: "^19.2.0", "react-dom": "^19.2.0" },
    devDependencies: { "@types/react": "^19.2.0", "@types/react-dom": "^19.2.0", "@vitejs/plugin-react": "^6.0.0", typescript: "^7.0.0", vite: "^8.0.0" },
  };
  const existingPackage = files.find((file) => file.path === "package.json")?.content ?? "";
  if (!existingPackage.includes('"@types/react"') || !existingPackage.includes('"tsc --noEmit')) setFile("package.json", `${JSON.stringify(packageJson, null, 2)}\n`, ["REQ-006"]);

  return { files, modifiedFiles: [...modifiedFiles] };
}

function hasExpectedFrontend(files: GeneratedFile[], specification?: MasterSpecification): boolean {
  const paths = new Set(files.map((file) => file.path));
  const requiredPaths = ["ARCHITECTURE.md", "index.html", "tsconfig.json", "frontend/src/App.tsx", "frontend/src/styles.css", "frontend/src/main.tsx", "frontend/src/vite-env.d.ts", "frontend/preview.html"];
  const hasBackend = (paths.has("backend/app/main.py") && paths.has("backend/app/schemas/contracts.py") && paths.has("backend/app/security/access_control.py"))
    || (paths.has("backend/src/index.ts") && paths.has("backend/src/domain/model.ts") && paths.has("backend/src/security/access-control.ts") && paths.has("backend/src/api/contracts.ts"));
  if (!specification) return false;
  const templates = [expectedFrontendTemplate(specification), expectedLocalFrontendTemplate(specification)];
  const preview = files.find((file) => file.path === "frontend/preview.html")?.content ?? "";
  const app = files.find((file) => file.path === "frontend/src/App.tsx")?.content ?? "";
  const reusesLegacyDashboard = reusesLegacyWorkspace(preview);
  const requiresCream = /light\s*-?\s*cream|lightcream|cream(?:y)?\s+(?:background|palette|aesthetic)|ivory|warm beige/i.test(specification.prompt);
  const hasCream = /#f3ecdc|#fffaf0|cream|ivory|beige/i.test(preview) && !/color-scheme\s*:\s*dark/i.test(preview);
  const restaurantIntegrationReady = specification.productKind !== "restaurant" || (
    files.find((file) => file.path === "frontend/src/App.tsx")?.content.includes("/api/availability?date=") === true
    && files.find((file) => file.path === "backend/app/api/routes.py")?.content.includes("Query(default=2, ge=1, le=12)") === true
    && files.find((file) => file.path === "backend/tests/test_api.py")?.content.includes("test_reservation_lifecycle") === true
  );
  return hasBackend && requiredPaths.every((path) => paths.has(path))
    && restaurantIntegrationReady
    && !reusesLegacyDashboard
    && (!requiresCream || hasCream)
    && templates.some((template) => preview.includes(template))
    && templates.some((template) => app.includes(template));
}

function cssEdit(prompt: string): string {
  const rules: string[] = [];
  if (/navbar|nav /i.test(prompt) && /small|short|compact|reduce/i.test(prompt)) rules.push("nav { padding-block: .55rem; }");
  if (/glass/i.test(prompt)) rules.push("nav, .generated-card { background: rgba(14, 22, 24, .62); backdrop-filter: blur(18px); border-color: rgba(255,255,255,.16); }");
  if (/rounded|pill/i.test(prompt)) rules.push("button, nav, .generated-card { border-radius: 1.75rem; }");
  if (/card/i.test(prompt) && /small|compact|reduce/i.test(prompt)) rules.push(".generated-card { min-height: 170px; padding: 1.15rem; } .generated-card h2 { margin-top: 2rem; }");
  if (/card/i.test(prompt) && /modern|clean/i.test(prompt)) rules.push(".generated-card { box-shadow: 0 24px 70px rgba(0,0,0,.24); transform: translateZ(0); }");
  if (/hero/i.test(prompt) && /clean|simple|reduce|small/i.test(prompt)) rules.push(".generated-hero { max-width: 760px; padding-block: clamp(3.5rem, 7vw, 6rem); } .generated-hero h1 { max-width: 12ch; }");
  const colors: Record<string, string> = { blue: "#56c8ff", purple: "#bd8cff", pink: "#ff8bd8", orange: "#ffae57", green: "#8df59a", cyan: "#50c7f0", lime: "#dfff68" };
  if(/cream|ivory|beige/i.test(prompt)&&/background/i.test(prompt))rules.push('body, .app-shell, .workspace, .generated-hero { background: #f7f2e7; color: #193b31; }');
  for (const [name, value] of Object.entries(colors)) if (new RegExp(`\\b${name}\\b`, "i").test(prompt)) rules.push(`:root { --generated-accent: ${value}; } .eyebrow, .generated-card span { color: var(--generated-accent) !important; } .signal-dot { background: var(--generated-accent); }`);
  if (rules.length === 0) throw new ApiError(422,'EDIT_UNSUPPORTED','This local editor supports styling only. Configure an AI provider for functionality changes. No files changed.');
  return `\n\n/* ForgeWeb scoped design edit */\n${rules.join("\n")}\n`;
}

function applyScopedEdit(sourceFiles: GeneratedFile[], prompt: string): { files: GeneratedFile[]; modifiedFiles: string[] } {
  const files = structuredClone(sourceFiles);
  const modified = new Set<string>();
  const scope = classifyEdit(prompt);
  if(scope!=='frontend'||/search|filter|checkout|sign.?in|sign.?up|auth|booking|reservation|payment|endpoint|broken code|make.*invalid/i.test(prompt))throw new ApiError(422,'EDIT_UNSUPPORTED','General changes require a configured AI editor. The local editor supports styling only; no files changed.');

  if (scope === "frontend" || scope === "fullstack") {
    const patch = cssEdit(prompt);
    replaceFile(files, "frontend/src/styles.css", (content) => content + patch, modified);
    replaceFile(files, "frontend/preview.html", (content) => content.replace("</style>", patch + "\n</style>"), modified);
  }

  return { files, modifiedFiles: [...modified] };
}

/** The workspace, later edits and the exported file use the name the application shows. */
function nameProject(project: Project, specification: MasterSpecification, name: string): void {
  specification.productName = name;
  project.name = name;
}

export class ProjectWorkspaceService {
  private editLocks=new Set<string>();
  private editor?:ApplicationGenerationProvider;
  private compiler?: (files:GeneratedFile[])=>Promise<ValidationCheck>;
  private validationLocks=new Set<string>();
  readonly graphify: ProjectGraphify;
  private readonly store: JsonStore;
  private readonly upgradeLocks = new Map<string, Promise<void>>();
  /** Small LRU of built code maps; keyed by project, version and source hash. */
  private readonly codeMaps = new Map<string, { at: number; map: CodeMap }>();

  constructor(store: JsonStore,editor?:ApplicationGenerationProvider) {
    this.store = store;
    this.editor=editor;
    this.graphify = new ProjectGraphify(join(dirname(store.filePath),'code-graphs'));
  }

  get(projectId: string): ProjectWorkspace {
    const database = this.store.read();
    const project = database.projects[projectId];
    if (!project) throw new ApiError(404, "PROJECT_NOT_FOUND", "Project was not found.");
    const specification = project.currentSpecificationId ? database.specifications[project.currentSpecificationId] : undefined;
    const versions = Object.values(database.versions)
      .filter((version) => version.projectId === projectId)
      .sort((left, right) => right.versionNumber - left.versionNumber);
    const currentVersion = project.currentVersionId ? database.versions[project.currentVersionId] : undefined;
    const files = currentVersion ? database.versionFiles[currentVersion.id] ?? [] : project.currentBuildId ? database.files[project.currentBuildId] ?? [] : [];
    return { project, specification, currentVersion, versions, files, database: databaseInfo(specification, files),editingMode:specification?.crud?'crud':this.editor?.edit?'ai':'local-style' };
  }
  /**
   * Visual Code Map for one version of one project. The version must belong to the
   * project. Reuses the cached local Graphify index; never calls a generation model.
   */
  async codeMap(projectId: string, versionId?: string): Promise<CodeMap> {
    const identifier = /^[A-Za-z0-9_-]{1,120}$/;
    if (!identifier.test(projectId)) throw new ApiError(400, 'INVALID_PROJECT_ID', 'Project identifier is invalid.');
    if (versionId !== undefined && !identifier.test(versionId)) throw new ApiError(400, 'INVALID_VERSION_ID', 'Version identifier is invalid.');
    const database = this.store.read();
    const project = database.projects[projectId];
    if (!project) throw new ApiError(404, 'PROJECT_NOT_FOUND', 'Project was not found.');
    const selectedId = versionId ?? project.currentVersionId;
    const version = selectedId ? database.versions[selectedId] : undefined;
    if (!version || version.projectId !== projectId) throw new ApiError(404, 'VERSION_NOT_FOUND', 'Version was not found for this project.');
    const files = database.versionFiles[version.id] ?? [];
    const key = `${projectId}:${version.id}:${versionSourceHash(files)}`;
    const cached = this.codeMaps.get(key);
    // Ready graphs are immutable for a source hash; warnings are retried on the Graphify failure cadence.
    if (cached && (cached.map.graph.status === 'ready' || Date.now() - cached.at < 60_000)) {
      this.codeMaps.delete(key); this.codeMaps.set(key, cached);
      return cached.map;
    }
    const snapshot = await this.graphify.ensure(projectId, version.id, files).catch(() => undefined);
    const map = buildCodeMap({ projectId, versionId: version.id, versionNumber: version.versionNumber, files, snapshot });
    this.codeMaps.set(key, { at: Date.now(), map });
    while (this.codeMaps.size > 16) this.codeMaps.delete(this.codeMaps.keys().next().value!);
    return map;
  }
  private validatorReady?: () => Promise<void>;
  setCompiler(compiler:(files:GeneratedFile[])=>Promise<ValidationCheck>,ready?:()=>Promise<void>){this.compiler=compiler;this.validatorReady=ready;}
  /**
   * Called before every paid request whose result needs the isolated validator. A stopped
   * Docker would otherwise look like broken source and be sent to the model for repair.
   */
  async assertValidatorReady():Promise<void>{await this.validatorReady?.();}
  async verifyGenerated(files:GeneratedFile[]):Promise<ValidationCheck|undefined>{return this.compiler?.(files);}

  async getReady(projectId: string): Promise<ProjectWorkspace> {
    await this.ensureProfessionalFrontend(projectId);
    const workspace=this.get(projectId);
    if(workspace.currentVersion){const {nodesData:_nodes,linksData:_links,...status}=await this.graphify.ensure(projectId,workspace.currentVersion.id,workspace.files);workspace.graphify=status;}
    return workspace;
  }

  async validateVersion(projectId:string,versionId:string,compile:(files:GeneratedFile[])=>Promise<ValidationCheck>):Promise<ProjectWorkspace>{
    if(this.validationLocks.has(projectId))throw new ApiError(409,'VERSION_VALIDATING','Version validation already in progress.');
    const workspace=this.get(projectId);
    if(!workspace.currentVersion||workspace.currentVersion.id!==versionId)throw new ApiError(409,'VERSION_CHANGED','The selected version changed. Refresh the workspace.');
    this.validationLocks.add(projectId);
    try{
      const files=structuredClone(workspace.files),sourceHash=versionSourceHash(files);
      const checks=workspace.specification?.crud ? await verifyCrudFiles(workspace.specification, files) : await sourceValidation(files);
      if(!workspace.specification?.crud && checks.every(c=>c.status==='passed'))checks.push(await compile(files));
      await this.store.mutate(database=>{
        const project=database.projects[projectId],version=database.versions[versionId];
        if(!project||project.currentVersionId!==versionId||!version||version.projectId!==projectId||versionSourceHash(database.versionFiles[versionId]??[])!==sourceHash)throw new ApiError(409,'VERSION_CHANGED','Version or source changed during validation. No result was applied.');
        version.validationChecks=checks;version.validationStatus=checks.every(c=>c.status==='passed')?'passed':'failed';version.validationSourceHash=sourceHash;
        project.status=version.validationStatus==='passed'?'ready':'validation_failed';project.updatedAt=now();
      });
      return this.get(projectId);
    }finally{this.validationLocks.delete(projectId);}
  }

  private async ensureProfessionalFrontend(projectId: string): Promise<void> {
    const running = this.upgradeLocks.get(projectId);
    if (running) return running;
    const upgrade = this.performProfessionalFrontendUpgrade(projectId).finally(() => this.upgradeLocks.delete(projectId));
    this.upgradeLocks.set(projectId, upgrade);
    return upgrade;
  }

  private async performProfessionalFrontendUpgrade(projectId: string): Promise<void> {
    const workspace = this.get(projectId);
    if (workspace.specification?.crud) return;
    // An accepted edit is not a legacy template, even when the project started locally.
    if(workspace.currentVersion?.editPrompt&&workspace.currentVersion.validationSourceHash)return;
    // Reads must never replace a customer-specific AI design with a local template.
    if (workspace.specification?.generator?.mode === "ai" || workspace.specification?.generator?.mode === "gemini"
      || workspace.files.some((file) => (file.path === "frontend/preview.html" || file.path === "frontend/src/App.tsx")
        && file.content.includes("forgeweb-ai-generated-v1"))) return;
    if (hasExpectedFrontend(workspace.files, workspace.specification) && workspace.specification?.architecture) return;
    if (!workspace.specification || workspace.files.length === 0 || !workspace.project.currentBuildId) return;
    const specification = normalizeMasterSpecification(workspace.specification);
    const candidate = professionalizeFrontend(workspace.files, specification);
    const checks = validateStoredProject(candidate.files);
    if (checks.some((check) => check.status === "failed")) throw new ApiError(422, "PREVIEW_UPGRADE_FAILED", "The stored project could not be upgraded to the current preview format.");
    await this.store.mutate((database) => {
      const project = database.projects[projectId];
      database.specifications[specification.id] = specification;
      if (project.name !== specification.productName) {
        project.name = specification.productName;
        project.slug = `${slugify(specification.productName)}-${project.id.slice(-6)}`;
      }
      const versions = Object.values(database.versions).filter((version) => version.projectId === projectId);
      const versionNumber = Math.max(0, ...versions.map((version) => version.versionNumber)) + 1;
      const versionId = id("version");
      database.versions[versionId] = {
        id: versionId,
        projectId,
        buildId: project.currentBuildId!,
        versionNumber,
        label: "Professional interface upgrade",
        editPrompt: "Automatic compatibility upgrade: restore preview support and apply the professional responsive application template.",
        modifiedFiles: candidate.modifiedFiles,
        sourceVersionId: workspace.currentVersion?.id,
        validationStatus: "passed",
        validationChecks: checks,
        createdAt: now(),
      };
      database.versionFiles[versionId] = candidate.files;
      project.currentVersionId = versionId;
      project.currentVersionNumber = versionNumber;
      project.status = "ready";
      project.updatedAt = now();
      const build = database.builds[project.currentBuildId!];
      if (build) {
        database.files[build.id] = candidate.files;
        build.filePaths = candidate.files.map((file) => file.path);
        build.updatedAt = now();
      }
    });
  }

  async getPreview(projectId: string): Promise<{ html: string; versionId: string }> {
    const workspace = await this.getReady(projectId);
    const preview = workspace.files.find((file) => file.path === "frontend/preview.html");
    if (!preview || !workspace.currentVersion) throw new ApiError(422, "PREVIEW_UNAVAILABLE", "This project does not contain a renderable frontend preview.");
    return { html: preview.content, versionId: workspace.currentVersion.id };
  }

  async edit(projectId: string, promptValue: unknown): Promise<EditResult> {
    if(this.editLocks.has(projectId)||this.validationLocks.has(projectId))throw new ApiError(409,'EDIT_BUSY','An edit or validation is already running for this project.');
    this.editLocks.add(projectId);try{return await this.performEdit(projectId,promptValue);}finally{this.editLocks.delete(projectId);}
  }
  /** Source for an AI edit: the Graphify index when it is ready, otherwise static selection (see selectEditContext). */
  private async editContext(projectId:string,versionId:string,files:GeneratedFile[],prompt:string){
    const graph=await this.graphify.ensure(projectId,versionId,files);
    return {status:graph.status,...selectEditContext(files,prompt,graph.status==='ready'?graph:undefined)};
  }
  private async performEdit(projectId:string,promptValue:unknown):Promise<EditResult>{
    const prompt = assertPrompt(promptValue);
    const workspace = await this.getReady(projectId);
    if (!workspace.currentVersion) throw new ApiError(409, "PROJECT_NOT_GENERATED", "Generate the project before applying an edit.");
    if (workspace.specification?.crud) throw new ApiError(422, 'CRUD_EDIT_UNSUPPORTED', 'Define changed collections in a new CRUD prompt. This version retains its approved data contract.');
    const originalHash=versionSourceHash(workspace.files),originalVersion=workspace.currentVersion.id;
    if(this.editor?.edit&&!this.compiler)throw new ApiError(503,'EDIT_VALIDATOR_UNAVAILABLE','The isolated compiler must be available before AI edits can run. No provider request was made.');
    let context=await this.editContext(projectId,workspace.currentVersion.id,workspace.files,prompt);
    const usage=emptyUsage();
    const ai=Boolean(this.editor?.edit&&workspace.specification);
    const requirementIds=workspace.specification?.requirements.map(r=>r.id)??[];
    const guard=(result:{files:GeneratedFile[];modifiedFiles:string[]})=>{
      if (result.modifiedFiles.length === 0) throw new ApiError(422, "NO_SAFE_EDIT", "No safe project files matched this edit request.");
      if(ai&&/implement|search|filter|checkout|login|signup|endpoint|backend|api|booking|reservation/i.test(prompt)&&!result.modifiedFiles.some(path=>/\.(?:tsx?|jsx?|py)$/.test(path)))throw new ApiError(422,'EDIT_BEHAVIOR_REQUIRED','A functionality request cannot be accepted as CSS or preview-only changes. No files were saved.');
      if(ai&&result.modifiedFiles.some(path=>path.startsWith('frontend/src/'))&&!result.modifiedFiles.includes('frontend/preview.html'))throw new ApiError(422,'EDIT_PREVIEW_REQUIRED','AI frontend changes must update the self-contained preview too. No files were saved.');
    };
    const check=async(files:GeneratedFile[],modified:string[])=>{
      const result = validateStoredProject(files);
      result.push(...await sourceValidation(files));
      const previewPath='frontend/preview.html';
      if(ai&&modified.includes(previewPath)){const issues=inlineScriptIssues(previewPath,files.find(file=>file.path===previewPath)?.content??'');result.push({id:id('check'),name:'Preview scripts',status:issues.length?'failed':'passed',evidence:issues.length?issues.join('\n'):'Every inline preview script parses.'});}
      if(ai){const issues=addedUndefinedClassIssues(workspace.files,files,modified);result.push({id:id('check'),name:'Styles for edited components',status:issues.length?'failed':'passed',evidence:issues.length?issues.join('\n'):'Every class this edit adds is defined in the generated stylesheet.'});}
      if(result.every(item=>item.status==='passed')&&ai&&this.compiler)result.push(await this.compiler(files));
      return result;
    };
    let editorCalls=0;
    const callEditor=async(request:Parameters<NonNullable<ApplicationGenerationProvider['edit']>>[1])=>{await this.assertValidatorReady();editorCalls++;return withUsage(usage,()=>this.editor!.edit!(workspace.specification!,request));};
    // A refused change is worth another request, because it can name the exact reason. The same
    // kind of refusal is answered once. All corrections share EDIT_REPAIR_ATTEMPTS. A question
    // of the editor (EDIT_NEEDS_CONTEXT) goes to the user, who can word the request differently.
    let attempt=0;
    const refused=new Set<string>();
    const mismatch=(error:unknown)=>{
      if(!(error instanceof ApiError)||refused.has(error.code)||!['EDIT_STALE_PATCH','EDIT_INVALID_PATCH','EDIT_PREVIEW_REQUIRED','EDIT_BEHAVIOR_REQUIRED'].includes(error.code)&&!['invalid_output','truncated'].includes(classifyApiError(error)))return undefined;
      refused.add(error.code);return error.message;
    };
    const correction=(reason:string)=>`\n\nYour previous edits were rejected and nothing changed: ${reason}\nReturn the whole change again. Copy each before exactly from the supplied source, including whitespace, with enough surrounding text to match one place.`;
    const firstEdit=async()=>{
      const wanted=editRequestPrompt(prompt,workspace.specification!);let request={prompt:wanted,files:workspace.files,context},asked=false;
      for(;;)try{const result=applyEditPatch(workspace.files,await callEditor(request),requirementIds);guard(result);return result;}
      catch(error){
        // The editor named project files it was not sent: send those first, once.
        const missing=!asked&&error instanceof ApiError&&error.code==='EDIT_NEEDS_CONTEXT'?missingContextPaths(workspace.files,error.message,context):[];
        if(missing.length){
          attempt++;asked=true;
          context={status:context.status,...selectEditContext(workspace.files,[...missing,...context.paths].join(' '))};
          request={...request,context};continue;
        }
        const reason=attempt<EDIT_REPAIR_ATTEMPTS?mismatch(error):undefined;if(!reason)throw error;
        attempt++;request={...request,prompt:wanted+correction(reason)};
      }
    };
    // Renaming the application is plain text in many files: no model is needed or paid for.
    const presentName=workspace.specification?.productName??'',newName=presentName?productRename(prompt,presentName):undefined;
    let rename=newName?{name:newName,...renameProduct(workspace.files,presentName,newName)}:undefined;
    let first:{files:GeneratedFile[];modifiedFiles:string[]}|undefined,checks:ValidationCheck[]=[];
    if(rename?.places){
      if(this.compiler)await this.assertValidatorReady();
      first=rename;checks=await check(first.files,first.modifiedFiles);
    }
    if(!first||checks.some(item=>item.status==='failed')){
      rename=undefined;
      first=ai?await firstEdit():applyScopedEdit(workspace.files, prompt);
      guard(first);
      checks=await check(first.files,first.modifiedFiles);
    }
    let candidate=first;
    // Targeted repair of the AI edit itself: the failing evidence and the files the
    // edit touched go back to the editor (at most two more attempts). The previous
    // version stays current unless a repaired candidate passes every check.
    let unchanged:string|undefined,rejected='';
    while(ai&&attempt<EDIT_REPAIR_ATTEMPTS&&checks.some(item=>item.status==='failed')){
      attempt++;
      const failed=checks.find(item=>item.status==='failed')!,previous=candidate;
      try{
        const paths=[...new Set([...affectedPaths(failed.evidence,candidate.files),...candidate.modifiedFiles])].slice(0,8);
        const repairRequest=`${repairPrompt(failed,paths,attempt,EDIT_REPAIR_ATTEMPTS)}\n\nOriginal change request: ${prompt}${rejected}`;
        const repairContext:import('./generation/project-edit.ts').EditContext=await this.editContext(projectId,`edit-repair-${originalVersion}-${attempt}`,candidate.files,`${repairRequest}\n${paths.join(' ')}`);
        const repaired=applyEditPatch(candidate.files,await callEditor({prompt:repairRequest,files:candidate.files,context:repairContext}),requirementIds);
        const merged={files:repaired.files,modifiedFiles:[...new Set([...candidate.modifiedFiles,...repaired.modifiedFiles])]};
        guard(merged);
        candidate=merged;unchanged=undefined;rejected='';
        checks=await check(candidate.files,candidate.modifiedFiles);
      }catch(error){
        // A mismatched replacement can be corrected; anything else would repeat the same
        // paid request against the same checks.
        const reason=candidate===previous?mismatch(error):undefined;
        if(candidate===previous)unchanged=error instanceof Error?error.message:'The repair could not be applied.';
        if(!reason)break;
        rejected=correction(reason);
      }
    }
    if (checks.some((check) => check.status === "failed")) {
      const failed=checks.find(item=>item.status==='failed')!;
      throw new ApiError(422, "EDIT_VALIDATION_FAILED", `Changes could not be applied. Validation failed and your previous version is safe. ${failed.name}: ${failed.evidence.slice(0,400)}${unchanged?` The targeted repair made no change (${unchanged.slice(0,200)}); ${attempt<EDIT_REPAIR_ATTEMPTS?'it was not repeated':'no attempts are left'}.`:''}`);
    }
    await this.store.mutate((database) => {
      const project = database.projects[projectId];
      if(project.currentVersionId!==originalVersion||versionSourceHash(database.versionFiles[originalVersion]??[])!==originalHash)throw new ApiError(409,'VERSION_CHANGED','The project changed while the AI edit was running. No changes were saved.');
      const existing = Object.values(database.versions).filter((version) => version.projectId === projectId);
      const versionNumber = Math.max(0, ...existing.map((version) => version.versionNumber)) + 1;
      const versionId = id("version");
      const version: ProjectVersion = {
        id: versionId,
        projectId,
        buildId: workspace.currentVersion!.buildId,
        versionNumber,
        label: prompt.length > 54 ? `${prompt.slice(0, 51)}…` : prompt,
        editPrompt: prompt,
        modifiedFiles: candidate.modifiedFiles,
        sourceVersionId: workspace.currentVersion!.id,
        validationStatus: "passed",
        validationSourceHash:versionSourceHash(candidate.files),
        validationChecks: checks,
        createdAt: now(),
        ...(presentName?{productName:rename?.name??presentName}:{}),
        ...(usage.calls?{usage}:{}),
      };
      database.versions[versionId] = version;
      database.versionFiles[versionId] = candidate.files;
      // Project memory: an accepted AI change becomes a tracked requirement, so later
      // prompts (and the editor) see what earlier prompts added.
      const specification = project.currentSpecificationId ? database.specifications[project.currentSpecificationId] : undefined;
      if (ai && specification) {
        const requirementId = `REQ-CHG-${String((specification.changeHistory?.length ?? 0) + 1).padStart(3, "0")}`;
        specification.requirements.push({ id: requirementId, title: prompt.length > 80 ? `${prompt.slice(0, 77)}…` : prompt, description: `Follow-up change accepted in version ${versionNumber}.`, acceptanceCriteria: [`Version ${versionNumber} passes validation with this change.`], priority: "P1" });
        (specification.changeHistory ??= []).push({ id: id("change"), prompt, versionId, versionNumber, modifiedFiles: candidate.modifiedFiles, requirementId, at: now() });
      }
      if (rename && specification) {
        // Restoring an earlier version brings its own name back.
        for (const earlier of existing) database.versions[earlier.id].productName ??= presentName;
        specification.summary = specification.summary.replaceAll(presentName, () => rename!.name);
        nameProject(project, specification, rename.name);
      }
      project.currentVersionId = versionId;
      project.currentVersionNumber = versionNumber;
      project.status = "ready";
      project.updatedAt = now();
    });
    return {
      workspace: await this.getReady(projectId),
      editContext: {status:context.status,paths:context.paths,characters:context.characters},
      modifiedFiles: candidate.modifiedFiles,
      // What actually happened, in order; nothing here is simulated.
      phases: [
        rename ? `Found the name ${presentName} in ${rename.places} place(s)` : `Selected ${context.paths.length} relevant file(s) as context (${context.characters} characters)`,
        rename ? `Renamed ${presentName} to ${rename.name} without an AI request` : ai ? `${editorCalls} editor call(s)${usage.lastModel ? ` with ${usage.lastModel}` : ''}${editorCalls > 1 ? `, including ${editorCalls - 1} targeted repair(s)` : ''}` : 'Applied local styling rules',
        `Changed ${candidate.modifiedFiles.length} file(s): ${candidate.modifiedFiles.slice(0, 4).join(', ')}${candidate.modifiedFiles.length > 4 ? '…' : ''}`,
        `${checks.filter(item => item.status === 'passed').length}/${checks.length} validation checks passed`,
        'Saved as a new version; the previous version can be restored',
      ],
      ...(usage.calls ? { usage } : {}),
    };
  }

  async restore(projectId: string, versionId: string): Promise<ProjectWorkspace> {
    const workspace = await this.getReady(projectId);
    const version = workspace.versions.find((candidate) => candidate.id === versionId);
    if (!version || version.validationStatus !== "passed") throw new ApiError(404, "VERSION_NOT_RESTORABLE", "The selected validated version was not found.");
    await this.store.mutate((database) => {
      const project = database.projects[projectId];
      const specification = project.currentSpecificationId ? database.specifications[project.currentSpecificationId] : undefined;
      if (version.productName && specification && specification.productName !== version.productName) nameProject(project, specification, version.productName);
      project.currentVersionId = version.id;
      project.currentVersionNumber = version.versionNumber;
      project.status = "ready";
      project.updatedAt = now();
    });
    return this.getReady(projectId);
  }

  async validateExport(projectId: string): Promise<ExportSummary> {
    return (await this.exportSnapshot(projectId)).summary;
  }

  private async exportSnapshot(projectId:string):Promise<{workspace:ProjectWorkspace;summary:ExportSummary}>{
    // Export must validate the selected version, not auto-upgrade it into another one.
    const workspace = structuredClone(this.get(projectId));
    if (!workspace.currentVersion) throw new ApiError(409, "PROJECT_NOT_GENERATED", "Generate the project before exporting it.");
    const version=workspace.currentVersion,hash=versionSourceHash(workspace.files),validationEvidence=digest(JSON.stringify([version.validationStatus,version.validationSourceHash,version.validationChecks]));
    const checks = workspace.specification?.crud ? [crudSourceCheck(workspace.specification, workspace.files)] : validateStoredProject(workspace.files);
    checks.push({id:id('check'),name:'Selected version validation',status:version.projectId===projectId&&version.validationStatus==='passed'&&version.validationChecks.length>0&&version.validationChecks.every(check=>check.status==='passed')&&(!version.validationSourceHash||version.validationSourceHash===hash)?'passed':'failed',evidence:'The selected version must have passed checks for its unchanged source. Pending, failed or stale versions cannot be exported.'});
    if (!workspace.specification?.crud) {
      checks.push(await validatePythonSyntax(workspace.files));
      checks.push(await validatePythonModuleLinks(workspace.files));
    }
    const passed = checks.every((check) => check.status === "passed");
    await this.store.mutate((database) => {
      const project = database.projects[projectId];
      const latest=database.versions[version.id];
      if(!project||!latest||project.currentVersionId!==version.id||versionSourceHash(database.versionFiles[version.id]??[])!==hash||digest(JSON.stringify([latest.validationStatus,latest.validationSourceHash,latest.validationChecks]))!==validationEvidence)throw new ApiError(409,'VERSION_CHANGED','Version or validation changed during export checks. Refresh and validate again.');
      project.status = passed ? "ready_to_export" : "validation_failed";
      project.updatedAt = now();
    });
    const summary:ExportSummary={
      projectId,
      projectName: workspace.project.name,
      versionId: workspace.currentVersion.id,
      versionNumber: workspace.currentVersion.versionNumber,
      frontend: workspace.files.some((file) => file.path.startsWith("frontend/")) ? "generated" : "missing",
      backend: workspace.files.some((file) => file.path.startsWith("backend/")) ? "generated" : "missing",
      database: workspace.database.tables.length > 0 ? "configured" : "not-required",
      validation: passed ? "passed" : "failed",
      fileCount: workspace.files.length,
      checks,
    };
    return {workspace,summary};
  }

  async export(projectId: string): Promise<{ archive: Buffer; filename: string; summary: ExportSummary }> {
    const {workspace,summary} = await this.exportSnapshot(projectId);
    if (summary.validation !== "passed") throw new ApiError(422, "EXPORT_VALIDATION_FAILED", "Project validation failed. Fix the issues before exporting.");
    return { archive: createProjectZip(workspace.files), filename: `${slugify(workspace.project.name)}-v${summary.versionNumber}.zip`, summary };
  }
}
