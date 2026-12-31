import { type BadLock, deleteLock, type LockOfARun, readLocks, withTheRunOfTheLock } from "../github/claim.ts";
import { assignmentForRoleQuestion, faultOfTheLabels, hasLabel, placeLabel } from "../github/names.ts";
import { type ListedIssue, type Poll, pollRepository } from "../github/poll.ts";
import { incomplete } from "../github/poll-issues.ts";
import type { IssueRead } from "../github/read.ts";
import { checkWatchPage } from "../github/watch-page.ts";
import { startWithNoPrerequisite } from "../loop/review.ts";
import { currentRunOf, type IssueView } from "../loop/world.ts";
import { messageOf } from "./error-facts.ts";
import { readIssueForTick } from "./issue-read.ts";
import type { LocalRunHere } from "./machine.ts";
import type { NearbyWork } from "./nearby-work.ts";
import { issuesWhoseRunGotNotes } from "./notes.ts";
import { emptyPrerequisiteMemory, type PrerequisiteMemory, withPrerequisites } from "./prerequisites.ts";
import type { Settings } from "./settings.ts";
import { type SpecificationsOfThisTick, scheduleIssues, specCandidates } from "./spec-schedule.ts";
import { SPEC_LOCK } from "./spec-status.ts";
import type { Host } from "./tick-state.ts";
import { stopWithdrawnTickets } from "./ticket-cancellation.ts";
import { type DashboardMark, dashboardMark } from "./watch-dashboard.ts";
import { emptyLandingMemory, type LandingMemory, observePullRequests, withLandings } from "./watch-landing.ts";

type Matter = {
	readonly issues: readonly number[];
	readonly tickets: ReadonlyMap<number, number>;
	readonly changeOf: ReadonlyMap<number, string>;
	readonly labelsOf: ReadonlyMap<number, readonly string[]>;
};
type ThisMachineHere = { readonly places: readonly string[]; readonly localIssues: readonly number[] };

export function whatMatters(listed: readonly ListedIssue[], machine: ThisMachineHere): Matter {
	const changeOf = new Map(listed.map((issue) => [issue.number, issue.change]));
	const labels = machine.places.map(placeLabel);
	const labelled = listed.filter((issue) => issue.labels.some((label) => hasLabel(labels, label)));
	const all = new Set([...labelled.map((issue) => issue.number), ...machine.localIssues]);
	const tickets = specCandidates(listed, all);
	const labelsOf = new Map(listed.map((issue) => [issue.number, issue.labels]));
	return { issues: [...all].sort((a, b) => a - b), changeOf, labelsOf, tickets };
}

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

type LocksOnTheReads = {
	readonly holds: (issue: number) => boolean;
	readonly isBadOn: (issue: number) => boolean;
	readonly on: (read: IssueRead) => IssueRead;
};

export const locksOnTheReads = (host: Host, locks: LocksOfThisTick): LocksOnTheReads => ({
	holds: (issue) => locks.ofARun.has(issue),
	isBadOn: (issue) => locks.bad.has(issue),
	on: readWithItsLock(host, locks),
});

type Print = (line: string) => void;
type SaidOfAnIssue = Map<number, string>;

