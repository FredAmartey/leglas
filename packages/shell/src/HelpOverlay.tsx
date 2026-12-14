import { useEffect, useRef } from "react";

import { shortcutList } from "./keymap.js";

/**
 * The keymap, on ? and from the tools popover. Reads SHORTCUTS, so it can't
 * list a key that no longer works.
 */
export function HelpOverlay({
  continuity,
  mac,
  onClose,
  viewer,
}: {
  continuity: boolean;
  mac: boolean;
  onClose: () => void;
  viewer: boolean;
}) {
  const panelRef = useRef<HTMLDialogElement | null>(null);
  const shortcuts = shortcutList(mac, viewer, continuity);

  useEffect(() => {
    const returnTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const panel = panelRef.current;
    panel?.showModal();
    const close = panel?.querySelector("button");
    close?.focus();

    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Tab") {
        event.preventDefault();
        close?.focus();
      }

      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };

    window.addEventListener("keydown", onKey);

    return () => {
      window.removeEventListener("keydown", onKey);
      panel?.close();
      returnTo?.focus?.();
    };
  }, [onClose]);

  return (
    <dialog
      aria-label="Keyboard shortcuts"
      ref={panelRef}
      className="m-auto max-h-[90dvh] w-full max-w-sm rounded-lg bg-transparent backdrop:bg-black/50 backdrop:backdrop-blur-sm"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-sm rounded-lg border border-[#232328] bg-[#1E1E22] p-4 shadow-2xl focus:outline-none">
        <div className="mb-3 flex items-center justify-between text-sm text-white">
          Keyboard shortcuts
          <button
            type="button"
            onClick={onClose}
            className="rounded px-2 py-1 text-xs text-neutral-300 hover:bg-white/10"
          >
            Close
          </button>
        </div>
        <dl className="flex flex-col gap-2.5">
          {shortcuts.map((shortcut) => (
            <div className="flex items-baseline justify-between gap-4" key={shortcut.label}>
              <dt className="flex shrink-0 items-baseline gap-1">
                {shortcut.keys.map((cap, index) => (
                  <span className="flex items-baseline gap-1" key={cap}>
                    {index > 0 && shortcut.join ? (
                      <span className="text-[10px] text-[#84848C]">{shortcut.join}</span>
                    ) : null}
                    <kbd className="rounded border border-[#232328] bg-[#2E2E2E]/60 px-1.5 py-0.5 font-sans text-[11px] text-[#E8E8EA]">
                      {cap}
                    </kbd>
                  </span>
                ))}
              </dt>
              <dd className="text-right text-xs leading-snug text-[#9CA3AF]">{shortcut.label}</dd>
            </div>
          ))}
          {continuity && (
            <div className="flex items-baseline justify-between gap-4">
              <dt>
                <kbd className="rounded border border-[#232328] bg-[#2E2E2E]/60 px-1.5 py-0.5 font-sans text-[11px] text-[#E8E8EA]">
                  Shift+Enter
                </kbd>
              </dt>
              <dd className="text-right text-xs text-[#9CA3AF]">
                Compare the selected search result
              </dd>
            </div>
          )}
        </dl>
      </div>
    </dialog>
  );
}
