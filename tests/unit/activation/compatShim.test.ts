import { describe, it, expect, vi, beforeEach } from "vitest";
import * as vscode from "vscode";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  COMPAT_COMMAND_MAP,
  LEGACY_VIEW_COMMAND_MAP,
  NEXUS_CODE_ALIAS_MAP,
  installCompatShim,
} from "../../../src/activation/compatShim.js";

/**
 * Contributed IDs of the last pre-rename manifest (package.json at the parent
 * of de219a58, gemma-code 0.32.1). Pinned here because CI clones are shallow
 * and cannot read that commit.
 */
const PRE_RENAME = {
  container: "gemma-code-sidebar",
  views: ["gemma-code.chatView", "gemma-code.memoryPanel", "gemma-code.traceDashboard"],
  commands: [
    "gemma-code.ping",
    "gemma-code.newChat",
    "gemma-code.focusSidebar",
    "gemma-code.openSession",
    "gemma-code.detectGpu",
    "gemma-code.hooks.editPlanModeHook",
  ],
} as const;

interface Manifest {
  contributes: {
    commands: Array<{ command: string }>;
    viewsContainers: { activitybar: Array<{ id: string }> };
    views: Record<string, Array<{ id: string }>>;
  };
}

describe("pre-rename manifest coverage", () => {
  const manifest = JSON.parse(
    readFileSync(resolve(__dirname, "../../../package.json"), "utf-8"),
  ) as Manifest;
  const contributedCommands = new Set(
    manifest.contributes.commands.map((c) => c.command),
  );
  const containers = manifest.contributes.viewsContainers.activitybar.map((c) => c.id);
  const views = Object.values(manifest.contributes.views).flatMap((v) =>
    v.map((x) => x.id),
  );
  // Commands VS Code generates for the contributed container and views.
  const generated = new Set([
    ...containers.map((id) => `workbench.view.extension.${id}`),
    ...views.map((id) => `${id}.focus`),
  ]);
  const forwards = new Map([...COMPAT_COMMAND_MAP, ...LEGACY_VIEW_COMMAND_MAP]);

  it("forwards every pre-rename contributed command to a contributed command", () => {
    for (const id of PRE_RENAME.commands) {
      const target = forwards.get(id);
      expect(target, id).toBeDefined();
      expect(contributedCommands.has(target!), `${id} -> ${target}`).toBe(true);
    }
  });

  it("forwards every pre-rename generated view and container command to a live one", () => {
    const legacyGenerated = [
      `workbench.view.extension.${PRE_RENAME.container}`,
      ...PRE_RENAME.views.map((id) => `${id}.focus`),
    ];
    for (const id of legacyGenerated) {
      const target = forwards.get(id);
      expect(target, id).toBeDefined();
      expect(generated.has(target!), `${id} -> ${target}`).toBe(true);
    }
  });

  it("no longer contributes any pre-rename container, view or command id", () => {
    expect(containers).not.toContain(PRE_RENAME.container);
    for (const id of PRE_RENAME.views) expect(views).not.toContain(id);
    for (const id of PRE_RENAME.commands) expect(contributedCommands.has(id)).toBe(false);
  });

  it("a legacy view focus command forwards and logs one deprecation line", () => {
    const execMock = vi.fn().mockResolvedValue(undefined);
    (vscode.commands as unknown as { executeCommand: typeof execMock }).executeCommand =
      execMock;
    const context = { subscriptions: [] as Array<{ dispose: () => void }> };
    const channel = { appendLine: vi.fn() };
    installCompatShim(
      context as unknown as vscode.ExtensionContext,
      channel as unknown as vscode.OutputChannel,
    );
    const calls = (vscode.commands.registerCommand as ReturnType<typeof vi.fn>).mock
      .calls as ReadonlyArray<[string, (...args: unknown[]) => unknown]>;
    const handler = calls.find(([id]) => id === "gemma-code.chatView.focus")?.[1];
    expect(handler).toBeDefined();

    handler!();
    handler!();

    expect(execMock).toHaveBeenCalledTimes(2);
    expect(execMock).toHaveBeenCalledWith("nexus.coding.chatView.focus");
    expect(channel.appendLine.mock.calls.map((c) => c[0])).toEqual([
      "[deprecation] gemma-code.chatView.focus -> nexus.coding.chatView.focus",
    ]);
  });
});

