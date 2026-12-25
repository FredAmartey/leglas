import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { startPoll, wasAborted, type PollOptions } from "./poll.js";

beforeEach(() => vi.useFakeTimers());

afterEach(() => vi.useRealTimers());

const flush = () => vi.advanceTimersByTimeAsync(0);

const never = (): Promise<never> => new Promise<never>(() => undefined);

function deferred() {
  let settle!: () => void;
  let fail!: (error: Error) => void;

  const promise = new Promise<void>((resolve, reject) => {
    settle = () => resolve();
    fail = reject;
  });

  return { promise, settle, fail };
}

function start(task: () => Promise<void>, options: Partial<PollOptions> = {}) {
  const signals: AbortSignal[] = [];

  const stop = startPoll(
    (signal) => {
      signals.push(signal);

      return task();
    },
    { everyMs: 2000, timeoutMs: 600_000, ...options },
  );

  return { signals, stop };
}

describe("startPoll", () => {
  test("reads once straight away instead of waiting out the first interval", () => {
    const { signals, stop } = start(() => Promise.resolve());

    expect(signals).toHaveLength(1);
    stop();
  });

  test("never starts a second read while the first is still in flight", async () => {
    const { signals, stop } = start(never);

    await vi.advanceTimersByTimeAsync(60_000);

    expect(signals).toHaveLength(1);
    stop();
  });

  test("starts the next read once the last one settles, and a failed one frees the slot too", async () => {
    const [first, second] = [deferred(), deferred()];
    const reads = [first.promise, second.promise];
    let call = 0;
    const { signals, stop } = start(() => reads[call++] ?? Promise.resolve());

    await vi.advanceTimersByTimeAsync(10_000);
    expect(signals).toHaveLength(1);

    first.settle();
    await flush();
    expect(signals).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(2000);
    expect(signals).toHaveLength(2);

    second.fail(new Error("the server went away"));
    await vi.advanceTimersByTimeAsync(2000);
    expect(signals).toHaveLength(3);
    stop();
  });

  test("a timeout releases one missed interval without waiting for the next tick", async () => {
    const { signals, stop } = start(never, { everyMs: 3000, timeoutMs: 10_000 });

    await vi.advanceTimersByTimeAsync(9000);
    expect(signals[0]?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1000);

    expect(signals).toHaveLength(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
    stop();
  });

  test("a read that comes back in time is left alone", async () => {
    const { signals, stop } = start(() => Promise.resolve(), {
      everyMs: 60_000,
      timeoutMs: 10_000,
    });

    await flush();
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(signals[0]?.aborted).toBe(false);
    stop();
  });

  test("stopping aborts the read still in flight", () => {
    const { signals, stop } = start(never);

    stop();

    expect(signals[0]?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("stopping ends the loop for good, mid-read or between reads, and twice is harmless", async () => {
    const late = deferred();
    const { signals, stop } = start(() => late.promise);

    stop();
    late.settle();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(signals).toHaveLength(1);
    expect(() => stop()).not.toThrow();

    const idle = start(() => Promise.resolve());
    await flush();
    idle.stop();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(idle.signals).toHaveLength(1);
  });
});

describe("wasAborted", () => {
  test("knows an abandoned read from anything the server said", () => {
    expect(wasAborted(new DOMException("signal is aborted without reason", "AbortError"))).toBe(
      true,
    );

    const nodeStyle = Object.assign(new Error("This operation was aborted"), {
      name: "AbortError",
    });

    expect(wasAborted(nodeStyle)).toBe(true);

    expect(wasAborted(new Error("the server answered 500"))).toBe(false);
    expect(wasAborted("the server answered 500")).toBe(false);
    expect(wasAborted(null)).toBe(false);
    expect(wasAborted(undefined)).toBe(false);
  });
});

describe("a loop driven by something other than the clock", () => {
  type Held = { run: (() => void) | null };

  test("a nudge reads now, and the interval still covers a silent socket", async () => {
    const nudge: Held = { run: null };

    const { signals, stop } = start(() => Promise.resolve(), {
      everyMs: 15_000,
      subscribe: (run) => {
        nudge.run = run;

        return () => {
          nudge.run = null;
        };
      },
    });

    await flush();
    expect(signals).toHaveLength(1);

    nudge.run?.();
    await flush();
    expect(signals).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(signals).toHaveLength(3);

    stop();
    expect(nudge.run).toBeNull();
  });

  function nudged(task: () => Promise<void>, options: Partial<PollOptions> = {}) {
    let nudge = () => {};

    const poll = start(task, {
      everyMs: 3_600_000,
      subscribe: (run) => {
        nudge = run;

        return () => {};
      },
      ...options,
    });

    return { ...poll, nudge: () => nudge() };
  }

  test("nudges arriving mid-read owe one read between them, once it is back", async () => {
    const first = deferred();
    const reads = [first.promise];
    const { signals, nudge, stop } = nudged(() => reads.shift() ?? Promise.resolve());

    nudge();
    nudge();
    nudge();
    await flush();
    expect(signals).toHaveLength(1);

    first.settle();
    await flush();
    expect(signals).toHaveLength(2);
    stop();
  });

  test("a read owed behind one that failed is left to the interval", async () => {
    const first = deferred();
    const reads = [first.promise];

    const { signals, nudge, stop } = nudged(() => reads.shift() ?? Promise.resolve(), {
      everyMs: 15_000,
    });

    nudge();
    first.fail(new Error("the server went away"));
    await flush();
    expect(signals).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(signals).toHaveLength(2);
    stop();
  });

  test("a read owed behind an abandoned one goes out once, however late the old one ends", async () => {
    const first = deferred();
    const reads = [first.promise];
    const { signals, nudge, stop } = nudged(() => reads.shift() ?? never(), { timeoutMs: 10_000 });

    nudge();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);

    nudge();
    first.fail(new Error("aborted"));
    await flush();
    expect(signals).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true, true]);
    stop();
  });

  test("stopping forgives the read still owed", async () => {
    const first = deferred();
    const { signals, nudge, stop } = nudged(() => first.promise);

    nudge();
    stop();
    nudge();
    first.settle();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(signals).toHaveLength(1);
  });

  test("a steady stream of nudges reads back to back, one at a time, and ends on the last change", async () => {
    let change = 0;
    let seen = 0;
    let open = 0;
    let most = 0;

    const { signals, nudge, stop } = nudged(async () => {
      const reading = change;
      open += 1;
      most = Math.max(most, open);
      await new Promise((resolve) => setTimeout(resolve, 100));
      open -= 1;
      seen = reading;
    });

    for (change = 1; change <= 50; change += 1) {
      nudge();
      await vi.advanceTimersByTimeAsync(40);
    }

    change = 50;
    expect(seen).toBeGreaterThan(40);
    await vi.advanceTimersByTimeAsync(1000);
    expect(seen).toBe(50);
    expect(most).toBe(1);
    expect(signals.length).toBeLessThanOrEqual(22);

    const settled = signals.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(signals).toHaveLength(settled);
    stop();
  });
});
