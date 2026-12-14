import { createHash, randomUUID } from "node:crypto";
import { lstat, realpath, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import lockfile from "proper-lockfile";

import { normalizeConfig, type Preview } from "./config.js";

import { isJsonRecord, isString, parseJson, type JsonValue, type JsonRecord } from "../json.js";

/**
 * Local previews live with the other machine-local state, so exploration can't
 * reach a teammate; the committed config stays the only shared description.
 */
export const LOCAL_PREVIEWS_PATH = ".leglas/previews.json";

export type LocalPreview = Preview & { local: true };

/**
 * Written beside the registry and renamed over it, because the server reads it
 * for every interface read and a torn read drops each direction added since
 * boot.
 */
async function writeRegistry(path: string, stored: readonly object[]): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  // Indented so the file reads well when someone wonders where a preview came
  // from.
  await writeFile(temporary, `${JSON.stringify({ previews: stored }, null, 2)}\n`, "utf8");
  await rename(temporary, path).catch(async (cause: unknown) => {
    await rm(temporary, { force: true }).catch(() => {});
    throw cause;
  });
}

async function withRegistryLock<T>(cwd: string, mutate: () => Promise<T>): Promise<T> {
  const path = join(cwd, LOCAL_PREVIEWS_PATH);
  await mkdir(dirname(path), { recursive: true });

  const release = await lockfile.lock(path, {
    realpath: false,
    retries: { retries: 60, factor: 1, minTimeout: 200, maxTimeout: 200 },
  });

  try {
    return await mutate();
  } finally {
    await release();
  }
}

export type AddInput = {
  title: string;
  /** Absent for a file preview, whose url Leglas assigns at boot. */
  url?: string | undefined;
  note?: string | undefined;
  tags?: readonly string[] | undefined;
  /** Back the preview with a checkout of this branch instead of the running server. */
  branch?: string | undefined;
  /** A project-relative HTML file for Leglas to serve itself. */
  file?: string | undefined;
  /** The direction this preview is a variant of; the rail groups the family. */
  basedOn?: string | undefined;
  /** The change that was asked for, in the words that were typed. */
  askedFor?: string | undefined;
};

export async function readLocalPreviews(
  cwd: string,
): Promise<{ previews: LocalPreview[]; errors: string[] }> {
  const path = join(cwd, LOCAL_PREVIEWS_PATH);

  let raw: string;

  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    const code =
      error instanceof Error && "code" in error && isString(error.code) ? error.code : null;

    if (code === "ENOENT") {
      // Never added anything here; nothing to report.
      return { previews: [], errors: [] };
    }

    return {
      previews: [],
      errors: [
        `${LOCAL_PREVIEWS_PATH} could not be read (${code ?? "unknown error"}). Check its permissions and file type; nothing shared is lost.`,
      ],
    };
  }

  let parsed: JsonValue;

  try {
    parsed = parseJson(raw);
  } catch (error) {
    return {
      previews: [],
      errors: [
        `${LOCAL_PREVIEWS_PATH} is not valid JSON (${
          error instanceof Error ? error.message : String(error)
        }). Delete it to start over; nothing shared is lost.`,
      ],
    };
  }

  // Validated like the config, so a hand-edited file gets no weaker check. Only
  // the branch-devCommand pairing is relaxed, since devCommand lives in the
  // shared config and is checked where the two merge.
  const result = normalizeConfig(parsed, { requireDevCommand: false });

  if (result.config === null) {
    return {
      previews: [],
      errors: result.errors.map((error) => `${LOCAL_PREVIEWS_PATH}: ${error}`),
    };
  }

  return {
    previews: result.config.previews.map((preview) => ({ ...preview, local: true as const })),
    errors: [],
  };
}

export async function addLocalPreview(
  cwd: string,
  input: AddInput,
  shared: readonly Preview[],
): Promise<{ ok: boolean; error?: string }> {
  return withRegistryLock(cwd, async () => {
    const existing = await readLocalPreviews(cwd);

    if (existing.errors.length > 0) {
      return { ok: false, error: existing.errors.join(" ") };
    }

    const taken = [...shared, ...existing.previews].some(
      (preview) => preview.title === input.title,
    );

    if (taken) {
      return {
        ok: false,
        error: `A preview called ${JSON.stringify(input.title)} already exists. Titles identify previews, so they have to be unique.`,
      };
    }

    const candidate: JsonRecord = { title: input.title };

    if (input.url !== undefined) candidate.url = input.url;

    if (input.note !== undefined) candidate.note = input.note;

    if (input.tags !== undefined) candidate.tags = [...input.tags];

    if (input.branch !== undefined) candidate.branch = input.branch;

    if (input.file !== undefined) candidate.file = input.file;

    if (input.basedOn !== undefined) candidate.basedOn = input.basedOn;

    if (input.askedFor !== undefined) candidate.askedFor = input.askedFor;

    const check = normalizeConfig({ previews: [candidate] }, { requireDevCommand: false });

    if (check.config === null) {
      return { ok: false, error: check.errors.join(" ") };
    }

    await writeRegistry(join(cwd, LOCAL_PREVIEWS_PATH), [
      ...existing.previews.map(toStored),
      candidate,
    ]);

    return { ok: true };
  });
}

