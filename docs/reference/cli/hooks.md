# `nexus hooks`

List, grant and revoke the Nexus-Hub hooks a workspace may run before a coding tool call. Does not require a running sidecar. Needs the built `out/` tree; from a source checkout run `npm run build` first.

Three inputs decide whether a hook runs:

- Selection: the workspace lists hook names in `.nexus/hooks.json`, for example `{ "preToolUse": ["git-guardrails"] }`. Selection alone runs nothing, so a cloned repository can select a hook but cannot grant it.
- Grant: `nexus hooks grant` records the workspace, the hook file, its exact SHA-256, the interpreter and the arguments in `~/.nexus/hub-hook-grants.json`. Only this explicit command writes a grant.
- Catalog: the hook must be an executable hook (`.ps1`, `.sh` or `.py`) directly inside the synced catalog's `hooks/` folder.

A selected hook that is unknown, not granted, changed since its grant, a link, or outside the hooks folder is refused before any process starts, and the tool call is blocked.

## Subcommands

`nexus hooks list [--workspace <dir>]` prints the hooks the workspace selected.

`nexus hooks grant <hook> [--workspace <dir>]` grants one hook for the workspace, bound to the hook file's current bytes. Grant it again after the hook file changes.

`nexus hooks revoke <hook> [--workspace <dir>]` removes that grant.

`--workspace` defaults to the current folder. `--json` is a boolean.

## Output

Plain text on stdout:

- `list`: `selected in <workspace>: <hook>, <hook>`, or `(none)`.
- `grant`: `granted <hook> for <workspace>`, then the hook file and its sha256.
- `revoke`: `revoked <hook> for <workspace>`, or `no grant for <hook> in <workspace>`.

With `--json`, one JSON value ([contract.md](contract.md)):

- `list`: `{"workspace":"<dir>","selected":["git-guardrails"]}`
- `grant`: `{"hook":"git-guardrails","workspace":"<dir>","file":"<path>","sha256":"<hex>"}`
- `revoke`: `{"hook":"git-guardrails","workspace":"<dir>","removed":true}`

## Errors

| Condition | stderr | exit |
|---|---|---|
| missing subcommand or hook name | `expected list, grant <hook> or revoke <hook>` | 2 |
| `.nexus/hooks.json` unreadable or not valid JSON | the file and the reason | 1 |
| the hook is not an executable hook in the catalog's `hooks/` folder | the reason | 1 |
| build artifact missing | `HubHookRunner build artifact missing` | 1 |
