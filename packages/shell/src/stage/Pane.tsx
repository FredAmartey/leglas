import { useLayoutEffect, useRef, useState } from "react";

import type { GenerationSlot } from "../generation/generation.js";
import { EASE } from "../prefs.js";
import { refusalWords, type FrameRefusal } from "../preview/framing.js";
import { previewFrameIsReady } from "../preview/preview-frame.js";
import type { BranchPreviewState } from "../types.js";
import { BranchOverlay, ErrorOverlay, RefusedOverlay, SkeletonOverlay } from "../ui/kit.js";

import { BuildStatus } from "./BuildStatus.js";
import { WritingPreview } from "./WritingPreview.js";
import { followDraft } from "./draft-motion.js";

const CHIP =
  "rounded-full bg-[#1C1C20]/85 px-2.5 py-1 text-[11px] font-medium text-[#E8E8EA] shadow-lg backdrop-blur";

function PaneOverlay({
  errored,
  fromApp,
  loaded,
  onReload,
  onShowAnyway,
  refusal,
  reveal,
  serverUp,
  src,
}: {
  errored: boolean;
  fromApp: boolean;
  loaded: boolean;
  onReload: () => void;
  onShowAnyway: () => void;
  refusal: FrameRefusal | null;
  reveal: boolean;
  serverUp: boolean;
  src: string;
}) {
  if (errored) {
    return (
      <ErrorOverlay
        onReload={onReload}
        reason={
          serverUp || !fromApp
            ? `${src} didn’t respond.`
            : "Your dev server stopped. This returns on its own once it is back."
        }
      />
    );
  }

  if (refusal !== null) {
    return (
      <RefusedOverlay
        href={src}
        onShowAnyway={onShowAnyway}
        {...refusalWords(refusal, src, window.location.origin)}
      />
    );
  }

  if (reveal) {
    return (
      <div
        aria-hidden="true"
        className={`pointer-events-none absolute inset-0 grid place-items-center bg-[#222226] text-xs text-[#B4B4BF] transition-opacity duration-200 ease-out motion-reduce:transition-none ${loaded ? "opacity-0" : "opacity-100"}`}
      >
        {!loaded && "Opening preview…"}
      </div>
    );
  }

  return <SkeletonOverlay loaded={loaded} />;
}

