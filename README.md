# omp-notify

Send push notifications to your phone from Oh My Pi. Say "notify me when you're
done" and the agent sends a push when the work finishes; `/notify <title>` sends
immediately. One provider-agnostic notification shape (`title`, `message`,
`navigate`) over a composable provider registry — a [Kukuroo](https://kukuroo.cc/)
web push worker you self-host (your own origin and send token, set in the
provider config), plain HTTP templates for anything else, so most new mechanisms
need no code.

## Install

Pick one:

- `omp plugin link <repo-path>` — user scope; enables the `/notify` command and skill discovery via `omp-plugins`.
- Marketplace: `/marketplace add <repo-path>`, then `/marketplace install omp-notify@omp-notify`.
- `extensions:` config entry pointing at the repo, or `omp --extension <repo>`.
- Optional: `bun link` (or `npm link`) in the repo to put `notify` on PATH.

The `extensions:`/`--extension` options load the command only; dropping the
repo into `~/.omp/agent/extensions/` may load it (native auto-discovery depth
is undocumented). Neither loads the sibling skill — prefer link/marketplace
for the full `/notify` + skill experience.

## One-time setup

The easy way is interactive — run `/notify-setup` in the OMP prompt. It lets
you pick providers (Kukuroo self-hosted web push worker, or a generic HTTP
provider for ntfy/Telegram/Bark/anything), asks for the keys and URLs each one
needs, writes `~/.config/omp-notify/config.json`, and offers a test delivery.

Headless — scripts, non-interactive OMP modes, or if you prefer the shell —
`notify setup` configures a Kukuroo provider from the CLI (generic HTTP
providers go through `/notify-setup` or `notify write-config`), with `notify`
on PATH (after `bun link` in the repo) or via
`bun ~/.omp/plugins/node_modules/omp-notify/bin/notify.mjs`:

```sh
OMP_NOTIFY_TOKEN=<token> notify setup --base-url https://<your-kukuroo-host>
notify self-check
```

`--base-url` is the origin of your Kukuroo worker — the URL `npx kukuroo init`
prints for enrolling your phone (Kukuroo is a self-hosted web push worker,
https://kukuroo.cc/, so every instance has its own origin). Re-running `setup`
with a new `--base-url` updates it; running it without one keeps the existing
value. The token is kept even when you only change the URL, and `setup` reads
it from the config if you don't pass `--token` again.

`/notify-setup` and `setup` both write `~/.config/omp-notify/config.json`
(chmod 600, override with `OMP_NOTIFY_CONFIG`; `/notify-setup` also accepts
`--config <path>`). The token never lives in the repo — only in that file.
Prefer `OMP_NOTIFY_TOKEN=<token> notify setup` over `--token` so the token
doesn't show up in your shell history or process list.

## Usage

| Interface | What it does |
|---|---|
| "notify me when you're done" | agent finishes the task, then sends a push |
| `/notify <title> [--message <text>] [--navigate <url>] [--provider <name>]` | immediate push |
| `notify send --title <t> [--message <m>] [--navigate <u>] [--provider <name>]` | CLI send |
| `notify test` | test delivery to the default provider |
| `notify providers` / `notify self-check` | inspect config / sanity-check (no network) |

`navigate` is REQUIRED by Kukuroo and must stay on the origin of the configured
server (the provider's `baseUrl`; operators usually enforce it server-side via
`KUKUROO_NAVIGATE_ORIGIN` — a tap that leaves the origin would eject the user
out of the installed web app). Defaults to the provider root (`baseUrl/`) when
no specific destination was requested.

## Notification shape

Every provider receives the same object — the transport is the provider's
business, the interface is this:

```json
{ "title": "Deploy finished", "message": "staging updated", "navigate": "https://push.example.com/" }
```

## Adding a mechanism

1. Add a provider to `~/.config/omp-notify/config.json`:

   ```json
   {
     "defaultProvider": "kukuroo",
     "providers": {
       "kukuroo": {
         "type": "kukuroo",
         "token": "…",
         "baseUrl": "https://push.example.com"
       },
       "ntfy": {
         "type": "http",
         "url": "https://ntfy.sh/your-topic",
         "headers": { "Title": "{{title}}" },
         "body": "{{title}}: {{message}}"
       }
     }
   }
   ```

2. Send with `--provider ntfy`, or flip `defaultProvider`.

The `kukuroo` provider is the self-hosted web push worker (https://kukuroo.cc/):
`baseUrl` is the origin of your own instance and `token` its send token. It maps
the agnostic `message` onto Kukuroo's wire field `body` — the worker drops
unknown members silently, so that mapping is what puts your message text on the
lock screen. (Configs written before the rename still work: `type:
"push-sillik"` is accepted as the same transport.)

`type: "http"` templates `{{title}}` / `{{message}}` / `{{navigate}}` into
`url`, `headers`, and `body` — most REST push services are config-only. The
ntfy example templates `{{title}}` into the body because ntfy rejects empty
bodies: `send` without `--message` would otherwise post an empty body and
fail. A non-HTTP transport (local notification daemon, etc.) adds one
function to the registry in `bin/notify.mjs`.

## Development

```sh
bun build --target=bun src/index.ts >/dev/null   # syntax-check the extension entry
bun bin/notify.mjs self-check                     # config sanity, no network
bun bin/notify.mjs test                           # real delivery to your phone
```

The CLI is zero-dependency ESM — runs under Node >= 18 or Bun. See
`.omp/commands/verify.md` for the full battery.

License: MIT (see [LICENSE](LICENSE)).
