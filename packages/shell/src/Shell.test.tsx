// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { AgentsPayload } from "./agents/agent-api.js";
import type { AgentStatus, RequestStatus } from "./agents/request-status.js";
import { App } from "./App.js";
import { Shell } from "./Shell.js";
import type { Preview, ViewerInfo } from "./types.js";
import type { JsonValue } from "./json.js";
import { must } from "./must.js";
import { FALLBACK_MS, FIRST_RETRY_MS } from "./net/live.js";
import { IDLE_SHARE_MS } from "./share/useShare.js";
import { IDLE_GENERATION_MS } from "./generation/useGeneration.js";
import { IDLE_UPDATE_MS } from "./update/useUpdate.js";

const PREVIEWS: Preview[] = [
  { title: "Table", url: "/?hero=table", note: "The plate fills the frame.", tags: ["Hero"] },
  { title: "Menu", url: "/?hero=menu", note: "Tonight's four.", tags: ["Hero"] },
  { title: "Counter", url: "/?hero=counter", tags: ["Hero"] },
  { title: "Olive", url: "/?hero=olive", tags: ["Hero"], basedOn: "Counter" },
];

const IDLE: AgentStatus = {
  attached: false,
  running: false,
  name: null,
  activity: null,
  startedAt: null,
  stopping: false,
  waiting: null,
};

const AGENTS: AgentsPayload = {
  agents: [
    { id: "claude", name: "Claude", available: true, auth: "ok", efforts: ["low", "high"] },
    { id: "codex", name: "Codex", available: true, auth: "ok", efforts: [] },
    { id: "absent", name: "Absent", available: false, auth: "unknown", efforts: [] },
  ],
  choice: "claude",
  customRun: null,
  effort: null,
};

type Sent = { path: string; body: unknown };

let reads: string[] = [];

type Health = { devServer: string; reachable: boolean; cwd: string };

function serve(
  requests: RequestStatus[] = [],
  framing: JsonValue = { framable: true },
  health: Health = { devServer: "http://localhost:3000", reachable: true, cwd: "" },
  extra: Record<string, JsonValue> = {},
): Sent[] {
  const sent: Sent[] = [];
  reads = [];

  const table = new Map<string, JsonValue>([
    ["previews/framing", framing],
    ["agents", AGENTS],
    ["annotations", { annotations: [] }],
    ["health", health],
    ["requests", { requests, agent: IDLE }],
    ["share", { share: null, tunnels: [] }],
    [
      "update",
      {
        version: "1.0.0",
        install: { kind: "source", manager: "npm", command: null },
        latest: null,
        checkedAt: null,
        checkError: null,
        skipped: null,
        available: false,
        phase: { status: "idle" },
        busy: false,
      },
    ],
  ]);

  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path =
      String(input)
        .replace(/^https?:\/\/[^/]+/, "")
        .split("?")[0] ?? "";

    const name = path.replace("/leglas/api/", "");

    if ((init?.method ?? "GET") !== "GET") {
      const body = JSON.parse(String(init?.body ?? "null"));
      sent.push({ path, body });

      const answer =
        name === "request"
          ? { ok: true, prompt: "the prompt" }
          : name === "generate"
            ? {
                ok: true,
                job: {
                  basedOn: null,
                  agent: "claude",
                  ...body,
                  id: "gen-new",
                  state: "planning",
                  startedAt: 0,
                  plannedAt: null,
                  endedAt: null,
                  error: null,
                  slots: [],
                },
              }
            : { ok: true };

      return new Response(JSON.stringify(answer), { status: 200 });
    }

    reads.push(name);
    const answer = name in extra ? extra[name] : table.get(name);

    return new Response(JSON.stringify(answer ?? {}), {
      status: answer === undefined ? 404 : 200,
    });
  });
  vi.stubGlobal(
    "WebSocket",
    class {
      addEventListener(): void {}
      close(): void {}
    },
  );

  return sent;
}

let root: Root;

async function mount(props: {
  localDraftTitles?: readonly string[];
  requests?: RequestStatus[];
  viewer?: ViewerInfo;
  previews?: Preview[];
  framing?: JsonValue;
  health?: Health;
  scan?: boolean;
  reads?: Record<string, JsonValue>;
}): Promise<Sent[]> {
  const sent = serve(props.requests, props.framing, props.health, props.reads);
  await render(
    <Shell
      localDraftTitles={props.localDraftTitles}
      onSessionEnded={() => {}}
      previews={props.previews ?? PREVIEWS}
      project="a-project"
      scanPreviews={props.scan ?? false}
      viewer={props.viewer}
    />,
  );

  return sent;
}

async function render(element: ReactNode): Promise<void> {
  document.body.innerHTML = `<div id="root"></div>`;
  root = createRoot(must(document.getElementById("root"), "the root"));
  await act(async () => {
    root.render(element);
    await vi.advanceTimersByTimeAsync(1500);
  });
}

async function after(action: () => void, wait = 450): Promise<void> {
  await act(async () => {
    action();
    await vi.advanceTimersByTimeAsync(wait);
  });
}

const key = (k: string) =>
  window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: k }));

const click = (el: Element) => el.dispatchEvent(new MouseEvent("click", { bubbles: true }));

const find = <T extends Element>(selector: string): T => {
  const found = document.querySelector<T>(selector);

  if (found === null) throw new Error(`nothing matches ${selector}`);

  return found;
};

const row = (title: string) => find<HTMLElement>(`li[data-title="${title}"] [role="button"]`);

const type = (el: HTMLTextAreaElement | HTMLInputElement, value: string) => {
  const prototype =
    el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;

  Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
};

const tools = () => find<HTMLElement>('[role="dialog"][aria-label="Leglas tools"]');

const submit = (wait = 900) =>
  after(
    () => find("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    wait,
  );

const onStage = () =>
  [...document.querySelectorAll<HTMLIFrameElement>("iframe[data-preview]")]
    .flatMap((frame) =>
      frame.closest(".hidden") === null
        ? [
            {
              title: frame.dataset.preview,
              order: frame.closest<HTMLElement>('[style*="order"]')?.style.order ?? "",
            },
          ]
        : [],
    )
    .toSorted((left, right) => left.order.localeCompare(right.order))
    .map((pane) => pane.title);

const rows = () =>
  [...document.querySelectorAll("li[data-title]")].map((li) => li.getAttribute("data-title"));

const VIEWER: ViewerInfo = {
  scope: "rail",
  layout: { order: [], renames: {}, collapsedFamilies: [], compare: null, viewport: null },
};

const button = (text: string) =>
  must(
    [...document.querySelectorAll("button")].find((b) => b.textContent === text),
    `the ${text} button`,
  );

beforeEach(() => {
  // SAFETY: React reads its act flag off the global, which has no type for it.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers({ now: 1_790_000_000_000 });

  // SAFETY: happy-dom hangs its settings off the window it makes, and nothing
  const happy = (window as { happyDOM?: { settings: { disableIframePageLoading?: boolean } } })
    .happyDOM;

  if (happy) happy.settings.disableIframePageLoading = true;
  sessionStorage.clear();
  const memory = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    clear: () => memory.clear(),
    getItem: (name: string) => memory.get(name) ?? null,
    removeItem: (name: string) => void memory.delete(name),
    setItem: (name: string, value: string) => void memory.set(name, value),
  });
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
    await vi.advanceTimersByTimeAsync(10);
  });
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.innerHTML = "";
});

async function mountLiveHost(requests: RequestStatus[] = []) {
  vi.resetModules();
  const { Shell: Host } = await import("./Shell.js");
  localStorage.setItem("leglas:a-project", JSON.stringify({ buildDirections: true }));
  serve(requests, undefined, undefined, { generate: { jobs: [] } });
  const sockets: EventTarget[] = [];
  vi.stubGlobal(
    "WebSocket",
    class extends EventTarget {
      constructor() {
        super();
        sockets.push(this);
      }
    },
  );

  await render(
    <Host onSessionEnded={() => {}} previews={PREVIEWS} project="a-project" scanPreviews={false} />,
  );

  return sockets;
}

test("a requests notice survives a failed annotations read without a retry loop", async () => {
  const requests: RequestStatus[] = [];
  const socket = must((await mountLiveHost(requests))[0], "the live socket");
  socket.dispatchEvent(new Event("open"));

  const notify = () =>
    socket.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify({ changed: "requests" }) }),
    );

  const serveRead = fetch;
  let notes = 0;
  reads = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) !== "/leglas/api/annotations") return serveRead(input, init);
    notes += 1;
    await new Promise((resolve) => setTimeout(resolve, 200));

    return new Response(null, { status: 503 });
  });

  await after(notify, 50);
  expect(notes).toBe(1);
  requests.push({ id: "r1", title: "Menu", status: "queued", mode: "variant" });
  await after(() => {
    notify();
    notify();
  }, 100);
  expect(document.body.textContent).not.toContain("Change queued");
  await after(() => {}, 50);
  expect(document.body.textContent).toContain("Change queued");
  await after(() => {}, 1_000);
  expect(reads.filter((read) => read === "requests")).toHaveLength(2);
  expect(notes).toBe(2);
});

test.each([
  ["share", IDLE_SHARE_MS],
  ["generate", IDLE_GENERATION_MS],
  ["update", IDLE_UPDATE_MS],
  ["health", FALLBACK_MS],
  ["requests", FALLBACK_MS],
  ["annotations", FALLBACK_MS],
] as const)("a failed reconnect read of %s releases the scheduled check", async (name, everyMs) => {
  const sockets = await mountLiveHost();
  const emit = (type: string) => must(sockets.at(-1), "a socket").dispatchEvent(new Event(type));
  await after(() => emit("open"), everyMs - FIRST_RETRY_MS - 100);
  await after(() => emit("close"), FIRST_RETRY_MS);
  expect(sockets).toHaveLength(2);
  reads = [];
  const serveRead = fetch;
  let attempts = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === `/leglas/api/${name}`) {
      attempts += 1;

      if (attempts === 1) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        throw new TypeError("Failed to fetch");
      }

      if (name === "share") {
        const share = { ...VIEWER, titles: ["Table"], tunnel: { status: "none" }, grants: [] };

        return new Response(JSON.stringify({ share, tunnels: [] }));
      }
    }

    return serveRead(input, init);
  });

  await after(() => emit("open"), 150);
  expect(attempts).toBe(1);

  if (name === "share") {
    expect(document.querySelector('button[aria-label="Share"]')).not.toBeNull();
  }

  await after(() => {}, 50);

  if (name === "share") {
    expect(document.querySelector('button[aria-label^="Sharing."]')).not.toBeNull();

    return;
  }

  if (name === "requests") expect(reads.filter((read) => read === "annotations")).toHaveLength(2);
  expect(attempts).toBe(2);
});

