import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { assertTuningGguf } from "../../../../core/tuning/gguf.js";
import { controlGguf } from "../../../fixtures/tuningTrainer.js";

describe("tuning export structure", () => {
  function file(bytes: Buffer): string {
    const result = join(mkdtempSync(join(tmpdir(), "gguf-control-")), "control.gguf");
    writeFileSync(result, bytes);
    return result;
  }
  it("accepts a complete structural F32 control, without claiming trained bytes", () => {
    expect(() => assertTuningGguf(file(controlGguf()))).not.toThrow();
  });
  it.each([Buffer.from("GGUF-STUB\n"), Buffer.from("not a model"), controlGguf().subarray(0, -1)])("refuses fake or truncated exports", (bytes) => {
    expect(() => assertTuningGguf(file(bytes))).toThrow("tuning-export-invalid-gguf");
  });
  it("refuses tensor data declared outside the file", () => {
    const bytes = controlGguf();
    const offset = bytes.indexOf("control.weight") + Buffer.byteLength("control.weight") + 4 + 8 + 4;
    bytes.writeBigUInt64LE(1024n, offset);
    expect(() => assertTuningGguf(file(bytes))).toThrow("tuning-export-invalid-gguf");
  });
});
