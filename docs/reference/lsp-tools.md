# LSP Tools

The coding agent's `lsp_definition` and `lsp_references` tools ask a real language server where a symbol is defined and where it is used. They are served by `core/coding/lsp/LspClient.ts` through `core/coding/lsp/LspMcpServer.ts`, in process, with no network port.

## Supported Servers

| Language | Server | Command looked up | Install (manual, opt-in) |
| --- | --- | --- | --- |
| TypeScript and JavaScript | typescript-language-server | `typescript-language-server --stdio` | `npm install -g typescript-language-server typescript` |
| Python | python-lsp-server | `pylsp` | `pipx install "python-lsp-server[all]"` or `pip install python-lsp-server` |
| Rust | rust-analyzer | `rust-analyzer` | `rustup component add rust-analyzer` |

Nexus never installs a language server for you. The command is resolved on `PATH` before anything starts (on Windows the `.cmd` shims npm installs are found through `PATHEXT` and started through a hidden shell).

## When a Server Is Missing

- **Not on PATH**: the tool returns `ok: false` with `LSP server for <language> (<server>) is not installed. Install it with: <command>`. Nothing is started, and the missing-server warning is emitted once per language.
- **Starts but cannot run** (for example a `rustup` proxy without the `rust-analyzer` component, which prints `Unknown binary 'rust-analyzer.exe'`): the tool returns `could not start: <the server's own message>` plus the install command, and the language is reported once as unavailable.
- In both cases the tool never answers with a text search instead. Use the code-graph tools (`codegraph_*`) for symbol lookups that do not need a language server.

## How Requests Run

1. The workspace root sent in `initialize` is the closest folder above the file that contains `package.json`, `tsconfig.json`, `pyproject.toml`, `setup.py` or `Cargo.toml`, else the file's own folder.
2. The file is opened with `didOpen`, then `textDocument/definition` or `textDocument/references` is sent. A server that is still indexing may first answer with an import binding or an empty list.
3. `shutdown` sends `shutdown` and `exit`, waits up to 3 seconds, then ends the whole server process tree so no helper process keeps workspace files locked.

## Limits

Only definition and references are supported. Completion, diagnostics, document symbols, semantic tokens, version negotiation and server-to-client requests are not claimed; they are added only together with a real consumer that needs them.

## Live Check

`tests/integration/lsp-live.test.ts` runs initialize, didOpen, definition, references and shutdown against real servers when `NEXUS_LSP_LIVE_DIR` points at a folder with pinned, separately provisioned servers (`ts/node_modules/.bin/typescript-language-server`, `py/Scripts/pylsp`, `ra/rust-analyzer`). It is skipped otherwise and installs nothing.