test("an area note keeps the innermost targets without comparing every pair", async () => {
  const sent = await mount({});
  const frame = find<HTMLIFrameElement>("iframe[data-preview]");
  frame.srcdoc =
    '<form id="order"><input type="hidden" name="contains"><div id="sheet"><div>Group <i></i><span>First</span></div><button>Last</button><span>End</span></div></form>';

  const doc = must(frame.contentDocument, "the preview");
  const width = must(doc.defaultView, "the preview window").innerWidth || 600;
  vi.spyOn(frame, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, width, 600));
  const order = must(doc.querySelector("form"), "the order");
  Object.defineProperty(order, "contains", { value: order.elements.namedItem("contains") });
  vi.spyOn(order, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 640, 640));
  const sheet = must(doc.querySelector("#sheet"), "the sheet");
  vi.spyOn(sheet, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 600));

  const cells = [...sheet.querySelectorAll("div, span, button")];

  for (const cell of cells) {
    vi.spyOn(cell, "getBoundingClientRect").mockReturnValue(new DOMRect(20, 20, 40, 20));
  }

  await after(() => key("a"));
  const layer = find(".cursor-crosshair");

  const point = (type: string, at: number) =>
    layer.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: at, clientY: at }));

  await after(() => point("pointerdown", 10));
  const checks = vi.spyOn(Node.prototype, "contains");
  await after(() => point("pointerup", 120));
  const comparisons = checks.mock.contexts.filter((node) => cells.some((cell) => cell === node));
  checks.mockRestore();
  const form = must(find<HTMLInputElement>('input[name="note"]').form, "the note form");
  await after(() => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  expect(sent.find(({ path }) => path.endsWith("/annotations"))?.body).toMatchObject({
    anchor: {
      selector: "#sheet",
      covers: [
        { tag: "span", text: "First" },
        { tag: "button", text: "Last" },
        { tag: "span", text: "End" },
      ],
    },
  });
  expect(comparisons.length).toBeLessThanOrEqual(cells.length);

  sheet.remove();
  await after(() => point("pointerdown", 10));
  await after(() => point("pointerup", 120));
  expect(find<HTMLInputElement>('input[name="note"]').placeholder).toContain("this area");
});

describe("the rail and the stage", () => {
  test("finds directions by words across fields and shows the matching source", async () => {
    localStorage.setItem("leglas:a-project", JSON.stringify({ renames: { Menu: "Supper" } }));
    await mount({
      previews: [
        ...PREVIEWS,
        {
          title: "Café Noir",
          file: "pages/drinks-board.html",
          url: "/drinks",
          tags: ["Menu"],
          askedFor: "Try a bolder sign",
          note: "An evening menu.",
        },
      ],
    });
    const field = find<HTMLInputElement>('input[aria-label="Search directions"]');
    await after(() => type(field, "sup"));
    expect(rows()).toEqual(["Menu"]);
    await after(() => type(field, "menu"));
    expect(rows()).toEqual(["Menu", "Café Noir"]);
    expect(row("Menu").textContent).toContain("Menu");
    await after(() => type(field, "hero table"));
    expect(row("Table").textContent).toContain("The plate fills the frame.");
    await after(() => type(field, "?hero=counter"));
    expect(rows()).toEqual(["Counter"]);
    await after(() => type(field, "  MENU   cafe  "));
    expect(rows()).toEqual(["Café Noir"]);
    await after(() => type(field, "board drinks"));
    expect(row("Café Noir").textContent).toContain("drinks-board.html");
    await after(() => type(field, "bolder cafe"));
    expect(row("Café Noir").textContent).toContain("bolder sign");
    await after(() => type(field, "olvie"));
    expect(rows()).toEqual(["Olive"]);
    await after(() => type(field, "olivve"));
    expect(rows()).toEqual(["Olive"]);
    await after(() => type(field, "olve"));
    expect(rows()).toEqual(["Olive"]);
    await after(() => type(field, "olvie hero"));
    expect(rows()).toEqual(["Olive"]);
    await after(() => type(field, "olvie missing"));
    expect(rows()).toEqual([]);
    await after(() => click(find('button[aria-label="Clear search"]')));
    expect(document.activeElement).toBe(field);
    expect(rows()).toHaveLength(5);
  });

  test("filtering leaves both panes alone until Shift+Enter chooses a new partner", async () => {
    await mount({});
    await after(() => key("c"));
    const field = find<HTMLInputElement>('input[aria-label="Search directions"]');

    const choose = () =>
      after(() =>
        field.dispatchEvent(
          new KeyboardEvent("keydown", { bubbles: true, key: "Enter", shiftKey: true }),
        ),
      );

    await after(() => field.focus());
    await after(() => type(field, "no match"));
    await choose();
    expect(onStage()).toEqual(["Table", "Menu"]);
    await after(() => type(field, "counter"));
    expect(onStage()).toEqual(["Table", "Menu"]);
    await choose();
    expect(onStage()).toEqual(["Table", "Counter"]);
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe("counter");
    await after(() => type(field, "table"));
    await choose();
    expect(onStage()).toEqual(["Table", "Counter"]);
  });

  test("a fold keeps a held preview alive but removing it releases the pair", async () => {
    await mount({});
    await after(() => click(find('li[data-title="Olive"] button[aria-pressed]')));
    await after(() => key("h"));
    expect(tools().textContent).toContain("Release comparison pair");
    await after(() => click(find('button[aria-label="Hide the variants of Counter"]')));
    expect(onStage()).toEqual(["Table", "Olive"]);
    await after(() => click(find('button[aria-label="Show the variants of Counter"]')));
    await after(() => click(find('button[aria-label="Remove the Olive direction from the list"]')));
    expect(document.querySelector('iframe[data-preview="Olive"]')).toBeNull();
    expect(document.querySelector('[aria-label="Release comparison pair"]')).toBeNull();
  });

  test("with continuity off, leaving a comparison unloads the other page", async () => {
    localStorage.setItem("leglas:continuity", "off");
    await mount({});
    await after(() => key("c"));
    expect(onStage()).toEqual(["Table", "Menu"]);
    await after(() => key("c"));
    expect(document.querySelector('iframe[data-preview="Menu"]')).toBeNull();
  });

  test("the lineage trail drifts without redrawing settled marks and stays quiet when collapsed", async () => {
    const offsets = vi
      .spyOn(HTMLElement.prototype, "offsetTop", "get")
      .mockImplementation(function (this: HTMLElement) {
        return this.dataset.title === "Olive" ? 48 : 0;
      });

    try {
      await mount({ previews: PREVIEWS.slice(2) });
    } finally {
      offsets.mockRestore();
    }

    const flow = find('ul[data-traced] [id^="current-"]');
    const trail = must(flow.closest("svg"), "the lineage trail");
    const marks = trail.querySelectorAll("circle");
    expect(marks).toHaveLength(2);

    let drift = 0;
    let radii = 0;
    let writes = 0;

    const watch = new MutationObserver((records) => {
      writes += records.length;

      for (const record of records) {
        if (record.target === flow && record.attributeName === "y1") drift += 1;

        if (record.attributeName === "r") radii += 1;
      }
    });

    watch.observe(trail, { attributes: true, subtree: true });

    try {
      await after(() => {}, 2400);
      expect(drift).toBeGreaterThan(0);
      expect(radii).toBeLessThan(drift);

      await after(() => click(find('[aria-label="Collapse the directions panel"]')));
      await after(() => {}, 600);
      writes = 0;
      await after(() => {}, 150);
      expect(writes).toBe(0);

      drift = 0;
      await after(() => click(find('[aria-label="Open the directions panel"]')));
      await after(() => {}, 100);
      expect(drift).toBeGreaterThan(0);
    } finally {
      watch.disconnect();
    }
  });

  test("switching in a large rail leaves unrelated rows untouched", async () => {
    const previews = Array.from({ length: 120 }, (_, index) => ({
      title: `Design ${index}`,
      url: `/?v=${index}`,
      tags: ["Home"],
    }));

    await mount({ previews });
    const others = [...document.querySelectorAll("li[data-title]")].slice(2);
    expect(others).toHaveLength(118);
    const changed = new Set<Node>();

    const watch = new MutationObserver((records) => {
      for (const record of records) changed.add(record.target);
    });

    for (const entry of others)
      watch.observe(entry, {
        attributes: true,
        childList: true,
        subtree: true,
        characterData: true,
      });

    try {
      await after(() => key("ArrowDown"));
      expect(onStage()).toEqual(["Design 1"]);
      expect(row("Design 1").getAttribute("aria-pressed")).toBe("true");
      expect(changed.size).toBe(0);
    } finally {
      watch.disconnect();
    }
  });

  test("a round trip reuses the last preview and evicts older ones", async () => {
    await mount({});
    const first = find('iframe[data-preview="Table"]');
    await after(() => click(row("Menu")));
    await after(() => click(row("Table")));
    expect(find('iframe[data-preview="Table"]')).toBe(first);
    await after(() => click(row("Olive")));
    expect(document.querySelector('iframe[data-preview="Menu"]')).toBeNull();
    expect(onStage()).toEqual(["Olive"]);
    await after(() => key("c"));
    expect(onStage()).toEqual(["Olive", "Counter"]);
    expect(document.querySelectorAll("iframe[data-preview]")).toHaveLength(2);
  });

  test("swap, focus and return from a detour preserve both original previews", async () => {
    await mount({});

    const action = async (name: string) => {
      await after(() => key("t"));
      await after(() =>
        click(
          find(
            '[aria-label="Leglas tools"][aria-hidden="false"] button[aria-label="' + name + '"]',
          ),
        ),
      );
      expect(tools().getAttribute("aria-hidden")).toBe("true");
    };

    await after(() => key("c"));
    const first = find('iframe[data-preview="Table"]');
    const second = find('iframe[data-preview="Menu"]');
    await after(() => click(find('button[aria-label="Swap sides"]')));
    expect(onStage()).toEqual(["Menu", "Table"]);
    await after(() => key("c"));
    expect(onStage()).toEqual(["Menu"]);
    await after(() => key("c"));
    expect(onStage()).toEqual(["Menu", "Table"]);
    await action("Hold comparison pair");
    await after(() => click(row("Counter")));
    expect(onStage()).toEqual(["Counter", "Table"]);
    await action("Return to held pair");
    expect(onStage()).toEqual(["Menu", "Table"]);
    expect(find('iframe[data-preview="Table"]')).toBe(first);
    expect(find('iframe[data-preview="Menu"]')).toBe(second);
    await action("Release comparison pair");
    await action("Swap sides");
    await after(() => key("c"));
    expect(onStage()).toEqual(["Table"]);
    await after(() => key("c"));
    expect(onStage()).toEqual(["Table", "Menu"]);
    expect(find('iframe[data-preview="Menu"]')).toBe(second);
  });

  test("opens the chosen result only on Enter and restores the folded rail on Escape", async () => {
    await mount({
      previews: PREVIEWS.map((p) => (p.title === "Counter" ? { ...p, note: "Olive oil" } : p)),
    });
    await after(() => click(find('button[aria-label="Hide the variants of Counter"]')));
    const field = find<HTMLInputElement>('input[aria-label="Search directions"]');

    const press = (key: string) =>
      after(() => field.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key })));

    await after(() => field.focus());
    await press("Enter");
    await after(() => type(field, "hero"));
    await after(() => click(find('button[aria-label="Hide the variants of Counter"]')));
    expect(rows()).toEqual(["Table", "Menu", "Counter"]);
    await after(() => type(field, "olive"));
    expect(rows()).toEqual(["Olive", "Counter"]);
    await press("ArrowDown");
    expect(onStage()).toEqual(["Table"]);
    await after(() =>
      field.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "Enter", isComposing: true }),
      ),
    );
    expect(onStage()).toEqual(["Table"]);
    await press("Enter");
    expect(onStage()).toEqual(["Counter"]);
    await press("ArrowUp");
    await press("Enter");
    expect(onStage()).toEqual(["Olive"]);
    await press("Escape");
    expect(rows()).toEqual(["Table", "Menu", "Counter"]);
    await press("Escape");
    expect(document.activeElement).not.toBe(field);
  });

  test("every direction gets a row, and the one that is picked is the one on the stage", async () => {
    await mount({});
    expect(rows()).toEqual(["Table", "Menu", "Counter", "Olive"]);
    expect(row("Table").getAttribute("aria-pressed")).toBe("true");

    await after(() => click(row("Menu")));

    expect(row("Menu").getAttribute("aria-pressed")).toBe("true");
    expect(row("Table").getAttribute("aria-pressed")).toBe("false");
    expect(onStage()).toEqual(["Menu"]);
  });

  test("a page that refuses to be framed says so, and offers a tab of its own", async () => {
    await mount({
      previews: [{ title: "Docs", url: "https://docs.example.com/start", tags: [] }, ...PREVIEWS],
      framing: { framable: false, refusal: { header: "x-frame-options", value: "DENY" } },
    });

    await after(() => find('iframe[data-preview="Docs"]').dispatchEvent(new Event("load")));

    const alert = find('[role="alert"]');
    expect(alert.textContent).toContain("docs.example.com won’t open inside another page");
    expect(alert.textContent).toContain("X-Frame-Options: DENY");

    const open = alert.querySelector("a");
    expect(open?.getAttribute("href")).toBe("https://docs.example.com/start");
    expect(open?.getAttribute("target")).toBe("_blank");

    const anyway = [...alert.querySelectorAll("button")].find(
      (button) => button.textContent === "Show the frame anyway",
    );

    await after(() => click(must(anyway, "the show-anyway button")));
    expect(document.querySelector('[role="alert"]')).toBeNull();

    await after(() => find('iframe[data-preview="Docs"]').dispatchEvent(new Event("load")));
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  test("C puts a second direction beside the first, and its row says so", async () => {
    await mount({});
    await after(() => click(row("Menu")));
    await after(() => key("c"));

    expect(onStage().toSorted()).toEqual(["Menu", "Table"]);
    expect(find(`li[data-title="Table"]`).textContent).toContain("Comparing");
  });

  test("folding a family moves no card sideways", async () => {
    await mount({
      previews: [
        ...PREVIEWS,
        { title: "Fig", url: "/?hero=fig", tags: ["Hero"], basedOn: "Counter" },
        { title: "Plum", url: "/?hero=plum", tags: ["Hero"], basedOn: "Counter" },
        { title: "Sage", url: "/?hero=sage", tags: ["Hero"], basedOn: "Counter" },
      ],
    });

    const indents = () =>
      new Map(
        [...document.querySelectorAll<HTMLElement>("li[data-title]")].map((li) => [
          li.dataset.title,
          li.style.paddingLeft,
        ]),
      );

    const open = indents();
    await after(() => click(find('button[aria-label="Hide the variants of Counter"]')));
    const folded = indents();

    expect([...folded.keys()]).toEqual(["Table", "Menu", "Counter"]);

    for (const [title, indent] of folded) {
      expect(indent, title).toMatch(/^\d+px$/);
      expect(indent, title).toBe(open.get(title));
    }
  });
});

