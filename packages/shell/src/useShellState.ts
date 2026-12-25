import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import {
  MAX_W,
  MIN_W,
  VIEWPORTS,
  deleteDirections,
  loadPrefs,
  railOrder,
  storageKey,
  type Prefs,
} from "./prefs.js";
import { ancestry, lineageRail, reorderAmongSiblings, widestLane } from "./lineage/lineage.js";
import { railInsets } from "./lineage/Gutter.js";
import { searchDirections, rankedFamilies } from "./rail/match-directions.js";
import { copyText } from "./ui/clipboard.js";
import { resolveKey } from "./keymap.js";
import { checkName } from "./naming.js";
import { absoluteUrl, referenceText } from "./reference.js";
import { markPreviewLoaded, previewIsLoaded, resetPreviewLoaded } from "./preview/preview-frame.js";
import { dismissToast, pushToast, TOAST_TTL, type Toast } from "./ui/toasts.js";
import { adoptLayout, viewerPrefsRaw } from "./share/share.js";
import { openLink, withoutLink, type InterfaceLink } from "./link.js";
import { readPlace } from "./place.js";
import type { BranchPreviewState, Preview, ShareLayout } from "./types.js";
import { readJson, refusal } from "./net/api.js";

export type CopyKind = "link" | "reference";

export type ShellStateProps = {
  localDraftTitles?: readonly string[] | undefined;
  onLocalDeleted?: (() => void) | undefined;
  previews: readonly Preview[];
  project: string;
  onCommands?: (() => void) | undefined;
  onPair?: (() => void) | undefined;
  onToggleSplit?: (() => void) | undefined;
  onToggleHelp?: (() => void) | undefined;
  onToggleTools?: (() => void) | undefined;
  onToggleNote?: (() => void) | undefined;
  suspended?: boolean | undefined;
  viewer?: { layout: ShareLayout } | undefined;
  link?: InterfaceLink | null | undefined;
};

