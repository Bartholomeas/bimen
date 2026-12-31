import { queueRounds, type WantsAStart, withinRepository } from "./start.ts";

type IssueKey = { readonly repository: string; readonly number: number };
export type OutsideReason = "unmarked" | "elsewhere" | "owner" | "stopped" | "blocked" | "loop" | "unknown";
export type PlanEntry = IssueKey &
	(
		| { readonly state: "running" | "landing"; readonly wave: 0 }
		| { readonly state: "queued" | "planned"; readonly wave: number; readonly position: number }
		| { readonly state: "outside"; readonly reason: OutsideReason }
	);

export type PlanIssue = {
	readonly action: Pick<WantsAStart, "issue" | "attempt" | "review" | "fix" | "oldestUnseen">;
	readonly oldestUnseen: number;
	readonly blockers: ReadonlySet<number>;
	/** A live run or gate wait: "landing" is finished work that still waits for its merge. */
	readonly inFlight: "running" | "landing" | undefined;
	readonly outside: OutsideReason | undefined;
};

export type PlanRepository = {
	readonly repository: string;
	readonly order: number;
	readonly issues: readonly PlanIssue[];
};

export const planKey = ({ repository, number }: IssueKey) => `${repository}#${number}`;

type Node = {
	readonly issue: PlanIssue;
	readonly follows: Node[];
	readonly active: "running" | "landing" | undefined;
	remaining: number;
	wave: number;
	outside: OutsideReason | undefined;
};

function nodesOf({ repository, issues }: PlanRepository, queued: ReadonlySet<string>, started: ReadonlySet<string>) {
	const nodes = new Map<number, Node>();
	for (const issue of issues) {
		const number = issue.action.issue;
		const key = planKey({ repository, number });
		const next = queued.has(key);
		const inFlight = started.has(key) ? "running" : issue.inFlight;
		const active = next ? undefined : inFlight;
		nodes.set(number, {
			issue,
			follows: [],
			remaining: 0,
			active,
			wave: active ? 0 : 1,
			outside: active || next ? undefined : issue.outside,
		});
	}
	return nodes;
}

function linkBlockers(node: Node, nodes: ReadonlyMap<number, Node>) {
	if (node.wave === 0 || node.outside) {
		return;
	}
	for (const number of node.issue.blockers) {
		if (!nodes.has(number)) {
			node.outside = "unknown";
			return;
		}
	}
	for (const number of node.issue.blockers) {
		nodes.get(number)?.follows.push(node);
	}
	node.remaining = node.issue.blockers.size;
}

function wavesOf(nodes: ReadonlyMap<number, Node>) {
	const ready: Node[] = [];
	for (const node of nodes.values()) {
		linkBlockers(node, nodes);
		if (node.remaining === 0) {
			ready.push(node);
		}
	}
	for (const before of ready) {
		for (const after of before.follows) {
			after.remaining -= 1;
			if (!after.outside) {
				after.wave = Math.max(after.wave, before.wave + 1);
				if (before.outside) {
					after.outside = "blocked";
				}
			}
			if (after.remaining === 0) {
				ready.push(after);
			}
		}
	}
}

function classify(repositories: readonly PlanRepository[], queued: ReadonlySet<string>, started: ReadonlySet<string>) {
	const active: PlanEntry[] = [];
	const outside: (IssueKey & { state: "outside"; reason: OutsideReason })[] = [];
	const waiting = new Map<string, { wave: number; order: number }>();
	const forecast: (IssueKey & { action: PlanIssue["action"]; oldestUnseen: number; wave: number; order: number })[] =
		[];
	for (const repo of repositories) {
		const { repository, order } = repo;
		const nodes = nodesOf(repo, queued, started);
		wavesOf(nodes);
		for (const [number, node] of nodes) {
			const key = { repository, number };
			const reason = node.remaining > 0 ? "loop" : node.outside;
			const id = planKey(key);
			if (queued.has(id)) {
				waiting.set(id, { wave: reason ? 1 : node.wave, order });
			} else if (node.active) {
				active.push({ ...key, state: node.active, wave: 0 });
			} else if (reason) {
				outside.push({ ...key, state: "outside", reason });
			} else {
				const { action, oldestUnseen } = node.issue;
				forecast.push({ action, oldestUnseen, ...key, order, wave: node.wave });
			}
		}
	}
	return { active, outside, waiting, forecast };
}

export function projectPlan(
	repositories: readonly PlanRepository[],
	next: readonly IssueKey[],
	started: ReadonlySet<string>,
	cursor: number | undefined,
): PlanEntry[] {
	const queued = new Set(next.map(planKey));
	const { active: plan, outside, waiting, forecast } = classify(repositories, queued, started);
	let position = 0;
	for (const key of next) {
		const start = waiting.get(planKey(key));
		if (start) {
			cursor = start.order;
			plan.push({
				repository: key.repository,
				number: key.number,
				state: "queued",
				wave: start.wave,
				position: ++position,
			});
		}
	}
	const waves = Map.groupBy(forecast, (entry) => entry.wave);
	for (const [wave, work] of [...waves].sort(([a], [b]) => a - b)) {
		work.sort((a, b) => withinRepository(a.action, b.action));
		for (const { repository, number, order } of queueRounds(work, cursor)) {
			plan.push({ repository, number, state: "planned", wave, position: ++position });
			cursor = order;
		}
	}
	return plan.concat(outside.sort((a, b) => a.repository.localeCompare(b.repository) || a.number - b.number));
}
