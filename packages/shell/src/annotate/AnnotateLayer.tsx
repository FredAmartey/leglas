import { useCallback, useEffect, useRef, useState } from "react";

import { anchorFor, elementText, type Anchor } from "./anchor.js";
import {
  boxBetween,
  boxFromFractions,
  cardWidth,
  contains,
  coversFrom,
  fractionsIn,
  isDrag,
  overlaps,
  placeCard,
  unionOf,
  type Box,
  type Point,
} from "./annotate.js";
import type { Annotation } from "./annotations-api.js";

type Geometry = { doc: Document; rect: DOMRect; scale: number; view: Window };

type Pin = {
  id: string;
  anchor: Anchor;
  box: Box;
  note: string;
  number: number;
  region: Box | null;
  sent: boolean;
  stale: boolean;
};

type Anchored = { about: Box; box: Box; stale: boolean };

type Open =
  | { kind: "new"; anchor: Anchor; answered?: boolean; field: string; note: string }
  | { kind: "kept"; anchor: Anchor; field: string; id: string; note: string };

const REGION_PAD = 2;

const SCAN_CAP = 4000;

const PICK_SCAN_CAP = 600;

const LABEL_CAP = 80;

function label(pin: Pin): string {
  const said = pin.note.length > LABEL_CAP ? `${pin.note.slice(0, LABEL_CAP - 1)}…` : pin.note;

  return [
    `Annotation ${pin.number}`,
    said === "" ? null : `: ${said}`,
    pin.sent ? ". Sent with a change." : null,
    pin.stale ? ". Its element has gone." : null,
  ]
    .filter((part) => part !== null)
    .join("");
}

function pinTitle(pin: Pin): string | undefined {
  const parts = [
    pin.stale ? "This element has moved or gone since the annotation was left." : null,
    pin.sent ? "Already sent with a change that has not landed yet." : null,
  ].filter((part) => part !== null);

  return parts.length === 0 ? undefined : parts.join(" ");
}

function boxOf(rect: DOMRect | Box): Box {
  return "left" in rect
    ? { height: rect.height, width: rect.width, x: rect.left, y: rect.top }
    : rect;
}

function containsPoint(box: Box, point: Point): boolean {
  return (
    point.x >= box.x &&
    point.y >= box.y &&
    point.x <= box.x + box.width &&
    point.y <= box.y + box.height
  );
}

