# `@henryqw/pi-subagent`

Delegate bounded tasks to Pi workers. Workers share your current checkout. A native Pi widget shows their progress.

## Install

Requires Pi 1.8.0 or later in the 1.x series.

```sh
pi install npm:@henryqw/pi-subagent
```

If you use Billion Context for compression, set `pi.subagents` to `false` in `~/.config/billion-context/billion-context.json`. If you set `BILI_CONFIG_FILE`, edit that file instead. Restart Pi after you change the setting.

Configure the required role profiles with `/task-models`. Pi shows workers in the current terminal. Shared-checkout writes require `lsof` for process checks.

## Use

Ask a scout to trace a function and report the relevant files. Main uses `delegate_task` to dispatch the work. Use `/subagent` to inspect worker sessions, stop a worker, or review recovery actions. The terminal widget shows each direct worker’s task, model, activity, and measured usage.

Print and JSON sessions receive the direct result in the tool call. Saved interactive and remote control sessions group ready results into one follow-up at a turn boundary. After a restart on the same host, Pi starts eligible reads on the original session branch and returns one workflow result. Unsaved sessions receive results inline. Set `wait` to `true` for an inline answer in these sessions.

Direct workers share 4,096 bytes of inline answer text per request. A short answer appears once. The result links to a private file for each oversized answer. A chain passes the complete answer to its next worker. A dependent receives a verified file reference when its prerequisite excerpt is incomplete.

Use the `scout`, `reviewer`, `implementer`, `planner`, or `oracle` role. Main can cancel an owned workflow with `mode: "cancel"` and its exact `id`. After a restart, the same call stops a recovered native writer and releases its checkout reservation. It finds the writer by its saved PID and the process lease that it held from spawn. Other recovered records need the user in `/subagent`.

The [delegation measurements](./docs/measurement.md) compare parent results and report live worker usage.

Direct writes immediately affect your checkout. The extension holds the checkout until it verifies that the worker and its lease holders stopped.

Each writer can run up to three acceptance checks within the configured worker timeout. Checks require `/usr/bin/python3`. Linux also requires `libseccomp.so.2`. On macOS, checks that use `posix_spawn` to start children receive a permission error.

A writer can correct one failed check if the workflow has corrections left. Set `maxCorrections` to zero to disable corrections. After a final acceptance failure, inspect the edits and close the workflow to release the checkout.

```json
{
  "mode": "direct",
  "role": "implementer",
  "name": "Repair token refresh",
  "access": "write",
  "task": "Repair token refresh and run its tests. Report the changes and results."
}
```

Use `dependsOn` to start a task when its named prerequisites pass. After an interruption, Main can continue eligible read tasks from the saved branch. Inspect partial changes before starting another writer.

Use `/subagent` to inspect saved work from earlier versions. The [orchestration contract](./docs/orchestration.md) covers roles, parallel tasks, cancellation, and recovery.
