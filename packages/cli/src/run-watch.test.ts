import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  AGENT_TURN_PATH,
  SERVER_INFO_PATH,
  appendRequest,
  readRequests,
  saveAgentChoice,
  startServer,
  type RunningServer,
} from "@leglas/server";

import type { JsonValue } from "./json.js";
import { runWatch } from "./run-watch.js";

const DEAD_PORT = 4399;

const cwd = () => mkdtempSync(join(tmpdir(), "leglas-watch-"));

const input = {
  title: "Aurora",
  url: "/?v-hero=aurora",
  intent: "warmer",
  target: null,
  prompt: "make it warmer",
};

function deps() {
  const lines: string[] = [];

  return {
    lines,
    log: (line: string) => lines.push(line),
    error: (line: string) => lines.push(line),
  };
}

function writeWatchConfig(root: string, config: { [key: string]: JsonValue }): void {
  mkdirSync(join(root, ".leglas"), { recursive: true });
  writeFileSync(join(root, ".leglas/watch.json"), `${JSON.stringify(config, null, 2)}\n`);
}

function portOf(server: Server): number {
  const address = server.address();

  if (!(address instanceof Object)) throw new Error("Expected a listening TCP server.");

  return address.port;
}

const EVENTUALLY_MS = 15_000;

const until = async (condition: () => Promise<boolean> | boolean): Promise<void> => {
  const deadline = Date.now() + EVENTUALLY_MS;

  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("condition never held");
    await new Promise((tick) => setTimeout(tick, 20));
  }
};

async function startAndStop(root: string, run?: string): Promise<string[]> {
  const controller = new AbortController();
  const d = deps();
  let outcome: Awaited<ReturnType<typeof runWatch>> | null = null;

  const running = runWatch({ run, port: DEAD_PORT, cwd: root, signal: controller.signal }, d).then(
    (result) => {
      outcome = result;

      return result;
    },
  );

  await until(() => outcome !== null || d.lines.some((line) => line.startsWith("Watching ")));
  expect(outcome).toBeNull();
  controller.abort();
  expect((await running).exitCode).toBe(0);

  return d.lines;
}

async function watchUntil(
  root: string,
  run: string,
  condition: (lines: string[]) => Promise<boolean> | boolean,
  json = false,
) {
  const controller = new AbortController();
  const d = deps();
  const running = runWatch({ run, port: DEAD_PORT, cwd: root, json, signal: controller.signal }, d);

  await until(() => condition(d.lines));
  controller.abort();

  return { lines: d.lines, outcome: await running };
}

