import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, normalize } from "node:path";
import { isJsonRecord, isString, parseJson } from "../json.js";
import type { GenerationFailure } from "./generation.js";
import { targetFor } from "../requests/requests.js";
import { pascal } from "./prompts.js";
import { RECORDS_DIR, setOfKey } from "./record.js";
import { findSwitch, readDirections, placeholderSource } from "./switch-file.js";

export async function locateDirection(
  cwd: string,
  url: string,
  switches = new Map<string, Promise<string | null>>(),
) {
  const target = targetFor(url);

  if (!target) return null;
  const surface = basename(dirname(target));
  const key = basename(target, ".tsx");

  if (!key.startsWith(surface + "-")) return null;
  const search = switches.get(surface) ?? findSwitch(cwd, surface);
  switches.set(surface, search);
  const switchPath = await search;

  if (!switchPath) return null;
  const root = await realpath(cwd);
  const source = await readFile(join(cwd, switchPath), "utf8");
  const matches = readDirections(source).filter((item) => item.key === key);
  const direction = matches[0];

  if (matches.length !== 1 || direction?.from !== "./" + key || direction.name !== pascal(key))
    return null;
  const file = join(dirname(switchPath), key + (switchPath.endsWith(".jsx") ? ".jsx" : ".tsx"));

  if ((await realpath(join(cwd, file))) !== join(root, file)) return null;
  const body = await readFile(join(cwd, file), "utf8");

  return {
    file,
    switchPath,
    surface,
    key,
    placeholder: body === placeholderSource(direction.name),
  };
}

const failureCodes = [
  "cancelled",
  "stopped",
  "missing-agent",
  "not-signed-in",
  "provider-overloaded",
  "provider-limit",
  "needs-trust",
  "not-registered",
  "agent-error",
  "agent-silent",
  "too-slow",
  "not-written",
  "broken",
  "unreadable-plan",
  "same-failure",
  "unexpected",
  "outside-file",
] as const satisfies readonly GenerationFailure["code"][];

export async function previousAttempt(
  cwd: string,
  slot: { key: string; file: string; title: string },
) {
  const id = await setOfKey(cwd, slot.key);

  if (!id) return null;
  const record = parseJson(await readFile(join(cwd, RECORDS_DIR, id, "set.json"), "utf8"));

  if (!isJsonRecord(record) || !Array.isArray(record.directions) || !isString(record.brief))
    return null;

  for (const d of record.directions) {
    if (
      !isJsonRecord(d) ||
      d.key !== slot.key ||
      !isString(d.file) ||
      normalize(d.file) !== slot.file ||
      !Array.isArray(d.attempts)
    )
      continue;
    const last = d.attempts.at(-1);

    if (!isJsonRecord(last) || last.title !== slot.title) continue;
    const failure = last.failure;

    return {
      brief: record.brief,
      agent: record.agent,
      state: last.state,
      code: isJsonRecord(failure) ? failureCodes.find((code) => code === failure.code) : undefined,
      message: isJsonRecord(failure) && isString(failure.message) ? failure.message : null,
    };
  }

  return null;
}
