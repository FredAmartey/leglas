import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";

import { openBrowser } from "./open-browser.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

it("keeps running when the system has no browser opener", async () => {
  vi.stubEnv("PATH", "");
  const crashes: Error[] = [];
  const record = (error: Error) => crashes.push(error);
  process.prependListener("uncaughtException", record);

  try {
    await openBrowser("http://localhost:4100");
    await delay(200);
  } finally {
    process.off("uncaughtException", record);
  }

  expect(crashes).toEqual([]);
});
