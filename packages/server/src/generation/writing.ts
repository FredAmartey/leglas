import { resolve } from "node:path";

import { isJsonRecord, isString, isNumber, parseJson } from "../json.js";

// Only literal display data crosses into the preview. Expressions, event
// handlers, component calls and arbitrary tool inputs stay out of the page.
export type PreviewPart = {
  parent: number;
  tag: string;
  text?: string;
  css?: string;
  className?: string;
  id?: string;
  image?: string;
};

const tags = new Set(
  "main section article header footer aside nav figure figcaption div span strong small em b i p h1 h2 h3 h4 h5 h6 a button img hr br ul ol li dl dt dd time label blockquote pre code table thead tbody tr td th style".split(
    " ",
  ),
);

function quoted(value: string) {
  try {
    const text = parseJson(value);

    return isString(text) ? text : undefined;
  } catch {
    // A delta can split an escape sequence.
  }

  return undefined;
}

function expression(source: string, start: number) {
  let depth = 0;
  let quote = "";

  for (let i = start; i < source.length; i++) {
    const c = source.charAt(i);

    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === "'" || c === '"' || c === "`") quote = c;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i + 1;
  }

  return -1;
}

function declarations(value: string) {
  const css: string[] = [];

  for (const match of value.matchAll(
    /(?:^|[,{])\s*([a-zA-Z]+)\s*:\s*(?:"([^"]*)"|'([^']*)'|(-?[\d.]+))\s*(?=[,}])/g,
  )) {
    const key = match[1]!.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());

    const unit =
      match[4] &&
      !/^(?:opacity|flex|font-weight|z-index|line-height|order|flex-grow|flex-shrink|grid-(?:row|column)(?:-start|-end)?)$/.test(
        key,
      )
        ? "px"
        : "";

    css.push(key + ":" + (match[2] ?? match[3] ?? match[4]) + unit);
  }

  return css.join(";");
}

