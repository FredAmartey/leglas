import { useEffect, useRef, useState } from "react";
import { readJson } from "../net/api.js";

export type Command = { label: string; detail?: string; run: () => void };

type Decision = { name: string; markdown: string };

function History() {
  const [entries, setEntries] = useState<Decision[] | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void fetch("/leglas/api/decisions", { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const data = await readJson<{ entries: Decision[] }>(response);

        if (!controller.signal.aborted) setEntries(data.entries);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });

    return () => controller.abort();
  }, []);

  if (error)
    return <p role="alert">Could not read decisions. Check the log folder and try again.</p>;

  if (!entries) return <p role="status">Reading decisions…</p>;

  if (!entries.length) return <p>Keep a direction to record your first decision.</p>;

  return (
    <div className="divide-y divide-white/10">
      {entries.map((entry) => (
        <details key={entry.name}>
          <summary className="cursor-pointer py-3 text-sm font-medium">{entry.name}</summary>
          <div className="whitespace-pre-wrap break-words pb-4 text-sm leading-relaxed text-neutral-300">
            {entry.markdown}
          </div>
        </details>
      ))}
    </div>
  );
}

export function Commands({
  commands,
  close,
  owner,
}: {
  commands: Command[];
  close: () => void;
  owner: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [history, setHistory] = useState(false);
  useEffect(() => {
    const el = ref.current;
    const origin = document.activeElement;
    el?.showModal();
    el?.querySelector("input")?.focus();

    return () => {
      el?.close();

      if (origin instanceof HTMLElement) origin.focus();
    };
  }, []);
  const decisions: Command = { label: "Decision history", run: () => setHistory(true) };
  const options = owner ? [...commands, decisions] : commands;

  const matches = options.filter((option) =>
    option.label.toLowerCase().includes(query.trim().toLowerCase()),
  );

  const selected = Math.min(index, Math.max(0, matches.length - 1));

  const activate = (option: Command) => {
    if (option !== decisions) close();
    option.run();
  };

  return (
    <dialog
      ref={ref}
      aria-label="Commands"
      onCancel={close}
      className="m-auto w-[min(30rem,94vw)] overflow-hidden rounded-xl border border-white/10 bg-[#1b1b1e] p-0 text-neutral-100 shadow-2xl backdrop:bg-black/45"
    >
      <header className="flex items-center gap-2 border-b border-white/10 px-4 py-3">
        {history ? (
          <h2 className="flex-1 text-sm font-medium">Decision history</h2>
        ) : (
          <input
            aria-label="Find a command or direction"
            role="combobox"
            aria-expanded="true"
            aria-controls="lg-commands"
            aria-activedescendant={matches.length ? "lg-choice-" + selected : undefined}
            placeholder="Find a command or direction…"
            className="min-w-0 flex-1 bg-transparent py-1 text-sm outline-none placeholder:text-neutral-400"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || !matches.length) return;

              if (e.key === "Enter") {
                e.preventDefault();
                activate(matches[selected]!);
              }

              if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                e.preventDefault();

                const next =
                  (selected + (e.key === "ArrowUp" ? -1 : 1) + matches.length) % matches.length;

                setIndex(next);
                document.getElementById("lg-choice-" + next)?.scrollIntoView({ block: "nearest" });
              }
            }}
          />
        )}
        <button
          type="button"
          onClick={close}
          className="rounded-md px-2 py-1 text-xs text-neutral-300 hover:bg-white/10"
        >
          Close
        </button>
      </header>
      {history ? (
        <div className="max-h-[65dvh] overflow-auto p-4 text-sm">
          <History />
        </div>
      ) : (
        <>
          <div
            id="lg-commands"
            role="listbox"
            aria-label="Matches"
            className="max-h-[55dvh] overflow-auto p-1.5"
          >
            {matches.map((option, i) => (
              <button
                type="button"
                key={option.label}
                role="option"
                aria-label={option.label}
                aria-selected={i === selected}
                id={"lg-choice-" + i}
                onClick={() => activate(option)}
                className="flex w-full items-center justify-between gap-2 rounded-md px-3 py-2 text-left text-sm hover:bg-white/5 aria-selected:bg-white/10"
              >
                <span className="truncate">{option.label}</span>
                {option.detail && <span className="text-xs text-neutral-400">{option.detail}</span>}
              </button>
            ))}
            {!matches.length && (
              <p className="p-4 text-sm text-neutral-400">No matching commands or directions.</p>
            )}
          </div>
          <footer className="border-t border-white/10 px-4 py-2 text-xs text-neutral-400">
            ↑ ↓ Select　↵ Open　Esc Close
          </footer>
        </>
      )}
    </dialog>
  );
}
