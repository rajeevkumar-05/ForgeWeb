# ForgeWeb handoff
Update this file at the end of every session. Put no secrets in it.

## Status
| Phase | State |
|---|---|
| 1. Offline fixes | Done 2026-12-17 (commits `f3330f3`..`79353b3`) |
| 2. One paid Gemini build | Done 2026-12-17: build `build_f59d4a8d5bf146218efc` passed full validation, $0.40 |
| 3. Verify the generated app | Done 2026-12-17, with open problems below |
| 4. Open problems, offline | Done 2026-12-17 (commits `a43f1f6`, `03fdb23`, `7a06673`). The styling fix still needs a paid rebuild to prove it |

Working: prompt routing, key and error handling, token budgets, resumable checkpoints, Visual Code Map, and the built-in CRUD builder (tested end to end).

Last full test run (2026-12-17, after Phase 1): 319 tests, 312 pass, 5 skipped (need Docker), 1 fails because WSL Python has no FastAPI. `concurrent SQLite transactions allocate unique IDs` also fails intermittently with `database is locked`; this already happened twice on the unchanged baseline, so it is a pre-existing flake, not a Phase 1 regression. With `FORGEWEB_RUN_CONTAINER_TESTS=1` all 5 Docker tests pass.

A Gemini-generated app now passes full validation: project `project_30e7c303dfc942e3a109` ("TaskPulse Flow"), version 1, 32 files, 25 Gemini calls, about $0.40. Its data is in `.forgeweb-data`, backed up outside the repository in `forgeweb-build-backups/1-proposal`, `2-generated` and `3-completed` (next to the project folder). An earlier live build (about $0.68) failed on a redeclared contract model and its files are lost.

## Phase 1: offline, no Gemini calls (done)
No Gemini request was made. Every result below is from mocked tests or offline Docker runs.

1. Baseline before changes: typecheck and build pass; 306 tests, 301 pass, 4 skipped, 1 fails (FastAPI). Same as the earlier record.
2. Wasted output tokens (`f3330f3`). Cause: staged files were sent at 6,000 output tokens (8,000 for preview). Thinking counts against that cap. A file that needed more stopped at `MAX_TOKENS`, was billed in full, then `GeminiGenerationProvider.request()` sent the whole prompt again at double the cap. Fix: Gemini staged files now start at that doubled cap (12,000; 16,000 for preview). A truncation at the 16,000 ceiling is not repeated at the same cap; the build stops as resumable. The per-build clamp (`outputTokenCap`) still applies. Sol's page budgets are unchanged. Test: `gemini-pipeline.test.ts` "staged Gemini files start at the cap...".
3. Mangled page names (`fed143b`). Source and route paths in planner page names are stripped before the name is reduced to letters and digits, e.g. `Dashboard Overview (src/pages/DashboardPage.tsx)` gives `Page1_DashboardOverview.tsx`. Plain names keep their old paths, so saved checkpoints still match. Test: `page-generation.test.ts`.
4. "15/12" counter (`1aea94e`). `files.length` also counted the schema and its two bindings. The counter now uses the position in the stage's own path list. Test: `page-generation.test.ts`.
5. Repairs that change nothing (`fe4036b`). Cause: when a repair patch could not be applied (needs_context, stale or invalid), the loop sent the same evidence and source again for attempts 2 and 3. That fits the live run, where the old evidence named no file. Now an unchanged attempt ends the loop; the record says the remaining attempts were not sent, and the build stays resumable. A repair that changed files but left the same failure is recorded as `failed` (was `repaired`), and the next attempt is told its previous change did not fix it. Follow-up edit repairs stop the same way and say so in the error. Tests: `reliability.test.ts`.
6. Other canonical-schema breaks (`79353b3`). The final verifier also fails when `routes.py` uses a different path or path-parameter name, the wrong success status, a non-canonical or missing response model, or an untyped body, or when `main.py` mounts the router under the wrong prefix. `server/generation/route-contract-check.ts` is a static AST check run when `routes.py` and `main.py` are generated. Gemini then retries only that file with the exact reason. It also rejects rebinding or aliasing a canonical model name in any backend module. Constructs it cannot resolve (computed paths, `add_api_route`, unknown types) are not judged, to avoid paid retries on guesses. Repairs and edits can no longer rewrite `frontend/src/lib/contracts.ts` or `backend/app/schemas/generated_contracts.py` in a schema-first project. Tests: `route-contract-check.test.ts`, including a Docker test that confirms each rule matches a real verifier failure.

