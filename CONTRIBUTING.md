# Contributing

Leglas is a pnpm workspace. Node 24 or newer.

```sh
pnpm install
pnpm build         # build every package
pnpm test          # the suite, build included
pnpm test:coverage # the suite with coverage and its caps, as CI runs it
pnpm typecheck     # every package
pnpm format        # prettier, over everything but prose and vendored files
pnpm lint          # oxlint with the anti-slop rules in tools/oxlint
pnpm site          # the homepage, docs and changelog, into dist/site
pnpm bench         # check boot, idle and repeat visits against bench/ceilings.json
```

## Where things are

| Path              | What it is                                                                                          |
| ----------------- | --------------------------------------------------------------------------------------------------- |
| `packages/server` | The local server: config, the proxy, the API, the request queue, the agent runner, sharing, branch previews and building sets |
| `packages/shell`  | The interface, a React application built with Vite                                                  |
| `packages/cli`    | The `leglas` binary                                                                                 |
| `packages/mcp`    | The `leglas-mcp` stdio server for agent hosts                                                       |
| `skills/leglas`   | The agent skill. With `plugin.json` and `mcp.json` at the root it makes the repository an Agent Plugin |
| `schemas`         | The Agent Plugins schemas, vendored so the manifests validate without the network                   |
| `site`            | The homepage, the manual's pages under `/docs/`, the changelog page and the release notes           |
| `scripts`         | `pnpm api:update`, which records the public API surface in `api-surface.txt`                        |
| `test`            | Tests about the repository itself: the manifests, the publish workflow, what the CLI tells people to type |
| `docs`            | The manual the README links to: using the interface, sharing, setting up a project, agents, the command line, and how Leglas is built |
| `evals`           | A Harbor benchmark cut from this repository's own fixes, for running coding agents against Leglas; see `evals/README.md` |
| `bench`           | `pnpm bench`: the journeys Leglas is counted on, the fixture app they run against and the ceilings each count is held to |

Tests sit beside the code they test, in the same directory.

[How Leglas is built](docs/architecture.md) is the longer answer: what runs
where, how the packages depend on each other, where state lives and the
path a change request takes from the interface to an agent and back.

## Comments in code

See [Engineering decisions](ENGINEERING.md) for the constraints behind these checks, the code they affect and the tests to run.

Use names, types and tests to explain new code. `pnpm lint` rejects new
prose comments. Keep legal notices, required tool directives, type annotations
and public API docs marked `@public`. JSDoc inside exported types, interfaces
and function parameter types ships in declarations and needs no extra tag.
Use `SAFETY:` for a safety invariant or
`External:` with a source URL for an upstream constraint.

The rule checks existing code too. Fix the underlying problem before
removing a workaround and its explanation.

## Ways to help

Bugs and ideas go in [issues](https://github.com/FredAmartey/leglas/issues);
the forms ask for what makes a report actionable. A security problem goes
through [private reporting](SECURITY.md) instead. A small fix to the docs is
welcome as a pull request with no issue first. For anything larger, open an
issue before writing code so the shape can be agreed on. Everyone here
follows the [code of conduct](CODE_OF_CONDUCT.md).

## Working on it

To try a change against a real app, build, then run the built CLI from
that app's directory:

```sh
pnpm build
cd ../some-app && node ../leglas/packages/cli/dist/bin.js
```

To work on the interface with live reload, run a Leglas server in one
terminal and `pnpm --filter @leglas/shell dev` in another.

## Before opening a pull request

- `pnpm test`, `pnpm typecheck`, `pnpm lint` and `pnpm format:check` pass. CI
  runs all four, the suite as `pnpm test:coverage`; `pnpm format` fixes the
  last one.
- CI also fails when more lines or branches go uncovered than the caps in
  `vitest.config.ts` allow. If it trips, compare `coverage/coverage-summary.json`
  (attached to the failed run) with main's to find the files your change left
  untested, and cover them. Code that really can't be tested may raise a cap
  by what it adds, said in the pull request; a removed or skipped test never
  does. If your change leaves fewer uncovered, lower the caps to CI's new
  count plus the slack the config names. A run over part of the suite always
  trips both caps, since every source file counts.
- If your change touches what the packages export, run `pnpm api:update`
  and commit `api-surface.txt`. It is the record of the public surface, and
  a patch release is refused when it has moved since the previous one.
- If your change touches how Leglas reads an agent CLI's login, run the live
  check as well, since CI has no agent CLIs. List only the ones you're signed
  in to: `LEGLAS_LIVE_AGENTS=claude,codex pnpm vitest run agents/agents.test`.
- Add an entry to the Unreleased section of `CHANGELOG.md`. Say what a
  user would notice and what to do about it, in plain words, and end it the
  way the existing entries do, with the name of what it reaches in backticks
  and parentheses: the CLI, the MCP server or the plugin. The changelog page
  and the GitHub release notes are made from `CHANGELOG.md` alone.
- A change to the interface comes with a screenshot of it, before and
  after where that helps.
- A new page in the manual is linked from `docs/README.md` and named in
  `PAGES` in `site/docs.ts`, which is the order the site shows them in. A
  page that is committed and not named there fails the suite.
- Links in `README.md` are absolute. The file is also the npm package
  page, and npm resolves relative links against `packages/cli`, where
  nothing they point at exists.

## Counting journeys

`pnpm bench` boots Leglas on the app in `bench/fixture`, opens it in headless
Chrome and counts three journeys. Boot counts processes, requests and sockets.
Idle counts requests, live frames and processes over the next minute. Reopen
leaves the page, adds a direction and counts interface requests on the
first visit back in the same browser. It checks
that the page fetches the document and current config, paints the baseline
and shows the new direction before the next scheduled poll.
Run `node bench/run.ts --journey reopen` after building to check that visit alone.
CI runs all three on every pull request. Each count has one ceiling in
`bench/ceilings.json`. A count above its ceiling fails. So does one below it until `pnpm bench:update`
lowers the ceiling, which you commit with the change that earned it. Raising
one takes `pnpm bench --raise <journey.count> --why "<reason>"`, which logs the
reason, and CI refuses a ceiling that rose without one. Times and memory are
printed beside the counts and never fail anything. It needs Chrome or Chromium
(or `LEGLAS_BROWSER` naming one) and `lsof`, and takes about a minute and a
quarter; `--journey boot` takes seconds.

## Pull requests

Say what changed and why, and what you ran to check it. Keep the change to
the one thing the title names. A maintainer may run an automated review on
the pull request; it answers only to people with write access, so do not
wait on it.

## Releases

Releases are cut by maintainers and are tag-driven: set the same version
in both packages and `plugin.json`, turn the changelog's Unreleased section
into that version with a title for what the release was about, push a
`v<version>` tag, and CI runs the suite and publishes through npm trusted
publishing. A tag that disagrees with the manifests is refused. No npm
token exists anywhere in the project.

The [site](https://leglas.vercel.app/) is the homepage, the manual under
`/docs/` and the [changelog](https://leglas.vercel.app/changelog/), written by
`site/build.ts` and built by Vercel from `vercel.json` on every push. `main`
is the live site, and every pull request gets a preview.
