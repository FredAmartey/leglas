import { spawn as nodeSpawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { watchFile, unwatchFile } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, normalize } from "node:path";

import { locateDirection, previousAttempt } from "./recovery.js";
import { readAgentChoice } from "../agents/agents.js";
import { observeWrite, type PreviewPart } from "./writing.js";
import { buildArgs, planArgs, resultText } from "./claude.js";
import {
  createRecords,
  setOfKey,
  type AttemptRecord,
  type RecordEvent,
  type Records,
  type RunRecord,
  type SetRecord,
} from "./record.js";
import { codexBuildArgs, codexPlanArgs, codexResultText, codexServers } from "./codex.js";
import { componentFile, factsBlock, readProjectFacts } from "./facts.js";
import {
  buildPrompt,
  fixPrompt,
  parseConcepts,
  pascal,
  planPrompt,
  replacePrompt,
  type Concept,
} from "./prompts.js";
import {
  addSlots,
  directionKeys,
  findSwitch,
  isFile,
  placeholderSource,
  readDirections,
} from "./switch-file.js";

import {
  activityFrom,
  agentEnvironment,
  editedFiles,
  type SavedAgentChoice,
} from "../agents/agents.js";
import { classifyFailure, type FailureCode } from "../agents/failure.js";
import { ownGroup, signalTree } from "../agents/process-tree.js";
import type { RunnerChild, RunnerSpawn } from "../agents/runner.js";
import type { Preview } from "../config/config.js";
import type { AddInput } from "../config/local-previews.js";
import { isJsonRecord, isString, parseJson } from "../json.js";

export const MAX_DIRECTIONS = 6;

/**
 * The longest a build may run. Measured medium-effort builds took 36 to 68 s,
 * so five minutes means something went wrong.
 * @public
 */
export const BUILD_DEADLINE_MS = 5 * 60_000;

const PLAN_DEADLINE_MS = 2 * 60_000;

const FIX_DEADLINE_MS = 3 * 60_000;

const KILL_GRACE_MS = 5000;

const RECHECK_MS = 1500;

const OWN_FAILURES: ReadonlySet<string> = new Set([
  "broken",
  "not-written",
  "too-slow",
  "unexpected",
]);

const BUSY = "A set of directions is already being built. Wait for it, or stop it first.";

const KEPT_JOBS = 5;

export type SlotState = "building" | "checking" | "ready" | "failed" | "stopped";

export type GenerationFailure = {
  code:
    | FailureCode
    | "too-slow"
    | "not-written"
    | "broken"
    | "unreadable-plan"
    | "same-failure"
    | "unexpected"
    | "outside-file";
  message: string;
};

export type GenerationSlot = {
  /** The first save rendered. The finished file still needs the normal checks. */
  draft?: boolean;
  writing?: PreviewPart[];
  key: string;
  title: string;
  idea: string;
  /** Project-relative path of the direction's file. */
  file: string;
  state: SlotState;
  startedAt: number | null;
  endedAt: number | null;
  failure: GenerationFailure | null;
  /** Whether the page failed to render once and a fix run repaired it. */
  fixed: boolean;
  /** Text still colliding or cut off on its page when it was called ready. */
  layout: string[];
  /** What the build is doing right now, from its own stream; null when nothing is running. */
  activity: string | null;
};

export type GenerationJob = {
  id: string;
  surface: string;
  brief: string;
  count: number;
  state: "planning" | "building" | "done" | "failed" | "stopped";
  startedAt: number;
  plannedAt: number | null;
  endedAt: number | null;
  error: string | null;
  slots: GenerationSlot[];
  /** The direction this set varies, or null for a set of new ones. */
  basedOn: string | null;
  /** Who builds the set. */
  agent: GenerationAgent;
};

export type GenerationAgent = "claude" | "codex";

/** The direction a set varies, as the rail has it: its title, its key in the switch and its idea. @public */
export type GenerationBase = { title: string; key: string; idea: string };

export type GenerationRequest = {
  progressive?: boolean;
  surface: string;
  brief: string;
  count: number;
  agent: SavedAgentChoice;
  /** Build variations of this direction instead of new ones. */
  basedOn?: GenerationBase | null;
};

export type GenerationDeps = {
  cwd: string;
  /** Injected by tests; the default spawns the agent CLI with the environment the runner gives it. */
  spawn?: RunnerSpawn;
  /** Where Codex keeps its config; the default is `$CODEX_HOME`, or `~/.codex`. */
  codexHome?: string;
  /**
   * Renders a registered direction by title: what its page reported, text on
   * it that collides or is cut off, and the page as a JPEG. Null when nothing
   * could render it.
   */
  render(
    title: string,
    options?: { picture?: boolean },
  ): Promise<{
    errors: readonly string[];
    layout?: readonly string[];
    frame?: Buffer | null;
  } | null>;
  register(input: AddInput): Promise<{ ok: boolean; error?: string }>;
  unregister(titles: readonly string[]): Promise<void>;
  /** Every preview title already in use, shared and local. */
  titles(): Promise<ReadonlySet<string>>;
  onChange(): void;
  now?: () => number;
  /** Whether to keep a record of a set in `.leglas/generations`, asked as it starts. On unless false. */
  record?: () => boolean;
};

export type Generations = {
  recover(previews: readonly Pick<Preview, "url" | "title" | "note">[]): Promise<void>;
  start(
    request: GenerationRequest,
  ): Promise<{ ok: true; job: GenerationJob } | { ok: false; error: string }>;
  snapshot(): GenerationJob[];
  /** Stop one direction, or the whole job when no slot is named. */
  stop(id: string, slot?: string): Promise<boolean>;
  retry(id: string, slot: string): boolean;
  replace(id: string, slot: string): boolean;
  close(): Promise<void>;
};

type Outcome = { code: number | null; lines: string[]; error: string | null; timedOut: boolean };

type Strayed = { failure: GenerationFailure; putBack: boolean };

type Guard = { kept: Map<string, string>; strays: Set<string>; paused?: string };

const guardKey = (slot: GenerationSlot, attempt: number): string => `${slot.key}#${attempt}`;

