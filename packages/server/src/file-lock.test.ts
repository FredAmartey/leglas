import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  mkdtempSync,
  rmdirSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import lockfile from "proper-lockfile";
import { expect, test, vi } from "vitest";

import { withFileLock } from "./file-lock.js";

const scratchFile = () => join(mkdtempSync(join(tmpdir(), "leglas-file-lock-")), "state.json");

test("a writer behind a stuck one gives up and never writes late", async () => {
  const file = scratchFile();
  const wrote: string[] = [];
  let finish = () => {};

  const stuck = new Promise<void>((resolve) => {
    finish = resolve;
  });

  const first = withFileLock(file, 60_000, async () => {
    await stuck;
    wrote.push("first");
  });

  const impatient = withFileLock(file, 50, async () => {
    wrote.push("impatient");
  });

  const patient = withFileLock(file, 60_000, async () => {
    wrote.push("patient");
  });

  await expect(impatient).rejects.toMatchObject({ code: "ELOCKED" });
  expect(wrote).toEqual([]);

  finish();
  await Promise.all([first, patient]);
  expect(wrote).toEqual(["first", "patient"]);
});

test("a long line of slow writers turns nobody away while it keeps moving", async () => {
  const file = scratchFile();
  const wrote: number[] = [];
  const asked = Array.from({ length: 25 }, (_, index) => index);

  await Promise.all(
    asked.map((index) =>
      withFileLock(file, 400, async () => {
        await sleep(40);
        wrote.push(index);
      }),
    ),
  );

  expect(wrote).toEqual(asked);
});

test("a failed acquisition hands the next waiting writers their turns in order", async () => {
  const file = scratchFile();
  mkdirSync(`${file}.lock`);
  const wrote: string[] = [];

  const write = (name: string, patienceMs: number) =>
    withFileLock(file, patienceMs, async () => {
      wrote.push(name);
    });

  const first = write("first", 100);
  const second = write("second", 60_000);
  const third = write("third", 60_000);

  await expect(first).rejects.toMatchObject({ code: "ELOCKED" });
  expect(wrote).toEqual([]);

  rmdirSync(`${file}.lock`);
  await Promise.all([second, third]);
  expect(wrote).toEqual(["second", "third"]);
});

test("an older writer can resume after its heartbeat stops", async () => {
  const file = scratchFile();
  const lock = file + ".lock";
  const longAgo = new Date(Date.now() - 60_000);
  mkdirSync(lock);
  utimesSync(lock, longAgo, longAgo);
  const save = () => withFileLock(file, 100, async () => writeFileSync(file, "second"));

  await expect(save()).rejects.toMatchObject({ code: "ELOCKED", file });
  expect(existsSync(file)).toBe(false);
  writeFileSync(file, "first");
  rmdirSync(lock);
  await save();
  expect(readFileSync(file, "utf8")).toBe("second");
});

test("the next process can write immediately after a writer dies", async () => {
  const file = scratchFile();

  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--experimental-strip-types",
      "-e",
      `import { withFileLock } from ${JSON.stringify(new URL("./file-lock.ts", import.meta.url).href)};
     await withFileLock(process.argv[1], 500, async () => {
       process.kill(process.pid, "SIGKILL");
     });`,
      file,
    ],
    { timeout: 8000 },
  );

  expect(child.error).toBeUndefined();

  if (process.platform !== "win32") expect(child.signal).toBe("SIGKILL");
  else expect(child.status).not.toBe(0);
  expect(lstatSync(file + ".lock").isSymbolicLink()).toBe(true);

  await withFileLock(file, 100, async () => writeFileSync(file, "saved"));
  expect(readFileSync(file, "utf8")).toBe("saved");
  expect(lstatSync(file + ".lock", { throwIfNoEntry: false })).toBeUndefined();
});

test("a delayed older client still treats the updated lock as busy", async () => {
  const file = scratchFile();

  await withFileLock(file, 500, async () => {
    expect(() => rmdirSync(file + ".lock")).toThrow();
    const now = new Date();

    try {
      utimesSync(file + ".lock", now, now);
    } catch (error) {
      expect(error).toMatchObject({ code: "ENOENT" });
    }

    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);

    try {
      await expect(lockfile.lock(file, { realpath: false })).rejects.toMatchObject({
        code: "ELOCKED",
      });
    } finally {
      clock.mockRestore();
    }
  });
});
