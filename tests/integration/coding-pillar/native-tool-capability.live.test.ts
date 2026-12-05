/**
 * v2.17.0 T087 (WN-21, WN-12) -- live check against the local Ollama.
 * Env-gated: NEXUS_LIVE_OLLAMA=1 (optional NEXUS_LIVE_TOOL_MODEL, default
 * llama3.2:3b, which must be installed).
 *
 * A temporary alias of the tool model with a plain template stands in for a
 * model without native tools; it reuses the installed blob and is deleted at
 * the end. Ollama 0.32 keeps a GGUF's own chat template, so on such a runtime
 * the alias still reports `tools` and the no-tools cases log a skip instead of
 * passing. The pinned LFM2.5 entry, when installed, is verified through the
 * API only, as for an Ollama on another machine.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../../../modules/coding/config/settings.js", () => ({
  getSettings: () => ({ ollamaUrl: "http://127.0.0.1:11434", requestTimeout: 120_000 }),
  onSettingsChange: () => ({ dispose: () => {} }),
}));

const LIVE = process.env["NEXUS_LIVE_OLLAMA"] === "1";
const BASE = "http://127.0.0.1:11434";
const TOOL_MODEL = process.env["NEXUS_LIVE_TOOL_MODEL"] ?? "llama3.2:3b";
const PLAIN = "nexus-t087-notools:latest";

describe.runIf(LIVE)("native tool capability against the local Ollama (live)", () => {
  const sent: { model: string; tools: boolean }[] = [];
  const realFetch = globalThis.fetch;
  let ws: string;
  /** False when this runtime does not honor the plain template (Ollama 0.32). */
  let aliasLacksTools = false;
  const skipUnlessAliasLacksTools = (name: string): boolean => {
    if (aliasLacksTools) return false;
    console.log(`[T087 live] SKIPPED ${name}: the runtime still reports tools for ${PLAIN}, so no model without native tools is available here`);
    return true;
  };

  beforeAll(async () => {
    ws = fs.mkdtempSync(path.join(os.tmpdir(), "native-tools-live-"));
    fs.writeFileSync(path.join(ws, "a.txt"), "the secret word is heliotrope\n");
    const created = await realFetch(`${BASE}/api/create`, {
      method: "POST",
      body: JSON.stringify({ model: PLAIN, from: TOOL_MODEL, template: "{{ .Prompt }}", stream: false }),
    });
    expect(created.ok).toBe(true);
    const show = await (await realFetch(`${BASE}/api/show`, { method: "POST", body: JSON.stringify({ model: PLAIN }) })).json() as { capabilities?: unknown };
    aliasLacksTools = Array.isArray(show.capabilities) && !show.capabilities.includes("tools");
    console.log(`[T087 live] ${PLAIN} capabilities: ${JSON.stringify(show.capabilities)}`);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/api/chat") && typeof init?.body === "string") {
        const body = JSON.parse(init.body) as { model: string; tools?: unknown[] };
        sent.push({ model: body.model, tools: Array.isArray(body.tools) && body.tools.length > 0 });
      }
      return realFetch(input, init);
    });
  }, 120_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    await realFetch(`${BASE}/api/delete`, { method: "DELETE", body: JSON.stringify({ model: PLAIN }) });
    fs.rmSync(ws, { recursive: true, force: true });
  });

  it("the runtime reports no tools for the plain alias and refuses native tools for it", async () => {
    if (skipUnlessAliasLacksTools("raw refusal")) return;
    const { isNativeToolsRejection, readErrorBody, toolSupportFromShow } = await import("../../../modules/coding/llm/ollamaToolCapability.js");
    const show = await (await realFetch(`${BASE}/api/show`, { method: "POST", body: JSON.stringify({ model: PLAIN }) })).json();
    expect(toolSupportFromShow(show)).toBe("unsupported");
    const refused = await realFetch(`${BASE}/api/chat`, {
      method: "POST",
      body: JSON.stringify({ model: PLAIN, stream: false, messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "function", function: { name: "read_file", description: "Read.", parameters: { type: "object", properties: {} } } }] }),
    });
    const body = await readErrorBody(refused);
    console.log(`[T087 live] raw tools request to ${PLAIN}: HTTP ${refused.status} ${body.trim()}`);
    expect(isNativeToolsRejection(refused.status, body)).toBe(true);
  });

  it("the headless session sends native tools only where the runtime accepts them", async () => {
    const { createHeadlessOllamaClient } = await import("../../../modules/coding/llm/headlessOllamaClient.js");
    const { HeadlessAgentSession } = await import("../../../modules/coding/runtime/HeadlessAgentSession.js");
    const client = createHeadlessOllamaClient({ baseUrl: BASE, timeoutMs: 120_000 });
    expect(await client.nativeToolSupport!(TOOL_MODEL)).toBe("supported");
    const models = aliasLacksTools ? [TOOL_MODEL, PLAIN] : [TOOL_MODEL];
    if (aliasLacksTools) expect(await client.nativeToolSupport!(PLAIN)).toBe("unsupported");
    else skipUnlessAliasLacksTools("headless session without native tools");
    const reads: string[] = [];
    const tool = {
      name: "read_file", description: "Read a text file in the workspace.",
      parameters: { path: { type: "string", description: "Relative path.", required: true } },
      async execute(args: Readonly<Record<string, unknown>>) {
        reads.push(String(args["path"]));
        return { success: true, output: fs.readFileSync(path.join(ws, String(args["path"])), "utf8") };
      },
    };
    for (const model of models) {
      const events: string[] = [];
      const result = await new HeadlessAgentSession(client, [tool]).run({
        task: "Use the read_file tool to read a.txt, then tell me the secret word.",
        workdir: ws, model, toolFormat: "llama3-json", maxIterations: 3,
        llmOptions: { num_ctx: 8_192, num_predict: 256, temperature: 0 },
        onEvent: (event) => { if (event.kind === "toolCall") events.push(event.name); },
      });
      const requests = sent.filter((r) => r.model === model);
      console.log(`[T087 live] ${model}: finish=${result.finishReason} requests=${requests.length} nativeTools=${requests.map((r) => r.tools).join(",")} toolCalls=${events.join(",") || "none"}`);
      expect(result.finishReason).not.toBe("error");
      expect(requests.length).toBeGreaterThan(0);
      expect(requests.every((r) => r.tools === (model === TOOL_MODEL))).toBe(true);
    }
    console.log(`[T087 live] read_file calls executed: ${reads.join(",") || "none"}`);
  }, 600_000);

  it("the extension client drops native tools for the plain alias and the request succeeds", async () => {
    if (skipUnlessAliasLacksTools("extension client without native tools")) return;
    const { createOllamaClient } = await import("../../../modules/coding/llm/OllamaClient.js");
    const client = createOllamaClient({ baseUrl: BASE, timeoutMs: 120_000 });
    const before = sent.length;
    let text = "";
    for await (const chunk of client.streamChat({
      model: PLAIN, stream: true, messages: [{ role: "user", content: "Say OK." }], options: { num_predict: 16 },
      tools: [{ type: "function", function: { name: "read_file", description: "Read.", parameters: { type: "object", properties: {} } } }],
    })) text += chunk.message.content;
    expect(sent.slice(before).map((r) => r.tools)).toEqual([false]);
    expect(text.length).toBeGreaterThan(0);
  }, 300_000);

  it("verifies the pinned LFM2.5 pull through the API alone, as for a remote Ollama", async () => {
    const { verifyOllamaPull } = await import("../../../core/registry/ollamaDigest.js");
    const { loadCatalog } = await import("../../../core/registry/catalog.js");
    const { HttpOllamaPullClient } = await import("../../../desktop/sidecar/src/models/installManager.js");
    const spec = (await loadCatalog()).models.find((m) => m.id === "lfm2.5:24b-a2b")!;
    const tag = spec.source.url!.slice("ollama://".length);
    const pull = new HttpOllamaPullClient(BASE, realFetch);
    const installed = await pull.advertisedModelDigest(tag);
    if (installed === null) return void console.log(`[T087 live] ${tag} not installed; remote-digest check skipped`);
    const remove = vi.fn(async () => undefined);
    const readLocal = vi.fn(async () => null);
    await verifyOllamaPull(spec, tag, remove, readLocal, { advertised: (t) => pull.advertisedModelDigest(t), local: false });
    expect(remove).not.toHaveBeenCalled();
    expect(readLocal).not.toHaveBeenCalled();
    console.log(`[T087 live] ${tag} advertised digest ${installed.slice(0, 12)} matches the catalog pin`);
  }, 60_000);
});
