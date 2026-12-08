# Orchestration and package-author API

Main sends bounded work to native Pi processes in the current checkout. The Pi widget displays each worker.

## Direct contract

Direct mode selects one single, parallel, or chain workflow:

```json
{
  "mode": "direct",
  "role": "scout",
  "name": "Inspect auth flow",
  "task": "Return the relevant files and risks.",
  "access": "read",
  "kind": "text",
  "modelClass": "fast"
}
```

```json
{
  "mode": "direct",
  "tasks": [
    { "role": "scout", "name": "Inspect service", "task": "Inspect the service boundary.", "access": "read" },
    { "role": "reviewer", "name": "Inspect tests", "task": "Inspect the test contract.", "access": "read" }
  ]
}
```

```json
{
  "mode": "direct",
  "chain": [
    { "role": "scout", "name": "Collect evidence", "task": "Collect exact evidence.", "access": "read" },
    { "role": "reviewer", "name": "Review evidence", "task": "Review this report:\n{previous}", "access": "read" }
  ]
}
```

Unknown properties and mixed shapes are rejected.

### Delegation fields

Each entry has:

| Field | Required | Contract |
| --- | --- | --- |
| `role` | yes | Effective configured Role name |
| `name` | yes | Short display name without terminal controls |
| `task` | yes | Non-empty task packet |
| `access` | yes | `read` or `write`; Main's honest classification, not enforced |
| `paths` | no | Write tasks only: 1 to 32 repo-relative globs (`path.matchesGlob` syntax, such as `src/**`). The change report flags changed paths outside them. A report only, not enforced |
| `dependsOn` | no | In `tasks`, names the prerequisites that must succeed before this entry starts. |
| `verification` | no | For a writer, supplies `criteria` and executable `checks`. |
| `continueFrom` | no | Direct reference such as `D7.1`; continues that finished worker's Pi session. `role` must equal the recorded Role |
| `kind` | no | `text` only (default); direct `changeset` is rejected |
| `modelClass` | no | `fast`, `balanced`, `frontier`, `ultra`, or `fav` route |
| `model` | no | `provider/modelId`; replaces only the route model |

An explicit model must support the route's thinking level. A read can retry one transient operating-system launch failure (`EAGAIN`) when no child started. Both attempts use the original deadline and budget.

Direct `changeset` is rejected. Use `verification` to attach acceptance checks. Resource validation and recursive-delegation exclusions apply to every task. A request becomes a write request when any task declares `access: "write"`.

### Prerequisites and acceptance checks

```json
{
  "mode": "direct",
  "tasks": [
    {
      "role": "implementer", "name": "Repair refresh", "access": "write",
      "task": "Repair refresh handling in the current checkout.",
      "verification": {
        "criteria": "The refresh regression test passes.",
        "checks": [{ "executable": "node", "args": ["--test", "test/refresh.test.js"], "timeoutMs": 10000 }]
      }
    },
    {
      "role": "reviewer", "name": "Review repair", "access": "read",
      "dependsOn": ["Repair refresh"], "task": "Review the repair and its tests."
    }
  ]
}
```

Use unique names in a dependency graph. Unknown prerequisites and cycles fail before launch. A dependent receives up to 4,096 bytes of prerequisite answer excerpts. For each truncated excerpt, the runtime supplies a `fullAnswer` field with the private file path, byte count, and SHA-256 digest. Pi verifies the bytes and gives the dependent a private read-only copy. A missing or changed file blocks that dependent. Short answers need no reference. The result preserves the original task order.

Each writer accepts up to three checks. Each check runs the specified executable and arguments in the writer's checkout, with its process lease. Use only checks authorized for that checkout. Each check stops at the shorter of its requested deadline and the configured worker maximum runtime (`timeout.maxMinutes`). Each check retains up to 8,192 bytes of combined output. A definite nonzero exit permits one correction per writer while the workflow has corrections left. The workflow shares `maxCorrections` across its writers. Set it to zero to return the failed check immediately. After a final acceptance failure or a timeout, the writer releases the checkout when its termination and check quiescence are proved; inspect its edits before you build on them. A cancellation or an unproved termination keeps the checkout until explicit cleanup.

Acceptance checks require `/usr/bin/python3`. Linux requires `libseccomp.so.2`. Pi installs an inherited kernel policy before starting the executable. Children must stay in the supervised process group. On macOS, checks can use fork and exec. Programs that require `posix_spawn` receive a permission error because its spawn attributes can create a separate group. For Node test files on macOS, use `node --test --test-isolation=none` on Node versions that provide this option.

Saved background requests record step intent before launch. After a same-host restart, Pi starts eligible unstarted reads on the original session branch. It checks their roles, resources, and saved evidence before launch. Recovery requires saved execution limits and applies the stricter of the saved and current limits. Interrupted workers count toward the concurrency limit. Recovery continues the original authorized tool call. Pi checks project trust and tool availability again before launch. For a chain, Pi substitutes the complete preceding answer wherever the task uses `{previous}`. It verifies any saved file before substitution. Live and recovered chains accept up to 16 MiB (16,777,216 bytes) per expanded task, including the template text. Pi rejects a larger task before it starts the worker. Main receives the original workflow result after recovery. A durable claim prevents duplicate dispatch of the same packet. An interrupted writer requires termination evidence and inspection of partial changes. Recovery leaves its work in place.

### Dry run

Set `"dryRun": true` to preview Role, model, resources, access, and continuation eligibility before dispatch.

Read requests skip checkout admission and return plain text. Parallel `tasks` run concurrently up to `maxSubagents`; chains stay ordered. The extension does not enforce `read`. Results stay in request order.

Direct mode uses a native Pi child in every terminal. Before a write starts, Main saves its session and process lease identity in the admission journal. Checkout writers run alone within their request. Ready readers in a named dependency graph can run together. Release requires the observed child exit and two empty scans of the original lease. Every writer that ends without cancellation releases admission after the same proof, whether it succeeded, failed, reported `blocked`, or failed its acceptance checks. A failure or `blocked` report stops later writers in its request. A cancelled request or an unproved termination requires explicit cleanup. A write request whose Role has only read tools, and no extensions or MCP servers, is refused before admission. Checkout admission blocks every Main tool except read-only tools, whatever path or project the tool input names, because Main tools run from the session checkout. After a restart, `/subagent` provides journal recovery.

Native workers save a private Pi session and process lease. To continue a native worker, Main must have observed its process exit in this Pi process. The Role, checkout and last saved turn must match. Two lease scans must be empty. An interrupted turn can resume after these checks. Continuation after a Pi restart is unavailable. Use `{"mode":"cancel","id":"<exact workflow ID>"}` to stop locally owned work on the current branch. The `/subagent` menu also provides Close. Cancellation does not prove that detached descendants stopped.

