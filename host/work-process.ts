import { opendirSync, readFileSync, readlinkSync } from "node:fs";
import { execOf } from "./exec.ts";
import {
	FOLDER_OF_THE_PROCESSES,
	isInTheFolder,
	LSOF,
	MOST_MS_TO_LIST_THE_PROCESSES,
	MOST_MS_TO_READ_PROCESS_START,
	MOST_PROCESS_ENTRIES,
	NAME_OF_A_PROCESS_FOLDER,
	processesOfTheUser,
	processPresence,
	STATE_OF_AN_ENDED_PROCESS_THAT_ITS_PARENT_DID_NOT_COLLECT,
} from "./process.ts";

type WorkPresence = "gone" | "live" | "unknown";
type DirectoryPin = { readonly fd: number; readonly path: string };
type WorkDescriptor = (pid: number, fd: string, path: string) => boolean;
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
	return { fd: head.slice(1), cwd: head === "fcwd", type: type.slice(1), path: name.slice(1) };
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
	usesDescriptor: WorkDescriptor,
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
		const { path, cwd, fd } = file;
		if (usesDescriptor(pid, fd, path)) {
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

function darwinSnapshot(
	usesDescriptor: WorkDescriptor,
	uid: number,
	enough: () => boolean,
): WorkPresence | "incomplete" {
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
	return darwinDescriptors(answer.stdout, usesDescriptor, awaiting, enough);
}

function withDarwinDescriptors(usesDescriptor: WorkDescriptor, uid: number, enough: () => boolean): WorkPresence {
	const snapshot = darwinSnapshot(usesDescriptor, uid, enough);
	if (snapshot !== "incomplete") {
		return snapshot;
	}
	// A descriptor can disappear while lsof names it. Require a fresh, complete census.
	const observed = darwinSnapshot(usesDescriptor, uid, enough);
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

function linuxDescriptorsOf(
	folder: string,
	pid: number,
	work: string,
	selfMounts: string,
	enough: () => boolean,
	usesDescriptor: WorkDescriptor,
): WorkPresence {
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
			if (usesDescriptor(pid, fd.name, path)) {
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
	usesDescriptor: WorkDescriptor,
): WorkPresence {
	const folder = `${FOLDER_OF_THE_PROCESSES}/${name}`;
	const pid = Number(name);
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
			const found = linuxDescriptorsOf(folder, pid, work, mounts, enough, usesDescriptor);
			if (found !== "gone") {
				return found;
			}
		}
		return linuxProcessStat(folder).start === before.start ? "gone" : "unknown";
	} catch {
		return processPresence(pid) === "gone" ? "gone" : "unknown";
	}
}

function withLinuxDescriptors(
	work: string,
	uid: number,
	enough: () => boolean,
	usesDescriptor: WorkDescriptor,
): WorkPresence {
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
			const found = linuxOwnerDescriptors(process.name, work, uid, selfMounts, enough, usesDescriptor);
			if (found !== "gone") {
				return found;
			}
		}
		return "gone";
	} finally {
		processes.closeSync();
	}
}

export function workProcessPresence(work: string, pid: number, platform: string, pin?: DirectoryPin): WorkPresence {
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
		// During retirement, the caller holds this exact directory open until detachment.
		// Count every other descriptor, including other opens by this process.
		const ownFd = pin === undefined ? undefined : String(pin.fd);
		const usesDescriptor: WorkDescriptor = (owner, fd, path) =>
			insideWorkPath(path, work) && !(owner === process.pid && fd === ownFd && path === pin?.path);
		const result =
			platform === "darwin"
				? withDarwinDescriptors(usesDescriptor, uid, enough)
				: withLinuxDescriptors(work, uid, enough, usesDescriptor);
		if (!enough() || processPresence(pid) !== "gone" || (result === "gone" && !list.processes)) {
			return "unknown";
		}
		return result;
	} catch {
		return "unknown";
	}
}