function listed(items: readonly string[]): string {
  return items.length <= 1
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

function strayMessage(
  paths: readonly string[],
  restored: readonly string[],
  named: readonly string[],
): string {
  const which = paths.length === 1 ? "which is not its own file" : "which are not its own files";

  const back =
    restored.length === 0
      ? ""
      : restored.length === paths.length
        ? ` and put ${paths.length === 1 ? "the file" : "them"} back`
        : ` and put ${listed(restored)} back`;

  const check = named.length === 0 ? "." : `. Check ${listed(named)} before trying again.`;

  return `The build edited ${listed(paths)}, ${which}, so Leglas stopped it${back}${check}`;
}

type Profile = {
  id: GenerationAgent;
  name: string;
  plan(prompt: string): string[];
  build(prompt: string): string[];
  result(lines: readonly string[]): string | null;
};

const CLAUDE: Profile = {
  id: "claude",
  name: "Claude",
  plan: (prompt) => planArgs(prompt),
  build: (prompt) => buildArgs(prompt),
  result: resultText,
};

function codex(servers: readonly string[]): Profile {
  return {
    id: "codex",
    name: "Codex",
    plan: (prompt) => codexPlanArgs(prompt, servers),
    build: (prompt) => codexBuildArgs(prompt, servers),
    result: codexResultText,
  };
}

function streamsWrite(live: Live) {
  return live.progressive === true && live.agent.id === "claude";
}

function builderArgs(live: Live, prompt: string) {
  const args = live.agent.build(prompt);

  if (streamsWrite(live)) args.push("--include-partial-messages");

  return args;
}

function argsOf(live: Live): string[] {
  const mark = "\u0000prompt";

  return builderArgs(live, mark).map((arg) => (arg === mark ? "<prompt>" : arg));
}

type Run = { done: Promise<Outcome>; stop(): Promise<void> };

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds).unref?.();
  });
}

type Live = {
  progressive?: boolean;
  job: GenerationJob;
  concepts: Map<string, Concept>;
  runs: Map<string, Run>;
  plan: Run | null;
  switchPath: string;
  facts: string | null;
  stack: string;
  attempts: Map<string, number>;
  base: GenerationBase | null;
  agent: Profile;
  guards: Map<string, Guard>;
  pending: Set<Promise<void>>;
  recovered?: boolean;
  record: SetRecord | null;
};