Direct tasks use the declared tools, extensions, Skills, and MCP servers of the selected Role, including resources that can write. Authorization comes from your request and Main's bounded task packet, not from the capabilities of the Role. Name the permitted paths, actions, and exclusions. Preserve unrelated edits and staged changes. Authorize commits or external actions explicitly.

For example, a configured Git operator with `bash` can stage named pending files and commit them on the `fast` route.

Direct writes change Main's checkout immediately. They require no clean checkout. Main runs any declared acceptance checks. Edits remain in place after a failure. A write request cannot start while a direct writer owns the checkout. It also cannot start while a Main call that can write is in progress there.

A write request without named dependencies runs its tasks in sequence. It holds checkout admission after the initial handle returns. Competing direct writers and Main writes fail until the extension proves that all owned workers stopped. Parallel read requests still run concurrently.

A failed prerequisite blocks its descendants. Independent tasks can continue after a read failure. A terminal acceptance failure stops new graph dispatch. Uncertain writer termination stops graph dispatch. Chains replace each literal `{previous}` with the preceding successful answer and stop on failure. Task outcome and worker termination are separate.

After settlement, the coordinator releases admission only after observed process exit and two empty private process-lease scans. This proof requires native `lsof`. This automatic step sends no signals, so a background process that the worker started and that holds its lease keeps admission held. The coordinator removes no Git files, commits, or saved sessions. A failure stays a failure even when the coordinator releases admission.

Admission stays held if the close fails, identity changes, a leased child survives, or inspection is uncertain. In that case, open `/subagent`. Select the exact direct workflow. Then choose **Close/cancel-and-release ALL owned workers in this workflow** to cancel dispatch and try termination again. This action stops every owned worker of that workflow, not one selected worker.

The action checks session, branch, epoch, and live ownership. Recorded-only tasks cannot use local Close. Their separate recovery action cannot stop workers. After it observes the owned child exit, it sends `SIGTERM` to each process that holds the exact private lease of an owned worker. Then it sends `SIGKILL` to each process that survives. Before each signal, it scans the lease again for that PID, and it does not signal a PID that no longer holds the lease. If a holder survives, a scan fails, or ownership changes, admission stays held. Resolve the reported blocker, then do the same action again. A restart of Pi is not termination proof.

Inspect partial changes before new writes. To recover, never retry a commit or delete work without inspection.

For records from releases before 31.0.0, tab creation could time out or return an incomplete or mismatched identity. In that case, `/subagent` retains the allocation intent. This includes the workspace, checkout, label, private lease and session paths, and any returned tab and pane IDs. No worker starts until the extension verifies the creation identity. These records are evidence, not ownership.

Close is not available for an unverified allocation. Admission stays held until you reconcile it manually against Herdr. Do not create the tab again. Do not guess missing IDs or restart to bypass this blocker.

A Close that starts while a worker is active keeps its branch, session, and epoch guards until the cancellation settles. Stale dialogs cannot close panes or release admission.

Tasks in a write request must return one JSON completion object, such as `{"outcome":"succeeded","answer":"Scoped commit completed."}`. `outcome` must be `succeeded`, `failed`, or `blocked`, and `answer` must be non-empty. Pi also accepts the object as the last part of the answer, after prose or inside a code fence. A normal final Pi turn without the object is not sufficient. Failure, blocked work, plain text, or a malformed completion stops later dispatch.

But admission depends on proved termination, not on the reported outcome. Success is the explicit report of the worker. It is not an independent validation of its changes.

### Worktree writers

A direct request can set `"isolation": "worktree"`. The option applies to `single` and `tasks` requests, with or without `dependsOn`. The extension refuses it for `chain`, with `repositories`, and for a request without a `write` task.

```json
{
  "mode": "direct",
  "isolation": "worktree",
  "tasks": [
    { "role": "implementer", "name": "Fix parser", "task": "Fix the parser and commit.", "access": "write" },
    { "role": "implementer", "name": "Fix renderer", "task": "Fix the renderer and commit.", "access": "write" },
    { "role": "scout", "name": "Inspect docs", "task": "List docs to update.", "access": "read" }
  ]
}
```

Each writer in the request becomes a worktree writer. Before launch, the extension creates `<primary repository>/.worktrees/subagent-<name>-<hex>` on branch `pi-subagent/subagent-<name>-<hex>` from the `HEAD` of Main's checkout. It keeps `.worktrees/` out of Git status. The worker and its acceptance checks run in the worktree. A correction turn uses the same worktree. Readers keep Main's checkout.

A worktree writer holds no checkout admission. Worktree writers, readers, and other worktree writers run together, up to `maxSubagents`. `dependsOn` order still applies. A writer that depends on another writer starts from that writer's branch, so it sees its commits. Such a writer can depend on one writer only. Main and other direct writers can use the checkout while a worktree writer runs. `/subagent` can stop one worktree writer.

The task packet tells the worker to commit its changes on its branch with Conventional Commit messages. It must not push, switch branch, or touch Main's checkout. Ignored files, such as `node_modules`, are absent from a new worktree. The worker installs them when its checks need them.

After the termination proof and the acceptance checks, Pi commits any tracked or untracked changes that the worker left, as `chore(subagent): commit remaining work for <name>`. It never stages `.context/pi-harness`, where Pi extensions keep runtime state such as install logs. The writer then succeeds only when its branch has at least one new commit and its worktree is clean. Ignored files can stay. Otherwise the task fails, and the failure names the worktree path and branch. The change report of a worktree writer compares its worktree, not Main's checkout.

After every task of the request ends, Pi integrates the succeeded writers in completion order, which puts each prerequisite before its dependent:

1. It reserves Main's checkout through the shared checkout coordinator. The reservation blocks Main's write tools and waits up to 60 seconds for Main calls in progress.
2. It refuses when Main's checkout has a detached `HEAD`, now has a different branch checked out, has staged changes, or has a merge, rebase, cherry-pick, revert, or sequencer operation in progress.
3. For each branch, it runs `git cherry-pick --ff <baseCommit>..<branch>`. On success it runs `git worktree remove <path>` and `git branch -D <branch>`.
4. On the first failure it stops. It runs `git cherry-pick --abort` when the cherry-pick applied a commit or stopped on a conflict, and `git cherry-pick --quit` when Git refused before it applied anything. That branch and every later branch stay for Main.

Git refuses a cherry-pick that would overwrite unstaged local changes, so that work is kept. Staged changes skip integration, because an abort resets the index. Cancellation, a session change, or a checkout that stays busy skips integration. The `worktree.integration` object in the details entry records each outcome. An integrated writer reports one line:

```text
Integrated <n> commit(s) into Main's checkout; HEAD <short>. Worktree and branch removed.
```

A writer that is not integrated reports the reason and the manual commands:

```text
Worktree: <path> · branch <branch> · <n> commit(s) on <base short>
Not integrated: <reason>
Integrate: git cherry-pick <baseCommit>..<branch>
Clean up after integration: git worktree remove <path> && git branch -D <branch>
```

The extension never pushes, and it never removes a failed or unintegrated worktree. The native session record and the recovery journal save the worktree path, branch, and base commit before the worker starts. After a restart, Pi never dispatches a workflow with a worktree writer again. A failure to create the worktree fails only that task.

### Reload and session changes

Direct writes require a saved native Pi conversation. Before a worker allocation or a continued-worker stop, the extension saves an admission journal entry. It contains the session and task identities, a unique admission token, and the complete canonical checkout set. The set includes the workspace and every selected repository.

```mermaid
flowchart LR
  A[Admit complete checkout set] --> B[Save held entry]
  B --> I[Save exact effect intent]
  I --> C[Allocate or continue worker]
  C --> D[Prove all workers stopped]
  D --> P[Save termination receipt]
  P --> E[Save released entry]
  E --> F[Clear checkout holds]
```

If the first journal write fails, no worker is allocated or stopped. A cancelled preparation saves release when no allocation or uncertain stop occurred. If a release write fails, admission stays held. A failed tab-record write also retains admission after allocation. No successful task answer substitutes for termination proof.

Native `/reload` replaces the extension instance and removes its event-bus listeners. The replacement replays **all session entries**, including entries outside the current tree branch, before it admits writes. Release must match the exact saved held checkpoint, admission identity, and checkout set. An exact earlier held entry cannot restore an already released owner.

Every release must name its authority. A proved release requires complete saved proof, not only a `stopped` status. A human release requires the saved typed identity and the exact reviewed admission and worker evidence. Missing, conflicting, or changed release evidence blocks writes and session replacement, including for older receipts. Replay never creates missing consent or inspects live workers. Native forks can change parent links and move labels without changing worker evidence.

A journal error blocks writes even when Pi reports the `session_start` error and continues. An older shared coordinator must support both journal capability detection and the required methods. Otherwise writes remain blocked; load the current Pi Mux package in every extension. New read-only tasks and read tools remain available.

Recovered admission is a write barrier, not process-control authority. Replay does not restore worker handles, replay tasks, or stop processes. Continuation and collection of recorded workers wait while admission is unresolved. Reload is not termination proof.

The journal saves non-dispatch evidence first. It saves each exact allocation intent before worker launch, and each continuation source before its stop. An interrupted external operation stays unproved. New launches save the private lease and parent filesystem identities before dispatch. Termination checks compare them before and after lease scans. Missing, linked, replaced, or non-private leases block proof.

A legacy worker without its original saved lease identity cannot be stopped or continued. The current lease file cannot establish its historical identity. New workers keep their original baseline throughout local execution. Allocation intents are bound to verified tab and pane identities before agent start. Older receipts for allocated workers without that binding require the warned human release, not proof-based release.

`/subagent` lists local tasks and session-wide held reservations, even without a saved tab or on another branch. It shows the complete checkout set, reservation identity, saved resources, and recovery limit. A completed result does not hide a held reservation. Direct inventory remains available if isolated inventory fails. Without an interactive user interface, the command reports evidence but does not release protection.

Local Close remains the only release authority for locally owned work. It can retry a failed continuation stop or release write. It does not close an unverified allocation or a present shell without proved ownership. Resolve such resources before retrying Close.

Main can release a recovered reservation itself, without the user and without a restart. It calls `delegate_task` with `{"mode":"cancel","id":"<workflow ID>"}`. The admission block message names this call and the workflow ID. Cancel first accepts complete saved proof. Otherwise, every saved worker must be a native worker that held its process lease from spawn (`spawnLease`) and has a saved PID (`native-process`). Each native writer inherits a descriptor of its lease at launch, so the lease names the live worker before its first instruction. Main closes its own copy when the worker process exits, and journals the worker PID and spawn time right after spawn. Cancel checks each lease identity. It sends `SIGTERM`, then `SIGKILL`, to the process group of a lease holder only when the holder has the saved PID, still leads its process group, and started within 3 seconds of the saved spawn time. A process title hides the worker command line, so cancel does not use it. It sends no signal to other holders, such as an acceptance check witness or a diagnostic tool, and keeps protection while they hold the lease. It releases only after two consecutive empty scans of every lease. The journal saves the release as `agent-scanned` with the reviewed evidence, and replay accepts that kind only for records with spawn leases and saved PIDs. Cancel does not close worker tabs or change files, commits or sessions. Herdr tab workers, allocations, continuation sources and records from older versions keep the human action below. Older package versions cannot replay an `agent-scanned` release and block writes.

For the human path, select **Review recovered checkout protection**:

- Complete saved proof permits a confirmed release without worker control. Proof means no effect was dispatched, or the local owner saved complete termination evidence before the release write failed. The latter requires complete allocation intents, exact verified tab and pane records, matching original lease identities, and coverage of every saved resource. Missing fields or conflicting identities permit no proof-based release.
- Missing proof offers **Keep protection** first. The separate **Release protection despite unproved termination** action requires the exact typed session, task, and token identity. It saves the typed identity and reviewed evidence in a distinct receipt before clearing only that reservation.
- A human release preserves all evidence. Its warning survives reload: **worker termination remains unproved; a worker can still change any listed checkout.** It sends no signal, closes no pane, deletes nothing, and does not replay work or undo changes.

Each recovery claims one exact reservation before dialogs. Session, branch, extension generation, and evidence must remain unchanged through release. A failed receipt write retains the whole checkout set. Releasing one reservation does not release overlapping owners.

Recovery does not inspect or stop live workers from saved records. Older records without non-dispatch or complete termination evidence need a human release, even when their panes appear absent. Empty lease scans cannot settle an unknown external operation. The private lease is not a sandbox for arbitrary extension code or detached processes. Explicit local termination also retains the small race between a process scan and its signal.

Session switch, new session, import, and fork are refused during direct-write preflight, held admission, or failed restore. Once replacement passes this check, new direct writes stay blocked until session start. If a later extension cancels replacement, run `/reload` before direct writing. A fork is also refused if its selected path omits a hold or its release. A complete path can be forked. Tree navigation remains available because replay reads all entries.

Historical records with an exact completed direct result and no recovery flag do not block writes. New read-only records also need no writer admission. For older unresolved records without a journal or an exact completed result, the full checkout set and access cannot be proved. The extension reports that limitation and blocks all writes and session replacement. It does not guess a checkout set or manufacture termination proof. There is no migration or session-wide risky waiver for unknown reservation scope. Restore authoritative evidence first.