export function Pane({
  annotate,
  cover = null,
  reveal = false,
  slot,
  onOpen = null,
  boxHeight,
  boxWidth,
  branch,
  branchName,
  busy,
  designWidth,
  errored,
  frameHeight,
  framed,
  fromApp,
  identity,
  loaded,
  name,
  onError,
  onReady,
  onReload,
  onShowAnyway,
  onStartBranch,
  order,
  paneScale,
  refusal,
  scaling,
  second,
  serverUp,
  shown,
  splitting,
  src,
  title,
  viewport,
}: {
  annotate: React.ReactNode;
  cover?: React.ReactNode;
  reveal?: boolean;
  slot: GenerationSlot | undefined;
  onOpen?: (() => void) | null;
  boxHeight: number;
  boxWidth: number;
  branch: BranchPreviewState | null;
  branchName: string;
  busy: boolean;
  designWidth: number;
  errored: boolean;
  frameHeight: number;
  framed: boolean;
  fromApp: boolean;
  identity: string;
  loaded: boolean;
  name: string;
  onError: () => void;
  onReady: (identity: string, frame: HTMLIFrameElement) => void;
  onReload: () => void;
  onShowAnyway: () => void;
  onStartBranch: () => void;
  order: number;
  paneScale: number;
  refusal: FrameRefusal | null;
  scaling: boolean;
  second: boolean;
  serverUp: boolean;
  shown: boolean;
  splitting: boolean;
  src: string;
  title: string;
  viewport: number | null;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const { draft = false, writing, state } = slot ?? {};
  const streamed = writing !== undefined;
  const composing = streamed && !draft;
  const [holding, setHolding] = useState(false);
  const showWriting = (holding || composing || (streamed && !loaded)) && cover === null && !errored;

  if (holding && !showWriting) setHolding(false);

  useLayoutEffect(() => {
    if (!holding || composing || !loaded || !showWriting) return;
    const doc = frame.current?.contentDocument;

    if (!doc?.body) {
      setHolding(false);

      return;
    }

    let tick = 0;
    let stopped = false;
    const release = () => setHolding(false);
    const limit = window.setTimeout(release, 2500);
    const observer = new MutationObserver(check);

    function check() {
      if (
        !doc?.body ||
        (!doc.body.innerText.trim() && !doc.body.querySelector("img,canvas,svg,video"))
      )
        return;
      observer.disconnect();
      void Promise.resolve(doc.fonts?.ready).then(() => {
        if (stopped) return;
        tick = requestAnimationFrame(() => {
          tick = requestAnimationFrame(release);
        });
      });
    }

    observer.observe(doc.body, { childList: true, subtree: true, characterData: true });
    check();

    return () => {
      stopped = true;
      observer.disconnect();
      window.clearTimeout(limit);
      cancelAnimationFrame(tick);
    };
  }, [holding, composing, loaded, showWriting, identity]);
  const live = draft && shown && loaded && !errored;

  useLayoutEffect(() => {
    if (!live) return;
    const doc = frame.current?.contentDocument;

    if (doc?.body) return followDraft(doc, streamed);
  }, [live, identity, streamed]);

  const label = (
    <>
      {name}
      {scaling && (
        <span className="ml-1.5 font-normal text-[#8E8E96]">
          {Math.round(designWidth)}px · {Math.round(paneScale * 100)}%
        </span>
      )}
    </>
  );

  return (
    <div
      className={
        !shown
          ? "hidden"
          : splitting
            ? `relative min-w-0 flex-1 overflow-auto ${second ? "border-l border-[#232328]" : ""} ${
                scaling
                  ? "flex flex-col items-center justify-center gap-2.5"
                  : framed
                    ? "flex min-h-full justify-center p-6"
                    : ""
              }`
            : framed
              ? "flex min-h-full justify-center p-6"
              : "absolute inset-0"
      }
      style={splitting ? { order } : undefined}
    >
      {splitting && (
        <div
          data-pane-label=""
          className={
            scaling
              ? "z-10 flex self-stretch justify-center"
              : "pointer-events-none absolute inset-x-0 top-0 z-10 flex justify-center p-3"
          }
        >
          {onOpen === null ? (
            <span className={CHIP}>{label}</span>
          ) : (
            <button
              aria-label={`Open ${name} on its own`}
              className={`${CHIP} pointer-events-auto transition-colors hover:bg-[#2E2E2E] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#D1D5DB]/60`}
              onClick={onOpen}
              type="button"
            >
              {label}
            </button>
          )}
        </div>
      )}
      <div
        className={
          scaling
            ? "relative shrink-0 overflow-hidden rounded-[10px] shadow-[0_0_0_1px_rgba(255,255,255,0.12)]"
            : framed
              ? `relative h-[calc(100dvh-48px)] shrink-0 overflow-hidden rounded-[10px] shadow-[0_0_0_1px_rgba(255,255,255,0.10)] transition-[width] duration-200 ${EASE} motion-reduce:transition-none`
              : "relative size-full"
        }
        style={
          scaling
            ? { height: boxHeight, width: boxWidth }
            : framed
              ? { width: viewport ?? undefined }
              : undefined
        }
      >
        <div
          className={scaling ? "relative origin-top-left" : "relative size-full"}
          style={
            scaling
              ? {
                  height: frameHeight,
                  transform: `scale(${paneScale})`,
                  width: designWidth,
                }
              : undefined
          }
        >
          {cover !== null || composing ? null : branch !== null && branch.status !== "ready" ? (
            <BranchOverlay branch={branchName} onStart={onStartBranch} state={branch} />
          ) : (
            <iframe
              className={`size-full border-0 bg-white ${busy ? "pointer-events-none" : ""}`}
              key={identity}
              ref={frame}
              onError={onError}
              onLoad={(event) => {
                const stamped = event.currentTarget.dataset.previewIdentity;

                if (
                  stamped !== undefined &&
                  (!src.startsWith("/") || previewFrameIsReady(event.currentTarget))
                ) {
                  onReady(stamped, event.currentTarget);
                }
              }}
              data-preview={title}
              data-preview-identity={identity}
              src={src}
              title={`Preview: ${name}`}
            />
          )}
          {showWriting && (
            <WritingPreview painted={holding} title={title} parts={writing} onPaint={setHolding} />
          )}
          {annotate}
        </div>
        {cover !== null || showWriting || (branch !== null && branch.status !== "ready") ? null : (
          <PaneOverlay
            errored={errored}
            fromApp={fromApp}
            loaded={loaded}
            onReload={onReload}
            onShowAnyway={onShowAnyway}
            refusal={refusal}
            reveal={reveal}
            serverUp={serverUp}
            src={src}
          />
        )}
        {cover}
        {shown && cover === null && !errored && (state === "building" || state === "checking") && (
          <BuildStatus phase={state === "checking" ? "Checking" : "Building"} name={name} />
        )}
        {!serverUp && loaded && fromApp && (
          <div className="pointer-events-none absolute inset-x-0 top-0 flex justify-center p-3">
            <span className="rounded-full bg-[#1C1C20]/90 px-2.5 py-1 text-[11px] font-medium text-amber-300/90 shadow-lg">
              Stale — dev server stopped
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
