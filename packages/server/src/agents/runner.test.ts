import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, test, vi } from "vitest";

import { saveAgentChoice, type AgentChoiceInput } from "./agents.js";
import type { ClaudeTurnInput, ClaudeTurnRunner } from "./claude-agent-session.js";
import type { CodexTurnRunner } from "./codex-app-server.js";
import { LOCAL_PREVIEWS_PATH } from "../config/local-previews.js";
import { isString, type JsonRecord } from "../json.js";
import { required } from "../test-helpers.js";
import { appendRequest, readRequests, takeAgentTurn } from "../requests/requests.js";
import { IDLE_RELEASE_MS, startRunner, type RunnerOptions, type RunnerSpawn } from "./runner.js";
import { QUIET_NOTICE_MS, SILENCE_CEILING_MS } from "./silence.js";

const input = (title: string) => ({
  title,
  url: "/",
  intent: `change ${title}`,
  target: null,
  prompt: `prompt for ${title}`,
});

function fakeChild() {
  const emitter = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => {
      emitter.stdout.emit("end");
      emitter.stderr.emit("end");
      queueMicrotask(() => emitter.emit("close", null, "SIGTERM"));

      return true;
    }),
  });

  const close = (code: number) => {
    emitter.stdout.emit("end");
    emitter.stderr.emit("end");
    emitter.emit("close", code, null);
  };

  const say = (event: JsonRecord) => emitter.stdout.write(`${JSON.stringify(event)}\n`);

  return { child: emitter, close, say };
}

function spawner() {
  const calls: Parameters<RunnerSpawn>[] = [];
  const children: ReturnType<typeof fakeChild>[] = [];

  const spawn: RunnerSpawn = (...args) => {
    calls.push(args);
    const child = fakeChild();
    children.push(child);

    return child.child;
  };

  return { spawn, calls, children };
}

function manualClock() {
  let callback: (() => void) | null = null;
  const clearInterval = vi.fn();
  const handle = 7;

  return {
    setInterval: (next: () => void, milliseconds: number): number => {
      expect(milliseconds).toBe(2000);
      callback = next;

      return handle;
    },
    clearInterval,
    handle,
    tick: () => callback?.(),
  };
}

async function boot(
  choice: AgentChoiceInput | null,
  queue: readonly (string | Parameters<typeof appendRequest>[1])[],
  options: Partial<RunnerOptions> = {},
) {
  const cwd = mkdtempSync(join(tmpdir(), "leglas-runner-"));

  if (choice !== null) await saveAgentChoice(cwd, choice);

  for (const request of queue) {
    await appendRequest(cwd, isString(request) ? input(request) : request);
  }

  const clock = manualClock();
  const spawned = spawner();

  const runner = startRunner({
    cwd,
    externallyAttached: () => false,
    spawn: spawned.spawn,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    ...options,
  });

  return { cwd, clock, spawned, runner };
}

const EVENTUALLY_MS = 15_000;

