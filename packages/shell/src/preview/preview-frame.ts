export type PreviewFrameWatcher = {
  frame: HTMLIFrameElement;
  onFailure: () => void;
  onReady: () => void;
  sameOrigin: boolean;
  timeoutMs: number;
};

export type LoadedPreviews = Readonly<Record<string, string>>;

export function previewIdentity(title: string, url: string, reload: number): string {
  return `${title}\u0000${url}\u0000${reload}`;
}

export function previewIsLoaded(loaded: LoadedPreviews, title: string, identity: string): boolean {
  return loaded[title] === identity;
}

export function markPreviewLoaded(loaded: LoadedPreviews, title: string, identity: string) {
  return loaded[title] === identity ? loaded : { ...loaded, [title]: identity };
}

export function resetPreviewLoaded(loaded: LoadedPreviews, title: string) {
  if (!(title in loaded)) return loaded;
  const next = { ...loaded };
  delete next[title];

  return next;
}

export function previewFrameIsReady(frame: HTMLIFrameElement): boolean {
  try {
    const doc = frame.contentDocument;

    return doc !== null && doc.location.href !== "about:blank" && doc.readyState !== "loading";
  } catch {
    return false;
  }
}

export function watchPreviewFrame({
  frame,
  onFailure,
  onReady,
  sameOrigin,
  timeoutMs,
}: PreviewFrameWatcher): () => void {
  let settled = false;
  let timer: ReturnType<typeof globalThis.setTimeout> | null = null;

  const cleanup = () => {
    frame.removeEventListener("load", onLoad);
    frame.removeEventListener("error", onError);

    if (timer !== null) {
      globalThis.clearTimeout(timer);
      timer = null;
    }
  };

  const ready = (allowOpaqueDocument: boolean) => {
    if (settled) return false;

    if (sameOrigin ? !previewFrameIsReady(frame) : !allowOpaqueDocument) {
      return false;
    }

    settled = true;
    cleanup();
    onReady();

    return true;
  };

  const fail = (checkDocumentFirst: boolean) => {
    if (settled) return;

    if (checkDocumentFirst && sameOrigin && ready(false)) return;
    settled = true;
    cleanup();
    onFailure();
  };

  function onLoad() {
    ready(!sameOrigin);
  }

  function onError() {
    fail(false);
  }

  frame.addEventListener("load", onLoad);
  frame.addEventListener("error", onError);
  timer = globalThis.setTimeout(() => fail(true), timeoutMs);

  if (sameOrigin) ready(false);

  return () => {
    if (settled) return;
    settled = true;
    cleanup();
  };
}
