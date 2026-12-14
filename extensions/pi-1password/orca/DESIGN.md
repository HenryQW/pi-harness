# Approval panel design

The panel follows `linear.design.md`, a set of Linear-style design notes. It copies only the subset that the panel uses.

- Dark only. The page sets `color-scheme: dark` and reads no `--orca-*` variable, so it stays dark in a light Orca theme.
- System fonts only. The Linear typefaces are proprietary, so the panel uses the system stack and loads nothing from the network. No Linear logo or wordmark.
- One source. [`panel/tokens.mjs`](panel/tokens.mjs) holds every value, and `cssVariables()` turns it into CSS variables. `index.html` names roles only. `panel.test.ts` fails on a hex colour anywhere else under `orca/`, so the colour values below are written without the `#`.
- One accent. `primary` is the focus ring only; the panel has no primary action button. `semantic-success` is the presence dot only, always beside its word. Hierarchy comes from the surface ladder and hairlines, with no shadow and no gradient.
- No state shows by colour alone. The chosen option has a check mark and `aria-pressed`, presence has a word, and waiting and error have a title.

## Tokens

| Token | Value | Use |
|---|---|---|
| `canvas` | `010102` | page background |
| `surface-1` | `0f1011` | cards, option buttons, Refresh |
| `surface-2` | `141516` | mode badge, error card |
| `surface-3` | `18191a` | chosen option |
| `hairline` | `23252a` | card and badge borders, row dividers |
| `hairline-strong` | `34343a` | option button border, waiting card border |
| `hairline-tertiary` | `3e3e44` | chosen option border, error card border, spinner track |
| `ink` | `f7f8f8` | title, chosen option, Refresh, state titles, error icon |
| `ink-muted` | `d0d6e0` | options, presence facts, badge, error message, spinner arc |
| `ink-subtle` | `8a8f98` | card headings, labels, footnote, error time, hollow presence ring |
| `primary` | `5e6ad2` | 2 px focus ring, offset 2 px |
| `semantic-success` | `27a644` | filled presence dot for "Present" |
| `rounded-md` / `-lg` / `-pill` | 8 / 12 / 9999 px | buttons / cards / badge |
| `space-xs` / `-sm` / `-md` | 8 / 12 / 16 px | gaps / card spacing / page and card padding |
| `type-card-title` | 500 22px/1.25, tracking -0.4 px | title "Approval Mac" |
| `type-body-sm` | 400 14px/1.5 | page text |
| `type-button` | 500 14px/1.2 | buttons, state titles |
| `type-eyebrow` | 500 13px/1.3, tracking 0.4 px | card headings |
| `type-caption` | 400 12px/1.4 | badge, labels, footnote |
| `type-mono` | 400 13px/1.5 | Mac names |
| `font-sans` | `-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif` | all text |
| `font-mono` | `ui-monospace, "SF Mono", Menlo, monospace` | Mac names |

## Error treatment

The design notes have no error tokens, so the panel uses no red. The error card sits on `surface-2` with a `hairline-tertiary` border. It shows an "!" circle icon in `ink`, the title "Request not approved" in `ink`, the worker's message in `ink-muted`, and "<mac> · <time>" in `ink-subtle`. The card has `role="alert"`. The worker keeps the last failure in `status.lastError` until a request succeeds.

## Contrast

`node orca/panel/contrast.mjs` prints this table and exits 1 when a pair is below its minimum: 4.5:1 for text, 3:1 for non-text marks.

| Colour | On | Use | Kind | Ratio | Result |
|---|---|---|---|---|---|
| ink | canvas | title | text | 19.61:1 | pass (min 4.5) |
| ink | surface-1 | card text, secondary button | text | 17.90:1 | pass (min 4.5) |
| ink | surface-2 | error title | text | 17.18:1 | pass (min 4.5) |
| ink | surface-3 | chosen option | text | 16.55:1 | pass (min 4.5) |
| ink-muted | surface-1 | presence facts, options | text | 13.04:1 | pass (min 4.5) |
| ink-muted | surface-2 | mode badge, error message | text | 12.52:1 | pass (min 4.5) |
| ink-subtle | canvas | footnote | text | 6.42:1 | pass (min 4.5) |
| ink-subtle | surface-1 | labels, seen N s ago | text | 5.86:1 | pass (min 4.5) |
| ink-subtle | surface-2 | error time | text | 5.63:1 | pass (min 4.5) |
| primary | canvas | focus ring | non-text | 4.44:1 | pass (min 3) |
| primary | surface-1 | focus ring | non-text | 4.05:1 | pass (min 3) |
| semantic-success | surface-1 | present mark | non-text | 6.01:1 | pass (min 3) |
| ink | surface-2 | error icon | non-text | 17.18:1 | pass (min 3) |
