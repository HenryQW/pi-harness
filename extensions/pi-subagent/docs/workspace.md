# Existing workspace repositories

Select 1 to 8 existing repositories with a `repositories` map from short names to canonical paths. Each selected repository must be a direct child of the workspace.

Direct requests can also supply the top-level `repositories` map. Each task uses the same selected set. A write request reserves the workspace and every selected checkout together until all exact owned workers are proved stopped. A conflict in one member refuses the whole reservation. The result labels each repository's change report or stale-read warning.

Direct selection rejects `paths` and `continueFrom`. Scope comes from the task packet. Root-file writes are not authorized by repository selection. Direct work has no checked integration, rollback, or sandbox. Other sessions and external processes are outside process-local admission.

Use `subagent_workspace` with `action: "status"` to inspect previously saved multi-repository work. Use the explicit `action: "cleanup"` to release resources only after every repository has a promotion receipt. Cleanup requires proved worker termination, unchanged clean Main targets, and exact owned clean resources. It retains failed, aborted, dirty, changed, or uncertain work and reports why. Repeat cleanup to continue after a blocked step. This tool does not start or resume work, allocate resources, stage changes, or promote them.
