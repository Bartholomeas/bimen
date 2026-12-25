import { countedRunsOfTheNewestRequest, died, waitsAfterADeath } from "./budget.ts";
import { landingActions, withTheGraceOfANewHead } from "./landing.ts";
import { startOrReview } from "./review.ts";
import { anAnswerWaits, claimsWithinRoom, type StartDecision, servesThePlace, type WantsAStart } from "./start.ts";
import { forIssueThatMayHaveNoRun, forLocalRun, forRunWithNoLocalRunHere, sayTheStopOnce } from "./stop.ts";
import { type Action, currentRunOf, type IssueView, type Limits, type MachineView } from "./world.ts";

const actionOfTheDecision = (decision: StartDecision): Action[] =>
	decision.kind === "wants-a-start" || decision.kind === "nothing" ? [] : [decision];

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
	const failures = countedRunsOfTheNewestRequest(issue).slice(-limits.mostRunsForOneIssue).filter(died);
	if (failures.length >= limits.mostRunsForOneIssue) {
		return { kind: "ask-owner", issue: issue.number, reason: "Repeated unsuccessful specification reviews" };
	}
	if (waitsAfterADeath(issue, limits, now)) {
		return undefined;
	}
	return {
		kind: "wants-a-start",
		issue: issue.number,
		attempt: issue.runs.length + 1,
		oldestUnseen: now,
		review: { pullRequest: step.review },
	};
}

function idleIssue(
	issue: IssueView,
	machine: MachineView,
	limits: Limits,
	now: number,
	starts: WantsAStart[],
): Action[] {
	if (issue.schedule) {
		const decision = specificationDecision(issue, machine, limits, now);
		if (decision?.kind === "wants-a-start") {
			starts.push(decision);
			return [];
		}
		return decision ? [decision] : [];
	}
	const answered: Action[] = anAnswerWaits(issue) ? [{ kind: "owner-answered", issue: issue.number }] : [];
	const decision = startOrReview(issue, machine, limits, now);
	if (decision.kind === "wants-a-start" && !waitsAfterADeath(issue, limits, now)) {
		starts.push(decision);
	}
	return [...landingActions(issue), ...answered, ...actionOfTheDecision(decision)];
}

export function decide(issues: readonly IssueView[], machine: MachineView, limits: Limits, now: number): Action[] {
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
		if (currentRunOf(issue)) {
			actions.push(...forRunWithNoLocalRunHere(issue, limits, now));
			continue;
		}
		actions.push(...idleIssue(issue, machine, limits, now, wantStarts));
	}
	const alive = machine.localRuns.filter((run) => run.processAlive).length;
	const room = machine.pausedForAnOutage || machine.drains ? 0 : Math.max(0, machine.mostRunsAtOneTime - alive);
	return [...actions, ...claimsWithinRoom(wantStarts, room)];
}
