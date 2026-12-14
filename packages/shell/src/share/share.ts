import { loadPrefs, railOrder, type Prefs } from "../prefs.js";
import type { Preview, ShareLayout, ShareReach, ShareScope } from "../types.js";

export type ShareRequest = {
  scope: ShareScope;
  titles: string[];
  layout: ShareLayout;
  reach: ShareReach;
  routes: string[];
};

function unshareableReason(preview: Preview | undefined): string | null {
  if (preview === undefined) return "is not on the rail";

  if (preview.branch !== undefined) return "runs on its own port and can't be shared yet";

  return null;
}

function restrictedLayout(
  prefs: Prefs,
  titles: readonly string[],
  compare: string | null,
): ShareLayout {
  const included = new Set(titles);

  return {
    order: [...titles],
    renames: Object.fromEntries(
      Object.entries(prefs.renames).filter(([title]) => included.has(title)),
    ),
    collapsedFamilies: prefs.collapsedFamilies.filter((title) => included.has(title)),
    compare,
    viewport: prefs.viewport,
  };
}

export type RailShare = { request: ShareRequest; leftOut: string[] };

export function railShare(
  prefs: Prefs,
  previews: readonly Preview[],
  reach: ShareReach = "open",
  routes: readonly string[] = [],
): RailShare {
  const byTitle = new Map(previews.map((preview) => [preview.title, preview]));
  const gone = new Set([...prefs.deleted, ...prefs.hidden]);

  const titles = railOrder(
    prefs.order,
    previews.map((preview) => preview.title),
  ).filter((title) => !gone.has(title));

  const leftOut: string[] = [];
  const shared: string[] = [];

  for (const title of titles) {
    (unshareableReason(byTitle.get(title)) === null ? shared : leftOut).push(title);
  }

  return {
    request: {
      scope: "rail",
      titles: shared,
      layout: restrictedLayout(prefs, shared, null),
      reach,
      routes: [...routes],
    },
    leftOut,
  };
}

export type StageShare = { request: ShareRequest | null; reason: string | null };

export function stageShare(
  prefs: Prefs,
  previews: readonly Preview[],
  active: string,
  compare: string | null,
  reach: ShareReach = "open",
  routes: readonly string[] = [],
): StageShare {
  const byTitle = new Map(previews.map((preview) => [preview.title, preview]));
  const pair = compare === null || compare === active ? null : compare;
  const titles = pair === null ? [active] : [active, pair];

  if (active === "") return { request: null, reason: "Nothing is on stage yet" };

  for (const title of titles) {
    const reason = unshareableReason(byTitle.get(title));

    if (reason !== null) {
      return { request: null, reason: `${prefs.renames[title] ?? title} ${reason}` };
    }
  }

  const scope: ShareScope = pair === null ? "direction" : "compare";

  return {
    request: {
      scope,
      titles,
      layout: restrictedLayout(prefs, titles, pair),
      reach,
      routes: [...routes],
    },
    reason: null,
  };
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((entry, index) => entry === b[index]);
}

export function sameShare(a: ShareRequest, b: ShareRequest): boolean {
  if (a.scope !== b.scope || !sameList(a.titles, b.titles)) return false;

  if (a.reach !== b.reach) return false;
  const x = a.layout;
  const y = b.layout;
  const renamesX = Object.entries(x.renames).toSorted();
  const renamesY = Object.entries(y.renames).toSorted();

  return (
    sameList(x.order, y.order) &&
    sameList([...x.collapsedFamilies].toSorted(), [...y.collapsedFamilies].toSorted()) &&
    x.compare === y.compare &&
    x.viewport === y.viewport &&
    renamesX.length === renamesY.length &&
    renamesX.every(
      ([key, value], index) => key === renamesY[index]?.[0] && value === renamesY[index]?.[1],
    )
  );
}

export function viewerPrefsRaw(layout: ShareLayout): string {
  return JSON.stringify({
    collapsedFamilies: layout.collapsedFamilies,
    order: layout.order,
    renames: layout.renames,
    viewport: layout.viewport,
  });
}

export function adoptLayout(
  current: Prefs,
  layout: ShareLayout,
  previews: readonly Preview[],
): Prefs {
  const seeded = loadPrefs(viewerPrefsRaw(layout), previews);

  return {
    ...current,
    collapsedFamilies: seeded.collapsedFamilies,
    order: seeded.order,
    renames: seeded.renames,
    viewport: seeded.viewport,
  };
}

export function scopeLine(
  scope: ShareScope,
  titles: readonly string[],
  displayName: (title: string) => string,
): string {
  if (scope === "rail") {
    return `The whole rail · ${titles.length} direction${titles.length === 1 ? "" : "s"}`;
  }

  return titles.map(displayName).join(" + ");
}

export function viewersLine(viewers: number): string {
  if (viewers === 0) return "nobody on it yet";

  if (viewers === 1) return "1 watching";

  return `${viewers} watching`;
}

export type RouteFrame = {
  dataset: { preview?: string | undefined };
  contentWindow: {
    performance: { getEntriesByType(type: string): readonly { name: string }[] };
  } | null;
};

export function observedRoutes(
  frames: Iterable<RouteFrame>,
  titles: readonly string[],
  origin: string,
): string[] {
  const wanted = new Set(titles);
  const routes = new Set<string>();

  for (const frame of frames) {
    const title = frame.dataset["preview"];

    if (title === undefined || !wanted.has(title)) continue;
    let entries: readonly { name: string }[] = [];

    try {
      entries = frame.contentWindow?.performance.getEntriesByType("resource") ?? [];
    } catch {
      continue;
    }

    for (const entry of entries) {
      try {
        const { origin: entryOrigin, pathname } = new URL(entry.name);

        if (entryOrigin !== origin) continue;
        routes.add(pathname);
      } catch {}
    }
  }

  return [...routes].toSorted();
}

export function directoryOf(path: string): string | null {
  const cut = path.lastIndexOf("/");

  if (cut <= 0) return null;

  return path.slice(0, cut + 1);
}

export function totalViewers(grants: readonly { viewers: number }[]): number {
  return grants.reduce((count, grant) => count + grant.viewers, 0);
}

export function expiryLine(expiresAt: number, now: number): string {
  const left = expiresAt - now;

  if (left <= 0) return "expired";
  const minutes = Math.round(left / 60_000);

  if (minutes < 60) return `${Math.max(1, minutes)}m left`;
  const hours = Math.round(left / 3_600_000);

  return `${hours}h left`;
}

export function grantLabel(name: string, index: number): string {
  return name.trim() === "" ? `Link ${index + 1}` : name;
}
