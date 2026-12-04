# `@henryqw/pi-task-models`

Configure shared Task Profiles for `fast`, `balanced`, `frontier`, `ultra`, and `fav`. Each Task Route pairs a model with a thinking level; each consumer owns its Model Tasks and defaults.

![Pi showing task model profiles and task routes](./example.png)

## Install

```bash
pi install npm:@henryqw/pi-task-models
```

Requires Pi 1.5.0 or later in the 1.x series. Update installed consumer packages before you assign `ultra`. Older consumers can ignore the assignment and use their default profile.

## Works with

| Package | Relationship | Purpose |
| --- | --- | --- |
| [`@henryqw/pi-auto-compact`](https://pi.henry.wang/extensions/pi-auto-compact) | Consumer | Compaction defaults to `fast`. |
| [`@henryqw/pi-herdr-tools`](https://pi.henry.wang/extensions/pi-herdr-tools) | Consumer | Side-thread and rename tasks default to `fast`. |
| [`@henryqw/pi-memory`](https://pi.henry.wang/extensions/pi-memory) | Consumer | Candidate review, `/remember` preparation, and `/dream` promotion default to `balanced`. |
| [`@henryqw/pi-subagent`](https://pi.henry.wang/extensions/pi-subagent) | Consumer | Selects a model and thinking level for each direct worker role. |

## Use

Type `/task-models ` to see the available actions. The command without arguments opens profile and task settings.

Run `/task-models`, select `fast`, then choose a primary model and thinking level. Choose a different fallback model and thinking level, or `None`. Reopen `/task-models`: `fast` shows the saved route instead of `not configured`.

| Surface | Type | Purpose |
| --- | --- | --- |
| `/task-models` | command | Configure profiles and assign them to active tasks. |
| `/task-models check` | command | Check configured routes against the current session's model scope. |
| `/task-models preset` | command | Apply a saved profile setup. |
| Option+S / Alt+S in `/task-models` | shortcut | Save configured profiles as a named preset in the interactive terminal. |
| Session start | ui | Check route scope. Report route, config, and preset problems. |

Configure each profile your consumers require. `fav` has no fallback. Select an active task to override its declared profile; choosing its declared default removes the override.

### Check routes

Pi checks configured primary and fallback routes each time a session starts, loads, or reloads. The automatic check reports route problems only. In modes without a user interface, Pi writes these warnings to standard error.

Run `/task-models check` to see every configured route. Each line shows the profile, route, model, thinking level, and result.

The check distinguishes a model outside the current session's scope from one absent from Pi's catalog. It also reports unavailable models, non-text models, and thinking levels the session cannot use. The check is read-only and uses the current session's scope. Delegate launches resolve separately.

### Delegate routes

Use Pi Subagent’s `delegate_task` for direct delegation. In `/task-models`, select the `pi-subagent` task for the role you want to configure.

| Role | Default profile |
| --- | --- |
| `scout` | `fast` |
| `reviewer`, `implementer`, `planner`, `oracle` | `balanced` |

Pi Subagent reuses an existing Billion Context role assignment until you assign a profile to the native role. A request’s `modelClass` overrides the role profile for that launch.

Direct workers select from Pi’s available text models. The parent session’s model scope applies only to the parent. Profile changes take effect on the next launch. If a profile has no usable route, Pi Subagent reports the error before starting the worker.

### Presets

Run `/task-models preset` and choose a name. Included profiles replace complete routes, thinking levels, and fallbacks in one atomic update. Omitted profiles and task assignments stay unchanged. Applying can create missing active config.

To save, open `/task-models`, press **Option+S** (macOS) or **Alt+S**, then enter a name. The preset contains all configured profiles, not task assignments. Other presets stay unchanged. Cancelling a preset prompt writes nothing.

The shortcut requires an interactive terminal that sends Option/Alt as Meta (Escape); RPC does not support it.

## Flow

![A Model Task selects a Task Profile and resolves Task Routes; config and profile errors occur before resolution, and no-route follows it.](./docs/task-routing-architecture.svg)

The menu shows effective profiles for active tasks. Disabled consumers' assignments remain stored but hidden.

Menus list your scoped models and pinned thinking levels, or all available text models when no scope is set. Each choice uses its exact provider and model ID. Fallback choices exclude the primary.

## Config

Package-owned: `~/.pi/agent/config/pi-task-models/config.json`. Only explicit `/task-models` actions save it. Use exact model IDs from Pi's registry, not these placeholders:

```json
{
  "profiles": {
    "fast": {
      "primary": { "model": "<provider>/<model>", "thinkingLevel": "low" }
    }
  },
  "tasks": {}
}
```

| Name | Description | Values | Default |
| --- | --- | --- | --- |
| `profiles` | Stores shared routes. | Object keyed by `fast`, `balanced`, `frontier`, `ultra`, or `fav`. | `{}` |
| `profiles.<profile>.primary.model` | Required primary model. | Exact `provider/model` without whitespace or NUL. | — |
| `profiles.<profile>.primary.thinkingLevel` | Required primary thinking level. | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`; model support required at resolution. | — |
| `profiles.<profile>.fallback` | Route to try when the primary is unavailable. | Object requiring `model` and `thinkingLevel`, with primary rules. Forbidden for `fav`. | No fallback. |
| `tasks` | Explicit profile overrides. | Object mapping `<package>/<task>` IDs to profiles. | `{}` |
| `tasks.<taskId>` | Overrides the declared profile. | `fast`, `balanced`, `frontier`, `ultra`, or `fav`. | Task declaration's `defaultProfile`. |

Task defaults belong to consumer declarations. Existing overrides equal to those defaults remain valid.

### Preset file

You can edit `~/.pi/agent/config/pi-task-models/presets.json` manually. It maps preset names to any subset of the five profiles, each in the `profiles.<profile>` format above. The picker sorts names alphabetically.

Missing, empty, or invalid files do not change active config. Invalid names, presets, and profiles produce warnings and are ignored; valid entries remain available.

Saving never overwrites a preset file that has problems; a conflict message asks you to try again.

## API

| Surface | Type | Purpose |
| --- | --- | --- |
| `PROFILE_NAMES`, `THINKING_LEVELS` | constant | List the profile names and thinking levels. |
| `ProfileName`, `ThinkingLevel`, `ModelTask`, `TaskModelRoute`, `TaskModelProfile`, `TaskModelsConfig`, `AvailableModel`, `ResolvedTaskRoute`, `TaskRouteErrorCode`, `TaskRouteError` | type | Name profiles, thinking levels, Model Tasks, Task Routes, Task Profiles, config, registry models, resolved routes, and route errors with `taskRouteCode` and optional `profileName`. |
| `registerModelTask(pi, task)` | function | Registers a consumer declaration at extension load. |
| `loadTaskModelsConfig(agentDir?)` | function | Reads and validates config; throws when disabled. |
| `registerTaskModelsConfigReporting(pi, agentDir?)` | function | Reports problems at session start; returns `report(ctx)` for later problems. |
| `canonicalModelReference(model)` | function | Validates and returns the exact `provider/model` reference. |
| `modelReference(model)` | function | Formats `provider/model`. |
| `dedupeAvailableModels(models)` | function | Removes duplicate exact references. |
| `resolveAvailableModel(models, reference)` | function | Finds an exact provider and model reference. |
| `availableTaskModels(ctx)` | function | Lists scoped text models, or registry models when scope is empty. |
| `taskThinkingLevels(ctx, model)` | function | Lists supported levels, respecting session-pinned thinking. |
| `resolveTaskModelRoute(ctx, route, thinking?)` | function | Resolves one available route. |
| `resolveConfiguredTaskRoute(ctx, task, agentDir?, thinking?, onFallback?)` | function | Resolves the first usable task route. |
| `resolveConfiguredTaskRoutes(ctx, task, agentDir?, thinking?, onFallback?)` | function | Resolves configured task route candidates. |
| `executeTaskRoutes(routes, attempt, { shouldFallback, signal? })` | function | Tries resolved routes in order; returns first success. |
| `orderedProfileRoutes(profile)` | function | Returns primary, then optional fallback. |
| `createTaskModelsExtension(pi, options?)` (also default export) | function | Registers `/task-models`, missing-config warnings, and issue reporting. |

Profile thinking is authoritative; resolution uses `config.tasks[task.id] ?? task.defaultProfile`.

The optional `onFallback(profileName, route)` callback reports when the first usable route is the configured fallback. It does not run when the primary is usable or when no route is usable. It does not report execution failures or retries. Consumers own warning delivery and duplicate suppression.

Consumers must not read or write shared config; call `report(ctx)` before resolution.

`executeTaskRoutes()` rejects empty lists and checks `signal` before each route. Cancellation or `shouldFallback(error) === false` stops execution. Allowed failures end with the final error unchanged. Each route call must be atomic and safe to repeat.

## Limits and recovery

Problems appear at session start and when `/task-models` opens. For the shared rules, see [Config files](https://pi.henry.wang/overview#config-files). Resolution throws `TaskRouteError` with a `taskRouteCode`:

| Problem | Code | Recovery |
| --- | --- | --- |
| Unknown key, misspelled `tasks`, unknown profile name, invalid task ID or task profile. | None | None needed. Tasks without valid overrides use declared defaults. |
| Config is absent. | `config-missing` | Run `/task-models` to create it. |
| File problem, non-object `profiles`, misspelled `profiles` such as `profile`. Routing is disabled for every task. | `config-disabled` | Repair the file or save through `/task-models`. |
| Profile is absent, or Pi warns and ignores an invalid profile, route, or `fallback` in `fav`. | `profile-missing` | Configure the profile in `/task-models`. |
| No available route. | `no-route` | Choose an available model and thinking level in `/task-models`. |

Saves retain only valid settings, including valid `tasks` when `profiles` is invalid. If the file changed while `/task-models` was open, saving writes nothing; reopen `/task-models`.

Saving refuses oversized, unreadable, or non-regular files. Fix, shrink, or remove the file first.

Consumers may silence only `config-missing`, and only with a safe current-session fallback.
