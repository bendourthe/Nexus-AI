/**
 * v2.17.0 T093 (WN-11) -- both parse_document hosts launch OCR on the managed
 * interpreter the installer recorded, not on whatever `python` is on PATH.
 */

import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it } from "vitest";

import { createOcrRuntime, readManagedPythonRuntime } from "../../../../core/documents/ocrRuntimeFactory.js";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function homeWith(runtimeJson: string | null): string {
  const home = mkdtempSync(join(tmpdir(), "nexus-ocr-home-"));
  homes.push(home);
  if (runtimeJson !== null) {
    mkdirSync(join(home, ".nexus"));
    writeFileSync(join(home, ".nexus", "runtime.json"), runtimeJson);
  }
  return home;
}

/** Spawn stand-in that records the launch and answers every request. */
function recordingSpawn() {
  const launches: Array<{ command: string; args: readonly string[]; cwd?: string }> = [];
  const spawnFn = (command: string, args: readonly string[], options: { cwd?: string }) => {
    launches.push({ command, args, cwd: options.cwd });
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => true,
    });
    child.stdin.on("data", (buf: Buffer) => {
      for (const line of String(buf).split("\n").filter(Boolean)) {
        const { id } = JSON.parse(line) as { id: number };
        child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result: { ok: true } })}\n`);
      }
    });
    return child;
  };
  return { launches, spawnFn: spawnFn as unknown as typeof import("node:child_process").spawn };
}

describe("readManagedPythonRuntime", () => {
  it("reads the installer-recorded interpreter and runtimes root", () => {
    const home = homeWith(JSON.stringify({ diffusionPython: "C:/venv/python.exe", diffusionCwd: "C:/app/runtimes-src" }));
    expect(readManagedPythonRuntime(home)).toEqual({ python: "C:/venv/python.exe", cwd: "C:/app/runtimes-src" });
  });

  it.each([
    ["absent", null],
    ["corrupt", "{not json"],
    ["not an object", "[1, 2]"],
    ["empty values", JSON.stringify({ diffusionPython: "", diffusionCwd: null })],
  ])("returns nothing when runtime.json is %s", (_label, body) => {
    expect(readManagedPythonRuntime(homeWith(body))).toEqual({});
  });
});

describe("createOcrRuntime", () => {
  it("launches the managed interpreter from its runtimes root when no override is set", async () => {
    const { launches, spawnFn } = recordingSpawn();
    const client = createOcrRuntime({}, { spawnFn, managedRuntime: { python: "/m/venv/bin/python", cwd: "/m/src" } });
    await client.call("health", {});
    expect(launches).toEqual([{ command: "/m/venv/bin/python", args: ["-m", "runtimes.ocr.main"], cwd: "/m/src" }]);
    await client.shutdown();
  });

  it("lets an explicit interpreter override win", async () => {
    const { launches, spawnFn } = recordingSpawn();
    const client = createOcrRuntime(
      { NEXUS_OCR_PYTHON: "/explicit/python", NEXUS_OCR_CWD: "/explicit/src" },
      { spawnFn, managedRuntime: { python: "/m/venv/bin/python", cwd: "/m/src" } },
    );
    await client.call("health", {});
    expect(launches[0]).toMatchObject({ command: "/explicit/python", cwd: "/explicit/src" });
    await client.shutdown();
  });

  it("falls back to python on PATH only when nothing was provisioned", async () => {
    const { launches, spawnFn } = recordingSpawn();
    const client = createOcrRuntime({}, { spawnFn, managedRuntime: {} });
    await client.call("health", {});
    expect(launches[0]).toMatchObject({ command: "python", cwd: undefined });
    await client.shutdown();
  });
});
