#!/usr/bin/env node
// omp-notify — send push notifications to your phone from the CLI.
// Zero-dependency ESM: runs under Node >= 18 and Bun.
//
// The notification shape is provider-agnostic:
//   { title: string, message?: string, navigate?: string }
// The registry maps that shape onto each mechanism's transport. Most new
// mechanisms are plain REST push services and need NO code — configure them
// with the generic "http" provider (url/method/headers/body template).

import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";

const CONFIG_DEFAULT = join(homedir(), ".config", "omp-notify", "config.json");

class UsageError extends Error {}

// ---------------------------------------------------------------------------
// Provider registry.
// Each provider: async (notification, providerConfig) => Promise<SendResult>
// where SendResult = { delivered: number, details?: unknown }.
// ---------------------------------------------------------------------------

// Kukuroo (https://kukuroo.cc/): a self-hosted web push worker on Cloudflare.
// Every instance has its own origin and send token — both come from config.
async function sendKukuroo(n, cfg) {
  const token = cfg.token;
  if (!token) {
    throw new Error(
      'kukuroo provider: missing "token" (run `notify setup --token <token> --base-url <url>`)',
    );
  }
  const base = String(cfg.baseUrl ?? "").replace(/\/+$/, "");
  if (!base) {
    throw new Error(
      'kukuroo provider: missing "baseUrl" — the origin of your Kukuroo worker ' +
        "(run `notify setup --base-url https://<your-push-host>`)",
    );
  }
  let origin;
  try {
    origin = new URL(base).origin;
  } catch {
    throw new Error(`kukuroo provider: baseUrl "${base}" is not a valid URL`);
  }
  // navigate is required by Kukuroo; default to the provider root when the
  // caller did not request a specific destination.
  const navigate = n.navigate ?? `${base}/`;
  const notification = { title: n.title, navigate };
  // Kukuroo renders the message text from `body`; unknown members are dropped
  // silently, so the agnostic `message` must be mapped onto it.
  if (n.message !== undefined) notification.body = n.message;

  const url = `${base}/push/send`;
  const res = await fetchWithTimeout(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ notification }),
  });
  const data = await readJson(res);
  if (!res.ok) {
    throw new Error(`${origin} ${res.status}: ${data?.error ?? res.statusText}`);
  }
  return { delivered: data?.delivered ?? 0, details: data };
}

// Substitute {{title}} / {{message}} / {{navigate}} in strings and objects.
function substitute(value, n) {
  if (typeof value === "string") {
    return value.replace(/\{\{\s*(title|message|navigate)\s*\}\}/g, (_, k) => n[k] ?? "");
  }
  if (Array.isArray(value)) return value.map((v) => substitute(v, n));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, n)]));
  }
  return value;
}

// Generic declarative HTTP provider: any REST push service via config.
async function sendHttp(n, cfg) {
  if (!cfg.url) throw new Error('http provider: missing "url" in config');
  const method = String(cfg.method ?? "POST").toUpperCase();
  const url = substitute(cfg.url, n);
  const headers = substitute(cfg.headers ?? {}, n);
  let body;
  if (typeof cfg.body === "string") {
    body = substitute(cfg.body, n);
  } else if (cfg.body && typeof cfg.body === "object") {
    body = JSON.stringify(substitute(cfg.body, n));
    if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
      headers["content-type"] = "application/json";
    }
  }
  const res = await fetchWithTimeout(url, { method, headers, body });
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    throw new Error(`${safeUrl(url)} ${res.status}: ${truncate(text.trim() || res.statusText)}`);
  }
  return { delivered: 1, details: text ? tryJson(text) : undefined };
}

// kukuroo: the self-hosted Kukuroo web push worker. "push-sillik" is the legacy
// type name for the same transport — old configs keep working unchanged.
const REGISTRY = {
  kukuroo: sendKukuroo,
  "push-sillik": sendKukuroo,
  http: sendHttp,
};

