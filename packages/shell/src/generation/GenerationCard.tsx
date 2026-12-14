import { useEffect, useState } from "react";

import { CardButton, Glyph, Icon } from "../agents/StatusCard.js";
import { formatElapsed } from "../agents/request-status.js";
import {
  cardFor,
  isRunning,
  runStartedAt,
  type GenerationJob,
  type GenerationSlot,
} from "./generation.js";

function Done() {
  return (
    <svg
      aria-hidden="true"
      className="shrink-0 text-emerald-300/90"
      fill="none"
      height="14"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.75"
      viewBox="0 0 16 16"
      width="14"
    >
      <path d="m3.5 8.5 3 3 6-7" />
    </svg>
  );
}

const ACTION =
  "h-6 rounded-md bg-white/[0.06] px-2 text-[11px] font-medium text-[#D1D5DB] transition-colors duration-150 hover:bg-white/[0.1] hover:text-white disabled:cursor-wait disabled:opacity-50 motion-reduce:transition-none";

function Elapsed({ started }: { started: number }) {
  const [clock, setClock] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setClock(Date.now()), 1000);

    return () => window.clearInterval(timer);
  }, []);

  return (
    <span className="shrink-0 text-[10px] tabular-nums text-[#A0A0AA]">
      {formatElapsed(clock - started)}
    </span>
  );
}

export function GenerationCard({
  action,
  issues,
  job,
  onDismiss,
  onStop,
  stopping,
}: {
  action: { label: string; pressed?: boolean; run: () => void } | null;
  issues: { slot: GenerationSlot; name: string; acting: boolean; onRetry: () => void }[];
  job: GenerationJob;
  onDismiss: () => void;
  onStop: () => void;
  stopping: boolean;
}) {
  const card = cardFor(job);
  const running = isRunning(job);

  return (
    <section
      aria-label="Build progress"
      className="mx-3 mt-2 rounded-lg border border-[#2D2D33] bg-[#1E1E22] px-2.5 py-2 shadow-lg"
    >
      <div className="flex items-center gap-2">
        {card.tone === "done" ? (
          <Done />
        ) : (
          <Glyph kind={card.tone === "working" ? "running" : card.tone} />
        )}
        <div className="min-w-0 flex-1">
          <p
            role="status"
            className="max-h-20 overflow-y-auto [overflow-wrap:anywhere] text-balance text-[11px] font-medium leading-snug text-[#D1D5DB]"
          >
            {card.text}
          </p>
          {/* Variations may be asked for with nothing typed; their title says enough. */}
          {job.brief !== "" && (
            <p
              className="mt-0.5 truncate text-[10px] leading-tight text-[#A0A0AA]"
              title={job.brief}
            >
              “{job.brief}”
            </p>
          )}
        </div>
        {running && <Elapsed started={runStartedAt(job)} />}
        {action !== null && (
          <button
            aria-pressed={action.pressed}
            className={`${ACTION} max-w-[42%] shrink-0 truncate`}
            onClick={action.run}
            title={action.label}
            type="button"
          >
            {action.label}
          </button>
        )}
        {running ? (
          <CardButton
            busy={stopping}
            disabled={stopping}
            label="Stop building these directions"
            onClick={onStop}
            standalone
            tip="Stop them all"
          >
            <span className="block size-2 rounded-[2px] bg-current" />
          </CardButton>
        ) : (
          <CardButton
            busy={false}
            disabled={false}
            label="Dismiss this set's summary"
            onClick={onDismiss}
            standalone
            tip="Let it go"
          >
            <Icon>
              <path d="m4 4 8 8M12 4l-8 8" />
            </Icon>
          </CardButton>
        )}
      </div>
      {issues.length > 0 && (
        <ul className="mt-2 max-h-[min(24vh,10rem)] space-y-2 overflow-y-auto overscroll-contain">
          {issues.map(({ slot, name, acting, onRetry }) => (
            <li key={slot.key} className="flex items-center gap-2">
              <p className="min-w-0 flex-1 [overflow-wrap:anywhere] text-[11px] leading-snug text-[#B4B4BD]">
                <strong className="font-medium text-amber-200">{name}</strong>
                {" · "}
                {slot.failure?.message ?? (slot.state === "stopped" ? "Stopped" : "Build failed")}
              </p>
              <button
                aria-label={`Retry ${name}`}
                className={`${ACTION} shrink-0`}
                disabled={acting}
                onClick={onRetry}
                type="button"
              >
                {acting ? "Working…" : "Retry"}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
