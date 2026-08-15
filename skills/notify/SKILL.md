---
name: notify
description: |
  Send a push notification to the user's phone. Use when the user asks to be
  notified when a task finishes or makes progress ("let me know when you're
  done", "ping me", "text me", "notify me", "send me a push notification"),
  or when they otherwise want a notification delivered to their phone.
---

# notify

Deliver a push notification to the user's phone via the configured provider
(by default a Kukuroo web push worker the user self-hosts — https://kukuroo.cc/,
with the provider config's `baseUrl` pointing at their instance's origin). The
notification shape is provider-agnostic —
`title`, optional `message`, optional `navigate` — and the CLI maps it onto
whatever transport each provider uses. Switching or adding mechanisms never
changes this interface.

## When to use

- The user explicitly asked to be notified ("notify me when you're done",
  "ping me when the build finishes", "send me a push when it's ready", ...).
- The user asked for a push notification at a specific point in a task.

## When the notification fires

When the user says "notify me when you're done", the notification is the LAST
step: complete the requested work, verify it (build/test/run as appropriate),
and only then send the notification summarizing what finished. Do not notify
before the work is actually done. If the work failed, still notify — say what
failed and what was attempted.

## One-time setup (first use)

The CLI reads `~/.config/omp-notify/config.json` (override: `OMP_NOTIFY_CONFIG`).
If it does not exist, set it up before the first send:

1. Preferred: have the user run `/notify-setup` in the OMP prompt. It
   interactively picks providers and collects the keys/URLs each one needs
   (Kukuroo send token + worker origin, or a generic HTTP provider), writes
   the config, and offers a test delivery. The token is entered directly into
   the dialog and lands only in the config file — never paste it into chat.
2. If interactive UI is unavailable (print/RPC mode) or the user prefers the
   shell, run the CLI instead — locate it as below and run:
   `OMP_NOTIFY_TOKEN=<token> bun <install-dir>/bin/notify.mjs setup --base-url <url>`
   with the user's Kukuroo send token and the origin of their worker (the URL
   `npx kukuroo init` prints for enrolling the phone). Prefer the env-var form
   over `--token` — it keeps the token out of the shell history and process
   list. If the token is not already in the conversation, ask the user for it
   (or point them at `/notify-setup` or `notify setup`).
3. Verify with `bun <install-dir>/bin/notify.mjs self-check`.

The token lives only in that config file (chmod 600) — never write it into
files in the repo, chat summaries, or test output.

## Sending

Locate the CLI at one of these (first match wins):

- `<extension-repo>/bin/notify.mjs` — dev checkout
- `~/.omp/plugins/node_modules/omp-notify/bin/notify.mjs` — marketplace install
- `notify` on PATH — after `bun link` / `npm link` in the repo

Run:

```sh
bun <path>/notify.mjs send --title "<title>" [--message "<message>"] [--navigate "<url>"] [--provider <name>]
```

- `--title` — required. A few words stating what happened.
- `--message` — optional. One or two sentences of detail.
- `--navigate` — what the phone opens when the notification is tapped.
  Kukuroo REQUIRES it and restricts it to the configured server's origin
  (the provider's `baseUrl`). If the user did not ask for a specific
  destination, use the provider root — `baseUrl/`.
- `--provider` — optional. Defaults to the config's `defaultProvider`.

Write the title/message for a lock screen: concrete, short, no ceremony
("Deploy finished", "Tests passed — 42/42"). If the user asked to be notified
about a long-running task, include what actually completed and any next step.

## Adding another notification mechanism

No skill changes needed — new mechanisms are declarative config:

1. Add a `providers` entry to `~/.config/omp-notify/config.json`
   (see `config.example.json` in the repo):
   - `"type": "http"` for any REST/JSON push service — set `url`, `method`,
     `headers`, and a `body` template using `{{title}}` / `{{message}}` /
     `{{navigate}}`.
   - `"type": "kukuroo"` for a self-hosted Kukuroo web push worker
     (https://kukuroo.cc/) — set `token` and `baseUrl` (your instance's origin).
2. Pick it per-send with `--provider <name>` or set it as `defaultProvider`.

Code changes are only needed for a transport that is not plain HTTP (e.g. a
local notification daemon) — that adds one function to the registry in
`bin/notify.mjs`.

## Verification

- Exit 0 with `notify: sent via "<provider>" (N delivered)` on stdout means the
  server accepted the notification.
- A non-zero exit prints an error or the 0-delivered warning; report it to
  the user and do NOT claim the notification was sent.
- Config/registry sanity without network: `bun <path>/notify.mjs self-check`.

## Command

`/notify <title> [--message <text>] [--navigate <url>] [--provider <name>]` sends immediately —
for interactive sends without a task.
