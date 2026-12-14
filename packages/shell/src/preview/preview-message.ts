import { isJsonRecord } from "../json.js";

export type PreviewMessageSignal = "error" | "ready";

export function previewMessageSignal(data: MessageEvent["data"]): PreviewMessageSignal | null {
  if (!isJsonRecord(data)) return null;
  const type = data.type;

  if (type === "leglas:preview-ready") return "ready";

  if (type === "leglas:preview-error") return "error";

  return null;
}

export function previewFrameForSource(
  frames: Iterable<HTMLIFrameElement>,
  source: MessageEventSource | null,
): HTMLIFrameElement | null {
  if (source === null) return null;

  for (const frame of frames) {
    if (frame.contentWindow === source) return frame;
  }

  return null;
}
