import { closeSync, openSync, readSync, statSync } from "node:fs";

/** Validate the F16/F32 GGUF v3 format emitted by the tuning worker.
 * Quantized imports require a separately qualified export path. */
export function assertTuningGguf(file: string): void {
  const fd = openSync(file, "r");
  const size = statSync(file).size;
  let position = 0;
  const invalid = () => new Error("tuning-export-invalid-gguf");
  const take = (length: number): Buffer => {
    if (!Number.isSafeInteger(length) || length < 0 || length > 1024 * 1024 || position + length > size) throw invalid();
    const bytes = Buffer.alloc(length);
    if (readSync(fd, bytes, 0, length, position) !== length) throw invalid();
    position += length;
    return bytes;
  };
  const u32 = () => take(4).readUInt32LE();
  const u64 = () => {
    const value = take(8).readBigUInt64LE();
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw invalid();
    return Number(value);
  };
  const string = () => take(u64()).toString("utf8");
  const scalarBytes = [1, 1, 2, 2, 4, 4, 4, 1, 0, 0, 8, 8, 8];
  const skip = (type: number) => {
    if (type === 8) { string(); return; }
    const bytes = scalarBytes[type];
    if (!bytes) throw invalid();
    take(bytes);
  };
  try {
    if (take(4).toString("ascii") !== "GGUF" || u32() !== 3) throw invalid();
    const tensors = u64();
    const fields = u64();
    if (!tensors || tensors > 100000 || !fields || fields > 100000) throw invalid();
    let alignment = 32;
    let architecture = false;
    const keys = new Set<string>();
    for (let i = 0; i < fields; i++) {
      const key = string();
      if (keys.has(key)) throw invalid();
      keys.add(key);
      const type = u32();
      if (key === "general.alignment") {
        if (type !== 4) throw invalid();
        alignment = u32();
        if (!alignment || alignment > 4096 || (alignment & (alignment - 1)) !== 0) throw invalid();
      } else if (key === "general.architecture") {
        if (type !== 8 || !string()) throw invalid();
        architecture = true;
      } else if (type === 9) {
        const element = u32();
        const length = u64();
        if (length > 1000000 || element === 9) throw invalid();
        for (let j = 0; j < length; j++) skip(element);
      } else skip(type);
    }
    if (!architecture) throw invalid();
    const ranges: Array<{ offset: number; length: number }> = [];
    const names = new Set<string>();
    for (let i = 0; i < tensors; i++) {
      const name = string();
      if (!name || names.has(name)) throw invalid();
      names.add(name);
      const dimensions = u32();
      if (!dimensions || dimensions > 4) throw invalid();
      let elements = 1;
      for (let d = 0; d < dimensions; d++) {
        const extent = u64();
        if (!extent) throw invalid();
        elements *= extent;
      }
      const type = u32();
      if (type !== 0 && type !== 1) throw new Error("tuning-export-type-unsupported");
      const offset = u64();
      const length = elements * (type === 0 ? 4 : 2);
      if (!Number.isSafeInteger(length) || offset % alignment) throw invalid();
      ranges.push({ offset, length });
    }
    const dataStart = Math.ceil(position / alignment) * alignment;
    let end = 0;
    for (const range of ranges.sort((a, b) => a.offset - b.offset)) {
      if (range.offset < end || dataStart + range.offset + range.length > size) throw invalid();
      end = range.offset + range.length;
    }
  } finally { closeSync(fd); }
}
