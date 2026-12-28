import { createHash } from "node:crypto";
import { deleteLock } from "../github/claim.ts";
import { type DeathOfARun, runDiedComment, runOverLimitComment, runStoppedComment } from "../github/documents.ts";
import { commentOnIssue } from "../github/gh.ts";
import { stopComment } from "../github/label-events.ts";
import { ATTEMPT_OF_A_QUESTION, STOP_LABEL } from "../github/names.ts";
import { type CauseOfADeath, endedMarkLine } from "../github/run-mark.ts";
import { withoutSecrets } from "../github/without-secrets.ts";
import type { OverALimit } from "../loop/run-time.ts";
import { OUTCOME_OF_A_DEAD_RUN, OUTCOME_OF_A_STOPPED_RUN } from "../loop/world.ts";
import { endTheLocalRunWithNoPush, endTheProcessesAndPushTheCommits } from "./act-run.ts";
import { timeWithZone } from "./clock.ts";
import {
	type EndedRun,
	endedAs,
	endThatIsWritten,
	labelAndReleaseTheLock,
	lineOf,
	lockMovedForTheEnd,
} from "./end-of-a-run.ts";
import { lastLinesOfTheEngineError, secretsOfTheMachine } from "./engine.ts";
import type { LocalRunHere } from "./machine.ts";
import { toolCallsIn } from "./outage.ts";
import { readLocalRun } from "./run-folder.ts";
import { recoverIntegration } from "./spec-recovery.ts";
import { type ActionOf, localRunOf, loopOrigin, runInTheView, type TickState } from "./tick-state.ts";

const NOT_KNOWN = "unknown";

function writeTheStopComment(tick: TickState, ended: EndedRun | undefined): string {
	const { host, read } = tick;
	const by = read.stop?.by ?? NOT_KNOWN;
	const at = read.stop?.at === undefined ? NOT_KNOWN : timeWithZone(read.stop.at);
	const parts = ended ? [endedMarkLine(lineOf(ended))] : [];
	const comment = stopComment(host.templates, { by, at, run: ended?.run }, loopOrigin(tick, ended?.run), parts);
	commentOnIssue(host.gh, host.repository, read.view.number, comment);
	return `the label ${STOP_LABEL} is on, added by ${by} at ${at}`;
}

const commentOnAStoppedRun = (tick: TickState, ended: EndedRun) => `, because ${writeTheStopComment(tick, ended)}`;

export function sayStop(tick: TickState, action: ActionOf<"say-stop">): string {
	const who = writeTheStopComment(tick, undefined);
	return `starts no run on #${action.issue}: ${who}`;
}

function fingerprint(kind: string, evidence: readonly string[]) {
	return `${kind}:${createHash("sha256").update(JSON.stringify(evidence)).digest("hex")}`;
}

function startupFailure(tick: TickState, message: string) {
	const text = withoutSecrets(message, secretsOfTheMachine(tick.host.engine.environment));
	const [summary, ...details] = text.split(/\r?\n/);
	if (/^Git could not combine \S+ and \S+ due to a merge conflict\.$/.test(summary ?? "")) {
		const separator = details.indexOf("");
		const paths = separator < 0 ? details : details.slice(0, separator);
		return { reason: "a Git merge conflict", failure: fingerprint("merge-conflict", paths.sort()) };
	}
	const reason = text.startsWith(`the project text of ${tick.host.repository} at `)
		? text
		: "the workspace or engine could not start";
	return { reason, failure: fingerprint("start", [text]) };
}

function deathOf(
	tick: TickState,
	mark: EndedRun,
	whyTheStartFailed: string | undefined,
): DeathOfARun & { failure: string } {
	const local = localRunOf(tick, mark.run);
	const error = local ? lastLinesOfTheEngineError(local.folder.record, tick.host.engine.environment) : [];
	if (whyTheStartFailed !== undefined) {
		const { reason, failure } = startupFailure(tick, whyTheStartFailed);
		return { run: mark.run, reason: `the start failed: ${reason}`, error, failure };
	}
	if (!local) {
		const expired = timeWithZone(mark.lastSeen + tick.host.limits.leaseMs);
		const reason = `the lock of the run, which the machine ${mark.machine} holds, expired at ${expired}, and this machine holds no record of the run`;
		return { run: mark.run, reason, error, failure: fingerprint("lease", []) };
	}
	const wrote = error.length > 0 ? "" : ", and its output holds no error";
	const how = mark.cause === undefined ? "with no handoff" : "with an error before its first tool call";
	const head = readLocalRun(local.folder.record)?.pushed ?? local.facts.pushed;
	const failure = fingerprint("engine", [head, how, ...error]);
	return { run: mark.run, reason: `the engine process ended ${how}${wrote}`, error, failure };
}

export function commentOnADeadRun(tick: TickState, mark: EndedRun, whyTheStartFailed?: string): string {
	const { host } = tick;
	const death = deathOf(tick, mark, whyTheStartFailed);
	const lastLine = death.error.at(-1);
	const line = endedMarkLine({ ...lineOf(mark), failure: death.failure });
	const comment = runDiedComment(host.templates, death, loopOrigin(tick, mark.run), [line]);
	commentOnIssue(host.gh, host.repository, tick.read.view.number, comment);
	return `, because ${death.reason}${lastLine === undefined ? "" : `; the engine wrote last: ${lastLine}`}`;
}

