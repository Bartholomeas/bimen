import { randomUUID } from "node:crypto";
import {
	linkSync,
	lstatSync,
	lutimesSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { bootTimeMs, holderOf, sameBoot, WATCH_LOCK_FILE, watchGeneration } from "../extension/watch-lock.ts";
import { COMMAND_NAME } from "./command-name.ts";
import { codeOf, messageOf } from "./error-facts.ts";
import { pinnedPrivateEntry } from "./private-inventory.ts";
import { processAlive, processPresence, processStartedAt } from "./process.ts";

type LockFile = { readonly release: () => void };

export { bootTimeMs, sameBoot, WATCH_LOCK_FILE };
export const lockLineOf = (pid: number, boot = bootTimeMs()) => `${pid} ${boot}\n`;

function liveHolderOf(file: string): number | undefined {
	const pid = holderOf(file);
	return pid !== undefined && processAlive(pid) ? pid : undefined;
}

export function liveWatchOf(runsRoot: string) {
	try {
		const entry = watchEntry(join(runsRoot, WATCH_LOCK_FILE));
		const match = /^([1-9]\d*)(?: ([1-9]\d*))?\n$/.exec(entry?.text ?? "");
		const pid = Number(match?.[1]);
		return Number.isSafeInteger(pid) &&
			pid <= 2_147_483_647 &&
			(!match?.[2] || sameBoot(Number(match[2]))) &&
			processPresence(pid) === "live"
			? pid
			: undefined;
	} catch {
		return undefined;
	}
}

const lockOf = (file: string, held: () => boolean): LockFile => ({
	release: () => {
		if (held()) {
			rmSync(file, { force: true });
		}
	},
});

const EXACT = { bigint: true } as const;

function watchEntry(file: string) {
	const info = lstatSync(file, { ...EXACT, throwIfNoEntry: false });
	if (!info) {
		return undefined;
	}
	if (!info.isFile() || info.nlink !== 1n || info.uid !== BigInt(process.getuid?.() ?? -1) || info.size > 64n) {
		throw Error("unsafe-watch-lock");
	}
	let text = "";
	pinnedPrivateEntry(file, info, (fd) => {
		text = readFileSync(fd, "utf8");
	});
	return { info, text };
}

const sameInode = (a: { dev: bigint; ino: bigint }, b: { dev: bigint; ino: bigint }) =>
	a.dev === b.dev && a.ino === b.ino;

function watchOwnerIsGone({ text }: NonNullable<ReturnType<typeof watchEntry>>) {
	const match = /^([1-9]\d*)(?: ([1-9]\d*))?\n$/.exec(text);
	const pid = Number(match?.[1]);
	const boot = Number(match?.[2]);
	return (
		Number.isSafeInteger(pid) &&
		pid <= 2_147_483_647 &&
		(!match?.[2] || Number.isSafeInteger(boot)) &&
		((boot < bootTimeMs() && !sameBoot(boot)) || processPresence(pid) === "gone")
	);
}

export type WatchLock = LockFile & {
	readonly pid: number;
	readonly bootTimeMs: number;
	readonly held: () => boolean;
};

export function takeWatchLock(runsRoot: string, pid = process.pid, makeRoot = true): WatchLock | string {
	const file = join(runsRoot, WATCH_LOCK_FILE);
	const gate = `${file}.acquiring`;
	const refusal = `Another ${COMMAND_NAME} watch or an unverifiable lock holds ${runsRoot}.`;
	try {
		if (makeRoot) {
			mkdirSync(runsRoot, { recursive: true });
		}
		const boot = bootTimeMs();
		const line = lockLineOf(pid, boot);
		const started = processStartedAt(pid);
		if (started === undefined || !doneUnless("EEXIST", () => mkdirSync(gate, { mode: 0o700 }))) {
			return refusal;
		}
		const gateInfo = lstatSync(gate, EXACT);
		try {
			const prior = watchEntry(file);
			if (prior) {
				if (!watchOwnerIsGone(prior)) {
					const owner = liveWatchOf(runsRoot);
					return owner
						? `Another ${COMMAND_NAME} watch (process ${owner}) runs on ${runsRoot}, so this one does not start.`
						: refusal;
				}
				const current = lstatSync(file, EXACT);
				if (!sameInode(prior.info, current) || prior.info.ctimeNs !== current.ctimeNs) {
					return refusal;
				}
				rmSync(file);
			}
			if (!createWhole(file, line)) {
				return refusal;
			}
			const owned = watchEntry(file);
			if (!owned || owned.text !== line) {
				return refusal;
			}
			const held = () => {
				try {
					const current = watchEntry(file);
					return (
						current !== undefined &&
						sameInode(owned.info, current.info) &&
						owned.info.birthtimeNs === current.info.birthtimeNs &&
						current.text === line &&
						sameBoot(boot) &&
						(pid === process.pid || processStartedAt(pid) === started)
					);
				} catch {
					return false;
				}
			};
			return { pid, bootTimeMs: boot, held, ...lockOf(file, held) };
		} finally {
			const current = lstatSync(gate, { ...EXACT, throwIfNoEntry: false });
			if (current && sameInode(current, gateInfo)) {
				rmdirSync(gate);
			}
		}
	} catch {
		return refusal;
	}
}

const NS_IN_ONE_MS = 1_000_000;

export function advanceWatchGeneration(runsRoot: string) {
	const previous = watchGeneration(runsRoot);
	if (previous?.pid !== process.pid) {
		throw new Error("This process no longer holds the watch lock.");
	}
	const afterPrevious = Math.ceil(Number(previous.modifiedNs) / NS_IN_ONE_MS) + 1;
	const next = new Date(Math.max(Date.now(), afterPrevious));
	lutimesSync(join(runsRoot, WATCH_LOCK_FILE), next, next);
	const current = watchGeneration(runsRoot);
	if (current?.pid !== process.pid || current.modifiedNs <= previous.modifiedNs) {
		throw new Error("Could not advance the watch lock to expire the previous work indexes.");
	}
}

const MS_IN_A_SECOND = 1000;
export const MOST_WAIT_FOR_THE_LOCK_OF_A_LOCAL_COPY_MS = 120_000;
const PAUSE_BETWEEN_TWO_TRIES_MS = 50;

export const lockFileOfTheLocalCopy = (folder: string) => `${folder}.lock`;

function doneUnless(codeOfTheOtherEnd: string, act: () => void): boolean {
	try {
		act();
		return true;
	} catch (error) {
		if (codeOf(error) === codeOfTheOtherEnd) {
			return false;
		}
		throw error;
	}
}

function createWhole(file: string, line: string): boolean {
	const underAnotherName = `${file}.${randomUUID()}.whole`;
	writeFileSync(underAnotherName, line, { flag: "wx" });
	try {
		return doneUnless("EEXIST", () => linkSync(underAnotherName, file));
	} finally {
		rmSync(underAnotherName, { force: true });
	}
}

function removeTheLockOfADeadHolder(file: string, pid: number): void {
	const taken = `${file}.${pid}.taken`;
	if (!doneUnless("ENOENT", () => renameSync(file, taken))) {
		return;
	}
	const tookTheNewLockOfALiveProcess = liveHolderOf(taken) !== undefined;
	if (tookTheNewLockOfALiveProcess) {
		doneUnless("EEXIST", () => linkSync(taken, file));
	}
	rmSync(taken, { force: true });
}

function takeOnce(file: string, pid: number): LockFile | undefined {
	if (liveHolderOf(file) === undefined) {
		removeTheLockOfADeadHolder(file, pid);
	}
	if (!createWhole(file, lockLineOf(pid))) {
		return undefined;
	}
	return lockOf(file, () => liveHolderOf(file) === pid);
}

function pauseThisThread(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)), 0, 0, ms);
}

export function waitForTheLockOfTheLocalCopy(folder: string, mostWaitMs: number, pid = process.pid): LockFile | string {
	const file = lockFileOfTheLocalCopy(folder);
	try {
		mkdirSync(dirname(file), { recursive: true });
		const end = performance.now() + mostWaitMs;
		for (;;) {
			const lock = takeOnce(file, pid);
			if (lock !== undefined) {
				return lock;
			}
			if (performance.now() >= end) {
				const holder = liveHolderOf(file);
				const who = holder === undefined ? "another process" : `process ${holder}`;
				return `${who} held its lock ${file} for more than ${mostWaitMs / MS_IN_A_SECOND} s`;
			}
			pauseThisThread(PAUSE_BETWEEN_TWO_TRIES_MS);
		}
	} catch (error) {
		return `its lock ${file} cannot be taken: ${messageOf(error)}`;
	}
}
