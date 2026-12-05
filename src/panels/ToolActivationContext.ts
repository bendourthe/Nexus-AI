import * as vscode from "vscode";
import type { PlanMode } from "../../modules/coding/chat/PlanMode.js";
import type { PromptContext } from "../../modules/coding/chat/PromptBuilder.types.js";
import type { GemmaCodeSettings } from "../../modules/coding/config/settings.js";
import type { HardwareTierConfig } from "../../modules/coding/config/HardwareTier.types.js";
import type { OllamaToolDefinition } from "../../modules/coding/llm/types.js";
import type { WorkingMemory } from "../../modules/coding/storage/WorkingMemory.js";
import type { UnifiedMemoryRetriever } from "../../modules/coding/storage/UnifiedMemoryRetriever.js";
import {
  TOOL_CATALOG,
  toDynamicMetadata,
  type DynamicToolMetadata,
} from "../../modules/coding/tools/ToolCatalog.js";
import { computeToolActivation, formatToolCapNotice } from "../../modules/coding/tools/ToolActivationRules.js";
import type { ToolName } from "../../modules/coding/tools/types.js";
import { getLogger } from "../../modules/coding/utils/logger.js";
import type { ToolRegistry } from "../../modules/coding/tools/ToolRegistry.js";
import {
  applyHarnessOverlay,
  defaultHarnessSelector,
  type HarnessSelector,
  type HarnessSessionOverride,
} from "../../modules/coding/orchestration/HarnessSelector.js";

export interface ToolActivationContextDeps {
  readonly planMode: PlanMode;
  getSettings(): GemmaCodeSettings;
  getRegistry(): ToolRegistry | null;
  getMcpTools(): DynamicToolMetadata[];
  getOllamaReachable(): boolean;
  getTierConfig(): HardwareTierConfig | undefined;
  getWorkingMemory(): WorkingMemory | null;
  getUnifiedRetriever(): UnifiedMemoryRetriever | null;
  /**
   * v1.5.0 Phase 7 (HUB.P3.RULES): optional resolver for the workspace's
   * Nexus-Hub language rules (via LanguageRuleBuilder over the active nexus-hub
   * bundle). Returns undefined when the feature is off or no rules apply, in
   * which case PromptBuilder injects no language-rules section.
   */
  getLanguageRules?(): string | undefined;
  /**
   * v1.18.0 Phase 2 (OI-A5): optional harness selector. Defaults to
   * `defaultHarnessSelector`. Injected so tests stay pure.
   */
  getHarnessSelector?(): HarnessSelector;
  /**
   * v1.18.0 Phase 2: session-scoped `/harness` override. Ignored when
   * `settings.harnessSelectorEnabled` is off.
   */
  getHarnessSession?(): HarnessSessionOverride;
}

/**
 * Owns the prompt-context assembly and tool-activation computation extracted
 * from {@link NexusCodingPanel} as part of v0.7.0 Phase 0 sub-task 0.4. The
 * panel and the controller share this helper so prompt rebuilds, tool
 * filtering, and OllamaToolDefinition packaging stay consistent.
 */
export class ToolActivationContext {
  constructor(private readonly _deps: ToolActivationContextDeps) {}

  /** v2.17.0 T051 (DF-241): per-tool reasons from the latest activation pass. */
  private _reasons: ReadonlyMap<ToolName, string> = new Map();
  private _lastTrimKey = "";

  /** Why each currently disabled tool is off (cap trims, network, read-only...). */
  getActivationReasons(): ReadonlyMap<ToolName, string> {
    return this._reasons;
  }

