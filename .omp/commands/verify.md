---
name: verify
description: Run the omp-notify verification battery — extension syntax check, CLI self-check, provider listing, and a real test delivery.
---

# Verify plugin changes

Run before finishing any change to `src/`, `bin/`, or `skills/`.
All scratch output goes to `tmp/` (gitignored); never commit it.

## Steps

1. **Extension syntax check** — the extension entry must compile under the bun
   target:

   ```sh
   bun build --target=bun src/index.ts >/dev/null
   ```

   Plain `bun build` defaults to the browser target and fails on `node:`
   imports; `--target=bun` is required. Exit 0 means the syntax is valid.

2. **CLI self-check** — config parses and every configured provider has a
   registered type (no network):

   ```sh
   bun bin/notify.mjs self-check
   ```

   Expected: exit 0, `ok: <name> (kukuroo)` for each kukuroo-family provider
   (and `ok: <name> (http)` for http ones), and `self-check: all providers OK`.
   A kukuroo provider missing `token` or `baseUrl` is reported as FAIL.

3. **Provider listing**:

   ```sh
   bun bin/notify.mjs providers
   ```

   Expected: exit 0, the config path, and each configured provider.

4. **Real end-to-end delivery** — sends a push to the phone via the default
   provider:

   ```sh
   bun bin/notify.mjs test
   ```

   Expected: exit 0 and `notify: sent via "<provider>" (N delivered)` with
   `N >= 1`. Exit 1 with the `0 delivered` warning means the server accepted
   the request but no device received it — treat that run as failed.

## Acceptance

- Steps 1–3 exit 0 with the expected output.
- Step 4 exits 0 with `delivered >= 1` and the notification actually appears
  on the phone.
- Report the exact exit codes and CLI output lines as evidence.
