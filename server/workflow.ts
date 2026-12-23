import type {
  AgentTask,
  ArchitecturePlan,
  Build,
  BuildCapability,
  BuildEvent,
  BuildStatus,
  BuildView,
  GeneratedFile,
  GraphEdge,
  GraphNode,
  GraphSnapshot,
  MasterSpecification,
  Project,
  ProductKind,
  Requirement,
  RepairAttempt,
  ReviewFinding,
  ValidationCheck,
} from "./domain.ts";
import {GENERATED_VITE_VERSION,GENERATED_REACT_PLUGIN_VERSION} from './generation/frontend-toolchain.ts';
import { ApiError, assertPrompt, delay, digest, id, now, safePath, slugify } from "./lib.ts";
import { buildGeneratedFrontend, hasGeneratedFrontendMarker } from "./generated-frontend.ts";
import { applyCrudPlan, parseBasicSite, parseCrudPrompt } from './crud/plan.ts';
import { crudFiles, verifyCrudFiles } from './crud/application.ts';
import { detectProductKind, inferDomainEntities, inferProductName } from "./product-intent.ts";
import { AGENT_POLICY, createTasks, enforceImplementationTask, implementationFileBudget } from "./policy.ts";
import { ProjectWorkspaceService } from "./project-workspace.ts";
import {createFrontendSupportFiles} from './providers/generation-provider.ts';
import {graphifyHash,type GraphifyStatus} from './project-graphify.ts';
import { applicationIssue, applyProviderPlan, type ApplicationGenerationProvider } from "./providers/generation-provider.ts";
import { JsonStore } from "./store.ts";
import {persistentRepository} from './generation/persistent-repository.ts';
import {versionSourceHash} from './version-validation.ts';
import { repeatedLayout } from "./generation/design-diversity.ts";
import type { StitchDesigner } from "./providers/stitch-design.ts";
import { importStitchZip } from "./providers/stitch-zip.ts";
import { emptyUsage, withUsage, type UsageTotals } from "./providers/usage.ts";
import { actionFor, classifyApiError } from "./providers/errors.ts";
import { selectEditContext } from "./generation/edit-context.ts";
import { applyEditPatch } from "./generation/project-edit.ts";
import { failureSummary } from "./generation/failure-evidence.ts";
import { affectedPaths, CONTRACT, newSourceIssues, repairContext, repairPrompt, sameFailure, scenarioCorrectionIssue } from "./generation/repair-loop.ts";

/** How often a build continues by itself after one file stayed unusable. Only that file is requested again. */
const MAX_AUTOMATIC_CONTINUATIONS = 1;
/** Answers in a row that repair nothing (a question, a change that does not fit) before a build stops asking. */
const MAX_UNUSABLE_REPAIRS = 3;
/** An answer that changed no file, and why. `question`: the editor asked for something instead of repairing. */
type UnusableRepair = { reason: string; question: boolean };

export type WorkflowOptions = {
  /** FORGEWEB_MAX_CONCURRENT_BUILDS; 0 disables the limit. Default 2. */
  maxConcurrentBuilds?: number;
  /** FORGEWEB_MAX_OUTPUT_TOKENS_PER_BUILD; 0 disables the guard. */
  maxOutputTokensPerBuild?: number;
  /** FORGEWEB_MAX_INPUT_TOKENS_PER_BUILD; 0 disables the guard. */
  maxInputTokensPerBuild?: number;
  /**
   * Set when an explicitly selected AI mode has no usable credentials. Builds then
   * stop with this message instead of silently using the built-in CRUD builder.
   */
  configurationError?: string;
  /** Validation-driven targeted repair attempts per build (default 3, 0 disables). */
  maxRepairAttempts?: number;
  duplicateWindowMs?: number;
};

/**
 * With an AI provider configured, the built-in CRUD builder is used only for a
 * prompt it can map completely to collections and fields (an explicit record
 * definition, labelled as the built-in builder in the proposal). A prompt it cannot
 * map, such as a product description that merely mentions create/update/delete,
 * goes to the configured provider instead of failing with a CRUD clarification.
 */
export function explicitCrudPlan(prompt: string): ReturnType<typeof parseCrudPrompt> {
  try { return parseCrudPrompt(prompt); }
  catch (error) { if (error instanceof ApiError && error.code === 'CRUD_PROMPT_NEEDS_DETAIL') return undefined; throw error; }
}

export function workflowOptionsFromEnv(environment: Record<string, string | undefined>): WorkflowOptions {
  const number = (value: string | undefined) => { const parsed = Number(value); return value !== undefined && value !== '' && Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined; };
  return {
    maxConcurrentBuilds: number(environment.FORGEWEB_MAX_CONCURRENT_BUILDS),
    maxOutputTokensPerBuild: number(environment.FORGEWEB_MAX_OUTPUT_TOKENS_PER_BUILD),
    maxRepairAttempts: number(environment.FORGEWEB_MAX_REPAIR_ATTEMPTS),
    ...(number(environment.FORGEWEB_MAX_INPUT_TOKENS_PER_BUILD) !== undefined ? { maxInputTokensPerBuild: number(environment.FORGEWEB_MAX_INPUT_TOKENS_PER_BUILD) } : {}),
  };
}

const stageIndexes: Record<Exclude<BuildStatus, "queued" | "awaiting_confirmation" | "failed" | "needs_context">, number> = {
  specifying: 0,
  planning: 1,
  generating: 2,
  reviewing: 3,
  validating: 4,
  completed: 5,
};

const buildCapabilities: BuildCapability[] = [
  {
    id: "react",
    name: "React",
    kind: "framework",
    sourceUrl: "https://react.dev/",
    usage: "Component-driven customer application frontend with typed state and accessible interactions.",
    boundary: "Pinned application dependency; generated code owns its design system.",
  },
  {
    id: "git",
    name: "Git",
    kind: "source-control",
    sourceUrl: "https://git-scm.com/",
    usage: "Specification, architecture, generated files, and evidence remain tied to immutable revisions.",
    boundary: "External remotes require explicit user authorization.",
  },
  {
    id: "gsap",
    name: "GSAP",
    kind: "motion",
    sourceUrl: "https://gsap.com/",
    usage: "High-value timeline and scroll choreography for the generated customer interface.",
    boundary: "Reduced-motion fallbacks and license review are mandatory.",
  },
  {
    id: "animejs",
    name: "Anime.js",
    kind: "motion",
    sourceUrl: "https://animejs.com/",
    usage: "Micro-interactions, SVG motion, and lightweight state transitions.",
    boundary: "Animations support hierarchy and never block core actions.",
  },
  {
    id: "react-bits",
    name: "React Bits",
    kind: "component-source",
    sourceUrl: "https://reactbits.dev/",
    usage: "Reviewed visual-pattern reference for backgrounds, navigation, cards, and text effects.",
    boundary: "Components are selected and attributed deliberately; no blind runtime or MCP dependency is embedded.",
  },
];

