import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import type { Trainer } from "../../core/tuning/orchestrator.js";

/** Structural fixture only. This is never evidence of trained model bytes. */
export function controlGguf(): Buffer {
  const u32 = (value: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(value); return b; };
  const u64 = (value: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(value)); return b; };
  const string = (value: string) => Buffer.concat([u64(Buffer.byteLength(value)), Buffer.from(value)]);
  const header = Buffer.concat([Buffer.from("GGUF"), u32(3), u64(1), u64(1), string("general.architecture"), u32(8), string("llama"), string("control.weight"), u32(1), u64(1), u32(0), u64(0)]);
  return Buffer.concat([header, Buffer.alloc((32 - header.length % 32) % 32), Buffer.alloc(4)]);
}

export function controlTrainer(root: string): Trainer {
  return { async run(job) {
    const dir = path.join(root, job.id);
    mkdirSync(dir, { recursive: true });
    const checkpointPath = path.join(dir, "control.json");
    const exportPath = path.join(dir, "control.gguf");
    writeFileSync(checkpointPath, JSON.stringify({ control: true }));
    writeFileSync(exportPath, controlGguf());
    return { checkpointPath, exportPath };
  } };
}
