import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  KNOWN_AGENTS,
  LEGLAS_PREFIX,
  PROMPT_TOKEN,
  classifyFailure,
  markFailed,
  markPickedUp,
  readAgentChoice,
  readRequests,
  readServerInfo,
  removeRequest,
  takeAgentTurn,
  type PendingRequest,
} from "@leglas/server";

import { WATCH_PATH, commandFor, nextRequest, parseTemplate, type WatchTemplate } from "./watch.js";
import { bodyOf, isJsonObject, type JsonValue } from "./json.js";
import { findLeglas } from "./running.js";

export type WatchDeps = { log(line: string): void; error(line: string): void };

const POLL_MS = 2000;

const HEARTBEAT_TIMEOUT_MS = 1000;

const WRONG_PROJECT = 409;

type SpawnOutcome = { ok: true; code: number } | { ok: false; error: string };

type WatchEvent =
  | { event: "watching"; command: string; agent: string | null }
  | { event: "started"; id: string; title: string; intent: string; target: string | null }
  | { event: "done"; id: string; title: string }
  | { event: "failed"; id: string; title: string; code: string; reason: string }
  | { event: "error"; message: string }
  | { event: "stopped" };

async function saveTemplate(cwd: string, run: string): Promise<void> {
  const path = join(cwd, WATCH_PATH);
  let config: { [key: string]: JsonValue } = {};

  try {
    const parsed: JsonValue = JSON.parse(await readFile(path, "utf8"));

    if (isJsonObject(parsed)) config = parsed;
  } catch {}

  config.run = run;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

function spawnAgent(
  command: string,
  args: string[],
  cwd: string,
  json: boolean,
): Promise<SpawnOutcome> {
  return new Promise((resolve) => {
    let settled = false;

    const settle = (outcome: SpawnOutcome) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };

    const child = spawn(command, args, {
      cwd,
      stdio: json ? ["inherit", 2, "inherit"] : "inherit",
    });

    child.on("error", (error) => settle({ ok: false, error: error.message }));
    child.on("close", (code, signal) =>
      settle(
        signal === null
          ? { ok: true, code: code ?? 0 }
          : { ok: false, error: `stopped by ${signal}` },
      ),
    );
  });
}

/**
 * Hands change requests to the user's own agent as they arrive, with the user's
 * keys and model; Leglas runs none. Resolves when a signal stops the watcher,
 * so the caller looks like every other command.
 * @public
 */
