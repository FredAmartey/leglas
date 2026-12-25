import { useEffect, useId, useLayoutEffect, useRef } from "react";

import type { Mark } from "./lineage.js";

const CYCLE = 320;

const DRIFT = 22;

const SURGE = 240;

const PACE = 150;

const SURGE_MIN_MS = 2600;

const SURGE_MAX_MS = 5200;

const BETWEEN_MS = 2200;

const BLOOM_MS = 900;

const FADE_MS = 420;

export const PALETTE = {
  current: ["#FB7185", "#FB923C", "#F9A8D4", "#E879F9", "#FB7185"],
  bloom: "#FECDD3",
} as const;

const T0 = typeof performance !== "undefined" ? performance.now() : 0;

function pace(t: number): number {
  const bezier = (a: number, b: number, u: number) =>
    3 * a * u * (1 - u) ** 2 + 3 * b * u ** 2 * (1 - u) + u ** 3;

  let lo = 0;
  let hi = 1;

  for (let i = 0; i < 24; i += 1) {
    const mid = (lo + hi) / 2;

    if (bezier(0.5, 0.2, mid) < t) lo = mid;
    else hi = mid;
  }

  return bezier(0, 1, (lo + hi) / 2);
}

export function Trail({
  collapsed,
  d,
  height,
  leaving = false,
  marks,
  still = false,
  width,
}: {
  collapsed: boolean;
  d: string;
  height: number;
  leaving?: boolean;
  marks: readonly Mark[];
  still?: boolean;
  width: number;
}) {
  const id = useId().replace(/\W/g, "");
  const currentId = `current-${id}`;
  const surgeId = `surge-${id}`;
  const current = useRef<SVGLinearGradientElement | null>(null);
  const surge = useRef<SVGLinearGradientElement | null>(null);
  const surgeLayer = useRef<SVGGElement | null>(null);
  const blooms = useRef<(SVGCircleElement | null)[]>([]);
  const latest = useRef(marks);
  latest.current = marks;
  const paintUntil = useRef(Infinity);

  useLayoutEffect(() => {
    paintUntil.current = collapsed ? performance.now() + FADE_MS : Infinity;
  }, [collapsed]);

  useEffect(() => {
    if (still) return;
    const flow = current.current;
    const band = surge.current;
    const layer = surgeLayer.current;

    if (!flow || !band || !layer) return;
    const marks = latest.current;
    const top = Math.min(...marks.map((mark) => mark.y));
    const bottom = Math.max(...marks.map((mark) => mark.y));
    const from = top - SURGE;
    const to = bottom + SURGE;
    const run = Math.min(SURGE_MAX_MS, Math.max(SURGE_MIN_MS, ((to - from) / PACE) * 1000));
    const period = run + BETWEEN_MS;
    const passed: number[] = marks.map(() => -Infinity);
    let lastPaint: number | undefined;
    let frame = 0;

    const draw = (now: number) => {
      const t = Math.max(0, now - T0);
      const visible = now < paintUntil.current;
      const at = t % period;
      const inRun = at < run;
      const centre = from + (to - from) * (inRun ? pace(at / run) : 1);

      if (visible) {
        const phase = (t / 1000) * DRIFT;
        flow.setAttribute("y1", `${phase % CYCLE}`);
        flow.setAttribute("y2", `${(phase % CYCLE) + CYCLE}`);
      }

      if (visible && (inRun || lastPaint === undefined || lastPaint % period < run)) {
        band.setAttribute("y1", `${centre - SURGE / 2}`);
        band.setAttribute("y2", `${centre + SURGE / 2}`);
        const rise = Math.min(1, at / 500);
        const fall = Math.min(1, Math.max(0, (run - at) / 700));
        layer.setAttribute("opacity", `${inRun ? Math.min(rise, fall).toFixed(3) : "0"}`);
      }

      const cycleStart = t - at;
      marks.forEach((mark, index) => {
        const bloom = blooms.current[index];

        if (!bloom) return;

        if (inRun && centre >= mark.y && (passed[index] ?? -Infinity) < cycleStart)
          passed[index] = t;
        const passedAt = passed[index] ?? -Infinity;

        if (!visible || (lastPaint !== undefined && lastPaint - passedAt >= BLOOM_MS)) return;
        const since = t - passedAt;
        const settle = since < BLOOM_MS ? 1 - since / BLOOM_MS : 0;
        const glow = settle * settle * (3 - 2 * settle);
        bloom.setAttribute("opacity", `${(glow * 0.75).toFixed(3)}`);
        bloom.setAttribute("r", `${(2.5 + (1 - glow) * 6).toFixed(2)}`);
      });

      if (visible) lastPaint = t;
      frame = requestAnimationFrame(draw);
    };

    frame = requestAnimationFrame(draw);

    return () => cancelAnimationFrame(frame);
  }, [d, still]);

  return (
    <svg
      aria-hidden
      className="pointer-events-none absolute left-0 top-0 z-20"
      fill="none"
      height={height}
      style={{
        animation: leaving || still ? undefined : `leglas-arrive ${FADE_MS}ms ease-out both`,
        opacity: leaving ? 0 : undefined,
        transition: still ? undefined : `opacity ${FADE_MS}ms ease-in`,
      }}
      width={width}
    >
      <defs>
        <linearGradient
          gradientUnits="userSpaceOnUse"
          id={currentId}
          ref={current}
          spreadMethod="repeat"
          x1={0}
          x2={0}
          y1={0}
          y2={CYCLE}
        >
          {PALETTE.current.map((colour, index) => (
            <stop key={index} offset={index / (PALETTE.current.length - 1)} stopColor={colour} />
          ))}
        </linearGradient>
        <linearGradient
          gradientUnits="userSpaceOnUse"
          id={surgeId}
          ref={surge}
          x1={0}
          x2={0}
          y1={-SURGE}
          y2={0}
        >
          <stop offset="0" stopColor="#FFFFFF" stopOpacity={0} />
          <stop offset="0.3" stopColor="#F0F4FF" stopOpacity={0.35} />
          <stop offset="0.5" stopColor="#FFFFFF" stopOpacity={0.95} />
          <stop offset="0.7" stopColor="#F0F4FF" stopOpacity={0.35} />
          <stop offset="1" stopColor="#FFFFFF" stopOpacity={0} />
        </linearGradient>
      </defs>
      <g stroke={`url(#${currentId})`} strokeLinecap="round" strokeLinejoin="round">
        <path d={d} opacity={0.1} strokeWidth={7} />
        <path d={d} opacity={0.24} strokeWidth={3.5} />
        <path d={d} opacity={0.85} strokeWidth={1.75} />
      </g>
      <g
        opacity={0}
        ref={surgeLayer}
        stroke={`url(#${surgeId})`}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d={d} opacity={0.16} strokeWidth={9} />
        <path d={d} opacity={0.4} strokeWidth={4} />
        <path d={d} opacity={0.9} strokeWidth={1.75} />
      </g>
      {marks.map((mark, index) => (
        <circle
          cx={mark.x}
          cy={mark.y}
          fill={PALETTE.bloom}
          key={`${mark.x},${mark.y}`}
          opacity={0}
          r={2.5}
          ref={(node) => {
            blooms.current[index] = node;
          }}
        />
      ))}
    </svg>
  );
}
