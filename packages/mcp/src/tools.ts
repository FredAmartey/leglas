import { readFile } from "node:fs/promises";

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { resolve } from "node:path";

import {
  DEFAULT_EXPLORE_COUNT,
  DEFAULT_PORT,
  DEFAULT_SHARE_REACH,
  MAX_PORT,
  MAX_SHOW_WIDTH,
  MIN_SHOW_WIDTH,
  addRefusal,
  fromRefusal,
  isOwnCapture,
  run,
  runAdd,
  runClassify,
  runExplore,
  runInit,
  runKeep,
  runRestore,
  runLink,
  runList,
  runNew,
  runRemove,
  runRequests,
  runShare,
  runShow,
  shareRefusal,
  showRefusal,
  type RunResult,
} from "leglas";
import { z } from "zod";

import { createEngagement, type Engagement } from "./engagement.js";
import type { Project } from "./project.js";

/**
 * Each tool calls the same run function as the CLI and returns its --json
 * envelope: one implementation, two faces. The schemas carry the CLI's limits
 * and each tool checks its rules first, so what the CLI refuses is refused
 * here too.
 */

/** A capture path is useful only when the CLI returned it as text. */
function hasCaptureFile(value: unknown): value is { screenshot: { file: string } } {
  return (
    typeof value === "object" &&
    value !== null &&
    "screenshot" in value &&
    typeof value.screenshot === "object" &&
    value.screenshot !== null &&
    "file" in value.screenshot &&
    typeof value.screenshot.file === "string"
  );
}

type CaptureDeps = { log(line: string): void; error(line: string): void };

/** The CLI's shape for a failure, so a host parses this like any other. */
function refused(error: string): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify({ ok: false, error }) }], isError: true };
}

async function capture(
  invoke: (deps: CaptureDeps) => Promise<{ exitCode: number }> | { exitCode: number },
): Promise<CallToolResult> {
  const lines: string[] = [];

  const deps: CaptureDeps = {
    log: (line) => lines.push(line),
    error: (line) => lines.push(line),
  };

  const { exitCode } = await invoke(deps);

  // The envelope is the last JSON line. Anything else captured rides along so a
  // surprise shows.
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];

    if (line === undefined || !line.startsWith("{")) continue;

    try {
      JSON.parse(line);

      return { content: [{ type: "text", text: line }], isError: exitCode !== 0 };
    } catch {
      // Not the envelope; keep looking.
    }
  }

  return { content: [{ type: "text", text: lines.join("\n") }], isError: exitCode !== 0 };
}

/**
 * Runs a command in the project, or reports there isn't one. The project is
 * located on the first call and held.
 */
async function inProject(
  project: Project,
  invoke: (cwd: string, deps: CaptureDeps) => Promise<{ exitCode: number }> | { exitCode: number },
): Promise<CallToolResult> {
  const located = await project.locate();

  if (!located.ok) return refused(located.reason);

  return capture((deps) => invoke(located.directory, deps));
}

export type LeglasTools = {
  /** Stop anything the tools started. Wired to the transport's close. */
  shutdown(): Promise<void>;
};

