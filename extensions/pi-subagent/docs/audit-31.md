# Pi Subagent audit of the 31.0.0 candidate

**What this repo does:** Pi Subagent runs bounded Pi workers in one checkout. Main schedules the work, checks writer results, and delivers answers to the parent session. The assumed load is one developer, overlapping requests, up to eight workers per request, and occasional restarts on the same host.

The audit examined the local candidate based on `dd832aa4`, including its prerequisite and recovery changes. The six findings below have been addressed in the candidate.

| Finding | Reproduced before the fix | Current behavior and regression check |
| --- | --- | --- |
| 1. A zero correction limit still launched a writer. | A writer changed the marker file after a failed check with `maxCorrections: 0`. | The workflow spends its configured allowance across writers. At zero, the registered tool returns the failed check with one session. The marker stays absent. The checkout reopens after termination proof. |
| 2. The change report missed staged content. | Two snapshots had different staged content, identical working bytes and the same status. The write report listed zero paths. The read report gave no warning. | One Git status call captures working and index metadata, including conflict stages. Tests check both reports with a filename containing whitespace and a newline. |
| 3. Live and recovered chains disagreed on size. | A live chain expanded to 16,785,408 bytes. Recovery rejected the same substitution. | Both paths check the entire expanded task before substitution. Both accept 16,777,216 bytes and reject one additional literal byte. |
| 4. A batch had no shared preview limit. | Eight 4,096-byte result bodies produced one 33,038-byte follow-up. | Batched model content fits in 4,096 bytes. Tests retrieve eight full results and verify one receipt per workflow. A 100-workflow batch uses a private index. |
| 5. The guide understated displayed usage. | The old guide predicted 30 tokens for two fixture turns. The provider included 200 cached tokens in its total of 230. | The guide identifies `usage.totalTokens`. A registered writer and its correction report 230 tokens in the regression test. |
| 6. Seven unused imports obscured package dependencies. | TypeScript identified seven unused bindings in four files. | The imports were removed. The unused-local check covers the runtime and extension source files. |

## Evidence and coverage

Paths below are relative to `extensions/pi-subagent/` in the source checkout.

| Finding | Source and probe |
| --- | --- |
| 1 | `extensions/config.ts`, `resolveExecutionPolicy`, and `extensions/subagent.ts`, `executeNativeDirect`. The probe ran the native acceptance fixture with `maxCorrections: 0` and a real marker-file check. |
| 2 | `extensions/workflow.ts`, `snapshotCheckout` and `checkoutNote`. The probe used two staged Git object identities in a temporary repository. |
| 3 | `extensions/workflow.ts`, `runForegroundWorkflow`, and `extensions/workflow-recovery.ts`, `recoveredChainTask`. The recovery probe saved a private answer and reopened the original branch after its owner exited. |
| 4 | `extensions/direct-outbox.ts`, `flush`. The probe queued eight records during one parent turn and measured the string sent by `endTurn`. |
| 5 | `src/ephemeral.ts`, `usageFrom`, and `extensions/subagent.ts`, `onUsage`. The registered tool returned the combined total from two scripted native child processes. |
| 6 | The compiler option `--noUnusedLocals` checks `extensions/*.ts` and `src/*.ts`. |

**Not checked:** The audit traced native launch, scheduling, writer verification, Git reporting, recovery, delivery, and their tests. It sampled historical cleanup and role loading. It did not exercise destructive historical cleanup, every extension-provided tool, live provider billing, or multiple operating systems.
