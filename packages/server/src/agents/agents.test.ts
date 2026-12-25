import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, expect, test } from "vitest";

import {
  AGENT_EFFORTS,
  KNOWN_AGENTS,
  activityFrom,
  editedFiles,
  activityVerified,
  agentSearchPath,
  detectAgents,
  execProbe,
  pathLookup,
  readAgentChoice,
  retryFrom,
  saveAgentChoice,
  sessionFrom,
  type AgentAuth,
  type AuthProbe,
} from "./agents.js";

describe("KNOWN_AGENTS", () => {
  test("builds the verified argv for each vendor without a cwd flag", () => {
    expect(KNOWN_AGENTS.claude.args("make it warmer")).toEqual([
      "-p",
      "make it warmer",
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      "acceptEdits",
    ]);
    expect(KNOWN_AGENTS.codex.args("make it warmer")).toEqual([
      "exec",
      "--json",
      "-c",
      "sandbox_workspace_write.network_access=true",
      "-s",
      "workspace-write",
      "--skip-git-repo-check",
      "make it warmer",
    ]);
    expect(KNOWN_AGENTS.cursor.args("make it warmer")).toEqual([
      "-p",
      "make it warmer",
      "--output-format",
      "stream-json",
      "--trust",
    ]);
  });

  test("builds readable terminal argv for each vendor", () => {
    expect(KNOWN_AGENTS.claude.terminalArgs("make it warmer")).toEqual([
      "-p",
      "make it warmer",
      "--permission-mode",
      "acceptEdits",
    ]);
    expect(KNOWN_AGENTS.codex.terminalArgs("make it warmer")).toEqual([
      "exec",
      "-c",
      "sandbox_workspace_write.network_access=true",
      "-s",
      "workspace-write",
      "--skip-git-repo-check",
      "make it warmer",
    ]);
    expect(KNOWN_AGENTS.cursor.terminalArgs("make it warmer")).toEqual([
      "-p",
      "make it warmer",
      "--trust",
    ]);
  });

  test("puts every image before the Codex prompt on cold, resumed and terminal runs", () => {
    const images = ["/project/frame.png", "/project/note-1.png"];

    for (const argv of [
      KNOWN_AGENTS.codex.args("make it warmer", null, images),
      KNOWN_AGENTS.codex.resumeArgs("th_1", "make it warmer", null, images),
      KNOWN_AGENTS.codex.terminalArgs("make it warmer", null, images),
    ]) {
      expect(argv.slice(-5)).toEqual([
        "-i",
        "/project/frame.png",
        "-i",
        "/project/note-1.png",
        "make it warmer",
      ]);
    }

    expect(KNOWN_AGENTS.claude.args("make it warmer", null, images)).not.toContain("-i");
    expect(KNOWN_AGENTS.cursor.args("make it warmer", null, images)).not.toContain("-i");
  });
});

test("adds an explicit effort only when the user chooses one", () => {
  expect(KNOWN_AGENTS.claude.args("make it warmer", "high")).toEqual(
    expect.arrayContaining(["--effort", "high"]),
  );

  for (const argv of [
    KNOWN_AGENTS.codex.args("make it warmer", "xhigh"),
    KNOWN_AGENTS.codex.resumeArgs("th_1", "make it warmer", "xhigh"),
    KNOWN_AGENTS.codex.terminalArgs("make it warmer", "xhigh"),
  ]) {
    expect(argv).toEqual(expect.arrayContaining(["-c", "model_reasoning_effort=xhigh"]));
  }
});

test("searches conventional user install directories beyond a service PATH", () => {
  const entries = agentSearchPath(
    { HOME: "/Users/example", PATH: "/usr/bin:/bin" },
    "darwin",
  ).split(delimiter);

  expect(entries).toEqual(
    expect.arrayContaining([
      "/usr/bin",
      "/bin",
      "/Users/example/.local/bin",
      "/Users/example/.npm-global/bin",
      "/opt/homebrew/bin",
      "/Applications/Codex.app/Contents/Resources",
    ]),
  );
  expect(new Set(entries).size).toBe(entries.length);
});

