# Coding Session Streams

The Coding stream is internal-compatible. Local source UI, compiled sidecar RPC and Windows terminal controls are recorded in [the v2.17 T011 evidence](../releases/v2/v2.17/development/v2.17.0-turnlifecycle-evidence.json). Installed-build qualification belongs to T118 and remains OPEN. The Windows computer-use helper was unavailable during the source check; no native screen observation is claimed by those controls.

## Transport

`coding.session.sendMessage` still returns `{ sessionId, events }` for existing callers. The desktop uses the Tauri `ipc_stream` command with a per-request `onEvent` channel. Before the final response, the sidecar writes `coding.session.event` notifications carrying the originating RPC `requestId` and an envelope in `params`. The Rust bridge routes each notification only to that outstanding request's channel and retires it when the response arrives.

| Envelope field | Contract |
|---|---|
| `version` | `1` |
| `sessionId` | Session receiving this prompt |
| `turnId` | Manager-generated ID persisted with the turn |
| `runId` | Manager-generated ID shared with the runner and approvals |
| `sequence` | Consecutive integer starting at zero |
| `event` | Existing Coding event union: request budget, token, reasoning delta, tool header, argument delta, result or terminal `done` |

The manager accepts a tool's arguments and result only after its unique header. It permits one terminal event and ignores subsequent events and final-array replays. It refuses invalid events, more than 10,000 events, a serialized event larger than 256 KiB, or more than 4 MiB of aggregate serialized events. A refused stream stops with an error. Tool dispatch still requires the request-integrity checks; displaying provisional model text does not authorize a tool call.

## Ownership

Stop revokes the run's abort signal, resolves pending approvals as denied and saves the captured partial turn once. Delete and archive cancel before disposing of the live record. Restore refuses an active run. Disconnect invalidates queued turns as well as active runs. A runner that ignores cancellation cannot append late events or persist a second turn. The page retires its callback on Stop, session changes and unmount, validates envelope ownership and order, and clears pending/beam state on a terminal frame before waiting for the final RPC response.

Persisted turns add optional `turnId`, `runId`, `status` and `finishReason` fields. Status is `running`, `complete`, `interrupted` or `error`; older files remain readable. A turn found as `running` during hydration is exposed as interrupted with reason `disconnected`. This does not claim that every in-flight delta survives an abrupt process crash; cancellation and terminal paths save the partial text, and broader durable-transcript work is tracked separately.

## Cancellation

The signal reaches the Ollama HTTP stream, guarded tools and terminal launcher. Windows terminal cancellation uses the system `taskkill /T /F` utility for the owned shell and descendants. POSIX launches use an owned process group terminated on abort. Cancellation also applies when the sandbox setting is off; it does not enable the sandbox or change its enforcement report. Windows descendant termination was observed locally. POSIX execution remains unqualified on this Windows host. An abandoned native request or a disconnected channel requests scoped cancellation; an RPC timeout does the same.

The Chat pillar has its own runner, session and voice lifecycle. Coding stream evidence does not establish Chat streaming or cancellation.
