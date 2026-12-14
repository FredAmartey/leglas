import { useEffect, useState } from "react";

import { FALLBACK_MS, liveConnection } from "../net/live.js";
import { startPoll } from "../net/poll.js";
import { readShare, type SharePayload } from "./share-api.js";

export const IDLE_SHARE_MS = 60_000;

const NOTHING: SharePayload = { share: null, tunnels: [] };

export function useShare(enabled: boolean): SharePayload {
  const [payload, setPayload] = useState<SharePayload>(NOTHING);
  const live = payload.share !== null;

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;

    const stop = startPoll(
      (signal) =>
        readShare(signal)
          .then((next) => {
            if (cancelled) return;
            setPayload((current) =>
              JSON.stringify(current) === JSON.stringify(next) ? current : next,
            );
          })
          .catch(() => {}),
      {
        everyMs: live ? FALLBACK_MS : IDLE_SHARE_MS,
        subscribe: (run) => liveConnection().on("share", run),
      },
    );

    return () => {
      cancelled = true;
      stop();
    };
  }, [enabled, live]);

  return payload;
}