## Open problems
- The stylesheet fix (Phase 4, item 1) is tested only with mocks. A paid rebuild must show that Gemini follows the class list and that the shell and modal render styled. TaskPulse Flow itself is unchanged and still renders its top bar and task form unstyled.
- The free-tier gateway path (`freellmapi`) can still generate classes that `styles.css` does not define. Staged generation and AI edits are checked.
- AI edits fail without a repair attempt when a `frontend/src/` change leaves `frontend/preview.html` unchanged (`EDIT_PREVIEW_REQUIRED`). The edit prompt now states this rule. Still proposed, not made: require the preview change only for `.tsx`, `.jsx` and `.css` changes, and repair a missing one instead of rejecting. Waiting for the user's decision.
- Gemini backend files keep a fixed 4,096-token cap with no truncation retry. A truncated backend file stops the build (resumable). It did not happen in the live run.
- Frontend files may still declare their own DTOs with canonical names. TypeScript in the Docker verifier catches incompatible ones only at the end.

## Phase 2: one paid build, only after the user says "go"
- Confirm Docker is running and that the `node:22-bookworm-slim` and `python:3.12-slim` images and the `forgeweb-runtime-*` volumes exist. On 2026-12-17 Docker 29.9.3, `python:3.12-slim` and both volumes were present.
- Limits for the build: 350,000 input and 170,000 output tokens.
- Back up `.forgeweb-data` outside the repository after each stage. Record the build ID and backup location here.
- If it fails: stop, find the cause, fix it offline with a test, then ask before resuming. Resume the same build; do not start a new one.

