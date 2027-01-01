import { builderRunWhoseTaskGoesOn, isAtTheGate } from "../loop/landing.ts";
import type { Action } from "../loop/world.ts";
import { endRun, sayStop } from "./act-end.ts";
import { closeLanded, updateBranch } from "./act-merge.ts";
import { askAboutEngines, askOwner, ownerAnswered } from "./act-owner.ts";
import { publish } from "./act-publish.ts";
import { cleanLocal, renew, stopLocal } from "./act-run.ts";
import { claimAndStart } from "./act-start.ts";
import { messageOf } from "./error-facts.ts";
import { whyTheBranchWaits } from "./pull-request-facts.ts";
import { push } from "./push.ts";
import { reportSpecStatus } from "./spec-status.ts";
import type { ActionOf, TickState } from "./tick-state.ts";

function whyTheGateWaits({ host, read }: TickState): string | undefined {
	const { view } = read;
	const pull = view.landing?.pullRequest;
	if (!pull || !isAtTheGate(view) || builderRunWhoseTaskGoesOn(view)) {
		return undefined;
	}
	return whyTheBranchWaits(host, view.number, pull.number, pull.head);
}

const ask = (tick: TickState, action: ActionOf<"ask-owner">) =>
	action.conflictingEngines ? askAboutEngines(tick, action.issue, action.conflictingEngines) : askOwner(tick, action);

type Immediate = Exclude<Action, ActionOf<"merge">>;

function apply(tick: TickState, action: Immediate): string {
	switch (action.kind) {
		case "claim-and-start":
			return whyTheGateWaits(tick) ?? claimAndStart(tick, action);
		case "publish":
			return publish(tick, action);
		case "push":
			return push(tick, action);
		case "renew":
			return renew(tick, action);
		case "end-run":
			return endRun(tick, action);
		case "stop-local":
			return stopLocal(tick, action);
		case "clean-local":
			return cleanLocal(tick, action);
		case "ask-owner":
			return whyTheGateWaits(tick) ?? ask(tick, action);
		case "update-branch":
			return updateBranch(tick, action);
		case "close-landed":
			return closeLanded(tick, action);
		case "owner-answered":
			return ownerAnswered(tick, action);
		case "spec-status":
			return reportSpecStatus(tick);
		case "say-stop":
			return sayStop(tick, action);
	}
}

export function applyOne(tick: TickState, action: Immediate): string {
	try {
		return apply(tick, action);
	} catch (error) {
		return `${action.kind} failed: ${messageOf(error)}`;
	}
}
