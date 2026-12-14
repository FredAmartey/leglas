import type { Preview } from "../types.js";

function fold(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
}

// Allow a single edit in a whole name word. A short prefix or a word from a
// long description would make too many unrelated directions look plausible.
function near(word: string, term: string) {
  if (term.length < 4 || Math.abs(word.length - term.length) > 1) return false;
  let i = 0;

  while (i < term.length && term[i] === word[i]) i++;

  if (word.length !== term.length) {
    const [long, short] = word.length > term.length ? [word, term] : [term, word];

    return long.slice(i + 1) === short.slice(i);
  }

  return (
    word.slice(i + 1) === term.slice(i + 1) ||
    (word[i] === term[i + 1] && word[i + 1] === term[i] && word.slice(i + 2) === term.slice(i + 2))
  );
}

type Match = { rank: number; detail?: string | undefined };

function matchDirection(
  preview: Preview,
  displayName: string,
  needle: string,
  terms: readonly string[],
): Match | null {
  const name: string = fold(displayName);
  const title = displayName === preview.title ? name : fold(preview.title);
  const outsideName = terms.filter((term) => !name.includes(term));
  const missing = outsideName.filter((term) => !title.includes(term));

  if (!missing.length) {
    const rank =
      name === needle || title === needle
        ? 0
        : name.startsWith(needle) || title.startsWith(needle)
          ? 1
          : 2;

    return { rank, detail: outsideName.length ? preview.title : undefined };
  }

  const { note, tags, askedFor, branch, file, url } = preview;

  const sources = [note, ...tags, askedFor, branch, file, url].flatMap((field) =>
    field ? [{ field, text: fold(field) }] : [],
  );

  let detail: string | undefined;
  let typo = false;

  for (const term of missing) {
    const source = sources.find(({ text }) => text.includes(term));

    if (source) {
      // The first tag already appears in the badge beside the title.
      if (source.field !== tags[0]) detail ??= source.field;
      continue;
    }

    if (
      typo ||
      ![name, title].some((n) => n.split(/[^\p{L}\p{N}]+/u).some((word) => near(word, term)))
    ) {
      return null;
    }

    typo = true;
  }

  return { rank: typo ? 5 : missing.length < terms.length ? 3 : 4, detail };
}

export function searchDirections(
  previews: readonly Preview[],
  renames: Readonly<Record<string, string>>,
  query: string,
) {
  const needle = fold(query);
  const terms = needle.split(/[\s._/=#?&-]+/u).filter(Boolean);

  if (terms.length === 0) terms.push(needle);
  const hits = new Map<string, Match>();

  for (const preview of previews) {
    const match = matchDirection(preview, renames[preview.title] ?? preview.title, needle, terms);

    if (match) hits.set(preview.title, match);
  }

  return hits;
}

export function rankedFamilies(
  showing: string[],
  basedOnMap: ReadonlyMap<string, string>,
  hits: ReadonlyMap<string, Match> | null,
) {
  if (!hits) return basedOnMap;
  const rank = (title: string) => hits.get(title)?.rank;
  showing.sort((a, b) => (rank(a) ?? 0) - (rank(b) ?? 0));

  // Keep families together within a rank. A note on a parent shouldn't pull
  // it ahead of an exact title match on its child.
  return new Map([...basedOnMap].filter(([child, parent]) => rank(child) === rank(parent)));
}
