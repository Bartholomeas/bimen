import { opendirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { sep } from "node:path";
import { codeOf, messageOf } from "./error-facts.ts";
import { type Answer, execOf, firstLineOf, isATimeOut } from "./exec.ts";

const STATE_OF_AN_ENDED_PROCESS_THAT_ITS_PARENT_DID_NOT_COLLECT = "Z";
const SIGNAL_THAT_ONLY_ASKS_IF_A_PROCESS_TAKES_SIGNALS = 0;

export function processPresence(pid: number) {
	try {
		process.kill(pid, SIGNAL_THAT_ONLY_ASKS_IF_A_PROCESS_TAKES_SIGNALS);
		return "live";
	} catch (error) {
		const code = codeOf(error);
		if (code === "ESRCH") {
			return "gone";
		}
		return code === "EPERM" ? "denied" : "unknown";
	}
}

export function processAlive(pid: number): boolean {
	const presence = processPresence(pid);
	return presence === "live" || presence === "denied";
}

const MOST_MS_TO_READ_PROCESS_START = 2000;
const PID_AND_START = /^(\d+) +([A-Z][a-z]{2}) ([A-Z][a-z]{2}) +(\d{1,2}) (\d{2}:\d{2}:\d{2}) (\d{4})$/;

export function processStartedAt(pid: number): number | undefined {
	if (process.platform !== "darwin" && process.platform !== "linux") {
		return undefined;
	}
	try {
		const answer = execOf("/bin/ps")({
			argv: ["-p", String(pid), "-o", "pid=", "-o", "lstart="],
			environment: { LC_ALL: "C", TZ: "UTC" },
			timeoutMs: MOST_MS_TO_READ_PROCESS_START,
		});
		const [, listed, weekday, month, day, time, year] = PID_AND_START.exec(answer.stdout.trim()) ?? [];
		if (answer.status !== 0 || answer.stderr || listed !== String(pid) || !day) {
			return undefined;
		}
		const utc = `${weekday}, ${day.padStart(2, "0")} ${month} ${year} ${time} GMT`;
		const date = new Date(utc);
		return date.toUTCString() === utc && date.getTime() <= Date.now() ? date.getTime() : undefined;
	} catch {
		return undefined;
	}
}

function signalUnlessGone(target: number, signal: NodeJS.Signals | 0): unknown {
	try {
		process.kill(target, signal);
		return undefined;
	} catch (error) {
		return codeOf(error) === "ESRCH" ? undefined : error;
	}
}

export function stopProcessTree(pid: number, signal: NodeJS.Signals = "SIGTERM"): void {
	const refusedForTheGroup = signalUnlessGone(-pid, signal);
	if (refusedForTheGroup === undefined) {
		return;
	}
	const groupOfAnEndedProcessThatNodeDidNotCollectYet =
		codeOf(refusedForTheGroup) === "EPERM" && signalUnlessGone(pid, signal) === undefined;
	if (!groupOfAnEndedProcessThatNodeDidNotCollectYet) {
		throw refusedForTheGroup;
	}
}

function stateInTheProcessFolderOfLinux(pid: number): string | undefined {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat
			.slice(stat.lastIndexOf(")") + 1)
			.trim()
			.charAt(0);
	} catch {
		return undefined;
	}
}

export function endedAndItsParentDidNotCollectIt(pid: number): boolean {
	const state = stateInTheProcessFolderOfLinux(pid);
	if (state !== undefined) {
		return state === STATE_OF_AN_ENDED_PROCESS_THAT_ITS_PARENT_DID_NOT_COLLECT;
	}
	const refusedForTheGroup = signalUnlessGone(-pid, SIGNAL_THAT_ONLY_ASKS_IF_A_PROCESS_TAKES_SIGNALS);
	return processAlive(pid) && codeOf(refusedForTheGroup) === "EPERM";
}

export type ProcessOfTheUser = { readonly pid: number; readonly name: string; readonly folder: string };
type ListOfProcesses =
	| { readonly processes: readonly ProcessOfTheUser[]; readonly whyNot?: undefined }
	| { readonly whyNot: string; readonly processes?: undefined };

