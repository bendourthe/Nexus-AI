/**
 * v1.15.0 Phase 4 (Issue 3) -- ipcModelsClient tests.
 *
 * Uses the ipc.ts `setInvokeOverride` seam to stub the Tauri bridge and assert
 * the client maps the sidecar `models.*` responses to the ModelsSettings surface.
 */

import { describe, it, expect, afterEach } from "vitest";

import { setInvokeOverride, clearInvokeOverride } from "../src/lib/ipc";
import { createIpcModelsClient } from "../src/pages/settings/ipcModelsClient";
import type { InstallProgressDto } from "../src/pages/settings/modelsTypes";
import type { SelectionSnapshot } from "../src/shared/models/selectionPolicy";

afterEach(() => clearInvokeOverride());

function stub(handler: (method: string, params: Record<string, unknown>) => unknown): void {
  setInvokeOverride(async (_cmd, args) => {
    const a = args as { method: string; params: Record<string, unknown> };
    return handler(a.method, a.params);
  });
}

describe("createIpcModelsClient", () => {
  it("retains concrete catalog failure status without inventing installed rows", async () => {
    stub(() => ({ models: [], catalogStatus: "catalog-load-failed: missing control catalog" }));
    const client = createIpcModelsClient();
    expect(await client.list()).toEqual([]);
    expect(client.catalogStatus).toBe("catalog-load-failed: missing control catalog");
  });

  it.each([0, -1, Number.NaN, "32", {}])("rejects malformed host RAM without replacing cached ownership: %s", async ram => {
    let first = true;
    stub(() => {
      const result = { models: [], hostRamGB: first ? 32 : ram, selection: { schemaVersion: 1, orderedIds: [first ? "current" : "invalid"], recommendedByTask: {}, downloadedSinceInstall: [] } };
      first = false;
      return result;
    });
    const client = createIpcModelsClient(); await client.list();
    await expect(client.list()).rejects.toThrow(/Invalid host RAM metadata/);
    expect(client.hostRamGB).toBe(32);
    expect(client.lastSelection?.orderedIds).toEqual(["current"]);
  });

  it("keeps the newest model-list ownership and RAM metadata when an older reply arrives late", async () => {
    interface Reply { models: []; hostRamGB: number; catalogHash: string; selection: SelectionSnapshot }
    let releaseOld: ((reply: Reply) => void) | undefined;
    const older = new Promise<Reply>(resolve => { releaseOld = resolve; });
    let calls = 0;
    const reply = (id: string, ram: number): Reply => ({ models: [], hostRamGB: ram, catalogHash: id.repeat(64), selection: { schemaVersion: 1, orderedIds: [id], recommendedByTask: {}, downloadedSinceInstall: [] } });
    stub(() => ++calls === 1 ? older : reply("b", 32));
    const client = createIpcModelsClient(), pending = client.list();
    await client.list();
    if (!releaseOld) throw new Error("Older request was not captured");
    releaseOld(reply("a", 4)); await pending;
    expect(client.hostRamGB).toBe(32); expect(client.catalogHash).toBe("b".repeat(64)); expect(client.lastSelection?.orderedIds).toEqual(["b"]);
  });

  it("list maps models.list", async () => {
    stub((m) => {
      if (m === "models.list") {
        return { models: [{ id: "a", displayName: "A", installed: true, source: "registry" }] };
      }
      throw new Error(m);
    });
    expect(await createIpcModelsClient().list()).toEqual([
      { id: "a", displayName: "A", installed: true, source: "registry" },
    ]);
  });

  it("remove calls models.remove with the id", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    stub((method, params) => {
      calls.push({ method, params });
      return { ok: true };
    });
    await createIpcModelsClient().remove("gemma-4-12b-it-gguf");
    expect(calls).toContainEqual({
      method: "models.remove",
      params: { id: "gemma-4-12b-it-gguf" },
    });
  });

  it("diskUsage maps models.diskUsage", async () => {
    const dto = {
      usedBytes: 42,
      modelBytes: 42,
      freeBytes: null,
      capacityBytes: null,
      measurementPath: "/models",
      measuredAt: "2026-08-29T00:00:00.000Z",
    };
    stub((m) => {
      if (m === "models.diskUsage") return dto;
      throw new Error(m);
    });
    expect(await createIpcModelsClient().diskUsage()).toEqual(dto);
  });

  it("list throws when the sidecar is unavailable", async () => {
    setInvokeOverride(null);
    await expect(createIpcModelsClient().list()).rejects.toThrow(/ipc-unavailable/);
  });

  it("install streams progress then resolves on the terminal complete", async () => {
    stub((method) => {
      if (method === "models.install") return { jobId: "job-1" };
      if (method === "models.install.drainEvents") {
        return {
          events: [
            { kind: "progress", id: "m", bytes: 50, total: 100 },
            { kind: "complete", id: "m" },
          ],
          done: true,
        };
      }
      throw new Error(method);
    });
    const progress: InstallProgressDto[] = [];
    const handle = createIpcModelsClient().install("m", (p) => progress.push(p));
    await handle.done;
    expect(progress).toEqual([{ id: "m", bytes: 50, total: 100 }]);
  });

  it("install rejects when a drain event is an error", async () => {
    stub((method) => {
      if (method === "models.install") return { jobId: "job-err" };
      if (method === "models.install.drainEvents") {
        return { events: [{ kind: "error", id: "m", message: "disk full" }], done: false };
      }
      throw new Error(method);
    });
    const handle = createIpcModelsClient().install("m", () => {});
    await expect(handle.done).rejects.toThrow(/disk full/);
  });

  it("install cancel aborts a running job", async () => {
    const calls: string[] = [];
    stub((method) => {
      calls.push(method);
      if (method === "models.install") return { jobId: "job-c" };
      if (method === "models.install.drainEvents") {
        return { events: [{ kind: "progress", id: "m", bytes: 1, total: 10 }], done: false };
      }
      if (method === "models.install.cancel") return { ok: true };
      throw new Error(method);
    });
    const handle = createIpcModelsClient().install("m", () => {});
    await new Promise((r) => setTimeout(r, 500));
    handle.cancel();
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toContain("models.install.cancel");
  });
});
