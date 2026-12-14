import { describe, expect, test } from "vitest";

import { INITIAL_HEALTH, needsDevServer, nextHealthState, type HealthState } from "./health.js";
import type { Preview } from "../types.js";

const up: HealthState = { reachable: true, wasDown: false };

const down: HealthState = { reachable: false, wasDown: true };

describe("nextHealthState", () => {
  test("goes down the moment it stops answering, and remembers it after it comes back", () => {
    expect(nextHealthState(up, false)).toEqual({ reachable: false, wasDown: true });
    expect(nextHealthState(down, true)).toEqual({ reachable: true, wasDown: true });
  });

  test("hands back the same state when nothing changed, so a poll is not a render", () => {
    expect(nextHealthState(up, true)).toBe(up);
    expect(nextHealthState(down, false)).toBe(down);
  });

  test("treats the first successful check as ordinary, not a recovery", () => {
    expect(nextHealthState(INITIAL_HEALTH, true).wasDown).toBe(false);
  });
});

describe("needsDevServer", () => {
  const preview = (extra: Partial<Preview>): Preview => ({
    title: "Direction",
    url: "/",
    tags: [],
    ...extra,
  });

  test("only a route on the running app depends on it", () => {
    expect(needsDevServer(preview({ url: "/pricing" }))).toBe(true);
    expect(
      needsDevServer(preview({ url: "/leglas/files/warm/index.html", file: "warm/index.html" })),
    ).toBe(false);
    expect(needsDevServer(preview({ url: "/", branch: "warm" }))).toBe(false);
    expect(needsDevServer(preview({ url: "https://example.com/" }))).toBe(false);
  });
});
