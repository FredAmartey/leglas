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

The CLI, the MCP server and a running Leglas share files. Inside each process, [the queue](packages/server/src/file-lock.ts) lets one writer per path try the file lock at a time. It hands the next writer its turn even after a failure. A waiter that sees no new acquisition for a full check interval leaves the queue and cannot write later. The interval is twice the file lock retry budget.

A SQLite transaction on a separate empty `.guard` file gives each process one turn. SQLite releases the turn when the process exits. The queue and registry stay in JSON. The 60 retries wait 200 ms each for previews or 40 ms for requests. The transaction never waits on a busy database synchronously.

While holding the turn, the writer creates a file symlink at the old `.lock` path. Its target deliberately does not exist. This blocks an older writer’s directory creation. A delayed heartbeat has nothing to timestamp. An older client sees a missing target and retries directory creation instead of trying to remove a stale directory. After a crash the next updated writer checks the link target under the SQLite transaction before reusing the marker. Use local storage with SQLite locking and permission to create file symlinks. On Windows, ask your administrator for that permission before upgrading. A directory junction could be removed by an older writer. Leave the empty guard file in place.

The preview server returns an empty body for zero-byte files without opening them. This covers the guard under any file name. On POSIX, closing another descriptor for the guard in the same process can drop its SQLite lock. Never open the guard from other code in a writer process.

### Recovering after a crash

- If an updated writer died, retry with the updated CLI or MCP server. Do this before switching back to an older version. Version 1.5.1 cannot recover the new file lock.
- If an older writer left a directory, stop every CLI, server and MCP host writing to this project first. Check the directory is empty. Only then use `rmdir` on the affected `.leglas/previews.json.lock` or `.leglas/requests.json.lock` and retry. Leave the JSON files alone. A paused writer looks just like a dead one until it resumes.
- Two older processes can still lose a save if they reclaim the same directory. Upgrade all writers together when possible.

## Installing an update

A check that finishes during installation must preserve the install state and pinned version. Otherwise the interface can offer a second installation. See [update handling](packages/server/src/update.ts) and [the concurrent check test](packages/server/src/update.test.ts).

## Keeping the public API stable

A field description can appear in the declarations an npm consumer reads. Changing even a documentation tag inside a published type can change the [recorded API](api-surface.txt). Run the [snapshot test](scripts/api-surface.test.ts) after building. Review the difference before updating the snapshot. Keep the field documentation intact when only the lint policy changes.

## Running the checks

Run `pnpm test:coverage` for the build, behavior tests and coverage limits. Run `pnpm lint` for the comment rule. The rule checks parsed comments. It leaves strings alone, including generated examples that users read in their own projects.
