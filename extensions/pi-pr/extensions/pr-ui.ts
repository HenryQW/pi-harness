import { getCapabilities, hyperlink, truncateToWidth } from "@earendil-works/pi-tui";
import {
	deriveNextStep,
	derivePullRequestNextStep,
	type DiscoveryIssue,
	type NextStep,
	type PullRequest,
	type PullRequestDiscovery,
	type PullRequestTarget,
} from "./pr-routing.ts";

export type PrDisplayInput = PullRequest & {
	number: number;
	url: URL;
	approved: boolean;
	target: PullRequestTarget;
};

export type PrStatusColor = "accent" | "warning" | "success" | "error" | "dim";

type PrFooter = {
	number?: number;
	url?: string;
	text: string;
	color: PrStatusColor;
};

export type PrDisplay = {
	footer?: PrFooter;
	widget?: string;
};

export type PrTheme = {
	fg(color: PrStatusColor | "text", text: string): string;
};

export function discoveryIssueDetails(issue: DiscoveryIssue): { key: string; message: string } {
	switch (issue.kind) {
		case "detached-head":
			return { key: issue.kind, message: "PR discovery is blocked because HEAD is detached" };
		case "candidate-remotes-ambiguous": {
			const remotes = [...issue.remotes].sort();
			return {
				key: `${issue.kind}:${remotes.join(",")}`,
				message: `PR target is ambiguous across remotes: ${remotes.join(", ")}`,
			};
		}
		case "candidate-prs-ambiguous": {
			const urls = issue.urls.map((url) => url.href).sort();
			return {
				key: `${issue.kind}:${urls.join(",")}`,
				message: `PR target is ambiguous across pull requests: ${urls.join(", ")}`,
			};
		}
		case "candidate-oid-mismatch":
			return {
				key: `${issue.kind}:${issue.remote}:${issue.urls.map((url) => url.href).sort().join(",")}`,
				message: `PR discovery is blocked because ${issue.remote} has a different pull request head`,
			};
		case "published-without-pr":
			return {
				key: `${issue.kind}:${issue.remote}`,
				message: `Branch is published on ${issue.remote}; configure it before creating a pull request`,
			};
		case "merged-head": {
			const urls = issue.urls.map((url) => url.href).sort();
			return {
				key: `${issue.kind}:${urls.join(",")}`,
				message: `Branch still holds the squashed or rebased commits of merged ${urls.join(", ")}; start a new branch from the base before creating a pull request`,
			};
		}
		case "link-configuration":
			return {
				key: `${issue.kind}:${issue.remote}`,
				message: `PR discovery cannot safely link remote ${issue.remote}; simplify the branch push configuration first`,
			};
		case "origin-invalid":
			return { key: issue.kind, message: "PR creation is blocked because origin is not one validated GitHub destination" };
		case "target-invalid":
			return { key: issue.kind, message: "PR discovery is blocked by an invalid push target" };
	}
}

function footerStatus(input: PrDisplayInput): Pick<PrFooter, "text" | "color"> {
	if (input.lifecycle === "merged") return { text: "merged", color: "success" };
	if (input.lifecycle === "closed") return { text: "closed", color: "dim" };

	const { conditions } = input;
	if (conditions.draft) return { text: "draft", color: "warning" };
	if (conditions.conflict) return { text: "merge conflict", color: "error" };
	if (conditions.baseUpdateRequired) return { text: "base update required", color: "warning" };
	if (conditions.ci === "failure" || conditions.ci === "failure-blocked") return { text: "CI failed", color: "error" };
	if (conditions.unresolvedThreads > 0) return { text: `${conditions.unresolvedThreads} unresolved`, color: "warning" };
	if (conditions.changesRequested) return { text: "changes requested", color: "error" };
	if (conditions.ci === "running") return { text: "CI running", color: "warning" };
	if (conditions.mergeability === "pending") return { text: "mergeability pending", color: "warning" };
	if (input.local.head === "behind" || input.local.head === "diverged") return { text: `local ${input.local.head}`, color: "warning" };
	const nextStep = derivePullRequestNextStep(input);
	if (nextStep === "wait-review") return { text: "Codex review pending", color: "warning" };
	if (nextStep === "merge") return { text: "merge-ready", color: "success" };
	if (input.approved) return { text: "approved", color: "success" };
	return { text: "open", color: "accent" };
}

function widgetText(nextStep: NextStep): string | undefined {
	switch (nextStep) {
		case "sync-local":
			return "Run /pr to sync the local branch with the PR head";
		case "publish-work":
			return "Run /pr to publish local work";
		case "refresh":
			return "Run /pr to re-read GitHub mergeability";
		case "update-branch":
			return "Run /pr to update the branch";
		case "sweep":
			return "Run /pr to address review feedback";
		case "fix-ci":
			return "Run /pr to fix CI";
		case "wait-ci":
			return "Run /pr to wait for CI, then continue";
		case "wait-review":
			return "Run /pr to wait for the Codex review, then continue";
		case "merge":
			return "Run /pr to confirm and merge pull request";
		case "link-branch":
			return "Run /pr to link pull request branch";
		case "create":
		case "blocked":
		case "none":
			return undefined;
	}
}

export function projectPrDisplay(
	discovery: PullRequestDiscovery<PrDisplayInput>,
): PrDisplay {
	const nextStep = deriveNextStep(discovery);
	if (discovery.kind === "inactive") return {};
	if (discovery.kind === "blocked") {
		const ambiguous = discovery.issue.kind === "candidate-remotes-ambiguous" ||
			discovery.issue.kind === "candidate-prs-ambiguous";
		return {
			footer: {
				text: ambiguous ? "target ambiguous" : "discovery blocked",
				color: "warning",
			},
		};
	}
	if (discovery.kind === "none") {
		return {
			widget: nextStep === "create" ? "Run /pr to create pull request" : undefined,
		};
	}

	const input = discovery.pullRequest;
	return {
		footer: {
			number: input.number,
			url: input.url.href,
			...footerStatus(input),
		},
		widget: widgetText(nextStep),
	};
}

export function unavailablePrDisplay(): PrDisplay {
	return {
		footer: { text: "status unavailable", color: "warning" },
	};
}

export function formatPrFooter(display: PrDisplay, theme: PrTheme): string | undefined {
	if (!display.footer) return undefined;
	const prText = theme.fg("text", display.footer.number === undefined ? "PR" : `PR #${display.footer.number}`);
	const link = display.footer.url && getCapabilities().hyperlinks
		? hyperlink(prText, display.footer.url)
		: prText;
	return `${link} · ${theme.fg(display.footer.color, display.footer.text)}`;
}

export function formatPrWidget(display: PrDisplay, theme?: PrTheme, width?: number): string[] | undefined {
	if (display.widget === undefined) return undefined;
	if (width !== undefined && width <= 0) return [];
	const color = display.footer?.color ?? "accent";
	const icon = color === "error" ? "✗" : color === "warning" ? "!" : color === "success" ? "✓" : "●";
	const line = `${theme ? theme.fg(color, icon) : icon} ${display.widget}`;
	return [width === undefined ? line : truncateToWidth(line, Math.max(1, width))];
}
