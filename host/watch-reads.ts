import { assignmentForRoleQuestion, faultOfTheLabels, hasLabel, placeLabel } from "../github/names.ts";
import { type ListedIssue, type Observation, type Poll, pollRepository } from "../github/poll.ts";
import { incomplete } from "../github/poll-issues.ts";
import type { PollSize } from "../github/poll-size.ts";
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
import type { Host } from "./tick-state.ts";
import { stopWithdrawnTickets } from "./ticket-cancellation.ts";
import { type DashboardMark, dashboardMark } from "./watch-dashboard.ts";
import {
	emptyLandingMemory,
	type LandingMemory,
	observePullRequests,
	otherAssignments,
	withLandings,
} from "./watch-landing.ts";
import {
	issuesNotOpenWhoseLockThisMachineEnds,
	type LocksOnTheReads,
	locksOfThisTick,
	locksOnTheReads,
	sayEachBadLockOnce,
} from "./watch-locks.ts";
import type { ObservePoll } from "./watch-poll-cost.ts";

type Matter = {
	readonly issues: readonly number[];
	readonly tickets: ReadonlyMap<number, number>;
	readonly changeOf: ReadonlyMap<number, string>;
	readonly commentsOf: ReadonlyMap<number, number>;
	readonly labelsOf: ReadonlyMap<number, readonly string[]>;
};
type ThisMachineHere = {
	readonly places: readonly string[];
	readonly localIssues: readonly number[];
	readonly landingOnly?: ReadonlySet<number>;
};

export function whatMatters(listed: readonly ListedIssue[], machine: ThisMachineHere): Matter {
	const changeOf = new Map(listed.map((issue) => [issue.number, issue.change]));
	const commentsOf = new Map(listed.map((issue) => [issue.number, issue.comments]));
	const labels = machine.places.map(placeLabel);
	const labelled = listed.filter((issue) => issue.labels.some((label) => hasLabel(labels, label)));
	const all = new Set([
		...labelled.map((issue) => issue.number),
		...machine.localIssues,
		...(machine.landingOnly ?? []),
	]);
	const tickets = specCandidates(listed, all);
	const labelsOf = new Map(listed.map((issue) => [issue.number, issue.labels]));
	return { issues: [...all].sort((a, b) => a - b), changeOf, commentsOf, labelsOf, tickets };
}

type Print = (line: string) => void;
type SaidOfAnIssue = Map<number, string>;

type Remembered = Map<number, { readonly change: string; readonly read: IssueRead }>;
type ShortLists = Map<number, { readonly counted: number; readonly since: number }>;
type Memory = {
	readonly remembered: Remembered;
	readonly failed: SaidOfAnIssue;
	readonly shortLists: ShortLists;
	readonly locks: LocksOnTheReads;
};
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

export const MOST_WAIT_FOR_A_COUNTED_COMMENT_MS = 60_000;

function withItsListCompared(read: IssueRead, counted: number): IssueRead {
	return read.commentsInTheList < counted ? { ...read, listIsShort: true } : read;
}

function waitsForACountedComment(host: Host, memory: Memory, read: IssueRead, counted: number, print: Print): boolean {
	const { failed, shortLists } = memory;
	const issue = read.view.number;
	const inTheList = read.commentsInTheList;
	if (!read.listIsShort) {
		failed.delete(issue);
		shortLists.delete(issue);
		return false;
	}
	const known = shortLists.get(issue);
	const since = known?.counted === counted ? known.since : host.now();
	shortLists.set(issue, { counted, since });
	const waits = host.now() - since < MOST_WAIT_FOR_A_COUNTED_COMMENT_MS;
	const next = waits ? "waits and reads the issue again" : "goes on with that list, because it stayed short";
	sayOnce(host, failed, issue, `the poll counted ${counted} comments, but the list holds ${inTheList}: ${next}`, print);
	return waits;
}

function readInFull(host: Host, memory: Memory, issue: number, matter: Matter, print: Print) {
	const { remembered, failed, locks } = memory;
	const change = matter.changeOf.get(issue);
	try {
		const counted = matter.commentsOf.get(issue) ?? 0;
		const read = withItsListCompared(
			readIssueForTick(host, issue, locks.holds(issue), matter.tickets.get(issue)),
			counted,
		);
		if (waitsForACountedComment(host, memory, read, counted, print)) {
			remembered.delete(issue);
			return locks.on({ ...read, view: { ...read.view, missesACountedComment: true } });
		}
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
	const { remembered, failed, shortLists, locks } = memory;
	const matter = whatMatters(listed, machine);
	let anIssueChanged = false;
	for (const issue of [...remembered.keys(), ...failed.keys(), ...shortLists.keys()]) {
		if (!matter.issues.includes(issue)) {
			remembered.delete(issue);
			failed.delete(issue);
			shortLists.delete(issue);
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
		const unchanged = known !== undefined && known.change === matter.changeOf.get(issue);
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
	readonly actions: Pick<Host, "branchesToConfirm" | "mergeFailures" | "pushFailures" | "baseFailures">;
	readonly issues: Remembered;
	readonly failedReads: SaidOfAnIssue;
	readonly shortLists: ShortLists;
	readonly badLocks: SaidOfAnIssue;
	readonly prerequisites: PrerequisiteMemory;
	landing: LandingMemory;
	costOfAPoll: string | undefined;
	dashboard?: DashboardMark | undefined;
	lastPollSize?: PollSize;
};
export type WatchMemory = Map<string, OfARepository> & { lastOrder?: number; observePoll?: ObservePoll };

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
		actions: known?.actions ?? {
			branchesToConfirm: new Set(),
			mergeFailures: new Map(),
			pushFailures: new Map(),
			baseFailures: new Map(),
		},
		issues: new Map(),
		failedReads: new Map(),
		shortLists: new Map(),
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
	readonly landingOnly: ReadonlySet<number>;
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
	const checkAndNote = (page: Observation) => {
		check(page);
		if (page.issueGraphErrors || incomplete(page.issues) || incomplete(page.pulls)) {
			complete = false;
		}
	};
	let poll: Poll | undefined;
	try {
		poll = pollRepository(host.gh, host.repository, checkAndNote, host.targetBranch, remembered.lastPollSize);
	} finally {
		memory.observePoll?.(host.repository, poll);
	}
	remembered.lastPollSize = { issues: poll.issues.length, pulls: poll.pullRequests.length };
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
	const landingOnly = otherAssignments(host, settings, poll, landing, print);
	for (const issue of readEachTick) {
		landingOnly.delete(issue);
	}
	const machine = { places: settings.machine.places, localIssues: readEachTick, landingOnly };
	const onTheReads = locksOnTheReads(host, locks);
	const { issues: rememberedReads, failedReads: failed, shortLists } = remembered;
	const memoryOfTheReads = { remembered: rememberedReads, failed, shortLists, locks: onTheReads };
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
	const landed = landing
		? withLandings(host, issues, poll.pullRequests, landing, print, gotNotes, poll.newestBase?.commit)
		: issues;
	const machineWithNoLocalRuns = { ...settings.machine, localRuns: [] };
	const wantsAStart = (view: IssueView) => {
		if (view.schedule || landed.get(view.number)?.specification || !mayStart(view)) {
			return false;
		}
		const { kind } = startWithNoPrerequisite(view, machineWithNoLocalRuns, settings.limits, observedAt);
		return kind === "wants-a-start" || kind === "update-branch";
	};
	remembered.dashboard = complete ? dashboardMark(host, observedAt, poll, locks) : undefined;
	return {
		repositoryId: poll.repositoryId,
		landingOnly,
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
