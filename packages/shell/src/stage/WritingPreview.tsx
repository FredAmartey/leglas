import { useLayoutEffect, useRef } from "react";

import type { PreviewPart } from "../generation/generation.js";
import { followDraft } from "./draft-motion.js";

const blank = `<!doctype html><meta http-equiv="Content-Security-Policy"
 content="default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'">
<style>*{box-sizing:border-box}body,h1,h2,h3,p,figure{margin:0}body{font-family:system-ui,sans-serif}img{max-width:100%}</style><body inert></body>`;

function append(doc: Document, parts: PreviewPart[], nodes: Node[]) {
  for (const part of parts.slice(nodes.length)) {
    const parent = nodes[part.parent] ?? doc.body;

    if (part.tag === "#text") {
      const text = doc.createTextNode(
        (part.text ?? "").replaceAll("&amp;", "&").replaceAll("&nbsp;", "\u00a0"),
      );

      parent.appendChild(text);

      if (text.data.trim())
        text.parentElement?.closest("button")?.style.removeProperty("visibility");
      nodes.push(text);
      continue;
    }

    const node = doc.createElement(part.tag);

    if (part.css) node.style.cssText = part.css;

    if (part.tag === "button") node.style.visibility = "hidden";

    if (part.className) node.className = part.className;

    if (part.id) node.id = part.id;

    if (part.image) node.setAttribute("src", part.image);

    if (part.tag === "style" && part.text) node.textContent = part.text;
    parent.appendChild(node);
    nodes.push(node);
  }
}

export function WritingPreview({
  parts,
  painted,
  title,
  onPaint,
}: {
  painted: boolean;
  parts: PreviewPart[] | undefined;
  title: string;
  onPaint: (painted: true) => void;
}) {
  const layer = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const nodes = useRef<Node[]>([]);
  const stop = useRef<(() => void) | undefined>(undefined);

  function paint() {
    const doc = frame.current?.contentDocument;

    if (!parts || !doc?.body || doc.URL !== "about:srcdoc") return;
    const first = nodes.current.length === 0;
    append(doc, parts, nodes.current);

    if (first) onPaint(true);
    stop.current ??= followDraft(doc, false, layer.current);
  }

  useLayoutEffect(paint, [parts, onPaint]);
  useLayoutEffect(
    () => () => {
      stop.current?.();
      stop.current = undefined;
    },
    [],
  );

  return (
    <>
      <iframe
        ref={frame}
        data-writing={title}
        title={`Building ${title}`}
        sandbox="allow-same-origin"
        tabIndex={-1}
        srcDoc={blank}
        onLoad={paint}
        className={`absolute inset-0 size-full border-0 bg-white ${painted ? "" : "opacity-0"}`}
      />
      <div className="build-surface" aria-hidden="true" ref={layer} />
    </>
  );
}
