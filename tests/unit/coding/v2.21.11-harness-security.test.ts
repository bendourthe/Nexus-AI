import { describe, expect, it, vi } from "vitest";
import {
  HISTORY_QUOTED_DATA_BANNER,
  HISTORY_READ_CAP_BYTES,
  InMemoryHistoryCache,
  buildRecordedHistoryAppendix,
  foldPassingTestRuns,
  resolveHistoryUri,
} from "../../../modules/coding/chat/ContextCompactor.js";
import {
  buildMcpInvokeHandler,
  resolveMcpTokenFromEnv,
  validateMcpServerConfig,
  type McpHarnessAdapter,
  type McpServerPolicyConfig,
} from "../../../core/coding/McpBridge.js";
import {
  evaluateHostAllowlist,
  findMalformedAllowlistLine,
  parseNetworkAllowlist,
} from "../../../core/storage/NetworkAllowlist.js";
import {
  FetchPageTool,
  WebSearchTool,
} from "../../../modules/coding/tools/handlers/webSearch.js";

describe("v2.21.11 Phase 2: compaction recall, MCP allowlist, and domain firewall", () => {
  describe("T006: lossless compaction folding and history:// recall", () => {
    it("folds routine passing test runs while preserving diagnostics", () => {
      const raw = [
        "✓ test A passed",
        "✓ test B passed",
        "✓ test C passed",
        "✓ test D passed",
        "✓ test E passed",
        "FAIL src/foo.test.ts: AssertionError expected 1 to be 2",
        "PASS ok 1",
      ].join("\n");

      const folded = foldPassingTestRuns(raw);
      expect(folded).toContain("[folded 5 routine passing test lines]");
      expect(folded).toContain("FAIL src/foo.test.ts: AssertionError expected 1 to be 2");
      expect(folded).toContain("PASS ok 1");
    });

    it("builds a bounded deterministic ## Recorded history appendix with data-only fencing", () => {
      const appendix = buildRecordedHistoryAppendix(
        [
          {
            id: "m1",
            role: "assistant",
            content: "run_terminal exited with code 0\nWarning: deprecated API\nedited src/app.ts",
            timestamp: 1,
          },
        ],
        { maxEntries: 5 },
      );

      expect(appendix).toContain("## Recorded history");
      expect(appendix).toContain(HISTORY_QUOTED_DATA_BANNER);
      expect(appendix).toContain("run_terminal exited with code 0");
      expect(appendix).toContain("Warning: deprecated API");
    });

    it("lists and reads history:// URIs with 32 KiB cap and missing-id handling", () => {
      const cache = new InMemoryHistoryCache();
      cache.record(1, 0, "run_terminal", "short output");
      const huge = "A".repeat(HISTORY_READ_CAP_BYTES + 2048);
      cache.record(2, 1, "read_file", huge);

      const listRes = resolveHistoryUri("history://", cache);
      expect(listRes.ok).toBe(true);
      expect(listRes.content).toContain(HISTORY_QUOTED_DATA_BANNER);
      expect(listRes.content).toContain("history://1/0");
      expect(listRes.content).toContain("history://2/1");

      const readRes = resolveHistoryUri("history://2/1", cache);
      expect(readRes.ok).toBe(true);
      expect(readRes.truncated).toBe(true);
      expect(readRes.content).toContain(HISTORY_QUOTED_DATA_BANNER);
      expect(readRes.content).toContain(`[truncated to ${HISTORY_READ_CAP_BYTES} bytes]`);

      const missing = resolveHistoryUri("history://99/0", cache);
      expect(missing.ok).toBe(false);
      expect(missing.status).toBe("not_found");

      const invalid = resolveHistoryUri("history://bad/uri", cache);
      expect(invalid.ok).toBe(false);
      expect(invalid.status).toBe("not_found");
    });
  });

  describe("T007: default-off MCP per-tool allowlist and env-var-only auth", () => {
    it("refuses disabled servers and non-allowlisted tools while allowing explicit matches", async () => {
      const invokeTool = vi.fn(async (name: string) => ({
        ok: true,
        toolName: name,
        result: "executed",
      }));
      const harness: McpHarnessAdapter = {
        listTools: () => [],
        invokeTool,
      };

      const policies: Record<string, McpServerPolicyConfig> = {
        "disabled.tool": { serverId: "srv-a", allowedTools: ["disabled.tool"] },
        "denied.tool": { serverId: "srv-b", enabled: true, allowedTools: ["allowed.tool"] },
        "allowed.tool": { serverId: "srv-b", enabled: true, allowedTools: ["allowed.tool"], tokenEnv: "MY_MCP_TOKEN" },
      };

      const handler = buildMcpInvokeHandler(harness, {
        getServerPolicy: (toolName) => policies[toolName],
      });

      const resDisabled = await handler({ name: "disabled.tool", args: {} });
      expect(resDisabled.ok).toBe(false);
      expect(resDisabled.error).toContain("disabled by default");

      const resDenied = await handler({ name: "denied.tool", args: {} });
      expect(resDenied.ok).toBe(false);
      expect(resDenied.error).toContain("allowedTools");

      const resAllowed = await handler({ name: "allowed.tool", args: {} });
      expect(resAllowed.ok).toBe(true);
      expect(resAllowed.result).toBe("executed");
      expect(invokeTool).toHaveBeenCalledTimes(1);
    });

    it("rejects inline secrets in URLs or args and resolves env-var-only tokens safely", () => {
      const badUrl = validateMcpServerConfig({
        serverId: "srv-bad",
        enabled: true,
        url: "https://user:secretpass@api.example.com/mcp?token=abcdef123456",
      });
      expect(badUrl.valid).toBe(false);

      const badArgs = validateMcpServerConfig({
        serverId: "srv-bad-args",
        enabled: true,
        args: ["--auth", "Bearer sk-1234567890abcdef"],
      });
      expect(badArgs.valid).toBe(false);

      const badEnvName = validateMcpServerConfig({
        serverId: "srv-bad-env",
        enabled: true,
        tokenEnv: "sk-inline-secret",
      });
      expect(badEnvName.valid).toBe(false);

      const missing = resolveMcpTokenFromEnv("MISSING_MCP_TOKEN", {});
      expect(missing.ok).toBe(false);
      expect(missing.error).toContain("MISSING_MCP_TOKEN");

      const ok = resolveMcpTokenFromEnv("GOOD_MCP_TOKEN", { GOOD_MCP_TOKEN: "secret-val" });
      expect(ok.ok).toBe(true);
      expect(ok.token).toBe("secret-val");
    });
  });

  describe("T008: optional outbound domain allowlist and webSearch/fetch_page enforcement", () => {
    it("matches exact and wildcard domains and detects malformed lines", () => {
      const raw = [
        "# comment line",
        "docs.python.org",
        "*.github.com",
      ].join("\n");
      expect(findMalformedAllowlistLine(raw)).toBeNull();
      const allowlist = parseNetworkAllowlist(raw, true);

      expect(evaluateHostAllowlist("https://docs.python.org/3/", allowlist).allowed).toBe(true);
      expect(evaluateHostAllowlist("https://api.github.com/repos", allowlist).allowed).toBe(true);
      expect(evaluateHostAllowlist("https://evil-github.com/", allowlist).allowed).toBe(false);
      expect(evaluateHostAllowlist("https://example.org/", allowlist).allowed).toBe(false);

      const malformed = parseNetworkAllowlist("docs.python.org\nnot a domain!!!\n", true);
      expect(malformed.malformedLine).toBe(2);
      expect(evaluateHostAllowlist("https://docs.python.org/", malformed).allowed).toBe(false);
    });

    it("refuses non-allowlisted hosts in WebSearchTool and FetchPageTool without issuing network requests", async () => {
      const allowlist = parseNetworkAllowlist("docs.python.org", true);

      const searchTool = new WebSearchTool(null, allowlist);
      const searchRes = await searchTool.execute({ query: "test", _callId: "c1" });
      expect(searchRes.success).toBe(false);
      expect(searchRes.error).toContain("domain allowlist");

      const fetchTool = new FetchPageTool(allowlist);
      const fetchRes = await fetchTool.execute({ url: "https://example.org/page", _callId: "c2" });
      expect(fetchRes.success).toBe(false);
      expect(fetchRes.error).toContain("domain allowlist");
    });
  });
});
