import { kvBytesFor, largestWindowThatFits } from "../../../core/registry/kvFootprint.js";
import type { LLMClient, LLMContextWindowInfo } from "./types.js";

export const UNKNOWN_BUDGET = "The context budget could not be checked for this model.";
const steps = [4096, 8192, 16384, 32768, 65536, 131072, 262144];
export interface ContextLimit { tokens: number; notice?: string }

export function contextLimit(
  info: LLMContextWindowInfo | undefined, free: number | null, requested: number,
  minimum: number, keepOriginal: boolean,
): ContextLimit {
  const unknown = { tokens: requested, notice: UNKNOWN_BUDGET };
  if (!free || free <= 0 || !info?.modelInfo || !info.weightBytes) return unknown;
  const available = free + (info.residentBytes ?? 0);
  const best = largestWindowThatFits(available, info.weightBytes, info.modelInfo,
    [...steps.filter(n => n < requested), requested]);
  if (best === null) return unknown;
  if (best === requested) return { tokens: requested };
  if (best < minimum) {
    const tokens = keepOriginal ? requested : Math.min(requested, minimum);
    return { tokens, notice: "The required request may exceed free GPU memory. Keeping " + tokens + " tokens." };
  }
  const estimate = kvBytesFor(info.modelInfo, requested);
  if (estimate.kind !== "known") return unknown;
  const gb = (bytes: number): string => (bytes / 1e9).toFixed(2);
  return {
    tokens: best,
    notice: "Context window lowered from " + requested + " to " + best +
      " tokens: the model plus its KV cache (about " + gb(info.weightBytes + estimate.bytes) +
      " GB) would not fit in free GPU memory (" + gb(available) + " GB).",
  };
}

export async function extensionMemory(client: LLMClient, model: string, signal?: AbortSignal): Promise<{ info: LLMContextWindowInfo | undefined; free: number | null }> {
  try {
    const [info, free] = await Promise.all([client.inspectContextWindow?.(model, signal), client.freeVramBytes?.()]);
    return { info, free: free ?? null };
  } catch {
    return { info: undefined, free: null };
  }
}
