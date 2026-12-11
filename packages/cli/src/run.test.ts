import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { startServer, type UpdateService, type UpdateStatus } from "@leglas/server";

import { detectNoAgents } from "../../server/src/test-helpers.js";

import { startViewer } from "./bin-start.js";
import { run, runWithServices, type RunDeps } from "./run.js";

import type { inspectLocalDevServer } from "./dev-server-owner.js";

const inspectDevServer = vi.fn<typeof inspectLocalDevServer>();

/** A real server that runs no agent CLI to ask about logins. */
const quietServer: typeof startServer = (options) =>
  startServer({ ...options, detect: detectNoAgents });

const stopping: Array<() => Promise<void>> = [];

const origins: http.Server[] = [];

afterEach(async () => {
  await Promise.all(stopping.splice(0).map((stop) => stop()));
  await Promise.all(
    origins.splice(0).map(
      (server) =>
        new Promise<void>((done) => {
          server.closeAllConnections();
          server.close(() => done());
        }),
    ),
  );
  vi.unstubAllEnvs();
});

beforeEach(() => {
  inspectDevServer.mockResolvedValue([]);
});

function isAddress(
  value: string | import("node:net").AddressInfo,
): value is import("node:net").AddressInfo {
  return typeof value !== "string";
}

function startOrigin(): Promise<number> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end("app");
  });

  origins.push(server);

  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();

      if (address === null || !isAddress(address)) throw new Error("No TCP listener.");
      resolve(address.port);
    }),
  );
}

function harness() {
  const opened: string[] = [];
  const out: string[] = [];

  const deps: RunDeps = {
    open: async (url) => void opened.push(url),
    log: (line) => void out.push(line),
  };

  return { deps, opened, output: () => out.join("\n") };
}

type ViewerConfig = {
  devServer: string;
  warnings: string[];
  previews: { title: string; url?: string; state?: { status: string } }[];
};

async function configAt(base: string): Promise<ViewerConfig> {
  // SAFETY: Every caller uses its test-started server, whose config route owns these fields.
  return (await (await fetch(`${base}/leglas/api/config`)).json()) as ViewerConfig;
}

function projectWith(config: string): string {
  const dir = mkdtempSync(join(tmpdir(), "leglas-cli-"));
  writeFileSync(join(dir, "leglas.config.ts"), config);

  return dir;
}

/** A project whose config points at a running app, with these previews. */
async function appProject(previews = "[]"): Promise<{ dir: string; port: number }> {
  const port = await startOrigin();

  return {
    dir: projectWith(
      `export default { devServer: "http://127.0.0.1:${port}", previews: ${previews} };`,
    ),
    port,
  };
}

async function boot(cwd: string, options: Partial<Parameters<typeof run>[0]> = {}) {
  const { deps, opened, output } = harness();

  const result = await runWithServices(
    {
      port: 0,
      userPort: undefined,
      configPath: undefined,
      open: true,
      json: false,
      cwd,
      ...options,
    },
    deps,
    { inspectLocalDevServer: inspectDevServer, startServer: quietServer },
  );

  stopping.push(result.stop);

  // Snapshot the log after run() has finished writing to it.
  return { result, opened, output: output() };
}

