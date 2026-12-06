# Context Map

Each context defines package-specific language and its boundary. Contexts are added only when source or documentation supports concrete domain terms; shared implementation mechanics alone do not need a glossary. See [architecture and state ownership](docs/agents/architecture.md) for implementation boundaries and the dependency graph.

## Active contexts

| Context | Domain glossary | Scope |
| --- | --- | --- |
| `pi-1password` | [Pi 1Password](extensions/pi-1password/CONTEXT.md) | Approval Mac selection, metadata lists, granted actions, and the `op` skill |
| `pi-add-dir` | [Pi Add Dir](extensions/pi-add-dir/CONTEXT.md) | External instructions, Skills, file search, and directory scope |
| `pi-advisor` | [Pi Advisor](extensions/pi-advisor/CONTEXT.md) | Opt-in second-model Review of a settled Run, graded Notes, and one Blocker Follow-up |
| `pi-ask-question` | [Pi Ask Question](extensions/pi-ask-question/CONTEXT.md) | Explicit predefined or custom user answers |
| `pi-auto-compact` | [Pi Auto Compact](extensions/pi-auto-compact/CONTEXT.md) | Read trim, summary compaction, and emergency task resumption |
| `pi-bark` | [Pi Bark](extensions/pi-bark/CONTEXT.md) | Bark delivery, notification preferences, and push encryption |
| `pi-codegraph` | [Pi CodeGraph](extensions/pi-codegraph/CONTEXT.md) | Separate checkout indexes, seed indexes, and indexing consent |
| `pi-config-store` | [Pi Config Store](packages/pi-config-store/CONTEXT.md) | Extension Config Homes, config issues, and safe replacement |
| `pi-deps` | [Pi Deps](extensions/pi-deps/CONTEXT.md) | Repository opt-in and dependency preparation for new worktrees |
| `pi-footer` | [Pi Footer](extensions/pi-footer/CONTEXT.md) | Checkout identity, usage, work time, status, tool-row folding, and opening the current directory |
| `pi-goal` | [Pi Goal](extensions/pi-goal/CONTEXT.md) | Branch-derived Goals, Evidence-based completion, Continuation limits, and Budget |
| `pi-herdr` | [Pi Herdr](packages/pi-herdr/CONTEXT.md) | Herdr panes, Pi-agent launches, and shell readiness |
| `pi-herdr-tools` | [Pi Herdr Tools](extensions/pi-herdr-tools/CONTEXT.md) | Conversation clones, handoffs, side questions, titles, and worktree completion, in Herdr mode or Rex mode |
| `pi-magpie` | [Pi Magpie](extensions/pi-magpie/CONTEXT.md) | Magpie model selection, provider quota, and refresh status |
| `pi-memory` | [Pi Memory](extensions/pi-memory/CONTEXT.md) | Durable cross-session facts, candidate review, and approved rule promotion |
| `pi-rex` | [Pi Rex](packages/pi-rex/CONTEXT.md) | Rex blocks, windows, sessions, and the Herdr or Rex mode choice |
| `pi-notes` | [Pi Notes](extensions/pi-notes/CONTEXT.md) | User reminders owned by one Git worktree instance |
| `pi-pr` | [Pi PR](extensions/pi-pr/CONTEXT.md) | Current-branch PR identity, workflow authority, feedback, publication, and confirmed merge |
| `pi-session-recall` | [Pi Session Recall](extensions/pi-session-recall/CONTEXT.md) | Saved conversation evidence, branch-aware retrieval, and independent mining examples |
| `pi-skill-mentions` | [Pi Skill Mentions](extensions/pi-skill-mentions/CONTEXT.md) | Inline completion for Skills and Prompt Templates |
| `pi-subagent` | [Pi Subagent](extensions/pi-subagent/CONTEXT.md) | Native Pi workers in the current checkout |
| `pi-task-models` | [Pi Task Models](extensions/pi-task-models/CONTEXT.md) | Consumer-owned Model Tasks, shared routes, assignments, and presets |
| `pi-undo` | [Pi Undo](extensions/pi-undo/CONTEXT.md) | Conversation rewind without filesystem rollback |

`pi-process` supplies general bounded process execution. `pi-rtk-test` forwards supported test commands to RTK, which owns output filtering. Neither currently needs a separate domain glossary.

## Relationships

Arrows mean that the first context uses a capability owned by the second, unless the row states a display or scope relationship.

