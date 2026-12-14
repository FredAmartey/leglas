export type NameCheck =
  | { kind: "reset"; value: string }
  | { kind: "same" }
  | { kind: "set"; value: string }
  | { kind: "taken"; by: string };

const fold = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();

export function checkName(
  raw: string,
  title: string,
  names: ReadonlyMap<string, string>,
): NameCheck {
  const value = raw.trim().replace(/\s+/g, " ");
  const current = names.get(title) ?? title;

  if (value === "" || value === title) {
    return current === title ? { kind: "same" } : { kind: "reset", value: title };
  }

  if (value === current) return { kind: "same" };

  for (const [other, name] of names) {
    if (other !== title && fold(name) === fold(value)) return { kind: "taken", by: name };
  }

  return { kind: "set", value };
}
