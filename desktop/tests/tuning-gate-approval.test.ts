import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { screenHeadlessCall } from "../../modules/coding/runtime/headlessGuards";
import { createWorkspaceFileApproval, insideWorkdir } from "../sidecar/src/tuning/gateApproval";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "gate-approval-"));
  const work = join(root, "work");
  mkdirSync(join(work, "src"), { recursive: true });
  writeFileSync(join(work, "target.txt"), "x");
  writeFileSync(join(root, "outside.txt"), "keep");
  return { root, work };
}

describe("tuning gate approval", () => {
  it("approves file tools only for paths inside the running task's folder", async () => {
    const { root, work } = fixture();
    const approval = createWorkspaceFileApproval();
    const ask = (tool: string, target: unknown) => approval.confirm(tool, "", "", { path: target });
    expect(await ask("delete_file", "target.txt")).toBe(false);
    await approval.during(work, async () => {
      expect(await ask("delete_file", "target.txt")).toBe(true);
      expect(await ask("create_file", "src/new/file.ts")).toBe(true);
      expect(await ask("delete_file", "../outside.txt")).toBe(false);
      expect(await ask("write_file", join(root, "outside.txt"))).toBe(false);
      expect(await ask("delete_file", ".")).toBe(false);
      expect(await ask("run_terminal", "target.txt")).toBe(false);
      expect(await ask("delete_file", 42)).toBe(false);
    });
    expect(await ask("delete_file", "target.txt")).toBe(false);
  });

  it("keeps the next task approved when a timed-out run ends late", async () => {
    const first = fixture();
    const second = fixture();
    const approval = createWorkspaceFileApproval();
    let finishStale!: () => void;
    // The timed-out task's agent is still waiting on its model request.
    const stale = approval.during(first.work, () => new Promise<void>((resolve) => { finishStale = resolve; }));
    await approval.during(second.work, async () => {
      finishStale();
      await stale;
      expect(await approval.confirm("edit_file", "", "", { path: "target.txt" })).toBe(true);
    });
    expect(await approval.confirm("edit_file", "", "", { path: "target.txt" })).toBe(false);
  });

  it("refuses a link that leads out of the task folder", () => {
    const { root, work } = fixture();
    try { symlinkSync(root, join(work, "escape"), "junction"); } catch { return; }
    expect(insideWorkdir(work, "escape/outside.txt")).toBe(false);
  });

  it("keeps terminal and secret paths refused through the real guard", async () => {
    const { work } = fixture();
    const approval = createWorkspaceFileApproval();
    await approval.during(work, async () => {
      expect((await screenHeadlessCall("delete_file", { path: "target.txt" }, { confirm: approval.confirm })).allowed).toBe(true);
      expect((await screenHeadlessCall("run_terminal", { command: "echo hi" }, { confirm: approval.confirm })).allowed).toBe(false);
      expect((await screenHeadlessCall("write_file", { path: ".env", content: "x" }, { confirm: approval.confirm })).allowed).toBe(false);
    });
  });
});