describe("a direction taken off the rail from outside", () => {
  test("leaves the stage on the first direction still here, not on the app's own page", async () => {
    await mount({});
    await after(() => click(row("Menu")));

    await act(async () => {
      root.render(
        <Shell
          onSessionEnded={() => {}}
          previews={PREVIEWS.filter((preview) => preview.title !== "Menu")}
          project="a-project"
          scanPreviews={false}
        />,
      );
      await vi.advanceTimersByTimeAsync(450);
    });

    expect(row("Table").getAttribute("aria-pressed")).toBe("true");
    expect(onStage()).toEqual(["Table"]);
  });
});

describe("a link into the interface", () => {
  const opening = (address: string) => window.history.replaceState(null, "", address);

  afterEach(() => opening("/"));

  test("opens on the direction it names, and leaves the address bar as it found it", async () => {
    opening("/leglas?direction=Menu&theirs=1");
    await mount({});

    expect(row("Menu").getAttribute("aria-pressed")).toBe("true");
    expect(onStage()).toEqual(["Menu"]);
    expect(window.location.search).toBe("?theirs=1");
  });

  test("naming two puts them side by side, the second on the right", async () => {
    opening("/leglas?direction=Olive&compare=Menu");
    await mount({});

    expect(onStage()).toEqual(["Olive", "Menu"]);
  });

  test("brings back a direction taken off the list or folded into its family", async () => {
    localStorage.setItem(
      "leglas:a-project",
      JSON.stringify({ hidden: ["Menu"], collapsedFamilies: ["Counter"] }),
    );
    opening("/leglas?direction=Olive&compare=Menu");
    await mount({});

    expect(rows()).toContain("Olive");
    expect(rows()).toContain("Menu");
    expect(row("Olive").getAttribute("aria-pressed")).toBe("true");
  });

  test("a compare with no direction opens nothing and leaves the address bar", async () => {
    opening("/leglas?compare=Menu");
    await mount({});

    expect(onStage()).toEqual(["Table"]);
    expect(window.location.search).toBe("");
  });

  test("naming a direction this rail doesn't have changes nothing and says so", async () => {
    opening("/leglas?direction=Aurora");
    await mount({});

    expect(row("Table").getAttribute("aria-pressed")).toBe("true");
    expect(document.body.textContent).toContain("Aurora");
  });

  test("when only the second direction is here, it goes on the stage alone", async () => {
    opening("/leglas?direction=Aurora&compare=Menu");
    await mount({});

    expect(onStage()).toEqual(["Menu"]);
    expect(document.body.textContent).toContain("Aurora");
  });

  test("is not followed on somebody else's rail", async () => {
    opening("/leglas?direction=Menu");
    await mount({ viewer: VIEWER });

    expect(row("Table").getAttribute("aria-pressed")).toBe("true");
  });
});

describe("refreshing the page", () => {
  const refresh = async (props: Parameters<typeof mount>[0] = {}) => {
    await after(() => root.unmount());
    await mount(props);
  };

  afterEach(() => window.history.replaceState(null, "", "/"));

  test("stays on the direction and comparison that were open", async () => {
    await mount({});
    await after(() => click(row("Menu")));
    await refresh();

    expect(row("Menu").getAttribute("aria-pressed")).toBe("true");
    expect(onStage()).toEqual(["Menu"]);

    await after(() => key("c"));
    const pair = onStage();
    expect(pair).toHaveLength(2);
    await refresh();
    expect(onStage()).toEqual(pair);

    await after(() => key("c"));
    await refresh();
    expect(onStage()).toEqual(["Menu"]);
  });

  test("a new tab starts at the top, and a link still wins", async () => {
    await mount({});
    await after(() => click(row("Menu")));
    window.history.replaceState(null, "", "/leglas?direction=Olive");
    await refresh();
    expect(onStage()).toEqual(["Olive"]);

    await after(() => root.unmount());
    sessionStorage.clear();
    await mount({});
    expect(onStage()).toEqual(["Table"]);
  });

  test("falls back to the first direction when the open one is gone", async () => {
    await mount({});
    await after(() => click(row("Menu")));
    await refresh({ previews: PREVIEWS.filter((preview) => preview.title !== "Menu") });

    expect(onStage()).toEqual(["Table"]);
  });

  test("opens the direction alone when its comparison was hidden in another tab", async () => {
    await mount({});
    await after(() => click(row("Menu")));
    await after(() => key("c"));
    expect(onStage()).toEqual(["Menu", "Table"]);
    await after(() => root.unmount());
    localStorage.setItem("leglas:a-project", JSON.stringify({ hidden: ["Table"] }));
    await mount({});

    expect(onStage()).toEqual(["Menu"]);
  });

  test("opens the first direction when the open one was removed from the list", async () => {
    await mount({});
    await after(() => click(row("Menu")));
    await after(() => root.unmount());
    localStorage.setItem("leglas:a-project", JSON.stringify({ hidden: ["Menu"] }));
    await mount({});

    expect(onStage()).toEqual(["Table"]);
  });

  test("works for owners and viewers when the browser blocks session storage", async () => {
    const blocked = () => {
      throw new DOMException("blocked", "SecurityError");
    };

    vi.stubGlobal("sessionStorage", { getItem: blocked, setItem: blocked, removeItem: blocked });

    for (const viewer of [undefined, VIEWER]) {
      await mount(viewer === undefined ? {} : { viewer });
      await after(() => click(row("Menu")));
      expect(onStage()).toEqual(["Menu"]);

      if (viewer === undefined) await after(() => root.unmount());
    }
  });

  test("keeps a viewer on the direction they were looking at", async () => {
    await mount({ viewer: VIEWER });
    await after(() => click(row("Menu")));
    await refresh({ viewer: VIEWER });

    expect(row("Menu").getAttribute("aria-pressed")).toBe("true");
  });
});

