import { statSync } from "node:fs";
import { join } from "node:path";
import { RESULT_FILE } from "../extension/record.ts";
import type { LocalRunHere } from "./machine.ts";
import { stopProcessTree } from "./process.ts";

const ENGINE_ENDS_BY_ITSELF_AFTER_ITS_HANDOFF_WITHIN_MS = 5000;

export function engineAfterItsHandoff(local: LocalRunHere, run: string, now: number): string | undefined {
	if (!local.processAlive) {
		return undefined;
	}
	const writtenAt = statSync(join(local.folder.record, RESULT_FILE)).mtimeMs;
	const age = Math.floor(writtenAt) === now ? 0 : now - writtenAt;
	const stillEndingByItself = age >= 0 && age < ENGINE_ENDS_BY_ITSELF_AFTER_ITS_HANDOFF_WITHIN_MS;
	if (stillEndingByItself) {
		return `waits for the engine of ${run} to end by itself: its handoff is ${Math.round(age)} ms old`;
	}
	stopProcessTree(local.facts.pid, "SIGKILL");
	return `stopped the engine of ${run}: its handoff is written, so it publishes once the process is gone`;
}
