import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { execFile } from "node:child_process";

const pkgDir = dirname(dirname(fileURLToPath(import.meta.url)));
const notifyCli = join(pkgDir, "bin", "notify.mjs");

// Async spawn of the CLI (callback execFile: node:child_process/promises is
// not available under bun). Rejects with the error carrying stdout/stderr on
// non-zero exit, and error.killed set on timeout — never blocks the event loop.
function runCli(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [notifyCli, ...args],
      { encoding: "utf8", timeout: 30_000 },
      (error, stdout, stderr) => {
        if (error) {
          (error as { stdout?: string; stderr?: string }).stdout = stdout;
          (error as { stdout?: string; stderr?: string }).stderr = stderr;
          reject(error);
        } else {
          resolve({ stdout, stderr });
        }
      },
    );
  });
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

        // runCli is async — a send must never block the agent's event loop.
        const { stdout, stderr } = await runCli(sendArgs);
        ctx.ui.notify((stdout ?? "").trim() || (stderr ?? "").trim() || "notify: sent", "info");
      } catch (err) {
        const e = err as { stderr?: string; stdout?: string; killed?: boolean; message?: string };
        const detail = (e.stderr ?? "").trim() || (e.stdout ?? "").trim();
        // CLI output already carries its own "notify: ..." prefix
        const msg = detail || (e.killed ? "notify: timed out" : "notify: " + (e.message || "failed"));
        ctx.ui.notify(msg, "error");
      }
    },
  });
}
