import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type PlanEntry, type PlanRepository, projectPlan } from "../loop/plan.ts";
import { queueRounds } from "../loop/start.ts";
import type { Action } from "../loop/world.ts";
import type { WatchLock } from "./lock-file.ts";

export type WatchQueue = {
	readonly observedAt: number;
	readonly repositories: readonly string[];
	readonly next: readonly {
		readonly repository: string;
		readonly number: number;
		readonly kind: "build" | "review" | "fix";
	}[];
	readonly waits: readonly { readonly repository: string; readonly number: number; readonly reason: string }[];
	readonly held?: "paused" | "draining" | "outage";
	readonly plan?: readonly PlanEntry[];
};

type QueuedStart = {
	readonly order: number;
	readonly oldestUnseen: number;
	readonly action: Extract<Action, { kind: "claim-and-start" }>;
};

type StartInARepository = QueuedStart & {
	readonly state: { readonly host: { readonly repository: string } };
};

function kindOf({ action }: QueuedStart): "build" | "review" | "fix" {
	if (action.review) {
		return "review";
	}
	if (action.fix) {
		return "fix";
	}
	return "build";
}

const keyOf = (start: StartInARepository) => `${start.state.host.repository}#${start.action.issue}`;

type QueueOfATick = Pick<WatchQueue, "repositories" | "waits" | "observedAt"> & {
	readonly held: WatchQueue["held"] | undefined;
	readonly starts: readonly StartInARepository[];
	readonly candidates: readonly StartInARepository[];
	readonly started: number;
	readonly cursorBeforeStarts: number | undefined;
	readonly cursorAfterStarts: number | undefined;
	readonly planInputs: readonly PlanRepository[];
	readonly runningStarts: ReadonlySet<string>;
};

export function queueOfTick(tick: QueueOfATick): WatchQueue {
	const {
		starts,
		candidates,
		started,
		cursorBeforeStarts,
		cursorAfterStarts,
		held,
		planInputs,
		runningStarts,
		...rest
	} = tick;
	const actuallyStarted = new Set(queueRounds(starts, cursorBeforeStarts).slice(0, started).map(keyOf));
	const next = queueRounds(
		candidates.filter((candidate) => !actuallyStarted.has(keyOf(candidate))),
		cursorAfterStarts,
	).map((start) => ({
		repository: start.state.host.repository,
		number: start.action.issue,
		kind: kindOf(start),
	}));
	return {
		...rest,
		next,
		plan: projectPlan(planInputs, next, runningStarts, cursorAfterStarts),
		...(held ? { held } : {}),
	};
}

const MAX_QUEUE_BYTES = 65536;
const MAX_REASON_LENGTH = 500;

function trimTail<T>(entries: readonly T[], bytes: number): [readonly T[], number] {
	let end = entries.length;
	while (bytes > MAX_QUEUE_BYTES && end > 0) {
		end -= 1;
		bytes -= Buffer.byteLength(JSON.stringify(entries[end])) + Number(end > 0);
	}
	return [end === entries.length ? entries : entries.slice(0, end), bytes];
}

export function publishWatchQueue(root: string, lock: WatchLock, queue: WatchQueue, freshForMs: number) {
	const file = join(root, ".watch-queue.json");
	try {
		if (!lock.held()) {
			return;
		}
		const base = {
			version: 1,
			pid: lock.pid,
			bootTimeMs: lock.bootTimeMs,
			observedAt: queue.observedAt,
			freshForMs,
			...(queue.held ? { held: queue.held } : {}),
			repositories: queue.repositories,
			next: queue.next,
			waits: queue.waits.map((wait) => ({ ...wait, reason: wait.reason.slice(0, MAX_REASON_LENGTH) })),
			...(queue.plan ? { plan: queue.plan } : {}),
		};
		let content = JSON.stringify(base);
		const bytes = Buffer.byteLength(content);
		if (bytes > MAX_QUEUE_BYTES) {
			const [plan, withoutPlanTail] = trimTail(base.plan ?? [], bytes);
			const [waits, withoutWaitTail] = trimTail(base.waits, withoutPlanTail);
			const [next, remaining] = trimTail(base.next, withoutWaitTail);
			if (remaining > MAX_QUEUE_BYTES) {
				return;
			}
			content = JSON.stringify({ ...base, next, waits, ...(base.plan ? { plan } : {}) });
		}
		const temporary = `${file}.${randomUUID()}`;
		try {
			writeFileSync(temporary, content, { flag: "wx", mode: 0o600 });
			renameSync(temporary, file);
		} finally {
			rmSync(temporary, { force: true });
		}
	} catch {
		return;
	}
}
