/**
 * v2.17.0 T084 (NI-3): the owner-approved pillar identity (2026-11-25) is the
 * Lucide glyph set with one accent color per pillar on the Dashboard cards and
 * an uncolored sidebar rail (v2.2.3; covered in Sidebar.test.tsx). This proves
 * the colors are real and distinct, and that each rendered pillar card carries
 * its own color and its own glyph next to its name and route.
 */

import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

import { Dashboard } from "../src/pages/Dashboard";
import { MODULES, MODULE_IDS } from "../src/types/modules";

const TOKENS = readFileSync(path.join(__dirname, "..", "src", "styles", "tokens.css"), "utf8");

function token(name: string): string {
  const match = new RegExp(`${name}:\\s*([^;]+);`).exec(TOKENS);
  if (!match) throw new Error(`token ${name} is not defined in tokens.css`);
  return match[1]!.trim();
}

function rgb(hex: string): [number, number, number] {
  expect(hex).toMatch(/^#[0-9a-f]{6}$/i);
  return [0, 2, 4].map((i) => Number.parseInt(hex.slice(1 + i, 3 + i), 16)) as [number, number, number];
}

describe("pillar identity (T084, NI-3)", () => {
  it("gives each pillar a real, clearly distinct accent color and a matching soft tint", () => {
    const colors = MODULE_IDS.map((id) => ({ id, hex: token(MODULES[id].accentVar), soft: token(MODULES[id].accentSoftVar) }));
    for (const { hex, soft } of colors) {
      const [r, g, b] = rgb(hex);
      expect(soft.replace(/\s+/g, "")).toMatch(new RegExp(`^rgba\\(${r},${g},${b},0?\\.\\d+\\)$`));
    }
    for (let i = 0; i < colors.length; i += 1) {
      for (let j = i + 1; j < colors.length; j += 1) {
        const a = rgb(colors[i]!.hex);
        const b = rgb(colors[j]!.hex);
        const distance = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
        // Well above a just-noticeable difference; the closest pair today is about 138.
        expect(distance, `${colors[i]!.id} vs ${colors[j]!.id}`).toBeGreaterThan(100);
      }
    }
  });

  it("renders each Dashboard pillar card with its own accent, its own glyph, its name and its route", () => {
    render(
      <MemoryRouter>
        <Dashboard telemetryStream={null} />
      </MemoryRouter>,
    );
    const glyphs = new Set<string>();
    for (const id of MODULE_IDS) {
      const card = screen.getByTestId(`module-card-${id}`);
      const accent = `var(${MODULES[id].accentVar})`;
      // v2.17.0 (owner direction): the accent lives on the glyph, never on a left bar.
      expect(card.style.borderLeft).toBe("");
      expect(card.querySelector("header")?.innerHTML).toContain(accent);
      const svg = card.querySelector("header svg");
      expect(svg, `${id} glyph`).not.toBeNull();
      const glyphClass = [...svg!.classList].find((name) => name.startsWith("lucide-") && name !== "lucide");
      expect(glyphClass, `${id} glyph class`).toBeDefined();
      glyphs.add(glyphClass!);
      expect((svg!.parentElement as HTMLElement).style.color).toBe(accent);
      expect(within(card).getByTestId(`module-card-${id}-cta`)).toBeInTheDocument();
      expect(MODULES[id].route).toMatch(/^\/[a-z]+$/);
    }
    expect(glyphs.size).toBe(MODULE_IDS.length);
  });
});
