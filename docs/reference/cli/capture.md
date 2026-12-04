# `nexus capture`

Read a PNG of the Nexus window, optionally after opening one pillar route, and manage the capture grant that every window capture needs. Output rules: [contract.md](contract.md). Requires a running sidecar and the same token, host, and port rules as [session.md](session.md).

The capture is the Nexus application window only. It does not include other applications or the rest of the desktop. It does include whatever the window shows, such as chats, code and images, so the app token alone is not enough: a person must approve capture access in the Nexus Ask inbox first.

## Capture access

1. `nexus capture access --caller <id> --run <id>` asks for access. A request appears in the Nexus Ask inbox with a request code; the person approves it only when the agent shows the same code.
2. `nexus capture status --request <id> --caller <id> --run <id>` reports `pending`, `approved` (with `grantId` and `expiresAt`), `denied`, or `expired`.
3. Pass the grant to `nexus capture` or [`nexus screenshot`](screenshot.md) with `--caller`, `--run` and `--grant`. A grant lasts 10 minutes and works only for the caller id and run id it was requested for.
4. `nexus capture release --caller <id> --run <id> --grant <id>` ends the grant early.

Caller and run ids are 1-128 letters, digits, `.`, `_`, `:` or `-`. They are reported by the requester and are not verified, which is why the request code exists.

## Subcommands

`nexus capture access --caller <id> --run <id>`

`nexus capture status --request <id> --caller <id> --run <id>`

`nexus capture release --caller <id> --run <id> --grant <id>`

`nexus capture [--route <path>] --caller <id> --run <id> --grant <id> [--out <file>] [--json] [--token <t>] [--host <h>] [--port <p>]`

`--route` may only be `/chatbot`, `/coding`, `/images`, or `/videos`. `--out` writes the PNG bytes to that file and still prints the JSON record on stdout. `--json` is a boolean.

## JSON shape

`access`: `{"requestId":"<uuid>","state":"pending"}`

`status`: `{"state":"approved","grantId":"<uuid>","expiresAt":1767225600000}`, or `{"state":"pending"}`, `{"state":"denied"}`, `{"state":"expired"}`.

`release`: `{"ok":true}`

`nexus capture`:

```json
{"scope":"nexus-window","route":"/coding","width":1280,"height":800,"mediaType":"image/png","pngBase64":"<base64>"}
```

`scope` is always `nexus-window`. `route` is the pillar that was opened, or null when `--route` was omitted.

## Errors

| Condition | stderr or error code | exit |
|---|---|---|
| `--route` is not one of the four pillar paths | `--route must be /chatbot, /coding, /images, or /videos` | 2 |
| `--out` has no path | `--out requires a file path` | 2 |
| `--caller`, `--run`, `--grant` or `--request` missing | `--<flag> is required` | 2 |
| no grant, an expired or released grant, or another caller's grant | `FORBIDDEN` | 1 |
| no Ask inbox, or too many requests waiting | `APPROVAL_UNAVAILABLE` | 1 |
| window capture is not attached | unavailable message | 1 |
| sidecar not listening | sidecar-down message | 1 |
| missing token | auth message | 1 |
