/**
 * v2.17.0 T050 (DF-262) -- the exact pre-filters (size bound and early exit)
 * return exactly what the unfiltered Jaccard pass returns.
 */

import { describe, expect, it } from "vitest";
import { findSimilarPairs, jaccard, jaccardAtLeast, shingles } from "../../../../core/skills/SkillSimilarity.js";

function rng(seed: number): () => number {
  let s = seed;
  return () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
}

function corpus(n: number, seed: number): { id: string; body: string }[] {
  const r = rng(seed);
  const words = Array.from({ length: 60 }, (_, i) => `w${i}`);
  const base = Array.from({ length: 80 }, () => words[Math.floor(r() * words.length)]).join(" ");
  return Array.from({ length: n }, (_, i) => {
    const mutated = base.split(" ").map((w) => (r() < i / n ? words[Math.floor(r() * words.length)] : w));
    const extra = Array.from({ length: Math.floor(r() * 40) }, () => words[Math.floor(r() * words.length)]);
    return { id: `s${i}`, body: [...mutated, ...extra].join(" ") };
  });
}

describe("similarity pre-filters", () => {
  it.each([0.3, 0.5, 0.7, 0.85, 0.95])("findSimilarPairs at %s equals the exhaustive pass", (threshold) => {
    const generated = corpus(40, 7);
    // Exact and near-exact copies give the high thresholds real matches.
    const skills = [...generated, { id: "dup-a", body: generated[3]!.body }, { id: "dup-b", body: `${generated[3]!.body} w1` }];
    const sets = skills.map((s) => shingles(s.body.toLowerCase()));
    const expected: string[] = [];
    for (let i = 0; i < skills.length; i += 1) {
      for (let j = i + 1; j < skills.length; j += 1) {
        const sc = jaccard(sets[i]!, sets[j]!);
        if (sc >= threshold) expected.push(`${skills[i]!.id}|${skills[j]!.id}|${sc.toFixed(9)}`);
      }
    }
    const got = findSimilarPairs(skills as never, threshold).map((p) => `${p.a}|${p.b}|${p.score.toFixed(9)}`);
    expect(got.sort()).toEqual(expected.sort());
    expect(expected.length).toBeGreaterThan(0);
  });

  it("jaccardAtLeast returns the exact score at or above the threshold, else null", () => {
    const a = new Set(["a", "b", "c", "d"]);
    const b = new Set(["a", "b", "c", "e"]);
    expect(jaccardAtLeast(a, b, 0.6)).toBeCloseTo(jaccard(a, b));
    expect(jaccardAtLeast(a, b, 0.61)).toBeNull();
    expect(jaccardAtLeast(new Set(), b, 0.5)).toBeNull();
  });
});