const MOST_MS_TO_LIST_THE_PROCESSES = 10_000;
const MOST_PROCESS_ENTRIES = 100_000;
const LSOF = "/usr/sbin/lsof";
const FIELDS_OF_LSOF = ["-a", "-d", "cwd", "-w", "+c", "0", "-F0pcn"] as const;
const FOLDER_OF_THE_PROCESSES = "/proc";
const NAME_OF_A_PROCESS_FOLDER = /^\d+$/;
const LEADING_LINE_BREAKS = /^\n+/;

export function processesInTheOutputOfLsof(output: string): ProcessOfTheUser[] {
	const found: ProcessOfTheUser[] = [];
	let pid: number | undefined;
	let name = "";
	for (const field of output.split("\0").map((each) => each.replace(LEADING_LINE_BREAKS, ""))) {
		const [key, value] = [field.slice(0, 1), field.slice(1)];
		if (key === "p") {
			pid = Number(value);
			name = "";
		} else if (key === "c") {
			name = value;
		} else if (key === "n" && pid !== undefined && Number.isInteger(pid)) {
			found.push({ pid, name, folder: value });
		}
	}
	return found;
}

function withLsof(uid: number): ListOfProcesses {
	let answer: Answer;
	try {
		answer = execOf(LSOF)({
			argv: [...FIELDS_OF_LSOF, "-u", String(uid)],
			timeoutMs: MOST_MS_TO_LIST_THE_PROCESSES,
		});
	} catch (error) {
		if (!isATimeOut(error)) {
			throw error;
		}
		return { whyNot: `${LSOF} took more than ${MOST_MS_TO_LIST_THE_PROCESSES / 1000} s` };
	}
	if (answer.status !== 0) {
		return { whyNot: `${LSOF} failed (exit ${answer.status}): ${firstLineOf(answer.stderr)}` };
	}
	return { processes: processesInTheOutputOfLsof(answer.stdout) };
}

function oneProcessInProc(name: string, uid: number): ProcessOfTheUser | undefined {
	const folder = `${FOLDER_OF_THE_PROCESSES}/${name}`;
	try {
		if (statSync(folder).uid !== uid) {
			return undefined;
		}
		const command = readFileSync(`${folder}/comm`, "utf8").trim();
		return { pid: Number(name), name: command, folder: readlinkSync(`${folder}/cwd`) };
	} catch {
		return undefined;
	}
}

function withProc(uid: number, now: () => number): ListOfProcesses {
	const startedAt = now();
	let left = MOST_PROCESS_ENTRIES;
	const processes: ProcessOfTheUser[] = [];
	try {
		const dir = opendirSync(FOLDER_OF_THE_PROCESSES);
		try {
			for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
				if (--left < 0 || now() - startedAt > MOST_MS_TO_LIST_THE_PROCESSES) {
					return { whyNot: `${FOLDER_OF_THE_PROCESSES} exceeded its process inventory limits` };
				}
				if (NAME_OF_A_PROCESS_FOLDER.test(entry.name)) {
					const found = oneProcessInProc(entry.name, uid);
					if (found) {
						processes.push(found);
					}
				}
			}
		} finally {
			dir.closeSync();
		}
		return { processes };
	} catch (error) {
		return { whyNot: `${FOLDER_OF_THE_PROCESSES} cannot be read: ${messageOf(error)}` };
	}
}

export function processesOfTheUser(platform: string = process.platform, now = Date.now): ListOfProcesses {
	const uid = process.getuid?.();
	if (uid === undefined) {
		return { whyNot: `this platform (${platform}) has no user id` };
	}
	if (platform === "darwin") {
		return withLsof(uid);
	}
	if (platform === "linux") {
		return withProc(uid, now);
	}
	return { whyNot: `this platform (${platform}) has no list of processes in Limen` };
}

export type PartsToEndProcesses = {
	readonly list: () => ListOfProcesses;
	readonly kill: (pid: number) => boolean;
};