Admission coordinates only this Main's Pi calls. Other Pi sessions and external processes remain outside it.

### Continue or stop one direct worker

Main can continue a finished direct worker, so it does not have to start a new one. It adds `continueFrom` with the reference of the worker, such as `"continueFrom": "D7.1"`, to any single, parallel, or chain task. It uses the same `role` that the worker ran with. A native Pi process resumes the saved session after the checks above.

The new worker gets a new reference. Its record points to the same session and private lease file. The launch handle and the result say `continued from D7.1`. Access, admission, write rules, and model routes are the same as for a new task.

A request can continue each worker only one time, and only from the checkout where the worker ran. After a continuation, continue the newest reference. The extension refuses an older reference to the same session, because a later turn follows its own turn.

Before launch, the request fails if the reference is unknown or matches more than one record on this session branch. It also fails if the Role is different or a locally active task still owns the session of the worker. A missing session file or a session file larger than 16 MiB also causes failure. The last session turn for the recorded prompt must be finished.

Continuation requires the original native session and two empty process lease scans. Saved Herdr records remain available for recovery.

Records saved before 27.0.0 have no turn identity. The extension cannot continue them. For these records, start a new task.

In a running workflow that holds no checkout (only `read` tasks, or worktree writers), `/subagent` shows **Stop this worker** for each running worker. Pi aborts the selected child and waits for it to settle. The result of the worker becomes a failure, `Stopped by user from /subagent`, and keeps any partial output. Other workers continue, but a chain stops its later steps.

If the extension cannot prove termination of the stopped worker, the workflow keeps local ownership. So **Close/cancel-and-release** stays available. Main receives one result when the workflow finishes. A workflow with a checkout writer offers only **Close/cancel-and-release ALL owned workers in this workflow**. Both actions check session, branch, and epoch, so a stale dialog cannot act.

### Direct results and records

Main can receive several completed workflows in one follow-up. A combined follow-up has a 4,096-byte limit, including workflow identifiers and statuses. If previews are clipped, the message points to the saved full results. When the identifiers exceed the limit, one private index lists every status and result file.

The extension retrieves each final answer from its exact Pi session file, not its possibly truncated screen. Failed tasks retain the exact saved session path. No whole-run deadline applies.

The tasks in a request share a 4 KiB inline answer budget. Each worker prompt states its share. A longer exact answer is still a success. The result shows a UTF-8-safe prefix and a truncation marker. The recovery section links to a private `answer-<turn>.md` file beside the session file, which holds the full answer. For a write task, the budget applies to the `answer` field of the completion object. A chain step receives the full answer of the previous step in `{previous}`; the budget applies only to the result for Main. The result details keep `answerFile` for each full-answer file. Recovery text includes these paths outside the output limit, even when checkout notes fill the result. A one-line answer that fits the status summary appears only once.

Pi accepts prompt text as one command argument. To stay below the operating system's argument limit, a task packet above 64 KiB uses a private, exclusively created `task-<turn>.md` file beside the session file. This packet includes the full chain context. The worker prompt requires the Role's `read` tool to read all parts with line offsets before work starts. Pi's native `read` can return a line of exactly 50 KiB (51,200 bytes), but not a longer line. If any packet line is longer, or `read` is absent, the worker uses the Role's `bash` tool. If a line is too long and `bash` is absent, the task fails before launch with the read limit and a request for `bash` or shorter lines. A Role with neither tool also fails before launch; the extension adds no tool. The task file stays available for recovery.

In interactive and RPC modes, the tool returns a task ID. Native Pi returns the handle before the first worker starts. In these modes the extension observes each worker and sends one result to Main when the workflow finishes. If Main is busy, Pi queues the result after the current turn. If Main is idle, the result starts a turn. The extension does not report a blocked, stalled, or unknown result as success.

In the result, each launched worker has a line with its model, thinking level, measured task tokens, cost, and elapsed time. For example: `✓ [1/2] Check · worker · provider/model · thinking high · 1.5k tok · $0.12 · 42s`. The first line also shows the request total, such as `total $0.12`. Unknown and zero cost are not shown. If Pi recorded no usage, the line shows `tokens unknown`. Failed and stopped workers show the usage that the extension measured until they ended. A worker that the extension skipped before launch shows no usage.

The result details contain the same values in each entry as `model`, `thinkingLevel`, `tokens`, `cost`, and `elapsedMs`, and the request total as `cost`. When a value is unknown, its field is absent. If a task fails after its worker produced text, the result keeps a bounded excerpt marked as partial output. This excerpt is never success.

In print and JSON modes the direct tool waits for completion and returns the result inline.

Every worker result delivered to Main starts with a header. The header states that the text is the output of the worker and carries no user authority. The extension inserts a backslash in text that imitates harness framing. Examples are `<system-reminder>`-style tags and lines that start with `Human:` or `Assistant:`. Nothing else changes. Isolated status and follow-up answer previews use the same header.

A session switch or shutdown stops observation and preserves worker session identities for recovery. Open `/subagent` on the session branch to inspect them. The menu has one row for each workflow.

A single worker shows its reference, Role, and name (`D7.1 · worker · Search audit`). A multi-worker workflow shows its reference and worker count (`D8 · 3 workers`). When you select it, the menu lists each recorded worker by reference, Role, and name with its exact IDs. After Main receives the result, the row shows the request cost and each worker line shows its cost. References and names help you match rows. The extension never uses them to decide ownership.

Older records without saved references show their saved allocation label or exact task ID. A `recorded only` row does not prove that its workers run or finished. The menu labels locally observed work separately.

### Checkout change reports

For each task in a write request, the extension takes a Git snapshot of Main's checkout before the worker starts and again when the task ends (success, failure, blocked work, or stop). A snapshot contains the `HEAD` OID and `git status --porcelain=v2 -z --untracked-files=all`, with staged object identities, file modes, conflict stages, and working file content for each dirty path. The result of the task then lists:

- New commits from `git rev-list before..after`, as a short OID and subject. If `HEAD` moved to a commit that does not descend from the start `HEAD`, the report says so.
- Paths with a changed status or content, and the paths that the new commits changed. If the task declares `paths`, each changed path outside them shows `outside declared paths`.

The report shows at most 10 commits and 20 paths, and it counts the omitted items. Paths outside the declaration come first. The same report is in the `checkout` field of the result details entry. The report does not enforce scope. Checkout admission blocks Main writes during a write request, so the report assigns changes to the worker. It cannot exclude changes from other processes.

