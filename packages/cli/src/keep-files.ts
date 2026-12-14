import { existsSync } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import {
  composeEntry,
  dropLocalPreviews,
  readAnnotations,
  readRequests,
  type LocalPreview,
  type LogInput,
} from "@leglas/server";

import type { KeepPlan } from "./keep.js";
import { relocate } from "./relocate.js";

type Undo = (() => Promise<void>)[];

type Plan = Extract<KeepPlan, { ok: true }>;

// Publish complete files exclusively. If a later step fails, never unlink an
// output someone edited in the meantime.
async function publish(staged: string, path: string, undo: Undo) {
  const contents = await readFile(staged);
  await link(staged, path);
  undo.push(async () => {
    if ((await readFile(path)).equals(contents)) await unlink(path);
  });
  await unlink(staged);
}

async function prepareDirectory(cwd: string, path: string) {
  let parent = cwd;

  for (const part of relative(cwd, path).split(sep)) {
    parent = join(parent, part);

    if (existsSync(parent) && (await lstat(parent)).isSymbolicLink()) {
      throw new Error("Choose a path without linked directories: " + relative(cwd, parent));
    }
  }

  await mkdir(path, { recursive: true });
}

async function logDecision(cwd: string, logDir: string, input: LogInput, work: string, undo: Undo) {
  const dir = join(cwd, logDir);
  await prepareDirectory(cwd, dir);
  const staged = join(work, "decision.md");
  const first = composeEntry(input);
  const captures = [];

  // A slow capture must not expose a decision before the files are ready.
  for (const picture of first.pictures) {
    const source = join(cwd, picture.from);

    if (!existsSync(source)) continue;
    const image = join(work, picture.to);
    await writeFile(image, await readFile(source), { flag: "wx" });
    captures.push({ image, name: picture.to });
  }

  for (let sequence = 1; ; sequence++) {
    const entry = sequence === 1 ? first : composeEntry(input, sequence);
    const pictures = join(dir, entry.slug);

    if (existsSync(pictures)) continue;
    const file = join(dir, entry.slug + ".md");
    await writeFile(staged, entry.markdown);

    try {
      await publish(staged, file, undo);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST") continue;
      throw error;
    }

    if (captures.length) {
      await mkdir(pictures);
      undo.push(() => rmdir(pictures));

      for (const { image, name } of captures) {
        await publish(image, join(pictures, name), undo);
      }
    }

    return logDir + "/" + entry.slug + ".md";
  }
}

export async function keepFiles(options: {
  cwd: string;
  plan: Plan;
  logDir: string;
  title: string;
  previews: LogInput["previews"];
  local: LocalPreview[];
}) {
  const { cwd, plan, logDir, title, previews, local } = options;
  const from = join(cwd, plan.move.from);
  const to = join(cwd, plan.move.to);
  const dir = join(cwd, plan.removeDir);
  const surface = basename(dir);
  const root = await realpath(cwd);

  if ((await realpath(from)) !== join(root, plan.move.from)) {
    throw new Error("Choose a draft stored directly in the project.");
  }

  const original = await readFile(from, "utf8");
  const moved = await relocate(cwd, plan, original);

  if ((join(cwd, logDir) + sep).startsWith(dir + sep))
    throw new Error("Choose a logDir outside the exploration.");
  await prepareDirectory(cwd, dirname(to));
  const recoveryDir = join(cwd, ".leglas/recovery");
  await prepareDirectory(cwd, recoveryDir);
  const work = await mkdtemp(join(recoveryDir, surface + "-"));
  const recovery = relative(cwd, work).split(sep).join("/");
  const archived = join(work, "variants");
  const undo: Undo = [];

  try {
    const staged = join(work, "winner");
    await writeFile(staged, moved);
    await writeFile(
      join(work, "previews.json"),
      JSON.stringify(
        {
          from: plan.copyOnly ? null : plan.removeDir,
          to: plan.move.to,
          previews: local.filter((p) => plan.dropTitles.includes(p.title)),
        },
        null,
        2,
      ) + "\n",
    );

    const logged = await logDecision(
      cwd,
      logDir,
      {
        surface,
        won: { title, to: plan.move.to },
        previews: previews.filter((p) => plan.dropTitles.includes(p.title)),
        requests: await readRequests(cwd),
        annotations: await readAnnotations(cwd),
        date: new Date().toISOString().slice(0, 10),
      },
      work,
      undo,
    );

    await publish(staged, to, undo);

    if (plan.copyOnly) {
      if ((await readFile(from, "utf8")) !== original)
        throw new Error("The source changed. Try again.");

      await rm(work, { recursive: true, force: true });

      return { logged, dropped: 0, recovery: null };
    }

    await rename(dir, archived);
    undo.push(async () => {
      if (existsSync(dir)) throw new Error("A new exploration occupies " + plan.removeDir);
      await rename(archived, dir);
    });

    if ((await readFile(join(archived, basename(from)), "utf8")) !== original) {
      throw new Error("The draft changed while Keep was running. Review it and try again.");
    }

    const dropped = await dropLocalPreviews(cwd, plan.dropTitles, local);

    return { logged, dropped, recovery };
  } catch (error) {
    const failed = [];

    for (const revert of undo.reverse()) {
      try {
        await revert();
      } catch (cause) {
        failed.push(String(cause));
      }
    }

    if (failed.length) {
      throw new Error(
        String(error) + ". Check " + recovery + " before retrying. " + failed.join(" "),
      );
    }

    await rm(work, { recursive: true, force: true });
    throw error;
  }
}
