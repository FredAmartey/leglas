import { execFile, spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import {
  accessSync,
  constants,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  KNOWN_AGENTS,
  findBrowser,
  launchBrowser,
  type Browser,
  type CdpPage,
} from "../packages/server/dist/index.js";

import fixture from "./fixture/leglas.config.ts";
import type { ProbeEvent } from "./probe.ts";

export type JourneyName = "boot" | "idle" | "reopen";

export const JOURNEYS: readonly JourneyName[] = ["boot", "idle", "reopen"];

export type Counts = Record<string, number>;

export type Check = { name: string; ok: boolean; detail: string };

export type JourneyResult = {
  name: JourneyName;
  counts: Counts;
  clocks: Record<string, number>;
  memoryMb: number;
  checks: Check[];
};

export type RunResult = { journeys: JourneyResult[]; events: ProbeEvent[] };

export class BenchUnavailable extends Error {}

const FALLBACK_MS = 15_000;

const FIRST_READ = "GET /leglas/api/config";

const IDLE_TICKS = 4;

function idleEnd(firstRead: number, bootEnd: number): number {
  const before = Math.floor((bootEnd - firstRead) / FALLBACK_MS);

  return firstRead + (before + IDLE_TICKS) * FALLBACK_MS + FALLBACK_MS / 2;
}

export const ADD_DEADLINE_MS = 2_000;

const ADD_WATCH_MS = 20_000;

const BOOT_TIMEOUT_MS = 60_000;

const POLL_MS = 25;

const here = fileURLToPath(new URL(".", import.meta.url));

const cliBin = join(here, "..", "packages", "cli", "dist", "bin.js");

const directions = fixture.previews;

const baseline = directions[0]?.title ?? "";

const ADDED = { title: "Added", url: "/?v-hero=added" };

const AWAY = { title: "While away", url: "/?v-hero=away" };

const SAVED_CHOICE = { agent: "codex" };

function executableOnPath(name: string): string | null {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (directory === "") continue;
    const candidate = join(directory, name);

    try {
      accessSync(candidate, constants.X_OK);

      return candidate;
    } catch {}
  }

  return null;
}

export type Host = { browser: string; lsof: string };

export function findHost(): Host {
  const browser = findBrowser();

  if (browser === null) {
    throw new BenchUnavailable(
      "No Chrome or Chromium was found to drive the interface. Install one, or set LEGLAS_BROWSER to its binary.",
    );
  }

  const lsof = executableOnPath("lsof");

  if (lsof === null) {
    throw new BenchUnavailable(
      "lsof is not on PATH. Leglas runs it at boot and the counts expect it.",
    );
  }

  return { browser, lsof };
}

type Workspace = { root: string; project: string; env: NodeJS.ProcessEnv; events: string };

function prepare(host: Host, root: string): Workspace {
  const project = join(root, "project");
  const home = join(root, "home");
  const bin = join(root, "bin");
  const temp = join(root, "tmp");
  const events = join(root, "events.jsonl");
  cpSync(join(here, "fixture"), project, { recursive: true });
  mkdirSync(join(project, ".leglas"));
  writeFileSync(join(project, ".leglas", "watch.json"), `${JSON.stringify(SAVED_CHOICE)}\n`);

  for (const directory of [home, bin, temp]) mkdirSync(directory);

  for (const agent of Object.values(KNOWN_AGENTS)) {
    symlinkSync(join(here, "fake-agent.sh"), join(bin, agent.binary));
  }

  symlinkSync(host.lsof, join(bin, "lsof"));

  return {
    root,
    project,
    events,
    env: {
      HOME: home,
      PATH: bin,
      TMPDIR: temp,
      LEGLAS_NO_UPDATE_CHECK: "1",
      LEGLAS_BENCH_EVENTS: events,
    },
  };
}

function readLine(child: ChildProcess, pattern: RegExp, label: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = "";

    const timer = setTimeout(() => {
      reject(new Error(`${label} printed nothing usable within ${BOOT_TIMEOUT_MS / 1000}s.`));
    }, BOOT_TIMEOUT_MS);

    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      const match = pattern.exec(out);

      if (match?.[1] === undefined) return;
      clearTimeout(timer);
      resolve(match[1]);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`${label} exited (${code ?? "signal"}) before it was ready.`));
    });
  });
}

