import { describe, expect, test } from "vitest";

import { railInsets } from "./Gutter.js";
import { lineageRail } from "./lineage.js";

const insetsFor = (titles: string[], pairs: [string, string][]) =>
  railInsets(lineageRail(titles, new Map(pairs), new Set()).meta);

describe("railInsets", () => {
  test("a rail with no families draws nothing, and one puts roots past the trunk", () => {
    expect(insetsFor(["Meridian", "Ledger", "Dusk"], [])).toEqual({ root: 0, variant: 0 });
    const family: [string, string][] = [["Ledger", "Meridian"]];
    expect(insetsFor(["Meridian", "Ledger", "Dusk"], family)).toEqual({ root: 16, variant: 32 });
    expect(
      insetsFor(["Meridian", "Ledger", "Dusk", "Sea"], [...family, ["Dusk", "Meridian"]]),
    ).toEqual({ root: 16, variant: 32 });
  });

  describe("a root with four variants", () => {
    const titles = ["Meridian", "Ledger", "Dusk", "Sea", "Harbour", "Quay"];
    const pairs = new Map(["Ledger", "Dusk", "Sea", "Harbour"].map((kid) => [kid, "Meridian"]));

    test("forks out to lane 3, and both columns move to clear it", () => {
      expect(insetsFor(titles, [...pairs])).toEqual({ root: 36, variant: 42 });
    });

    test("folded, takes its lanes off the rail, and its root still clears its mark", () => {
      const folded = railInsets(lineageRail(titles, pairs, new Set(["Meridian"])).meta);
      expect(folded).toEqual({ root: 16, variant: 0 });
    });
  });
});
