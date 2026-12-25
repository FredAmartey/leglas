import type { TimerHandle } from "./timers.js";

export type PollTask = (signal: AbortSignal) => Promise<void>;

export function wasAborted(error: unknown): error is Error & { name: "AbortError" } {
  return error instanceof Error && error.name === "AbortError";
}

export type PollOptions = {
  everyMs: number;
  subscribe?: (run: () => void) => () => void;
  timeoutMs?: number;
};

export const POLL_TIMEOUT_MS = 10_000;

type Run = { controller: AbortController; deadline: TimerHandle };

export function startPoll(task: PollTask, options: PollOptions): () => void {
  const { everyMs, timeoutMs = POLL_TIMEOUT_MS } = options;

  let stopped = false;
  let active: Run | null = null;
  let owed = false;

  const read = () => {
    owed = false;
    const controller = new AbortController();

    const deadline = globalThis.setTimeout(() => {
      controller.abort();
      release();
    }, timeoutMs);

    const current: Run = { controller, deadline };
    active = current;

    const release = () => {
      if (active !== current) return;
      globalThis.clearTimeout(deadline);
      active = null;

      if (owed) read();
    };

    const fail = () => {
      if (active === current) owed = false;
      release();
    };

    void task(controller.signal).then(release, fail);
  };

  const tick = () => {
    if (active === null) read();
  };

  const nudge = () => {
    if (stopped) return;

    if (active === null) read();
    else owed = true;
  };

  read();
  const timer = globalThis.setInterval(tick, everyMs);
  const unsubscribe = options.subscribe?.(nudge);

  return () => {
    stopped = true;
    unsubscribe?.();
    globalThis.clearInterval(timer);

    if (active === null) return;
    globalThis.clearTimeout(active.deadline);
    active.controller.abort();
    active = null;
  };
}
