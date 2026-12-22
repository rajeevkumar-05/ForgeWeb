import type { GeneratedFile, ValidationCheck } from "../domain.ts";
import { validatePythonModuleLinks } from "../python-validation.ts";
import { frontendSourceIssues } from "./frontend-quality.ts";

/**
 * Maps validator evidence (tsc/Vite paths, Python tracebacks, pytest node IDs,
 * container paths such as /app/backend/app/main.py) to generated project files.
 */
export function affectedPaths(evidence: string, files: GeneratedFile[]): string[] {
  const known = new Set(files.map((file) => file.path));
  const found = new Set<string>();
  const normalized = evidence.replaceAll("\\", "/");
  for (const match of normalized.matchAll(/(?:\/app\/)?((?:frontend|backend|shared)\/[\w./-]+\.(?:tsx?|jsx?|py|css|html|json))/g)) {
    const path = match[1];
    if (known.has(path)) found.add(path);
    // Container paths are rooted at /app/backend with PYTHONPATH=backend, so
    // "app/main.py" in a traceback is backend/app/main.py.
  }
  for (const match of normalized.matchAll(/(?:^|[\s"'(])(app\/[\w./-]+\.py)/g)) {
    const path = `backend/${match[1]}`;
    if (known.has(path)) found.add(path);
  }
  for (const match of normalized.matchAll(/(?:^|[\s"'(])(src\/[\w./-]+\.(?:tsx?|jsx?|css))/g)) {
    const path = `frontend/${match[1]}`;
    if (known.has(path)) found.add(path);
  }
  // A canonical-contract mismatch names an API path, not a file. The cause is a
  // backend model declared or referenced outside generated_contracts.py, so the
  // repair targets the contract and route modules instead of no file at all.
  if (!found.size && /canonical binding|Response model disagrees|Request model disagrees/i.test(normalized)) {
    for (const path of ["backend/app/schemas/contracts.py", "backend/app/api/routes.py"]) if (known.has(path)) found.add(path);
  }
  // An error raised inside a library names no generated file. The backend's own code causes it.
  if (!found.size && /Traceback \(most recent call last\)|^E {2,}\S/m.test(normalized)) {
    for (const path of ["backend/app/services/application_service.py", "backend/app/api/routes.py", "backend/app/models/domain.py", "backend/app/main.py"]) if (known.has(path)) found.add(path);
  }
  return [...found].slice(0, 8);
}

const BACKEND = ["app/schemas/generated_contracts.py", "app/schemas/contracts.py", "app/models/domain.py", "app/services/application_service.py", "app/api/routes.py", "app/main.py"].map((path) => `backend/${path}`);
const FRONTEND = ["contracts.ts", "api.ts", "view-contract.ts"].map((name) => `frontend/src/lib/${name}`);

/** The affected files and the modules they work with. All of them are sent whole. */
export function repairSourcePaths(paths: string[], files: GeneratedFile[]): string[] {
  const known = new Set(files.map((file) => file.path));
  const related = [...(paths.some((path) => path.startsWith("backend/")) ? BACKEND : []), ...(paths.some((path) => /^frontend\/src\/.*\.tsx?$/.test(path)) ? FRONTEND : [])];
  return [...new Set([...paths, ...related])].filter((path) => known.has(path));
}

/** What a change broke: problems the files did not have before it. */
export async function newSourceIssues(before: GeneratedFile[], after: GeneratedFile[], modified: string[]): Promise<string[]> {
  const python = modified.some((path) => path.endsWith(".py")), frontend = modified.some((path) => path.startsWith("frontend/") || path === "package.json");
  const issues = async (files: GeneratedFile[]) => {
    const links = python ? await validatePythonModuleLinks(files) : undefined;
    return [...(links?.status === "failed" ? links.evidence.split("; ") : []), ...(frontend ? frontendSourceIssues(files) : [])];
  };
  const found = await issues(after);
  if (!found.length) return [];
  // The change moves lines, so line numbers do not make an old problem a new one.
  const plain = (issue: string) => issue.replace(/:\d+/g, ""), known = new Set((await issues(before)).map(plain));
  return found.filter((issue) => !known.has(plain(issue)));
}

/**
 * A focused repair instruction. Only the failing evidence and the affected paths
 * are named; the editor receives bounded source context for those files instead
 * of the whole application, and returns exact replacements.
 */
export function repairPrompt(check: ValidationCheck, paths: string[], attempt: number, maxAttempts: number, unfixed?: string[], unusable?: string): string {
  return [
    `Repair the generated application so this failed validation passes (attempt ${attempt} of ${maxAttempts}).`,
    `Failed check: ${check.name}.`,
    ...(unfixed?.length ? [`The previous repair attempt changed ${unfixed.join(", ")}, but this check still fails with exactly the same evidence. Do not repeat that change; find the actual cause.`] : []),
    ...(unusable ? [`The previous repair could not be applied: ${unusable} Copy every \`before\` text exactly from the current file, long enough to occur only once.`] : []),
    `Exact validator evidence:\n${check.evidence.slice(0, 3_000)}`,
    ...(/canonical binding|model disagrees/i.test(check.evidence) ? ["The API contract differs from shared/application-schema.json. Delete any class in contracts.py that duplicates a model in app.schemas.generated_contracts, import those models from app.schemas.generated_contracts instead, and use them for every request annotation and response_model."] : []),
    paths.length ? `Affected files (edit only these unless a direct import requires otherwise): ${paths.join(", ")}` : "The evidence names no file; make the smallest change in the files that cause this failure.",
    "Fix the root cause with the smallest correct change. Do not remove features, tests, validation or security checks to make the check pass, and do not add new dependencies. If the frontend source changes, update frontend/preview.html only when its visible behavior changes.",
  ].join("\n\n");
}
