import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { rm } from "node:fs/promises";
import net from "node:net";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";

import { ownGroup, signalTree } from "../agents/process-tree.js";
import { isString } from "../json.js";

import { startWindowsPreview } from "./windows-preview.js";

const run = promisify(execFile);

export const WORKTREES_DIR = ".leglas/worktrees";

/** How long a checkout gets to install before that is treated as the failure. */
const INSTALL_TIMEOUT_MS = 300_000;

const APP_STOP_GRACE_MS = 1500;

const APP_STOP_CHECK_MS = 25;

export type RunningWorktree = {
  branch: string;
  path: string;
  port: number;
  url: string;
  stop(): Promise<void>;
};

export type RunningApp = {
  port: number;
  url: string;
  stop(): Promise<void>;
};

/** A branch name flattened into one directory name. */
export function worktreeSlug(branch: string): string {
  return branch
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

export function substitutePort(command: string, port: number): string {
  return command.split("{port}").join(String(port));
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = address !== null && !isString(address) ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

/** Loopback, both ways round, because a dev server picks one of them. */
const LOOPBACK = ["127.0.0.1", "::1"] as const;

/** An address for a URL: IPv6 needs the brackets, IPv4 must not have them. */
function forUrl(host: string): string {
  return host.includes(":") ? `[${host}]` : host;
}

/**
 * The loopback address answering on this port, or null. Can't be assumed:
 * `localhost` is `::1` first on current macOS and Node, and Vite listens on
 * IPv6 alone, so probing only `127.0.0.1` would wait out the deadline and blame
 * the dev command. The URL is built from the answer too, or the interface gets
 * an address nothing listens on.
 */
async function answeringHost(port: number): Promise<string | null> {
  const reached = await Promise.all(
    LOOPBACK.map(
      (host) =>
        new Promise<string | null>((resolve) => {
          const socket = net.connect({ port, host });

          const settle = (value: string | null) => {
            socket.destroy();
            resolve(value);
          };

          socket.setTimeout(400);
          socket.once("connect", () => settle(host));
          socket.once("timeout", () => settle(null));
          socket.once("error", () => settle(null));
        }),
    ),
  );

  return reached.find((host) => host !== null) ?? null;
}

/**
 * Brings up a preview of another branch. Isolation is the exception: a
 * direction that fits the running app should stay there. Comparing branches is
 * the clear case that can't. The checkout is detached, so it never collides
 * with the same branch checked out in the user's tree.
 */
export async function startWorktree(options: {
  cwd: string;
  branch: string;
  installCommand: string;
  devCommand: string;
  readyTimeoutMs?: number;
  onLog?: (line: string) => void;
}): Promise<RunningWorktree> {
  const readyTimeoutMs = options.readyTimeoutMs ?? 90_000;
  const path = join(options.cwd, WORKTREES_DIR, worktreeSlug(options.branch));
  const log = options.onLog ?? (() => {});

  await rm(path, { recursive: true, force: true });
  // Prune first: a run killed mid-flight leaves a stale registration that would
  // fail this add.
  await run("git", ["worktree", "prune"], { cwd: options.cwd }).catch(() => {});

  try {
    await run("git", ["worktree", "add", "--detach", path, options.branch], { cwd: options.cwd });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Could not check out ${options.branch}: ${detail.split("\n").slice(-2).join(" ").trim()}`,
    );
  }

  const cleanup = async () => {
    await run("git", ["worktree", "remove", "--force", path], { cwd: options.cwd }).catch(() => {});
    await rm(path, { recursive: true, force: true }).catch(() => {});
  };

  try {
    log(`installing ${options.branch}`);
    await run(options.installCommand, {
      cwd: path,
      shell: true,
      timeout: INSTALL_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (error) {
    await cleanup();
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Install failed in ${options.branch}: ${detail.split("\n")[0]}`);
  }

  try {
    const app = await startAppProcess({
      cwd: path,
      devCommand: options.devCommand,
      label: options.branch,
      readyTimeoutMs,
      onLog: log,
    });

    return {
      branch: options.branch,
      path,
      port: app.port,
      url: app.url,
      stop: async () => {
        await app.stop();
        await cleanup();
      },
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/**
 * Starts a dev server and waits until it answers. Used for worktree checkouts
 * and for the project's own app when nothing is listening and the config says
 * how to start it.
 */
export async function startAppProcess(options: {
  cwd: string;
  devCommand: string;
  /** How the process is named in errors: a branch, or "your app". */
  label: string;
  readyTimeoutMs?: number;
  onLog?: (line: string) => void;
  signal?: AbortSignal | undefined;
}): Promise<RunningApp> {
  const readyTimeoutMs = options.readyTimeoutMs ?? 90_000;
  const log = options.onLog ?? (() => {});

  const port = await freePort();
  options.signal?.throwIfAborted();
  const deadline = Date.now() + readyTimeoutMs;
  const command = substitutePort(options.devCommand, port);

  const job =
    process.platform === "win32"
      ? await startWindowsPreview(
          command,
          options.cwd,
          AbortSignal.any([
            AbortSignal.timeout(readyTimeoutMs),
            ...(options.signal ? [options.signal] : []),
          ]),
        )
      : null;

  let child: ChildProcess;

  try {
    if (job) {
      child = job;
    } else {
      if (process.platform === "win32")
        log("Windows jobs unavailable. Detached previews may outlive this session.");

      options.signal?.throwIfAborted();
      child = spawn(command, {
        cwd: options.cwd,
        shell: true,
        ...ownGroup(),
        stdio: ["ignore", "pipe", "pipe"],
      });
      await once(child, "spawn");
    }
  } catch (error) {
    options.signal?.throwIfAborted();
    throw new Error(
      `Could not start ${options.label}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let exited = child.exitCode;
  child.once("exit", (code) => {
    exited = code ?? 0;
  });
  child.stdout?.on("data", (chunk: Buffer) => log(chunk.toString().trimEnd()));
  child.stderr?.on("data", (chunk: Buffer) => log(chunk.toString().trimEnd()));

  const groupExited = (): boolean => {
    if (process.platform === "win32" || child.pid === undefined) return exited !== null;

    try {
      process.kill(-child.pid, 0);

      return false;
    } catch (error) {
      return error instanceof Error && "code" in error && error.code === "ESRCH";
    }
  };

  const waitForGroup = async (): Promise<boolean> => {
    const deadline = Date.now() + APP_STOP_GRACE_MS;

    while (!groupExited()) {
      if (Date.now() >= deadline) return false;
      await wait(APP_STOP_CHECK_MS);
    }

    return true;
  };

  let stopping: Promise<void> | null = null;

  const stop = (): Promise<void> =>
    (stopping ??= (async () => {
      if (groupExited()) return;

      if (job) {
        // Terminating the helper closes the job, even if cmd is long gone.
        child.kill();
        await waitForGroup();

        return;
      }

      signalTree(child, "SIGTERM");

      if (await waitForGroup()) return;
      signalTree(child, "SIGKILL");
      await waitForGroup();
    })());

  try {
    while (Date.now() < deadline) {
      if (exited !== null && (exited !== 0 || groupExited())) {
        throw new Error(
          `${options.label} did not start: its dev command exited with code ${exited}.`,
        );
      }

      const host = await answeringHost(port);
      options.signal?.throwIfAborted();

      if (host !== null) {
        return { port, url: `http://${forUrl(host)}:${port}`, stop };
      }

      await wait(250, undefined, { signal: options.signal });
    }

    throw new Error(
      `${options.label} did not start within ${Math.round(readyTimeoutMs / 1000)}s. ` +
        `Check that its dev command serves the port it is given.`,
    );
  } catch (error) {
    await stop();
    options.signal?.throwIfAborted();
    throw error;
  }
}
