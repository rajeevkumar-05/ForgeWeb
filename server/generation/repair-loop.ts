import type { GeneratedFile, ValidationCheck } from "../domain.ts";
import { posix } from "node:path";
import { pythonCheckerUnavailable, validatePythonModuleLinks } from "../python-validation.ts";
import { frontendSourceIssues } from "./frontend-quality.ts";

/** The API contract with its test scenarios, and the files ForgeWeb derives from it. */
export const CONTRACT = "shared/application-schema.json";
const BINDINGS = ["frontend/src/lib/contracts.ts", "backend/app/schemas/generated_contracts.py"];

/**
 * Maps validator evidence (tsc/Vite paths, Python tracebacks, pytest node IDs,
 * container paths such as /app/backend/app/main.py) to generated project files.
 */
export function affectedPaths(evidence: string, files: GeneratedFile[]): string[] {
  // The contract and its bindings are never the file to repair; naming them must not hide the ones that are.
  const known = new Set(files.map((file) => file.path).filter((path) => ![CONTRACT, ...BINDINGS].includes(path)));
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
  if (!found.size && /Traceback \(most recent call last\)|^E {2,}\S|The backend check did not finish/m.test(normalized)) {
    for (const path of ["backend/app/services/application_service.py", "backend/app/api/routes.py", "backend/app/models/domain.py", "backend/app/main.py"]) if (known.has(path)) found.add(path);
  }
  return [...found].slice(0, 8);
}

const BACKEND = [CONTRACT, ...["app/services/application_service.py", "app/api/routes.py", "app/models/domain.py", "app/schemas/contracts.py", "app/schemas/generated_contracts.py", "app/repositories/application_repository.py", "app/main.py"].map((path) => `backend/${path}`)];
const FRONTEND = ["contracts.ts", "api.ts", "view-contract.ts"].map((name) => `frontend/src/lib/${name}`);

const REPAIR_CONTEXT_CHARACTERS = 160_000;
/** Files a React module imports by a relative path. */
function importedFiles(path: string, files: GeneratedFile[]): string[] {
  const source = files.find((file) => file.path === path)?.content ?? "", known = new Set(files.map((file) => file.path));
  return [...source.matchAll(/(?:from|import)\s*["'](\.{1,2}\/[^"']+)["']/g)].flatMap((match) => {
    const base = posix.normalize(posix.join(posix.dirname(path), match[1]));
    return [base, `${base}.tsx`, `${base}.ts`, base.replace(/\.jsx?$/, ".tsx"), base.replace(/\.jsx?$/, ".ts"), `${base}/index.tsx`, `${base}/index.ts`].filter((candidate) => known.has(candidate)).slice(0, 1);
  });
}

/** The affected files and the modules they work with. All of them are sent whole. */
export function repairSourcePaths(paths: string[], files: GeneratedFile[]): string[] {
  const known = new Set(files.map((file) => file.path));
  const related = [...(paths.some((path) => path.startsWith("backend/")) ? BACKEND : []), ...(paths.some((path) => /^frontend\/src\/.*\.tsx?$/.test(path)) ? [...FRONTEND, ...paths.flatMap((path) => importedFiles(path, files))] : [])];
  return [...new Set([...paths, ...related])].filter((path) => known.has(path));
}

/** Whole files only: an editor that sees half a file writes the other half again. */
export function repairContext(files: GeneratedFile[], paths: string[]): { paths: string[]; snippets: Array<{ path: string; content: string }> } {
  const snippets: Array<{ path: string; content: string }> = [];
  let remaining = REPAIR_CONTEXT_CHARACTERS;
  for (const path of repairSourcePaths(paths, files)) {
    const file = files.find((item) => item.path === path)!;
    if (file.content.length > remaining && snippets.length) continue;
    snippets.push({ path, content: file.content });
    remaining -= file.content.length;
  }
  return { paths: snippets.map((snippet) => snippet.path), snippets };
}

/** Failures that differ only in generated IDs, times and counts are the same failure. */
export const sameFailure = (left: string, right: string): boolean => {
  const plain = (text: string) => text.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, "#").replace(/\d+/g, "#");
  return plain(left) === plain(right);
};

type Scenario = { name: string; steps: Array<{ body?: unknown; assertions: Array<{ pointer: string; equals?: unknown }> }> };
/**
 * The contract's scenarios are written by a model too, and one of them can expect a number or
 * a text that its own requests contradict. No change to the application fixes that. An editor
 * may then correct that single expected value, and nothing else. Returns why a change is refused.
 */
