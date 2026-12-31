import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { queuePriority } from "../loop/start.ts";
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
};

type QueuedStart = {
	readonly order: number;
	readonly oldestUnseen: number;
	readonly action: Extract<Action, { kind: "claim-and-start" }>;
};

type StartInARepository = QueuedStart & {
	readonly state: { readonly host: { readonly repository: string } };
};

export function queueRounds<T extends QueuedStart>(starts: readonly T[], lastOrder?: number) {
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
};

export function queueOfTick(tick: QueueOfATick): WatchQueue {
	const { starts, candidates, started, cursorBeforeStarts, cursorAfterStarts, held, ...rest } = tick;
	const actuallyStarted = new Set(queueRounds(starts, cursorBeforeStarts).slice(0, started).map(keyOf));
	const next = queueRounds(
		candidates.filter((candidate) => !actuallyStarted.has(keyOf(candidate))),
		cursorAfterStarts,
	);
	return {
		...rest,
		next: next.map((start) => ({
			repository: start.state.host.repository,
			number: start.action.issue,
			kind: kindOf(start),
		})),
		...(held ? { held } : {}),
	};
}

const MAX_QUEUE_BYTES = 65536;
const MAX_REASON_LENGTH = 500;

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
		};
		const next = [...base.next];
		const waits = [...base.waits];
		let content = JSON.stringify(base);
		while (Buffer.byteLength(content) > MAX_QUEUE_BYTES && waits.length) {
			waits.pop();
			content = JSON.stringify({ ...base, next, waits });
		}
		while (Buffer.byteLength(content) > MAX_QUEUE_BYTES && next.length) {
			next.pop();
			content = JSON.stringify({ ...base, next, waits });
		}
		if (Buffer.byteLength(content) > MAX_QUEUE_BYTES) {
			return;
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
