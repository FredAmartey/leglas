import type { Preview } from "../types.js";

export type PreviewScan =
  { url: string; status: "complete"; signature: string | null } | { url: string; status: "failed" };

export type PreviewScans = Readonly<Record<string, PreviewScan>>;

export type PreviewScanOutcome =
  { status: "complete"; signature: string | null } | { status: "failed" };

function currentScan(preview: Preview, scans: PreviewScans): PreviewScan | null {
  const scan = scans[preview.title];

  return scan?.url === preview.url ? scan : null;
}

export function forgetScans(
  scans: PreviewScans,
  titles: Iterable<string>,
): Record<string, PreviewScan> {
  let next: Record<string, PreviewScan> | null = null;

  for (const title of titles) {
    if (!(title in scans)) continue;
    next ??= { ...scans };
    delete next[title];
  }

  return next ?? scans;
}

export function replacedPanes(
  previous: ReadonlyMap<string, string>,
  current: ReadonlyMap<string, string>,
): string[] {
  const replaced: string[] = [];

  for (const [title, identity] of current) {
    const before = previous.get(title);

    if (before !== undefined && before !== identity) replaced.push(title);
  }

  return replaced;
}

export function recordScan(scans: PreviewScans, preview: Preview, outcome: PreviewScanOutcome) {
  const record: PreviewScan =
    outcome.status === "complete"
      ? { url: preview.url, status: "complete", signature: outcome.signature }
      : { url: preview.url, status: "failed" };

  const current = scans[preview.title];

  const sameOutcome =
    (current?.status === "failed" && record.status === "failed") ||
    (current?.status === "complete" &&
      record.status === "complete" &&
      current.signature === record.signature);

  if (current?.url === record.url && sameOutcome) {
    return scans;
  }

  return { ...scans, [preview.title]: record };
}

export function scanSignatures(previews: readonly Preview[], scans: PreviewScans) {
  const signatures: Record<string, string | null> = {};

  for (const preview of previews) {
    const scan = currentScan(preview, scans);

    if (scan?.status === "complete") signatures[preview.title] = scan.signature;
  }

  return signatures;
}

export function scanQueue(previews: readonly Preview[], scans: PreviewScans): Preview[] {
  return previews.filter((preview) => {
    if (!preview.url?.startsWith("/")) return false;

    return currentScan(preview, scans) === null;
  });
}
