import { isBoolean, isJsonRecord, isNumber, isString, parseJson, type JsonValue } from "./json.js";
import type { Preview } from "./types.js";

export const EASE = "ease-[cubic-bezier(0.32,0.72,0,1)]";

export const MIN_W = 274;

export const MAX_W = 395;

export const DEFAULT_W = 368;

export const VIEWPORTS = [
  { label: "Full", width: null },
  { label: "1440", width: 1440 },
  { label: "834", width: 834 },
  { label: "390", width: 390 },
] as const;

export type Prefs = {
  collapsed: boolean;
  collapsedFamilies: string[];
  deleted: string[];
  corner: "bottom-left" | "bottom-right" | "top-left" | "top-right";
  font: string;
  hidden: string[];
  order: string[];
  renames: Record<string, string>;
  showDevOverlays: boolean;
  scaleSplit: boolean;
  buildDirections: boolean;
  showWidget: boolean;
  viewport: number | null;
  width: number;
};

export const DEFAULT_PREFS: Prefs = {
  buildDirections: false,
  collapsed: false,
  collapsedFamilies: [],
  deleted: [],
  corner: "bottom-right",
  font: "satoshi",
  hidden: [],
  order: [],
  renames: {},
  scaleSplit: true,
  showDevOverlays: true,
  showWidget: true,
  viewport: null,
  width: DEFAULT_W,
};

export function storageKey(project: string): string {
  return `leglas:${project}`;
}

export function loadPrefs(raw: string | null, previews: readonly Preview[]): Prefs {
  const titles = previews.map((preview) => preview.title);

  try {
    if (!raw) return { ...DEFAULT_PREFS, order: titles };
    const saved = parseJson(raw);

    if (!isJsonRecord(saved)) return { ...DEFAULT_PREFS, order: titles };

    const titlesIn = (value: JsonValue | undefined, among: readonly string[]): string[] =>
      Array.isArray(value) ? value.filter(isString).filter((title) => among.includes(title)) : [];

    const deleted = titlesIn(saved.deleted, titles);
    const available = titles.filter((title) => !deleted.includes(title));
    const kept = titlesIn(saved.order, available);

    const CORNERS = ["bottom-left", "bottom-right", "top-left", "top-right"] as const;
    const renames: Record<string, string> = {};

    if (isJsonRecord(saved.renames)) {
      for (const [title, name] of Object.entries(saved.renames)) {
        if (available.includes(title) && isString(name)) renames[title] = name;
      }
    }

    return {
      collapsed: Boolean(saved.collapsed),
      collapsedFamilies: titlesIn(saved.collapsedFamilies, available),
      corner: CORNERS.find((corner) => corner === saved.corner) ?? DEFAULT_PREFS.corner,
      deleted,
      font: isString(saved.font) ? saved.font : DEFAULT_PREFS.font,
      hidden: titlesIn(saved.hidden, available),
      order: [...kept, ...available.filter((title) => !kept.includes(title))],
      renames,
      scaleSplit: isBoolean(saved.scaleSplit) ? saved.scaleSplit : DEFAULT_PREFS.scaleSplit,
      showDevOverlays: isBoolean(saved.showDevOverlays)
        ? saved.showDevOverlays
        : DEFAULT_PREFS.showDevOverlays,
      showWidget: isBoolean(saved.showWidget) ? saved.showWidget : DEFAULT_PREFS.showWidget,
      buildDirections: isBoolean(saved.buildDirections)
        ? saved.buildDirections
        : DEFAULT_PREFS.buildDirections,
      viewport:
        VIEWPORTS.map((viewport) => viewport.width).find((width) => width === saved.viewport) ??
        null,
      width:
        isNumber(saved.width) && Number.isFinite(saved.width)
          ? Math.round(Math.min(MAX_W, Math.max(MIN_W, saved.width)))
          : DEFAULT_W,
    };
  } catch {
    return { ...DEFAULT_PREFS, order: titles };
  }
}

export function deleteDirections(
  prefs: Prefs,
  titles: readonly string[],
  tombstones: readonly string[] = titles,
): Prefs {
  const removed = new Set(titles);

  const renames = Object.fromEntries(
    Object.entries(prefs.renames).filter(([title]) => !removed.has(title)),
  );

  return {
    ...prefs,
    collapsedFamilies: prefs.collapsedFamilies.filter((title) => !removed.has(title)),
    deleted: [...new Set([...prefs.deleted.filter((title) => !removed.has(title)), ...tombstones])],
    hidden: prefs.hidden.filter((title) => !removed.has(title)),
    order: prefs.order.filter((title) => !removed.has(title)),
    renames,
  };
}

export function railOrder(order: readonly string[], titles: readonly string[]): string[] {
  if (order.length === 0) return [...titles];
  const known = new Set(titles);
  const kept = order.filter((title) => known.has(title));
  const listed = new Set(kept);

  return [...kept, ...titles.filter((title) => !listed.has(title))];
}