test("finds CLIs installed inside an NVM-managed Node version", () => {
  const home = mkdtempSync(join(tmpdir(), "leglas-agent-home-"));
  const bin = join(home, ".nvm", "versions", "node", "v24.7.0", "bin");
  mkdirSync(bin, { recursive: true });

  expect(agentSearchPath({ HOME: home, PATH: "/usr/bin" }).split(delimiter)).toContain(bin);
});

test("detectAgents probes binaries and logins through the injected hooks", async () => {
  const lookedUp: string[] = [];
  const probed: string[] = [];

  const agents = await detectAgents(
    async (binary) => {
      lookedUp.push(binary);

      return binary !== "cursor-agent";
    },
    async (binary, args) => {
      probed.push(`${binary} ${args.join(" ")}`);

      if (binary === "claude") return { code: 0, stdout: '{"loggedIn": true}' };

      return { code: 1, stdout: "Not logged in" };
    },
  );

  expect(lookedUp).toEqual(["claude", "codex", "cursor-agent"]);
  expect(probed).toEqual(["claude auth status", "codex login status"]);
  expect(agents).toEqual([
    { id: "claude", name: "Claude", available: true, auth: "ok", efforts: AGENT_EFFORTS },
    { id: "codex", name: "Codex", available: true, auth: "signed-out", efforts: AGENT_EFFORTS },
    { id: "cursor", name: "Cursor", available: false, auth: "unknown", efforts: [] },
  ]);
});

test("a status command whose child outlives it still answers, as unknown", async () => {
  const started = Date.now();
  const result = await execProbe("/bin/sh", ["-c", "sleep 30 & echo hello"], 150);

  expect(result).toBeNull();
  expect(Date.now() - started).toBeLessThan(2000);
});

test("an unreadable or failed probe reads as unknown, never as signed out", async () => {
  const agents = await detectAgents(
    async () => true,
    async (binary) => (binary === "claude" ? { code: 0, stdout: "not json at all" } : null),
  );

  expect(agents.map((agent) => agent.auth)).toEqual(["unknown", "unknown", "unknown"]);
});

const liveAgents = (process.env.LEGLAS_LIVE_AGENTS ?? "")
  .split(",")
  .map((id) => id.trim())
  .filter((id) => id !== "");