function sayEachBadLockOnce(host: Host, bad: LocksOfThisTick["bad"], said: SaidOfAnIssue, print: Print): void {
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

function issuesNotOpenWhoseLockThisMachineEnds(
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

type Remembered = Map<number, { readonly change: string; readonly read: IssueRead }>;
type Memory = { readonly remembered: Remembered; readonly failed: SaidOfAnIssue; readonly locks: LocksOnTheReads };
export type IssuesOfThisTick = Map<number, IssueRead>;
type ReadsOfThisTick = {
	readonly issues: IssuesOfThisTick;
	readonly roleQuestions: ReadonlyMap<number, string>;
	readonly anIssueChanged: boolean;
};

function sayOnce(host: Host, failed: SaidOfAnIssue, issue: number, line: string, print: Print): void {
	if (failed.get(issue) !== line) {
		failed.set(issue, line);
		print(`${host.repository}#${issue}: ${line}`);
	}
}

function readInFull(host: Host, memory: Memory, issue: number, matter: Matter, print: Print) {
	const { remembered, failed, locks } = memory;
	const change = matter.changeOf.get(issue);
	try {
		const read = readIssueForTick(host, issue, locks.holds(issue), matter.tickets.get(issue));
		failed.delete(issue);
		if (change === undefined) {
			remembered.delete(issue);
		} else {
			remembered.set(issue, { change, read });
		}
		return locks.on(read);
	} catch (error) {
		remembered.delete(issue);
		sayOnce(host, failed, issue, `the read failed: ${messageOf(error)}`, print);
		return undefined;
	}
}

function readIssuesThatMatter(
	host: Host,
	memory: Memory,
	listed: readonly ListedIssue[],
	machine: ThisMachineHere,
	print: Print,
): ReadsOfThisTick {
	const { remembered, failed, locks } = memory;
	const matter = whatMatters(listed, machine);
	let anIssueChanged = false;
	for (const issue of [...remembered.keys(), ...failed.keys()]) {
		if (!matter.issues.includes(issue)) {
			remembered.delete(issue);
			failed.delete(issue);
		}
	}
	const issues: IssuesOfThisTick = new Map();
	const roleQuestions = new Map<number, string>();
	for (const issue of matter.issues) {
		if (locks.isBadOn(issue)) {
			remembered.delete(issue);
			failed.delete(issue);
			continue;
		}
		const labels = matter.labelsOf.get(issue) ?? [];
		const badLabels = faultOfTheLabels(labels);
		if (badLabels !== undefined) {
			remembered.delete(issue);
			const place = assignmentForRoleQuestion(labels)?.place;
			if (place && machine.places.includes(place)) {
				roleQuestions.set(issue, place);
			} else {
				sayOnce(host, failed, issue, `skipped while its labels are bad: ${badLabels}`, print);
			}
			continue;
		}
		const known = remembered.get(issue);
		const change = matter.changeOf.get(issue);
		const unchanged = known !== undefined && known.change === change;
		if (known && unchanged && !host.taskOwnerId && !machine.localIssues.includes(issue)) {
			issues.set(issue, locks.on(known.read));
			continue;
		}
		anIssueChanged ||= !unchanged;
		const read = readInFull(host, memory, issue, matter, print);
		if (read) {
			issues.set(issue, read);
		}
	}
	return { issues, roleQuestions, anIssueChanged };
}

type ReadIdentity = Pick<Host, "markAuthor" | "reviewerLogin" | "taskOwnerId" | "targetBranch">;
type OfARepository = ReadIdentity & {
	readonly actions: Pick<Host, "branchesToConfirm" | "mergeFailures" | "pushFailures">;
	readonly issues: Remembered;
	readonly failedReads: SaidOfAnIssue;
	readonly badLocks: SaidOfAnIssue;
	readonly prerequisites: PrerequisiteMemory;
	landing: LandingMemory;
	costOfAPoll: string | undefined;
	dashboard?: DashboardMark | undefined;
};
export type WatchMemory = Map<string, OfARepository> & { lastOrder?: number };

export function memoryOf(
	memory: WatchMemory,
	repository: string,
	{ markAuthor, reviewerLogin, taskOwnerId, targetBranch }: ReadIdentity,
): OfARepository {
	const known = memory.get(repository);
	if (
		known?.markAuthor === markAuthor &&
		known.reviewerLogin === reviewerLogin &&
		known.taskOwnerId === taskOwnerId &&
		known.targetBranch === targetBranch
	) {
		return known;
	}
	const fresh: OfARepository = {
		markAuthor,
		reviewerLogin,
		taskOwnerId,
		targetBranch,
		actions: known?.actions ?? { branchesToConfirm: new Set(), mergeFailures: new Map(), pushFailures: new Map() },
		issues: new Map(),
		failedReads: new Map(),
		badLocks: new Map(),
		prerequisites: emptyPrerequisiteMemory(),
		landing: emptyLandingMemory(),
		costOfAPoll: undefined,
	};
	memory.set(repository, fresh);
	return fresh;
}

export function forgetUnpolledHeads(memory: WatchMemory, read?: ReadonlySet<string>): void {
	for (const [repository, entry] of memory) {
		if (!read?.has(repository)) {
			entry.dashboard = undefined;
			observePullRequests(entry.landing, [], entry.markAuthor);
		}
	}
}

function landingForPoll(remembered: OfARepository, poll: Poll) {
	if (remembered.landing.repositoryId !== poll.repositoryId) {
		if (poll.repositoryId === undefined) {
			observePullRequests(remembered.landing, [], remembered.markAuthor);
			remembered.landing.rule = undefined;
			return undefined;
		}
		remembered.landing = emptyLandingMemory(poll.repositoryId);
	}
	observePullRequests(remembered.landing, poll.pullRequests, remembered.markAuthor);
	return remembered.landing;
}

const mayStart = (view: IssueView) => view.open && view.stop === undefined && currentRunOf(view) === undefined;

const lineOfTheCost = (host: Host, cost: number, requests: number) =>
	`${host.repository}: one poll of the open issues and pull requests costs ${cost} GraphQL point(s) in ${requests} request(s).`;

export type RepositoryReads = ReadsOfThisTick & {
	readonly repositoryId: number | undefined;
	readonly nearby: NearbyWork;
	readonly specifications: SpecificationsOfThisTick;
};

export function readsOfRepository(
	host: Host,
	runsHere: readonly LocalRunHere[],
	memory: WatchMemory,
	settings: Settings,
	print: Print,
): RepositoryReads {
	const remembered = memoryOf(memory, host.repository, host);
	const observedAt = host.now();
	const check = checkWatchPage(host);
	let complete = true;
	const poll = pollRepository(
		host.gh,
		host.repository,
		(page) => {
			check(page);
			if (page.issueGraphErrors || incomplete(page.issues) || incomplete(page.pulls)) {
				complete = false;
			}
		},
		host.targetBranch,
	);
	const landing = landingForPoll(remembered, poll);
	if (!landing) {
		print(`${host.repository}: the poll no longer gives a repository ID, so pull request decisions wait.`);
	}
	const cost = lineOfTheCost(host, poll.cost, poll.requests);
	if (cost !== remembered.costOfAPoll) {
		print(cost);
		remembered.costOfAPoll = cost;
	}
	const locks = locksOfThisTick(host);
	sayEachBadLockOnce(host, locks.bad, remembered.badLocks, print);
	const localIssues = runsHere
		.filter((local) => local.facts.repository === host.repository)
		.map((local) => local.facts.issue);
	const readEachTick = [...localIssues, ...issuesNotOpenWhoseLockThisMachineEnds(host, locks, poll.issues)];
	const machine = { places: settings.machine.places, localIssues: readEachTick };
	const onTheReads = locksOnTheReads(host, locks);
	const memoryOfTheReads = { remembered: remembered.issues, failed: remembered.failedReads, locks: onTheReads };
	const { issues, roleQuestions, anIssueChanged } = readIssuesThatMatter(
		host,
		memoryOfTheReads,
		poll.issues,
		machine,
		print,
	);
	stopWithdrawnTickets(host, runsHere, poll.issues, issues, locks.ofARun, print);
	const specifications = scheduleIssues(host, issues, poll.issues, runsHere, print);
	const gotNotes = issuesWhoseRunGotNotes(host, runsHere);
	const landed = landing ? withLandings(host, issues, poll.pullRequests, landing, print, gotNotes) : issues;
	const machineWithNoLocalRuns = { ...settings.machine, localRuns: [] };
	const wantsAStart = (view: IssueView) =>
		!view.schedule &&
		!landed.get(view.number)?.specification &&
		mayStart(view) &&
		startWithNoPrerequisite(view, machineWithNoLocalRuns, settings.limits, observedAt).kind === "wants-a-start";
	remembered.dashboard = complete ? dashboardMark(host, observedAt, poll, locks) : undefined;
	return {
		repositoryId: poll.repositoryId,
		nearby: {
			observedAt,
			poll,
			locks,
			headContradicted: (issue: number) => landing?.pulls.get(issue)?.headContradicted === true,
		},
		issues: withPrerequisites(host, landed, poll, remembered.prerequisites, wantsAStart, print),
		specifications,
		roleQuestions,
		anIssueChanged,
	};
}
