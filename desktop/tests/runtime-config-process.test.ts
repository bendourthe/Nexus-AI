import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const run = promisify(execFile);

it("applies runtime configuration before real sidecar runtime construction", async () => {
  const root = resolve(__dirname, "../..");
  const script = resolve(root, "scripts/smoke/sidecar-runtime-config.mjs");
  const { stdout } = await run(process.execPath, [script], {
    cwd: root,
    windowsHide: true,
    timeout: 25000,
    maxBuffer: 128000,
  });
  const result = JSON.parse(stdout);
  expect(result.status).toBe("pass");
  expect(result.observations.map((entry: { kind: string }) => entry.kind)).toEqual(["valid", "missing", "malformed"]);
  expect(result.observations[0].observed.modelsRoot).toBe(result.observations[0].expectedModelsRoot);
  expect(result.observations[0].bootLogObserved).toBe(true);
  expect(result.observations.slice(1).map((entry: { observed: { modelsRoot: string | null }; bootLogObserved: boolean }) => [entry.observed.modelsRoot, entry.bootLogObserved])).toEqual([[null, false], [null, false]]);
}, 30000);
