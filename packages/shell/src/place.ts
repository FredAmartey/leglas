import { isJsonRecord, isString, parseJson } from "./json.js";

export type Place = { direction: string; compare: string | null };

function placeKey(project: string): string {
  return `leglas:place:${project}`;
}

export function readPlace(project: string): Place | null {
  if (typeof window === "undefined") return null;

  try {
    const raw = window.sessionStorage.getItem(placeKey(project));

    if (raw === null) return null;
    const saved = parseJson(raw);

    if (!isJsonRecord(saved) || !isString(saved.direction)) return null;

    return {
      direction: saved.direction,
      compare: isString(saved.compare) ? saved.compare : null,
    };
  } catch {
    return null;
  }
}

export function savePlace(project: string, place: Place): void {
  try {
    window.sessionStorage.setItem(placeKey(project), JSON.stringify(place));
  } catch {}
}
