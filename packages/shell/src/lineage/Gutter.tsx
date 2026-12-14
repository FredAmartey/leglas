import { forkCurve, forkKnee, type LineageRow, type RowMeta, type Segment } from "./lineage.js";

const LANE = 10;

const PAD = 4;

const INDENT = 44;

const ROW_PAD = 8;

const HALF_LINE = 10;

const REACH = 4;

const LINE = "#4A4A54";

const LINE_BRANCH = "#41414A";

const LINE_LIT = "#8E8E98";

const MARK = "#7C7C85";

const MARK_LIT = "#D1D5DB";

const MARK_ACTIVE = "#E8E8EA";

const EASE = "160ms cubic-bezier(0.2, 0.7, 0.2, 1)";

export function gutterWidth(lanes: number): number {
  return lanes < 0 ? 0 : Math.max(INDENT, PAD + lanes * LANE + 10);
}

const ROOT_INSET = 16;

const VARIANT_INSET = INDENT - 12;

const LINE_CLEAR = 2;

const RING_CLEAR = 8;

export type RailInsets = { root: number; variant: number };

export function railInsets(meta: ReadonlyMap<string, RowMeta>): RailInsets {
  let root = 0;
  let variant = 0;

  for (const { descendants, graph } of meta.values()) {
    if (graph === null) continue;

    if (!(graph.fromAbove || graph.toBelow || graph.forks.length > 0 || descendants > 0)) continue;

    if (graph.depth === 0) {
      root = Math.max(root, ROOT_INSET, PAD + Math.max(0, ...graph.forks) * LANE + LINE_CLEAR);
    } else {
      const reach = Math.max(graph.lane, ...graph.forks, ...graph.through);
      variant = Math.max(variant, VARIANT_INSET, PAD + reach * LANE + RING_CLEAR);
    }
  }

  if (variant > 0) root = Math.max(root, ROOT_INSET);

  return { root, variant };
}

type Piece =
  | {
      key: string;
      lane: number;
      segment: Segment;
      kind: "line";
      x: number;
      y1: number;
      y2: number | string;
    }
  | { key: string; lane: number; segment: Segment; kind: "path"; d: string };

export function Gutter({
  active,
  arriving = false,
  bloom = 0,
  delay = 0,
  family = false,
  folded = false,
  fresh,
  lit,
  row,
  tint = "#FB7185",
  width,
  working = false,
}: {
  active: boolean;
  arriving?: boolean;
  bloom?: number;
  family?: boolean;
  folded?: boolean;
  delay?: number;
  fresh?: ReadonlySet<Segment> | undefined;
  lit?: ReadonlySet<Segment> | undefined;
  row: LineageRow;
  tint?: string;
  width: number;
  working?: boolean;
}) {
  const x = (lane: number) => PAD + lane * LANE;
  const cx = x(row.lane);
  const cy = REACH + ROW_PAD + HALF_LINE;
  const overflow = REACH;
  const on = (segment: Segment) => lit?.has(segment) ?? false;
  const markLit = on("mark");
  const onALine = row.fromAbove || row.toBelow || row.forks.length > 0 || family;
  const junction = active || row.forks.length > 0 || !row.fromAbove || !row.toBelow;
  const markRadius = junction ? (row.depth === 0 ? 3.5 : 3) : working ? 3 : 1.5;

  const clear = active ? markRadius + 5 : 0;
  const pieces: Piece[] = [];

  for (const lane of row.through) {
    pieces.push({
      key: `t${lane}`,
      lane,
      segment: `through:${lane}`,
      kind: "line",
      x: x(lane),
      y1: 0,
      y2: "100%",
    });
  }

  if (row.fromAbove)
    pieces.push({
      key: "a",
      lane: row.lane,
      segment: "above",
      kind: "line",
      x: cx,
      y1: 0,
      y2: cy - clear,
    });

  if (row.toBelow)
    pieces.push({
      key: "b",
      lane: row.lane,
      segment: "below",
      kind: "line",
      x: cx,
      y1: cy + clear,
      y2: "100%",
    });

  for (const lane of row.forks) {
    const knee = forkKnee(cx, cy, x(lane));
    const curve = forkCurve(cx, cy, x(lane), clear);

    if (curve !== "")
      pieces.push({ key: `fc${lane}`, lane, segment: `fork:${lane}`, kind: "path", d: curve });
    pieces.push({
      key: `ft${lane}`,
      lane,
      segment: `fork:${lane}`,
      kind: "line",
      x: x(lane),
      y1: knee,
      y2: "100%",
    });
  }

  const draw = (
    piece: Piece,
    extra: React.SVGProps<SVGLineElement> & React.SVGProps<SVGPathElement>,
  ) =>
    piece.kind === "line" ? (
      <line
        key={piece.key}
        pathLength={1}
        x1={piece.x}
        x2={piece.x}
        y1={piece.y1}
        y2={piece.y2}
        {...extra}
      />
    ) : (
      <path d={piece.d} key={piece.key} pathLength={1} {...extra} />
    );

  const strokeOf = (piece: Piece) => ({
    className: fresh?.has(piece.segment) ? "leglas-draw" : undefined,
    style: {
      animationDelay: `${delay}ms`,
      stroke: on(piece.segment) ? LINE_LIT : piece.lane > 0 ? LINE_BRANCH : LINE,
      transition: `stroke ${EASE}`,
    },
  });

  const landed = arriving;

  return (
    <span aria-hidden className="pointer-events-none absolute inset-y-0 left-0" style={{ width }}>
      <svg
        className="absolute left-0 overflow-visible [shape-rendering:geometricPrecision]"
        fill="none"
        strokeWidth={1.25}
        style={{ height: `calc(100% + ${overflow * 2}px)`, top: -overflow, width }}
      >
        {pieces.map((piece) => draw(piece, strokeOf(piece)))}
        {onALine && (
          <>
            {active && (
              <circle
                cx={cx}
                cy={cy}
                fill="none"
                r={markRadius + 2.5}
                stroke={MARK_ACTIVE}
                strokeWidth={1.25}
                style={{ transition: `r ${EASE}` }}
              />
            )}
            <circle
              className={working ? "leglas-breathe" : fresh?.has("mark") ? "leglas-pop" : undefined}
              cx={cx}
              cy={cy}
              data-mark=""
              fill={working ? tint : active ? MARK_ACTIVE : markLit ? MARK_LIT : MARK}
              r={active ? Math.max(2, markRadius - 1) : markRadius}
              stroke="none"
              style={{ animationDelay: `${delay + 120}ms`, transition: `fill ${EASE}, r ${EASE}` }}
            />
            {folded &&
              [8, 14, 20].map((below, index) => (
                <circle
                  cx={cx}
                  cy={cy + below}
                  fill={MARK}
                  key={below}
                  opacity={0.6 - index * 0.18}
                  r={1}
                  stroke="none"
                />
              ))}
            {(landed || bloom > 0) && (
              <circle
                className="leglas-bloom"
                cx={cx}
                cy={cy}
                fill={tint}
                key={`bloom-${bloom}-${landed ? "landed" : ""}`}
                r={markRadius}
                stroke="none"
              />
            )}
          </>
        )}
      </svg>
    </span>
  );
}
