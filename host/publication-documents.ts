import { cloudflarePreview } from "../github/cloudflare-preview.ts";
import { commentOfARun } from "../github/comments.ts";
import { commentOnIssue } from "../github/gh.ts";
import type { Handoff } from "../github/handoff.ts";
import { isKnowledgeMaintenance, sameName } from "../github/names.ts";
import { originOfDocument } from "../github/origin.ts";
import {
	endsWithAQuestionToTheOwner,
	type FinishedRun,
	opensAPullRequest,
	type PublicationStep,
	planPublication,
	runPublication,
} from "../github/publication.ts";
import { partsThatAskTheOwner } from "./act-owner.ts";
import { commentOfFailedPublication, type EndOfARun, lineOf } from "./end-of-a-run.ts";
import { messageOf } from "./error-facts.ts";
import {
	headUnderLiveLock,
	openForPublication,
	type Publication,
	pullRequestsOf,
	requireRecoveredPullRequest,
	unfinishedIssue,
	WRONG_TIP,
} from "./pr-create.ts";
import { pullComments, pullReviews } from "./pull-inputs.ts";
import { confirmRecordedTarget } from "./target-guard.ts";
import type { TickState } from "./tick-state.ts";

type FactsOfThePlan = Pick<
	FinishedRun,
	"review" | "preview" | "openPullRequest" | "previousBody" | "questionToTheOwner"
> & {
	readonly closed?: readonly number[];
	readonly listedHead?: string;
	readonly conflict?: boolean;
};

function factsOfThePlan(publication: Publication, handoff: Handoff): FactsOfThePlan {
	const { tick, end } = publication;
	if (end.review) {
		const preview = handoff.role === "reviewer" ? cloudflarePreview(tick.host, end.review) : undefined;
		return { review: end.review, preview };
	}
	if (endsWithAQuestionToTheOwner(handoff)) {
		return { questionToTheOwner: partsThatAskTheOwner(tick.host, tick.read) };
	}
	if (!opensAPullRequest(handoff)) {
		return {};
	}
	const { previousBody, ...listing } = pullRequestsOf(publication);
	return !listing.conflict && listing.listedHead === end.code.head && previousBody !== undefined
		? { ...listing, previousBody }
		: listing;
}

function reviewedBy(tick: TickState, pullRequest: number, run: string): boolean {
	const { reviewerLogin, markAuthor } = tick.host;
	const reviewer = reviewerLogin ?? markAuthor;
	return pullReviews(tick.host, tick.read.issue.number, pullRequest).some(
		(review) => sameName(review.login, reviewer) && originOfDocument(review.body)?.run === run,
	);
}

function withoutWhatIsDone(tick: TickState, run: string, pullRequest: number | undefined, steps: PublicationStep[]) {
	const { host, read } = tick;
	const previous =
		pullRequest === undefined
			? undefined
			: commentOfARun(
					pullComments(host, read.specification?.number ?? read.issue.number, pullRequest),
					host.markAuthor,
					run,
				);
	const remaining = steps
		.filter((step) => step.kind !== "open-pull-request")
		.filter((step) => {
			if (step.kind === "review") {
				return !reviewedBy(tick, step.pullRequest, run);
			}
			return step.kind !== "comment-on-pull-request" || !previous;
		});
	return { steps: remaining, commentId: previous?.id };
}

type Writes =
	| { readonly problem: string }
	| {
			readonly wroteListedCommit: boolean;
			readonly pullRequest?: number;
			readonly created?: number;
			readonly complete: boolean;
			readonly endCommentId?: number;
	  };
export type Documents = Writes & { readonly asks: boolean; readonly mark: EndOfARun["mark"] };

const NO_HANDOFF_AND_NO_PROBLEM = "the run left no handoff";