async function readJson(res) {
  const text = await res.text().catch(() => "");
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const HTTP_TIMEOUT_MS = 15_000;

// fetch with a hard timeout; a stalled server must not hang the CLI (or the
// /notify extension that spawns it).
async function fetchWithTimeout(url, opts) {
  try {
    return await fetch(url, { ...opts, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  } catch (err) {
    if (err && (err.name === "TimeoutError" || err.name === "AbortError")) {
      throw new Error(`request timed out after ${HTTP_TIMEOUT_MS / 1000}s: ${safeUrl(url)}`);
    }
    throw err;
  }
}

function tryJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// The path/query of a push-service URL can carry the credential (Telegram
// /bot<TOKEN>/..., Bark ?device_key=..., signed URLs). Error messages must
// never include the full URL — origin only; unparseable URLs are not echoed
// at all.
function safeUrl(url) {
  try {
    return new URL(url).origin;
  } catch {
    return "<invalid url>";
  }
}

// Response bodies embedded in errors are truncated — an error page can be
// large, and only its start is useful.
const ERROR_BODY_MAX = 200;

function truncate(s) {
  return s.length > ERROR_BODY_MAX ? s.slice(0, ERROR_BODY_MAX) + "…" : s;
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function configPath() {
  return process.env.OMP_NOTIFY_CONFIG || CONFIG_DEFAULT;
}

function loadConfig() {
  const path = configPath();
  if (!existsSync(path)) {
    throw new Error(
      `no config at ${path}\n` +
        `create it with: notify setup --token <token> --base-url <url>\n` +
        `or set OMP_NOTIFY_CONFIG to point at an existing config.`,
    );
  }
  let data;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`config ${path} is not valid JSON: ${err.message}`);
  }
  return { path, data };
}

function resolveProvider(data, name) {
  const provider = name ?? data.defaultProvider ?? "kukuroo";
  const entry = data.providers?.[provider];
  if (!entry) {
    throw new Error(
      `unknown provider "${provider}" — configured: ${Object.keys(data.providers ?? {}).join(", ") || "none"}`,
    );
  }
  const send = REGISTRY[entry.type];
  if (!send) {
    throw new Error(
      `provider "${provider}": unknown type "${entry.type}" — registered types: ${Object.keys(REGISTRY).join(", ")}`,
    );
  }
  return { name: provider, entry, send };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

const SEND_FLAGS = new Set(["title", "message", "navigate", "provider"]);
const TEST_FLAGS = new Set(["provider"]);
const SETUP_FLAGS = new Set(["token", "config", "base-url", "default-provider"]);

// --flag value | --flag=value; a bare -- ends flag parsing (everything after
// collects into rest); everything else collects into rest. Unknown flags are
// usage errors, not silent drops — a typo'd --provder must not send to the
// wrong provider.
function parseFlags(argv, known) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      rest.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      if (known && !known.has(key)) {
        throw new UsageError(`unknown option --${key}`);
      }
      if (eq !== -1) {
        flags[key] = arg.slice(eq + 1);
      } else {
        const value = argv[i + 1];
        // A following --flag is a missing value, not a value.
        if (value === undefined || value.startsWith("--")) {
          throw new UsageError(`missing value for --${key}`);
        }
        flags[key] = value;
        i += 1;
      }
    } else {
      rest.push(arg);
    }
  }
  return { flags, rest };
}

async function cmdSend(argv) {
  const { flags } = parseFlags(argv, SEND_FLAGS);
  const title = flags.title;
  if (!title) {
    throw new UsageError('send requires --title "..." [--message "..."] [--navigate "..."] [--provider <name>]');
  }
  const { data } = loadConfig();
  const { name, entry, send } = resolveProvider(data, flags.provider);
  const notification = { title };
  if (flags.message !== undefined) notification.message = flags.message;
  if (flags.navigate !== undefined) notification.navigate = flags.navigate;

  const result = await send(notification, entry);
  const delivered = result.delivered ?? 0;
  console.log(`notify: sent via "${name}" (${delivered} delivered)`);
  if (delivered === 0) {
    console.error("notify: warning — provider reported 0 delivered; check the device is enrolled");
    process.exitCode = 1;
  }
}

async function cmdTest(argv) {
  const { flags } = parseFlags(argv, TEST_FLAGS);
  const { data } = loadConfig();
  const provider = flags.provider ?? data.defaultProvider ?? "kukuroo";
  const when = new Date().toISOString();
  // No --navigate: kukuroo defaults to its base, http providers don't use it.
  await cmdSend([
    "--title", "omp-notify test",
    "--message", `Sent at ${when}`,
    "--provider", provider,
  ]);
}

async function cmdProviders() {
  const { path, data } = loadConfig();
  const entries = Object.entries(data.providers ?? {});
  console.log(`config: ${path}`);
  if (entries.length === 0) {
    console.log("no providers configured");
    process.exitCode = 1;
    return;
  }
  for (const [name, entry] of entries) {
    const unknown = REGISTRY[entry.type] ? "" : "  (unknown type — not registered)";
    console.log(`- ${name} (${entry.type})${unknown}`);
  }
}