For a read request, the extension compares the same snapshot at launch and when each task ends. If `HEAD`, status, or dirty content changed, the result of that task shows `checkout changed during task; result may be stale`.

Both reports detect changes confined to staged content, even when the working file and status codes stay identical.

Outside a Git repository, the extension makes no report and the task continues. If a snapshot fails, the task does not fail; the result shows `change report unavailable: <reason>` (or `stale-read check unavailable: <reason>` for a read request).

### Status widgets

Pi shows new workers in its direct status widget. Inspecting a saved isolated request can also display its recorded task rows. Each widget has one row for each visible worker or task. `D` marks direct work, and `I` marks isolated work. Badges such as `[S]` and `[I3]` identify the Role initial. Isolated badges also include the model class: `1` fast, `2` balanced, `3` frontier, `4` ultra, `*` fav.

Each direct row starts with a saved direct reference such as `D7.1`. `D7` is the workflow number in this Pi session, and `.1` is the position of the worker in the original request. `/subagent` uses the same reference and name. Numbers continue after reload, and the session never uses a number again.

A session switch can move a workflow into a session that already uses its number. In that case, the workflow gets a new number there.

The direct widget shows the launched model, thinking level, elapsed time, measured task tokens (`— tok` until usage is available), and cost next to the tokens (such as `$0.12`; not shown when unknown or zero). Failed rows show before working and completed rows. When rows overflow, `… N more` includes counts by status.

The isolated widget shows the recorded task state and any retained workspace. The rows reflect saved task state. Attention shows before ordinary work, and overflow uses `+N more · /subagent`. An aborted request with visible tasks has its own `request aborted` row. This row does not change the recorded statuses of the tasks.

A committed worker without a checked candidate can show attention, not readiness. Status glyphs use the active TUI theme. The text also names the status without color.

Direct results and completed widget rows sum `usage.totalTokens` from the worker's completed assistant records, including any correction. The total includes cached tokens when the provider includes them in that field. A continued worker counts only its new task turn. Missing usage stays unknown.

The cost is the sum of `usage.cost.total` from the same records, read in the same session read. Pi uses the provider's billed total when available; otherwise, it uses the catalog estimate. The extension does not replace a billed total with the sum of catalog cost fields. Isolated task state records no usage, so isolated rows show no tokens or cost.

A ready isolated candidate is **not promoted** to Main. To reload the menu and the isolated widget from saved state, choose **Refresh** in `/subagent`. Refresh does not recover or change a request. Use `/subagent` or `subagent_status` for exact identities, failures, and recovery.

### Direct tool activity

Direct rows can show `pending read, bash` and `last read 125ms recorded`. Pending means that Pi saved the call, but the session of this task has no matching result. It does not prove that execution started. Parallel calls stay pending until their own results arrive.

Recorded time comes only from the `durationMs` of the latest matched tool result. The extension does not calculate it from assistant timestamps. If the latest result has no timing, the row shows no tool time, even if an earlier result had timing. Older sessions, and calls rejected before execution, can have no recorded time. Task elapsed time is a separate metric.

Activity uses the existing session sample and file-size cache. The extension ignores a partial trailing JSONL entry until it is complete. For display, the extension removes terminal control characters from tool names. Narrow rows remove activity before other metrics, so worker identity and failure state stay visible. Activity and time are display information, not proof of task completion, worker ownership, or a timeout.

## Explicit workspace selection

The optional `repositories` map selects existing checkouts. See [Workspace selection](./workspace.md).

## Saved isolated requests

Use `/subagent` or `subagent_status` to inspect an existing request. Use `subagent_workspace` with `action: "status"` for saved multi-repository requests. A saved candidate stays in its original checkout for manual review.

### Close and delete isolated worktrees

Open `/subagent`, select an isolated request, then select **Close and delete worktrees (discard work)**. This is a user action, not an agent tool. Without interactive UI, `/subagent` only reports requests.

The read-only review groups resources by worker attempt or integration generation. It shows each recorded checkout path, branch, tip, commits ahead of the recorded base, dirty state, ignored entries, and Herdr resources. Text attempts do not save their base; their commit count is shown as unknown. The review also includes owned branches with no checkout. If a complete resource group does not fit, the report gives the number of groups not shown. Those groups are not removed.

One confirmation permits permanent deletion of committed, uncommitted, and ignored content in the listed checkouts. It also permits closure of the listed Herdr tabs and workspaces. Cancel makes no change. The command uses the existing abort termination and host cleanup paths before forced checkout removal. It deletes a branch only at its reviewed tip. It saves each completed cleanup step.

Each resource is checked again before removal. A live productive lease or local job blocks the action. Uncertain allocations, changed branch tips, locked or redirected checkouts, and other Herdr panes inside a checkout block that resource. Initialized submodules and index flags that hide clean-state evidence also require separate inspection. If Herdr cannot be inspected, checkouts stay in place.

Main cannot run inside a checkout selected for deletion. A session change stops further removal. Only this request's recorded `pi-subagent/subagent-<name>-<24hex>` branches, saved legacy `pi-subagent/subagent-<24hex>` branches, and their exact primary `.worktrees/` paths can be removed. The primary checkout is never removed.

To close and delete many requests, select **Select multiple…** in `/subagent`, select the requests, then select **Continue** and **Close and delete worktrees (discard work)**. The command shows the review of each request. Then one confirmation covers the unblocked resource groups of all of them. The same menu can close all owned workers of each selected direct workflow that can close. The command reports the number of selected rows that the action skipped.

The report lists removed, skipped, and failed resources. After complete cleanup, the request is `aborted`, candidates are `released`, and integration generations are superseded with completed cleanup. Partial cleanup remains visible as retained work. Reopen the request to review the remaining resources. Abort, prune, and release keep their existing preservation rules.

### Subagent Collection

Subagent Collection applies to Herdr tabs saved before version 31.0.0. It closes only verified completed worker tabs. It keeps saved sessions, process leases, worktrees, candidates, and recovery records. It never closes a workspace or its root tab.

Automatic collection checks each relevant workspace after direct `delegate_task` launches, after direct or isolated workflows finish, and when Main settles. More than 10 tabs in that workspace triggers collection. Ten is a trigger, not a maximum. Collection can close all eligible tabs, even after the count falls below 10. User tabs count toward the trigger but are never collection targets. There is no timer: changes from other clients wait for the next check.

Direct collection uses exact records on the current Pi session branch, in the current checkout and Herdr workspace. It requires the recorded final session turn. If the exact agent remains, it must be idle or done. Active local tasks, continued sessions, unverified allocations, and uncertain identities stay open. Pane absence and two empty process-lease scans must pass before an empty tab can close. Saved conversations remain available for `continueFrom`.

