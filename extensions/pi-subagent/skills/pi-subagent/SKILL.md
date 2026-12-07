---
name: pi-subagent
description: Delegate a scoped task to a native Pi worker in the existing checkout.
---

Use `delegate_task` from Main when delegation saves work or a separate context improves review. The Pi widget displays active workers. For tool parameters use `mode: direct` and the shared checkout.

- Choose exactly one form. For one worker, supply `role`, `name`, `task`, and `access` at the top level. For a batch, put those fields inside `tasks` or `chain` only. Use names of at most 29 characters. Omit `id` on launch. Pi assigns it. Use `scout` for discovery, `reviewer` for review, and `implementer` for edits.
- Use `access: read` for research. Put filenames in the task and omit `paths`. Read access has no sandbox.
- Use `access: write` for any possible mutation. State the allowed files, test commands, commit policy, and external permissions. Preserve unrelated changes. Writes take effect immediately.
- Use `tasks` for independent packets. Reads can run concurrently. Use `dependsOn` with exact task names for prerequisites. Each checkout writer runs alone within its request.
- For two or more independent writers, set `isolation: "worktree"` on the request. Each writer commits in its own Git worktree and branch, and the writers run in parallel. The result gives a `git cherry-pick` command for each branch. A writer with `dependsOn` on one writer starts from that writer's branch; cherry-pick the prerequisite first. Main integrates and cleans up each branch itself.
- Give a writer `verification` with acceptance `criteria` and `checks`. Each check requires `executable`, `args`, and `timeoutMs`. A definite failure permits one correction.
- Use `chain` for dependent steps. Insert `{previous}` in a later task to pass the complete prior answer.
- Omit `repositories` unless selecting existing repositories in a multi-repository workspace. Main never creates worktrees or Herdr tabs itself; set `isolation: "worktree"` for two or more independent writers.
- After the tool returns a handle, yield or continue independent work. Pi groups ready results into one follow-up. Do not sleep or poll. Use `wait: true` when the caller needs the result inline.
- Verify each result and its test evidence. Use `continueFrom` with the same Role for a correction after confirmed termination. Open `/subagent` to inspect worker sessions or stop a worker.
- After a same-host restart, Pi dispatches eligible unstarted reads. Use the grouped result to inspect blocked steps. Inspect any uncertain write before further edits.
- To cancel a workflow, use `mode: cancel` and its exact `id`. Inspect partial changes before retrying. Release a checkout only after Pi verifies termination.
- Use `subagent_status` to inspect an old isolated request. An explicit requirement for isolated changes needs a different workflow. Never reinterpret it as permission to edit the shared checkout.
