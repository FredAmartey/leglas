import { lstat, mkdir, readlink, symlink, unlink } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { types } from "node:util";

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

async function inspect(path: string) {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (types.isNativeError(error) && "code" in error && error.code === "ENOENT") return null;

    throw error;
  }
}

export class LockPermissionError extends Error {
  readonly hint =
    "Use a writable local folder with permission to create file symlinks. On Windows, ask your administrator for symbolic link permission.";

  constructor(lock: string, cause: Error) {
    super(undefined, { cause });
    this.message = `Cannot create the lock at ${lock}. ${this.hint}`;
  }
}

async function claim(lock: string, retryMissing = true): Promise<boolean> {
  const missing = lock + ".leglas-writer";
  const target = basename(missing);

  if (await inspect(missing)) {
    throw new Error(`Unexpected file at ${missing}. Check the file before retrying.`);
  }

  try {
    await symlink(target, lock, "file");

    return true;
  } catch (error) {
    if (!types.isNativeError(error) || !("code" in error)) throw error;

    if (error.code === "EPERM" || error.code === "EACCES" || error.code === "ENOTSUP") {
      const occupied = await inspect(lock);

      if (occupied?.isDirectory()) return false;

      if (!occupied && retryMissing) return claim(lock, false);

      throw new LockPermissionError(lock, error);
    }

    if (error.code !== "EEXIST") throw error;
  }

  if (!(await inspect(lock))?.isSymbolicLink()) return false;

  return (await readlink(lock)) === target;
}

async function acquire(path: string, patienceMs: number) {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const lock = path + ".lock";
  const guard = path + ".guard";
  const existing = await inspect(guard);

  if (existing && (!existing.isFile() || existing.size !== 0n || existing.nlink !== 1n)) {
    throw new Error(`Unexpected writer guard at ${guard}. Check the file before retrying.`);
  }

  const db = new DatabaseSync(guard);

  try {
    for (let attempt = 0; attempt <= RETRIES; attempt += 1) {
      if (attempt) await sleep(patienceMs / RETRIES);

      try {
        db.exec("BEGIN IMMEDIATE");
      } catch (error) {
        if (types.isNativeError(error) && "errcode" in error && error.errcode === 5) continue;
        throw error;
      }

      if (await claim(lock)) {
        return async () => {
          try {
            await unlink(lock);
          } finally {
            db.close();
          }
        };
      }

      db.exec("ROLLBACK");
    }

    const error = new Error(
      `Could not lock ${path}. Stop all Leglas writers for this project and retry. If ${lock} is still an empty directory from an older version, remove it only after every writer has stopped.`,
    );

    throw Object.assign(error, { code: "ELOCKED", file: path });
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Runs local writers in arrival order under a process-owned file lock. @public */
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
    const release = await acquire(path, patienceMs);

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
