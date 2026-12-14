import { ancestry } from "./lineage/lineage.js";
import type { Prefs } from "./prefs.js";
import type { Preview } from "./types.js";

export type InterfaceLink = { direction: string; compare: string | null };

export function readLink(search: string): InterfaceLink | null {
  const params = new URLSearchParams(search);
  const direction = params.get("direction");

  if (direction === null || direction === "") return null;
  const compare = params.get("compare");

  return {
    direction,
    compare: compare === null || compare === "" || compare === direction ? null : compare,
  };
}

export function withoutLink(href: string): string {
  const url = new URL(href);
  url.searchParams.delete("direction");
  url.searchParams.delete("compare");

  return `${url.pathname}${url.search}${url.hash}`;
}

export type OpenedLink = {
  prefs: Prefs;
  direction: string | null;
  compare: string | null;
  missing: string[];
};

export function openLink(
  link: InterfaceLink,
  prefs: Prefs,
  previews: readonly Preview[],
): OpenedLink {
  const known = (title: string | null): title is string =>
    title !== null &&
    !prefs.deleted.includes(title) &&
    previews.some((preview) => preview.title === title);

  const [direction = null, compare = null] = [link.direction, link.compare].filter(known);
  const shown = new Set([direction, compare].filter((title): title is string => title !== null));

  const basedOn = new Map(
    previews.flatMap((preview) =>
      preview.basedOn === undefined ? [] : [[preview.title, preview.basedOn] as const],
    ),
  );

  const unfold = new Set([...shown].flatMap((title) => ancestry(title, basedOn)));

  return {
    prefs:
      shown.size === 0
        ? prefs
        : {
            ...prefs,
            hidden: prefs.hidden.filter((title) => !shown.has(title)),
            collapsedFamilies: prefs.collapsedFamilies.filter((title) => !unfold.has(title)),
          },
    direction,
    compare,
    missing: [link.direction, link.compare].filter(
      (title): title is string => title !== null && !known(title),
    ),
  };
}
