import { parseArgs } from "node:util";
import type { LimenParts } from "../bin/parts.ts";
import { configPathOf, readMachineConfig } from "../host/config.ts";
import { messageOf } from "../host/error-facts.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { waitForTheLockOfTheLocalCopy } from "../host/lock-file.ts";
import {
	appendDecision,
	type CheckFailure,
	type Decision,
	type DutyPlaces,
	dutyPlacesOf,
	readDecisions,
	readLastCheck,
	writeLastCheck,
} from "../machine/duty-journal.ts";
import { type DutyServiceFacts, dutyIsOn, turnDutyOff, turnDutyOn, whyDutyCannotRun } from "../machine/duty-service.ts";
import { dutyTick, postAnswer } from "../machine/duty-tick.ts";
import { readOwnerToken, withToken } from "../machine/read-identity.ts";
import { GH } from "../machine/reading.ts";
import { endCommand } from "./end.ts";
import { write } from "./terminal.ts";

type DutyParts = Pick<LimenParts, "watch" | "terminal" | "machine" | "uid">;

const MOST_SETTLED_DECISIONS_SHOWN = 50;
const USAGE_OF_AN_ANSWER = "Usage: bimen watch duty-answer <id> <text>";

const serviceFactsOf = ({ watch, machine, uid }: DutyParts): DutyServiceFacts => ({
	platform: watch.platform,
	home: watch.home,
	environment: watch.environment,
	sleep: watch.sleep,
	program: machine.program,
	uid,
});

export async function dutySwitchCommand(
	turn: "on" | "off",
	args: readonly string[],
	parts: DutyParts,
): Promise<number> {
	parseArgs({ args: [...args], options: {} });
	const facts = serviceFactsOf(parts);
	const problem = await (turn === "on" ? turnDutyOn(facts) : turnDutyOff(facts));
	if (problem) {
		throw endCommand(problem, 1);
	}
	write(parts.terminal, `The duty agent is ${turn}.`);
	return 0;
}

export async function dutyTickCommand(args: readonly string[], parts: DutyParts): Promise<number> {
	parseArgs({ args: [...args], options: {} });
	const { watch, machine } = parts;
	const places = dutyPlacesOf(watch);
	const lock = waitForTheLockOfTheLocalCopy(places.folder, 0);
	if (typeof lock === "string") {
		throw endCommand(`Another check of the duty agent runs: ${lock}.`, 1);
	}
	try {
		const config = readMachineConfig(configPathOf(undefined, limenPlacesOf(watch)), watch);
		const problems =
			typeof config === "string"
				? [{ target: null, reason: config }]
				: await dutyTick(watch, machine.program, config).catch((error: unknown) => [
						{ target: null, reason: messageOf(error) },
					]);
		const problem = problems.map(failureText).join("\n") || null;
		const at = new Date(watch.now()).toISOString();
		const previous = new Map(readLastCheck(places)?.failures.map(({ target, since }) => [target, since]));
		const failures = problems.map(
			({ target, reason }): CheckFailure => ({
				target,
				reason,
				since: previous.get(target) ?? at,
			}),
		);
		writeLastCheck(places, { at, problem, failures });
		if (problem) {
			throw endCommand(problem, 1);
		}
		return 0;
	} finally {
		lock.release();
	}
}

function shownDecisions(decisions: Iterable<Decision>): readonly Decision[] {
	const newestFirst = [...decisions].sort((one, other) => other.at.localeCompare(one.at));
	const forTheOwner = newestFirst.filter(({ state }) => state === "for-owner");
	const others = newestFirst.filter(({ state }) => state !== "for-owner");
	return [...forTheOwner, ...others.slice(0, MOST_SETTLED_DECISIONS_SHOWN)];
}

function decisionsIn(places: DutyPlaces): ReadonlyMap<number, Decision> {
	try {
		return readDecisions(places);
	} catch (error) {
		throw endCommand(messageOf(error), 1);
	}
}

function failureText({ target, reason }: Omit<CheckFailure, "since">): string {
	return target === null ? reason : `${target}: ${reason}`;
}

function lineOf({ id, state, repository, issue, title, reason, pullRequestLink }: Decision): string {
	return `${state}  ${repository}#${issue}  ${id}  ${title}${reason === null ? "" : `\n  ${reason}`}${pullRequestLink ? `\n  Pull request: ${pullRequestLink}` : ""}`;
}

export function dutyStatusCommand(args: readonly string[], parts: DutyParts): number {
	const { values } = parseArgs({ args: [...args], options: { json: { type: "boolean" } } });
	const facts = serviceFactsOf(parts);
	const places = dutyPlacesOf(parts.watch);
	const lastCheck = readLastCheck(places);
	const status = {
		version: 1,
		supported: facts.platform === "darwin",
		on: dutyIsOn(facts),
		problem: whyDutyCannotRun(facts) ?? null,
		lastCheckAt: lastCheck?.at ?? null,
		lastProblem: lastCheck?.problem ?? null,
		failures: lastCheck?.failures ?? [],
		decisions: shownDecisions(decisionsIn(places).values()),
	};
	if (values.json) {
		write(parts.terminal, JSON.stringify(status));
		return 0;
	}
	write(parts.terminal, `The duty agent is ${status.on ? "on" : "off"}. Last check: ${status.lastCheckAt ?? "never"}.`);
	for (const line of [
		status.problem,
		...(status.failures.length
			? status.failures.map((failure) => `${failureText(failure)}. Failing since ${failure.since}.`)
			: [status.lastProblem]),
		...status.decisions.map(lineOf),
	]) {
		if (line) {
			write(parts.terminal, line);
		}
	}
	return 0;
}

export function dutyAnswerCommand(args: readonly string[], { watch, machine, terminal }: DutyParts): number {
	const { positionals } = parseArgs({ args: [...args], options: {}, allowPositionals: true });
	const [id, text = ""] = positionals;
	if (positionals.length !== 2 || !text.trim()) {
		throw endCommand(USAGE_OF_AN_ANSWER, 2);
	}
	const places = dutyPlacesOf(watch);
	const decision = decisionsIn(places).get(Number(id));
	if (!decision) {
		throw endCommand(`The duty agent has no decision ${id}.`, 1);
	}
	const owner = readOwnerToken(watch.environment, machine.program(GH));
	if (typeof owner === "string") {
		throw endCommand(owner, 1);
	}
	const answerLink = postAnswer(withToken(machine.program(GH), owner.token), decision.repository, decision.issue, text);
	const at = new Date(watch.now()).toISOString();
	const byTheOwner = { state: "answered", by: "owner", answer: text, answerLink, at } as const;
	appendDecision(places, { ...decision, ...byTheOwner });
	write(terminal, `Posted ${answerLink}`);
	return 0;
}
