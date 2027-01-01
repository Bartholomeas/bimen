import { type BadLock, deleteLock, type LockOfARun, readLocks, withTheRunOfTheLock } from "../github/claim.ts";
import type { ListedIssue } from "../github/poll.ts";
import type { IssueRead } from "../github/read.ts";
import { SPEC_LOCK } from "./spec-status.ts";
import type { Host } from "./tick-state.ts";

export type LocksOfThisTick = {
	readonly ofARun: ReadonlyMap<number, LockOfARun>;
	readonly bad: ReadonlyMap<number, BadLock>;
};

export function locksOfThisTick(host: Host): LocksOfThisTick {
	const { locks, bad } = readLocks(host.locks);
	const ofARun = new Map<number, LockOfARun>();
	for (const lock of locks) {
		if (lock.attempt !== SPEC_LOCK.attempt || lock.data.role !== SPEC_LOCK.role) {
			ofARun.set(lock.issue, lock);
		} else if (lock.data.expiresAt <= host.now()) {
			deleteLock(host.locks, lock.issue, lock.sha);
		}
	}
	return { ofARun, bad: new Map(bad.map((lock) => [lock.issue, lock])) };
}

export type LocksOnTheReads = {
	readonly holds: (issue: number) => boolean;
	readonly isBadOn: (issue: number) => boolean;
	readonly on: (read: IssueRead) => IssueRead;
};

export const locksOnTheReads = (host: Host, locks: LocksOfThisTick): LocksOnTheReads => ({
	holds: (issue) => locks.ofARun.has(issue),
	isBadOn: (issue) => locks.bad.has(issue),
	on: readWithItsLock(host, locks),
});

export function sayEachBadLockOnce(
	host: Host,
	bad: LocksOfThisTick["bad"],
	said: Map<number, string>,
	print: (line: string) => void,
): void {
	for (const issue of [...said.keys()]) {
		if (!bad.has(issue)) {
			said.delete(issue);
		}
	}
	for (const { issue, reason } of bad.values()) {
		if (said.get(issue) !== reason) {
			said.set(issue, reason);
			print(`${host.repository}#${issue}: skipped while its lock is bad: ${reason}`);
		}
	}
}

const readWithItsLock =
	(host: Host, locks: LocksOfThisTick) =>
	(read: IssueRead): IssueRead => {
		const lock = locks.ofARun.get(read.view.number);
		if (!lock) {
			return read;
		}
		const runs = withTheRunOfTheLock(read.view.runs, lock.data, lock.attempt, host.limits.leaseMs);
		return { ...read, lock, view: { ...read.view, runs } };
	};

export function issuesNotOpenWhoseLockThisMachineEnds(
	host: Host,
	locks: LocksOfThisTick,
	open: readonly ListedIssue[],
): number[] {
	const now = host.now();
	return [...locks.ofARun.values()]
		.filter((lock) => !open.some((issue) => issue.number === lock.issue))
		.filter((lock) => lock.data.machine === host.machine || now > lock.data.expiresAt)
		.map((lock) => lock.issue);
}