  buildPromptContext(memoryContext?: string): PromptContext {
    const deps = this._deps;
    const settings = deps.getSettings();
    const tier = deps.getTierConfig();
    const activation = this._computeActivation();
    const base: PromptContext = {
      modelName: settings.modelName,
      maxTokens: tier?.contextWindow ?? settings.maxTokens,
      planModeActive: deps.planMode.active,
      thinkingMode: settings.thinkingMode,
      enabledTools: activation.enabledMeta,
      promptStyle: settings.promptStyle,
      workspacePath: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
      systemPromptBudgetPercent: settings.systemPromptBudgetPercent,
      memoryContext,
      workingMemory: deps.getWorkingMemory() ?? undefined,
      unifiedRetriever: deps.getUnifiedRetriever() ?? undefined,
      tierName: tier?.name,
      tierVramMb: tier?.vramRange.max,
      tierModelName: tier?.recommendedModels[0]?.modelName,
      // v2.17.0 T051 (DF-241): one line naming every tool the cap trimmed,
      // with the grep fallback when codegraph navigation is among them.
      toolCapNotice: activation.toolCapNotice,
      // v1.5.0 Phase 7 (HUB.P3.RULES): inject the workspace's Hub language rules
      // when the host wired a resolver (opt-in; undefined -> no section).
      languageRules: deps.getLanguageRules?.(),
    };
    // v1.18.0 Phase 2 (OI-A5 / EM.P1.A): spread the per-model overlay only when
    // the selector is enabled. Off returns `base` by reference (byte-identical).
    if (!settings.harnessSelectorEnabled) return base;
    const selector = deps.getHarnessSelector?.() ?? defaultHarnessSelector;
    const override = deps.getHarnessSession?.()?.peek(settings.modelName) ?? null;
    const overlay = selector.select(settings.modelName, override).overlay;
    return applyHarnessOverlay(true, base, overlay);
  }

  getEnabledToolMetadata(): DynamicToolMetadata[] {
    return this._computeActivation().enabledMeta;
  }

  /**
   * v1.4.0 Phase 8 (gap 3.5.P3.I): single computeToolActivation pass that both
   * applies the enable/disable state to the registry and reports whether the
   * tool-count cap trimmed the codegraph tools (for the prompt notice).
   */
  private _computeActivation(): {
    enabledMeta: DynamicToolMetadata[];
    trimmedCodegraph: boolean;
    toolCapNotice: string | undefined;
  } {
    const deps = this._deps;
    const builtinTools = TOOL_CATALOG.map(toDynamicMetadata);
    const allTools = [...builtinTools, ...deps.getMcpTools()];

    const registry = deps.getRegistry();
    if (!registry) return { enabledMeta: builtinTools, trimmedCodegraph: false, toolCapNotice: undefined };

    const activation = computeToolActivation(allTools, {
      ollamaReachable: deps.getOllamaReachable(),
      networkAvailable: true,
      readOnlySession: false,
      totalToolCount: allTools.length,
    });

    const { disabledTools, trimmedCodegraph } = activation;
    for (const tool of allTools) {
      registry.setEnabled(tool.name, !disabledTools.has(tool.name));
    }
    this._reasons = activation.reasons;
    const trimKey = activation.trimmedTools.join(",");
    if (trimKey !== this._lastTrimKey) {
      this._lastTrimKey = trimKey;
      if (trimKey) {
        getLogger().info(
          `[ToolActivation] tool cap trimmed ${activation.trimmedTools.length} tool(s): ` +
            activation.trimmedTools.map((name) => `${name} (${activation.reasons.get(name) ?? "cap"})`).join(", "),
        );
      }
    }

    return {
      enabledMeta: registry.getEnabledToolMetadata(allTools),
      trimmedCodegraph,
      toolCapNotice: formatToolCapNotice(activation),
    };
  }

  buildOllamaTools(): OllamaToolDefinition[] {
    const enabled = this.getEnabledToolMetadata();
    return enabled.map((tool) => {
      const properties: Record<string, { type: string; description: string }> = {};
      const required: string[] = [];
      for (const [key, param] of Object.entries(tool.parameters)) {
        properties[key] = { type: param.type, description: param.description };
        if (param.required) {
          required.push(key);
        }
      }
      return {
        type: "function" as const,
        function: {
          name: tool.name,
          description: tool.description,
          parameters: {
            type: "object",
            properties,
            ...(required.length > 0 ? { required } : {}),
          },
        },
      };
    });
  }
}
