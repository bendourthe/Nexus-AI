# Vision adapter probe

## Isolation verification

The first profile comparison failed during overlapping suite activity. The real Nexus tree increased by one file and 68 bytes. The only recent writes were an empty badcmd log and a diffusion runtime log, both dated before the first application launch. The real VS Code settings digest stayed unchanged. No real logs were edited or removed to obtain a match.

The subsequent verification ran after the suites stopped, using the same package, handler and adapter settings with a fresh scratch profile. VisionPsy2 sent the text-only projection below on port 58454 (host PID 2228). The Qwen control on port 54999 (host PID 73184) again stopped at the budget guard. Neither listener nor host remained active. The final scratch profile and four earlier scratch trees remain outside the repository pending cleanup.

Before and after the clean verification, the real Nexus tree held 36,000 files totaling 183,749,540,575 bytes. Its digest was `efefe0d7153e97f059c00a350254cbacd0f6f037983864b53eec74853f8bfc42`. For each file in sorted depth-first traversal the SHA-256 input was its UTF-8 relative path with forward slashes, a null byte and its binary SHA-256 digest. VS Code settings SHA-256 remained `bc537cec5bf547d31b37b4034c57539e0881e5f6cfc4fed10b3ed34b4e61415c`.

## Packaged extension on December 20

VS Code 1.148.0 loaded the extracted Windows VSIX with SHA-256 `9EF0CADD7C06BC7454FBF6280A9BBA143921F57E74BD2F98E92D6B6BC722D92A` in disposable profiles. Each profile set a single loopback OpenAI adapter and isolated the user, data, extension and temporary directories. The test opened `nexus.coding.newChat`, filled the real composer with `pixel`, pasted a synthetic PNG through its paste event and submitted once per model. No model ran. The listener retained the model, final user message and stream field only.

| Model | Observation |
| --- | --- |
| VisionPsy2-850M-q4_k_m-imat.gguf | Port 59978, host PID 600. The request reached the listener without an image. |
| qwen3.5-echo | Port 57768, host PID 40448. The composer showed pixel.png. No POST arrived in 20 seconds. |

VisionPsy2 request projection

```json
{"model":"VisionPsy2-850M-q4_k_m-imat.gguf","messages":[{"role":"user","content":"pixel"}],"stream":true}
```

The Qwen control displayed "Image token cost is unknown for this coding request. Remove optional images or use a qualified vision path". The image reached the request budget check in `modules/coding/runtime/outputBudget.ts`, which requires a positive image token count. No request was retried after this refusal. The earlier client capture (B) demonstrates serialization only. The packaged run confirms C for VisionPsy2. A was not observed. D describes the desktop source path. The serving gateway's adapter registry does not select the desktop Chat client. The manifest vision capability does not control the model-name or token-budget checks. Track the discrepancy with `docs/reference/llamacpp-loopback-adapter.md` when reconciling the shared ledger.

Two startup attempts on ports 58948 and 57248 ended before the composer was available. A local console encoding error followed the successful VisionPsy2 capture. The four test hosts exited and none of the four ports remained listening. No adapter was registered in a real profile. Automatic approval review rejected recursive removal of the four temporary profile directories. Cleanup remains open.

### Application echo handler

The class below has SHA-256 `7003b74388182e0fb947e37657e2f3ab32f6caa954a7cb6aee91ee1d8c3822f3` with UTF-8, LF and no final newline. The harness supplied the model ID and a threading event and bound a ThreadingHTTPServer to 127.0.0.1 on an ephemeral port.