describe("the keys", () => {
  const commands = () =>
    after(() =>
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "p", ctrlKey: true, shiftKey: true, bubbles: true }),
      ),
    );

  test("commands wrap, filter misses and work from Tools without stealing search", async () => {
    await mount({});
    await after(() => key("t"));
    await after(() => click(find('[aria-label="Commands"]')));
    const input = find<HTMLInputElement>('input[aria-label="Find a command or direction"]');

    const arrow = (k: string) =>
      after(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })));

    await arrow("ArrowUp");
    expect(find('[role="option"][aria-selected="true"]').textContent).toContain("Decision history");
    await arrow("ArrowDown");
    await after(() => type(input, "no matches here"));
    expect(document.body.textContent).toContain("No matching commands");
    await after(() => type(input, "side by side"));
    await arrow("Enter");
    expect(onStage()).toEqual(["Table", "Menu"]);
    await commands();
    await after(() => click(find('[role="option"][aria-label="Show one direction"]')));
    expect(onStage()).toEqual(["Table"]);
  });
  test("the owner can preview the active guest link with its limited scope", async () => {
    const grant = {
      id: "one",
      name: "Review",
      url: null,
      localUrl: "http://localhost:5000/review",
      expiresAt: Date.now() + 3600000,
      viewers: 1,
    };

    await mount({
      reads: {
        share: {
          tunnels: [],
          share: {
            scope: "direction",
            titles: ["Table"],
            layout: {
              order: ["Table"],
              renames: {},
              collapsedFamilies: [],
              compare: null,
              viewport: null,
            },
            id: "s",
            startedAt: Date.now(),
            tunnel: { status: "none" },
            reach: "listed",
            routes: ["/"],
            refused: ["/photos/cover.png"],
            grants: [grant],
          },
        },
      },
    });
    await after(() => click(find('button[aria-label^="Sharing."]')));
    const guest = find<HTMLAnchorElement>('a[aria-label^="Preview as guest"]');
    expect(guest.href).toBe(grant.localUrl);
    expect(guest.target).toBe("_blank");
    expect(document.body.textContent).toContain("/photos/cover.png");
  });
  test("a listed share on stage excludes the other held direction's assets", async () => {
    const sent = await mount({});
    await commands();
    await after(() => click(button("Hold comparison pair")));

    for (const title of ["Table", "Menu"]) {
      const frame = find<HTMLIFrameElement>('iframe[data-preview="' + title + '"]');
      Object.defineProperty(frame, "contentWindow", {
        configurable: true,
        value: {
          performance: {
            getEntriesByType: () => [{ name: location.origin + "/" + title + ".js" }],
          },
        },
      });
    }

    await after(() => click(find('button[aria-label="Share"]')));

    const option = (text: string) =>
      must(
        [...document.querySelectorAll('[role="radio"]')].find((el) =>
          el.textContent?.startsWith(text),
        ),
        text,
      );

    expect(option("Only what you shared").textContent).toContain("2 files");
    await after(() => click(option("The direction on stage")));
    expect(option("Only what you shared").textContent).toContain("1 file ");
    await after(() => click(option("Only what you shared")));
    await after(() => click(button("Start on this machine")));
    expect(sent.find((s) => s.path === "/leglas/api/share")?.body).toMatchObject({
      titles: ["Table"],
      routes: ["/Table.js"],
      reach: "listed",
    });
  });
  test("decision history distinguishes a missing response from an empty log", async () => {
    const answers: Record<string, JsonValue> = {};
    await mount({ reads: answers });
    await commands();
    await after(() => click(button("Decision history")));
    expect(find('dialog [role="alert"]').textContent).toContain("Could not read decisions");
    await after(() => click(button("Close")));
    answers.decisions = { entries: [] };
    await commands();
    await after(() => click(button("Decision history")));
    expect(find("dialog").textContent).toContain("Keep a direction");
  });
  test("H and Commands bring back the same pair without discarding it", async () => {
    await mount({});
    await after(() => key("c"));
    await after(() => key("h"));
    await after(() => click(row("Counter")));
    await after(() => key("h"));
    expect(onStage()).toEqual(["Table", "Menu"]);
    await after(() => key("c"));
    await after(() => click(row("Olive")));
    await commands();
    await after(() => click(find('[role="option"][aria-label="Return to held pair"]')));
    expect(onStage()).toEqual(["Table", "Menu"]);
  });

  test("commands open a direction, hold two previews across switches and release them", async () => {
    await mount({});
    await commands();
    const field = find<HTMLInputElement>('input[aria-label="Find a command or direction"]');
    await after(() => type(field, "menu"));
    await after(() =>
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    expect(row("Menu").getAttribute("aria-pressed")).toBe("true");
    await commands();
    await after(() => click(button("Hold comparison pair")));
    const original = find('iframe[data-preview="Menu"]');
    await after(() => click(row("Table")));
    expect(find('iframe[data-preview="Menu"]')).toBe(original);
    await commands();
    await after(() => click(button("Release comparison pair")));
    expect(document.querySelector('iframe[data-preview="Menu"]')).toBeNull();
  });
  test("decision history is on demand, readable and absent for guests", async () => {
    await mount({
      reads: { decisions: { entries: [{ name: "Hero", markdown: "A calmer headline" }] } },
    });
    expect(reads).not.toContain("decisions");
    await commands();
    await after(() => click(button("Decision history")));
    await after(() => click(find("summary")));
    expect(document.body.textContent).toContain("A calmer headline");
    await after(() => click(button("Close")));
    await after(() => root.unmount());
    await mount({ viewer: VIEWER });
    await commands();
    expect(document.body.textContent).not.toContain("Decision history");
  });
  test("T opens the tools, and a typeface chosen there is the one the shell wears", async () => {
    await mount({});
    expect(tools().getAttribute("aria-hidden")).toBe("true");

    await after(() => key("t"));
    expect(tools().getAttribute("aria-hidden")).toBe("false");

    const outfit = [...tools().querySelectorAll("button")].find((b) => b.textContent === "Outfit");
    await after(() => click(must(outfit, "the Outfit button")));
    expect(outfit?.getAttribute("aria-pressed")).toBe("true");
    expect(find<HTMLElement>("main").style.fontFamily).toContain("--font-outfit");
  });

  test("? lists the keys and Escape puts the list away", async () => {
    await mount({});
    await after(() => key("?"));
    expect(find('dialog[aria-label="Keyboard shortcuts"]').textContent).toContain("Search");

    expect(document.activeElement?.textContent).toBe("Close");
    await after(() => key("Escape"));
    expect(document.querySelector('[aria-label="Keyboard shortcuts"]')).toBeNull();
  });
});

describe("asking for a change", () => {
  test("a lost reply retains the request ID until a retry is acknowledged", async () => {
    const ids: string[] = [];

    const open = async (reply?: JsonValue) => {
      await mount({});
      const request = fetch;
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) !== "/leglas/api/request") return request(input, init);
        ids.push(new Headers(init?.headers).get("idempotency-key") ?? "");

        if (!reply) throw new Error("Disconnected");

        return Response.json(reply);
      });

      return find<HTMLTextAreaElement>("textarea");
    };

    let field = await open({ ok: true, prompt: "Fallback", queued: false });
    await after(() => type(field, "Only once"));
    await submit();
    expect(field.value).toBe("Only once");
    expect(document.body.textContent).toContain("Could not queue the change");
    await after(() => root.unmount());
    field = await open();
    await submit();
    expect(field.value).toBe("Only once");
    await after(() => root.unmount());
    field = await open({ ok: true, replayed: true });
    await submit();
    expect(ids[0]).toBeTruthy();
    expect(ids).toEqual([ids[0], ids[0], ids[0]]);
    expect(field.value).toBe("");
    await after(() => type(field, "An intentional repeat"));
    await submit();
    expect(ids[3]).not.toBe(ids[0]);
  });

  test("restores uploaded references and blocks a send that would drop an interrupted upload", async () => {
    await mount({});
    const request = fetch;
    let uploads = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) !== "/leglas/api/references") return request(input, init);

      if (++uploads === 1)
        return Response.json({ ok: true, reference: { id: "kept", file: "kept.png" } });

      return new Promise<Response>(() => {});
    });
    await after(() => type(find("textarea"), "Use these pictures"));
    await after(() => {
      const files = new DataTransfer();

      for (const name of ["uploaded.png", "pending.png"])
        files.items.add(new File(["photo"], name, { type: "image/png" }));
      const input = find<HTMLInputElement>('form input[type="file"]');
      input.files = files.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await after(() => click(row("Menu")));
    expect(document.querySelector('button[aria-label="Remove uploaded.png"]')).toBeNull();
    await after(() => root.unmount());
    const sent = await mount({});
    await after(() => click(row("Table")));
    expect(document.body.textContent).toContain("Reattach image");
    await submit();
    expect(sent.some((entry) => entry.path.endsWith("/request"))).toBe(false);
    await after(() => click(find('button[aria-label="Remove pending.png"]')));
    await submit();
    expect(sent.find((entry) => entry.path.endsWith("/request"))?.body).toMatchObject({
      title: "Table",
      references: ["kept"],
    });
  });

  test("warns when a draft only survives in this tab and keeps it on a direction switch", async () => {
    await mount({});
    const field = find<HTMLTextAreaElement>("textarea");

    const storage = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("Quota exceeded");
    });

    await after(() => type(field, "Save this"));
    storage.mockRestore();
    expect(document.body.textContent).toContain("Copy your draft");
    await after(() => click(row("Menu")));
    expect(field.value).toBe("");
    await after(() => click(row("Table")));
    expect(field.value).toBe("Save this");
  });

  test("keeps separate drafts through a rename, reload and explicit move", async () => {
    await mount({});
    const field = () => find<HTMLTextAreaElement>("textarea");
    await after(() => type(field(), "Table only"));
    await after(() => click(row("Menu")));
    expect(field().value).toBe("");
    await after(() => type(field(), "Menu only"));
    await after(() => root.unmount());
    const prefs = JSON.parse(localStorage.getItem("leglas:a-project") ?? "{}");
    localStorage.setItem(
      "leglas:a-project",
      JSON.stringify({ ...prefs, renames: { Table: "Dinner" } }),
    );
    const sent = await mount({});
    expect(field().value).toBe("Menu only");
    await after(() => click(row("Table")));
    expect(field().value).toBe("Table only");
    const move = find<HTMLSelectElement>('select[aria-label="Move draft"]');
    expect([...move.options].find((option) => option.value === "Menu")?.disabled).toBe(true);
    await after(() => {
      move.value = "Counter";
      move.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onStage()).toEqual(["Counter"]);
    expect(field().value).toBe("Table only");
    await submit();
    expect(sent.find((entry) => entry.path.endsWith("/request"))?.body).toMatchObject({
      title: "Counter",
      intent: "Table only",
    });
    await after(() => click(row("Menu")));
    expect(field().value).toBe("Menu only");
    await after(() => click(row("Table")));
    expect(field().value).toBe("");
  });

  test("the first suggestion is an editable variant, never an automatic request or a draft overwrite", async () => {
    const original: Preview = { title: "App", url: "/", tags: [] };
    const sent = await mount({ previews: [original] });
    const field = find<HTMLTextAreaElement>("textarea");
    await after(() => click(button("Simplify the layout")));
    expect(document.activeElement).toBe(field);
    expect(field.value).toMatch(/space/);
    expect(sent.some((entry) => entry.path.endsWith("/request"))).toBe(false);
    await after(() => type(field, "Keep the menu visible"));
    expect(document.querySelector('[aria-label="Start a comparison"]')).toBeNull();
    await submit();
    expect(sent.find((entry) => entry.path.endsWith("/request"))?.body).toMatchObject({
      title: "App",
      mode: "variant",
      intent: "Keep the menu visible",
    });
    await after(() =>
      root.render(
        <Shell
          project="a-project"
          previews={[
            original,
            { title: "Air", url: "/?layout=air", basedOn: "App", local: true, tags: [] },
          ]}
          onSessionEnded={() => {}}
        />,
      ),
    );
    expect(onStage()).toEqual(["App"]);
    await after(() => click(row("Air")));
    await after(() => click(button("Compare side by side")));
    expect(onStage()).toEqual(["Air", "App"]);
    expect(document.querySelector('[aria-label="Start a comparison"]')).toBeNull();
  });

  test("what is typed is what is queued, as a variant of the direction on the stage or in place", async () => {
    const sent = await mount({});
    const send = () => find<HTMLButtonElement>('button[type="submit"]');
    expect(send().disabled).toBe(true);

    await after(() => type(find("textarea"), "make the headline warmer"));
    expect(send().disabled).toBe(false);

    await submit();

    expect(sent.filter((entry) => entry.path.endsWith("/api/request"))).toEqual([
      {
        path: "/leglas/api/request",
        body: { title: "Table", intent: "make the headline warmer", mode: "variant" },
      },
    ]);
    expect(find<HTMLTextAreaElement>("textarea").value).toBe("");
    expect(document.body.textContent).toContain("Asked for a change to Table");

    await after(() => click(find('form button[aria-label^="This change makes a new variant"]')));
    await after(() => type(find("textarea"), "fix the typo"));
    await submit();

    expect(sent.filter((entry) => entry.path.endsWith("/api/request"))[1]?.body).toMatchObject({
      intent: "fix the typo",
      mode: "replace",
    });
  });

  test("a change that is waiting says so above the composer", async () => {
    await mount({ requests: [{ id: "r1", title: "Menu", status: "queued", mode: "variant" }] });

    const card = find('aside [role="status"]');
    expect(card.textContent).toContain("Change queued");
    expect(card.textContent).toContain("your agent picks it up next");
  });

  test("the picker lists the agents on the machine, and choosing one saves it", async () => {
    const sent = await mount({});
    const trigger = find<HTMLElement>('form button[aria-haspopup="dialog"]');
    expect(trigger.textContent).toContain("Claude");

    await after(() => click(trigger));
    const menu = find('[role="dialog"][aria-label="Who runs your changes"]');
    expect(menu.getAttribute("aria-hidden")).toBe("false");
    const options = [...menu.querySelectorAll("button")].map((b) => b.textContent?.trim());
    expect(options).toContain("Codex");
    expect(options.join(" ")).not.toContain("Absent");

    const codex = [...menu.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Codex"),
    );

    await after(() => click(must(codex, "the Codex button")), 900);
    expect(sent).toContainEqual({ path: "/leglas/api/agent", body: { agent: "codex" } });
  });
});

