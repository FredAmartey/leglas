import { useEffect, useRef, useState } from "react";

import { liveConnection } from "../net/live.js";
import { startPoll } from "../net/poll.js";
import { TOAST_TTL, type Toast } from "../ui/toasts.js";
import type { UpdateStatus } from "../types.js";
import { checkForUpdate, installUpdate, readUpdate, skipUpdate } from "./update-api.js";
import { INSTALL_WAIT_MS, RESTART_WAIT_MS, UPDATED_KEY, type Wait } from "./update.js";

export const IDLE_UPDATE_MS = 15 * 60_000;

export const OPEN_UPDATE_MS = 15_000;

export const WAITING_UPDATE_MS = 1000;

export type UpdateHandle = {
  status: UpdateStatus | null;
  wait: Wait;
  checking: boolean;
  check(): void;
  skip(): void;
  install(): void;
};

function leaving(status: UpdateStatus | null): { version: string; allowance: number } | null {
  if (status === null) return null;
  const { phase } = status;

  if (phase.status === "installing" || phase.status === "waiting") {
    return { version: phase.version, allowance: INSTALL_WAIT_MS };
  }

  if (phase.status === "restarting") return { version: phase.version, allowance: RESTART_WAIT_MS };

  return null;
}

function arrive(version: string): void {
  try {
    window.sessionStorage.setItem(UPDATED_KEY, version);
  } catch {}

  window.location.reload();
}

export function useUpdate(
  enabled: boolean,
  open: boolean,
  notify: (toast: Omit<Toast, "id">) => void,
): UpdateHandle {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [wait, setWait] = useState<Wait>({ status: "none" });
  const [checking, setChecking] = useState(false);
  const latest = useRef({ status, wait, notify });
  useEffect(() => {
    latest.current = { status, wait, notify };
  });

  const waiting = wait.status === "waiting";

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;

    const stop = startPoll(
      (signal) =>
        readUpdate(signal)
          .then((next) => {
            if (cancelled) return;
            const seen = latest.current;

            if (seen.status !== null && next.version !== seen.status.version) {
              const expected =
                seen.wait.status !== "none"
                  ? seen.wait.version
                  : (leaving(seen.status)?.version ?? null);

              if (expected === null || next.version === expected) {
                arrive(next.version);

                return;
              }

              if (seen.wait.status !== "wrong" || seen.wait.got !== next.version) {
                setWait({ status: "wrong", version: expected, got: next.version });
              }
            } else if (seen.wait.status !== "none") {
              setWait({ status: "none" });
            }

            setStatus((current) =>
              JSON.stringify(current) === JSON.stringify(next) ? current : next,
            );
          })
          .catch((cause: unknown) => {
            const going = leaving(latest.current.status);

            if (!cancelled && latest.current.wait.status === "none" && going !== null) {
              const now = Date.now();
              setWait({
                status: "waiting",
                version: going.version,
                since: now,
                until: now + going.allowance,
              });
            }

            throw cause;
          }),
      {
        everyMs: waiting ? WAITING_UPDATE_MS : open ? OPEN_UPDATE_MS : IDLE_UPDATE_MS,
        subscribe: (run) => liveConnection().on("update", run),
      },
    );

    return () => {
      cancelled = true;
      stop();
    };
  }, [enabled, open, waiting]);

  useEffect(() => {
    if (wait.status !== "waiting") return;
    const { version, until } = wait;

    const timer = window.setTimeout(
      () =>
        setWait((current) =>
          current.status === "waiting" ? { status: "lost", version } : current,
        ),
      Math.max(0, until - Date.now()),
    );

    return () => window.clearTimeout(timer);
  }, [wait]);

  const ready = status !== null;
  useEffect(() => {
    if (!ready) return;
    let updated: string | null = null;

    try {
      updated = window.sessionStorage.getItem(UPDATED_KEY);

      if (updated !== null) window.sessionStorage.removeItem(UPDATED_KEY);
    } catch {
      return;
    }

    if (updated === null) return;
    latest.current.notify({
      kind: "update",
      message: `Leglas is now ${latest.current.status?.version ?? updated}`,
      tone: "success",
      ttl: TOAST_TTL.action,
    });
  }, [ready]);

  const fail = (fallback: string) => (cause: unknown) =>
    latest.current.notify({
      kind: "update",
      message: cause instanceof Error ? cause.message : fallback,
      tone: "danger",
      ttl: TOAST_TTL.action,
    });

  const check = () => {
    if (checking) return;
    setChecking(true);
    void checkForUpdate()
      .then((next) => setStatus(next))
      .catch(fail("Leglas could not check for updates."))
      .finally(() => setChecking(false));
  };

  const skip = () => {
    const version = latest.current.status?.latest?.version;

    if (version === undefined) return;
    void skipUpdate(version)
      .then((next) => {
        setStatus(next);
        latest.current.notify({
          kind: "update",
          message: `${version} skipped`,
          note: "Nothing will nag until the next release.",
          tone: "info",
          ttl: TOAST_TTL.plain,
        });
      })
      .catch(fail("Leglas could not skip that version."));
  };

  const install = () => {
    void installUpdate()
      .then((next) => setStatus(next))
      .catch(fail("Leglas could not start the update."));
  };

  return { status, wait, checking, check, skip, install };
}
