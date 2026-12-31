import { describe, expect, it } from "vitest";

import {
  CODE_CUE,
  TABLE_CUE,
  createReasoningSplitter,
  MAX_SPOKEN_SENTENCE_CHARS,
  createSpeakableProjector,
  speakableProjection,
  speakableSentences,
  splitSentences,
} from "../../../../core/chat/speakable.js";

/** Deterministic PRNG so failures reproduce. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function randomChunks(text: string, seed: number): string[] {
  const next = rng(seed);
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    const n = 1 + Math.floor(next() * 12);
    out.push(text.slice(i, i + n));
    i += n;
  }
  return out;
}

function streamSentences(text: string, chunks: readonly string[]): string[] {
  const projector = createSpeakableProjector();
  const spoken: string[] = [];
  for (const chunk of chunks) spoken.push(...projector.push(chunk));
  spoken.push(...projector.end());
  return spoken;
}

// nexus-check-allow-next-line: no-secret-patterns -- fake fixture for redaction tests
const AWS = "AKIAABCDEFGHIJKLMNOP";
const GITHUB = `ghp_${"a1B2c3D4e5".repeat(4)}`;
// nexus-check-allow-next-line: no-secret-patterns -- fake fixture for redaction tests
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const SECRETS = [AWS, GITHUB, JWT];

const REPLIES = [
  "A TypeScript interface describes the shape of an object. It lists property names. The compiler checks values.",
  `Your key ${AWS}. Rotate it now. The token ${GITHUB} was also pasted. And ${JWT}. Done.`,
  "Here is an example:\n```ts\ninterface User { id: number }\n```\nSee the [TypeScript handbook](https://www.typescriptlang.org/docs/) for more. That's all.",
  "Compare them:\n| a | b |\n|---|---|\n| 1 | 2 |\n\nThe left column wins. Visit https://example.com/x?y=1 later.",
  "Use e.g. a map, i.e. a dictionary. It costs 3.5 ms on average. Dr. Smith agrees! Really? Yes.",
  "Calling a tool <|tool_call>call:read_file{path:<|\"|>a.ts<|\"|>}<tool_call|> now. Then <|tool_call_start|>[read_file(path='b')]<|tool_call_end|> again. Finished.",
  // nexus-check-allow-next-line: no-secret-patterns -- fake fixture for redaction tests
  "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----\nNever paste keys. Ok.",
];

describe("speakable projection", () => {
  it("speaks code and tables as cues and links by label, never by URL", () => {
    const spoken = speakableProjection(REPLIES[2]!);
    expect(spoken).toContain(CODE_CUE);
    expect(spoken).toContain("TypeScript handbook");
    expect(spoken).not.toMatch(/https?:|typescriptlang|interface User/);
    const table = speakableProjection(REPLIES[3]!);
    expect(table).toContain(TABLE_CUE);
    expect(table).not.toMatch(/\|/);
    expect(table).not.toContain("example.com");
  });

  it("redacts secrets, including across a sentence period", () => {
    for (const secret of SECRETS) expect(speakableProjection(REPLIES[1]!)).not.toContain(secret);
    expect(speakableProjection(REPLIES[6]!)).not.toMatch(/MIIEow|PRIVATE KEY/);
  });

  it("removes Gemma 4 and LFM tool-call spans", () => {
    const spoken = speakableProjection(REPLIES[5]!);
    expect(spoken).not.toMatch(/tool_call|read_file|a\.ts/);
    expect(spoken).toMatch(/Finished\./);
  });

  it("does not split on abbreviations, initials or decimals", () => {
    expect(splitSentences("Use e.g. a map. It costs 3.5 ms. Dr. Smith agrees! Ok")).toEqual([
      "Use e.g. a map.",
      "It costs 3.5 ms.",
      "Dr. Smith agrees!",
      "Ok",
    ]);
  });

  it.each(REPLIES.map((reply, i) => [i, reply] as const))(
    "streaming in random chunks speaks exactly the whole-reply projection (reply %i)",
    (_i, reply) => {
      const whole = streamSentences(reply, [reply]);
      for (let seed = 1; seed <= 200; seed++) {
        const spoken = streamSentences(reply, randomChunks(reply, seed));
        expect(spoken).toEqual(whole);
        for (const secret of SECRETS) {
          for (const s of spoken) expect(s).not.toContain(secret.slice(0, 12));
        }
      }
    },
  );

  it("emits a complete sentence before the reply ends", () => {
    const projector = createSpeakableProjector();
    expect(projector.push("First sentence here.")).toEqual([]);
    expect(projector.push(" Second")).toEqual(["First sentence here."]);
    expect(projector.end()).toEqual(["Second"]);
  });

  it("holds an unterminated fence until it closes or the stream ends", () => {
    const projector = createSpeakableProjector();
    expect(projector.push("Look:\n```ts\nconst x = 1;\n")).toEqual([]);
    expect(projector.end().join(" ")).toContain(CODE_CUE);
    expect(projector.emitted.join(" ")).not.toContain("const x");
  });

  it("never speaks a secret that arrives split across chunks", () => {
    const projector = createSpeakableProjector();
    const spoken = [
      ...projector.push("The key is AKIAABCD"),
      ...projector.push("EFGHIJKLMNOP. Next sentence. "),
      ...projector.end(),
    ];
    expect(spoken.join(" ")).not.toContain("AKIA");
    expect(spoken.join(" ")).toContain("<redacted>");
  });
  // v2.14.0 Phase 5 deep pass: adversarial findings 1 to 3.
  it("never speaks a secret wrapped in underscore emphasis", () => {
    for (const reply of [`Key _${AWS}_ here. Done.`, `Token __${GITHUB}__ now. Done.`]) {
      const spoken = speakableProjection(reply);
      expect(spoken).not.toContain(AWS);
      expect(spoken).not.toContain(GITHUB);
      expect(spoken).toContain("<redacted>");
    }
  });

  it("never speaks a secret split by a tool-call span glued inside it", () => {
    const reply = `Here ${GITHUB.slice(0, 20)}<|tool_call>x<tool_call|>${GITHUB.slice(20)} it is. Done.`;
    for (const seed of [1, 2, 3]) {
      const spoken = streamSentences(reply, randomChunks(reply, seed)).join(" ");
      expect(spoken).not.toContain(GITHUB.slice(4, 20));
      expect(spoken).toContain("<redacted>");
    }
  });

  it("splits a sentence too long for one synthesis request at whitespace, identically when streamed", () => {
    const list = Array.from({ length: 400 }, (_, i) => `- item number ${i}`).join(String.fromCharCode(10));
    const whole = speakableSentences(list, true);
    expect(whole.length).toBeGreaterThan(5);
    expect(Math.max(...whole.map((s) => s.length))).toBeLessThanOrEqual(MAX_SPOKEN_SENTENCE_CHARS);
    expect(whole.join(" ")).toBe(speakableProjection(list));
    for (const seed of [4, 5]) expect(streamSentences(list, randomChunks(list, seed))).toEqual(whole);
  });
});

// v2.17.0 T092 (DF-126): the first clause is spoken before the first sentence ends.
describe("spoken lead-in", () => {
  it("emits the first clause as soon as its comma is followed by more text", () => {
    const projector = createSpeakableProjector();
    expect(projector.push("A TypeScript interface, in")).toEqual([]);
    expect(projector.push(" short, describes")).toEqual(["A TypeScript interface,"]);
    expect(projector.push(" an object shape. It is erased.")).toEqual(["in short, describes an object shape."]);
    expect(projector.end()).toEqual(["It is erased."]);
  });

  it("splits only the first sentence, and only a clause of two or more plain words", () => {
    expect(speakableSentences("One more thing. Then, two, three.", true)).toEqual(["One more thing.", "Then, two, three."]);
    expect(speakableSentences("Sure, here it is.", true)).toEqual(["Sure, here it is."]);
    expect(speakableSentences("It took 3,990 ms in total.", true)).toEqual(["It took 3,990 ms in total."]);
    // Decided on the spoken text: a finished link is already its label.
    expect(speakableSentences("See the [docs, page](https://x.y) for more.", true)).toEqual([
      "See the docs,",
      "page for more.",
    ]);
  });

  it("does not start a lead-in inside markup that is still being written", () => {
    const projector = createSpeakableProjector();
    expect(projector.push("See the [handbook, chapter")).toEqual([]);
    expect(projector.push(" two](https://example.com/x) now. Done.")).toEqual([
      "See the handbook,",
      "chapter two now.",
    ]);
    expect(projector.end()).toEqual(["Done."]);
  });

  it("streams a lead-in reply identically for any chunking", () => {
    const text = "Paris is the capital, and the largest city, of France. It sits on the Seine.";
    const final = speakableSentences(text, true);
    expect(final[0]).toBe("Paris is the capital,");
    for (let seed = 1; seed <= 50; seed++) {
      expect(streamSentences(text, randomChunks(text, seed))).toEqual(final);
    }
  });
});

describe("reasoning splitter", () => {
  it("passes text with no markers through unchanged when the prompt opens nothing", () => {
    const split = createReasoningSplitter({ reasoningOpensInPrompt: false });
    expect(split.push("Hello there.").visible).toBe("Hello there.");
    expect(split.end()).toEqual({ visible: "", reasoning: "", reasoningOnly: false });
  });

  it("removes well-formed think blocks, holding a tag split across chunks", () => {
    const split = createReasoningSplitter({ reasoningOpensInPrompt: false });
    const parts = ["Hi <th", "ink>secret plan</thi", "nk> world."];
    const visible = parts.map((p) => split.push(p).visible).join("") + split.end().visible;
    expect(visible).toBe("Hi  world.");
  });

  it("withholds everything until the first closer when the prompt opens reasoning (LFM-style orphan closer)", () => {
    const split = createReasoningSplitter({ reasoningOpensInPrompt: true });
    const a = split.push("let me think about 391");
    const b = split.push(" = 17 x 23</think>No, 391 is not prime.");
    expect(a.visible).toBe("");
    expect(a.reasoning + b.reasoning).toBe("let me think about 391 = 17 x 23");
    expect(b.visible).toBe("No, 391 is not prime.");
  });

  it("yields nothing visible and flags reasoning-only when the closer never arrives", () => {
    const split = createReasoningSplitter({ reasoningOpensInPrompt: true });
    expect(split.push("still thinking").visible).toBe("");
    expect(split.end()).toMatchObject({ visible: "", reasoningOnly: true });
  });

  it("leaves Gemma 4 output unchanged", () => {
    const split = createReasoningSplitter({ reasoningOpensInPrompt: false });
    const text = "<|tool_call>call:read_file{path:<|\"|>a.ts<|\"|>}<tool_call|> The answer is 4.";
    const visible = randomChunks(text, 7).map((c) => split.push(c).visible).join("") + split.end().visible;
    expect(visible).toBe(text);
  });

  it("recognizes think tags in any letter case", () => {
    const split = createReasoningSplitter({ reasoningOpensInPrompt: false });
    const a = split.push("<Think>plan</THINK>Hi");
    const e = split.end();
    expect(a.visible + e.visible).toBe("Hi");
    expect(a.reasoning + e.reasoning).toBe("plan");
  });

  it("splits identically for any chunking", () => {
    const text = "a<think>b</think>c<think>d</think>e";
    for (let seed = 1; seed <= 100; seed++) {
      const split = createReasoningSplitter({ reasoningOpensInPrompt: false });
      let visible = "";
      let reasoning = "";
      for (const c of randomChunks(text, seed)) {
        const d = split.push(c);
        visible += d.visible;
        reasoning += d.reasoning;
      }
      const e = split.end();
      expect(visible + e.visible).toBe("ace");
      expect(reasoning + e.reasoning).toBe("bd");
    }
  });

  // v2.17.0 T092 (WN-14(a)): stray closers are dropped; nesting stays explicit.
  function splitAll(text: string, opensInPrompt: boolean, seed?: number): { visible: string; reasoning: string } {
    const split = createReasoningSplitter({ reasoningOpensInPrompt: opensInPrompt });
    const chunks = seed === undefined ? [text] : randomChunks(text, seed);
    let visible = "";
    let reasoning = "";
    for (const c of chunks) {
      const d = split.push(c);
      visible += d.visible;
      reasoning += d.reasoning;
    }
    const e = split.end();
    return { visible: visible + e.visible, reasoning: reasoning + e.reasoning };
  }

  it("drops a stray closer with no open reasoning block, so it is neither shown nor spoken", () => {
    const text = "The answer is 4.</think> Anything else?";
    const { visible, reasoning } = splitAll(text, false);
    expect(visible).toBe("The answer is 4. Anything else?");
    expect(reasoning).toBe("");
    expect(speakableProjection(visible)).toBe("The answer is 4. Anything else?");
  });

  it("drops a second closer after a prompt-opened block and keeps the reasoning out of speech", () => {
    const { visible, reasoning } = splitAll("plan the reply</think>Hello.</THINK> Bye.", true);
    expect(reasoning).toBe("plan the reply");
    expect(visible).toBe("Hello. Bye.");
    expect(speakableProjection(visible)).not.toMatch(/think|plan/i);
  });

  it("still shows the answer when the prompt opens reasoning and the model emits its own opener", () => {
    const { visible, reasoning } = splitAll("<think>step one</think>Final answer.", true);
    expect(reasoning).toBe("<think>step one");
    expect(visible).toBe("Final answer.");
  });

  it("does not track nesting: the first closer ends reasoning and the outer closer is dropped", () => {
    const { visible, reasoning } = splitAll("<think>a<think>b</think>c</think>d", false);
    expect(reasoning).toBe("a<think>b");
    expect(visible).toBe("cd");
    expect(visible).not.toContain("</think>");
  });

  it("drops stray closers identically for any chunking", () => {
    const text = "x</think>y<think>r</think>z</Think>w";
    for (let seed = 1; seed <= 100; seed++) {
      expect(splitAll(text, false, seed)).toEqual({ visible: "xyzw", reasoning: "r" });
    }
  });

  it("flushes a partial closer as text when the stream ends", () => {
    expect(splitAll("Use the </thi", false).visible).toBe("Use the </thi");
  });
});

describe("extended lead-in splitting (v2.21.7 T018/T019 Option A)", () => {
  it("splits a long comma-free sentence 0 on '; ' and ': ' boundaries while preserving V-7 streaming parity", () => {
    const semi = "The local audio engine is already warm; the first segment still takes nearly two seconds.";
    expect(speakableSentences(semi, true)).toEqual([
      "The local audio engine is already warm;",
      "the first segment still takes nearly two seconds.",
    ]);

    const colon = "Here is the root cause summary: Kokoro synthesis dominates warm first-audio latency.";
    expect(speakableSentences(colon, true)).toEqual([
      "Here is the root cause summary:",
      "Kokoro synthesis dominates warm first-audio latency.",
    ]);

    // Streaming chunking must match final projection identically.
    for (const sample of [semi, colon]) {
      for (let seed = 1; seed <= 20; seed++) {
        const proj = createSpeakableProjector();
        for (const chunk of randomChunks(sample, seed)) proj.push(chunk);
        proj.end();
        expect(proj.emitted).toEqual(speakableSentences(sample, true));
      }
    }
  });

  it("does not split short semicolon/colon clauses, URLs, or sentences 1..N", () => {
    const shortClause = "Short note: keep this whole sentence intact.";
    expect(speakableSentences(shortClause, true)).toEqual([shortClause]);

    const withUrl = "Check https://example.com: it stays unsplit.";
    expect(speakableSentences(withUrl, true)).toHaveLength(1);

    const twoSentences =
      "First sentence ends cleanly. Second sentence has a long clause before semicolon; it must stay one piece.";
    expect(speakableSentences(twoSentences, true)).toEqual([
      "First sentence ends cleanly.",
      "Second sentence has a long clause before semicolon; it must stay one piece.",
    ]);
  });

  it("preserves trailing-fragment secret holdback across extended lead-in splits", () => {
    const proj = createSpeakableProjector();
    const first = proj.push("Here is the rotated credential: ghp_0123456789abcdef");
    expect(first.join(" ")).not.toContain("ghp_");
    proj.push("ghijklmnopqrstuvwxyz0123456789 done.");
    proj.end();
    expect(proj.emitted.join(" ")).not.toContain("ghp_0123456789abcdef");
  });
});
