export type Box = { x: number; y: number; width: number; height: number };

export type Point = { x: number; y: number };

export type Size = { width: number; height: number };

export const DRAG_THRESHOLD = 6;

export function isDrag(from: Point, to: Point): boolean {
  return Math.abs(to.x - from.x) >= DRAG_THRESHOLD || Math.abs(to.y - from.y) >= DRAG_THRESHOLD;
}

export function boxBetween(from: Point, to: Point): Box {
  return {
    height: Math.abs(to.y - from.y),
    width: Math.abs(to.x - from.x),
    x: Math.min(from.x, to.x),
    y: Math.min(from.y, to.y),
  };
}

export function overlaps(a: Box, b: Box): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

export function contains(outer: Box, inner: Box): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}

export function fractionsIn(outer: Box, inner: Box): Box {
  const width = outer.width > 0 ? outer.width : 1;
  const height = outer.height > 0 ? outer.height : 1;
  const round = (value: number) => Math.round(Math.min(1, Math.max(0, value)) * 1000) / 1000;

  return {
    height: round(inner.height / height),
    width: round(inner.width / width),
    x: round((inner.x - outer.x) / width),
    y: round((inner.y - outer.y) / height),
  };
}

export function boxFromFractions(outer: Box, fractions: Box): Box {
  return {
    height: fractions.height * outer.height,
    width: fractions.width * outer.width,
    x: outer.x + fractions.x * outer.width,
    y: outer.y + fractions.y * outer.height,
  };
}

export type CardPlacement = { left: number; top: number; flipped: boolean };

export function placeCard(options: {
  anchor: Box;
  card: Size;
  bounds: Size;
  gap?: number;
}): CardPlacement {
  const gap = options.gap ?? 8;
  const { anchor, bounds, card } = options;

  const below = anchor.y + anchor.height + gap;
  const above = anchor.y - gap - card.height;
  const flipped = below + card.height > bounds.height && above >= 0;
  const top = flipped ? above : below;

  let left = anchor.x;

  if (left + card.width > bounds.width) left = bounds.width - card.width;

  return {
    flipped,
    left: Math.max(0, left),
    top: Math.max(0, Math.min(top, Math.max(0, bounds.height - card.height))),
  };
}

export function cardWidth(viewport: number): number {
  if (!Number.isFinite(viewport) || viewport <= 0) return 256;

  return Math.round(Math.min(256, Math.max(180, viewport - 48)));
}

export function unionOf(boxes: readonly Box[]): Box | null {
  if (boxes.length === 0) return null;
  const left = Math.min(...boxes.map((box) => box.x));
  const top = Math.min(...boxes.map((box) => box.y));
  const right = Math.max(...boxes.map((box) => box.x + box.width));
  const bottom = Math.max(...boxes.map((box) => box.y + box.height));

  return { height: bottom - top, width: right - left, x: left, y: top };
}

export type Covered = { tag: string; text: string };

const COVERS_CAP = 8;

export function coversFrom(entries: readonly Covered[]): Covered[] {
  const seen = new Set<string>();
  const kept: Covered[] = [];

  for (const entry of entries) {
    const key = `${entry.tag}:${entry.text}`;

    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(entry);

    if (kept.length === COVERS_CAP) break;
  }

  return kept;
}
