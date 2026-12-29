import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../apps/api.ts";
import { FULL_COMMIT } from "./build.ts";
import type { WatchLock } from "./lock-file.ts";

export const WATCH_BUILD_FILE = ".watch-build.json";

export function watchBuild(lock: string | undefined, text: string | undefined) {
	if (!text || !lock) {
		return undefined;
	}
	const data: unknown = JSON.parse(text);
	if (!isRecord(data) || `${data.pid} ${data.bootTimeMs}\n` !== lock) {
		return undefined;
	}
	if (!Number.isSafeInteger(data.pid) || !Number.isSafeInteger(data.bootTimeMs)) {
		return undefined;
	}
	const commit = typeof data.commit === "string" && FULL_COMMIT.test(data.commit) ? data.commit : null;
	const slots = data.slots;
	return { commit, slots: typeof slots === "number" && Number.isSafeInteger(slots) && slots >= 0 ? slots : undefined };
}

export function setWatchBuild(runsRoot: string, lock: WatchLock, commit: string | undefined, slots?: number): void {
	const file = join(runsRoot, WATCH_BUILD_FILE);
	const { pid, bootTimeMs } = lock;
	if (pid !== process.pid || !lock.held()) {
		return;
	}
	try {
		rmSync(file, { force: true });
		const build = commit && FULL_COMMIT.test(commit) ? commit : undefined;
		if (!build && slots === undefined) {
			return;
		}
		const temporary = `${file}.${randomUUID()}`;
		try {
			const receipt = { pid, bootTimeMs, commit: build, slots };
			writeFileSync(temporary, `${JSON.stringify(receipt)}\n`, { flag: "wx", mode: 0o600 });
			renameSync(temporary, file);
		} finally {
			rmSync(temporary, { force: true });
		}
	} catch {
		return;
	}
}
