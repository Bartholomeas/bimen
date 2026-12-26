import { type Lock, lockAndBranch } from "../github/claim.ts";
import { readComments } from "../github/comments.ts";
import { commentOnIssue } from "../github/gh.ts";
import { taskBuilderComments } from "../github/owner-task.ts";
import { endedMarkLine } from "../github/run-mark.ts";
import { ensureSpecDraft, readSpecDraft } from "../github/spec-draft.ts";
import { readIssueGraph } from "../github/spec-graph.ts";
import type { RunMark } from "../loop/world.ts";
import { endedAs, labelAndReleaseTheLock, lineOf, requireLiveLock } from "./end-of-a-run.ts";
import { readIssueForTick } from "./issue-read.ts";
import { includesCommit } from "./spec-progress.ts";
import { integrationOf } from "./spec-receipt.ts";
import { freshAssignment } from "./spec-schedule.ts";
import { currentScope, withSpecLock } from "./spec-status.ts";
import type { TickState } from "./tick-state.ts";

type Receipt = NonNullable<ReturnType<typeof integrationOf>>;

function recoverDraft(tick: TickState, lock: Lock, entry: Receipt, head: string, fence: () => void) {
	const { host, read } = tick;
	const spec = entry.parent;
	const draft = readSpecDraft(host.gh, host.repository, host.markAuthor, spec);
	if (draft && (!draft.editable || draft.head !== head || draft.base !== entry.base)) {
		return undefined;
	}
	const scope = currentScope(host, spec, read.draftScope ?? []);
	if (!scope.some((child) => child.number === lock.issue)) {
		return undefined;
	}
	if (draft?.recordedHead === head && draft.tickets.includes(lock.issue) && includesCommit(host, head, entry.head)) {
		const child = readIssueForTick(host, lock.issue, true, spec);
		return child.view.open && !child.view.stop && !child.view.needsOwner ? draft.number : undefined;
	}
	if (head !== entry.head || (draft?.recordedHead ?? "") !== entry.previous) {
		return undefined;
	}
	const fresh = freshAssignment(host, read, entry.commit);
	if (!fresh?.view.open || fresh.view.needsOwner || fresh.specification?.number !== spec) {
		return undefined;
	}
	fence();
	return ensureSpecDraft(
		host.gh,
		host.repository,
		host.markAuthor,
		fresh.specification,
		entry.base,
		head,
		[lock.issue],
		scope,
	);
}

export function recoverIntegration(tick: TickState, lock: Lock, current: RunMark): string | undefined {
	const { host, read } = tick;
	if (current.role !== "builder" || !read.view.open) {
		return undefined;
	}
	const graph =
		read.graph && !read.graph.incomplete ? read.graph : readIssueGraph(host.gh, host.repository, lock.issue);
	if (graph.incomplete) {
		return `Waiting to confirm the assignment of ${current.run}`;
	}
	const spec = graph.parent;
	if (!spec) {
		return undefined;
	}
	const comments = host.taskOwnerId ? taskBuilderComments(host, spec) : readComments(host.gh, host.repository, spec);
	const entry = comments.map((row) => integrationOf(host, row, spec)).findLast((item) => item?.run === current.run);
	if (!entry) {
		return undefined;
	}
	const waiting = `Waiting to recover ${current.run} on specification #${spec}`;
	if (read.specification?.number !== spec || read.view.stop || read.view.needsOwner) {
		return waiting;
	}
	const parent = readIssueForTick(host, spec, true);
	const result = withSpecLock(host, spec, (parentLock) => {
		const branch = lockAndBranch(host.locks, spec);
		requireLiveLock(host, parentLock, undefined, branch.lock);
		if (branch.head === entry.previous && branch.head !== entry.head) {
			return null;
		}
		const ticket = lockAndBranch(host.locks, lock.issue);
		requireLiveLock(host, lock, undefined, ticket.lock);
		if (ticket.head !== entry.commit) {
			return waiting;
		}
		if (!parent.view.open || parent.view.stop || parent.view.needsOwner || !parent.view.place) {
			return waiting;
		}
		const fence = () => {
			requireLiveLock(host, lock);
			requireLiveLock(host, parentLock);
		};
		const pull = recoverDraft(tick, lock, entry, branch.head, fence);
		if (!pull) {
			return waiting;
		}
		const mark = { ...endedAs(current, entry.outcome, host.now()), commit: entry.commit };
		fence();
		commentOnIssue(
			host.gh,
			host.repository,
			lock.issue,
			`Recovered integration in draft #${pull} at \`${entry.head}\`.\n\n${endedMarkLine(lineOf(mark))}`,
		);
		labelAndReleaseTheLock(tick, lock, { mark, asks: false, pullRequest: pull });
		return `recovered ${current.run} in draft #${pull}`;
	});
	return result === null ? undefined : (result ?? waiting);
}
