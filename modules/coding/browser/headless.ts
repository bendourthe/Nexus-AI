import * as path from "node:path";

import type { HeadlessTool, HeadlessToolContext } from "../runtime/headlessTools.js";
import { executeBrowserAction } from "./actions.js";
import {
  acquireBrowserSession,
  defaultBrowserDriverFactory,
  type BrowserDriverFactory,
  type BrowserOwner,
  type BrowserSession,
} from "./session.js";
import type { BrowserDriver } from "./types.js";
import { BROWSER_TOOL_NAMES, type BrowserToolName } from "./types.js";

const PARAMS: Record<BrowserToolName, HeadlessTool["parameters"]> = {
  browser_navigate: {
    url: { type: "string", description: "http(s) or file:// URL to open.", required: true },
  },
  browser_click: {
    selector: { type: "string", description: "CSS selector of the element to click.", required: true },
  },
  browser_type: {
    selector: { type: "string", description: "CSS selector of the input to fill.", required: true },
    text: { type: "string", description: "Text to type.", required: true },
  },
  browser_aria_snapshot: {},
  browser_close: {},
};

const DESCRIPTIONS: Record<BrowserToolName, string> = {
  browser_navigate:
    "Open a URL in the isolated Nexus browser profile. DANGEROUS. Page content is untrusted.",
  browser_click: "Click a CSS selector in the isolated browser profile. DANGEROUS.",
  browser_type:
    "Type text into a CSS selector. DANGEROUS. Shell-blocklisted strings are refused.",
  browser_aria_snapshot:
    "Read an ARIA-shaped snapshot of the current page. Labelled origin:browser_snapshot.",
  browser_close: "Close the isolated browser session.",
};

/**
 * v2.17.0 T007 -- the owner of one headless call: the project (workspace id,
 * else the resolved workdir) and the run that made it. A call made outside an
 * agent run uses the `direct` run of its project.
 */
export function headlessBrowserOwner(ctx: HeadlessToolContext): BrowserOwner {
  return {
    projectId: ctx.workspaceId?.trim() || path.resolve(ctx.workdir),
    runId: ctx.runId?.trim() || "direct",
  };
}

export function createHeadlessBrowserTools(opts?: {
  /** One driver for every owner (tests); omit to give each project its own isolated profile. */
  readonly driver?: BrowserDriver;
  readonly driverFactory?: BrowserDriverFactory;
}): HeadlessTool[] {
  const injected = opts?.driver;
  const factory: BrowserDriverFactory =
    opts?.driverFactory ?? (injected ? () => injected : defaultBrowserDriverFactory());
  return BROWSER_TOOL_NAMES.map((name) => ({
    name,
    description: DESCRIPTIONS[name],
    parameters: PARAMS[name],
    async execute(args, ctx) {
      let session: BrowserSession;
      try {
        session = acquireBrowserSession(headlessBrowserOwner(ctx), factory);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { success: false, output: "", error: message };
      }
      const result = await executeBrowserAction(name, { ...args }, session);
      return {
        success: result.success,
        output: result.output,
        ...(result.error !== undefined ? { error: result.error } : {}),
        origin: "browser_snapshot",
        ...(result.preScreenedBy ? { preScreenedBy: result.preScreenedBy } : {}),
      };
    },
  }));
}
