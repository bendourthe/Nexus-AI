/**
 * v2.17.0 T075 (NI-6): the LoRAs actually installed for Image Studio.
 *
 * Mirrors the media runtime's `_lora_file` lookup in
 * runtimes/diffusion/pipelines/real_execute.py, so every id listed here is one
 * the runtime can load: `<modelsRoot>/loras/<name>.safetensors`, or a
 * `<modelsRoot>/loras/<name>/` folder holding exactly one `.safetensors` file.
 */

import fs from "node:fs";
import path from "node:path";

export interface InstalledLora {
  readonly id: string;
  readonly displayName: string;
  readonly sizeBytes: number;
}

export interface InstalledLoras {
  readonly root: string;
  readonly loras: readonly InstalledLora[];
}

const SAFETENSORS = ".safetensors";

function isSafetensors(name: string): boolean {
  return name.toLowerCase().endsWith(SAFETENSORS);
}

/** A missing folder is an honest empty list; any other read failure throws. */
export function listInstalledLoras(modelsRoot: string): InstalledLoras {
  const root = path.join(modelsRoot, "loras");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { root, loras: [] };
    throw error;
  }
  const loras: InstalledLora[] = [];
  for (const entry of entries) {
    if (entry.isFile() && isSafetensors(entry.name)) {
      const stem = entry.name.slice(0, -SAFETENSORS.length);
      const size = fs.statSync(path.join(root, entry.name)).size;
      loras.push({ id: `lora:${stem}`, displayName: stem, sizeBytes: size });
    } else if (entry.isDirectory()) {
      const files = fs
        .readdirSync(path.join(root, entry.name), { withFileTypes: true })
        .filter((file) => file.isFile() && isSafetensors(file.name));
      const only = files.length === 1 ? files[0] : undefined;
      if (!only) continue;
      const size = fs.statSync(path.join(root, entry.name, only.name)).size;
      loras.push({ id: `lora:${entry.name}`, displayName: entry.name, sizeBytes: size });
    }
  }
  loras.sort((a, b) => a.displayName.localeCompare(b.displayName));
  return { root, loras };
}
