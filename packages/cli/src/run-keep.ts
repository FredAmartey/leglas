import { existsSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import {
  DEFAULT_LOG_DIR,
  loadConfig,
  restoreExploration,
  locateDirection,
  noteDirections,
  readLocalPreviews,
  readRenames,
} from "@leglas/server";
import { keepFiles } from "./keep-files.js";
import { planKeep } from "./keep.js";
import { resolveOrExplain } from "./resolve-title.js";

export type KeepDeps = { log(line: string): void; error(line: string): void };

export async function runKeep(
  options: { title: string; to: string; json: boolean; cwd: string },
  deps: KeepDeps,
): Promise<{ exitCode: number }> {
  const loaded = await loadConfig(options.cwd);
  const local = await readLocalPreviews(options.cwd);
  const previews = [...(loaded.config?.previews ?? []), ...local.previews];

  const fail = (error: string) => {
    if (options.json) deps.log(JSON.stringify({ ok: false, error }));
    else deps.error(error);

    return { exitCode: 1 };
  };

  if (loaded.errors.length || local.errors.length)
    return fail([...loaded.errors, ...local.errors].join(" "));

  // Keeping moves a file and archives the rest, so the name must resolve to
  // exactly one direction; a local rename matching two is refused.
  const resolved = resolveOrExplain(
    options.title,
    previews.map((preview) => preview.title),
    await readRenames(options.cwd),
  );

  if (!resolved.ok) return fail(resolved.error);

  // Agents tend to pass absolute paths. One outside the project comes out as
  // `..` or still absolute, and planKeep refuses both.
  const destination = isAbsolute(options.to) ? relative(options.cwd, options.to) : options.to;
  const plan = planKeep({ title: resolved.title, previews, to: destination });

  if (!plan.ok) return fail(plan.error);

  const selected = local.previews.find((item) => item.title === resolved.title);

  const actual = selected
    ? await locateDirection(options.cwd, selected.url).catch(() => null)
    : null;

  if (actual?.placeholder)
    return fail(actual.file + " is not finished. Retry the build before keeping it.");

  if (actual && actual.file !== plan.move.from) {
    plan.move.from = actual.file;
    plan.copyOnly = true;
    plan.dropTitles = [resolved.title];
    plan.instructions =
      "Use " +
      plan.exportName +
      " from " +
      destination +
      " instead of the switcher. The original " +
      actual.file +
      " and other directions are unchanged.";
  }

  const from = join(options.cwd, plan.move.from);
  const to = join(options.cwd, plan.move.to);

  if (!existsSync(from)) {
    return fail(`${plan.move.from} does not exist. Nothing to keep.`);
  }

  if (existsSync(to)) {
    return fail(`${plan.move.to} already exists. Choose another destination or move it aside.`);
  }

  let receipt;

  try {
    receipt = await keepFiles({
      cwd: options.cwd,
      plan,
      title: resolved.title,
      previews,
      local: local.previews,
      logDir: loaded.config?.logDir ?? DEFAULT_LOG_DIR,
    });
  } catch (error) {
    return fail(
      "Could not keep " +
        plan.move.from +
        ". " +
        (error instanceof Error ? error.message : String(error)),
    );
  }

  const { logged, dropped, recovery } = receipt;
  await noteDirections(options.cwd, [resolved.title], "keep", plan.move.to);

  const stillShared = plan.dropTitles.filter((title) =>
    loaded.config?.previews.some((p) => p.title === title),
  );

  if (options.json) {
    deps.log(
      JSON.stringify({
        ok: true,
        kept: resolved.title,
        to: plan.move.to,
        exportName: plan.exportName,
        removed: plan.copyOnly ? null : plan.removeDir,
        droppedPreviews: dropped,
        logged,
        logError: null,
        recovery,
        stillShared,
        instructions: plan.instructions,
      }),
    );

    return { exitCode: 0 };
  }

  deps.log(`  kept     ${plan.move.to}`);

  if (!plan.copyOnly) deps.log(`  removed  ${plan.removeDir}`);

  deps.log(`  logged   ${logged}`);

  if (recovery) deps.log(`  recover  ${recovery}`);

  if (dropped > 0) {
    deps.log(`  dropped  ${dropped} direction${dropped === 1 ? "" : "s"} from the rail`);
  }

  if (stillShared.length > 0) {
    deps.log("");
    deps.log(`  Remove these from leglas.config.ts by hand: ${stillShared.join(", ")}`);
  }

  deps.log("");
  deps.log(plan.instructions);

  return { exitCode: 0 };
}

export async function runRestore(
  parsed: { cwd: string; folder: string; json: boolean },
  previewDeps: KeepDeps,
) {
  try {
    const loaded = await loadConfig(parsed.cwd);

    if (loaded.errors.length) throw new Error(loaded.errors.join(" "));

    const restored = await restoreExploration(
      parsed.cwd,
      parsed.folder,
      loaded.config?.previews ?? [],
    );

    previewDeps.log(
      parsed.json
        ? JSON.stringify({ ok: true, restored })
        : "Restored " + restored + ". Kept code is unchanged.",
    );

    return { exitCode: 0 };
  } catch (cause) {
    const error =
      "Could not restore drafts. " + (cause instanceof Error ? cause.message : String(cause));

    if (parsed.json) previewDeps.log(JSON.stringify({ ok: false, error }));
    else previewDeps.error(error);

    return { exitCode: 1 };
  }
}
