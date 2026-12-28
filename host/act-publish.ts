import { basename } from "node:path";
import { DASHBOARD_PUBLISHED, inPrivateRecord, saveOnce } from "../extension/record.ts";
import { opensAPullRequest } from "../github/publication.ts";
import { ensureSpecDraft, readSpecDraft } from "../github/spec-draft.ts";
import { recordCleanupClosure } from "./cleanup-closure.ts";
import {
	endOfThePublication,
	endThatIsWritten,
	labelAndReleaseTheLock,
	lockMovedForTheEnd,
	type Pushed,
	requireLiveLock,
} from "./end-of-a-run.ts";
import { messageOf } from "./error-facts.ts";
import { engineAfterItsHandoff } from "./handoff-engine.ts";
import { readIssueForTick } from "./issue-read.ts";
import type { LocalRunHere } from "./machine.ts";
import { type Publication, pullRequestsOf } from "./pr-create.ts";
import { type Documents, prepareFailure, writeTheDocuments } from "./publication-documents.ts";
import {
	type PublicationSource,
	publicationSource,
	recheckPublicationSource,
	recordPublication,
} from "./publication-receipt.ts";
import { pushAndRemember } from "./push.ts";
import { matchesRunFolder, runFolderOf } from "./run-folder.ts";
import { integrateTicket } from "./spec-git.ts";
import { integrationOf, recordIntegration } from "./spec-receipt.ts";
import { freshAssignment } from "./spec-schedule.ts";
import { currentScope, withSpecLock } from "./spec-status.ts";
import { confirmRecordedTarget } from "./target-guard.ts";
import { type ActionOf, localRunOf, runInTheView, type TickState } from "./tick-state.ts";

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
	const listedCreation =
		source !== undefined &&
		local.source !== undefined &&
		!local.facts.specification &&
		!("problem" in documents) &&
		documents.created !== undefined &&
		listedAfterCreation(publication, documents.created);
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
			recordCompletedPublication(publication, documents, listedCreation, source, completedAt);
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
	listedCreation: boolean,
	source: PublicationSource,
	completedAt: number,
) {
	const { tick, local, end } = publication;
	if (local.source && (documents.wroteListedCommit || listedCreation)) {
		const facts = listedCreation ? { ...local.facts, prCreateAttempted: true as const } : local.facts;
		recordPublication(tick, { ...local, facts }, end, source, completedAt);
	}
	if (documents.complete) {
		recordCleanupClosure(publication, source, completedAt, documents.endCommentId);
	}
}
