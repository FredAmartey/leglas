import { DEFAULT_PORT, LEGLAS_PREFIX } from "leglas";

const BEAT_MS = 2000;

const ENGAGEMENT_MS = 120_000;

const POST_TIMEOUT_MS = 1000;

function post(watching: boolean): Promise<void> {
  const port = Number(process.env.LEGLAS_PORT ?? "") || DEFAULT_PORT;

  return fetch(`http://localhost:${port}${LEGLAS_PREFIX}/api/watch`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ watching }),
    signal: AbortSignal.timeout(POST_TIMEOUT_MS),
  }).then(
    () => {},
    () => {},
  );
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

export function createEngagement(): Engagement {
  let timer: ReturnType<typeof setInterval> | null = null;
  let lastTouch = 0;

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
