import { markArrivals } from "./renderer.js";

// One wave across the first frame. Later saves only reveal newly mounted blocks.
const TIMING = {
  // At first paint, show the type and photo edges. As the grid opens,
  // color arrives inside the photo and the heading fills in.
  page: 1190,
  heading: 850,
  photo: 890,
  photoLead: 165,
  text: 675,
  surface: 1060,
  across: 190,
  down: 315,
  stagger: 5,
  maxDelay: 405,
};

const LIMIT = 24;

const MEDIA = "img, video, picture, canvas, svg, iframe";

const CONTENT =
  "a, button, label, input, textarea, select, h1, h2, h3, h4, h5, h6, p, figcaption, pre, blockquote";

// Every cell is anchored to the page. Moving gradients admit progressively
// larger concentric squares, then close the gaps to uncover the real pixels.
function square(size: number, radius: number) {
  const origin = (12 - size) / 2;
  const cell = `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"><rect x="${origin}" y="${origin}" width="${size}" height="${size}" rx="${radius}"/></svg>`;

  return `url("data:image/svg+xml,${encodeURIComponent(cell)}")`;
}

function rings(inner: number, outer: number) {
  return `radial-gradient(circle closest-side, black ${inner}%, transparent ${outer}%)`;
}

const pageCells = [
  rings(49, 61),
  square(10.8, 2.2),
  rings(61, 74),
  square(8, 2.5),
  rings(74, 88),
  square(4.6, 2),
].join(", ");

const layers = (value: string) => [value, value, value].join(", ");

const lattice = {
  maskRepeat: "no-repeat, no-repeat, repeat, no-repeat, repeat, no-repeat, repeat",
  maskComposite: "add, add, intersect, add, intersect, add, add",
};

// Center the mask on the first quarter of the canvas. A square twice the
// radius keeps the gradient inside its box even above and left of the origin.
function wave(view: Window, preview: boolean) {
  const x = view.innerWidth / 4;
  const y = view.innerHeight / 4;
  const corner = Math.hypot(3 * x, 3 * y);
  const origin = `calc(50% - ${x}px) calc(50% - ${y}px)`;

  function ring(radius: number) {
    const size = 2 * radius;

    return {
      ...lattice,
      maskImage:
        (preview ? "linear-gradient(#0007,#0007)," : "linear-gradient(#0003,#0003),") + pageCells,
      maskPosition: "0 0, " + layers(`${origin}, 0 0`),
      maskSize: "100% 100%, " + layers(`${size}px ${size}px, 10px 10px`),
    };
  }

  return [
    { ...ring(1), filter: preview ? "blur(0px)" : "blur(1.3px)" },
    { ...ring(corner / 0.49 + 1), filter: "blur(0px)" },
  ];
}

const cells = [
  "linear-gradient(133deg, black 31%, transparent 40%)",
  square(10.8, 2),
  "linear-gradient(133deg, black 40%, transparent 51%)",
  square(8, 2.3),
  "linear-gradient(133deg, black 51%, transparent 63%)",
  square(4.6, 1.9),
].join(", ");

function entrance(
  surface: boolean,
  style: CSSStyleDeclaration,
  nested: boolean,
  rect: DOMRect,
): Keyframe[] {
  if ([style.clipPath, style.filter, style.transform].some((value) => value && value !== "none"))
    return [{ opacity: 0, easing: "ease-out" }, {}];

  const focus = surface ? "blur(4px)" : "blur(1.8px)";

  if (nested)
    return [
      { filter: focus, easing: "ease-out" },
      { filter: "blur(0px)", offset: 0.7 },
    ];

  const pitch = surface ? 10 : 5;
  const wash = surface ? "rgb(0 0 0 / 15%)" : "rgb(0 0 0 / 27%)";
  const origin = `${-Math.round(rect.left) % pitch}px ${-Math.round(rect.top) % pitch}px`;

  const field = (at: string) => ({
    maskImage: `linear-gradient(${wash}, ${wash}), ${cells}`,
    maskSize: `100% 100%, ${layers(`340% 340%, ${pitch}px ${pitch}px`)}`,
    ...lattice,
    maskPosition: "0 0, " + layers(`${at} ${at}, ${origin}`),
  });

  return [
    {
      ...field("89%"),
      filter: focus,
      easing: "cubic-bezier(.29,.21,.31,.96)",
    },
    { ...field("0%"), filter: "blur(0px)" },
  ];
}

