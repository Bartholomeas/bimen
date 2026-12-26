import { deleteLock, type LockOfARun, moveLock } from "../github/claim.ts";
import { commentOnIssue } from "../github/gh.ts";
import { hasPlaceLabel } from "../github/names.ts";
import { taskBuilderComments } from "../github/owner-task.ts";
import type { ListedIssue } from "../github/poll.ts";
import { endedMarkLine, marksIn } from "../github/run-mark.ts";
import { OUTCOME_OF_A_STOPPED_RUN } from "../loop/world.ts";
import { endTheLocalRunWithNoPush } from "./act-run.ts";
import { requireLiveLock } from "./end-of-a-run.ts";
import { messageOf } from "./error-facts.ts";
import { readIssueAtMerge } from "./issue-read.ts";
import type { LocalRunHere } from "./machine.ts";
import type { Host } from "./tick-state.ts";
import type { IssuesOfThisTick } from "./watch-reads.ts";

function withdrawal(host: Host, listed: ReadonlyMap<number, ListedIssue>, ticket: number, spec: number) {
	const child = listed.get(ticket);
	const parent = listed.get(spec);
	if (child?.graph?.incomplete === false && child.graph.parent !== spec) {
		return "The ticket is no longer attached to the specification.";
	}
	if (parent?.graph?.incomplete === false && !hasPlaceLabel(parent.labels)) {
		return "The specification is no longer assigned.";
	}
	if (!child && !readIssueAtMerge(host, ticket).open) {
		return "The ticket is closed.";
	}
	if (!parent && !readIssueAtMerge(host, spec).open) {
		return "The specification is closed.";
	}
	return undefined;
}

function recordCancellation(host: Host, lock: LockOfARun, reason: string) {
	const { issue, data } = lock;
	const comments = taskBuilderComments(host, issue);
	const marks = marksIn(comments, host.markAuthor);
	const extended = { ...data, expiresAt: host.now() + host.limits.leaseMs };
	const moved = moveLock(host.locks, issue, lock.sha, extended);
	if (moved.lock === "refused") {
		return undefined;
	}
	const held = { issue, sha: moved.sha, data: extended };
	if (!marks.some(({ mark }) => mark.run === data.run)) {
		const mark = endedMarkLine({
			run: data.run,
			role: data.role,
			machine: data.machine,
			sawUpTo: data.sawUpTo,
			lastSeen: data.expiresAt - host.limits.leaseMs,
			endedAt: host.now(),
			state: "ended",
			outcome: OUTCOME_OF_A_STOPPED_RUN,
			...(data.build ? { build: data.build } : {}),
		});
		requireLiveLock(host, held);
		commentOnIssue(host.gh, host.repository, issue, `${reason}\n\n${mark}`);
	}
	return held;
}

function cancel(host: Host, local: LocalRunHere, observed: LockOfARun | undefined, reason: string) {
	const { issue, run, attempt } = local.facts;
	const owned = observed?.data.machine === host.machine && observed.data.run === run && observed.attempt === attempt;
	const ended = endTheLocalRunWithNoPush(local, host.now());
	const held = owned ? recordCancellation(host, observed, reason) : undefined;
	if (held) {
		deleteLock(host.locks, issue, held.sha);
	}
	return `stopped ${run}: ${reason}${ended}`;
}

export function stopWithdrawnTickets(
	host: Host,
	runs: readonly LocalRunHere[],
	listed: readonly ListedIssue[],
	issues: IssuesOfThisTick,
	locks: ReadonlyMap<number, LockOfARun>,
	print: (line: string) => void,
): void {
	if (!host.taskOwnerId) {
		return;
	}
	let index: ReadonlyMap<number, ListedIssue> | undefined;
	for (const local of runs) {
		const { repository, issue, specification } = local.facts;
		if (repository !== host.repository || specification === undefined) {
			continue;
		}
		index ??= new Map(listed.map((row) => [row.number, row]));
		const prefix = `${host.repository}#${issue}:`;
		try {
			const reason = withdrawal(host, index, issue, specification);
			if (reason) {
				issues.delete(issue);
				print(`${prefix} ${cancel(host, local, locks.get(issue), reason)}`);
			} else if (
				index.get(issue)?.graph?.incomplete !== false ||
				index.get(specification)?.graph?.incomplete !== false ||
				!issues.has(specification)
			) {
				issues.delete(issue);
			}
		} catch (error) {
			issues.delete(issue);
			print(`${prefix} cancellation waits: ${messageOf(error)}`);
		}
	}
}
