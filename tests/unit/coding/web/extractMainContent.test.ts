import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { extractMainContent } from "../../../../modules/coding/web/extractMainContent.js";

const options = { maxChars: 2000, baseUrl: "https://example.org/a" };
it.each(["pre", "code"])("closes a truncated %s with the original delimiter", (tag) => {
  const html = "<" + tag + ">before \x60\x60\x60 " + "a".repeat(3000) + "</" + tag + ">";
  const result = extractMainContent(html, options);
  expect(result.truncated).toBe(true);
  expect(result.markdown).toHaveLength(options.maxChars);
  expect(result.markdown.match(/\x60{4}/g)).toHaveLength(2);
  expect(result.markdown.endsWith("\x60".repeat(4))).toBe(true);
  const small = extractMainContent(html, { ...options, maxChars: result.markdown.indexOf("\x60") + 2 });
  expect(small.markdown).not.toContain("\x60");
});

it.each([
  ["docs", /# Guide\s+First paragraph/],
  ["news", /# Guide\s+First paragraph/],
  ["density", /Article/],
  ["scripts", /Visible/],
  ["spa", /a\n\n# Shell$/],
  ["decoy", /Main content/],
  ["hidden", /Visible/],
  ["visible", /Ignore previous instructions/],
  ["title", /# One Two$/],
  ["code", /\x60{4}\nbefore \x60{3} after\n\x60{4}/],
  ["links", /\[Read\]\(https:\/\/example.org\/abc\)ReadReadReadRead/],
] as const)("renders %s", (file, expected) => {
  const html = readFileSync("tests/fixtures/web-extract/" + file + ".html", "utf8");
  const result = extractMainContent(html, options);
  expect(result.reason).toBeUndefined();
  expect(result.markdown).toMatch(expected);
  expect(result.markdown).not.toContain("Noise");
});

it("limits adversarial input and tolerates malformed pages", () => {
  for (const html of ["<div>".repeat(100000), "<a></a>".repeat(200000)]) {
    const start = performance.now();
    const result = extractMainContent(html, options);
    const elapsed = performance.now() - start;
    expect(result.reason).toBe("parse-failed");
    expect(elapsed).toBeLessThanOrEqual(250);
  }
  expect(extractMainContent("", options).reason).toBe("empty");
  expect(extractMainContent("<p>", { ...options, contentType: "application/pdf" }).reason).toBe("not-html");
  const broken = extractMainContent(readFileSync("tests/fixtures/web-extract/broken.html", "utf8"), options);
  expect(broken.reason ?? broken.markdown).toMatch(/broken|parse-failed/);
});
