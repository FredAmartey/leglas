import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { AGENTS_MARKER_END, AGENTS_MARKER_START, planInit } from "./init.js";

const plan = (over: Partial<Parameters<typeof planInit>[0]> = {}) =>
  planInit({ agents: null, config: null, gitignore: null, ...over });

function write(result: ReturnType<typeof planInit>, path: string) {
  return result.writes.find((entry) => entry.path === path);
}

test("init --force reports a missing end marker before writing any project files", () => {
  const cwd = mkdtempSync(join(tmpdir(), "leglas-init-"));
  const path = join(cwd, "AGENTS.md");
  const notes = "# Project\n<!-- leglas:start -->\nold text\n## Our notes\nKeep this.\n";
  writeFileSync(path, notes);

  const result = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "../dist/bin.js"), "init", "--force", "--json"],
    { cwd, encoding: "utf8" },
  );

  expect(readFileSync(path, "utf8")).toBe(notes);
  expect(readdirSync(cwd)).toEqual(["AGENTS.md"]);
  expect(result.status).toBe(2);
  expect(JSON.parse(result.stdout)).toEqual({
    ok: false,
    error: expect.stringContaining("leglas:end"),
  });
});

describe("planInit", () => {
  test("the section it writes into a new AGENTS.md teaches the loop an agent follows", () => {
    const contents = write(plan(), "AGENTS.md")?.contents ?? "";

    expect(contents).toContain(AGENTS_MARKER_START);
    expect(contents.toLowerCase()).toContain("beside");
    expect(contents.toLowerCase()).toContain("never replace");
    expect(contents).toContain("defaults to what it renders today");
    expect(contents).toContain("Before building, make sure the interface is up");
    expect(contents).toContain("Register each direction as it lands");
    expect(contents.indexOf("make sure the interface is up")).toBeLessThan(
      contents.indexOf("Build one direction at a time"),
    );
    expect(contents).toContain('npx leglas show "<title>" --screenshot');
    expect(contents).toContain("--width 390");
    expect(contents.indexOf("Register each direction as it lands")).toBeLessThan(
      contents.indexOf("Then look at it"),
    );
    expect(contents).toMatch(/already\s+completed exploration, request collection/);
    expect(contents).toMatch(/Do not\s+repeat `explore`, `requests`, `list`/);
    expect(contents).toContain("or server startup");
    expect(contents).toContain("npx leglas watch --run");
    expect(contents).toContain("{prompt}");
    expect(contents).toContain(".leglas/captures/");
    expect(contents).toContain("Look at them before changing anything.");

    for (const command of ["npx leglas new", "npx leglas add", "npx leglas list"]) {
      expect(contents).toContain(command);
    }
  });

  test("appends to an existing AGENTS.md without disturbing it", () => {
    const result = plan({ agents: "# Project\n\nRun the tests before committing.\n" });
    const contents = write(result, "AGENTS.md")?.contents ?? "";

    expect(contents).toContain("Run the tests before committing.");
    expect(contents).toContain(AGENTS_MARKER_START);
    expect(contents.indexOf("Run the tests")).toBeLessThan(contents.indexOf(AGENTS_MARKER_START));
  });

  const onDisk = "# Project\n\n<!-- leglas:start -->\nold text\n<!-- leglas:end -->\n";

  test("does not add a second copy when the section is already there", () => {
    expect(write(plan({ agents: onDisk }), "AGENTS.md")).toBeUndefined();
  });

  test("replaces the section when asked to update it, keeping the project's own text", () => {
    const existing = `${onDisk}\n## Our notes\n\nKeep this.\n`;
    const result = planInit({ agents: existing, config: null, gitignore: null, force: true });
    const contents = write(result, "AGENTS.md")?.contents ?? "";

    expect(contents).toContain("# Project");
    expect(contents).toContain("Keep this.");
    expect(contents).not.toContain("old text");
    expect(contents.split("<!-- leglas:start -->")).toHaveLength(2);
    expect(contents.split("<!-- leglas:end -->")).toHaveLength(2);
  });

  test.each([
    AGENTS_MARKER_START,
    AGENTS_MARKER_END,
    `${AGENTS_MARKER_END}\n${AGENTS_MARKER_START}`,
    `${AGENTS_MARKER_START}\n${onDisk}`,
    `${onDisk}\n${AGENTS_MARKER_END}`,
    `${onDisk}\n${onDisk}`,
  ])("leaves project notes alone when the section is ambiguous (%#)", (markers) => {
    const agents = `# Project\n${markers}\n## Our notes\nKeep this.\n`;

    expect(write(plan({ agents, force: true }), "AGENTS.md")).toBeUndefined();
  });

  test("creates a starter config when the project has none", () => {
    expect(write(plan(), "leglas.config.ts")?.contents).toContain("previews");
  });

  test("never overwrites an existing config, which is the user's to own", () => {
    const result = plan({ config: "export default { previews: [] };\n" });

    expect(write(result, "leglas.config.ts")).toBeUndefined();
  });

  test.each([
    [null, [".leglas/"]],
    ["node_modules\ndist\n", ["node_modules", "dist", ".leglas/"]],
    [".leglas/variants\n", [".leglas/\n"]],
  ])("ignores .leglas/ in a .gitignore of %j, keeping what is there", (gitignore, kept) => {
    const result = plan({ gitignore }).gitignore;

    for (const text of kept) expect(result).toContain(text);
  });

  test("ends the .gitignore in exactly one newline", () => {
    const result = plan({ gitignore: "node_modules" }).gitignore;

    expect(result?.endsWith("\n")).toBe(true);
    expect(result?.endsWith("\n\n")).toBe(false);
  });

  test.each([".leglas/\n", "node_modules\n.leglas/\n", ".leglas\n", "  .leglas/  \n"])(
    "leaves a .gitignore of %j alone, since it already ignores the directory",
    (gitignore) => {
      expect(plan({ gitignore }).gitignore).toBeNull();
    },
  );

  test("reports when there is nothing left to do", () => {
    const existing = `${AGENTS_MARKER_START}\nx\n${AGENTS_MARKER_END}\n`;

    const result = plan({
      agents: existing,
      config: "export default {};",
      gitignore: ".leglas/\n",
    });

    expect(result.writes).toEqual([]);
    expect(result.gitignore).toBeNull();
  });
});