const DIED_BEFORE_A_TOOL: { readonly cause: CauseOfADeath } = { cause: "no-tool-call" };

function commentOnARunOverALimit(tick: TickState, mark: EndedRun, over: OverALimit): string {
	const { host } = tick;
	const local = localRunOf(tick, mark.run);
	const head = local && (readLocalRun(local.folder.record)?.pushed ?? local.facts.pushed);
	const failure = fingerprint(over.limit, head ? [head] : []);
	const parts = [endedMarkLine({ ...lineOf(mark), failure })];
	const comment = runOverLimitComment(host.templates, { run: mark.run, ...over }, loopOrigin(tick, mark.run), parts);
	commentOnIssue(host.gh, host.repository, tick.read.view.number, comment);
	return `, because ${over.reason}`;
}

function commentOnARunOfAClosedIssue(tick: TickState, mark: EndedRun): string {
	const { host } = tick;
	const comment = runStoppedComment(host.templates, mark.run, loopOrigin(tick, mark.run), [
		endedMarkLine(lineOf(mark)),
	]);
	commentOnIssue(host.gh, host.repository, tick.read.view.number, comment);
	return ", because the issue is closed";
}

type WhatTheIssueSays = (tick: TickState, action: ActionOf<"end-run">, mark: EndedRun) => string;

const commentOnTheEnd: WhatTheIssueSays = (tick, action, mark) => {
	if (action.overLimit) {
		return commentOnARunOverALimit(tick, mark, action.overLimit);
	}
	if (action.outcome === OUTCOME_OF_A_DEAD_RUN) {
		return commentOnADeadRun(tick, mark);
	}
	if (tick.read.view.open && tick.read.view.stop && !tick.read.stop) {
		const reason = "The specification stopped or the ticket assignment changed.";
		commentOnIssue(tick.host.gh, tick.host.repository, action.issue, `${reason}\n\n${endedMarkLine(lineOf(mark))}`);
		return `: ${reason}`;
	}
	const stoppedByTheLabel = tick.read.view.open && tick.read.stop;
	return stoppedByTheLabel ? commentOnAStoppedRun(tick, mark) : commentOnARunOfAClosedIssue(tick, mark);
};

function endedWithAnErrorBeforeATool(tick: TickState, action: ActionOf<"end-run">, local: LocalRunHere): boolean {
	const exit = tick.host.outage.exitOf(local.facts);
	const endedWithAnError = !local.processAlive && typeof exit === "number" && exit !== 0;
	return endedWithAnError && !action.overLimit && toolCallsIn(local.folder.record) === 0;
}

export function endRun(tick: TickState, action: ActionOf<"end-run">, say = commentOnTheEnd): string {
	const current = runInTheView(tick, action.run);
	const lock = lockMovedForTheEnd(tick, action.run);
	if (!current || typeof lock === "string") {
		const why = typeof lock === "string" ? lock : "the view of its issue does not hold it, so nothing is written";
		return `end-run ${action.run}: ${why}`;
	}
	if (current.attempt === ATTEMPT_OF_A_QUESTION) {
		const deleted = deleteLock(tick.host.locks, lock.issue, lock.sha);
		return deleted.lock === "written"
			? `released the lock of a question on #${lock.issue}: no run held it`
			: `the lock of a question on #${lock.issue} moved before release`;
	}
	const written = endThatIsWritten(tick, action.run);
	if (written) {
		labelAndReleaseTheLock(tick, lock, written);
		return `released the lock of ${action.run}: it ended ${written.mark.outcome}, and its lock outlived it`;
	}
	const { host } = tick;
	const local = localRunOf(tick, action.run);
	const died = action.outcome === OUTCOME_OF_A_DEAD_RUN;
	if (died && !local) {
		const recovered = recoverIntegration(tick, lock, current);
		if (recovered) {
			return recovered;
		}
	}
	const beforeATool = died && local !== undefined && endedWithAnErrorBeforeATool(tick, action, local);
	const salvaged = died && local ? endTheProcessesAndPushTheCommits(tick, local) : "";
	const seen = { ...current, sawUpTo: lock.data.sawUpTo, ...(beforeATool ? DIED_BEFORE_A_TOOL : {}) };
	const mark = endedAs(seen, action.outcome, host.now());
	const because = say(tick, action, mark);
	const stopped = action.outcome === OUTCOME_OF_A_STOPPED_RUN;
	const overWithNoPush = stopped && local ? endTheLocalRunWithNoPush(local, host.now()) : "";
	labelAndReleaseTheLock(tick, lock, { mark, asks: false });
	const pause = local ? host.outage.localRunEnded(local.facts, beforeATool, host.now()) : "";
	return `ended ${action.run}: ${action.outcome}${because}${salvaged}${overWithNoPush}${pause ? `; ${pause}` : ""}`;
}
