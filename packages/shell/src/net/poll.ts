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

  const run = () => {
    if (stopped || active !== null) return;

    const controller = new AbortController();

    const deadline = globalThis.setTimeout(() => {
      controller.abort();

      if (active?.controller === controller) active = null;
    }, timeoutMs);

    const current: Run = { controller, deadline };
    active = current;

    const settle = () => {
      if (active !== current) return;
      globalThis.clearTimeout(deadline);
      active = null;
    };

    void task(controller.signal).then(settle, settle);
  };

  run();
  const timer = globalThis.setInterval(run, everyMs);
  const unsubscribe = options.subscribe?.(run);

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
