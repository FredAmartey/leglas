import { execFile } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test } from "vitest";

import {
  WORKTREES_DIR,
  startAppProcess,
  startWorktree,
  substitutePort,
  worktreeSlug,
} from "./worktree.js";

const run = promisify(execFile);

describe("worktreeSlug", () => {
  // One directory per branch, with nothing in its name a path would trip on.
  test.each([
    ["main", "main"],
    ["feature/new-hero", "feature-new-hero"],
    ["feat/a b:c", "feat-a-b-c"],
    ["a///b", "a-b"],
  ])("flattens %s into %s", (branch, slug) => {
    expect(worktreeSlug(branch)).toBe(slug);
  });
});

describe("substitutePort", () => {
  test("replaces every occurrence, since some commands need it twice", () => {
    expect(substitutePort("serve --port {port} --hmr {port}", 90)).toBe("serve --port 90 --hmr 90");
  });
});

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((stop) => stop().catch(() => {})));
});

/** A real repository with a branch, so the lifecycle is tested against real git. */
async function repoWithBranch(): Promise<{ cwd: string; branch: string }> {
  const cwd = mkdtempSync(join(tmpdir(), "leglas-wt-"));
  await run("git", ["init", "-q", "-b", "main"], { cwd });
  await run("git", ["config", "user.email", "test@example.com"], { cwd });
  await run("git", ["config", "user.name", "Test"], { cwd });
  writeFileSync(join(cwd, "marker.txt"), "main\n");
  await run("git", ["add", "-A"], { cwd });
  await run("git", ["commit", "-qm", "first"], { cwd });

  await run("git", ["checkout", "-qb", "feature/other"], { cwd });
  writeFileSync(join(cwd, "marker.txt"), "feature\n");
  // A trivial dev server, so booting is real without needing a framework.
  writeFileSync(
    join(cwd, "serve.mjs"),
    `import http from "node:http";
     import { readFileSync } from "node:fs";
     const port = Number(process.argv[2]);
     http.createServer((_q, s) => {
       s.writeHead(200, { "content-type": "text/plain" });
       s.end(readFileSync(new URL("./marker.txt", import.meta.url), "utf8"));
     }).listen(port, "127.0.0.1");
    `,
  );
  await run("git", ["add", "-A"], { cwd });
  await run("git", ["commit", "-qm", "second"], { cwd });
  await run("git", ["checkout", "-q", "main"], { cwd });

  return { cwd, branch: "feature/other" };
}

describe("startWorktree", () => {
  test("checks out the branch under .leglas, serves its content, and removes it when stopped", async () => {
    const { cwd, branch } = await repoWithBranch();

    const worktree = await startWorktree({
      cwd,
      branch,
      installCommand: "true",
      devCommand: "node serve.mjs {port}",
    });

    cleanups.push(worktree.stop);

    // Projects ignore `.leglas/`, so a checkout anywhere else shows in the
    // user's git status.
    expect(realpathSync(worktree.path).startsWith(join(realpathSync(cwd), ".leglas") + sep)).toBe(
      true,
    );
    expect(worktree.port).toBeGreaterThan(0);
    // The fixture listens on IPv4 only, and the url is built from what answered.
    expect(worktree.url).toContain("127.0.0.1");
    const response = await fetch(worktree.url);
    // Content from the branch, not from the checked-out main.
    expect((await response.text()).trim()).toBe("feature");

    await worktree.stop();

    const { stdout } = await run("git", ["worktree", "list"], { cwd });
    expect(stdout).not.toContain(WORKTREES_DIR);
  }, 60_000);

  test("reports a branch that does not exist rather than hanging", async () => {
    const { cwd } = await repoWithBranch();

    await expect(
      startWorktree({
        cwd,
        branch: "no-such-branch",
        installCommand: "true",
        devCommand: "node serve.mjs {port}",
      }),
    ).rejects.toThrow(/no-such-branch/);
  }, 60_000);

  test("reports a dev command that never answers, instead of waiting forever", async () => {
    const { cwd, branch } = await repoWithBranch();

    await expect(
      startWorktree({
        cwd,
        branch,
        installCommand: "true",
        devCommand: "node -e 'setTimeout(()=>{}, 60000)' {port}",
        readyTimeoutMs: 2500,
      }),
    ).rejects.toThrow(/did not start|start/i);
  }, 60_000);
});

