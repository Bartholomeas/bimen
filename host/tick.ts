import { existsSync } from "node:fs";
import { builderRequest } from "../github/owner-task.ts";
import type { IssueRead } from "../github/read.ts";
import { decide } from "../loop/decide.ts";
import { builderRunWhoseTaskGoesOn, isAtTheGate } from "../loop/landing.ts";
import { queuePriority, type WantsAStart, withinRepository } from "../loop/start.ts";
import type { Action, MachineView } from "../loop/world.ts";
import { endRun, sayStop } from "./act-end.ts";
import { closeLanded, merge } from "./act-merge.ts";
import { askAboutEngines, askAboutRole, askOwner, ownerAnswered } from "./act-owner.ts";
import { publish } from "./act-publish.ts";
import { cleanLocal, renew, stopLocal } from "./act-run.ts";
import { claimAndStart } from "./act-start.ts";
import { messageOf } from "./error-facts.ts";
import type { SendTrace } from "./langfuse.ts";
import {
	activeRunsIn,
	drainsIn,
	type LocalRunHere,
	localRunsHere,
	machineViewFor,
	readRunsFolder,
	type SayNotARun,
} from "./machine.ts";
import { noteWhatIsNew } from "./notes.ts";
import { operatorPauseFileIn } from "./operator-pause.ts";
import { readOperatorSlots } from "./operator-slots.ts";
import { whyTheBranchWaits } from "./pull-request-facts.ts";
import { branchMovedOf, push } from "./push.ts";
import type { Settings } from "./settings.ts";
import { reportSpecStatus } from "./spec-status.ts";
import { type ActionOf, engineOfTheIssue, type Host, type TickState } from "./tick-state.ts";
import type { HostsOfThisTick } from "./watch-hosts.ts";
import type { WatchQueue } from "./watch-queue.ts";
import { forgetUnpolledHeads, type IssuesOfThisTick, readsOfRepository, type WatchMemory } from "./watch-reads.ts";
import type { ActivityOfATick } from "./watch-wake.ts";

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