describe("building directions", () => {
  const HEROES: Preview[] = [
    { title: "Table", url: "/?v-hero=table", note: "The plate fills the frame.", tags: ["Hero"] },
    { title: "Ledger", url: "/?v-hero=hero-ledger", note: "Ruled lines.", tags: [] },
    { title: "Pantry", url: "/?v-hero=hero-pantry", note: "What you have.", tags: [] },
  ];

  const slot = (title: string, state: string, failure: JsonValue = null) => ({
    key: `hero-${title.toLowerCase()}`,
    title,
    idea: `${title}, the idea.`,
    file: `src/heroes/hero-${title.toLowerCase()}.tsx`,
    state,
    startedAt: 1_789_999_990_000,
    endedAt: null,
    failure,
    fixed: false,
    activity: null,
  });

  const JOB = {
    id: "gen-1",
    surface: "hero",
    brief: "Dinner in thirty minutes",
    count: 2,
    state: "building",
    startedAt: 1_789_999_990_000,
    plannedAt: 1_789_999_995_000,
    endedAt: null,
    error: null,
    slots: [
      slot("Ledger", "building"),
      slot("Pantry", "failed", {
        code: "provider-overloaded",
        message: "Claude's provider was overloaded and gave up.",
      }),
    ],
    basedOn: null,
    agent: "claude",
  };

  const DONE = {
    ...JOB,
    state: "done",
    endedAt: 1_789_999_999_000,
    slots: [slot("Ledger", "ready"), slot("Pantry", "ready")],
  };

  const switchedOn = () =>
    localStorage.setItem("leglas:a-project", JSON.stringify({ buildDirections: true }));

  const withJobs = async (jobs: JsonValue[], more: Parameters<typeof mount>[0] = {}) => {
    switchedOn();
    const reads = { ...more.reads, generate: { ok: true, jobs } };
    const sent = await mount({ previews: HEROES, ...more, reads });

    const list = (next: JsonValue[]) => {
      reads.generate = { ok: true, jobs: next };
    };

    return { sent, list };
  };

  const openBrief = () => after(() => click(find('[aria-label="Build a set of new directions"]')));

  const moreLike = () =>
    [...document.querySelectorAll("button")].find((button) =>
      button.textContent?.startsWith("More like "),
    );

  test("switched off, the rail offers no way to build them", async () => {
    await mount({ previews: HEROES, reads: { generate: { ok: true, jobs: [JOB] } } });

    expect(document.querySelector('[aria-label="Build a set of new directions"]')).toBeNull();
    expect(document.querySelector('[aria-label="Build progress"]')).toBeNull();
    expect(row("Ledger").closest("li")?.textContent).not.toContain("Building");
  });

  test("the + takes a brief and asks for the set, then the composer goes back to changes", async () => {
    const { sent } = await withJobs([]);

    await openBrief();
    expect(find<HTMLTextAreaElement>("textarea").placeholder).toBe("What should they explore?");
    expect(document.body.textContent).toContain("New hero directions");

    await after(() => type(find("textarea"), "Dinner in thirty minutes"));
    await after(() => click(find('[aria-label="One direction more"]')));
    expect(find<HTMLButtonElement>('button[type="submit"]').textContent).toBe(
      "Build 4 with Claude",
    );

    await submit();

    expect(sent.filter((entry) => entry.path === "/leglas/api/generate")).toEqual([
      {
        path: "/leglas/api/generate",
        body: { progressive: true, surface: "hero", brief: "Dinner in thirty minutes", count: 4 },
      },
    ]);
    expect(find<HTMLTextAreaElement>("textarea").placeholder).toBe("Change Table…");
  });

  test("the brief can ask for more like the direction on the stage, with nothing typed", async () => {
    const { sent, list } = await withJobs([]);

    await openBrief();
    const like = must(moreLike(), "the more like chip");
    expect(like.textContent).toBe("More like Table");
    expect(like.getAttribute("aria-pressed")).toBe("false");
    expect(find<HTMLButtonElement>('button[type="submit"]').disabled).toBe(true);

    await after(() => click(like));
    expect(like.getAttribute("aria-pressed")).toBe("true");
    expect(document.body.textContent).toContain("Variations of Table");
    expect(document.body.textContent).not.toContain("New hero directions");
    expect(find<HTMLTextAreaElement>("textarea").placeholder).toBe(
      "What should they vary? Optional",
    );
    expect(find<HTMLButtonElement>('button[type="submit"]').disabled).toBe(false);

    list([
      {
        ...JOB,
        id: "gen-new",
        brief: "",
        count: 3,
        state: "planning",
        slots: [],
        basedOn: "Table",
      },
    ]);
    await submit();

    expect(sent.filter((entry) => entry.path === "/leglas/api/generate")).toEqual([
      {
        path: "/leglas/api/generate",
        body: { progressive: true, surface: "hero", brief: "", count: 3, basedOn: "Table" },
      },
    ]);
    expect(document.body.textContent).toContain("Planning 3 variations of Table…");
    expect(document.body.textContent).not.toContain("“”");
  });

  test("a direction still being built has nothing to vary yet", async () => {
    await withJobs([JOB]);
    await after(() => click(row("Ledger")));

    await openBrief();
    expect(document.body.textContent).toContain("New hero directions");
    expect(moreLike()).toBeUndefined();
  });

  test("each direction says how it is going, on its row and on the stage", async () => {
    const { sent } = await withJobs([JOB]);

    expect(row("Ledger").closest("li")?.textContent).toContain("Building");
    expect(row("Pantry").closest("li")?.textContent).toContain("Failed");
    expect(find('section[aria-label="Build progress"] [role="status"]').textContent).toBe(
      "Building 2 hero directions",
    );

    await after(() => click(row("Pantry")));
    expect(document.body.textContent).toContain("Pantry didn’t build");
    expect(document.body.textContent).toContain("Claude's provider was overloaded and gave up.");

    await after(() => click(button("Try a new idea")));
    expect(sent.filter((entry) => entry.path.startsWith("/leglas/api/generate/"))).toEqual([
      { path: "/leglas/api/generate/replace", body: { id: "gen-1", slot: "hero-pantry" } },
    ]);
  });

  test("an automatic stop names its cause on the stage", async () => {
    const failure = { code: "same-failure", message: "Two builds reported provider overload." };
    await withJobs([
      { ...DONE, slots: [slot("Ledger", "ready"), slot("Pantry", "stopped", failure)] },
    ]);
    await after(() => click(row("Pantry")));
    expect(document.body.textContent).toContain(failure.message);
    expect(button("Build it")).toBeTruthy();
  });

  test("a new idea under a new title keeps the stage on that direction", async () => {
    const { list } = await withJobs([JOB]);
    await after(() => click(row("Pantry")));

    list([
      {
        ...JOB,
        slots: [
          slot("Ledger", "building"),
          { ...slot("Pantry", "building"), title: "Market", idea: "A market stall at dusk." },
        ],
      },
    ]);

    const next = HEROES.map((preview) =>
      preview.title === "Pantry" ? { ...preview, title: "Market" } : preview,
    );

    await act(async () => {
      root.render(
        <Shell
          onSessionEnded={() => {}}
          previews={next}
          project="a-project"
          scanPreviews={false}
          viewer={undefined}
        />,
      );
      await vi.advanceTimersByTimeAsync(16_000);
    });

    expect(row("Market").getAttribute("aria-pressed")).toBe("true");
    expect(document.body.textContent).toContain("A market stall at dusk.");
  });

  test("an older set that is running again leads the card and holds the brief", async () => {
    const newer = {
      ...JOB,
      id: "gen-2",
      state: "done",
      endedAt: 1_789_999_999_000,
      slots: [slot("Ledger", "ready")],
    };

    await withJobs([JOB, newer]);

    expect(find('section[aria-label="Build progress"] [role="status"]').textContent).toBe(
      "Building 2 hero directions",
    );

    await openBrief();
    expect(document.querySelector('form button[type="submit"]')).toBeNull();
    expect(document.body.textContent).toContain("A set is being built. Wait for it, or stop it.");
  });

  test("a dismissed card comes back when its set runs again", async () => {
    const done = {
      ...DONE,
      slots: [
        slot("Ledger", "ready"),
        slot("Pantry", "failed", { code: "agent-error", message: "It went wrong." }),
      ],
    };

    const { list } = await withJobs([done]);

    expect(onStage()).toEqual(["Table"]);
    await after(() => click(button("Open Ledger")));
    expect(onStage()).toEqual(["Ledger"]);

    await after(() => click(find('[aria-label="Dismiss this set\'s summary"]')));
    expect(document.body.textContent).not.toContain("1 of 2 ready");

    list([
      {
        ...done,
        state: "building",
        endedAt: null,
        slots: [slot("Ledger", "ready"), slot("Pantry", "building")],
      },
    ]);
    await after(() => undefined, 61_000);
    expect(document.body.textContent).toContain("Building 2 hero directions");
  });

  const startOnCanvas = async (count = 2) => {
    const { list } = await withJobs([]);
    const planning = { ...JOB, count, id: "gen-new", state: "planning", slots: [] };

    await openBrief();

    for (let i = count; i < 3; i++) {
      await after(() => click(find('[aria-label="One direction fewer"]')));
    }

    await after(() => type(find("textarea"), "Make dinner easier"));
    list([planning]);
    await submit();

    return list;
  };

  test("a single result is ready for edits on its own without another click", async () => {
    const list = await startOnCanvas(1);

    list([{ ...DONE, id: "gen-new", count: 1, slots: [slot("Ledger", "ready")] }]);
    await after(() => undefined, 16_000);
    expect(onStage()).toEqual(["Ledger"]);
    expect(find<HTMLTextAreaElement>("textarea").placeholder).toBe("Change Ledger…");
  });

  const draftLoaded = (title: string) => {
    const frame = find<HTMLIFrameElement>(`iframe[data-preview="${title}"]`);

    Object.defineProperty(frame, "contentWindow", { configurable: true, value: window });
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: window.location.origin,
        source: window,
        data: { type: "leglas:preview-ready" },
      }),
    );
  };

  const canvasStatus = () =>
    Array.from(document.querySelectorAll('[role="status"][aria-label^="Build status"]'), (el) => [
      el.getAttribute("aria-label"),
      el.textContent,
    ]);

  test("the outline grows in one inert document and stays until the saved page paints", async () => {
    const list = await startOnCanvas(1);

    const writing: Record<string, string | number>[] = [
      { parent: -1, tag: "main", id: "menu" },
      { parent: 0, tag: "style", text: ".title { font-size: 42px }" },
      { parent: 0, tag: "h1", className: "title" },
      { parent: 2, tag: "#text", text: "Food &amp; drink" },
    ];

    const update = (draft = false) =>
      list([
        {
          ...JOB,
          id: "gen-new",
          count: 1,
          slots: [{ ...slot("Ledger", "building"), writing: [...writing], draft }],
        },
      ]);

    update();
    await after(() => undefined, 16_000);
    const preview = find<HTMLIFrameElement>('iframe[data-writing="Ledger"]');
    const doc = preview.contentDocument!;
    const title = doc.querySelector("h1");
    expect(title?.textContent).toBe("Food & drink");
    expect(canvasStatus()).toEqual([["Build status for Ledger", "Building"]]);
    expect(preview.sandbox.contains("allow-scripts")).toBe(false);
    expect(doc.body.hasAttribute("inert")).toBe(true);
    expect(document.querySelector('iframe[data-preview="Ledger"]')).toBeNull();

    writing.push(
      { parent: 0, tag: "button" },
      { parent: 4, tag: "#text", text: "Save" },
      { parent: 0, tag: "img", image: "/pasta.jpg", css: "width:300px" },
    );
    update();
    await after(() => undefined, 16_000);
    expect(doc.querySelector("h1")).toBe(title);
    expect(doc.querySelector("button")?.textContent).toBe("Save");
    expect(doc.querySelector("img")?.style.width).toBe("300px");
    update(true);
    await after(() => undefined, 16_000);
    const frame = find<HTMLIFrameElement>('iframe[data-preview="Ledger"]');
    expect(preview.isConnected).toBe(true);
    const page = document.implementation.createHTMLDocument();
    Object.defineProperty(frame, "contentDocument", { value: page });
    await after(() => draftLoaded("Ledger"));
    expect(preview.isConnected).toBe(true);
    await after(() => {
      page.body.textContent = "Food & drink";
    });
    expect(preview.isConnected).toBe(false);
    expect(canvasStatus()).toEqual([["Build status for Ledger", "Building"]]);
    expect(onStage()).toEqual(["Ledger"]);
  });

  test("two outlines share the selected viewport and a failed stream leaves its neighbor intact", async () => {
    const measure = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 0, 900, 720));

    try {
      const list = await startOnCanvas();

      const stream = (title: string) => ({
        ...slot(title, "building"),
        writing: [
          { tag: "h1", parent: -1 },
          { tag: "#text", parent: 0, text: title },
        ],
      });

      list([{ ...JOB, id: "gen-new", slots: [stream("Ledger"), stream("Pantry")] }]);
      await after(() => undefined, 16_000);
      const left = find<HTMLIFrameElement>('iframe[data-writing="Ledger"]');
      const right = find<HTMLIFrameElement>('iframe[data-writing="Pantry"]');

      expect(left.contentDocument?.querySelector("h1")?.textContent).toBe("Ledger");
      expect(right.contentDocument?.querySelector("h1")?.textContent).toBe("Pantry");
      await after(() => key("t"));
      await after(() => click(button("1440")));
      await after(() => key("Escape"));

      for (const view of [left, right]) {
        expect(view.parentElement?.style.width).toBe("1440px");
        expect(view.parentElement?.style.transform).toMatch(/^scale\(0\./);
      }

      list([
        {
          ...JOB,
          id: "gen-new",
          slots: [
            slot("Ledger", "failed", { code: "agent-error", message: "Build failed" }),
            stream("Pantry"),
          ],
        },
      ]);
      await after(() => undefined, 16_000);
      expect(left.isConnected).toBe(false);
      expect(canvasStatus()).toEqual([["Build status for Pantry", "Building"]]);
      expect(right.isConnected).toBe(true);
      expect(right.contentDocument?.querySelector("h1")?.textContent).toBe("Pantry");
      await after(() => key("Escape"));
      expect(onStage()).toEqual(["Table"]);
    } finally {
      measure.mockRestore();
    }
  });

  test("the original stays until a real draft can open and edits keep its document", async () => {
    const list = await startOnCanvas();

    expect(onStage()).toEqual(["Table"]);
    expect(canvasStatus()).toEqual([["Build status", "Planning"]]);
    list([{ ...JOB, id: "gen-new" }]);
    await after(() => undefined, 16_000);
    expect(onStage()).toEqual(["Table"]);
    expect(document.querySelector('iframe[data-preview="Ledger"]')).toBeNull();

    list([
      {
        ...JOB,
        id: "gen-new",
        slots: [slot("Ledger", "building"), { ...slot("Pantry", "building"), draft: true }],
      },
    ]);
    await after(() => undefined, 16_000);
    expect(onStage()).toEqual(["Table"]);
    await after(() => draftLoaded("Pantry"));
    expect(onStage()).toEqual(["Pantry"]);
    expect(canvasStatus()).toEqual([["Build status for Pantry", "Building"]]);
    expect(row("Table").getAttribute("aria-pressed")).toBe("false");
    expect(row("Pantry").getAttribute("aria-pressed")).toBe("true");
    const first = find('iframe[data-preview="Pantry"]');

    list([
      {
        ...JOB,
        id: "gen-new",
        slots: [slot("Ledger", "ready"), { ...slot("Pantry", "checking"), draft: true }],
      },
    ]);
    await after(() => undefined, 16_000);
    expect(onStage()).toEqual(["Ledger", "Pantry"]);
    expect(find('iframe[data-preview="Pantry"]')).toBe(first);
    expect(canvasStatus()).toEqual([["Build status for Pantry", "Checking"]]);

    list([{ ...DONE, id: "gen-new" }]);
    await after(() => undefined, 16_000);
    expect(onStage()).toEqual(["Ledger", "Pantry"]);
    expect(find('iframe[data-preview="Pantry"]')).toBe(first);

    expect(canvasStatus()).toEqual([]);
    await after(() => key("Escape"));
    expect(onStage()).toEqual(["Table"]);
  });

  test("leaving during planning prevents the draft from taking over", async () => {
    const list = await startOnCanvas();

    await after(() => click(row("Table")));
    list([
      {
        ...JOB,
        id: "gen-new",
        slots: [{ ...slot("Ledger", "building"), draft: true }, slot("Pantry", "building")],
      },
    ]);
    await after(() => undefined, 16_000);
    expect(onStage()).toEqual(["Table"]);
    expect(canvasStatus()).toEqual([]);
    await after(() => click(button("View build")));
    await after(() => draftLoaded("Ledger"));
    expect(onStage()).toEqual(["Ledger"]);
    await after(() => click(button("Back")));
    list([{ ...DONE, id: "gen-new" }]);
    await after(() => undefined, 16_000);
    expect(onStage()).toEqual(["Table"]);
  });

  test("a rejected build leaves the original canvas and the brief intact", async () => {
    await withJobs([]);
    await openBrief();
    await after(() => type(find("textarea"), "Keep the dinner photos"));
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("The build could not start."));
    await submit();

    expect(document.body.textContent).toContain("The build could not start.");
    expect(onStage()).toEqual(["Table"]);
    expect(find<HTMLTextAreaElement>("textarea").value).toBe("Keep the dinner photos");
  });

  test("a failed plan can be edited without sending it or losing a change draft", async () => {
    const { sent } = await withJobs([
      {
        ...DONE,
        state: "failed",
        slots: [],
        plannedAt: null,
        error: "Could not plan.",
        count: 4,
        basedOn: "Table",
      },
    ]);

    await after(() => type(find("textarea"), "Warm up the colors"));
    await after(() => click(button("Edit brief")));
    expect(find<HTMLTextAreaElement>("textarea").value).toBe("Dinner in thirty minutes");
    expect(sent.filter((entry) => entry.path === "/leglas/api/generate")).toEqual([]);

    await submit();
    expect(sent.filter((entry) => entry.path === "/leglas/api/generate")).toEqual([
      {
        path: "/leglas/api/generate",
        body: {
          progressive: true,
          surface: "hero",
          brief: "Dinner in thirty minutes",
          count: 4,
          basedOn: "Table",
        },
      },
    ]);
    expect(find<HTMLTextAreaElement>("textarea").value).toBe("Warm up the colors");
  });

  test("a stopped plan cannot overwrite a newer brief after it is tucked away", async () => {
    await withJobs([{ ...DONE, slots: [], state: "stopped", plannedAt: null }]);
    await after(() => click(button("Edit brief")));
    await after(() => type(find("textarea"), "An entirely new direction"));
    await openBrief();
    expect(document.querySelector('[aria-label="Build progress"]')?.textContent).not.toContain(
      "Edit brief",
    );
    await openBrief();
    expect(find<HTMLTextAreaElement>("textarea").value).toBe("An entirely new direction");
  });

  test("a reused title offers no retry for the old file", async () => {
    const { sent } = await withJobs(
      [{ ...DONE, slots: [slot("Ledger", "stopped"), slot("Pantry", "failed")] }],
      {
        previews: HEROES.map((p) =>
          p.title === "Pantry" ? { ...p, url: "/?v-hero=replacement" } : p,
        ),
      },
    );

    expect(document.querySelector('[aria-label="Retry Pantry"]')).toBeNull();
    await after(() => click(find('[aria-label="Retry Ledger"]')));
    expect(sent.filter((entry) => entry.path === "/leglas/api/generate/retry")).toEqual([
      { path: "/leglas/api/generate/retry", body: { id: "gen-1", slot: "hero-ledger" } },
    ]);
  });

  test("a retry is sent once while the set catches up", async () => {
    const { sent } = await withJobs([JOB]);
    const retry = () => find<HTMLButtonElement>('[aria-label="Build the Pantry direction again"]');

    await after(() => click(find('[aria-label="Retry Pantry"]')));
    await after(() => click(retry()));

    expect(sent.filter((entry) => entry.path === "/leglas/api/generate/retry")).toEqual([
      { path: "/leglas/api/generate/retry", body: { id: "gen-1", slot: "hero-pantry" } },
    ]);
    expect(retry().disabled).toBe(true);
  });

  test("nothing reads the sets when the switch is off, or for somebody else's rail", async () => {
    await mount({ previews: HEROES, reads: { generate: { ok: true, jobs: [JOB] } } });
    await after(() => click(row("Pantry")));
    expect(reads).not.toContain("generate");
    expect(document.body.textContent).not.toContain("didn’t build");

    await act(async () => root.unmount());
    await withJobs([JOB], { viewer: VIEWER });
    await after(() => undefined, 61_000);
    expect(reads).not.toContain("generate");
  });

  test("a set dismissed and then retried shows its new result, not the newest set's", async () => {
    const failed = slot("Pantry", "failed", { code: "agent-error", message: "It went wrong." });

    const older = {
      ...JOB,
      state: "done",
      endedAt: 1_789_999_995_000,
      slots: [slot("Ledger", "ready"), failed],
    };

    const newer = {
      ...JOB,
      id: "gen-2",
      count: 1,
      state: "done",
      endedAt: 1_789_999_990_000,
      slots: [slot("Menu", "ready")],
    };

    const { list } = await withJobs([older, newer]);

    expect(document.body.textContent).toContain("1 of 2 ready. Pantry failed");
    await after(() => click(find('[aria-label="Dismiss this set\'s summary"]')));

    list([
      {
        ...older,
        state: "building",
        endedAt: null,
        slots: [slot("Ledger", "ready"), slot("Pantry", "building")],
      },
      newer,
    ]);
    await after(() => undefined, 61_000);
    expect(document.body.textContent).toContain("Building 2 hero directions");

    list([
      {
        ...older,
        endedAt: 1_790_000_070_000,
        slots: [slot("Ledger", "ready"), slot("Pantry", "ready")],
      },
      newer,
    ]);
    await after(() => undefined, 16_000);
    expect(document.body.textContent).toContain("2 hero directions ready");
  });

  test("only a new set brings its first row into view, never a retry on an older one", async () => {
    const scrolled = vi.spyOn(Element.prototype, "scrollIntoView");
    const { list } = await withJobs([JOB]);
    expect(scrolled).not.toHaveBeenCalled();

    const ended = { ...JOB, state: "done", endedAt: 1_790_000_010_000 };
    const fresh = { ...JOB, id: "gen-3", state: "planning", slots: [] };
    list([ended, fresh]);
    await after(() => undefined, 16_000);
    list([ended, { ...fresh, state: "building", slots: [slot("Ledger", "building")] }]);
    await after(() => undefined, 16_000);
    expect(scrolled).toHaveBeenCalledTimes(1);
    scrolled.mockRestore();
  });

  test("the card counts only the finished directions still on the rail", async () => {
    await withJobs([{ ...DONE, slots: [...DONE.slots, slot("Chalk", "ready")] }]);

    expect([...document.querySelectorAll("button")].map((button) => button.textContent)).toContain(
      "Compare all 2",
    );
  });

  test("comparing just the finished directions keeps the missing one's retry in reach", async () => {
    const { sent } = await withJobs([
      { ...DONE, count: 3, slots: [...DONE.slots, { ...slot("Table", "failed"), key: "table" }] },
    ]);

    await after(() => click(button("Compare all 2")));
    expect(onStage()).toEqual(["Ledger", "Pantry"]);
    await after(() => click(find('[aria-label="Retry Table"]')));
    expect(sent.filter((entry) => entry.path === "/leglas/api/generate/retry")).toEqual([
      { path: "/leglas/api/generate/retry", body: { id: "gen-1", slot: "table" } },
    ]);
  });

  describe("a set shown whole", () => {
    const shownWhole = () => document.querySelectorAll('button[aria-label$="on its own"]').length;

    const whole = async (typed = ""): Promise<Sent[]> => {
      const { sent } = await withJobs([DONE]);

      if (typed !== "") await after(() => type(find("textarea"), typed));

      await after(() => click(button("Compare all 2")));
      expect(shownWhole()).toBe(2);

      return sent;
    };

    test("goes on the stage from a finished set's card, and each name opens its direction", async () => {
      await whole();

      expect(
        [...document.querySelectorAll('button[aria-label$="on its own"]')].map((button) =>
          button.getAttribute("aria-label"),
        ),
      ).toEqual(["Open Ledger on its own", "Open Pantry on its own"]);

      await after(() => click(find('[aria-label="Open Pantry on its own"]')));
      expect(shownWhole()).toBe(0);
      expect(row("Pantry").getAttribute("aria-pressed")).toBe("true");
    });

    test("takes no change for a direction that is off the stage, and offers no variations of it", async () => {
      const sent = await whole("Make it warmer");
      const field = find<HTMLTextAreaElement>("textarea");

      expect(field.disabled).toBe(true);
      expect(field.placeholder).toBe("Open one of them to ask for a change");

      await submit(450);
      expect(sent.filter((entry) => entry.path === "/leglas/api/request")).toEqual([]);

      await openBrief();
      expect(moreLike()).toBeUndefined();
    });

    test("gives way to comparing two when a row's compare is pressed", async () => {
      await whole();

      await after(() => click(find('li[data-title="Pantry"] button[aria-pressed]')));
      expect(shownWhole()).toBe(0);
      expect(document.querySelectorAll("iframe")).toHaveLength(2);
      expect(onStage()).toEqual(["Table", "Pantry"]);
    });

    test("ends when any row is picked, the one it was opened from included, and stays ended", async () => {
      await whole();

      await after(() => click(row("Table")));
      expect(shownWhole()).toBe(0);

      await after(() => click(button("Compare all 2")));
      expect(shownWhole()).toBe(2);
      await after(() => click(row("Ledger")));
      await after(() => click(row("Table")));
      expect(shownWhole()).toBe(0);
    });

    test("stays while Escape is taken by a modal or the search field", async () => {
      await whole();

      const connect = [...document.querySelectorAll("button")].find((button) =>
        button.textContent?.includes("Connect agent via MCP"),
      );

      await after(() => click(must(connect, "the MCP connect button")));
      expect(document.activeElement?.closest("dialog")).not.toBeNull();
      await after(() => key("Escape"));
      expect(shownWhole()).toBe(2);

      await after(() => find<HTMLInputElement>('input[placeholder="Search directions…"]').focus());
      await after(() => key("Escape"));
      expect(shownWhole()).toBe(2);
    });

    test("stays while Escape closes a popover over it", async () => {
      await whole();
      await after(() => key("t"));
      expect(tools().getAttribute("aria-hidden")).toBe("false");

      await after(() => key("Escape"));
      expect(tools().getAttribute("aria-hidden")).toBe("true");
      expect(shownWhole()).toBe(2);

      await after(() => key("Escape"));
      expect(shownWhole()).toBe(0);
    });
  });

  test("a fix run's step shows while the page is checked, and otherwise the page is being opened", async () => {
    const checking = (activity: string | null) => ({
      ...JOB,
      slots: [{ ...slot("Ledger", "checking"), activity }],
    });

    const { list } = await withJobs([checking(null)]);
    await after(() => click(row("Ledger")));
    expect(document.body.textContent).toContain("opening the page");

    list([checking("editing src/heroes/hero-ledger.tsx")]);
    await after(() => undefined, 16_000);
    expect(document.body.textContent).toContain("editing src/heroes/hero-ledger.tsx");
    expect(document.body.textContent).not.toContain("opening the page");
  });

  test("a direction being built says what its build is doing", async () => {
    await withJobs([
      {
        ...JOB,
        slots: [{ ...slot("Ledger", "building"), activity: "editing src/heroes/hero-ledger.tsx" }],
      },
    ]);

    await after(() => click(row("Ledger")));
    expect(document.body.textContent).toContain("editing src/heroes/hero-ledger.tsx");
    expect(document.body.textContent).toContain("usually a minute or two");
  });

  test("with more than one surface, the brief can build for another", async () => {
    const { sent } = await withJobs([], {
      previews: [...HEROES, { title: "Plans", url: "/pricing?v-pricing=plans", tags: [] }],
    });

    await openBrief();

    const picker = find<HTMLSelectElement>(
      'select[aria-label="The surface to build directions for"]',
    );

    expect([...picker.options].map((option) => option.value)).toEqual(["hero", "pricing"]);

    await after(() => {
      picker.value = "pricing";
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await after(() => type(find("textarea"), "Plans that feel fair"));
    await submit();

    expect(sent.filter((entry) => entry.path === "/leglas/api/generate")).toEqual([
      {
        path: "/leglas/api/generate",
        body: { progressive: true, surface: "pricing", brief: "Plans that feel fair", count: 3 },
      },
    ]);
  });

  test("with Codex chosen, the brief builds with Codex and its set says so", async () => {
    const { sent, list } = await withJobs([], {
      reads: { agents: { ...AGENTS, choice: "codex" } },
    });

    await openBrief();
    expect(find<HTMLButtonElement>('button[type="submit"]').textContent).toBe("Build 3 with Codex");
    expect(document.body.textContent).toContain(
      "Runs on your Codex plan. Usually two or three minutes.",
    );

    await after(() => type(find("textarea"), "Dinner in thirty minutes"));
    list([{ ...JOB, agent: "codex", slots: [slot("Ledger", "building")] }]);
    await submit();
    expect(sent.filter((entry) => entry.path === "/leglas/api/generate")).toHaveLength(1);

    await after(() => click(row("Ledger")));
    expect(document.body.textContent).toContain("Ledger, the idea.");
    expect(find('[aria-label="Codex is building this direction"]')).not.toBeNull();
  });

  test("with an agent other than Claude or Codex, the brief says why it cannot build", async () => {
    const cursor = { id: "cursor", name: "Cursor", available: true, auth: "ok", efforts: [] };

    const { sent } = await withJobs([], {
      reads: { agents: { ...AGENTS, agents: [...AGENTS.agents, cursor], choice: "cursor" } },
    });

    await openBrief();
    expect(document.querySelector('form button[type="submit"]')).toBeNull();
    expect(document.body.textContent).toContain("Building directions runs on Claude or Codex.");
    expect(find("form").textContent).toContain("Cursor");

    await after(() => type(find("textarea"), "Dinner in thirty minutes"));
    await submit();
    expect(sent.filter((entry) => entry.path === "/leglas/api/generate")).toEqual([]);
  });
});