describe("installCompatShim", () => {
  let context: { subscriptions: Array<{ dispose: () => void }> };
  let channel: { appendLine: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.clearAllMocks();
    context = { subscriptions: [] };
    channel = { appendLine: vi.fn() };
  });

  it("registers every legacy gemma-code.* command id", () => {
    installCompatShim(
      context as unknown as vscode.ExtensionContext,
      channel as unknown as vscode.OutputChannel,
    );

    const registered = (
      vscode.commands.registerCommand as ReturnType<typeof vi.fn>
    ).mock.calls.map((call) => call[0] as string);

    for (const [legacyId] of COMPAT_COMMAND_MAP) {
      expect(registered).toContain(legacyId);
    }
  });

  it("maps every legacy id to a nexus.coding.* replacement", () => {
    for (const [legacyId, newId] of COMPAT_COMMAND_MAP) {
      expect(legacyId.startsWith("gemma-code.")).toBe(true);
      expect(newId.startsWith("nexus.coding.")).toBe(true);
    }
  });

  it("emits exactly one deprecation line on the first invocation of a legacy id", () => {
    const execMock = vi.fn().mockResolvedValue(undefined);
    (vscode.commands as unknown as { executeCommand: typeof execMock }).executeCommand =
      execMock;

    installCompatShim(
      context as unknown as vscode.ExtensionContext,
      channel as unknown as vscode.OutputChannel,
    );

    const calls = (vscode.commands.registerCommand as ReturnType<typeof vi.fn>).mock
      .calls as ReadonlyArray<[string, (...args: unknown[]) => unknown]>;
    const pingHandler = calls.find(([id]) => id === "gemma-code.ping")?.[1];
    expect(pingHandler).toBeDefined();

    pingHandler!();
    pingHandler!();
    pingHandler!();

    const deprecationLines = channel.appendLine.mock.calls
      .map((c) => c[0] as string)
      .filter((line) => line.includes("[deprecation] gemma-code.ping"));
    expect(deprecationLines).toHaveLength(1);
    expect(deprecationLines[0]).toBe("[deprecation] gemma-code.ping -> nexus.coding.ping");

    expect(execMock).toHaveBeenCalledTimes(3);
    expect(execMock).toHaveBeenCalledWith("nexus.coding.ping");
  });

  it("tracks per-id once-per-session state so each legacy id logs independently", () => {
    const execMock = vi.fn().mockResolvedValue(undefined);
    (vscode.commands as unknown as { executeCommand: typeof execMock }).executeCommand =
      execMock;

    installCompatShim(
      context as unknown as vscode.ExtensionContext,
      channel as unknown as vscode.OutputChannel,
    );

    const calls = (vscode.commands.registerCommand as ReturnType<typeof vi.fn>).mock
      .calls as ReadonlyArray<[string, (...args: unknown[]) => unknown]>;
    const handlerFor = (id: string): (...a: unknown[]) => unknown => {
      const found = calls.find(([commandId]) => commandId === id)?.[1];
      if (!found) throw new Error(`handler for ${id} missing`);
      return found;
    };

    handlerFor("gemma-code.ping")();
    handlerFor("gemma-code.newChat")();
    handlerFor("gemma-code.ping")(); // duplicate; must not re-log

    const linesByLegacy = (id: string): number =>
      channel.appendLine.mock.calls.filter((c) =>
        (c[0] as string).startsWith(`[deprecation] ${id} `),
      ).length;

    expect(linesByLegacy("gemma-code.ping")).toBe(1);
    expect(linesByLegacy("gemma-code.newChat")).toBe(1);
  });

  it("appends every disposable to context.subscriptions", () => {
    installCompatShim(
      context as unknown as vscode.ExtensionContext,
      channel as unknown as vscode.OutputChannel,
    );

    // v1.15.0 Phase 7: the legacy gemma-code.* forwarders plus the new
    // nexus.code.* rename aliases.
    expect(context.subscriptions.length).toBe(
      COMPAT_COMMAND_MAP.length +
        LEGACY_VIEW_COMMAND_MAP.length +
        NEXUS_CODE_ALIAS_MAP.length,
    );
  });

  it("registers a nexus.code.* alias for every canonical command (rename)", () => {
    installCompatShim(
      context as unknown as vscode.ExtensionContext,
      channel as unknown as vscode.OutputChannel,
    );

    const registered = (
      vscode.commands.registerCommand as ReturnType<typeof vi.fn>
    ).mock.calls.map((call: unknown[]) => call[0] as string);

    for (const [aliasId] of NEXUS_CODE_ALIAS_MAP) {
      expect(registered).toContain(aliasId);
    }
  });

  it("a nexus.code.* alias forwards to its nexus.coding.* canonical command", () => {
    const execMock = vi.fn().mockResolvedValue(undefined);
    (vscode.commands as unknown as { executeCommand: typeof execMock }).executeCommand =
      execMock;

    installCompatShim(
      context as unknown as vscode.ExtensionContext,
      channel as unknown as vscode.OutputChannel,
    );

    const calls = (vscode.commands.registerCommand as ReturnType<typeof vi.fn>).mock
      .calls as ReadonlyArray<[string, (...args: unknown[]) => unknown]>;
    const aliasHandler = calls.find(([id]) => id === "nexus.code.newChat")?.[1];
    expect(aliasHandler).toBeDefined();

    aliasHandler!();

    expect(execMock).toHaveBeenCalledWith("nexus.coding.newChat");
    // The new namespace is supported, not deprecated -- it must not log.
    const aliasLines = channel.appendLine.mock.calls.filter((c) =>
      (c[0] as string).includes("nexus.code."),
    );
    expect(aliasLines).toHaveLength(0);
  });

  it("forwards positional args to executeCommand", () => {
    const execMock = vi.fn().mockResolvedValue(undefined);
    (vscode.commands as unknown as { executeCommand: typeof execMock }).executeCommand =
      execMock;

    installCompatShim(
      context as unknown as vscode.ExtensionContext,
      channel as unknown as vscode.OutputChannel,
    );

    const calls = (vscode.commands.registerCommand as ReturnType<typeof vi.fn>).mock
      .calls as ReadonlyArray<[string, (...args: unknown[]) => unknown]>;
    const openSessionHandler = calls.find(
      ([id]) => id === "gemma-code.openSession",
    )?.[1];
    expect(openSessionHandler).toBeDefined();

    openSessionHandler!("session-id-42");

    expect(execMock).toHaveBeenCalledWith("nexus.coding.openSession", "session-id-42");
  });
});