```python
class Echo(BaseHTTPRequestHandler):
 def log_message(self,*args): pass
 def reply(self,data,ct='application/json'):
  self.send_response(200); self.send_header('Content-Type',ct); self.end_headers(); self.wfile.write(data)
 def do_GET(self):
  if self.path=='/v1/models': self.reply(json.dumps({'data':[{'id':model}]}).encode())
  else: self.send_error(404)
 def do_POST(self):
  if self.path!='/v1/chat/completions': self.send_error(404); return
  n=int(self.headers.get('content-length',0))
  if not 0<n<1048576: self.send_error(413); return
  data=json.loads(self.rfile.read(n))
  msgs=[m for m in data.get('messages',[]) if m.get('role')=='user']
  print('capture',json.dumps({'model':data.get('model'),'messages':msgs[-1:],'stream':data.get('stream')}),flush=True)
  received.set()
  self.reply(b'data: {"choices":[{"index":0,"delta":{"content":"echo"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n','text/event-stream')
```

## Source observations

At `a41a00b767ce564e56eaef9491d0bd910a25e993`, `desktop/sidecar/src/chat/chatMessageHandler.ts` defaults to `createHeadlessOllamaClient()`. The separate `desktop/sidecar/src/serving/servingRuntime.ts` resolves local adapters for the gateway. Clarify the boundary in the [adapter guide](../../../../../reference/llamacpp-loopback-adapter.md) after verification. A registered serving adapter alone does not establish that desktop Chat selects it.

`modules/coding/config/ModelCapabilities.ts` matches Qwen 3.5 by model name. `modules/coding/llm/toolHistory.ts` copies an existing `images` field. These observations do not prove which image parts leave the final transport.

## Isolated transport capture on 2026-12-19

The combined checkout used synthetic data with USERPROFILE, HOME, APPDATA, LOCALAPPDATA and temporary paths redirected to scratch. A numeric loopback echo listener served one model. The client harness rejected non-loopback fetches. The gateway used the production serving runtime, an in-memory settings store, a synthetic installed-model inventory and an enabled local API with a temporary token. The extension probe used the compiled production model gate, toLlmMessages and LocalAdapterRegistry with an in-memory VS Code configuration stub. It did not drive a VS Code window. The adapter declared OpenAI protocol, chat and vision.

An invalid fixture source of `ollama` first yielded 404 model_not_found with no outbound body. The router accepts only registry or external installed rows. Correcting the synthetic inventory to an external row, with unchanged request and adapter settings, yielded HTTP 200. The gateway received a text part and a base64 PNG image_url part. Its outbound body and the extension qwen3.5-echo outbound body were identical.

```json
{"model":"qwen3.5-echo","messages":[{"role":"user","content":"pixel","images":["iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="]}],"stream":true}
```

Extension VisionPsy2-850M-q4_k_m-imat.gguf outbound body

```json
{"model":"VisionPsy2-850M-q4_k_m-imat.gguf","messages":[{"role":"user","content":"pixel"}],"stream":true}
```

Findings B and C were observed. No OpenAI image_url part reached the synthetic adapter. The alias passed the extension model-name gate, while VisionPsy2 did not. Both clients forwarded images in the Ollama shape when present. A server expecting only OpenAI parts would miss the image. The manifest vision flag did not override the model-name gate. D remains a source finding about the normal desktop Chat code path, distinct from this serving gateway capture.

The extension listener was 127.0.0.1:55604 (PID 61916), the gateway probe listener 127.0.0.1:49259 (PID 34944). The gateway stopped, temporary adapter settings were cleared and the Node processes exited. The registry and request bodies lived in memory. Temporary profile directories were left in place. No real profile was accessed, so no before-and-after real-profile digest comparison is claimed. A full application probe with verified cleanup remains open.

## Echo source

SHA-256 `744f9717a313a406da3146dfa67039c8882f71413d0f514e97f31208e7aa87b1` over UTF-8 with LF and no final newline. The source ran inside the scratch Node harness.

```js
const { createServer } = require("node:http");
const bodies = [];
const server = createServer(async (req, res) => {
  if (req.url === "/v1/models") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "qwen3.5-echo" }] }));
    return;
  }
  if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
    res.writeHead(404).end();
    return;
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 1048576) {
      res.writeHead(413).end();
      return;
    }
    chunks.push(chunk);
  }
  bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.end('data: {"choices":[{"index":0,"delta":{"content":"echo"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
});
server.listen(0, "127.0.0.1");
```