describe("the duplicate check", () => {
  test("rapid navigation delays background reads until the final preview settles", async () => {
    await mount({
      scan: true,
      health: { devServer: "http://localhost:3000", reachable: true, cwd: "" },
      previews: [
        { title: "Docs", url: "https://docs.example.com/", tags: [] },
        { title: "Help", url: "https://docs.example.com/help", tags: [] },
        { title: "Menu", url: "/menu", tags: [] },
      ],
    });
    const scan = () => document.querySelector('iframe[title="Off-stage duplicate scan"]');

    for (const title of ["Help", "Docs", "Help"]) {
      await after(() => click(row(title)), 30);
      await after(
        () => find('iframe[data-preview="' + title + '"]').dispatchEvent(new Event("load")),
        80,
      );
      expect(scan()).toBeNull();
      expect(document.body.textContent).not.toContain("Loading preview");
    }

    await after(() => {}, 360);
    expect(scan()?.getAttribute("src")).toBe("/menu");
    expect(row("Menu").closest("li")?.textContent).toContain("Finding matches");
  });

  test("an off-stage direction reloaded by a recovery is read again", async () => {
    const health: Health = { devServer: "http://localhost:3000", reachable: true, cwd: "" };

    await mount({
      previews: [
        { title: "Docs", url: "https://docs.example.com/start", tags: [] },
        { title: "Menu", url: "/?hero=menu", tags: [] },
        { title: "Counter", url: "/?hero=counter", tags: [] },
      ],
      health,
      scan: true,
    });

    const reading = () =>
      document.querySelector('iframe[title="Off-stage duplicate scan"]')?.getAttribute("src") ??
      null;

    await after(() => find('iframe[data-preview="Docs"]').dispatchEvent(new Event("load")));

    expect(reading()).toBe("/?hero=menu");
    await after(() => {}, 60_000);
    expect(reading()).toBe("/?hero=counter");
    await after(() => {}, 60_000);
    expect(reading()).toBeNull();

    health.reachable = false;
    await after(() => {}, FALLBACK_MS);
    health.reachable = true;
    await after(() => {}, FALLBACK_MS);

    expect(reading()).toBe("/?hero=menu");
  });
});

