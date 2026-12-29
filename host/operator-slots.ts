import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	mkdirSync,
	openSync,
	readSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { codeOf } from "./error-facts.ts";

export const OPERATOR_SLOTS_FILE = ".operator-slots";

export const operatorSlotsFileIn = (runsRoot: string) => join(runsRoot, OPERATOR_SLOTS_FILE);

export function readOperatorSlots(runsRoot: string): number | undefined | null {
	const path = operatorSlotsFileIn(runsRoot);
	let descriptor: number;
	try {
		descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		return codeOf(error) === "ENOENT" ? undefined : null;
	}
	try {
		const stat = fstatSync(descriptor);
		if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || stat.size > 64) {
			return null;
		}
		const bytes = Buffer.alloc(65);
		const count = readSync(descriptor, bytes, 0, bytes.length, 0);
		if (count !== stat.size) {
			return null;
		}
		const text = bytes.subarray(0, count).toString("utf8");
		if (!/^\d+\n?$/.test(text)) {
			return null;
		}
		const slots = Number(text.trim());
		return Number.isSafeInteger(slots) ? slots : null;
	} catch {
		return null;
	} finally {
		closeSync(descriptor);
	}
}

export function writeOperatorSlots(runsRoot: string, slots: number | undefined): void {
	if (slots !== undefined && (!Number.isSafeInteger(slots) || slots < 0)) {
		throw new RangeError("Worker slots must be a nonnegative safe integer.");
	}
	mkdirSync(runsRoot, { recursive: true, mode: 0o700 });
	const target = operatorSlotsFileIn(runsRoot);
	if (slots === undefined) {
		rmSync(target, { force: true });
		return;
	}
	const temporary = join(runsRoot, `${OPERATOR_SLOTS_FILE}.${process.pid}.${randomUUID()}.tmp`);
	try {
		writeFileSync(temporary, `${slots}\n`, { flag: "wx", mode: 0o600 });
		renameSync(temporary, target);
	} finally {
		rmSync(temporary, { force: true });
	}
}
