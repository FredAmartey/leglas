import { existsSync, mkdirSync, mkdtempSync, rmdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "vitest";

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

test("writers give up while another process holds the file and work once it is free", async () => {
  const file = scratchFile();
  mkdirSync(`${file}.lock`);
  const wrote: string[] = [];

  const write = (name: string) =>
    withFileLock(file, 100, async () => {
      wrote.push(name);
    });

  const refused = await Promise.allSettled([write("first"), write("second")]);

  expect(refused).toMatchObject([
    { status: "rejected", reason: { code: "ELOCKED" } },
    { status: "rejected", reason: { code: "ELOCKED" } },
  ]);

  rmdirSync(`${file}.lock`);
  await write("third");
  expect(wrote).toEqual(["third"]);
});

test("a dead process's lock is cleared by one waiting process at a time", async () => {
  const file = scratchFile();
  const lock = `${file}.lock`;
  const takeover = `${file}.takeover.lock`;
  const longAgo = new Date(Date.now() - 60_000);
  mkdirSync(lock);
  utimesSync(lock, longAgo, longAgo);
  mkdirSync(takeover);

  await expect(withFileLock(file, 100, async () => "wrote")).rejects.toMatchObject({
    code: "ELOCKED",
  });
  expect(existsSync(lock)).toBe(true);

  rmdirSync(takeover);
  expect(await withFileLock(file, 100, async () => "wrote")).toBe("wrote");
  expect(existsSync(lock)).toBe(false);
  expect(existsSync(takeover)).toBe(false);
});
