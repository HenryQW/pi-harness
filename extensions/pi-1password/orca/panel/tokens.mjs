export const color = {
	primary: "#5e6ad2",
	ink: "#f7f8f8",
	"ink-muted": "#d0d6e0",
	"ink-subtle": "#8a8f98",
	canvas: "#010102",
	"surface-1": "#0f1011",
	"surface-2": "#141516",
	"surface-3": "#18191a",
	hairline: "#23252a",
	"hairline-strong": "#34343a",
	"hairline-tertiary": "#3e3e44",
	"semantic-success": "#27a644",
};
export const rounded = { md: "8px", lg: "12px", pill: "9999px" };
export const spacing = { xxs: "4px", xs: "8px", sm: "12px", md: "16px", lg: "24px" };
export const type = {
	"card-title": { weight: 500, size: 22, lineHeight: 1.25, tracking: -0.4 },
	body: { weight: 400, size: 16, lineHeight: 1.5, tracking: -0.05 },
	"body-sm": { weight: 400, size: 14, lineHeight: 1.5, tracking: 0 },
	caption: { weight: 400, size: 12, lineHeight: 1.4, tracking: 0 },
	button: { weight: 500, size: 14, lineHeight: 1.2, tracking: 0 },
	eyebrow: { weight: 500, size: 13, lineHeight: 1.3, tracking: 0.4 },
	mono: { weight: 400, size: 13, lineHeight: 1.5, tracking: 0 },
};
export const font = {
	sans: '-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif',
	mono: 'ui-monospace, "SF Mono", Menlo, monospace',
};
export const pairs = [
	{ fg: "ink", bg: "canvas", use: "title", kind: "text" },
	{ fg: "ink", bg: "surface-1", use: "card text, secondary button", kind: "text" },
	{ fg: "ink", bg: "surface-2", use: "error title", kind: "text" },
	{ fg: "ink", bg: "surface-3", use: "chosen option", kind: "text" },
	{ fg: "ink-muted", bg: "surface-1", use: "presence facts, options", kind: "text" },
	{ fg: "ink-muted", bg: "surface-2", use: "mode badge, error message", kind: "text" },
	{ fg: "ink-subtle", bg: "canvas", use: "footnote", kind: "text" },
	{ fg: "ink-subtle", bg: "surface-1", use: "labels, seen N s ago", kind: "text" },
	{ fg: "ink-subtle", bg: "surface-2", use: "error time", kind: "text" },
	{ fg: "primary", bg: "canvas", use: "focus ring", kind: "non-text" },
	{ fg: "primary", bg: "surface-1", use: "focus ring", kind: "non-text" },
	{ fg: "semantic-success", bg: "surface-1", use: "present mark", kind: "non-text" },
	{ fg: "ink", bg: "surface-2", use: "error icon", kind: "non-text" },
];
export const cssVariables = () =>
	[
		...Object.entries(color).map(([k, v]) => `--${k}:${v}`),
		...Object.entries(rounded).map(([k, v]) => `--rounded-${k}:${v}`),
		...Object.entries(spacing).map(([k, v]) => `--space-${k}:${v}`),
		...Object.entries(type).map(([k, { weight, size, lineHeight, tracking }]) => `--type-${k}:${weight} ${size}px/${lineHeight};--track-${k}:${tracking}px`),
		`--font-sans:${font.sans}`,
		`--font-mono:${font.mono}`,
	].join(";");