export function useShellState({
  localDraftTitles,
  onLocalDeleted,
  previews,
  project,
  onCommands,
  onPair,
  onToggleSplit,
  onToggleHelp,
  onToggleTools,
  onToggleNote,
  suspended = false,
  viewer,
  link = null,
}: ShellStateProps) {
  const key = storageKey(project);

  const [start] = useState(() => {
    const saved = loadPrefs(
      viewer !== undefined
        ? viewerPrefsRaw(viewer.layout)
        : typeof window === "undefined"
          ? null
          : window.localStorage.getItem(key),
      previews,
    );

    const opened = link === null || viewer !== undefined ? null : openLink(link, saved, previews);
    const first = opened?.prefs ?? saved;
    const hidden = new Set(first.hidden);

    const place = readPlace(project);

    const onRail = (title: string | null): title is string =>
      title !== null && first.order.includes(title) && !hidden.has(title);

    const kept =
      place !== null && opened?.direction == null && onRail(place.direction) ? place : null;

    const keptCompare =
      viewer === undefined && kept !== null && onRail(kept.compare) ? kept.compare : null;

    return {
      prefs: first,
      active:
        opened?.direction ??
        kept?.direction ??
        first.order.find((title) => !hidden.has(title)) ??
        first.order[0] ??
        "",
      reveal: opened?.direction ?? kept?.direction ?? null,
      compare: opened?.compare ?? keptCompare,
      missing: opened?.missing ?? [],
    };
  });

  const [prefs, setPrefs] = useState<Prefs>(start.prefs);

  const [unregistered, setUnregistered] = useState<{
    previews: readonly Preview[];
    titles: readonly string[];
  } | null>(null);

  const byTitle = new Map(previews.map((preview) => [preview.title, preview]));
  const [active, setActiveRaw] = useState<string>(start.active);
  const nested = typeof window !== "undefined" && window.self !== window.top;
  const [mounted, setMounted] = useState<readonly string[]>(() => [start.active]);
  const [query, setQueryRaw] = useState("");
  const [cursor, setCursor] = useState<string | null>(null);
  const [searchFocused, setSearchFocused] = useState(false);
  const [searchFolded, setSearchFolded] = useState<readonly string[]>([]);

  const setQuery = (value: string) => {
    setSearchFolded((current) => (current.length ? [] : current));
    setCursor(null);
    setQueryRaw(value);
  };

  const [showHidden, setShowHidden] = useState(false);
  const [dragFolded, setDragFolded] = useState<ReadonlySet<string>>(() => new Set());
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [copied, setCopied] = useState<{ kind: CopyKind; title: string } | null>(null);
  const [resizing, setResizing] = useState(false);
  const [loaded, setLoaded] = useState<Record<string, string>>({});
  const [toasts, setToasts] = useState<readonly Toast[]>([]);

  const [focusing, setFocusing] = useState<{ target: "request" | "search"; nonce: number } | null>(
    null,
  );

  const focusNonce = useRef(1);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastToast = useRef(0);

  const notify = (toast: Omit<Toast, "id">) => {
    lastToast.current += 1;
    setToasts((current) => pushToast(current, { ...toast, id: lastToast.current }));
  };

  const dismiss = (id: number) => setToasts((current) => dismissToast(current, id));

  const setActive = (title: string) => {
    setActiveRaw(title);
    setMounted((current) => (current.includes(title) ? current : [...current, title]));
  };

  useEffect(() => {
    if (viewer !== undefined) return;
    window.localStorage.setItem(key, JSON.stringify(prefs));
  }, [prefs, key, viewer]);

  useEffect(() => {
    const row = [...document.querySelectorAll<HTMLElement>("li[data-title]")].find(
      (entry) => entry.dataset.title === start.reveal,
    );

    row?.scrollIntoView({ block: "nearest" });

    if (viewer !== undefined) return;
    const asked = new URLSearchParams(window.location.search);

    if (asked.has("direction") || asked.has("compare")) {
      window.history.replaceState(window.history.state, "", withoutLink(window.location.href));
    }

    if (start.missing.length > 0) {
      notify({
        kind: "link",
        message: `The link asked for ${start.missing.join(" and ")}, ${
          start.missing.length === 1 ? "which isn't" : "which aren't"
        } on this rail`,
        tone: "info",
        ttl: TOAST_TTL.plain,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const viewerLayout = viewer === undefined ? null : viewerPrefsRaw(viewer.layout);
  const [seededFrom, setSeededFrom] = useState(viewerLayout);

  if (viewerLayout !== seededFrom) {
    setSeededFrom(viewerLayout);

    if (viewer !== undefined) setPrefs((current) => adoptLayout(current, viewer.layout, previews));
  }

  useEffect(
    () => () => {
      if (copyTimer.current) clearTimeout(copyTimer.current);
    },
    [],
  );

  const displayName = (title: string) => prefs.renames[title] ?? title;
  const urlFor = (title: string) => byTitle.get(title)?.url ?? "/";

  const branchState = (title: string): BranchPreviewState | null => {
    const preview = byTitle.get(title);

    return preview?.branch === undefined ? null : (preview.state ?? { status: "idle" });
  };

  const startBranch = (title: string) => {
    if (viewer !== undefined) return;
    void fetch("/leglas/api/previews/start", {
      body: JSON.stringify({ title }),
      headers: { "content-type": "application/json" },
      method: "POST",
    }).catch(() => {});
  };

  const hits = useMemo(
    () => (query.trim() ? searchDirections(previews, prefs.renames, query) : null),
    [previews, prefs.renames, query],
  );

  const matches = (title: string) => !hits || hits.has(title);

  const pendingRemoval = new Set(unregistered?.previews === previews ? unregistered.titles : []);
  const deleted = new Set(prefs.deleted);

  const titles = previews.flatMap(({ title, local }) =>
    deleted.has(title) || (local && pendingRemoval.has(title)) ? [] : [title],
  );

  const registrations =
    localDraftTitles ??
    previews.flatMap((preview) => (preview.local === true ? [preview.title] : []));

  const localTitles = registrations.filter((title) => !pendingRemoval.has(title));

  const ordered = railOrder(prefs.order, titles);

  const searching = hits !== null;
  const foldedNow = searching ? searchFolded : prefs.collapsedFamilies;

  const basedOnMap = new Map(
    previews.flatMap((preview) =>
      preview.basedOn === undefined ? [] : [[preview.title, preview.basedOn] as const],
    ),
  );

  const available = ordered.filter((title) => !prefs.hidden.includes(title));
  const showing = available.filter(matches);
  const parents = rankedFamilies(showing, basedOnMap, hits);

  const {
    rows,
    meta: rowMeta,
    parents: railParents,
    children: railChildren,
    roots: railRoots,
  } = lineageRail(showing, parents, new Set([...foldedNow, ...dragFolded]));

  const searchTarget =
    searching && searchFocused ? (cursor && rows.includes(cursor) ? cursor : rows[0]) : undefined;

  const insets = railInsets(lineageRail(showing, parents, new Set()).meta);

  const reorderAmong = (title: string, before: string | null, siblings: readonly string[]) =>
    setPrefs((current) => ({
      ...current,
      order: reorderAmongSiblings(
        current.order,
        previews.map((preview) => preview.title),
        title,
        before,
        siblings,
      ),
    }));

  const ancestryOf = (title: string) => ancestry(title, basedOnMap);
  const lanes = widestLane(rowMeta);

  const toggleIn = (list: readonly string[], title: string) =>
    list.includes(title) ? list.filter((entry) => entry !== title) : [...list, title];

  const toggleFamily = (title: string) =>
    searching
      ? setSearchFolded((current) => toggleIn(current, title))
      : setPrefs((current) => ({
          ...current,
          collapsedFamilies: toggleIn(current.collapsedFamilies, title),
        }));

  const parentOf = (title: string) => byTitle.get(title)?.basedOn ?? null;

  const visibleCount = available.length;

  const restore = (title: string, select = false) => {
    setPrefs((current) => ({
      ...current,
      hidden: current.hidden.filter((entry) => entry !== title),
    }));

    if (select) setActive(title);
  };

  const hide = (title: string) => {
    const name = displayName(title);
    const wasActive = active === title;
    setPrefs((current) => ({ ...current, hidden: [...current.hidden, title] }));

    if (wasActive) {
      const next = ordered.find((entry) => entry !== title && !prefs.hidden.includes(entry));

      if (next) setActive(next);
    }

    notify({
      action: { label: "Undo", run: () => restore(title, wasActive) },
      kind: `remove:${title}`,
      message: `${name} removed from the list`,
      tone: "info",
      ttl: TOAST_TTL.action,
    });
  };

  const deleteFromRail = async (
    removeTitles: readonly string[],
    scope: "removed" | "local",
    revision?: string,
  ) => {
    const registered = new Set(localTitles);

    const unique = [...new Set(removeTitles)].filter(
      (title) => scope === "local" || prefs.hidden.includes(title),
    );

    const isShared = (title: string) => byTitle.has(title) && byTitle.get(title)?.local !== true;

    const local = new Set(
      unique.filter((title) => scope === "local" || (registered.has(title) && !isShared(title))),
    );

    let count = 0;

    if (local.size > 0) {
      const response = await fetch("/leglas/api/previews/delete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ titles: [...local], revision }),
      });

      if (!response.ok) {
        if (response.status === 409) onLocalDeleted?.();
        throw await refusal(response, "The directions could not be deleted from Leglas.");
      }

      count = (await readJson<{ deleted: number }>(response)).deleted;
      setUnregistered({ previews, titles: [...pendingRemoval, ...local] });
      onLocalDeleted?.();
    }

    const railTitles = scope === "local" ? unique.filter((title) => !isShared(title)) : unique;
    const removed = new Set(railTitles);
    const tombstones = railTitles.filter((title) => !local.has(title));
    setPrefs((current) => deleteDirections(current, railTitles, tombstones));
    setMounted((current) => current.filter((title) => !removed.has(title)));

    if (removed.has(active)) {
      const next = ordered.find((title) => !removed.has(title) && !prefs.hidden.includes(title));
      setActiveRaw(next ?? "");
    }

    if (prefs.hidden.every((title) => removed.has(title))) setShowHidden(false);

    return count;
  };

  const setRenameValue = (title: string, value: string | undefined) =>
    setPrefs((current) => {
      const renames = { ...current.renames };

      if (value === undefined) delete renames[title];
      else renames[title] = value;

      if (viewer !== undefined) return { ...current, renames };
      void fetch("/leglas/api/renames", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ renames }),
      }).catch(() => {});

      return { ...current, renames };
    });

  const startRename = (title: string | null) => {
    setRenaming(title);
    setRenameError(null);
  };

  const rename = (title: string, raw: string, via: "blur" | "submit" = "submit") => {
    const names = new Map(titles.map((entry) => [entry, displayName(entry)]));
    const check = checkName(raw, title, names);

    if (check.kind === "taken") {
      if (via === "submit") {
        setRenameError(`${check.by} already goes by that name.`);

        return;
      }

      startRename(null);
      notify({
        kind: `rename:${title}`,
        message: `Still called ${displayName(title)}. ${check.by} already goes by that name.`,
        tone: "info",
        ttl: TOAST_TTL.plain,
      });

      return;
    }

    startRename(null);

    if (check.kind === "same") return;

    const before = prefs.renames[title];
    setRenameValue(title, check.kind === "reset" ? undefined : check.value);
    notify({
      action: { label: "Undo", run: () => setRenameValue(title, before) },
      kind: `rename:${title}`,
      message:
        check.kind === "reset" ? `Name reset to ${check.value}` : `Renamed to ${check.value}`,
      tone: "success",
      ttl: TOAST_TTL.action,
    });
  };

  useEffect(() => {
    const cycle = rows;

    const onKey = (event: KeyboardEvent) => {
      // SAFETY: read by tag rather than instanceof, because a target inside a
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();

      const action = resolveKey({
        key: event.key,
        altKey: event.altKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        shiftKey: event.shiftKey,
        typing:
          tag === "input" ||
          tag === "textarea" ||
          tag === "select" ||
          (target?.isContentEditable ?? false),
      });

      if (!action) return;

      if (suspended && action.kind !== "help") return;

      if (viewer !== undefined && (action.kind === "request" || action.kind === "note")) return;

      if (action.kind === "commands") {
        event.preventDefault();
        onCommands?.();
      } else if (action.kind === "search" || action.kind === "request") {
        event.preventDefault();
        setPrefs((current) => (current.collapsed ? { ...current, collapsed: false } : current));
        setFocusing({ target: action.kind, nonce: focusNonce.current++ });
      } else if (action.kind === "pair") {
        if (!event.repeat && !event.isComposing) onPair?.();
      } else if (action.kind === "split") {
        event.preventDefault();
        onToggleSplit?.();
      } else if (action.kind === "help") {
        event.preventDefault();
        onToggleHelp?.();
      } else if (action.kind === "tools") {
        event.preventDefault();
        onToggleTools?.();
      } else if (action.kind === "note") {
        event.preventDefault();
        onToggleNote?.();
      } else if (action.kind === "rail") {
        setPrefs((current) => ({ ...current, collapsed: !current.collapsed }));
      } else if (action.kind === "jump") {
        const next = cycle[action.index];

        if (next) {
          event.preventDefault();
          setActive(next);
        }
      } else if (action.kind === "move") {
        event.preventDefault();
        const index = cycle.indexOf(active);

        const next =
          action.delta === 1
            ? cycle[Math.min(cycle.length - 1, index + 1)]
            : cycle[Math.max(0, index - 1)];

        if (next) setActive(next);
      }
    };

    const targets: (Document | Window)[] = [window];

    for (const frame of Array.from(document.querySelectorAll("iframe"))) {
      try {
        const doc = frame.contentDocument;

        if (doc) targets.push(doc);
      } catch {}
    }

    // SAFETY: registered for keydown only, so every event is a KeyboardEvent;
    const listener = onKey as EventListener;

    for (const target of targets) target.addEventListener("keydown", listener);

    return () => {
      for (const target of targets) target.removeEventListener("keydown", listener);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    active,
    rows.join("|"),
    onCommands,
    onPair,
    onToggleSplit,
    onToggleHelp,
    onToggleTools,
    onToggleNote,
    suspended,
    mounted.join("|"),
    Object.entries(loaded)
      .filter(([, done]) => done)
      .map(([title]) => title)
      .join("|"),
  ]);

  const copy = (title: string, kind: CopyKind) => {
    const url = absoluteUrl(urlFor(title), window.location.origin);

    const text =
      kind === "link"
        ? url
        : referenceText({
            displayName: displayName(title),
            preview: byTitle.get(title),
            previewUrl: url,
            title,
          });

    void copyText(text).then((outcome) => {
      if (outcome === "blocked") {
        setCopied(null);
        notify({
          detail: url,
          kind: "copy",
          message: "Your browser blocked the clipboard. The direction is at:",
          tone: "danger",
          ttl: null,
        });

        return;
      }

      setCopied({ kind, title });

      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(null), 1200);
      notify({
        kind: "copy",
        message:
          kind === "link"
            ? `Link to ${displayName(title)} copied`
            : `Reference to ${displayName(title)} copied`,
        tone: "success",
        ttl: TOAST_TTL.plain,
      });
    });
  };

  const copyLink = (title: string) => copy(title, "link");
  const copyReference = (title: string) => copy(title, "reference");

  const ownerActions = useRef({ copyLink, copyReference, hide, startRename });
  useLayoutEffect(() => {
    ownerActions.current = { copyLink, copyReference, hide, startRename };
  });

  const onHandlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    const startWidth = prefs.width;
    setResizing(true);

    const onMove = (moveEvent: PointerEvent) => {
      const width = Math.min(MAX_W, Math.max(MIN_W, startWidth + moveEvent.clientX - startX));
      setPrefs((current) => (current.width === width ? current : { ...current, width }));
    };

    const stop = (upEvent: PointerEvent) => {
      handle.releasePointerCapture(upEvent.pointerId);
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", stop);
      handle.removeEventListener("pointercancel", stop);
      setResizing(false);
    };

    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", stop);
    handle.addEventListener("pointercancel", stop);
  };

  const markLoaded = (title: string, identity: string) =>
    setLoaded((current) => markPreviewLoaded(current, title, identity));

  const isLoaded = (title: string, identity: string) => previewIsLoaded(loaded, title, identity);

  const resetLoaded = (title: string) => setLoaded((current) => resetPreviewLoaded(current, title));

  const panes = nested ? [active] : titles.filter((title) => mounted.includes(title));

  return {
    active,
    available,
    linkedCompare: start.compare,
    ancestryOf,
    copied,
    copyLink,
    copyReference,
    deleteFromRail,
    displayName,
    dismissToast: dismiss,
    dragFolded,
    focusing,
    hiddenCount: prefs.hidden.length,
    hide,
    isLoaded,
    lanes,
    insets,
    loaded,
    localTitles: pendingRemoval.size === 0 ? localTitles : [],
    markLoaded,
    matches,
    searchDetail: (title: string) => hits?.get(title)?.detail,
    searchTarget,
    setCursor,
    setSearchFocused,
    nested,
    notify,
    onHandlePointerDown,
    ownerActions,
    panes,
    prefs,
    railChildren,
    railParents,
    railRoots,
    reorderAmong,
    previewFor: (title: string) => byTitle.get(title),
    query,
    rename,
    renameError,
    renaming,
    parentOf,
    resetLoaded,
    resizing,
    restore,
    rowMeta,
    rows,
    toggleFamily,
    setActive,
    setDragFolded,
    setPrefs,
    setQuery,
    setShowHidden,
    showHidden,
    startRename,
    toasts,
    urlFor,
    branchState,
    startBranch,
    visibleCount,
    viewports: VIEWPORTS,
    viewing: viewer !== undefined,
  };
}

export type ShellState = ReturnType<typeof useShellState>;
