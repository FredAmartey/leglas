import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, test } from "vitest";

import { SNAPSHOT, publicSurface, resolve, topLevelDeclarations } from "./api-surface.js";

describe("the public API surface", () => {
  test("matches the snapshot", () => {
    const root = join(import.meta.dirname, "..");
    const recorded = readFileSync(join(root, SNAPSHOT), "utf8");

    expect(
      publicSurface(root),
      `${SNAPSHOT} is out of date. Run \`pnpm api:update\`, read the diff, and if it ` +
        "changes what an importer sees, the next release is not a patch.",
    ).toBe(recorded);
  });
});

describe("reading declarations", () => {
  const declarationOf = (source: string, name: string): string =>
    topLevelDeclarations(source).get(name) ?? "";

  test("an unbalanced bracket in a comment does not swallow the declaration", () => {
    for (const prose of ["(see below", "a } here", "an unmatched [", "and a ) too"]) {
      const source = [
        "export declare function f(options: {",
        `    /** Prose with ${prose} in it. */`,
        "    kept: string;",
        "}): void;",
      ].join("\n");

      expect(declarationOf(source, "f"), `broke on ${JSON.stringify(prose)}`).toContain(
        "kept: string;",
      );
    }
  });

  test("a bracket inside a string literal is not counted", () => {
    const source = 'export declare const MARKER = "<!-- leglas:start ({[ -->";';
    expect(declarationOf(source, "MARKER")).toContain("leglas:start");
  });

  test("a line comment that looks like a declaration does not start one", () => {
    const source = [
      "// export type Fake = { never: true };",
      "export type Real = {",
      "    yes: true;",
      "};",
    ].join("\n");

    const found = topLevelDeclarations(source);
    expect([...found.keys()]).toEqual(["Real"]);
  });

  test("consecutive declarations are kept apart", () => {
    const source = [
      "export declare function first(): void;",
      "export type Second = {",
      "    /** Closing brace in prose: } */",
      "    value: string;",
      "};",
      "export declare const third = 3;",
    ].join("\n");

    expect([...topLevelDeclarations(source).keys()]).toEqual(["first", "Second", "third"]);
  });
});

describe("resolving a name through re-exports", () => {
  const dist = (files: Record<string, string>): string => {
    const directory = mkdtempSync(join(tmpdir(), "leglas-surface-"));

    for (const [name, contents] of Object.entries(files)) {
      writeFileSync(join(directory, name), contents);
    }

    return directory;
  };

  test("a same-named declaration in another module cannot stand in", () => {
    const directory = dist({
      "index.d.ts": [
        'export { helper } from "./helpers.js";',
        'export type { Thing } from "./public.js";',
      ].join("\n"),
      "helpers.d.ts": [
        "export type Thing = {",
        "    wrong: true;",
        "};",
        "export declare function helper(): Thing;",
      ].join("\n"),
      "public.d.ts": ["export type Thing = {", "    right: true;", "};"].join("\n"),
    });

    const found = resolve(directory, join(directory, "index.d.ts"), "Thing", new Set());

    expect(found.kind).toBe("found");
    expect(found.kind === "found" ? found.text : "").toContain("right: true;");
  });

  test("a chain that leaves the repository is reported, not guessed at", () => {
    const directory = dist({
      "index.d.ts": 'export { readRequests } from "@somewhere/else";',
    });

    const found = resolve(directory, join(directory, "index.d.ts"), "readRequests", new Set());
    expect(found).toEqual({ kind: "external", from: "@somewhere/else" });
  });

  test("the surface refuses to build around a name nothing declares", () => {
    const root = mkdtempSync(join(tmpdir(), "leglas-surface-root-"));

    for (const [dir, files] of [
      [
        "packages/cli/dist",
        {
          "index.d.ts": 'export { Gone } from "./real.js";',
          "real.d.ts": "export type Present = { yes: true };",
        },
      ],
      [
        "packages/mcp/dist",
        {
          "index.d.ts": 'export { Present } from "./real.js";',
          "real.d.ts": "export type Present = { yes: true };",
        },
      ],
    ] as const) {
      mkdirSync(join(root, dir), { recursive: true });

      for (const [name, contents] of Object.entries(files))
        writeFileSync(join(root, dir, name), contents);
    }

    expect(() => publicSurface(root)).toThrow(
      "leglas exports Gone, but no module on the chain declares it",
    );
  });
});
