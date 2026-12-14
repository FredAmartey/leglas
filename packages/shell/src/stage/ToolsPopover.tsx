import type { Command } from "./Commands.js";
import type { Prefs, VIEWPORTS } from "../prefs.js";
import { FONTS } from "../ui/fonts.js";
import { P, PIcon, ROW_BUTTON, Switch, Tip } from "../ui/kit.js";
import { TOAST_TTL, type Toast } from "../ui/toasts.js";

/**
 * The floating widget holds preview preferences, shortcuts and session controls.
 */
export function ToolsPopover({
  applyOverlayPref,
  canClearLocal,
  copied,
  fontKey,
  href,
  notify,
  onClearLocal,
  onCopyReference,
  onEndSession,
  onCommands,
  onShortcuts,
  open,
  pairActions,
  parked,
  popoverRef,
  prefs,
  setPrefs,
  splitting,
  viewing,
  viewports,
}: {
  /** Hide or show a framework's dev overlay inside one open preview. */
  applyOverlayPref: (frame: HTMLIFrameElement, hide: boolean) => void;
  canClearLocal: boolean;
  /** The active direction's reference was just copied. */
  copied: boolean;
  /** The key of the typeface in use. */
  fontKey: string;
  /** The active direction, for a tab of its own. */
  href: string;
  notify: (toast: Omit<Toast, "id">) => void;
  onClearLocal: () => void;
  onCopyReference: () => void;
  onEndSession?: (() => void) | undefined;
  onCommands?: () => void;
  onShortcuts: () => void;
  open: boolean;
  /** The widget is being dragged to a corner, so the panel is out of the layout. */
  parked: boolean;
  pairActions: readonly Command[];
  popoverRef: React.RefObject<HTMLDivElement | null>;
  prefs: Prefs;
  setPrefs: (update: (prefs: Prefs) => Prefs) => void;
  splitting: boolean;
  viewing: boolean;
  viewports: typeof VIEWPORTS;
}) {
  return (
    <div
      aria-hidden={!open}
      aria-label="Leglas tools"
      className={`max-h-[calc(100dvh-6rem)] w-56 overflow-y-auto rounded-lg border border-[#232328] bg-[#1E1E22] p-1.5 shadow-2xl transition-[opacity,transform] duration-150 ease-[cubic-bezier(0.165,0.84,0.44,1)] focus:outline-none motion-reduce:transition-none ${
        // `hidden` while dragging: closed, the panel is only transparent and
        // still holds its box, which pushed the button off the pointer.
        parked ? "hidden " : ""
      }${
        open
          ? "translate-y-0 scale-100 opacity-100"
          : "pointer-events-none translate-y-1 scale-95 opacity-0"
      }`}
      inert={!open}
      ref={popoverRef}
      role="dialog"
      tabIndex={-1}
    >
      <span className="block px-1 pb-1 pt-0.5 text-[10px] uppercase tracking-[0.08em] text-[#84848C]">
        Typeface
      </span>
      <div
        aria-label="Interface typeface"
        className="flex items-center gap-0.5 rounded-md bg-[#2E2E2E]/40 p-0.5"
        role="group"
      >
        {FONTS.map((font) => (
          <button
            aria-pressed={fontKey === font.key}
            className={`flex-1 rounded px-2 py-1 text-xs transition-colors ${
              fontKey === font.key
                ? "bg-[#2E2E2E] font-medium text-white"
                : "text-[#9CA3AF] hover:text-[#D1D5DB]"
            }`}
            key={font.key}
            onClick={() => setPrefs((prefs) => ({ ...prefs, font: font.key }))}
            style={{ fontFamily: font.stack }}
            type="button"
          >
            {font.label}
          </button>
        ))}
      </div>

      <span className="block px-1 pb-1 pt-2 text-[10px] uppercase tracking-[0.08em] text-[#84848C]">
        Viewport
      </span>
      <div
        aria-label="Viewport width"
        className="flex items-center gap-0.5 rounded-md bg-[#2E2E2E]/40 p-0.5"
        role="group"
      >
        {viewports.map(({ label, width }) => (
          <button
            className={`flex-1 rounded px-2 py-1 text-xs transition-colors ${
              prefs.viewport === width
                ? "bg-[#2E2E2E] font-medium text-white"
                : "text-[#9CA3AF] hover:text-[#D1D5DB]"
            }`}
            key={label}
            onClick={() => setPrefs((prefs) => ({ ...prefs, viewport: width }))}
            type="button"
          >
            {label}
          </button>
        ))}
      </div>

      {/* Only meaningful with two things on stage, so it appears then
          instead of sitting greyed out. */}
      {splitting && (
        <button
          aria-checked={prefs.scaleSplit}
          className={`${ROW_BUTTON} mt-1 ${prefs.scaleSplit ? "text-white" : "text-[#9CA3AF]"}`}
          onClick={() => setPrefs((current) => ({ ...current, scaleSplit: !current.scaleSplit }))}
          role="switch"
          type="button"
        >
          <span>Scale each side to fit</span>
          <Switch on={prefs.scaleSplit} />
        </button>
      )}

      {pairActions.map(({ label, detail, run }) => (
        <button
          key={label}
          aria-label={label}
          className={`${ROW_BUTTON} text-[#D1D5DB]`}
          onClick={run}
          type="button"
        >
          {label}
          {detail && <kbd className="font-sans text-[10px] text-neutral-400">{detail}</kbd>}
        </button>
      ))}

      <span className="block px-1 pb-1 pt-2 text-[10px] uppercase tracking-[0.08em] text-[#84848C]">
        Dev overlays
      </span>
      <button
        aria-checked={prefs.showDevOverlays}
        className={`${ROW_BUTTON} ${prefs.showDevOverlays ? "text-white" : "text-[#9CA3AF]"}`}
        onClick={() => {
          const show = !prefs.showDevOverlays;
          setPrefs((current) => ({ ...current, showDevOverlays: show }));

          // Applied to every open pane at once, visible without a reload.
          for (const frame of document.querySelectorAll("iframe")) {
            applyOverlayPref(frame, !show);
          }
        }}
        role="switch"
        type="button"
      >
        <span>Show dev tool overlay</span>
        <Switch on={prefs.showDevOverlays} />
      </button>
      <button
        aria-checked={prefs.showWidget}
        className={`${ROW_BUTTON} ${prefs.showWidget ? "text-white" : "text-[#9CA3AF]"}`}
        onClick={() => {
          const show = !prefs.showWidget;
          setPrefs((current) => ({ ...current, showWidget: show }));

          // This switch lives inside what it hides, so the way back is named as
          // soon as it closes, for longer than a plain confirmation since it's
          // teaching a key. The rail's foot repeats it while it matters.
          if (!show) {
            notify({
              kind: "widget",
              message: "Press T to reopen the tools",
              tone: "info",
              ttl: TOAST_TTL.plain + 3000,
            });
          }
        }}
        role="switch"
        type="button"
      >
        <span>Show Leglas overlay</span>
        <Switch on={prefs.showWidget} />
      </button>
      {/* New, so it starts off, and switching it off removes all of it: the
          "+" in the rail header, the brief and the progress on rows. */}
      {!viewing && (
        <>
          <span className="block px-1 pb-1 pt-2 text-[10px] uppercase tracking-[0.08em] text-[#84848C]">
            Labs
          </span>
          <button
            aria-checked={prefs.buildDirections}
            className={`${ROW_BUTTON} ${prefs.buildDirections ? "text-white" : "text-[#9CA3AF]"}`}
            onClick={() =>
              setPrefs((current) => ({ ...current, buildDirections: !current.buildDirections }))
            }
            role="switch"
            type="button"
          >
            <span>Build directions with Claude or Codex</span>
            <Switch on={prefs.buildDirections} />
          </button>
        </>
      )}

      {!viewing && (
        <button
          className="mt-1 flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-[#D1D5DB] transition-colors hover:bg-[#2E2E2E]/60 hover:text-white"
          onClick={onCopyReference}
          type="button"
        >
          <PIcon d={P.copy} size={12} />
          {copied ? "Copied" : "Copy reference"}
        </button>
      )}
      <Tip label="Or double-click any direction in the rail">
        <a
          className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-[#D1D5DB] transition-colors hover:bg-[#2E2E2E]/60 hover:text-white"
          href={href}
          rel="noreferrer"
          target="_blank"
        >
          <span className="inline-block size-3 rounded-sm border border-current" />
          Open in new tab
        </a>
      </Tip>
      {onCommands && (
        <button
          className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-xs text-neutral-200 hover:bg-white/10"
          type="button"
          aria-label="Commands"
          onClick={onCommands}
        >
          Commands <kbd className="font-sans text-[10px] text-neutral-400">Ctrl / ⌘ ⇧ P</kbd>
        </button>
      )}
      <button
        className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs text-[#D1D5DB] transition-colors hover:bg-[#2E2E2E]/60 hover:text-white"
        onClick={onShortcuts}
        type="button"
      >
        <span>Keyboard shortcuts</span>
        <kbd className="rounded border border-[#232328] bg-[#2E2E2E]/60 px-1 py-0.5 font-sans text-[10px] text-[#84848C]">
          ?
        </kbd>
      </button>
      {onEndSession !== undefined && (
        <div className="mt-1 border-t border-[#232328] pt-1">
          <button
            aria-haspopup="dialog"
            className="flex w-full rounded-md px-2 py-1.5 text-left text-xs text-red-300 transition-colors enabled:hover:bg-red-500/10 disabled:text-[#84848C]"
            disabled={!canClearLocal}
            onClick={onClearLocal}
            type="button"
          >
            Clear local directions
          </button>
          <button
            aria-haspopup="dialog"
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-red-300 transition-colors hover:bg-red-500/10"
            onClick={onEndSession}
            type="button"
          >
            End session
          </button>
        </div>
      )}
    </div>
  );
}
