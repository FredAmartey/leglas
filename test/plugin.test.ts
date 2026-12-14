import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import Ajv2020 from "ajv/dist/2020.js";
import { describe, expect, test } from "vitest";

const root = join(import.meta.dirname, "..");

const read = (path: string): string => readFileSync(join(root, path), "utf8");

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

const readJson = (path: string): { [key: string]: JsonValue } => JSON.parse(read(path));

const schema = (name: string): { [key: string]: JsonValue } =>
  readJson(`schemas/agent-plugins-1.0.0/${name}.schema.json`);

const validator = new Ajv2020({ strict: false, allErrors: true });

function violations(manifest: { [key: string]: JsonValue }, against: string): string[] {
  const validate = validator.compile(schema(against));

  if (validate(manifest)) return [];

  return (validate.errors ?? []).map(
    (error) => `${error.instancePath || "/"} ${error.message ?? "is invalid"}`,
  );
}

describe("the plugin manifests", () => {
  test("plugin.json conforms to the Agent Plugins schema", () => {
    expect(violations(readJson("plugin.json"), "plugin")).toEqual([]);
  });

  test("mcp.json conforms to the Agent Plugins schema", () => {
    expect(violations(readJson("mcp.json"), "mcp")).toEqual([]);
  });

  test("both manifests target the version of the standard we vendor", () => {
    for (const [manifest, name] of [
      ["plugin.json", "plugin"],
      ["mcp.json", "mcp"],
    ] as const) {
      expect(readJson(manifest)["$schema"]).toBe(schema(name)["$id"]);
    }
  });
});

function frontmatterField(source: string, field: string): string | null {
  const block = /^---\r?\n(.*?)\r?\n---/s.exec(source);

  if (block === null) return null;
  const line = new RegExp(String.raw`^${field}:[ \t]*(.*)$`, "m").exec(block[1] ?? "");

  if (line === null) return null;

  const value = (line[1] ?? "").trim();
  const quoted = /^(["'])(.*)\1$/.exec(value);

  return quoted !== null ? (quoted[2] ?? "") : value.replace(/\s+#.*$/, "").trim();
}

describe("the plugin's components", () => {
  test("every skill directory holds a SKILL.md naming itself", () => {
    const directories = readdirSync(join(root, "skills"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);

    expect(directories).not.toHaveLength(0);

    for (const directory of directories) {
      const source = read(`skills/${directory}/SKILL.md`);
      const where = `skills/${directory}/SKILL.md`;

      expect(frontmatterField(source, "name"), `${where} names a different skill`).toBe(directory);
      expect(frontmatterField(source, "description") ?? "", `${where} has no description`).not.toBe(
        "",
      );
    }
  });

  test("mcp.json launches the package this repository publishes", () => {
    type Server = { type: string; command?: string; args?: string[] };

    const manifest: { mcpServers: Record<string, Server> } = JSON.parse(read("mcp.json"));
    const servers = manifest.mcpServers;
    const published = readJson("packages/mcp/package.json")["name"];

    const launched = Object.values(servers)
      .filter((server) => server.type === "stdio")
      .flatMap((server) => [server.command ?? "", ...(server.args ?? [])]);

    expect(launched).toContain(published);
  });

  test("the plugin version matches both published packages", () => {
    const declared = readJson("plugin.json")["version"];

    expect(readJson("packages/cli/package.json")["version"]).toBe(declared);
    expect(readJson("packages/mcp/package.json")["version"]).toBe(declared);
  });
});
