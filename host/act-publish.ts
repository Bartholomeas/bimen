import { basename } from "node:path";
import { DASHBOARD_PUBLISHED, inPrivateRecord, saveOnce } from "../extension/record.ts";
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
import { ensureSpecDraft, readSpecDraft } from "../github/spec-draft.ts";
import { partsThatAskTheOwner } from "./act-owner.ts";
import { recordCleanupClosure } from "./cleanup-closure.ts";
import {
	commentOfFailedPublication,
	type EndOfARun,
	endOfThePublication,
	endThatIsWritten,
	labelAndReleaseTheLock,
	lineOf,
	lockMovedForTheEnd,
	type Pushed,
	requireLiveLock,
} from "./end-of-a-run.ts";
import { messageOf } from "./error-facts.ts";
import { engineAfterItsHandoff } from "./handoff-engine.ts";
import { readIssueForTick } from "./issue-read.ts";
import type { LocalRunHere } from "./machine.ts";
import {
	headBeforeFailureComment,
	openForPublication,
	type Publication,
	pullRequestsOf,
	requireRecoveredPullRequest,
	WRONG_TIP,
} from "./pr-create.ts";
import {
	type PublicationSource,
	publicationSource,
	recheckPublicationSource,
	recordPublication,
} from "./publication-receipt.ts";
import { pullComments, pullReviews } from "./pull-inputs.ts";
import { pushAndRemember } from "./push.ts";
import { matchesRunFolder, runFolderOf } from "./run-folder.ts";
import { integrateTicket } from "./spec-git.ts";
import { integrationOf, recordIntegration } from "./spec-receipt.ts";
import { freshAssignment } from "./spec-schedule.ts";
import { currentScope, withSpecLock } from "./spec-status.ts";
import { confirmRecordedTarget } from "./target-guard.ts";
import { type ActionOf, localRunOf, runInTheView, type TickState } from "./tick-state.ts";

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
type Documents = Writes & { readonly asks: boolean; readonly mark: EndOfARun["mark"] };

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

function prepareFailure(publication: Publication, problem: string) {
	const { tick, end, lock } = publication;
	const recovery =
		!tick.read.specification && !end.problem && end.handoff && opensAPullRequest(end.handoff)
			? { ...end.code, baseCommit: publication.local.facts.base }
			: undefined;
	const mark = { ...end.mark, publicationFailed: true } as const;
	const comment = commentOfFailedPublication(tick, problem, end.origin, lineOf(mark), recovery);
	const head = recovery && headBeforeFailureComment(publication);
	const write = (): Documents => {
		commentOnIssue(tick.host.gh, tick.host.repository, lock.issue, comment);
		return { asks: true, mark, problem };
	};
	return { head, write };
}

function writeTheDocuments(publication: Publication, integrated?: FactsOfThePlan): Documents {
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
	const writes = documentsOf(publication, handoff, facts);
	if ("problem" in writes) {
		if (integrated) {
			throw new Error(writes.problem);
		}
		return prepareFailure(publication, writes.problem).write();
	}
	return { ...writes, asks: endsWithAQuestionToTheOwner(handoff), mark: end.mark };
}

type PublicationPush =
	| { readonly head: string; readonly source: PublicationSource | undefined }
	| Extract<Pushed, { problem: string }>;

function pushed(tick: TickState, local: LocalRunHere): PublicationPush {
	try {
		if (tick.host.targetBranch && (local.facts.specification || tick.read.reviewScope)) {
			throw new Error("Shared specification drafts require the repository default branch.");
		}
		confirmRecordedTarget(tick.host, local.facts);
		if (local.facts.prCreateAttempted) {
			return { head: local.facts.pushed, source: local.source };
		}
		let source = local.source ?? publicationSource(local.folder);
		const head = pushAndRemember(tick.host, local, {
			observeWrite: (phase) => {
				source = source && recheckPublicationSource(local.folder, source, phase === "after");
			},
		});
		return { head: head ?? local.facts.pushed, source: source && recheckPublicationSource(local.folder, source) };
	} catch (error) {
		return { problem: `the push of the branch failed: ${messageOf(error)}` };
	}
}

function listedAfterCreation(publication: Publication, number: number) {
	try {
		const seen = pullRequestsOf(publication);
		return !seen.conflict && seen.openPullRequest === number && seen.listedHead === publication.end.code.head;
	} catch {
		return false;
	}
}

function integrate(publication: Publication, spec: number, fence: () => void) {
	const { tick, local, end, lock } = publication;
	const { host } = tick;
	const draft = readSpecDraft(host.gh, host.repository, host.markAuthor, spec);
	const parent = readIssueForTick(host, spec, true);
	const prior = parent.comments
		.map((row) => integrationOf(host, row, spec))
		.findLast((entry) => entry?.run === lock.data.run);
	let prepared = false;
	const prepare = (previous: string, head: string) => {
		prepared = true;
		if (prior?.head === head && prior.commit === end.code.head && previous === head) {
			fence();
			return;
		}
		if (previous !== (draft?.recordedHead ?? "") || (draft && !draft.editable)) {
			throw new Error(`The branch of specification #${spec} moved outside this publication.`);
		}
		fence();
		recordIntegration(publication, spec, previous, head);
		fence();
	};
	try {
		return integrateTicket(host.git, local.folder.code, spec, end.code.head, local.facts.base, prepare);
	} catch (error) {
		if (prepared) {
			throw error;
		}
		fence();
		return prepareFailure(publication, messageOf(error)).write();
	}
}

