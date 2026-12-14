export type Drag = {
  dy: number;
  from: number;
  gap: number;
  height: number;
  title: string;
  settling: boolean;
  started: boolean;
  to: number;
  blocked: boolean;
  measured: boolean;
  reason: string | null;
  span: [number, number] | null;
};

export type DragMeta = {
  maxDy: number;
  minDy: number;
  rows: { height: number; mid: number; title: string; top: number }[];
  startX: number;
  startY: number;
  suppressed: boolean;
  oldTop: number;
  parent: string | null;
  siblings: readonly string[];
};
