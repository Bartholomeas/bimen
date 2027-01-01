import { countedRunsOfTheNewestRequest, died, repeatedFailureQuestion, waitsAfterADeath } from "./budget.ts";
import { landingActions, withTheGraceOfANewHead } from "./landing.ts";
import { isTheWorkOfAMaintainer } from "./merge-rule.ts";
import { startOrReview } from "./review.ts";
import { anAnswerWaits, claimsWithinRoom, servesThePlace, type WantsAStart, whyNoStartHere } from "./start.ts";
import { forIssueThatMayHaveNoRun, forLocalRun, forRunWithNoLocalRunHere, sayTheStopOnce } from "./stop.ts";
import { type Action, currentRunOf, type IssueView, type Limits, type MachineView } from "./world.ts";

function specificationDecision(
	issue: IssueView,
	machine: MachineView,
	limits: Limits,
	now: number,
): Action | WantsAStart | undefined {
	const step = issue.schedule;
	if (!step || !servesThePlace(issue, machine)) {
		return undefined;
	}
	if (anAnswerWaits(issue)) {
		return { kind: "owner-answered", issue: issue.number };
	}
	if (step === "wait" || issue.needsOwner) {
		return undefined;
	}
	if (step === "complete" || "ready" in step) {
		return { kind: "spec-status", issue: issue.number };
	}
	const notHere = whyNoStartHere(issue, machine);
	if (notHere) {
		return notHere.kind === "ask-owner" ? notHere : undefined;
	}
	const failures = countedRunsOfTheNewestRequest(issue).slice(-limits.mostRunsForOneIssue).filter(died);
	if (failures.length >= limits.mostRunsForOneIssue) {
		return { kind: "ask-owner", issue: issue.number, reason: "Repeated unsuccessful specification reviews" };
	}
	return {
		kind: "wants-a-start",
		issue: issue.number,
		attempt: issue.runs.length + 1,
		oldestUnseen: now,
		review: { pullRequest: step.review },
	};
}

const inItsTurn = (issue: IssueView, start: WantsAStart): WantsAStart =>
	isTheWorkOfAMaintainer(issue) ? { ...start, afterOtherWork: true } : start;

export function decide(
	issues: readonly IssueView[],
	machine: MachineView,
	limits: Limits,
	now: number,
	canStart?: (start: WantsAStart) => boolean,
	observeWait?: (issue: number, reason: string) => void,
): Action[] {
	const actions: Action[] = [];
	const wantStarts: WantsAStart[] = [];
	for (const read of issues) {
		const issue = withTheGraceOfANewHead(read, now);
		const local = machine.localRuns.filter((run) => run.issue === issue.number);
		const anIssueThatWaitsOnADrainingMachine = machine.drains === true && local.length === 0;
		if (anIssueThatWaitsOnADrainingMachine) {
			continue;
		}
		if (!issue.open) {
			actions.push(...forIssueThatMayHaveNoRun(issue, local, machine, limits, now));
			continue;
		}
		if (issue.stop) {
			actions.push(...forIssueThatMayHaveNoRun(issue, local, machine, limits, now), ...sayTheStopOnce(issue, machine));
			continue;
		}
		if (local.length > 0) {
			actions.push(...local.flatMap((run) => forLocalRun(issue, run, { limits, now, machine: machine.machine })));
			continue;
		}
		const nothingStartsOrLands = currentRunOf(issue) !== undefined || issue.missesACountedComment;
		if (nothingStartsOrLands) {
			actions.push(...forRunWithNoLocalRunHere(issue, limits, now));
			continue;
		}
		considerStart(issue, machine, limits, now, actions, wantStarts, canStart, observeWait);
	}
	const alive = machine.localRuns.filter((run) => run.processAlive).length;
	const room = machine.pausedForAnOutage || machine.drains ? 0 : Math.max(0, machine.mostRunsAtOneTime - alive);
	return [...actions, ...claimsWithinRoom(wantStarts, room)];
}

function considerStart(
	issue: IssueView,
	machine: MachineView,
	limits: Limits,
	now: number,
	actions: Action[],
	wantStarts: WantsAStart[],
	canStart?: (start: WantsAStart) => boolean,
	observeWait?: (issue: number, reason: string) => void,
) {
	if (!issue.schedule) {
		actions.push(...landingActions(issue));
		if (anAnswerWaits(issue)) {
			actions.push({ kind: "owner-answered", issue: issue.number });
		}
	}
	const decision = issue.schedule
		? specificationDecision(issue, machine, limits, now)
		: startOrReview(issue, machine, limits, now);
	if (decision?.kind === "wants-a-start") {
		const start = inItsTurn(issue, decision);
		const question = repeatedFailureQuestion(issue, decision.review ? "reviewer" : issue.role);
		if (question) {
			actions.push({ kind: "ask-owner", issue: issue.number, ...question });
		} else if (!waitsAfterADeath(issue, limits, now) && (!canStart || canStart(start))) {
			wantStarts.push(start);
		}
	} else if (decision?.kind === "waits") {
		observeWait?.(issue.number, decision.reason);
	} else if (decision && decision.kind !== "nothing") {
		actions.push(decision);
	}
}
