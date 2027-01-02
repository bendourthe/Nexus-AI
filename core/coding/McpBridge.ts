/**
 * v1.1.0 Phase 11.7 -- daemon-side MCP bridge.
 *
 * MCP tools registered with the daemon's MCP harness are usable from the
 * extension via a pair of IPC methods: `mcp.list` returns the catalog of
 * tools known to the harness; `mcp.invoke` runs one tool against a given
 * argument blob and returns the structured result.
 *
 * Both methods are pure delegators; this module ships the contract and an
 * in-process harness adapter used by integration tests + the parity
 * snapshot. The cross-process transport lives behind the `IpcClient`
 * interface defined under [src/desktop/ipcClient.ts](../../src/desktop/ipcClient.ts).
 */

export interface McpToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly /** JSON-encoded schema string; the extension only renders it. */ inputSchema: string;
  readonly serverId: string;
}

export interface McpHarnessAdapter {
  listTools(): readonly McpToolDescriptor[] | Promise<readonly McpToolDescriptor[]>;
  invokeTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<McpInvokeResult>;
}

export interface McpInvokeResult {
  readonly ok: boolean;
  readonly toolName: string;
  readonly result?: string;
  readonly error?: string;
}

export interface McpListResponse {
  readonly tools: readonly McpToolDescriptor[];
}

export interface McpInvokeRequest {
  readonly name: string;
  readonly args: Record<string, unknown>;
}

export interface McpInvokeResponse {
  readonly ok: boolean;
  readonly toolName: string;
  readonly result: string | null;
  readonly error: string | null;
}

export const MCP_LIST_METHOD = "mcp.list";
export const MCP_INVOKE_METHOD = "mcp.invoke";

// ---------------------------------------------------------------------------
// v2.21.11 Phase 2 (T007) -- Default-off per-tool MCP allowlist & env-var auth
// ---------------------------------------------------------------------------

const ENV_VAR_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;

const INLINE_SECRET_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\bsk-[A-Za-z0-9_-]{12,}/,
  /\bgh[pousr]_[A-Za-z0-9]{16,}/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
  /[?&](?:token|api_key|apikey|secret|password)=[^&\s]{6,}/i,
  /https?:\/\/[^/\s:@]+:[^/\s@]+@/i,
];

export interface McpServerPolicyConfig {
  readonly serverId: string;
  /** Default false: newly registered MCP servers start disabled. */
  readonly enabled?: boolean;
  /** Explicit per-tool allowlist (default empty: deny all). */
  readonly allowedTools?: readonly string[];
  /** Environment variable name holding an optional bearer token. */
  readonly tokenEnv?: string;
  readonly url?: string;
  readonly args?: readonly string[];
}

export interface McpServerConfigValidation {
  readonly valid: boolean;
  readonly errors: readonly string[];
}

function containsInlineSecret(value: string): boolean {
  return INLINE_SECRET_PATTERNS.some((re) => re.test(value));
}

/**
 * Pure validator enforcing env-var-name-only auth references and rejecting
 * inline bearer tokens or credentials in URLs or command arguments.
 */
export function validateMcpServerConfig(
  config: McpServerPolicyConfig,
): McpServerConfigValidation {
  const errors: string[] = [];
  if (!config || typeof config.serverId !== "string" || config.serverId.trim().length === 0) {
    errors.push("MCP server config must specify a non-empty serverId.");
  }
  if (config?.tokenEnv !== undefined && !ENV_VAR_NAME_RE.test(config.tokenEnv)) {
    errors.push(
      `MCP Registry Policy: tokenEnv "${config.tokenEnv}" must be an environment variable name matching /^[A-Z_][A-Z0-9_]*$/.`,
    );
  }
  if (typeof config?.url === "string" && containsInlineSecret(config.url)) {
    errors.push(
      "MCP Registry Policy: inline secret or credential detected in MCP server URL; reference it via tokenEnv instead.",
    );
  }
  if (Array.isArray(config?.args)) {
    for (const arg of config.args) {
      if (typeof arg === "string" && containsInlineSecret(arg)) {
        errors.push(
          "MCP Registry Policy: inline secret detected in MCP server args; reference it via tokenEnv instead.",
        );
        break;
      }
    }
  }
  return Object.freeze({ valid: errors.length === 0, errors: Object.freeze(errors) });
}

