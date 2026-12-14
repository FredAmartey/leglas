import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { restoreExploration, readLocalPreviews } from "@leglas/server";
import { keepFiles } from "./keep-files.js";
import { planKeep } from "./keep.js";
import { runKeep } from "./run-keep.js";
import { addLocal } from "./test-helpers.js";

/** A project holding one direction the way `leglas new` writes it. */
async function project(cwd = mkdtempSync(join(tmpdir(), "leglas-keep-"))): Promise<string> {
  mkdirSync(join(cwd, ".leglas/variants/hero"), { recursive: true });
  writeFileSync(
    join(cwd, ".leglas/variants/hero/aurora.tsx"),
    "export function Aurora() {\n  return <h1>Aurora</h1>;\n}\n",
  );
  await addLocal(cwd, "--title", "Aurora", "--url", "/?v-hero=aurora");

  return cwd;
}

type KeepEnvelope = { to?: string; error?: string; logged?: string; recovery?: string };

const lastEnvelope = (lines: string[]): KeepEnvelope => JSON.parse(lines.at(-1) ?? "{}");

async function keep(cwd: string, to: string) {
  const lines: string[] = [];

  const { exitCode } = await runKeep(
    { title: "Aurora", to, json: true, cwd },
    { log: (line) => lines.push(line), error: (line) => lines.push(line) },
  );

  return { exitCode, envelope: lastEnvelope(lines) };
}

