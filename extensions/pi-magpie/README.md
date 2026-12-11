# `@henryqw/pi-magpie`

Select a Magpie model with `/magpie-model`. See its route and the serving account's quota in the Pi footer.

## Install

```bash
pi install npm:@henryqw/pi-magpie
```

Requires Pi 1.9.0 or later. Keep the selected Magpie gateway running. For a local gateway, install Magpie and make `magpie` available on your path. For a remote gateway, configure its address and key in the Pi model registry.

## Use

Run `/magpie-model` to list all available Magpie models. Add part of a model name or route to filter the list, for example `/magpie-model opus`.

The filter matches the typed letters in order, and the best matches come first. A group that is off appears below similar matches. The picker can show `claude/opus-5.5 [magpie]` for the `vps/claude/opus-5.5` route. Pi uses the full route for requests and thinking level settings. Use `/model` to see all providers.

For a Magpie model, the footer shows the selected model or group and the last route. When the served account matches one subscription card, it shows that account's lowest remaining percentage and reset time. The percentage is the account's allowance, not a group total. With `pi-footer`, the quota appears above the route.

The footer shows `route unavailable` when it cannot match a route to the session. It shows `account unavailable` when it cannot identify one subscription card for the route. It shows `quota unavailable` when the account or its percentage is unavailable. Use `/magpie-quota` to see all cards and windows.

Claude usage credits are an extra-usage spending cap. `/magpie-quota` shows the amount used and the limit when Magpie provides them. Credits do not change the footer quota or cause low quota warnings.

The extension warns once when a fresh quota window falls below 25 percent. One warning includes all newly low windows of an account. Magpie can report one account as a local card and a relayed card, such as `claude` and `vps/claude`; the account warns once. A window warns again only after its reset time, or after a fresh reading rises to 30 percent or more. Stale and unknown readings do not cause warnings.

The extension keeps the warned windows in `~/.pi/agent/config/pi-magpie/low-quota.json`. A reload, a new session, or another Pi window reads this file and does not warn again. Two Pi windows that read the same low window at the same time can both warn.

If another account has a window below 25 percent, the footer quota adds `low:` with its lowest window. A `+N` suffix counts the other low windows. Email addresses keep the domain visible and mask the account name. A narrow terminal can truncate the status; use `/magpie-quota` for the full route, account, and all quota windows.

| Surface | Type | Purpose |
| --- | --- | --- |
| `/magpie-model` | command | Select a Magpie model for this session. |
| `/magpie-quota` | command | Show all cards, windows, balances, and reading times. |
| `/magpie-quota refresh` | command | Ask Magpie for a new quota report and show it. Also rechecks groups that are off. |
| `/magpie-groups` | command | Show which routing groups are off and when they turn on again. |
| `/magpie-groups recheck` | command | Send one short request to each group and update its state. |

Pi asks Magpie for a quota report at session start and every five minutes. Magpie reuses a reading less than one minute old and asks providers for the others.

It reads the session route after a provider response and at the end of a turn. It checks again while a route is active and briefly after it ends. It sends a process-specific session identifier in `X-Magpie-Session` for Magpie requests. It reads the usage log by route to identify the account; it does not use global last-served data. Route and usage reads do not ask providers for quota.

A manual refresh asks Magpie for a new report; Magpie can return a cached reading. A card is stale when its reading is at least ten minutes old or has no reading time. A failed request keeps the last report and marks it stale.

### Groups out of quota

A routing group stops serving when every member is out of quota or at its Magpie usage cap. A cap can stop a group while the provider still has quota left. Magpie does not report caps or group members to a gateway key that is not an admin. For that reason, the extension learns this from the gateway's answer.

When a group route answers HTTP 402 or 429, the extension turns the group off in this Pi process. The footer shows `group out of quota, off ~15m (HTTP 429)`. `/magpie-model` lists the group with the same state and does not select it. The group turns on again after the `Retry-After` time, kept between 15 minutes and 7 days. A successful answer or a successful recheck also turns it on. Other errors do not turn a group off.

`/magpie-groups recheck` sends one streamed request with at most 16 output tokens to each group, and cancels it when the status arrives. A group that has quota can use a few tokens. A probe that fails for another reason, such as HTTP 404 or a timeout, shows `not checked` and keeps the earlier state.

## Limits and recovery

Gateway permissions, missing usage records, older Magpie versions, or a route that does not match the selected model can make the route or account unavailable. Account lookup scans at most 1,000 records for the route. A provider name that differs from its subscription name can prevent a quota card match.

A remote Magpie provider, such as `vps`, sends a request to another gateway, which alone records the serving account. For a local gateway, the extension reads that provider's address and key from `~/.config/magpie/providers.json`. It then reads the route and usage log of the other gateway, with redirects refused. It accepts the account only when the other gateway's latest session route has the same served model and falls inside the outer request. The footer then shows the imported card, such as `vps/claude`. A remote selected gateway does not get this lookup.

The extension reads the selected model's Magpie gateway. For a remote gateway, it uses the model registry's credentials and refuses redirects. Magpie decides which providers and accounts report quota. Text-only windows and balances are not percentages.

If Magpie cannot provide a reading, the footer shows `quota unavailable`. Check Magpie and run `/magpie-quota refresh`. The extension does not show raw command errors, which can contain secrets. It does not run Magpie's per-account refresh command, which can have provider-specific effects.
