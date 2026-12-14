export function nextCompare(state: {
  active: string;
  previous: string | null;
  pinned: string | null;
  parent?: string | null;
  rows?: readonly string[];
}): string | null {
  const rows = state.rows;

  const exists = (title: string | null | undefined): title is string =>
    title != null && title !== state.active && (rows === undefined || rows.includes(title));

  if (exists(state.pinned)) return state.pinned;

  if (exists(state.parent)) return state.parent;

  if (exists(state.previous)) return state.previous;

  return rows?.find((title) => title !== state.active) ?? null;
}

export function paneTitles(state: {
  active: string;
  compare: string | null;
  split: boolean;
}): string[] {
  if (!state.split || state.compare === null || state.compare === state.active) {
    return [state.active];
  }

  return [state.active, state.compare];
}

export type PaneGeometry = {
  designWidth: number;
  frameHeight: number;
  scale: number;
  scaling: boolean;
  boxHeight: number;
  boxWidth: number;
};

const UNSCALED = 0.999;

const FLOOR = 0.05;

export const LABEL_ROOM = 40;

export type SetLayout = { columns: number; rows: number };

export function setLayout(count: number): SetLayout {
  if (count <= 3) return { columns: Math.max(1, count), rows: 1 };

  if (count === 4) return { columns: 2, rows: 2 };

  return { columns: 3, rows: Math.ceil(count / 3) };
}

export function paneGeometry(state: {
  gutter: number;
  panes: number;
  rows?: number;
  inset?: number;
  scaleSplit: boolean;
  stageHeight: number;
  stageWidth: number;
  viewport: number | null;
}): PaneGeometry {
  const { gutter, panes, scaleSplit, stageHeight, stageWidth, viewport } = state;
  const rows = state.rows ?? 1;
  const inset = state.inset ?? 0;

  const paneWidth = panes > 1 ? (stageWidth - (panes - 1)) / panes : stageWidth;
  const designWidth = viewport ?? stageWidth;
  const room = paneWidth - (viewport !== null ? gutter : 0) - inset;

  const designHeight = stageHeight - (viewport !== null ? gutter : 0);

  const fits = scaleSplit && (panes > 1 || rows > 1) && stageWidth > 0 && designWidth > 0;
  const cellHeight = (stageHeight - (rows - 1)) / rows;
  const byHeight = rows > 1 ? (cellHeight - LABEL_ROOM - inset) / designHeight : 1;
  const scale = fits ? Math.max(FLOOR, Math.min(1, room / designWidth, byHeight)) : 1;
  const scaling = scale < UNSCALED;

  return {
    boxHeight: designHeight * scale,
    boxWidth: designWidth * scale,
    designWidth,
    frameHeight: designHeight,
    scale,
    scaling,
  };
}
