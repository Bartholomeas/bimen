import { createHash, hash as fingerprint, randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hasLabel, NEEDS_OWNER_LABEL } from "../github/names.ts";
import type { Poll } from "../github/poll.ts";
import { ISSUE_LABELS_IN_THE_POLL } from "../github/spec-graph.ts";
import type { WatchLock } from "./lock-file.ts";
import type { Host } from "./tick-state.ts";
import type { LocksOfThisTick } from "./watch-locks.ts";
import type { WatchMemory } from "./watch-reads.ts";

export type DashboardMark = {
	readonly observedAt: number;
	readonly builder: string;
	readonly reviewer: string;
	readonly digest: string;
	readonly changes?: { readonly issues: Record<string, string>; readonly pulls: Record<string, string> };
	readonly idle: boolean;
	readonly noQuestions: boolean;
};

const MAX_DASHBOARD_BYTES = 65536;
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
	const issues: Record<string, string> = {};
	const pulls: Record<string, string> = {};
	hash.update(JSON.stringify([host.repository, poll.repositoryId, host.taskOwnerId]));
	for (const issue of poll.issues) {
		hash.update(JSON.stringify([issue.number, issue.change, issue.graph]));
		const lock = locks.ofARun.get(issue.number);
		issues[issue.number] = fingerprint("sha256", JSON.stringify([issue.change, issue.graph, lock?.sha]));
	}
	for (const pull of poll.pullRequests) {
		const row = JSON.stringify([pull.number, pull.change, pull.branch, pull.branchTip]);
		hash.update(row);
		pulls[pull.number] = fingerprint("sha256", row);
	}
	for (const [number, lock] of locks.ofARun) {
		hash.update(JSON.stringify([number, lock.sha]));
	}
	return {
		observedAt,
		builder: host.markAuthor,
		reviewer: host.reviewerLogin ?? "",
		digest: hash.digest("hex"),
		changes: { issues, pulls },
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
		const feed = { version: 1, pid: lock.pid, bootTimeMs: lock.bootTimeMs, repositories };
		let content = JSON.stringify(feed);
		if (Buffer.byteLength(content) > MAX_DASHBOARD_BYTES) {
			content = JSON.stringify(feed, (key, value) => (key === "changes" ? undefined : value));
			if (Buffer.byteLength(content) > MAX_DASHBOARD_BYTES) {
				return;
			}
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