describe("what assistive technology is told", () => {
  test("attaching an image is one control, the button, and the file input behind it is not announced", async () => {
    await mount({});
    expect(find('form button[aria-label="Attach a reference image"]')).not.toBeNull();
    expect(find('form input[type="file"]').getAttribute("aria-hidden")).toBe("true");
  });
});

describe("clearing local directions", () => {
  test("shows an identical draft added back before the next config read", async () => {
    const config = {
      project: "a-project",
      devServer: "http://localhost:3000",
      previews: [
        { title: "Table", url: "/", tags: [] },
        { title: "Menu", url: "/menu", tags: [], local: true },
      ],
      localDraftTitles: ["Menu"],
      localDraftRevision: "menu-at-confirmation",
      errors: [],
      scanPreviews: false,
    };

    const sent = serve(undefined, undefined, undefined, { config });
    await render(<App />);
    await after(() => key("T"));
    await after(() => click(button("Clear local directions")));
    await after(() => click(button("Clear directions")));
    expect(sent).toContainEqual({
      path: "/leglas/api/previews/delete",
      body: { titles: ["Menu"], revision: "menu-at-confirmation" },
    });
    await after(() => {}, FALLBACK_MS);
    expect(rows()).toEqual(["Table", "Menu"]);
  });

  test("counts current drafts, including removed drafts and a re-registered title", async () => {
    localStorage.setItem(
      "leglas:a-project",
      JSON.stringify({ hidden: ["Menu"], deleted: ["Olive"], renames: { Table: "Shared table" } }),
    );

    const sent = await mount({
      localDraftTitles: ["Menu", "Counter", "Olive", "Paper", "Table"],
      previews: PREVIEWS.map((preview) =>
        preview.title !== "Table" ? { ...preview, local: true } : preview,
      ),
    });

    await after(() => click(row("Counter")));
    await after(() => key("T"));
    await after(() => click(button("Clear local directions")));
    const dialog = find<HTMLDialogElement>('dialog[role="alertdialog"]');

    expect(dialog.textContent).toContain("5 local directions");
    expect(sent).toEqual([]);

    await after(() => click(button("Cancel")));
    expect(rows()).toEqual(["Table", "Counter"]);
    expect(onStage()).toEqual(["Counter"]);
    expect(sent).toEqual([]);

    await after(() => key("T"));
    await after(() => click(button("Clear local directions")));
    await after(() => click(find('dialog[role="alertdialog"] button:last-child')));
    expect(sent).toEqual([
      {
        path: "/leglas/api/previews/delete",
        body: { titles: ["Menu", "Counter", "Olive", "Paper", "Table"] },
      },
    ]);
    expect(rows()).toEqual(["Table"]);
    expect(row("Table").textContent).toContain("Shared table");
    expect(onStage()).toEqual(["Table"]);
    expect(document.body.textContent).not.toContain("Show removed");

    await after(() => key("T"));
    expect(button("Clear local directions").disabled).toBe(true);
  });
});