describe.skipIf(liveAgents.length === 0)("the real agent CLIs named in LEGLAS_LIVE_AGENTS", () => {
  async function misread(expected: AgentAuth): Promise<string[]> {
    const answers = new Map<string, Awaited<ReturnType<AuthProbe>>>();

    const agents = await detectAgents(pathLookup, async (binary, args) => {
      const answer = await execProbe(binary, args, 15_000);
      answers.set(binary, answer);

      return answer;
    });

    return liveAgents.flatMap((id) => {
      const agent = agents.find((candidate) => candidate.id === id);

      if (agent === undefined) {
        return [`${id} is not one of ${Object.keys(KNOWN_AGENTS).join(", ")}`];
      }

      const { binary, authArgs } = KNOWN_AGENTS[agent.id];

      if (!agent.available) return [`${agent.name}: ${binary} is not on the agent search path`];

      if (agent.auth === expected) return [];

      const answer = answers.get(binary) ?? null;

      const printed =
        answer === null
          ? "gave no answer: it failed to start, was killed or ran past the deadline"
          : `exited ${answer.code} and printed ${JSON.stringify(answer.stdout.trim())}`;

      return [
        `${agent.name}: \`${[binary, ...authArgs].join(" ")}\` ${printed}, read as ${agent.auth}, expected ${expected}`,
      ];
    });
  }

  test("read as signed in", async () => {
    expect(await misread("ok")).toEqual([]);
  });

  test("read as signed out with no saved login", async () => {
    const home = mkdtempSync(join(tmpdir(), "leglas-signed-out-"));
    mkdirSync(join(home, ".claude"));
    mkdirSync(join(home, ".codex"));
    const real = process.env;
    process.env = {
      PATH: agentSearchPath(real),
      HOME: home,
      CLAUDE_CONFIG_DIR: join(home, ".claude"),
      CODEX_HOME: join(home, ".codex"),
    };

    try {
      expect(await misread("signed-out")).toEqual([]);
    } finally {
      process.env = real;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

test("resume argv continues the session without trying to replace its sandbox", () => {
  expect(KNOWN_AGENTS.claude.resumeArgs("sid-1", "make it warmer")).toEqual([
    "-p",
    "--resume",
    "sid-1",
    "make it warmer",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    "acceptEdits",
  ]);
  expect(KNOWN_AGENTS.codex.resumeArgs("sid-2", "make it warmer")).toEqual([
    "exec",
    "resume",
    "sid-2",
    "--json",
    "-c",
    "sandbox_workspace_write.network_access=true",
    "--skip-git-repo-check",
    "make it warmer",
  ]);
  expect(KNOWN_AGENTS.cursor.resumeArgs("chat_1", "make it warmer")).toEqual([
    "-p",
    "--resume",
    "chat_1",
    "make it warmer",
    "--output-format",
    "stream-json",
    "--trust",
  ]);
});

test("sessionFrom reads each vendor's own id and nothing else", () => {
  expect(
    sessionFrom("claude", JSON.stringify({ type: "system", subtype: "init", session_id: "abc" })),
  ).toBe("abc");
  expect(sessionFrom("codex", JSON.stringify({ type: "thread.started", thread_id: "th_1" }))).toBe(
    "th_1",
  );
  expect(
    sessionFrom("codex", JSON.stringify({ type: "item.started", thread_id: "th_2" })),
  ).toBeNull();
  expect(sessionFrom("claude", "not json")).toBeNull();
  expect(sessionFrom("custom", JSON.stringify({ session_id: "abc" }))).toBeNull();
  expect(sessionFrom("cursor", JSON.stringify({ session_id: "abc" }))).toBe("abc");
});

test("only a vendor whose output Leglas has read reports edits it can act on", () => {
  expect(activityVerified("claude")).toBe(true);
  expect(activityVerified("codex")).toBe(true);
  expect(activityVerified("cursor")).toBe(true);
  expect(activityVerified("custom")).toBe(false);
});

test.each([
  ["claude", '{"loggedIn": false}', "signed-out"],
  ["codex", "Logged in using ChatGPT", "ok"],
  ["cursor", "✓ Logged in as someone@example.com\n", "ok"],
  ["cursor", "Not logged in\n", "signed-out"],
  ["cursor", "Please sign in", "signed-out"],
  ["cursor", "cursor-agent 1.2.3", "unknown"],
] as const)("%s's verdict reads its own CLI honestly: %j", (agent, stdout, auth) => {
  expect(KNOWN_AGENTS[agent].authVerdict({ code: 0, stdout })).toBe(auth);
});

describe("retryFrom", () => {
  test("reads the api_retry event Claude prints while it backs off", () => {
    const line = JSON.stringify({
      type: "system",
      subtype: "api_retry",
      attempt: 3,
      max_retries: 10,
      retry_delay_ms: 2045,
      error_status: 529,
      error: "overloaded",
      session_id: "s_1",
    });

    expect(retryFrom("claude", line)).toEqual({
      attempt: 3,
      max: 10,
      status: 529,
      reason: "overloaded",
    });
    expect(retryFrom("cursor", line)).not.toBeNull();
    expect(retryFrom("codex", line)).toBeNull();

    expect(retryFrom("claude", "not json")).toBeNull();
    expect(
      retryFrom("claude", JSON.stringify({ type: "system", subtype: "init", session_id: "s" })),
    ).toBeNull();
    expect(retryFrom("claude", JSON.stringify({ type: "assistant" }))).toBeNull();
  });
});

describe("editedFiles", () => {
  test("a project reached through a symlink still knows its own files", () => {
    const real = mkdtempSync(join(tmpdir(), "leglas-edited-"));
    const linked = `${real}-link`;
    symlinkSync(real, linked);

    const line = JSON.stringify({
      type: "item.completed",
      item: {
        type: "file_change",
        changes: [{ path: join(realpathSync(real), "src", "Hero.tsx") }],
      },
    });

    expect(editedFiles("codex", line, linked)).toEqual(["src/Hero.tsx"]);
  });

  test("a file outside the project is named by its whole path, not by ../..", () => {
    const project = mkdtempSync(join(tmpdir(), "leglas-edited-"));

    const line = JSON.stringify({
      type: "assistant",
      message: {
        content: [{ type: "tool_use", name: "Write", input: { file_path: "/etc/hosts" } }],
      },
    });

    expect(editedFiles("claude", line, project)).toEqual(["/etc/hosts"]);
  });
});

describe("activityFrom", () => {
  test("reads Cursor's own tool_call events, which are not Claude's shape", () => {
    const cwd = "/home/someone/app";

    const read = JSON.stringify({
      type: "tool_call",
      subtype: "started",
      call_id: "call-1\nfc_1",
      tool_call: {
        readToolCall: { args: { path: "/home/someone/app/hello.txt" } },
        hookAdditionalContexts: [],
        toolCallId: "call-1\nfc_1",
        startedAtMs: "1788791466511",
      },
      model_call_id: "m-1",
      session_id: "de615cdb-cb4d-46ab-8b54-71cdeef22257",
      timestamp_ms: 1788791466511,
    });

    const edit = JSON.stringify({
      type: "tool_call",
      subtype: "started",
      call_id: "call-2\nfc_2",
      tool_call: {
        editToolCall: { args: { path: "/home/someone/app/hello.txt", streamContent: "hi" } },
        hookAdditionalContexts: [],
        toolCallId: "call-2\nfc_2",
        startedAtMs: "1788791467322",
      },
      model_call_id: "m-2",
      session_id: "de615cdb-cb4d-46ab-8b54-71cdeef22257",
      timestamp_ms: 1788791467322,
    });

    const completed = JSON.stringify({
      type: "tool_call",
      subtype: "completed",
      call_id: "call-2\nfc_2",
      tool_call: {
        editToolCall: {
          args: { path: "/home/someone/app/hello.txt", streamContent: "hi" },
          result: {
            success: { path: "/home/someone/app/hello.txt", linesAdded: 1, linesRemoved: 1 },
          },
        },
        hookAdditionalContexts: [],
        toolCallId: "call-2\nfc_2",
        startedAtMs: "1788791467322",
        completedAtMs: "1788791470118",
      },
      session_id: "de615cdb-cb4d-46ab-8b54-71cdeef22257",
    });

    expect(activityFrom("cursor", read, cwd)).toBe("reading hello.txt");
    expect(activityFrom("cursor", edit, cwd)).toBe("editing hello.txt");
    expect(activityFrom("cursor", completed, cwd)).toBe("editing hello.txt");

    const write = JSON.stringify({
      type: "tool_call",
      subtype: "started",
      tool_call: { writeToolCall: { args: { path: "src/Hero.tsx", fileText: "…" } } },
    });

    expect(activityFrom("cursor", write)).toBe("editing src/Hero.tsx");
  });

  test.each([
    [
      "an edit with no path",
      { editToolCall: { args: {} }, toolCallId: "call-5" },
      "editing a file",
    ],
    ["an edit with no args", { editToolCall: {}, toolCallId: "call-6" }, "editing a file"],
    [
      "its tool after the bookkeeping keys",
      {
        toolCallId: "call-3",
        startedAtMs: "1788791468000",
        hookAdditionalContexts: [],
        editToolCall: { args: { path: "src/Hero.tsx", streamContent: "…" } },
      },
      "editing src/Hero.tsx",
    ],
    ["a tool it does not know", { grepToolCall: { args: { pattern: "Hero" } } }, "using grep"],
    [
      "a shell command",
      {
        shellToolCall: {
          args: {
            command: "bash -lc 'npm test'",
            workingDirectory: "",
            timeout: 30000,
            isBackground: false,
            skipApproval: false,
            description: "Run the tests",
          },
        },
        hookAdditionalContexts: [],
        toolCallId: "call-4",
        startedAtMs: "1788791472000",
      },
      "running npm test",
    ],
  ])("reads a Cursor tool_call with %s", (_name, toolCall, expected) => {
    const line = JSON.stringify({ type: "tool_call", subtype: "started", tool_call: toolCall });

    expect(activityFrom("cursor", line)).toBe(expected);
  });

  test("shows the command Claude's Bash tool is running", () => {
    const line = JSON.stringify({
      type: "assistant",
      message: {
        content: [{ type: "tool_use", name: "Bash", input: { command: "grep -r Hero src" } }],
      },
    });

    expect(activityFrom("claude", line)).toBe("running grep -r Hero src");
  });

  test.each([
    [["bash", "-lc", "pnpm build"], "running pnpm build"],
    ["bash -lc 'npm test'", "running npm test"],
    ['/bin/zsh -lc "pwd && rg --files"', "running pwd && rg --files"],
    ["  git  status\nsecond line ignored", "running git status"],
    [`sh -c "${"x".repeat(60)}"`, `running ${"x".repeat(47)}…`],
    [42, "running a command"],
    ["", "running a command"],
  ])("cleans command text for the status line: %j", (command, expected) => {
    const line = JSON.stringify({
      type: "item.started",
      item: { id: "item_1", type: "command_execution", command, status: "in_progress" },
    });

    expect(activityFrom("codex", line)).toBe(expected);
  });

  test.each(["not json", "{}", JSON.stringify({ type: "result" })])(
    "ignores unparseable or unrecognized output: %s",
    (line) => {
      expect(activityFrom("claude", line)).toBeNull();
      expect(activityFrom("codex", line)).toBeNull();
    },
  );
});

test.each(['{"run":"keep {prompt}",}\n', '["keep"]', "null"])(
  "agent choice leaves invalid watch settings intact (%s)",
  async (contents) => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-agent-choice-"));
    mkdirSync(join(cwd, ".leglas"));
    const path = join(cwd, ".leglas/watch.json");
    writeFileSync(path, contents);

    expect(await readAgentChoice(cwd)).toEqual({ agent: null, effort: null, run: null });
    await expect(saveAgentChoice(cwd, { agent: "codex" })).rejects.toThrow("watch.json");
    expect(readFileSync(path, "utf8")).toBe(contents);
  },
);

test("agent choice preserves the saved run template and unknown config fields", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "leglas-agent-choice-"));
  mkdirSync(join(cwd, ".leglas"));
  writeFileSync(
    join(cwd, ".leglas/watch.json"),
    JSON.stringify({
      run: "my-agent {prompt}",
      efforts: { codex: "high", futureAgent: "ultra" },
      future: { enabled: true },
    }),
  );

  await saveAgentChoice(cwd, { agent: "codex" });

  expect(await readAgentChoice(cwd)).toEqual({
    agent: "codex",
    effort: "high",
    run: "my-agent {prompt}",
  });
  expect(JSON.parse(readFileSync(join(cwd, ".leglas/watch.json"), "utf8"))).toEqual({
    run: "my-agent {prompt}",
    efforts: { codex: "high", futureAgent: "ultra" },
    future: { enabled: true },
    agent: "codex",
  });
});

test("remembers effort separately for each built-in agent", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "leglas-agent-effort-"));

  await saveAgentChoice(cwd, { agent: "claude", effort: "low" });
  await saveAgentChoice(cwd, { agent: "codex", effort: "xhigh" });
  await saveAgentChoice(cwd, { agent: "claude" });

  expect(await readAgentChoice(cwd)).toEqual({ agent: "claude", effort: "low", run: null });
  expect(JSON.parse(readFileSync(join(cwd, ".leglas/watch.json"), "utf8"))).toEqual({
    agent: "claude",
    efforts: { claude: "low", codex: "xhigh" },
  });

  await saveAgentChoice(cwd, { agent: "claude", effort: null });
  expect(await readAgentChoice(cwd)).toEqual({ agent: "claude", effort: null, run: null });
  expect(JSON.parse(readFileSync(join(cwd, ".leglas/watch.json"), "utf8"))).toEqual({
    agent: "claude",
    efforts: { codex: "xhigh" },
  });
});

test("a custom choice stores its validated template for the runner", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "leglas-custom-agent-"));

  await saveAgentChoice(cwd, { agent: "custom", run: "my-agent -p {prompt}" });

  expect(await readAgentChoice(cwd)).toEqual({
    agent: "custom",
    effort: null,
    run: "my-agent -p {prompt}",
  });
});

test("an inherited object key is not accepted as a built-in agent id", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "leglas-agent-id-"));
  mkdirSync(join(cwd, ".leglas"));
  writeFileSync(join(cwd, ".leglas/watch.json"), JSON.stringify({ agent: "toString" }));

  expect(await readAgentChoice(cwd)).toEqual({ agent: null, effort: null, run: null });
});