export function surfaceSlug(surface: string): string {
  return surface
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** What a rail direction gives a set of variations: the key its address picks in the surface's switch, or null when it picks none. @public */
export function baseOf(
  preview: Pick<Preview, "title" | "url" | "note">,
  surface: string,
): GenerationBase | null {
  let key: string | null;

  try {
    key = new URL(preview.url, "http://leglas.invalid").searchParams.get(
      `v-${surfaceSlug(surface)}`,
    );
  } catch {
    return null;
  }

  return key === null || key === ""
    ? null
    : { title: preview.title, key, idea: preview.note ?? "" };
}

async function stackOf(cwd: string, switchPath: string): Promise<string> {
  let deps: Record<string, string> = {};

  try {
    const pkg = parseJson(await readFile(join(cwd, "package.json"), "utf8"));

    if (isJsonRecord(pkg)) {
      for (const group of [pkg.devDependencies, pkg.dependencies]) {
        if (!isJsonRecord(group)) continue;

        for (const [name, version] of Object.entries(group)) {
          if (isString(version)) deps[name] = version;
        }
      }
    }
  } catch {
    deps = {};
  }

  const major = /\d+/.exec(deps.react ?? "")?.[0];
  const react = major === undefined ? "React" : `React ${major}`;
  const typescript = switchPath.endsWith(".tsx") ? " and TypeScript" : "";

  if (deps.next !== undefined) return `a Next.js app with ${react}${typescript}`;

  if (deps.vite !== undefined) return `a Vite app with ${react}${typescript}`;

  return `an app with ${react}${typescript}`;
}

function provenance(job: GenerationJob): Pick<AddInput, "askedFor" | "basedOn" | "tags"> {
  const words = job.surface.replace(/-/g, " ");

  return {
    askedFor: job.brief === "" ? undefined : job.brief,
    basedOn: job.basedOn ?? undefined,
    tags: [words.charAt(0).toUpperCase() + words.slice(1)],
  };
}

function copy(job: GenerationJob): GenerationJob {
  return {
    ...job,
    slots: job.slots.map((slot) => ({
      ...slot,
      failure: slot.failure === null ? null : { ...slot.failure },
    })),
  };
}

export function createGenerations(deps: GenerationDeps): Generations {
  const now = deps.now ?? Date.now;

  const spawn: RunnerSpawn =
    deps.spawn ??
    ((command, args, options) => nodeSpawn(command, args, { ...options, env: agentEnvironment() }));

  const lives: Live[] = [];
  let closed = false;

  const busy = (): boolean =>
    lives.some((live) => live.job.state === "planning" || live.job.state === "building");

  const changed = (): void => deps.onChange();

  const records: Records = createRecords(deps.cwd);

  const runRecord = (prompt: string): RunRecord => ({
    prompt,
    startedAt: now(),
    endedAt: null,
    exitCode: null,
    timedOut: false,
    error: null,
    result: null,
    tail: [],
  });

  const ended = (agent: Profile, record: RunRecord, outcome: Outcome): void => {
    const failed = outcome.timedOut || outcome.error !== null || outcome.code !== 0;

    record.endedAt = now();
    record.exitCode = outcome.code;
    record.timedOut = outcome.timedOut;
    record.error = outcome.error;
    record.result = agent.result(outcome.lines);
    record.tail = failed ? outcome.lines.slice(-40) : [];
  };

  const attemptRecord = (live: Live, key: string, attempt: number): AttemptRecord | undefined =>
    live.record?.directions
      .find((direction) => direction.key === key)
      ?.attempts.find((each) => each.attempt === attempt);

  const opened = (
    live: Live,
    slot: GenerationSlot,
    attempt: number,
    cause: AttemptRecord["cause"],
  ): void => {
    live.record?.directions
      .find((direction) => direction.key === slot.key)
      ?.attempts.push({
        attempt,
        cause,
        title: slot.title,
        idea: slot.idea,
        ideaRun: null,
        build: null,
        renders: [],
        fix: null,
        state: slot.state,
        failure: null,
        fixed: false,
        layout: [],
        picture: null,
      });
  };

  const saveRecord = (live: Live): void => {
    const { job, record } = live;

    if (record === null) return;
    record.state = job.state;
    record.error = job.error;
    record.plannedAt = job.plannedAt;
    record.endedAt = job.endedAt;

    for (const slot of job.slots) {
      const latest = record.directions.find((each) => each.key === slot.key)?.attempts.at(-1);

      if (latest === undefined) continue;
      latest.title = slot.title;
      latest.idea = slot.idea;
      latest.state = slot.state;
      latest.failure = slot.failure === null ? null : { ...slot.failure };
      latest.fixed = slot.fixed;
      latest.layout = [...slot.layout];
    }

    records.save(record);
  };

  const noted = (live: Live, kind: RecordEvent["kind"], direction: string | null): void => {
    if (live.record === null) return;
    records.event(live.record.id, { at: now(), kind, direction });
    saveRecord(live);
  };

  const rendered = (
    live: Live,
    slot: GenerationSlot,
    attempt: number,
    report: { errors: string[]; layout: string[]; frame: Buffer | null },
  ): void => {
    const record = attemptRecord(live, slot.key, attempt);

    if (live.record === null || record === undefined) return;
    record.renders.push({ at: now(), errors: [...report.errors], layout: [...report.layout] });

    if (report.frame === null) return;
    record.picture = `${slot.key}-${attempt}.jpg`;
    records.picture(live.record.id, record.picture, report.frame);
  };

  // SAFETY: Registration must serialize writers to the same file.
  let registry: Promise<unknown> = Promise.resolve();

  const serially = <T>(task: () => Promise<T>): Promise<T> => {
    const next = registry.then(task, task);
    registry = next.catch(() => {});

    return next;
  };

  const run = (
    agent: Profile,
    args: string[],
    deadlineMs: number,
    onLine?: (line: string) => void,
    partial?: (line: string) => boolean,
  ): Run => {
    const lines: string[] = [];
    let timedOut = false;
    let child: RunnerChild | null = null;

    const done = new Promise<Outcome>((resolve) => {
      if (closed) {
        resolve({ code: null, lines, error: "Leglas is closing.", timedOut });

        return;
      }

      try {
        child = spawn(agent.id, args, {
          cwd: deps.cwd,
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
          ...ownGroup(),
        });
      } catch (error) {
        resolve({
          code: null,
          lines,
          error: error instanceof Error ? error.message : String(error),
          timedOut,
        });

        return;
      }

      const collect = (line: string, stdout: boolean) => {
        if (stdout && partial?.(line)) return;
        lines.push(line);
        onLine?.(line);
      };

      function listen(stream: NodeJS.ReadableStream, stdout: boolean) {
        let pending = "";
        stream.setEncoding("utf8");
        stream.on("data", (chunk: string) => {
          pending += chunk;
          const parts = pending.split("\n");
          pending = parts.pop() ?? "";

          for (const line of parts) collect(line, stdout);
        });

        return () => {
          if (pending) collect(pending, stdout);
        };
      }

      const flushOutput = listen(child.stdout, true);
      const flushErrors = listen(child.stderr, false);

      const deadline = setTimeout(() => {
        timedOut = true;

        if (child !== null) signalTree(child, "SIGTERM");
        setTimeout(() => {
          if (child !== null) signalTree(child, "SIGKILL");
        }, KILL_GRACE_MS).unref?.();
      }, deadlineMs);

      deadline.unref?.();
      child.once("error", (error) => {
        clearTimeout(deadline);
        resolve({ code: null, lines, error: error.message, timedOut });
      });
      child.once("close", (code) => {
        clearTimeout(deadline);

        flushOutput();
        flushErrors();

        resolve({ code, lines, error: null, timedOut });
      });
    });

    return {
      done,
      stop: async () => {
        if (child === null) return;
        signalTree(child, "SIGTERM");

        const exited = await Promise.race([
          done.then(() => true),
          wait(KILL_GRACE_MS).then(() => false),
        ]);

        if (!exited && child !== null) {
          signalTree(child, "SIGKILL");
          await Promise.race([done, wait(KILL_GRACE_MS)]);
        }
      },
    };
  };

  const failureOf = (agent: Profile, outcome: Outcome): GenerationFailure =>
    classifyFailure({
      agent: agent.name,
      error: outcome.error,
      exitCode: outcome.code,
      lines: outcome.lines.slice(-40),
    });

  const settle = (live: Live): void => {
    const { job } = live;

    for (const slot of job.slots) {
      if (slot.state !== "building" && slot.state !== "checking") {
        slot.activity = null;
        delete slot.draft;
        delete slot.writing;
      }
    }

    if (job.state === "planning" || job.state === "failed") return;

    if (job.slots.some((slot) => slot.state === "building" || slot.state === "checking")) {
      job.state = "building";

      return;
    }

    if (live.recovered && job.slots.every((slot) => slot.state === "ready")) live.recovered = false;

    job.state = job.slots.every((slot) => slot.state === "stopped") ? "stopped" : "done";
    job.endedAt = now();
  };

  // SAFETY: A retry must wait for writes from the previous attempt.
  const pendingRestoreBySlot = new WeakMap<GenerationSlot, Promise<void>>();

  const protectedSlots = new WeakSet<GenerationSlot>();
  const failing = new Map<GenerationSlot, Promise<void>>();

  const restore = (slot: GenerationSlot): Promise<void> => {
    if (protectedSlots.has(slot)) return Promise.resolve();

    const write = Promise.resolve(pendingRestoreBySlot.get(slot))
      .then(() => writeFile(join(deps.cwd, slot.file), placeholderSource(pascal(slot.key)), "utf8"))
      .catch(() => {});

    pendingRestoreBySlot.set(slot, write);

    return write;
  };

  const begin = (live: Live, slot: GenerationSlot): number => {
    const attempt = (live.attempts.get(slot.key) ?? 0) + 1;
    delete slot.draft;
    delete slot.writing;
    live.attempts.set(slot.key, attempt);

    return attempt;
  };

  const owns = (live: Live, slot: GenerationSlot, attempt: number): boolean =>
    live.attempts.get(slot.key) === attempt;

  const guarded = (
    work: Promise<void>,
    onError: (message: string) => void | Promise<void>,
  ): Promise<void> =>
    work.catch((error) => onError(error instanceof Error ? error.message : String(error)));

  const detach = (
    live: Live,
    work: Promise<void>,
    onError: (message: string) => void | Promise<void>,
  ): void => {
    const kept = guarded(work, onError);

    live.pending.add(kept);
    void kept.then(() => live.pending.delete(kept));
  };

  const drain = async (live: Live): Promise<void> => {
    while (live.pending.size > 0) await Promise.all(live.pending);
  };

  const release = async (live: Live, slot: GenerationSlot): Promise<void> => {
    const running = live.runs.get(slot.key);

    if (running) await running.stop();
    await restore(slot);

    // SAFETY: Late cleanup from the previous attempt must leave the retry stoppable.
    if (running !== undefined && live.runs.get(slot.key) === running) live.runs.delete(slot.key);
  };

  const fail = async (
    live: Live,
    slot: GenerationSlot,
    attempt: number,
    failure: GenerationFailure,
  ): Promise<void> => {
    const restoring = restore(slot);
    failing.set(slot, restoring);
    await restoring;
    failing.delete(slot);

    if (!owns(live, slot, attempt)) return;
    slot.state = "failed";
    slot.failure = failure;
    slot.endedAt = now();

    if (OWN_FAILURES.has(failure.code)) return;

    const same = live.job.slots.filter(
      (other) => other.state === "failed" && other.failure?.code === failure.code,
    ).length;

    if (same >= 2) {
      const reason = `Two directions failed the same way. ${failure.message}`;

      for (const other of live.job.slots) {
        if (other.state === "checking") {
          const guard = live.guards.get(guardKey(other, live.attempts.get(other.key) ?? 0));

          if (guard) guard.paused = reason;
          continue;
        }

        if (other.state !== "building" || failing.has(other)) continue;
        begin(live, other);
        other.state = "stopped";
        other.failure = {
          code: "same-failure",
          message: `Leglas stopped this build automatically. ${reason}`,
        };
        other.endedAt = now();
        detach(live, release(live, other), () => {});
      }
    }
  };

  const lost = async (
    live: Live,
    slot: GenerationSlot,
    attempt: number,
    message: string,
  ): Promise<void> => {
    if (!owns(live, slot, attempt)) return;
    await fail(live, slot, attempt, { code: "unexpected", message });

    if (!owns(live, slot, attempt)) return;
    settle(live);
    changed();
    saveRecord(live);
  };

  const strayed = async (
    live: Live,
    slot: GenerationSlot,
    attempt: number,
  ): Promise<Strayed | null> => {
    const guard = live.guards.get(guardKey(slot, attempt));

    if (guard === undefined || guard.strays.size === 0) return null;
    const paths = [...guard.strays];
    const restored: string[] = [];
    const named: string[] = [];

    const building = new Set(
      lives.flatMap((other) =>
        other.job.slots.flatMap((each) =>
          each.state === "building" || each.state === "checking" ? [normalize(each.file)] : [],
        ),
      ),
    );

    for (const path of paths) {
      const kept = guard.kept.get(path);

      if (kept === undefined || building.has(path)) {
        named.push(path);
        continue;
      }

      const back = await writeFile(join(deps.cwd, path), kept, "utf8").then(
        () => true,
        () => false,
      );

      (back ? restored : named).push(path);
    }

    guard.strays.clear();

    return {
      failure: { code: "outside-file", message: strayMessage(paths, restored, named) },
      putBack: named.length === 0,
    };
  };

  const warnAfterStop = (
    live: Live,
    slot: GenerationSlot,
    attempt: number,
    outside: Strayed | null,
  ): void => {
    const stoppedHere = slot.state === "stopped" && live.attempts.get(slot.key) === attempt + 1;

    if (outside === null || !stoppedHere) return;

    if (outside.putBack && slot.failure === null) return;
    slot.failure = outside.failure;
    changed();
    saveRecord(live);
  };

  const pendingStrays = (except?: GenerationSlot): Map<string, string> => {
    const pending = new Map<string, string>();

    for (const [key, guard] of lives.flatMap((other) => [...other.guards.entries()])) {
      if (except !== undefined && key.startsWith(`${except.key}#`)) continue;

      for (const path of guard.strays) {
        const kept = guard.kept.get(path);

        if (kept !== undefined) pending.set(path, kept);
      }
    }

    return pending;
  };

  const keptFiles = async (
    live: Live,
    own: ReadonlySet<string> = new Set(live.job.slots.map((slot) => normalize(slot.file))),
  ): Promise<Map<string, string>> => {
    const switchPath = live.switchPath;
    const pending = pendingStrays();

    const read = async (path: string): Promise<string | null> =>
      pending.get(normalize(path)) ??
      (await readFile(join(deps.cwd, path), "utf8").catch(() => null));

    const source = await read(switchPath);
    const kept = new Map<string, string>();

    if (source === null) return kept;
    kept.set(normalize(switchPath), source);

    const keep = async (path: string | null): Promise<string | null> => {
      if (path === null || own.has(normalize(path)) || kept.has(normalize(path))) return null;
      const body = await read(path);

      if (body !== null) kept.set(normalize(path), body);

      return body;
    };

    for (const direction of readDirections(source)) {
      const path = await componentFile(deps.cwd, switchPath, direction.from);
      const body = await keep(path);

      if (path === null || body === null) continue;

      for (const match of body.matchAll(/(?:from\s+|import\s*\(?\s*)["'](\.{1,2}\/[^"']+)["']/g)) {
        await keep(await componentFile(deps.cwd, path, match[1] ?? ""));
      }
    }

    return kept;
  };

  const follow =
    (live: Live, slot: GenerationSlot, attempt: number) =>
    (line: string): void => {
      const guard = live.guards.get(guardKey(slot, attempt));

      for (const path of editedFiles(live.agent.id, line, deps.cwd)) {
        if (guard === undefined || path === normalize(slot.file) || guard.strays.has(path))
          continue;
        guard.strays.add(path);

        if (guard.strays.size > 1 || !owns(live, slot, attempt)) continue;
        const running = live.runs.get(slot.key);

        if (running !== undefined) detach(live, running.stop(), () => {});
      }

      const activity = activityFrom(live.agent.id, line, deps.cwd);

      if (activity === null || activity === slot.activity || !owns(live, slot, attempt)) return;
      slot.activity = activity;
      changed();
    };

  const build = async (live: Live, slot: GenerationSlot, attempt: number): Promise<void> => {
    const concept = live.concepts.get(slot.key);

    if (concept === undefined || !owns(live, slot, attempt)) return;
    slot.state = "building";

    if (slot.startedAt === null) slot.startedAt = now();
    slot.endedAt = null;
    slot.failure = null;
    slot.fixed = false;
    slot.layout = [];
    slot.activity = null;
    changed();

    const key = guardKey(slot, attempt);

    if (!live.guards.has(key))
      live.guards.set(key, { kept: await keptFiles(live), strays: new Set() });

    try {
      if (!owns(live, slot, attempt)) return;
      await buildOwned(live, slot, attempt, concept);
    } finally {
      live.guards.delete(key);
    }
  };

  const watchDraft = (live: Live, slot: GenerationSlot, attempt: number) => {
    const path = join(deps.cwd, slot.file);
    let active = true;
    let checking = false;
    let dirty = false;

    const current = () =>
      active && !closed && owns(live, slot, attempt) && slot.state === "building";

    const close = () => {
      active = false;
      unwatchFile(path, saved);
    };

    const inspect = async () => {
      while (dirty && current()) {
        dirty = false;
        const source = await readFile(path, "utf8").catch(() => "");

        if (!current() || !source.trim() || source === placeholderSource(pascal(slot.key)))
          continue;
        const report = await deps.render(slot.title).catch(() => null);

        if (!report || report.errors.length || !current() || dirty) continue;
        close();
        slot.draft = true;
        changed();
      }
    };

    function saved() {
      if (!current()) return;
      dirty = true;

      if (checking) return;
      checking = true;
      detach(
        live,
        inspect().finally(() => {
          checking = false;
        }),
        () => {},
      );
    }

    watchFile(path, { persistent: false, interval: 250 }, saved);

    return close;
  };

  const buildOwned = async (
    live: Live,
    slot: GenerationSlot,
    attempt: number,
    concept: Concept,
  ): Promise<void> => {
    protectedSlots.delete(slot);
    const others = [...live.concepts.values()].filter((other) => other !== concept);

    const streaming = streamsWrite(live);

    const prompt = buildPrompt({
      streaming,
      progressive: live.progressive === true,
      surface: live.job.surface,
      brief: live.job.brief,
      concept,
      others,
      file: slot.file,
      name: pascal(slot.key),
      stack: live.stack,
      facts: live.facts ?? "",
      base: live.base,
    });

    const buildRun = runRecord(prompt);
    const own = attemptRecord(live, slot.key, attempt);

    if (own !== undefined) own.build = buildRun;

    const stream = streaming
      ? observeWrite(deps.cwd, slot.file, pascal(slot.key), (parts) => {
          if (closed || !owns(live, slot, attempt) || slot.state !== "building" || slot.draft)
            return;
          slot.writing = parts;
          changed();
        })
      : undefined;

    const building = run(
      live.agent,
      builderArgs(live, prompt),
      BUILD_DEADLINE_MS,
      follow(live, slot, attempt),
      stream?.take,
    );

    live.runs.set(slot.key, building);
    const closeDraft = live.progressive ? watchDraft(live, slot, attempt) : undefined;

    const outcome = await building.done.finally(() => {
      stream?.close();
      closeDraft?.();
    });

    ended(live.agent, buildRun, outcome);
    saveRecord(live);
    const outside = await strayed(live, slot, attempt);

    if (!owns(live, slot, attempt)) return warnAfterStop(live, slot, attempt, outside);

    if (live.runs.get(slot.key) === building) live.runs.delete(slot.key);

    const written =
      outside === null ? await readFile(join(deps.cwd, slot.file), "utf8").catch(() => "") : null;

    if (!owns(live, slot, attempt)) return;

    if (outside !== null) {
      await fail(live, slot, attempt, outside.failure);
    } else if (outcome.timedOut) {
      await fail(live, slot, attempt, {
        code: "too-slow",
        message: `The build took longer than ${BUILD_DEADLINE_MS / 60_000} minutes, so Leglas stopped it.`,
      });
    } else if (outcome.error !== null || outcome.code !== 0) {
      await fail(live, slot, attempt, failureOf(live.agent, outcome));
    } else if (written === placeholderSource(pascal(slot.key))) {
      await fail(live, slot, attempt, {
        code: "not-written",
        message: "The build finished without writing its file.",
      });
    } else {
      slot.state = "checking";
      slot.activity = null;
      changed();
      await check(live, slot, attempt);
    }

    settle(live);
    changed();
    saveRecord(live);
  };

  const ownReport = async (
    live: Live,
    slot: GenerationSlot,
    attempt: number,
  ): Promise<{ errors: string[]; layout: string[]; frame: Buffer | null } | null> => {
    const others = live.job.slots.filter((other) => other !== slot);
    const until = now() + BUILD_DEADLINE_MS + FIX_DEADLINE_MS;

    for (;;) {
      const report = await deps.render(slot.title, { picture: live.record !== null });

      if (!owns(live, slot, attempt)) return null;
      const errors = report?.errors ?? [];
      const names = (file: string): boolean => errors.some((error) => error.includes(file));

      const pending = [...pendingStrays(slot).keys()];

      const waiting =
        !names(slot.file) &&
        (pending.some(names) ||
          others.some(
            (other) =>
              (other.state === "building" || other.state === "checking") && names(other.file),
          ));

      if (!waiting || now() >= until) {
        return {
          errors: errors.filter((error) => !others.some((other) => error.includes(other.file))),
          layout: [...(report?.layout ?? [])],
          frame: report?.frame ?? null,
        };
      }

      await wait(RECHECK_MS);

      if (!owns(live, slot, attempt)) return null;
    }
  };

  const check = async (live: Live, slot: GenerationSlot, attempt: number): Promise<void> => {
    let report = await ownReport(live, slot, attempt);

    if (report === null) return;
    rendered(live, slot, attempt, report);

    if (report.errors.length > 0 || report.layout.length > 0) {
      const repairs = report.errors.length > 0;
      const found = report.layout;

      const working = repairs
        ? null
        : await readFile(join(deps.cwd, slot.file), "utf8").catch(() => null);

      if (!owns(live, slot, attempt)) return;

      const paused = live.guards.get(guardKey(slot, attempt))?.paused;

      if (paused) {
        if (!repairs) {
          slot.layout = found;
          slot.state = "ready";
          slot.endedAt = now();

          return;
        }

        const recovery = `.leglas/recovery/${randomUUID()}.tsx`;
        const why = `${report.errors[0]} Automatic repair paused. ${paused}`;

        try {
          const source = await readFile(join(deps.cwd, slot.file));
          const path = join(deps.cwd, recovery);
          await mkdir(dirname(path), { recursive: true });

          if (!owns(live, slot, attempt)) return;
          await writeFile(path, source, { flag: "wx" });
        } catch {
          if (!owns(live, slot, attempt)) return;
          slot.state = "failed";
          slot.endedAt = now();
          slot.failure = {
            code: "broken",
            message: `${why} Could not save a copy. Back up ${slot.file} before retrying.`,
          };

          return;
        }

        if (owns(live, slot, attempt))
          await fail(live, slot, attempt, {
            code: "broken",
            message: `${why} Draft saved in ${recovery}.`,
          });

        return;
      }

      const prompt = fixPrompt({ file: slot.file, errors: report.errors, layout: report.layout });
      const fixRun = runRecord(prompt);
      const own = attemptRecord(live, slot.key, attempt);

      if (own !== undefined) own.fix = fixRun;

      const fixing = run(
        live.agent,
        live.agent.build(prompt),
        FIX_DEADLINE_MS,
        follow(live, slot, attempt),
      );

      live.runs.set(slot.key, fixing);
      const outcome = await fixing.done;
      ended(live.agent, fixRun, outcome);
      const outside = await strayed(live, slot, attempt);

      if (!owns(live, slot, attempt)) return warnAfterStop(live, slot, attempt, outside);
      slot.activity = null;
      changed();

      if (live.runs.get(slot.key) === fixing) live.runs.delete(slot.key);

      let failure: GenerationFailure | null =
        outside?.failure ??
        (outcome.timedOut
          ? { code: "too-slow", message: "The fix took too long, so Leglas stopped it." }
          : outcome.error !== null || outcome.code !== 0
            ? failureOf(live.agent, outcome)
            : null);

      if (failure === null) {
        slot.fixed = repairs;
        report = await ownReport(live, slot, attempt);

        if (report === null) return;
        rendered(live, slot, attempt, report);

        if (report.errors.length > 0) {
          failure = {
            code: "broken",
            message: `The page still reports: ${report.errors[0] ?? ""}`,
          };
        }
      }

      const worse = failure === null && !repairs && report.layout.length > found.length;

      if (failure !== null || worse) {
        if (working !== null && outside?.putBack !== false) {
          const restored = await writeFile(join(deps.cwd, slot.file), working, "utf8").then(
            () => true,
            () => false,
          );

          if (!owns(live, slot, attempt)) return;

          if (restored) {
            slot.fixed = false;
            slot.layout = found;
            slot.state = "ready";
            slot.endedAt = now();

            return;
          }
        }

        if (failure !== null) {
          await fail(live, slot, attempt, failure);

          return;
        }
      }
    }

    slot.layout = report.layout;
    slot.state = "ready";
    slot.endedAt = now();
  };

  const freeTitle = (title: string, taken: Set<string>): string => {
    let candidate = title;

    for (let suffix = 2; taken.has(candidate); suffix += 1) candidate = `${title} ${suffix}`;
    taken.add(candidate);

    return candidate;
  };

  const plan = async (live: Live, existing: readonly string[]): Promise<void> => {
    const { job } = live;

    const prompt = planPrompt({
      surface: job.surface,
      brief: job.brief,
      count: job.count,
      existing,
      base: live.base,
    });

    const planRun: RunRecord & { concepts: Concept[] } = { ...runRecord(prompt), concepts: [] };

    if (live.record !== null) live.record.plan = planRun;
    const planning = run(live.agent, live.agent.plan(prompt), PLAN_DEADLINE_MS);

    live.plan = planning;
    const outcome = await planning.done;
    live.plan = null;
    ended(live.agent, planRun, outcome);
    saveRecord(live);

    if (job.state !== "planning") return;

    if (outcome.timedOut || outcome.error !== null || outcome.code !== 0) {
      job.state = "failed";
      job.error = outcome.timedOut
        ? "Planning took too long, so Leglas stopped it."
        : failureOf(live.agent, outcome).message;
      job.endedAt = now();
      changed();
      saveRecord(live);

      return;
    }

    let concepts: Concept[];

    try {
      concepts = parseConcepts(live.agent.result(outcome.lines) ?? "", job.count);
    } catch (error) {
      job.state = "failed";
      job.error = error instanceof Error ? error.message : String(error);
      job.endedAt = now();
      changed();
      saveRecord(live);

      return;
    }

    planRun.concepts = concepts;

    live.facts = factsBlock(
      await readProjectFacts(deps.cwd, live.switchPath, live.base?.key ?? null),
      job.surface,
      live.base,
    );
    const slug = surfaceSlug(job.surface);
    const keys = new Set(existing);
    const titles = new Set(await deps.titles());
    const folder = dirname(live.switchPath);
    const slots: GenerationSlot[] = [];

    const extension = live.switchPath.endsWith(".jsx") ? "jsx" : "tsx";

    // SAFETY: A placeholder cannot overwrite a sibling component outside the switch.
    const directionOrFileExists = async (key: string): Promise<boolean> =>
      keys.has(key) || (await isFile(join(deps.cwd, folder, `${key}.${extension}`)));

    for (const concept of concepts) {
      let key = `${slug}-${concept.key}`;

      for (let suffix = 2; await directionOrFileExists(key); suffix += 1)
        key = `${slug}-${concept.key}-${suffix}`;
      keys.add(key);
      const title = freeTitle(concept.title, titles);

      live.concepts.set(key, { ...concept, title });
      slots.push({
        key,
        title,
        idea: concept.idea,
        file: join(folder, `${key}.${extension}`),
        state: "building",
        startedAt: null,
        endedAt: null,
        failure: null,
        fixed: false,
        layout: [],
        activity: null,
      });
    }

    const source = await readFile(join(deps.cwd, live.switchPath), "utf8");

    for (const slot of slots) {
      await writeFile(join(deps.cwd, slot.file), placeholderSource(pascal(slot.key)), {
        encoding: "utf8",
        flag: "wx",
      });
    }

    await writeFile(
      join(deps.cwd, live.switchPath),
      addSlots(
        source,
        slots.map((slot) => ({ key: slot.key, name: pascal(slot.key) })),
      ),
      "utf8",
    );

    const kept = await keptFiles(live, new Set(slots.map((slot) => normalize(slot.file))));

    for (const slot of slots) {
      await serially(() =>
        deps.register({
          title: slot.title,
          url: `/?v-${slug}=${slot.key}`,
          note: slot.idea,
          ...provenance(job),
        }),
      );
    }

    job.slots = slots;

    if (live.record !== null) {
      live.record.directions = slots.map((slot) => ({
        key: slot.key,
        file: slot.file,
        attempts: [],
      }));
    }

    if (job.state !== "planning") {
      for (const slot of slots) {
        slot.state = "stopped";
        slot.endedAt = now();
      }

      changed();
      saveRecord(live);

      return;
    }

    job.state = "building";
    job.plannedAt = now();
    changed();

    const builds = job.slots.map((slot) => {
      const attempt = begin(live, slot);
      live.guards.set(guardKey(slot, attempt), { kept, strays: new Set() });
      opened(live, slot, attempt, "plan");

      return guarded(build(live, slot, attempt), (message) => lost(live, slot, attempt, message));
    });

    saveRecord(live);
    await Promise.all(builds);
  };

  const ensurePlaceholder = async (live: Live, slot: GenerationSlot) => {
    protectedSlots.add(slot);
    const found = await locateDirection(deps.cwd, "/?v-" + live.job.surface + "=" + slot.key);

    if (!found?.placeholder || found.file !== slot.file)
      throw new Error("The source changed. Reopen Leglas to review the file before building.");
  };

  const find = (id: string): Live | undefined => lives.find((live) => live.job.id === id);

  const stop = async (id: string, key?: string): Promise<boolean> => {
    const live = find(id);

    if (live === undefined) return false;
    const { job } = live;

    if (key === undefined && job.state === "planning") {
      job.state = "stopped";
      job.endedAt = now();
      changed();
      noted(live, "stop", null);
      await live.plan?.stop();
      await drain(live);

      return true;
    }

    const running = job.slots.filter(
      (slot) =>
        (key === undefined || slot.key === key) &&
        (slot.state === "building" || slot.state === "checking"),
    );

    const targets = running.filter((slot) => !failing.has(slot));
    const alreadyFailing = running.flatMap((slot) => failing.get(slot) ?? []);

    for (const slot of targets) {
      begin(live, slot);
      slot.state = "stopped";
      slot.endedAt = now();
    }

    settle(live);
    changed();

    if (targets.length > 0) noted(live, "stop", key ?? null);
    await Promise.all([...targets.map((slot) => release(live, slot)), ...alreadyFailing]);

    return running.length > 0;
  };

  return {
    async recover(previews) {
      const switches = new Map<string, Promise<string | null>>();

      for (const { title, url, note } of previews) {
        if (!note || !url.startsWith("/?v-")) continue;
        const found = await locateDirection(deps.cwd, url, switches).catch(() => null);

        if (!found?.placeholder) continue;
        const { key, surface, file, switchPath } = found;

        const last =
          deps.record?.() === false
            ? null
            : await previousAttempt(deps.cwd, { key, file, title }).catch(() => null);

        const choice = last?.agent ?? (await readAgentChoice(deps.cwd)).agent;
        const agent = choice === "codex" ? "codex" : "claude";
        const failed = last?.state === "failed";

        const slot: GenerationSlot = {
          key,
          title,
          idea: note,
          file,
          state: failed ? "failed" : "stopped",
          failure: {
            code: last?.code ?? "unexpected",
            message:
              last?.message ?? "This build did not finish. Start it again when you’re ready.",
          },
          startedAt: null,
          endedAt: now(),
          layout: [],
          fixed: false,
          activity: null,
        };

        const job: GenerationJob = {
          id: "recover-" + randomUUID(),
          surface,
          brief: last?.brief || note,
          count: 1,
          state: failed ? "done" : "stopped",
          startedAt: now(),
          plannedAt: null,
          endedAt: now(),
          error: null,
          slots: [slot],
          basedOn: null,
          agent,
        };

        lives.push({
          job,
          concepts: new Map([[key, { key, title, idea: note }]]),
          runs: new Map(),
          plan: null,
          switchPath,
          facts: null,
          stack: await stackOf(deps.cwd, switchPath),
          attempts: new Map(),
          base: null,
          agent: agent === "codex" ? codex(await codexServers(deps.codexHome)) : CLAUDE,
          guards: new Map(),
          pending: new Set(),
          record: null,
          recovered: true,
        });
      }
    },
    async start(request) {
      if (closed) return { ok: false, error: "Leglas is closing." };

      const agent = request.agent.agent;

      if (agent !== "claude" && agent !== "codex") {
        return {
          ok: false,
          error:
            "Building directions runs on Claude or Codex. Choose one of them as the agent to use it.",
        };
      }

      const count = Math.floor(request.count);

      if (!Number.isFinite(count) || count < 1 || count > MAX_DIRECTIONS) {
        return { ok: false, error: `Ask for between 1 and ${MAX_DIRECTIONS} directions.` };
      }

      const brief = request.brief.trim();
      const base = request.basedOn ?? null;

      if (brief === "" && base === null)
        return { ok: false, error: "Describe what the directions are for." };
      const slug = surfaceSlug(request.surface);

      if (slug === "") return { ok: false, error: "Name the surface to build directions for." };

      if (busy()) return { ok: false, error: BUSY };

      const switchPath = await findSwitch(deps.cwd, slug);

      if (switchPath === null) {
        return {
          ok: false,
          error: `The ${slug} has no switch file yet. Run \`leglas new ${slug} --from <your component>\` and render ${pascal(slug)}Switch where the ${slug} is, then build directions into it.`,
        };
      }

      const existing = directionKeys(await readFile(join(deps.cwd, switchPath), "utf8"));

      if (base !== null && !existing.includes(base.key)) {
        return {
          ok: false,
          error: `${base.title} is not a direction of the ${slug}, so Leglas cannot build variations of it.`,
        };
      }

      const unbuilt =
        base === null
          ? undefined
          : lives
              .flatMap((kept) => kept.job.slots)
              .find((slot) => slot.key === base.key && slot.state !== "ready");

      if (base !== null && unbuilt !== undefined) {
        return {
          ok: false,
          error: `${base.title} has no finished design yet, so there is nothing to vary. Retry it first.`,
        };
      }

      const job: GenerationJob = {
        id: `gen-${now().toString(36)}`,
        surface: slug,
        brief,
        count,
        state: "planning",
        startedAt: now(),
        plannedAt: null,
        endedAt: null,
        error: null,
        slots: [],
        basedOn: base?.title ?? null,
        agent,
      };

      const live: Live = {
        job,
        progressive: request.progressive === true,
        concepts: new Map(),
        runs: new Map(),
        plan: null,
        switchPath,
        facts: null,
        stack: await stackOf(deps.cwd, switchPath),
        attempts: new Map(),
        base,
        agent: agent === "codex" ? codex(await codexServers(deps.codexHome)) : CLAUDE,
        guards: new Map(),
        pending: new Set(),
        record: null,
      };

      const recording = deps.record?.() !== false;

      if (recording) {
        if (base !== null) await records.flush();
        await records.prune();
      }

      const baseSet =
        base === null || !recording ? null : await setOfKey(deps.cwd, base.key).catch(() => null);

      if (busy()) return { ok: false, error: BUSY };

      lives.push(live);

      const completed = lives.filter((item) => !item.recovered);

      if (completed.length > KEPT_JOBS) lives.splice(lives.indexOf(completed[0]!), 1);

      changed();

      if (recording) {
        live.record = {
          version: 1,
          id: job.id,
          surface: slug,
          brief,
          count,
          agent,
          args: argsOf(live),
          basedOn: base === null ? null : { title: base.title, key: base.key, set: baseSet },
          state: job.state,
          error: null,
          startedAt: job.startedAt,
          plannedAt: null,
          endedAt: null,
          plan: null,
          directions: [],
        };
        saveRecord(live);

        if (base !== null && baseSet !== null) {
          records.event(baseSet, {
            at: now(),
            kind: "more-like",
            direction: base.key,
            detail: job.id,
          });
        }
      }

      detach(live, plan(live, existing), (message) => {
        job.state = "failed";
        job.error = message;
        job.endedAt = now();
        changed();
        saveRecord(live);
      });

      return { ok: true, job: copy(job) };
    },

    snapshot: () => lives.map((live) => copy(live.job)),

    stop,

    retry(id, key) {
      const live = find(id);
      const slot = live?.job.slots.find((candidate) => candidate.key === key);

      if (
        closed ||
        live === undefined ||
        slot === undefined ||
        (slot.state !== "failed" && slot.state !== "stopped") ||
        live.runs.has(slot.key)
      )
        return false;

      const attempt = begin(live, slot);
      slot.state = "building";
      slot.startedAt = now();
      slot.failure = null;
      opened(live, slot, attempt, "retry");
      detach(
        live,
        (live.recovered ? ensurePlaceholder(live, slot) : restore(slot)).then(() =>
          build(live, slot, attempt),
        ),
        (message) => lost(live, slot, attempt, message),
      );
      live.job.state = "building";
      live.job.endedAt = null;
      changed();
      noted(live, "retry", slot.key);

      return true;
    },

    replace(id, key) {
      const live = find(id);
      const slot = live?.job.slots.find((candidate) => candidate.key === key);

      if (
        closed ||
        live === undefined ||
        slot === undefined ||
        slot.state === "building" ||
        slot.state === "checking" ||
        live.runs.has(slot.key)
      )
        return false;

      const attempt = begin(live, slot);
      slot.state = "building";
      slot.startedAt = now();
      slot.failure = null;
      opened(live, slot, attempt, "replace");
      live.job.state = "building";
      live.job.endedAt = null;
      changed();
      noted(live, "replace", slot.key);

      const replacing = async (): Promise<void> => {
        if (live.recovered) {
          await ensurePlaceholder(live, slot);

          if (!owns(live, slot, attempt)) return;
        }

        const prompt = replacePrompt({
          surface: live.job.surface,
          brief: live.job.brief,
          avoid: [...live.concepts.values()],
          base: live.base,
        });

        const ideaRun = runRecord(prompt);
        const own = attemptRecord(live, slot.key, attempt);

        if (own !== undefined) own.ideaRun = ideaRun;
        const asking = run(live.agent, live.agent.plan(prompt), PLAN_DEADLINE_MS);

        live.runs.set(slot.key, asking);
        const outcome = await asking.done;
        ended(live.agent, ideaRun, outcome);
        saveRecord(live);

        if (!owns(live, slot, attempt)) return;

        if (live.runs.get(slot.key) === asking) live.runs.delete(slot.key);
        let concept: Concept;

        try {
          if (outcome.code !== 0) throw new Error(failureOf(live.agent, outcome).message);
          concept = parseConcepts(live.agent.result(outcome.lines) ?? "", 1)[0]!;
        } catch (error) {
          await fail(live, slot, attempt, {
            code: "unreadable-plan",
            message: error instanceof Error ? error.message : String(error),
          });
          settle(live);
          changed();
          saveRecord(live);

          return;
        }

        if (live.recovered) await ensurePlaceholder(live, slot);
        const titles = new Set(await deps.titles());

        if (!owns(live, slot, attempt)) return;
        titles.delete(slot.title);
        const title = freeTitle(concept.title, titles);
        await serially(async () => {
          await deps.unregister([slot.title]);

          return deps.register({
            title,
            url: `/?v-${surfaceSlug(live.job.surface)}=${slot.key}`,
            note: concept.idea,
            ...provenance(live.job),
          });
        });
        live.concepts.set(slot.key, { ...concept, title });
        slot.title = title;
        slot.idea = concept.idea;
        saveRecord(live);

        if (!owns(live, slot, attempt)) return;

        if (live.recovered) await ensurePlaceholder(live, slot);
        else await restore(slot);
        await build(live, slot, attempt);
      };

      detach(live, replacing(), (message) => lost(live, slot, attempt, message));

      return true;
    },

    async close() {
      closed = true;
      await Promise.race([
        Promise.all(
          lives.map(async (live) => {
            await stop(live.job.id);
            await drain(live);
          }),
        ),
        wait(KILL_GRACE_MS * 2 + 1000),
      ]);
      await Promise.race([records.flush(), wait(KILL_GRACE_MS)]);
    },
  };
}
