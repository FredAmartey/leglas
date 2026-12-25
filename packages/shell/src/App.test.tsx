// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import type { JsonValue } from "./json.js";
import { must } from "./must.js";
import { FALLBACK_MS, FIRST_RETRY_MS } from "./net/live.js";

type Listener = (event: { data?: unknown }) => void;

class FakeSocket {
  private readonly handlers = new Map<string, Listener[]>();

  constructor() {
    sockets.push(this);
  }

  addEventListener(type: string, listener: Listener): void {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), listener]);
  }

  emit(type: string, event: { data?: unknown } = {}): void {
    for (const listener of this.handlers.get(type) ?? []) listener(event);
  }

  close(): void {}
}

type Held = { answer(): void; drop(): void };

let sockets: FakeSocket[] = [];

let title = "";

let held: Held[] | null = null;

let configReads = 0;

let root: Root;

const configNow = (): JsonValue => ({
  project: "a-project",
  devServer: "http://localhost:3000",
  previews: [{ title, url: "/", tags: [] }],
  errors: [],
  scanPreviews: false,
  viewer: {
    scope: "rail",
    layout: { order: [], renames: {}, collapsedFamilies: [], compare: null, viewport: null },
  },
});

const answer = (body: JsonValue) => new Response(JSON.stringify(body), { status: 200 });

const socket = () => must(sockets.at(-1), "an open socket");

const configChanged = () =>
  socket().emit("message", { data: JSON.stringify({ changed: "config" }) });

const shown = () =>
  [...document.querySelectorAll("li[data-title]")].map((row) => row.getAttribute("data-title"));

async function during(action: () => void, wait = 0): Promise<void> {
  await act(async () => {
    action();
    await vi.advanceTimersByTimeAsync(wait);
  });
}

beforeEach(async () => {
  // SAFETY: React reads its act flag off the global, which has no type for it.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  vi.resetModules();
  sockets = [];
  title = "First";
  held = null;
  configReads = 0;

  // SAFETY: happy-dom hangs its settings off the window it makes, and nothing
  const happy = (window as { happyDOM?: { settings: { disableIframePageLoading?: boolean } } })
    .happyDOM;

  if (happy) happy.settings.disableIframePageLoading = true;
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    if (!String(input).endsWith("/leglas/api/config")) {
      return Promise.resolve(answer({ devServer: "", reachable: true, cwd: "" }));
    }

    configReads += 1;
    const response = answer(configNow());

    if (held === null) return Promise.resolve(response);
    const waiting = held;

    return new Promise<Response>((resolve, reject) => {
      waiting.push({
        answer: () => resolve(response),
        drop: () => reject(new TypeError("Failed to fetch")),
      });
    });
  });

  const { App } = await import("./App.js");
  document.body.innerHTML = `<div id="root"></div>`;
  root = createRoot(must(document.getElementById("root"), "the root"));
  await during(() => root.render(<App />));
  await during(() => socket().emit("open"));
  expect(shown()).toEqual(["First"]);
  expect(configReads).toBe(1);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.innerHTML = "";
});

test("a change that lands while the last one is still being read shows without waiting for the fallback", async () => {
  const slow: Held[] = [];
  held = slow;
  title = "Second";
  await during(configChanged);
  title = "Third";
  await during(configChanged);
  expect(configReads).toBe(2);

  held = null;
  await during(() => slow[0]?.answer());

  expect(shown()).toEqual(["Third"]);
  expect(configReads).toBe(3);
});

test("a change made while the connection was down shows as soon as it is back", async () => {
  await during(() => socket().emit("close"));
  title = "Second";
  await during(() => {}, FIRST_RETRY_MS);
  expect(sockets).toHaveLength(2);
  expect(shown()).toEqual(["First"]);

  await during(() => socket().emit("open"));

  expect(shown()).toEqual(["Second"]);
  expect(configReads).toBe(2);
});

test("a link that drops with a change waiting counts as one miss, so the share stays up", async () => {
  const slow: Held[] = [];
  held = slow;
  await during(configChanged);
  await during(configChanged);
  await during(() => slow[0]?.drop());

  expect(slow).toHaveLength(1);
  expect(shown()).toEqual(["First"]);

  held = null;
  title = "Second";
  await during(() => {}, FALLBACK_MS);
  expect(shown()).toEqual(["Second"]);
});

test("failed reconnects keep the share visible until two scheduled reads fail", async () => {
  const slow: Held[] = [];
  held = slow;

  for (const delay of [FIRST_RETRY_MS, FIRST_RETRY_MS * 2]) {
    await during(() => socket().emit("close"), delay);
    await during(() => socket().emit("open"));
    await during(() => must(slow.shift(), "a reconnect read").drop());
  }

  expect(shown()).toEqual(["First"]);
  await during(() => {}, FALLBACK_MS);
  await during(() => must(slow.shift(), "the first scheduled read").drop());
  expect(shown()).toEqual(["First"]);
  await during(() => {}, FALLBACK_MS);
  await during(() => must(slow.shift(), "the second scheduled read").drop());
  expect(document.body.textContent).toContain("This share isn’t answering");
});

test("a failed reconnect read releases the fallback that came due while it was running", async () => {
  const slow: Held[] = [];
  held = slow;
  await during(() => {}, FALLBACK_MS - FIRST_RETRY_MS - 100);
  await during(() => socket().emit("close"), FIRST_RETRY_MS);
  await during(() => socket().emit("open"), 200);
  expect(configReads).toBe(2);

  held = null;
  title = "Second";
  await during(() => must(slow.shift(), "a reconnect read").drop());
  expect(shown()).toEqual(["Second"]);
  expect(configReads).toBe(3);
});
