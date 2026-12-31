import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RESULT_FILE } from "../extension/record.ts";
import { whatTheOutcomeDoes } from "../extension/roles.ts";
import { readHandoff } from "../github/handoff.ts";
import { hasLabel, hasPlaceLabel, NEEDS_OWNER_LABEL, readLabels, STOP_LABEL } from "../github/names.ts";
import { builderRequest } from "../github/owner-task.ts";
import type { ListedIssue } from "../github/poll.ts";
import type { IssueRead } from "../github/read.ts";
import { isAtTheGate } from "../loop/landing.ts";
import { type OutsideReason, type PlanIssue, type PlanRepository, planKey } from "../loop/plan.ts";
import { holdsTheStart } from "../loop/prerequisites.ts";
import { inputsNoRunHandled } from "../loop/start.ts";
import { type Action, currentRunOf } from "../loop/world.ts";
import { type LocalRunHere, localRunsHere } from "./machine.ts";
import { specCandidates } from "./spec-schedule.ts";
import { engineOfTheIssue, type Host } from "./tick-state.ts";
import type { RepositoryReads } from "./watch-reads.ts";

type Context = {
	readonly host: Host;
	readonly reads: RepositoryReads;
	readonly places: readonly string[];
	readonly ownerQuestions: ReadonlySet<number>;
};

export function aLandingWaits({ view }: IssueRead): boolean {
	const itsPullRequestWasReadAndNotFound = view.landing !== undefined && view.landing.pullRequest === undefined;
	return view.stop === undefined && isAtTheGate(view) && !itsPullRequestWasReadAndNotFound;
}

function assignmentFault(
	{ host, reads, places }: Context,
	row: ListedIssue,
	parent: ListedIssue | undefined,
	packaged: boolean,
): OutsideReason | undefined {
	const { number, labels } = row;
	const read = reads.issues.get(number);
	try {
		const own = readLabels(labels);
		const place = own.place ?? (packaged && parent ? readLabels(parent.labels).place : undefined);
		if (!place) {
			return hasPlaceLabel(labels) ? "unknown" : "unmarked";
		}
		if (!places.includes(place)) {
			return "elsewhere";
		}
		if (!read?.view.open || (packaged && own.role !== "builder")) {
			return "unknown";
		}
		const selection = builderRequest(host, read.issue, parent?.labels ?? false);
		if (
			typeof selection === "string" ||
			!engineOfTheIssue(host, selection.engine === undefined ? read.view : { engines: [selection.engine] })
		) {
			return "unknown";
		}
	} catch {
		return "unknown";
	}
}

function packageFault({ reads, ownerQuestions }: Context, parent: ListedIssue): OutsideReason | undefined {
	if (
		parent.graph?.incomplete ||
		parent.graph?.externalBlocker ||
		hasLabel(parent.labels, NEEDS_OWNER_LABEL) ||
		ownerQuestions.has(parent.number)
	) {
		return "blocked";
	}
	if (!reads.issues.has(parent.number) || reads.specifications.get(parent.number) === null) {
		return "unknown";
	}
}

function outsideOf(
	context: Context,
	row: ListedIssue,
	parent: ListedIssue | undefined,
	packaged: boolean,
	children: readonly ListedIssue[],
): OutsideReason | undefined {
	const { number, labels, graph } = row;
	const { reads, ownerQuestions } = context;
	const view = reads.issues.get(number)?.view;
	if (view?.stop || hasLabel(labels, STOP_LABEL) || (parent && hasLabel(parent.labels, STOP_LABEL))) {
		return "stopped";
	}
	if (view?.needsOwner || hasLabel(labels, NEEDS_OWNER_LABEL) || ownerQuestions.has(number)) {
		return "owner";
	}
	if (!graph || graph.incomplete || graph.externalBlocker || reads.specifications.get(number) === null) {
		return "unknown";
	}
	if (graph.total > 0 && children.length !== graph.total - graph.closed) {
		return "unknown";
	}
	// Watch refuses a standalone child of an assigned or stopped parent, closed parents included.
	if (!packaged && !graph.total && graph.parent && row.parentLabels) {
		if (hasLabel(row.parentLabels, STOP_LABEL)) {
			return "stopped";
		}
		if (hasPlaceLabel(row.parentLabels)) {
			return "blocked";
		}
	}
	return (
		assignmentFault(context, row, parent, packaged) ?? (parent && packaged ? packageFault(context, parent) : undefined)
	);
}

function endedWithWorkToMerge({ folder }: LocalRunHere) {
	try {
		const handoff = readHandoff(readFileSync(join(folder.record, RESULT_FILE), "utf8"));
		return handoff.role === "builder"
			? whatTheOutcomeDoes(handoff.role, handoff.outcome).publishesAPullRequest === true
			: handoff.verdict === "approve";
	} catch {
		return false;
	}
}

function workInFlight(context: Context, number: number, local: LocalRunHere | undefined) {
	const { host, reads } = context;
	const { locks, observedAt } = reads.nearby;
	const read = reads.issues.get(number);
	const view = read?.view;
	const mark = view && currentRunOf(view);
	const lock = locks.ofARun.get(number);
	return (
		local?.processAlive === true ||
		(lock !== undefined && lock.data.expiresAt > observedAt && lock.data.machine !== host.machine) ||
		(mark !== undefined && mark.machine !== host.machine && mark.lastSeen + host.limits.leaseMs > observedAt)
	);
}

