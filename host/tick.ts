import { ROLE_THAT_CHANGES_THE_GUIDES } from "../extension/roles.ts";
import { builderRequest } from "../github/owner-task.ts";
import type { IssueRead } from "../github/read.ts";
import { decide } from "../loop/decide.ts";
import { isTheWorkOfAMaintainer } from "../loop/merge-rule.ts";
import type { PlanRepository } from "../loop/plan.ts";
import { queueRounds, type WantsAStart, withinRepository } from "../loop/start.ts";
import type { Action, MachineView } from "../loop/world.ts";
import { askAboutRole } from "./act-owner.ts";
import { applyOne } from "./apply-action.ts";
import { type ArtifactBase, artifactBaseOf } from "./base-artifacts.ts";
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
import { MOST_MS_FOR_THE_BASES_OF_A_TICK } from "./newest-base.ts";
import { noteWhatIsNew } from "./notes.ts";
import { operatorPausedIn } from "./operator-pause.ts";
import { readOperatorSlots } from "./operator-slots.ts";
import { branchMovedOf } from "./push.ts";
import { roleOfALocalRun } from "./run-folder.ts";
import type { Settings } from "./settings.ts";
import { type ActionOf, engineOfTheIssue, type Host, type TickState } from "./tick-state.ts";
import type { Ready } from "./watch-batches.ts";
import type { HostsOfThisTick } from "./watch-hosts.ts";
import { aLandingWaits, planInputOf, runningStartsIn } from "./watch-plan.ts";
import { queueOfTick, type WatchQueue } from "./watch-queue.ts";
import { forgetUnpolledHeads, type IssuesOfThisTick, readsOfRepository, type WatchMemory } from "./watch-reads.ts";
import type { ActivityOfATick } from "./watch-wake.ts";

type Say = (state: TickState, action: Action, line: string) => void;
type Start = {
	readonly order: number;
	readonly oldestUnseen: number;
	readonly state: TickState;
	readonly action: ActionOf<"claim-and-start">;
};
type Decided = {
	readonly ready: Ready[];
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

type Repository = Pick<TickState, "host" | "runsHere" | "nearby"> & {
	readonly order: number;
	readonly landingOnly?: ReadonlySet<number>;
};

function collectForLanding(ready: Ready[], state: TickState, action: ActionOf<"merge">) {
	const { host, read } = state;
	if (!host.targetBranch && !host.taskOwnerId && read.view.place && !read.listIsShort) {
		ready.push({ state, action });
	}
}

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

const startActionOf = (start: WantsAStart): ActionOf<"claim-and-start"> => ({
	kind: "claim-and-start",
	issue: start.issue,
	attempt: start.attempt,
	...(start.review ? { review: start.review } : {}),
	...(start.fix ? { fix: start.fix } : {}),
	...(start.afterOtherWork ? { afterOtherWork: start.afterOtherWork } : {}),
});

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
	const newestBase = repository.nearby?.poll.newestBase;
	const stateOf = (read: IssueRead): TickState => ({ ...tickStateOf(host, read, runsHere), newestBase });
	const starts: Start[] = [];
	const ready: Ready[] = [];
	let appliedAnAction = false;
	const actions = decide(
		[...issues.values()].map((read) => read.view),
		machine,
		settings.limits,
		now,
		(start) => {
			const read = issues.get(start.issue);
			if (!read || repository.landingOnly?.has(start.issue)) {
				return false;
			}
			const tick = stateOf(read);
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
			const candidate = { order, oldestUnseen: start.oldestUnseen, state, action: startActionOf(start) };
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
		const state = stateOf(read);
		if (action.kind === "merge") {
			collectForLanding(ready, state, action);
			continue;
		}
		if (repository.landingOnly?.has(action.issue)) {
			continue;
		}
		if (action.kind === "claim-and-start") {
			if (candidate) {
				const { state, oldestUnseen } = candidate;
				const start = repository.nearby ? { ...state, nearby: repository.nearby } : state;
				starts.push({ order, oldestUnseen, state: start, action });
			}
			continue;
		}
		const line = applyOne(state, action);
		appliedAnAction = true;
		if (line) {
			say(state, action, line);
		}
	}
	const queueStarts = wanted.sort((a, b) => withinRepository(a.start, b.start)).map(({ candidate }) => candidate);
	return { starts, queueStarts, waits, actions, machine, appliedAnAction, ready };
}

type Print = (line: string) => void;

const sayWithTheIssue =
	(print: Print): Say =>
	(state, action, line) =>
		print(`${state.host.repository}#${action.issue}: ${line}`);

const isUpkeep = ({ state }: Start) => isTheWorkOfAMaintainer(state.read.view);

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
		const live = localRunsHere(runsRoot).filter((local) => local.processAlive);
		const operatorSlots = readOperatorSlots(runsRoot);
		const noStartOnThisMachine = outage.pausedAt(now()) || drainsIn(runsRoot) || operatorPausedIn(runsRoot);
		if (
			operatorSlots === null ||
			live.length >= (operatorSlots ?? settings.machine.mostRunsAtOneTime) ||
			noStartOnThisMachine ||
			hasSpace?.() === false
		) {
			return applied;
		}
		const aMaintainerWorksHere = live.some(({ facts }) => roleOfALocalRun(facts) === ROLE_THAT_CHANGES_THE_GUIDES);
		if (isUpkeep(start) && aMaintainerWorksHere) {
			continue;
		}
		say(start.state, start.action, applyOne(start.state, start.action));
		if (cursor) {
			cursor.lastOrder = start.order;
		}
		applied += 1;
	}
	return applied;
}

