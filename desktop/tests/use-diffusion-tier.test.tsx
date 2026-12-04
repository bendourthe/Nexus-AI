/**
 * v2.17.0 T069 (DF-231) -- the studios' tier honors the saved override.
 */
import { describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";

import { classifyDiffusionTier } from "../../core/config/DiffusionTier";
import {
  DIFFUSION_TIER_OVERRIDE_KEY,
  useDiffusionTier,
  type SettingsReader,
} from "../src/shared/studio/useDiffusionTier";

const stored = (value: unknown, exists = true) => ({
  ok: true,
  value: { key: DIFFUSION_TIER_OVERRIDE_KEY, exists, value: exists ? value : null, revision: exists ? 1 : 0 },
});

function readerReturning(...replies: Array<{ ok: boolean; value?: unknown } | Error>): SettingsReader & { calls: unknown[] } {
  const calls: unknown[] = [];
  let index = 0;
  return {
    calls,
    call: vi.fn(async (_method, params) => {
      calls.push(params);
      const reply = replies[Math.min(index++, replies.length - 1)]!;
      if (reply instanceof Error) throw reply;
      return reply;
    }),
  };
}

describe("useDiffusionTier", () => {
  const detected = classifyDiffusionTier(8);

  it("uses the detected tier when no settings are reachable", () => {
    const { result } = renderHook(() => useDiffusionTier(8, undefined, "/images"));
    expect(result.current).toBe(detected);
  });

  it("applies a saved override over the detected tier", async () => {
    const reader = readerReturning(stored("diffusion-pro"));
    const { result } = renderHook(() => useDiffusionTier(8, reader, "/images"));
    await waitFor(() => expect(result.current).toBe("diffusion-pro"));
    expect(reader.calls).toEqual([{ key: DIFFUSION_TIER_OVERRIDE_KEY }]);
  });

  it("re-reads the override when the route changes", async () => {
    const reader = readerReturning(stored("diffusion-pro"), stored(null, false));
    const { result, rerender } = renderHook(({ route }) => useDiffusionTier(8, reader, route), {
      initialProps: { route: "/images" },
    });
    await waitFor(() => expect(result.current).toBe("diffusion-pro"));
    rerender({ route: "/settings" });
    await waitFor(() => expect(result.current).toBe(detected));
    expect(reader.calls).toHaveLength(2);
  });

  it("ignores an unknown stored tier and a failed read", async () => {
    const unknown = readerReturning(stored("diffusion-imaginary"));
    const first = renderHook(() => useDiffusionTier(8, unknown, "/images"));
    await waitFor(() => expect(unknown.calls).toHaveLength(1));
    expect(first.result.current).toBe(detected);

    const failing = readerReturning(new Error("ipc down"));
    const second = renderHook(() => useDiffusionTier(8, failing, "/images"));
    await waitFor(() => expect(failing.calls).toHaveLength(1));
    expect(second.result.current).toBe(detected);
  });
});
