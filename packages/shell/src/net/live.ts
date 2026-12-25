import { isJsonRecord, isString, parseJson } from "../json.js";
import type { TimerHandle } from "./timers.js";

export type LiveChange = (typeof CHANGES)[number];

export const FALLBACK_MS = 15_000;

const CHANGES = ["config", "requests", "health", "share", "update", "generation"] as const;

export function isLiveChange(value: unknown): value is LiveChange {
  return CHANGES.some((change) => change === value);
}

export function changeFrom(frame: string): LiveChange | null {
  try {
    const parsed = parseJson(frame);

    if (!isJsonRecord(parsed)) return null;
    const changed = parsed.changed;

    return isLiveChange(changed) ? changed : null;
  } catch {
    return null;
  }
}

export const FIRST_RETRY_MS = 250;

export const MAX_RETRY_MS = 30_000;

export const STEADY_MS = 5_000;

export function retryDelay(attempt: number): number {
  if (attempt <= 0) return FIRST_RETRY_MS;

  return Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** attempt);
}

export type LiveOptions = {
  url?: string;
};

export type Live = {
  on(change: LiveChange, listener: () => void): () => void;
  readonly connected: boolean;
  stop(): void;
};

function defaultUrl(): string {
  const { host, protocol } = window.location;

  return `${protocol === "https:" ? "wss" : "ws"}://${host}/leglas/api/live`;
}

let shared: Live | null = null;

export function liveConnection(): Live {
  shared ??= startLive();

  return shared;
}

export function startLive(options: LiveOptions = {}): Live {
  const listeners = new Map<LiveChange, Set<() => void>>();
  let socket: WebSocket | null = null;
  let connected = false;
  let openedAt = 0;
  let attempt = 0;
  let retry: TimerHandle | null = null;
  let stopped = false;

  const dial = () => {
    if (stopped) return;
    let opened: WebSocket;

    try {
      opened = new WebSocket(options.url ?? defaultUrl());
    } catch {
      return schedule();
    }

    socket = opened;

    opened.addEventListener("open", () => {
      if (stopped) return;
      connected = true;
      openedAt = Date.now();

      if (attempt > 0) catchUp();
    });

    opened.addEventListener("message", (event) => {
      if (!isString(event.data)) return;
      const change = changeFrom(event.data);

      if (change === null) return;

      for (const listener of listeners.get(change) ?? []) listener();
    });

    const gone = () => {
      if (socket !== opened) return;

      if (connected && Date.now() - openedAt >= STEADY_MS) attempt = 0;
      connected = false;
      socket = null;
      schedule();
    };

    opened.addEventListener("close", gone);
    opened.addEventListener("error", gone);
  };

  const schedule = () => {
    if (stopped || retry !== null) return;
    const wait = retryDelay(attempt);
    attempt += 1;
    retry = globalThis.setTimeout(() => {
      retry = null;
      dial();
    }, wait);
  };

  const catchUp = () => {
    for (const group of listeners.values()) {
      for (const listener of group) listener();
    }
  };

  dial();

  return {
    on(change, listener) {
      const group = listeners.get(change) ?? new Set<() => void>();
      group.add(listener);
      listeners.set(change, group);

      return () => {
        group.delete(listener);

        if (group.size === 0) listeners.delete(change);
      };
    },
    get connected() {
      return connected;
    },
    stop() {
      stopped = true;
      connected = false;

      if (retry !== null) globalThis.clearTimeout(retry);
      retry = null;
      listeners.clear();
      const open = socket;
      socket = null;

      try {
        open?.close();
      } catch {}
    },
  };
}
