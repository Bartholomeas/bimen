import { whatTheOutcomeDoes } from "../extension/roles.ts";
import { readObject } from "../github/api-json.ts";
import { checksOrNoCheckOf, repositoryHasWorkflows } from "../github/checks.ts";
import { shaOfLock } from "../github/claim.ts";
import { permissionsLookedUpOnce } from "../github/comments.ts";
import { hasLabel, REVIEW_LABEL } from "../github/names.ts";
import type { IssueRead } from "../github/read.ts";
import { readRepositoryRule } from "../github/repository-rule.ts";
import { type ReviewFacts, reviewFactsOf } from "../github/reviews.ts";
import { readSpecDraft, type SpecDraft } from "../github/spec-draft.ts";
import { readIssueGraph } from "../github/spec-graph.ts";
import { inputsNoRunHandled } from "../loop/start.ts";
import { currentRunOf } from "../loop/world.ts";
import { readIssueAtMerge, readIssueForTick } from "./issue-read.ts";
import { pullReviews } from "./pull-inputs.ts";
import type { Host } from "./tick-state.ts";

export type Progress = {
	readonly draft?: SpecDraft;
	readonly integrated: ReadonlySet<number>;
	readonly gate: "open" | "pending" | "review" | "changes" | "failed" | "merged";
	readonly feedback?: ReviewFacts;
	readonly latest?: number;
};

function verifiedTickets(host: Host, draft: SpecDraft, children: readonly IssueRead[]) {
	const candidates = new Map(children.map((child) => [child.issue.number, child]));
	const integrated = new Set<number>();
	function verify(number: number): boolean {
		if (integrated.has(number)) {
			return true;
		}
		const child = candidates.get(number);
		const graph = child?.graph;
		if (!child || !graph || graph.total || graph.incomplete || graph.externalBlocker) {
			return false;
		}
		candidates.delete(number);
		if (!draft.tickets.includes(number) || !graph.blockers.every(verify)) {
			return false;
		}
		if (!contains(host, draft, child)) {
			return false;
		}
		integrated.add(number);
		return true;
	}
	for (const child of children) {
		verify(child.issue.number);
	}
	return integrated;
}

function contains(host: Host, draft: SpecDraft, read: IssueRead): boolean {
	const { view } = read;
	if (!view.open || view.stop || view.needsOwner || currentRunOf(view) || inputsNoRunHandled(view).length > 0) {
		return false;
	}
	const mark = view.runs.findLast((run) => run.role === "builder");
	if (!mark?.commit || mark.publicationFailed || !whatTheOutcomeDoes(mark.role, mark.outcome).publishesAPullRequest) {
		return false;
	}
	return includesCommit(host, draft.head, mark.commit);
}

const MAX_CACHED_COMPARISONS = 4096;
const ancestry = new Set<string>();

export function includesCommit(host: Host, head: string, commit: string) {
	const path = `repos/${host.repository}/compare/${commit}...${head}?per_page=1`;
	if (commit === head || ancestry.has(path)) {
		return true;
	}
	const comparison = readObject(host.gh, path, "the integrated ticket");
	if (comparison.status !== "ahead" || comparison.behind_by !== 0) {
		return false;
	}
	if (ancestry.size >= MAX_CACHED_COMPARISONS) {
		ancestry.clear();
	}
	ancestry.add(path);
	return true;
}

function gateOf(
	host: Host,
	parent: IssueRead,
	draft: SpecDraft,
	childNeedsReview: () => boolean,
): Pick<Progress, "gate" | "feedback"> {
	const { gh, repository } = host;
	const checks = checksOrNoCheckOf(gh, repository, draft.head);
	if (checks === "failed") {
		return { gate: "failed" };
	}
	if (checks === "pending" || (checks === "no-check" && repositoryHasWorkflows(gh, repository))) {
		return { gate: "pending" };
	}
	const policy = readRepositoryRule(gh, repository);
	if (policy.problem) {
		throw new Error(policy.problem);
	}
	const reviews = pullReviews(host, parent.issue.number, draft.number);
	const who = {
		author: host.markAuthor,
		reviewer: host.reviewerLogin,
		permissionOf: permissionsLookedUpOnce(gh, repository),
	};
	const feedback = reviewFactsOf(reviews, draft.head, who);
	if (feedback.approvedOnHead) {
		return { gate: "open" };
	}
	const current = reviews.filter((row) => row.commit === draft.head);
	const onHead = current.length === reviews.length ? feedback : reviewFactsOf(current, draft.head, who);
	if (onHead.inputs.length > 0) {
		return { gate: "changes", feedback: onHead };
	}
	const required =
		feedback.inputs.length > 0 ||
		host.taskOwnerId ||
		policy.rule.review === "always" ||
		(policy.rule.review === "label" &&
			(hasLabel(parent.issue.labels, REVIEW_LABEL) || hasLabel(draft.labels, REVIEW_LABEL) || childNeedsReview()));
	return { gate: required ? "review" : "open" };
}

function freshReviewChildren(host: Host, parent: number, draft: SpecDraft, known: readonly IssueRead[]) {
	const reads = new Map(known.map((child) => [child.issue.number, child]));
	for (const number of draft.tickets) {
		if (reads.has(number)) {
			continue;
		}
		const graph = readIssueGraph(host.gh, host.repository, number);
		if (graph.incomplete) {
			if (readIssueAtMerge(host, number).open) {
				throw new Error(`Cannot verify integrated ticket #${number} for review`);
			}
			continue;
		}
		if (graph.parent === parent && !graph.total && !shaOfLock(host.locks, number)) {
			reads.set(number, { ...readIssueForTick(host, number, true, parent), graph });
		}
	}
	return [...reads.values()];
}

export function specProgress(
	host: Host,
	parent: IssueRead,
	children: readonly IssueRead[],
	options?: { readonly publishing?: string | undefined; readonly freshReview?: boolean },
): Progress {
	let draft = readSpecDraft(host.gh, host.repository, host.markAuthor, parent.issue.number);
	if (!draft) {
		return { integrated: new Set(), gate: "open" };
	}
	if (!draft.editable) {
		return { draft, integrated: new Set(), gate: "merged" };
	}
	if (draft.recordedHead !== draft.head) {
		const publishing = options?.publishing;
		if (
			!publishing ||
			!includesCommit(host, draft.head, publishing) ||
			!includesCommit(host, draft.head, draft.recordedHead)
		) {
			throw new Error(`The head of draft #${draft.number} differs from its integration record.`);
		}
		draft = { ...draft, head: draft.recordedHead };
	}
	const integrated = verifiedTickets(host, draft, children);
	let latest = 0;
	let newest = -1;
	for (const child of children) {
		if (integrated.has(child.issue.number)) {
			const ended = child.view.runs.findLast((run) => run.role === "builder")?.endedAt ?? 0;
			if (ended > newest) {
				newest = ended;
				latest = child.issue.number;
			}
		}
	}
	const head = draft;
	const review = gateOf(host, parent, head, () => {
		const scope = options?.freshReview ? freshReviewChildren(host, parent.issue.number, head, children) : children;
		if (!scope.some((child) => hasLabel(child.issue.labels, REVIEW_LABEL))) {
			return false;
		}
		const done = options?.freshReview ? verifiedTickets(host, head, scope) : integrated;
		return scope.some((child) => done.has(child.issue.number) && hasLabel(child.issue.labels, REVIEW_LABEL));
	});
	return { draft, integrated, latest, ...review };
}