/**
 * Reading fills an empty url placeholder for a file preview; writing it back
 * would claim a url and a file at once and fail the next read, so it's dropped.
 */
function toStored(preview: LocalPreview): Omit<LocalPreview, "local" | "url"> & { url?: string } {
  const { local: _local, url, ...rest } = preview;

  return preview.file !== undefined && url === "" ? rest : { url, ...rest };
}

/**
 * Forgets local previews by title, when an exploration ends and its directions
 * leave the rail with their code.
 */
export async function dropLocalPreviews(
  cwd: string,
  titles: readonly string[],
  expected?: readonly LocalPreview[],
): Promise<number> {
  const result = await removeLocalPreviews(cwd, titles, undefined, expected);

  if (result.error) throw new Error(result.error);

  return result.deleted;
}

export function draftRevision(previews: readonly LocalPreview[]): string {
  return createHash("sha256").update(JSON.stringify(previews)).digest("base64url");
}

/** Check the confirmed drafts and remove them in one locked registry update. */
export async function removeLocalPreviews(
  cwd: string,
  titles: readonly string[],
  confirmation?: { revision: string | undefined },
  expected?: readonly LocalPreview[],
) {
  return withRegistryLock(cwd, async () => {
    const existing = await readLocalPreviews(cwd);

    if (existing.errors.length > 0) {
      return { deleted: 0, error: existing.errors.join(" "), status: 409 };
    }

    // Keep moves the exploration folder. A new sibling in it also invalidates
    // the plan, whereas Clear only confirms the selected drafts.
    if (expected && draftRevision(existing.previews) !== draftRevision(expected)) {
      return {
        deleted: 0,
        error: "The directions changed while Keep was running. Check the list and try again.",
        status: 409,
      };
    }

    const selected = new Set(titles);
    const matches = existing.previews.filter((preview) => selected.has(preview.title));

    if (confirmation?.revision !== undefined && draftRevision(matches) !== confirmation.revision) {
      return {
        deleted: 0,
        error: "The drafts changed. Cancel and reopen Clear local directions to review them.",
        status: 409,
      };
    }

    if (confirmation && matches.length !== selected.size) {
      return {
        deleted: 0,
        error: "Only machine-local directions can be deleted from the registry.",
        status: 400,
      };
    }

    if (matches.length === 0) return { deleted: 0 };
    const keep = existing.previews.filter((preview) => !selected.has(preview.title));

    await writeRegistry(join(cwd, LOCAL_PREVIEWS_PATH), keep.map(toStored));

    return { deleted: matches.length };
  });
}

/** Restoring reopens the archived exploration without touching the kept component. */
export async function restoreExploration(cwd: string, folder: string, shared: readonly Preview[]) {
  if (!/^\.leglas\/recovery\/[\w-]+$/.test(folder))
    throw new Error("Choose a recovery folder printed by Keep.");

  return withRegistryLock(cwd, async () => {
    const saved = join(cwd, folder);
    const archive = join(saved, "variants");
    const root = await realpath(cwd);

    if ((await realpath(archive)) !== join(root, folder, "variants"))
      throw new Error("Expected a local archive.");
    const data = parseJson(await readFile(join(saved, "previews.json"), "utf8"));

    if (
      !isJsonRecord(data) ||
      !isString(data.from) ||
      !/^\.leglas\/variants\/[\w-]+$/.test(data.from) ||
      !Array.isArray(data.previews)
    )
      throw new Error("Cannot read this exploration.");
    const target = join(cwd, data.from);
    const current = await readLocalPreviews(cwd);
    const additions = data.previews;

    const merged = [...shared, ...current.previews].map((p) =>
      p.file ? { title: p.title, file: p.file } : { title: p.title, url: p.url },
    );

    const check = normalizeConfig(
      { previews: [...merged, ...additions] },
      { requireDevCommand: false },
    );

    if (current.errors.length || (!check.config && additions.length))
      throw new Error(
        "Review the direction names before restoring. " +
          [...current.errors, ...check.errors].join(" "),
      );
    const parent = dirname(target);
    await mkdir(parent, { recursive: true });

    if (
      (await realpath(parent)) !== join(root, ".leglas/variants") ||
      (await lstat(target).catch(() => null))
    )
      throw new Error("Another exploration occupies " + data.from + ". Keep or move it first.");
    await rename(archive, target);

    try {
      await writeRegistry(join(cwd, LOCAL_PREVIEWS_PATH), [
        ...current.previews.map(toStored),
        ...additions.filter(isJsonRecord),
      ]);
    } catch (error) {
      await rename(target, archive);
      throw error;
    }

    return data.from;
  });
}
