import { useEffect, useRef, useState } from "react";

import { postJson, readJson, refusal } from "../net/api.js";

const SESSION_PATH = "/leglas/api/session";

type SessionStatus = { app: "managed" | "external" | "none"; building: boolean; sharing: boolean };

export function EndSessionDialog({
  onCancel,
  onEnded,
  returnFocusRef,
}: {
  onCancel: () => void;
  onEnded: () => void;
  returnFocusRef: React.RefObject<HTMLElement | null>;
}) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const [status, setStatus] = useState<SessionStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ending, setEnding] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;

    if (dialog === null) return;
    const returnTo = returnFocusRef.current;

    dialog.showModal();
    cancelRef.current?.focus();

    return () => {
      dialog.close();
      returnTo?.focus();
    };
  }, [returnFocusRef]);

  useEffect(() => {
    const controller = new AbortController();

    void fetch(SESSION_PATH, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw await refusal(response, "Leglas could not read the session.");
        const session = await readJson<SessionStatus>(response);

        if (!controller.signal.aborted) setStatus(session);
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) {
          setError(cause instanceof Error ? cause.message : "Leglas could not read the session.");
        }
      });

    return () => controller.abort();
  }, []);

  async function endSession(): Promise<void> {
    setEnding(true);
    setError(null);

    try {
      await postJson(SESSION_PATH, {}, "Leglas could not end the session.");
      onEnded();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Leglas could not end the session.");
      setEnding(false);
    }
  }

  return (
    <dialog
      aria-describedby="end-session-description"
      aria-labelledby="end-session-title"
      className="m-auto max-w-none border-0 bg-transparent p-0 text-left text-inherit backdrop:bg-black/50 backdrop:backdrop-blur-sm"
      onCancel={(event) => {
        event.preventDefault();

        if (!ending) onCancel();
      }}
      ref={dialogRef}
      role="alertdialog"
    >
      <div className="max-h-[calc(100dvh-3rem)] w-[calc(100vw-3rem)] max-w-sm overflow-y-auto overscroll-contain rounded-lg border border-[#232328] bg-[#1E1E22] p-4 shadow-2xl">
        <h2 className="text-sm font-medium text-white" id="end-session-title">
          End this Leglas session?
        </h2>
        <div
          className="mt-2 space-y-1 text-xs leading-relaxed text-[#9CA3AF]"
          id="end-session-description"
        >
          <p>Leglas will stop the processes it started.</p>
          {status === null && error === null && <p role="status">Checking what’s running…</p>}
          {status?.building === true && <p>Work in progress will stop.</p>}
          {status?.sharing === true && <p>Active share links will close.</p>}
          {status?.app === "managed" && <p>The preview server will stop.</p>}
          {status?.app === "external" && (
            <p>The preview server you started separately will keep running.</p>
          )}
        </div>
        {error !== null && (
          <p className="mt-3 text-xs leading-relaxed text-red-300" role="alert">
            {error}
          </p>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <button
            className="rounded-md px-3 py-1.5 text-xs text-[#D1D5DB] transition-colors hover:bg-white/[0.06] hover:text-white disabled:opacity-50"
            disabled={ending}
            onClick={onCancel}
            ref={cancelRef}
            type="button"
          >
            Cancel
          </button>
          <button
            className="rounded-md bg-red-500/90 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-red-500 disabled:opacity-60"
            disabled={status === null || ending}
            onClick={() => void endSession()}
            type="button"
          >
            {ending ? "Ending session…" : "End session"}
          </button>
        </div>
      </div>
    </dialog>
  );
}
