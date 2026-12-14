import type { Preview } from "./types.js";

export type ReferenceInput = {
  displayName: string;
  preview: Preview | undefined;
  previewUrl: string;
  title: string;
};

export function absoluteUrl(url: string, origin: string): string {
  try {
    return new URL(url, origin).toString();
  } catch {
    return url;
  }
}

export function referenceText({ displayName, preview, previewUrl, title }: ReferenceInput): string {
  const shownAs = displayName === title ? "" : ` (shown as ${JSON.stringify(displayName)})`;
  const note = preview?.note ? ` — ${preview.note}` : "";
  const tags = preview?.tags.length ? ` [${preview.tags.join(", ")}]` : "";

  const lines = [`Leglas direction ${JSON.stringify(title)}${shownAs}${note}${tags}`];

  if (preview?.file) lines.push(`Source: ${preview.file}`);
  else if (preview?.branch) lines.push(`Branch: ${preview.branch}`);
  else if (preview) lines.push(`Route: ${preview.url}`);
  lines.push(`Preview: ${previewUrl}`);

  if (preview?.basedOn) lines.push(`A variant of: ${preview.basedOn}`);

  lines.push(
    "",
    "Inspect this direction in full:",
    `  npx leglas show ${JSON.stringify(title)} --json`,
  );

  return lines.join("\n");
}