describe("ending a session from the tools", () => {
  const config = {
    project: "a-project",
    devServer: "http://localhost:3000",
    previews: [{ title: "Table", url: "/?hero=table", tags: [] }],
    errors: [],
    scanPreviews: false,
  };

  test("names the active work and shares, and waits for confirmation", async () => {
    const sent = serve(undefined, undefined, undefined, {
      config,
      session: { app: "managed", building: true, sharing: true },
    });

    await render(<App />);
    await after(() => key("T"));
    await after(() => click(button("End session")));
    const dialog = find<HTMLDialogElement>('dialog[role="alertdialog"]');

    expect(dialog.textContent).toContain("The preview server will stop.");
    expect(dialog.textContent).toContain("Work in progress will stop.");
    expect(dialog.textContent).toContain("Active share links will close.");
    expect(sent).toEqual([]);

    await after(() => dialog.dispatchEvent(new Event("cancel", { cancelable: true })));
    expect(dialog.isConnected).toBe(false);
    expect(onStage()).toEqual(["Table"]);
    expect(sent).toEqual([]);

    await after(() => key("T"));
    await after(() => click(button("End session")));
    await after(() => click(find('dialog[role="alertdialog"] button:last-child')));
    expect(document.body.textContent).toContain("Session ended");
    expect(document.querySelector("iframe")).toBeNull();
    expect(sent).toEqual([{ path: "/leglas/api/session", body: {} }]);
  });

  test("warns about the external preview server and lets the owner retry a refused shutdown", async () => {
    serve(undefined, undefined, undefined, {
      config,
      session: { app: "external", building: false, sharing: false },
    });
    const request = fetch;

    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/leglas/api/session" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ error: "Leglas is restarting. Try again when it’s ready." }),
          {
            status: 409,
          },
        );
      }

      return request(input, init);
    });
    await render(<App />);
    await after(() => key("T"));
    await after(() => click(button("End session")));
    const dialog = find<HTMLDialogElement>('dialog[role="alertdialog"]');

    expect(dialog.textContent).toContain(
      "The preview server you started separately will keep running.",
    );
    expect(dialog.textContent).not.toContain("Work in progress will stop.");
    expect(dialog.textContent).not.toContain("Active share links will close.");

    const confirm = find<HTMLButtonElement>('dialog[role="alertdialog"] button:last-child');

    await after(() => click(confirm));
    expect(find('dialog [role="alert"]').textContent).toContain("Leglas is restarting.");
    expect(confirm.disabled).toBe(false);
    await after(() => click(button("Cancel")));
    expect(dialog.isConnected).toBe(false);
    expect(onStage()).toEqual(["Table"]);
  });

  test("keeps the session open if it cannot learn what will stop", async () => {
    const sent = serve(undefined, undefined, undefined, { config });
    await render(<App />);
    await after(() => key("T"));
    await after(() => click(button("End session")));

    expect(find('dialog [role="alert"]').textContent).toBe("Leglas could not read the session.");
    expect(find<HTMLButtonElement>('dialog[role="alertdialog"] button:last-child').disabled).toBe(
      true,
    );

    const retried = serve(undefined, undefined, undefined, {
      config,
      session: { app: "managed", building: false, sharing: false },
    });

    button("Retry").focus();
    await after(() => click(button("Retry")));
    expect(document.activeElement).toBe(button("Cancel"));
    expect(retried).toEqual([]);
    expect(find('dialog[role="alertdialog"]').textContent).toContain(
      "The preview server will stop.",
    );
    expect(sent).toEqual([]);
  });
});

describe("somebody else's rail", () => {
  test("a viewer can look, flip and compare, and is given nothing that changes it", async () => {
    const sent = await mount({ viewer: VIEWER });

    expect(document.body.textContent).toContain("Shared with you");
    expect(document.querySelector("textarea")).toBeNull();
    expect(document.querySelector('button[aria-label="Share"]')).toBeNull();
    expect(document.querySelector('button[aria-label^="Rename the"]')).toBeNull();
    expect(document.querySelector('button[aria-label^="Remove the"]')).toBeNull();
    await after(() => key("T"));
    expect(tools().textContent).not.toContain("End session");
    expect(tools().textContent).not.toContain("Clear local directions");

    await after(() => click(row("Menu")));
    expect(row("Menu").getAttribute("aria-pressed")).toBe("true");
    expect(sent).toEqual([]);
  });
});
