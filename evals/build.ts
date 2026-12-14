import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const root = join(import.meta.dirname, "..");

const manifest = JSON.parse(readFileSync(join(root, "evals/manifest.json"), "utf8"));

const GUARDED_ROOT = [
  "vitest.config.ts",
  "package.json",
  "pnpm-workspace.yaml",
  "pnpm-lock.yaml",
  "tsconfig.base.json",
  "tsconfig.json",
  ".npmrc",
  ".pnpmfile.cjs",
];

const GUARDED_IN_PACKAGES =
  /^packages\/[^/]+\/(package\.json|tsconfig[^/]*\.json|tsup\.config\.ts|vite[^/]*\.config\.ts|vitest[^/]*\.config\.ts)$/;

const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

for (const task of manifest.tasks) {
  const dir = join(root, "evals/tasks", task.name);
  const parent = git("rev-parse", `${task.fix}^`).trim();
  const changed = git("diff", "--name-only", parent, task.fix).trim().split("\n");
  const tests = changed.filter((f) => f.endsWith(".test.ts"));

  if (tests.length === 0) throw new Error(`${task.name}: the fix touched no test files`);

  for (const f of tests) {
    const target = join(dir, "tests/files", f);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, git("show", `${task.fix}:${f}`));
  }

  writeFileSync(join(dir, "tests/files.txt"), tests.join("\n") + "\n");

  const guarded = [
    ...GUARDED_ROOT.filter((f) => git("ls-tree", "--name-only", parent, "--", f).trim() === f),
    ...git("ls-tree", "-r", "--name-only", parent, "packages")
      .trim()
      .split("\n")
      .filter((f) => GUARDED_IN_PACKAGES.test(f)),
  ];

  for (const f of guarded) {
    const target = join(dir, "tests/baseline", `${f}.snapshot`);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, git("show", `${parent}:${f}`));
  }

  writeFileSync(join(dir, "tests/baseline.txt"), guarded.join("\n") + "\n");
  writeFileSync(
    join(dir, "tests/test.sh"),
    readFileSync(join(root, "evals/templates/test.sh"), "utf8"),
    { mode: 0o755 },
  );
  writeFileSync(
    join(dir, "tests/collected.mjs"),
    readFileSync(join(root, "evals/templates/collected.mjs"), "utf8"),
  );

  const patch = git(
    "diff",
    parent,
    task.fix,
    "--",
    ".",
    ":(exclude)*.test.ts",
    ":(exclude)CHANGELOG.md",
  );

  mkdirSync(join(dir, "solution"), { recursive: true });
  writeFileSync(join(dir, "solution/fix.patch"), patch);
  writeFileSync(
    join(dir, "solution/solve.sh"),
    "#!/usr/bin/env bash\nset -euo pipefail\ncd /app\ngit apply --whitespace=nowarn /solution/fix.patch\n",
    { mode: 0o755 },
  );

  mkdirSync(join(dir, "environment"), { recursive: true });

  const dockerfile = readFileSync(join(root, "evals/templates/Dockerfile"), "utf8")
    .replaceAll("{{REPO}}", manifest.repo)
    .replaceAll("{{SHA}}", parent)
    .replaceAll("{{PNPM}}", manifest.pnpm);

  writeFileSync(join(dir, "environment/Dockerfile"), dockerfile);

  if (!existsSync(join(dir, "task.toml"))) {
    writeFileSync(
      join(dir, "task.toml"),
      readFileSync(join(root, "evals/templates/task.toml"), "utf8")
        .replaceAll("{{FIX}}", task.fix)
        .replaceAll("{{PARENT}}", parent)
        .replaceAll("{{AREA}}", task.area),
    );
  }

  if (!existsSync(join(dir, "instruction.md"))) {
    writeFileSync(join(dir, "instruction.md"), "TODO: write the instruction for this task.\n");
  }

  console.log(
    `${task.name}: parent ${parent.slice(0, 7)}, ${tests.length} hidden test file(s), patch ${patch.split("\n").length} lines`,
  );
}
