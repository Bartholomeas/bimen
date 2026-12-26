import { readFileSync } from "node:fs";
import { execOf } from "./exec.ts";
import { processPresence } from "./process.ts";

const LOCALE = { LC_ALL: "C", TZ: "UTC" };
const READ_MS = 2_000;

function bootId() {
	if (process.platform === "linux") {
		return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim().toLowerCase();
	}
	const answer = execOf("/usr/sbin/sysctl")({
		argv: ["-n", "kern.bootsessionuuid"],
		environment: LOCALE,
		timeoutMs: READ_MS,
	});
	return answer.status === 0 && !answer.stderr ? answer.stdout.trim().toLowerCase() : undefined;
}

function leaderOf(pid: number) {
	if (process.platform === "linux") {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		if (!stat.startsWith(`${pid} (`) || !stat.includes(") ")) {
			return undefined;
		}
		const fields = stat
			.slice(stat.lastIndexOf(") ") + 2)
			.trim()
			.split(/\s+/);
		return { group: Number(fields[2]), started: fields[19] };
	}
	const answer = execOf("/bin/ps")({
		argv: ["-p", String(pid), "-o", "pgid=", "-o", "lstart="],
		environment: LOCALE,
		timeoutMs: READ_MS,
	});
	if (answer.status !== 0 || answer.stderr) {
		return undefined;
	}
	const match = /^(\d+) (\S.*)$/.exec(answer.stdout.trim().replace(/ +/g, " "));
	return match && { group: Number(match[1]), started: match[2] };
}

type GroupIdentity = {
	readonly platform: string;
	readonly boot: string;
	readonly pid: number;
	readonly processStart: string;
	readonly pgid: number;
};

export function processGroupPresence(identity: GroupIdentity): "gone" | "live" | "unknown" {
	const { platform, boot, pid, processStart, pgid } = identity;
	if (
		platform !== process.platform ||
		(platform !== "darwin" && platform !== "linux") ||
		!boot ||
		!processStart ||
		!Number.isSafeInteger(pid) ||
		pid <= 1 ||
		pid !== pgid
	) {
		return "unknown";
	}
	try {
		if (bootId() !== boot) {
			return "unknown";
		}
		const leader = processPresence(pid);
		if (leader === "live") {
			const current = leaderOf(pid);
			return current?.group === pgid && current.started === processStart ? "live" : "unknown";
		}
		if (leader !== "gone") {
			return "unknown";
		}
		const group = processPresence(-pgid);
		if (group === "live") {
			return "live";
		}
		return group === "gone" && processPresence(pid) === "gone" ? "gone" : "unknown";
	} catch {
		return "unknown";
	}
}
