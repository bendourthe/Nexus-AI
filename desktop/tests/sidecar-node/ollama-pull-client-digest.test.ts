// @vitest-environment node
/**
 * v2.17.0 T087 (WN-12): the sidecar's Ollama pull client reads the model
 * layer digest from Ollama's API and treats only a loopback URL as local, so
 * a remote or containerized Ollama is never checked against this machine's
 * model folder.
 */

import { describe, expect, it, vi } from "vitest";

import { HttpOllamaPullClient } from "../../sidecar/src/models/installManager.js";

const BLOB = "c".repeat(64);

describe("HttpOllamaPullClient digest sources (T087)", () => {
  it.each([
    ["http://localhost:11434", true],
    ["http://127.0.0.1:11434", true],
    ["http://127.8.9.10:11434", true],
    ["http://[::1]:11434", true],
    ["http://gpu-box.lan:11434", false],
    ["http://192.168.1.20:11434", false],
    ["http://host.docker.internal:11434", false],
    ["not a url", false],
  ])("%s is local: %s", (url, local) => {
    expect(new HttpOllamaPullClient(url, vi.fn() as never).local).toBe(local);
  });

  it("reads the advertised model layer from /api/show", async () => {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe("http://gpu-box.lan:11434/api/show");
      expect(JSON.parse(String(init?.body))).toEqual({ model: "hf.co/org/repo:Q4_K_M" });
      return new Response(JSON.stringify({ modelfile: `FROM /var/ollama/blobs/sha256-${BLOB}\n` }));
    });
    const client = new HttpOllamaPullClient("http://gpu-box.lan:11434", fetch as never);
    expect(await client.advertisedModelDigest("hf.co/org/repo:Q4_K_M")).toBe(BLOB);
  });

  it("returns null when the API does not report one", async () => {
    const missing = new HttpOllamaPullClient("http://x:1", (async () => new Response("{}", { status: 404 })) as never);
    expect(await missing.advertisedModelDigest("m")).toBeNull();
    const malformed = new HttpOllamaPullClient("http://x:1", (async () => new Response("not json")) as never);
    expect(await malformed.advertisedModelDigest("m")).toBeNull();
  });
});
