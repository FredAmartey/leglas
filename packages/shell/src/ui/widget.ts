export const WIDGET_MARGIN = 24;

export const DRAG_THRESHOLD = 10;

export const WIDGET_SIZE = 44;

export type Point = { x: number; y: number };

export type Stage = { width: number; height: number };

export type Corner = "bottom-left" | "bottom-right" | "top-left" | "top-right";

export function clampWidget(point: Point, stage: Stage): Point {
  const clamp = (value: number, extent: number) => {
    const low = Math.min(WIDGET_MARGIN, extent / 2);
    const high = Math.max(low, extent - WIDGET_MARGIN);

    return Math.max(low, Math.min(high, value));
  };

  return { x: clamp(point.x, stage.width), y: clamp(point.y, stage.height) };
}

export function dragAnchor(point: Point): Point {
  return { x: point.x - WIDGET_SIZE / 2, y: point.y - WIDGET_SIZE / 2 };
}

export function isDrag(start: Point, current: Point, threshold = DRAG_THRESHOLD): boolean {
  return Math.abs(current.x - start.x) > threshold || Math.abs(current.y - start.y) > threshold;
}

export type Settled = { corner: Corner };

export function nearestCorner(point: Point, stage: Stage): Settled {
  const left = point.x < stage.width / 2;
  const top = point.y < stage.height / 2;

  if (top && left) return { corner: "top-left" };

  if (top) return { corner: "top-right" };

  if (left) return { corner: "bottom-left" };

  return { corner: "bottom-right" };
}
