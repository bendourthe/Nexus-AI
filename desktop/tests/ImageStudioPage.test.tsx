/**
 * v1.15.0 Phase 5 (Issue 5) -- Image Studio chat redesign.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

import { ImageStudioPage } from "../src/modules/image/ImageStudioPage";
import { InMemoryDiffusionClient } from "../src/modules/image/diffusionClient";
import { InMemoryGenerationQueueClient } from "../src/shared/studio/generationQueueClient";
import { InMemoryStudioExplorerClient } from "../src/shared/explorer/studioExplorerClient";
import type { ListedModelDto } from "../src/pages/settings/modelsTypes";
import { RESTYLE_IMG2IMG_STRENGTH } from "../src/modules/image/followUpSource";
import { STUDIO_PENDING_CAPTIONS } from "../src/components/agentState/captionRotator";
import { GET_MORE_MODELS_ID } from "../src/shared/models/installedFeed";
import { clearInvokeOverride, setInvokeOverride } from "../src/lib/ipc";

const NO_MODELS = { list: async (): Promise<ListedModelDto[]> => [] };

function imageModels(): {
  lastSelection: {
    schemaVersion: 1;
    orderedIds: string[];
    recommendedByTask: { image: string };
    downloadedSinceInstall: string[];
  };
  list: () => Promise<ListedModelDto[]>;
} {
  const models: ListedModelDto[] = [
    {
      id: "sana-1.6b-1024",
      displayName: "SANA 1.5 1.6B",
      type: "image",
      installed: true,
      source: "registry",
      vramGB: 3.2,
      visualTokenBudget: { maxImages: 4 },
    },
  ];
  return {
    lastSelection: {
      schemaVersion: 1,
      orderedIds: ["sana-1.6b-1024"],
      recommendedByTask: { image: "sana-1.6b-1024" },
      downloadedSinceInstall: [],
    },
    list: async () => models,
  };
}

describe("ImageStudioPage (chat)", () => {
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => vi.useRealTimers());

  it("renders the model selector, empty state, composer, and Advanced panel", () => {
    render(
      <ImageStudioPage
        client={new InMemoryDiffusionClient()}
        modelsClient={NO_MODELS}
        drainIntervalMs={20}
      />,
    );
    expect(screen.getByTestId("image-model-select")).toBeInTheDocument();
    expect(
      screen
        .getByTestId("composer-context-row")
        .querySelector('[data-testid="image-model-select"]'),
    ).toBeTruthy();
    // v2.17.0 T058: exactly one composer on the page.
    expect(
      document.querySelectorAll(
        '[data-testid="media-composer-textarea"], [data-testid="coding-input-textarea"], [data-testid="chat-input-textarea"]',
      ),
    ).toHaveLength(1);
    // v2.2.9 Phase 3.1 (T007): no header at all until it has visible children.
    expect(
      screen.getByTestId("image-studio-page").querySelector(":scope > header"),
    ).toBeNull();
    expect(screen.queryByTestId("context-usage-bar")).toBeNull();
    expect(screen.getByTestId("image-empty")).toBeInTheDocument();
    expect(screen.getByTestId("media-composer")).toBeInTheDocument();
    expect(screen.getByTestId("image-advanced-settings")).toBeInTheDocument();
    expect(
      screen
        .getByTestId("composer-advanced-slot")
        .querySelector('[data-testid="image-advanced-settings"]'),
    ).toBeTruthy();
    expect(screen.getByTestId("image-history-pane")).toBeInTheDocument();
  });

  // v2.2.9 Phase 3.1 (T007): with models installed the top bar would be empty
  // chrome, so it is not rendered (render-when-children, not a CSS height).
  // The Context bar still appears because the selected model publishes a
  // visual budget (Phase 3.2, T008) -- 0% before any generation.
  it("renders no header when models are installed and shows the visual Context bar", async () => {
    render(
      <ImageStudioPage
        client={new InMemoryDiffusionClient()}
        modelsClient={imageModels()}
        drainIntervalMs={20}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId("context-usage-bar")).toBeInTheDocument(),
    );
    expect(screen.getByTestId("context-usage-bar")).toHaveAttribute(
      "aria-label",
      expect.stringContaining("visual token budget"),
    );
    expect(screen.getByTestId("context-usage-percent")).toHaveTextContent("0%");
    expect(
      screen.getByTestId("image-studio-page").querySelector(":scope > header"),
    ).toBeNull();
  });

  // v2.2.9 Phase 3.1 (T007): when no models are installed the get-more-models
  // CTA keeps the header alive, so the control never becomes unreachable.
  it("keeps the get-more-models CTA reachable when no models are installed", async () => {
    const onGetMoreModels = vi.fn();
    render(
      <ImageStudioPage
        client={new InMemoryDiffusionClient()}
        modelsClient={NO_MODELS}
        drainIntervalMs={20}
        onGetMoreModels={onGetMoreModels}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId("image-get-more-models")).toBeInTheDocument(),
    );
    expect(
      screen.getByTestId("image-studio-page").querySelector(":scope > header"),
    ).not.toBeNull();
    fireEvent.click(screen.getByTestId("image-get-more-models"));
    expect(onGetMoreModels).toHaveBeenCalledTimes(1);
  });

  // Operator ask (2026-09-08): the settings changed on nearly every prompt
  // should not be behind a panel. Resolution, Width, Height and Fast preview
  // sit in the chat area at all times, and what they set is what is generated.
  it("keeps resolution, size, and fast preview in the chat area at all times", async () => {
    const client = new InMemoryDiffusionClient();
    render(
      <ImageStudioPage
        client={client}
        modelsClient={imageModels()}
        drainIntervalMs={20}
      />,
    );
    // Visible with the Advanced panel closed.
    expect(screen.queryByTestId("image-settings-panel")).toBeNull();
    const quick = screen.getByTestId("composer-quick-slot");
    expect(quick).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("image-quick-resolution"), {
      target: { value: "768x768" },
    });
    fireEvent.change(screen.getByTestId("image-quick-height"), {
      target: { value: "512" },
    });
    client.scriptEvents("mem-job-1", [
      { kind: "complete", jobId: "mem-job-1", png: "PNGB64==" },
    ]);
    fireEvent.change(screen.getByTestId("media-composer-textarea"), {
      target: { value: "a fox" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
    });
    await waitFor(() => expect(client.lastRequest).not.toBeNull());
    const request = client.lastRequest?.request as { width: number; height: number };
    expect(request.width).toBe(768);
    expect(request.height).toBe(512);
    // The Advanced panel opens onto the same values, not a stale copy.
    fireEvent.click(screen.getByTestId("image-advanced-settings"));
    await waitFor(() =>
      expect(screen.getByTestId("image-settings-panel")).toBeInTheDocument(),
    );
    expect((screen.getByTestId("image-width") as HTMLInputElement).value).toBe("768");
    expect((screen.getByTestId("image-height") as HTMLInputElement).value).toBe("512");
  });

  it("drops the four mode tabs", () => {
    render(
      <ImageStudioPage
        client={new InMemoryDiffusionClient()}
        modelsClient={NO_MODELS}
      />,
    );
    expect(screen.queryByTestId("mode-tab-txt2img")).toBeNull();
    expect(screen.queryByTestId("mode-tab-inpaint")).toBeNull();
  });

  it("a text-only prompt runs txt2img and renders the generated image inline", async () => {
    const client = new InMemoryDiffusionClient();
    render(
      <ImageStudioPage
        client={client}
        modelsClient={imageModels()}
        drainIntervalMs={20}
      />,
    );
    client.scriptEvents("mem-job-1", [
      { kind: "progress", jobId: "mem-job-1", step: 2, totalSteps: 4 },
      { kind: "complete", jobId: "mem-job-1", png: "PNGB64==" },
    ]);
    fireEvent.change(screen.getByTestId("media-composer-textarea"), {
      target: { value: "a fox" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
    });
    await act(async () => {
      vi.advanceTimersByTime(60);
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(screen.getByAltText("Generated image")).toBeInTheDocument(),
    );
    expect(client.lastRequest?.mode).toBe("txt2img");
    expect((client.lastRequest?.request as { prompt: string }).prompt).toBe(
      "a fox",
    );
    expect((client.lastRequest?.request as { modelId: string }).modelId).toBe(
      "sana-1.6b-1024",
    );
    expect(screen.getByTestId("context-usage-bar")).toBeInTheDocument();
    expect(
      screen.getAllByTestId(/^message-time-/).length,
    ).toBeGreaterThanOrEqual(2);
    // v2.2.9 Phase 1.3: these turns report no token usage, so the span is
    // omitted rather than rendered as an em dash.
    expect(screen.queryAllByTestId(/^message-tokens-/).length).toBe(0);
    // User bubble plus the auto-created session title both read the prompt.
    expect(screen.getAllByText("a fox").length).toBeGreaterThanOrEqual(1);
  });

  // Operator report (2026-09-08): during one run the bar and the step line
  // appeared and disappeared repeatedly. The liveness heartbeat carries no
  // stage and no counters, and it was being written straight over the counted
  // step. This replays that exact stream: load, sample, heartbeat, sample.
  it("holds the measured progress through a bare liveness heartbeat", async () => {
    const client = new InMemoryDiffusionClient();
    render(
      <ImageStudioPage
        client={client}
        modelsClient={imageModels()}
        drainIntervalMs={20}
      />,
    );
    client.scriptEvents("mem-job-1", [
      {
        kind: "progress",
        jobId: "mem-job-1",
        stage: "loading",
        loadedBytes: 1_000,
        totalBytes: 4_000,
        etaS: 9,
      },
    ]);
    fireEvent.change(screen.getByTestId("media-composer-textarea"), {
      target: { value: "a fox" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
    });
    const drain = async (): Promise<void> => {
      await act(async () => {
        vi.advanceTimersByTime(60);
        await Promise.resolve();
      });
    };
    await drain();
    // Loading: the caption states the phase, the bar reports weight bytes.
    await waitFor(() =>
      expect(screen.getByTestId("agent-state-orb-caption").textContent).toBe(
        "Loading model",
      ),
    );
    expect(
      screen
        .getAllByTestId(/^model-load-progress-/)[0]
        ?.querySelector('[role="progressbar"]'),
    ).toHaveAttribute("aria-valuenow", "25");

    client.scriptEvents("mem-job-1", [
      { kind: "progress", jobId: "mem-job-1", stage: "generating", step: 4, totalSteps: 14 },
    ]);
    await drain();
    // v2.4.11: sampling shows the animation and the clock row -- no bar and
    // no step line. The counted step still drives the time left.
    await waitFor(() =>
      expect(screen.queryAllByTestId(/^model-load-progress-/)).toHaveLength(0),
    );
    expect(screen.queryByText(/Step 4 of 14/)).toBeNull();
    const clock = (): string =>
      screen.getAllByTestId(/^generation-clock-/)[0]?.textContent ?? "";
    // v2.4.11: the row is "0:00" on the left and "MM:SS left" on the right.
    expect(clock()).toMatch(/^\d+:\d\d/);
    // Generating: the pill animation and the studio pool.
    const orb = screen.getByTestId("agent-state-orb");
    expect(orb).toHaveAttribute("data-orb-pill", "true");
    expect(STUDIO_PENDING_CAPTIONS).toContain(
      screen.getByTestId("agent-state-orb-caption").textContent,
    );

    // The heartbeat: no stage, no step, no bytes. Nothing may be erased.
    client.scriptEvents("mem-job-1", [
      { kind: "progress", jobId: "mem-job-1" },
    ]);
    await drain();
    // The heartbeat must not send it back to the loading bar.
    expect(screen.queryAllByTestId(/^model-load-progress-/)).toHaveLength(0);
    expect(screen.getByTestId("agent-state-orb")).toHaveAttribute(
      "data-orb-pill",
      "true",
    );

    client.scriptEvents("mem-job-1", [
      { kind: "progress", jobId: "mem-job-1", step: 9, totalSteps: 14 },
    ]);
    await drain();
    // A later counted step still lands (it drives the time left), and it
    // still does not bring a bar back.
    await waitFor(() => expect(clock()).toMatch(/^\d+:\d\d/));
    expect(screen.queryAllByTestId(/^model-load-progress-/)).toHaveLength(0);
    expect(screen.getByTestId("agent-state-orb")).toHaveAttribute(
      "data-orb-pill",
      "true",
    );
  });

  it("repairs an unavailable runtime and retries the same image turn exactly once", async () => {
    const client = new InMemoryDiffusionClient();
    const txt2img = client.txt2img.bind(client);
    const txt2imgSpy = vi
      .spyOn(client, "txt2img")
      .mockRejectedValueOnce(
        new Error("runtime-unavailable: CUDA runtime is not ready"),
      )
      .mockImplementation(txt2img);
    client.scriptEvents("mem-job-1", [
      { kind: "complete", jobId: "mem-job-1", png: "PNGB64==" },
    ]);
    const mediaRuntimeClient = {
      status: vi.fn(async () => ({
        state: "repairable" as const,
        code: "RUNTIME_UNAVAILABLE",
        message: "The local media runtime needs repair.",
        retryable: true,
        progress: 0,
        logPath: "C:\\logs\\media-runtime-repair.log",
      })),
      repair: vi.fn(async () => ({
        state: "ready" as const,
        code: "READY",
        message: "The local media runtime is ready.",
        retryable: false,
        progress: 100,
        logPath: "C:\\logs\\media-runtime-repair.log",
      })),
      cancelRepair: vi.fn(),
      openLogLocation: vi.fn(async () => true),
    };

    render(
      <ImageStudioPage
        client={client}
        modelsClient={imageModels()}
        mediaRuntimeClient={mediaRuntimeClient}
        drainIntervalMs={20}
      />,
    );
    fireEvent.change(screen.getByTestId("media-composer-textarea"), {
      target: { value: "a repaired fox" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
    });
    await waitFor(() =>
      expect(screen.getByTestId("media-runtime-recovery")).toBeInTheDocument(),
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-runtime-repair"));
      await Promise.resolve();
      vi.advanceTimersByTime(60);
    });
    await waitFor(() =>
      expect(screen.getByAltText("Generated image")).toBeInTheDocument(),
    );
    expect(txt2imgSpy).toHaveBeenCalledTimes(2);
    expect(mediaRuntimeClient.repair).toHaveBeenCalledTimes(1);
    const page = screen.getByTestId("image-studio-page");
    expect(
      page.querySelectorAll('[data-testid^="message-shell-user-"]'),
    ).toHaveLength(1);
    expect(
      page.querySelectorAll('[data-testid^="message-shell-assistant-"]'),
    ).toHaveLength(1);
  });

  it("shows the job's runtime reason when the runtime still reports ready (DF-312)", async () => {
    const client = new InMemoryDiffusionClient();
    const reason =
      "image runtime is not ready: no CUDA torch in the diffusion Python environment (torch is missing or a CPU-only build)";
    client.scriptEvents("mem-job-1", [{ kind: "error", jobId: "mem-job-1", message: reason }]);
    const mediaRuntimeClient = {
      status: vi.fn(async () => ({
        state: "ready" as const,
        code: "READY",
        message: "Image and video generation is ready.",
        retryable: false,
        progress: 1,
        logPath: "C:\\logs\\media-runtime-repair.log",
      })),
      repair: vi.fn(),
      cancelRepair: vi.fn(),
      openLogLocation: vi.fn(async () => true),
    };
    render(
      <ImageStudioPage
        client={client}
        modelsClient={imageModels()}
        mediaRuntimeClient={mediaRuntimeClient}
        drainIntervalMs={20}
      />,
    );
    fireEvent.change(screen.getByTestId("media-composer-textarea"), { target: { value: "a red fox" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
    });
    await act(async () => {
      vi.advanceTimersByTime(100);
      await Promise.resolve();
    });
    await waitFor(() => expect(mediaRuntimeClient.status).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText(/Generation failed: image runtime is not ready: no CUDA torch/)).toBeInTheDocument());
    expect(screen.queryByTestId("media-runtime-recovery")).toBeNull();
  });

  it("does not generate until the user chooses to cancel the conflicting active job", async () => {
    const client = new InMemoryDiffusionClient();
    render(
      <ImageStudioPage
        client={client}
        modelsClient={imageModels()}
        hostVramFreeGB={1}
        activeSchedulerJob={{
          id: "coding-job",
          moduleId: "coding",
          jobType: "agent-turn",
          modelId: "qwen2.5-coder:14b",
          estimatedVramGB: 9,
          startedAt: 1,
        }}
      />,
    );
    fireEvent.change(screen.getByTestId("media-composer-textarea"), {
      target: { value: "a fox" },
    });
    fireEvent.click(screen.getByTestId("media-composer-submit"));
    expect(
      await screen.findByTestId("image-gpu-busy-confirm"),
    ).toBeInTheDocument();
    expect(client.lastRequest).toBeNull();
    fireEvent.click(screen.getByTestId("image-gpu-busy-confirm-confirm"));
    await waitFor(() => expect(client.lastRequest?.mode).toBe("txt2img"));
    expect(screen.queryByTestId("image-gpu-busy-confirm")).toBeNull();
  });

  // v2.4.8 follow-up (2026-09-07): a request made while another job holds the
  // GPU (often one from a session no longer on screen) asks to cancel it or
  // wait, instead of silently queueing behind a task the user cannot see.
  it("asks to switch models when another job holds the GPU; Cancel drops it, Switch clears and sends", async () => {
    const client = new InMemoryDiffusionClient();
    render(
      <ImageStudioPage
        client={client}
        modelsClient={imageModels()}
        activeSchedulerJob={{
          id: "older-image-job",
          moduleId: "image",
          jobType: "txt2img",
          estimatedVramGB: 6,
          startedAt: 1,
        }}
      />,
    );
    fireEvent.change(screen.getByTestId("media-composer-textarea"), {
      target: { value: "a black puppy" },
    });
    fireEvent.click(screen.getByTestId("media-composer-submit"));
    const dialog = await screen.findByTestId("image-gpu-busy-confirm");
    // v2.4.8 follow-up: the title names the kind of model being loaded and
    // the body names what is on the GPU and what switching does to it.
    expect(dialog.textContent).toContain("Switch to Image model:");
    expect(dialog.textContent).toContain("A task in Images is currently running on the GPU.");
    // v2.4.11: the prompt states the one-model-at-a-time rule and the cost of
    // the switch, so the choice is informed.
    expect(dialog.textContent).toContain("holds one model at a time");
    expect(dialog.textContent).toContain("stops it, clears the GPU");
    expect(dialog.textContent).toMatch(/takes about .*(second|minute)/);
    expect(screen.getByTestId("image-gpu-busy-confirm-checkbox")).toBeInTheDocument();
    expect(client.lastRequest).toBeNull();
    fireEvent.click(screen.getByTestId("image-gpu-busy-confirm-cancel"));
    expect(screen.queryByTestId("image-gpu-busy-confirm")).toBeNull();
    expect(client.lastRequest).toBeNull();
    fireEvent.change(screen.getByTestId("media-composer-textarea"), {
      target: { value: "a black puppy" },
    });
    fireEvent.click(screen.getByTestId("media-composer-submit"));
    fireEvent.click(await screen.findByTestId("image-gpu-busy-confirm-confirm"));
    await waitFor(() => expect(client.lastRequest?.mode).toBe("txt2img"));
    expect(screen.queryByTestId("image-gpu-busy-confirm")).toBeNull();
  });

  // v2.17.0 T114 (DF-314): the installed app asked "Switch to Juggernaut XL v9?
  // Juggernaut XL v9 is currently running" for a prompt sent right after the
  // previous Juggernaut image finished, from a scheduler poll up to 2 s old.
  describe("switch prompt reads the scheduler at submit time (DF-314)", () => {
    afterEach(() => clearInvokeOverride());

    function answerScheduler(active: Record<string, unknown> | null): void {
      setInvokeOverride(async (_cmd, args) => {
        const { method } = (args ?? {}) as { method?: string };
        if (method === "generation.scheduler.snapshot") return { active, foregroundModule: null, queued: [] };
        if (method === "models.resident") return { models: [] };
        throw new Error("ipc-unavailable");
      });
    }

    async function submit(): Promise<void> {
      fireEvent.change(screen.getByTestId("media-composer-textarea"), { target: { value: "a white puppy" } });
      await act(async () => {
        fireEvent.click(screen.getByTestId("media-composer-submit"));
      });
    }

    it("does not ask when the polled job has already finished", async () => {
      answerScheduler(null);
      const client = new InMemoryDiffusionClient();
      render(
        <ImageStudioPage
          client={client}
          modelsClient={imageModels()}
          activeSchedulerJob={{ id: "finished-job", moduleId: "image", jobType: "txt2img", modelId: "flux-schnell", estimatedVramGB: 6, startedAt: 1 }}
        />,
      );
      await submit();
      await waitFor(() => expect(client.lastRequest?.mode).toBe("txt2img"));
      expect(screen.queryByTestId("image-gpu-busy-confirm")).toBeNull();
    });

    it("does not offer to stop a running job of the requested model", async () => {
      const client = new InMemoryDiffusionClient();
      const models = imageModels();
      answerScheduler({ id: "same-model-job", moduleId: "image", jobType: "txt2img", modelId: "sana-1.6b-1024", estimatedVramGB: 6, startedAt: 1 });
      render(<ImageStudioPage client={client} modelsClient={models} />);
      await submit();
      await waitFor(() => expect(client.lastRequest?.mode).toBe("txt2img"));
      expect(screen.queryByTestId("image-gpu-busy-confirm")).toBeNull();
    });

    it("still asks when the fresh read names a job of another model", async () => {
      answerScheduler({ id: "other-job", moduleId: "coding", jobType: "agent-turn", modelId: "qwen2.5-coder:14b", estimatedVramGB: 9, startedAt: 1 });
      const client = new InMemoryDiffusionClient();
      render(<ImageStudioPage client={client} modelsClient={imageModels()} />);
      await submit();
      expect(await screen.findByTestId("image-gpu-busy-confirm")).toBeInTheDocument();
      expect(client.lastRequest).toBeNull();
    });
  });

  // v2.17.0 T114 (DF-315): the installed app ran Juggernaut XL at SANA Sprint's
  // 4 steps with a flow sampler, because picking a model counted as editing
  // the settings, so the new model's defaults were never applied.
  it("switching from SANA Sprint to an SDXL model applies the SDXL defaults (DF-315)", async () => {
    const client = new InMemoryDiffusionClient();
    const listed: ListedModelDto[] = [
      { id: "sana-sprint-1024", displayName: "SANA Sprint 1024px", type: "image", installed: true, source: "registry", vramGB: 3 },
      { id: "juggernaut-xl-v9", displayName: "Juggernaut XL v9", type: "image", installed: true, source: "registry", vramGB: 7 },
    ];
    const modelsClient = {
      lastSelection: {
        schemaVersion: 1 as const,
        orderedIds: ["sana-sprint-1024", "juggernaut-xl-v9"],
        recommendedByTask: { image: "sana-sprint-1024" },
        downloadedSinceInstall: [],
      },
      list: async () => listed,
    };
    render(<ImageStudioPage client={client} modelsClient={modelsClient} />);
    const select = (await screen.findByTestId("image-model-select")) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("sana-sprint-1024"));
    fireEvent.change(select, { target: { value: "juggernaut-xl-v9" } });
    fireEvent.change(screen.getByTestId("media-composer-textarea"), { target: { value: "a white puppy" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
    });
    await waitFor(() => expect(client.lastRequest?.mode).toBe("txt2img"));
    const request = client.lastRequest!.request as { modelId: string; steps: number; sampler: string };
    expect(request.modelId).toBe("juggernaut-xl-v9");
    // diffusion-low tier: 20 steps, "Euler a"; never Sprint's clamp of 4.
    expect(request.steps).toBe(20);
    expect(request.sampler).toBe("euler_a");
  });

  it("an attached image routes to img2img with the source image", async () => {
    const client = new InMemoryDiffusionClient();
    render(
      <ImageStudioPage
        client={client}
        modelsClient={imageModels()}
        drainIntervalMs={20}
      />,
    );
    client.scriptEvents("mem-job-1", [
      { kind: "complete", jobId: "mem-job-1", png: "P==" },
    ]);
    const file = new File(["x"], "cat.png", { type: "image/png" });
    await act(async () => {
      fireEvent.change(screen.getByTestId("media-composer-file"), {
        target: { files: [file] },
      });
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(screen.getByTestId("media-composer-thumb-0")).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByTestId("media-composer-textarea"), {
      target: { value: "make it night" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
    });
    await act(async () => {
      vi.advanceTimersByTime(40);
      await Promise.resolve();
    });
    await waitFor(() => expect(client.lastRequest?.mode).toBe("img2img"));
    expect(
      (client.lastRequest?.request as { sourceImage: string }).sourceImage,
    ).toContain("data:image/png");
  });

  it("the selector's 'Get more models' entry fires the callback", () => {
    const onGetMoreModels = vi.fn();
    render(
      <ImageStudioPage
        client={new InMemoryDiffusionClient()}
        modelsClient={NO_MODELS}
        onGetMoreModels={onGetMoreModels}
      />,
    );
    fireEvent.change(screen.getByTestId("image-model-select"), {
      target: { value: "__get_more_models__" },
    });
    expect(onGetMoreModels).toHaveBeenCalled();
  });

  it("shows the shaping orb while a generation is pending", async () => {
    const client = new InMemoryDiffusionClient();
    render(
      <ImageStudioPage
        client={client}
        modelsClient={imageModels()}
        drainIntervalMs={20}
      />,
    );
    fireEvent.change(screen.getByTestId("media-composer-textarea"), {
      target: { value: "a fox" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
    });
    // v2.4.8 Phase 8: before the runtime reports a stage or a counted step the
    // orb reads "Loading model" (weights moving onto the GPU are not
    // creation); once sampling starts it rotates the studio captions.
    const orb = await screen.findByRole("img", {
      name: /loading model|generating media/i,
    });
    expect(orb).toHaveAttribute(
      "data-agent-activity",
      expect.stringMatching(/^(model-loading|image-generation)$/),
    );
    expect(orb).toHaveAttribute("data-orb-size", "hero");
    // v2.4.4 Phase 5.3: one of Creating / Crafting / Generating, never Shaping.
    expect(screen.queryByText("Shaping...")).toBeNull();
    expect(
      screen.queryByText("Loading model") !== null ||
        STUDIO_PENDING_CAPTIONS.some(
          (caption) => screen.queryByText(caption) !== null,
        ),
    ).toBe(true);
    // The old assertion here was that "Generating..." is absent, meaning "no
    // second status label beside the orb". "Generating..." is now one of the
    // three studio captions, so as written it failed whenever the per-bubble
    // shuffle happened to land on it -- a one-in-three flake. The intent moves
    // to the composer: the pending signal must still be the orb alone.
    expect(screen.queryByTestId("image-studio-status-label")).toBeNull();
    expect(screen.getByTestId("media-composer-beam")).toHaveAttribute(
      "data-beam-mode",
      "traveling",
    );
  });

  it("turns a complete event without image bytes into a written failure", async () => {
    const client = new InMemoryDiffusionClient();
    render(
      <ImageStudioPage
        client={client}
        modelsClient={imageModels()}
        drainIntervalMs={20}
      />,
    );
    client.scriptEvents("mem-job-1", [
      { kind: "complete", jobId: "mem-job-1", png: "" },
    ]);
    fireEvent.change(screen.getByTestId("media-composer-textarea"), {
      target: { value: "fox" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
      vi.advanceTimersByTime(40);
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(screen.getByText(/Generation failed/)).toBeInTheDocument(),
    );
    expect(screen.queryByTestId(/^image-save-/)).toBeNull();
    expect(screen.queryByTestId(/^message-media-/)).toBeNull();
  });

  it("hides generated-image actions when the browser cannot decode the asset", async () => {
    const client = new InMemoryDiffusionClient();
    render(
      <ImageStudioPage
        client={client}
        modelsClient={imageModels()}
        drainIntervalMs={20}
      />,
    );
    client.scriptEvents("mem-job-1", [
      { kind: "complete", jobId: "mem-job-1", png: "bad" },
    ]);
    fireEvent.change(screen.getByTestId("media-composer-textarea"), {
      target: { value: "fox" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
      vi.advanceTimersByTime(40);
      await Promise.resolve();
    });
    const media = await screen.findByTestId(/^message-media-/);
    fireEvent.error(media);
    await waitFor(() =>
      expect(screen.queryByTestId(/^image-save-/)).toBeNull(),
    );
    expect(screen.getByText(/could not be displayed/)).toBeInTheDocument();
  });

  it("offers exactly Edit, Copy and Save on a generated image", async () => {
    const client = new InMemoryDiffusionClient();
    render(
      <ImageStudioPage
        client={client}
        modelsClient={imageModels()}
        drainIntervalMs={20}
      />,
    );
    client.scriptEvents("mem-job-1", [
      { kind: "complete", jobId: "mem-job-1", png: "PNG==" },
    ]);
    fireEvent.change(screen.getByTestId("media-composer-textarea"), {
      target: { value: "fox" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
    });
    await act(async () => {
      vi.advanceTimersByTime(40);
      await Promise.resolve();
    });
    const row = await screen.findByTestId(/^image-actions-/);
    // The row is Edit, 3D preview, Copy, Save, in that order.
    const labels = Array.from(row.querySelectorAll("button")).map((b) =>
      b.getAttribute("aria-label"),
    );
    expect(labels).toEqual(["Edit", "3D preview", "Copy", "Save"]);
    // Edit opens the editing viewer that the bubble owns.
    fireEvent.click(screen.getByLabelText("Edit"));
    expect(await screen.findByLabelText("Image viewer")).toBeInTheDocument();
  });

  it("shows queue pending count for a seed sweep", async () => {
    const queue = new InMemoryGenerationQueueClient();
    render(
      <ImageStudioPage
        client={new InMemoryDiffusionClient()}
        modelsClient={imageModels()}
        drainIntervalMs={20}
        queueClient={queue}
      />,
    );
    fireEvent.click(screen.getByTestId("image-advanced-settings"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("image-seed-sweep"));
    });
    await waitFor(() =>
      expect(screen.getByTestId("generation-queue-count")).toHaveTextContent(
        "1",
      ),
    );
  });

  it("omits SAM2 utility weights from the generator picker", async () => {
    render(
      <ImageStudioPage
        client={new InMemoryDiffusionClient()}
        modelsClient={{
          lastSelection: {
            schemaVersion: 1 as const,
            orderedIds: ["sana-1.6b-1024", "sam2:hiera-tiny"],
            recommendedByTask: { image: "sana-1.6b-1024" },
            downloadedSinceInstall: [] as string[],
          },
          list: async () => [
            {
              id: "sana-1.6b-1024",
              displayName: "SANA 1.5 1.6B",
              type: "image",
              task: "image",
              installed: true,
              source: "registry",
            },
            {
              id: "sam2:hiera-tiny",
              displayName: "SAM2 Hiera Tiny",
              type: "image",
              task: "image",
              installed: true,
              source: "registry",
              tags: ["sam2", "utility"],
            },
          ],
        }}
      />,
    );
    await waitFor(() => {
      const select = screen.getByTestId(
        "image-model-select",
      ) as HTMLSelectElement;
      const values = [...select.options].map((o) => o.value);
      expect(values).toContain("sana-1.6b-1024");
      expect(values).not.toContain("sam2:hiera-tiny");
    });
  });

  it("replace the car with a truck segments then inpaints", async () => {
    const client = new InMemoryDiffusionClient();
    render(
      <ImageStudioPage
        client={client}
        modelsClient={imageModels()}
        drainIntervalMs={20}
      />,
    );
    client.scriptEvents("mem-job-1", [
      { kind: "complete", jobId: "mem-job-1", png: "P==" },
    ]);
    const file = new File(["x"], "scene.png", { type: "image/png" });
    await act(async () => {
      fireEvent.change(screen.getByTestId("media-composer-file"), {
        target: { files: [file] },
      });
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(screen.getByTestId("media-composer-thumb-0")).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByTestId("media-composer-textarea"), {
      target: { value: "replace the car with a truck" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
    });
    await waitFor(() => expect(client.lastRequest?.mode).toBe("inpaint"));
    expect(client.lastSegment?.phrase).toBe("car");
    expect((client.lastRequest?.request as { prompt: string }).prompt).toMatch(
      /Replace the car with truck/i,
    );
  });

  it("weights_missing leaves the original image and asks to install or paint a mask", async () => {
    const client = new InMemoryDiffusionClient();
    client.segmentResult = {
      ok: false,
      code: "weights_missing",
      message:
        "SAM2 weights are not installed. Install sam2:hiera-tiny from Settings > Models, or paint a mask to continue.",
    };
    render(
      <ImageStudioPage
        client={client}
        modelsClient={imageModels()}
        drainIntervalMs={20}
      />,
    );
    const file = new File(["x"], "scene.png", { type: "image/png" });
    await act(async () => {
      fireEvent.change(screen.getByTestId("media-composer-file"), {
        target: { files: [file] },
      });
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(screen.getByTestId("media-composer-thumb-0")).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByTestId("media-composer-textarea"), {
      target: { value: "replace the car with a truck" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
    });
    expect(await screen.findByTestId("sam2-recovery")).toBeInTheDocument();
    expect(screen.getByTestId("sam2-install")).toHaveTextContent(
      /Install sam2:hiera-tiny/i,
    );
    expect(screen.getByTestId("sam2-install")).toBeEnabled();
    expect(screen.getByTestId("sam2-paint-mask")).toBeInTheDocument();
    expect(client.lastRequest).toBeNull();
    expect(screen.getByAltText("Attachment")).toBeInTheDocument();
  });

  it("does not inpaint when segmentation returns multiple candidates until one is tapped", async () => {
    const client = new InMemoryDiffusionClient();
    client.segmentResult = {
      ok: true,
      candidates: [
        { id: "c0", maskPngBase64: "mask-a", score: 0.9, label: "car-a" },
        { id: "c1", maskPngBase64: "mask-b", score: 0.8, label: "car-b" },
      ],
    };
    client.scriptEvents("mem-job-1", [
      { kind: "complete", jobId: "mem-job-1", png: "P==" },
    ]);
    render(
      <ImageStudioPage
        client={client}
        modelsClient={imageModels()}
        drainIntervalMs={20}
      />,
    );
    const file = new File(["x"], "scene.png", { type: "image/png" });
    await act(async () => {
      fireEvent.change(screen.getByTestId("media-composer-file"), {
        target: { files: [file] },
      });
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(screen.getByTestId("media-composer-thumb-0")).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByTestId("media-composer-textarea"), {
      target: { value: "replace the cars with trucks" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
    });
    expect(await screen.findByText(/Several matches/i)).toBeInTheDocument();
    expect(client.lastRequest).toBeNull();
    expect(
      await screen.findByTestId("image-sam-candidates"),
    ).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByTestId("image-sam-candidate-car-a"));
    });
    await waitFor(() => expect(client.lastRequest?.mode).toBe("inpaint"));
    expect((client.lastRequest?.request as { mask: string }).mask).toBe(
      "mask-a",
    );
  });

  it("turns a complete event with whitespace-only png into a written failure", async () => {
    const client = new InMemoryDiffusionClient();
    render(
      <ImageStudioPage
        client={client}
        modelsClient={imageModels()}
        drainIntervalMs={20}
      />,
    );
    client.scriptEvents("mem-job-1", [
      { kind: "complete", jobId: "mem-job-1", png: "   " },
    ]);
    fireEvent.change(screen.getByTestId("media-composer-textarea"), {
      target: { value: "fox" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
      vi.advanceTimersByTime(40);
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(screen.getByText(/Generation failed/)).toBeInTheDocument(),
    );
    expect(screen.queryByTestId(/^image-save-/)).toBeNull();
    expect(screen.queryByTestId(/^message-media-/)).toBeNull();
  });

  it("lists an injected image session in the history pane", () => {
    const explorer = new InMemoryStudioExplorerClient("image");
    explorer.createSession({
      folderId: null,
      title: "Fox portrait",
      modelId: "sana-1.6b-1024",
    });
    render(
      <ImageStudioPage
        client={new InMemoryDiffusionClient()}
        modelsClient={imageModels()}
        explorerClient={explorer}
      />,
    );
    expect(screen.getByTestId("image-history-pane")).toBeInTheDocument();
    expect(screen.getByText("Fox portrait")).toBeInTheDocument();
  });

  it("persists turns and uses last PNG path for a follow-up with no attachment", async () => {
    const client = new InMemoryDiffusionClient();
    const explorer = new InMemoryStudioExplorerClient("image");
    render(
      <ImageStudioPage
        client={client}
        modelsClient={imageModels()}
        explorerClient={explorer}
        drainIntervalMs={20}
      />,
    );
    client.scriptEvents("mem-job-1", [
      {
        kind: "complete",
        jobId: "mem-job-1",
        png: "PNGB64==",
        outputPath: "/tmp/fox.png",
      },
    ]);
    fireEvent.change(screen.getByTestId("media-composer-textarea"), {
      target: { value: "a fox" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
    });
    await act(async () => {
      vi.advanceTimersByTime(60);
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(screen.getByAltText("Generated image")).toBeInTheDocument(),
    );
    await waitFor(() => {
      const session = explorer.listTree().sessions[0];
      expect(session).toBeTruthy();
      expect(explorer.listTurns(session!.id)).toHaveLength(2);
      expect(session!.lastOutputRef).toBe("/tmp/fox.png");
    });
    client.scriptEvents("mem-job-2", [
      {
        kind: "complete",
        jobId: "mem-job-2",
        png: "PNGB64==",
        outputPath: "/tmp/fox-snow.png",
      },
    ]);
    fireEvent.change(screen.getByTestId("media-composer-textarea"), {
      target: { value: "make it snow" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
    });
    await act(async () => {
      vi.advanceTimersByTime(60);
      await Promise.resolve();
    });
    await waitFor(() => expect(client.lastRequest?.mode).toBe("img2img"));
    expect(
      (client.lastRequest?.request as { sourceImage: string }).sourceImage,
    ).toBe("data:image/png;base64,PNGB64==");
    expect(
      (client.lastRequest?.request as { strength?: number }).strength,
    ).toBe(0.45);
    await waitFor(() => {
      const session = explorer.listTree().sessions[0];
      expect(explorer.listTurns(session!.id).length).toBeGreaterThanOrEqual(3);
    });
  });

  it("hydrates transcript after remount from the same explorer", async () => {
    const explorer = new InMemoryStudioExplorerClient("image");
    const session = explorer.createSession({
      folderId: null,
      title: "Fox",
      modelId: "sana-1.6b-1024",
    });
    explorer.appendTurn({
      sessionId: session.id,
      role: "user",
      content: "a fox",
    });
    explorer.appendTurn({
      sessionId: session.id,
      role: "assistant",
      content: "",
      mediaRef: "/tmp/fox.png",
    });
    const { unmount } = render(
      <ImageStudioPage
        client={new InMemoryDiffusionClient()}
        modelsClient={imageModels()}
        explorerClient={explorer}
        initialSessionId={session.id}
      />,
    );
    await waitFor(() => expect(screen.getByText("a fox")).toBeInTheDocument());
    expect(screen.getByRole("img")).toHaveAttribute("src", "/tmp/fox.png");
    unmount();
    render(
      <ImageStudioPage
        client={new InMemoryDiffusionClient()}
        modelsClient={imageModels()}
        explorerClient={explorer}
        initialSessionId={session.id}
      />,
    );
    await waitFor(() => expect(screen.getByText("a fox")).toBeInTheDocument());
    expect(screen.getByRole("img")).toHaveAttribute("src", "/tmp/fox.png");
  });

  it("hydrate of a missing file is an error, not an empty complete", async () => {
    const explorer = new InMemoryStudioExplorerClient("image");
    const session = explorer.createSession({
      folderId: null,
      title: "Gone",
      modelId: "sana-1.6b-1024",
    });
    explorer.appendTurn({
      sessionId: session.id,
      role: "user",
      content: "a fox",
    });
    explorer.appendTurn({
      sessionId: session.id,
      role: "assistant",
      content: "",
      mediaRef: "/tmp/gone.png",
    });
    render(
      <ImageStudioPage
        client={new InMemoryDiffusionClient()}
        modelsClient={imageModels()}
        explorerClient={explorer}
        initialSessionId={session.id}
        outputExists={() => false}
      />,
    );
    await waitFor(() =>
      expect(screen.getByText(/output missing on disk/i)).toBeInTheDocument(),
    );
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("v2.13.0: draws a saved image from its bytes and opens it for durable edits", async () => {
    const explorer = new InMemoryStudioExplorerClient("image");
    const session = explorer.createSession({ folderId: null, title: "Fox", modelId: "sana-1.6b-1024" });
    explorer.appendTurn({ sessionId: session.id, role: "user", content: "a fox" });
    const turn = explorer.appendTurn({
      sessionId: session.id,
      role: "assistant",
      content: "",
      mediaRef: "C:/nexus/generations/images/fox.png",
    }) as { id: string };
    const bytes = "data:image/png;base64,iVBORw0KGgo=";
    const opened: string[] = [];
    const studioImages = {
      load: vi.fn(async () => bytes),
      edit: vi.fn((ref: { sessionId: string; turnId: string }) => ({
        open: async () => {
          opened.push(ref.turnId);
          throw new Error("UNSUPPORTED_SOURCE: fixture");
        },
        commit: vi.fn(),
        revision: vi.fn(),
        close: vi.fn(async () => undefined),
      })),
    };
    render(
      <ImageStudioPage
        client={new InMemoryDiffusionClient()}
        modelsClient={imageModels()}
        explorerClient={explorer}
        initialSessionId={session.id}
        studioImages={studioImages}
      />,
    );
    await waitFor(() => expect(screen.getByRole("img")).toHaveAttribute("src", bytes));
    expect(studioImages.load).toHaveBeenCalledWith({ sessionId: session.id, turnId: turn.id });
    fireEvent.click(screen.getByTestId(`message-media-${turn.id}`));
    await waitFor(() => expect(opened).toEqual([turn.id]));
    expect(studioImages.edit).toHaveBeenCalledTimes(1);
  });

  it("v2.13.0: keeps the stored path when the saved image cannot be read", async () => {
    const explorer = new InMemoryStudioExplorerClient("image");
    const session = explorer.createSession({ folderId: null, title: "Fox", modelId: "sana-1.6b-1024" });
    explorer.appendTurn({ sessionId: session.id, role: "user", content: "a fox" });
    explorer.appendTurn({ sessionId: session.id, role: "assistant", content: "", mediaRef: "/tmp/fox.png" });
    render(
      <ImageStudioPage
        client={new InMemoryDiffusionClient()}
        modelsClient={imageModels()}
        explorerClient={explorer}
        initialSessionId={session.id}
        studioImages={{
          load: async () => { throw new Error("IMAGE_NOT_FOUND: gone"); },
          edit: vi.fn(),
        }}
      />,
    );
    await waitFor(() => expect(screen.getByRole("img")).toHaveAttribute("src", "/tmp/fox.png"));
  });

  it("titles a pre-created untitled session on the first prompt", async () => {
    const explorer = new InMemoryStudioExplorerClient("image");
    const session = explorer.createSession({
      folderId: null,
      title: "New session",
      modelId: "sana-1.6b-1024",
    });
    const client = new InMemoryDiffusionClient();
    render(
      <ImageStudioPage
        client={client}
        modelsClient={imageModels()}
        explorerClient={explorer}
        initialSessionId={session.id}
        drainIntervalMs={20}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId(`tree-row-chat-${session.id}`)).toHaveAttribute(
        "aria-selected",
        "true",
      ),
    );
    client.scriptEvents("mem-job-1", [
      { kind: "complete", jobId: "mem-job-1", png: "PNGB64==" },
    ]);
    fireEvent.change(screen.getByTestId("media-composer-textarea"), {
      target: { value: "Generate image of a puppy" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
    });
    await waitFor(() => {
      expect(explorer.getSession(session.id)?.title).toBe(
        "Generate image of a puppy",
      );
    });
    expect(screen.queryByText("New session")).toBeNull();
  });

  it("Make that puppy black without an attachment img2imgs the last PNG and does not segment", async () => {
    const client = new InMemoryDiffusionClient();
    const explorer = new InMemoryStudioExplorerClient("image");
    render(
      <ImageStudioPage
        client={client}
        modelsClient={imageModels()}
        explorerClient={explorer}
        drainIntervalMs={20}
      />,
    );
    client.scriptEvents("mem-job-1", [
      {
        kind: "complete",
        jobId: "mem-job-1",
        png: "PNGB64==",
        outputPath: "/tmp/puppy.png",
      },
    ]);
    fireEvent.change(screen.getByTestId("media-composer-textarea"), {
      target: { value: "a puppy" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
    });
    await act(async () => {
      vi.advanceTimersByTime(60);
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(screen.getByAltText("Generated image")).toBeInTheDocument(),
    );
    client.lastSegment = null;
    client.scriptEvents("mem-job-2", [
      {
        kind: "complete",
        jobId: "mem-job-2",
        png: "PNGB64==",
        outputPath: "/tmp/puppy-black.png",
      },
    ]);
    fireEvent.change(screen.getByTestId("media-composer-textarea"), {
      target: { value: "Make that puppy black" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
    });
    await waitFor(() => expect(client.lastRequest?.mode).toBe("img2img"));
    expect(client.lastSegment).toBeNull();
    expect(
      (client.lastRequest?.request as { sourceImage: string }).sourceImage,
    ).toBe("data:image/png;base64,PNGB64==");
    // v2.4.4 Phase 3.2: 0.7 shipped in v2.4.3 and still returned a picture
    // indistinguishable from the source in the field.
    expect(
      (client.lastRequest?.request as { strength?: number }).strength,
    ).toBe(RESTYLE_IMG2IMG_STRENGTH);
    // v2.17.0 DF-317: the prompt describes the recolored picture; SDXL's text
    // encoders ignored the old "Keep the same composition ..." instruction.
    expect((client.lastRequest?.request as { prompt?: string }).prompt).toBe("a black puppy");
    // Without SAM2 the reply says the color may be partial and how to fix it.
    await act(async () => {
      vi.advanceTimersByTime(60);
      await Promise.resolve();
    });
    expect(await screen.findByText(/may be only partly black/)).toBeInTheDocument();
  });

  // v2.17.0 T114 (DF-317, owner decision 2026-11-29): with SAM2 installed a
  // whole-subject color change repaints only that subject.
  it("Make that puppy black segments and inpaints the puppy when SAM2 is installed", async () => {
    const client = new InMemoryDiffusionClient();
    const base = imageModels();
    const modelsClient = {
      ...base,
      list: async () => [
        ...(await base.list()),
        { id: "sam2:hiera-tiny", displayName: "SAM2 tiny", type: "image" as const, installed: true, source: "registry" as const, tags: ["utility"] },
      ],
    };
    render(<ImageStudioPage client={client} modelsClient={modelsClient} drainIntervalMs={20} />);
    client.scriptEvents("mem-job-1", [{ kind: "complete", jobId: "mem-job-1", png: "PNGB64==", outputPath: "/tmp/puppy.png" }]);
    fireEvent.change(screen.getByTestId("media-composer-textarea"), { target: { value: "a white puppy on grass" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
    });
    await act(async () => {
      vi.advanceTimersByTime(60);
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByAltText("Generated image")).toBeInTheDocument());
    fireEvent.change(screen.getByTestId("media-composer-textarea"), { target: { value: "Make that puppy black" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
    });
    await waitFor(() => expect(client.lastRequest?.mode).toBe("inpaint"));
    expect(client.lastSegment).toMatchObject({ phrase: "puppy" });
    expect((client.lastRequest?.request as { prompt?: string }).prompt).toBe("a black puppy on grass");
  });

  it("Restyle it as a watercolor painting img2imgs the last PNG at the style strength (DF-317)", async () => {
    const client = new InMemoryDiffusionClient();
    render(<ImageStudioPage client={client} modelsClient={imageModels()} drainIntervalMs={20} />);
    client.scriptEvents("mem-job-1", [{ kind: "complete", jobId: "mem-job-1", png: "PNGB64==", outputPath: "/tmp/puppy.png" }]);
    fireEvent.change(screen.getByTestId("media-composer-textarea"), { target: { value: "A fluffy white puppy on grass, photo" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
    });
    await act(async () => {
      vi.advanceTimersByTime(60);
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByAltText("Generated image")).toBeInTheDocument());
    fireEvent.change(screen.getByTestId("media-composer-textarea"), { target: { value: "Restyle it as a watercolor painting" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
    });
    await waitFor(() => expect(client.lastRequest?.mode).toBe("img2img"));
    const request = client.lastRequest!.request as { prompt: string; strength: number; sourceImage: string };
    expect(request.prompt).toBe("A watercolor painting of a fluffy white puppy on grass");
    expect(request.strength).toBe(0.7);
    expect(request.sourceImage).toBe("data:image/png;base64,PNGB64==");
  });

  it("fails closed on an unattached restyle when last output is missing", async () => {
    const client = new InMemoryDiffusionClient();
    render(
      <ImageStudioPage
        client={client}
        modelsClient={imageModels()}
        drainIntervalMs={20}
      />,
    );
    fireEvent.change(screen.getByTestId("media-composer-textarea"), {
      target: { value: "Make the puppy black" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
    });
    await waitFor(() => {
      expect(
        screen.getByText(/No previous image in this session to restyle/),
      ).toBeInTheDocument();
    });
    expect(client.lastRequest).toBeNull();
  });

  it("replace the sky with sunset without an attachment segments the last PNG", async () => {
    const client = new InMemoryDiffusionClient();
    render(
      <ImageStudioPage
        client={client}
        modelsClient={imageModels()}
        drainIntervalMs={20}
      />,
    );
    client.scriptEvents("mem-job-1", [
      {
        kind: "complete",
        jobId: "mem-job-1",
        png: "PNGB64==",
        outputPath: "/tmp/scene.png",
      },
    ]);
    fireEvent.change(screen.getByTestId("media-composer-textarea"), {
      target: { value: "a field" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
    });
    await act(async () => {
      vi.advanceTimersByTime(60);
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(screen.getByAltText("Generated image")).toBeInTheDocument(),
    );
    client.scriptEvents("mem-job-2", [
      { kind: "complete", jobId: "mem-job-2", png: "P==" },
    ]);
    fireEvent.change(screen.getByTestId("media-composer-textarea"), {
      target: { value: "replace the sky with sunset" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
    });
    await waitFor(() => expect(client.lastRequest?.mode).toBe("inpaint"));
    expect(client.lastSegment?.phrase).toBe("sky");
  });

  it("SAM2 install then Retry replays the parked object replace", async () => {
    const client = new InMemoryDiffusionClient();
    client.segmentResult = {
      ok: false,
      code: "weights_missing",
      message:
        "SAM2 weights are not installed. Install sam2:hiera-tiny from Settings > Models, or paint a mask to continue.",
    };
    let resolveInstall: (() => void) | undefined;
    const modelsClient = {
      ...imageModels(),
      install: () => {
        const done = new Promise<void>((resolve) => {
          resolveInstall = resolve;
        });
        return { cancel() {}, done };
      },
    };
    render(
      <ImageStudioPage
        client={client}
        modelsClient={modelsClient}
        drainIntervalMs={20}
      />,
    );
    const file = new File(["x"], "scene.png", { type: "image/png" });
    await act(async () => {
      fireEvent.change(screen.getByTestId("media-composer-file"), {
        target: { files: [file] },
      });
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(screen.getByTestId("media-composer-thumb-0")).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByTestId("media-composer-textarea"), {
      target: { value: "replace the car with a truck" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
    });
    expect(await screen.findByTestId("sam2-recovery")).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByTestId("sam2-install"));
    });
    client.segmentResult = {
      ok: true,
      candidates: [
        { id: "c0", maskPngBase64: "mask", score: 0.9, label: "car" },
      ],
    };
    client.scriptEvents("mem-job-1", [
      { kind: "complete", jobId: "mem-job-1", png: "P==" },
    ]);
    await act(async () => {
      resolveInstall?.();
      await Promise.resolve();
    });
    fireEvent.click(await screen.findByTestId("sam2-retry"));
    await waitFor(() => expect(client.lastRequest?.mode).toBe("inpaint"));
  });

  it("defaults a 16 GB snapshot to realvisxl-v5 when that id is owned", async () => {
    render(
      <ImageStudioPage
        client={new InMemoryDiffusionClient()}
        hostVramGB={16}
        modelsClient={{
          lastSelection: {
            schemaVersion: 1 as const,
            orderedIds: ["juggernaut-xl-v9", "realvisxl-v5"],
            recommendedByTask: { image: "realvisxl-v5" },
            downloadedSinceInstall: [],
          },
          list: async () => [
            {
              id: "juggernaut-xl-v9",
              displayName: "Juggernaut XL v9",
              type: "image" as const,
              installed: true,
              source: "registry" as const,
              vramGB: 8,
            },
            {
              id: "realvisxl-v5",
              displayName: "RealVisXL V5",
              type: "image" as const,
              installed: true,
              source: "registry" as const,
              vramGB: 6,
            },
          ],
        }}
        drainIntervalMs={20}
      />,
    );
    await waitFor(() => {
      expect(
        (screen.getByTestId("image-model-select") as HTMLSelectElement).value,
      ).toBe("realvisxl-v5");
    });
    expect(
      [
        ...(screen.getByTestId("image-model-select") as HTMLSelectElement)
          .options,
      ].map((option) => option.value),
    ).toEqual(["realvisxl-v5", "juggernaut-xl-v9", GET_MORE_MODELS_ID]);
  });

  it("opens a 3D preview for a finished image and leaves the 2D download in place", async () => {
    const client = new InMemoryDiffusionClient();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    render(
      <ImageStudioPage
        client={client}
        modelsClient={imageModels()}
        drainIntervalMs={20}
        openLocalSplat={async () => ({
          path: "C:/studio/preview.splat",
          bytes: new Uint8Array(32),
          format: "splat",
          sourceImageHash: "abc",
        })}
      />,
    );
    expect(screen.queryByRole("button", { name: "3D preview" })).toBeNull();
    client.scriptEvents("mem-job-1", [
      { kind: "complete", jobId: "mem-job-1", png: "PNGB64==" },
    ]);
    fireEvent.change(screen.getByTestId("media-composer-textarea"), {
      target: { value: "a fox" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
    });
    await act(async () => {
      vi.advanceTimersByTime(60);
      await Promise.resolve();
    });
    const preview = await screen.findByRole("button", { name: "3D preview" });
    expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
    fireEvent.click(preview);
    expect(screen.getByRole("dialog")).toHaveTextContent(
      "This is a generated 3D preview. Unseen sides are invented. It is not a measured property tour.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Open local splat" }));
    expect(await screen.findByText(/\.splat$/)).toBeTruthy();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close 3D preview" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("queues a splat generate on a ready host and cancels it without a remote call", async () => {
    const client = new InMemoryDiffusionClient();
    const queue = new InMemoryGenerationQueueClient();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    render(
      <ImageStudioPage
        client={client}
        modelsClient={imageModels()}
        queueClient={queue}
        drainIntervalMs={20}
        splatHost={{ platform: "win32", nvidia: true, cuda: true }}
      />,
    );
    client.scriptEvents("mem-job-1", [{ kind: "complete", jobId: "mem-job-1", png: "PNGB64==" }]);
    fireEvent.change(screen.getByTestId("media-composer-textarea"), { target: { value: "a fox" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
    });
    await act(async () => {
      vi.advanceTimersByTime(60);
      await Promise.resolve();
    });
    fireEvent.click(await screen.findByRole("button", { name: "3D preview" }));
    fireEvent.click(screen.getByRole("button", { name: "3D generate coming from local backend" }));
    expect(await screen.findByText(/Splat generate queued as/)).toBeTruthy();
    expect(queue.jobs[0]?.jobType).toBe("splat_generate");
    expect(queue.jobs[0]?.pillar).toBe("image");
    expect(queue.jobs[0]?.parentId).not.toBe(queue.jobs[0]?.id);
    fireEvent.click(screen.getByRole("button", { name: "Cancel splat generate" }));
    expect(await screen.findByText(/Splat generate was cancelled/)).toBeTruthy();
    expect(queue.jobs[0]?.error).toBe("cancelled");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
