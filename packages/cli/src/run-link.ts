import { loadConfig, readLocalPreviews, readRenames } from "@leglas/server";

import { resolveOrExplain } from "./resolve-title.js";
import { findLeglas, interfaceUrl, railTitles } from "./running.js";

export type LinkDeps = {
  log(line: string): void;
  error(line: string): void;
  fetch?: typeof fetch;
};

/**
 * A link for the person to open: the rail, one direction on the stage, or two
 * side by side. Names resolve the way `share` resolves them, so the name the
 * rail shows works too.
 * @public
 */
export async function runLink(
  options: { titles: string[]; port: number | null; json: boolean; cwd: string },
  deps: LinkDeps,
): Promise<{ exitCode: number }> {
  const fail = (error: string) => {
    if (options.json) deps.log(JSON.stringify({ ok: false, error }));
    else deps.error(error);

    return { exitCode: 1 };
  };

  const loaded = await loadConfig(options.cwd);
  const local = await readLocalPreviews(options.cwd);
  const renames = await readRenames(options.cwd);

  const known = [
    ...new Set(
      [...(loaded.config?.previews ?? []), ...local.previews].map((preview) => preview.title),
    ),
  ];

  const titles: string[] = [];

  for (const asked of options.titles) {
    const resolved = resolveOrExplain(asked, known, renames);

    if (!resolved.ok) return fail(resolved.error);
    titles.push(resolved.title);
  }

  const [first, second] = titles;

  if (first !== undefined && first === second) {
    return fail(`Both names are ${first}. Name two different directions to put side by side.`);
  }

  const request = deps.fetch ?? fetch;
  const found = await findLeglas(options.cwd, options.port, request);

  if (!found.ok) return fail(found.error);
  const rail = await railTitles(found.port, request);

  if (rail === null) return fail("Leglas did not say which directions are on its rail.");
  const absent = titles.find((title) => !rail.has(title));

  if (absent !== undefined) {
    return fail(
      `${absent} isn't on the running rail yet. A branch or file direction joins it when Leglas restarts.`,
    );
  }

  const url = interfaceUrl(found.port, titles);

  if (options.json) deps.log(JSON.stringify({ ok: true, url }));
  else deps.log(url);

  return { exitCode: 0 };
}
