export const REFERENCE_TYPES: readonly string[] = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
];

export const REFERENCE_CAP = 4;

export const REFERENCE_BYTES_CAP = 10_000_000;

export type ReferenceStatus = "uploading" | "ready" | "failed";

export type ReferenceDraft = {
  key: string;
  name: string;
  type: string;
  bytes: number;
  url: string;
  status: ReferenceStatus;
  id: string | null;
};

export type FileLike = { name: string; type: string; size: number };

export function isReferenceImage(file: FileLike): boolean {
  return REFERENCE_TYPES.includes(file.type);
}

export type Refusal = "too-many" | "too-big" | "not-an-image";

export type Admission<T> = { accepted: T[]; refused: { file: T; why: Refusal }[] };

export function admit<T extends FileLike>(
  current: readonly ReferenceDraft[],
  files: readonly T[],
): Admission<T> {
  const accepted: T[] = [];
  const refused: { file: T; why: Refusal }[] = [];
  let room = Math.max(0, REFERENCE_CAP - current.length);

  for (const file of files) {
    if (!isReferenceImage(file)) {
      refused.push({ file, why: "not-an-image" });
      continue;
    }

    if (file.size > REFERENCE_BYTES_CAP) {
      refused.push({ file, why: "too-big" });
      continue;
    }

    if (room === 0) {
      refused.push({ file, why: "too-many" });
      continue;
    }

    room -= 1;
    accepted.push(file);
  }

  return { accepted, refused };
}

export function refusalMessage(
  refused: readonly { file: FileLike; why: Refusal }[],
): string | null {
  const first = refused[0];

  if (first === undefined) return null;
  const many = refused.length > 1;

  switch (first.why) {
    case "too-many":
      return `Up to ${REFERENCE_CAP} images can ride with a change. ${
        many ? `${refused.length} were` : "One was"
      } left off.`;
    case "too-big":
      return `${many ? "Some images are" : "That image is"} over 10MB, which is more than an agent needs. Left off.`;
    case "not-an-image":
      return many
        ? "Only PNG, JPEG, WebP and GIF images can be attached."
        : `${displayName(first.file.name)} is not an image Leglas can attach. PNG, JPEG, WebP or GIF.`;
  }
}

export function displayName(name: string): string {
  const trimmed = name.replace(/\s+/g, " ").trim();

  return trimmed === "" ? "image" : trimmed;
}

export function headerName(name: string): string {
  const ascii = displayName(name)
    .replace(/[^\x20-\x7E]/g, "")
    .trim();

  return (ascii === "" ? "image" : ascii).slice(0, 80);
}

export function describeBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;

  if (kb < 1024) return `${Math.round(kb)} KB`;
  const mb = kb / 1024;

  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

export function referenceIds(drafts: readonly ReferenceDraft[]): string[] {
  return drafts.flatMap((draft) =>
    draft.status === "ready" && draft.id !== null ? [draft.id] : [],
  );
}

export function sendBlocker(drafts: readonly ReferenceDraft[]): "uploading" | "failed" | null {
  if (drafts.some((draft) => draft.status === "failed")) return "failed";

  if (drafts.some((draft) => draft.status === "uploading")) return "uploading";

  return null;
}

export function carriesFiles(types: ArrayLike<string> | readonly string[] | undefined): boolean {
  if (types === undefined) return false;

  return Array.from(types).includes("Files");
}
