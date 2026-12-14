import { expect, test, vi } from "vitest";

import { tagTone } from "./tags.js";

test("a tag keeps its colour from one session to the next", async () => {
  vi.resetModules();
  const first = (await import("./tags.js")).tagTone("Hero backdrops");

  vi.resetModules();
  const next = await import("./tags.js");

  for (const tag of ["Pricing", "Nav", "Footer"]) next.tagTone(tag);
  expect(next.tagTone("Hero backdrops")).toEqual(first);
});

test("the pill is the tone at full strength on a wash of itself", () => {
  const { backgroundColor, color } = tagTone("Pricing");
  expect(color).toMatch(/^#[0-9A-F]{6}$/);
  expect(backgroundColor).toBe(`${color}22`);
});

test("amber is never a tag's colour, because amber means duplicate", () => {
  const tones = new Set(
    ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l"].map((tag) => tagTone(tag).color),
  );

  expect(tones.size).toBeGreaterThan(1);

  for (const tone of tones) expect(["#FBBF24", "#F59E0B"]).not.toContain(tone);
});