export async function runWatch(
  options: {
    run: string | undefined;
    port: number | undefined;
    cwd: string;
    json?: boolean;
    signal?: AbortSignal;
  },
  deps: WatchDeps,
): Promise<{ exitCode: number }> {
  const json = options.json === true;
  const emit = (event: WatchEvent): void => deps.log(JSON.stringify(event));

  const refuse = (error: string) => {
    if (json) deps.log(JSON.stringify({ ok: false, error }));
    else deps.error(error);

    return { exitCode: 1 };
  };

  const saved =
    options.run === undefined ? await readAgentChoice(options.cwd) : { agent: null, run: null };

  const raw = options.run ?? saved.run;
  let template: WatchTemplate;
  let shownCommand: string;
  let synthesizedAgent: string | null = null;

  if (raw !== null) {
    const parsed = parseTemplate(raw);

    if (!parsed.ok) return refuse(parsed.error);

    template = parsed.template;
    shownCommand = raw;
  } else if (saved.agent !== null && saved.agent !== "custom") {
    const adapter = KNOWN_AGENTS[saved.agent];
    template = {
      command: adapter.binary,
      args: adapter.terminalArgs(PROMPT_TOKEN, saved.effort),
    };
    shownCommand = [template.command, ...template.args].join(" ");
    synthesizedAgent = adapter.name;
  } else {
    return refuse(
      'Watch needs an agent command the first time: pick an agent in the interface, or pass --run "claude -p {prompt}".',
    );
  }

  if (options.run !== undefined) await saveTemplate(options.cwd, options.run).catch(() => {});

  let base: string | null = null;
  const watcher = randomUUID();
  let inflight: Promise<void> | null = null;
  let lastAnswer: "free" | "busy" = "free";

  const withoutLeglas = async (): Promise<"free" | "busy"> => {
    if (lastAnswer === "free") return "free";
    const requests = await readRequests(options.cwd);

    return requests.some((request) => request.status === "picked-up") ? "busy" : "free";
  };

  const movedElsewhere = async (): Promise<boolean> => {
    if (options.port !== undefined) return false;
    const recorded = await readServerInfo(options.cwd);

    return recorded !== null && base !== `http://127.0.0.1:${recorded.port}`;
  };

  const heartbeat = async (watching: boolean): Promise<"free" | "busy"> => {
    if (base === null) {
      const found = await findLeglas(options.cwd, options.port ?? null, fetch);

      if (!found.ok) return withoutLeglas();
      base = found.base;
    }

    try {
      const response = await fetch(`${base}${LEGLAS_PREFIX}/api/watch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          watching,
          watcher,
          working: inflight !== null,
          cwd: options.cwd,
        }),
        signal: AbortSignal.timeout(HEARTBEAT_TIMEOUT_MS),
      });

      if (!response.ok) base = null;

      if (response.status === WRONG_PROJECT) return "busy";

      const body = await bodyOf(response);
      lastAnswer = isJsonObject(body) && body.busy === true ? "busy" : "free";

      return lastAnswer;
    } catch (error) {
      if (error instanceof Error && error.name === "TimeoutError") {
        if (await movedElsewhere()) base = null;

        return "busy";
      }

      base = null;

      return withoutLeglas();
    }
  };

  if (json) {
    emit({ event: "watching", command: shownCommand, agent: synthesizedAgent });
  } else {
    if (synthesizedAgent !== null) {
      deps.log(`Using ${synthesizedAgent}, chosen in the interface.`);
    }

    deps.log(`Watching for change requests. Each one runs: ${shownCommand}`);
    deps.log("Stop with Ctrl-C.");
  }

  const failed = new Set<string>();
  let stopped = false;
  let busy = false;
  let toldToWait = false;

  const handle = async (request: PendingRequest): Promise<void> => {
    const { id, title, intent, target } = request;

    if (!(await markPickedUp(options.cwd, id))) return;

    if (json) {
      emit({ event: "started", id, title, intent, target });
    } else {
      deps.log("");
      deps.log(`  ${title}: ${intent}`);

      if (target !== null) deps.log(`    ${target}`);
    }

    const { command, args } = commandFor(template, request.prompt);
    const outcome = await spawnAgent(command, args, options.cwd, json);

    if (outcome.ok && outcome.code === 0) {
      await removeRequest(options.cwd, request.id);

      if (json) emit({ event: "done", id, title });
      else deps.log(`  done    ${title}`);

      return;
    }

    failed.add(request.id);

    const failure = classifyFailure({
      agent: (shownCommand.split(/\s+/)[0] ?? command).split("/").pop() ?? command,
      error: outcome.ok ? null : outcome.error,
      exitCode: outcome.ok ? outcome.code : null,
    });

    await markFailed(options.cwd, request.id, failure);

    if (json) {
      emit({ event: "failed", id, title, code: failure.code, reason: failure.message });
    } else {
      deps.error(`  failed  ${title}: ${failure.message}`);
      deps.error("  Left in the queue and not retried.");
    }
  };

  const tick = async (): Promise<void> => {
    if (stopped && inflight === null) return;

    if (busy) {
      void heartbeat(true);

      return;
    }

    busy = true;

    try {
      const answer = await heartbeat(true);
      const request = nextRequest(await readRequests(options.cwd), failed);

      const endTurn =
        answer === "free" && request !== null ? await takeAgentTurn(options.cwd) : null;

      if (answer === "busy" || (request !== null && endTurn === null)) {
        if (request !== null && !toldToWait && !json) {
          deps.log("Another agent is connected to this project. Waiting for it.");
        }

        toldToWait = request !== null;

        return;
      }

      toldToWait = false;

      if (request === null || endTurn === null) return;

      inflight = stopped ? null : handle(request);

      try {
        await inflight;
      } finally {
        await endTurn();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);

      if (json) emit({ event: "error", message });
      else deps.error(`  ! ${message}`);
    } finally {
      inflight = null;
      busy = false;
    }
  };

  return new Promise((resolve) => {
    const timer = setInterval(() => void tick(), POLL_MS);

    const stop = () => {
      if (stopped) return;
      stopped = true;
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      void Promise.resolve(inflight)
        .catch(() => {})
        .then(() => clearInterval(timer))
        .then(() => heartbeat(false))
        .then(() => {
          if (json) emit({ event: "stopped" });
          resolve({ exitCode: 0 });
        });
    };

    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    options.signal?.addEventListener("abort", stop, { once: true });

    if (options.signal?.aborted === true) return stop();
    void tick();
  });
}
