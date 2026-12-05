/**
 * v1.20.0 Phase 1 (A1) -- sidecar composition of the headless tool set.
 *
 * Every production `createHeadlessTools` call on the sidecar (ACP, scheduler,
 * coding-session runner) goes through here so `parse_document` is registered
 * only when the flag is on, and so a supplied parser is ignored when the flag
 * is off (flag wins over presence).
 */


import { createHeadlessOcrParser } from "../../../../core/documents/headlessOcrParser.js";
import {
  PARSE_DOCUMENT_SETTING_KEY,
  isParseDocumentEnabled,
} from "../../../../core/documents/parseDocumentEnabled.js";
import { settingsRuntime } from "../runtime/settingsRuntime.js";
import type { HeadlessConfirmFn } from "../../../../modules/coding/runtime/headlessGuards.js";
import {
  createHeadlessTools,
  type HeadlessDocumentParser,
  type HeadlessExec,
  type HeadlessTool,
} from "../../../../modules/coding/runtime/headlessTools.js";
import { InboundClassifier } from "../../../../modules/coding/security/InboundClassifier.js";
import { getSharedOcrRuntime } from "../ocr/sharedRuntime.js";

const sidecarDocumentMemory: string[] = [];

export function readSidecarDocumentMemory(): readonly string[] {
  return sidecarDocumentMemory;
}

export function clearSidecarDocumentMemory(): void {
  sidecarDocumentMemory.length = 0;
}

export interface SidecarHeadlessToolsOptions {
  readonly confirm?: HeadlessConfirmFn;
  readonly signal?: AbortSignal;
  /**
   * Explicit flag. When omitted, env `NEXUS_PARSE_DOCUMENT` then
   * `~/.nexus/settings.sqlite` is consulted; default false.
   */
  readonly parseDocumentEnabled?: boolean;
  /** Injected parser (tests). Production builds one from the shared OCR bundle. */
  readonly documentParser?: HeadlessDocumentParser;
  readonly env?: NodeJS.ProcessEnv;
  /** Injected settings boolean (tests). Skips the persistent settings read. */
  readonly settingsValue?: boolean;
  readonly exec?: HeadlessExec;
  readonly byteCap?: number;
  readonly execSandbox?: boolean;
  /** The active model's context window, read before each document call; absent means the 8192 default. */
  readonly documentContextTokens?: () => Promise<number | null> | number | null;
  readonly ingestToMemory?: (input: {
    text: string;
    sourcePath: string;
    engine: string;
    workspaceId?: string;
  }) => Promise<{ stored: boolean; reason?: string }>;
}

function readBooleanSettingFromDisk(key: string): boolean | undefined {
  // Vitest must not pick up a developer's persistent settings opt-in.
  if (process.env.VITEST === "true") return undefined;
  try {
    const value = settingsRuntime().port.get(key);
    return typeof value === "boolean" ? value : undefined;
  } catch (error) {
    console.error("[Settings] Could not read the committed setting:", error instanceof Error ? error.message : "settings storage unavailable");
    return undefined;
  }
}

function readParseDocumentSettingFromDisk(): boolean | undefined {
  return readBooleanSettingFromDisk(PARSE_DOCUMENT_SETTING_KEY);
}

export function resolveSidecarParseDocumentEnabled(
  opts: Pick<SidecarHeadlessToolsOptions, "parseDocumentEnabled" | "env" | "settingsValue"> = {},
): boolean {
  if (typeof opts.parseDocumentEnabled === "boolean") return opts.parseDocumentEnabled;
  const settingsValue =
    typeof opts.settingsValue === "boolean" ? opts.settingsValue : readParseDocumentSettingFromDisk();
  return isParseDocumentEnabled({ env: opts.env, settingsValue });
}

function resolveParser(
  enabled: boolean,
  injected: HeadlessDocumentParser | undefined,
): HeadlessDocumentParser | undefined {
  if (!enabled) return undefined;
  if (injected) return injected;
  return createHeadlessOcrParser(getSharedOcrRuntime().parser);
}

/**
 * Build the sidecar's headless tool list. Flag off => `parse_document` absent
 * even if a parser object exists.
 */
export function createSidecarHeadlessTools(
  options: SidecarHeadlessToolsOptions = {},
): HeadlessTool[] {
  const enabled = resolveSidecarParseDocumentEnabled(options);
  const documentParser = resolveParser(enabled, options.documentParser);
  const ingestToMemory =
    options.ingestToMemory ??
    (async (input: { text: string; sourcePath: string; engine: string; workspaceId?: string }) => {
      sidecarDocumentMemory.push(
        `[ocr workspace=${input.workspaceId ?? "legacy"} engine=${input.engine} path=${input.sourcePath}]\n${input.text}`,
      );
      return { stored: true };
    });
  const tools = createHeadlessTools({
    guards: { confirm: options.confirm, signal: options.signal },
    ...(options.exec ? { exec: options.exec } : {}),
    ...(options.byteCap !== undefined ? { byteCap: options.byteCap } : {}),
    ...(options.execSandbox !== undefined ? { execSandbox: options.execSandbox } : {}),
    documentParser,
    parseDocumentEnabled: enabled,
    ...(options.documentContextTokens ? { documentContextTokens: options.documentContextTokens } : {}),
    browserEnabled: true,
    ingestToMemory,
  });
  // v2.17.0 T006: the operator deny file is enforced inside createHeadlessTools,
  // before the approval prompt, so every headless channel shares one gate.
  return tools;
}

/** The setting both channels read; VS Code declares it in package.json (default true). */
export const INBOUND_CLASSIFIER_SETTING_KEY = "nexus.coding.inboundClassifier.enabled";

export interface SidecarInboundScreening {
  /** The classifier to hand the session; absent when the operator disabled it. */
  readonly classifier?: InboundClassifier;
  /** The setting that disabled screening, for the session's status report. */
  readonly disabledBy?: string;
}

/**
 * v2.17.0 T008 -- the desktop channel's default inbound screening. Matches the
 * VS Code default: the deterministic heuristic classifier is on, with no
 * local-model second opinion (no per-call model request). The existing
 * `nexus.coding.inboundClassifier.enabled` setting turns it off; an explicit
 * `enabled` wins over the settings file. A disabled classifier is reported as
 * disabled, never as screening.
 */
export function createSidecarInboundScreening(
  opts: {
    readonly enabled?: boolean;
    readonly settingsValue?: boolean;
    readonly log?: (message: string) => void;
  } = {},
): SidecarInboundScreening {
  const enabled =
    typeof opts.enabled === "boolean"
      ? opts.enabled
      : (typeof opts.settingsValue === "boolean"
          ? opts.settingsValue
          : readBooleanSettingFromDisk(INBOUND_CLASSIFIER_SETTING_KEY)) ?? true;
  if (!enabled) return { disabledBy: `${INBOUND_CLASSIFIER_SETTING_KEY}=false` };
  return {
    classifier: new InboundClassifier({ ...(opts.log ? { logger: opts.log } : {}) }),
  };
}