async function cmdSelfCheck() {
  const path = configPath();
  if (!existsSync(path)) {
    console.log(`FAIL: no config at ${path}`);
    process.exitCode = 1;
    return;
  }
  let data;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    console.log(`FAIL: config ${path} is not valid JSON: ${err.message}`);
    process.exitCode = 1;
    return;
  }
  const entries = Object.entries(data.providers ?? {});
  if (entries.length === 0) {
    console.log(`FAIL: no providers in ${path}`);
    process.exitCode = 1;
    return;
  }
  let ok = true;
  for (const [name, entry] of entries) {
    if (!REGISTRY[entry.type]) {
      console.log(`FAIL: ${name}: unknown type "${entry.type}" (registered: ${Object.keys(REGISTRY).join(", ")})`);
      ok = false;
      continue;
    }
    const isKukuroo = entry.type === "kukuroo" || entry.type === "push-sillik";
    if (isKukuroo && !entry.token) {
      console.log(`FAIL: ${name}: missing token`);
      ok = false;
      continue;
    }
    if (isKukuroo && !entry.baseUrl) {
      console.log(
        `FAIL: ${name}: missing baseUrl (run \`notify setup --base-url https://<your-push-host>\`)`,
      );
      ok = false;
      continue;
    }
    if (entry.type === "http" && !entry.url) {
      console.log(`FAIL: ${name}: missing url`);
      ok = false;
      continue;
    }
    console.log(`ok: ${name} (${entry.type})`);
  }
  console.log(ok ? "self-check: all providers OK" : "self-check: FAILED");
  if (!ok) process.exitCode = 1;
}

async function cmdSetup(argv) {
  const { flags } = parseFlags(argv, SETUP_FLAGS);
  const path = flags.config ? resolve(flags.config) : configPath();
  let data = {};
  if (existsSync(path)) {
    try {
      data = JSON.parse(readFileSync(path, "utf8"));
    } catch (err) {
      // Never silently destroy a config the user could fix — abort and let
      // them repair or remove the file.
      throw new Error(
        `existing config ${path} is not valid JSON (${err.message}); fix or remove it before running setup`,
      );
    }
  }
  data.providers ??= {};
  // One kukuroo-family provider per config: re-run on an old config keeps
  // updating its "push-sillik" entry rather than stacking a second one.
  const key = data.providers["push-sillik"] ? "push-sillik" : "kukuroo";
  const existing = data.providers[key] ?? {};
  // The token may already be in the config — allow updating baseUrl (or the
  // default provider) without re-supplying it.
  const token = flags.token ?? process.env.OMP_NOTIFY_TOKEN ?? existing.token;
  if (!token) {
    throw new UsageError(
      "setup requires --token <token> (or the OMP_NOTIFY_TOKEN env var) when no token is configured yet",
    );
  }
  const baseUrl = flags["base-url"] ?? existing.baseUrl;
  data.defaultProvider = flags["default-provider"] ?? data.defaultProvider ?? key;
  data.providers[key] = {
    // keep unknown custom fields on the entry, not just baseUrl
    ...existing,
    type: existing.type === "push-sillik" ? "push-sillik" : "kukuroo",
    token,
    ...(baseUrl ? { baseUrl } : {}),
  };
  mkdirSync(dirname(path), { recursive: true });
  // mode 0600 at creation — the token must never exist world-readable, even
  // for the window before the chmod below (which hardens pre-existing files).
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
  console.log(`notify: wrote ${path} (chmod 600)`);
  if (!baseUrl) {
    console.error(
      "notify: warning — no baseUrl set; sends will fail until you run " +
        "`notify setup --base-url https://<your-kukuroo-host>`",
    );
  }
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

const COMMANDS = {
  send: cmdSend,
  test: cmdTest,
  providers: cmdProviders,
  "self-check": cmdSelfCheck,
  setup: cmdSetup,
};

function usage() {
  return [
    "notify — send push notifications to your phone",
    "",
    "Usage:",
    "  notify send --title <text> [--message <text>] [--navigate <url>] [--provider <name>]",
    "  notify test [--provider <name>]",
    "  notify providers",
    "  notify self-check",
    "  notify setup --token <token> [--base-url <url>] [--config <path>] [--default-provider <name>]",
    "",
    "The token may come from the OMP_NOTIFY_TOKEN env var instead of --token.",
    "The kukuroo provider also needs --base-url: the origin of your Kukuroo web push worker",
    "  (https://kukuroo.cc/), e.g. https://push.example.com. Re-running setup without --base-url",
    "  preserves the existing value.",
    "Config: ~/.config/omp-notify/config.json (override with OMP_NOTIFY_CONFIG)",
  ].join("\n");
}

async function main() {
  const [cmd, ...argv] = process.argv.slice(2);
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    console.log(usage());
    if (!cmd) process.exitCode = 2;
    return;
  }
  const handler = COMMANDS[cmd];
  if (!handler) {
    console.error(`notify: unknown command "${cmd}"`);
    console.error(usage());
    process.exitCode = 2;
    return;
  }
  try {
    await handler(argv);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (err instanceof UsageError) {
      console.error(`notify: ${msg}`);
      process.exitCode = 2;
    } else {
      console.error(`notify: ${msg}`);
      process.exitCode = 1;
    }
  }
}

main();