const until = async (condition: () => Promise<boolean> | boolean): Promise<void> => {
  const deadline = Date.now() + EVENTUALLY_MS;

  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("condition never held");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const tickUntil = async (
  clock: { tick(): void },
  condition: () => Promise<boolean> | boolean,
): Promise<void> =>
  until(async () => {
    clock.tick();

    return await condition();
  });

afterEach(() => vi.restoreAllMocks());

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

type Cancelling = { signal: AbortSignal | null; finishCleanup: (() => void) | null };

type Grace = { grace: (() => void) | null };

type Handshake = { signal: AbortSignal | null };

describe("startRunner", () => {
  test("reports state changes through the optional onChange hook", async () => {
    const seen: boolean[] = [];
    const cwd = mkdtempSync(join(tmpdir(), "leglas-runner-change-"));
    await saveAgentChoice(cwd, { agent: "claude" });
    await appendRequest(cwd, input("Observed"));
    const clock = manualClock();
    const spawned = spawner();

    const runner = startRunner({
      cwd,
      externallyAttached: () => false,
      onChange: () => seen.push(runner.snapshot().running),
      spawn: spawned.spawn,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
    });

    await until(() => runner.snapshot().running);
    expect(seen).toContain(true);

    spawned.children[0]?.close(0);
    await until(() => !runner.snapshot().running);
    expect(seen.at(-1)).toBe(false);
    expect(seen.indexOf(true)).toBeLessThan(seen.lastIndexOf(false));
    await runner.stop();
  });

  test("runs requests in queue order and never overlaps children", async () => {
    const { cwd, clock, spawned, runner } = await boot({ agent: "claude", effort: "high" }, [
      "First",
      "Second",
    ]);

    await until(() => spawned.calls.length === 1);
    expect(spawned.calls[0]?.[0]).toBe("claude");
    expect(spawned.calls[0]?.[1][1]).toBe("prompt for First");
    expect(spawned.calls[0]?.[1]).toEqual(expect.arrayContaining(["--effort", "high"]));
    expect(spawned.calls[0]?.[2]).toEqual({
      cwd,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    clock.tick();
    expect(spawned.calls).toHaveLength(1);

    spawned.children[0]?.close(0);
    await until(async () => (await readRequests(cwd)).length === 1);
    await tickUntil(clock, () => spawned.calls.length === 2);
    expect(spawned.calls[1]?.[1][1]).toBe("prompt for Second");

    spawned.children[1]?.close(0);
    await until(async () => (await readRequests(cwd)).length === 0);
    await runner.stop();
    expect(clock.clearInterval).toHaveBeenCalledWith(clock.handle);
  });

  test("records a failed request as failed and never retries it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { cwd, clock, spawned, runner } = await boot({ agent: "codex" }, ["Broken"]);

    await until(() => spawned.children.length === 1);
    spawned.children[0]?.close(1);
    await until(() => !runner.snapshot().running);
    const [broken] = await readRequests(cwd);
    expect(broken?.status).toBe("failed");
    expect(broken?.failure).toEqual({
      code: "agent-error",
      message: "Codex exited with code 1. Its last output is in the Leglas terminal.",
    });
    expect(runner.snapshot().failedIds).toEqual([broken?.id]);
    clock.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(spawned.calls).toHaveLength(1);
    await runner.stop();
  });

  test.each([
    ["codex", "codexAppServer", ["exec", "--json", "model_reasoning_effort=high"]],
    ["claude", "claudeAgentSession", ["-p", "prompt for Fallback", "--effort", "high"]],
  ] as const)(
    "falls back to the %s CLI when its persistent transport is unavailable",
    async (agent, transport, argv) => {
      const unavailable = {
        warm: async () => {
          throw new Error("unsupported");
        },
        run: async () => {
          throw new Error("unsupported");
        },
        release: async () => {},
        close: async () => {},
      };

      const { cwd, spawned, runner } = await boot({ agent, effort: "high" }, ["Fallback"], {
        [transport]: unavailable,
      });

      await until(() => spawned.calls.length === 1);
      expect(spawned.calls[0]?.[0]).toBe(agent);
      expect(spawned.calls[0]?.[1]).toEqual(expect.arrayContaining([...argv]));
      spawned.children[0]?.close(0);
      await until(async () => (await readRequests(cwd)).length === 0);
      await runner.stop();
    },
  );

  test("cancels a persistent run before its synthetic child exists", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    const got: Cancelling = { signal: null, finishCleanup: null };

    const calls: ClaudeTurnInput[] = [];
    const children: ReturnType<typeof fakeChild>[] = [];

    const appServer: CodexTurnRunner = {
      warm: async () => {},
      run: (turn, signal) => {
        calls.push(turn);

        if (calls.length > 1) {
          const child = fakeChild();
          children.push(child);

          return Promise.resolve(child.child);
        }

        got.signal = signal ?? null;

        return new Promise((_resolve, reject) => {
          got.finishCleanup = () => reject(new Error("cancelled after cleanup"));
        });
      },
      release: async () => {},
      close: async () => {},
    };

    const { cwd, clock, spawned, runner } = await boot({ agent: "codex" }, ["Starting", "Next"], {
      codexAppServer: appServer,
    });

    await until(() => runner.snapshot().running && got.signal !== null);
    expect(runner.cancel(runner.snapshot().requestId ?? undefined)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runner.snapshot().stopping).toBe(true);
    expect(calls).toHaveLength(1);

    got.finishCleanup?.();
    await until(() => !runner.snapshot().running);

    expect(got.signal?.aborted).toBe(true);
    expect(spawned.calls).toHaveLength(0);
    expect((await readRequests(cwd))[0]?.status).toBe("cancelled");
    await tickUntil(clock, () => calls.length === 2);
    children[0]?.close(0);
    await until(async () => (await readRequests(cwd)).length === 1);
    await runner.stop();
  });

  test("runs Claude through the persistent Agent SDK transport", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-runner-claude-sdk-"));
    await saveAgentChoice(cwd, { agent: "claude", effort: "max" });
    mkdirSync(join(cwd, ".leglas/captures/request"), { recursive: true });
    writeFileSync(join(cwd, ".leglas/captures/request/frame.png"), "frame");
    await appendRequest(
      cwd,
      {
        ...input("Persistent"),
        attachments: [
          {
            kind: "frame",
            file: ".leglas/captures/request/frame.png",
            width: 800,
            height: 600,
          },
        ],
      },
      "request",
    );
    const clock = manualClock();
    const spawned = spawner();
    const calls: ClaudeTurnInput[] = [];
    const children: ReturnType<typeof fakeChild>[] = [];

    const sdk: ClaudeTurnRunner = {
      warm: vi.fn(async () => {}),
      run: async (turn) => {
        calls.push(turn);
        const child = fakeChild();
        children.push(child);

        return child.child;
      },
      release: async () => {},
      close: vi.fn(async () => {}),
    };

    const runner = startRunner({
      cwd,
      externallyAttached: () => false,
      spawn: spawned.spawn,
      claudeAgentSession: sdk,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
    });

    await until(() => calls.length === 1);
    expect(calls[0]).toEqual({
      prompt: "prompt for Persistent",
      effort: "max",
      sessionId: null,
      images: [join(cwd, ".leglas/captures/request/frame.png")],
    });
    expect(spawned.calls).toHaveLength(0);
    children[0]?.say({ type: "system", subtype: "init", session_id: "claude_sdk_1" });
    children[0]?.close(0);
    await until(async () => (await readRequests(cwd)).length === 0);
    await runner.stop();
    expect(sdk.close).toHaveBeenCalledOnce();
  });

  test("yields while an external watcher is attached", async () => {
    let attached = true;

    const { clock, spawned, runner } = await boot({ agent: "cursor" }, ["Waiting"], {
      externallyAttached: () => attached,
    });

    await until(() => !runner.busy());
    clock.tick();
    expect(runner.busy()).toBe(false);

    attached = false;
    clock.tick();
    attached = true;
    await until(() => !runner.busy() || spawned.calls.length > 0);
    expect(spawned.calls).toHaveLength(0);

    attached = false;
    await tickUntil(clock, () => spawned.calls.length === 1);

    attached = true;
    clock.tick();
    expect(runner.busy()).toBe(true);
    spawned.children[0]?.close(0);
    await runner.stop();
  });

  test("waits for an agent started outside Leglas to finish", async () => {
    const { cwd, clock, spawned, runner } = await boot({ agent: "cursor" }, []);
    const endTurn = required(await takeAgentTurn(cwd));
    await appendRequest(cwd, input("one"));

    for (let beat = 0; beat < 20; beat += 1) {
      clock.tick();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(spawned.calls).toHaveLength(0);
    expect((await readRequests(cwd))[0]?.status).toBe("queued");

    await endTurn();
    await tickUntil(clock, () => spawned.calls.length === 1);
    spawned.children[0]?.close(0);
    await runner.stop();
  });

  test("the ninth request starts cold: eight turns is one session's whole life", async () => {
    const { cwd, clock, spawned, runner } = await boot(
      { agent: "codex" },
      Array.from({ length: 10 }, (_, index) => `Turn ${index + 1}`),
    );

    for (let turn = 1; turn <= 10; turn += 1) {
      await tickUntil(clock, () => spawned.children.length === turn);
      const argv = spawned.calls[turn - 1]?.[1] ?? [];
      const thread = turn <= 8 ? "th_1" : "th_2";
      const shouldResume = turn !== 1 && turn !== 9;
      expect([turn, ...argv.slice(1, 3)]).toEqual([
        turn,
        ...(shouldResume ? ["resume", thread] : ["--json", "-c"]),
      ]);
      spawned.children[turn - 1]?.say({ type: "thread.started", thread_id: thread });
      spawned.children[turn - 1]?.close(0);
      await until(async () => (await readRequests(cwd)).length === 10 - turn);
    }

    await runner.stop();
  });

  test("a failed resume that never edited retries cold, invisibly to the request", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { cwd, clock, spawned, runner } = await boot({ agent: "codex" }, ["Seed", "Fragile"]);

    await until(() => spawned.children.length === 1);
    spawned.children[0]?.say({ type: "thread.started", thread_id: "th_1" });
    spawned.children[0]?.close(0);
    await until(async () => (await readRequests(cwd)).length === 1);

    await tickUntil(clock, () => spawned.children.length === 2);
    expect(spawned.calls[1]?.[1][1]).toBe("resume");
    spawned.children[1]?.close(1);

    await until(() => spawned.children.length === 3);
    expect(spawned.calls[2]?.[1]).toEqual([
      "exec",
      "--json",
      "-c",
      "sandbox_workspace_write.network_access=true",
      "-s",
      "workspace-write",
      "--skip-git-repo-check",
      "prompt for Fragile",
    ]);
    spawned.children[2]?.say({ type: "thread.started", thread_id: "th_2" });
    spawned.children[2]?.close(0);
    await until(async () => (await readRequests(cwd)).length === 0);
    expect(runner.snapshot().failedIds).toEqual([]);
    await runner.stop();
  });

  test("a resume that edited and then failed is a real failure and ends the session", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    const { cwd, clock, spawned, runner } = await boot({ agent: "codex" }, [
      "Seed",
      "Broken",
      "After",
    ]);

    await until(() => spawned.children.length === 1);
    spawned.children[0]?.say({ type: "thread.started", thread_id: "th_1" });
    spawned.children[0]?.close(0);
    await until(async () => (await readRequests(cwd)).length === 2);

    await tickUntil(clock, () => spawned.children.length === 2);
    expect(spawned.calls[1]?.[1][1]).toBe("resume");
    spawned.children[1]?.say({
      type: "item.started",
      item: { type: "file_change", changes: [{ path: "x.html" }] },
    });
    spawned.children[1]?.close(1);
    await until(() => runner.snapshot().failedIds.length === 1);
    expect(spawned.children).toHaveLength(2);

    await tickUntil(clock, () => spawned.children.length === 3);
    expect(spawned.calls[2]?.[1][0]).toBe("exec");
    expect(spawned.calls[2]?.[1][1]).toBe("--json");
    spawned.children[2]?.close(0);
    await runner.stop();
  });

  test("a nudge starts immediately and survives a tick already in flight", async () => {
    const { cwd, spawned, runner } = await boot({ agent: "claude" }, []);

    await new Promise((resolve) => setTimeout(resolve, 20));
    await appendRequest(cwd, input("Now"));
    expect(spawned.calls).toHaveLength(0);
    runner.nudge();
    await until(() => spawned.calls.length === 1);
    expect(spawned.calls[0]?.[1][1]).toBe("prompt for Now");

    await appendRequest(cwd, input("Later"));
    runner.nudge();
    await appendRequest(cwd, input("Last"));
    runner.nudge();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(spawned.calls).toHaveLength(1);

    spawned.children[0]?.close(0);
    await until(() => spawned.calls.length === 2);
    expect(spawned.calls[1]?.[1][1]).toBe("prompt for Later");
    spawned.children[1]?.close(0);
    await until(() => spawned.calls.length === 3);
    expect(spawned.calls[2]?.[1][1]).toBe("prompt for Last");
    spawned.children[2]?.close(0);
    await until(async () => (await readRequests(cwd)).length === 0);
    await runner.stop();

    runner.nudge();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(spawned.calls).toHaveLength(3);
  });

  test("cancels the active child with SIGTERM and treats the request as failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { cwd, clock, spawned, runner } = await boot({ agent: "claude" }, ["Cancelled"]);

    await until(() => runner.snapshot().running && spawned.children.length === 1);
    expect(runner.snapshot().startedAt).toEqual(expect.any(Number));
    expect(runner.cancel("some-other-request")).toBe(false);
    expect(runner.snapshot().running).toBe(true);
    expect(runner.cancel(runner.snapshot().requestId ?? undefined)).toBe(true);
    expect(spawned.children[0]?.child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(runner.cancel()).toBe(false);
    await until(() => !runner.snapshot().running);
    expect(runner.snapshot().startedAt).toBeNull();
    expect(runner.cancel()).toBe(false);
    expect((await readRequests(cwd))[0]?.status).toBe("cancelled");

    clock.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(spawned.calls).toHaveLength(1);
    await runner.stop();
  });

  test("Stop ends a new-direction run the moment it shows as running", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let stopping: boolean | null = null;

    const { cwd, spawned, runner } = await boot(
      { agent: "claude" },
      [{ ...input("Fork"), mode: "variant" }],
      {
        onChange: () => {
          if (stopping !== null || !runner.snapshot().running) return;
          stopping = false;
          queueMicrotask(() => {
            stopping = runner.cancel();
          });
        },
      },
    );

    await until(() => stopping === true || spawned.children.length === 1);
    spawned.children[0]?.close(0);
    await until(() => !runner.snapshot().running);
    await runner.stop();

    expect(stopping).toBe(true);
    expect((await readRequests(cwd))[0]?.status).toBe("cancelled");
  });

  test("an overloaded provider is not answered with a second cold run", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { cwd, clock, spawned, runner } = await boot({ agent: "claude" }, ["Seed", "Poster"]);

    await until(() => spawned.children.length === 1);
    spawned.children[0]?.say({ type: "system", subtype: "init", session_id: "s_1" });
    spawned.children[0]?.close(0);
    await until(async () => (await readRequests(cwd)).length === 1);

    await tickUntil(clock, () => spawned.children.length === 2);
    expect(spawned.calls[1]?.[1]).toContain("--resume");
    spawned.children[1]?.say({
      type: "system",
      subtype: "api_retry",
      attempt: 10,
      max_retries: 10,
      error_status: 529,
      error: "overloaded",
    });
    spawned.children[1]?.close(1);

    await until(() => runner.snapshot().failedIds.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(spawned.children).toHaveLength(2);

    const failed = (await readRequests(cwd))[0];
    expect(failed?.status).toBe("failed");
    expect(failed?.failure?.code).toBe("provider-overloaded");
    await runner.stop();
  });

  test("a child that will not go is stopped anyway, and the queue moves on", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const timers: Array<() => void> = [];

    const { cwd, clock, spawned, runner } = await boot({ agent: "claude" }, ["Poster", "Next"], {
      setTimeout: (callback) => void timers.push(callback),
    });

    await until(() => spawned.children.length === 1);
    const stubborn = spawned.children[0];

    if (stubborn !== undefined) stubborn.child.kill = vi.fn(() => true);

    const armed = timers.length;
    expect(runner.cancel()).toBe(true);
    expect(runner.snapshot().stopping).toBe(true);
    expect(runner.snapshot().running).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runner.snapshot().running).toBe(true);

    const sinceStop = timers.slice(armed);
    expect(sinceStop).not.toEqual([]);

    for (const fire of sinceStop) fire();
    await until(() => !runner.snapshot().running);
    expect(stubborn?.child.kill).toHaveBeenCalledWith("SIGKILL");
    expect((await readRequests(cwd))[0]?.status).toBe("cancelled");

    await tickUntil(clock, () => spawned.children.length === 2);
    expect(spawned.calls[1]?.[1]).toContain("prompt for Next");
    spawned.children[1]?.close(0);
    await runner.stop();
    expect(
      logged.mock.calls.flat().filter((line) => String(line).startsWith("Leglas runner:")),
    ).toEqual([]);
  });

  test.skipIf(process.platform === "win32")(
    "a stop reaches what the agent started, not only the agent",
    async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const cwd = mkdtempSync(join(tmpdir(), "leglas-runner-tree-"));
      const pidFile = join(cwd, "started.pid");
      const agent = join(cwd, "agent.mjs");
      writeFileSync(
        agent,
        [
          'import { spawn } from "node:child_process";',
          'import { writeFileSync } from "node:fs";',
          'const started = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
          `writeFileSync(${JSON.stringify(pidFile)}, String(started.pid));`,
          "setInterval(() => {}, 1000);",
        ].join("\n"),
      );
      await saveAgentChoice(cwd, {
        agent: "custom",
        run: `"${process.execPath}" "${agent}" {prompt}`,
      });
      await appendRequest(cwd, input("Poster"));

      const runner = startRunner({
        cwd,
        externallyAttached: () => false,
        codexAppServer: null,
        claudeAgentSession: null,
      });

      let started: number | null = null;

      try {
        await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "");
        const pid = Number(readFileSync(pidFile, "utf8"));
        started = pid;
        expect(alive(pid)).toBe(true);

        expect(runner.cancel()).toBe(true);
        await until(() => !runner.snapshot().running);
        await until(() => !alive(pid));
      } finally {
        if (started !== null && alive(started)) process.kill(started, "SIGKILL");
        await runner.stop();
      }
    },
  );

  test("a run that goes quiet is described, then ended with a reason of its own", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let now = 1_790_000_000_000;

    const { cwd, clock, spawned, runner } = await boot({ agent: "claude" }, ["Poster", "Next"], {
      now: () => now,
    });

    await until(() => spawned.children.length === 1);
    const started = now;

    now = started + QUIET_NOTICE_MS - 1;
    clock.tick();
    expect(runner.snapshot().quietSince).toBeNull();

    now = started + QUIET_NOTICE_MS;
    clock.tick();
    expect(runner.snapshot().quietSince).toBe(started);

    spawned.children[0]?.child.stdout.write('{"type":"system","subtype":"status"}\n');
    await until(() => runner.snapshot().quietSince === null);
    const spoke = now;

    now = spoke + SILENCE_CEILING_MS - 1;
    clock.tick();
    expect(spawned.children[0]?.child.kill).not.toHaveBeenCalled();

    now = spoke + SILENCE_CEILING_MS;
    clock.tick();
    expect(spawned.children[0]?.child.kill).toHaveBeenCalledWith("SIGTERM");

    await until(async () => (await readRequests(cwd))[0]?.status === "failed");
    expect((await readRequests(cwd))[0]?.failure?.code).toBe("agent-silent");

    await tickUntil(clock, () => spawned.children.length === 2);
    expect(spawned.calls[1]?.[1]).toContain("prompt for Next");
    spawned.children[1]?.close(0);
    await runner.stop();
  });

  test("a stop that lands while a quiet run is being ended leaves its verdict alone", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const got: Grace = { grace: null };
    let now = 1_790_000_000_000;

    const { cwd, clock, spawned, runner } = await boot({ agent: "claude" }, ["Poster"], {
      setTimeout: (callback) => {
        got.grace = callback;
      },
      now: () => now,
    });

    await until(() => spawned.children.length === 1);
    const stubborn = spawned.children[0];

    if (stubborn !== undefined) stubborn.child.kill = vi.fn(() => true);

    now += SILENCE_CEILING_MS;
    clock.tick();
    expect(stubborn?.child.kill).toHaveBeenCalledWith("SIGTERM");

    expect(runner.cancel()).toBe(false);

    got.grace?.();
    await until(async () => (await readRequests(cwd))[0]?.status === "failed");
    expect((await readRequests(cwd))[0]?.failure?.code).toBe("agent-silent");
    await runner.stop();
  });

  test.each(["silence", "stop"])(
    "a child that errors on the way out keeps the %s's verdict",
    async (ending) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      let now = 1_790_000_000_000;

      const { cwd, clock, spawned, runner } = await boot({ agent: "claude" }, ["Poster"], {
        setTimeout: () => {},
        now: () => now,
      });

      await until(() => spawned.children.length === 1);
      const child = spawned.children[0];

      if (child !== undefined) {
        child.child.kill = vi.fn(() => {
          queueMicrotask(() => child.child.emit("error", new Error("kill EPERM")));

          return false;
        });
      }

      if (ending === "silence") {
        now += SILENCE_CEILING_MS;
        clock.tick();
      } else {
        expect(runner.cancel()).toBe(true);
      }

      const expected = ending === "silence" ? "agent-silent" : "cancelled";
      await until(async () => (await readRequests(cwd))[0]?.failure?.code !== undefined);
      expect((await readRequests(cwd))[0]?.failure?.code).toBe(expected);
      await runner.stop();
    },
  );

  test("an agent that keeps talking is never cut off, however long it runs", async () => {
    let now = 1_790_000_000_000;

    const { cwd, clock, spawned, runner } = await boot({ agent: "claude" }, ["Long"], {
      now: () => now,
    });

    await until(() => spawned.children.length === 1);
    const child = spawned.children[0];

    for (let beat = 1; beat <= 6; beat += 1) {
      now += 20 * 60_000;
      child?.child.stdout.write('{"type":"assistant"}\n');
      await until(() => runner.snapshot().quietSince === null);
      clock.tick();
    }

    expect(child?.child.kill).not.toHaveBeenCalled();
    expect(runner.snapshot().running).toBe(true);
    child?.close(0);
    await until(async () => (await readRequests(cwd)).length === 0);
    await runner.stop();
  });

  test("a transport that never finishes starting is ended by the same ceiling", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const got: Handshake = { signal: null };
    let now = 1_790_000_000_000;

    const appServer: CodexTurnRunner = {
      warm: async () => {},
      run: (_turn, signal) => {
        got.signal = signal ?? null;

        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
      },
      release: async () => {},
      close: async () => {},
    };

    const { cwd, clock, spawned, runner } = await boot({ agent: "codex" }, ["Starting"], {
      codexAppServer: appServer,
      now: () => now,
    });

    await until(() => runner.snapshot().running && got.signal !== null);
    now += SILENCE_CEILING_MS;
    clock.tick();

    await until(async () => (await readRequests(cwd))[0]?.status === "failed");
    expect(got.signal?.aborted).toBe(true);
    expect((await readRequests(cwd))[0]?.failure?.code).toBe("agent-silent");
    expect(spawned.calls).toHaveLength(0);
    await runner.stop();
  });

  test("hands claude the registration allowance on a fork, cold or resumed, and only on a fork", async () => {
    const { cwd, clock, spawned, runner } = await boot(
      { agent: "claude" },
      [
        { ...input("Fork"), mode: "variant" },
        { ...input("Second fork"), mode: "variant" },
        "Tweak",
      ],
      { leglasCommand: "npx -y leglas" },
    );

    const allowed = (index: number) => {
      const argv = spawned.calls[index]?.[1] ?? [];
      const at = argv.indexOf("--allowedTools");

      return at === -1 ? [] : argv.slice(at + 1);
    };

    const fork = ["Bash(npx -y leglas show *)", "Bash(npx -y leglas add *)"];

    await until(() => spawned.children.length === 1);
    expect(allowed(0)).toEqual(fork);
    spawned.children[0]?.say({ type: "system", subtype: "init", session_id: "s_1" });
    await writeFile(join(cwd, LOCAL_PREVIEWS_PATH), `{"previews":[{"x":1}]}`);
    spawned.children[0]?.close(0);
    await until(async () => (await readRequests(cwd)).length === 2);

    await tickUntil(clock, () => spawned.children.length === 2);
    expect(spawned.calls[1]?.[1]).toContain("--resume");
    expect(allowed(1)).toEqual(fork);
    await writeFile(join(cwd, LOCAL_PREVIEWS_PATH), `{"previews":[{"x":1},{"x":2}]}`);
    spawned.children[1]?.close(0);
    await until(async () => (await readRequests(cwd)).length === 1);

    await tickUntil(clock, () => spawned.children.length === 3);
    expect(allowed(2)).toEqual(["Bash(npx -y leglas show *)"]);
    spawned.children[2]?.close(0);
    await runner.stop();
  });

  test("a fork that registers nothing fails instead of vanishing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    const { cwd, clock, spawned, runner } = await boot(
      { agent: "claude" },
      [{ ...input("Fork"), mode: "variant" }],
      { leglasCommand: "npx -y leglas" },
    );

    await until(() => spawned.children.length === 1);
    spawned.children[0]?.say({ type: "system", subtype: "init", session_id: "s_1" });
    spawned.children[0]?.close(0);

    await until(() => runner.snapshot().failedIds.length === 1);
    const [fork] = await readRequests(cwd);
    expect(fork?.status).toBe("failed");
    expect(fork?.failure).toEqual({
      code: "not-registered",
      message:
        "Claude finished without registering the new direction, so nothing reached the rail. Its last output is in the Leglas terminal.",
    });

    await appendRequest(cwd, { ...input("Another fork"), mode: "variant" });
    await tickUntil(clock, () => spawned.children.length === 2);
    expect(spawned.calls[1]?.[1]).not.toContain("--resume");
    spawned.children[1]?.close(0);
    await runner.stop();
  });
});

