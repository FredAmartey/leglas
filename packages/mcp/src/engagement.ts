import { LEGLAS_PREFIX, readServerInfo } from "leglas";

import type { Project } from "./project.js";

const BEAT_MS = 2000;

const ENGAGEMENT_MS = 120_000;

const POST_TIMEOUT_MS = 1000;

async function portServing(project: Project): Promise<number | null> {
  const named = Number(process.env.LEGLAS_PORT ?? "");

  if (named) return named;
  const located = await project.locate();

  if (!located.ok) return null;

  return (await readServerInfo(located.directory))?.port ?? null;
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
  let port: Promise<number | null> | null = null;

  const post = async (watching: boolean): Promise<void> => {
    try {
      const known = await (port ??= portServing(project));

      if (known === null) {
        port = null;

        return;
      }

      await fetch(`http://localhost:${known}${LEGLAS_PREFIX}/api/watch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ watching }),
        signal: AbortSignal.timeout(POST_TIMEOUT_MS),
      });
    } catch {
      port = null;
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
