# Command line

```text
leglas init                Prepare a project and teach its agents
leglas [options]           Start the server and open the interface
leglas new <surface>       Scaffold a branch point for a surface
leglas explore <surface>   Brief an agent's exploration of a surface, or build it
leglas classify            Decide where a direction should live
leglas add --title T --url U   Register a preview on this machine
leglas list                Show every preview, shared and local
leglas log [entry]         What past explorations decided
leglas show <title>        Everything Leglas knows about one direction
leglas share [title] [title]  Share the rail, one direction or a pair
leglas link [title] [title]   A link that opens the interface on them
leglas remove <title>...   Take directions this machine registered off the rail
leglas requests            Show change requests made from the interface
leglas watch --run "<cmd>" Hand each request to your agent as it arrives
leglas keep <title> --to <path>  Keep a winner in app source
leglas keep --undo <folder>      Reopen an archived exploration
```

`--json` on any command prints a single machine-readable envelope, except
`watch`, which runs until it is stopped and prints one JSON line per event
(below). `--port` chooses Leglas's own port and `--user-port` your dev server's;
`--config` names a config file instead of searching upward. Every
command's options are under `leglas <command> --help`.

What each command is for, from an agent's side, is in
[Working with agents](agents.md#what-an-agent-runs).

Add, remove, Keep and Clear local directions share a registry lock. If the
registry stays busy, retry the command after the other writer finishes.

## Keep a winner

Run `npx leglas keep "Aurora" --to src/components/Hero.tsx` for a direction
scaffolded by `leglas new` or built with the app's supported switcher.
Choose a new file. When the original already lives in app source, Keep
copies it, leaves the switcher and all directions in place and returns
`null` for both `removed` and `recovery`. Retry unfinished builds first.

For a scaffolded exploration, Keep checks the component syntax
and rewrites direct relative imports for the destination. Move dependencies
out of the draft folder first. If a path cannot be resolved or the decision
log cannot be written, fix the reported problem and retry.

On success, point the app at the named export in the new file and run your
normal build. Keep does not run project code to verify the build, check path
aliases or rewrite the component that imports the switcher. Each decision has
its own Markdown file and any available screenshots. Use `npx leglas log` to
find earlier decisions, including multiple winners on the same date.

### Recover an exploration

When Keep archives drafts, it prints a folder under `.leglas/recovery/` and returns it as `recovery`
in JSON and MCP results. This folder stays local until you remove it. After an
interruption, look there for the affected surface.

Run `npx leglas keep --undo .leglas/recovery/hero-ABC123` using the actual
folder from Keep. Agents can call the MCP tool `keep` with just `undo` set
to that folder. This restores the draft files and local rail entries. It
leaves the winner, any edits to it and the decision log in place. Reconnect
the switcher yourself if you changed its import. Resolve any conflicting
folder or direction name before retrying.

For a manual recovery after an interruption, follow these steps.

1. Open the folder’s `previews.json` and check the original directory in `from`
   and the chosen destination in `to`.
2. If the original directory is absent, copy the archived `variants` directory
   back to that path. If it exists, compare the files first to protect later edits.
3. Run `npx leglas list`. For each missing local direction, use
   `npx leglas add --title "Aurora" --url "/?v-hero=aurora"` with its saved
   title, URL and optional metadata. Leave other registrations alone.
4. Reconnect the switcher if you changed its import. Verify the preview before
   removing any kept code or recovery files.

## Watch as JSON

`leglas watch --json` prints one JSON object per line as things happen, each
with an `event`:

| `event` | When | Other fields |
| --- | --- | --- |
| `watching` | The loop has started | `command`, what each request runs; `agent`, the agent picked in the interface or `null` |
| `started` | A request was handed to the agent | `id`, `title`, `intent`, `target` |
| `done` | The agent exited 0 and the request left the queue | `id`, `title` |
| `failed` | The agent failed; the request stays in the queue and is not retried | `id`, `title`, `code`, `reason` |
| `error` | Reading the queue failed; the loop carries on | `message` |
| `stopped` | Ctrl-C or SIGTERM stopped the loop | |

The agent's own output goes to stderr, so stdout carries only these lines. If
watch cannot start, it prints the usual `{ "ok": false, "error": … }` envelope
and exits 1.
