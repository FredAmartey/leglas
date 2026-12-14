import { useEffect, useState, useSyncExternalStore } from "react";
import { isJsonRecord, isString, isNumber, parseJson } from "../json.js";
import type { Preview } from "../types.js";
import type { ReferenceDraft } from "../references/references.js";

type Draft = {
  intent: string;
  references: ReferenceDraft[];
  mode: "variant" | "replace";
  sending: boolean;
  retry?: { key: string; context: string } | undefined;
  unsaved?: boolean;
};

const empty: Draft = { intent: "", references: [], mode: "variant", sending: false };

function restore(key: string): Draft {
  try {
    const raw = localStorage.getItem(key);

    if (!raw) return empty;
    const saved = parseJson(raw);

    if (!isJsonRecord(saved) || !isString(saved.intent) || !Array.isArray(saved.references))
      return empty;
    const references: ReferenceDraft[] = [];

    for (const image of saved.references) {
      if (
        !isJsonRecord(image) ||
        !isString(image.name) ||
        !isString(image.key) ||
        !isNumber(image.bytes) ||
        !isString(image.type)
      )
        continue;
      const id = isString(image.id) ? image.id : null;
      references.push({
        id,
        key: image.key,
        name: image.name,
        type: image.type,
        bytes: image.bytes,
        url: "",
        status: id ? "ready" : "failed",
      });
    }

    const retry = saved.retry;

    return {
      ...empty,
      intent: saved.intent,
      references,
      retry:
        isJsonRecord(retry) && isString(retry.key) && isString(retry.context)
          ? { key: retry.key, context: retry.context }
          : undefined,
    };
  } catch {
    return { ...empty, unsaved: true };
  }
}

function hasWork(draft: Draft) {
  return Boolean(draft.intent || draft.references.length || draft.sending || draft.retry);
}

// Each callback keeps its original address, including uploads and acknowledgements
// that finish after the owner has switched to another direction.
function createDrafts() {
  const drafts = new Map<string, Draft>();
  const listeners = new Set<() => void>();

  const read = (key: string) => {
    if (!key) return empty;
    const draft = drafts.get(key) ?? restore(key);
    drafts.set(key, draft);

    return draft;
  };

  const write = (key: string, draft: Draft) => {
    if (!key) return;
    let unsaved = false;

    try {
      if (hasWork(draft)) {
        const references = draft.references.map(({ id, key, name, type, bytes }) => ({
          id,
          key,
          name,
          type,
          bytes,
        }));

        localStorage.setItem(
          key,
          JSON.stringify({ intent: draft.intent, references, retry: draft.retry }),
        );
      } else localStorage.removeItem(key);
    } catch {
      unsaved = true;
    }

    drafts.set(key, { ...draft, unsaved });

    for (const listener of listeners) listener();
  };

  return {
    read,
    write,
    subscribe(listener: () => void) {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
    close() {
      for (const draft of drafts.values()) {
        for (const image of draft.references) if (image.url) URL.revokeObjectURL(image.url);
      }
    },
  };
}

export function useChangeDraft(project: string, preview: Preview | undefined, viewing: boolean) {
  const [drafts] = useState(createDrafts);
  useEffect(() => drafts.close, [drafts]);

  const address = (p: Preview | undefined) =>
    !viewing && p
      ? "leglas:change:" +
        JSON.stringify([
          project,
          p.title,
          p.local === true,
          p.file,
          p.branch,
          p.branch || p.file ? null : p.url,
        ])
      : "";

  const key = address(preview);

  const draft = useSyncExternalStore(
    drafts.subscribe,
    () => drafts.read(key),
    () => empty,
  );

  const update = (change: Partial<Draft>) => {
    const current = drafts.read(key);

    if (!current.sending) drafts.write(key, { ...current, ...change, retry: undefined });
  };

  const occupied = (target: Preview | undefined) =>
    !target || hasWork(drafts.read(address(target)));

  return {
    ...draft,
    occupied,
    setIntent: (intent: string) => update({ intent }),
    setMode: (mode: Draft["mode"]) => update({ mode }),
    setReferences: (edit: (items: ReferenceDraft[]) => ReferenceDraft[]) =>
      update({ references: edit(drafts.read(key).references) }),
    move(target: Preview | undefined) {
      const current = drafts.read(key);
      const destination = address(target);

      if (
        !destination ||
        occupied(target) ||
        current.sending ||
        current.references.some((image) => image.status === "uploading")
      )
        return false;
      drafts.write(destination, { ...current, mode: "variant", retry: undefined });
      drafts.write(key, empty);

      return true;
    },
    begin(context: string) {
      const current = drafts.read(key);

      if (!key || current.sending) return null;

      const retry =
        current.retry?.context === context ? current.retry : { context, key: crypto.randomUUID() };

      drafts.write(key, { ...current, retry, sending: true });

      return retry.key;
    },
    finish(id: string, accepted: boolean) {
      const current = drafts.read(key);

      if (current.retry?.key !== id) return;
      drafts.write(key, accepted ? empty : { ...current, sending: false });
    },
  };
}
