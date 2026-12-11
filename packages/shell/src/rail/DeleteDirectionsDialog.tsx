import { useEffect, useRef } from "react";

/** Asks before directions are cleared from the rail. */
export function DeleteDirectionsDialog({
  busy,
  count,
  error,
  fallbackFocusRef,
  name,
  onCancel,
  onConfirm,
  scope,
}: {
  busy: boolean;
  count: number;
  error: string | null;
  fallbackFocusRef: React.RefObject<HTMLElement | null>;
  name: string | null;
  onCancel: () => void;
  onConfirm: () => void;
  scope: "removed" | "local";
}) {
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;

    if (dialog === null) return;
    const returnTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const fallback = fallbackFocusRef.current;

    const onDialogKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;

      const controls = Array.from(
        dialog.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
      );

      const first = controls[0];
      const last = controls.at(-1);

      if (first === undefined || last === undefined) {
        event.preventDefault();
        dialog.focus();
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    dialog.addEventListener("keydown", onDialogKeyDown);

    if (!dialog.open) dialog.showModal();
    cancelRef.current?.focus();

    return () => {
      dialog.removeEventListener("keydown", onDialogKeyDown);

      if (dialog.open) dialog.close();
      (scope === "local" || !returnTo?.isConnected ? fallback : returnTo)?.focus();
    };
  }, [fallbackFocusRef, scope]);

  const single = count === 1;

  const title =
    scope === "local"
      ? "Clear local directions?"
      : single
        ? "Delete removed direction?"
        : "Clear removed directions?";

  const description =
    scope === "local"
      ? `This removes ${count} local ${single ? "direction" : "directions"} from Leglas.`
      : single
        ? `This permanently removes “${name ?? "this direction"}” from Leglas.`
        : `This permanently removes all ${count} directions from Leglas.`;

  const confirmLabel = scope === "local" ? "Clear directions" : single ? "Delete" : "Delete all";

  return (
    <dialog
      aria-describedby="delete-removed-description"
      aria-labelledby="delete-removed-title"
      aria-modal="true"
      className="m-auto max-h-[calc(100dvh-3rem)] max-w-none overflow-visible border-0 bg-transparent p-0 text-left text-inherit backdrop:bg-black/50 backdrop:backdrop-blur-sm"
      onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget && !busy) onCancel();
      }}
      ref={dialogRef}
      role="alertdialog"
      tabIndex={-1}
    >
      <div className="w-[calc(100vw-3rem)] max-w-sm overscroll-contain rounded-lg border border-[#232328] bg-[#1E1E22] p-4 shadow-2xl">
        <h2 className="text-sm font-medium text-white" id="delete-removed-title">
          {title}
        </h2>
        <div
          className="mt-2 space-y-1 text-xs leading-relaxed text-[#9CA3AF]"
          id="delete-removed-description"
        >
          <p>{description}</p>
          <p>Source files and shared project config stay untouched.</p>
        </div>
        {error !== null ? (
          <p className="mt-3 text-xs leading-relaxed text-red-300" role="alert">
            {error}
          </p>
        ) : null}
        <div className="mt-4 flex justify-end gap-2">
          <button
            className="rounded-md px-3 py-1.5 text-xs text-[#D1D5DB] transition-[background-color,color,scale] hover:bg-white/[0.06] hover:text-white active:scale-[0.96] disabled:opacity-50"
            disabled={busy}
            onClick={onCancel}
            ref={cancelRef}
            type="button"
          >
            Cancel
          </button>
          <button
            className="rounded-md bg-red-500/90 px-3 py-1.5 text-xs font-medium text-white transition-[background-color,scale] hover:bg-red-500 active:scale-[0.96] disabled:opacity-60"
            disabled={busy}
            onClick={onConfirm}
            type="button"
          >
            {busy ? "Deleting…" : confirmLabel}
          </button>
        </div>
      </div>
    </dialog>
  );
}
