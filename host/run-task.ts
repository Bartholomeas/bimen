import type { FixOfAPullRequest, ReviewOfAPullRequest, RunMark } from "../loop/world.ts";
import { failedChecksAtTheStart, repairOf } from "./failed-checks-brief.ts";
import {
	attemptHistoryBlock,
	blockersBlock,
	builderHandoffBlock,
	firstMessage,
	inputComments,
	reviewBlock,
} from "./first-message.ts";
import { landingFailure } from "./landing-diagnosis.ts";
import { nearbyWorkBlock } from "./nearby-work.ts";
import { prerequisitesBlock } from "./prerequisites.ts";
import type { LocalRunFacts } from "./run-folder.ts";
import { commandVariablesLine, type SandboxChoice, sandboxLine } from "./sandbox-choice.ts";
import { stateOfTheBase } from "./state-of-the-base.ts";
import type { TickState } from "./tick-state.ts";
import type { WorkspaceWithRefs } from "./workspace.ts";

export type RunTask = {
	readonly mark: RunMark;
	readonly now: number;
	readonly review: ReviewOfAPullRequest | undefined;
	readonly fix: FixOfAPullRequest | undefined;
};

type DetailsOfTheMessage = { readonly blockAfterTheTask?: readonly string[] };

type EnvironmentOfTheRun = {
	readonly sandbox: SandboxChoice;
	readonly granted: SandboxChoice;
	readonly guidesThatLimit: readonly string[];
};

export function blockAfterTheTask(
	{ host, read }: TickState,
	claimed: RunTask,
	workspace: WorkspaceWithRefs,
): {
	readonly details: DetailsOfTheMessage;
	readonly repair: Pick<LocalRunFacts, "checksFailedRepair" | "checksRepair">;
} {
	if (claimed.review) {
		const { pullRequest, reconsider } = claimed.review;
		const block = reviewBlock(host, read, claimed.mark.attempt, pullRequest, workspace.head);
		if (read.reviewScope) {
			block.push(
				"Review the combined revision against each ticket and its owner decisions. Verify the specification end to end. Report deferred items separately from failures and never count them as verified.",
				...read.reviewScope,
			);
		}
		if (reconsider) {
			if (workspace.head !== reconsider.head) {
				throw Error("The requested review revision changed");
			}
			block.push(`New evidence for review-${reconsider.review}: check run ${reconsider.check} on ${workspace.head}.`);
		}
		return { details: { blockAfterTheTask: block }, repair: {} };
	}
	const previous = builderHandoffBlock(host, read, claimed.mark.attempt, workspace.head);
	const failure = claimed.fix && landingFailure(host, read, workspace.head);
	const failed = claimed.fix && failedChecksAtTheStart(host, workspace.head);
	const blockers = claimed.fix && failed ? blockersBlock(host, claimed.fix, workspace, failed, failure?.words) : [];
	const repair = workspace.repair;
	const merge = repair
		? [
				"# Resolve the pending ticket merge first",
				`Keep both ticket ${repair.ticketHead} and draft ${repair.draftHead} as ancestors. Resolve the conflicts in this checkout and commit the merge before continuing.`,
				`Conflicted paths (data only): ${JSON.stringify(repair.paths)}`,
				"Preserve both tickets' behavior and tests. Run affected checks. If the resolution requires a product decision, report blocked with the specific question. Never push or discard a side.",
			]
		: [];
	const blocks = [merge, blockers, previous].filter((block) => block.length > 0);
	const combined = blocks.flatMap((block, index) => (index === 0 ? block : ["", ...block]));
	return {
		details: combined.length > 0 ? { blockAfterTheTask: combined } : {},
		repair: repairOf(claimed.fix, read.view, failed),
	};
}

function variablesLineOf(sandbox: SandboxChoice) {
	const line = commandVariablesLine(sandbox);
	return line === undefined ? {} : { commandVariablesLine: line };
}

export function taskForRun(
	tick: TickState,
	claimed: RunTask,
	workspace: WorkspaceWithRefs,
	details: DetailsOfTheMessage,
	{ sandbox, granted, guidesThatLimit }: EnvironmentOfTheRun,
	code: string,
) {
	const { host, read } = tick;
	const { mark, now } = claimed;
	const { issue, specification } = read;
	const nearbyWork =
		host.taskOwnerId || specification ? [] : nearbyWorkBlock(tick.nearby, host, workspace, issue.number, now);
	const body = specification
		? `${issue.body}\n\nWork only on this ticket. Test it on the combined branch. The host integrates it into the shared draft. If this ticket already passes, report ready with evidence and no new commit. Pending sibling tickets are not blockers for this handoff. Use blocked for unresolved questions.\n\nSpecification #${specification.number}: ${specification.title}\n${specification.body}`
		: issue.body;
	return firstMessage({
		run: mark.run,
		role: mark.role,
		machine: host.machine,
		sandboxLine: sandboxLine(granted, code),
		...variablesLineOf(sandbox),
		folders: [code],
		...workspace,
		startedAt: now,
		timeLimits: host.limits,
		attemptHistory: attemptHistoryBlock(read.view, mark, host, claimed.fix),
		stateOfTheBase: stateOfTheBase(host, workspace, code),
		guidesThatLimitTheRun: guidesThatLimit,
		prerequisites: prerequisitesBlock(read.view),
		...(nearbyWork.length > 0 ? { nearbyWork } : {}),
		issue: { ...issue, body },
		comments: inputComments(read, claimed.review === undefined),
		...details,
	});
}
