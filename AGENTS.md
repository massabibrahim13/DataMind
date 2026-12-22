# DataMind: instructions for AI coding agents

This file is for coding agents other than Claude Code, such as Google Antigravity (Gemini).
Claude Code reads `CLAUDE.md` instead. The rules in both files bind every agent that works in
this repository.

## Read these first, every session

1. **`CLAUDE.md`.** These are the project instructions. Despite the file name, all of it applies
   to you: hard constraints, architecture, conventions, the design, UX and writing standards,
   testing, the milestone workflow, commands and the environment. If this file and `CLAUDE.md`
   disagree, follow `CLAUDE.md` and tell the user about the conflict.
2. **`docs/M1_PLAN.md`.** It covers where the work stands, the approved M1 plan, the product
   owner's approval conditions (quoted word for word) and the first actions, in order.
3. **The docs `CLAUDE.md` indexes**, as the task needs them. The specs in `docs/` are the
   source of truth. Read the relevant ones before you change code.

## How the product owner works

The product owner ("the user") is building DataMind as a portfolio project and possibly a
product. They want production-quality engineering, not a prototype.

- **Stop at every gate.**
  - Present a plan and wait for approval before each milestone.
  - Also wait before any major architectural change, any dependency outside the approved list,
    any cost, any CSP change and any change to the dataset limits.
  - Some approvals say "do not change X until I approve". Those mean exactly that.
- **Be critical.** Point out weaknesses in the user's requests and in your own work instead of
  simply agreeing. Requirements change, so re-check `CLAUDE.md` before acting on something you
  read earlier.
- **Measure before you claim.**
  - Prove performance, limits, browser behaviour and CSP needs by running a measurement on this
    laptop.
  - Record measurements in `docs/FEASIBILITY.md` (method, numbers, source file).
  - Record assumptions in the `docs/DECISIONS.md` register, each with the milestone that will
    verify it.
  - Never say a test passes unless you ran it. Report failures with their output.
- **Account actions belong to the user.**
  - This covers merging pull requests, GitHub settings, branch protection, Cloudflare,
    secrets and tokens.
  - Give the user exact click-by-click steps and wait for them.
  - Never read tokens or passwords from a credential store (for example
    `git credential fill`, Windows Credential Manager or `gh auth token`).
  - A plain `git push` of an approved branch is fine.

## Git

- **Never commit to `main`.**
  - Work on the milestone branch (for M1, `feat/m1-data-ingestion`).
  - Make separate commits for separate steps, and keep the tests passing at each commit.
  - Never merge a pull request, and never force-push to `main`.
- **Identity.** The repository's local git identity is already configured with the user's GitHub
  no-reply address. Do not change the git config. Never write a personal email address into a
  file, a commit or a request to any outside service.
- **No private data.**
  - Never commit secrets, user data or datasets, and never paste them into an outside service.
  - Only synthetic test fixtures and labelled sample data are committed. `.gitignore` re-includes
    `tests/fixtures/data/` and `public/samples/` for them.
- **Commit messages** follow the style in `git log`: a short summary with an area prefix, such
  as `docs:` or `m1:`.

## Checks you never skip

- The security policy tests (`tests/unit/security-policy.test.ts`).
- The E2E privacy and CSP checks, through `npm run e2e`, which runs against `serve:dist`.
- The deployment smoke test on the Cloudflare Pages preview of every pushed commit:
  `DM_BASE_URL=<preview URL> npm run e2e`. The preview URL is linked from the commit's
  "Cloudflare Pages" check on GitHub.
- The design review in `docs/UI_UX_SPEC.md` §11, on every new or changed screen.

## Environment notes

These are measured on this laptop. `CLAUDE.md` does not cover all of them.

- **Run `npm test` (Vitest) from PowerShell.** Under Git Bash every suite fails with
  "Cannot read properties of undefined (reading 'config')". That is the shell, not a test failure.
- **npm cache on D:.** Set it before any install. In PowerShell:
  `$env:npm_config_cache = 'd:/Projects/DataMind/.cache/npm'`. PowerShell 5.1 has no `&&`.
- **Drive C: is nearly full.** Put downloads, generated fixtures and browser profiles on D:.
- **Do not run WebLLM or any other WebGPU model workload without asking first.** On this laptop
  these runs caused Windows GPU driver resets (`docs/FEASIBILITY.md` §6.7). M1 does not need
  the model at all.
- **Playwright uses the installed Edge and Chrome**, so there is no browser download. Firefox for
  M1 tests is about 90 MB. Install it with `PLAYWRIGHT_BROWSERS_PATH` pointing at
  `d:/Projects/DataMind/.cache/ms-playwright`.
