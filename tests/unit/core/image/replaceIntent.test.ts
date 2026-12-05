import { describe, expect, it } from "vitest";

import {
  describeRecolor,
  describeStyle,
  inpaintPromptFor,
  nextImageDescription,
  parseReplaceIntent,
  parseStyleIntent,
  usesSegment,
} from "../../../../core/image/replaceIntent.js";

describe("parseReplaceIntent", () => {
  it("parses replace / remove / recolor phrases", () => {
    expect(parseReplaceIntent("replace the car with a truck")).toEqual({
      action: "replace",
      object: "car",
      replacement: "truck",
      ambiguous: false,
      scope: "object",
    });
    expect(parseReplaceIntent("remove the watermark")).toMatchObject({
      action: "remove",
      object: "watermark",
      scope: "object",
    });
    expect(parseReplaceIntent("recolor the sky to orange")?.action).toBe("recolor");
    expect(parseReplaceIntent("replace the sky with sunset")).toMatchObject({
      action: "replace",
      object: "sky",
      replacement: "sunset",
      scope: "object",
    });
  });

  it("parses make-that-color as a whole-image restyle", () => {
    const intent = parseReplaceIntent("Make that puppy black");
    expect(intent).toEqual({
      action: "recolor",
      object: "puppy",
      replacement: "black",
      ambiguous: false,
      scope: "image",
    });
    expect(usesSegment(intent!)).toBe(false);
    expect(usesSegment(parseReplaceIntent("replace the sky with sunset")!)).toBe(true);
  });

  it("flags ambiguous object phrases", () => {
    expect(parseReplaceIntent("replace the cars with trucks")?.ambiguous).toBe(true);
    expect(parseReplaceIntent("just make it brighter")).toBeNull();
  });
});

describe("inpaintPromptFor", () => {
  it("turns a parsed intent into an inpaint prompt", () => {
    const intent = parseReplaceIntent("replace the car with a truck");
    expect(intent).not.toBeNull();
    expect(inpaintPromptFor(intent!)).toBe("Replace the car with truck");
    expect(inpaintPromptFor(parseReplaceIntent("remove the watermark")!)).toMatch(/Remove the watermark/);
    expect(inpaintPromptFor(parseReplaceIntent("recolor the sky to orange")!)).toMatch(/orange/);
  });
});

/**
 * v2.17.0 T114 (DF-317): follow-up edits describe the wanted picture. The
 * instruction prompt ("Change the puppy's fur and color to black. Do not
 * generate a different puppy.") returned the same white puppy on SDXL.
 */
describe("descriptive follow-up prompts (DF-317)", () => {
  const WHITE = "A fluffy white puppy sitting on green grass, photo";

  it("swaps the subject's color word and leaves other colors alone", () => {
    expect(describeRecolor(WHITE, "puppy", "black")).toBe("A fluffy black puppy sitting on green grass, photo");
    expect(describeRecolor("A white fluffy puppy on green grass", "puppy", "black")).toBe(
      "A fluffy black puppy on green grass",
    );
    expect(describeRecolor("A puppy on green grass", "puppy", "black")).toBe("A black puppy on green grass");
  });

  it("falls back sensibly without a description, a matching subject, or a hue", () => {
    expect(describeRecolor(null, "puppy", "black")).toBe("A black puppy");
    expect(describeRecolor("A cabin by a lake", "puppy", "black")).toBe("A cabin by a lake, with a black puppy");
    expect(describeRecolor("A cabin by a lake", "cabin", "snowy")).toBe("A cabin by a lake, snowy");
  });

  it("parses style requests and keeps make-that-color as a color change", () => {
    expect(parseStyleIntent("Restyle it as a watercolor painting")).toEqual({ style: "a watercolor painting" });
    expect(parseStyleIntent("make it look like an oil painting.")).toEqual({ style: "an oil painting" });
    expect(parseStyleIntent("redraw the image in the style of a pencil sketch")).toEqual({ style: "a pencil sketch" });
    expect(parseStyleIntent("Make that puppy black")).toBeNull();
    expect(parseStyleIntent("A watercolor painting of a fox")).toBeNull();
  });

  it("describes a restyle without the words that ask for a photograph", () => {
    expect(describeStyle(WHITE, "a watercolor painting")).toBe(
      "A watercolor painting of a fluffy white puppy sitting on green grass",
    );
    expect(describeStyle(null, "a watercolor painting")).toBe("A watercolor painting");
  });

  it("chains edits into the running description", () => {
    const black = nextImageDescription(WHITE, "Make that puppy black");
    expect(black).toBe("A fluffy black puppy sitting on green grass, photo");
    expect(nextImageDescription(black, "Restyle it as a watercolor painting")).toBe(
      "A watercolor painting of a fluffy black puppy sitting on green grass",
    );
    expect(nextImageDescription(WHITE, "replace the puppy with a kitten")).toBe(
      "A fluffy white kitten sitting on green grass, photo",
    );
    expect(nextImageDescription(WHITE, "add a red hat", { fresh: false })).toBe(WHITE);
    expect(nextImageDescription(WHITE, "A lighthouse in a storm")).toBe("A lighthouse in a storm");
  });
});

/**
 * v2.4.4 Phase 3 (T012) -- restyle identity.
 *
 * Field screenshot 3 showed "Make the puppy black" returning the tan puppy
 * unchanged, across two cycles. The two contributors covered here are the
 * parser refusing a trailing period (which dropped the request to a plain
 * txt2img of the original prompt) and a restyle send that could resolve to
 * anything other than img2img with real source bytes.
 */
describe("restyle identity (v2.4.4 Phase 3)", () => {
  it("parses the restyle even with trailing sentence punctuation", () => {
    for (const text of [
      "Make the puppy black",
      "Make the puppy black.",
      "Make the puppy black!",
      "Make the puppy black. ",
    ]) {
      const intent = parseReplaceIntent(text);
      expect(intent, text).not.toBeNull();
      expect(intent!.scope).toBe("image");
      expect(intent!.object).toBe("puppy");
      expect(intent!.replacement).toBe("black");
      // A whole-image restyle must never reach SAM2.
      expect(usesSegment(intent!)).toBe(false);
    }
  });

  it("describes the same subject in the new color so the model edits rather than reinvents", () => {
    // v2.17.0 DF-317: a description of the same picture replaced the
    // instruction prompt, which SDXL's text encoders do not follow.
    expect(nextImageDescription("A tan puppy on a rug", "Make the puppy black.")).toBe("A black puppy on a rug");
  });
});