| Contexts | Boundary and evidence |
| --- | --- |
| `pi-advisor`, `pi-auto-compact`, `pi-herdr-tools`, `pi-memory`, `pi-subagent` → `pi-task-models` | Consumers declare their own Model Tasks and use shared Task Profiles. Pi remains the model authority; see [ADR 017](docs/adr/017-consumer-owned-task-model-routing.md). |
| `pi-herdr-tools`, `pi-pr`, `pi-subagent` → `pi-herdr` | The shared package supplies Herdr access. Consumers retain conversation and PR workflow ownership; see [ADR 002](docs/adr/002-shared-herdr-cli-client.md). |
| `pi-herdr-tools`, `pi-pr` → `pi-rex` | The shared package supplies Rex access and chooses Herdr mode or Rex mode once. Consumers keep their workflows; Rex mode covers only features that need no Herdr worktree workspaces or socket identity; see [ADR 024](docs/adr/024-separate-rex-cli-client.md). |
| `pi-memory` → `pi-ask-question` | Memory conflict resolution uses the shared question UI; see [candidate review](extensions/pi-memory/README.md#candidate-review). |
| `pi-footer` ← `pi-pr`, `pi-magpie`, `pi-codegraph` | The footer displays PR, quota, and index status. It also counts completed background workflow entries from a retired subagent install. It does not own those workflows; see [footer display](extensions/pi-footer/README.md#use). |
| `pi-bark`, `pi-memory` ← `pi-herdr-tools` | Bark uses the Pi session name also shown by Herdr, without reading Herdr state. Memory recognizes side-thread children to omit parent-only injection; see their [Bark](extensions/pi-bark/README.md#automatic-status-notifications) and [Memory](extensions/pi-memory/README.md#works-with) guidance. |
| `pi-goal`, `pi-auto-compact`, `pi-pr` | All three handle Pi's final-settlement boundary. Each keeps earlier boundary entries; Pi Goal yields when another handler already continues. See [Pi Goal flow](extensions/pi-goal/README.md#flow). |
| `pi-advisor` ← `pi-goal`, `pi-auto-compact`, `pi-pr` | Pi Advisor reviews a Run only after Pi settles it, so boundary continuations by these extensions stay in the reviewed Run. It starts at most one follow-up Run for each user prompt. See [Pi Advisor flow](extensions/pi-advisor/README.md#flow). |
| Config-owning extensions → `pi-config-store` | Shared loading and reporting enforce safe config rules; each extension owns its schema, generated state, and home. Consumers use owner APIs or events, not direct cross-owner file access; see [ADR 004](docs/adr/004-extension-config-safety.md) and [ADR 018](docs/adr/018-extension-config-homes.md). |

Scope boundaries also matter:

- `pi-memory` keeps curated cross-session facts; `pi-session-recall` retrieves historical evidence; `pi-notes` keeps user reminders for one worktree. These are not interchangeable stores. See [ADR 005](docs/adr/005-knowledge-tier-model.md).
- `pi-herdr-tools` manages human-directed conversations and worktree completion; `pi-pr` owns guarded GitHub publication and confirmed merge. A side-thread merge is text delivery, not a Git merge. See [ADR 021](docs/adr/021-herdr-workflow-consolidation.md).
- `pi-deps` prepares dependencies when Git creates an opted-in worktree; `pi-codegraph` prepares indexes when Pi starts. One does not prove the other is ready. See [dependency preparation](extensions/pi-deps/README.md#flow) and [index setup](extensions/pi-codegraph/README.md#flow).
- `pi-auto-compact` reduces active model context; `pi-undo` rewinds a conversation branch. None of these operations restores filesystem changes. A `pi-undo` rewind also removes `pi-goal` records after the rewind point, because `pi-goal` reads its Goal from the branch.

## Retired contexts

These glossaries describe archived packages, not active contracts. The archives are excluded from workspace execution, tests, and publication. [ADR 021](docs/adr/021-herdr-workflow-consolidation.md) records the Herdr consolidation. [ADR 022](docs/adr/022-retire-pi-subagent-and-pi-cron.md) records the Pi Cron retirement and Pi Subagent reactivation.

| Retired context | Historical glossary | Active replacement |
| --- | --- | --- |
| `pi-herdr-btw` | [Pi Herdr BTW](deprecated/pi-herdr-btw/CONTEXT.md) | [Pi Herdr Tools](extensions/pi-herdr-tools/CONTEXT.md): side questions and transcript delivery |
| `pi-herdr-clone` | [Pi Herdr Clone](deprecated/pi-herdr-clone/CONTEXT.md) | [Pi Herdr Tools](extensions/pi-herdr-tools/CONTEXT.md): clones and worktree completion |
| `pi-herdr-done` | [Pi Herdr Done](deprecated/pi-herdr-done/CONTEXT.md) | First [Pi Herdr Clone](deprecated/pi-herdr-clone/CONTEXT.md), then [Pi Herdr Tools](extensions/pi-herdr-tools/CONTEXT.md): worktree completion |
| `pi-herdr-rename` | [Pi Herdr Rename](deprecated/pi-herdr-rename/CONTEXT.md) | [Pi Herdr Tools](extensions/pi-herdr-tools/CONTEXT.md): conversation titles and semantic branches |
| `pi-multi-codex` | [Pi Multi Codex](deprecated/pi-multi-codex/CONTEXT.md) | No replacement for numbered account slots or automatic failover. See [the retirement decision](docs/adr/023-retire-pi-multi-codex.md). |
| `pi-cron` | [Pi Cron](deprecated/pi-cron/CONTEXT.md) | None. |
| `pi-prompt-creator` | [Pi Prompt Creator](deprecated/pi-prompt-creator/CONTEXT.md) | None |

Other retired packages have no context glossary. Their replacement guidance remains in [the archive index](deprecated/README.md).