export function scenarioCorrectionIssue(before: string, after: string, evidence: string): string | undefined {
  let old: { workflows: Scenario[] }, changed: { workflows: Scenario[] };
  try { old = JSON.parse(before); changed = JSON.parse(after); } catch { return "The contract must stay valid JSON."; }
  const corrected: string[] = [];
  for (const [index, scenario] of old.workflows.entries()) for (const [position, step] of scenario.steps.entries()) for (const [order, assertion] of step.assertions.entries()) {
    const value = changed.workflows?.[index]?.steps?.[position]?.assertions?.[order]?.equals;
    if (value === undefined || JSON.stringify(value) === JSON.stringify(assertion.equals)) continue;
    const given = JSON.stringify(scenario.steps.map((item) => item.body ?? null)).includes(JSON.stringify(assertion.equals));
    if (typeof value !== typeof assertion.equals || !["number", "string"].includes(typeof value) || given || String(assertion.equals).includes("{{")) return "Only a number or a text that no request of the scenario contains may be corrected.";
    if (!evidence.includes(`Independent value assertion failed: ${assertion.pointer}.`) || !evidence.includes(`(step ${position + 1} of ${scenario.steps.length} in the API scenario "${scenario.name}"`)) return "Only the expected value named in the evidence may be corrected.";
    corrected.push(assertion.pointer);
    assertion.equals = value;
  }
  if (!corrected.length || JSON.stringify(old) !== JSON.stringify(changed)) return "Nothing but the expected value of the failing assertion may change in the contract.";
  return undefined;
}

/** What a change broke: problems the files did not have before it. */
export async function newSourceIssues(before: GeneratedFile[], after: GeneratedFile[], modified: string[]): Promise<string[]> {
  const python = modified.some((path) => path.endsWith(".py")), frontend = modified.some((path) => path.startsWith("frontend/") || path === "package.json");
  const issues = async (files: GeneratedFile[]) => {
    const links = python ? await validatePythonModuleLinks(files) : undefined;
    return [...(links?.status === "failed" && !pythonCheckerUnavailable(links.evidence) ? links.evidence.split("; ") : []), ...(frontend ? frontendSourceIssues(files) : [])];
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
export function repairPrompt(check: ValidationCheck, paths: string[], attempt: number, maxAttempts: number, unfixed?: string[], unusable?: string, options: { question?: boolean; contractCorrection?: boolean } = {}): string {
  return [
    `Repair the generated application so this failed validation passes (attempt ${attempt} of ${maxAttempts}).`,
    `Failed check: ${check.name}.`,
    ...(unfixed?.length ? [`The previous repair attempt changed ${unfixed.join(", ")}, but this check still fails with exactly the same evidence. Do not repeat that change; find the actual cause. When a small change is not enough, replace the complete function.`] : []),
    ...(unusable && options.question ? [`Your previous answer asked for more information instead of repairing: "${unusable}" There is nothing more to supply. The evidence below is complete, and the source holds every file this failure can involve, whole. Decide from them and answer with status "edited" and your best correction.`] : unusable ? [`The previous repair could not be applied: ${unusable} Copy every \`before\` text exactly from the current file, long enough to occur only once.`] : []),
    `Exact validator evidence:\n${check.evidence.slice(0, 6_000)}`,
    ...(/in the API scenario "/.test(check.evidence) ? [`The check sends the requests of the API scenarios in ${CONTRACT} to the running application and compares every answer exactly. A JSON pointer such as /version is a field of the response body, not a URL. Correct the application so that it gives the expected answers by general rules; never special-case the sample data.`] : []),
    ...(options.contractCorrection ? [`If, and only if, the application is right and the expected value contradicts the scenario's own requests, correct that one "equals" value in ${CONTRACT} instead. No other change to that file is accepted.`] : []),
    ...(/canonical binding|model disagrees/i.test(check.evidence) ? ["The API contract differs from shared/application-schema.json. Delete any class in contracts.py that duplicates a model in app.schemas.generated_contracts, import those models from app.schemas.generated_contracts instead, and use them for every request annotation and response_model."] : []),
    paths.length ? `Affected files (edit only these unless a direct import requires otherwise): ${paths.join(", ")}` : "The evidence names no file; make the smallest change in the files that cause this failure.",
    "Fix the root cause with the smallest correct change. Do not remove features, tests, validation or security checks to make the check pass, and do not add new dependencies. If the frontend source changes, update frontend/preview.html only when its visible behavior changes.",
  ].join("\n\n");
}
