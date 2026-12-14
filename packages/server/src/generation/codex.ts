import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { GENERATION_EFFORT } from "./claude.js";

import { isJsonRecord, isString, parseJson } from "../json.js";

const RESTRICTED = [
  "exec",
  "--json",
  "--ephemeral",
  "--skip-git-repo-check",
  "-c",
  `model_reasoning_effort=${GENERATION_EFFORT}`,
  "-c",
  "project_doc_max_bytes=0",
  "-c",
  "skills.include_instructions=false",
  "-c",
  "skills.bundled.enabled=false",
  ...[
    "multi_agent",
    "apps",
    "plugins",
    "memories",
    "goals",
    "browser_use",
    "computer_use",
    "image_generation",
  ].flatMap((feature) => ["-c", `features.${feature}=false`]),
];

const BARE = /^[A-Za-z0-9_-]+$/;

/**
 * The MCP servers the person's Codex config defines. `-c mcp_servers={}` leaves
 * them in place, so each is switched off by name; otherwise a set of three
 * started every server four times and their errors buried the failure lines.
 * @public
 */
export async function codexServers(home: string = defaultCodexHome()): Promise<string[]> {
  let config: string;

  try {
    config = await readFile(join(home, "config.toml"), "utf8");
  } catch {
    return [];
  }

  const names = new Set<string>();

  for (const match of config.matchAll(
    /^\s*\[\s*mcp_servers\s*\.\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*\]\s*(?:#.*)?$/gm,
  )) {
    const name = match[1] ?? match[2] ?? match[3] ?? "";

    if (BARE.test(name)) names.add(name);
  }

  return [...names];
}

export function defaultCodexHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME !== undefined && env.CODEX_HOME !== ""
    ? env.CODEX_HOME
    : join(homedir(), ".codex");
}

const serversOff = (servers: readonly string[]): string[] =>
  servers.flatMap((name) => ["-c", `mcp_servers.${name}.enabled=false`]);

/** The planner reads nothing and writes nothing. @public */
export function codexPlanArgs(prompt: string, servers: readonly string[]): string[] {
  return [...RESTRICTED, ...serversOff(servers), "-s", "read-only", prompt];
}

/** A builder writes inside the project and nowhere else. @public */
export function codexBuildArgs(prompt: string, servers: readonly string[]): string[] {
  return [...RESTRICTED, ...serversOff(servers), "-s", "workspace-write", prompt];
}

/**
 * The final answer in a Codex JSONL transcript: its last agent message. Codex
 * reports its own warnings as items too.
 * @public
 */
export function codexResultText(lines: readonly string[]): string | null {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim() ?? "";

    if (!line.startsWith("{")) continue;

    try {
      const event = parseJson(line);
      const item = isJsonRecord(event) ? event.item : undefined;

      if (
        isJsonRecord(event) &&
        event.type === "item.completed" &&
        isJsonRecord(item) &&
        item.type === "agent_message" &&
        isString(item.text)
      )
        return item.text;
    } catch {}
  }

  return null;
}
