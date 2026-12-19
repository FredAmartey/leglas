import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { SERVER_INFO_PATH } from "leglas";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createEngagement as createEngagementIn } from "./engagement.js";
import { fixedProject } from "./project.js";

let directory = "";

const createEngagement = () => createEngagementIn(fixedProject(directory));

function recordServer(port: number): void {
  const path = join(directory, SERVER_INFO_PATH);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ port, url: `http://localhost:${port}`, pid: 1 }));
}

let posts: boolean[] = [];

let answer: () => Promise<Response> = async () => new Response(null, { status: 204 });

const watch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
  posts.push(JSON.parse(String(init?.body)).watching);

  return answer();
});

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "leglas-engagement-"));
  recordServer(4100);
  vi.useFakeTimers();
  vi.stubEnv("LEGLAS_PORT", "");
  vi.stubGlobal("fetch", watch);
  posts = [];
  answer = async () => new Response(null, { status: 204 });
  watch.mockClear();
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const beating = () => vi.getTimerCount() > 0;

describe("createEngagement", () => {
  test("tells the Leglas that serves this project, whichever port it took", async () => {
    recordServer(4101);
    await createEngagement().touch();
    expect(String(watch.mock.calls[0]?.[0])).toBe("http://localhost:4101/leglas/api/watch");
  });

  test("tries the usual port when the server's record is missing", async () => {
    rmSync(join(directory, SERVER_INFO_PATH));
    await createEngagement().touch();
    expect(String(watch.mock.calls[0]?.[0])).toBe("http://localhost:4100/leglas/api/watch");
  });

  test("names its project, and looks again when that Leglas serves another one", async () => {
    const engagement = createEngagement();
    answer = async () => new Response(null, { status: 409 });
    await engagement.touch();
    expect(JSON.parse(String(watch.mock.calls[0]?.[1]?.body)).cwd).toBe(directory);

    answer = async () => new Response(null, { status: 204 });
    recordServer(4102);
    await engagement.stop();
    expect(String(watch.mock.calls.at(-1)?.[0])).toBe("http://localhost:4102/leglas/api/watch");
  });

  test("keeps its own name apart from another host in the same project", async () => {
    const engagement = createEngagement();
    await engagement.touch();
    await engagement.stop();
    await createEngagement().touch();
    const hosts = watch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).host);
    expect(hosts).toEqual([expect.any(String), hosts[0], expect.any(String)]);
    expect(hosts[2]).not.toBe(hosts[0]);
  });

  test("LEGLAS_PORT names the Leglas outright", async () => {
    vi.stubEnv("LEGLAS_PORT", "4300");
    await createEngagement().touch();
    expect(String(watch.mock.calls[0]?.[0])).toBe("http://localhost:4300/leglas/api/watch");
  });

  test("finds Leglas again after it restarts on another port", async () => {
    const engagement = createEngagement();
    await engagement.touch();
    answer = () => Promise.reject(new Error("server gone"));
    await vi.advanceTimersByTimeAsync(2000);
    answer = async () => new Response(null, { status: 204 });
    recordServer(4102);
    await engagement.stop();
    expect(String(watch.mock.calls.at(-1)?.[0])).toBe("http://localhost:4102/leglas/api/watch");
  });

  test("touch starts the beat and says watching at once", async () => {
    const engagement = createEngagement();

    await engagement.touch();

    expect(posts).toEqual([true]);
    expect(String(watch.mock.calls[0]?.[0])).toBe("http://localhost:4100/leglas/api/watch");
    expect(watch.mock.calls[0]?.[1]?.method).toBe("POST");
    expect(beating()).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(posts).toEqual([true, true]);
  });

  test("the first touch of a cycle settles only after the server heard it", async () => {
    let release!: () => void;

    answer = () =>
      new Promise<Response>((resolve) => {
        release = () => resolve(new Response(null, { status: 204 }));
      });

    const engagement = createEngagement();

    let settled = false;

    const first = engagement.touch().then(() => {
      settled = true;
    });

    await vi.waitFor(() => expect(posts).toEqual([true]));
    expect(settled).toBe(false);
    release();
    await first;
    expect(settled).toBe(true);

    let second = false;
    void engagement.touch().then(() => {
      second = true;
    });
    await Promise.resolve();
    expect(second).toBe(true);
    expect(posts).toEqual([true]);
  });

  test("a rejecting post never fails the touch that carried it", async () => {
    answer = () => Promise.reject(new Error("server gone"));

    await expect(createEngagement().touch()).resolves.toBeUndefined();
  });

  test("a second touch extends the engagement instead of stacking timers", async () => {
    const engagement = createEngagement();
    void engagement.touch();
    await vi.advanceTimersByTimeAsync(100_000);
    void engagement.touch();

    await vi.advanceTimersByTimeAsync(100_000);

    expect(posts).not.toContain(false);
    expect(vi.getTimerCount()).toBe(1);
  });

  test("a quiet spell lets the engagement lapse, and says so", async () => {
    void createEngagement().touch();

    await vi.advanceTimersByTimeAsync(122_000);

    expect(posts.filter((watching) => !watching)).toHaveLength(1);
    expect(posts.at(-1)).toBe(false);
    expect(beating()).toBe(false);
  });

  test("stop ends an active beat and reports detachment once", async () => {
    const engagement = createEngagement();
    void engagement.touch();

    await engagement.stop();
    await engagement.stop();

    expect(posts).toEqual([true, false]);
    expect(beating()).toBe(false);
  });

  test("stop before any touch stays silent", async () => {
    await createEngagement().stop();

    expect(posts).toEqual([]);
  });
});
