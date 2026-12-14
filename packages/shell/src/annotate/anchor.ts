import { isString } from "../json.js";

export type ElementLike = {
  tagName: string;
  id?: string | null;
  className?: string | SVGAnimatedString | undefined;
  textContent?: string | null;
  parentElement: ElementLike | null;
  children: ArrayLike<ElementLike>;
};

export type Rect = { x: number; y: number; width: number; height: number };

export type Anchor = {
  selector: string;
  text: string;
  tag: string;
  classes: readonly string[];
  rect: Rect;
  spot: { x: number; y: number };
  region?: { x: number; y: number; width: number; height: number };
  covers?: readonly { tag: string; text: string }[];
  viewport: number;
};

const TEXT_CAP = 80;

const CLASS_CAP = 6;

const DEPTH_CAP = 8;

function stableId(value: string | null | undefined): string | null {
  if (value == null) return null;
  const id = value.trim();

  return /^[A-Za-z][\w-]*$/.test(id) ? id : null;
}

function classList(value: ElementLike["className"]): string[] {
  if (!isString(value)) return [];

  return value.trim().split(/\s+/).filter(Boolean).slice(0, CLASS_CAP);
}

export function elementText(value: string | null | undefined): string {
  const text = (value ?? "").replace(/\s+/g, " ").trim();

  return text.length > TEXT_CAP ? `${text.slice(0, TEXT_CAP - 1)}…` : text;
}

export function selectorFor(element: ElementLike): string {
  const parts: string[] = [];
  let current: ElementLike | null = element;

  while (current !== null && parts.length < DEPTH_CAP) {
    const tag = current.tagName.toLowerCase();

    if (tag === "body" || tag === "html") break;

    const id = stableId(current.id);

    if (id !== null) {
      parts.unshift(`#${id}`);

      return parts.join(" > ");
    }

    const parent: ElementLike | null = current.parentElement;

    if (parent === null) {
      parts.unshift(tag);
      break;
    }

    let index = 1;

    for (let at = 0; at < parent.children.length; at += 1) {
      const sibling = parent.children[at];

      if (sibling === current) break;

      if (sibling?.tagName === current.tagName) index += 1;
    }

    parts.unshift(`${tag}:nth-of-type(${index})`);
    current = parent;
  }

  return parts.join(" > ");
}

function fraction(value: number, size: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(size) || size <= 0) return 0.5;

  return Math.round(Math.min(1, Math.max(0, value / size)) * 1000) / 1000;
}

export function anchorFor(
  element: ElementLike,
  rect: Rect,
  viewport: number,
  point?: { x: number; y: number },
): Anchor {
  return {
    classes: classList(element.className),
    rect: {
      height: Math.round(rect.height),
      width: Math.round(rect.width),
      x: Math.round(rect.x),
      y: Math.round(rect.y),
    },
    selector: selectorFor(element),
    spot: {
      x: point === undefined ? 0.5 : fraction(point.x - rect.x, rect.width),
      y: point === undefined ? 0.5 : fraction(point.y - rect.y, rect.height),
    },
    tag: element.tagName.toLowerCase(),
    text: elementText(element.textContent),
    viewport: Math.round(viewport),
  };
}
