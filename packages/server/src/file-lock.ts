import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import lockfile from "proper-lockfile";

const RETRIES = 60;

type Line = { waiting: Set<() => void>; acquired: number };

const lines = new Map<string, Line>();

function waitInLine(line: Line, path: string, patienceMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let acquired = line.acquired;

    const start = () => {
      clearInterval(timer);
      line.waiting.delete(start);
      resolve();
    };

    const timer = setInterval(() => {
      if (line.acquired !== acquired) {
        acquired = line.acquired;

        return;
      }

      line.waiting.delete(start);
      clearInterval(timer);
      const error = new Error("Lock file is already being held");
      reject(Object.assign(error, { code: "ELOCKED", file: path }));
    }, patienceMs * 2);

    line.waiting.add(start);
  });
}

/** Runs local writers in arrival order while each takes the usual file lock. @public */
export async function withFileLock<T>(
  file: string,
  patienceMs: number,
  write: () => Promise<T>,
): Promise<T> {
  const path = resolve(file);
  const line = lines.get(path) ?? { waiting: new Set<() => void>(), acquired: 0 };

  if (lines.has(path)) await waitInLine(line, path, patienceMs);
  else lines.set(path, line);

  try {
    await mkdir(dirname(path), { recursive: true });
    const pause = patienceMs / RETRIES;

    const release = await lockfile.lock(path, {
      realpath: false,
      retries: { retries: RETRIES, factor: 1, minTimeout: pause, maxTimeout: pause },
    });

    line.acquired += 1;

    try {
      return await write();
    } finally {
      await release();
    }
  } finally {
    const next = line.waiting.values().next();

    if (next.done) lines.delete(path);
    else next.value();
  }
}
