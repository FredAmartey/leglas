#!/usr/bin/env node
import { createRequire } from "node:module";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { installShutdown } from "leglas";

import { CHANNEL_CAPABILITY, startChannel } from "./channel.js";
import { SERVER_INSTRUCTIONS } from "./instructions.js";
import { hostProject } from "./project.js";
import { registerLeglasTools } from "./tools.js";

function version(): string {
  const require = createRequire(import.meta.url);
  // SAFETY: The MCP package includes its own manifest with the published version.
  const pkg = require("../package.json") as { version: string };

  return pkg.version;
}

const server = new McpServer(
  { name: "leglas", version: version() },
  { capabilities: { experimental: CHANNEL_CAPABILITY }, instructions: SERVER_INSTRUCTIONS },
);

const project = hostProject(server.server, {
  cwd: process.cwd(),
  override: process.env["LEGLAS_PROJECT_DIR"],
  pluginRoot: process.env["LEGLAS_PLUGIN_ROOT"],
});

const tools = registerLeglasTools(server, { project });

let channel: { stop(): void } | null = null;

const shutdown = installShutdown(async () => {
  channel?.stop();
  await tools.shutdown();
  process.exit(0);
});

const transport = new StdioServerTransport();

transport.onclose = () => {
  void shutdown();
};

process.stdin.once("end", shutdown);

process.stdin.once("close", shutdown);

await server.connect(transport);

channel = startChannel(server, { project });