function stop(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const kill = setTimeout(() => child.kill("SIGKILL"), 10_000);
    child.once("exit", () => {
      clearTimeout(kill);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

const execute = promisify(execFile);

async function residentMb(pid: number | undefined): Promise<number> {
  if (pid === undefined) return 0;
  const { stdout } = await execute("ps", ["-A", "-o", "pid=,ppid=,rss="]);
  const children = new Map<number, number[]>();
  const rss = new Map<number, number>();

  for (const line of stdout.split("\n")) {
    const [child, parent, kb] = line.trim().split(/\s+/).map(Number);

    if (child === undefined || parent === undefined || kb === undefined || Number.isNaN(kb)) {
      continue;
    }

    rss.set(child, kb);
    children.set(parent, [...(children.get(parent) ?? []), child]);
  }

  let total = 0;
  const queue = [pid];

  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    total += rss.get(next) ?? 0;
    queue.push(...(children.get(next) ?? []));
  }

  return Math.round(total / 1024);
}

function isText(value: unknown): value is string {
  return typeof value === "string";
}

function hasRequestUrl(params: unknown): params is { request: { url: string } } {
  if (typeof params !== "object" || params === null || !("request" in params)) return false;
  const request = params.request;

  return typeof request === "object" && request !== null && "url" in request && isText(request.url);
}

function hasPayload(params: unknown): params is { response: { payloadData: string } } {
  if (typeof params !== "object" || params === null || !("response" in params)) return false;
  const response = params.response;

  return (
    typeof response === "object" &&
    response !== null &&
    "payloadData" in response &&
    isText(response.payloadData)
  );
}

const CONFIG_NUDGE = JSON.stringify({ changed: "config" });

function hasTextValue(reply: unknown): reply is { result: { value: string } } {
  if (typeof reply !== "object" || reply === null || !("result" in reply)) return false;
  const result = reply.result;

  return typeof result === "object" && result !== null && "value" in result && isText(result.value);
}

type PageState = { rail: string[]; painted: string | null; scan: string | null };

function isPageState(value: unknown): value is PageState {
  return (
    typeof value === "object" &&
    value !== null &&
    "rail" in value &&
    Array.isArray(value.rail) &&
    value.rail.every(isText) &&
    "painted" in value &&
    (value.painted === null || isText(value.painted)) &&
    "scan" in value &&
    (value.scan === null || isText(value.scan))
  );
}

function isProbeEvent(value: unknown): value is ProbeEvent {
  return (
    typeof value === "object" &&
    value !== null &&
    "t" in value &&
    typeof value.t === "number" &&
    "kind" in value &&
    (value.kind === "spawn" ||
      value.kind === "exit" ||
      value.kind === "request" ||
      value.kind === "upstream") &&
    "what" in value &&
    isText(value.what) &&
    (!("pid" in value) || typeof value.pid === "number")
  );
}

const PAGE_STATE = `(() => {
  const rail = [...document.querySelectorAll("li[data-title]")].map((row) => row.getAttribute("data-title"));
  let painted = null;
  try {
    const doc = document.querySelector(${JSON.stringify(`iframe[data-preview="${baseline}"]`)})?.contentDocument;
    if (doc?.documentElement.dataset.painted === "marker") painted = doc.getElementById("marker")?.textContent ?? null;
  } catch {}
  const scan = document.querySelector('iframe[title="Off-stage duplicate scan"]')?.getAttribute("src") ?? null;
  return JSON.stringify({ rail, painted, scan });
})()`;

async function pageState(page: CdpPage): Promise<PageState | null> {
  const reply = await page
    .send("Runtime.evaluate", { expression: PAGE_STATE, returnByValue: true })
    .catch(() => null);

  if (!hasTextValue(reply)) return null;
  const parsed: unknown = JSON.parse(reply.result.value);

  return isPageState(parsed) ? parsed : null;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

function offMachine(url: string): boolean {
  try {
    const parsed = new URL(url);

    return (
      ["http:", "https:", "ws:", "wss:"].includes(parsed.protocol) && !LOOPBACK.has(parsed.hostname)
    );
  } catch {
    return false;
  }
}

type PageLog = {
  sockets: number[];
  frames: number[];
  configFrames: number[];
  offMachine: number[];
};

const MARKER = "/leglas/__bench/";

const ICON = "/leglas/favicon.svg";

function requestKind(what: string): "interface" | "api" | "app" | "other" {
  const space = what.indexOf(" ");
  const method = what.slice(0, space);
  const path = what.slice(space + 1).split("?")[0] ?? "";

  if (path !== "/leglas" && !path.startsWith("/leglas/")) return "app";

  if (path.startsWith("/leglas/api/")) return method === "GET" ? "api" : "other";

  if (path.startsWith("/leglas/files/") || method !== "GET") return "other";

  return "interface";
}

function markerTime(events: readonly ProbeEvent[], phase: string): number | null {
  const marker = `GET ${MARKER}${phase}`;

  return events.find((event) => event.kind === "request" && event.what === marker)?.t ?? null;
}

type Window = { from: number; to: number };

function measuredRequest(event: ProbeEvent): boolean {
  return (
    event.kind === "request" &&
    !event.what.includes(` ${MARKER}`) &&
    !event.what.endsWith(` ${ICON}`)
  );
}

function windowCounts(
  events: readonly ProbeEvent[],
  probe: Window,
  page: PageLog,
  pageWindow: Window,
): Counts {
  const inPage = (time: number) => time >= pageWindow.from && time < pageWindow.to;

  const tally = new Map([
    ["requests.interface", 0],
    ["requests.api", 0],
    ["requests.app", 0],
    ["requests.other", 0],
    ["sockets", page.sockets.filter(inPage).length],
    ["frames", page.frames.filter(inPage).length],
    ["offMachine", page.offMachine.filter(inPage).length],
  ]);

  const bump = (name: string) => tally.set(name, (tally.get(name) ?? 0) + 1);
  const alive = new Map<number, string>();

  for (const event of events) {
    if (event.t >= probe.to) break;

    if (event.kind === "spawn" && event.pid !== undefined) alive.set(event.pid, event.what);

    if (event.kind === "exit" && event.pid !== undefined) alive.delete(event.pid);

    if (event.t < probe.from) continue;

    if (event.kind === "spawn") bump(`processes.${event.what}`);

    if (measuredRequest(event)) bump(`requests.${requestKind(event.what)}`);

    if (event.kind === "upstream" && offMachine(event.what.slice(event.what.indexOf(" ") + 1))) {
      bump("offMachine");
    }
  }

  for (const command of alive.values()) bump(`alive.${command}`);

  return Object.fromEntries(tally);
}

function readEvents(path: string): ProbeEvent[] {
  let text = "";

  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }

  const lines = text.split("\n").slice(0, -1);

  return lines.flatMap((line) => {
    if (line === "") return [];
    const parsed: unknown = JSON.parse(line);

    return isProbeEvent(parsed) ? [parsed] : [];
  });
}

let undo: (() => Promise<void>) | null = null;

export function stopWalking(): Promise<void> {
  return undo?.() ?? Promise.resolve();
}

export async function runJourneys(host: Host, wanted: readonly JourneyName[]): Promise<RunResult> {
  const root = mkdtempSync(join(tmpdir(), "leglas-bench-"));
  const children: ChildProcess[] = [];
  let stopping = false;
  let launching: Promise<Browser> | null = null;
  let cleaned: Promise<void> | null = null;

  const start: Start = (command, args, options) => {
    if (stopping) throw new Error("The walk is stopping.");
    const child = spawn(command, args, options);
    children.push(child);

    return child;
  };

  const cleanup = (): Promise<void> => {
    stopping = true;
    cleaned ??= (async () => {
      try {
        for (const child of children.toReversed()) await stop(child);
        const browser = await launching?.catch(() => null);
        await browser?.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    })();

    return cleaned;
  };

  undo = cleanup;

  try {
    const workspace = prepare(host, root);
    launching = launchBrowser(host.browser, { tmpdir: root });
    const browser = await launching;

    const dev = start(process.execPath, [join(workspace.project, "server.ts"), "--port", "0"], {
      cwd: workspace.project,
      stdio: ["ignore", "pipe", "inherit"],
    });

    const devPort = await readLine(dev, /listening (\d+)/, "The fixture's dev server");

    return await browser.withPage((page) => walk(page, workspace, devPort, wanted, start));
  } finally {
    await cleanup();
    undo = null;
  }
}

type Start = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

type Session = {
  page: CdpPage;
  workspace: Workspace;
  leglas: ChildProcess;
  start: Start;
  mark(phase: string): Promise<number>;
};

const railComplete = (state: PageState | null): boolean =>
  directions.every((direction) => state?.rail.includes(direction.title) === true);

async function boot(
  session: Session,
): Promise<{ settledAt: number; memoryMb: number; checks: Check[] }> {
  const scanned = new Set<string>();
  let state: PageState | null = null;
  let ready = false;
  let settled = false;

  for (const deadline = performance.now() + BOOT_TIMEOUT_MS; performance.now() < deadline;) {
    state = await pageState(session.page);

    if (state?.scan !== null && state?.scan !== undefined) scanned.add(state.scan);

    if (!ready && railComplete(state) && state?.painted === baseline) {
      ready = true;
      await session.mark("ready");
    }

    if (ready && state?.scan === null && directions.every((entry) => scanned.has(entry.url))) {
      settled = true;
      break;
    }

    await sleep(POLL_MS);
  }

  const settledAt = await session.mark("settled");

  return {
    settledAt,
    memoryMb: await residentMb(session.leglas.pid),
    checks: [
      {
        name: "every direction on the rail",
        ok: railComplete(state),
        detail: `the rail lists ${JSON.stringify(state?.rail ?? [])}`,
      },
      {
        name: "the baseline's marker painted",
        ok: state?.painted === baseline,
        detail: `the stage painted ${JSON.stringify(state?.painted ?? null)}`,
      },
      {
        name: "the duplicate scan finished",
        ok: settled,
        detail: `the scan read ${JSON.stringify([...scanned])}`,
      },
    ],
  };
}

async function idle(
  session: Session,
  settledAt: number,
): Promise<{ endAt: number; memoryMb: number }> {
  const events = readEvents(session.workspace.events);
  const settledT = markerTime(events, "settled") ?? 0;
  const firstRead = events.find((event) => event.what === FIRST_READ)?.t ?? settledT;
  const endT = idleEnd(firstRead, settledT);
  await sleep(Math.max(0, settledAt + (endT - settledT) - performance.now()));
  const endAt = await session.mark("idle");

  return { endAt, memoryMb: await residentMb(session.leglas.pid) };
}

async function addDirection(session: Session, direction: typeof ADDED): Promise<boolean> {
  const add = session.start(
    process.execPath,
    [cliBin, "add", "--title", direction.title, "--url", direction.url],
    { cwd: session.workspace.project, env: session.workspace.env, stdio: "ignore" },
  );

  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), ADD_WATCH_MS);

    add.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
    add.once("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

async function addCheck(session: Session, log: PageLog): Promise<{ ms: number; check: Check }> {
  const spawned = performance.now();
  const finished = await addDirection(session, ADDED);

  const from = performance.now();
  let ms = -1;

  while (finished && performance.now() - from < ADD_WATCH_MS) {
    const state = await pageState(session.page);

    if (state?.rail.includes(ADDED.title) === true) {
      ms = performance.now() - from;
      break;
    }

    await sleep(POLL_MS);
  }

  const heard = log.configFrames.some((time) => time >= spawned);

  const detail = !finished
    ? `leglas add did not succeed within ${ADD_WATCH_MS / 1000}s`
    : ms < 0
      ? `not there ${ADD_WATCH_MS / 1000}s after leglas add finished`
      : heard
        ? `there ${Math.round(ms)}ms after leglas add finished`
        : `there after ${Math.round(ms)}ms, but no config nudge reached the page`;

  return {
    ms,
    check: {
      name: `a direction added with leglas add reaches the rail on the config nudge within ${ADD_DEADLINE_MS / 1000}s`,
      ok: finished && heard && ms >= 0 && ms <= ADD_DEADLINE_MS,
      detail,
    },
  };
}

async function reopen(session: Session, url: string, added: boolean): Promise<JourneyResult> {
  await session.page.send("Page.navigate", { url: "about:blank" });
  const saved = await addDirection(session, AWAY);
  await session.page.send("Page.enable");
  await session.page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `if (window === window.top) {
      const observer = new MutationObserver(() => {
        const rows = document.querySelectorAll("li[data-title]");
        if (rows.length === 0) return;
        window.firstRail = Array.from(rows, row => row.getAttribute("data-title"));
        observer.disconnect();
      });
      observer.observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-title"] });
    }`,
  });
  const started = await session.mark("reopen");
  await session.page.send("Page.navigate", { url });
  let ready = false;

  while (saved && performance.now() - started < FALLBACK_MS) {
    const state = await pageState(session.page);

    if (state?.painted === baseline && railComplete(state)) {
      ready = state.rail.includes(AWAY.title) && (!added || state.rail.includes(ADDED.title));
      break;
    }

    await sleep(POLL_MS);
  }

  const elapsed = performance.now() - started;

  if (ready) {
    await session.page.send("Runtime.evaluate", {
      expression: "document.fonts.ready.then(() => true)",
      awaitPromise: true,
    });
  }

  const first = await session.page.send("Runtime.evaluate", {
    expression: "JSON.stringify(window.firstRail ?? [])",
    returnByValue: true,
  });

  const firstRail: unknown = hasTextValue(first) ? JSON.parse(first.result.value) : null;
  const fresh = Array.isArray(firstRail) && firstRail.includes(AWAY.title);

  const events = readEvents(session.workspace.events);
  const since = markerTime(events, "reopen") ?? Infinity;
  const reads = events.filter((event) => event.t >= since && measuredRequest(event));
  const files = reads.filter((event) => requestKind(event.what) === "interface");
  const configReads = reads.filter((event) => event.what === FIRST_READ).length;
  const documentRequest = `GET ${new URL(url).pathname}`;

  return {
    name: "reopen",
    counts: { "requests.interface": files.length },
    clocks: { ready: elapsed },
    memoryMb: await residentMb(session.leglas.pid),
    checks: [
      {
        name: "the reopened page paints the baseline and lists every direction",
        ok: ready,
        detail: saved
          ? `expected ${AWAY.title} on the first visit back after ${Math.round(elapsed)}ms`
          : "leglas add failed",
      },
      {
        name: "the first populated rail includes the direction saved while away",
        ok: fresh,
        detail: `first rail: ${JSON.stringify(firstRail)}`,
      },
      {
        name: "the browser fetches the document and current config",
        ok: files.some((event) => event.what === documentRequest) && configReads > 0,
        detail: `${configReads} config reads, files ${files.map((event) => event.what).join(", ")}`,
      },
    ],
  };
}

async function walk(
  page: CdpPage,
  workspace: Workspace,
  devPort: string,
  wanted: readonly JourneyName[],
  start: Start,
): Promise<RunResult> {
  const log: PageLog = { sockets: [], frames: [], configFrames: [], offMachine: [] };
  page.on("Network.webSocketCreated", () => log.sockets.push(performance.now()));
  page.on("Network.webSocketFrameReceived", (params) => {
    const at = performance.now();
    log.frames.push(at);

    if (hasPayload(params) && params.response.payloadData === CONFIG_NUDGE)
      log.configFrames.push(at);
  });
  page.on("Network.requestWillBeSent", (params) => {
    if (hasRequestUrl(params) && offMachine(params.request.url)) {
      log.offMachine.push(performance.now());
    }
  });
  await page.send("Network.enable");

  const leglas = start(
    process.execPath,
    ["--import", join(here, "probe.ts"), cliBin, "--no-open", "--json", "--user-port", devPort],
    { cwd: workspace.project, env: workspace.env, stdio: ["ignore", "pipe", "inherit"] },
  );

  const url = await readLine(leglas, /"url":"([^"]+)"/, "Leglas");
  const origin = new URL(url).origin;

  const session: Session = {
    page,
    workspace,
    leglas,
    start,
    mark: async (phase) => {
      const sent = performance.now();
      await (await fetch(`${origin}${MARKER}${phase}`)).arrayBuffer();

      return sent;
    },
  };

  const navigatedAt = performance.now();
  await page.send("Page.navigate", { url });
  const booted = await boot(session);
  const idled = wanted.includes("idle") ? await idle(session, booted.settledAt) : null;
  const added = idled === null ? null : await addCheck(session, log);
  const reopened = wanted.includes("reopen") ? await reopen(session, url, added !== null) : null;
  await stop(leglas);

  const events = readEvents(workspace.events);
  const settledT = markerTime(events, "settled") ?? 0;
  const firstRead = events.find((event) => event.what === FIRST_READ)?.t ?? null;
  const journeys: JourneyResult[] = [];

  const bootChecks: Check[] = [
    ...booted.checks,
    {
      name: `boot finished within ${FALLBACK_MS / 2000}s of the interface's first read`,
      ok: firstRead !== null && settledT - firstRead < FALLBACK_MS / 2,
      detail:
        firstRead === null
          ? `no ${FIRST_READ} reached Leglas`
          : `it finished ${Math.round(settledT - firstRead)}ms after it`,
    },
  ];

  if (wanted.includes("boot")) {
    journeys.push({
      name: "boot",
      counts: windowCounts(events, { from: 0, to: settledT }, log, {
        from: navigatedAt,
        to: booted.settledAt,
      }),
      clocks: { ready: markerTime(events, "ready") ?? -1, settled: settledT },
      memoryMb: booted.memoryMb,
      checks: bootChecks,
    });
  }

  if (idled !== null && added !== null) {
    const endT = markerTime(events, "idle") ?? settledT;

    journeys.push({
      name: "idle",
      counts: windowCounts(events, { from: settledT, to: endT }, log, {
        from: booted.settledAt,
        to: idled.endAt,
      }),
      clocks: { window: endT - settledT, add: added.ms },
      memoryMb: idled.memoryMb,
      checks: [
        added.check,
        ...(wanted.includes("boot") ? [] : bootChecks.filter((check) => !check.ok)),
      ],
    });
  }

  if (reopened !== null) {
    if (!wanted.includes("boot")) reopened.checks.push(...bootChecks.filter((check) => !check.ok));
    journeys.push(reopened);
  }

  return { journeys, events };
}