describe("startAppProcess", () => {
  test("keeps a preview whose launcher exits and stops its background server", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas preview "));
    writeFileSync(
      join(cwd, "launch preview.mjs"),
      `import { spawn } from "node:child_process";
       console.log("launch started");
       console.error("launch diagnostic");
       spawn(process.execPath, ["serve.mjs", process.argv[2], String(process.pid)], {
         detached: process.platform === "win32", stdio: "ignore"
       }).unref();`,
    );
    writeFileSync(
      join(cwd, "serve.mjs"),
      `import { createServer } from "node:http";
       import { setTimeout as wait } from "node:timers/promises";
       setTimeout(() => process.exit(1), 30000).unref();
       for (;;) {
         try { process.kill(Number(process.argv[3]), 0); } catch { break; }
         await wait(20);
       }
       createServer((_req, res) => res.end(String(process.pid)))
         .listen(Number(process.argv[2]), "127.0.0.1");`,
    );

    const logs: string[] = [];

    const app = await startAppProcess({
      cwd,
      onLog: (line) => logs.push(line),
      devCommand: 'node "launch preview.mjs" {port}',
      label: "a background preview",
      readyTimeoutMs: 15_000,
    });

    cleanups.push(app.stop);

    expect(logs).toContain("launch started");
    expect(logs).toContain("launch diagnostic");
    const pid = Number(await (await fetch(app.url)).text());
    expect(pid).toBeGreaterThan(0);
    process.kill(pid, 0);
    await Promise.all([app.stop(), app.stop()]);
    await expect(fetch(app.url)).rejects.toThrow();

    // A Linux container without a reaping init can retain the dead PID.
    if (process.platform !== "linux") expect(() => process.kill(pid, 0)).toThrow();
  });

  test.skipIf(process.platform === "win32")(
    "stops a descendant that keeps serving after the dev command exits on SIGTERM",
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), "leglas-stop-app-"));
      writeFileSync(
        join(cwd, "serve.mjs"),
        `import { fork } from "node:child_process";
         import { createServer } from "node:http";
         const child = fork("stubborn.mjs", { stdio: ["ignore", "ignore", "ignore", "ipc"] });
         child.once("message", (port) => {
           createServer((_request, response) => response.end(port + " " + child.pid))
             .listen(Number(process.argv[2]), "127.0.0.1");
         });`,
      );
      writeFileSync(
        join(cwd, "stubborn.mjs"),
        `import { createServer } from "node:http";
         process.on("SIGTERM", () => {});
         const server = createServer((_request, response) => response.end("still serving"));
         server.listen(0, "127.0.0.1", () => process.send(server.address().port));`,
      );

      const app = await startAppProcess({
        cwd,
        devCommand: "node serve.mjs {port}",
        label: "an app with a background server",
      });

      cleanups.push(app.stop);

      const [port, pid] = (await (await fetch(app.url)).text()).split(" ").map(Number);

      const descendant = `http://127.0.0.1:${port}`;

      try {
        expect(await (await fetch(descendant)).text()).toBe("still serving");
        await app.stop();
        await expect(fetch(descendant)).rejects.toThrow();
      } finally {
        if (pid !== undefined && Number.isSafeInteger(pid) && pid > 0) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // The expected cleanup already stopped it.
          }
        }
      }
    },
  );

  /**
   * The fixture above serves `127.0.0.1` to match the probe, so neither matches
   * a real dev server. Vite binds `localhost`, which resolves to `::1` first on
   * current macOS and Node; a probe of `127.0.0.1` alone would wait out ninety
   * seconds against a live server.
   */
  test("finds a dev server listening on IPv6 only, and reports a URL that reaches it", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "leglas-v6-"));
    writeFileSync(
      join(cwd, "serve6.mjs"),
      `import http from "node:http";
       http
         .createServer((_q, s) => {
           s.writeHead(200, { "content-type": "text/plain" });
           s.end("six");
         })
         .listen(Number(process.argv[2]), "::1");
      `,
    );

    const app = await startAppProcess({
      cwd,
      devCommand: "node serve6.mjs {port}",
      label: "an IPv6-only app",
      readyTimeoutMs: 15_000,
    });

    cleanups.push(app.stop);

    expect(app.url).toContain("[::1]");
    expect((await (await fetch(app.url)).text()).trim()).toBe("six");
  }, 40_000);
});