const MOST_NAMES_IN_THE_LINE = 3;
const FIRST_PROCESS_OF_THE_SYSTEM = 1;

function killNow(pid: number): boolean {
	try {
		process.kill(pid, "SIGKILL");
		return true;
	} catch {
		return false;
	}
}

const REAL_PARTS: PartsToEndProcesses = { list: () => processesOfTheUser(), kill: killNow };

const isInTheFolder = (folder: string, root: string) => folder === root || folder.startsWith(`${root}${sep}`);

type WorkPresence = "gone" | "live" | "unknown";
const DECIMAL = /^[1-9]\d*$/;
const NO_PATH_FILE_TYPES = /^(?:CHAN|FIFO|IPv4|IPv6|KQUEUE|NEXUS|NPOLICY|PIPE|rte|systm|unix)$/;
const LINUX_NON_PATH = /^(?:(?:socket|pipe):\[\d+\]|anon_inode:.+)$/;

function usesWork(path: string, work: string) {
	return isInTheFolder(path.endsWith(" (deleted)") ? path.slice(0, -" (deleted)".length) : path, work);
}

function darwinCensus(uid: number, enough: () => boolean) {
	// lsof doesn't report processes it couldn't inspect. Compare its cwd coverage
	// with an independent census of the same effective UID before treating
	// missing output as proof.
	const census = execOf("/bin/ps")({
		argv: ["-ax", "-o", "uid=", "-o", "pid=", "-o", "state="],
		environment: { LC_ALL: "C" },
		inheritEnvironment: false,
		timeoutMs: MOST_MS_TO_READ_PROCESS_START,
	});
	if (census.status !== 0 || census.stderr || !enough()) {
		return undefined;
	}
	const awaiting = new Set<number>();
	for (const line of census.stdout.trim().split("\n")) {
		const match = /^\s*(\d+)\s+([1-9]\d*)\s+([A-Za-z][!-~]*)\s*$/.exec(line);
		if (!match || !enough()) {
			return undefined;
		}
		if (Number(match[1]) === uid && !match[3]?.startsWith("Z")) {
			awaiting.add(Number(match[2]));
		}
	}
	return awaiting;
}

function darwinFile(fields: string[]) {
	const [head, type, name] = fields;
	if (fields.length !== 3 || !head?.startsWith("f") || !type?.startsWith("t") || !name?.startsWith("n")) {
		return undefined;
	}
	return { cwd: head === "fcwd", type: type.slice(1), path: name.slice(1) };
}

function darwinPid(fields: string[]) {
	const head = fields[0];
	return fields.length === 1 && head?.startsWith("p") && DECIMAL.test(head.slice(1))
		? Number(head.slice(1))
		: undefined;
}

function missingCwd(pid: number | undefined, gotCwd: boolean) {
	return pid !== undefined && !gotCwd && processPresence(pid) !== "gone";
}

function invalidDarwinPath(file: NonNullable<ReturnType<typeof darwinFile>>, gotCwd: boolean) {
	const absolute = file.path.startsWith("/");
	return file.cwd ? gotCwd || file.type !== "DIR" || !absolute : !absolute && !NO_PATH_FILE_TYPES.test(file.type);
}

function insideWorkPath(path: string, work: string) {
	return path.startsWith("/") && usesWork(path, work);
}

function allProcessesGone(pids: Iterable<number>, enough: () => boolean) {
	for (const pid of pids) {
		if (!enough() || processPresence(pid) !== "gone") {
			return false;
		}
	}
	return true;
}

