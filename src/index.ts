import type { ExtensionAPI, ExtensionUIContext } from "@oh-my-pi/pi-coding-agent";

import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { existsSync, readFileSync } from "node:fs";
import { execFile } from "node:child_process";

const pkgDir = dirname(dirname(fileURLToPath(import.meta.url)));
const notifyCli = join(pkgDir, "bin", "notify.mjs");

// Async spawn of the CLI (callback execFile: node:child_process/promises is
// not available under bun). Rejects with the error carrying stdout/stderr on
// non-zero exit, and error.killed set on timeout — never blocks the event loop.
// `stdin` (when given) is piped to the child — write-config receives the
// provider payload there so the token never appears in the process list.
// Promise.withResolvers needs Node >= 18.17 — a plain deferred works on every
// supported runtime.
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function spawnCli(args: string[], stdin?: string): Promise<{ stdout: string; stderr: string }> {
  const { promise, resolve, reject } = deferred<{ stdout: string; stderr: string }>();
  const child = execFile(
    process.execPath,
    [notifyCli, ...args],
    { encoding: "utf8", timeout: 30_000 },
    (error, stdout, stderr) => {
      if (error) {
        // Attach the captured output so the caller can surface CLI errors.
        Object.assign(error, { stdout, stderr });
        reject(error);
      } else {
        resolve({ stdout, stderr });
      }
    },
  );
  if (stdin !== undefined) {
    // The child can exit before consuming stdin (e.g. a usage error) — a
    // write to the closed pipe would otherwise surface as an unhandled
    // 'error' event and crash the extension process.
    child.stdin?.on("error", () => {});
    child.stdin?.end(stdin);
  }
  return promise;
}

// CLI spawn that never throws — the setup flow reports the outcome instead
// of crashing the command handler. Error text is picked from the captured
// output first (the CLI's own "notify: ..." lines), then the throw reason.
async function runCliResult(args: string[], stdin?: string): Promise<{ ok: boolean; out: string }> {
  try {
    const { stdout, stderr } = stdin === undefined ? await spawnCli(args) : await spawnCli(args, stdin);
    return { ok: true, out: (stdout ?? "").trim() || (stderr ?? "").trim() };
  } catch (err) {
    return { ok: false, out: errorDetail(err, "failed") };
  }
}

