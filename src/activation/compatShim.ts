/**
 * v1.1.0 Phase 10 -- legacy `gemma-code.<cmd>` keybinding compat shim.
 *
 * The shim is registered programmatically (not via `contributes.commands` in
 * the manifest) so the legacy IDs do not surface in the Command Palette but
 * previously-bound user keybindings continue to fire the renamed handlers.
 * Each legacy ID emits a single deprecation line to the output channel
 * **exactly once per session**, regardless of how many times the user
 * triggers the keybinding. Subsequent invocations forward silently. No
 * removal release is declared; the shim stays until one is.
 *
 * The shim is shared between the proxy and extension-only activation
 * branches so a user who installs the extension on a host with the desktop
 * daemon running sees the same keybinding behaviour as a host without it.
 */

import * as vscode from "vscode";

export const COMPAT_COMMAND_MAP: ReadonlyArray<readonly [string, string]> =
  Object.freeze([
    ["gemma-code.ping", "nexus.coding.ping"],
    ["gemma-code.newChat", "nexus.coding.newChat"],
    ["gemma-code.focusSidebar", "nexus.coding.focusSidebar"],
    ["gemma-code.openSession", "nexus.coding.openSession"],
    ["gemma-code.detectGpu", "nexus.coding.detectGpu"],
    [
      "gemma-code.hooks.editPlanModeHook",
      "nexus.coding.hooks.editPlanModeHook",
    ],
  ] as const);

/**
 * v2.17.0 -- commands VS Code generated from the pre-rename view container
 * (`gemma-code-sidebar`) and view IDs (`gemma-code.chatView`,
 * `.memoryPanel`, `.traceDashboard`). A keybinding bound to one of them broke
 * silently at the rename because the generated command no longer exists.
 * They forward to the generated commands of the renamed container and views,
 * with the same once-per-session deprecation line as the commands above.
 */
export const LEGACY_VIEW_COMMAND_MAP: ReadonlyArray<readonly [string, string]> =
  Object.freeze([
    [
      "workbench.view.extension.gemma-code-sidebar",
      "workbench.view.extension.nexus-coding-sidebar",
    ],
    ["gemma-code.chatView.focus", "nexus.coding.chatView.focus"],
    ["gemma-code.memoryPanel.focus", "nexus.coding.memoryPanel.focus"],
    ["gemma-code.traceDashboard.focus", "nexus.coding.traceDashboard.focus"],
  ] as const);

/**
 * v1.15.0 Phase 7 (Issue 6) -- forward aliases for the "Nexus Code" rename.
 *
 * The product is now called Nexus Code everywhere the user can see it (display
 * name, view container, command titles, output channel). The command IDs stay
 * `nexus.coding.*` as the canonical registrations on purpose: IDs are invisible
 * in the UI, and renaming them (plus the view IDs and the `nexus.*` settings
 * keys) would silently break every existing user keybinding and reset settings.
 * Instead the new `nexus.code.*` namespace is registered as thin forwarders, so
 * a user or script may bind either spelling and both work.
 */
export const NEXUS_CODE_ALIAS_MAP: ReadonlyArray<readonly [string, string]> =
  Object.freeze([
    ["nexus.code.ping", "nexus.coding.ping"],
    ["nexus.code.newChat", "nexus.coding.newChat"],
    ["nexus.code.focusSidebar", "nexus.coding.focusSidebar"],
    ["nexus.code.openSession", "nexus.coding.openSession"],
    ["nexus.code.detectGpu", "nexus.coding.detectGpu"],
    [
      "nexus.code.hooks.editPlanModeHook",
      "nexus.coding.hooks.editPlanModeHook",
    ],
    ["nexus.code.selectModel", "nexus.coding.selectModel"],
  ] as const);

/**
 * Register the legacy `gemma-code.<cmd>` IDs as thin forwarders to their
 * `nexus.coding.<cmd>` replacements. The first invocation of each legacy ID
 * in a session writes a single deprecation line to {@link channel}; later
 * invocations forward silently. Disposables are appended to
 * `context.subscriptions` so VS Code unregisters them on deactivate.
 *
 * @param context VS Code extension context for disposable lifetime.
 * @param channel Output channel that receives the deprecation log.
 */
export function installCompatShim(
  context: vscode.ExtensionContext,
  channel: vscode.OutputChannel,
): void {
  const logged = new Set<string>();
  for (const [legacyId, newId] of [
    ...COMPAT_COMMAND_MAP,
    ...LEGACY_VIEW_COMMAND_MAP,
  ]) {
    const disposable = vscode.commands.registerCommand(
      legacyId,
      (...args: unknown[]) => {
        if (!logged.has(legacyId)) {
          logged.add(legacyId);
          channel.appendLine(`[deprecation] ${legacyId} -> ${newId}`);
        }
        return vscode.commands.executeCommand(newId, ...args);
      },
    );
    context.subscriptions.push(disposable);
  }

  // Forward aliases for the Nexus Code rename. Not deprecated -- both spellings
  // are supported -- so these forward silently.
  for (const [aliasId, canonicalId] of NEXUS_CODE_ALIAS_MAP) {
    try {
      context.subscriptions.push(
        vscode.commands.registerCommand(aliasId, (...args: unknown[]) =>
          vscode.commands.executeCommand(canonicalId, ...args),
        ),
      );
    } catch {
      // An alias colliding with a real registration is harmless -- skip it.
    }
  }
}