function createArchitecture(
  name: string,
  prompt: string,
  kind: ProductKind,
  roles: string[],
  entities: string[],
  requirements: Requirement[],
): ArchitecturePlan {
  const isCommerce = kind === "commerce";
  const isRestaurant = kind === "restaurant";
  const isDashboard = /portal|dashboard|admin|inventory|scheduler/i.test(prompt);
  const pages = isCommerce ? [
    "Premium storefront home",
    "Category, search, and filtered results",
    "Product details and verified reviews",
    "Cart and wishlist",
    "Secure checkout and payment",
    "Order tracking and customer profile",
    "Admin products, users, inventory, and orders",
  ] : isRestaurant ? [
    "Story-led restaurant home with cuisine and atmosphere",
    "Filterable food and drinks menu with dietary labels",
    "Table reservation flow with date, time, party size, and confirmation",
    "Private dining and events enquiry",
    "Location, opening hours, contact, and directions",
    "Guest account with upcoming reservations and reviews",
  ] : [
    "Secure sign-in",
    isDashboard ? "Role-aware dashboard" : "Product home",
    ...entities.filter((entity) => entity !== "User").slice(0, 4).map((entity) => entity + " workspace"),
    "Activity and audit history",
    "Settings and access management",
  ];
  const components = isCommerce ? [
    "Responsive commerce navigation and global search",
    "Category rail, search filters, and sorting",
    "Product gallery, pricing, ratings, and inventory state",
    "Persistent cart and wishlist",
    "Checkout, payment, and order tracking surfaces",
    "Customer account and admin operations dashboard",
  ] : isRestaurant ? [
    "Editorial navigation with reserve-table action",
    "Seasonal menu cards and dietary filters",
    "Reservation availability picker and confirmation sheet",
    "Chef story, gallery, testimonials, and location panel",
    "Mobile booking bar and accessible enquiry forms",
  ] : ["Responsive application shell", "Command and search surface", "Data cards and empty states", "Accessible forms and confirmation dialogs", "Evidence and activity timeline"];
  const routes = isCommerce ? [
    "GET /api/products", "GET /api/products/{product_id}", "PUT /api/cart/items", "POST /api/checkout", "GET /api/orders", "POST /api/reviews", "PATCH /api/admin/inventory/{product_id}",
  ] : isRestaurant ? [
    "GET /api/menu", "GET /api/availability", "POST /api/reservations", "GET /api/reservations/{reservation_id}", "DELETE /api/reservations/{reservation_id}", "POST /api/enquiries", "POST /api/reviews",
  ] : ["GET /api/records", "POST /api/records", "GET /api/records/{record_id}", "PATCH /api/records/{record_id}", "DELETE /api/records/{record_id}"];
  const diagram = [
    "flowchart LR",
    "  Browser[React customer app] --> API[Typed backend API]",
    "  API --> Auth[Session and role policy]",
    "  API --> Domain[Domain modules]",
    "  Domain --> DB[SQLite]",
    "  API --> Jobs[Background jobs]",
    "  Tests[Acceptance and security checks] --> API",
    "  Git[Git revision] --> Graph[Requirement and code graph]",
  ].join("\n");
  const fence = String.fromCharCode(96).repeat(3);
  const markdown = [
    "# " + name + " Architecture",
    "",
    "## Product boundary",
    "",
    "A secure application for " + roles.join(", ") + ". " + requirements.length + " proposed requirements drive every generated frontend and backend artifact.",
    "",
    "## System shape",
    "",
    "- React and TypeScript customer frontend",
    "- Python FastAPI modular backend with Pydantic HTTP contracts",
    "- SQLite data model with project-scoped ownership",
    "- Server-side authentication and role authorization",
    "- Background jobs for slow or retryable work",
    "- Git-linked requirement, file, test, and evidence graph",
    "",
    "## Frontend",
    "",
    ...pages.map((page) => "- " + page),
    "",
    "Motion is progressive enhancement: GSAP handles major timelines, Anime.js handles SVG and micro-interactions, and every experience provides reduced-motion behavior.",
    "",
    "## Backend",
    "",
    "- Identity and session module",
    "- Role and ownership policy module",
    ...entities.map((entity) => "- " + entity + " domain module"),
    "- Audit and evidence module",
    "",
    "## Security",
    "",
    "- Authorization is enforced on the server, never inferred from hidden UI.",
    "- Input is validated at the API boundary.",
    "- Destructive operations require confirmation and audit evidence.",
    "- Secrets and external integrations remain isolated capability handles.",
    "",
    "## Diagram",
    "",
    fence + "mermaid",
    diagram,
    fence,
    "",
    "## Generation gate",
    "",
    "No frontend or backend source is generated until this architecture and its requirements are explicitly confirmed.",
    "",
  ].join("\n");
  return {
    systemShape: "Modular application with a React client, Python FastAPI backend, shared JSON contract, relational data, and Git-linked evidence.",
    frontend: {
      framework: "React 19 and TypeScript",
      pages,
      components,
      motion: ["GSAP timelines and scroll choreography", "Anime.js SVG and micro-interactions", "React Bits-inspired reviewed visual patterns", "Reduced-motion alternatives"],
    },
    backend: {
      runtime: "Python 3.12 and FastAPI",
      modules: ["Identity", "Authorization", ...entities, "Audit", "Validation"],
      apiStyle: "Versioned JSON HTTP contracts with server-side validation",
      jobs: ["Long-running generation", "Notifications and integrations", "Evidence and graph synchronization"],
      routes,
    },
    data: {
      database: "SQLite",
      entities,
      rules: ["Every mutable record has an owner or project boundary", "Archive before destructive deletion", "Migrations and audit events are versioned"],
    },
    security: [
      "Secure session boundary",
      "Server-side role and ownership checks",
      "Validated input and output contracts",
      "Secret isolation and redacted logs",
      "Explicit confirmation for consequential actions",
    ],
    delivery: ["Git-native revisions", "Automated type, test, security, and accessibility checks", "Requirement-to-code graph snapshot", "Sanitized export"],
    diagram,
    markdown,
    capabilities: buildCapabilities,
  };
}

function compileSpecification(projectId: string, prompt: string): MasterSpecification {
  const productKind = detectProductKind(prompt);
  const name = inferProductName(prompt, productKind);
  const entities = inferDomainEntities(prompt, productKind);
  const roles = productKind === "commerce" ? ["Owner", "Admin", "Customer", "Support"] : productKind === "restaurant" ? ["Owner", "Host", "Guest"] : ["Owner", "Member", ...(/client|customer/i.test(prompt) ? ["Client"] : [])];
  const requirementDefinitions: Array<[string, string]> = productKind === "commerce" ? [
    ["Customer identity", "Customers can securely sign up, sign in, recover access, and manage saved addresses and profile data."],
    ["Catalog discovery", "Customers can browse categories, search products, filter and sort results, and receive fast paginated responses."],
    ["Product decisions", "Product details include media, variants, price, availability, delivery information, verified ratings, and reviews."],
    ["Cart and wishlist", "Authenticated and guest customers can maintain a persistent cart and wishlist with validated price and stock state."],
    ["Secure checkout", "Checkout validates address, delivery option, promotions, tax, inventory, and the final order total on the server."],
    ["Payments", "Payment intents and webhooks are idempotent, signed, auditable, and isolated from raw card data."],
    ["Orders and tracking", "Customers can view order history, track fulfillment, and receive clear cancellation, return, and refund states."],
    ["Reviews and trust", "Verified customers can submit moderated ratings and reviews while abuse controls protect product trust."],
    ["Admin operations", "Authorized administrators can manage products, categories, users, inventory, orders, promotions, and review moderation."],
    ["Security and audit", "Server-side authorization, validated contracts, rate limits, redacted logs, and audit evidence protect consequential actions."],
    ["Experience and quality", "The storefront is responsive, accessible, performant, animated progressively, and covered by automated acceptance checks."],
  ] : productKind === "restaurant" ? [
    ["Restaurant discovery", "Guests can understand the cuisine, atmosphere, location, opening hours, and primary reservation action from the home page."],
    ["Menu exploration", "Guests can browse prompt-specific food and drink categories, prices, descriptions, availability, and dietary labels."],
    ["Table availability", "Guests can check real availability by date, time, and party size before submitting a reservation."],
    ["Reservation lifecycle", "Guests can create, view, and cancel reservations with validation and a clear confirmation reference."],
    ["Guest acquisition", "Private dining enquiries, newsletter capture, reviews, and location calls to action support customer acquisition."],
    ["Restaurant operations", "Hosts can review reservations and protect capacity from double booking through server-side rules."],
    ["Quality and accessibility", "Navigation, forms, menu filters, and reservation actions work across desktop, tablet, mobile, and keyboard input."],
  ] : [
    ["Authentication", "Users can sign in and sign out through a secure session boundary."],
    ["Authorization", `Server-side role checks protect ${entities.join(", ")}.`],
    ["Core workflow", `Authorized users can create, view, update, and safely archive ${entities.filter((entity) => entity !== "User").join(", ") || "domain records"}.`],
    ["Validation", "Invalid and unauthorized input fails closed with a useful error."],
    ["Auditability", "Consequential operations retain requirement and actor traceability."],
    ["Quality", "The application includes responsive behavior and automated acceptance checks."],
  ];
  const requirements: Requirement[] = requirementDefinitions.map(([title, description], index) => ({
    id: `REQ-${String(index + 1).padStart(3, "0")}`,
    title,
    description,
    acceptanceCriteria: [description],
    priority: "P0",
  }));
  return {
    id: id("spec"),
    projectId,
    version: 1,
    status: "proposed",
    prompt,
    productKind,
    productName: name,
    summary: productKind === "commerce"
      ? "A premium full-stack commerce experience with fast product discovery, trusted checkout, customer accounts, order tracking, and secure admin operations."
      : `A secure ${name.toLowerCase()} with explicit roles, typed domain boundaries, validation, tests, and traceability.`,
    roles,
    entities,
    requirements,
    assumptions: [
      "The generated stack uses React/TypeScript for the frontend and Python/FastAPI for the backend with server-side authorization.",
      "Destructive domain actions use archive semantics unless the specification explicitly requires deletion.",
      "External integrations remain proposals until their credentials and terms are approved.",
    ],
    architecture: createArchitecture(name, prompt, productKind, roles, entities, requirements),
    generator: { mode: "deterministic", provider: "forgeweb-local", model: "forgeweb-templates-v2", message: "Local deterministic architecture used because no external generation provider is configured." },
    createdAt: now(),
  };
}