function errorDetail(err: unknown, fallback: string): string {
  if (err && typeof err === "object") {
    if ("stderr" in err && typeof err.stderr === "string" && err.stderr.trim()) return err.stderr.trim();
    if ("stdout" in err && typeof err.stdout === "string" && err.stdout.trim()) return err.stdout.trim();
    if ("killed" in err && err.killed === true) return "timed out";
  }
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

// Split command args honoring single/double quotes: /notify "task done" --navigate <url>
// An unterminated quote is a usage error, not silently absorbed into the title.
function tokenize(args: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < args.length) {
    while (i < args.length && /\s/.test(args[i])) i += 1;
    if (i >= args.length) break;
    const c = args[i];
    if (c === '"' || c === "'") {
      // Scan to the closing quote, honoring backslash escapes of the quote
      // and of the backslash itself: "say \"hi\"" -> say "hi".
      let value = "";
      let j = i + 1;
      for (; j < args.length; j++) {
        const ch = args[j];
        if (ch === "\\" && (args[j + 1] === c || args[j + 1] === "\\")) {
          value += args[j + 1];
          j += 1;
        } else if (ch === c) {
          break;
        } else {
          value += ch;
        }
      }
      if (j >= args.length) throw new Error(`unterminated quote in arguments`);
      out.push(value);
      i = j + 1;
    } else {
      const m = args.slice(i).match(/^\S+/);
      if (!m) break;
      out.push(m[0]);
      i += m[0].length;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// /notify-setup — interactive provider configuration via ctx.ui
// ---------------------------------------------------------------------------

// Provider names that must never be written through a JSON merge: assigning
// to "__proto__" on a plain object mutates its prototype (the CLI enforces
// the same list when it merges the payload). fromEntries makes "__proto__" an
// own key — a literal would set the object's prototype instead.
const RESERVED_PROVIDER_NAMES: Record<string, true> = Object.fromEntries(
  ["__proto__", "prototype", "constructor"].map((name) => [name, true]),
);

type SetupField = {
  key: string;
  title: string;
  placeholder?: string;
  required: boolean;
  validate?: (v: string) => string | null;
};

type SetupType = {
  value: string;
  defaultName: string;
  fields: SetupField[];
};

function isHttpUrl(v: string): string | null {
  try {
    const url = new URL(v);
    return url.protocol === "http:" || url.protocol === "https:"
      ? null
      : "must start with http:// or https://";
  } catch {
    return `"${v}" is not a valid URL`;
  }
}

function isJsonObject(v: string): string | null {
  try {
    const parsed = JSON.parse(v);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? null
      : 'must be a JSON object like {"Title": "{{title}}"}';
  } catch {
    return "is not valid JSON";
  }
}

const SETUP_TYPES: SetupType[] = [
  {
    value: "kukuroo",
    defaultName: "kukuroo",
    fields: [
      { key: "token", title: "Kukuroo send token", placeholder: "the send token for your worker", required: true },
      {
        key: "baseUrl",
        title: "Kukuroo worker origin (base URL)",
        placeholder: "https://push.example.com",
        required: true,
        validate: isHttpUrl,
      },
    ],
  },
  {
    value: "http",
    defaultName: "ntfy",
    fields: [
      {
        key: "url",
        title: "Push URL",
        placeholder: "https://ntfy.sh/your-topic",
        required: true,
        validate: isHttpUrl,
      },
      { key: "method", title: "HTTP method (optional)", placeholder: "POST", required: false },
      {
        key: "headers",
        title: "Headers as JSON (optional)",
        placeholder: '{"Title": "{{title}}"}',
        required: false,
        validate: isJsonObject,
      },
      { key: "body", title: "Body template (optional)", placeholder: "{{title}}: {{message}}", required: false },
    ],
  },
];

const SETUP_MENU = [
  {
    value: "kukuroo",
    label: "Add a Kukuroo provider",
    description: "Self-hosted web push worker (https://kukuroo.cc/) — needs your send token and the worker origin",
  },
  {
    value: "http",
    label: "Add a generic HTTP provider",
    description: "ntfy, Telegram, Bark, or any REST push API — url/method/headers/body templates",
  },
  { value: "remove", label: "Remove a provider", description: "Delete an entry from the config" },
  { value: "done", label: "Done — write the config", description: "Save changes and verify" },
];

// Read-only view of the current providers (names + default) so the flow can
// offer removal and pick a default. The CLI stays the only writer — the
// chmod-600 write discipline lives in notify.mjs. Absent or corrupt configs
// count as "no providers" (write-config reports a corrupt file if it exists).
function readProviderState(path: string): { names: string[]; defaultProvider?: string } {
  try {
    const data: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) return { names: [] };
    const providers =
      "providers" in data && data.providers && typeof data.providers === "object" && !Array.isArray(data.providers)
        ? data.providers
        : null;
    return {
      names: providers ? Object.keys(providers) : [],
      defaultProvider:
        "defaultProvider" in data && typeof data.defaultProvider === "string"
          ? data.defaultProvider
          : undefined,
    };
  } catch {
    return { names: [] };
  }
}

const OMIT = Symbol("omit");

// One field of the interactive form. Esc (undefined) aborts the whole flow;
// empty optional fields are omitted from the provider entry.
async function promptField(
  ui: ExtensionUIContext,
  field: SetupField,
): Promise<string | typeof OMIT | undefined> {
  for (;;) {
    const value = await ui.input(field.title, field.placeholder);
    if (value === undefined) return undefined;
    const v = value.trim();
    if (field.required) {
      if (!v) {
        ui.notify(`notify-setup: ${field.title} is required`, "warning");
        continue;
      }
      const problem = field.validate?.(v);
      if (problem) {
        ui.notify(`notify-setup: ${field.title}: ${problem}`, "warning");
        continue;
      }
      return v;
    }
    if (!v) return OMIT;
    const problem = field.validate?.(v);
    if (problem) {
      ui.notify(`notify-setup: ${field.title}: ${problem}`, "warning");
      continue;
    }
    return v;
  }
}

async function promptProviderName(
  ui: ExtensionUIContext,
  type: SetupType,
  taken: Set<string>,
): Promise<string | undefined> {
  for (;;) {
    const value = await ui.input(
      `Name for this provider (used with --provider; default "${type.defaultName}")`,
      type.defaultName,
    );
    if (value === undefined) return undefined;
    const name = value.trim() || type.defaultName;
    if (RESERVED_PROVIDER_NAMES[name]) {
      ui.notify(`notify-setup: "${name}" is a reserved name`, "warning");
      continue;
    }
    if (taken.has(name)) {
      ui.notify(`notify-setup: provider "${name}" already exists — pick another name`, "warning");
      continue;
    }
    return name;
  }
}

// Collect one provider entry. Returns undefined when the user cancels — the
// whole flow aborts then (nothing has been written yet).
async function addProvider(
  ui: ExtensionUIContext,
  type: SetupType,
  taken: Set<string>,
): Promise<{ name: string; entry: Record<string, unknown> } | undefined> {
  const name = await promptProviderName(ui, type, taken);
  if (name === undefined) return undefined;
  const entry: Record<string, unknown> = { type: type.value };
  for (const field of type.fields) {
    const value = await promptField(ui, field);
    if (value === undefined) return undefined;
    if (value === OMIT) continue;
    entry[field.key] = field.key === "headers" ? JSON.parse(value) : value;
  }
  return { name, entry };
}

// The /notify-setup command body: menu loop → build a write-config payload →
// pipe it to the CLI → self-check → optional test delivery.
async function interactiveSetup(ui: ExtensionUIContext, configFlag?: string): Promise<void> {
  // Same resolution rule as the CLI (OMP_NOTIFY_CONFIG wins over the default).
  const path = configFlag ?? process.env.OMP_NOTIFY_CONFIG ?? join(homedir(), ".config", "omp-notify", "config.json");
  const existing = readProviderState(path);
  const existingNames = new Set(existing.names);
  const additions = new Map<string, Record<string, unknown>>();
  const removals = new Set<string>();
  let defaultChoice: string | undefined;

  for (;;) {
    const byLabel = new Map(SETUP_MENU.map((m) => [m.label, m.value]));
    const choice = await ui.select("notify-setup — what do you want to do?", SETUP_MENU);
    if (choice === undefined) {
      ui.notify("notify-setup: cancelled — config unchanged", "info");
      return;
    }
    const action = byLabel.get(choice);
    if (action === "done" || action === undefined) break;
    if (action === "kukuroo" || action === "http") {
      const type = SETUP_TYPES.find((t) => t.value === action);
      if (!type) continue;
      // A name that is being removed is free to reuse — subtract pending
      // removals so re-adding it isn't blocked with a false "already exists".
      const taken = new Set(
        [...existingNames, ...additions.keys()].filter((n) => !removals.has(n)),
      );
      const added = await addProvider(ui, type, taken);
      if (added === undefined) {
        ui.notify("notify-setup: cancelled — nothing written", "info");
        return;
      }
      additions.set(added.name, added.entry);
      removals.delete(added.name);
      if (
        await ui.confirm(
          `Make "${added.name}" the default provider?`,
          "Sends without --provider go to the default provider.",
        )
      ) {
        defaultChoice = added.name;
      }
      continue;
    }
    if (action === "remove") {
      const candidates = [...new Set([...existingNames, ...additions.keys()])].filter(
        (n) => !removals.has(n),
      );
      if (candidates.length === 0) {
        ui.notify("notify-setup: no providers configured to remove", "info");
        continue;
      }
      const target = await ui.select("Which provider do you want to remove?", candidates);
      if (target === undefined) continue; // back to the menu
      removals.add(target);
      additions.delete(target);
      if (defaultChoice === target) defaultChoice = undefined;
      continue;
    }
  }

  // Single-provider configs always get a working default; multi-provider
  // configs keep the user's explicit choice (or the existing default).
  const finalNames = [...new Set([...existingNames, ...additions.keys()])].filter(
    (n) => !removals.has(n),
  );
  let newDefault = defaultChoice;
  if (newDefault === undefined && existing.defaultProvider === undefined && finalNames.length === 1) {
    newDefault = finalNames[0];
  }

  if (additions.size === 0 && removals.size === 0 && newDefault === undefined) {
    ui.notify("notify-setup: nothing to change", "info");
    return;
  }

  const payload: Record<string, unknown> = {};
  if (removals.size > 0) payload.removeProviders = [...removals];
  if (additions.size > 0) payload.providers = Object.fromEntries(additions);
  if (newDefault !== undefined) payload.defaultProvider = newDefault;

  const configArgs = configFlag ? ["--config", configFlag] : [];
  const written = await runCliResult(["write-config", ...configArgs], JSON.stringify(payload));
  ui.notify(written.out || "notify-setup: wrote config", written.ok ? "info" : "error");
  if (!written.ok) return;

  const check = await runCliResult(["self-check", ...configArgs]);
  ui.notify(check.out || "notify-setup: config OK", check.ok ? "info" : "error");

  if (
    check.ok &&
    (await ui.confirm(
      "Send a test notification now?",
      "Pushes a real test notification to your phone via the default provider.",
    ))
  ) {
    const test = await runCliResult(["test", ...configArgs]);
    ui.notify(test.out || "notify-setup: test sent", test.ok ? "info" : "error");
  }
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("notify", {
    description:
      "Send a push notification to your phone. Usage: /notify <title> [--message <text>] [--navigate <url>] [--provider <name>]",
    handler: async (args, ctx) => {
      try {
        const tokens = tokenize(args);
        const sendArgs = ["send"];
        const titleWords: string[] = [];
        let i = 0;
        while (i < tokens.length) {
          const t = tokens[i];
          if (t === "--") {
            // everything after -- is title text, flags included
            titleWords.push(...tokens.slice(i + 1));
            break;
          }
          if (t.startsWith("--")) {
            const eq = t.indexOf("=");
            const key = eq === -1 ? t.slice(2) : t.slice(2, eq);
            if (key === "message" || key === "navigate" || key === "provider") {
              const value = eq === -1 ? tokens[i + 1] : t.slice(eq + 1);
              // The --flag=value form is unambiguous — only the separate-arg
              // form can be missing a value (or have a --flag as its value).
              if (eq === -1 && (value === undefined || value.startsWith("--"))) {
                throw new Error(`missing value for --${key}`);
              }
              // A value that starts with "--" must go through the = form —
              // the CLI's separate-arg guard would reject it as a missing
              // value (--message --urgent).
              if (value.startsWith("--")) {
                sendArgs.push(`--${key}=${value}`);
              } else {
                sendArgs.push(`--${key}`, value);
              }
              i += eq === -1 ? 2 : 1;
            } else {
              throw new Error(`unknown option --${key}`);
            }
          } else {
            titleWords.push(t);
            i += 1;
          }
        }
        if (titleWords.length === 0) {
          throw new Error(
            "usage: /notify <title> [--message <text>] [--navigate <url>] [--provider <name>]",
          );
        }
        // --title=<value> form: a title that starts with "--" must not be
        // mistaken for a flag by the CLI's value guard.
        sendArgs.push("--title=" + titleWords.join(" "));

        // spawnCli is async — a send must never block the agent's event loop.
        const { stdout, stderr } = await spawnCli(sendArgs);
        ctx.ui.notify((stdout ?? "").trim() || (stderr ?? "").trim() || "notify: sent", "info");
      } catch (err) {
        const detail = errorDetail(err, "failed");
        // CLI output already carries its own "notify: ..." prefix
        const msg = detail.startsWith("notify: ") ? detail : "notify: " + detail;
        ctx.ui.notify(msg, "error");
      }
    },
  });

  pi.registerCommand("notify-setup", {
    description:
      "Interactively set up push notification providers — pick providers, enter the keys/URLs they need, and generate ~/.config/omp-notify/config.json. Usage: /notify-setup [--config <path>]",
    handler: async (args, ctx) => {
      try {
        let configFlag: string | undefined;
        const tokens = tokenize(args);
        for (let i = 0; i < tokens.length; i++) {
          const t = tokens[i];
          if (t === "--config" || t.startsWith("--config=")) {
            const eq = t.indexOf("=");
            const value = eq === -1 ? tokens[i + 1] : t.slice(eq + 1);
            if (value === undefined || value === "" || value.startsWith("--")) {
              throw new Error("missing value for --config");
            }
            configFlag = value;
            i += eq === -1 ? 1 : 0;
          } else {
            throw new Error(`unknown option ${t}`);
          }
        }
        if (!ctx.hasUI) {
          ctx.ui.notify(
            "notify-setup: interactive setup is unavailable in this mode — run `notify setup --token <token> --base-url <url>` in a terminal instead",
            "error",
          );
          return;
        }
        await interactiveSetup(ctx.ui, configFlag);
      } catch (err) {
        ctx.ui.notify("notify-setup: " + errorDetail(err, "failed"), "error");
      }
    },
  });
}