function darwinDescriptors(
	output: string,
	work: string,
	awaiting: Set<number>,
	enough: () => boolean,
): WorkPresence | "incomplete" {
	let pid: number | undefined;
	let gotCwd = false;
	let incomplete = false;
	const seen = new Set<number>();
	for (const record of output.slice(0, -2).split("\0\n")) {
		if (!enough() || record.includes("\uFFFD")) {
			return "unknown";
		}
		const fields = record.split("\0");
		const next = darwinPid(fields);
		if (next !== undefined) {
			incomplete ||= missingCwd(pid, gotCwd);
			pid = next;
			if (!Number.isSafeInteger(pid) || seen.has(pid)) {
				return "unknown";
			}
			seen.add(pid);
			gotCwd = false;
			continue;
		}
		const file = darwinFile(fields);
		if (pid === undefined || !file) {
			incomplete = true;
			continue;
		}
		const { path, cwd } = file;
		if (insideWorkPath(path, work)) {
			return "live";
		}
		incomplete ||= invalidDarwinPath(file, gotCwd);
		if (cwd) {
			gotCwd = true;
			awaiting.delete(pid);
		}
	}
	if (incomplete || pid === undefined || missingCwd(pid, gotCwd)) {
		return "incomplete";
	}
	return allProcessesGone(awaiting, enough) ? "gone" : "unknown";
}

function darwinSnapshot(work: string, uid: number, enough: () => boolean): WorkPresence | "incomplete" {
	const awaiting = darwinCensus(uid, enough);
	if (!awaiting) {
		return "unknown";
	}
	const answer = execOf(LSOF)({
		argv: ["-nP", "-a", "-u", String(uid), "-F0pftn"],
		environment: { LC_ALL: "C" },
		inheritEnvironment: false,
		timeoutMs: MOST_MS_TO_READ_PROCESS_START,
	});
	if (answer.status !== 0 || answer.stderr || !answer.stdout.endsWith("\0\n") || !enough()) {
		return "unknown";
	}
	return darwinDescriptors(answer.stdout, work, awaiting, enough);
}

function withDarwinDescriptors(work: string, uid: number, enough: () => boolean): WorkPresence {
	const snapshot = darwinSnapshot(work, uid, enough);
	if (snapshot !== "incomplete") {
		return snapshot;
	}
	// A descriptor can disappear while lsof names it. Require a fresh, complete census.
	const observed = darwinSnapshot(work, uid, enough);
	return observed === "incomplete" ? "unknown" : observed;
}

function linuxProcessStat(folder: string) {
	const stat = readFileSync(`${folder}/stat`, "utf8");
	const fields = stat
		.slice(stat.lastIndexOf(")") + 1)
		.trim()
		.split(" ");
	const start = fields[19];
	if (!start || !/^\d+$/.test(start) || !/^[A-Za-z]$/.test(fields[0] ?? "")) {
		throw Error("Unrecognized Linux process");
	}
	return { start, state: fields[0] };
}

function linuxDescriptorsOf(folder: string, work: string, selfMounts: string, enough: () => boolean): WorkPresence {
	const cwd = readlinkSync(`${folder}/cwd`);
	if (!cwd.startsWith("/") || cwd.includes("\uFFFD")) {
		return "unknown";
	}
	if (usesWork(cwd, work)) {
		return "live";
	}
	// Paths from another mount namespace aren't evidence of absence on the host.
	if (readlinkSync(`${folder}/ns/mnt`) !== selfMounts) {
		return "unknown";
	}
	const descriptors = opendirSync(`${folder}/fd`);
	try {
		for (let fd = descriptors.readSync(); fd; fd = descriptors.readSync()) {
			if (!enough() || !NAME_OF_A_PROCESS_FOLDER.test(fd.name)) {
				return "unknown";
			}
			const path = readlinkSync(`${folder}/fd/${fd.name}`);
			if (path.includes("\uFFFD") || (!path.startsWith("/") && !LINUX_NON_PATH.test(path))) {
				return "unknown";
			}
			if (usesWork(path, work)) {
				return "live";
			}
		}
		return "gone";
	} finally {
		descriptors.closeSync();
	}
}

