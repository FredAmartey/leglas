import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";

import { Mark, P, PIcon, Tip, Toasts } from "./ui/kit.js";
import { copyText } from "./ui/clipboard.js";
import { searchCap } from "./keymap.js";
import { FALLBACK_MS, liveConnection } from "./net/live.js";
import { startPoll } from "./net/poll.js";
import {
  previewFrameIsReady,
  previewIdentity,
  watchPreviewFrame,
} from "./preview/preview-frame.js";
import { frameRefusal, type FrameRefusal } from "./preview/framing.js";
import { previewFrameForSource, previewMessageSignal } from "./preview/preview-message.js";
import {
  INITIAL_HEALTH,
  needsDevServer,
  nextHealthState,
  type HealthState,
} from "./preview/health.js";
import { nextCompare, paneGeometry, paneTitles, setLayout } from "./preview/compare.js";
import { BADGE_CSS, NEXT_BADGE_CSS } from "./preview/overlays.js";
import { paintSample, renderedSignature, twinsOf, visualSample } from "./preview/rendered.js";
import {
  forgetScans,
  recordScan,
  replacedPanes,
  scanQueue,
  scanSignatures,
  type PreviewScan,
  type PreviewScanOutcome,
} from "./preview/scan.js";
import { clampWidget, dragAnchor, isDrag, nearestCorner } from "./ui/widget.js";
import { EASE } from "./prefs.js";
import { gutterWidth } from "./lineage/Gutter.js";
import { flushSync } from "react-dom";
import { Crumbs } from "./lineage/Crumbs.js";
import {
  segmentsOf,
  tracedSegments,
  tracedTree,
  trailPath,
  type Mark as TrailMark,
  type Segment,
} from "./lineage/lineage.js";
import { PALETTE, Trail } from "./lineage/Trail.js";
import { TOAST_TTL } from "./ui/toasts.js";
import { useShellState } from "./useShellState.js";
import { readLink } from "./link.js";
import { savePlace } from "./place.js";
import { provenanceLine, provenanceOf } from "./lineage/provenance.js";
import { AnnotateLayer } from "./annotate/AnnotateLayer.js";
import { useChangeDraft } from "./agents/useChangeDraft.js";
import { ReferenceStrip } from "./references/ReferenceStrip.js";
import { uploadReference } from "./references/references-api.js";
import {
  REFERENCE_CAP,
  admit,
  carriesFiles,
  displayName as referenceName,
  referenceIds,
  refusalMessage,
  sendBlocker,
  type ReferenceDraft,
} from "./references/references.js";
import type { Anchor } from "./annotate/anchor.js";
import {
  addNote,
  deleteNotes,
  readNotes,
  updateNote,
  type Annotation,
  type NoteFetcher,
} from "./annotate/annotations-api.js";
import type { Preview, ViewerInfo } from "./types.js";
import {
  changingRequestTitles,
  composerAgent,
  notesAwaitingChange,
  requestCard,
  workingRequestTitles,
  type AgentEffort,
  type AgentStatus,
  type RequestStatus,
} from "./agents/request-status.js";
import {
  cancelAgentRun,
  chooseAgent,
  chooseAgentEffort,
  dismissFailedRequest,
  readAgents,
  retryFailedRequest,
  warmAgent,
  type AgentsPayload,
} from "./agents/agent-api.js";
import { McpConnectDialog } from "./agents/McpConnectDialog.js";
import { AgentPicker } from "./agents/AgentPicker.js";
import { StatusCard } from "./agents/StatusCard.js";
import { BriefToolbar } from "./generation/BriefToolbar.js";
import { GenerationCard } from "./generation/GenerationCard.js";
import { GenerationCover } from "./generation/GenerationCover.js";
import {
  replaceDirection,
  retryDirection,
  startGeneration,
  stopGeneration,
} from "./generation/generation-api.js";
import {
  agentName,
  isRunning,
  endingOf,
  isSlotOf,
  lastEnded,
  surfacesOf,
  runStartedAt,
  slotsByTitle,
  surfaceOf,
  type GenerationJob,
  type GenerationSlot,
  type SlotView,
} from "./generation/generation.js";
import { useGeneration } from "./generation/useGeneration.js";
import { AnnotateButton } from "./composer/AnnotateButton.js";
import { AttachButton } from "./composer/AttachButton.js";
import { ModeChip } from "./composer/ModeChip.js";
import { SendButton } from "./composer/SendButton.js";
import "./stage/build-surface.css";
import { BuildStatus } from "./stage/BuildStatus.js";
import { Pane } from "./stage/Pane.js";
import { EndSessionDialog, useSessionCheck } from "./stage/EndSessionDialog.js";
import { Commands, type Command } from "./stage/Commands.js";
import { ToolsPopover } from "./stage/ToolsPopover.js";
import { FONTS } from "./ui/fonts.js";
import { HelpOverlay } from "./HelpOverlay.js";
import { DeleteDirectionsDialog } from "./rail/DeleteDirectionsDialog.js";
import type { Drag, DragMeta } from "./rail/drag.js";
import { RailHeader } from "./rail/Header.js";
import { FirstComparison } from "./rail/FirstComparison.js";
import { RailRow, type RowSlot } from "./rail/Row.js";
import { SwapSides } from "./stage/SwapSides.js";
import { Search } from "./rail/Search.js";
import { ViewerBanner } from "./share/ViewerBanner.js";
import { isString } from "./json.js";
import { readJson } from "./net/api.js";

const LOAD_TIMEOUT_MS = 15_000;

const WARM_THROTTLE_MS = 30_000;

const DUPLICATE_VIEWPORT = { height: 800, width: 1280 } as const;

const RAIL_FOOTER_FALLBACK_H = 96;

const GRID_INSET = 32;

const CARD_KEEP_MS = 10 * 60_000;

const IDLE_AGENT: AgentStatus = {
  attached: false,
  running: false,
  name: null,
  activity: null,
  startedAt: null,
  stopping: false,
  waiting: null,
  quietSince: null,
};

const EMPTY_AGENTS: AgentsPayload = {
  agents: [],
  choice: null,
  customRun: null,
  effort: null,
};

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/.test(navigator.userAgent);

const SEARCH_CAP = searchCap(IS_MAC);

const RAIL_FADE =
  "linear-gradient(to bottom, transparent, black 12px, black calc(100% - 12px), transparent)";

type DeletePrompt = {
  error: string | null;
  revision?: string | undefined;
  scope: "removed" | "local";
  titles: readonly string[];
};

