/** KV tensors only. Assume f16 even if the server uses a smaller cache type. */
export type ModelInfo = Readonly<Record<string, unknown>>;
type Estimate = { kind: "known"; bytes: number } | { kind: "unknown"; reason: string };
const unknown = (reason: string): Estimate => ({ kind: "unknown", reason });
const positive = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;

export function kvBytesFor(info: ModelInfo, tokens: number): Estimate {
  if (!positive(tokens)) return unknown("tokens");
  const arch = info["general.architecture"];
  if (typeof arch !== "string" || !arch) return unknown("general.architecture");
  const blocks = info[arch + ".block_count"];
  if (!positive(blocks) || blocks > 65536) return unknown(arch + ".block_count");
  const prefix = arch + ".attention.";
  const get = (key: string) => info[prefix + key];
  for (const key of Object.keys(info)) {
    if (key.startsWith(prefix) && ![
      "head_count", "head_count_kv", "key_length", "value_length", "key_length_swa", "value_length_swa",
      "sliding_window", "sliding_window_pattern", "shared_kv_layers", "layer_norm_epsilon", "layer_norm_rms_epsilon",
    ].includes(key.slice(prefix.length))) return unknown(key);
  }
  const shared = get("shared_kv_layers") === undefined ? 0 : get("shared_kv_layers");
  if (shared !== 0 && (!positive(shared) || shared >= blocks)) return unknown(prefix + "shared_kv_layers");
  const heads = get("head_count_kv");
  if (Array.isArray(heads) ? heads.length !== blocks : !positive(heads)) return unknown(prefix + "head_count_kv");
  let key = get("key_length");
  let value = get("value_length");
  if (key === undefined && value === undefined) {
    const embedding = info[arch + ".embedding_length"];
    const count = get("head_count");
    if (!positive(embedding)) return unknown(arch + ".embedding_length");
    if (!positive(count) || embedding % count !== 0) return unknown(prefix + "head_count");
    key = value = embedding / count;
  }
  if (!positive(key)) return unknown(prefix + "key_length");
  if (!positive(value)) return unknown(prefix + "value_length");
  const window = get("sliding_window");
  const pattern = get("sliding_window_pattern");
  const localKey = get("key_length_swa");
  const localValue = get("value_length_swa");
  const sliding = [window, pattern, localKey, localValue].some(v => v !== undefined);
  if (sliding && !positive(window)) return unknown(prefix + "sliding_window");
  // GPT-OSS alternates local and global layers, starting with local, with equal head dimensions.
  const alternating = arch === "gptoss" && sliding && pattern === undefined;
  if (sliding && !alternating && (!Array.isArray(pattern) || pattern.length !== blocks)) {
    return unknown(prefix + "sliding_window_pattern");
  }
  if (sliding && !positive(localKey) && !(alternating && localKey === undefined)) return unknown(prefix + "key_length_swa");
  if (sliding && !positive(localValue) && !(alternating && localValue === undefined)) return unknown(prefix + "value_length_swa");
  let bytes = 0;
  for (let layer = 0; layer < blocks; layer++) {
    const count: unknown = Array.isArray(heads) ? heads[layer] : heads;
    if (count !== 0 && !positive(count)) return unknown(prefix + "head_count_kv");
    const local: unknown = Array.isArray(pattern) ? pattern[layer] : alternating && layer % 2 === 0;
    if (typeof local !== "boolean") return unknown(prefix + "sliding_window_pattern");
    if (count === 0 || layer >= blocks - shared) continue;
    const width = local && positive(localKey) && positive(localValue) ? localKey + localValue : key + value;
    bytes += count * width * 2 * (local && positive(window) ? Math.min(tokens, window) : tokens);
  }
  return positive(bytes) ? { kind: "known", bytes } : unknown(prefix + "head_count_kv");
}

/** Zero means no rung fits. Null means no estimate was possible. */
export function largestWindowThatFits(
  budgetBytes: number, weightBytes: number, info: ModelInfo, ladder: readonly number[],
): number | null {
  if (!positive(budgetBytes) || !positive(weightBytes)) return null;
  let best = 0;
  for (const tokens of ladder) {
    const estimate = kvBytesFor(info, tokens);
    if (estimate.kind === "unknown") return null;
    if (estimate.bytes <= budgetBytes - weightBytes) best = Math.max(best, tokens);
  }
  return best;
}
