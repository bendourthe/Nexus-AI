/**
 * v2.17.0 T051 (DF-84) -- the coding agent's `generate_image` tool.
 *
 * A coding task can need an image mid-run (for example a UI mockup). The tool
 * runs one Image Studio text-to-image job through `runCrossModelRequest`, so
 * the coding model is held resident (keep-alive) for the whole job and the
 * switch is refused, not forced, when the GPU cannot fit it. Progress lines
 * go to the tool card through the context's `onProgress`.
 *
 * Desktop only: the VS Code extension has no diffusion runtime. Opt-in via
 * `nexus.coding.crossModelTools.enabled` (default off), so the coding catalog
 * and GPU use are unchanged unless the user turns it on.
 */
import {
  runCrossModelRequest,
  type CrossModelPorts,
  type CrossModelProgress,
} from "../../../../core/scheduler/CrossModelRequest.js";
import type { HeadlessTool } from "../../../../modules/coding/runtime/headlessTools.js";

/** The Image Studio default model; its defaults are the ones the tool sends. */
export const CROSS_MODEL_IMAGE_MODEL_ID = "sana-1.6b-1024";

export interface GeneratedImage {
  readonly outputPath?: string;
  readonly outputId?: string;
}

export interface CrossModelImageToolDeps {
  /** The coding model of this run (held resident around the job). */
  readonly agenticModelId: string;
  readonly ports: Omit<CrossModelPorts, "onProgress">;
  /** Enqueue the txt2img job and resolve when it completes. */
  readonly generate: (input: {
    readonly modelId: string;
    readonly prompt: string;
    readonly signal?: AbortSignal;
    readonly onProgress: (text: string) => void;
  }) => Promise<GeneratedImage>;
}

/** One readable line per cross-model phase, for the tool card. */
export function crossModelProgressLine(event: CrossModelProgress): string {
  switch (event.phase) {
    case "switching":
      return event.from.length > 0
        ? `Making room for ${event.to} (unloading ${event.from.join(", ")})`
        : `Loading ${event.to}`;
    case "running":
      return `Generating with ${event.modelId}`;
    case "restoring":
      return `Restoring ${event.modelId}`;
    case "done":
      return `${event.modelId} finished`;
    case "failed":
      return `${event.modelId} could not run: ${event.reason}`;
  }
}

const MAX_PROMPT = 4_000;

export function createCrossModelImageTool(deps: CrossModelImageToolDeps): HeadlessTool {
  return {
    name: "generate_image",
    description:
      `Generate one image from a text prompt with the installed Image Studio model (${CROSS_MODEL_IMAGE_MODEL_ID}), ` +
      "for example a UI mockup. Your coding model stays loaded and is restored afterward. " +
      'Returns the saved image path. Example: generate_image(prompt="a login form mockup, light theme").',
    parameters: {
      prompt: { type: "string", description: "What the image should show (at most 4000 characters).", required: true },
    },
    async execute(args, ctx) {
      const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
      if (prompt.length === 0 || prompt.length > MAX_PROMPT) {
        return {
          success: false,
          output: "",
          error: 'generate_image needs a prompt of 1 to 4000 characters. Usage: generate_image(prompt="...").',
        };
      }
      const progress = (text: string): void => ctx.onProgress?.(text);
      try {
        const outcome = await runCrossModelRequest(
          {
            agenticModelId: deps.agenticModelId,
            targetModelId: CROSS_MODEL_IMAGE_MODEL_ID,
            requestingModule: "image",
            jobType: "txt2img",
            ...(ctx.signal ? { signal: ctx.signal } : {}),
            run: () =>
              deps.generate({
                modelId: CROSS_MODEL_IMAGE_MODEL_ID,
                prompt,
                ...(ctx.signal ? { signal: ctx.signal } : {}),
                onProgress: progress,
              }),
          },
          { ...deps.ports, onProgress: (event) => progress(crossModelProgressLine(event)) },
        );
        const where = outcome.result.outputPath ?? outcome.result.outputId;
        return {
          success: true,
          output: where
            ? `Image generated with ${CROSS_MODEL_IMAGE_MODEL_ID}: ${where}`
            : `Image generated with ${CROSS_MODEL_IMAGE_MODEL_ID}.`,
        };
      } catch (err) {
        return { success: false, output: "", error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
