/**
 * v2.14.0 T013 -- golden-run sampler options, per-turn metrics, codec
 * parse-failure counting and codec selection for catalog-only entries.
 */

import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { buildSync } from "esbuild";

import { beforeAll, describe, expect, it } from "vitest";

import {
  ALLOWED_OPTIONS,
  createMetricsCollector,
  loadGoldenOptions,
  peakMemory,
} from "../../../bin/goldenRunMetrics.mjs";
import { runGoldenRun } from "../../../bin/nexus.mjs";
import { countUnparsedToolSpans } from "../../../modules/coding/llm/ToolCallFormat.js";
import { toolFormatForModel } from "../../../modules/coding/llm/parseAgentToolCalls.js";
import { lookupAlias, toSidecarRuntime } from "../../../core/registry/modelAliases.js";
import type { LLMChatRequest, LLMClient } from "../../../modules/coding/llm/types.js";
import { HeadlessAgentDriver } from "../../../modules/coding/runtime/HeadlessAgentDriver.js";
import type { HeadlessAgentEvent } from "../../../modules/coding/runtime/HeadlessAgentSession.js";
import { createHeadlessTools } from "../../../modules/coding/runtime/headlessTools.js";

function optionsFile(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), "golden-options-"));
  const path = join(dir, "options.json");
  writeFileSync(path, body);
  return path;
}

describe("verified time budgets", () => {
  it("rejects duplicate task IDs even when the row count matches", () => {
    const metrics = createMetricsCollector({ readPs: async () => null });
    for (const id of ["first", "first"]) {
      metrics.beginTask(id);
      metrics.endTask({ passed: true, durationMs: 1, failures: [] });
    }
    expect(metrics.report({ total: 2 }).budget.complete).toBe(false);
  });

  it("does not give a malformed pass flag budget credit", () => {
    const metrics = createMetricsCollector({ readPs: async () => null });
    metrics.beginTask("first");
    metrics.endTask({ passed: "false", durationMs: 1, failures: [] });
    expect(metrics.report({ total: 1 }).budget).toMatchObject({
      passed: 0, failed: 1, verifiedWithinSeconds: { 30: 0, 60: 0, 120: 0 },
    });
  });

  it("uses the fixed roster, inclusive limits and only measured passes", () => {
    const metrics = createMetricsCollector({ readPs: async () => null });
    const durations = [30000, 30000.01, 60000, 120000, 120001, NaN, -1, undefined, 1, 10];
    durations.forEach((durationMs, i) => {
      metrics.beginTask(String(i));
      metrics.endTask({ passed: i < 8, timedOut: i === 9, durationMs, failures: [] });
    });
    expect(metrics.report({ total: 11 }).budget).toEqual({
      expected: 11, observed: 10, complete: false, passed: 8, failed: 1, timedOut: 1,
      unmeasured: 3, verifiedWithinSeconds: { 30: 1, 60: 3, 120: 4 },
    });
  });

  it("isolates delayed samples, events and stream completion by attempt", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reads = 0;
    const metrics = createMetricsCollector({
      readPs: async () => {
        if (reads++ > 0) return null;
        await gate;
        return { size: 9, sizeVram: 8 };
      },
    });
    const llm = metrics.wrapLlm({ async *streamChat() { await gate; yield "late"; } });
    metrics.beginTask("A");
    const late = metrics.runAttempt(async () => {
      for await (const _chunk of llm.streamChat({}, undefined)) {
        metrics.onEvent({ kind: "toolParseFailure", count: 3 });
      }
    });
    metrics.endTask({ passed: false, timedOut: true });
    metrics.beginTask("B");
    release();
    await late;
    metrics.endTask({ passed: true, durationMs: 5 });
    expect(metrics.report({ total: 2 }).tasks[1]).toMatchObject({
      turns: [], codecParseFailures: 0, memory: { status: "not_measured" },
    });
  });
});

describe("--options", () => {
  it("accepts the documented sampler keys, including Ollama's repeat_penalty", () => {
    const path = optionsFile(JSON.stringify({ temperature: 0.1, top_k: 50, repeat_penalty: 1.05 }));
    expect(loadGoldenOptions(path)).toEqual({ temperature: 0.1, top_k: 50, repeat_penalty: 1.05 });
    expect(ALLOWED_OPTIONS).toContain("repeat_penalty");
  });

  it.each([0, 2])("accepts num_gpu %i without changing the other sampler options", (num_gpu) => {
    const options = { temperature: 0.1, num_gpu };
    expect(loadGoldenOptions(optionsFile(JSON.stringify(options)))).toEqual(options);
    expect(ALLOWED_OPTIONS).toContain("num_gpu");
  });

  it.each([
    ["not json", /not readable JSON/],
    ["[1]", /JSON object/],
    [JSON.stringify({ repetition_penalty: 1.05 }), /unknown option "repetition_penalty"/],
    [JSON.stringify({ temperature: "hot" }), /must be a number/],
    [JSON.stringify({ num_gpu: -1 }), /non-negative integer/],
    [JSON.stringify({ num_gpu: 0.5 }), /non-negative integer/],
    [JSON.stringify({ num_gpu: "0" }), /must be a number/],
    [JSON.stringify({ unknown_gpu_option: 0 }), /unknown option/],
  ])("rejects %s before any task runs", (body, error) => {
    expect(() => loadGoldenOptions(optionsFile(body))).toThrow(error);
  });

  // The CLI checks --tool-format against the compiled codec list. CI's test
  // job does not build out/, so build that one module when it is missing
  // (as evaluate-local-rewrites.test.ts does for its modules).
  beforeAll(() => {
    const root = resolve(__dirname, "../../..");
    const entry = "modules/coding/llm/ToolCallFormat.ts";
    if (!existsSync(join(root, "out", entry.replace(/\.ts$/, ".js")))) {
      buildSync({ entryPoints: [join(root, entry)], outdir: join(root, "out"), outbase: root, bundle: true, platform: "node", format: "cjs", logLevel: "silent" });
    }
  });

  it("is refused by the CLI with exit 2, as is a flag with no value", async () => {
    const err: string[] = [];
    const sink = { write: (s: string) => err.push(s) } as unknown as NodeJS.WritableStream;
    expect(await runGoldenRun({ mode: "dry", options: optionsFile("{}x") }, sink, sink)).toBe(2);
    expect(await runGoldenRun({ mode: "dry", metrics: true }, sink, sink)).toBe(2);
    expect(await runGoldenRun({ mode: "live", "tool-format": "bogus" }, sink, sink)).toBe(2);
    expect(err.join("")).toMatch(/need a value/);
  });
});

