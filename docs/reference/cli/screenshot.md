# `nexus screenshot`

Read a PNG of the Nexus window. Output rules: [contract.md](contract.md). Requires a running sidecar and the same token, host, and port rules as [session.md](session.md).

The capture is the Nexus application window only. It does not include other applications or the rest of the desktop. It does include whatever the window shows, so it needs a capture grant that a person approved in the Nexus Ask inbox. Get one with `nexus capture access`; the steps are in [capture.md](capture.md).

## Subcommands

`nexus screenshot` has no subcommand.

`nexus screenshot --caller <id> --run <id> --grant <id> [--out <file>] [--json] [--token <t>] [--host <h>] [--port <p>]`

`--out` writes the PNG bytes to that file and still prints the JSON record on stdout. `--json` is a boolean.

## JSON shape

One JSON value:

```json
{"scope":"nexus-window","route":null,"width":1280,"height":800,"mediaType":"image/png","pngBase64":"<base64>"}
```

`scope` is always `nexus-window`. `route` is null because this command captures the window as it is.

## Errors

| Condition | stderr or error code | exit |
|---|---|---|
| `--out` has no path | `--out requires a file path` | 2 |
| `--caller`, `--run` or `--grant` missing | `--<flag> is required` | 2 |
| no grant, an expired or released grant, or another caller's grant | `FORBIDDEN` | 1 |
| no Ask inbox | `APPROVAL_UNAVAILABLE` | 1 |
| window capture is not attached | unavailable message | 1 |
| sidecar not listening | sidecar-down message | 1 |
| missing token | auth message | 1 |
