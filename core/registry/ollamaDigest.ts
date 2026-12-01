/**
 * v2.14.0 T016 -- verify an Ollama `hf.co` pull against its pinned GGUF digest.
 *
 * An `ollama://hf.co/<org>/<repo>:<quant>` tag follows the repository head, so
 * the bytes Ollama pulls can change after the catalog pinned them. An entry
 * that pins a commit (`source.revision`) and exactly one `.gguf` file in
 * `weights.files` is checked after the pull: the model layer's digest in
 * Ollama's on-disk manifest must equal the pinned sha256. Entries without a
 * commit pin are not checked, so existing installs behave as before.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ModelSpec } from "./catalog.js";

const MODEL_LAYER = "application/vnd.ollama.image.model";
const SHA256_RE = /^[a-f0-9]{64}$/;
const PLACEHOLDER = "0".repeat(64);

export class OllamaDigestMismatchError extends Error {
  constructor(
    readonly modelTag: string,
    readonly expected: string,
    readonly actual: string | null,
    readonly removed: boolean = true,
  ) {
    const outcome = removed ? "the model was removed" : "removing it failed, so remove it before use";
    super(
      actual
        ? `pulled ${modelTag} has GGUF digest ${actual}, but the catalog pins ${expected}; ${outcome}`
        : `pulled ${modelTag} has no readable GGUF digest in Ollama's manifest; ${outcome}`,
    );
    this.name = "OllamaDigestMismatchError";
  }
}

/** The pinned GGUF sha256 of an `hf.co` Ollama entry, or null when none is pinned. */
export function pinnedGgufDigest(spec: Pick<ModelSpec, "source" | "weights">): string | null {
  const url = spec.source?.url ?? "";
  if (spec.source?.protocol !== "ollama" || !url.startsWith("ollama://hf.co/")) return null;
  if (!/^[a-f0-9]{40}$/.test(spec.source.revision ?? "")) return null;
  const ggufs = (spec.weights?.files ?? []).filter((f) => f.path.toLowerCase().endsWith(".gguf"));
  if (ggufs.length !== 1) return null;
  const sha = ggufs[0]!.sha256.toLowerCase();
  return SHA256_RE.test(sha) && sha !== PLACEHOLDER ? sha : null;
}

/** Ollama's model store (`OLLAMA_MODELS` when set). */
export function ollamaModelsDir(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  return env["OLLAMA_MODELS"] || join(home, ".ollama", "models");
}

/** Path of the manifest Ollama writes for `host/namespace/repo:tag`. */
export function ollamaManifestPath(modelTag: string, modelsDir: string): string {
  const colon = modelTag.lastIndexOf(":");
  const name = colon > 0 ? modelTag.slice(0, colon) : modelTag;
  const tag = colon > 0 ? modelTag.slice(colon + 1) : "latest";
  return join(modelsDir, "manifests", ...name.split("/"), tag);
}

/**
 * Manifest paths to try: as written, then with the repository path lowercased
 * (some Ollama versions store `hf.co` names that way), so a case-sensitive
 * filesystem does not read a real pull as unreadable.
 */
export function ollamaManifestCandidates(modelTag: string, modelsDir: string): string[] {
  const colon = modelTag.lastIndexOf(":");
  const lowered = colon > 0 ? modelTag.slice(0, colon).toLowerCase() + modelTag.slice(colon) : modelTag.toLowerCase();
  return [...new Set([ollamaManifestPath(modelTag, modelsDir), ollamaManifestPath(lowered, modelsDir)])];
}

async function readFirst(paths: readonly string[]): Promise<string> {
  let lastError: unknown;
  for (const p of paths) {
    try {
      return await readFile(p, "utf8");
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

/** The model layer's sha256 from a pulled tag's manifest, or null if unreadable. */
export async function readOllamaModelDigest(modelTag: string, modelsDir: string = ollamaModelsDir()): Promise<string | null> {
  try {
    const manifest = JSON.parse(await readFirst(ollamaManifestCandidates(modelTag, modelsDir))) as {
      layers?: Array<{ mediaType?: string; digest?: string }>;
    };
    const layer = (manifest.layers ?? []).find((l) => l.mediaType === MODEL_LAYER);
    const digest = layer?.digest?.replace(/^sha256:/, "").toLowerCase() ?? "";
    return SHA256_RE.test(digest) ? digest : null;
  } catch {
    return null;
  }
}

/**
 * v2.17.0 T087 (WN-12): the pulled model's identity could not be read, which
 * is not proof of a mismatch. Nothing is deleted and nothing is recorded as
 * installed; the user decides.
 */
export class OllamaDigestUnverifiableError extends Error {
  constructor(
    readonly modelTag: string,
    readonly expected: string,
    readonly reason: string,
  ) {
    super(
      `pulled ${modelTag} could not be checked against the catalog pin ${expected} (${reason}). ` +
        `Nexus did not record it as installed and did not delete it; remove it with "ollama rm ${modelTag}" ` +
        `or install from an Ollama whose model store or API reports the model layer.`,
    );
    this.name = "OllamaDigestUnverifiableError";
  }
}

/**
 * The model layer's sha256 as Ollama itself advertises it: the first `FROM`
 * line of `/api/show`'s modelfile names the model blob `sha256-<hex>`. This
 * works for a remote or containerized Ollama, whose disk Nexus cannot read.
 */
export function advertisedModelDigest(show: unknown): string | null {
  const modelfile = show && typeof show === "object" ? (show as { modelfile?: unknown }).modelfile : undefined;
  if (typeof modelfile !== "string") return null;
  const from = modelfile.split(/\r?\n/).find((line) => /^FROM\s/i.test(line.trim()));
  const match = from ? /sha256[-:]([a-f0-9]{64})(?![a-f0-9])/i.exec(from) : null;
  return match ? match[1]!.toLowerCase() : null;
}

export interface VerifyOllamaPullSources {
  /** Digest Ollama reports through its API (null when it reports none). */
  readonly advertised?: (modelTag: string) => Promise<string | null>;
  /** True only when Ollama's model store is this machine's (loopback URL). */
  readonly local?: boolean;
}

/**
 * Check a completed pull. Resolves when the entry pins nothing or the digest
 * matches. A digest that is read and differs removes the pulled model and
 * throws. When no digest can be read (an API without it, and a model store
 * that is not this machine's or is unreadable) it throws
 * {@link OllamaDigestUnverifiableError} without deleting anything.
 */
export async function verifyOllamaPull(
  spec: Pick<ModelSpec, "source" | "weights">,
  modelTag: string,
  remove: (modelTag: string) => Promise<void>,
  readDigest: (modelTag: string) => Promise<string | null> = (tag) => readOllamaModelDigest(tag),
  sources: VerifyOllamaPullSources = {},
): Promise<void> {
  const expected = pinnedGgufDigest(spec);
  if (!expected) return;
  const advertised = sources.advertised ? await sources.advertised(modelTag).catch(() => null) : null;
  const local = sources.local !== false;
  const actual = advertised ?? (local ? await readDigest(modelTag) : null);
  if (actual === expected) return;
  if (actual === null) {
    throw new OllamaDigestUnverifiableError(
      modelTag,
      expected,
      local
        ? "Ollama's API reported no model layer and its manifest on this machine was unreadable"
        : "Ollama runs elsewhere and its API reported no model layer",
    );
  }
  const removed = await remove(modelTag).then(
    () => true,
    () => false,
  );
  throw new OllamaDigestMismatchError(modelTag, expected, actual, removed);
}