describe("run", () => {
  test("boots against the config's dev server and reports its url", async () => {
    const { dir } = await appProject('[{ title: "App", url: "/" }]');

    const { result, opened, output } = await boot(dir);

    expect(result.exitCode).toBe(0);
    expect(result.url).toMatch(/^http:\/\/localhost:\d+\/leglas$/);
    // The app answers through Leglas, so it is the configured dev server behind it.
    const proxied = await fetch(result.url.replace(/\/leglas$/, "/"));
    expect(await proxied.text()).toBe("app");
    // The browser opens at the interface, not at the app.
    expect(opened).toEqual([result.url]);
    // The config file it used is named, so a surprising config is findable.
    expect(output).toContain("leglas.config.ts");
  });

  test("--user-port overrides the configured dev server", async () => {
    const port = await startOrigin();
    const dir = projectWith(`export default { devServer: "http://127.0.0.1:9999", previews: [] };`);

    const { result } = await boot(dir, { userPort: port });

    expect(result.devServer).toBe(`http://localhost:${port}`);
  });

  test("runs with no config at all, previewing the app root", async () => {
    const dir = mkdtempSync(join(tmpdir(), "leglas-cli-empty-"));

    const { result } = await boot(dir);

    expect(result.exitCode).toBe(0);
    expect(result.previewCount).toBe(1);
  });

  test("still starts when the config is invalid, and says what is wrong", async () => {
    const dir = projectWith(`export default { previews: [{ url: "/" }] };`);

    const { result, output } = await boot(dir);

    expect(result.exitCode).toBe(0);
    expect(output).toContain("title");
  });

  test("warns when the dev server is not reachable, rather than failing silently", async () => {
    const dir = projectWith(`export default { devServer: "http://127.0.0.1:1", previews: [] };`);

    const { output } = await boot(dir);

    expect(output.toLowerCase()).toContain("not reachable");
  });

  test("prints a single json envelope for agents", async () => {
    const { dir } = await appProject();

    const { output } = await boot(dir, { json: true, open: false });
    const envelope: { ok: boolean; url: string } = JSON.parse(output);

    expect(envelope.ok).toBe(true);
    expect(envelope.url).toContain("/leglas");
  });

  test("warns without blocking when a local dev server belongs to another project", async () => {
    const { dir, port } = await appProject('[{ title: "App", url: "/" }]');

    inspectDevServer.mockResolvedValueOnce([{ pid: 42, cwd: "/work/other-app" }]);
    const { output, result, opened } = await boot(dir, { open: false });

    const config = await configAt(result.url.replace(/\/leglas$/, ""));

    expect(output).toContain(`Port ${port} appears to be served from other-app`);
    expect(config.warnings).toEqual([expect.stringContaining("outside this project")]);
    expect(result.exitCode).toBe(0);
    // Told not to, it leaves the browser alone.
    expect(opened).toEqual([]);
  });
});

