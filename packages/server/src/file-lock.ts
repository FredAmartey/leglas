import { mkdir, rmdir, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import lockfile from "proper-lockfile";

const SHORTEST_PAUSE_MS = 10;

const ABANDONED_AFTER_MS = 10_000;

type Line = { tail: Promise<void> | undefined; pausedMs: number; finished: number };

const lines = new Map<string, Line>();

async function waitInLine(line: Line, path: string, patienceMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const stuck = new Promise<never>((_, reject) => {
    const watch = (finished: number) => {
      timer = setTimeout(() => {
        if (line.finished !== finished) return watch(line.finished);

        const error = new Error("Lock file is already being held");
        reject(Object.assign(error, { code: "ELOCKED", file: path }));
      }, patienceMs * 2);
    };

    watch(line.finished);
  });

  try {
    await Promise.race([line.tail, stuck]);
  } finally {
    clearTimeout(timer);
  }
}

async function isAbandoned(lock: string): Promise<boolean> {
  const held = await stat(lock).catch(() => null);

  return held !== null && held.mtimeMs < Date.now() - ABANDONED_AFTER_MS;
}

async function clearAbandoned(path: string): Promise<boolean> {
  const lock = `${path}.lock`;

  if (!(await isAbandoned(lock))) return false;

  const release = await lockfile.lock(`${path}.takeover`, { realpath: false }).catch(() => null);

  if (release === null) return false;

  try {
    if (!(await isAbandoned(lock))) return false;
    await rmdir(lock);

    return true;
  } catch {
    return false;
  } finally {
    await release();
  }
}

async function acquire(line: Line, path: string, limitMs: number): Promise<() => Promise<void>> {
  for (;;) {
    try {
      return await lockfile.lock(path, {
        realpath: false,
        stale: Infinity,
        update: ABANDONED_AFTER_MS / 2,
      });
    } catch (error) {
      if (await clearAbandoned(path)) continue;

      if (line.pausedMs >= limitMs) throw error;
    }

    const pause = SHORTEST_PAUSE_MS * (1 + Math.random());
    await sleep(pause);
    line.pausedMs += pause;
  }
}

async function takeTurn<T>(
  line: Line,
  path: string,
  patienceMs: number,
  write: () => Promise<T>,
): Promise<T> {
  const limitMs = line.pausedMs + patienceMs;

  if (line.tail !== undefined) await waitInLine(line, path, patienceMs);

  try {
    await mkdir(dirname(path), { recursive: true });
    const release = await acquire(line, path, limitMs);

    try {
      return await write();
    } finally {
      await release();
    }
  } finally {
    line.finished += 1;
  }
}

/**
 * Runs one write at a time for a file. Writers in this process go in the order
 * they asked, and a lock file beside it keeps out the other Leglas processes.
 * Patience is how long the line may be held up by another process while a writer
 * waits. A line that keeps moving turns nobody away.
 * @public
 */
export function withFileLock<T>(
  file: string,
  patienceMs: number,
  write: () => Promise<T>,
): Promise<T> {
  const path = resolve(file);
  const line = lines.get(path) ?? { tail: undefined, pausedMs: 0, finished: 0 };
  const turn = takeTurn(line, path, patienceMs, write);

  const tail: Promise<void> = Promise.allSettled([line.tail, turn]).then(() => {
    if (line.tail === tail) lines.delete(path);
  });

  line.tail = tail;
  lines.set(path, line);

  return turn;
}