type OfARepository = {
	readonly plan?: PlanRepository;
	readonly starts: readonly Start[];
	readonly queueStarts: readonly Start[];
	readonly waits: readonly { readonly issue: number; readonly reason: string }[];
	readonly activity: ActivityOfATick;
	readonly base?: ArtifactBase | undefined;
	readonly ready?: readonly Ready[];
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
	const repository = { host: here, order, runsHere, nearby, landingOnly: reads.landingOnly };
	const { starts, queueStarts, waits, appliedAnAction, actions, ready } = decideAndAct(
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
	const plan = planInputOf(host, order, reads, runsHere, settings.machine.places, actions);
	return {
		starts,
		queueStarts,
		waits,
		plan,
		ready,
		activity: active ? "active" : "idle",
		base: artifactBaseOf(nearby.poll),
	};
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
) {
	const hostOfThisMachine = repositories
		.map((repository) => hosts.get(repository))
		.find((host) => typeof host === "object");
	const pauseIsOver = hostOfThisMachine?.outage.lineWhenThePauseIsOver(hostOfThisMachine.now());
	if (pauseIsOver) {
		print(pauseIsOver);
	}
	const timeForBases = { leftMs: MOST_MS_FOR_THE_BASES_OF_A_TICK };
	const ofEachRepository = repositories.map((repository, order): OfARepository => {
		const host = hosts.get(repository);
		if (typeof host !== "object") {
			print(`${repository}: skipped in this tick: ${host ?? "it has no writer"}`);
			return NOT_READ;
		}
		try {
			return tickOfARepository(
				{ host: { ...host, timeForBases }, order },
				memory,
				settings,
				{ print, sayNotARun },
				send,
				inventory,
			);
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
	publishQueue?.(
		queueOfTick({
			repositories: repositories.filter((_, index) => ofEachRepository[index] !== NOT_READ),
			waits: ofEachRepository.flatMap((each, index) =>
				each.waits.map((wait) => ({ repository: repositories[index] ?? "", number: wait.issue, reason: wait.reason })),
			),
			held: heldForQueue(hostOfThisMachine, repositories, hosts, started),
			observedAt: hostOfThisMachine?.now() ?? Date.now(),
			candidates: ofEachRepository.flatMap((each) => each.queueStarts),
			starts,
			started,
			cursorBeforeStarts,
			cursorAfterStarts: memory.lastOrder,
			planInputs: ofEachRepository.flatMap((each) => each.plan ?? []),
			runningStarts: runningStartsIn(hostOfThisMachine, started),
		}),
	);
	const idle = started === 0 && ofEachRepository.every((each) => each.activity === "idle");
	const bases = new Map<string, ArtifactBase>();
	const batches = new Map<string, { base: ArtifactBase; ready: readonly Ready[] }>();
	for (const [index, repository] of repositories.entries()) {
		const { base, ready } = ofEachRepository[index] ?? NOT_READ;
		if (base && ready?.length) {
			batches.set(repository, { base, ready });
		}
		if (base && settings.baseArtifacts?.[repository.toLowerCase()]) {
			bases.set(repository, base);
		}
	}
	return { activity: idle ? "idle" : "active", read, bases, batches } as const;
}
