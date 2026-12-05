# Code Actions

Support tier: internal-compatible. The compiled CLI and runtime API run bounded, explicitly enabled local programs. Installed desktop/VSIX behavior is not proven here. T010 owns DF-35 qualification; T131 owns final-byte reconciliation.

The `nexus code run` command evaluates JavaScript or Query DSL against a supplied JSON snapshot.

From the project directory in Windows PowerShell, build with `npm run build`, then run `node bin/nexus.mjs code run --enabled --source "6*7" --json`. Expected output is `{"ok":true,"output":"42"}` and exit code 0. Without `--json`, the result is `42`. Without `--enabled`, the command reports the missing opt-in on stderr and exits 2. Invalid invocation leaves stdout empty; execution failure reports its reason on stderr and exits 1. The command does not call a model.

Use `--data` for a JSON object supplied as the program's `input` snapshot. The worker receives a copy; changing it does not change the caller's data. `--language query` interprets `--source` as a Query DSL object. A query such as `{"from":"files","where":{"kind":"ts"},"select":["path"],"limit":10}` selects rows from the supplied `files` array. Filters compare literal field values for equality. Projection uses named fields. The limit defaults to 100 and may be 1 through 1,000. Unknown query operators and prototype-related field names are refused.

| Boundary | Limit |
| --- | --- |
| JavaScript source | 64 KiB |
| Supplied JSON snapshot | 256 KiB |
| Returned worker result | 64 KiB |
| Guest memory | 8 MiB |
| Guest stack | 256 KiB |
| Worker JavaScript heap | 32 MiB old generation, 8 MiB young generation |
| Execution deadline | 5 seconds by default; runtime API accepts 1 through 10,000 milliseconds |
| Active code runs per process | 2, including pending file actions; excess requests are refused without a worker or queue |
| Declared file actions | At most 16 |

JavaScript runs in a fresh QuickJS WebAssembly module inside a disposable Node worker. The guest has no Node or browser host APIs, filesystem/network functions, or module loader. The worker has no inherited environment variables or Node execution arguments. Only synchronous JSON results are supported. CPU exhaustion, memory exhaustion, oversized output, malformed programs and cancellation return a refusal. The package has not undergone an independent security audit; the v2.17 task evidence records the exercised controls and their limits.

The CLI provides no mutation dispatcher. A returned `actions` array that asks for file operations is refused with a reason on stderr and exit code 1. The runtime API reports `deny: "permission"`. JSON agent tool calls remain the default; enabling this command does not change a model, session or persistent setting.

The asynchronous runtime API `runCodeAsAction(request, port?)` accepts the same source, language and data, plus an `AbortSignal`. A program may return `{value, actions: [{tool, args}]}`. Only `read_file`, `write_file`, `edit_file` and `create_file` requests are accepted. The host adapter `createGuardedCodeActionPort` routes each request through the existing headless tool guards, permissions deny policy and confirmation owner. It checks the host's snapshot revision before dispatch and after approval, and serializes competing actions through one project-owned port. A host must reuse that port per project and provide an authoritative revision function covering the relevant files; the guest never supplies that function. A missing revision, missing approval, changed project or cancelled request prevents the next effect. Earlier successful actions are not rolled back if a later action fails.

Source: the [QuickJS package documentation](https://github.com/justjake/quickjs-emscripten) describes the VM limits and its audit status. This integration pins the core and release-only WASM packages to 0.32.0 and preserves their MIT licenses.

File-action results report `completedActions` for acknowledged successes. Earlier actions are not rolled back when a later approval is denied. If the host cannot confirm the revision after a successful write, the batch stops and tells the caller to inspect the project before retrying. An operation that throws may have had an effect; a count of zero is not a claim of atomic rollback.
