import { ICON_BUTTON, P, PIcon } from "../ui/kit.js";
import type { ShellState } from "../useShellState.js";

function searchKey(
  event: React.KeyboardEvent<HTMLInputElement>,
  st: ShellState,
  onPick: (title: string) => void,
  compare: (() => void) | null,
) {
  const { query, rows, searchTarget: target } = st;

  if (event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;

  if (event.shiftKey) {
    if (event.key === "Enter" && compare) {
      event.preventDefault();
      compare();
    }

    return;
  }

  if (event.key === "Escape") {
    event.preventDefault();

    if (query) st.setQuery("");
    else event.currentTarget.blur();

    return;
  }

  if (target === undefined) return;

  if (event.key === "Enter") {
    event.preventDefault();
    onPick(target);
  } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const index = rows.indexOf(target);
    const delta = event.key === "ArrowDown" ? 1 : -1;
    st.setCursor(rows[(index + delta + rows.length) % rows.length] ?? null);
  }
}

export function Search({
  cap,
  inputRef,
  onPick,
  onCompare,
  canCompare,
  st,
}: {
  cap: string;
  inputRef: React.RefObject<HTMLInputElement | null>;
  onPick: (title: string) => void;
  onCompare: ((title: string) => void) | null;
  canCompare: (title: string) => boolean;
  st: ShellState;
}) {
  const { query, rows, searchTarget: target } = st;
  const compare = onCompare && target && canCompare(target) ? () => onCompare(target) : null;
  const index = target === undefined ? -1 : rows.indexOf(target);
  const position = target === undefined ? String(rows.length) : `${index + 1} / ${rows.length}`;

  return (
    <div className="px-3 pb-1 pt-2">
      <div className="relative">
        <span className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-[#D1D5DB]">
          <PIcon d={P.search} />
        </span>
        <input
          aria-label="Search directions"
          aria-describedby="rail-search-help"
          aria-keyshortcuts={compare ? "Shift+Enter" : undefined}
          className="peer w-full rounded-md border border-[#232328] bg-[#2E2E2E]/40 py-1.5 pl-7 pr-20 text-xs text-white placeholder:text-[#E8EAED] focus:outline-none focus:ring-1 focus:ring-[#D1D5DB]/60"
          onBlur={() => st.setSearchFocused(false)}
          onFocus={() => st.setSearchFocused(true)}
          onChange={(event) => st.setQuery(event.target.value)}
          onKeyDown={(event) => searchKey(event, st, onPick, compare)}
          placeholder="Search directions…"
          ref={inputRef}
          type="text"
          value={query}
        />
        {query ? (
          <div className="absolute inset-y-0 right-1 flex items-center gap-1.5">
            <span aria-hidden className="text-[11px] tabular-nums text-[#B5B5BD]">
              {query.trim() && position}
            </span>
            <button
              aria-label="Clear search"
              className={ICON_BUTTON}
              onClick={() => {
                st.setQuery("");
                inputRef.current?.focus();
              }}
              type="button"
            >
              <svg
                aria-hidden
                className="size-3"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.5}
                viewBox="0 0 12 12"
              >
                <path d="M2 2 10 10M10 2 2 10" strokeLinecap="round" />
              </svg>
            </button>
          </div>
        ) : (
          <kbd className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded border border-[#232328] bg-[#2E2E2E]/60 px-1.5 py-0.5 font-sans text-[10px] leading-none tracking-wide text-[#84848C] peer-focus:opacity-0">
            {cap}
          </kbd>
        )}
        <span className="sr-only" aria-live="polite" aria-atomic="true">
          {query.trim() &&
            (target
              ? `${st.displayName(target)}, ${index + 1} of ${rows.length}`
              : `${rows.length} results`)}
        </span>
      </div>
      <span className="sr-only" id="rail-search-help">
        Use the arrow keys to choose a result and Enter to open it. Escape clears the search.
        {compare && " Press Shift and Enter to compare with the current direction."}
      </span>
    </div>
  );
}
