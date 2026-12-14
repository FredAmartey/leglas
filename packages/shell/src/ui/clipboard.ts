export type CopyOutcome = "blocked" | "copied";

export type CopyDeps = {
  clipboard?: { writeText: (text: string) => Promise<void> } | undefined;
  legacy?: ((text: string) => boolean) | undefined;
};

export function execCopy(text: string): boolean {
  const field = document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.style.cssText = "position:fixed;top:-1000px;opacity:0";
  document.body.append(field);
  field.select();

  try {
    return document.execCommand("copy");
  } finally {
    field.remove();
  }
}

export function browserCopy(): CopyDeps {
  return {
    clipboard: typeof navigator === "undefined" ? undefined : navigator.clipboard,
    legacy: typeof document === "undefined" ? undefined : execCopy,
  };
}

export async function copyText(text: string, deps: CopyDeps = browserCopy()): Promise<CopyOutcome> {
  if (deps.clipboard) {
    try {
      await deps.clipboard.writeText(text);

      return "copied";
    } catch {}
  }

  try {
    if (deps.legacy?.(text)) return "copied";
  } catch {}

  return "blocked";
}