test("a Cursor resume that died without editing is tried once more, cold", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { cwd, clock, spawned, runner } = await boot({ agent: "cursor" }, ["First"]);

  await until(() => spawned.calls.length === 1);
  spawned.children[0]?.say({ session_id: "chat_1" });
  spawned.children[0]?.close(0);
  await until(async () => (await readRequests(cwd)).length === 0);

  await appendRequest(cwd, input("Second"));
  await tickUntil(clock, () => spawned.calls.length === 2);
  expect(spawned.calls[1]?.[1]).toEqual(expect.arrayContaining(["--resume", "chat_1"]));
  spawned.children[1]?.close(1);

  await tickUntil(clock, () => spawned.calls.length === 3);
  expect(spawned.calls[2]?.[1]).not.toContain("--resume");
  spawned.children[2]?.close(0);
  await until(async () => (await readRequests(cwd)).length === 0);
  await runner.stop();
});

describe("warm transports", () => {
  type Stub<T> = T & { warm: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn> };

  const claudeStub = (): Stub<ClaudeTurnRunner> => ({
    warm: vi.fn(async () => {}),
    run: async () => {
      throw new Error("not used");
    },
    release: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  });

  const codexStub = (): Stub<CodexTurnRunner> => ({
    warm: vi.fn(async () => {}),
    run: async () => {
      throw new Error("not used");
    },
    release: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  });

  const deferrals = () => {
    const scheduled: { callback: () => void; ms: number }[] = [];

    return {
      setTimeout: (callback: () => void, ms: number) => {
        scheduled.push({ callback, ms });
      },
      armed: () => scheduled.filter((entry) => entry.ms === IDLE_RELEASE_MS).length,
      fireIdle: () => {
        const due = scheduled.filter((entry) => entry.ms === IDLE_RELEASE_MS);
        scheduled.length = 0;

        for (const entry of due) entry.callback();

        return due.length;
      },
    };
  };

  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

  const timeline = () => {
    const scheduled: { callback: () => void; at: number }[] = [];
    let now = 0;

    return {
      setTimeout: (callback: () => void, ms: number) => {
        scheduled.push({ callback, at: now + ms });
      },
      async advance(ms: number) {
        now += ms;
        scheduled.sort((a, b) => a.at - b.at);

        while (scheduled[0] !== undefined && scheduled[0].at <= now) {
          required(scheduled.shift()).callback();
          await settle();
        }
      },
    };
  };

  const claudeTurns = () => {
    const children: ReturnType<typeof fakeChild>[] = [];

    const sdk: Stub<ClaudeTurnRunner> = {
      ...claudeStub(),
      run: async () => {
        const child = fakeChild();
        children.push(child);

        return child.child;
      },
    };

    return { sdk, children };
  };

  test("leaves every transport cold until something asks for it", async () => {
    const sdk = claudeStub();
    const appServer = codexStub();

    const { clock, runner } = await boot({ agent: "claude" }, [], {
      claudeAgentSession: sdk,
      codexAppServer: appServer,
    });

    clock.tick();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(sdk.warm).not.toHaveBeenCalled();
    expect(appServer.warm).not.toHaveBeenCalled();
    await runner.stop();
  });

  test("warming one vendor lets go of the other", async () => {
    const sdk = claudeStub();
    const appServer = codexStub();

    const { runner } = await boot(null, [], {
      claudeAgentSession: sdk,
      codexAppServer: appServer,
    });

    runner.prepare("codex");
    await settle();
    expect(appServer.warm).toHaveBeenCalledOnce();
    expect(sdk.release).toHaveBeenCalledOnce();

    runner.prepare("claude");
    await settle();
    expect(sdk.warm).toHaveBeenCalledOnce();
    expect(appServer.release).toHaveBeenCalledOnce();
    await runner.stop();
  });

  test("releases an idle transport and warms it again on the next ask", async () => {
    const later = deferrals();
    const sdk = claudeStub();

    const { runner } = await boot(null, [], {
      claudeAgentSession: sdk,
      codexAppServer: null,
      setTimeout: later.setTimeout,
    });

    runner.prepare("claude");
    await settle();
    expect(sdk.warm).toHaveBeenCalledOnce();

    expect(later.fireIdle()).toBeGreaterThan(0);
    await settle();
    expect(sdk.release).toHaveBeenCalledOnce();
    expect(sdk.close).not.toHaveBeenCalled();

    runner.prepare("claude");
    await settle();
    expect(sdk.warm).toHaveBeenCalledTimes(2);
    await runner.stop();
  });

  test("a superseded warm-up does not fire a stale release", async () => {
    const time = timeline();
    const sdk = claudeStub();

    const { runner } = await boot(null, [], {
      claudeAgentSession: sdk,
      codexAppServer: null,
      setTimeout: time.setTimeout,
    });

    runner.prepare("claude");
    await settle();
    await time.advance(60_000);
    runner.prepare("claude");
    await settle();

    await time.advance(IDLE_RELEASE_MS - 1);
    expect(sdk.release).not.toHaveBeenCalled();

    await time.advance(1);
    expect(sdk.release).toHaveBeenCalledOnce();
    await runner.stop();
  });

  test.each([
    ["the vendor last asked for", "codex"],
    ["the vendor that ran, with nothing asked for since boot", null],
  ] as const)("when a run ends, %s stays warm", async (_name, asked) => {
    const { sdk, children } = claudeTurns();
    const appServer = codexStub();

    const { cwd, runner } = await boot({ agent: "claude" }, ["Long"], {
      claudeAgentSession: sdk,
      codexAppServer: appServer,
    });

    await until(() => children.length === 1);

    if (asked !== null) {
      runner.prepare(asked);
      await settle();
      expect(appServer.warm).toHaveBeenCalledOnce();
      expect(sdk.release).not.toHaveBeenCalled();
    }

    children[0]?.close(0);
    const [released, kept] = asked === null ? [appServer, sdk] : [sdk, appServer];
    await until(() => released.release.mock.calls.length > 0);
    expect(released.release).toHaveBeenCalledOnce();
    expect((await readRequests(cwd)).length).toBe(0);
    expect(kept.release).not.toHaveBeenCalled();
    await runner.stop();
  });

  test("an ask warms the vendor for the conversation it will continue", async () => {
    const { sdk, children } = claudeTurns();

    const { cwd, runner } = await boot({ agent: "claude" }, ["First"], {
      claudeAgentSession: sdk,
      codexAppServer: null,
    });

    await until(() => children.length === 1);
    children[0]?.say({ type: "system", subtype: "init", session_id: "claude_sdk_9" });
    children[0]?.close(0);
    await until(async () => (await readRequests(cwd)).length === 0);

    runner.prepare("claude");
    await settle();
    expect(sdk.warm).toHaveBeenLastCalledWith("claude_sdk_9");
    await runner.stop();
  });

  test("the idle release waits out a run in flight", async () => {
    const later = deferrals();
    const { sdk, children } = claudeTurns();

    const { cwd, runner } = await boot({ agent: "claude" }, ["Busy"], {
      claudeAgentSession: sdk,
      codexAppServer: null,
      setTimeout: later.setTimeout,
    });

    await until(() => children.length === 1);
    expect(runner.snapshot().running).toBe(true);
    runner.prepare("claude");
    await settle();
    expect(later.fireIdle()).toBeGreaterThan(0);
    await settle();
    expect(sdk.release).not.toHaveBeenCalled();

    children[0]?.close(0);
    await until(() => later.armed() > 1);
    expect((await readRequests(cwd)).length).toBe(0);
    expect(later.fireIdle()).toBeGreaterThan(0);
    await settle();
    expect(sdk.release).toHaveBeenCalledOnce();
    await runner.stop();
  });
});
