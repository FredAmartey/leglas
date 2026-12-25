# Engineering decisions

Start with the behavior a change could break. Keep the explanation here when it spans several functions. Keep a short safety note beside a guard when the order of two operations matters.

## Stopping a request

A user can press Stop before the provider has started a child process. [The runner](packages/server/src/agents/runner.ts) registers cancellation before starting the provider. A late click for the previous request must leave its successor alone. A silence timeout ends that attempt. Switching to a second transport could repeat work.

[Runner tests](packages/server/src/agents/runner.test.ts) exercise cancellation during startup and stopping an unresponsive child. When changing the queue, also check that a failure becomes visible only after the write attempt finishes.

## Retrying a generation

A stopped process can still finish a write. [Generation](packages/server/src/generation/generation.ts) serializes restores per slot. The retry waits for the previous attempt and checks both the switch and the directory before writing a placeholder. A sibling component might exist without appearing in the switch.

[Generation tests](packages/server/src/generation/generation.test.ts) cover a late render, a retry during a write and a collision with an existing file.

## Closing a share

A viewer can lose access while waiting. Recheck the grant when work starts. A stop can also arrive while the server binds a port. [Sharing](packages/server/src/share/share.ts) closes the new listener if a stop won the race. [Share tests](packages/server/src/share/share.test.ts) exercise both cases.

## Writing the queue and the registry

The CLI, the MCP server and a running Leglas are separate processes that write the same files. [The file lock](packages/server/src/file-lock.ts) has to stay for them. Writers inside one process wait in a line first, so only one of them polls the lock. A writer's patience starts when it asks and is spent by every pause the line makes for that lock. Starting it at the front of the line would make twenty writers behind a stuck lock fail one after another. Counting pauses means a slow machine waits longer. A long line that keeps moving refuses nobody.

A lock left by a killed process counts as dead after ten seconds. Clearing it takes a second lock and a second look at its age. Without them, two waiting processes can both see the dead lock, and the slower one deletes the lock the faster one just took. An older Leglas does not take the second lock, so that race is only closed between processes that have this version.

[File lock tests](packages/server/src/file-lock.test.ts) cover a stuck writer, a slow line, a lock held elsewhere and a dead lock. The [registry](packages/server/src/config/local-previews.test.ts) and [queue](packages/server/src/requests/requests.test.ts) tests check the order. The registry waits long enough to outlast a dead lock. The request queue gives up sooner, and the interface then says the request was not queued.

## Installing an update

A check that finishes during installation must preserve the install state and pinned version. Otherwise the interface can offer a second installation. See [update handling](packages/server/src/update.ts) and [the concurrent check test](packages/server/src/update.test.ts).

## Keeping the public API stable

A field description can appear in the declarations an npm consumer reads. Changing even a documentation tag inside a published type can change the [recorded API](api-surface.txt). Run the [snapshot test](scripts/api-surface.test.ts) after building. Review the difference before updating the snapshot. Keep the field documentation intact when only the lint policy changes.

## Running the checks

Run `pnpm test:coverage` for the build, behavior tests and coverage limits. Run `pnpm lint` for the comment rule. The rule checks parsed comments. It leaves strings alone, including generated examples that users read in their own projects.