describe("runWatch", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("nothing is listening");
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("the first pickup waits for the server to learn a watcher exists", async () => {
    const root = cwd();
    await appendRequest(root, input);

    let statusDuringFirstBeat: string | null = null;
    vi.stubGlobal("fetch", async () => {
      if (statusDuringFirstBeat === null) {
        await new Promise((settle) => setTimeout(settle, 60));
        statusDuringFirstBeat = (await readRequests(root))[0]?.status ?? "gone";
      }

      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    await watchUntil(
      root,
      'node -e "process.exit(0)" {prompt}',
      async () => (await readRequests(root)).length === 0,
    );

    expect(statusDuringFirstBeat).toBe("queued");
  });

  test("refuses to start with no template anywhere", async () => {
    const d = deps();
    const outcome = await runWatch({ run: undefined, port: DEAD_PORT, cwd: cwd() }, d);

    expect(outcome.exitCode).toBe(1);
    expect(d.lines.join("\n")).toContain("pick an agent in the interface");
    expect(d.lines.join("\n")).toContain("--run");

    const json = deps();
    const quiet = await runWatch({ run: undefined, port: DEAD_PORT, cwd: cwd(), json: true }, json);

    expect(quiet.exitCode).toBe(1);
    expect(json.lines.map((line) => JSON.parse(line))).toEqual([
      { ok: false, error: expect.stringContaining("pick an agent in the interface") },
    ]);
  });

  test.each([
    ["a --run flag beats both the saved template and", "flag-agent {prompt}"],
    ["a saved template beats", undefined],
  ])("%s the saved agent choice", async (_rule, run) => {
    const root = cwd();
    writeWatchConfig(root, { run: "saved-agent {prompt}", agent: "claude" });

    const lines = await startAndStop(root, run);

    expect(lines).toContain(
      `Watching for change requests. Each one runs: ${run ?? "saved-agent {prompt}"}`,
    );
    expect(lines.some((line) => line.startsWith("Using Claude"))).toBe(false);
  });

  test.each([
    ["claude", "Claude", "claude -p {prompt} --permission-mode acceptEdits"],
    [
      "codex",
      "Codex",
      "codex exec -c sandbox_workspace_write.network_access=true -s workspace-write --skip-git-repo-check {prompt}",
    ],
    ["cursor", "Cursor", "cursor-agent -p {prompt} --trust"],
  ])("synthesizes the terminal template for %s", async (agent, name, command) => {
    const root = cwd();
    writeWatchConfig(root, { agent });

    const lines = await startAndStop(root);

    expect(lines).toContain(`Using ${name}, chosen in the interface.`);
    expect(lines).toContain(`Watching for change requests. Each one runs: ${command}`);
  });

  test.each([
    ["claude", "high", "claude -p {prompt} --permission-mode acceptEdits --effort high"],
    [
      "codex",
      "xhigh",
      "codex exec -c sandbox_workspace_write.network_access=true -c model_reasoning_effort=xhigh -s workspace-write --skip-git-repo-check {prompt}",
    ],
  ])("includes the saved effort in the %s terminal template", async (agent, effort, command) => {
    const root = cwd();
    writeWatchConfig(root, { agent, efforts: { [agent]: effort } });

    const lines = await startAndStop(root);

    expect(lines).toContain(`Watching for change requests. Each one runs: ${command}`);
  });

  test("does not write a synthesized command back to the shared config", async () => {
    const root = cwd();
    const config = { agent: "codex", future: { enabled: true } };
    writeWatchConfig(root, config);

    await startAndStop(root);

    expect(JSON.parse(readFileSync(join(root, ".leglas/watch.json"), "utf8"))).toEqual(config);
  });

  test("remembering a --run template preserves the saved agent choice", async () => {
    const root = cwd();
    writeWatchConfig(root, { agent: "claude" });

    await startAndStop(root, "flag-agent {prompt}");

    expect(JSON.parse(readFileSync(join(root, ".leglas/watch.json"), "utf8"))).toEqual({
      agent: "claude",
      run: "flag-agent {prompt}",
    });
  });

  test("stopping mid-run waits for the request's bookkeeping", async () => {
    const root = cwd();
    await appendRequest(root, input);

    const { outcome } = await watchUntil(
      root,
      `node -e "setTimeout(() => process.exit(0), 400)" {prompt}`,
      async () => (await readRequests(root))[0]?.status === "picked-up",
    );

    expect(outcome.exitCode).toBe(0);
    expect(await readRequests(root)).toEqual([]);
  });

  test("under --json every line is an event, in the order things happened", async () => {
    const root = cwd();
    await appendRequest(root, input);
    const [queued] = await readRequests(root);
    const run = 'node -e "process.exit(0)" {prompt}';

    const { lines } = await watchUntil(
      root,
      run,
      async () => (await readRequests(root)).length === 0,
      true,
    );

    expect(lines.map((line) => JSON.parse(line))).toEqual([
      { event: "watching", command: run, agent: null },
      { event: "started", id: queued?.id, title: "Aurora", intent: "warmer", target: null },
      { event: "done", id: queued?.id, title: "Aurora" },
      { event: "stopped" },
    ]);
  });

  test("under --json a failed request is a failed event carrying the queue's verdict", async () => {
    const root = cwd();
    await appendRequest(root, input);

    const { lines } = await watchUntil(
      root,
      'node -e "process.exit(3)" {prompt}',
      (seen) => seen.some((line) => line.includes('"event":"failed"')),
      true,
    );

    const [written] = await readRequests(root);
    const failed = lines.map((line) => JSON.parse(line)).find((line) => line.event === "failed");
    expect(written?.failure?.code).toBe("agent-error");
    expect(failed).toEqual({
      event: "failed",
      id: written?.id,
      title: "Aurora",
      code: "agent-error",
      reason: written?.failure?.message,
    });
  });

  test("a command that cannot spawn is written down as failed and unretried", async () => {
    const root = cwd();
    await appendRequest(root, input);

    const { lines } = await watchUntil(root, "leglas-watch-test-no-such-program {prompt}", (seen) =>
      seen.some((line) => line.includes("failed")),
    );

    const remaining = await readRequests(root);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.status).toBe("failed");
    expect(remaining[0]?.failure?.code).toBe("missing-agent");
    expect(lines.join("\n")).toContain("not retried");
  });

  test("remembers the template for the next flagless run", async () => {
    const root = cwd();
    await startAndStop(root, "node {prompt}");

    const lines = await startAndStop(root);

    expect(lines).toContain("Watching for change requests. Each one runs: node {prompt}");
  });
});