export function AnnotateLayer({
  notes,
  onExit,
  onForget,
  onKeep,
  onRevise,
  paneScale,
  scaling,
  sent,
  title,
}: {
  notes: readonly Annotation[];
  onExit: () => void;
  onForget: (id: string) => void;
  onKeep: (anchor: Anchor, note: string) => Promise<boolean>;
  onRevise: (id: string, note: string) => Promise<boolean>;
  paneScale: number;
  sent: ReadonlySet<string>;
  scaling: boolean;
  title: string;
}) {
  const layerRef = useRef<HTMLDivElement | null>(null);
  const cardRef = useRef<HTMLFormElement | null>(null);
  const pointer = useRef<Point | null>(null);
  const dragging = useRef<{ from: Point; scroll: Point } | null>(null);

  const [picked, setPicked] = useState<Box | null>(null);
  const [marquee, setMarquee] = useState<Box | null>(null);
  const [open, setOpen] = useState<Open | null>(null);
  const opened = useRef(0);
  const [saving, setSaving] = useState<string | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  const [pins, setPins] = useState<Pin[]>([]);
  const [card, setCard] = useState({ height: 92, width: 256 });

  const geometry = useCallback((): Geometry | null => {
    const frame = document.querySelector<HTMLIFrameElement>(
      `iframe[data-preview="${CSS.escape(title)}"]`,
    );

    if (frame === null) return null;
    let doc: Document | null = null;

    try {
      doc = frame.contentDocument;
    } catch {
      return null;
    }

    const view = doc?.defaultView ?? null;

    if (doc === null || view === null) return null;
    const rect = frame.getBoundingClientRect();

    return { doc, rect, scale: view.innerWidth > 0 ? rect.width / view.innerWidth : 1, view };
  }, [title]);

  const toPreview = useCallback(
    (clientX: number, clientY: number): Point | null => {
      const at = geometry();

      if (at === null) return null;

      return { x: (clientX - at.rect.left) / at.scale, y: (clientY - at.rect.top) / at.scale };
    },
    [geometry],
  );

  const elementAt = useCallback(
    (at: Geometry, point: Point): { box: Box; element: Element } | null => {
      const hit = at.doc.elementFromPoint(point.x, point.y);

      if (hit === null) return null;

      const candidates = new Set<Element>();
      let scope: Element | null = hit;
      let scanned = 0;

      for (let depth = 0; scope !== null && depth < 3 && scanned < PICK_SCAN_CAP; depth += 1) {
        candidates.add(scope);
        const walk = at.doc.createTreeWalker(scope, NodeFilter.SHOW_ELEMENT);
        let descendant = walk.nextNode();

        while (descendant !== null && scanned < PICK_SCAN_CAP) {
          // SAFETY: the walker was made with SHOW_ELEMENT, so it yields nothing else.
          const element = descendant as Element;

          if (!candidates.has(element)) {
            candidates.add(element);
            scanned += 1;
          }

          descendant = walk.nextNode();
        }

        scope = scope.parentElement;
      }

      const weight = (element: Element) => {
        const tag = element.tagName.toLowerCase();
        const text = elementText(element.textContent);

        return (
          (text === "" ? 0 : 4) +
          (tag === "a" || tag === "button" || tag === "img" ? 3 : 0) +
          (/^h[1-6]$/.test(tag) || tag === "p" || tag === "li" ? 2 : 0)
        );
      };

      const visible = [...candidates].flatMap((element) => {
        const tag = element.tagName.toLowerCase();

        if (
          element === at.doc.body ||
          element === at.doc.documentElement ||
          tag === "head" ||
          tag === "script" ||
          tag === "style"
        ) {
          return [];
        }

        const box = boxOf(element.getBoundingClientRect());

        if (box.width <= 0 || box.height <= 0 || !containsPoint(box, point)) return [];
        const style = at.view.getComputedStyle(element);

        if (style.display === "none" || style.visibility === "hidden") return [];

        return [{ box, element, weight: weight(element) }];
      });

      if (visible.length === 0) return null;

      visible.sort((a, b) => {
        const aContainsB = Node.prototype.contains.call(a.element, b.element);
        const bContainsA = Node.prototype.contains.call(b.element, a.element);

        if (aContainsB !== bContainsA) return aContainsB ? 1 : -1;

        const weightDifference = b.weight - a.weight;

        if (weightDifference !== 0) return weightDifference;

        return a.box.width * a.box.height - b.box.width * b.box.height;
      });

      return visible[0] ?? null;
    },
    [],
  );

  const anchored = useCallback((at: Geometry, anchor: Anchor): Anchored => {
    let found: Element | null = null;

    try {
      found = at.doc.querySelector(anchor.selector);
    } catch {}

    const box = found === null ? boxOf(anchor.rect) : boxOf(found.getBoundingClientRect());
    const spot = anchor.spot ?? { x: 0.5, y: 0.5 };
    const region = anchor.region ? boxFromFractions(box, anchor.region) : null;

    return {
      about: region ?? box,
      box: region ?? {
        height: 0,
        width: 0,
        x: box.x + spot.x * box.width,
        y: box.y + spot.y * box.height,
      },
      stale: found === null,
    };
  }, []);

  const measure = useCallback((): Pin[] => {
    const at = geometry();

    if (at === null) return [];

    return notes.map((note, index) => {
      const where = anchored(at, note.anchor);

      return {
        anchor: note.anchor,
        box: where.box,
        id: note.id,
        note: note.note,
        number: index + 1,
        region: note.anchor.region ? where.about : null,
        sent: sent.has(note.id),
        stale: where.stale,
      };
    });
  }, [anchored, geometry, notes, sent]);

  const remeasure = useCallback(() => setPins(measure()), [measure]);

  const repick = useCallback(() => {
    const held = pointer.current;
    const at = geometry();

    if (held === null || at === null || open !== null) return;
    setPicked(elementAt(at, held)?.box ?? null);
  }, [elementAt, geometry, open]);

  useEffect(() => {
    remeasure();
    const at = geometry();

    const onScroll = () => {
      remeasure();
      repick();
    };

    at?.view.addEventListener("scroll", onScroll, { passive: true });
    at?.view.addEventListener("resize", onScroll);
    window.addEventListener("resize", onScroll);

    return () => {
      at?.view.removeEventListener("scroll", onScroll);
      at?.view.removeEventListener("resize", onScroll);
      window.removeEventListener("resize", onScroll);
    };
  }, [geometry, remeasure, repick]);

  useEffect(() => {
    const node = layerRef.current;

    if (node === null) return;

    const onWheel = (event: WheelEvent) => {
      const at = geometry();

      if (at === null) return;
      event.preventDefault();
      at.view.scrollBy({ behavior: "auto", left: event.deltaX, top: event.deltaY });
    };

    node.addEventListener("wheel", onWheel, { passive: false });

    return () => node.removeEventListener("wheel", onWheel);
  }, [geometry]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;

      if (open !== null) {
        setOpen(null);

        return;
      }

      onExit();
    };

    const targets: EventTarget[] = [window];
    const at = geometry();

    if (at !== null) targets.push(at.doc);

    // SAFETY: registered for keydown only, so every event is a KeyboardEvent;
    const listener = onKey as EventListener;

    for (const target of targets) target.addEventListener("keydown", listener);

    return () => {
      for (const target of targets) target.removeEventListener("keydown", listener);
    };
  }, [geometry, onExit, open]);

  useEffect(() => {
    if (open === null || open.kind !== "kept") return;

    if (notes.some((note) => note.id === open.id)) return;
    setOpen({
      anchor: open.anchor,
      answered: true,
      field: open.field,
      kind: "new",
      note: open.note,
    });
  }, [notes, open]);

  useEffect(() => {
    const node = cardRef.current;

    if (open === null || node === null) return;
    const height = node.offsetHeight;
    const width = node.offsetWidth;
    setCard((current) =>
      current.height === height && current.width === width ? current : { height, width },
    );
  }, [open]);

  const sweep = (at: Geometry, region: Box) => {
    const all = [...at.doc.body.querySelectorAll("*")].slice(0, SCAN_CAP);

    const touched = all.filter((element) => {
      const box = boxOf(element.getBoundingClientRect());

      return box.width > 0 && box.height > 0 && overlaps(region, box);
    });

    const covered = touched.filter(
      (element, index) =>
        !Node.prototype.contains.call(element, touched[index + 1] ?? null) &&
        !contains(boxOf(element.getBoundingClientRect()), region) &&
        (elementText(element.textContent) !== "" ||
          ["a", "button", "canvas", "img", "input", "svg", "video"].includes(
            element.tagName.toLowerCase(),
          )),
    );

    let holder: Element = at.doc.body;

    for (const element of all) {
      const box = boxOf(element.getBoundingClientRect());

      if (!contains(box, region)) continue;

      if (Node.prototype.contains.call(holder, element)) holder = element;
    }

    return {
      bounds: unionOf(covered.map((element) => boxOf(element.getBoundingClientRect()))) ?? region,
      covers: coversFrom(
        covered.map((element) => ({
          tag: element.tagName.toLowerCase(),
          text: elementText(element.textContent),
        })),
      ),
      holder,
    };
  };

  const finish = (to: Point, from: Point | null) => {
    const at = geometry();

    if (at === null) return;

    if (from !== null && isDrag(from, to)) {
      const swept = boxBetween(from, to);
      const { bounds, covers, holder } = sweep(at, swept);
      const holderBox = boxOf(holder.getBoundingClientRect());
      setOpen({
        anchor: {
          ...anchorFor(holder, holderBox, at.view.innerWidth, {
            x: bounds.x + bounds.width / 2,
            y: bounds.y + bounds.height / 2,
          }),
          covers,
          region: fractionsIn(holderBox, bounds),
        },
        field: String((opened.current += 1)),
        kind: "new",
        note: "",
      });
      setRefused(null);

      return;
    }

    const target = elementAt(at, to);

    if (target === null) return;
    setOpen({
      anchor: anchorFor(target.element, target.box, at.view.innerWidth, to),
      field: String((opened.current += 1)),
      kind: "new",
      note: "",
    });
    setRefused(null);
  };

  const chrome = scaling && paneScale > 0 ? 1 / paneScale : 1;
  const at = geometry();
  const bounds = { height: at?.view.innerHeight ?? 0, width: at?.view.innerWidth ?? 0 };
  const width = cardWidth(bounds.width);
  const openAt = open === null || at === null ? null : anchored(at, open.anchor);

  const placed =
    openAt === null
      ? null
      : placeCard({
          anchor: openAt.about,
          bounds,
          card: { height: card.height * chrome, width: width * chrome },
        });

  return (
    <div
      className={`absolute inset-0 z-20 ${open === null ? "cursor-crosshair" : "cursor-default"}`}
      onPointerDown={(event) => {
        if (open !== null) return;
        const point = toPreview(event.clientX, event.clientY);
        const frame = geometry();

        if (point === null || frame === null) return;

        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {}

        dragging.current = {
          from: point,
          scroll: { x: frame.view.scrollX, y: frame.view.scrollY },
        };
      }}
      onPointerLeave={() => {
        pointer.current = null;

        if (dragging.current === null) setPicked(null);
      }}
      onPointerMove={(event) => {
        if (open !== null) return;
        const point = toPreview(event.clientX, event.clientY);
        const frame = geometry();

        if (point === null || frame === null) return;
        pointer.current = point;

        const held = dragging.current;

        if (held !== null) {
          const from = {
            x: held.from.x + held.scroll.x - frame.view.scrollX,
            y: held.from.y + held.scroll.y - frame.view.scrollY,
          };

          setMarquee(isDrag(from, point) ? boxBetween(from, point) : null);
          setPicked(null);

          return;
        }

        setPicked(elementAt(frame, point)?.box ?? null);
      }}
      onPointerUp={(event) => {
        const held = dragging.current;
        dragging.current = null;
        setMarquee(null);

        if (open !== null) return;
        const point = toPreview(event.clientX, event.clientY);
        const frame = geometry();

        if (point === null || frame === null) return;

        const from =
          held === null
            ? null
            : {
                x: held.from.x + held.scroll.x - frame.view.scrollX,
                y: held.from.y + held.scroll.y - frame.view.scrollY,
              };

        setPicked(null);
        finish(point, from);
      }}
      ref={layerRef}
    >
      {picked !== null && open === null && marquee === null ? (
        <div
          className="pointer-events-none absolute bg-[#7C9CFF]/10 outline outline-2 outline-[#7C9CFF]"
          style={{ height: picked.height, left: picked.x, top: picked.y, width: picked.width }}
        />
      ) : null}

      {marquee !== null ? (
        <div
          className="pointer-events-none absolute rounded-sm border-2 border-dashed border-[#7C9CFF] bg-[#7C9CFF]/10"
          style={{ height: marquee.height, left: marquee.x, top: marquee.y, width: marquee.width }}
        />
      ) : null}

      {pins.map((pin) => (
        <div key={pin.id}>
          {pin.region === null ? null : (
            <div
              className={`pointer-events-none absolute rounded-sm border-2 border-dashed ${
                pin.stale
                  ? "border-amber-500/70 bg-amber-500/5"
                  : "border-[#7C9CFF]/70 bg-[#7C9CFF]/5"
              }`}
              style={{
                height: pin.region.height + REGION_PAD * 2,
                left: pin.region.x - REGION_PAD,
                top: pin.region.y - REGION_PAD,
                width: pin.region.width + REGION_PAD * 2,
              }}
            />
          )}
          <button
            aria-label={label(pin)}
            className="group/pin absolute size-5 cursor-pointer"
            onClick={(event) => {
              event.stopPropagation();
              setOpen({
                anchor: pin.anchor,
                field: String((opened.current += 1)),
                id: pin.id,
                kind: "kept",
                note: pin.note,
              });
              setRefused(null);
            }}
            onPointerDown={(event) => event.stopPropagation()}
            onPointerMove={(event) => event.stopPropagation()}
            onPointerUp={(event) => event.stopPropagation()}
            style={{
              left: pin.box.x,
              top: pin.box.y,
              transform: `translate(-50%, -50%) scale(${chrome})`,
              transformOrigin: "center",
            }}
            type="button"
          >
            <span aria-hidden className="absolute -inset-1.5" />
            <span
              className={`flex size-5 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold text-white shadow-lg outline-offset-2 group-focus-visible/pin:outline group-focus-visible/pin:outline-2 group-focus-visible/pin:outline-white ${
                pin.stale ? "bg-amber-500" : "bg-[#7C9CFF]"
              } ${pin.sent ? "ring-2 ring-white/80" : ""}`}
              title={pinTitle(pin)}
            >
              {pin.number}
            </span>
            <span className="pointer-events-none absolute left-full top-1/2 ml-1 w-max max-w-56 -translate-y-1/2 truncate rounded-md border border-white/10 bg-[#171717] px-1.5 py-1 text-left text-[11px] leading-snug text-white opacity-0 shadow-lg transition-opacity group-focus-visible/pin:opacity-100 group-hover/pin:opacity-100">
              {pin.note || "No words"}
            </span>
          </button>
        </div>
      ))}

      {open !== null && openAt !== null && placed !== null ? (
        <>
          <div
            className="pointer-events-none absolute bg-[#7C9CFF]/10 outline outline-2 outline-[#7C9CFF]"
            style={{
              height: openAt.about.height,
              left: openAt.about.x,
              top: openAt.about.y,
              width: openAt.about.width,
            }}
          />
          <form
            className="absolute z-30 rounded-lg border border-[#232328] bg-[#1E1E22] p-1.5 shadow-2xl"
            onClick={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
            onSubmit={(event) => {
              event.preventDefault();
              const card = open.field;

              if (saving === card) return;
              const input = event.currentTarget.elements.namedItem("note");
              const words = input instanceof HTMLInputElement ? input.value.trim() : "";
              setSaving(card);
              setRefused((current) => (current === card ? null : current));
              void (open.kind === "new" ? onKeep(open.anchor, words) : onRevise(open.id, words))
                .then((kept) => {
                  setSaving((current) => (current === card ? null : current));

                  if (kept) setOpen((current) => (current?.field === card ? null : current));
                  else setRefused(card);
                })
                .catch(() => {
                  setSaving((current) => (current === card ? null : current));
                  setRefused(card);
                });
            }}
            ref={cardRef}
            style={{
              left: placed.left,
              top: placed.top,
              transform: `scale(${chrome})`,
              transformOrigin: placed.flipped ? "bottom left" : "top left",
              width,
            }}
          >
            <input
              autoFocus
              className="w-full rounded border border-[#232328] bg-[#2E2E2E]/40 px-2 py-1 text-xs text-white placeholder:text-[#84848C] focus:border-[#D1D5DB]/40 focus:outline-none"
              defaultValue={open.note}
              onInput={refused === open.field ? () => setRefused(null) : undefined}
              key={open.field}
              name="note"
              placeholder={
                open.kind === "kept"
                  ? `What is wrong with it?`
                  : open.anchor.region
                    ? `What is wrong with this area?`
                    : `What is wrong with this ${open.anchor.tag}?`
              }
            />
            {open.kind === "kept" ? (
              <>
                {sent.has(open.id) ? (
                  <p className="px-1 pt-1 text-[10px] leading-snug text-[#B7A57A]">
                    Already sent. New words go with the next change.
                  </p>
                ) : null}
                {openAt.stale ? (
                  <p className="px-1 pt-1 text-[10px] leading-snug text-amber-500/90">
                    Its element has gone. The outline is where it was.
                  </p>
                ) : null}
                {refused === open.field ? (
                  <p className="px-1 pt-1 text-[10px] leading-snug text-[#F87171]">
                    Those words were not saved. Enter tries again.
                  </p>
                ) : null}
                <div className="flex items-center justify-between gap-3 px-1 pt-1 text-[10px] leading-snug text-[#84848C]">
                  <button
                    className="rounded transition-colors hover:text-[#F87171]"
                    onClick={() => {
                      onForget(open.id);
                      setOpen(null);
                    }}
                    type="button"
                  >
                    Forget it
                  </button>
                  <span>Enter saves · Esc drops</span>
                </div>
              </>
            ) : (
              <>
                {open.answered ? (
                  <p className="px-1 pt-1 text-[10px] leading-snug text-[#B7A57A]">
                    That change has landed. Enter leaves these words as a new note.
                  </p>
                ) : null}
                {refused === open.field ? (
                  <p className="px-1 pt-1 text-[10px] leading-snug text-[#F87171]">
                    Those words were not saved. Enter tries again.
                  </p>
                ) : null}
                <p className="px-1 pt-1 text-[10px] leading-snug text-[#84848C]">
                  {open.anchor.covers && open.anchor.covers.length > 0
                    ? `${open.anchor.covers.length} ${
                        open.anchor.covers.length === 1 ? "element" : "elements"
                      } · Enter keeps it · Esc drops it`
                    : "Enter keeps it · Esc drops it"}
                </p>
              </>
            )}
          </form>
        </>
      ) : null}
    </div>
  );
}
