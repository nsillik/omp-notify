# AGENTS.md — omp-notify working rules

Rules for working in this repo, learned from past sessions.

## Secrets

- The Kukuroo send token lives ONLY in `~/.config/omp-notify/config.json`
  (chmod 600) or the `OMP_NOTIFY_TOKEN` env var during `notify setup`. NEVER
  commit it, never paste it into skill/README/example files, never echo it in
  test output. `config.example.json` ships with a placeholder.
- Config may also be pointed elsewhere with `OMP_NOTIFY_CONFIG`; a config
  outside the repo is never committed.

## Tooling

- Syntax-checking `src/index.ts`: always `bun build --target=bun src/index.ts`.
  Plain `bun build` defaults to the browser target and fails on `node:`
  imports (e.g. `node:child_process`). `--target=bun` is a flag-only fix; the
  extension code is untouched.
- `bin/notify.mjs` is zero-dependency ESM (Node >= 18 or Bun). Keep it that
  way — no new deps, no TS in the CLI.
- `tmp/` is gitignored scratch — never commit it; safe to create or regenerate
  fixtures there.

## Verification

- Config-only checks (no network): `bun bin/notify.mjs self-check` and
  `bun bin/notify.mjs providers`.
- Real delivery: `bun bin/notify.mjs test` — it actually pushes to the phone;
  confirm the notification arrives before claiming a provider works.
- The `/notify` command handler can be exercised without a live agent session:
  import `src/index.ts` under bun, call the registered handler with a stub
  `ctx.ui` that records the `(message, level)` calls, and assert on what the
  handler reports (success → `info`, failures/usage errors → `error`).