/** Only attached to a visible, unfinished direction in the local shell. */
export function followDraft(
  doc: Document,
  alreadyVisible = false,
  layer: HTMLElement | null = null,
) {
  const view = doc.defaultView;

  if (!view) return;

  const motion = view.matchMedia("(prefers-reduced-motion: reduce)");
  const running = new Set<Animation>();
  const seen = new WeakSet<Element>();
  let quietUntil = 0;

  let firstFrame = alreadyVisible ? null : view.frameElement;

  function track(animation: Animation) {
    running.add(animation);
    const release = () => running.delete(animation);
    void animation.finished.then(release, release);
  }

  const outlineHeading = (heading: Element) => {
    const parts = [heading, ...heading.querySelectorAll("*")];

    if (parts.length + running.size > LIMIT) return;

    // Capture inline accents before the heading's transparent fill can cascade.
    const runs: { element: HTMLElement; color: string }[] = [];

    for (const element of parts) {
      if (!(element instanceof view.HTMLElement) || element.matches("br,wbr")) continue;
      const style = getComputedStyle(element);

      const fill = style.webkitTextFillColor || style.color;

      if (parseFloat(style.webkitTextStrokeWidth) > 0 || fill !== style.color) return;
      runs.push({ element, color: style.color });
    }

    for (const { element, color } of runs) {
      const fill = element.animate(
        [
          { color: "transparent", webkitTextStroke: "0.8px " + color },
          {
            color: "transparent",
            webkitTextStroke: "0.8px " + color,
            offset: 0.35,
            easing: "ease-out",
          },
          { color, webkitTextStroke: "0px " + color },
        ],
        { duration: TIMING.heading },
      );

      track(fill);
    }
  };

  const interrupt = () => {
    firstFrame = null;
    quietUntil = performance.now() + 400;

    for (const animation of running) animation.cancel();
    running.clear();
    layer?.replaceChildren();
  };

  const reveal = (blocks: Element[]) => {
    if (running.size >= LIMIT || motion.matches || performance.now() < quietUntil) return;
    const targets: { target: Element; style: CSSStyleDeclaration }[] = [];
    const available = LIMIT - running.size;
    let remaining = LIMIT * 4;

    function collect(node: Element) {
      if (
        remaining <= 0 ||
        targets.length >= available ||
        seen.has(node) ||
        node.matches("style,script,link,template,[hidden]")
      )
        return;
      remaining--;

      const style = getComputedStyle(node);

      if (
        (layer &&
          (style.visibility === "hidden" ||
            (!node.childElementCount && !node.matches(MEDIA) && !node.textContent?.trim()))) ||
        style.display === "none" ||
        node.getAnimations().length ||
        (style.maskImage && style.maskImage !== "none")
      )
        return;
      seen.add(node);
      const group = node.matches("ul,ol,table") && node.childElementCount > 6;

      if (
        !node.childElementCount ||
        group ||
        (layer && node.matches("li,blockquote")) ||
        node.matches(CONTENT + ", " + MEDIA)
      ) {
        targets.push({ target: node, style });

        return;
      }

      if (
        node.matches("article") ||
        (style.backgroundImage && style.backgroundImage !== "none") ||
        (node.matches("section,div") &&
          style.backgroundColor &&
          style.backgroundColor !== "rgba(0, 0, 0, 0)" &&
          style.backgroundColor !== "transparent")
      )
        targets.push({ target: node, style });

      for (const child of node.children) {
        if (!remaining || targets.length >= available) break;
        collect(child);
      }
    }

    for (const block of blocks) collect(block);

    if (layer) {
      markArrivals(layer, targets, Boolean(firstFrame));

      for (const { target, style } of targets) {
        if (target.matches("h1,h2") && parseFloat(style.fontSize) >= 32) {
          outlineHeading(target);
        }

        if (!target.matches("img,video,picture,canvas")) continue;

        if (firstFrame)
          track(
            target.animate([{ opacity: 0 }, {}], {
              duration: TIMING.photo,
              delay: TIMING.photoLead,
              fill: "backwards",
              easing: "ease-out",
            }),
          );
      }
    }

    // Mask the iframe once so the background, borders and gutters share the
    // same grid. All effects stay in the temporary preview.
    if (firstFrame?.parentElement && targets.length) {
      const frame = firstFrame;
      const host = firstFrame.parentElement;
      firstFrame = null;

      const page = wave(view, Boolean(layer));

      const backgroundColor = frame.hasAttribute("data-writing") ? "#232328" : "#d5d1cc";
      track(host.animate([{ backgroundColor }, { backgroundColor }], TIMING.page));
      track(
        frame.animate(page, {
          duration: TIMING.page,
          easing: "cubic-bezier(.36,.14,.38,.94)",
        }),
      );

      return;
    }

    const parts = targets.map(({ target, style }) => {
      const surface = target.matches(MEDIA + ", article, figure, li, section, div, ul, ol, table");

      const rect = target.getBoundingClientRect();

      return {
        target,
        surface,
        rect,
        frames: entrance(
          surface,
          style,
          targets.some((part) => part.target !== target && part.target.contains(target)),
          rect,
        ),
      };
    });

    const startX = Math.min(...parts.map(({ rect }) => rect.left));
    const startY = Math.min(...parts.map(({ rect }) => rect.top));

    for (const [index, { target, rect, frames, surface }] of parts.entries()) {
      const { left, top } = rect;

      const delay = Math.min(
        TIMING.maxDelay,
        ((left - startX) / Math.max(1, view.innerWidth)) * TIMING.across +
          ((top - startY) / Math.max(1, view.innerHeight)) * TIMING.down +
          index * TIMING.stagger,
      );

      const photo = layer && target.matches("img,video,picture,canvas");

      if (photo && frames[0]) frames[0].opacity = 0;

      const animation = target.animate(frames, {
        duration: surface ? TIMING.surface : TIMING.text,
        delay: delay + (photo ? TIMING.photoLead : 0),
        fill: "backwards",
      });

      track(animation);
    }
  };

  const observer = new MutationObserver((records) => {
    const added: Element[] = [];

    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node instanceof view.Element && node.isConnected) added.push(node);

        if (
          layer &&
          node instanceof view.Text &&
          node.isConnected &&
          node.parentElement &&
          node.data.trim()
        )
          added.push(node.parentElement);
      }
    }

    if (added.length) reveal(added);
  });

  if (!alreadyVisible) reveal(Array.from(doc.body.children));
  observer.observe(doc.body, { childList: true, subtree: true });
  const events = ["pointerdown", "keydown", "focusin", "wheel", "scroll"];

  for (const type of events) doc.addEventListener(type, interrupt, true);

  if (layer) view.addEventListener("resize", interrupt);
  motion.addEventListener("change", interrupt);

  return () => {
    observer.disconnect();
    view.removeEventListener("resize", interrupt);

    for (const type of events) doc.removeEventListener(type, interrupt, true);
    motion.removeEventListener("change", interrupt);
    interrupt();
  };
}