// This small JSX subset stops at incomplete syntax. Never evaluate a draft
// to guess a missing value. The checked project frame supplies the full app.
function renderPrefix(source: string, name: string): PreviewPart[] {
  const component = source.indexOf("function " + name + "(");

  if (component < 0) return [];
  const root = /\breturn\s*\(?\s*(?=<[a-z])/.exec(source.slice(component));

  if (!root) return [];
  const initial = new Map<string, boolean>();
  const setup = source.slice(component, component + root.index);

  for (const binding of setup.matchAll(
    /\bconst\s*\[\s*(\w+)\s*,\s*\w+\s*\]\s*=\s*(?:React\.)?useState\(\s*(true|false)\s*\)/g,
  )) {
    initial.set(binding[1]!, binding[2] === "true");
  }

  let cursor = component + root.index + root[0].length;
  const stack: number[] = [];
  const parts: PreviewPart[] = [];
  let visible = false;
  const attr = /\s+([\w-]+)(?:\s*=\s*("[^"]*"|'[^']*'|\{))?/y;

  scan: while (cursor < source.length && parts.length < 500 && stack.length < 64) {
    const parent = stack.at(-1) ?? -1;
    const part = parts[parent];

    if (source[cursor] === "{") {
      const end = expression(source, cursor);

      if (end < 0) break;

      // Only a literal label or a pair of literal labels with a known initial
      // boolean can be shown before React runs. Unknown expressions stay inert.
      if (part?.tag === "button") {
        const label = source.slice(cursor + 1, end - 1).trim();

        const choice = /^(\w+)\s*\?\s*("[^"\\]*"|'[^'\\]*')\s*:\s*("[^"\\]*"|'[^'\\]*')$/.exec(
          label,
        );

        const condition = choice && initial.get(choice[1]!);
        const value = choice && condition !== undefined ? choice[condition ? 2 : 3]! : label;

        if (/^(?:"[^"\\]+"|'[^'\\]+')$/.test(value)) {
          parts.push({ tag: "#text", text: value.slice(1, -1), parent });
          visible = true;
        }
      }

      if (part?.tag === "style") {
        const literal = source.slice(cursor + 1, end - 1).trim();

        if (/^`[^`]*`$/.test(literal) && !literal.includes("${")) part.text = literal.slice(1, -1);
      }

      cursor = end;
      continue;
    }

    if (source[cursor] !== "<") {
      const next = source.slice(cursor).search(/[<{]/);

      if (next < 0) break;
      const text = source.slice(cursor, cursor + next).replace(/\s*\n\s*/g, " ");

      if (part && text.trim() && part.tag !== "style") {
        parts.push({ tag: "#text", text, parent });
        visible = true;
      }

      cursor += next;
      continue;
    }

    const token = /^<(\/?)([a-z][\w-]*)\b/.exec(source.slice(cursor));

    if (!token) break;
    const tag = token[2]!;

    if (!tags.has(tag)) break;
    cursor += token[0].length;

    if (token[1]) {
      if (source[cursor] !== ">" || part?.tag !== tag) break;
      stack.pop();
      cursor++;

      if (!stack.length) break;
      continue;
    }

    const node: PreviewPart = { tag, parent };

    while (cursor < source.length) {
      attr.lastIndex = cursor;
      const field = attr.exec(source);

      if (!field) break;
      cursor = attr.lastIndex;
      const raw = field[2];

      if (!raw) continue;

      if (raw === "{") {
        const end = expression(source, cursor - 1);

        if (end < 0) break scan;

        if (field[1] === "style" && source[cursor] === "{")
          node.css = declarations(source.slice(cursor, end - 1));
        cursor = end;
      } else {
        const value = raw.slice(1, -1);

        if (field[1] === "className") node.className = value;

        if (field[1] === "id") node.id = value;

        if (tag === "img" && field[1] === "src" && /^\/(?![/\\])/.test(value)) node.image = value;
      }
    }

    const end = /^\s*(\/?)>/.exec(source.slice(cursor));

    if (!end) break;
    cursor += end[0].length;

    if (!end[1]) stack.push(parts.length);
    parts.push(node);

    if (node.image) visible = true;
  }

  if (parts.at(-1)?.tag === "style" && !parts.at(-1)?.text) parts.pop();

  return visible ? parts : [];
}

const MAX_INPUT = 96 * 1024;

// Claude sends a JSON string inside each stream event. Decode only after
// the exact destination is known and a complete chunk of JSX is available.
export function observeWrite(
  cwd: string,
  file: string,
  name: string,
  publish: (parts: PreviewPart[]) => void,
) {
  let index: number | undefined;
  let input = "";
  let published = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function flush() {
    clearTimeout(timer);
    timer = undefined;

    const header = /^\s*\{\s*"file_path"\s*:\s*("(?:\\.|[^"\\])*")\s*,\s*"content"\s*:\s*"/.exec(
      input,
    );

    if (!header) return;
    const path = quoted(header[1]!);

    if (!path || resolve(cwd, path) !== resolve(cwd, file)) return;
    const rest = input.slice(header[0].length);
    const source = quoted('"' + rest.replace(/"\s*\}\s*$/, "") + '"');

    if (!source) return;
    const parts = renderPrefix(source, name);

    if (parts.length > published) {
      published = parts.length;
      publish(parts);
    }
  }

  function take(line: string) {
    let packet;

    try {
      packet = parseJson(line);
    } catch {
      return false;
    }

    if (!isJsonRecord(packet) || packet.type !== "stream_event") return false;
    const event = packet.event;

    if (
      !isJsonRecord(event) ||
      !isNumber(event.index) ||
      !Number.isSafeInteger(event.index) ||
      event.index < 0
    )
      return true;

    if (event.type === "content_block_start") {
      const tool = event.content_block;

      if (!published && isJsonRecord(tool) && tool.type === "tool_use" && tool.name === "Write") {
        index = event.index;
        input = "";
      }
    } else if (index === event.index) {
      const delta = event.delta;

      if (event.type === "content_block_stop") {
        flush();
        index = undefined;
      } else if (
        isJsonRecord(delta) &&
        delta.type === "input_json_delta" &&
        isString(delta.partial_json)
      ) {
        input += delta.partial_json;

        if (input.length > MAX_INPUT) {
          input = "";
          index = undefined;
        } else timer ??= setTimeout(flush, 70);
      }
    }

    return true;
  }

  return {
    take,
    close: () => {
      clearTimeout(timer);
    },
  };
}
