# ForgeWeb handoff

Update this file at the end of every session. Put no secrets in it.

## Status

| Phase | State |
|---|---|
| 1. Offline fixes | Not started |
| 2. One paid Gemini build | Not started, needs the user's "go" |
| 3. Verify the generated app | Not started, needs a validated build |

Working: prompt routing, key and error handling, token budgets, resumable checkpoints, Visual Code Map, and the built-in CRUD builder (tested end to end).

Last full test run: 306 tests, 301 pass, 4 skipped (need Docker), 1 fails because WSL Python has no FastAPI.

No Gemini-generated app has passed full validation yet. The only live build (27 calls to generate every file, 35 in total, about $0.68) failed with `Response model disagrees with canonical binding: /api/tasks`: `contracts.py` redeclared `TaskResponse` instead of importing it from `generated_contracts.py`. A fix passes mocked tests but is unproven live. That build's files are lost and cannot be resumed.

## Phase 1: offline, no Gemini calls

1. Run typecheck, tests and build. Record the baseline here.
2. Investigate wasted output tokens. In the live run several frontend calls used about 5,986 output tokens and two preview calls about 7,986, just under the 6,000 and 8,000 caps in `server/generation/page-generation.ts`. They were probably truncated, billed, then repeated. Confirm from the code, then fix it, for example with higher caps. Keep the per-build budget clamp.
3. Page filenames come out mangled, such as `Page1_DashboardOverviewsrcpagesDashboardPagets.tsx`, because the planner puts file paths in page names. Clean the names safely.
4. The progress counter shows "15/12" because schema files are not in the total.
5. Repair attempts 2 and 3 did not fix the contract error. Check that a repair which changes nothing is reported clearly and does not waste a paid call.
6. Look for other ways generated files could break the canonical schema, and catch them when each file is generated instead of at the end.

Add a focused mocked test for each fix. Then stop, report, and estimate the cost of Phase 2.

## Phase 2: one paid build, only after the user says "go"

- Confirm Docker is running and that the `node:22-bookworm-slim` and `python:3.12-slim` images and the `forgeweb-runtime-*` volumes exist.
- Limits for the build: 350,000 input and 170,000 output tokens.
- Back up `.forgeweb-data` outside the repository after each stage. Record the build ID and backup location here.
- If it fails: stop, find the cause, fix it offline with a test, then ask before resuming. Resume the same build; do not start a new one.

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

## Session log

Add newest first: date, phase, changes, test results, next step.