export function Shell({
  localDraftRevision,
  localDraftTitles,
  onLocalDeleted,
  onSessionEnded,
  previews,
  project,
  scanPreviews = true,
  viewer,
  warnings = [],
}: {
  localDraftRevision?: string | undefined;
  localDraftTitles?: readonly string[] | undefined;
  onLocalDeleted?: () => void;
  onSessionEnded: () => void;
  previews: Preview[];
  project: string;
  scanPreviews?: boolean;
  viewer?: ViewerInfo | undefined;
  warnings?: readonly string[];
}) {
  const searchRef = useRef<HTMLInputElement | null>(null);
  const requestRef = useRef<HTMLTextAreaElement | null>(null);
  const pairRef = useRef<(() => void) | null>(null);
  const onPair = useCallback(() => pairRef.current?.(), []);
  const splitRef = useRef<(() => void) | null>(null);
  const [commandsOpen, setCommandsOpen] = useState(false);
  const [held, setHeld] = useState<readonly [string, string] | null>(null);
  const onCommands = useCallback(() => setCommandsOpen(true), []);
  const [helpOpen, setHelpOpen] = useState(false);
  const [deletePrompt, setDeletePrompt] = useState<DeletePrompt | null>(null);
  const [mcpConnectOpen, setMcpConnectOpen] = useState(false);
  const [deletingDirections, setDeletingDirections] = useState(false);
  const onToggleSplit = useCallback(() => splitRef.current?.(), []);
  const onToggleHelp = useCallback(() => setHelpOpen((open) => !open), []);
  const closeHelp = useCallback(() => setHelpOpen(false), []);
  const [widgetOpen, setWidgetOpen] = useState(false);
  const session = useSessionCheck();
  const onToggleTools = useCallback(() => setWidgetOpen((open) => !open), []);
  const onToggleNote = useCallback(() => setAnnotating((on) => !on), []);

  const [link] = useState(() =>
    typeof window === "undefined" ? null : readLink(window.location.search),
  );

  const st = useShellState({
    localDraftTitles,
    onLocalDeleted,
    previews,
    project,
    onCommands,
    onPair,
    onToggleSplit,
    onToggleHelp,
    onToggleTools,
    onToggleNote: viewer === undefined ? onToggleNote : undefined,
    suspended:
      commandsOpen || helpOpen || deletePrompt !== null || mcpConnectOpen || session.check !== null,
    viewer: viewer === undefined ? undefined : { layout: viewer.layout },
    link,
  });

  const viewing = st.viewing;
  const gutter = gutterWidth(st.lanes);
  const insets = st.insets;
  const tint = PALETTE.current[0];
  const known = useRef<Set<string> | null>(null);
  const arrivedAt = useRef(new Map<string, number>());

  const arrivingNow = (title: string): boolean => {
    if (known.current === null) return false;

    if (!known.current.has(title) && !arrivedAt.current.has(title)) {
      arrivedAt.current.set(title, performance.now());
    }

    const at = arrivedAt.current.get(title);

    return at !== undefined && performance.now() - at < 1000;
  };

  const arriving = (title: string) =>
    arrivingNow(title) || (st.railChildren.get(title) ?? []).some((child) => arrivingNow(child));

  useEffect(() => {
    const seen = known.current ?? new Set<string>();

    for (const title of st.rows) seen.add(title);
    known.current = seen;
  });
  const [crumbBloom, setCrumbBloom] = useState({ nonce: 0, title: "" });
  useEffect(() => {
    if (crumbBloom.title === "") return;
    const timer = setTimeout(() => setCrumbBloom((current) => ({ ...current, title: "" })), 950);

    return () => clearTimeout(timer);
  }, [crumbBloom]);
  const [traced, setTracedNow] = useState<string | null>(null);
  const tracePending = useRef<ReturnType<typeof setTimeout> | null>(null);

  const setTraced = useCallback((title: string | null) => {
    if (tracePending.current) clearTimeout(tracePending.current);
    tracePending.current = null;

    if (title === null) {
      setTracedNow(null);

      return;
    }

    tracePending.current = setTimeout(() => {
      tracePending.current = null;
      setTracedNow(title);
    }, 120);
  }, []);

  useEffect(
    () => () => {
      if (tracePending.current) clearTimeout(tracePending.current);
    },
    [],
  );

  const treeOf = (title: string) =>
    title === "" ? { nodes: [], edges: [] } : tracedTree(st.railParents, st.railChildren, title);

  const hovered = traced !== null ? treeOf(traced) : { nodes: [], edges: [] };
  const litTree = hovered.edges.length > 0 ? hovered : treeOf(st.active);
  const litSegments = tracedSegments(st.rows, st.rowMeta, litTree);
  const drawnSegments = useRef(new Map<string, Set<string>>());
  const drawing = useRef(false);
  drawing.current = false;
  const [, settle] = useReducer((count: number) => count + 1, 0);

  const freshFor = (title: string): Set<Segment> | undefined => {
    const graph = st.rowMeta.get(title)?.graph;

    if (!graph) return undefined;
    const drawn = drawnSegments.current.get(title);
    const fresh = new Set(segmentsOf(graph).filter((segment) => !drawn?.has(segment)));

    if (fresh.size > 0) drawing.current = true;

    return fresh;
  };

  const gutterSignature = st.rows
    .map((title) => {
      const graph = st.rowMeta.get(title)?.graph;

      return graph ? `${title}=${segmentsOf(graph).join(",")}` : title;
    })
    .join("|");

  useEffect(() => {
    const snapshot = st.rows.map((title) => [title, st.rowMeta.get(title)?.graph] as const);
    const wasDrawing = drawing.current;

    const timer = setTimeout(() => {
      drawnSegments.current = new Map(
        snapshot.flatMap(([title, graph]) =>
          graph ? [[title, new Set<string>(segmentsOf(graph))] as const] : [],
        ),
      );

      if (wasDrawing) settle();
    }, 700);

    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gutterSignature]);

  const foldFamily = (title: string) => {
    if (!stillMotion && "startViewTransition" in document) {
      document.startViewTransition(() => flushSync(() => st.toggleFamily(title)));

      return;
    }

    st.toggleFamily(title);
  };

  const traceFromCrumb = (title: string | null) => {
    setTraced(title);

    if (title === null) {
      setGlow((current) => ({ ...current, on: false }));

      return;
    }

    setCrumbBloom((current) => ({ nonce: current.nonce + 1, title }));

    const row = [...(listRef.current?.querySelectorAll<HTMLElement>("li[data-title]") ?? [])].find(
      (entry) => entry.dataset.title === title,
    );

    if (row) setGlow(glowFor(row));
  };

  const closeDeletePrompt = () => {
    if (!deletingDirections) setDeletePrompt(null);
  };

  const confirmDeleteDirections = async () => {
    if (deletePrompt === null || deletingDirections) return;
    const prompt = deletePrompt;
    setDeletingDirections(true);
    setDeletePrompt({ ...prompt, error: null });

    try {
      const count = await st.deleteFromRail(prompt.titles, prompt.scope, prompt.revision);
      setDeletePrompt(null);
      st.notify({
        kind: `delete:${prompt.titles.join("|")}`,
        message:
          prompt.scope === "local"
            ? `Cleared ${count} local ${count === 1 ? "direction" : "directions"}`
            : prompt.titles.length === 1
              ? `${st.displayName(prompt.titles[0] ?? "")} permanently deleted`
              : `${prompt.titles.length} removed directions permanently deleted`,
        tone: "info",
        ttl: TOAST_TTL.plain,
      });
    } catch (error) {
      setDeletePrompt({
        ...prompt,
        error: error instanceof Error ? error.message : "The directions could not be deleted.",
      });
    } finally {
      setDeletingDirections(false);
    }
  };

  const [widgetDrag, setWidgetDrag] = useState<{ x: number; y: number } | null>(null);
  const widgetDragging = widgetDrag !== null;
  const widgetClickSuppressed = useRef(false);
  const draft = useChangeDraft(project, st.previewFor(st.active), viewing);
  const { intent, setIntent, mode, setMode, references, setReferences, sending } = draft;

  const buildEnabled = st.prefs.buildDirections && !viewing;
  const [briefOpen, setBriefOpen] = useState(false);
  const briefing = briefOpen && buildEnabled;
  const [brief, setBrief] = useState("");
  const [briefCount, setBriefCount] = useState(3);
  const [briefLike, setBriefLike] = useState(false);
  const [starting, setStarting] = useState(false);
  const [pending, setPending] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [inFlight, setInFlight] = useState<ReadonlySet<string>>(() => new Set());
  const [dismissedEnding, setDismissedEnding] = useState<string | null>(null);

  const [grid, setGrid] = useState<{ job: string | null; from: string; live?: boolean } | null>(
    null,
  );

  const showBuildStatus =
    buildEnabled ||
    (!viewing && previews.some((p) => p.local && p.note && p.url.startsWith("/?v-")));

  const { jobs, noteJob } = useGeneration(showBuildStatus);
  const slotViews = useMemo(() => slotsByTitle(jobs), [jobs]);
  const runningJob = jobs.find(isRunning) ?? null;
  const cardJob = runningJob ?? lastEnded(jobs);
  const activeSurface = st.active === null ? null : surfaceOf(st.urlFor(st.active));
  const surfaces = useMemo(() => surfacesOf(previews.map((preview) => preview.url)), [previews]);
  const [pickedSurface, setPickedSurface] = useState<string | null>(null);

  const briefSurface =
    pickedSurface !== null && surfaces.includes(pickedSurface)
      ? pickedSurface
      : (activeSurface ?? (surfaces.length === 1 ? (surfaces[0] ?? null) : null));

  useEffect(() => {
    const field = requestRef.current;

    if (field === null) return;
    field.style.height = "0px";
    field.style.height = `${Math.min(field.scrollHeight, 96)}px`;
  }, [intent, brief, briefing, st.prefs.width]);

  const slotMark = (view: SlotView) => `${view.slot.state}@${view.slot.startedAt ?? ""}`;

  const setMark = (job: GenerationJob) => `${job.state}@${runStartedAt(job)}`;

  const actOnGeneration = (key: string, mark: string, work: () => Promise<void>) => {
    if (inFlight.has(key) || pending.get(key) === mark) return;
    setPending((current) => new Map(current).set(key, mark));
    setInFlight((current) => new Set(current).add(key));
    void work()
      .catch((error) => {
        setPending((current) => new Map([...current].filter(([held]) => held !== key)));
        st.notify({
          kind: "generation",
          message: error instanceof Error ? error.message : String(error),
          tone: "danger",
          ttl: TOAST_TTL.action,
        });
      })
      .finally(() =>
        setInFlight((current) => new Set([...current].filter((held) => held !== key))),
      );
  };

  const generationBusy = (key: string, mark: string) =>
    inFlight.has(key) || pending.get(key) === mark;

  const slotFor = (title: string): SlotView | undefined => {
    const view = slotViews.get(title);

    return view !== undefined && isSlotOf(st.urlFor(title), view) ? view : undefined;
  };

  if (grid !== null && grid.from !== st.active) setGrid(null);

  const onRail = (slot: GenerationSlot) =>
    slotFor(slot.title)?.slot === slot && st.available.includes(slot.title);

  const gridSet =
    grid !== null && grid.from === st.active ? jobs.find((job) => job.id === grid.job) : undefined;

  const hasPage = (slot: GenerationSlot) =>
    slot.state === "ready" ||
    (slot.draft === true && (slot.state === "building" || slot.state === "checking"));

  const titlesFor = (job: GenerationJob, live = false) =>
    job.slots.flatMap((slot) =>
      (live ? hasPage(slot) || slot.writing : slot.state === "ready") && onRail(slot)
        ? [slot.title]
        : [],
    );

  const [errored, setErrored] = useState<Record<string, boolean>>({});
  const [reloadTick, setReloadTick] = useState<Record<string, number>>({});

  const previousMounted = useRef(new Map<string, string>());

  const paneIdentityFor = (title: string) => {
    const view = showBuildStatus ? slotFor(title) : undefined;
    const identity = previewIdentity(title, st.urlFor(title), reloadTick[title] ?? 0);

    return view && !hasPage(view.slot) ? `pending:${identity}` : identity;
  };

  const paneLoaded = (title: string) => {
    const identity = paneIdentityFor(title);

    return previousMounted.current.get(title) === identity && st.isLoaded(title, identity);
  };

  const incoming = gridSet ? titlesFor(gridSet, grid?.live) : [];

  const gridTitles = incoming.filter(
    (title) =>
      slotFor(title)?.slot.writing ||
      !slotFor(title)?.slot.draft ||
      errored[title] ||
      paneLoaded(title),
  );

  const gridding = gridTitles.length >= (grid?.live ? 1 : 2);

  const activeSlot = st.active === null ? undefined : slotFor(st.active);

  const likeTitle =
    !gridding &&
    st.active !== null &&
    activeSurface !== null &&
    (activeSlot === undefined || activeSlot.slot.state === "ready")
      ? st.active
      : null;

  const briefBase = briefLike ? likeTitle : null;
  const buildSurface = briefBase === null ? briefSurface : activeSurface;

  const slotActions = (view: SlotView) => {
    const key = `${view.job.id}:${view.slot.key}`;
    const mark = slotMark(view);
    const { job, slot } = view;

    return {
      acting: generationBusy(key, mark),
      onReplace: () => actOnGeneration(key, mark, () => replaceDirection(job.id, slot.key)),
      onRetry: () => actOnGeneration(key, mark, () => retryDirection(job.id, slot.key)),
      onStop: () => actOnGeneration(key, mark, () => stopGeneration(job.id, slot.key)),
    };
  };

  const generationAction = (job: GenerationJob) => {
    const showing = gridding && gridSet?.id === job.id;

    if (showing && grid?.live) return { label: "Back", run: () => setGrid(null) };

    if (isRunning(job) && !showing && titlesFor(job, true).length > 0) {
      return {
        label: "View build",
        run: () => setGrid({ job: job.id, from: st.active, live: true }),
      };
    }

    const cardWhole = titlesFor(job);
    const first = cardWhole[0];

    if (cardWhole.length >= 2) {
      return {
        label: showing ? "Show one" : `Compare all ${cardWhole.length}`,
        pressed: showing,
        run: () => setGrid(showing ? null : { from: st.active, job: job.id }),
      };
    }

    if (first !== undefined && (gridding || first !== st.active)) {
      return {
        label: `Open ${st.displayName(first)}`,
        run: () => {
          setGrid(null);
          st.setActive(first);
        },
      };
    }

    if (
      !isRunning(job) &&
      job.slots.length === 0 &&
      !briefing &&
      !starting &&
      brief === "" &&
      surfaces.includes(job.surface) &&
      (job.basedOn === null || (job.basedOn === likeTitle && activeSurface === job.surface))
    ) {
      return {
        label: "Edit brief",
        run: () => {
          setBrief(job.brief);
          setBriefCount(job.count);
          setPickedSurface(job.surface);
          setBriefLike(job.basedOn !== null);
          setBriefOpen(true);
          window.requestAnimationFrame(() => requestRef.current?.focus());
        },
      };
    }

    return null;
  };

  const rowSlot = (title: string): RowSlot | null => {
    const view = slotFor(title);

    return view === undefined
      ? null
      : { slot: view.slot, agent: agentName(view.job.agent), ...slotActions(view) };
  };

  useEffect(() => {
    if (cardJob === null || isRunning(cardJob) || cardJob.endedAt === null) return;
    const left = cardJob.endedAt + CARD_KEEP_MS - Date.now();

    if (left <= 0) return;
    const timer = window.setTimeout(() => setDismissedEnding(endingOf(cardJob)), left);

    return () => window.clearTimeout(timer);
  }, [cardJob]);

  const revealedJob = useRef<string | null>(null);
  const plannedHere = useRef<Set<string>>(new Set());

  useEffect(() => {
    for (const job of jobs) if (job.state === "planning") plannedHere.current.add(job.id);
  }, [jobs]);

  useEffect(() => {
    const first = runningJob?.slots[0];

    if (runningJob === null || first === undefined) return;

    if (revealedJob.current === runningJob.id || !plannedHere.current.has(runningJob.id)) return;
    const row = document.querySelector(`li[data-title="${CSS.escape(first.title)}"]`);

    if (row === null) return;
    revealedJob.current = runningJob.id;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    row.scrollIntoView({ behavior: still ? "auto" : "smooth", block: "nearest" });
  }, [runningJob, st.rows]);

  const followedSlot = useRef<{ job: string; key: string; title: string } | null>(null);

  useEffect(() => {
    const found = st.active === null ? undefined : slotViews.get(st.active);

    const view =
      found !== undefined && st.active !== null && isSlotOf(st.urlFor(st.active), found)
        ? found
        : undefined;

    if (view !== undefined) {
      followedSlot.current = { job: view.job.id, key: view.slot.key, title: view.slot.title };

      return;
    }

    const last = followedSlot.current;

    if (last === null || st.active !== last.title) {
      followedSlot.current = null;

      if (st.active !== "" && st.previewFor(st.active) === undefined) {
        st.setActive(st.rows[0] ?? "");
      }

      return;
    }

    const renamed = [...slotViews.values()].find(
      (candidate) => candidate.job.id === last.job && candidate.slot.key === last.key,
    );

    if (renamed === undefined || renamed.slot.title === last.title) return;

    if (st.previewFor(renamed.slot.title) === undefined) return;
    followedSlot.current = { job: last.job, key: renamed.slot.key, title: renamed.slot.title };
    st.setActive(renamed.slot.title);
  }, [slotViews, st, previews]);

  const submitBrief = () => {
    const value = brief.trim();

    if ((value === "" && briefBase === null) || buildSurface === null || starting) return;
    setStarting(true);
    setGrid({ job: null, from: st.active, live: true });
    void startGeneration({
      surface: buildSurface,
      brief: value,
      count: briefCount,
      basedOn: briefBase,
    })
      .then((job) => {
        noteJob(job);
        setGrid((current) => (current?.job === null ? { ...current, job: job.id } : current));
        setBrief("");
        setBriefOpen(false);
        setDismissedEnding(null);
      })
      .catch((error) => {
        setGrid((current) => (current?.job === null ? null : current));
        st.notify({
          kind: "generation",
          message: error instanceof Error ? error.message : String(error),
          tone: "danger",
          ttl: TOAST_TTL.action,
        });
      })
      .finally(() => setStarting(false));
  };

  const referenceFiles = useRef(new Map<string, File>());
  const referenceInputRef = useRef<HTMLInputElement | null>(null);
  const [dropping, setDropping] = useState(false);
  const dropDepth = useRef(0);

  const uploadReferenceDraft = (key: string, file: File) => {
    referenceFiles.current.set(key, file);
    setReferences((current) =>
      current.map((draft) =>
        draft.key === key ? { ...draft, status: "uploading", id: null } : draft,
      ),
    );
    void uploadReference(file)
      .then(({ id }) =>
        setReferences((current) =>
          current.map((draft) => (draft.key === key ? { ...draft, status: "ready", id } : draft)),
        ),
      )
      .catch(() =>
        setReferences((current) =>
          current.map((draft) =>
            draft.key === key ? { ...draft, status: "failed", id: null } : draft,
          ),
        ),
      );
  };

  const attachReferences = (files: readonly File[]) => {
    if (st.active === null || sending) return;
    const { accepted, refused } = admit(references, files);
    const message = refusalMessage(refused);

    if (message !== null) {
      st.notify({ kind: "reference", message, tone: "info", ttl: TOAST_TTL.action });
    }

    if (accepted.length === 0) return;

    const drafts = accepted.map((file): ReferenceDraft => ({
      key: crypto.randomUUID(),
      name: referenceName(file.name),
      type: file.type,
      bytes: file.size,
      url: URL.createObjectURL(file),
      status: "uploading",
      id: null,
    }));

    setReferences((current) => [...current, ...drafts]);
    drafts.forEach((draft, index) => {
      const file = accepted[index];

      if (file !== undefined) uploadReferenceDraft(draft.key, file);
    });
  };

  const removeReference = (key: string) => {
    if (sending) return;
    referenceFiles.current.delete(key);
    const leaving = references.find((draft) => draft.key === key);

    if (leaving !== undefined) URL.revokeObjectURL(leaving.url);
    setReferences((current) => current.filter((draft) => draft.key !== key));
  };

  const retryReference = (key: string) => {
    const file = referenceFiles.current.get(key);

    if (file !== undefined) uploadReferenceDraft(key, file);
  };

  const releaseReferences = () => {
    for (const image of references) {
      referenceFiles.current.delete(image.key);

      if (image.url) URL.revokeObjectURL(image.url);
    }
  };

  const [pickingAgent, setPickingAgent] = useState<string | null>(null);
  const [savingEffort, setSavingEffort] = useState(false);
  const [agentMenuOpen, setAgentMenuOpen] = useState(false);
  const [requestAction, setRequestAction] = useState<"cancel" | "retry" | "dismiss" | null>(null);
  const widgetButtonRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const agentMenuRef = useRef<HTMLDivElement | null>(null);
  const agentTriggerRef = useRef<HTMLButtonElement | null>(null);
  const mcpConnectTriggerRef = useRef<HTMLButtonElement | null>(null);

  const railFooterRef = useRef<HTMLDivElement | null>(null);
  const [railFooterH, setRailFooterH] = useState(RAIL_FOOTER_FALLBACK_H);
  useEffect(() => {
    const node = railFooterRef.current;

    if (node === null || typeof ResizeObserver === "undefined") return;
    const measure = () => setRailFooterH(node.offsetHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);

    return () => observer.disconnect();
  }, []);

  const listRef = useRef<HTMLUListElement | null>(null);
  const searchIndex = st.searchTarget === undefined ? -1 : st.rows.indexOf(st.searchTarget);
  useLayoutEffect(() => {
    if (searchIndex < 0) return;
    listRef.current
      ?.querySelector<HTMLElement>("[data-search-target]")
      ?.scrollIntoView({ block: "nearest" });
  }, [searchIndex, st.searchTarget]);
  const [glow, setGlow] = useState({ height: 0, left: 0, on: false, top: 0 });

  const glowFor = (row: HTMLElement) => ({
    height: row.offsetHeight,
    left: row.querySelector<HTMLElement>('[role="button"]')?.offsetLeft ?? 0,
    on: true,
    top: row.offsetTop,
  });

  useEffect(() => {
    setGlow((current) => (current.on ? { ...current, on: false } : current));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [st.rows.join("|")]);

  const [drag, setDrag] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const dragMeta = useRef<DragMeta | null>(null);

  useEffect(() => {
    dragRef.current = drag;
  }, [drag]);

  useEffect(() => {
    if (!st.focusing) return;
    const field = st.focusing.target === "search" ? searchRef.current : requestRef.current;
    field?.focus();
    field?.select();
  }, [st.focusing]);

  useEffect(() => {
    if (!drag) return;
    const meta = dragMeta.current;

    if (!meta) return;

    const onMove = (event: PointerEvent) => {
      const dy = event.clientY - meta.startY;
      const dx = event.clientX - meta.startX;
      setDrag((current) => {
        if (!current || current.settling) return current;

        if (!current.started) {
          if (Math.abs(dy) <= 4 && Math.abs(dx) <= 4) return { ...current, dy };

          if (Math.abs(dx) > Math.abs(dy)) return null;
          window.getSelection()?.removeAllRanges();
          st.setDragFolded(
            new Set(
              meta.siblings.filter((sibling) => (st.rowMeta.get(sibling)?.descendants ?? 0) > 0),
            ),
          );

          return { ...current, dy: 0, measured: false, started: true };
        }

        if (!current.measured) return current;
        const row = meta.rows[current.from];

        if (!row) return current;
        const [first, last] = current.span ?? [0, meta.rows.length - 1];

        const slotTop = (index: number): number => {
          const slot = meta.rows[index];

          if (!slot) return row.top;

          return index <= current.from ? slot.top : slot.top + slot.height - row.height;
        };

        const low = slotTop(first) - row.top;
        const high = slotTop(last) - row.top;
        const give = row.height;
        const peek = give / 3;
        let bounded = dy;
        let blocked = false;

        if (dy < low) {
          bounded = low + Math.max(-peek, (dy - low) * 0.3);
          blocked = dy < low - give;
        } else if (dy > high) {
          bounded = high + Math.min(peek, (dy - high) * 0.3);
          blocked = dy > high + give;
        }

        bounded = Math.max(meta.minDy, Math.min(meta.maxDy, bounded));
        const wanted = row.top + Math.max(low, Math.min(high, dy));
        let to = current.from;
        let nearest = Infinity;

        for (let index = first; index <= last; index += 1) {
          const distance = Math.abs(slotTop(index) - wanted);

          if (distance < nearest) {
            nearest = distance;
            to = index;
          }
        }

        return { ...current, blocked, dy: bounded, started: true, to };
      });
    };

    const onUp = () => {
      const current = dragRef.current;

      if (!current?.started) {
        setDrag(null);

        return;
      }

      meta.suppressed = true;
      const refused = current.blocked && current.reason !== null;
      const to = refused ? current.from : current.to;
      const start = meta.rows[current.from];
      const slot = meta.rows[to];
      let settle = 0;

      if (start && slot) {
        settle =
          (to <= current.from ? slot.top : slot.top + slot.height - start.height) - start.top;
      }

      setDrag({ ...current, dy: settle, settling: true, to });
      window.setTimeout(() => {
        if (refused) {
          st.notify(refusedDrop(current.title, meta.parent, meta.siblings));
        } else if (to !== current.from) {
          const [, last] = current.span ?? [0, meta.rows.length - 1];

          const before =
            to > current.from
              ? to + 1 <= last
                ? (meta.rows[to + 1]?.title ?? null)
                : null
              : (meta.rows[to]?.title ?? null);

          st.reorderAmong(current.title, before, meta.siblings);
        }

        st.setDragFolded(new Set());
        setDrag(null);
        window.setTimeout(() => {
          meta.suppressed = false;
        }, 0);
      }, 190);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);

    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drag !== null]);

  useLayoutEffect(() => {
    if (!drag?.started || drag.measured) return;
    const meta = dragMeta.current;
    const list = listRef.current;
    const scroller = list?.parentElement;

    if (!meta || !list || !scroller) return;
    const items = [...list.querySelectorAll<HTMLLIElement>("li[data-title]")];

    const rows = items.map((item) => ({
      height: item.offsetHeight,
      mid: item.offsetTop + item.offsetHeight / 2,
      title: item.dataset.title ?? "",
      top: item.offsetTop,
    }));

    const from = rows.findIndex((entry) => entry.title === drag.title);
    const row = rows[from];
    const item = items[from];

    if (!row || !item) return;
    meta.startY -= meta.oldTop - row.top;
    meta.rows = rows;
    const view = scroller.getBoundingClientRect();
    const rect = item.getBoundingClientRect();
    meta.minDy = view.top - rect.top;
    meta.maxDy = view.bottom - rect.bottom;

    const indices = meta.siblings
      .map((sibling) => rows.findIndex((entry) => entry.title === sibling))
      .filter((index) => index !== -1);

    const span: [number, number] | null = indices.length
      ? [Math.min(...indices), Math.max(...indices)]
      : null;

    setDrag((current) =>
      current && !current.measured
        ? { ...current, from, height: row.height, measured: true, span, to: from }
        : current,
    );
  }, [drag?.started, drag?.measured, drag?.title]);

  const refusedDrop = (
    title: string,
    parent: string | null,
    siblings: readonly string[],
  ): Parameters<typeof st.notify>[0] => {
    const name = st.displayName(title);
    const family = parent === null ? null : st.displayName(parent);
    const only = siblings.length < 2;

    return {
      note:
        family === null
          ? `${name} is the only direction at the top level; its variants travel with it.`
          : only
            ? `Nothing to reorder it among. Drag ${family} to move the whole family.`
            : `Where a direction sits comes from what it was based on. Drag ${family} to move the whole family.`,
      kind: "reorder",
      message:
        family === null
          ? "Nothing to reorder"
          : only
            ? `${name} is ${family}'s only variant`
            : `${name} stays under ${family}`,
      tone: "info",
      ttl: TOAST_TTL.action,
    };
  };

  useEffect(() => {
    if (!widgetOpen) return;
    popoverRef.current?.focus();

    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setWidgetOpen(false);
        widgetButtonRef.current?.focus();
      }
    };

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null;

      if (!popoverRef.current?.contains(target) && !widgetButtonRef.current?.contains(target)) {
        setWidgetOpen(false);
      }
    };

    const onWindowBlur = () => setWidgetOpen(false);
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("blur", onWindowBlur);

    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [widgetOpen]);

  const activeFont = FONTS.find((font) => font.key === st.prefs.font) ?? FONTS[0];
  const framed = st.prefs.viewport !== null;
  const FRAME_GUTTER = 48;
  const dragging = drag?.started ?? false;

  const [stillMotion] = useState(
    () =>
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );

  type TrailDrawing = { d: string; height: number; marks: TrailMark[] };

  const [trail, setTrail] = useState<TrailDrawing | null>(null);
  const [leaving, setLeaving] = useState<readonly TrailDrawing[]>([]);
  const traceEdges = litTree.edges;
  const trailKey = `${traceEdges.map((edge) => edge.join(">")).join(",")}|${dragging}|${st.prefs.width}|${gutter}`;

  const replaceTrail = (next: TrailDrawing | null) =>
    setTrail((current) => {
      if (current?.d === next?.d) return current;

      if (current !== null) {
        const going = current;
        setLeaving((rest) => [...rest.filter((entry) => entry.d !== going.d), going]);
        setTimeout(() => setLeaving((rest) => rest.filter((entry) => entry !== going)), 460);
      }

      return next;
    });

  useLayoutEffect(() => {
    const list = listRef.current;

    if (dragging || list === null || traceEdges.length === 0) {
      replaceTrail(null);

      return;
    }

    const measure = () => {
      const box = list.getBoundingClientRect();
      const at = new Map<string, TrailMark>();
      const rows = [...list.querySelectorAll<HTMLElement>("li[data-title]")];

      for (const title of litTree.nodes) {
        const row = rows.find((entry) => entry.dataset.title === title);
        const mark = row?.querySelector("[data-mark]");

        if (!row || !mark) return replaceTrail(null);
        const dot = mark.getBoundingClientRect();
        const radius = Number(mark.getAttribute("r") ?? 0);
        const ring = title === st.active ? 3.75 : 0;
        at.set(title, {
          clear: ring > 0 || radius > 1.5 ? radius + 2 + ring : 0,
          x: dot.left + dot.width / 2 - box.left,
          y: dot.top + dot.height / 2 - row.getBoundingClientRect().top + row.offsetTop,
        });
      }

      const d = traceEdges
        .flatMap(([parent, child]) => {
          const from = at.get(parent);
          const to = at.get(child);

          return from && to ? [trailPath([from, to])] : [];
        })
        .join(" ");

      replaceTrail({ d, height: list.scrollHeight, marks: [...at.values()] });
    };

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(list);

    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dragging, trailKey]);
  const busy = st.resizing || dragging || widgetDragging;

  const [refused, setRefused] = useState<Record<string, FrameRefusal>>({});
  const framesAnyway = useRef(new Set<string>());
  const [split, setSplit] = useState(viewer?.scope === "compare" || st.linkedCompare !== null);

  const [comparePin, setComparePin] = useState<string | null>(
    viewer?.layout.compare ?? st.linkedCompare,
  );

  const viewerStage =
    viewer === undefined ? null : `${viewer.scope}\u0001${viewer.layout.compare ?? ""}`;

  const [seenStage, setSeenStage] = useState(viewerStage);

  if (viewerStage !== seenStage) {
    setSeenStage(viewerStage);

    if (viewer !== undefined) {
      setSplit(viewer.scope === "compare");
      setComparePin(viewer.layout.compare);
    }
  }

  const [continuity] = useState(
    () => !viewing && window.localStorage.getItem("leglas:continuity") !== "off",
  );

  const [visit, setVisit] = useState<{ active: string; previous: string | null }>({
    active: st.active,
    previous: null,
  });

  if (visit.active !== st.active) setVisit({ active: st.active, previous: visit.active });

  if (held && (!st.available.includes(held[0]) || !st.available.includes(held[1]))) setHeld(null);

  const compare = nextCompare({
    active: st.active,
    previous: visit.previous,
    pinned: comparePin,
    parent: st.parentOf(st.active),
    rows: st.available,
  });

  useEffect(() => {
    savePlace(project, { direction: st.active, compare: split ? compare : null });
  }, [project, st.active, split, compare]);

  const compareWith = (title: string) => {
    setGrid(null);
    setComparePin(title);
    setSplit(true);
  };

  const focusPane = (title: string) => {
    const partner = title === st.active ? compare : st.active;
    setVisit({ active: title, previous: partner });
    st.setActive(title);
    setComparePin(partner);
    setSplit(false);
  };

  const showPair = (left: string, right: string) => {
    st.setActive(left);
    compareWith(right);
    setWidgetOpen(false);
  };

  const swapSides =
    continuity && split && !gridding && compare !== null
      ? () => showPair(compare, st.active)
      : null;

  const toggleHold = () => {
    setWidgetOpen(false);

    if (held) {
      setHeld(null);
      setVisit({ active: st.active, previous: null });
      st.notify({
        kind: "pair",
        message: "Comparison released",
        tone: "info",
        ttl: TOAST_TTL.plain,
      });
    } else if (compare !== null) {
      setHeld([st.active, compare]);
      st.notify({
        kind: "pair",
        message: `Holding ${st.displayName(st.active)} and ${st.displayName(compare)}`,
        tone: "info",
        ttl: TOAST_TTL.plain,
      });
    }
  };

  const returnToPair =
    continuity && held && (!swapSides || held[0] !== st.active || held[1] !== compare)
      ? () => showPair(...held)
      : null;

  useLayoutEffect(() => {
    splitRef.current = () => {
      if (split) focusPane(st.active);
      else if (compare !== null) compareWith(compare);
    };

    pairRef.current = held ? returnToPair : swapSides ? toggleHold : null;
  });

  const pairActions: Command[] = [];

  if (swapSides) pairActions.push({ label: "Swap sides", run: swapSides });

  if (returnToPair)
    pairActions.push({ label: "Return to held pair", detail: "H", run: returnToPair });

  if (held) pairActions.push({ label: "Release comparison pair", run: toggleHold });
  else if (swapSides)
    pairActions.push({ label: "Hold comparison pair", detail: "H", run: toggleHold });

  const previousPanes = paneTitles({ active: st.active, compare, split });
  const visible = gridding ? gridTitles : previousPanes;

  const solo =
    grid?.live && gridSet?.count === 1 && gridSet.slots[0]?.state === "ready"
      ? gridTitles[0]
      : undefined;

  if (solo !== undefined) {
    setGrid(null);
    setSplit(false);
    st.setActive(solo);
  }

  const gridLayout = gridding ? setLayout(visible.length) : { columns: visible.length, rows: 1 };

  useEffect(() => {
    if (grid === null) return;

    const leave = (event: KeyboardEvent) => {
      const nearer =
        document.activeElement instanceof Element &&
        document.activeElement.closest(
          'dialog[open], [role="dialog"], [role="alertdialog"], input, textarea:not([disabled])',
        ) !== null;

      if (event.key === "Escape" && !event.defaultPrevented && !nearer) setGrid(null);
    };

    window.addEventListener("keydown", leave);

    return () => window.removeEventListener("keydown", leave);
  }, [grid]);

  const stagePlace = new Map(visible.map((title, index) => [title, index]));
  const splitting = visible.length > 1;
  const last = visit.previous;
  const wanted = new Set(visible);

  if (!viewing) {
    if (grid?.live) for (const title of incoming) wanted.add(title);

    if (gridding && grid?.live) {
      for (const title of previousPanes) {
        if (previousMounted.current.get(title) === paneIdentityFor(title)) wanted.add(title);
      }
    }

    if (held) for (const title of held) wanted.add(title);

    if (
      continuity &&
      !st.nested &&
      !splitting &&
      !held &&
      last !== null &&
      st.available.includes(last) &&
      st.urlFor(last).startsWith("/") &&
      previousMounted.current.get(last) === paneIdentityFor(last)
    )
      wanted.add(last);
  }

  const mounted = [...new Set([...previousMounted.current.keys(), ...wanted])].filter((title) =>
    wanted.has(title),
  );

  const branchesOnStage = visible
    .filter((title) => st.branchState(title)?.status === "idle")
    .join("\u0001");

  useEffect(() => {
    for (const title of branchesOnStage.split("\u0001").filter(Boolean)) st.startBranch(title);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [branchesOnStage]);

  const mountedIdentities = new Map(mounted.map((title) => [title, paneIdentityFor(title)]));
  const mountedIdentityKey = [...mountedIdentities.values()].join("\u0001");
  const currentPaneIdentities = useRef(mountedIdentities);
  currentPaneIdentities.current = mountedIdentities;

  useLayoutEffect(() => {
    const previous = previousMounted.current;

    const changed = [...mountedIdentities].filter(
      ([title, identity]) => previous.get(title) !== identity,
    );

    for (const [title] of changed) st.resetLoaded(title);

    if (changed.some(([title]) => errored[title])) {
      setErrored((current) => {
        const next = { ...current };

        for (const [title] of changed) next[title] = false;

        return next;
      });
    }

    if (changed.some(([title]) => refused[title] !== undefined)) {
      const stale = new Set(changed.map(([title]) => title));

      setRefused((current) =>
        Object.fromEntries(Object.entries(current).filter(([title]) => !stale.has(title))),
      );
    }

    previousMounted.current = new Map(mountedIdentities);
  }, [mountedIdentityKey]);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const stageWatch = useRef<ResizeObserver | null>(null);
  const [stage, setStage] = useState({ height: 0, width: 0 });

  const attachStage = useCallback((node: HTMLDivElement | null) => {
    stageRef.current = node;
    stageWatch.current?.disconnect();

    if (node === null) return;
    const first = node.getBoundingClientRect();
    setStage({ height: first.height, width: first.width });

    const observer = new ResizeObserver(([entry]) => {
      const box = entry?.contentRect;

      if (box) setStage({ height: box.height, width: box.width });
    });

    observer.observe(node);
    stageWatch.current = observer;
  }, []);

  const {
    boxHeight,
    boxWidth,
    designWidth,
    frameHeight,
    scale: paneScale,
    scaling,
  } = paneGeometry({
    gutter: FRAME_GUTTER,
    panes: gridLayout.columns,
    rows: gridLayout.rows,
    inset: gridding ? GRID_INSET : 0,
    scaleSplit: gridding || st.prefs.scaleSplit,
    stageHeight: stage.height,
    stageWidth: stage.width,
    viewport: st.prefs.viewport,
  });

  const drawnWidth =
    st.prefs.viewport !== null
      ? Math.round(st.prefs.viewport)
      : stage.width <= 0
        ? null
        : Math.round(splitting && !scaling ? (stage.width - 1) / 2 : stage.width);

  const widgetAnchor = widgetDrag
    ? (() => {
        const { x, y } = dragAnchor(widgetDrag);

        return { bottom: "auto", left: x, right: "auto", top: y } as const;
      })()
    : undefined;

  const onWidgetPointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    const stage = stageRef.current?.getBoundingClientRect();

    if (!stage) return;
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    widgetClickSuppressed.current = false;
    const origin = { x: event.clientX, y: event.clientY };
    let moved = false;

    const onMove = (move: PointerEvent) => {
      if (!moved && !isDrag(origin, { x: move.clientX, y: move.clientY })) return;
      moved = true;
      setWidgetDrag(
        clampWidget(
          { x: move.clientX - stage.left, y: move.clientY - stage.top },
          { width: stage.width, height: stage.height },
        ),
      );
    };

    const onUp = (up: PointerEvent) => {
      if (handle.hasPointerCapture(up.pointerId)) handle.releasePointerCapture(up.pointerId);
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onUp);
      setWidgetDrag(null);

      if (!moved) return;
      widgetClickSuppressed.current = true;

      const { corner } = nearestCorner(
        { x: up.clientX - stage.left, y: up.clientY - stage.top },
        { width: stage.width, height: stage.height },
      );

      st.setPrefs((current) => ({ ...current, corner }));
      setWidgetOpen(false);
    };

    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onUp);
  };

  const [health, setHealth] = useState<HealthState>(INITIAL_HEALTH);
  const appPanes = new Set(previews.filter(needsDevServer).map((preview) => preview.title));
  const needsApp = appPanes.size > 0;

  const [requestSnapshot, setRequestSnapshot] = useState<{
    requests: RequestStatus[];
    agent: AgentStatus;
  }>({ requests: [], agent: IDLE_AGENT });

  const [notes, setNotes] = useState<Annotation[]>([]);
  const [annotating, setAnnotating] = useState(false);
  const [agentState, setAgentState] = useState<AgentsPayload>(EMPTY_AGENTS);
  const [agentsTick, refreshAgents] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    if (viewing) return;
    let cancelled = false;
    void readAgents(agentsTick > 0)
      .then((payload) => {
        if (cancelled) return;
        setAgentState((current) =>
          JSON.stringify(current) === JSON.stringify(payload) ? current : payload,
        );
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [agentsTick, viewing]);
  const [requestsTick, bumpRequests] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    if (viewing) return;
    let cancelled = false;

    const poll = async (signal: AbortSignal) => {
      const signalled: NoteFetcher = (input, init) => fetch(input, { ...init, signal });
      await fetch("/leglas/api/requests", { signal })
        .then((response) => readJson<{ requests: RequestStatus[]; agent?: AgentStatus }>(response))
        .then((payload) => {
          if (cancelled) return;

          const next = {
            requests: payload.requests,
            agent: payload.agent ?? IDLE_AGENT,
          };

          setRequestSnapshot((current) =>
            JSON.stringify(current) === JSON.stringify(next) ? current : next,
          );
        })
        .finally(async () => {
          const fresh = await readNotes(signalled);

          if (cancelled) return;
          setNotes((current) =>
            JSON.stringify(current) === JSON.stringify(fresh) ? current : fresh,
          );
        });
    };

    const stop = startPoll(poll, {
      everyMs: FALLBACK_MS,
      keepNudgeOnFailure: true,
      subscribe: (run) => liveConnection().on("requests", run),
    });

    return () => {
      cancelled = true;
      stop();
    };
  }, [requestsTick, viewing]);
  const chip = composerAgent(agentState.choice, agentState.agents, agentState.customRun);

  const briefAgent =
    chip.kind === "chosen" && (chip.id === "claude" || chip.id === "codex") ? chip.id : null;

  const briefAgentName = briefAgent === null ? "Claude or Codex" : agentName(briefAgent);

  const briefReason =
    briefAgent === null
      ? "Building directions runs on Claude or Codex."
      : runningJob !== null
        ? "A set is being built. Wait for it, or stop it."
        : buildSurface === null
          ? "Pick a direction on the surface first."
          : null;

  const lastWarmAsk = useRef(0);

  const warmChosenAgent = () => {
    if (chip.kind !== "chosen") return;
    const now = Date.now();

    if (now - lastWarmAsk.current < WARM_THROTTLE_MS) return;
    lastWarmAsk.current = now;
    void warmAgent().catch(() => {});
  };

  const selectedAgent =
    chip.kind === "chosen"
      ? agentState.agents.find((agent) => agent.id === chip.id && agent.available)
      : undefined;

  const selectedEffort =
    agentState.effort !== null && selectedAgent?.efforts.includes(agentState.effort)
      ? agentState.effort
      : null;

  const activeNotes = st.active === null ? [] : notes.filter((note) => note.title === st.active);

  const activeOrigin = (() => {
    const origin = provenanceOf(st.active === null ? undefined : st.previewFor(st.active));

    if (origin === null) return null;

    return provenanceLine(
      origin.basedOn === null ? null : st.displayName(origin.basedOn),
      origin.askedFor,
    );
  })();

  const activeChain = st.active === "" ? [] : st.ancestryOf(st.active);

  const chosenSignedOut =
    chip.kind === "chosen" &&
    agentState.agents.some((agent) => agent.id === chip.id && agent.auth === "signed-out");

  const card = requestCard(
    requestSnapshot.requests,
    requestSnapshot.agent,
    chip.kind === "chosen" || requestSnapshot.agent.attached,
  );

  useEffect(() => {
    if (chip.kind === "none") setAgentMenuOpen(false);
  }, [chip.kind]);
  useEffect(() => {
    if (!agentMenuOpen) return;
    agentMenuRef.current?.focus();

    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setAgentMenuOpen(false);
        agentTriggerRef.current?.focus();
      }
    };

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null;

      if (!agentMenuRef.current?.contains(target) && !agentTriggerRef.current?.contains(target)) {
        setAgentMenuOpen(false);
      }
    };

    const onWindowBlur = () => setAgentMenuOpen(false);
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("blur", onWindowBlur);

    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [agentMenuOpen]);

  const pickAgent = (agent: string) => {
    if (pickingAgent !== null || savingEffort) return;
    const name = agentState.agents.find((option) => option.id === agent)?.name ?? "Agent";
    setPickingAgent(agent);
    void chooseAgent(agent)
      .then(() => {
        refreshAgents();
        setAgentMenuOpen(false);
      })
      .catch(async () => {
        try {
          const current = await readAgents(true);
          setAgentState(current);

          if (current.choice === agent) {
            setAgentMenuOpen(false);

            return;
          }
        } catch {}

        st.notify({
          kind: "agent-choice",
          message: `${name} wasn’t selected. Try again.`,
          tone: "danger",
          ttl: TOAST_TTL.action,
        });
      })
      .finally(() => setPickingAgent(null));
  };

  const pickEffort = (effort: AgentEffort | null) => {
    if (selectedAgent === undefined || savingEffort || pickingAgent !== null) return;
    const previous = agentState.effort;
    setSavingEffort(true);
    setAgentState((current) => ({ ...current, effort }));
    void chooseAgentEffort(selectedAgent.id, effort)
      .then(() => refreshAgents())
      .catch(() => {
        setAgentState((current) => ({ ...current, effort: previous }));
        st.notify({
          kind: "agent-choice",
          message: "Effort could not be saved. Agent settings did not change.",
          tone: "danger",
          ttl: TOAST_TTL.action,
        });
      })
      .finally(() => setSavingEffort(false));
  };

  const cancelRequest = (id: string | null) => {
    if (requestAction !== null) return;
    setRequestAction("cancel");
    void cancelAgentRun(id)
      .then(() => bumpRequests())
      .catch(() => {
        st.notify({
          kind: "agent-cancel",
          message: "Leglas could not stop that run.",
          tone: "danger",
          ttl: TOAST_TTL.action,
        });
      })
      .finally(() => setRequestAction(null));
  };

  const retryRequest = (id: string) => {
    if (requestAction !== null) return;
    setRequestAction("retry");
    void retryFailedRequest(id)
      .then(() => bumpRequests())
      .catch(() => {
        st.notify({
          kind: "agent-retry",
          message: "That change could not be retried.",
          tone: "danger",
          ttl: TOAST_TTL.action,
        });
      })
      .finally(() => setRequestAction(null));
  };

  const dismissRequest = (id: string) => {
    if (requestAction !== null) return;
    setRequestAction("dismiss");
    void dismissFailedRequest(id)
      .then(() => bumpRequests())
      .catch(() => {
        st.notify({
          kind: "agent-dismiss",
          message: "That change could not be dismissed.",
          tone: "danger",
          ttl: TOAST_TTL.action,
        });
      })
      .finally(() => setRequestAction(null));
  };

  useEffect(() => {
    let cancelled = false;

    const poll = (signal: AbortSignal) =>
      fetch("/leglas/api/health", { signal })
        .then((response) => readJson<{ reachable: boolean }>(response))
        .then(({ reachable }) => {
          if (!cancelled) setHealth((current) => nextHealthState(current, reachable));
        });

    const stop = startPoll(poll, {
      everyMs: FALLBACK_MS,
      subscribe: (run) => liveConnection().on("health", run),
    });

    return () => {
      cancelled = true;
      stop();
    };
  }, []);

  useEffect(() => {
    if (!health.reachable || !health.wasDown) return;
    setErrored((current) => {
      const next = { ...current };

      for (const title of Object.keys(next)) {
        if (appPanes.has(title)) next[title] = false;
      }

      return next;
    });
    setReloadTick((current) => {
      const next = { ...current };

      for (const title of appPanes) {
        next[title] = (next[title] ?? 0) + 1;
      }

      return next;
    });
    setHealth((current) => ({ ...current, wasDown: false }));
  }, [health.reachable, health.wasDown]);

  const [scans, setScans] = useState<Record<string, PreviewScan>>({});

  const [pageVisible, setPageVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const onChange = () => setPageVisible(!document.hidden);
    document.addEventListener("visibilitychange", onChange);

    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);

  const scanIdentities = new Map(
    previews.map((preview) => [preview.title, paneIdentityFor(preview.title)]),
  );

  const scanIdentityKey = [...scanIdentities]
    .map(([title, identity]) => `${title}${identity}`)
    .join("");

  const previousScanPanes = useRef(new Map<string, string>());
  useLayoutEffect(() => {
    const changed = replacedPanes(previousScanPanes.current, scanIdentities);

    if (changed.length > 0) setScans((current) => forgetScans(current, changed));
    previousScanPanes.current = new Map(scanIdentities);
  }, [scanIdentityKey]);

  const applyOverlayPref = (frame: HTMLIFrameElement, hide: boolean) => {
    let doc: Document | null = null;

    try {
      doc = frame.contentDocument;
    } catch {
      return;
    }

    if (!doc?.head) return;
    const owner = doc;

    const ID = "leglas-hide-dev-overlays";

    const put = (find: Document | ShadowRoot, into: Node, css: string) => {
      const existing = find.getElementById(ID);

      if (!hide) {
        existing?.remove();

        return;
      }

      if (existing) return;
      const style = owner.createElement("style");
      style.id = ID;
      style.textContent = css;
      into.appendChild(style);
    };

    put(doc, doc.head, BADGE_CSS);

    for (const portal of doc.querySelectorAll("nextjs-portal")) {
      const root = portal.shadowRoot;

      if (root) put(root, root, NEXT_BADGE_CSS);
    }
  };

  useEffect(() => {
    for (const frame of document.querySelectorAll("iframe")) {
      applyOverlayPref(frame, !st.prefs.showDevOverlays);
    }
  });

  const readRendered = (frame: HTMLIFrameElement): string | null | undefined => {
    let doc: Document | null = null;

    try {
      doc = frame.contentDocument;
    } catch {
      return undefined;
    }

    if (!doc?.body) return undefined;

    const tags = [...doc.body.querySelectorAll("*")]
      .slice(0, 400)
      .map((element) => element.tagName);

    const view = doc.defaultView;

    const paint = view
      ? paintSample<Element>(doc.body, (element) => {
          const style = view.getComputedStyle(element);

          return {
            backgroundColor: style.backgroundColor,
            backgroundImage: style.backgroundImage,
            color: style.color,
          };
        })
      : [];

    const visual = view
      ? visualSample<Element>(doc.body, (element, pseudo) => view.getComputedStyle(element, pseudo))
      : [];

    return renderedSignature(doc.body.innerText ?? "", tags, paint, visual);
  };

  const scheduleRenderedRead = (
    frame: HTMLIFrameElement,
    onRead: (signature: string | null | undefined) => void,
  ) => {
    let fonts: FontFaceSet | undefined;

    try {
      fonts = frame.contentDocument?.fonts;
    } catch {}

    const fontDeadline = new Promise<void>((resolve) => window.setTimeout(resolve, 900));

    const fontsReady =
      fonts?.status === "loading"
        ? Promise.race([fonts.ready.then(() => undefined), fontDeadline])
        : Promise.resolve();

    void fontsReady.then(() => {
      const run = () => {
        applyOverlayPref(frame, !st.prefs.showDevOverlays);
        onRead(readRendered(frame));
      };

      if (typeof window.requestIdleCallback !== "undefined") {
        window.requestIdleCallback(run, { timeout: 1_200 });
      } else {
        window.setTimeout(run, 0);
      }
    });
  };

  const readyDocuments = useRef(new WeakSet<Document>());

  const markPreviewReady = (title: string, identity: string, frame: HTMLIFrameElement) => {
    if (currentPaneIdentities.current.get(title) !== identity) return;

    const src = st.urlFor(title);

    if (!src.startsWith("/") && !framesAnyway.current.has(src)) {
      void frameRefusal(title).then((refusal) => {
        if (currentPaneIdentities.current.get(title) !== identity) return;

        if (refusal !== null) setRefused((current) => ({ ...current, [title]: refusal }));
        settleReady(title, identity, frame);
      });

      return;
    }

    settleReady(title, identity, frame);
  };

  const settleReady = (title: string, identity: string, frame: HTMLIFrameElement) => {
    st.markLoaded(title, identity);
    setErrored((current) => (current[title] ? { ...current, [title]: false } : current));

    applyOverlayPref(frame, !st.prefs.showDevOverlays);

    let doc: Document | null = null;

    try {
      doc = frame.contentDocument;
    } catch {}

    if (doc === null || readyDocuments.current.has(doc)) return;
    readyDocuments.current.add(doc);
  };

  const markPreviewReadyRef = useRef(markPreviewReady);
  markPreviewReadyRef.current = markPreviewReady;

  useEffect(() => {
    const onPreviewMessage = (event: MessageEvent<unknown>) => {
      if (event.origin !== window.location.origin) return;
      const signal = previewMessageSignal(event.data);

      if (signal === null) return;

      const frame = previewFrameForSource(
        document.querySelectorAll<HTMLIFrameElement>("iframe[data-preview]"),
        event.source,
      );

      const title = frame?.dataset.preview;
      const identity = frame?.dataset.previewIdentity;

      if (frame === null || title === undefined || identity === undefined) return;

      if (signal === "ready") {
        markPreviewReadyRef.current(title, identity, frame);
      } else {
        setErrored((current) => ({ ...current, [title]: true }));
      }
    };

    window.addEventListener("message", onPreviewMessage);

    return () => window.removeEventListener("message", onPreviewMessage);
  }, []);

  const scannable =
    scanPreviews && !viewing
      ? health.reachable
        ? previews
        : previews.filter((preview) => !needsDevServer(preview))
      : [];

  const changingTitles = changingRequestTitles(requestSnapshot.requests);
  const changingTitlesKey = changingTitles.toSorted().join("\u0000");
  const scanBlocked = requestSnapshot.agent.running || changingTitles.length > 0;
  const workingTitles = workingRequestTitles(requestSnapshot.requests);
  const notesSent = notesAwaitingChange(requestSnapshot.requests);

  useEffect(() => {
    if (changingTitles.length === 0) return;
    setScans((current) => forgetScans(current, changingTitles));
  }, [changingTitlesKey]);

  const navigation = JSON.stringify(visible);
  const [quiet, setQuiet] = useState({ navigation, ready: true });

  if (quiet.navigation !== navigation) setQuiet({ navigation, ready: false });
  useEffect(() => {
    if (quiet.ready) return;
    const timer = window.setTimeout(() => setQuiet({ navigation, ready: true }), 350);

    return () => window.clearTimeout(timer);
  }, [navigation, quiet.ready]);
  const visibleReady = quiet.ready && visible.every((title) => paneLoaded(title));
  const scansForDisplay = changingTitles.length > 0 ? forgetScans(scans, changingTitles) : scans;
  const signatures = scanSignatures(previews, scansForDisplay);
  const twins = twinsOf(signatures);

  const scanningPreview =
    !scanBlocked && visibleReady && pageVisible
      ? (scanQueue(scannable, scansForDisplay)[0] ?? null)
      : null;

  const scanning = scanningPreview?.title ?? null;

  const scanKey =
    scanningPreview === null ? null : `${scanningPreview.title}\u0000${scanningPreview.url}`;

  const activeScan = useRef(scanKey);
  activeScan.current = scanKey;
  const activeScanFrame = useRef<HTMLIFrameElement | null>(null);

  const currentPreviewUrls = useRef(
    new Map(previews.map((preview) => [preview.title, preview.url])),
  );

  currentPreviewUrls.current = new Map(previews.map((preview) => [preview.title, preview.url]));

  const finishScan = (preview: Preview, outcome: PreviewScanOutcome, frame: HTMLIFrameElement) => {
    const expected = `${preview.title}\u0000${preview.url}`;

    if (activeScan.current !== expected) return;

    if (activeScanFrame.current !== frame) return;

    if (currentPreviewUrls.current.get(preview.title) !== preview.url) return;
    setScans((current) => recordScan(current, preview, outcome));
  };

  useEffect(() => {
    if (scanningPreview === null) return;
    const frame = activeScanFrame.current;

    if (frame === null) return;

    const timer = window.setTimeout(() => {
      finishScan(scanningPreview, { status: "failed" }, frame);
    }, LOAD_TIMEOUT_MS);

    return () => clearTimeout(timer);
  }, [scanKey]);

  const onScanLoad = (preview: Preview, frame: HTMLIFrameElement) => {
    if (!previewFrameIsReady(frame)) return;
    applyOverlayPref(frame, !st.prefs.showDevOverlays);
    window.setTimeout(() => {
      const expected = `${preview.title}\u0000${preview.url}`;

      if (activeScan.current !== expected) return;
      scheduleRenderedRead(frame, (signature) => {
        finishScan(
          preview,
          signature === undefined ? { status: "failed" } : { status: "complete", signature },
          frame,
        );
      });
    }, 600);
  };

  useEffect(() => {
    const stopWatching: Array<() => void> = [];

    for (const title of mounted) {
      const identity = mountedIdentities.get(title) ?? paneIdentityFor(title);

      if (st.isLoaded(title, identity) || errored[title]) continue;

      const frame = document.querySelector<HTMLIFrameElement>(
        `iframe[data-preview="${CSS.escape(title)}"]`,
      );

      if (frame === null) continue;

      const timeoutMs = health.reachable || !appPanes.has(title) ? LOAD_TIMEOUT_MS : 0;
      stopWatching.push(
        watchPreviewFrame({
          frame,
          onFailure: () => setErrored((current) => ({ ...current, [title]: true })),
          onReady: () => markPreviewReady(title, identity, frame),
          sameOrigin: st.urlFor(title).startsWith("/"),
          timeoutMs,
        }),
      );
    }

    return () => {
      for (const stop of stopWatching) stop();
    };
  }, [mountedIdentityKey, st.loaded, errored, health.reachable]);

  const reloadPane = (title: string) => {
    setErrored((current) => ({ ...current, [title]: false }));
    st.resetLoaded(title);
    setReloadTick((current) => ({ ...current, [title]: (current[title] ?? 0) + 1 }));
  };

  const onRowPointerDown =
    (title: string, index: number) => (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;

      if (viewing || st.renaming || st.query.trim() || st.rows.length < 2) return;

      if (event.target instanceof Element && event.target.closest("button, [data-selectable]"))
        return;
      const list = listRef.current;
      const scroller = list?.parentElement;

      if (!list || !scroller) return;
      const items = [...list.querySelectorAll<HTMLLIElement>("li[data-title]")];

      const rows = items.map((item) => ({
        height: item.offsetHeight,
        mid: item.offsetTop + item.offsetHeight / 2,
        title: item.dataset.title ?? "",
        top: item.offsetTop,
      }));

      const view = scroller.getBoundingClientRect();
      const rowRect = items[index]?.getBoundingClientRect();
      const parent = st.railParents.get(title) ?? null;
      const siblings = parent === null ? st.railRoots : (st.railChildren.get(parent) ?? [title]);

      const reason =
        siblings.length < 2
          ? parent === null
            ? "Nothing to reorder"
            : `${st.displayName(parent)}'s only variant`
          : parent === null
            ? null
            : `Stays under ${st.displayName(parent)}`;

      dragMeta.current = {
        maxDy: rowRect ? view.bottom - rowRect.bottom : 0,
        minDy: rowRect ? view.top - rowRect.top : 0,
        oldTop: rows[index]?.top ?? 0,
        parent,
        rows,
        siblings,
        startX: event.clientX,
        startY: event.clientY,
        suppressed: false,
      };
      const first = rows[0];
      const second = rows[1];
      setDrag({
        blocked: false,
        dy: 0,
        from: index,
        gap: first && second ? second.top - first.top - first.height : 0,
        height: rows[index]?.height ?? 0,
        measured: true,
        reason,
        span: null,
        title,
        settling: false,
        started: false,
        to: index,
      });
    };

  const shiftFor = (index: number): number => {
    if (!drag?.started) return 0;
    const pitch = drag.height + drag.gap;

    if (index < drag.from && index >= drag.to) return pitch;

    if (index > drag.from && index <= drag.to) return -pitch;

    return 0;
  };

  const stopAnnotating = useCallback(() => setAnnotating(false), []);

  const keepNote = (title: string, anchor: Anchor, text: string): Promise<boolean> => {
    warmChosenAgent();

    return addNote(title, text, anchor)
      .then(() => {
        bumpRequests();

        return true;
      })
      .catch(() => {
        st.notify({
          kind: "request",
          message: "That annotation could not be kept.",
          tone: "danger",
          ttl: TOAST_TTL.action,
        });

        return false;
      });
  };

  const reviseNote = (id: string, text: string): Promise<boolean> =>
    updateNote(id, text)
      .then(() => {
        bumpRequests();

        return true;
      })
      .catch(() => {
        st.notify({
          kind: "request",
          message: "That annotation could not be changed.",
          tone: "danger",
          ttl: TOAST_TTL.action,
        });

        return false;
      });

  const forgetNote = (id: string) => {
    void deleteNotes([id])
      .then(() => bumpRequests())
      .catch(() => {});
  };

  const openAlone = (title: string) => {
    window.open(st.urlFor(title), "_blank", "noopener,noreferrer");
  };

  const canCompare = (title: string) => {
    const view = showBuildStatus ? slotFor(title) : undefined;

    return title !== st.active && (view === undefined || view.slot.state === "ready");
  };

  const firstApp =
    previews.length <= 2 && previews.find((preview) => preview.url === "/" && !preview.branch);

  const firstPair =
    firstApp &&
    previews.length === 2 &&
    previews.some(
      (preview) => preview.local && preview.title !== firstApp.title && !preview.branch,
    );

  const offerDraft =
    previews.length === 1 &&
    mode === "variant" &&
    !intent &&
    !sending &&
    !references.length &&
    !activeNotes.length &&
    card === null;

  const offerPair = firstPair && compare !== null && !errored[compare] && canCompare(compare);

  const showFirstComparison =
    firstApp &&
    continuity &&
    !viewing &&
    (offerDraft || offerPair) &&
    !gridding &&
    !splitting &&
    !briefing &&
    !annotating &&
    !st.query &&
    !st.renaming &&
    !dragging &&
    health.reachable &&
    !errored[st.active] &&
    st.rows.length === previews.length &&
    (activeSlot === undefined || activeSlot.slot.state === "ready");

  const agentPicker = (
    <AgentPicker
      agents={agentState.agents}
      chip={chip}
      chosenSignedOut={chosenSignedOut}
      connectRef={mcpConnectTriggerRef}
      menuRef={agentMenuRef}
      onConnect={() => setMcpConnectOpen(true)}
      onPick={pickAgent}
      onPickEffort={pickEffort}
      onRefresh={refreshAgents}
      open={agentMenuOpen}
      pickingAgent={pickingAgent}
      savingEffort={savingEffort}
      selectedAgent={selectedAgent}
      selectedEffort={selectedEffort}
      setOpen={setAgentMenuOpen}
      triggerRef={agentTriggerRef}
    />
  );

  return (
    <main
      className={`flex h-dvh bg-[#1C1C20] text-white antialiased selection:bg-[#E6E8EC] selection:text-[#17181B] ${
        st.resizing ? "cursor-col-resize" : ""
      } ${busy ? "select-none" : ""}`}
      data-leglas-shell=""
      style={{ fontFamily: activeFont.stack }}
    >
      <aside
        className={`relative shrink-0 overflow-hidden border-r border-[#232328] ${
          st.prefs.collapsed ? "" : "shadow-2xl"
        } ${
          st.resizing ? "" : `transition-[width] duration-200 ${EASE} motion-reduce:transition-none`
        }`}
        style={{ width: st.prefs.collapsed ? 48 : st.prefs.width }}
      >
        <div
          className={`flex h-full flex-col transition-opacity duration-150 ${
            st.prefs.collapsed ? "pointer-events-none opacity-0" : "opacity-100"
          }`}
          inert={st.prefs.collapsed}
          style={{ width: st.prefs.width }}
        >
          <RailHeader
            active={st.active}
            briefing={briefing}
            compare={splitting && !gridding ? compare : null}
            displayName={st.displayName}
            notify={st.notify}
            onBuild={
              buildEnabled
                ? () => {
                    setBriefOpen(!briefing);

                    if (!briefing) window.requestAnimationFrame(() => requestRef.current?.focus());
                  }
                : null
            }
            onCollapse={() => st.setPrefs((prefs) => ({ ...prefs, collapsed: true }))}
            prefs={st.prefs}
            previews={previews}
            viewing={viewing}
          />

          {viewer !== undefined && <ViewerBanner scope={viewer.scope} />}

          <Search
            cap={SEARCH_CAP}
            inputRef={searchRef}
            onCompare={continuity ? compareWith : null}
            canCompare={canCompare}
            st={st}
            onPick={(title) => {
              setGrid(null);
              st.setActive(title);
            }}
          />

          {warnings.length > 0 && (
            <section
              aria-label="Preview warning"
              className="mx-3 mb-1 mt-1 rounded-md border border-amber-400/20 bg-amber-400/[0.07] px-2.5 py-2"
            >
              <p className="text-xs font-medium text-amber-300/90">
                Preview may be from another project
              </p>
              {warnings.map((warning) => (
                <p className="mt-0.5 text-[11px] leading-snug text-[#9CA3AF]" key={warning}>
                  {warning}
                </p>
              ))}
            </section>
          )}

          {needsApp && !health.reachable && (
            <div className="mx-3 mb-1 mt-1 rounded-md border border-amber-400/20 bg-amber-400/[0.07] px-2.5 py-2">
              <p className="text-xs font-medium text-amber-300/90">Dev server not responding</p>
              <p className="mt-0.5 text-[11px] leading-snug text-[#9CA3AF]">
                Anything on screen is from before it stopped. Previews return on their own once it
                is back.
              </p>
            </div>
          )}

          <div
            className="flex-1 overflow-y-auto px-3 py-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            style={{
              WebkitMaskImage: RAIL_FADE,
              maskImage: RAIL_FADE,
            }}
          >
            <span id="compare-target" hidden>
              with {st.displayName(st.active)}
            </span>
            <ul
              className="relative flex flex-col gap-1"
              data-traced={traced ?? ""}
              onPointerLeave={() => {
                setTraced(null);
                setGlow((current) => ({ ...current, on: false }));
              }}
              ref={listRef}
            >
              <div
                aria-hidden
                className={`pointer-events-none absolute right-0 z-0 rounded-md bg-white/[0.06] transition-[transform,height,opacity,left] duration-150 ${EASE} motion-reduce:transition-none`}
                style={{
                  height: glow.height,
                  left: glow.left,
                  opacity: glow.on && !dragging ? 1 : 0,
                  transform: `translateY(${glow.top}px)`,
                }}
              />
              {st.rows.map((title, index) => (
                <RailRow
                  arriving={arriving}
                  comparing={splitting && !gridding && title === compare}
                  crumbBloom={crumbBloom}
                  drag={drag}
                  dragMeta={dragMeta}
                  dragging={dragging}
                  freshFor={freshFor}
                  gutter={gutter}
                  index={index}
                  insets={insets}
                  isActive={gridding && grid?.live ? stagePlace.has(title) : title === st.active}
                  key={title}
                  lit={litSegments?.get(title)}
                  onEnter={(row) => {
                    setTraced(title);
                    setGlow(glowFor(row));
                  }}
                  onFold={() => foldFamily(title)}
                  onOpenAlone={() => openAlone(title)}
                  onPick={() => setGrid(null)}
                  onPointerDown={onRowPointerDown(title, index)}
                  onToggleCompare={() => {
                    if (splitting && !gridding && title === compare) focusPane(st.active);
                    else compareWith(title);
                  }}
                  same={twins[title]}
                  scanning={scanning === title}
                  shiftFor={shiftFor}
                  st={st}
                  tint={tint}
                  title={title}
                  viewing={viewing}
                  slot={showBuildStatus ? rowSlot(title) : null}
                  working={workingTitles.has(title)}
                />
              ))}
              {leaving
                .filter((entry) => entry.d !== trail?.d)
                .map((entry) => (
                  <Trail
                    collapsed={st.prefs.collapsed}
                    d={entry.d}
                    height={entry.height}
                    key={`leaving:${entry.d}`}
                    leaving
                    marks={entry.marks}
                    still={stillMotion}
                    width={gutter}
                  />
                ))}
              {trail !== null && (
                <Trail
                  collapsed={st.prefs.collapsed}
                  d={trail.d}
                  height={trail.height}
                  key={trail.d}
                  marks={trail.marks}
                  still={stillMotion}
                  width={gutter}
                />
              )}
            </ul>

            {showFirstComparison && (
              <FirstComparison
                onCompare={offerPair && compare !== null ? () => compareWith(compare) : null}
                onDraft={(text) => {
                  setIntent(text);
                  requestRef.current?.focus();
                }}
              />
            )}

            {st.rows.length === 0 && (
              <div className="px-3 py-2">
                {st.query.trim() ? (
                  <p className="text-xs leading-relaxed text-[#B5B5BD]">
                    No matching directions. Try a name, tag or part of a note.
                  </p>
                ) : (
                  <p className="text-xs leading-snug text-[#9CA3AF]">
                    {viewing
                      ? "Nothing here was shared."
                      : st.visibleCount === 0 && st.hiddenCount > 0
                        ? "Every direction is removed. Restore one below."
                        : "No directions yet. Add them to leglas.config.ts."}
                  </p>
                )}
              </div>
            )}

            {!viewing && st.hiddenCount > 0 && (
              <div className="mt-1 flex items-center justify-between gap-2">
                <button
                  className="min-w-0 flex-1 rounded px-3 py-1.5 text-left text-[11px] text-[#84848C] transition-colors hover:text-[#D1D5DB]"
                  onClick={() => st.setShowHidden((value) => !value)}
                  type="button"
                >
                  {st.showHidden ? "Hide" : "Show"} removed ({st.hiddenCount})
                </button>
                {st.showHidden ? (
                  <button
                    className="rounded px-3 py-1.5 text-[11px] text-[#9CA3AF] transition-[color,scale] hover:text-red-300 active:scale-[0.96]"
                    onClick={() =>
                      setDeletePrompt({
                        error: null,
                        scope: "removed",
                        titles: [...st.prefs.hidden],
                      })
                    }
                    type="button"
                  >
                    Clear all
                  </button>
                ) : null}
              </div>
            )}

            {!viewing && st.showHidden && (
              <ul className="relative">
                {st.prefs.hidden.filter(st.matches).map((title) => (
                  <li className="group relative" key={title}>
                    <div className="flex items-center justify-between rounded-md px-3 py-2 transition-colors group-hover:bg-white/[0.04]">
                      <span className="truncate text-sm font-medium text-[#9CA3AF]">
                        {st.displayName(title)}
                      </span>
                      <div className="flex shrink-0 items-center gap-3">
                        <button
                          className="rounded text-[11px] text-[#9CA3AF] transition-colors hover:text-white"
                          onClick={() => {
                            st.restore(title);
                            st.notify({
                              kind: `remove:${title}`,
                              message: `${st.displayName(title)} is back in the list`,
                              tone: "success",
                              ttl: TOAST_TTL.plain,
                            });
                          }}
                          type="button"
                        >
                          Restore
                        </button>
                        <button
                          className="rounded text-[11px] text-[#84848C] transition-[color,scale] hover:text-red-300 active:scale-[0.96]"
                          onClick={() =>
                            setDeletePrompt({ error: null, scope: "removed", titles: [title] })
                          }
                          type="button"
                        >
                          Delete
                        </button>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div ref={railFooterRef}>
            {buildEnabled &&
              cardJob !== null &&
              (isRunning(cardJob) ||
                (endingOf(cardJob) !== dismissedEnding &&
                  cardJob.endedAt !== null &&
                  Date.now() - cardJob.endedAt < CARD_KEEP_MS)) && (
                <GenerationCard
                  action={generationAction(cardJob)}
                  issues={cardJob.slots.flatMap((slot) =>
                    (slot.state === "failed" || slot.state === "stopped") && onRail(slot)
                      ? [
                          {
                            slot,
                            name: st.displayName(slot.title),
                            ...slotActions({ job: cardJob, slot }),
                          },
                        ]
                      : [],
                  )}
                  job={cardJob}
                  onDismiss={() => setDismissedEnding(endingOf(cardJob))}
                  onStop={() =>
                    actOnGeneration(`${cardJob.id}:set`, setMark(cardJob), () =>
                      stopGeneration(cardJob.id),
                    )
                  }
                  stopping={generationBusy(`${cardJob.id}:set`, setMark(cardJob))}
                />
              )}
            {!viewing && card !== null && (
              <StatusCard
                action={requestAction}
                card={card}
                onCancel={cancelRequest}
                onDismiss={dismissRequest}
                onRetry={retryRequest}
              />
            )}
            {!viewing && (
              <form
                className="relative px-3 pb-2.5 pt-2"
                onSubmit={(event) => {
                  event.preventDefault();

                  if (briefing) {
                    if (briefReason === null) submitBrief();

                    return;
                  }

                  const value = intent.trim();
                  const title = st.active;

                  if ((!value && activeNotes.length === 0) || !title || sending || gridding) return;
                  const name = st.displayName(title);
                  const blocker = sendBlocker(references);

                  if (blocker !== null) {
                    st.notify({
                      kind: "request",
                      message:
                        blocker === "uploading"
                          ? "Still uploading an image. Try again in a moment."
                          : "One image did not upload. Retry it or remove it, then send.",
                      tone: "info",
                      ttl: TOAST_TTL.action,
                    });

                    return;
                  }

                  const attached = referenceIds(references);

                  type RequestBody = {
                    title: string;
                    intent: string;
                    mode: typeof mode;
                    width?: number;
                    compare?: string;
                    references?: typeof attached;
                  };

                  const body: RequestBody = { title, intent: value, mode };

                  if (drawnWidth !== null) body.width = drawnWidth;

                  if (splitting && compare !== null && compare !== title) body.compare = compare;

                  if (attached.length > 0) body.references = attached;

                  const submission = draft.begin(
                    JSON.stringify([mode, body.compare, activeNotes.map((note) => note.id).sort()]),
                  );

                  if (!submission) return;
                  void fetch("/leglas/api/request", {
                    method: "POST",
                    headers: { "content-type": "application/json", "idempotency-key": submission },
                    body: JSON.stringify(body),
                  })
                    .then((response) =>
                      readJson<{
                        ok: boolean;
                        prompt?: string;
                        duplicate?: boolean;
                        queued?: boolean;
                        replayed?: boolean;
                        error?: string;
                      }>(response),
                    )
                    .then((result) => {
                      if (result.duplicate === true) {
                        draft.finish(submission, false);
                        st.notify({
                          kind: "request",
                          message: `That exact change to ${name} is already queued.`,
                          tone: "info",
                          ttl: TOAST_TTL.action,
                        });

                        return;
                      }

                      if (!result.ok && isString(result.error)) {
                        draft.finish(submission, false);
                        st.notify({
                          kind: "request",
                          message: result.error,
                          tone: "danger",
                          ttl: TOAST_TTL.action,
                        });

                        return;
                      }

                      if (!result.ok) throw new Error("refused");

                      if (result.replayed) {
                        draft.finish(submission, true);
                        releaseReferences();
                        bumpRequests();
                        st.notify({
                          kind: "request",
                          message: `Leglas already received the change to ${name}.`,
                          tone: "success",
                          ttl: TOAST_TTL.plain,
                        });

                        return;
                      }

                      if (!result.prompt) throw new Error("missing prompt");

                      if (result.queued === false) {
                        draft.finish(submission, false);
                        const message = `Could not queue the change to ${name}. Your draft is still here.`;
                        st.notify({
                          kind: "request",
                          message,
                          tone: "danger",
                          ttl: TOAST_TTL.action,
                        });
                        void copyText(result.prompt).then((outcome) =>
                          st.notify({
                            kind: "request",
                            message,
                            note:
                              outcome === "copied"
                                ? "Prompt copied."
                                : "Check the project folder permissions and try again.",
                            tone: "danger",
                            ttl: TOAST_TTL.action,
                          }),
                        );

                        return;
                      }

                      draft.finish(submission, true);
                      releaseReferences();
                      bumpRequests();
                      st.notify({
                        kind: "request",
                        message: `Asked for a change to ${name}.`,
                        tone: "success",
                        ttl: TOAST_TTL.plain,
                      });
                      void copyText(result.prompt).then((outcome) => {
                        st.notify({
                          kind: "request",
                          message:
                            outcome === "copied"
                              ? `Asked for a change to ${name}. Prompt copied.`
                              : `Asked for a change to ${name}. Your browser blocked the clipboard, so read it with npx leglas requests.`,
                          tone: "success",
                          ttl: TOAST_TTL.plain,
                        });
                      });
                    })
                    .catch(() => {
                      draft.finish(submission, false);
                      st.notify({
                        kind: "request",
                        message: `Couldn’t confirm the change to ${name}. Retry this draft to check safely.`,
                        tone: "danger",
                        ttl: TOAST_TTL.action,
                      });
                    });
                }}
              >
                <div
                  className={`rounded-md border bg-[#2E2E2E]/40 transition-colors ${
                    dropping
                      ? "border-[#7C9CFF]/70 ring-1 ring-[#7C9CFF]/40"
                      : "border-[#232328] focus-within:border-[#D1D5DB]/40 focus-within:ring-1 focus-within:ring-[#D1D5DB]/40"
                  }`}
                  onDragEnter={(event) => {
                    if (briefing || !carriesFiles(event.dataTransfer.types)) return;
                    event.preventDefault();
                    dropDepth.current += 1;
                    setDropping(true);
                  }}
                  onDragLeave={(event) => {
                    if (!carriesFiles(event.dataTransfer.types)) return;
                    dropDepth.current = Math.max(0, dropDepth.current - 1);

                    if (dropDepth.current === 0) setDropping(false);
                  }}
                  onDragOver={(event) => {
                    if (briefing || !carriesFiles(event.dataTransfer.types)) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = "copy";
                  }}
                  onDrop={(event) => {
                    if (briefing || !carriesFiles(event.dataTransfer.types)) return;
                    event.preventDefault();
                    dropDepth.current = 0;
                    setDropping(false);
                    attachReferences(Array.from(event.dataTransfer.files));
                  }}
                >
                  {briefing ? (
                    <div className="flex items-center justify-between gap-2 pl-2.5 pr-1 pt-1">
                      {briefBase !== null ? (
                        <span className="min-w-0 truncate text-[10px] font-medium leading-5 text-[#84848C]">
                          Variations of {st.displayName(briefBase)}
                        </span>
                      ) : surfaces.length > 1 && briefSurface !== null ? (
                        <label className="flex items-center gap-1 text-[10px] font-medium leading-5 text-[#84848C]">
                          New
                          <select
                            aria-label="The surface to build directions for"
                            className="rounded bg-white/[0.06] px-1 text-[10px] font-medium text-[#D1D5DB] focus:outline-none focus-visible:ring-1 focus-visible:ring-[#D1D5DB]/60"
                            onChange={(event) => setPickedSurface(event.target.value)}
                            value={briefSurface}
                          >
                            {surfaces.map((surface) => (
                              <option key={surface} value={surface}>
                                {surface}
                              </option>
                            ))}
                          </select>
                          directions
                        </label>
                      ) : (
                        <span className="text-[10px] font-medium leading-5 text-[#84848C]">
                          {briefSurface === null
                            ? "New directions"
                            : `New ${briefSurface} directions`}
                        </span>
                      )}
                      <span className="flex min-w-0 shrink-0 items-center gap-0.5">
                        {likeTitle !== null &&
                          (briefBase !== null || briefSurface === activeSurface) && (
                            <button
                              aria-pressed={briefBase !== null}
                              className={`h-5 max-w-36 truncate rounded px-1.5 text-[10px] font-medium leading-5 transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#D1D5DB]/60 ${
                                briefBase === null
                                  ? "text-[#84848C] hover:bg-white/[0.06] hover:text-[#D1D5DB]"
                                  : "bg-white/[0.08] text-[#E8E8EA] hover:bg-white/[0.12]"
                              }`}
                              disabled={starting}
                              onClick={() => setBriefLike(briefBase === null)}
                              type="button"
                            >
                              More like {st.displayName(likeTitle)}
                            </button>
                          )}
                        <button
                          aria-label="Close the brief"
                          className="flex size-5 items-center justify-center rounded text-[#84848C] transition-colors hover:bg-white/[0.06] hover:text-white"
                          onClick={() => setBriefOpen(false)}
                          type="button"
                        >
                          <svg aria-hidden="true" height="10" viewBox="0 0 16 16" width="10">
                            <path
                              d="m4 4 8 8M12 4l-8 8"
                              stroke="currentColor"
                              strokeLinecap="round"
                              strokeWidth="1.75"
                            />
                          </svg>
                        </button>
                      </span>
                    </div>
                  ) : (
                    <>
                      {(intent ||
                        references.length > 0 ||
                        activeNotes.length > 0 ||
                        draft.unsaved) &&
                        !gridding &&
                        st.active && (
                          <div className="flex items-center gap-2 px-2.5 pt-2 text-[11px]">
                            <span className="min-w-0 flex-1 truncate text-[#B5B5BD]">
                              {sending ? "Sending to" : "For"}{" "}
                              <strong className="font-medium text-[#E8EAED]">
                                {st.displayName(st.active)}
                              </strong>
                            </span>
                            {(intent || references.length > 0) &&
                              st.rows.some((title) => title !== st.active) && (
                                <select
                                  aria-label="Move draft"
                                  className="max-w-28 cursor-pointer rounded bg-transparent text-[#B5B5BD] hover:text-white disabled:opacity-50"
                                  value=""
                                  disabled={
                                    sending ||
                                    references.some((image) => image.status === "uploading")
                                  }
                                  onChange={(event) => {
                                    const target = event.currentTarget.value;

                                    if (!draft.move(st.previewFor(target))) return;
                                    st.setActive(target);
                                    requestRef.current?.focus();
                                  }}
                                >
                                  <option value="" disabled>
                                    Move draft
                                  </option>
                                  {st.rows
                                    .filter((title) => title !== st.active)
                                    .map((title) => {
                                      const busy = draft.occupied(st.previewFor(title));

                                      return (
                                        <option key={title} value={title} disabled={busy}>
                                          {st.displayName(title)}
                                          {busy ? " (has draft)" : ""}
                                        </option>
                                      );
                                    })}
                                </select>
                              )}
                          </div>
                        )}
                      {draft.unsaved && (
                        <p role="alert" className="px-2.5 pt-1 text-xs text-amber-300">
                          Browser storage unavailable. Copy your draft before reloading.
                        </p>
                      )}
                      <ReferenceStrip
                        drafts={references}
                        onRemove={removeReference}
                        onRetry={retryReference}
                      />
                    </>
                  )}
                  <textarea
                    aria-label={
                      briefing
                        ? briefBase !== null
                          ? `Say what the variations of ${st.displayName(briefBase)} should vary, or leave it to ${briefAgentName}`
                          : briefSurface === null
                            ? `Describe the new directions for ${briefAgentName} to build`
                            : `Describe the new ${briefSurface} directions for ${briefAgentName} to build`
                        : gridding
                          ? grid?.live
                            ? "Open a finished direction to make changes"
                            : "Open one of the directions to ask for a change"
                          : st.active
                            ? `Ask your agent to change the ${st.displayName(st.active)} direction`
                            : "Ask your agent to change a direction"
                    }
                    className="block w-full resize-none overflow-y-auto bg-transparent px-2.5 pb-1 pt-2 text-xs leading-4 text-white placeholder:text-[#84848C] focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
                    disabled={briefing ? starting : sending || !st.active || gridding}
                    onChange={(event) => {
                      if (briefing) {
                        setBrief(event.target.value);

                        return;
                      }

                      if (intent === "" && event.target.value !== "") warmChosenAgent();
                      setIntent(event.target.value);
                    }}
                    onFocus={briefing ? undefined : warmChosenAgent}
                    onKeyDown={(event) => {
                      if (briefing && event.key === "Escape") {
                        event.preventDefault();
                        setBriefOpen(false);

                        return;
                      }

                      if (
                        event.key === "Enter" &&
                        !event.shiftKey &&
                        !event.nativeEvent.isComposing
                      ) {
                        event.preventDefault();
                        event.currentTarget.form?.requestSubmit();
                      }
                    }}
                    onPaste={(event) => {
                      if (briefing) return;
                      const files = Array.from(event.clipboardData.files);

                      if (files.length === 0) return;
                      event.preventDefault();
                      attachReferences(files);
                    }}
                    placeholder={
                      briefing
                        ? briefBase !== null
                          ? "What should they vary? Optional"
                          : briefSurface === null
                            ? "Pick a direction on the surface first"
                            : "What should they explore?"
                        : gridding
                          ? grid?.live
                            ? "Open a finished direction to make changes"
                            : "Open one of them to ask for a change"
                          : st.active === null
                            ? "No direction to change yet"
                            : dropping
                              ? "Drop the image here"
                              : references.length > 0 && activeNotes.length === 0
                                ? `Say what to take from the ${
                                    references.length === 1 ? "image" : "images"
                                  }…`
                                : activeNotes.length > 0
                                  ? `Send ${
                                      activeNotes.length === 1
                                        ? "the annotation"
                                        : `${activeNotes.length} annotations`
                                    }, or add words…`
                                  : `Change ${st.displayName(st.active)}…`
                    }
                    ref={requestRef}
                    rows={1}
                    value={briefing ? brief : intent}
                  />
                  {briefing && briefAgent !== null && (
                    <p className="px-2.5 text-[10px] leading-4 text-[#84848C]">
                      Runs on your {briefAgentName} plan. Usually{" "}
                      {briefAgent === "codex" ? "two or three minutes" : "a minute or two"}.
                    </p>
                  )}
                  {briefing ? (
                    <BriefToolbar
                      count={briefCount}
                      onCount={setBriefCount}
                      agent={briefAgentName}
                      picker={briefAgent === null ? agentPicker : null}
                      reason={briefReason}
                      ready={(brief.trim() !== "" || briefBase !== null) && buildSurface !== null}
                      starting={starting}
                    />
                  ) : (
                    <div className="flex items-center justify-end gap-1.5 p-1">
                      <ModeChip
                        mode={mode}
                        onToggle={() => setMode(mode === "variant" ? "replace" : "variant")}
                      />
                      <AttachButton
                        count={references.length}
                        disabled={!st.active || sending || references.length >= REFERENCE_CAP}
                        inputRef={referenceInputRef}
                        onFiles={attachReferences}
                      />
                      <AnnotateButton
                        annotating={annotating}
                        count={activeNotes.length}
                        onToggle={() => (annotating ? stopAnnotating() : setAnnotating(true))}
                      />
                      {agentPicker}
                      <SendButton
                        ready={
                          (intent.trim() !== "" || activeNotes.length > 0) &&
                          Boolean(st.active) &&
                          !sending
                        }
                        sending={sending}
                        target={st.active ? st.displayName(st.active) : null}
                      />
                    </div>
                  )}
                </div>
              </form>
            )}

            {sending ? (
              <div className="px-3 pb-2">
                <p
                  aria-live="polite"
                  className="min-w-0 truncate text-[10px] leading-snug text-[#84848C]"
                >
                  Capturing the design for your agent…
                </p>
              </div>
            ) : activeChain.length > 0 ? (
              <Crumbs
                askedFor={provenanceOf(st.previewFor(st.active))?.askedFor ?? null}
                chain={activeChain}
                displayName={st.displayName}
                onCompare={compareWith}
                onGo={st.setActive}
                onRail={(title) => st.rows.includes(title)}
                onTrace={traceFromCrumb}
                openAsk
                self={st.active}
                tint={tint}
                traced={traced}
              />
            ) : activeOrigin === null ? null : (
              <div className="px-3 pb-2">
                <p
                  className="min-w-0 truncate text-[10px] leading-snug text-[#84848C]"
                  title={activeOrigin}
                >
                  {activeOrigin}
                </p>
              </div>
            )}
            {!st.prefs.showWidget ? (
              <div className="px-3 pb-2">
                <button
                  className="min-w-0 max-w-full truncate rounded text-left text-[10px] leading-snug text-[#84848C] transition-colors hover:text-[#D1D5DB]"
                  onClick={() => setWidgetOpen(true)}
                  type="button"
                >
                  Bring the tools back <kbd className="font-sans text-[#9CA3AF]">T</kbd>
                </button>
              </div>
            ) : !viewing && requestSnapshot.agent.attached && card === null ? (
              <div className="px-3 pb-2">
                <p className="min-w-0 truncate text-[10px] leading-snug text-[#84848C]">
                  Your agent is listening
                </p>
              </div>
            ) : null}
          </div>
        </div>

        <div
          className={`absolute inset-y-0 left-0 z-30 flex w-12 flex-col items-center bg-[#1C1C20] py-3 transition-opacity duration-150 ${
            st.prefs.collapsed ? "opacity-100" : "pointer-events-none opacity-0"
          }`}
          inert={!st.prefs.collapsed}
        >
          <Mark size={24} />
          <Tip
            label={
              <>
                Open directions <kbd className="ml-1 text-[#9CA3AF]">[</kbd>
              </>
            }
            side="right"
          >
            <button
              aria-label="Open the directions panel"
              className="mt-3 flex h-6 w-6 items-center justify-center rounded p-1 text-[#9CA3AF] transition-colors hover:bg-[#2E2E2E] hover:text-white"
              onClick={() => st.setPrefs((prefs) => ({ ...prefs, collapsed: false }))}
              type="button"
            >
              <PIcon d={P.sidebar} size={16} />
            </button>
          </Tip>
        </div>

        {!st.prefs.collapsed && (
          <div
            aria-hidden
            className="group/resize absolute inset-y-0 right-0 z-20 flex w-3 cursor-col-resize touch-none justify-end"
            onPointerDown={st.onHandlePointerDown}
          >
            <span
              className={`h-full transition-all duration-150 ${
                st.resizing
                  ? "w-0.5 bg-[#9CA3AF]"
                  : "w-px bg-[#232328] group-hover/resize:w-0.5 group-hover/resize:bg-[#9CA3AF]"
              }`}
            />
          </div>
        )}
      </aside>

      <span aria-live="polite" className="sr-only" role="status">
        {st.copied === null ? "" : st.copied.kind === "link" ? "Link copied" : "Reference copied"}
      </span>

      <div
        className={`group/stage relative min-w-0 flex-1 ${
          gridding ? "grid gap-px bg-[#232328]" : splitting ? "flex" : "overflow-auto"
        }`}
        ref={attachStage}
        style={
          gridding
            ? {
                gridTemplateColumns: `repeat(${gridLayout.columns}, minmax(0, 1fr))`,
                gridTemplateRows: `repeat(${gridLayout.rows}, minmax(0, 1fr))`,
              }
            : undefined
        }
      >
        {mounted.map((title) => (
          <Pane
            annotate={
              !viewing && annotating && title === st.active ? (
                <AnnotateLayer
                  notes={activeNotes}
                  onExit={stopAnnotating}
                  onForget={forgetNote}
                  onKeep={(anchor, words) => keepNote(title, anchor, words)}
                  onRevise={reviseNote}
                  paneScale={paneScale}
                  scaling={scaling}
                  sent={notesSent}
                  title={title}
                />
              ) : null
            }
            boxHeight={boxHeight}
            boxWidth={boxWidth}
            cover={(() => {
              const view = showBuildStatus ? slotFor(title) : undefined;

              if (view === undefined || hasPage(view.slot) || view.slot.writing) return null;
              const actions = slotActions(view);

              return (
                <GenerationCover
                  acting={actions.acting}
                  name={st.displayName(title)}
                  onReplace={actions.onReplace}
                  onRetry={actions.onRetry}
                  onStop={actions.onStop}
                  slot={view.slot}
                />
              );
            })()}
            branch={st.branchState(title)}
            branchName={st.previewFor(title)?.branch ?? title}
            busy={busy}
            designWidth={designWidth}
            errored={errored[title] === true}
            frameHeight={frameHeight}
            framed={framed}
            fromApp={appPanes.has(title)}
            identity={paneIdentityFor(title)}
            key={title}
            loaded={paneLoaded(title)}
            slot={showBuildStatus ? slotFor(title)?.slot : undefined}
            reveal={gridding && grid?.live === true && stagePlace.has(title)}
            name={st.displayName(title)}
            onError={() => setErrored((current) => ({ ...current, [title]: true }))}
            onReady={(identity, frame) => markPreviewReady(title, identity, frame)}
            onReload={() => reloadPane(title)}
            onShowAnyway={() => {
              framesAnyway.current.add(st.urlFor(title));
              setRefused((current) =>
                Object.fromEntries(Object.entries(current).filter(([key]) => key !== title)),
              );
            }}
            onStartBranch={() => st.startBranch(title)}
            onOpen={
              gridding
                ? () => {
                    setGrid(null);
                    setSplit(false);
                    st.setActive(title);
                  }
                : continuity && splitting && scaling
                  ? () => focusPane(title)
                  : null
            }
            order={stagePlace.get(title) ?? -1}
            paneScale={paneScale}
            refusal={refused[title] ?? null}
            scaling={scaling}
            second={!gridding && title === compare}
            serverUp={health.reachable}
            shown={stagePlace.has(title)}
            splitting={splitting}
            src={st.urlFor(title)}
            title={title}
            viewport={st.prefs.viewport}
          />
        ))}

        {grid?.live &&
          grid.from === st.active &&
          !gridding &&
          (starting || (gridSet && isRunning(gridSet))) && (
            <div className="build-surface is-planning">
              <BuildStatus phase={gridSet?.state === "building" ? "Building" : "Planning"} />
            </div>
          )}
        {swapSides && <SwapSides boxHeight={scaling ? boxHeight : null} onSwap={swapSides} />}

        <div
          className={`absolute z-50 flex gap-2 ${widgetOpen ? "" : "pointer-events-none"} ${
            widgetDrag
              ? "flex-col items-start"
              : {
                  "bottom-right": "bottom-4 right-4 flex-col items-end",
                  "bottom-left": "bottom-4 left-4 flex-col items-start",
                  "top-right": "right-4 top-4 flex-col-reverse items-end",
                  "top-left": "left-4 top-4 flex-col-reverse items-start",
                }[st.prefs.corner]
          }`}
          style={widgetAnchor}
        >
          <ToolsPopover
            applyOverlayPref={applyOverlayPref}
            canClearLocal={st.localTitles.length > 0}
            copied={st.copied?.kind === "reference" && st.copied.title === st.active}
            fontKey={activeFont.key}
            href={st.urlFor(st.active)}
            notify={st.notify}
            onClearLocal={() => {
              setWidgetOpen(false);
              setDeletePrompt({
                error: null,
                scope: "local",
                titles: st.localTitles,
                revision: localDraftRevision,
              });
            }}
            onCopyReference={() => st.copyReference(st.active)}
            onEndSession={
              viewing
                ? undefined
                : () => {
                    setWidgetOpen(false);
                    void session.start();
                  }
            }
            onCommands={() => {
              setWidgetOpen(false);
              setCommandsOpen(true);
            }}
            onShortcuts={() => {
              setWidgetOpen(false);
              setHelpOpen(true);
            }}
            open={widgetOpen}
            pairActions={continuity ? pairActions : []}
            parked={widgetDrag !== null}
            popoverRef={popoverRef}
            prefs={st.prefs}
            setPrefs={st.setPrefs}
            splitting={splitting}
            viewing={viewing}
            viewports={st.viewports}
          />

          {(st.prefs.showWidget || widgetOpen) && (
            <Tip label="Leglas tools">
              <button
                aria-expanded={widgetOpen}
                aria-haspopup="dialog"
                aria-label="Leglas tools"
                className="pointer-events-auto relative flex h-11 w-11 items-center justify-center rounded-full border border-white/10 bg-[#1C1C20] shadow-lg transition-[border-color,transform] duration-150 hover:scale-[1.04] hover:border-white/20 active:scale-[0.95] motion-reduce:transform-none motion-reduce:hover:scale-100 motion-reduce:active:scale-100"
                onClick={() => {
                  if (widgetClickSuppressed.current) {
                    widgetClickSuppressed.current = false;

                    return;
                  }

                  setWidgetOpen((value) => !value);
                }}
                onPointerDown={onWidgetPointerDown}
                ref={widgetButtonRef}
                type="button"
              >
                <Mark size={30} />
                {!paneLoaded(st.active) && (
                  <span className="absolute -right-0.5 -top-0.5 size-2 animate-pulse rounded-full bg-amber-400 motion-reduce:animate-none" />
                )}
              </button>
            </Tip>
          )}
        </div>
      </div>

      <Toasts
        bottom={st.prefs.collapsed ? 12 : railFooterH + 8}
        left={st.prefs.collapsed ? 60 : 12}
        onDismiss={st.dismissToast}
        toasts={st.toasts}
        width={(st.prefs.collapsed ? 320 : st.prefs.width) - 24}
      />

      {scanningPreview !== null && (
        <iframe
          aria-hidden
          className="pointer-events-none fixed border-0"
          key={scanKey ?? undefined}
          onLoad={(event) => onScanLoad(scanningPreview, event.currentTarget)}
          ref={activeScanFrame}
          src={scanningPreview.url}
          style={{
            height: DUPLICATE_VIEWPORT.height,
            left: -2400,
            top: 0,
            width: DUPLICATE_VIEWPORT.width,
          }}
          tabIndex={-1}
          title="Off-stage duplicate scan"
        />
      )}

      {commandsOpen && (
        <Commands
          close={() => setCommandsOpen(false)}
          owner={!viewing}
          commands={[
            ...(compare !== null
              ? [
                  {
                    label: split ? "Show one direction" : "Compare side by side",
                    detail: "C",
                    run: onToggleSplit,
                  },
                ]
              : []),
            ...pairActions,
            ...(!viewing && !held && !swapSides && compare !== null
              ? [{ label: "Hold comparison pair", run: toggleHold }]
              : []),
            { label: "Keyboard shortcuts", detail: "?", run: onToggleHelp },
            { label: "Preview settings", detail: "T", run: onToggleTools },
            ...st.rows.map((title) => ({
              label: "Open " + st.displayName(title),
              detail: "Direction",
              run: () => {
                setGrid(null);
                st.setActive(title);
              },
            })),
          ]}
        />
      )}
      {helpOpen ? (
        <HelpOverlay continuity={continuity} mac={IS_MAC} onClose={closeHelp} viewer={viewing} />
      ) : null}
      {session.check !== null && (
        <EndSessionDialog
          check={session.check}
          onCancel={session.cancel}
          onRetry={() => void session.start()}
          onEnded={onSessionEnded}
          returnFocusRef={st.prefs.showWidget ? widgetButtonRef : searchRef}
        />
      )}

      {mcpConnectOpen ? (
        <McpConnectDialog
          connected={requestSnapshot.agent.attached}
          fallbackFocusRef={chip.kind === "none" ? mcpConnectTriggerRef : agentTriggerRef}
          onClose={() => setMcpConnectOpen(false)}
        />
      ) : null}
      {deletePrompt !== null ? (
        <DeleteDirectionsDialog
          busy={deletingDirections}
          count={deletePrompt.titles.length}
          error={deletePrompt.error}
          fallbackFocusRef={
            deletePrompt.scope === "local" && st.prefs.showWidget ? widgetButtonRef : searchRef
          }
          name={
            deletePrompt.titles.length === 1 ? st.displayName(deletePrompt.titles[0] ?? "") : null
          }
          onCancel={closeDeletePrompt}
          onConfirm={() => void confirmDeleteDirections()}
          scope={deletePrompt.scope}
        />
      ) : null}
    </main>
  );
}
