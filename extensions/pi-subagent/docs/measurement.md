# Direct delegation measurement

The version 30 measurements below used native Pi workers through Herdr. Billion Context build `0.0.1373-master.1f3fcb5` also starts a native Pi child on a Pi host. Its Pi path passes the task through standard input, reads child output, and keeps the full result separately. Despite the tool name `acp_delegate`, this path does not need an Agent Client Protocol handshake. Pi Subagent reuses its existing session reader, concurrency limits, model routes, and checkout protection.

## Parent result benchmark

Eight read workers use the same role, route and tasks in both runs. One returns 420 file check results. Seven each return `exact answer`. A simulated Herdr process drives the real `delegate_task` tool and result formatter. The fixture checks the full saved report against its source. Count the model-visible follow-up text including the recovery references.

| Measurement | Archived behavior | Local development |
| --- | ---: | ---: |
| Total inline worker answer budget | 40,960 bytes | 4,096 bytes |
| Parent follow-up | 8,234 bytes | 3,257 bytes |
| Parent follow-up tokens | 2,612 | 1,066 |

This fixture saves 1,546 tokens (59.2%) on the result message. Both versions save the complete report. The benchmark replaces temporary paths with equal fixed paths and random worker and task identities with fixed identities of the same length. Counts use `o200k_base` from `gpt-tokenizer@4.1.2`. Actual token counts depend on the model, content and path lengths. Child requests, parent prompts, cache activity and subsequent evidence reads fall outside this measurement. A parent that needs the full report must pay to read it.

From the repository root, capture the current result to a new file. The capture test uses the installed workspace dependencies and needs no provider credentials.

```sh
PI_SUBAGENT_RESULT_CAPTURE="$PWD/parallel-result.txt" node --test --test-name-pattern='complete report and delivers' extensions/pi-subagent/test/subagent.test.ts
```

Before tokenization, replace `/direct-[\da-f]{8}-[\da-f-]{27}/g` with `direct-00000000-0000-4000-8000-000000000000`. Replace `/\bagent d-[0-9a-f]{24}/g` with `agent d-000000000000000000000000`. Elapsed times in the measured run rounded to `0s`.

## Live Pi and Herdr measurements

Pi 1.8.0 and Herdr 0.9.5 ran the single, parallel, and chain fixtures with `magpie/vps/group/fast`. Each worker had to return its assigned identifier. The chain also checked the next worker's saved prompt against the preceding answer. The parent and worker counts come from their separate assistant usage records. All records included all four token fields. Each row represents one run.

| Workflow | Participant | Requests | Input | Output | Cache read | Cache write | Elapsed to settled parent |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| No delegation | Parent | 1 | 3,547 | 8 | 0 | 0 | Unmeasured |
| Single | Parent | 3 | 688 | 119 | 12,544 | 0 | 9.5 s |
| Single | Worker | 1 | 8,486 | 69 | 0 | 0 | |
| Parallel | Parent | 3 | 7,435 | 255 | 10,624 | 0 | 16.9 s |
| Parallel | Two workers | 2 | 12,073 | 72 | 11,264 | 0 | |
| Chain | Parent | 3 | 7,512 | 183 | 8,448 | 0 | 22.8 s |
| Chain | Two workers | 4 | 31,554 | 312 | 28,160 | 0 | |

The control used the same model route to echo an identifier in print mode with tools disabled. The delegation trials used a remote control parent with the delegation tool enabled. The control measures the overhead of delegation for trivial work. Prompts, cache hits and requests vary between runs. A model route can select different underlying models. This comparison does not establish total savings over the archived implementation or predict the cost of coding tasks.

Run the live check from a Herdr pane with configured Pi models. It opens temporary worker tabs and calls the configured provider. It prints per-participant usage and elapsed time.

```sh
PI_SUBAGENT_E2E=1 node --test extensions/pi-subagent/test/direct-e2e.test.ts
```

A separate live JSON parent received the exact worker answer in one tool result and produced a final answer. It received no background follow-up. Both print and JSON delivery also have deterministic tool tests.

## Comparison with Billion Context

Two bounded repository tasks ran once per tool on 2026-12-04. Each run used a fresh Pi JSON parent and one worker. All eight sessions reported the route `magpie/vps/group/fast` with `max` thinking requested. A route can select different underlying models. The installed Billion Context version was `0.0.1373-master.1f3fcb5`. Its Pi delegation path also launched native Pi processes. The Pi Subagent arm used Herdr and inline delivery. These trials preceded the final recovery fixes.

| Task | Tool | Parent + worker requests | Input + output tokens | Cache-read tokens | Total tokens | Elapsed | Answer |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| Trace a retry limit | `acp_delegate` | 3 + 4 | 47,700 | 84,608 | 132,308 | 79.1 s | Correct |
| Trace a retry limit | `delegate_task` | 2 + 2 | 18,151 | 7,168 | 25,319 | 38.4 s | Correct |
| Review session expiry | `acp_delegate` | 3 + 2 | 36,870 | 41,728 | 78,598 | 52.1 s | Found one defect |
| Review session expiry | `delegate_task` | 2 + 2 | 25,933 | 10,496 | 36,429 | 61.1 s | Found two defects |

Both research answers identified four calls against a three-call default and cited the inclusive loop bound. Both reviewers found that a failed refresh returns expired cached data. Pi Subagent also found that a successful refresh can return an already expired session. The latter defect was scored after the run against the fixture contract. All four usage fields came from saved assistant messages. Cache writes were zero. Total tokens count cached input each time the model read it. The table measures token traffic, not billing. The Billion Context parent made one additional read to retrieve each worker's answer.

Separately, the serialized model-facing `delegate_task` schema fell from 11,219 to 6,753 bytes, or 3,144 to 1,981 `o200k_base` tokens. This compares the initial reactivation with the final tool contract. Providers can encode schemas differently. The strict per-mode parsers still validate the actual request.

## Version 31 completion batching

Two scripted readers finished during the same Main turn. Each returned the same answer and reported 15 simulated worker tokens. Both versions completed both reads without human input.

| Implementation | Main wake-ups | Elapsed time |
| --- | ---: | ---: |
| Before batching | 2 | 143 ms |
| With batching | 1 | 669 ms |

These figures come from one paired local run. The fixture did not call a model provider. It measures delivery frequency and cannot establish total token savings or typical latency.
