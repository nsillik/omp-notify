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

// Provider names that must never be written through a JSON merge: assigning
// to "__proto__" on a plain object mutates its prototype, and the other two
// are reachable through it — a config payload must not be able to do that.
const RESERVED_PROVIDER_NAMES = new Set(["__proto__", "prototype", "constructor"]);

// Own-property check: plain `obj[key]` reads fall through to Object.prototype,
// so a provider/default named "constructor" or "toString" would look present.
function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function loadConfig(overridePath) {
  const path = overridePath ? resolve(overridePath) : configPath();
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

const SEND_FLAGS = new Set(["title", "message", "navigate", "provider", "config"]);
const TEST_FLAGS = new Set(["provider", "config"]);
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
  const { data } = loadConfig(flags.config);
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
  const { data } = loadConfig(flags.config);
  const provider = flags.provider ?? data.defaultProvider ?? "kukuroo";
  const when = new Date().toISOString();
  // No --navigate: kukuroo defaults to its base, http providers don't use it.
  const sendArgs = [
    "--title", "omp-notify test",
    "--message", `Sent at ${when}`,
    "--provider", provider,
  ];
  if (flags.config) sendArgs.push("--config", flags.config);
  await cmdSend(sendArgs);
}

async function cmdProviders(argv) {
  const { flags } = parseFlags(argv, new Set(["config"]));
  const { path, data } = loadConfig(flags.config);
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

async function cmdSelfCheck(argv) {
  const { flags } = parseFlags(argv, new Set(["config"]));
  const path = flags.config ? resolve(flags.config) : configPath();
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

// Read all of stdin as UTF-8 — the write-config payload channel. The token
// travels on stdin, never in argv, so it cannot show up in the process list.
function readStdin() {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
}

const WRITE_CONFIG_FLAGS = new Set(["config"]);

// notify write-config — merge provider config from a JSON object on stdin.
// The /notify-setup extension collects input interactively and pipes the
// result here. Payload:
//   { "providers": { "<name>": {...} }, "removeProviders": ["<name>"], "defaultProvider": "<name>" }
// Providers are upserted; removals apply first; defaultProvider must name a
// provider present after the merge; unknown removal names are ignored.
// Write semantics match setup: never clobber an invalid existing config,
// write with mode 0600.
async function cmdWriteConfig(argv) {
  const { flags } = parseFlags(argv, WRITE_CONFIG_FLAGS);
  if (process.stdin.isTTY) {
    throw new UsageError(
      "expected a JSON object on stdin — pipe it, e.g. " +
        'echo \'{"providers":{"ntfy":{"type":"http","url":"https://ntfy.sh/x"}}}\' | notify write-config',
    );
  }
  const payload = await readStdin();
  let incoming;
  try {
    incoming = JSON.parse(payload);
  } catch (err) {
    throw new UsageError(`stdin is not valid JSON: ${err.message}`);
  }
  if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) {
    throw new UsageError(
      'stdin must be a JSON object: {"providers": {...}, "removeProviders": [...], "defaultProvider": "..."}',
    );
  }
  const incomingProviders = incoming.providers ?? {};
  if (typeof incomingProviders !== "object" || Array.isArray(incomingProviders)) {
    throw new UsageError('"providers" must be an object of name → provider config');
  }
  for (const [name, entry] of Object.entries(incomingProviders)) {
    if (!name || RESERVED_PROVIDER_NAMES.has(name)) {
      throw new UsageError(`invalid provider name "${name}"`);
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new UsageError(`provider "${name}" must be a JSON object`);
    }
  }
  const removals = incoming.removeProviders ?? [];
  if (!Array.isArray(removals) || removals.some((n) => typeof n !== "string")) {
    throw new UsageError('"removeProviders" must be an array of provider names');
  }
  const path = flags.config ? resolve(flags.config) : configPath();
  let data = {};
  if (existsSync(path)) {
    try {
      data = JSON.parse(readFileSync(path, "utf8"));
    } catch (err) {
      // Never silently destroy a config the user could fix — abort and let
      // them repair or remove the file (same rule as setup).
      throw new Error(
        `existing config ${path} is not valid JSON (${err.message}); fix or remove it before running write-config`,
      );
    }
    // Valid JSON with the wrong shape is just as destructive to merge into —
    // an array/primitive drops the merged providers on write, and a string
    // throws mid-merge. Abort instead (same never-clobber rule as above).
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new Error(
        `existing config ${path} is not a JSON object; fix or remove it before running write-config`,
      );
    }
    if (
      data.providers !== undefined &&
      (data.providers === null || typeof data.providers !== "object" || Array.isArray(data.providers))
    ) {
      throw new Error(
        `existing config ${path} has an invalid "providers" value (expected an object); fix or remove it before running write-config`,
      );
    }
  }
  data.providers ??= {};
  const removed = [];
  for (const name of removals) {
    // Empty names are ignored. Reserved names are fine to delete here —
    // delete on a non-own key is a no-op, and own keys are always safe to
    // remove (the add-side guard exists because assignment would pollute).
    if (!name) continue;
    if (hasOwn(data.providers, name)) removed.push(name);
    delete data.providers[name];
  }
  for (const [name, entry] of Object.entries(incomingProviders)) {
    data.providers[name] = entry;
  }
  // A removed provider must not leave a stale default behind — repoint to
  // the first remaining provider, or drop the key when none are left.
  if (data.defaultProvider !== undefined && !hasOwn(data.providers, data.defaultProvider)) {
    const remaining = Object.keys(data.providers);
    if (remaining.length) data.defaultProvider = remaining[0];
    else delete data.defaultProvider;
  }
  if (incoming.defaultProvider !== undefined) {
    if (typeof incoming.defaultProvider !== "string" || !hasOwn(data.providers, incoming.defaultProvider)) {
      throw new UsageError(`defaultProvider "${incoming.defaultProvider}" is not a configured provider`);
    }
    data.defaultProvider = incoming.defaultProvider;
  }
  mkdirSync(dirname(path), { recursive: true });
  // mode 0600 at creation — a token written here must never exist
  // world-readable, even for the window before the chmod below.
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
  const parts = [];
  const added = Object.keys(incomingProviders);
  if (added.length) parts.push(`providers: ${added.join(", ")}`);
  if (removed.length) parts.push(`removed: ${removed.join(", ")}`);
  if (incoming.defaultProvider !== undefined) parts.push(`default: ${incoming.defaultProvider}`);
  console.log(`notify: wrote ${path} (chmod 600)` + (parts.length ? `; ${parts.join("; ")}` : ""));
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
  "write-config": cmdWriteConfig,
};

function usage() {
  return [
    "notify — send push notifications to your phone",
    "",
    "Usage:",
    "  notify send --title <text> [--message <text>] [--navigate <url>] [--provider <name>] [--config <path>]",
    "  notify test [--provider <name>] [--config <path>]",
    "  notify providers [--config <path>]",
    "  notify self-check [--config <path>]",
    "  notify setup --token <token> [--base-url <url>] [--config <path>] [--default-provider <name>]",
    "  notify write-config [--config <path>]   (provider JSON on stdin)",
    "",
    "write-config merges a JSON object from stdin into the config:",
    "  {\"providers\": {\"<name>\": {...}}, \"removeProviders\": [\"<name>\"], \"defaultProvider\": \"<name>\"}",
    "  — upserts each provider, applies removals, and validates defaultProvider",
    "    against the providers present after the merge. Used by /notify-setup.",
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