export interface McpTokenResolution {
  readonly ok: boolean;
  readonly token?: string;
  readonly error?: string;
}

/**
 * Resolve an MCP bearer token strictly by environment variable name without
 * leaking unrelated process environment contents on failure.
 */
export function resolveMcpTokenFromEnv(
  tokenEnv: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): McpTokenResolution {
  if (!ENV_VAR_NAME_RE.test(tokenEnv)) {
    return Object.freeze({
      ok: false,
      error: `MCP Registry Policy: invalid tokenEnv identifier "${tokenEnv}".`,
    });
  }
  const value = env[tokenEnv];
  if (typeof value !== "string" || value.trim().length === 0) {
    return Object.freeze({
      ok: false,
      error: `MCP auth failed: referenced environment variable "${tokenEnv}" is not set.`,
    });
  }
  return Object.freeze({ ok: true, token: value.trim() });
}

export interface McpInvokePolicyOptions {
  /**
   * Optional per-server policy lookup (by serverId or toolName). When supplied,
   * servers default to disabled (`enabled !== true`) and tools must be
   * explicitly listed in `allowedTools`.
   */
  readonly getServerPolicy?: (toolName: string) => McpServerPolicyConfig | null | undefined;
}

/**
 * Build the daemon-side `mcp.list` handler bound to a given harness adapter.
 * Returns a function the IPC router can register directly.
 */
export function buildMcpListHandler(
  harness: Pick<McpHarnessAdapter, "listTools">,
): () => Promise<McpListResponse> {
  return async () => {
    const tools = await Promise.resolve(harness.listTools());
    return Object.freeze({ tools: Object.freeze([...tools]) });
  };
}

/**
 * Build the daemon-side `mcp.invoke` handler bound to a given harness
 * adapter. Returns a function the IPC router can register directly.
 *
 * The function tolerates handler throws -- it converts every thrown
 * value into a structured `{ ok: false, error }` shape so the extension
 * UI never sees a transport-level rejection from a tool-level failure.
 */
export function buildMcpInvokeHandler(
  harness: McpHarnessAdapter,
  options?: McpInvokePolicyOptions,
): (request: McpInvokeRequest) => Promise<McpInvokeResponse> {
  return async (request) => {
    if (!request || typeof request.name !== "string" || request.name.length === 0) {
      return Object.freeze({
        ok: false,
        toolName: "",
        result: null,
        error: "mcp.invoke: missing or empty tool name.",
      });
    }
    if (options?.getServerPolicy) {
      const policy = options.getServerPolicy(request.name);
      if (!policy || policy.enabled !== true) {
        return Object.freeze({
          ok: false,
          toolName: request.name,
          result: null,
          error: `MCP Registry Policy: server for tool "${request.name}" is disabled by default.`,
        });
      }
      const validation = validateMcpServerConfig(policy);
      if (!validation.valid) {
        return Object.freeze({
          ok: false,
          toolName: request.name,
          result: null,
          error: validation.errors.join(" "),
        });
      }
      const allowed = policy.allowedTools ?? [];
      if (!allowed.includes(request.name)) {
        return Object.freeze({
          ok: false,
          toolName: request.name,
          result: null,
          error: `MCP Registry Policy: tool "${request.name}" is not in server "${policy.serverId}" allowedTools.`,
        });
      }
    }
    try {
      const r = await harness.invokeTool(request.name, request.args ?? {});
      return Object.freeze({
        ok: r.ok,
        toolName: r.toolName,
        result: r.result ?? null,
        error: r.error ?? null,
      });
    } catch (err) {
      return Object.freeze({
        ok: false,
        toolName: request.name,
        result: null,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}

/**
 * Convenience: build both handlers at once. Use when wiring a sidecar.
 */
export function buildMcpHandlers(
  harness: McpHarnessAdapter,
  options?: McpInvokePolicyOptions,
): {
  readonly list: ReturnType<typeof buildMcpListHandler>;
  readonly invoke: ReturnType<typeof buildMcpInvokeHandler>;
} {
  return Object.freeze({
    list: buildMcpListHandler(harness),
    invoke: buildMcpInvokeHandler(harness, options),
  });
}
