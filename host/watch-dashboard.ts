import { createHash, randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hasLabel, NEEDS_OWNER_LABEL } from "../github/names.ts";
import { ISSUE_LABELS_IN_THE_POLL, type Poll } from "../github/poll.ts";
import type { WatchLock } from "./lock-file.ts";
import type { Host } from "./tick-state.ts";
import type { LocksOfThisTick, WatchMemory } from "./watch-reads.ts";

export type DashboardMark = {
	readonly observedAt: number;
	readonly builder: string;
	readonly reviewer: string;
	readonly digest: string;
	readonly idle: boolean;
	readonly noQuestions: boolean;
};

// Only a change signal. No issue content, owner decisions or run records leave Watch.
export function dashboardMark(
	host: Host,
	observedAt: number,
	poll: Poll,
	locks: LocksOfThisTick,
): DashboardMark | undefined {
	if (!poll.repositoryId || locks.bad.size || poll.issues.some((i) => i.labels.length >= ISSUE_LABELS_IN_THE_POLL)) {
		return undefined;
	}
	const hash = createHash("sha256");
	hash.update(JSON.stringify([host.repository, poll.repositoryId, host.taskOwnerId]));
	for (const issue of poll.issues) {
		hash.update(JSON.stringify([issue.number, issue.change, issue.graph]));
	}
	for (const pull of poll.pullRequests) {
		hash.update(JSON.stringify([pull.number, pull.change, pull.branch, pull.branchTip]));
	}
	for (const [number, lock] of locks.ofARun) {
		hash.update(JSON.stringify([number, lock.sha]));
	}
	return {
		observedAt,
		builder: host.markAuthor,
		reviewer: host.reviewerLogin ?? "",
		digest: hash.digest("hex"),
		idle: locks.ofARun.size === 0 && !poll.pullRequests.some((pull) => pull.branch.startsWith("run/")),
		noQuestions: !poll.issues.some((i) => hasLabel(i.labels, NEEDS_OWNER_LABEL)),
	};
}

export function publishDashboard(root: string, lock: WatchLock, memory: WatchMemory) {
	const file = join(root, ".watch-dashboard.json");
	try {
		if (!lock.held()) {
			return;
		}
		const repositories = Object.fromEntries([...memory].map(([name, entry]) => [name, entry.dashboard]));
		const content = JSON.stringify({ version: 1, pid: lock.pid, bootTimeMs: lock.bootTimeMs, repositories });
		if (Buffer.byteLength(content) > 65536) {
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
		// A dashboard reader can fall back to GitHub. Never interrupt scheduling.
	}
}