Cost estimate (Google's pricing page, checked 2026-12-17: $0.75 per 1M input and $3.75 per 1M output including thinking, until 2026-12-31; both double from 2027-01-01):
- Input, first pass: about 78,000 tokens for the 13 frontend calls (measured prompt bytes / 4, task-app spec, 4 pages). Add about 25,000 for 5 backend calls and about 4,000 for the plan. Total 105,000–140,000, about $0.08–0.11.
- Output, first pass: about 60,000 frontend (pages 6,000–12,000 each, as the live truncations showed; preview over 8,000), 15,000–20,000 backend and 3,000 plan. Total 75,000–85,000, about $0.28–0.32.
- Likely extras: 2–4 single-file retries at about $0.03 each, and at most 3 validation repairs at about $0.03 each.
- Expected total: about $0.40–0.65. Hard ceiling from the limits: 350,000 × $0.75/M + 170,000 × $3.75/M = $0.90. Run after 2027-01-01 and both figures double (expected $0.80–1.30, ceiling $1.80).

Start the server:
```powershell
$env:FORGEWEB_PYTHON_EXECUTABLE='wsl.exe -d Ubuntu --exec python3'; $env:FORGEWEB_MAX_OUTPUT_TOKENS_PER_BUILD='170000'; $env:FORGEWEB_MAX_INPUT_TOKENS_PER_BUILD='350000'; $env:FORGEWEB_GENERATION_DIAGNOSTICS='true'; $env:FORGEWEB_API_PORT='8799'; node --use-system-ca --experimental-strip-types server/index.ts
```

Build prompt:
> Build a task management application with a React and TypeScript frontend, a Python FastAPI backend and SQLite database. Users should be able to create, view, update and delete tasks. Include a clean dashboard, task status filters and responsive layout. Connect all frontend operations to real backend endpoints and persist task data.

## Phase 3: verify the generated app
- Live preview: create, edit, filter and delete tasks in the browser, then restart and confirm the data is still there.
- Visual Code Map: frontend, backend and shared files appear, search works, Open in Files opens the right file, and the map matches the current version.
- Database, Versions, Restore and ZIP export work, and the ZIP contains no secrets.
- Ask before testing one small paid follow-up edit, such as "Add CSV export". It should change only the relevant files.

## Phase 2 and 3 results (2026-12-17)
Live run on gemini-3.8-flash: 25 calls, 156,844 input and 75,109 output tokens, about $0.40. Two ForgeWeb bugs stopped it, both fixed offline with tests and the same build resumed:
1. `d05cf2b`: Gemini's schema omitted `assertions` on status-only steps (invalid input -> 422, deleted -> 404). A missing list is now treated as empty. Gemini's actual rejected schema validates with the fix.
2. `9039c7a`: the verifier reported "Request model disagrees with canonical binding: /api/tasks" for a correct backend. FastAPI's OpenAPI omits `"default": null` on optional fields where Pydantic includes it; that is now ignored on both sides. The comparison also skipped fields named `title` and `description`; they are now compared. Reproduced and confirmed with offline Docker runs on the generated files.
The resumed build reused every saved file and made no further Gemini calls. Docker validation: React compiled, backend tests passed, 8 of 8 routes, 17 value assertions, 30 negative checks, 4 restart reads.

Phase 3 (no Gemini calls), verified on the live Docker preview (Vite, FastAPI and nginx containers):
- Browser: created a task with the form (title, description, status, priority, due date), changed its status, filtered by status and keyword, deleted a task through its confirmation dialog. Dashboard counters updated each time; no console errors.
- Backend: changes were saved in SQLite; invalid input returns 422; tasks survived stopping and restarting the containers.
- ForgeWeb workspace (checked on a copy of the data with AI off): Visual Code Map shows 24 source files (12 frontend, 10 backend, 2 shared) and 22 inferred links including the frontend API client to `routes.py`; search works; selecting `routes.py` shows its connections; Open in Files opens it. Graphify is not installed, so no symbol links. Database, Versions and Preview tabs show the project.
- Restore works. Export first failed: `f319896` fixes the export check, which required the literal text `export default function App` while Gemini wrote `export const App = ...; export default App;`. After the fix all 13 export checks pass and the ZIP holds the 32 project files, no `.env`, database or key.

Tests after these fixes: 323, 322 pass, 1 known FastAPI failure, with `FORGEWEB_RUN_CONTAINER_TESTS=1` (Docker tests included). Typecheck and build pass.

## Phase 4: open problems, offline (2026-12-17)
No Gemini request was made. Evidence comes from the saved TaskPulse Flow data (read only) and mocked tests. I fetched Google's public pricing page once.

1. Stylesheet coverage (`a43f1f6`). Cause: `fileDependencyContext` sends `styles.css` to later files through `compactStitchReference`, which keeps 16 colours and a 1,200-character slice of rules. For TaskPulse Flow that slice held only the `:root` variables: `Shell.tsx` received 1,434 characters and none of the 58 class selectors, so Gemini invented class names. Fix: in staged generation, each `.tsx` request now lists the classes `styles.css` defines. The stylesheet brief says later files may use only those classes. `server/generation/style-coverage.ts` checks every `.tsx` file as it is generated (fresh or reused from cache). Static class names in `className` that no stylesheet defines reject the file, which is retried once with the exact names; a second rejection stops the build as resumable. Dynamic fragments such as `status-${x}` and helper-call results are not judged, and Tailwind or `@import` stylesheets are skipped. On the saved files the check reports 24 undefined classes in `Shell.tsx`, 40 in the task modal, 5, 2 and 3 in the other pages, and none in `App.tsx`/`main.tsx`. Tests: `style-coverage.test.ts`.
2. Database tab (`03fdb23`). Cause: `databaseInfo` in `project-workspace.ts` listed every entity the planner proposed (`Task, User, Category, ActivityLog`) and pluralised it by adding "s". The repository template was not involved. The generated backend stores everything in one `records` table under the collections `tasks` and `activity`. The tab now lists the collections the backend source passes to the repository (string literals and module-level constants). For TaskPulse Flow these are `tasks` and `activity`. Projects whose backend uses only the default collection (local templates) keep the planned entities, now pluralised correctly (`categories`). CRUD-builder projects are unchanged. Display only; no data changed. Tests: `workspace-database.test.ts`.
3. README (`7a06673`). The Gemini backend note now says 4,096 output tokens per file. A test compares the README figure with the cap a mocked backend request sends.

Tests: 331, 323 pass, 6 skipped (Docker), 2 fail: the known FastAPI failure and the `concurrent SQLite transactions` flake (30-second timeout, passes alone). Typecheck and build pass. Docker tests (`FORGEWEB_RUN_CONTAINER_TESTS=1`) were not rerun; no verifier code changed.

4. Edit context (`04df3b0`). Found before the approved paid edit was sent. Cause: with Graphify not installed, `ProjectGraphify.context` sent the first 3,000 characters of the first four project files (schema, `contracts.ts`, `generated_contracts.py`, `api.ts`). For TaskPulse Flow the editor would have seen no page and no `preview.html`, so the edit could not succeed. Fix: `server/generation/edit-context.ts` selects files for AI edits and edit repairs. Files named in the prompt come first; a ready Graphify index keeps its selection. Otherwise files are ranked by prompt words in their names and contents, with rarer words weighted higher and language keywords such as `export` ignored. The top file's Visual Code Map neighbours (imports, frontend-to-route links) follow. Files are sent whole within 80,000 characters, and `frontend/preview.html` is added whenever a frontend file is selected. Build repairs still use the old context. Offline result for "Add CSV export of the task list" on TaskPulse Flow: `Page2_TasksExplorerPage.tsx` (40,882), `preview.html` (32,380), `api.ts` (3,078), `routes.py` (2,170), all whole, 78,510 characters. Tests: `edit-context.test.ts`. `project-graphify.test.ts` now checks the 80,000-character limit instead of 12,000. Full run: 338 tests, 331 pass, 6 skipped, 1 known FastAPI failure; typecheck and build pass.

### Cost of the paid checks (not run; waiting for "go")
Updated for the edit after `04df3b0`: the request for "Add CSV export of the task list" measures 95,730 bytes, about 24,000–33,000 input tokens (Phase 2 prompts came to about bytes / 2.9). One accepted call costs about $0.03–0.04. The worst case is three attempts, each repeated once after truncation: about $0.31. Run it with `FORGEWEB_MAX_INPUT_TOKENS_PER_BUILD=200000` and `FORGEWEB_MAX_OUTPUT_TOKENS_PER_BUILD=45000`, a ceiling of $0.32. The estimate below was made before that change.

Prices from Google's pricing page, checked 2026-12-17: $0.75 per 1M input and $3.75 per 1M output (thinking included) until 2026-12-31. Both double from 2027-01-01.
- Rebuild to prove the styling fix: a new build from the Phase 2 prompt creates a new project, and the checkpoint cache is per project, so nothing is reused. Phase 2 measured 25 calls, 156,844 input and 75,109 output tokens, $0.40. That included two schema calls for a bug fixed since (about $0.02). The class list adds about 2,000 input tokens across the 7 `.tsx` calls (under $0.01). Each `.tsx` file rejected by the new check costs one more call: about $0.015 for the shell and $0.02–0.05 per page at Phase 2 sizes. If every file is rejected once, that adds about $0.15. Expected: $0.40–0.45 if Gemini follows the list, up to about $0.60 with retries and validation repairs. Ceiling with the Phase 2 limits (350,000 input, 170,000 output): $0.90. From 2027-01-01: expected $0.80–1.20, ceiling $1.80.
- "Add CSV export" on TaskPulse Flow: each edit call is about 6,600 input tokens (measured offline from the real edit prompt and the 12,000-character context limit) and at most 4,800 output tokens. One accepted call costs about $0.01–0.025. A failed local validation allows two repair calls, and a truncated response is repeated once at 9,600 tokens, so the worst case is 6 calls, about $0.20. From 2027-01-01 both figures double. The edit itself is not checked for undefined classes.

## Session log
Add newest first: date, phase, changes, test results, next step.

- 2026-12-22, second live follow-up edit: "Add CSV export of the task list" succeeded with 1 Gemini call, 27,463 input and 2,369 output tokens, about $0.029 (both attempts together: $0.084). Saved as TaskPulse Flow version 2; it changed only the Task Explorer page and `preview.html`; 19 of 19 checks passed. Checked in the live Docker app: the button exports the tasks currently shown, quotes, commas and line breaks are escaped correctly, a status filter is respected, the button is disabled with no tasks, tasks saved under version 1 are still there, no console errors. Project export validates, and the Visual Code Map uses version 2. Gemini escaped the line break correctly this time, so the automatic correction has not been exercised live. Backup: `forgeweb-build-backups/5-after-csv-edit`. Next: the paid rebuild to prove the styling fix, only after the user's "go".

- 2026-12-22, first live follow-up edit: "Add CSV export of the task list" on TaskPulse Flow. 2 Gemini calls, 54,752 input and 3,575 output tokens, about $0.054. Rejected with "frontend JSX could not be parsed", then a repair whose replacement did not match. Version 1 is unchanged. Likely cause, reproduced offline with the same two errors but not confirmed because the reply was not recorded: a source `\n` escaped once instead of twice in the JSON reply becomes a real line break inside a string. Fixes: that break is written back as `\n` when the file then parses; the prompt states the escaping rule; syntax errors name the line; a mismatched replacement names the file and text and is retried within the same limit of three calls; the preview's inline scripts are syntax-checked; edit replies are recorded when diagnostics are on. Tests: 347, 346 pass with the Docker tests on, 1 known FastAPI failure. Next: restart the server, get the user's "go", run the edit again.

- 2026-12-22, Phase 4 (offline, continued). No Gemini calls. (1) Docker is checked before every paid generation, repair and edit. Before, a stopped Docker looked like a failed validation and was sent to the model for repair. (2) The edit prompt states that a `frontend/src` change must also change `preview.html`, and lists the stylesheet's classes; an edit that adds an undefined class fails validation and gets the targeted repair, while gaps the project already had are ignored. (3) The SQLite concurrency flake: under WSL its database was on the Windows drive mount, whose file locking is slow. It now uses Python's temporary directory, same assertions, 0.3 s instead of 5-30 s. Tests: 342, 335 pass, 6 skipped (Docker was off), 1 known FastAPI failure; typecheck and build pass. An offline dry run of "Add CSV export of the task list" on TaskPulse Flow sends the Task Explorer page, `preview.html`, `api.ts` and `routes.py` whole: 96 KB, about 28,000-33,000 input tokens. Next: start Docker, get the user's "go", then run that edit.

- 2026-12-17, Phase 4 (offline, continued). The user approved only the CSV export edit. Before sending it I found that edits without Graphify got almost no relevant source, and fixed it in `04df3b0`. No Gemini calls. Tests: 338, 331 pass, 6 skipped, 1 known FastAPI failure; typecheck and build pass. Next: after the user's "go", back up `.forgeweb-data`, start the server with Gemini forced (`FORGEWEB_GENERATION_MODE=gemini`, `FORGEWEB_FREELLMAPI_ENABLED=false`, model `gemini-3.8-flash`) and the limits above, and run "Add CSV export of the task list" on TaskPulse Flow. Also pending: the user's decision on the preview rule.

- 2026-12-17, Phase 4 (offline). Fixed stylesheet class coverage (`a43f1f6`), the Database tab's planned-entity tables (`03fdb23`) and the README token cap (`7a06673`), pushed to `forgeweb/main`. No Gemini calls. Tests: 331, 323 pass, 6 skipped, the known FastAPI failure plus the SQLite concurrency flake; typecheck and build pass. Next, only after the user says "go": one rebuild with the Phase 2 prompt to prove the styling fix (about $0.40–0.60), and the "Add CSV export" edit on TaskPulse Flow (about $0.01–0.03, at most about $0.20).

- 2026-12-17, Phases 2 and 3. Gemini build passed full validation after fixes `d05cf2b` and `9039c7a`; live app checked in the browser; export fixed in `f319896`. About $0.40 total. Next: fix stylesheet class coverage (needs a paid regeneration to verify) and, if wanted, the paid follow-up edit test.

- 2026-12-17, Phase 1. Fixed items 2–6 as listed above, one commit each, pushed to `forgeweb/main`. No Gemini calls; one fetch of Google's public pricing page. Tests: 319, 312 pass, 5 skipped, 1 known FastAPI failure, plus the intermittent SQLite lock flake; typecheck and build pass; all 5 Docker tests pass with `FORGEWEB_RUN_CONTAINER_TESTS=1`. Next: Phase 2, only after the user says "go", ideally before 2027-01-01 while current prices apply.