describe("startup update notice", () => {
  const status: UpdateStatus = {
    version: "1.0.0",
    install: { kind: "npx", manager: "npm", command: "npx leglas@latest" },
    latest: { version: "1.1.0", title: null, url: "https://leglas.vercel.app/changelog/#v1.1.0" },
    checkedAt: null,
    checkError: null,
    skipped: null,
    available: true,
    phase: { status: "idle" },
    busy: false,
  };

  test.each([
    { json: false, notice: "An update is available.", printed: true },
    { json: true, notice: "An update is available.", printed: false },
    { json: false, notice: null, printed: false },
  ])(
    "prints the appropriate notice for $json JSON and $notice",
    async ({ json, notice, printed }) => {
      vi.stubEnv("CI", "");
      vi.stubEnv("LEGLAS_NO_UPDATE_CHECK", "");

      const updates: UpdateService = {
        status: () => status,
        check: vi.fn(async () => status),
        skip: async () => status,
        update: async () => status,
        notice: () => notice,
        onBusy: () => {},
        onRestart: () => {},
        onChange: () => {},
        setPort: () => {},
        close: vi.fn(async () => {}),
      };

      const { dir: cwd } = await appProject();
      const output: string[] = [];

      const result = await runWithServices(
        { cwd, json, open: true, port: 0, userPort: undefined, configPath: undefined },
        {
          updates,
          log: (line) => {
            output.push(line);
          },
          open: async () => {
            expect(output.some((line) => line === notice)).toBe(false);
          },
        },
        { startServer: quietServer },
      );

      stopping.push(result.stop);
      await Promise.resolve();

      if (printed) {
        expect(output.at(-1)).toBe(notice);
        expect(output[0]).toMatch(/^Leglas   /);
        expect(output.indexOf(notice!)).toBeGreaterThan(
          output.findIndex((line) => line.startsWith("config   ")),
        );
      } else if (json) {
        expect(output).toHaveLength(1);
        expect(JSON.parse(output[0]!)).toMatchObject({ ok: true });
        expect(updates.check).not.toHaveBeenCalled();
      } else {
        // Nothing follows the startup block, whose last line counts previews.
        expect(output.at(-1)).toMatch(/^ {10}\d+ previews?$/);
      }

      const response = await fetch(`${result.url}/api/update`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(status);
      await result.stop();
      expect(updates.close).toHaveBeenCalledOnce();
    },
  );
});

describe("ending the viewer", () => {
  test("a terminal signal cancels a preview server before it listens", async () => {
    const cwd = projectWith(`
      export default {
        devServer: "http://127.0.0.1:1",
        devCommand: "node starting.mjs {port}",
        previews: [{ title: "Page", url: "/" }]
      };
    `);

    writeFileSync(
      join(cwd, "starting.mjs"),
      `import { writeFileSync } from "node:fs";
       writeFileSync("app.pid", String(process.pid));
       setInterval(() => {}, 1000);`,
    );

    const pidFile = join(cwd, "app.pid");
    const exit = vi.fn<(code: number) => void>();
    const target = new EventEmitter();

    const starting = startViewer(
      { cwd, json: true, open: false, port: 0, userPort: undefined, configPath: undefined },
      {
        entry: process.argv[1] ?? "leglas",
        version: "1.4.0",
        open: async () => {},
        handoff: { spawn, exit, target },
      },
    );

    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 8000 });

    const pid = Number(readFileSync(pidFile, "utf8"));

    expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);

    try {
      target.emit("SIGINT");
      await vi.waitFor(() => expect(exit).toHaveBeenCalledExactlyOnceWith(0), { timeout: 5000 });
      await starting;
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // The expected shutdown already reaped it.
      }
    }
  });

  test.each(["managed", "external", "none", "offline", "exited"] as const)(
    "ends the Leglas listener with preview server status %s",
    async (app) => {
      const cwd = await (async () => {
        if (app === "external") {
          return (await appProject('[{ title: "Page", url: "/" }]')).dir;
        }

        if (app === "offline") {
          return projectWith(
            'export default { devServer: "http://127.0.0.1:1", previews: [{ title: "Page", url: "/" }] };',
          );
        }

        if (app === "managed" || app === "exited") {
          const dir = projectWith(`
            export default {
              devServer: "http://127.0.0.1:1",
              devCommand: "node app.mjs {port}",
              previews: [{ title: "Page", url: "/" }]
            };
          `);

          writeFileSync(
            join(dir, "app.mjs"),
            `import { createServer } from "node:http";
             const server = createServer((request, response) => {
               if (request.url === "/stop") server.close();
               response.end("app");
             });
             server.listen(Number(process.argv[2]), "127.0.0.1");`,
          );

          return dir;
        }

        const dir = projectWith(
          'export default { previews: [{ title: "Page", file: "page.html" }] };',
        );

        writeFileSync(join(dir, "page.html"), "<h1>Page</h1>");

        return dir;
      })();

      const exit = vi.fn<(code: number) => void>();
      let url = "";
      const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);

      try {
        await startViewer(
          { cwd, json: true, open: true, port: 0, userPort: undefined, configPath: undefined },
          {
            entry: process.argv[1] ?? "leglas",
            version: "1.4.0",
            open: async (opened) => {
              url = opened;
            },
            run: async (options, deps) => {
              const running = await runWithServices(options, deps, {
                startServer: quietServer,
                inspectLocalDevServer: inspectDevServer,
              });

              stopping.push(running.stop);

              return running;
            },
            handoff: { spawn, exit, target: new EventEmitter() },
          },
        );
        const api = `${url}/api`;
        const config = await configAt(url.replace(/\/leglas$/, ""));

        if (app === "exited") {
          expect(await (await fetch(`${config.devServer}/stop`)).text()).toBe("app");
          await expect(fetch(config.devServer)).rejects.toThrow();
        }

        expect(await (await fetch(`${api}/session`)).json()).toEqual({
          app: app === "offline" || app === "exited" ? "none" : app,
          building: false,
          sharing: false,
        });
        expect((await fetch(`${api}/session`, { method: "POST" })).status).toBe(400);

        const ended = await fetch(`${api}/session`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });

        expect(ended.status).toBe(202);
        expect(await ended.json()).toEqual({ ok: true });
        await vi.waitFor(() => expect(exit).toHaveBeenCalledExactlyOnceWith(0), { timeout: 8000 });
        await expect(fetch(`${api}/config`)).rejects.toThrow();

        if (app === "external") {
          expect(await (await fetch(config.devServer)).text()).toBe("app");
        }

        if (app === "managed") {
          await expect(fetch(config.devServer)).rejects.toThrow();
        }
      } finally {
        stdout.mockRestore();
      }
    },
  );
});