describe("leglas watch --json, as a process", () => {
  test("--run works for this session without replacing broken watch settings", async () => {
    const root = cwd();
    const path = join(root, ".leglas/watch.json");
    const contents = '{"agent":"claude","efforts":{"claude":"high"},}\n';
    const run = "fixture {prompt}";
    mkdirSync(join(root, ".leglas"));
    writeFileSync(path, contents);

    const child = spawn(
      process.execPath,
      [join(import.meta.dirname, "../dist/bin.js"), "watch", "--port", "1", "--json", "--run", run],
      { cwd: root },
    );

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const closed = once(child, "close");

    try {
      await until(() => stdout.includes("\n") || child.exitCode !== null);
    } finally {
      child.kill("SIGTERM");
    }

    expect((await closed)[0]).toBe(0);
    expect(readFileSync(path, "utf8")).toBe(contents);
    expect(stderr).toContain("watch.json");

    const events = stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));

    expect(events).toEqual([
      { event: "watching", command: run, agent: null },
      { event: "stopped" },
    ]);
  });

  test("stdout is JSON lines while the agent's output goes to stderr", async () => {
    const root = cwd();
    await appendRequest(root, input);
    let stdout = "";
    let stderr = "";
    let exited: number | null | undefined;

    const child = spawn(
      process.execPath,
      [
        join(import.meta.dirname, "../dist/bin.js"),
        "watch",
        "--json",
        "--port",
        String(DEAD_PORT),
        "--run",
        `node -e "console.log('agent chatter')" {prompt}`,
      ],
      { cwd: root },
    );

    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));

    const closed = new Promise<void>((settle) =>
      child.on("close", (code) => {
        exited = code;
        settle();
      }),
    );

    await until(() => stdout.includes('"event":"done"') || exited !== undefined);
    child.kill("SIGTERM");
    await closed;

    expect(exited, stderr).toBe(0);

    const events = stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).event);

    expect(events).toEqual(["watching", "started", "done", "stopped"]);
    expect(stderr).toContain("agent chatter");
  });
});

describe("stopping before the loop is listening", () => {
  test("a signal that fired during startup still stops the watcher", async () => {
    const root = cwd();
    const controller = new AbortController();
    controller.abort();

    const outcome = await runWatch(
      { run: "node {prompt}", port: DEAD_PORT, cwd: root, signal: controller.signal },
      deps(),
    );

    expect(outcome.exitCode).toBe(0);
  });
});

