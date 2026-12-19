import { randomUUID } from "node:crypto";

import { DEFAULT_PORT, LEGLAS_PREFIX, readServerInfo } from "leglas";

import type { Project } from "./project.js";

const BEAT_MS = 2000;

const ENGAGEMENT_MS = 120_000;

const POST_TIMEOUT_MS = 1000;

type Serving = { port: number; cwd: string };

async function serving(project: Project): Promise<Serving | null> {
  const located = await project.locate();

  if (!located.ok) return null;
  const cwd = located.directory;
  const named = Number(process.env.LEGLAS_PORT ?? "");

  return { port: named || ((await readServerInfo(cwd))?.port ?? DEFAULT_PORT), cwd };
}

export type Engagement = {
  /**
   * Notes queue activity, starting or extending the beat. Settles once the
   * server has registered the engagement; await it before reading the queue,
   * since the runner backs off only after that. Watch does the same with its
   * first heartbeat.
   */
  touch(): Promise<void>;
  /** End the engagement and say so, as far as one best-effort post goes. */
  stop(): Promise<void>;
};

export function createEngagement(project: Project): Engagement {
  let timer: ReturnType<typeof setInterval> | null = null;
  let lastTouch = 0;
  const host = randomUUID();
  let found: Promise<Serving | null> | null = null;

  const post = async (watching: boolean): Promise<void> => {
    try {
      const known = await (found ??= serving(project));

      if (known === null) {
        found = null;

        return;
      }

      const response = await fetch(`http://localhost:${known.port}${LEGLAS_PREFIX}/api/watch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ watching, host, cwd: known.cwd }),
        signal: AbortSignal.timeout(POST_TIMEOUT_MS),
      });

      if (!response.ok) found = null;
    } catch {
      found = null;
    }
  };

  const quiet = () => {
    if (timer === null) return;
    clearInterval(timer);
    timer = null;
  };

  const beat = () => {
    if (Date.now() - lastTouch > ENGAGEMENT_MS) {
      quiet();
      void post(false);

      return;
    }

    void post(true);
  };

  return {
    touch() {
      lastTouch = Date.now();

      if (timer !== null) return Promise.resolve();
      timer = setInterval(beat, BEAT_MS);

      return post(true);
    },
    async stop() {
      const wasBeating = timer !== null;
      quiet();

      if (wasBeating) await post(false);
    },
  };
}
