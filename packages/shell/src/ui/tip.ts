export const TIP_MARGIN = 8;

export const TIP_GAP = 8;

export type Edges = { bottom: number; left: number; right: number; top: number };

export type Placement = "bottom" | "right" | "top";

export function fitShift(rect: Edges, viewportWidth: number, margin = TIP_MARGIN): number {
  if (rect.left < margin) return margin - rect.left;

  if (rect.right > viewportWidth - margin) {
    return Math.max(margin - rect.left, viewportWidth - margin - rect.right);
  }

  return 0;
}

export function shouldFlipBelow(
  rect: Edges,
  anchor: Edges,
  viewportHeight: number,
  margin = TIP_MARGIN,
): boolean {
  if (rect.top >= margin) return false;
  const height = rect.bottom - rect.top;

  return anchor.bottom + margin + height <= viewportHeight - margin;
}

export function placeTip(
  tip: { at: Placement; shift: number; x: number; y: number },
  bubble: { height: number; width: number },
  anchor: Edges,
  viewport: { height: number; width: number },
): { at: Placement; shift: number; y: number } | null {
  const left = tip.at === "right" ? tip.x : tip.x - bubble.width / 2;

  const top =
    tip.at === "top"
      ? tip.y - bubble.height
      : tip.at === "bottom"
        ? tip.y
        : tip.y - bubble.height / 2;

  const rect = { bottom: top + bubble.height, left, right: left + bubble.width, top };

  if (tip.at === "top" && shouldFlipBelow(rect, anchor, viewport.height)) {
    return { at: "bottom", shift: tip.shift, y: anchor.bottom + TIP_GAP };
  }

  const shift = fitShift(rect, viewport.width);

  return shift === tip.shift ? null : { at: tip.at, shift, y: tip.y };
}
