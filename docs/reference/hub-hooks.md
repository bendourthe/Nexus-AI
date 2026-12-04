# Hub Hooks

Nexus can run Nexus-Hub hook scripts (for example `git-guardrails`) before a coding tool changes anything. This works the same in the desktop app and in the VS Code extension. A hook runs only when three things agree: the workspace selected it, you granted it, and the synced catalog still holds the exact file you granted.

## Selecting

A workspace selects hooks by name in `.nexus/hooks.json`:

```json
{ "preToolUse": ["git-guardrails", "large-file-guard"] }
```

Selecting runs nothing on its own. A cloned repository can select hooks, but it cannot grant them.

## Granting

Grant a hook for one workspace from a terminal:

```
nexus hooks grant git-guardrails --workspace C:\path\to\project
nexus hooks list --workspace C:\path\to\project
nexus hooks revoke git-guardrails --workspace C:\path\to\project
```

The grant is stored in `~/.nexus/hub-hook-grants.json`. It records the workspace, the hook file, the file's SHA-256, the interpreter and its arguments. If a Hub update changes the hook file, the hook is refused until you review it and grant it again.

## What Runs

- Only the terminal, write, create, edit and delete tools are checked. Reads, lists and searches are not.
- On Windows the `.ps1` hook runs under `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File`; elsewhere the `.sh` hook runs under `bash`. A `.py` hook runs under Python.
- Files starting with `_` (shared helpers) and files that are not `.ps1`, `.sh` or `.py` are never run as hooks. Links and files outside the catalog `hooks/` folder are refused.
- The hook receives the tool call as Claude-Code-compatible JSON on stdin (`tool_name`, `tool_input`, `cwd`). Its working directory is the workspace. Its environment keeps only system and home variables, so tokens and keys are not passed.
- Each hook has 10 seconds and 128 KiB of output. Timeout, cancellation or too much output ends the hook and every process it started.

## Results

| Hook result | Effect on the tool call |
|---|---|
| Exit 0 | Allowed |
| Exit 0 with `{"decision":"block"}` or `permissionDecision: "deny"` on stdout | Blocked with the hook's reason |
| Exit 2 | Blocked with the hook's last stderr lines |
| Any other exit, timeout, cancellation, too much output | Blocked (fail closed) |
| Selected but not granted, changed since the grant, or not in the catalog | Blocked before any process starts |

A blocked call is refused before any approval prompt, so you are never asked to approve something a hook already refused.