export function generateDeterministicFiles(specification: MasterSpecification): GeneratedFile[] {
  const requirementIds = specification.requirements.map((requirement) => requirement.id);
  const frontend = buildGeneratedFrontend(specification);
  const packageJson = {
    name: slugify(specification.productName),
    private: true,
    version: "0.1.0",
    type: "module",
    scripts: { dev: "vite", build: "tsc --noEmit && vite build", test: "node --test" },
    dependencies: { animejs: "^4.5.0", gsap: "^3.15.0", react: "^19.2.0", "react-dom": "^19.2.0" },
    devDependencies: { "@types/react": "^19.2.0", "@types/react-dom": "^19.2.0", "@vitejs/plugin-react": GENERATED_REACT_PLUGIN_VERSION, typescript: "^7.0.0", vite: GENERATED_VITE_VERSION },
  };
  const apiRoutes = (specification.architecture.backend.routes ?? []).map((route) => {
    const match = route.match(/^(GET|POST|PUT|PATCH|DELETE)\s+(\/\S+)/i);
    return match ? { method: match[1].toUpperCase(), path: match[2] } : { method: "GET", path: route };
  });
  const requirementsMarkdown = [`# ${specification.productName} Requirements`, "", specification.summary, "", ...specification.requirements.flatMap((requirement) => [`## ${requirement.id} — ${requirement.title}`, "", requirement.description, "", ...requirement.acceptanceCriteria.map((criterion) => `- ${criterion}`), ""])].join("\n");
  const interactions = [`# ${specification.productName} Interaction Contract`, "", ...specification.architecture.frontend.pages.map((page) => `- ${page}: navigation and primary actions must update visible state or call an approved API route.`), "", "- Every form exposes validation, success, and recoverable error feedback.", "- Mobile navigation and keyboard focus are first-class states.", ""].join("\n");
  const pythonRoutes = specification.productKind === "restaurant" ? `from datetime import date\nfrom fastapi import APIRouter, Depends, HTTPException, Query, Response\nfrom app.schemas.contracts import ReservationCreate\nfrom app.security.access_control import require_role\nfrom app.services.application_service import reservation_service\n\nrouter = APIRouter(prefix=\"/api\")\n\n@router.get(\"/menu\")\ndef menu(): return {\"categories\": reservation_service.menu()}\n\n@router.get(\"/availability\")\ndef availability(date: date, party_size: int = Query(default=2, ge=1, le=12)): return reservation_service.availability(date.isoformat(), party_size)\n\n@router.post(\"/reservations\", status_code=201)\ndef create_reservation(payload: ReservationCreate): return reservation_service.reserve(payload)\n\n@router.get(\"/reservations/{reservation_id}\")\ndef reservation(reservation_id: str):\n    result = reservation_service.get(reservation_id)\n    if not result: raise HTTPException(404, \"Reservation not found\")\n    return result\n\n@router.delete(\"/reservations/{reservation_id}\", status_code=204)\ndef cancel(reservation_id: str):\n    if not reservation_service.get(reservation_id): raise HTTPException(404, \"Reservation not found\")\n    reservation_service.cancel(reservation_id)\n    return Response(status_code=204)\n\n@router.post(\"/enquiries\", status_code=202)\ndef enquiry(payload: dict): return {\"accepted\": True}\n\n@router.post(\"/reviews\", status_code=201)\ndef review(payload: dict, _: None = Depends(lambda: require_role(\"Guest\"))): return payload\n` : `from fastapi import APIRouter, HTTPException\nfrom app.schemas.contracts import RecordCreate\nfrom app.services.application_service import record_service\n\nrouter = APIRouter(prefix=\"/api\")\n\n@router.get(\"/records\")\ndef list_records(): return record_service.list()\n\n@router.post(\"/records\", status_code=201)\ndef create_record(payload: RecordCreate): return record_service.create(payload)\n\n@router.get(\"/records/{record_id}\")\ndef get_record(record_id: str):\n    result = record_service.get(record_id)\n    if not result: raise HTTPException(404, \"Record not found\")\n    return result\n`;
  const pythonContracts = specification.productKind === "restaurant" ? `from datetime import date\nfrom pydantic import BaseModel, Field\n\nclass ReservationCreate(BaseModel):\n    guest_name: str = Field(min_length=2, max_length=80)\n    email: str = Field(pattern=r\"^[^@]+@[^@]+\\.[^@]+$\")\n    date: date\n    time: str = Field(pattern=r\"^([01]\\d|2[0-3]):[0-5]\\d$\")\n    party_size: int = Field(ge=1, le=12)\n` : `from pydantic import BaseModel, Field\n\nclass RecordCreate(BaseModel):\n    name: str = Field(min_length=2, max_length=120)\n    values: dict = Field(default_factory=dict)\n`;
  const pythonService = specification.productKind === "restaurant" ? `from uuid import uuid4\nfrom app.repositories.application_repository import repository\n\nclass ReservationService:\n    def menu(self): return [{\"name\": \"Seasonal\", \"items\": [\"Charred peach & burrata\", \"Coal-roasted sea bass\"]}]\n    def availability(self, date, party_size): return {\"date\": date, \"party_size\": party_size, \"slots\": [\"19:00\", \"19:30\", \"20:00\"]}\n    def reserve(self, payload):\n        record = {\"id\": str(uuid4()), **payload.model_dump(mode=\"json\"), \"status\": \"confirmed\"}\n        repository.save(record); return record\n    def get(self, record_id): return repository.get(record_id)\n    def cancel(self, record_id): repository.delete(record_id)\nreservation_service = ReservationService()\n` : `from uuid import uuid4\nfrom app.repositories.application_repository import repository\n\nclass RecordService:\n    def list(self): return repository.list()\n    def create(self, payload):\n        record = {\"id\": str(uuid4()), **payload.model_dump()}\n        repository.save(record); return record\n    def get(self, record_id): return repository.get(record_id)\nrecord_service = RecordService()\n`;
  const templates = [
    { path: "README.md", requirements: requirementIds, content: "# " + specification.productName + "\n\n" + specification.summary + "\n\n## Run\n\nFrontend: `npm install && npm run dev`\n\nBackend: `cd backend && pip install -r requirements.txt && uvicorn app.main:app --reload`\n\nBoth sides use `shared/api-contract.json`.\n" },
    { path: "REQUIREMENTS.md", requirements: requirementIds, content: requirementsMarkdown },
    { path: "ARCHITECTURE.md", requirements: requirementIds, content: specification.architecture.markdown },
    { path: "INTERACTIONS.md", requirements: requirementIds, content: interactions },
    { path: "shared/api-contract.json", requirements: requirementIds, content: JSON.stringify({ version: "1.0", product: specification.productName, routes: apiRoutes }, null, 2) + "\n" },
    { path: "package.json", requirements: ["REQ-006"], content: JSON.stringify(packageJson, null, 2) + "\n" },
    { path: "index.html", requirements: ["REQ-006"], content: '<!doctype html>\n<html lang="en"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /><title>' + specification.productName.replace(/[<>&"]/g, "") + '</title></head><body><div id="root"></div><script type="module" src="/frontend/src/main.tsx"></script></body></html>\n' },
    { path: "tsconfig.json", requirements: ["REQ-006"], content: JSON.stringify({ compilerOptions: { target: "ES2022", useDefineForClassFields: true, lib: ["ES2022", "DOM", "DOM.Iterable"], allowJs: false, skipLibCheck: true, esModuleInterop: true, allowSyntheticDefaultImports: true, strict: true, forceConsistentCasingInFileNames: true, module: "ESNext", moduleResolution: "Bundler", resolveJsonModule: true, isolatedModules: true, noEmit: true, jsx: "react-jsx" }, include: ["frontend/src"] }, null, 2) + "\n" },
    { path: "frontend/src/App.tsx", requirements: ["REQ-003", "REQ-006"], content: frontend.app },
    { path: "frontend/src/styles.css", requirements: ["REQ-006"], content: frontend.styles },
    { path: "frontend/src/main.tsx", requirements: ["REQ-006"], content: 'import { StrictMode } from "react";\nimport { createRoot } from "react-dom/client";\nimport App from "./App.js";\n\ncreateRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);\n' },
    { path: "frontend/src/vite-env.d.ts", requirements: ["REQ-006"], content: '/// <reference types="vite/client" />\n' },
    { path: "frontend/src/lib/api.ts", requirements: requirementIds, content: 'const API_BASE = import.meta.env.VITE_API_URL ?? "http://127.0.0.1:8000";\nexport async function api<T>(path: string, init?: RequestInit): Promise<T> { const response = await fetch(`${API_BASE}${path}`, { ...init, headers: { "content-type": "application/json", ...init?.headers } }); if (!response.ok) throw new Error(`API ${response.status}`); return response.status === 204 ? undefined as T : response.json(); }\n' },
    { path: "frontend/src/components/Navigation.tsx", requirements: requirementIds, content: 'export function Navigation() { return <nav aria-label="Generated product navigation" />; }\n' },
    { path: "frontend/src/components/Feedback.tsx", requirements: requirementIds, content: 'export function Feedback({ message }: { message: string }) { return <p role="status">{message}</p>; }\n' },
    { path: "frontend/src/pages/HomePage.tsx", requirements: requirementIds, content: 'export function HomePage() { return <main id="home" />; }\n' },
    { path: "frontend/preview.html", requirements: ["REQ-003", "REQ-006"], content: frontend.preview },
    { path: "backend/requirements.txt", requirements: requirementIds, content: "fastapi==0.116.1\nuvicorn[standard]==0.35.0\npydantic==2.11.7\npytest==8.4.1\nhttpx==0.28.1\n" },
    { path: "backend/app/__init__.py", requirements: requirementIds, content: "# Generated application package.\n" },
    { path: "backend/app/main.py", requirements: requirementIds, content: `from fastapi import FastAPI\nfrom fastapi.middleware.cors import CORSMiddleware\nfrom app.api.routes import router\n\napp = FastAPI(title=${JSON.stringify(specification.productName)}, version=\"1.0.0\")\napp.add_middleware(CORSMiddleware, allow_origins=[\"http://127.0.0.1:5173\", \"http://localhost:5173\"], allow_methods=[\"*\"], allow_headers=[\"*\"])\napp.include_router(router)\n\n@app.get(\"/health\")\ndef health(): return {\"status\": \"ok\"}\n` },
    { path: "backend/app/api/routes.py", requirements: requirementIds, content: pythonRoutes },
    { path: "backend/app/models/domain.py", requirements: requirementIds, content: `from dataclasses import dataclass\n\n@dataclass(frozen=True)\nclass DomainRecord:\n    id: str\n    entity: str\n` },
    { path: "backend/app/schemas/contracts.py", requirements: requirementIds, content: pythonContracts },
    { path: "backend/app/services/application_service.py", requirements: requirementIds, content: pythonService },
    { path: "backend/app/repositories/application_repository.py", requirements: requirementIds, content: persistentRepository },
    { path: "backend/app/security/access_control.py", requirements: ["REQ-001", "REQ-002", "REQ-004"], content: `from fastapi import HTTPException\n\ndef require_role(role: str) -> None:\n    if role not in ${JSON.stringify(specification.roles)}: raise HTTPException(403, \"Forbidden\")\n` },
    { path: "backend/tests/test_api.py", requirements: requirementIds, content: specification.productKind === "restaurant" ? 'from fastapi.testclient import TestClient\nfrom app.main import app\n\nclient = TestClient(app)\n\ndef test_health_and_menu():\n    assert client.get("/health").json() == {"status": "ok"}\n    assert client.get("/api/menu").status_code == 200\n\ndef test_reservation_lifecycle():\n    availability = client.get("/api/availability", params={"date": "2030-08-29", "party_size": 2})\n    assert availability.status_code == 200\n    assert availability.json()["slots"]\n    created = client.post("/api/reservations", json={"guest_name": "Test Guest", "email": "guest@example.com", "date": "2030-08-29", "time": "19:00", "party_size": 2})\n    assert created.status_code == 201\n    reservation_id = created.json()["id"]\n    assert client.get(f"/api/reservations/{reservation_id}").status_code == 200\n    assert client.delete(f"/api/reservations/{reservation_id}").status_code == 204\n    assert client.get(f"/api/reservations/{reservation_id}").status_code == 404\n\ndef test_reservation_validation():\n    invalid = client.get("/api/availability", params={"date": "not-a-date", "party_size": 99})\n    assert invalid.status_code == 422\n' : 'from fastapi.testclient import TestClient\nfrom app.main import app\n\ndef test_health():\n    assert TestClient(app).get("/health").json() == {"status": "ok"}\n' },
  ];
  return templates.map((template) => ({
    path: safePath(template.path),
    content: template.content,
    requirementIds: template.requirements,
    digest: digest(template.content),
  }));
}
function review(specification: MasterSpecification, implementationTask: AgentTask, files: GeneratedFile[]): ReviewFinding[] {
  const findings: ReviewFinding[] = [];
  const traced = new Set(files.flatMap((file) => file.requirementIds));
  for (const requirement of specification.requirements) {
    if (!traced.has(requirement.id)) findings.push({ id: id("finding"), severity: "error", message: `${requirement.id} has no generated artifact.` });
  }
  if (files.length > implementationTask.changeBudget.maxFiles) {
    findings.push({ id: id("finding"), severity: "error", message: "Implementation exceeds the approved file budget." });
  }
  if (findings.length === 0) findings.push({ id: id("finding"), severity: "info", message: "Independent review found no blocking scope, simplicity, or traceability issues." });
  return findings;
}

function validate(specification: MasterSpecification, files: GeneratedFile[], findings: ReviewFinding[]): ValidationCheck[] {
  const paths = new Set(files.map((file) => file.path));
  const traced = new Set(files.flatMap((file) => file.requirementIds));
  const checks: ValidationCheck[] = [
    { id: id("check"), name: "Safe generated paths", status: files.every((file) => !file.path.includes("..")) ? "passed" : "failed", evidence: `${files.length} repository-relative paths inspected.` },
    { id: id("check"), name: "Architecture contract", status: paths.has("ARCHITECTURE.md") ? "passed" : "failed", evidence: "The approved architecture is preserved beside generated source." },
    { id: id("check"), name: "Required secure boundary", status: paths.has("backend/app/security/access_control.py") ? "passed" : "failed", evidence: "Python server-side access-control artifact is present." },
    { id: id("check"), name: "Customer frontend", status: paths.has("frontend/src/App.tsx") && paths.has("frontend/src/styles.css") ? "passed" : "failed", evidence: "Responsive React application and design system are present." },
    { id: id("check"), name: "Professional preview artifact", status: hasGeneratedFrontendMarker(files.find((file) => file.path === "frontend/preview.html")?.content ?? "") ? "passed" : "failed", evidence: "A stored, sandbox-renderable professional application preview is present." },
    { id: id("check"), name: "Customer backend", status: paths.has("backend/app/main.py") && paths.has("backend/app/schemas/contracts.py") ? "passed" : "failed", evidence: "FastAPI entrypoint and Pydantic API contracts are present." },
    { id: id("check"), name: "Shared API contract", status: paths.has("shared/api-contract.json") ? "passed" : "failed", evidence: "Frontend and backend are linked by a stored route contract." },
    { id: id("check"), name: "Acceptance test artifact (not execution)", status: paths.has("backend/tests/test_api.py") ? "passed" : "failed", evidence: "Test source is present. This check does not execute tests or establish functional correctness." },
    { id: id("check"), name: "Requirement traceability", status: specification.requirements.every((requirement) => traced.has(requirement.id)) ? "passed" : "failed", evidence: `${traced.size}/${specification.requirements.length} requirement identifiers mapped.` },
    { id: id("check"), name: "Independent review", status: findings.every((finding) => finding.severity !== "error") ? "passed" : "failed", evidence: `${findings.length} review record(s) evaluated.` },
    { id: id("check"), name: "Policy provenance", status: AGENT_POLICY.sourceRevision.length >= 7 && AGENT_POLICY.sourceDigest.startsWith("sha256:") ? "passed" : "failed", evidence: `${AGENT_POLICY.version} at upstream revision ${AGENT_POLICY.sourceRevision}.` },
  ];
  return checks;
}

function buildGraph(project: Project, build: Build, specification: MasterSpecification, tasks: AgentTask[], files: GeneratedFile[], checks: ValidationCheck[]): GraphSnapshot {
  const nodes: GraphNode[] = [{ id: project.id, type: "project", label: project.name }];
  const edges: GraphEdge[] = [];
  for (const requirement of specification.requirements) {
    nodes.push({ id: requirement.id, type: "requirement", label: requirement.title });
    edges.push({ id: id("edge"), type: "CONTAINS", from: project.id, to: requirement.id });
  }
  for (const task of tasks) {
    nodes.push({ id: task.id, type: "task", label: task.objective, metadata: { role: task.role } });
    for (const requirementId of task.requirementIds) edges.push({ id: id("edge"), type: "PERFORMED_BY", from: requirementId, to: task.id });
  }
  for (const file of files) {
    const fileId = `file:${file.path}`;
    nodes.push({ id: fileId, type: "file", label: file.path, metadata: { digest: file.digest } });
    for (const requirementId of file.requirementIds) edges.push({ id: id("edge"), type: "SATISFIED_BY", from: requirementId, to: fileId });
  }
  for (const check of checks) {
    nodes.push({ id: check.id, type: "validation", label: check.name, metadata: { status: check.status } });
    edges.push({ id: id("edge"), type: "VALIDATED_BY", from: project.id, to: check.id });
  }
  return {
    id: id("graph"),
    projectId: project.id,
    buildId: build.id,
    mode: "authoritative",
    engine: "forgeweb-structural-adapter",
    upstreamTarget: "code-review-graph@2.3.7",
    nodes,
    edges,
    createdAt: now(),
  };
}

export class BuildWorkflow {
  private checkpointGraphs=new Map<string,GraphifyStatus>();
  private running = new Set<string>();
  private readonly store: JsonStore;
  private readonly stageDelayMs: number;
  private readonly generationProvider?: ApplicationGenerationProvider;
  private readonly stitchDesigner?: StitchDesigner;
  private readonly legacyTemplates: boolean;
  readonly workspace: ProjectWorkspaceService;
  private readonly options: WorkflowOptions;
  private readonly recentPrompts = new Map<string, { buildId: string; at: number; saved: Promise<unknown> }>();

  constructor(store: JsonStore, stageDelayMs = 180, generationProvider?: ApplicationGenerationProvider, stitchDesigner?: StitchDesigner, legacyTemplates = false, options: WorkflowOptions = {}) {
    this.store = store;
    this.stageDelayMs = stageDelayMs;
    this.generationProvider = generationProvider;
    this.stitchDesigner = stitchDesigner;
    this.legacyTemplates = legacyTemplates;
    this.options = options;
    this.workspace = new ProjectWorkspaceService(store,generationProvider);
  }

  /** Builds interrupted by a restart that can continue without a new prompt. */
  resumableAfterRestart(): string[] {
    return Object.values(this.store.read().builds).filter((build) => build.error?.code === "BUILD_INTERRUPTED").map((build) => build.id);
  }

  async create(promptValue: unknown, mcpReferences:MasterSpecification['mcpReferences']=[]): Promise<BuildView> {
    const prompt = assertPrompt(promptValue);
    // Duplicate-request protection: an identical prompt submitted again within the
    // window (double click, retried POST) returns the existing build instead of
    // starting a second, billable one.
    const fingerprint = digest(`${prompt}\n${JSON.stringify(mcpReferences ?? [])}`);
    const recent = this.recentPrompts.get(fingerprint);
    if (recent && Date.now() - recent.at < (this.options.duplicateWindowMs ?? 30_000)) {
      await recent.saved;
      const existing = this.store.read().builds[recent.buildId];
      // Only while the first request is still being planned; a deliberate later
      // resubmission of the same prompt still creates a new project.
      if (existing && ["queued", "specifying", "planning"].includes(existing.status)) return this.get(recent.buildId);
    }
    const timestamp = now();
    const projectId = id("project");
    const buildId = id("build");
    const name = inferProductName(prompt);
    const project: Project = {
      id: projectId,
      slug: `${slugify(name)}-${projectId.slice(-5)}`,
      name,
      status: "planning",
      originalPrompt: prompt,
      createdAt: timestamp,
      updatedAt: timestamp,
      currentBuildId: buildId,
    };
    const build: Build = {
      id: buildId,
      projectId,
      status: "queued",
      currentStageIndex: -1,
      stageDetail: "Build accepted and queued.",
      stages: [],
      taskIds: [],
      filePaths: [],
      reviewFindings: [],
      validationChecks: [],
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const saved = this.store.mutate((database) => {
      database.projects[project.id] = project;
      database.builds[build.id] = build;
      database.events[build.id] = [{ id: id("event"), buildId, type: "build.created", message: "Build accepted.", timestamp }];
    });
    // Registered before awaiting so a concurrent identical request finds it.
    for (const [key, value] of this.recentPrompts) if (Date.now() - value.at > 5 * 60_000) this.recentPrompts.delete(key);
    this.recentPrompts.set(fingerprint, { buildId, at: Date.now(), saved: saved.catch(() => undefined) });
    try { await saved; } catch (error) { this.recentPrompts.delete(fingerprint); throw error; }
    void this.prepare(buildId, prompt,structuredClone(mcpReferences));
    return this.get(buildId);
  }

  /** Runs provider work for one build with per-build usage metering and persistence. */
  private metered<T>(buildId: string, operation: () => Promise<T>): Promise<T> {
    const totals = this.store.read().builds[buildId]?.usage ?? emptyUsage();
    let pending = Promise.resolve();
    const persist = (current: UsageTotals) => {
      const snapshot = structuredClone(current);
      pending = pending.then(() => this.store.mutate((database) => { const build = database.builds[buildId]; if (build) build.usage = snapshot; })).catch(() => {});
    };
    return withUsage(totals, operation, persist, this.options.maxOutputTokensPerBuild, this.options.maxInputTokensPerBuild).finally(() => pending);
  }

  private activeExecutions(): number {
    return [...this.running].filter((key) => key.startsWith("execute:")).length;
  }

  private assertCapacity(): void {
    const limit = this.options.maxConcurrentBuilds ?? 2;
    if (limit > 0 && this.activeExecutions() >= limit) throw new ApiError(429, "BUILD_CAPACITY_REACHED", `${limit} build(s) are already generating (FORGEWEB_MAX_CONCURRENT_BUILDS). Wait for one to finish; nothing was started or charged.`);
  }

  get(buildId: string): BuildView {
    const database = this.store.read();
    const build = database.builds[buildId];
    if (!build) throw new ApiError(404, "BUILD_NOT_FOUND", "Build was not found.");
    return {
      ...build,
      project: database.projects[build.projectId],
      specification: build.specificationId ? database.specifications[build.specificationId] : undefined,
      events: database.events[buildId] ?? [],
    };
  }

  getProject(projectId: string): { project: Project; specification?: MasterSpecification; files: GeneratedFile[]; graph?: GraphSnapshot } {
    const database = this.store.read();
    const project = database.projects[projectId];
    if (!project) throw new ApiError(404, "PROJECT_NOT_FOUND", "Project was not found.");
    return {
      project,
      specification: project.currentSpecificationId ? database.specifications[project.currentSpecificationId] : undefined,
      files: project.currentVersionId ? database.versionFiles[project.currentVersionId] ?? [] : project.currentBuildId ? database.files[project.currentBuildId] ?? [] : [],
      graph: project.currentGraphSnapshotId ? database.graphs[project.currentGraphSnapshotId] : undefined,
    };
  }

  listProjects(): Project[] {
    return Object.values(this.store.read().projects).sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  storageInfo(){return this.store.storageInfo();}

  async deleteProject(projectId: string): Promise<{ id: string; name: string }> {
    const snapshot = this.store.read();
    const project = snapshot.projects[projectId];
    if (!project) throw new ApiError(404, "PROJECT_NOT_FOUND", "Project was not found.");
    const projectBuilds = Object.values(snapshot.builds).filter((build) => build.projectId === projectId);
    if (projectBuilds.some((build) => ["queued", "specifying", "planning", "generating", "reviewing", "validating"].includes(build.status))) {
      throw new ApiError(409, "PROJECT_BUSY", "Wait for the active build to finish before deleting this project.");
    }
    await this.store.mutate((database) => {
      const buildIds = Object.values(database.builds).filter((build) => build.projectId === projectId).map((build) => build.id);
      const buildIdSet = new Set(buildIds);
      for (const task of Object.values(database.tasks)) if (buildIdSet.has(task.buildId)) delete database.tasks[task.id];
      for (const buildId of buildIds) {
        delete database.builds[buildId];
        delete database.files[buildId];
        delete database.events[buildId];
      }
      for (const specification of Object.values(database.specifications)) if (specification.projectId === projectId) delete database.specifications[specification.id];
      for (const graph of Object.values(database.graphs)) if (graph.projectId === projectId) delete database.graphs[graph.id];
      for (const version of Object.values(database.versions)) if (version.projectId === projectId) {
        delete database.versionFiles[version.id];
        delete database.versions[version.id];
      }
      delete database.projects[projectId];
    });
    return { id: project.id, name: project.name };
  }

  generationStatus(): { mode: "ai" | "gemini" | "deterministic"; provider: string; model: string; configured: boolean; health: import('./providers/generation-provider.ts').ProviderHealth[]; activeBuilds: number; maxConcurrentBuilds: number; configurationError?: string } {
    const queue = { activeBuilds: this.activeExecutions(), maxConcurrentBuilds: this.options.maxConcurrentBuilds ?? 2 };
    return this.generationProvider
      ? { mode: this.generationProvider.mode, provider: this.generationProvider.id, model: this.generationProvider.model, configured: true, health: this.generationProvider.health?.() ?? [], ...queue }
      : { mode: "deterministic", provider: "forgeweb-local", model: "forgeweb-crud-v1", configured: false, health: [], ...queue, ...(this.options.configurationError ? { configurationError: this.options.configurationError } : {}) };
  }

  async prepare(buildId: string, prompt?: string, mcpReferences?:MasterSpecification['mcpReferences']): Promise<void> {
    const runKey = `prepare:${buildId}`;
    if (this.running.has(runKey)) return;
    this.running.add(runKey);
    try {
      const initial = this.get(buildId);
      const sourcePrompt = prompt ?? initial.specification?.prompt;
      if (!sourcePrompt) throw new ApiError(500, "MISSING_PROMPT", "Build cannot resume without a prompt.");
      if (!this.generationProvider && this.options.configurationError) throw new ApiError(503, "PROVIDER_NOT_CONFIGURED", this.options.configurationError);

      await this.stage(buildId, "specifying", "Turning the idea into a proposed, versioned master specification.");
      const fallbackSpecification = compileSpecification(initial.projectId, sourcePrompt);
      const references=mcpReferences??initial.specification?.mcpReferences;
      if(references?.length)fallbackSpecification.mcpReferences=references;
      fallbackSpecification.designContext = {
        seed: initial.projectId,
        recentCompositions: Object.values(this.store.read().specifications)
          .filter((spec) => spec.projectId !== initial.projectId && spec.status === "approved")
          .slice(-8)
          .map((spec) => spec.architecture.frontend.visualDirection ?? spec.architecture.frontend.pages.join(", "))
          .map((description) => description.slice(0, 1_000)),
      };
      let specification = fallbackSpecification;
      const crud = this.generationProvider ? explicitCrudPlan(sourcePrompt) : (!this.legacyTemplates ? parseBasicSite(sourcePrompt) : undefined) ?? parseCrudPrompt(sourcePrompt);
      if (crud) {
        if (references?.length) throw new ApiError(422, 'CRUD_REFERENCE_UNSUPPORTED', 'The local CRUD builder takes collection definitions in the prompt. Remove external references to continue.');
        specification = applyCrudPlan(fallbackSpecification, crud);
        if (crud.site) {
          specification.generator!.model = 'forgeweb-site-v1';
          specification.summary = 'Public ' + crud.site + ' website with editable content stored in SQLite.';
          specification.requirements[0].acceptanceCriteria.push('Saved changes appear on the public page.');
        }
      } else if (this.generationProvider) {
        const provider = this.generationProvider;
        const plan = async () => applyProviderPlan(fallbackSpecification, await this.metered(buildId, () => provider.plan(sourcePrompt, fallbackSpecification, (detail) => this.stage(buildId, "specifying", detail))), provider);
        try { specification = await plan(); }
        catch (error) {
          // The request worked, but the plan could not be used. Asking once more usually settles it.
          if (!(provider as { continuesFromSavedFiles?: boolean }).continuesFromSavedFiles || !["invalid_output", "truncated", "safety"].includes(classifyApiError(error))) throw error;
          await this.stage(buildId, "specifying", "The plan could not be read. Asking for it once more.");
          specification = await plan();
        }
      } else if (!this.legacyTemplates) {
        throw new ApiError(422, 'CRUD_PROMPT_NEEDS_DETAIL', 'For a local CRUD website, name the collections and fields. Example: Build an inventory CRUD website. Items: name, SKU (unique), quantity (integer, min 0).');
      }
      await this.store.mutate((database) => {
        database.specifications[specification.id] = specification;
        const build = database.builds[buildId];
        build.specificationId = specification.id;
        build.stageDetail = `${specification.requirements.length} proposed requirements mapped across ${specification.entities.length} domain entities.`;
        const project = database.projects[build.projectId];
        project.name = specification.productName;
        project.slug = `${slugify(specification.productName)}-${project.id.slice(-5)}`;
        project.currentSpecificationId = specification.id;
        project.updatedAt = now();
      });
      await this.completeStage(buildId);

      await this.stage(buildId, "planning", "Applying the shared coding discipline and creating bounded specialist tasks.");
      const tasks = createTasks(buildId, specification);
      await this.store.mutate((database) => {
        for (const task of tasks) database.tasks[task.id] = task;
        database.builds[buildId].taskIds = tasks.map((task) => task.id);
        database.builds[buildId].stageDetail = `${tasks.length} bounded tasks created under ${AGENT_POLICY.version}.`;
      });
      await this.completeStage(buildId);

      await this.store.mutate((database) => {
        const build = database.builds[buildId];
        build.status = "awaiting_confirmation";
        build.stageDetail = `Architecture and ${specification.requirements.length} requirements are ready for confirmation. No source has been generated.`;
        build.updatedAt = now();
        const project = database.projects[build.projectId];
        project.status = "awaiting_confirmation";
        project.updatedAt = now();
        this.pushEvent(database.events[buildId], buildId, "build.awaiting_confirmation", build.stageDetail, {
          requirements: specification.requirements.length,
          architectureFile: "ARCHITECTURE.md",
        });
      });
    } catch (error) {
      await this.fail(buildId, error);
    } finally {
      this.running.delete(runKey);
    }
  }

  async importStitchDesignZip(buildId: string, buffer: Buffer): Promise<BuildView> {
    const current = this.get(buildId);
    if(current.specification?.crud && !current.specification.crud.site) throw new ApiError(422, 'CRUD_DESIGN_UNSUPPORTED', 'The local CRUD builder uses its built-in record forms.');
    if (current.status !== "awaiting_confirmation" || !current.specification) throw new ApiError(409, "INVALID_BUILD_STATE", "Import a Stitch ZIP while this build is waiting for confirmation.");
    const design = await importStitchZip(buffer);
    await this.store.mutate((state) => {
      const build = state.builds[buildId];
      if (build.status !== "awaiting_confirmation") throw new ApiError(409, "INVALID_BUILD_STATE", "Build state changed during import. No design was replaced.");
      state.specifications[build.specificationId!].stitchDesign = design;
      build.error = undefined;
      build.stageDetail = `Stitch ZIP imported (${design.pageCount} page(s)). Confirm to generate from this design; no source has been generated.`;
      build.updatedAt = now();
      this.pushEvent(state.events[buildId], buildId, "build.awaiting_confirmation", build.stageDetail);
    });
    return this.get(buildId);
  }

  async confirm(buildId: string): Promise<BuildView> {
    const current = this.get(buildId);
    if (current.status === "completed") return current;
    if (current.status !== "awaiting_confirmation" || !current.specification) {
      throw new ApiError(409, "INVALID_BUILD_STATE", "Requirements can only be confirmed after the architecture proposal is ready.");
    }
    if (!current.specification.crud) this.assertCapacity();
    const confirmedAt = now();
    await this.store.mutate((database) => {
      const build = database.builds[buildId];
      const specification = database.specifications[build.specificationId!];
      specification.status = "approved";
      specification.confirmedAt = confirmedAt;
      build.confirmedAt = confirmedAt;
      build.status = "generating";
      build.error = undefined;
      build.stageDetail = "Requirements confirmed. Starting frontend and backend generation.";
      build.updatedAt = confirmedAt;
      const project = database.projects[build.projectId];
      project.status = "building";
      project.updatedAt = confirmedAt;
      this.pushEvent(database.events[buildId], buildId, "build.confirmed", build.stageDetail, { specificationId: specification.id });
    });
    void this.execute(buildId);
    return this.get(buildId);
  }

  partialFrontend(buildId:string){
    const build=this.get(buildId);
    if(!build.specification)throw new ApiError(409,'SPECIFICATION_REQUIRED','A specification is required.');
    const files=(this.store.read().files[buildId]??[]).filter(file=>file.path.startsWith('frontend/')||file.path==='package.json');
    return [...files,...createFrontendSupportFiles(build.specification).filter(file=>!files.some(existing=>existing.path===file.path)).map(file=>({...file,digest:digest(file.content)}))];
  }

  async checkpoints(buildId:string){
    const build=this.get(buildId);
    const files=this.store.read().files[buildId]??[];
    const hash=graphifyHash(files);let graph=this.checkpointGraphs.get(buildId);
    if(files.length&&graph?.sourceHash!==hash){
      graph={status:'warning',message:'Indexing saved source locally; files and Resume remain available.',sourceHash:hash};this.checkpointGraphs.set(buildId,graph);
      void this.workspace.graphify.ensure(build.projectId,`checkpoint-${buildId}`,files).then(result=>{if(this.checkpointGraphs.get(buildId)?.sourceHash===result.sourceHash)this.checkpointGraphs.set(buildId,result);}).catch(()=>{});
    }
    return {files,stage:build.stageDetail,error:build.error,validation:'incomplete' as const,
      graph:graph?{status:graph.status,message:graph.message,nodes:graph.nodes,edges:graph.edges}:undefined,
      resume:{savedFiles:files.length,nextStage:files.some(file=>file.path.startsWith('backend/'))?'Resume backend generation and final validation':files.length?'Resume frontend checkpoints, then backend and validation':'Start implementation from approved requirements',estimatedCostUsd:null,notice:'Exact remaining cost is unavailable. Resume may make provider calls; the configured spending guard still applies. Matching cached files are reused; changed dependencies can require regeneration.'}};
  }

  async retry(buildId:string):Promise<BuildView>{
    const current=this.get(buildId);
    // A proposal that failed or was interrupted before approval is re-planned from
    // its saved prompt; nothing was generated yet, so no source can be lost.
    if(current.status==='failed'&&current.specification?.status!=='approved'&&!this.running.has(`prepare:${buildId}`)&&current.project.originalPrompt){
      const prompt=current.project.originalPrompt;
      await this.store.mutate(database=>{
        const build=database.builds[buildId];
        build.status='queued';build.error=undefined;build.stageDetail='Retry requested. Re-planning the saved prompt; no source has been generated.';build.updatedAt=now();
        database.projects[build.projectId].status='planning';
        this.pushEvent(database.events[buildId],buildId,'build.retry.requested',build.stageDetail);
      });
      void this.prepare(buildId,prompt,current.specification?.mcpReferences);
      return this.get(buildId);
    }
    if(current.status!=='failed'||current.specification?.status!=='approved'||this.running.has(`execute:${buildId}`))throw new ApiError(409,'INVALID_BUILD_STATE','Only a failed, explicitly approved build can be resumed.');
    if(!current.specification.crud)this.assertCapacity();
    await this.store.mutate(database=>{
      const build=database.builds[buildId];
      build.status='generating';
      build.error=undefined;
      build.stageDetail='Retry requested. Reusing approved architecture, Stitch design and matching source checkpoints.';
      build.updatedAt=now();
      database.projects[build.projectId].status='building';
      for(const taskId of build.taskIds){
        const task=database.tasks[taskId];task.status='ready';
        if(task.role==='implementation')task.allowedPaths=[...new Set([...task.allowedPaths,'postcss.config.cjs','tailwind.config.cjs'])];
      }
      this.pushEvent(database.events[buildId],buildId,'build.retry.requested',build.stageDetail);
    });
    void this.execute(buildId);
    return this.get(buildId);
  }

  /**
   * The saved files of a resumed build whose last paid repair changed them, when they pass
   * verification as they are. Generating again would restore the provider's cached originals
   * and pay for the same repair a second time. Checking is local; when the files do not
   * pass, the build continues through generation as before.
   */
  private async verifiedRepair(buildId: string, specification: MasterSpecification): Promise<GeneratedFile[] | undefined> {
    const state = this.store.read();
    const build = state.builds[buildId], saved = state.files[buildId];
    if (specification.generator?.mode === "deterministic" || !saved?.length || !build.repairs?.some((repair) => repair.modifiedFiles.length > 0)) return undefined;
    await this.workspace.assertValidatorReady();
    await this.stage(buildId, "generating", "Checking the saved, repaired files before requesting anything from the model.");
    const files = structuredClone(saved);
    if ((await this.workspace.verifyGenerated(files))?.status !== "passed") return undefined;
    await this.stage(buildId, "generating", "The saved, repaired files pass verification. No model request is needed.");
    return files;
  }

  private async execute(buildId: string): Promise<void> {
    const runKey = `execute:${buildId}`;
    if (this.running.has(runKey)) return;
    this.running.add(runKey);
    try {
      const initial = this.get(buildId);
      let specification = initial.specification;
      if (!specification || specification.status !== "approved") {
        throw new ApiError(409, "SPECIFICATION_NOT_CONFIRMED", "Frontend and backend generation requires an approved specification.");
      }
      const database = this.store.read();
      if (this.stitchDesigner && (!specification.crud || specification.crud.site) && !specification.stitchDesign) {
        await this.stage(buildId, "generating", "Designing the approved product in Google Stitch before source generation.");
        const design = await this.stitchDesigner.design(specification, async (checkpoint) => {
          await this.store.mutate((state) => { state.specifications[specification!.id].stitchRequest = checkpoint; });
        });
        specification = { ...specification, stitchDesign: design };
        await this.store.mutate((state) => { state.specifications[specification!.id].stitchDesign = design; });
        await this.stage(buildId, "generating", "Stitch design saved. Starting implementation from the approved requirements and design reference.");
      }
      const tasks = initial.taskIds.map((taskId) => database.tasks[taskId]).filter((task): task is AgentTask => Boolean(task));
      if (tasks.length === 0) throw new ApiError(500, "TASK_PLAN_INVALID", "Approved task plan is missing.");

      await this.stage(buildId, "generating", specification.crud ? "Generating the approved record forms and persistent SQLite API." : specification.generator?.mode !== "deterministic"
        ? `${specification.generator?.provider ?? "AI"} is generating the approved React frontend and contract-matched Python backend.`
        : "Generating a secure prompt-specific application with the deterministic local fallback.");
      let files: GeneratedFile[], repeated = false;
      const verified = specification.crud ? undefined : await this.verifiedRepair(buildId, specification);
      if (specification.crud) {
        files = crudFiles(specification);
      } else if (verified) {
        files = verified;
      } else if (this.generationProvider && specification.generator?.mode !== "deterministic") {
        await this.workspace.assertValidatorReady();
        let repaired = false;
        const provider = this.generationProvider;
        const progress = async (detail: string) => { await this.stage(buildId, "generating", detail); };
        const checkpoint = async (accepted: GeneratedFile[]) => {
            const requirements=new Set(specification!.requirements.map(item=>item.id));
            if(accepted.length>40||new Set(accepted.map(file=>file.path)).size!==accepted.length||accepted.some(file=>safePath(file.path)!==file.path||/(^|\/)(?:\.env|node_modules|\.git|credentials|secrets)(?:[./]|$)/i.test(file.path)||!file.content.trim()||file.content.length>180000||file.digest!==digest(file.content)||!file.requirementIds.length||!file.requirementIds.every(value=>requirements.has(value))))throw new ApiError(422,'CHECKPOINT_INVALID','Rejected unsafe checkpoint. Earlier saved files remain available.');
            await this.store.mutate(state=>{
              const build=state.builds[buildId];
              if(build.status!=='generating'||build.specificationId!==specification!.id)throw new ApiError(409,'CHECKPOINT_STALE','The build changed; this checkpoint was not applied.');
              const merged=new Map((state.files[buildId]??[]).map(file=>[file.path,file]));
              for(const file of accepted)merged.set(file.path,file);
              state.files[buildId]=[...merged.values()];build.filePaths=[...merged.keys()];build.updatedAt=now();
            }).catch(()=>{throw new ApiError(503,'CHECKPOINT_WRITE_FAILED','Saved progress could not be written. Generation stopped before requesting more files; previous saved source remains available.');});
        };
        // Every generation pass (initial, repair, redesign) reports progress, saves
        // accepted files and is metered, so a repair never loses or re-buys work
        // that the provider checkpoint cache already holds.
        const staged = Boolean((provider as { staged?: boolean }).staged);
        const generate = async (input: MasterSpecification) => {
          for (let continued = 0;; continued++) {
            try { return await this.metered(buildId, () => provider.generate(input, progress, checkpoint)); }
            catch (error) {
              // Every accepted file is saved, so continuing asks only for the file whose answers
              // stayed unusable, once more from the start. Anything else needs the user.
              if (!(provider as { continuesFromSavedFiles?: boolean }).continuesFromSavedFiles || continued === MAX_AUTOMATIC_CONTINUATIONS || !["invalid_output", "truncated", "safety"].includes(classifyApiError(error))) throw error;
              await this.stage(buildId, "generating", `One file could not be corrected (${error instanceof ApiError ? error.message.slice(0, 160) : "unknown reason"}). Continuing from the ${this.get(buildId).filePaths.length} saved files.`);
            }
          }
        };
        try {
          files = await generate(specification);
        } catch (error) {
          // Staged providers already retried the rejected file once and kept every
          // accepted file; regenerating the whole application would re-buy them all.
          // The build fails as resumable and Resume continues from the checkpoint.
          if(provider.id==='openai'||staged)throw error;
          if (!(error instanceof ApiError) || error.status !== 422 || !error.code.startsWith("MODEL_")) throw error;
          repaired = true;
          await this.stage(buildId, "generating", `Repairing invalid model output: ${error.message}`);
          files = await generate({
            ...specification,
            designContext: {
              seed: specification.designContext?.seed ?? specification.projectId,
              recentCompositions: specification.designContext?.recentCompositions ?? [],
              revisionFeedback: `Validation rejected the previous output (${error.code}): ${error.message}. Correct this in the complete application; preserve all approved requirements and design constraints.`,
            },
          });
        }
        const previousLayouts = () => {
          const state = this.store.read();
          return Object.values(state.projects)
            .filter((project) => project.id !== specification.projectId && project.currentVersionId)
            .slice(-12)
            .map((project) => state.versionFiles[project.currentVersionId!] ?? []);
        };
        // A staged build would have to buy every file again for a new layout. Its app is complete and
        // was written for this specification, so the similarity is reported as a review note instead.
        repeated = repeatedLayout(files, previousLayouts());
        if (repeated && !staged) {
          if (repaired) throw new ApiError(422, "REPEATED_LAYOUT", "The repaired output repeats an existing layout. The generation repair limit was reached; no template was substituted.");
          await this.stage(buildId, "generating", "Repeated layout detected. Requesting a new composition from the approved architecture.");
          files = await generate({
            ...specification,
            designContext: {
              seed: specification.designContext?.seed ?? specification.projectId,
              recentCompositions: specification.designContext?.recentCompositions ?? [],
              revisionFeedback: "Rejected: preview repeats an existing project's HTML composition. Redesign the information hierarchy and section composition while preserving the approved customer requirements. Update the React implementation and preview together.",
            },
          });
          if (repeatedLayout(files, previousLayouts())) {
            throw new ApiError(422, "REPEATED_LAYOUT", "The model repeated an existing layout after a redesign attempt. No template was substituted. Please retry generation.");
          }
        }
      } else {
        if (specification.generator?.mode === "ai" || specification.generator?.mode === "gemini") {
          throw new ApiError(503, "PROVIDER_UNAVAILABLE", "The approved AI provider is unavailable. Restore the API configuration before generating.");
        }
        if (!this.legacyTemplates) throw new ApiError(422, 'LEGACY_PROPOSAL', 'This is a legacy template proposal. Start a new CRUD project with the fields to store.');
        files = generateDeterministicFiles(specification);
      }
      const plannedTask = tasks.find((task) => task.role === "implementation");
      if (!plannedTask) throw new ApiError(500, "TASK_PLAN_INVALID", "Implementation task is missing.");
      // Builds planned before the file budget followed the page count stored a budget that
      // is too small for five or more approved pages; resuming them must be able to finish.
      const implementationTask = { ...plannedTask, changeBudget: { ...plannedTask.changeBudget, maxFiles: Math.max(plannedTask.changeBudget.maxFiles, implementationFileBudget(specification)) } };
      enforceImplementationTask(implementationTask, files);
      await this.store.mutate((database) => {
        database.files[buildId] = files;
        database.builds[buildId].filePaths = files.map((file) => file.path);
        database.builds[buildId].stageDetail = `${files.length} scoped files generated with complete file digests.`;
        for (const taskId of database.builds[buildId].taskIds) {
          if (["engineering_planner", "implementation"].includes(database.tasks[taskId].role)) database.tasks[taskId].status = "completed";
        }
      });
      await this.completeStage(buildId);

      await this.stage(buildId, "reviewing", "Running an independent scope, simplicity, and traceability review.");
      const findings = review(specification, implementationTask, files);
      if (repeated) findings.push({ id: id("finding"), severity: "warning", message: "The static preview has the same page structure as an earlier project." });
      if (findings.some((finding) => finding.severity === "error")) throw new ApiError(422, "REVIEW_FAILED", "Independent engineering review found blocking issues.");
      await this.store.mutate((database) => {
        database.builds[buildId].reviewFindings = findings;
        for (const taskId of database.builds[buildId].taskIds) if (database.tasks[taskId].role === "engineering_reviewer") database.tasks[taskId].status = "completed";
        database.builds[buildId].stageDetail = "Independent engineering review passed without blocking findings.";
      });
      await this.completeStage(buildId);

      await this.stage(buildId, "validating", "Validating paths, security boundary, tests, provenance, and requirement coverage.");
      const runChecks = async (candidate: GeneratedFile[]) => {
        // Accepted files can still disagree with each other; this used to end the build without a repair.
        const assembled = !specification!.crud && (this.generationProvider as { continuesFromSavedFiles?: boolean } | undefined)?.continuesFromSavedFiles ? applicationIssue(candidate, specification!) : Promise.resolve(undefined);
        assembled.catch(() => undefined);
        const result = specification!.crud ? await verifyCrudFiles(specification!, candidate) : validate(specification!, candidate, findings);
        const run = specification!.crud ? result.at(-1) : specification!.generator?.mode !== 'deterministic' ? await this.workspace.verifyGenerated(candidate) : undefined;
        if (specification!.generator?.mode !== 'deterministic' && !run) throw new ApiError(503, 'VALIDATOR_UNAVAILABLE', 'Full-stack verification is unavailable. Restore the runtime verifier and retry this build.');
        if (run && !specification!.crud) result.push(run);
        const issue = await assembled;
        if (issue) result.push({ id: id("check"), name: "Complete application source", status: "failed", evidence: issue });
        return { checks: result, execution: run };
      };
      let { checks, execution } = await runChecks(files);
      // Validation-driven targeted repair: the exact failing evidence and only the
      // affected files go to the editor; the build keeps its last generated files
      // if every attempt fails. Deterministic and CRUD builds are never sent to a model.
      const maxRepairs = this.options.maxRepairAttempts ?? 3;
      const failure = (): ValidationCheck | undefined => {
        const failed = checks.filter((check) => check.status === 'failed');
        return failed.length > 1 ? { ...failed[0], evidence: failed.map((check) => `${check.name}: ${check.evidence}`).join('\n\n') } : failed[0];
      };
      const repairable = !specification.crud && specification.generator?.mode !== 'deterministic' && Boolean(this.generationProvider?.edit);
      let unfixed: string[] | undefined, unusable: UnusableRepair | undefined;
      // The same failure gets maxRepairs changes. A change that leads to a different failure is
      // progress and starts that count again, within twice as many requests in total. An answer
      // that changes nothing is replied to; it does not use up a change, but only a few are paid for.
      for (let attempt = 1, repeats = 0, silent = 0; repairable && repeats < maxRepairs && attempt <= maxRepairs * 2 + 1 && silent < MAX_UNUSABLE_REPAIRS; attempt++) {
        const failed = failure();
        if (!failed) break;
        await this.workspace.assertValidatorReady();
        await this.store.mutate((database) => { database.builds[buildId].validationChecks = checks; });
        await this.stage(buildId, "validating", `${failed.name} failed. Targeted repair ${attempt}: sending the failing evidence and the affected files.`);
        const repaired = await this.repairOnce(buildId, specification, files, failed, { attempt, maxAttempts: Math.max(maxRepairs, attempt), last: silent + 1 === MAX_UNUSABLE_REPAIRS || attempt === maxRepairs * 2 + 1, contractCorrection: repeats > 0 }, implementationTask, unfixed, unusable);
        // Only the provider itself can stop the repairs (its key, its budget, no connection).
        if (!repaired) break;
        // The change did not fit the files, or the editor asked something. The next request answers that.
        if ("reason" in repaired) { unusable = repaired; silent++; continue; }
        unusable = undefined; silent = 0;
        files = repaired.files;
        ({ checks, execution } = await runChecks(files));
        const next = failure(), same = Boolean(next && next.name === failed.name && sameFailure(next.evidence, failed.evidence));
        repeats = same ? repeats + 1 : 0;
        unfixed = same ? repaired.modifiedFiles : undefined;
        if (unfixed) await this.store.mutate((database) => {
          const record = database.builds[buildId].repairs?.at(-1);
          if (record?.attempt === attempt) Object.assign(record, { status: "failed", message: `Changed ${repaired.modifiedFiles.join(", ")}, but ${failed.name} still fails with the same evidence.` });
        });
      }
      if(checks.some(check => check.status === 'failed')){
        await this.store.mutate(database=>{database.builds[buildId].validationChecks=checks;});
        const stopped = failure()!;
        throw new ApiError(422,'FULL_STACK_VERIFICATION_FAILED',failureSummary(stopped.name,stopped.evidence));
      }
      await this.store.mutate((database) => {
        database.builds[buildId].validationChecks = checks;
        for (const taskId of database.builds[buildId].taskIds) if (database.tasks[taskId].role === "validator") database.tasks[taskId].status = "completed";
        database.builds[buildId].stageDetail = `${checks.length} deterministic validation checks passed.`;
      });
      await this.completeStage(buildId);

      const current = this.get(buildId);
      const graph = buildGraph(current.project, current, specification, tasks, files, checks);
      const versionId = id("version");
      await this.workspace.graphify.ensure(current.project.id, versionId, files).catch(() => {});
      await this.store.mutate((database) => {
        database.graphs[graph.id] = graph;
        const build = database.builds[buildId];
        build.status = "completed";
        build.currentStageIndex = stageIndexes.completed;
        build.stageDetail = specification.crud ? execution!.evidence + ' Start live preview to use the app.' : execution?`Source and isolated execution checks passed; browser workflows still require testing. ${graph.nodes.length} graph nodes synchronized.`:`Source generated; static checks passed. Runtime and browser workflows remain unverified. ${graph.nodes.length} graph nodes synchronized.`;
        build.graphSnapshotId = graph.id;
        build.completedAt = now();
        build.updatedAt = now();
        build.stages.push({ index: stageIndexes.completed, key: "completed", label: "Graph synchronized", detail: build.stageDetail, startedAt: now(), completedAt: now() });
        const project = database.projects[build.projectId];
        database.versions[versionId] = {
          id: versionId,
          projectId: project.id,
          buildId,
          versionNumber: 1,
          label: "Initial generation",
          editPrompt: specification.prompt,
          modifiedFiles: files.map((file) => file.path),
          validationStatus: specification.generator?.mode!=='deterministic'&&!execution?"pending":"passed",
          validationSourceHash: execution?versionSourceHash(files):undefined,
          validationChecks: checks,
          createdAt: now(),
        };
        database.versionFiles[versionId] = files;
        project.status = "ready";
        project.originalPrompt = specification.prompt;
        project.currentVersionId = versionId;
        project.currentVersionNumber = 1;
        project.currentGraphSnapshotId = graph.id;
        project.updatedAt = now();
        this.pushEvent(database.events[buildId], buildId, "build.completed", build.stageDetail, { graphNodes: graph.nodes.length, checks: checks.length });
      });
    } catch (error) {
      await this.fail(buildId, error);
    } finally {
      this.running.delete(runKey);
    }
  }

  /** One targeted repair request: the repaired files, why the answer changed nothing, or undefined when the provider cannot continue. */
  private async repairOnce(buildId: string, specification: MasterSpecification, files: GeneratedFile[], failed: ValidationCheck, plan: { attempt: number; maxAttempts: number; last: boolean; contractCorrection: boolean }, implementationTask: AgentTask, unfixed?: string[], unusable?: UnusableRepair): Promise<{ files: GeneratedFile[]; modifiedFiles: string[] } | UnusableRepair | undefined> {
    const provider = this.generationProvider!, { attempt } = plan;
    // Includes the files the editor asked for in the previous attempt.
    const paths = affectedPaths([failed.evidence, unusable?.reason ?? ""].join("\n"), files);
    const contract = files.find((file) => file.path === CONTRACT)?.content;
    const contractCorrection = plan.contractCorrection && Boolean(contract) && failed.evidence.includes("Independent value assertion failed");
    const prompt = repairPrompt(failed, paths, attempt, plan.maxAttempts, unfixed, unusable?.reason, { question: unusable?.question, contractCorrection });
    const record = async (status: RepairAttempt["status"], message: string, modifiedFiles: string[] = []) => {
      await this.store.mutate((database) => {
        const build = database.builds[buildId];
        (build.repairs ??= []).push({ attempt, check: failed.name, evidence: failed.evidence.slice(0, 1_600), modifiedFiles, status, message: message.slice(0, 800), at: now() });
      });
    };
    try {
      const context = { status: "ready" as const, ...(paths.length ? repairContext(files, paths) : selectEditContext(files, prompt)) };
      const patch = await this.metered(buildId, () => provider.edit!(specification, { prompt, files, context }));
      const candidate = applyEditPatch(files, patch, specification.requirements.map((requirement) => requirement.id), contractCorrection ? [CONTRACT] : []);
      enforceImplementationTask(implementationTask, candidate.files);
      const corrected = candidate.modifiedFiles.includes(CONTRACT);
      const refused = corrected ? scenarioCorrectionIssue(contract!, candidate.files.find((file) => file.path === CONTRACT)!.content, failed.evidence) : undefined;
      if (refused) throw new ApiError(422, "EDIT_INVALID_PATCH", `${refused} No file changed.`);
      const broken = await newSourceIssues(files, candidate.files, candidate.modifiedFiles);
      if (broken.length) throw new ApiError(422, "EDIT_BREAKS_SOURCE", `The change was refused because it would break the source: ${broken.slice(0, 3).join("; ").slice(0, 400)}. No file changed.`);
      await this.store.mutate((database) => {
        const build = database.builds[buildId];
        database.files[buildId] = candidate.files;
        build.filePaths = candidate.files.map((file) => file.path);
        // Never silent: the user is told that a test expectation, not the application, was changed.
        if (corrected) build.reviewFindings.push({ id: id("finding"), severity: "warning", message: `An expected value in an API scenario contradicted its own requests and was corrected. Check this result by hand: ${failed.evidence.replace(/\s+/g, " ").slice(0, 300)}` });
      });
      await record("repaired", `Changed ${candidate.modifiedFiles.join(", ")}; re-running validation.`, candidate.modifiedFiles);
      return candidate;
    } catch (error) {
      // A spent budget stops repairs immediately.
      if (error instanceof ApiError && error.code === "GENERATION_BUDGET_EXCEEDED") { await record("failed", error.message); throw error; }
      const reason = error instanceof Error ? error.message : "Repair failed.";
      const answered = error instanceof ApiError && (/^EDIT_|^CHANGE_BUDGET_EXCEEDED$|^PATH_SCOPE_VIOLATION$/.test(error.code) && error.code !== "EDIT_PROVIDER_FAILED" || ["invalid_output", "truncated", "safety"].includes(classifyApiError(error)));
      if (!answered) { await record("no_change", `${reason} No file changed.`); return undefined; }
      await record("no_change", plan.last ? `${reason} No file changed. The same failure was sent ${MAX_UNUSABLE_REPAIRS} times without a usable repair, so it is not paid for again.` : `${reason} The next request answers this.`);
      return { reason, question: error.code === "EDIT_NEEDS_CONTEXT" };
    }
  }

  private async fail(buildId: string, error: unknown): Promise<void> {
    const partial = this.store.read().files[buildId];
    if (partial?.length) await this.workspace.graphify.ensure(this.get(buildId).projectId, `checkpoint-${buildId}`, partial).catch(() => {});
    const code = error instanceof ApiError ? error.code : "BUILD_FAILED";
    const message = error instanceof Error ? error.message : "Build failed unexpectedly.";
    const kind = classifyApiError(error);
    await this.store.mutate((database) => {
      const build = database.builds[buildId];
      if (!build) return;
      build.status = code.startsWith("STITCH_") ? "awaiting_confirmation" : "failed";
      // Saved files and the approved specification are kept; Resume continues from them.
      const resumable = build.status === "failed" && kind !== "auth" && kind !== "permission" && kind !== "model_not_found";
      const action = actionFor(kind, "The provider") || (code === "GENERATION_BUDGET_EXCEEDED" ? "Raise FORGEWEB_MAX_OUTPUT_TOKENS_PER_BUILD, restart the server and resume." : undefined);
      build.error = { code, message, kind, ...(action ? { action } : {}), resumable };
      build.stageDetail = message;
      build.updatedAt = now();
      database.projects[build.projectId].status = code.startsWith("STITCH_") ? "awaiting_confirmation" : "failed";
      this.pushEvent(database.events[buildId], buildId, "build.failed", message, { code });
    });
  }

  private async stage(buildId: string, status: Exclude<BuildStatus, "queued" | "awaiting_confirmation" | "completed" | "failed" | "needs_context">, detail: string): Promise<void> {
    await delay(this.stageDelayMs);
    await this.store.mutate((database) => {
      const build = database.builds[buildId];
      build.status = status;
      build.currentStageIndex = stageIndexes[status];
      build.stageDetail = detail;
      build.updatedAt = now();
      build.stages.push({ index: stageIndexes[status], key: status, label: status[0].toUpperCase() + status.slice(1), detail, startedAt: now() });
      this.pushEvent(database.events[buildId], buildId, "build.stage.started", detail, { stage: status, stageIndex: stageIndexes[status] });
    });
  }

  private async completeStage(buildId: string): Promise<void> {
    await this.store.mutate((database) => {
      const build = database.builds[buildId];
      const current = [...build.stages].reverse().find((stage) => stage.index === build.currentStageIndex && !stage.completedAt);
      if (current) current.completedAt = now();
      this.pushEvent(database.events[buildId], buildId, "build.stage.completed", build.stageDetail, { stageIndex: build.currentStageIndex });
    });
  }

  private pushEvent(events: BuildEvent[], buildId: string, type: BuildEvent["type"], message: string, data?: BuildEvent["data"]): void {
    events.push({ id: id("event"), buildId, type, message, timestamp: now(), data });
  }
}