function documentsOf(publication: Publication, handoff: Handoff, facts: FactsOfThePlan): Writes {
	const { tick, end, local, lock } = publication;
	const { host, read } = tick;
	try {
		const plan = planPublication(host.templates, handoff, {
			repository: host.repository,
			issue: { number: read.issue.number, title: read.issue.title },
			origin: end.origin,
			code: { repository: host.repository, head: end.code.branch, base: end.code.base },
			commit: end.code.head,
			baseCommit: local.facts.base,
			knowledgeMaintenance: local.facts.knowledgeMaintenance || isKnowledgeMaintenance(read.issue.labels),
			mark: lineOf(end.mark),
			...facts,
		});
		const create = plan.find((step) => step.kind === "open-pull-request");
		const closed = facts.closed ?? [];
		const opened = create && openForPublication(publication, create, closed);
		const number = opened?.number ?? facts.openPullRequest;
		const strict = host.taskOwnerId || host.targetBranch;
		if (strict && create && !number) {
			return { problem: "No verified pull request number for the builder handoff" };
		}
		const existing = opened?.recovered || strict ? number : facts.openPullRequest;
		const { steps, commentId } = withoutWhatIsDone(tick, end.mark.run, existing, plan);
		const recovering = strict || opened?.recovered || local.facts.prCreateAttempted;
		const check = (action: PublicationStep) => {
			if (action.kind === "update-pull-request") {
				requireRecoveredPullRequest(publication, closed, action.pullRequest, facts.previousBody);
			} else if (recovering && number !== undefined && !local.facts.specification) {
				requireRecoveredPullRequest(publication, closed, number);
			} else if (host.targetBranch && end.review) {
				confirmRecordedTarget(host, local.facts);
			}
		};
		let endCommentId: number | undefined;
		const problem = runPublication(host.gh, host.repository, steps, number, check, commentId, (issue, id) => {
			if (issue === lock.issue) {
				endCommentId = id;
			}
		});
		if (problem) {
			return { problem };
		}
		const wroteCommit = steps.some((step) => step.kind === "comment-on-pull-request");
		return {
			wroteListedCommit: wroteCommit && !facts.conflict && facts.listedHead === end.code.head,
			complete:
				!facts.conflict &&
				!opened?.recovered &&
				!local.facts.prCreateAttempted &&
				(!opensAPullRequest(handoff) || number !== undefined) &&
				steps.length === plan.length - Number(create !== undefined),
			...(opened && number && wroteCommit ? { created: number } : {}),
			...(number ? { pullRequest: number } : {}),
			...(endCommentId === undefined ? {} : { endCommentId }),
		};
	} catch (error) {
		return { problem: `the publication stopped: ${messageOf(error)}` };
	}
}

export function prepareFailure(publication: Publication, problem: string) {
	const { tick, end, lock } = publication;
	const recovery =
		!tick.read.specification && !end.problem && end.handoff && opensAPullRequest(end.handoff)
			? { ...end.code, baseCommit: publication.local.facts.base }
			: undefined;
	const mark = { ...end.mark, publicationFailed: true } as const;
	const comment = commentOfFailedPublication(tick, problem, end.origin, lineOf(mark), recovery);
	unfinishedIssue(publication);
	const head = recovery && headUnderLiveLock(publication);
	const write = (): Documents => {
		commentOnIssue(tick.host.gh, tick.host.repository, lock.issue, comment);
		return { asks: true, mark, problem };
	};
	return { head, write };
}

export function writeTheDocuments(publication: Publication, integrated?: FactsOfThePlan): Documents {
	const { end, local } = publication;
	const { handoff } = end;
	if (!handoff || end.problem !== undefined) {
		return prepareFailure(publication, end.problem ?? NO_HANDOFF_AND_NO_PROBLEM).write();
	}
	let facts: FactsOfThePlan;
	try {
		facts = integrated ?? factsOfThePlan(publication, handoff);
	} catch (error) {
		return prepareFailure(publication, `the publication stopped: ${messageOf(error)}`).write();
	}
	if (
		facts.openPullRequest !== undefined &&
		(facts.conflict || facts.listedHead !== end.code.head) &&
		!local.facts.prCreateAttempted
	) {
		const failure = prepareFailure(publication, `the publication stopped: ${WRONG_TIP}`);
		if (failure.head !== end.code.head) {
			return failure.write();
		}
	}
	const opensItsFirstPullRequest = opensAPullRequest(handoff) && facts.openPullRequest === undefined;
	if (opensItsFirstPullRequest) {
		unfinishedIssue(publication);
	}
	const writes = documentsOf(publication, handoff, facts);
	if ("problem" in writes) {
		if (integrated) {
			throw new Error(writes.problem);
		}
		return prepareFailure(publication, writes.problem).write();
	}
	return { ...writes, asks: endsWithAQuestionToTheOwner(handoff), mark: end.mark };
}