describe("branch previews without a devCommand", () => {
  test("keeps the preview idle and reports the missing devCommand only when it is opened", async () => {
    const { dir } = await appProject('[{ title: "App", url: "/" }]');

    mkdirSync(join(dir, ".leglas"), { recursive: true });
    writeFileSync(
      join(dir, ".leglas", "previews.json"),
      JSON.stringify({ previews: [{ title: "PR", url: "/", branch: "main" }] }),
    );

    const { result, output } = await boot(dir, { open: false });

    expect(result.previewCount).toBe(2);
    expect(output).not.toContain("devCommand");
    const base = result.url.replace(/\/leglas$/, "");

    const config = await configAt(base);

    expect(config.previews[1]).toMatchObject({ title: "PR", state: { status: "idle" } });
    expect(Object.hasOwn(config.previews[1] ?? {}, "url")).toBe(false);

    const started = await fetch(`${base}/leglas/api/previews/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "PR" }),
    });

    expect(started.status).toBe(400);
    expect(await started.json()).toMatchObject({
      error: expect.stringMatching(/PR.*devCommand/),
    });
  });

  test("does not check out a configured branch during CLI startup", async () => {
    const port = await startOrigin();

    const dir = projectWith(
      `export default {
        devServer: "http://127.0.0.1:${port}",
        devCommand: "node app.mjs {port}",
        installCommand: "true",
        previews: [{ title: "PR", url: "/", branch: "main" }]
      };`,
    );

    const { result, output } = await boot(dir, { open: false });

    expect(result.previewCount).toBe(1);
    expect(output).not.toContain("Could not check out");

    const config = await configAt(result.url.replace(/\/leglas$/, ""));

    expect(config.previews[0]).toMatchObject({ title: "PR", state: { status: "idle" } });
    expect(Object.hasOwn(config.previews[0] ?? {}, "url")).toBe(false);
  });
});

describe("greenfield", () => {
  test("serves a file preview from the Leglas origin, with no dev server at all", async () => {
    const dir = projectWith(
      `export default { previews: [{ title: "Aurora", file: "pages/aurora.html" }] };`,
    );

    mkdirSync(join(dir, "pages"), { recursive: true });
    writeFileSync(join(dir, "pages", "aurora.html"), "<!doctype html><h1>aurora page</h1>");
    writeFileSync(join(dir, "pages", "style.css"), "h1{color:teal}");

    const { result } = await boot(dir, { open: false });

    const config = await configAt(result.url.replace(/\/leglas$/, ""));

    const preview = config.previews[0];
    expect(preview?.url).toContain("/leglas/files/");

    const base = result.url.replace(/\/leglas$/, "");
    const page = await fetch(`${base}${preview?.url}`);
    expect(await page.text()).toContain("aurora page");

    const asset = await fetch(`${base}${preview?.url?.replace("aurora.html", "style.css")}`);
    expect(await asset.text()).toContain("teal");
  });

  test("reports a file preview whose file does not exist, and skips it", async () => {
    const dir = projectWith(
      `export default { previews: [{ title: "Ghost", file: "pages/missing.html" }] };`,
    );

    const { result, output } = await boot(dir, { open: false });

    expect(result.previewCount).toBe(0);
    expect(output).toContain("does not exist");
  });

  test("starts the app itself when nothing is listening and the config says how", async () => {
    const dir = projectWith("placeholder");
    writeFileSync(
      join(dir, "app.mjs"),
      `import http from "node:http";\n` +
        `http.createServer((q, s) => s.end("greenfield-app")).listen(Number(process.argv[2]), "127.0.0.1");\n`,
    );
    writeFileSync(
      join(dir, "leglas.config.ts"),
      `export default {\n` +
        `  devServer: "http://127.0.0.1:1",\n` +
        `  devCommand: "node app.mjs {port}",\n` +
        `  previews: [{ title: "App", url: "/" }],\n` +
        `};`,
    );

    const { result, output } = await boot(dir, { open: false });

    expect(output).toContain("started by Leglas");
    const base = result.url.replace(/\/leglas$/, "");
    const proxied = await fetch(`${base}/`);
    expect(await proxied.text()).toBe("greenfield-app");
  });

  // A real server, so a start that should not happen would visibly succeed.
  test("does not start the app behind an explicit --user-port", async () => {
    const dir = projectWith("placeholder");
    writeFileSync(
      join(dir, "app.mjs"),
      `import http from "node:http";\n` +
        `http.createServer((q, s) => s.end("greenfield-app")).listen(Number(process.argv[2]), "127.0.0.1");\n`,
    );
    writeFileSync(
      join(dir, "leglas.config.ts"),
      `export default {\n` +
        `  devCommand: "node app.mjs {port}",\n` +
        `  previews: [{ title: "App", url: "/" }],\n` +
        `};`,
    );

    const { output } = await boot(dir, { open: false, userPort: 1 });

    expect(output).not.toContain("started by Leglas");
    expect(output).toContain("not reachable");
  });
});
