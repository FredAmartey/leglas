import type { TimerHandle } from "./timers.js";

type Trigger = "scheduled" | "live";

export type PollTask = (signal: AbortSignal, trigger: Trigger) => Promise<void>;

export function wasAborted(error: unknown): error is Error & { name: "AbortError" } {
  return error instanceof Error && error.name === "AbortError";
}

export type PollOptions = {
  everyMs: number;
  keepNudgeOnFailure?: boolean;
  subscribe?: (run: () => void) => () => void;
  timeoutMs?: number;
};

export const POLL_TIMEOUT_MS = 10_000;

type Run = {
  controller: AbortController;
  deadline: TimerHandle;
  nudged: boolean;
  fallbackDue: boolean;
};

export function startPoll(task: PollTask, options: PollOptions): () => void {
  const { everyMs, timeoutMs = POLL_TIMEOUT_MS } = options;

  let stopped = false;
  let active: Run | null = null;

  const read = (trigger: Trigger) => {
    const controller = new AbortController();

    const deadline = globalThis.setTimeout(() => {
      controller.abort();
      release("timeout");
    }, timeoutMs);

    const current: Run = { controller, deadline, nudged: false, fallbackDue: false };
    active = current;

    const release = (result: "success" | "failure" | "timeout") => {
      if (active !== current) return;
      globalThis.clearTimeout(deadline);
      active = null;

      if (current.fallbackDue && result !== "success") read("scheduled");
      else if (current.nudged && (result !== "failure" || options.keepNudgeOnFailure)) read("live");
    };

    void task(controller.signal, trigger).then(
      () => release("success"),
      () => release("failure"),
    );
  };

  const tick = () => {
    if (active === null) read("scheduled");
    else active.fallbackDue = true;
  };

  const nudge = () => {
    if (stopped) return;

    if (active === null) read("live");
    else active.nudged = true;
  };

  read("scheduled");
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