describe("runKeep", () => {
  test("keeps a direction beside an app switch without archiving the source folder", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-app-"));
    const dir = join(cwd, "src/heroes");
    mkdirSync(dir, { recursive: true });
    const component = join(dir, "hero-aurora.tsx");
    writeFileSync(
      join(dir, "switch.tsx"),
      'import { HeroAurora } from "./hero-aurora";\nconst DIRECTIONS = { "hero-aurora": HeroAurora } as const;\nconst param="v-hero";',
    );
    await addLocal(cwd, "--title", "Aurora", "--url", "/?v-hero=hero-aurora");
    writeFileSync(component, "export function HeroAurora() {\n  return null;\n}\n");
    expect((await keep(cwd, "src/Hero.tsx")).envelope.error).toContain("not finished");
    const source = "export function HeroAurora() { return <h1>Daybreak</h1>; }";
    writeFileSync(component, source);
    expect((await keep(cwd, "src/Hero.tsx")).exitCode).toBe(0);
    expect(readFileSync(join(cwd, "src/Hero.tsx"), "utf8")).toContain("Daybreak");
    expect(readFileSync(component, "utf8")).toBe(source);
    expect(existsSync(join(dir, "switch.tsx"))).toBe(true);
    expect((await readLocalPreviews(cwd)).previews[0]?.title).toBe("Aurora");
  });

  test("the moved export still runs with its original imports, content and lazy dependencies", async () => {
    const cwd = await project();
    writeFileSync(join(cwd, "data.mjs"), 'export const label = "Dawn";');
    writeFileSync(
      join(cwd, ".leglas/variants/hero/aurora.tsx"),
      `
      import { label } from "../../../data.mjs";
      export { label } from "../../../data.mjs";
      export async function Aurora() {
        const extra = await import("../../../data.mjs");
        return ["Aurora", label, extra.label];
      }
    `,
    );
    const { exitCode } = await keep(cwd, "src/sky.mjs");
    expect(exitCode).toBe(0);

    const result = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'import { Sky, label } from "./src/sky.mjs"; console.log(JSON.stringify([label, await Sky()]))',
      ],
      { cwd, encoding: "utf8" },
    );

    expect(JSON.parse(result)).toEqual(["Dawn", ["Aurora", "Dawn", "Dawn"]]);
  });

  test.each([
    ["missing module", 'import "./missing";'],
    ["dependency that would disappear", 'import "./theme.css";'],
    ["computed import", "const load = (path: string) => import(path);"],
    ["ambiguous export", "export const Other = () => null;"],
    ["invalid syntax", "const unfinished = ;"],
    ["missing CommonJS import", 'const missing = require("./missing");'],
    ["missing asset", 'const asset = new URL("./missing.jpg", import.meta.url);'],
    ["missing type import", 'type Theme = import("./missing").Theme;'],
  ])("a %s leaves the entire exploration available", async (_why, prefix) => {
    const cwd = await project();
    const registry = join(cwd, ".leglas/previews.json");
    const before = readFileSync(registry);
    const dir = join(cwd, ".leglas/variants/hero");
    const source = prefix + "export function Aurora() { return null; }";
    writeFileSync(join(dir, "aurora.tsx"), source);
    writeFileSync(join(dir, "theme.css"), "h1 { color: blue; }");
    const { exitCode, envelope } = await keep(cwd, "src/hero.tsx");
    expect(exitCode).toBe(1);
    expect(envelope.error).toContain("aurora.tsx");
    expect(readFileSync(registry)).toEqual(before);
    expect(readFileSync(join(dir, "aurora.tsx"), "utf8")).toBe(source);
    expect(existsSync(join(cwd, "src/hero.tsx"))).toBe(false);
    expect(existsSync(join(cwd, "design-log"))).toBe(false);
  });

  test("a new component cannot shadow an imported directory with the same name", async () => {
    const cwd = await project();
    mkdirSync(join(cwd, "src/card"), { recursive: true });
    writeFileSync(join(cwd, "src/card/index.tsx"), "export function Item(){return null;}");
    writeFileSync(
      join(cwd, ".leglas/variants/hero/aurora.tsx"),
      'import { Item } from "../../../src/card"; export function Aurora(){return <Item/>}',
    );
    const { exitCode, envelope } = await keep(cwd, "src/card.tsx");
    expect(exitCode).toBe(1);
    expect(envelope.error).toContain("src/card");
    expect(existsSync(join(cwd, "src/card.tsx"))).toBe(false);
  });

  test("a generated wrapper can use its imported name as the new export", async () => {
    const cwd = await project();
    writeFileSync(join(cwd, "Hero.mjs"), 'export const Hero = () => "Dawn";');
    writeFileSync(
      join(cwd, ".leglas/variants/hero/aurora.tsx"),
      'import { Hero } from "../../../Hero.mjs"; export const Aurora=()=>Hero()',
    );
    const { exitCode } = await keep(cwd, "src/Hero.mjs");
    expect(exitCode).toBe(0);
    expect(
      execFileSync(
        process.execPath,
        ["--input-type=module", "-e", 'import { Hero } from "./src/Hero.mjs"; console.log(Hero())'],
        { cwd, encoding: "utf8" },
      ).trim(),
    ).toBe("Dawn");
  });

  test("human output identifies the recovery folder and the shared entries that still need attention", async () => {
    const cwd = await project();
    writeFileSync(
      join(cwd, "leglas.config.json"),
      JSON.stringify({ previews: [{ title: "Original", url: "/?v-hero=current" }] }),
    );
    const lines: string[] = [];

    const out = await runKeep(
      { cwd, title: "Aurora", to: "src/Aurora.tsx", json: false },
      { log: (line) => lines.push(line), error: (line) => lines.push(line) },
    );

    expect(out.exitCode).toBe(0);
    expect(lines.join("\n")).toContain("Original");

    const recovery = lines
      .find((line) => line.includes(".leglas/recovery/"))
      ?.trim()
      .split(/\s+/)
      .at(-1);

    if (!recovery) throw new Error("No recovery location printed");
    expect(existsSync(join(cwd, recovery, "variants/aurora.tsx"))).toBe(true);
  });

  test("a Keep race commits only the winner that claimed the drafts", async () => {
    const cwd = await project();
    const results = await Promise.all([keep(cwd, "one.tsx"), keep(cwd, "two.tsx")]);
    expect(results.map((r) => r.exitCode).sort()).toEqual([0, 1]);
    const winner = results.find((r) => r.exitCode === 0)?.envelope;
    expect(readdirSync(cwd).filter((f) => f.endsWith(".tsx"))).toEqual([winner?.to]);
    expect(readdirSync(join(cwd, "design-log"))).toHaveLength(1);
    expect(readdirSync(join(cwd, ".leglas/recovery"))).toHaveLength(1);
  });

  test("a log inside the exploration cannot disappear along with it", async () => {
    const cwd = await project();
    writeFileSync(
      join(cwd, "leglas.config.json"),
      JSON.stringify({ logDir: ".leglas/variants/hero/log" }),
    );
    const { exitCode, envelope } = await keep(cwd, "winner.tsx");
    expect(exitCode).toBe(1);
    expect(envelope.error).toContain("logDir");
    expect(existsSync(join(cwd, ".leglas/variants/hero/aurora.tsx"))).toBe(true);
  });

  test("a stale registry rolls back without deleting another writer's entry", async () => {
    const cwd = await project();
    const registry = join(cwd, ".leglas/previews.json");
    const changed = JSON.stringify({ previews: [{ title: "Latest", url: "/recent" }] });
    const { previews } = await readLocalPreviews(cwd);
    const plan = planKeep({ title: "Aurora", to: "winner.tsx", previews });

    if (!plan.ok) throw new Error(plan.error);
    writeFileSync(registry, changed);
    await expect(
      keepFiles({ cwd, plan, title: "Aurora", logDir: "design-log", previews, local: previews }),
    ).rejects.toThrow("directions changed");
    expect(readFileSync(registry, "utf8")).toBe(changed);
    expect(existsSync(join(cwd, ".leglas/variants/hero/aurora.tsx"))).toBe(true);
    expect(existsSync(join(cwd, "winner.tsx"))).toBe(false);
    expect(readdirSync(join(cwd, "design-log"))).toEqual([]);
  });

  test("two keeps of one surface preserve both decisions, captures and original files", async () => {
    const cwd = await project();
    const file = ".leglas/captures/r1/frame.png";
    const other = ".leglas/captures/r2/frame.png";
    mkdirSync(join(cwd, ".leglas/captures/r2"), { recursive: true });
    writeFileSync(join(cwd, other), "different image");
    mkdirSync(join(cwd, ".leglas/captures/r1"), { recursive: true });
    writeFileSync(
      join(cwd, ".leglas/requests.json"),
      JSON.stringify({
        requests: [
          { id: "r2", title: "Aurora!", intent: "", attachments: [{ kind: "frame", file: other }] },
          { id: "r1", title: "Aurora", intent: "", attachments: [{ kind: "frame", file }] },
        ],
      }),
    );
    const records = [];

    for (const name of ["First", "Second"]) {
      if (name === "Second") await project(cwd);
      await addLocal(cwd, "--title", "Aurora!", "--url", "/?v-hero=second");
      writeFileSync(join(cwd, file), name);
      const { exitCode, envelope } = await keep(cwd, "src/" + name + ".tsx");
      expect(exitCode).toBe(0);
      records.push({ name, ...envelope });
    }

    expect(readdirSync(join(cwd, "design-log")).filter((x) => x.endsWith(".md"))).toHaveLength(2);

    for (const { name, logged, recovery } of records) {
      if (!logged || !recovery) throw new Error("Missing keep receipt");
      const markdown = readFileSync(join(cwd, logged), "utf8");
      expect(markdown).toContain("src/" + name + ".tsx");
      const image = markdown.match(/!\[Aurora\]\(([^)]+)\)/)?.[1];

      const secondImage = markdown.match(/!\[Aurora!\]\(([^)]+)\)/)?.[1];

      if (!image || !secondImage) throw new Error("Missing capture");
      expect(readFileSync(join(cwd, "design-log", secondImage), "utf8")).toBe("different image");
      expect(readFileSync(join(cwd, "design-log", image), "utf8")).toBe(name);
      expect(readFileSync(join(cwd, recovery, "variants/aurora.tsx"), "utf8")).toContain(
        "<h1>Aurora</h1>",
      );
      expect(
        JSON.parse(readFileSync(join(cwd, recovery, "previews.json"), "utf8")).previews,
      ).toMatchObject([{ title: "Aurora" }, { title: "Aurora!" }]);
    }
  });

  test("an unwritable decision log leaves the winner and its registration in place", async () => {
    const cwd = await project();
    writeFileSync(join(cwd, "design-log"), "existing file");
    const { exitCode, envelope } = await keep(cwd, "src/hero.tsx");
    expect(exitCode).toBe(1);
    expect(envelope.error).toContain("design-log");
    expect(existsSync(join(cwd, "src/hero.tsx"))).toBe(false);
    expect(existsSync(join(cwd, ".leglas/variants/hero/aurora.tsx"))).toBe(true);
    expect(readFileSync(join(cwd, ".leglas/previews.json"), "utf8")).toContain("Aurora");
  });

  test("a linked destination cannot redirect Keep into the exploration", async () => {
    const cwd = await project();
    symlinkSync(join(cwd, ".leglas/variants/hero"), join(cwd, "src"), "junction");
    expect((await keep(cwd, "src/hero.tsx")).exitCode).toBe(1);
    expect(existsSync(join(cwd, "src/aurora.tsx"))).toBe(true);
  });
  // The documented form, docs/agents.md: keep "Aurora" --to src/components/hero.tsx.
  test("a relative destination lands inside the project", async () => {
    const cwd = await project();

    const { exitCode, envelope } = await keep(cwd, "src/components/hero.tsx");

    expect(exitCode).toBe(0);
    expect(envelope.to).toBe("src/components/hero.tsx");
    expect(existsSync(join(cwd, "src/components/hero.tsx"))).toBe(true);
    expect(existsSync(join(cwd, ".leglas/variants/hero"))).toBe(false);
  });

  test("undo restores the archived drafts alongside later registrations and leaves the edited winner alone", async () => {
    const cwd = await project();
    const { envelope } = await keep(cwd, "src/Hero.tsx");
    const file = join(cwd, "src/Hero.tsx");
    writeFileSync(file, "later work");
    const folder = envelope.recovery!;
    await addLocal(cwd, "--title", "Later", "--url", "/later");
    await expect(
      restoreExploration(cwd, folder, [{ title: "Aurora", url: "/", tags: [], note: undefined }]),
    ).rejects.toThrow(/names/);
    await restoreExploration(cwd, folder, []);
    expect(readFileSync(file, "utf8")).toBe("later work");
    expect(readFileSync(join(cwd, ".leglas/variants/hero/aurora.tsx"), "utf8")).toContain(
      "<h1>Aurora</h1>",
    );
    expect((await readLocalPreviews(cwd)).previews.map((p) => p.title)).toEqual([
      "Later",
      "Aurora",
    ]);
    await expect(restoreExploration(cwd, folder, [])).rejects.toThrow();
  });

  test("notes the keep, and where it went, in the record of the set that built it", async () => {
    const cwd = await project();
    mkdirSync(join(cwd, ".leglas/generations/gen-1"), { recursive: true });
    writeFileSync(
      join(cwd, ".leglas/generations/gen-1/set.json"),
      JSON.stringify({ directions: [{ key: "hero-aurora", attempts: [{ title: "Aurora" }] }] }),
    );

    await keep(cwd, "src/components/hero.tsx");

    expect(
      readFileSync(join(cwd, ".leglas/generations/gen-1/events.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toMatchObject([
      { kind: "keep", direction: "hero-aurora", detail: "src/components/hero.tsx" },
    ]);
  });

  // Agents tend to pass absolute paths.
  test("an absolute destination inside the project lands where the relative one would", async () => {
    const cwd = await project();

    const { exitCode, envelope } = await keep(cwd, join(cwd, "src/components/hero.tsx"));

    expect(exitCode).toBe(0);
    expect(envelope.to).toBe("src/components/hero.tsx");
    expect(existsSync(join(cwd, "src/components/hero.tsx"))).toBe(true);
  });

  test("an absolute destination outside the project is refused and nothing moves", async () => {
    const cwd = await project();
    const outside = join(mkdtempSync(join(tmpdir(), "leglas-elsewhere-")), "hero.tsx");

    const { exitCode, envelope } = await keep(cwd, outside);

    expect(exitCode).toBe(1);
    expect(envelope.error).toBe("The destination has to be inside the project.");
    expect(existsSync(outside)).toBe(false);
    expect(existsSync(join(cwd, ".leglas/variants/hero/aurora.tsx"))).toBe(true);
  });
});