function publishDocuments(publication: Publication) {
	const { tick, local, end, lock } = publication;
	const { host, read } = tick;
	const spec = local.facts.specification;
	if (!spec || !end.handoff || !opensAPullRequest(end.handoff) || end.problem) {
		return writeTheDocuments(publication);
	}
	if (read.specification?.number !== spec) {
		return undefined;
	}
	return withSpecLock(host, spec, (parentLock) => {
		const { head, base } = end.code;
		const fresh = freshAssignment(host, read, head);
		if (!fresh?.view.open || fresh.view.needsOwner || fresh.specification?.number !== spec) {
			return undefined;
		}
		const fence = () => {
			requireLiveLock(host, lock);
			requireLiveLock(host, parentLock);
		};
		fence();
		const merged = integrate(publication, spec, fence);
		if (typeof merged !== "string") {
			return merged;
		}
		const scope = currentScope(host, spec, read.draftScope ?? []);
		if (!scope.some((ticket) => ticket.number === lock.issue)) {
			return undefined;
		}
		fence();
		const openPullRequest = ensureSpecDraft(
			host.gh,
			host.repository,
			host.markAuthor,
			fresh.specification,
			base,
			merged,
			[lock.issue],
			scope,
		);
		fence();
		return writeTheDocuments(publication, { openPullRequest, listedHead: head });
	});
}

export function publish(tick: TickState, action: ActionOf<"publish">): string {
	const local = localRunOf(tick, action.run);
	const current = runInTheView(tick, action.run);
	if (!local || !current) {
		return `publish ${action.run}: no local run here, or the lock of the issue does not hold it`;
	}
	const written = endThatIsWritten(tick, action.run);
	if (!written && local.facts.review && tick.host.whyNoReviewerRun !== undefined) {
		return [
			`Cannot publish ${action.run}: ${tick.host.whyNoReviewerRun}. Keep ${local.folder.root}.`,
			"Check reviewer App access and the issue lock. With a configured reviewer App the watch retries",
			"the token request on the next tick, even under drain. Do not restart the watch while relying on the drain.",
		].join(" ");
	}
	const engine = engineAfterItsHandoff(local, action.run, tick.host.now());
	if (engine) {
		return engine;
	}
	const lock = lockMovedForTheEnd(tick, action.run);
	if (typeof lock === "string") {
		return `publish ${action.run}: ${lock}`;
	}
	if (written) {
		labelAndReleaseTheLock(tick, lock, written);
		return `released the lock of ${action.run}: it ended ${written.mark.outcome}, and its lock outlived it`;
	}
	const seen = { ...current, sawUpTo: lock.data.sawUpTo };
	const push = pushed(tick, local);
	const end = endOfThePublication(tick, local, seen, push);
	let source = "head" in push ? push.source : undefined;
	const observeCreation = (updated: boolean) => {
		source = source && recheckPublicationSource(local.folder, source, updated);
	};
	const publication = { tick, end, lock, local, observeCreation };
	const documents = publishDocuments(publication);
	if (!documents) {
		return `publication of ${action.run} waits for specification #${local.facts.specification}`;
	}
	const released = labelAndReleaseTheLock(tick, lock, {
		...documents,
		...("head" in push ? { candidate: push.head } : {}),
	});
	const completedAt = tick.host.now();
	tick.host.outage.localRunEnded(local.facts, false, completedAt);
	if ("problem" in documents) {
		return `ended ${action.run}: ${end.mark.outcome}, but ${documents.problem}; the label needs-owner is set`;
	}
	if (released && source && completedAt < lock.data.expiresAt) {
		if (!local.facts.specification) {
			recordCompletedPublication(publication, documents, source, completedAt);
		}
		recordDashboardPublication(publication, source, completedAt);
	}
	return `published ${action.run}: ${end.mark.outcome}`;
}

function recordDashboardPublication({ tick, local, end }: Publication, source: PublicationSource, at: number) {
	try {
		const { folder, facts } = local;
		const name = basename(folder.root);
		const { run, outcome } = end.mark;
		if (
			facts.run !== run ||
			facts.repository !== tick.host.repository ||
			!matchesRunFolder(name, facts) ||
			folder.record !== runFolderOf(tick.host.runsRoot, name).record
		) {
			return;
		}
		inPrivateRecord(folder.record, (dir) => {
			if (recheckPublicationSource(folder, source)) {
				saveOnce(dir, [DASHBOARD_PUBLISHED], JSON.stringify({ run, outcome, at }), true);
			}
		});
	} catch {
		return;
	}
}

function recordCompletedPublication(
	publication: Publication,
	documents: Exclude<Documents, { problem: string }>,
	source: PublicationSource,
	completedAt: number,
) {
	const { tick, local, end } = publication;
	if (local.source) {
		const created = documents.created !== undefined && listedAfterCreation(publication, documents.created);
		if (documents.wroteListedCommit || created) {
			const facts = created ? { ...local.facts, prCreateAttempted: true as const } : local.facts;
			recordPublication(tick, { ...local, facts }, end, source, completedAt);
		}
	}
	if (documents.complete) {
		recordCleanupClosure(publication, source, completedAt, documents.endCommentId);
	}
}
