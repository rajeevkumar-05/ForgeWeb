---
inclusion: always
---

# ForgeWeb working rules

ForgeWeb is an existing app generator: prompt, architecture approval, generation, validation, preview, versions, export. Finish and prove it. Do not rewrite or redesign it.

**Goal:** one Gemini-generated React + FastAPI + SQLite app passes the full Docker validation and works in the live preview, Visual Code Map, Versions and Export.

**At the start of every session,** read `docs/HANDOFF.md` and the latest commits. Do only the phase the user names. Before ending, update `docs/HANDOFF.md` (changes, test results, open problems, next step), then commit and push.

## Stack

- React 19, TypeScript, Vite, plain `node:http` server (no Express), SQLite, Node 24, pnpm 12.23.0.
- One Gemini model for everything: `gemini-3.8-flash`.
- Background: `README.md`, `ARCHITECTURE.md`. Core generation code: `server/workflow.ts`, `server/providers/`, `server/generation/`.

## Rules

- **Money:** `.env.local` holds a real paid Gemini key. Make no Gemini request of any kind without the user's explicit approval in the current session. Tests use mocks.
- **Starting the server:** safe without generating, but any build, resume, retry or edit in Gemini mode can cost money.
- **Secrets:** never open, print, copy or commit `.env.local`. Never put a key in frontend code. This repository is public.
- **Git:** work only on branch `forgeweb-main`. Push only to remote `forgeweb`, branch `main`. Never push to `origin`. Never merge or push the local branches `main` or `feat/forgeweb-ai-reliability`. No force-push. Add no co-author lines or AI credits to commits.
- **Commits:** commit and push each finished fix once typecheck, tests and build pass and no secrets are staged.
- **Tests:** never delete, skip or weaken a test to get a pass. If a test must change, explain why.
- **Scope:** keep changes small. No new dependencies, frameworks or extra AI models without asking. Keep every existing feature and provider, and compatibility with saved projects.
- **Data:** never delete project data. Save builds in `.forgeweb-data`, never in a temp folder.
- **Reporting:** separate what was tested live, tested with mocks, and not tested. Compiling is not proof that an app works.

## Commands (PowerShell, project root)

```powershell
$env:FORGEWEB_PYTHON_EXECUTABLE='wsl.exe -d Ubuntu --exec /root/.forgeweb-test-venv/bin/python'
npx -y pnpm@12.23.0 run typecheck
npx -y pnpm@12.23.0 test
npx -y pnpm@12.23.0 run build
```
