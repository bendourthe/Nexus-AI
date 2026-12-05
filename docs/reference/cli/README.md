# `nexus` CLI reference

Index of the agent-facing command pages. Shared stdout, stderr, and exit-code rules live in [contract.md](contract.md). The `HELP` string in `bin/nexus.mjs` is the authoritative list of commands; `cli-reference-drift` fails when this tree and that list disagree.

| Page | Group |
|---|---|
| [code.md](code.md) | `nexus code` |
| [skills.md](skills.md) | `nexus skills` |
| [memory.md](memory.md) | `nexus memory` |
| [doctor.md](doctor.md) | `nexus doctor` |
| [trace.md](trace.md) | `nexus trace` |
| [golden.md](golden.md) | `nexus golden` |
| [session.md](session.md) | `nexus session` |
| [models.md](models.md) | `nexus models` |
| [generate.md](generate.md) | `nexus generate` |
| [check.md](check.md) | `nexus check` |
| [image.md](image.md) | `nexus image` |
| [video.md](video.md) | `nexus video` |
| [context.md](context.md) | `nexus context` |
| [logs.md](logs.md) | `nexus logs` |
| [media.md](media.md) | `nexus media` |
| [screenshot.md](screenshot.md) | `nexus screenshot` |
| [capture.md](capture.md) | `nexus capture` |

Loopback commands (`session`, `models`, `generate`, `context`, `logs`, `media`, `screenshot`, `capture`) need the desktop sidecar and a bearer token. `screenshot` and `capture` return a PNG of the Nexus window only, and only with a capture grant a person approved in the Nexus Ask inbox (`nexus capture access`). Every other group runs in the `nexus` process.