function linuxOwnerDescriptors(
	name: string,
	work: string,
	uid: number,
	mounts: string,
	enough: () => boolean,
): WorkPresence {
	const folder = `${FOLDER_OF_THE_PROCESSES}/${name}`;
	try {
		const before = linuxProcessStat(folder);
		// /proc/<pid>'s owner can be root for a nondumpable process of this user.
		const ids = /^Uid:[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)$/m.exec(readFileSync(`${folder}/status`, "utf8"));
		if (!ids) {
			return "unknown";
		}
		if (!ids.slice(1).some((id) => Number(id) === uid)) {
			return "gone";
		}
		if (before.state !== STATE_OF_AN_ENDED_PROCESS_THAT_ITS_PARENT_DID_NOT_COLLECT) {
			const found = linuxDescriptorsOf(folder, work, mounts, enough);
			if (found !== "gone") {
				return found;
			}
		}
		return linuxProcessStat(folder).start === before.start ? "gone" : "unknown";
	} catch {
		return processPresence(Number(name)) === "gone" ? "gone" : "unknown";
	}
}

function withLinuxDescriptors(work: string, uid: number, enough: () => boolean): WorkPresence {
	const selfMounts = readlinkSync("/proc/self/ns/mnt");
	const processes = opendirSync(FOLDER_OF_THE_PROCESSES);
	try {
		for (let process = processes.readSync(); process; process = processes.readSync()) {
			if (!enough()) {
				return "unknown";
			}
			if (!DECIMAL.test(process.name)) {
				continue;
			}
			const found = linuxOwnerDescriptors(process.name, work, uid, selfMounts, enough);
			if (found !== "gone") {
				return found;
			}
		}
		return "gone";
	} finally {
		processes.closeSync();
	}
}

export function workProcessPresence(work: string, pid: number, platform: string): WorkPresence {
	const uid = process.geteuid?.();
	if (
		uid === undefined ||
		uid !== process.getuid?.() ||
		platform !== process.platform ||
		!Number.isSafeInteger(pid) ||
		pid <= 0
	) {
		return "unknown";
	}
	const engine = processPresence(pid);
	if (engine !== "gone") {
		return engine === "live" ? "live" : "unknown";
	}
	try {
		const start = performance.now();
		let left = MOST_PROCESS_ENTRIES;
		const enough = () => --left >= 0 && performance.now() - start <= MOST_MS_TO_LIST_THE_PROCESSES;
		const list = processesOfTheUser(platform);
		if (!enough()) {
			return "unknown";
		}
		for (const each of list.processes ?? []) {
			if (!enough()) {
				return "unknown";
			}
			if (usesWork(each.folder, work)) {
				return "live";
			}
		}
		if (platform !== "darwin" && platform !== "linux") {
			return "unknown";
		}
		const result =
			platform === "darwin" ? withDarwinDescriptors(work, uid, enough) : withLinuxDescriptors(work, uid, enough);
		if (!enough() || processPresence(pid) !== "gone" || (result === "gone" && !list.processes)) {
			return "unknown";
		}
		return result;
	} catch {
		return "unknown";
	}
}

const mayBeSignaled = ({ pid }: ProcessOfTheUser) =>
	Number.isInteger(pid) && pid > FIRST_PROCESS_OF_THE_SYSTEM && pid !== process.pid;

function lineOfTheEnded(run: string, ended: readonly ProcessOfTheUser[]): string {
	if (ended.length === 0) {
		return "";
	}
	const names = [...new Set(ended.map(({ name }) => name || "no name"))].slice(0, MOST_NAMES_IN_THE_LINE);
	const processes = ended.length === 1 ? "1 process" : `${ended.length} processes`;
	return `ended ${processes} that ${run} left: ${names.join(", ")}`;
}

export function endWhatTheRunLeft(runRoot: string, run: string, parts: PartsToEndProcesses = REAL_PARTS): string {
	const notEnded = (why: string) => `the processes that ${run} left are not ended: ${why}`;
	let root: string;
	try {
		root = realpathSync(runRoot);
	} catch (error) {
		return notEnded(`its folder has no real path: ${messageOf(error)}`);
	}
	const list = parts.list();
	if (list.processes === undefined) {
		return notEnded(list.whyNot);
	}
	const left = list.processes.filter((each) => mayBeSignaled(each) && isInTheFolder(each.folder, root));
	return lineOfTheEnded(
		run,
		left.filter(({ pid }) => parts.kill(pid)),
	);
}
