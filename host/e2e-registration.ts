import { join } from "node:path";
import {
	BOOT_ID,
	type E2eScope,
	jsonObject,
	MOST_REGISTRATION_BYTES,
	parseJson,
	readPinnedText,
	refuse,
	shortText,
	stateDirectories,
} from "./e2e-state.ts";
import { processGroupPresence } from "./process-group.ts";

export type E2eRegistration = {
	readonly v: 1;
	readonly owner: string;
	readonly run: string;
	readonly project: string;
	readonly daemonId: string;
	readonly platform: "darwin" | "linux";
	readonly boot: string;
	readonly pid: number;
	readonly processStart: string;
	readonly pgid: number;
};

export const REGISTRATION_KEYS = [
	"v",
	"owner",
	"run",
	"project",
	"daemonId",
	"platform",
	"boot",
	"pid",
	"processStart",
	"pgid",
] as const;

function parseRegistration(raw: unknown): E2eRegistration {
	const invalid = () => refuse("registration-invalid");
	const reg = jsonObject(raw, "registration-invalid");
	const keys = Object.keys(reg);
	if (keys.length !== REGISTRATION_KEYS.length || REGISTRATION_KEYS.some((key) => !Object.hasOwn(reg, key))) {
		invalid();
	}
	if (reg.v !== 1) {
		invalid();
	}
	const owner = shortText(reg.owner, "registration-invalid");
	const run = shortText(reg.run, "registration-invalid");
	const project = shortText(reg.project, "registration-invalid");
	const daemonId = shortText(reg.daemonId, "registration-invalid");
	const processStart = shortText(reg.processStart, "registration-invalid", 128);
	const platform =
		reg.platform === "darwin" || reg.platform === "linux" ? reg.platform : refuse("registration-invalid");
	const boot = typeof reg.boot === "string" ? reg.boot : refuse("registration-invalid");
	if (!BOOT_ID.test(boot)) {
		invalid();
	}
	const pid = typeof reg.pid === "number" ? reg.pid : refuse("registration-invalid");
	const pgid = typeof reg.pgid === "number" ? reg.pgid : refuse("registration-invalid");
	if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(pgid) || pid <= 1 || pid > 2_147_483_647 || pgid !== pid) {
		invalid();
	}
	if (
		!/^[\x20-\x7e]+$/.test(processStart) ||
		processStart !== processStart.trim() ||
		processStart !== processStart.replace(/\s+/g, " ")
	) {
		invalid();
	}
	return { v: 1, owner, run, project, daemonId, platform, boot, pid, processStart, pgid };
}

export function canonicalRegistration(reg: E2eRegistration): string {
	return JSON.stringify({
		v: reg.v,
		owner: reg.owner,
		run: reg.run,
		project: reg.project,
		daemonId: reg.daemonId,
		platform: reg.platform,
		boot: reg.boot,
		pid: reg.pid,
		processStart: reg.processStart,
		pgid: reg.pgid,
	});
}

export function readRegistration(scope: E2eScope, project: string): E2eRegistration | undefined {
	const dirs = stateDirectories(scope);
	if (!dirs.managed) {
		return undefined;
	}
	const path = join(dirs.managedPath, `${project}.json`);
	if (project.includes("/") || project === "." || project === "..") {
		refuse("registration-invalid");
	}
	const text = readPinnedText(path, MOST_REGISTRATION_BYTES, "registration");
	if (text === undefined) {
		return undefined;
	}
	return parseRegistration(parseJson(text, "registration-invalid"));
}

export function registrationMatches(scope: E2eScope, project: string, reg: E2eRegistration): boolean {
	return (
		reg.project === project &&
		reg.owner === scope.owner &&
		reg.daemonId === scope.pin.daemonId &&
		reg.platform === process.platform
	);
}

export function groupPresence(reg: E2eRegistration): "gone" | "live" | "unknown" {
	try {
		return processGroupPresence({
			platform: reg.platform,
			boot: reg.boot,
			pid: reg.pid,
			processStart: reg.processStart,
			pgid: reg.pgid,
		});
	} catch {
		return "unknown";
	}
}
