# 022. Retire pi-subagent and pi-cron

- **Status:** accepted
- **Date:** 2026-11-16

The original decision removed `@henryqw/pi-subagent` and `@henryqw/pi-cron` from the active workspace. Both moved to `deprecated/`. Archives are excluded from workspace execution, tests, and publishing. At retirement, npm marked every existing version as deprecated.

At retirement, direct delegation moved to `npm:billion-context` and `acp_delegate`. Scheduled jobs remain archived. The installer does not remove the retired packages, because there is no replacement install.

## Restore Pi Subagent

On 2026-12-04, Pi Subagent returned to `extensions/` for development and measurement. Version 30 restores the public package and installer entry. Pi uses `delegate_task` for native workers. Older registry versions retain their retirement warnings. Pi Cron remains archived.

Version 31 starts native Pi workers in existing checkouts and displays them in the Pi widget. A request containing writes holds checkout admission. Each writer runs alone within its request. Readers with satisfied prerequisites can run together. Saved isolated requests remain available for inspection.

## Automate native workflows

| Decision | Reason |
| --- | --- |
| Group ready background results on the originating session branch. | Main can act on several results in one turn. |
| Dispatch named tasks when their prerequisites succeed. | Independent readers can finish while another task waits for evidence. |
| Permit one correction after a definite failed check. | A second failure returns evidence to Main and ends the correction loop. |
| Recover eligible reads after a same-host restart. | A persisted claim prevents duplicate launches. An uncertain writer might already have edited the checkout. |

## Worktree writers

| Decision | Reason |
| --- | --- |
| A direct request can set `isolation: "worktree"`. Each writer then works and commits in its own Git worktree and branch, and holds no checkout admission. | Independent writers can run in parallel without the retired isolated engine. |
| After the workflow ends, the extension cherry-picks each succeeded branch into Main's checkout under a short checkout reservation, then removes that worktree and branch. A conflict aborts the cherry-pick and leaves that branch and every later branch for Main. | Integration was a fixed sequence of Main tool calls for each writer. The reservation keeps Main's own writes out of the operation. A failed, rejected or conflicting writer keeps its work for inspection. |
| The extension commits what a worktree writer leaves uncommitted, except `.context/pi-harness`. | A writer that forgot to commit had finished work that the task rejected. Pi runtime state can hold install logs and is never committed. |
| A worktree writer is still a writer for recovery and completion rules. | A restarted Pi cannot prove the old worker stopped, so it never dispatches the workflow again. |