describe("runWatch beside a running Leglas", () => {
  const servers: RunningServer[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => server.close()));
  });

  const serve = async (root: string): Promise<RunningServer> => {
    const server = await startServer({
      config: null,
      cwd: root,
      port: 0,
      detect: async () => [],
      codexAppServer: null,
      claudeAgentSession: null,
    });

    servers.push(server);

    return server;
  };

  const attached = async (server: RunningServer): Promise<boolean> => {
    const response = await fetch(`${server.url}/leglas/api/requests`);
    const body: { agent: { attached: boolean } } = JSON.parse(await response.text());

    return body.agent.attached;
  };

  const heldAgent = (root: string) => {
    const script = join(root, "held-agent.mjs");
    const log = join(root, "agent.log");
    writeFileSync(log, "");
    writeFileSync(
      script,
      [
        'import { appendFileSync, existsSync } from "node:fs";',
        "const who = process.argv[2];",
        `const log = ${JSON.stringify(log)};`,
        "appendFileSync(log, `start ${who}\\n`);",
        "const held = setInterval(() => {",
        `  if (!existsSync(${JSON.stringify(root)} + \`/release-\${who}\`)) return;`,
        "  clearInterval(held);",
        "  appendFileSync(log, `end ${who}\\n`);",
        "}, 20);",
        `setTimeout(() => process.exit(1), ${2 * EVENTUALLY_MS}).unref();`,
      ].join("\n"),
    );

    return {
      command: (who: string) => `"${process.execPath}" "${script}" ${who} {prompt}`,
      release: (who: string) => writeFileSync(join(root, `release-${who}`), ""),
      events: () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean),
    };
  };

  test("leaves the queue alone until the agent in the interface has finished", async () => {
    const root = cwd();
    const agent = heldAgent(root);
    await saveAgentChoice(root, { agent: "custom", run: agent.command("in-app") });
    await appendRequest(root, input);
    await appendRequest(root, { ...input, title: "Ledger" });
    const server = await serve(root);
    await until(() => agent.events().length === 1);

    const controller = new AbortController();

    const watching = runWatch(
      { run: agent.command("watcher"), port: server.port, cwd: root, signal: controller.signal },
      deps(),
    );

    await until(() => attached(server));
    await new Promise((settle) => setTimeout(settle, 500));
    expect(agent.events()).toEqual(["start in-app"]);

    agent.release("watcher");
    agent.release("in-app");
    await until(async () => (await readRequests(root)).length === 0);
    controller.abort();
    await watching;

    expect(agent.events()).toEqual(["start in-app", "end in-app", "start watcher", "end watcher"]);
  });

  const watch = (root: string, run: string, port: number | undefined) => {
    const controller = new AbortController();
    const done = runWatch({ run, port, cwd: root, signal: controller.signal }, deps());

    return async () => {
      controller.abort();
      await done;
    };
  };

  const SEVERAL_BEATS_MS = 4_500;

  const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  test("a second watcher waits for the first one's agent", async () => {
    const root = cwd();
    const agent = heldAgent(root);
    const server = await serve(root);
    await appendRequest(root, input);
    const stopFirst = watch(root, agent.command("first"), server.port);
    await until(() => agent.events().length === 1);
    await appendRequest(root, { ...input, title: "Ledger" });
    const stopSecond = watch(root, agent.command("second"), server.port);
    await settle(SEVERAL_BEATS_MS);
    expect(agent.events()).toEqual(["start first"]);

    agent.release("first");
    agent.release("second");
    await until(async () => (await readRequests(root)).length === 0);
    expect(agent.events()).toEqual(["start first", "end first", "start first", "end first"]);
    await Promise.all([stopFirst(), stopSecond()]);
  }, 30_000);

  test("leaves the queue to an agent connected over MCP", async () => {
    const root = cwd();
    const agent = heldAgent(root);
    const server = await serve(root);

    const host = (watching: boolean) =>
      fetch(`${server.url}/leglas/api/watch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ watching, cwd: root }),
      });

    await host(true);
    const beating = setInterval(() => void host(true), 1_000);
    await appendRequest(root, input);
    const stop = watch(root, agent.command("watcher"), server.port);
    await settle(SEVERAL_BEATS_MS);
    expect(agent.events()).toEqual([]);

    clearInterval(beating);
    await host(false);
    agent.release("watcher");
    await until(async () => (await readRequests(root)).length === 0);
    await stop();
  }, 30_000);

  test("keeps the queue when Leglas restarts while its agent works", async () => {
    const root = cwd();
    const agent = heldAgent(root);
    await appendRequest(root, input);
    const stop = watch(root, agent.command("watcher"), undefined);
    await until(() => agent.events().length === 1);
    await appendRequest(root, { ...input, title: "Ledger" });
    await serve(root);
    await settle(SEVERAL_BEATS_MS);
    expect(agent.events()).toEqual(["start watcher"]);

    agent.release("watcher");
    await until(async () => (await readRequests(root)).length === 0);
    await stop();
  }, 30_000);

  test("waits for a Leglas that stopped answering", async () => {
    const root = cwd();
    const agent = heldAgent(root);
    let beats = 0;

    const server = createServer((request, response) => {
      if (request.url?.endsWith("/api/watch") === true) beats += 1;

      if (beats > 1) return;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ cwd: root, busy: true }));
    });

    await once(server.listen(0, "127.0.0.1"), "listening");
    const port = portOf(server);
    await appendRequest(root, input);
    const stop = watch(root, agent.command("watcher"), port);
    await until(() => beats > 1);
    await settle(SEVERAL_BEATS_MS);
    expect(agent.events()).toEqual([]);
    await stop();
    server.closeAllConnections();
    server.close();
  }, 30_000);

  test.each([
    ["stops answering", () => {}],
    ["is not Leglas", (response: ServerResponse) => response.writeHead(404).end("<html>")],
  ])("moves to this project's Leglas when the one it found %s", async (_, answerBeat) => {
    const root = cwd();

    const impostor = createServer((request, response) => {
      if (request.url?.endsWith("/api/watch") === true) answerBeat(response);
      else response.end(JSON.stringify({ cwd: root }));
    });

    await once(impostor.listen(0, "127.0.0.1"), "listening");
    const port = portOf(impostor);
    mkdirSync(join(root, ".leglas"), { recursive: true });
    writeFileSync(
      join(root, SERVER_INFO_PATH),
      JSON.stringify({ port, url: `http://localhost:${port}`, pid: 1 }),
    );
    const beaten = once(impostor, "request");
    const stop = watch(root, "agent {prompt}", undefined);
    await beaten;
    await settle(500);
    const server = await serve(root);
    await until(() => attached(server));
    await stop();
    impostor.closeAllConnections();
    impostor.close();
  });

  test("keeps waiting for the other watcher's agent when Leglas closes", async () => {
    const root = cwd();
    const agent = heldAgent(root);
    const server = await serve(root);
    await appendRequest(root, input);
    const stopFirst = watch(root, agent.command("first"), undefined);
    await until(() => agent.events().length === 1);
    await appendRequest(root, { ...input, title: "Ledger" });
    const waiting = new AbortController();
    const d = deps();

    const second = runWatch(
      {
        run: agent.command("second"),
        port: undefined,
        cwd: root,
        signal: waiting.signal,
      },
      d,
    );

    await until(() => d.lines.some((line) => line.includes("Waiting")));
    await server.close();
    await settle(SEVERAL_BEATS_MS);
    expect(agent.events()).toEqual(["start first"]);

    agent.release("first");
    agent.release("second");
    await until(async () => (await readRequests(root)).length === 0);
    waiting.abort();
    await Promise.all([stopFirst(), second]);
  }, 30_000);

  test("two watchers take turns when Leglas is not running", async () => {
    const root = cwd();
    const agent = heldAgent(root);
    await appendRequest(root, input);
    await appendRequest(root, { ...input, title: "Ledger" });
    const stopFirst = watch(root, agent.command("first"), DEAD_PORT);
    const stopSecond = watch(root, agent.command("second"), DEAD_PORT);
    await until(() => agent.events().length === 1);
    await settle(SEVERAL_BEATS_MS);
    expect(agent.events()).toHaveLength(1);

    agent.release("first");
    agent.release("second");
    await until(async () => (await readRequests(root)).length === 0);
    await Promise.all([stopFirst(), stopSecond()]);
    expect(agent.events().map((line) => line.split(" ")[0])).toEqual([
      "start",
      "end",
      "start",
      "end",
    ]);
  }, 30_000);

  test("starts again after another agent died partway through a request", async () => {
    const root = cwd();
    const agent = heldAgent(root);
    await appendRequest(root, input);
    const died = join(root, AGENT_TURN_PATH);
    mkdirSync(died);
    const longAgo = new Date(Date.now() - 60_000);
    utimesSync(died, longAgo, longAgo);
    const stop = watch(root, agent.command("next"), DEAD_PORT);
    await until(() => agent.events().length === 1);
    agent.release("next");
    await stop();
  });

  test("holds its place until its agent has finished, also once told to stop", async () => {
    const root = cwd();
    const agent = heldAgent(root);
    const server = await serve(root);
    await appendRequest(root, input);
    const stop = watch(root, agent.command("watcher"), server.port);
    await until(() => agent.events().length === 1);
    const stopping = stop();
    await settle(7_000);
    expect(await attached(server)).toBe(true);

    agent.release("watcher");
    await stopping;
    expect(await attached(server)).toBe(false);
  }, 30_000);

  test("finds this project's Leglas on whatever port it took", async () => {
    const root = cwd();
    const server = await serve(root);
    const controller = new AbortController();

    const watching = runWatch(
      { run: "agent {prompt}", port: undefined, cwd: root, signal: controller.signal },
      deps(),
    );

    await until(() => attached(server));
    controller.abort();
    await watching;
    expect(await attached(server)).toBe(false);
  });

  test("says nothing to a Leglas serving another project", async () => {
    const other = await serve(cwd());
    const root = cwd();
    await appendRequest(root, input);
    const controller = new AbortController();

    const watching = runWatch(
      {
        run: 'node -e "process.exit(0)" {prompt}',
        port: other.port,
        cwd: root,
        signal: controller.signal,
      },
      deps(),
    );

    await until(async () => (await readRequests(root)).length === 0);
    expect(await attached(other)).toBe(false);
    controller.abort();
    await watching;
  });

  test("does not run a request another agent claimed first", async () => {
    const root = cwd();
    const ran = join(root, "ran");
    await appendRequest(root, input);
    const queue = join(root, ".leglas/requests.json");
    mkdirSync(`${queue}.lock`);
    const controller = new AbortController();
    const d = deps();

    const watching = runWatch(
      {
        run: `"${process.execPath}" -e "require('fs').writeFileSync('ran','')" {prompt}`,
        port: DEAD_PORT,
        cwd: root,
        signal: controller.signal,
      },
      d,
    );

    await new Promise((settle) => setTimeout(settle, 500));
    writeFileSync(queue, readFileSync(queue, "utf8").replace('"queued"', '"picked-up"'));
    rmdirSync(`${queue}.lock`);
    await new Promise((settle) => setTimeout(settle, 1000));
    controller.abort();
    await watching;

    expect(existsSync(ran)).toBe(false);
    expect((await readRequests(root))[0]?.status).toBe("picked-up");
    expect(d.lines.join("\n")).not.toContain(input.title);
  });
});
