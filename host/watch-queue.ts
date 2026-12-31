import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
