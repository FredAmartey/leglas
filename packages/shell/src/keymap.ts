export type KeyAction =
  | { kind: "commands" }
  | { kind: "help" }
  | { kind: "jump"; index: number }
  | { kind: "move"; delta: 1 | -1 }
  | { kind: "note" }
  | { kind: "pair" }
  | { kind: "rail" }
  | { kind: "request" }
  | { kind: "search" }
  | { kind: "split" }
  | { kind: "tools" };

export type Keystroke = {
  key: string;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  typing?: boolean;
};

export const MAX_JUMP = 9;

export function resolveKey(stroke: Keystroke): KeyAction | null {
  if (
    (stroke.metaKey || stroke.ctrlKey) &&
    !stroke.altKey &&
    stroke.shiftKey &&
    stroke.key.toLowerCase() === "p"
  )
    return { kind: "commands" };

  if (
    (stroke.metaKey || stroke.ctrlKey) &&
    !stroke.altKey &&
    !stroke.shiftKey &&
    stroke.key.toLowerCase() === "k"
  ) {
    return { kind: "search" };
  }

  if (stroke.typing) return null;

  if (stroke.metaKey || stroke.ctrlKey || stroke.altKey) return null;

  const { key } = stroke;

  if (key === "?") return { kind: "help" };

  if (key === "ArrowDown") return { kind: "move", delta: 1 };

  if (key === "ArrowUp") return { kind: "move", delta: -1 };

  const letter = key.length === 1 ? key.toLowerCase() : "";

  if (letter === "a") return { kind: "note" };

  if (letter === "h") return { kind: "pair" };

  if (letter === "c") return { kind: "split" };

  if (letter === "b") return { kind: "rail" };

  if (letter === "r") return { kind: "request" };

  if (letter === "t") return { kind: "tools" };

  if (key.length === 1 && key >= "1" && key <= String(MAX_JUMP)) {
    return { kind: "jump", index: Number(key) - 1 };
  }

  return null;
}

export type Shortcut = {
  keys: readonly string[];
  join?: string;
  label: string;
};

export function searchCap(mac: boolean): string {
  return mac ? "⌘Cmd+K" : "Ctrl+K";
}

export function shortcutList(mac: boolean, viewer = false, continuity = true): readonly Shortcut[] {
  const all: readonly (Shortcut & { changes?: boolean })[] = [
    { keys: ["↑", "↓"], label: "Move between directions" },
    { keys: ["1", "9"], join: "to", label: "Jump straight to a direction" },
    { keys: ["C"], label: "Compare against the direction you were last on" },
    ...(continuity && !viewer ? [{ keys: ["H"], label: "Hold a comparison or return to it" }] : []),
    { keys: ["R"], label: "Ask for a change to this direction", changes: true },
    { keys: ["A"], label: "Annotate the design: point at what is wrong", changes: true },
    { keys: [searchCap(mac)], label: "Search" },
    { keys: [mac ? "⌘Cmd+Shift+P" : "Ctrl+Shift+P"], label: "Commands" },
    { keys: ["B"], label: "Collapse or open the rail" },
    { keys: ["T"], label: "Open or close the Leglas dev tool menu" },
    { keys: ["?"], label: "This list" },
    { keys: ["Esc"], label: "Clear the search, or close what is open" },
  ];

  const listed: Shortcut[] = [];

  for (const { changes, ...shortcut } of all) {
    if (!(viewer && changes)) listed.push(shortcut);
  }

  return listed;
}
