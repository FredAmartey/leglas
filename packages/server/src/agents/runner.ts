import { spawn as nodeSpawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { isOwnCapture } from "../requests/attachments.js";
import { commandFor, nextRequest, parseTemplate } from "./agent-command.js";
import { removeAnnotations } from "../requests/annotations.js";
import { createClaudeAgentSession, type ClaudeTurnRunner } from "./claude-agent-session.js";
import { createCodexAppServer, type CodexTurnRunner } from "./codex-app-server.js";
import { LOCAL_PREVIEWS_PATH } from "../config/local-previews.js";
import {
  KNOWN_AGENTS,
  activityFrom,
  activityVerified,
  agentEnvironment,
  readAgentChoice,
  retryFrom,
  sessionFrom,
  type AgentChoice,
  type AgentEffort,
  type SavedAgentChoice,
} from "./agents.js";
import { classifyFailure, conversationFailure, type Failure, type RetryNotice } from "./failure.js";
import {
  markFailed,
  markPickedUp,
  readRequests,
  registrationCommand,
  removeRequest,
  takeAgentTurn,
  type PendingRequest,
} from "../requests/requests.js";
import type { TimerHandle } from "../timers.js";
import { ownGroup, signalTree } from "./process-tree.js";
import { QUIET_NOTICE_MS, SILENCE_CEILING_MS } from "./silence.js";

const POLL_MS = 2000;

const OUTPUT_LINES = 20;

/**
 * How long a warm transport outlives its last use or ask. A warm transport is a
 * vendor process plus every MCP server the user configured, close to 600MB with
 * a handful of them. Five minutes covers reading two directions and coming back
 * to the composer.
 * @public
 */
export const IDLE_RELEASE_MS = 5 * 60_000;

const CANCEL_GRACE_MS = 5000;

export type RunnerState = {
  running: boolean;
  requestId: string | null;
  agent: string | null;
  activity: string | null;
  startedAt: number | null;
  /** True between a stop being asked for and the child actually going. */
  stopping: boolean;
  /**
   * The retry the vendor CLI is sitting in, if any, so a run waiting on an
   * overloaded provider doesn't look wedged.
   */
  waiting: RetryNotice | null;
  /**
   * When the agent last said anything, once it's been quiet past the notice;
   * null while it's talking. The card reads the silence against its own clock,
   * so a stall shows as a stall.
   */
  quietSince: number | null;
  failedIds: readonly string[];
};

type ActiveRunnerState = Omit<RunnerState, "failedIds">;

function isStateUpdater(
  value: ActiveRunnerState | ((state: ActiveRunnerState) => ActiveRunnerState),
): value is (state: ActiveRunnerState) => ActiveRunnerState {
  return typeof value === "function";
}

export type RunnerChild = {
  /** Set for a process Leglas spawned; a transport's turn has none. */
  pid?: number | undefined;
  stdout: NodeJS.ReadableStream;
  stderr: NodeJS.ReadableStream;
  once(event: "error", listener: (error: Error) => void): RunnerChild;
  once(
    event: "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): RunnerChild;
  kill(signal: NodeJS.Signals): boolean;
};

export type RunnerSpawn = (
  command: string,
  args: string[],
  options: { cwd: string; shell: false; stdio: ["ignore", "pipe", "pipe"]; detached: boolean },
) => RunnerChild;

export type RunnerOptions = {
  cwd: string;
  externallyAttached: () => boolean;
  /** Called whenever the process-local state exposed by snapshot changes. */
  onChange?: () => void;
  spawn?: RunnerSpawn;
  /** Injected by app-server tests; null keeps the legacy Codex CLI path. */
  codexAppServer?: CodexTurnRunner | null;
  /** Injected by Agent SDK tests; null keeps the legacy Claude CLI path. */
  claudeAgentSession?: ClaudeTurnRunner | null;
  setInterval?: (callback: () => void, milliseconds: number) => TimerHandle;
  clearInterval?: (handle: TimerHandle) => void;
  /** Injected by tests so the cancel grace period does not cost real seconds. */
  setTimeout?: (callback: () => void, milliseconds: number) => void;
  /** Injected by tests so half an hour of silence does not cost half an hour. */
  now?: () => number;
  /**
   * How a fork's prompt names the registration CLI, as the prompt composer got
   * it. Feeds the pre-approval a non-interactive CLI needs to run it; absent,
   * no allowance is granted.
   */
  leglasCommand?: string;
};

export type RunningAgent = {
  stop(): Promise<void>;
  snapshot(): RunnerState;
  /** True from before a request is claimed until its agent is gone. */
  busy(): boolean;
  cancel(id?: string): boolean;
  /** Warm the selected embedded transport without blocking the selection API. */
  prepare(agent: AgentChoice): void;
  /** Look at the queue now instead of on the next poll. */
  nudge(): void;
};

type ResolvedCommand = {
  agent: AgentChoice;
  name: string;
  command: string;
  args: string[];
  prompt: string;
  effort: AgentEffort | null;
  sessionId: string | null;
  resumed: boolean;
  images: readonly string[];
};

type ObservedTurn = { sessionId: string | null; edited: boolean; retry: RetryNotice | null };

type ChildOutcome = { ok: true; code: number } | { ok: false; error: string };

const SESSION_TURNS_CAP = 8;

function resolveCommand(
  choice: SavedAgentChoice,
  prompt: string,
  sessionId: string | null = null,
  allowedCommands: readonly string[] = [],
  images: readonly string[] = [],
): ResolvedCommand | null {
  if (choice.agent === null) return null;

  if (choice.agent === "custom") {
    if (choice.run === null) return null;
    const parsed = parseTemplate(choice.run);

    if (!parsed.ok) return null;

    return {
      agent: "custom",
      name: "Custom",
      ...commandFor(parsed.template, prompt),
      prompt,
      effort: null,
      sessionId: null,
      resumed: false,
      images: [],
    };
  }

  const adapter = KNOWN_AGENTS[choice.agent];

  const allow =
    allowedCommands.length > 0 && "allowArgs" in adapter ? adapter.allowArgs(allowedCommands) : [];

  if (sessionId !== null && "resumeArgs" in adapter) {
    return {
      agent: choice.agent,
      name: adapter.name,
      command: adapter.binary,
      args: [...adapter.resumeArgs(sessionId, prompt, choice.effort, images), ...allow],
      prompt,
      effort: choice.effort,
      sessionId,
      resumed: true,
      images,
    };
  }

  return {
    agent: choice.agent,
    name: adapter.name,
    command: adapter.binary,
    args: [...adapter.args(prompt, choice.effort, images), ...allow],
    prompt,
    effort: choice.effort,
    sessionId: null,
    resumed: false,
    images,
  };
}

function lineReader(stream: NodeJS.ReadableStream, onLine: (line: string) => void): () => void {
  let buffered = "";

  const flush = () => {
    if (buffered === "") return;
    onLine(buffered.replace(/\r$/, ""));
    buffered = "";
  };

  stream.on("data", (chunk: string | Buffer) => {
    buffered += chunk.toString();
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";

    for (const line of lines) onLine(line.replace(/\r$/, ""));
  });
  stream.on("end", flush);

  return flush;
}

function defaultSpawn(
  command: string,
  args: string[],
  options: { cwd: string; shell: false; stdio: ["ignore", "pipe", "pipe"]; detached: boolean },
): RunnerChild {
  return nodeSpawn(command, args, { ...options, env: agentEnvironment() });
}

/**
 * Runs queued requests through the chosen local agent, one at a time. An
 * attached watcher goes first, since it already shows the agent's output in a
 * terminal and a second agent would edit the same tree.
 * @public
 */
export function startRunner(options: RunnerOptions): RunningAgent {
  const spawn = options.spawn ?? defaultSpawn;

  const codexAppServer =
    options.codexAppServer === undefined
      ? options.spawn === undefined
        ? createCodexAppServer(options.cwd)
        : null
      : options.codexAppServer;

  const claudeAgentSession =
    options.claudeAgentSession === undefined
      ? options.spawn === undefined
        ? createClaudeAgentSession(
            options.cwd,
            options.leglasCommand === undefined
              ? []
              : [`${options.leglasCommand} show`, registrationCommand(options.leglasCommand)],
          )
        : null
      : options.claudeAgentSession;

  const setEvery =
    options.setInterval ?? ((callback, milliseconds) => setInterval(callback, milliseconds));

  const clearEvery = options.clearInterval ?? ((handle) => clearInterval(handle));

  const failed = new Set<string>();

  const setLater =
    options.setTimeout ??
    ((callback: () => void, milliseconds: number) => {
      setTimeout(callback, milliseconds).unref?.();
    });

  const now = options.now ?? (() => Date.now());

  let state: ActiveRunnerState = {
    running: false,
    requestId: null,
    agent: null,
    activity: null,
    startedAt: null,
    stopping: false,
    waiting: null,
    quietSince: null,
  };

  const setState = (
    next: ActiveRunnerState | ((current: ActiveRunnerState) => ActiveRunnerState),
  ): void => {
    state = isStateUpdater(next) ? next(state) : next;
    options.onChange?.();
  };

  let stopped = false;
  let ticking: Promise<void> | null = null;
  let pendingNudges = 0;
  let stopPromise: Promise<void> | null = null;

  let active: {
    child: RunnerChild | null;
    requestId: string;
    cancelled: boolean;
    controller: AbortController;
    abandon: () => void;
    heardAt: number;
    silenced: boolean;
    spawned: boolean;
  } | null = null;

  let activeAgent: AgentChoice | null = null;
  let desiredAgent: AgentChoice | null = null;

  const transportFor = (agent: AgentChoice) =>
    agent === "codex" ? codexAppServer : agent === "claude" ? claudeAgentSession : null;

  const releaseAllBut = (keep: AgentChoice | null) => {
    for (const other of ["codex", "claude"] as const) {
      if (other === keep) continue;

      if (active !== null && activeAgent === other) continue;
      void transportFor(other)
        ?.release()
        .catch(() => {});
    }
  };

  let idleGeneration = 0;

  const armIdleRelease = () => {
    if (stopped) return;
    const generation = ++idleGeneration;
    setLater(() => {
      if (generation !== idleGeneration || stopped) return;

      if (active !== null) {
        armIdleRelease();

        return;
      }

      for (const transport of [codexAppServer, claudeAgentSession]) {
        void transport?.release().catch(() => {});
      }
    }, IDLE_RELEASE_MS);
  };

  const prepare = (agent: AgentChoice): void => {
    if (stopped) return;
    desiredAgent = agent;
    releaseAllBut(agent);
    void transportFor(agent)
      ?.warm(resumable(agent))
      .catch(() => {});
    armIdleRelease();
  };

  const sessions = new Map<AgentChoice, { id: string; turns: number }>();

  const resumable = (agent: AgentChoice): string | null => {
    const session = sessions.get(agent);

    return session !== undefined && session.turns < SESSION_TURNS_CAP ? session.id : null;
  };

  const idle = () => {
    setState({
      running: false,
      requestId: null,
      agent: null,
      activity: null,
      startedAt: null,
      stopping: false,
      waiting: null,
      quietSince: null,
    });
  };

  const rememberLine = (lines: string[], line: string) => {
    lines.push(line);

    if (lines.length > OUTPUT_LINES) lines.splice(0, lines.length - OUTPUT_LINES);
  };

  const reportFailure = async (
    request: PendingRequest,
    failure: Failure,
    lines: readonly string[],
  ): Promise<void> => {
    await markFailed(options.cwd, request.id, failure).catch(() => {});
    // SAFETY: The queue write must finish before readers see the failure in memory.
    failed.add(request.id);

    if (failure.code === "cancelled") {
      console.error(`Leglas stopped the run for ${request.title}.`);

      return;
    }

    console.error(`Leglas agent failed for ${request.title}: ${failure.message}`);

    for (const line of lines) console.error(`  ${line}`);
  };

  const runChild = async (
    request: PendingRequest,
    resolved: ResolvedCommand,
    lines: string[],
    observed: ObservedTurn,
  ): Promise<ChildOutcome> => {
    const persistent =
      resolved.agent === "codex"
        ? codexAppServer
        : resolved.agent === "claude"
          ? claudeAgentSession
          : null;

    const controller = new AbortController();

    const current: NonNullable<typeof active> = {
      child: null,
      requestId: request.id,
      cancelled: false,
      controller,
      abandon: () => {},
      heardAt: now(),
      silenced: false,
      spawned: false,
    };

    // SAFETY: Stop must work during startup, before a child process exists.
    active = current;
    activeAgent = resolved.agent;

    const cancelled = (): ChildOutcome => ({ ok: false, error: "cancelled" });
    const silent = (): ChildOutcome => ({ ok: false, error: "silent" });

    const heard = () => {
      current.heardAt = now();

      if (active === current && state.quietSince !== null) {
        setState((value) => ({ ...value, quietSince: null }));
      }
    };

    const startPersistent = async (): Promise<RunnerChild> => {
      if (persistent === null) throw new Error("No persistent transport.");

      const starting = persistent.run(
        {
          prompt: resolved.prompt,
          effort: resolved.effort,
          sessionId: resolved.sessionId,
          images: resolved.images,
        },
        controller.signal,
      );

      return new Promise<RunnerChild>((resolve, reject) => {
        current.abandon = () => {
          void persistent
            .release()
            .catch(() => {})
            .then(() => reject(new Error("cancelled")));
        };

        void starting.then(
          (child) => {
            if (controller.signal.aborted) {
              try {
                child.kill("SIGKILL");
              } catch {}

              reject(new Error("cancelled"));

              return;
            }

            resolve(child);
          },
          (cause: unknown) => reject(cause),
        );
      });
    };

    const spawnAgent = (): RunnerChild => {
      const child = spawn(resolved.command, resolved.args, {
        cwd: options.cwd,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        ...ownGroup(),
      });

      current.spawned = true;

      return child;
    };

    try {
      let child: RunnerChild;

      try {
        child = persistent !== null ? await startPersistent() : spawnAgent();
      } catch (error) {
        // SAFETY: Falling back after a silence timeout could repeat the same request.
        if (current.silenced) return silent();

        if (current.cancelled || stopped || controller.signal.aborted) return cancelled();

        if (persistent !== null) {
          try {
            child = spawnAgent();
          } catch (fallbackError) {
            return {
              ok: false,
              error: fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
            };
          }
        } else {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }

      current.child = child;

      if (current.cancelled || stopped || controller.signal.aborted) {
        try {
          signalChild(current, "SIGTERM");
        } catch {}

        return current.silenced ? silent() : cancelled();
      }

      const stdoutFlush = lineReader(child.stdout, (line) => {
        heard();
        rememberLine(lines, line);
        const sessionId = sessionFrom(resolved.agent, line);

        if (sessionId !== null) observed.sessionId = sessionId;
        const retry = retryFrom(resolved.agent, line);

        if (retry !== null) {
          observed.retry = retry;

          if (active === current) setState((value) => ({ ...value, waiting: retry }));
        }

        const activity = activityFrom(resolved.agent, line, options.cwd);

        if (activity !== null) {
          if (activity.startsWith("editing")) observed.edited = true;

          if (active === current) {
            setState((value) => ({ ...value, activity, waiting: null }));
          }
        }
      });

      const stderrFlush = lineReader(child.stderr, (line) => {
        heard();
        rememberLine(lines, line);
      });

      return await new Promise<ChildOutcome>((resolve) => {
        let settled = false;

        const settle = (outcome: ChildOutcome) => {
          if (settled) return;
          settled = true;
          stdoutFlush();
          stderrFlush();
          resolve(outcome);
        };

        current.abandon = () => settle(current.silenced ? silent() : cancelled());

        child.once("error", (error) => {
          if (current.cancelled) return settle(cancelled());

          if (current.silenced) return settle(silent());
          settle({ ok: false, error: error.message });
        });
        child.once("close", (code, signal) => {
          if (current.cancelled) return settle(cancelled());

          if (current.silenced) return settle(silent());

          if (signal !== null) return settle({ ok: false, error: `stopped by ${signal}` });
          settle({ ok: true, code: code ?? 0 });
        });
      });
    } finally {
      if (active === current) active = null;
    }
  };

  const registered = (): Promise<string | null> =>
    readFile(join(options.cwd, LOCAL_PREVIEWS_PATH), "utf8").catch(() => null);

  const handle = async (request: PendingRequest, choice: SavedAgentChoice): Promise<void> => {
    const allowedCommands =
      options.leglasCommand === undefined
        ? []
        : [
            `${options.leglasCommand} show`,
            ...(request.mode === "variant" ? [registrationCommand(options.leglasCommand)] : []),
          ];

    const images = (
      await Promise.all(
        (request.attachments ?? []).map(async (attachment) =>
          (await isOwnCapture(options.cwd, attachment.file))
            ? resolve(options.cwd, attachment.file)
            : null,
        ),
      )
    ).filter((image): image is string => image !== null);

    let resolved = resolveCommand(
      choice,
      request.prompt,
      choice.agent === null ? null : resumable(choice.agent),
      allowedCommands,
      images,
    );

    if (resolved === null) return;

    const lines: string[] = [];
    const endTurn = await takeAgentTurn(options.cwd);

    if (endTurn === null) return;

    try {
      if (!(await markPickedUp(options.cwd, request.id))) return;

      const before = request.mode === "variant" ? await registered() : null;

      if (stopped) {
        await reportFailure(
          request,
          classifyFailure({ agent: resolved.name, error: "stopped by shutdown" }),
          [],
        );

        return;
      }

      setState({
        running: true,
        requestId: request.id,
        agent: resolved.name,
        activity: null,
        startedAt: Date.now(),
        stopping: false,
        waiting: null,
        quietSince: null,
      });

      const observed: ObservedTurn = {
        sessionId: null,
        edited: false,
        retry: null,
      };

      const agent = resolved.name;
      let outcome = await runChild(request, resolved, lines, observed);

      const verdict = (): Failure =>
        classifyFailure({
          agent,
          error: outcome.ok
            ? null
            : stopped && outcome.error === "cancelled"
              ? "stopped by shutdown"
              : outcome.error,
          exitCode: outcome.ok ? outcome.code : null,
          lines,
          retry: observed.retry,
        });

      let failure = verdict();

      if (
        !(outcome.ok && outcome.code === 0) &&
        resolved.resumed &&
        !observed.edited &&
        activityVerified(resolved.agent) &&
        conversationFailure(failure.code) &&
        !stopped
      ) {
        sessions.delete(resolved.agent);
        const cold = resolveCommand(choice, request.prompt, null, allowedCommands, images);

        if (cold !== null) {
          resolved = cold;
          observed.sessionId = null;
          observed.retry = null;
          setState((value) => ({ ...value, activity: null, waiting: null }));
          outcome = await runChild(request, resolved, lines, observed);
          failure = verdict();
        }
      }

      if (outcome.ok && outcome.code === 0) {
        if (request.mode === "variant" && (await registered()) === before) {
          sessions.delete(resolved.agent);
          await reportFailure(request, classifyFailure({ agent, error: "not-registered" }), lines);

          return;
        }

        if (observed.sessionId !== null) {
          const previous = sessions.get(resolved.agent);
          sessions.set(resolved.agent, {
            id: observed.sessionId,
            turns: resolved.resumed && previous?.id === observed.sessionId ? previous.turns + 1 : 1,
          });
        }

        if (request.mode === "replace" && request.notes !== undefined) {
          await removeAnnotations(options.cwd, request.notes).catch(() => 0);
        }

        await removeRequest(options.cwd, request.id);

        return;
      }

      sessions.delete(resolved.agent);
      await reportFailure(request, failure, lines);
    } finally {
      await endTurn();
      idle();
      activeAgent = null;
      releaseAllBut(desiredAgent ?? choice.agent);
      armIdleRelease();
    }
  };

  const tick = async (): Promise<void> => {
    if (stopped) return;
    const choice = await readAgentChoice(options.cwd);

    if (choice.agent === null || stopped) return;

    if (options.externallyAttached()) return;

    const request = nextRequest(await readRequests(options.cwd), failed);

    if (request !== null && !stopped) await handle(request, choice);
  };

  const schedule = (remember = false) => {
    if (stopped) return;

    if (ticking !== null) {
      if (remember) pendingNudges += 1;

      return;
    }

    if (options.externallyAttached()) return;

    const task = tick();
    ticking = task;
    void task
      .catch((error) =>
        console.error(`Leglas runner: ${error instanceof Error ? error.message : String(error)}`),
      )
      .finally(() => {
        if (ticking === task) ticking = null;

        if (pendingNudges > 0 && !stopped) {
          pendingNudges -= 1;
          schedule();
        }
      });
  };

  const signalChild = (current: NonNullable<typeof active>, value: NodeJS.Signals): void => {
    const { child } = current;

    if (child === null) return;

    if (current.spawned) signalTree(child, value);
    else child.kill(value);
  };

  const end = (current: NonNullable<typeof active>): void => {
    current.controller.abort();

    try {
      signalChild(current, "SIGTERM");
    } catch {}

    setLater(() => {
      if (active !== current) return;

      try {
        signalChild(current, "SIGKILL");
      } catch {}

      current.abandon();
    }, CANCEL_GRACE_MS);
  };

  const listen = (): void => {
    const current = active;

    if (current === null || current.cancelled || current.silenced) return;
    const quiet = now() - current.heardAt;

    if (quiet >= SILENCE_CEILING_MS) {
      current.silenced = true;
      setState((value) => ({ ...value, stopping: true, waiting: null, quietSince: null }));
      end(current);

      return;
    }

    if (quiet >= QUIET_NOTICE_MS && state.quietSince === null) {
      setState((value) => ({ ...value, quietSince: current.heardAt }));
    }
  };

  const timer = setEvery(() => {
    listen();
    schedule();
  }, POLL_MS);

  schedule();

  const cancel = (id?: string): boolean => {
    if (active === null || active.cancelled || active.silenced) return false;

    // SAFETY: A delayed stop must never cancel the next request.
    if (id !== undefined && active.requestId !== id) return false;
    const current = active;
    current.cancelled = true;
    failed.add(current.requestId);
    setState((value) => ({ ...value, stopping: true, waiting: null, quietSince: null }));
    end(current);

    return true;
  };

  const stop = (): Promise<void> => {
    if (stopPromise !== null) return stopPromise;
    stopped = true;
    clearEvery(timer);
    cancel();
    stopPromise = Promise.resolve(ticking)
      .catch(() => {})
      .then(() => Promise.all([codexAppServer?.close(), claudeAgentSession?.close()]))
      .then(() => {});

    return stopPromise;
  };

  return {
    stop,
    snapshot: () => ({ ...state, failedIds: [...failed] }),
    busy: () => ticking !== null,
    cancel,
    prepare,
    nudge: () => schedule(true),
  };
}