function blockersOf(
	row: ListedIssue,
	parent: ListedIssue | undefined,
	packageOf: ReadonlyMap<number, number>,
	children: readonly ListedIssue[],
	read: IssueRead | undefined,
) {
	const specification = packageOf.get(row.number);
	const blockers = new Set(children.map((child) => child.number));
	const add = (issue: number) => {
		const itsPackage = packageOf.get(issue);
		blockers.add(itsPackage !== undefined && itsPackage !== specification ? itsPackage : issue);
	};
	for (const blocker of row.graph?.blockers ?? []) {
		add(blocker);
	}
	if (specification !== undefined) {
		for (const blocker of parent?.graph?.blockers ?? []) {
			add(blocker);
		}
	}
	let unreadable = false;
	for (const prerequisite of read?.view.prerequisites ?? []) {
		if (!holdsTheStart(prerequisite)) {
			continue;
		}
		const blocker = /^#([1-9]\d*)$/.exec(prerequisite.name)?.[1];
		if ((prerequisite.state === "open" || prerequisite.state === "loop") && blocker) {
			add(Number(blocker));
		} else {
			unreadable = true;
		}
	}
	return { blockers, unreadable };
}

function gateInFlight(
	read: IssueRead | undefined,
	outside: OutsideReason | undefined,
	{ specifications }: RepositoryReads,
	openTickets: number,
) {
	if (!read || outside === "stopped" || outside === "owner") {
		return false;
	}
	const { view } = read;
	const draft = specifications.get(view.number);
	return (
		(view.landing?.pullRequest !== undefined && isAtTheGate(view)) ||
		(draft?.draft?.merged === false && draft.gate === "merged") ||
		(draft !== undefined &&
			draft !== null &&
			(draft.gate === "open" || draft.gate === "pending" || draft.gate === "review") &&
			openTickets > 0 &&
			draft.integrated.size === openTickets)
	);
}

function buildPlanIssue(
	context: Context,
	row: ListedIssue,
	parent: ListedIssue | undefined,
	packageOf: ReadonlyMap<number, number>,
	children: readonly ListedIssue[],
	local: LocalRunHere | undefined,
): PlanIssue {
	const { number } = row;
	const { reads } = context;
	const read = reads.issues.get(number);
	const view = read?.view;
	const specification = packageOf.get(number);
	const progress = specification === undefined ? undefined : reads.specifications.get(specification);
	const { blockers, unreadable } = blockersOf(row, parent, packageOf, children, read);
	// A draft that is merged or ready for review takes no more tickets.
	const merged = progress?.gate === "merged";
	const awaitsItsMerge = merged && progress.draft?.merged === false && progress.draft.tickets.includes(number);
	const late = merged && !awaitsItsMerge ? "blocked" : undefined;
	const outside =
		outsideOf(context, row, parent, specification !== undefined, children) ?? (unreadable ? "unknown" : late);
	const landing =
		awaitsItsMerge || progress?.integrated.has(number) === true || gateInFlight(read, outside, reads, children.length);
	// A run with work to merge that Watch has yet to publish awaits its gate; any other end may start again.
	const unpublished =
		local?.hasResult === true &&
		view !== undefined &&
		currentRunOf(view)?.run === local.facts.run &&
		endedWithWorkToMerge(local) &&
		outside !== "stopped" &&
		outside !== "owner";
	const gate = landing || unpublished ? "landing" : undefined;
	const inFlight = workInFlight(context, number, local) ? "running" : gate;
	const unseen = view ? inputsNoRunHandled(view) : [];
	const oldestUnseen = unseen.length ? Math.min(...unseen.map((input) => input.at)) : Date.parse(row.updatedAt) || 0;
	const attempt = (view?.runs.length ?? 0) + 1;
	const scheduled = view?.schedule;
	const review = typeof scheduled === "object" && "review" in scheduled ? { pullRequest: scheduled.review } : undefined;
	return {
		action: { issue: number, attempt, oldestUnseen, ...(review ? { review } : {}) },
		oldestUnseen,
		blockers,
		outside,
		inFlight,
	};
}

export function planInputOf(
	host: Host,
	order: number,
	reads: RepositoryReads,
	runs: readonly LocalRunHere[],
	places: readonly string[],
	actions: readonly Action[],
): PlanRepository {
	const rows = new Map(reads.nearby.poll.issues.map((row) => [row.number, row]));
	const children = Map.groupBy(reads.nearby.poll.issues, (row) => row.graph?.parent);
	const packageOf = specCandidates(reads.nearby.poll.issues, new Set(rows.keys()));
	const local = new Map(
		runs.filter((run) => run.facts.repository === host.repository).map((run) => [run.facts.issue, run]),
	);
	const ownerQuestions = new Set(
		actions.filter((action) => action.kind === "ask-owner" && !action.conflictingEngines).map((action) => action.issue),
	);
	const context = { host, reads, places, ownerQuestions };
	const issues: PlanIssue[] = [];
	for (const [number, row] of rows) {
		const parent = row.graph?.parent;
		issues.push(
			buildPlanIssue(
				context,
				row,
				parent === undefined ? undefined : rows.get(parent),
				packageOf,
				children.get(number) ?? [],
				local.get(number),
			),
		);
	}
	return { repository: host.repository, order, issues };
}

export function runningStartsIn(host: Host | undefined, started: number): ReadonlySet<string> {
	const keys = new Set<string>();
	if (host && started > 0) {
		for (const { facts, processAlive } of localRunsHere(host.runsRoot)) {
			if (processAlive) {
				keys.add(planKey({ repository: facts.repository, number: facts.issue }));
			}
		}
	}
	return keys;
}
