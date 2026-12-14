import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("rejects new prose while preserving required comments and literal text", () => {
  const dir = mkdtempSync(join(tmpdir(), "comment-check-"));

  try {
    const file = join(dir, "sample.mjs");

    writeFileSync(
      file,
      [
        "#!/usr/bin/env node",
        "/* SPDX-License-Identifier: MIT */",
        "// SAFETY: the parser checked this field",
        "export const url = 'https://example.org/';",
        "",
        "// External: upstream regression https://example.org/issues/2",
        "// prettier-ignore",
        "export const marker = '/* literal */';",
        "",
        "/** @public Exposed by the SDK. */",
        "export const version = 2;",
        "",
        "// temporary workaround",
        "export const result = 1; /* retain until cleanup */",
        "",
        "/** just an internal explanation */",
        "// SAFETY:",
        "/** @type {number} */",
        "export let total = 0;",
        "",
        "/** @type {number} workaround */",
        "export let other = 1;",
        "// External: retry for now",
      ].join("\n"),
    );

    const run = spawnSync(
      process.execPath,
      ["node_modules/oxlint/bin/oxlint", "-c", ".oxlintrc.json", "-f", "json", file],
      { encoding: "utf8" },
    );

    expect(run.error).toBeUndefined();

    const { diagnostics } = JSON.parse(run.stdout);

    expect(diagnostics.map((item) => item.code)).toEqual(
      Array(6).fill("project(no-prose-comments)"),
    );

    expect(diagnostics.map((item) => item.labels[0].span.line).sort((a, b) => a - b)).toEqual([
      13, 14, 16, 17, 21, 23,
    ]);

    expect(run.status, run.stderr).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