describe("memory and offload", () => {
  it("reports peak resident, VRAM and RAM and whether layers spilled to system memory", () => {
    expect(peakMemory([])).toEqual({ status: "not_measured" });
    const fits = peakMemory([{ size: 10, sizeVram: 10 }, { size: 12, sizeVram: 12 }]);
    expect(fits).toMatchObject({ status: "measured", peakResidentBytes: 12, peakVramBytes: 12, peakRamBytes: 0, offloaded: false });
    const spills = peakMemory([{ size: 25, sizeVram: 13 }]);
    expect(spills).toMatchObject({ peakRamBytes: 12, offloaded: true });
  });
});

describe("metrics collector through a scripted live run", () => {
  it("records each turn, the first tool call, codec parse failures and memory per task", async () => {
    const workdir = await fsp.mkdtemp(join(tmpdir(), "golden-metrics-"));
    await fsp.writeFile(join(workdir, "a.txt"), "hello");
    const requests: LLMChatRequest[] = [];
    const replies = [
      "<|tool_call_start|>[read_file(path='a.txt')]<|tool_call_end|> and <|tool_call_start|>[broken(((]<|tool_call_end|>",
      "Done.",
    ];
    let turn = 0;
    const llm: LLMClient = {
      async checkHealth() {
        return true;
      },
      async listModels() {
        return [];
      },
      async *streamChat(request) {
        requests.push(request);
        yield { message: { role: "assistant", content: replies[turn++] ?? "Done." }, done: true, prompt_eval_count: 1_000 };
      },
    };
    let clock = 0;
    const collector = createMetricsCollector({
      model: "trial",
      now: () => (clock += 10),
      sampleMs: 60_000,
      readPs: async () => ({ size: 100, sizeVram: 90 }),
    });
    const driver = new HeadlessAgentDriver({
      llm: collector.wrapLlm(llm),
      model: "trial",
      tools: createHeadlessTools(),
      // The scripted client reports no context metadata, so the run names its window explicitly.
      llmOptions: { ...loadGoldenOptions(optionsFile(JSON.stringify({ temperature: 0.1, top_k: 50, repeat_penalty: 1.05, num_gpu: 0 }))), num_ctx: 8_192 },
      toolFormat: "lfm-pythonic",
      onEvent: (e: HeadlessAgentEvent) => collector.onEvent(e),
    });
    collector.beginTask("t1");
    await driver.run({ task: { id: "t1", description: "Read a.txt", maxIterations: 5 } as never, workdir } as never);
    await new Promise((r) => setTimeout(r, 0));
    collector.endTask({ passed: true, failures: [] });
    const report = collector.report({ model: "trial" });
    const task = report.tasks[0];
    expect(task.turns).toHaveLength(2);
    expect(task.firstToolCallMs).toBeGreaterThan(0);
    expect(task.codecParseFailures).toBe(1);
    expect(task.memory).toMatchObject({ status: "measured", offloaded: true, peakRamBytes: 10 });
    // Sampler options pass through unchanged beside the allocated window and reply limit.
    expect(requests[0]?.options).toEqual({ temperature: 0.1, top_k: 50, repeat_penalty: 1.05, num_gpu: 0, num_ctx: 8_192, num_predict: 1_024 });
    await fsp.rm(workdir, { recursive: true, force: true });
  });
});

describe("codec parsing and selection", () => {
  it("counts LFM spans the codec could not parse, and nothing for other formats", () => {
    const text = "<|tool_call_start|>[read_file(path='a')]<|tool_call_end|><|tool_call_start|>[nope(((]<|tool_call_end|><|tool_call_start|>[]<|tool_call_end|>";
    expect(countUnparsedToolSpans(text, "lfm-pythonic")).toBe(1);
    expect(countUnparsedToolSpans(text, "qwen-json")).toBe(0);
  });

  it("keeps coding-catalog codecs and gives unknown ids the Gemma default", () => {
    expect(toolFormatForModel("lfm2.5:2.6b")).toBe("lfm-pythonic");
    expect(toolFormatForModel("gemma4:12b")).toBe("gemma4-xml");
    expect(toolFormatForModel("hf.co/never/registered:Q4")).toBe("gemma4-xml");
  });

  it("takes the alias catalog's codec for an entry the coding catalog does not list", () => {
    for (const id of ["inkling-small", "gemma4:31b", "gemma-4-12b-it-gguf"]) {
      const alias = lookupAlias(id);
      expect(alias, id).toBeDefined();
      expect(toolFormatForModel(id)).toBe(toSidecarRuntime(alias!)?.toolFormat ?? "gemma4-xml");
    }
  });
});