export function registerLeglasTools(
  server: McpServer,
  options: { project: Project; engagement?: Engagement },
): LeglasTools {
  const project = options.project;

  // One viewer per MCP process, held so a host that dies never leaves a dev
  // server running.
  let viewer: RunResult | null = null;

  // Queue work over MCP counts as attachment, as with watch, so the embedded
  // runner doesn't race the host's agent.
  const engagement = options.engagement ?? createEngagement();

  server.registerTool(
    "start",
    {
      title: "Start the Leglas viewer",
      description:
        "Boot the Leglas server for this project and return the interface URL. " +
        "Idempotent per session: calling it again returns the running viewer. " +
        "When building a set, call this first and give the user the URL before " +
        "any direction exists: the rail updates live, so they watch the set fill in.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        port: z
          .number()
          .int()
          .min(0)
          .max(MAX_PORT)
          .optional()
          .describe(
            `Port for Leglas itself; defaults to ${DEFAULT_PORT}, next free if taken. 0 takes any free port.`,
          ),
      },
    },
    async ({ port }) => {
      if (viewer !== null) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: true, url: viewer.url, alreadyRunning: true }),
            },
          ],
        };
      }

      return inProject(project, async (cwd, deps) => {
        const result = await run(
          { port, userPort: undefined, configPath: undefined, open: false, json: true, cwd },
          { open: async () => {}, log: deps.log },
        );

        viewer = result;

        return result;
      });
    },
  );

  server.registerTool(
    "add",
    {
      title: "Register a preview",
      description:
        "Register a design direction on this machine so it appears in the rail. " +
        "The rail picks it up within seconds, so when building a set register " +
        "each direction as it lands rather than the whole set at the end. " +
        "Use branch for a direction that lives on its own git branch. " +
        "Then call show with screenshot: true to look at what you registered. While Leglas " +
        "runs, interfaceUrl in the result opens the interface on this direction: give it to " +
        "the user once the direction looks right.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        title: z.string().min(1).describe("Unique title; identifies the preview."),
        url: z
          .string()
          .min(1)
          .optional()
          .describe('Root-relative ("/?v-hero=aurora") or absolute URL. Omit for a file preview.'),
        note: z.string().optional().describe("One line on the idea, shown under the title."),
        tags: z.array(z.string()).optional(),
        branch: z
          .string()
          .optional()
          .describe("Back the preview with a checkout of this git branch."),
        file: z
          .string()
          .optional()
          .describe("Project-relative HTML file for Leglas to serve itself; no dev server needed."),
        basedOn: z
          .string()
          .optional()
          .describe("Title of the direction this is a variant of; the rail groups the family."),
        askedFor: z
          .string()
          .optional()
          .describe(
            "The change this direction was asked for, in the words that were typed. " +
              "Pass it verbatim when building a variant someone requested; the rail shows it.",
          ),
      },
    },
    async ({ title, url, note, tags, branch, file, basedOn, askedFor }) => {
      const preview = { title, url, note, tags, branch, file, basedOn, askedFor };
      const refusal = addRefusal(preview);

      if (refusal !== null) return refused(refusal);

      return inProject(project, (cwd, deps) => runAdd({ preview, json: true, cwd }, deps));
    },
  );

  server.registerTool(
    "list",
    {
      title: "List previews",
      description:
        "Every preview, shared and local, with its URL and backing branch if any, and while " +
        "Leglas runs an interfaceUrl that opens the interface on it.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: {},
    },
    async () => inProject(project, (cwd, deps) => runList({ json: true, cwd }, deps)),
  );

  server.registerTool(
    "show",
    {
      title: "Inspect one direction",
      description:
        "Everything Leglas knows about one direction: its full entry, the source file behind " +
        "it, the variants based on it, the directions it is being compared against, and any " +
        "change requests still pending on it. Call this when handed a direction's reference " +
        "block. With screenshot: true, Leglas also renders the direction with a headless " +
        "browser and returns the image, so you can see what you built. Do this after registering " +
        "a direction and before saying it is done; width 390 shows the phone layout.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        title: z
          .string()
          .min(1)
          .describe("The direction's title, or the name the rail shows for it."),
        screenshot: z.boolean().optional(),
        width: z.number().int().min(MIN_SHOW_WIDTH).max(MAX_SHOW_WIDTH).optional(),
      },
    },
    async ({ title, screenshot, width }) => {
      const refusal = showRefusal({
        screenshot: screenshot ?? false,
        width: width ?? null,
        port: null,
      });

      if (refusal !== null) return refused(refusal);
      const located = await project.locate();

      if (!located.ok) return refused(located.reason);

      const result = await capture((deps) =>
        runShow(
          {
            title,
            json: true,
            screenshot: screenshot ?? false,
            width: width ?? null,
            port: null,
            cwd: located.directory,
          },
          deps,
        ),
      );

      if (screenshot !== true || result.isError === true) return result;
      const text = result.content.find((entry) => entry.type === "text");

      if (text === undefined || text.type !== "text") return result;

      try {
        const envelope: unknown = JSON.parse(text.text);

        if (!hasCaptureFile(envelope)) return result;
        const file = envelope.screenshot.file;

        // A stale record can point the loopback socket at something else, so
        // only a real file in this project's captures is read.
        if (!(await isOwnCapture(located.directory, file))) {
          return result;
        }

        const image = await readFile(resolve(located.directory, file));

        return {
          ...result,
          content: [
            ...result.content,
            { type: "image" as const, data: image.toString("base64"), mimeType: "image/png" },
          ],
        };
      } catch {
        return result;
      }
    },
  );

  server.registerTool(
    "link",
    {
      title: "Link into the interface",
      description:
        "A URL that opens the Leglas interface on one direction, or on two side by side, the " +
        "second on the right. Name none for the rail. Give it to the user when a direction is " +
        "ready to look at, or when asking them to choose between two. Needs a running Leglas, " +
        "so call start first.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: {
        titles: z
          .array(z.string().min(1))
          .max(2)
          .optional()
          .describe("None opens the rail; one opens that direction; two put them side by side."),
      },
    },
    async ({ titles }) =>
      inProject(project, (cwd, deps) =>
        runLink({ titles: titles ?? [], port: null, json: true, cwd }, deps),
      ),
  );

  server.registerTool(
    "classify",
    {
      title: "Decide where a direction should live",
      description:
        "Before writing a direction, declare what it will touch and learn whether it can be " +
        "additive in the running app or needs its own checkout, with the reason and the steps.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: {
        changes: z
          .array(
            z.object({
              path: z.string().min(1).describe("Project-relative path."),
              kind: z
                .enum(["change", "rewrite"])
                .describe(
                  '"change": create or wire up. "rewrite": alter what an existing file renders.',
                ),
            }),
          )
          .min(1),
      },
    },
    async ({ changes }) =>
      inProject(project, (cwd, deps) => runClassify({ changes, json: true, cwd }, deps)),
  );

  server.registerTool(
    "explore",
    {
      title: "Brief an exploration",
      description:
        "What a set for a surface needs and how it registers here. Directions must genuinely " +
        "disagree; with basedOn, variants of that direction must not. The designs themselves are " +
        "yours. Run before building a set.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: {
        surface: z.string().min(1),
        count: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe(`How many; default ${DEFAULT_EXPLORE_COUNT}.`),
        basedOn: z
          .string()
          .min(1)
          .optional()
          .describe(
            "An existing direction's title: ask for variants of it instead of new directions.",
          ),
      },
    },
    async ({ surface, count, basedOn }) =>
      capture((deps) =>
        // The brief is the same wherever it is read from; it touches no project.
        runExplore(
          { surface, count: count ?? DEFAULT_EXPLORE_COUNT, basedOn: basedOn ?? null, json: true },
          deps,
        ),
      ),
  );

  server.registerTool(
    "scaffold",
    {
      title: "Scaffold a branch point",
      description:
        "Create a switcher and a first direction for a surface under .leglas/variants/. " +
        "With from, the baseline re-exports the component that renders the surface today.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        surface: z.string().min(1),
        from: z.string().optional().describe("Path of the component rendering this surface today."),
        print: z.boolean().optional().describe("Print the scaffold instead of writing it."),
      },
    },
    async ({ surface, from, print }) => {
      const refusal = fromRefusal(from);

      if (refusal !== null) return refused(refusal);

      return inProject(project, (cwd, deps) =>
        runNew({ surface, print: print ?? false, json: true, from, cwd }, deps),
      );
    },
  );

  server.registerTool(
    "keep",
    {
      title: "Keep a winner",
      description:
        "Keep a scaffolded winner in a new source file. Check relative imports, log the decision " +
        "and archive the drafts off the rail. The recovery field names their local folder.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: {
        title: z.string().min(1).optional().describe("Title of the direction to keep."),
        to: z
          .string()
          .min(1)
          .optional()
          .describe("Path in real source where the winner should live."),
        undo: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Pass only the recovery folder from Keep to reopen archived drafts. Leaves the winner untouched.",
          ),
      },
    },
    async ({ title, to, undo }) => {
      if (undo && title === undefined && to === undefined)
        return inProject(project, (cwd, deps) =>
          runRestore({ cwd, folder: undo, json: true }, deps),
        );

      if (!title || !to || undo) return refused("Provide title and to together, or undo alone.");

      return inProject(project, (cwd, deps) => runKeep({ title, to, json: true, cwd }, deps));
    },
  );

  server.registerTool(
    "remove",
    {
      title: "Remove directions",
      description:
        "Take directions this machine registered off the rail, as the rail's delete does; a " +
        "running rail drops them on its next read. A direction the project's config lists is " +
        "refused, since it belongs to the project, and one refusal removes nothing. The files " +
        "behind a direction stay where they are. Use it only when the user asks.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: {
        titles: z
          .array(z.string().min(1))
          .min(1)
          .describe("Each direction's title, or the name the rail shows for it."),
      },
    },
    async ({ titles }) =>
      inProject(project, (cwd, deps) => runRemove({ titles, json: true, cwd }, deps)),
  );

  server.registerTool(
    "share",
    {
      title: "Share directions",
      description:
        "Share directions with someone who has no copy of the project: the whole rail, one " +
        "direction, or two side by side, through a tunnel, and return the link. Use it only when " +
        "the user asks to share: whoever holds the link reaches the running app. A share that is " +
        "already running is returned, not replaced. Pass stop to end it and every link to it, " +
        "rotate to end every link and start one new through a new tunnel, or revoke to end one " +
        "link, named by its url, localUrl or id from the share.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        titles: z
          .array(z.string().min(1))
          .max(2)
          .optional()
          .describe(
            "None shares the rail; one shares it alone; two are compared, the second on the right.",
          ),
        reach: z
          .enum(["open", "listed"])
          .optional()
          .describe(
            "open lets viewers reach the whole app. listed serves only the paths the share lists, " +
              "including the assets observed while rendering selected local previews.",
          ),
        stop: z.boolean().optional(),
        rotate: z.boolean().optional(),
        revoke: z.string().min(1).optional(),
      },
    },
    async ({ titles, reach, stop, rotate, revoke }) => {
      const refusal = shareRefusal({
        titles: titles ?? [],
        reach,
        tunnel: null,
        stop: stop ?? false,
        rotate: rotate ?? false,
        revoke: revoke ?? null,
      });

      if (refusal !== null) return refused(refusal);

      return inProject(project, (cwd, deps) =>
        runShare(
          {
            titles: titles ?? [],
            reach: reach ?? DEFAULT_SHARE_REACH,
            tunnel: null,
            stop: stop ?? false,
            rotate: rotate ?? false,
            revoke: revoke ?? null,
            port: null,
            json: true,
            cwd,
          },
          deps,
        ),
      );
    },
  );

  server.registerTool(
    "requests",
    {
      title: "Collect change requests",
      description:
        "Pending change requests made from the interface, each naming the direction and the file " +
        "behind it. Call this when starting work in a project that uses Leglas, and again before " +
        "changing any direction: the user may have described the change from the interface while " +
        "you worked, and collecting marks it picked up there. Pass clear once they are done: it " +
        "drops what you collected and reports anything that arrived since, which is yours to do next.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: {
        clear: z.boolean().optional(),
      },
    },
    async ({ clear }) => {
      // Touched on every call, empty queue included: an agent that asks is
      // about to act. Awaited first so the runner has backed off before this
      // session collects anything.
      await engagement.touch();

      return inProject(project, (cwd, deps) =>
        runRequests({ json: true, clear: clear ?? false, cwd }, deps),
      );
    },
  );

  server.registerTool(
    "init",
    {
      title: "Prepare a project",
      description:
        "Write the AGENTS.md section, a starter config, and the gitignore entry into this project.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        force: z.boolean().optional().describe("Rewrite the AGENTS.md section if it exists."),
      },
    },
    async ({ force }) =>
      inProject(project, (cwd, deps) => runInit({ cwd, force: force ?? false, json: true }, deps)),
  );

  return {
    shutdown: async () => {
      const running = viewer;
      viewer = null;
      await engagement.stop().catch(() => {});
      await running?.stop().catch(() => {});
    },
  };
}