function apply(tick: TickState, action: Action): string {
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
		case "merge":
			return merge(tick, action);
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

function applyOne(tick: TickState, action: Action): string {
	try {
		return apply(tick, action);
	} catch (error) {
		return `${action.kind} failed: ${messageOf(error)}`;
	}
}

type Say = (state: TickState, action: Action, line: string) => void;
type Start = {
	readonly order: number;
	readonly oldestUnseen: number;
	readonly state: TickState;
	readonly action: Extract<Action, { kind: "claim-and-start" }>;
};
type Decided = {
	readonly starts: Start[];
	readonly queueStarts: Start[];
	readonly waits: readonly { readonly issue: number; readonly reason: string }[];
	readonly actions: readonly Action[];
	readonly machine: MachineView;
	readonly appliedAnAction: boolean;
};

export const tickStateOf = (host: Host, read: IssueRead, runsHere: readonly LocalRunHere[]): TickState => ({
	host,
	read,
	runsHere,
});

type Repository = Pick<TickState, "host" | "runsHere" | "nearby"> & { readonly order: number };

function selectionState(tick: TickState, parent: boolean | IssueRead["issue"]["labels"]): TickState | string {
	const { host, read } = tick;
	try {
		const selection = builderRequest(host, read.issue, parent);
		if (typeof selection === "string") {
			return selection;
		}
		const { engine, effort } = selection;
		const selected = engineOfTheIssue(host, engine === undefined ? read.view : { engines: [engine] });
		if (!selected) {
			return "unserved-engine";
		}
		const startEngine =
			effort === undefined || effort === selected.thinking ? selected : { ...selected, thinking: effort };
		return { ...tick, startEngine, ...(parent ? { parentSelection: selection } : {}) };
	} catch (error) {
		return messageOf(error);
	}
}

const operatorPausedIn = (runsRoot: string) => existsSync(operatorPauseFileIn(runsRoot));

export function decideAndAct(repository: Repository, issues: IssuesOfThisTick, settings: Settings, say: Say): Decided {
	const { host, order, runsHere } = repository;
	const now = host.now();
	const slots = readOperatorSlots(host.runsRoot);
	const limits = slots === undefined ? settings.machine : { ...settings.machine, mostRunsAtOneTime: slots ?? 0 };
	const view = machineViewFor(host.repository, runsHere, limits, branchMovedOf(host));
	const machine = {
		...view,
		pausedForAnOutage: host.outage.pausedAt(now),
		drains: drainsIn(host.runsRoot),
	};
	const operatorPaused = operatorPausedIn(host.runsRoot);
	const candidates = new Map<number, Pick<Start, "state" | "oldestUnseen">>();
	const wanted: { readonly start: WantsAStart; readonly candidate: Start }[] = [];
	const waits: { issue: number; reason: string }[] = [];
	const children = new Set(
		repository.nearby?.poll.issues.filter((issue) => issue.hasParent).map((issue) => issue.number),
	);
	const starts: Start[] = [];
	let appliedAnAction = false;
	const actions = decide(
		[...issues.values()].map((read) => read.view),
		machine,
		settings.limits,
		now,
		(start) => {
			const read = issues.get(start.issue);
			if (!read) {
				return false;
			}
			const tick = tickStateOf(host, read, runsHere);
			const parent = !start.review && (read.specification?.labels ?? children.has(start.issue));
			const state = start.review && !read.reviewScope ? tick : selectionState(tick, parent);
			if (typeof state === "string") {
				if (!operatorPaused) {
					say(
						tick,
						{ ...start, kind: "claim-and-start" },
						`skipped ${start.review ? "reviewer" : "builder"}: ${state}`,
					);
				}
				return false;
			}
			const action = {
				kind: "claim-and-start" as const,
				issue: start.issue,
				attempt: start.attempt,
				...(start.review ? { review: start.review } : {}),
				...(start.fix ? { fix: start.fix } : {}),
			};
			const candidate = { order, oldestUnseen: start.oldestUnseen, state, action };
			wanted.push({ start, candidate });
			candidates.set(start.issue, { state, oldestUnseen: start.oldestUnseen });
			return !operatorPaused;
		},
		(issue, reason) => waits.push({ issue, reason }),
	);
	for (const action of actions) {
		const read = issues.get(action.issue);
		if (!read) {
			continue;
		}
		const candidate = candidates.get(action.issue);
		if (action.kind === "claim-and-start") {
			if (candidate) {
				const { state, oldestUnseen } = candidate;
				const start = repository.nearby ? { ...state, nearby: repository.nearby } : state;
				starts.push({ order, oldestUnseen, state: start, action });
			}
			continue;
		}
		const state = tickStateOf(host, read, runsHere);
		const line = applyOne(state, action);
		appliedAnAction = true;
		if (line) {
			say(state, action, line);
		}
	}
	const queueStarts = wanted.sort((a, b) => withinRepository(a.start, b.start)).map(({ candidate }) => candidate);
	return { starts, queueStarts, waits, actions, machine, appliedAnAction };
}

type Print = (line: string) => void;

const sayWithTheIssue =
	(print: Print): Say =>
	(state, action, line) =>
		print(`${state.host.repository}#${action.issue}: ${line}`);

export function queueRounds<T extends Pick<Start, "order" | "action" | "oldestUnseen">>(
	starts: readonly T[],
	lastOrder?: number,
) {
	const result: T[] = [];
	for (const priority of [0, 1]) {
		const groups = Map.groupBy(
			starts.filter((s) => queuePriority(s.action) === priority),
			(s) => s.order,
		);
		const orders = [...groups.keys()];
		if (lastOrder === undefined) {
			orders.sort((a, b) => (groups.get(a)?.[0]?.oldestUnseen ?? 0) - (groups.get(b)?.[0]?.oldestUnseen ?? 0) || a - b);
		} else {
			const last = lastOrder;
			orders.sort((a, b) => Number(a <= last) - Number(b <= last) || a - b);
		}
		for (let round = 0; ; round++) {
			const before = result.length;
			for (const order of orders) {
				const item = groups.get(order)?.[round];
				if (item) {
					result.push(item);
					lastOrder = order;
				}
			}
			if (result.length === before) {
				break;
			}
		}
	}
	return result;
}

export function startWhileThereIsRoom(
	starts: readonly Start[],
	settings: Settings,
	say: Say,
	hasSpace?: () => boolean,
	cursor?: { lastOrder?: number },
): number {
	let applied = 0;
	for (const start of queueRounds(starts, cursor?.lastOrder)) {
		const { runsRoot, outage, now } = start.state.host;
		const live = localRunsHere(runsRoot).filter((local) => local.processAlive).length;
		const operatorSlots = readOperatorSlots(runsRoot);
		const noStartOnThisMachine = outage.pausedAt(now()) || drainsIn(runsRoot) || operatorPausedIn(runsRoot);
		if (
			operatorSlots === null ||
			live >= (operatorSlots ?? settings.machine.mostRunsAtOneTime) ||
			noStartOnThisMachine ||
			hasSpace?.() === false
		) {
			return applied;
		}
		say(start.state, start.action, applyOne(start.state, start.action));
		if (cursor) {
			cursor.lastOrder = start.order;
		}
		applied += 1;
	}
	return applied;
}

function aLandingWaits({ view }: IssueRead): boolean {
	const itsPullRequestWasReadAndNotFound = view.landing !== undefined && view.landing.pullRequest === undefined;
	return view.stop === undefined && isAtTheGate(view) && !itsPullRequestWasReadAndNotFound;
}

type OfARepository = {
	readonly starts: readonly Start[];
	readonly queueStarts: readonly Start[];
	readonly waits: readonly { readonly issue: number; readonly reason: string }[];
	readonly activity: ActivityOfATick;
};

const ACTIVITY_OF_A_REPOSITORY_THAT_THE_TICK_DID_NOT_READ: ActivityOfATick = "active";
const NOT_READ: OfARepository = {
	starts: [],
	queueStarts: [],
	waits: [],
	activity: ACTIVITY_OF_A_REPOSITORY_THAT_THE_TICK_DID_NOT_READ,
};

function tickOfARepository(
	{ host, order }: Omit<Repository, "runsHere">,
	memory: WatchMemory,
	settings: Settings,
	{ print, sayNotARun }: { readonly print: Print; readonly sayNotARun: SayNotARun },
	send: SendTrace | undefined,
	folder = readRunsFolder(host.runsRoot),
): OfARepository {
	const runsHere = activeRunsIn(folder, sayNotARun);
	const reads = readsOfRepository(host, runsHere, memory, settings, print);
	const { issues, roleQuestions, anIssueChanged, repositoryId, nearby } = reads;
	for (const [issue, place] of roleQuestions) {
		try {
			print(`${host.repository}#${issue}: ${askAboutRole(host, issue, place)}`);
		} catch (error) {
			print(`${host.repository}#${issue}: ask-owner failed: ${messageOf(error)}`);
		}
	}
	noteWhatIsNew(host, runsHere, issues, print);
	const here = {
		...host,
		records: folder.runs,
		...(send ? { trace: { send: send.bind(undefined, repositoryId) } } : {}),
	};
	const repository = { host: here, order, runsHere, nearby };
	const { starts, queueStarts, waits, appliedAnAction } = decideAndAct(
		repository,
		issues,
		settings,
		sayWithTheIssue(print),
	);
	const aLocalRunLives = runsHere.some((local) => local.processAlive);
	const aLandingWaitsHere = [...issues.values()].some(aLandingWaits);
	const active = aLocalRunLives || aLandingWaitsHere || anIssueChanged || appliedAnAction || roleQuestions.size > 0;
	for (const local of runsHere) {
		const read = issues.get(local.facts.issue);
		if (read && local.processAlive && !local.hasResult && local.facts.repository === host.repository) {
			host.updateWorkIndex?.(host, nearby, read, local);
		}
	}
	return { starts, queueStarts, waits, activity: active ? "active" : "idle" };
}

function heldForQueue(
	host: Host | undefined,
	repositories: readonly string[],
	hosts: HostsOfThisTick,
	started: number,
): WatchQueue["held"] {
	if (started > 0) {
		return undefined;
	}
	if (host && operatorPausedIn(host.runsRoot)) {
		return "paused";
	}
	if (host && drainsIn(host.runsRoot)) {
		return "draining";
	}
	for (const repository of repositories) {
		const candidateHost = hosts.get(repository);
		if (typeof candidateHost === "object" && candidateHost.outage.pausedAt(candidateHost.now())) {
			return "outage";
		}
	}
	return undefined;
}

function kindOf(start: Start): "build" | "review" | "fix" {
	if (start.action.review) {
		return "review";
	}
	if (start.action.fix) {
		return "fix";
	}
	return "build";
}

function publishQueueForTick(
	publishQueue: ((queue: WatchQueue) => void) | undefined,
	host: Host | undefined,
	repositories: readonly string[],
	hosts: HostsOfThisTick,
	ofEachRepository: readonly OfARepository[],
	starts: readonly Start[],
	cursorBeforeStarts: number | undefined,
	cursorAfterStarts: number | undefined,
	started: number,
) {
	if (!publishQueue) {
		return;
	}
	const actuallyStarted = new Set(
		queueRounds(starts, cursorBeforeStarts)
			.slice(0, started)
			.map((start) => `${start.state.host.repository}#${start.action.issue}`),
	);
	const next = queueRounds(
		ofEachRepository
			.flatMap((each) => each.queueStarts)
			.filter((candidate) => !actuallyStarted.has(`${candidate.state.host.repository}#${candidate.action.issue}`)),
		cursorAfterStarts,
	);
	const waits = ofEachRepository.flatMap((each, index) =>
		each.waits.map((wait) => ({ repository: repositories[index] ?? "", number: wait.issue, reason: wait.reason })),
	);
	const held = heldForQueue(host, repositories, hosts, started);
	publishQueue({
		repositories: repositories.filter((_, index) => ofEachRepository[index] !== NOT_READ),
		next: next.map((start) => ({
			repository: start.state.host.repository,
			number: start.action.issue,
			kind: kindOf(start),
		})),
		waits,
		...(held ? { held } : {}),
		observedAt: host?.now() ?? Date.now(),
	});
}

export function watchTick(
	repositories: readonly string[],
	hosts: HostsOfThisTick,
	memory: WatchMemory,
	settings: Settings,
	print: Print,
	sayNotARun: SayNotARun,
	send: SendTrace | undefined,
	hasSpace?: () => boolean,
	inventory?: ReturnType<typeof readRunsFolder>,
	publishQueue?: (queue: WatchQueue) => void,
): ActivityOfATick {
	const hostOfThisMachine = repositories
		.map((repository) => hosts.get(repository))
		.find((host) => typeof host === "object");
	const pauseIsOver = hostOfThisMachine?.outage.lineWhenThePauseIsOver(hostOfThisMachine.now());
	if (pauseIsOver) {
		print(pauseIsOver);
	}
	const ofEachRepository = repositories.map((repository, order): OfARepository => {
		const host = hosts.get(repository);
		if (typeof host !== "object") {
			print(`${repository}: skipped in this tick: ${host ?? "it has no writer"}`);
			return NOT_READ;
		}
		try {
			return tickOfARepository({ host, order }, memory, settings, { print, sayNotARun }, send, inventory);
		} catch (error) {
			print(`${repository}: skipped in this tick: ${messageOf(error)}`);
			return NOT_READ;
		}
	});
	const read = new Set(repositories.filter((_, index) => ofEachRepository[index] !== NOT_READ));
	forgetUnpolledHeads(memory, read);
	const starts = ofEachRepository.flatMap((each) => each.starts);
	const cursorBeforeStarts = memory.lastOrder;
	const started = startWhileThereIsRoom(starts, settings, sayWithTheIssue(print), hasSpace, memory);
	publishQueueForTick(
		publishQueue,
		hostOfThisMachine,
		repositories,
		hosts,
		ofEachRepository,
		starts,
		cursorBeforeStarts,
		memory.lastOrder,
		started,
	);
	const idle = started === 0 && ofEachRepository.every((each) => each.activity === "idle");
	return idle ? "idle" : "active";
}