Isolated collection uses saved requests in the current checkout. It requires saved termination proof, then verifies agent and pane absence and two empty process-lease scans again. A live productive lease blocks collection. **Ready candidates keep their live workers because Main can still request a revision.** Workspaces, root tabs, orphaned requests, and requests in other checkouts stay unchanged. Use their existing recovery or cleanup actions.

Every `/subagent prune` call tries collection without the tab-count trigger, including calls while a worktree scan is busy. Collection runs before worktree review and does not require deletion approval. Collection failure does not prevent that review. Worktree and branch deletion still require the existing review and confirmation. `/subagent prune cancel` stops new collection steps; a dispatched close can finish.

### Prune leftover worktrees

Each `/subagent prune` call first runs [Subagent Collection](#subagent-collection), which closes only verified completed worker tabs and keeps their evidence. This separate action has no tab-count requirement and runs even if worktree review fails or has no candidates. It does not grant permission to delete worktrees or branches. A later cancellation does not reopen collected tabs.

Run `/subagent prune` to scan leftover worker and integration checkouts under `.worktrees/`. In interactive mode, the command starts a background scan, shows progress, and returns without waiting. It inspects at most four candidates at once. Candidates that share one checkout, including path aliases, are inspected one at a time. The results stay sorted and include every blocker.

When the scan is ready, the command sends a notification. It does not open a dialog. Run `/subagent prune` again to review that plan. Repeated commands during a scan, review, or cleanup show its status; they do not start another worktree operation. Tab collection remains independent. All selection and confirmation dialogs stay in the foreground, including the review of whole owning requests. After confirmation, cleanup runs in the background. It removes items one at a time and reports removed, skipped, and failed items.

Use `/subagent prune cancel` to cancel a scan, ready plan, or cleanup. Cancellation stops new removal steps. An active step can finish; completed removals are not undone. The final cleanup report includes completed steps and partial removal, such as a removed checkout whose branch was kept. Wait for the active step to finish before starting another scan.

Each operation belongs to its launching session and branch generation. A session or branch change, reload, or shutdown cancels it and clears progress. Old plans, notifications, and reports are not delivered to the new context. Runtime shutdown waits for active background steps to finish, so a replacement runtime cannot inspect the same index at the same time. Plans are not saved across reloads.

Candidate branches have the name `pi-subagent/subagent-<name>-<24hex>`, or the saved legacy name `pi-subagent/subagent-<24hex>`. The command also cleans up such branches that have no checkout. The review starts with the number of removable and blocked items. It groups the items by the exact reason that the command can remove them, or by their exact blockers, and shows each reason once. Under each reason, it shows the readable name, if present, and the first 8 characters of the identity suffix. The command can remove an item only when all of these conditions are true:

- Its branch tip is already in Main's HEAD or in the local `origin` default-branch ref. The command does not fetch.
- Its checkout has no tracked or untracked changes. No merge, rebase, cherry-pick, revert, or bisect is in progress.
- No unfinished isolated request, in any checkout of this repository, records it. An unreadable state file blocks every item that it mentions. An unfinished orphaned request, whose parent checkout was removed, also blocks its items.
- No productive run holds a repository lease.
- No Herdr pane works inside the checkout. If the command cannot inspect Herdr, it refuses every checkout.

After the review, the command shows a selection list. Removable items are selected (`[x]`). Blocked items that the command can still remove are not selected; each one shows its short ID and its blockers. Select a row to change it, or use **Select all** or **Clear**. Select **Continue** to remove the selected removable items, or **Cancel** to make no change. Items with other blockers are not in the list.

You can select these blocked items:

- **An item that one readable unfinished request owns**, orphaned or not. The row shows `delete whole request <id>`. The command does not remove the item alone. It shows the [Close and delete](#close-and-delete-isolated-worktrees) review of the whole owning request. After one confirmation, it closes the request and deletes its unblocked resources, as in `/subagent`. That flow also closes the request's own workers and Herdr panes. When you select items of different requests, one confirmation covers all of them.
- **An unowned item whose blockers are only unique commits, tracked or untracked changes, a Git operation in progress, or initialized submodules.** The row shows `force`. A separate confirmation names each item and its blockers. **This permanently deletes those commits and changes.** Before removal, the command checks the item again. It keeps the item if a new kind of blocker appears. Then it uses `git worktree remove --force` and deletes the branch only at the reviewed tip.

These blockers always keep an item: a productive lease, unreadable state, more than one owner, Main inside the checkout, a locked checkout, a checkout that is not at its owned path or that is detached or on another branch, a missing checkout directory, Herdr that cannot be inspected, and Herdr panes inside an unowned checkout.

When the command removes a checkout, it also deletes the ignored files of the checkout, such as `node_modules` or `dist`. So the command includes a checkout with ignored files only after a second confirmation. That confirmation names each ignored entry, and its approval covers all contents of each named entry.

If a top-level ignored entry is new or changed, the command skips the checkout. If the full list of ignored entries of a checkout does not fit in that dialog, the command excludes the checkout. Remove owned checkouts that are detached or on another branch manually.

The list shows removable items first. The command never cuts a long list silently. The list ends with `+N more not shown`, where `N` counts items, and the command does not remove the items that it did not show in that run. Run `/subagent prune` again to review them.

The command checks each item again immediately before removal and skips an item that changed. It checks ownership, the productive lease, Herdr panes, checkout state, the branch tip, ignored entries, and the launching session. The command deletes a branch only if it still points at the reviewed tip. It does not run automatic request-abort cleanup, because that separate workflow can remove other resources. If an aborted request still shows retained resources, inspect `subagent_status` and repeat `subagent_abort` to reconcile its saved cleanup state.

Without an interactive user interface, the command still collects eligible tabs. It then waits for the worktree scan and reports its results. It never deletes worktrees or branches in this mode.

A non-regular or unreadable state entry can block every item because its resource ownership is unknown. State files never change directly.

### Execution limits

Text tasks permit two dispatch tries. Inspection failures before dispatch require task-level attention without using a try or replacing earlier diagnostics. An interrupted dispatch still uses a try. Verification requires the same passing preliminary checks, judgment, and ownership as candidate retention; readiness and the verified candidate are saved together.

Productive execution has no whole-run wall-clock deadline. Long productive work and later resumes remain valid. The request retains its original policy snapshot and correction count; a resume cannot refill them. Current configuration may tighten the correction allowance. Child idle/hard runtime, subprocess I/O, status inspection, termination, cleanup, and outer abort remain bounded independently.

Ambiguous prompt submission or merge/promotion is never replayed automatically. Unknown allocation, failed checks, review findings, Main drift, conflicts, interrupted promotion, unproved termination, or cleanup failure requires Main attention and preserves exact evidence. A definitive failed combined check retains its generation for one correction. Proven promotion is never rolled back; recovery finishes termination and cleanup. Only selected workers and the promoted integration checkout are automatically cleaned after proven promotion; rejected workers and superseded generations require the explicit `release` action.

## Role and resource policy

A Role declares tools, trusted extension sources, Skill names, optional MCP names, instructions, and an optional model-class default. Roles do not declare isolation.

Every child launch:

1. disables ambient extension and Skill discovery;
2. loads only declared resources plus required internal adapters;
3. resolves Skill and model names from Pi's effective registries;
4. installs an exact tool policy;
5. excludes Main-only delegation/recovery tools and `ask_question`; and
6. prepends the delegated-subagent identity contract.

An empty `tools` list adds no base tools. Selected extension tools can still activate.

Children run with `--no-extensions`. So a Role must list the extension that registers the provider of its route model. Only declared resources and required internal policy adapters load. `builtin:<name>` entries explicitly load Pi built-in extensions (`builtin:codemode`, `builtin:tool-search`, `builtin:llama.cpp`).

The extension rejects `builtin:mcp` and direct loading of `pi-mcp-adapter`, because they bypass the `mcps` allowlist. Scripts can still call extension tools registered with `codemode` or `deferred` exposure. The model gets their declarations only when `tools` names them or `tool_search` loads them.

To let a Role run `codemode` scripts, list `builtin:codemode` in `extensions`. Also list `codemode` in `tools`. Both are required, because the built-in registers the tool as inactive and the Role tool policy activates it. If `tools` has `codemode` alone, the launch fails with an unavailable tool.

Pi's `codemode.mode` and `codemode.inlineBudget` settings apply in the child without change. So the Role never forces codemode-only operation. MCP configuration never activates `codemode` in a child. Scripts can call only the active tools of the Role, plus `codemode` and `deferred` extension and MCP tools. Inactive base tools such as `bash` stay unreachable.

Every child loads the Role MCP adapter. It also connects the servers that Role extensions register with `pi.registerMcpServer()`, for example the CodeGraph watcher of `pi-codegraph`. These servers keep the exposure that the extension sets, and `mcps` does not gate them, because the Role already trusts the extension.

The servers named in `mcps` come only from the global `~/.pi/agent/mcp.json`. The file can start with one byte-order mark, as supported by Pi since 1.4. The adapter removes only that leading mark before parsing. Server selection and validation stay unchanged.

Every Role keeps each selected server's validated `exposure` and `toolExposure`, with or without `codemode`. An absent `exposure` keeps Pi's native `codemode` default. The adapter never changes these tools to `direct`, removes per-tool restrictions, or activates `codemode` automatically, even if the global file sets `autoEnableCodemode: true`.

| Exposure | Child access |
| --- | --- |
| `codemode` | Callable from scripts or discoverable with `tool_search`; not declared at connection |
| `deferred` | Callable from scripts; `tool_search` can load a declaration |
| `direct` | Declared when connected and callable from scripts |
| `hidden` | Unreachable, including from scripts and `tool_search` |

`codemode-deferred` is accepted as an alias for `codemode`. `toolExposure` uses exact server tool names or `*` patterns. Exact names win; the first matching pattern wins. Invalid server or per-tool exposures fail before launch, even in a Role without `codemode`.

Declared tools show to the model as `mcp__<server>__<tool>` after the server connects. Pi replaces `-` in server and tool names with `_`. Pi appends a hash suffix when two tool names collide or a name is longer than 64 characters.

Before launch, the extension checks each selected entry against Pi's documented `mcpServers` rules, in Main and again in the child. The launch fails with the file path and field for each of these conditions:

- An entry is disabled, malformed, or uses an unknown transport.
- A server name is invalid.
- Two selected names differ only in `-` and `_`.
- `auth.provider` uses plain HTTP outside `localhost`, `127.0.0.1`, or `[::1]`.
- `oauth.authServerMetadataUrl` does not use HTTPS outside those hosts.

The extension never modifies the file. Fix the entry or choose another server. The extension passes valid `auth`, `oauth`, and `description` fields through, so Pi's native provider auth and OAuth apply.

`oauth.clientRegistration` accepts `auto` for automatic selection, `dcr` for dynamic client registration, or `cimd` for a client ID metadata document. A `cimd` entry cannot use `clientId` or `clientName`. Its `callbackUrl`, when set, must use localhost or 127.0.0.1 with path `/callback`. For all registration modes, a supplied callback must use HTTP on a loopback host without a query or fragment. An explicit callback port must match `callbackPort`, when set. Automatic selection does not bypass these checks or the secure-transport checks above.

The extension still ignores project MCP overrides. A project cannot change the global server allowlist or exposure of the Role. Missing Skills, tools, MCP servers, Roles, or routes fail before productive work starts. The extension excludes Main-only delegation and recovery tools and `ask_question` from children.

Isolated native worker launches receive the same turn, token, and child-runtime budget metadata as ephemeral launches. Retained workers therefore keep one non-refilling session budget across follow-ups using the usage in the saved Pi session.

### Migrate MCP exposure to 28.0.0

Earlier releases forced selected global servers to `direct` and removed `toolExposure` when a Role did not activate `codemode`. That behavior could expose hidden tools. Version 28.0.0 removes it. Existing Roles can therefore lose direct tool declarations. Inspect the global server rules before upgrading; do not make all tools direct to restore the old behavior.

```mermaid
flowchart LR
    G[Global mcp.json] --> S[Select explicit mcps names]
    S --> V[Validate server and per-tool exposure]
    V --> N[Pi native exposure]
    R[Explicit Role tools and extensions] --> N
```

Keep the required server names in the Role's `mcps`. Choose the smallest access path:

| Required access | Role configuration |
| --- | --- |
| Discover tools without scripts | Add `builtin:tool-search` to `extensions` and `tool_search` to `tools`. Both `codemode` and `deferred` tools can be found. |
| Run scripts | Add `builtin:codemode` to `extensions` and `codemode` to `tools`. This does not change server exposure or activate base tools such as `bash`. |
| Direct calls to permitted tools only | Set only those tools to `direct` in the global `toolExposure`. No discovery extension is required. |

Loading `builtin:tool-search` alone does not permit discovery. The final tool policy must select `tool_search`; Role tools and caller additions both count. Otherwise, Pi excludes it from registration, including later registration and MCP registry changes.

For example, to declare only `search` from `docs`, use this global configuration. Replace the example command with your server command:

```json
{
  "mcpServers": {
    "docs": {
      "command": "docs-server",
      "exposure": "hidden",
      "toolExposure": { "search": "direct" }
    }
  }
}
```

A Role with `mcps: [docs]` can call `search` directly. Other tools stay hidden. Keep the Role's provider extension; `tools: []` selects no base tools but still permits the declared direct server tool. These global rules also apply to Main. Project overrides cannot restore direct access in children. If neither discovery tool is selected, non-direct tools stay undeclared; Pi can warn that they cannot be called. The adapter does not add capabilities to resolve that warning.

Library callers must remove the third `options` argument from `loadRoleMcpConfig(agentDir, allowlist)`. The unused `roleActivatesCodemode` export is removed. `roleToolPolicyFromArgv` remains available for child tool policy.

### Reviewer Git inspection

`git_read` is an internal child tool. The extension loads and registers it only for Roles that declare it. It accepts structured parameters, not shell commands or arbitrary Git options:

| `operation` | Parameters and evidence |
| --- | --- |
| `status` | Optional `path`; staged, unstaged, and untracked status |
| `diff` | `mode: "working"` (default, unstaged), `"staged"`, or `"committed"`; committed requires `base` and `tip`. Optional `path` |
| `show` | Optional `revision` (default `HEAD`) and `path`; commit patch or file content at that commit |
| `log` | Optional `revision`, `path`, and `maxCount` (default 20, maximum 100) |
| `blame` | Required `path`, optional `revision` and paired `startLine`/`endLine` |
| `rev-parse` | Optional `revision`; resolves one commit ID |

Revisions accept commit IDs or named refs with optional `~N`/`^N` ancestry, not ranges or reflog expressions. Paths are literal and relative to the assigned cwd. The tool rejects absolute paths, traversal, `.git` components, and paths that look like options.

Use named candidate refs. Do not assume that Main's checkout contains an isolated candidate. In isolated judgment, the supplied exact patch stays authoritative. Git inspection supplies only referenced context, not a replacement diff. Reviewers still cannot run tests, write, commit, or push. They approve only with exact `PASS`.

You can cancel each call, and each call has a limit of 30 seconds. Results keep at most the last 32 KiB of UTF-8 output, with an explicit `truncated` flag and notice. If output is truncated, make the path, log count, or blame lines narrower. Do not treat truncated evidence as complete. Missing refs or files, non-repositories, invalid UTF-8, timeouts, and Git failures fail visibly. The tool writes no full-output artifact.

Git must support `--no-lazy-fetch`. Older versions fail and do not permit network access. The tool disables lazy fetch, pager, optional locks, hooks, fsmonitor, external diffs, textconv, and clean and process filters. So working-tree comparisons use unfiltered bytes and can be different from filter-aware Git output (for example Git LFS). The tool does not inspect submodule contents. Concurrent edits can still make direct inspection stale.

## Ephemeral executor API

```js
const executor = createEphemeralSubagentExecutor({
  maxConcurrency: 4,
  maxTurns: 50,
  maxTokens: 100_000, // optional
  timeout: {
    idleMs: 10 * 60_000,
    maxMs: 30 * 60_000,
  },
});

const result = await executor.run({
  signal,
  onUpdate(text) {},
  onTokens(total) {},
  onActivity(event) {},
  prepare: async () => ({ launch, task, cwd }),
});
```

The FIFO permit is acquired before `prepare`, so queued work can resolve fresh Role and route state without consuming timeout. Each child gets independent turn/token and idle/hard-runtime limits. Output, stderr, protocol events, callback draining, and descendant stream draining are bounded.

A result contains `outcome`, `exitCode`, bounded `output` and `stderr`, truncation state, optional stop reason/error, and aggregate usage. The executor preserves `Usage.cost.totalFromProvider`: `true` means that the provider reported the billed total; `false` or absence means a catalog estimate. An aggregate is marked `true` only when every included usage record is marked `true`. Mixed totals are marked `false`; the field stays absent when all records omit it. Cost totals are added without recalculation from the component cost estimates. Abort, timeout, turn/token limit, spawn, protocol, preparation, and callback failures reject with typed `EphemeralSubagentError` codes.

Token accounting adds each completed assistant response once. A terminal response that crosses the configured token value succeeds. A continuing crossing turn completes tools and receives one response-only handoff; further continuation fails. Role tools provide a convergence warning near configured turn/token/runtime limits.

A child that reports `agent_settled.aborted: true` returns a failure result with `stopReason: "aborted"`, even if its process exits with code 0. The executor keeps collected output, usage, and child error text. `aborted: false` does not prove provider success. A parent abort or timeout still rejects with `EphemeralSubagentError`.

## Role launch API

The package exports:

| API | Responsibility |
| --- | --- |
| `loadRoleCatalog` / `findRole` | Load built-in and user Roles with `roleDefaults` and per-file errors; select one by name |
| `parseRoleName` | Normalize arbitrary Role names and reject display controls |
| `resolveRoleSkills` | Resolve named Skills from Pi's effective registry |
| `resolveRoleLaunch` | Resolve Role, caller-owned Model Task, resources, and route |
| `resolveConfiguredRoleLaunch` | Resolve a named Role with an explicit model class |
| `prepareRoleLaunch` / `finalizeRoleLaunch` | Separate stable prompt data from final argv and tool policy |
| `createEphemeralSubagentExecutor` | Run bounded no-session Pi children through one FIFO pool |
| `createChildWorktree` / `finalizeChildWorktree` | Create and conservatively finalize optional child worktrees |
| `prepareExactReviewEvidence` | Produce bounded private base-to-tip evidence |
| checked runner exports | Compose strict schemas, state, Git, Herdr, and launch runtimes |

Package callers must register their Model Task once with `@henryqw/pi-task-models`. `resolveRoleLaunch` applies call-level model class, then Role default, then the registered task route. `resolveConfiguredRoleLaunch` requires the class explicitly. Missing Skills reject before launch.

Worktree finalization returns one of:

- `pruned`: no commits and clean files were proved, then branch/worktree removal completed;
- `retained`: exact commit and dirty measurements are known and work remains; or
- `recovery`: cleanup or measurement needs deliberate action and reports only proved fields.

No cleanup path uses `git clean`, force deletion, hidden fallback to Main, or deletion of unproved work. The one exception is user-confirmed discard: after the user selects **Close and delete worktrees (discard work)** in `/subagent` and confirms, it force-removes the reviewed owned worktrees.

### Direct delegation

Use `delegate_task` with the fields `role`, `name`, `task`, and `access`. Use one request for independent tasks. Use `chain` when a later worker needs the preceding answer. Keep small mechanical operations in Main.

An explicit `modelClass` selects the profile for one launch. Otherwise the Role's frontmatter and its native task assignment apply. For continued work, use the returned worker reference in `continueFrom`. A workflow ID identifies a request for cancellation. A private session path provides evidence.
