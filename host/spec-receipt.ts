import { whatTheOutcomeDoes } from "../extension/roles.ts";
import type { CommentOnGitHub } from "../github/comments.ts";
import { commentOnIssue } from "../github/gh.ts";
import { hiddenDataIn, hiddenLine } from "../github/hidden-line.ts";
import { parseRunId, sameName } from "../github/names.ts";
import { FULL_COMMIT } from "./build.ts";
import type { Publication } from "./pr-create.ts";
import type { Host } from "./tick-state.ts";

type Integration = {
	readonly parent: number;
	readonly run: string;
	readonly base: string;
	readonly previous: string;
	readonly head: string;
	readonly commit: string;
	readonly outcome: string;
};

const KIND = "integration";
const message = (ticket: number, entry: Integration) =>
	`Integrating #${ticket} at \`${entry.head}\`.\n\n${hiddenLine(KIND, entry)}`;

export function integrationOf(host: Host, row: CommentOnGitHub, parent: number) {
	if (!row.isBot || !sameName(row.login, host.markAuthor)) {
		return undefined;
	}
	const data = hiddenDataIn(KIND, row.body);
	if (!data || data.parent !== parent || typeof data.run !== "string") {
		return undefined;
	}
	const { run, base, previous, head, commit, outcome } = data;
	const ticket = parseRunId(run)?.issue;
	if (
		!ticket ||
		typeof base !== "string" ||
		!base ||
		typeof previous !== "string" ||
		(previous !== "" && !FULL_COMMIT.test(previous)) ||
		typeof head !== "string" ||
		!FULL_COMMIT.test(head) ||
		typeof commit !== "string" ||
		!FULL_COMMIT.test(commit) ||
		typeof outcome !== "string" ||
		!whatTheOutcomeDoes("builder", outcome).publishesAPullRequest
	) {
		return undefined;
	}
	const entry = { parent, run, base, previous, head, commit, outcome };
	return row.body.replaceAll("\r\n", "\n") === message(ticket, entry) ? entry : undefined;
}

export function recordIntegration(publication: Publication, parent: number, previous: string, head: string) {
	const { tick, lock, end } = publication;
	const { host } = tick;
	const entry = {
		parent,
		run: lock.data.run,
		base: end.code.base,
		previous,
		head,
		commit: end.code.head,
		outcome: end.mark.outcome,
	};
	commentOnIssue(host.gh, host.repository, parent, message(lock.issue, entry));
}
