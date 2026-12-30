import type { SpawnSyncReturns } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	type BigIntStats,
	lstatSync,
	mkdirSync,
	readSync,
	realpathSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";
import { SHARED_FOLDER_IN_THE_RUNS_FOLDER } from "../extension/sandbox-plan.ts";
import { type E2eScope, e2eNames, SHARED_E2E_FOLDER } from "./e2e-state.ts";
import { codeOf } from "./error-facts.ts";
import { pinnedPrivateEntry, privateFolder, unchangedPrivateEntry } from "./private-inventory.ts";

const DEFAULT_FILE = "cache-default.json";

const DEDICATED_FILE = "cache-dedicated.json";

const CACHE_STATES = ["skipped", "unknown", "within-budget", "over-budget", "target-reached", "measured"] as const;

export const MAX_ROW_BYTES = 4096;

const INSTALL_HELPERS = ["e2e-state.sh", "e2e-cache.mjs", "e2e-cache-safety.mjs", "e2e-managed.mjs"];

const UID = BigInt(process.getuid?.() ?? -1);

const EXACT = { bigint: true } as const;

export const HOUR_MS = 60 * 60_000;

export type DockerCacheRow = {
	readonly builder: string;
	readonly state: (typeof CACHE_STATES)[number];
	readonly reason: string;
	readonly limitBytes: string | null;
	readonly usedBeforeBytes: string | null;
	readonly usedAfterBytes: string | null;
	readonly lastAt: string;
};

export type CacheScope = Pick<
	E2eScope,
	"root" | "pin" | "clientDir" | "writableFolders" | "rootOwnedCacheInstall" | "now" | "held"
>;

export type CacheMode = "--dry-run" | "--apply";

export type CacheResult =
	| SpawnSyncReturns<string>
	| "maintenance-protocol-unsupported"
	| "request-expired-or-lock-lost";

function within(root: string, path: string): boolean {
	const part = relative(root, path);
	return part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part);
}

function excluded(scope: CacheScope, path: string): boolean {
	return [scope.root, ...(scope.writableFolders ?? [])].some((folder) => {
		if (within(folder, path)) {
			return true;
		}
		try {
			return within(realpathSync.native(folder), path);
		} catch (error) {
			if (codeOf(error) !== "ENOENT") {
				throw error;
			}
			return false;
		}
	});
}

function trustedDirectories(path: string, trustedUid: bigint) {
	for (let folder = path; ; folder = dirname(folder)) {
		const info = lstatSync(folder, EXACT);
		if (!info.isDirectory() || (info.uid !== 0n && info.uid !== trustedUid) || (info.mode & 0o022n) !== 0n) {
			throw Error("untrusted-maintenance-install");
		}
		if (dirname(folder) === folder) {
			return;
		}
	}
}

export function trustedInstall(scope: CacheScope, script: string) {
	const dir = dirname(script);
	if (
		!isAbsolute(script) ||
		realpathSync.native(dir) !== dir ||
		excluded(scope, dir) ||
		(scope.rootOwnedCacheInstall && UID === 0n)
	) {
		throw Error("untrusted-maintenance-install");
	}
	const trustedUid = scope.rootOwnedCacheInstall ? 0n : UID;
	trustedDirectories(dir, trustedUid);
	const installed = [script, ...INSTALL_HELPERS.map((name) => join(dir, name))].map((path, index) => {
		const info = lstatSync(path, EXACT);
		if (
			excluded(scope, path) ||
			!info.isFile() ||
			info.nlink !== 1n ||
			(info.uid !== 0n && info.uid !== trustedUid) ||
			(info.mode & 0o7022n) !== 0n ||
			(index === 0 && (info.mode & 0o111n) === 0n)
		) {
			throw Error("untrusted-maintenance-install");
		}
		return { path, info };
	});
	return () => {
		trustedDirectories(dir, trustedUid);
		for (const { path, info } of installed) {
			if (excluded(scope, path)) {
				throw Error("untrusted-maintenance-install");
			}
			unchangedPrivateEntry(info, lstatSync(path, EXACT));
		}
	};
}

export function safePath(scope: CacheScope): string {
	const result = new Set<string>();
	for (const path of [
		dirname(process.execPath),
		"/usr/bin",
		"/bin",
		"/usr/sbin",
		"/sbin",
		"/usr/local/bin",
		"/opt/homebrew/bin",
		join(scope.clientDir, "bin"),
	]) {
		try {
			const canonical = realpathSync.native(path);
			if (!excluded(scope, path) && !excluded(scope, canonical)) {
				trustedDirectories(canonical, scope.rootOwnedCacheInstall ? 0n : UID);
				result.add(canonical);
			}
		} catch {}
	}
	return [...result].join(delimiter);
}

function stateDirectory(path: string, create = false): BigIntStats | undefined {
	if (!lstatSync(path, { throwIfNoEntry: false })) {
		if (!create) {
			return undefined;
		}
		try {
			mkdirSync(path, { mode: 0o700 });
		} catch (error) {
			if (codeOf(error) !== "EEXIST") {
				throw error;
			}
		}
	}
	const info = privateFolder(path);
	if (info.uid !== UID || (info.mode & 0o022n) !== 0n) {
		throw Error("cache-state-invalid");
	}
	return info;
}

export function sharedState(scope: CacheScope, create = false): string {
	if (!stateDirectory(scope.root)) {
		throw Error("cache-state-invalid");
	}
	const shared = join(scope.root, SHARED_FOLDER_IN_THE_RUNS_FOLDER);
	stateDirectory(shared, create);
	const e2e = join(shared, SHARED_E2E_FOLDER);
	stateDirectory(e2e, create);
	return e2e;
}

function objectOf(raw: unknown): Readonly<Record<string, unknown>> | undefined {
	return typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
}

function bytesOf(raw: unknown): raw is string | null {
	return raw === null || (typeof raw === "string" && raw === raw.trim() && /^(?:0|[1-9][0-9]{0,31})$/.test(raw));
}

function utcTime(raw: unknown): raw is string {
	if (typeof raw !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(raw)) {
		return false;
	}
	const time = Date.parse(raw);
	return (
		Number.isFinite(time) && new Date(time).toISOString() === (raw.includes(".") ? raw : `${raw.slice(0, -1)}.000Z`)
	);
}

export function cacheRow(raw: unknown, expected: string): DockerCacheRow | undefined {
	const value = objectOf(raw);
	if (!value || Object.keys(value).length !== 7) {
		return undefined;
	}
	const { builder, state, reason, limitBytes, usedBeforeBytes, usedAfterBytes, lastAt } = value;
	const known = CACHE_STATES.find((candidate) => candidate === state);
	if (
		builder !== expected ||
		!known ||
		typeof reason !== "string" ||
		reason !== reason.trim() ||
		!/^[a-z][a-z0-9-]{0,63}$/.test(reason) ||
		!bytesOf(limitBytes) ||
		!bytesOf(usedBeforeBytes) ||
		!bytesOf(usedAfterBytes) ||
		!utcTime(lastAt)
	) {
		return undefined;
	}
	return { builder, state: known, reason, limitBytes, usedBeforeBytes, usedAfterBytes, lastAt };
}

function readSaved(scope: CacheScope, path: string, builder: string): DockerCacheRow | undefined {
	const info = lstatSync(path, { ...EXACT, throwIfNoEntry: false });
	if (
		!info?.isFile() ||
		info.uid !== UID ||
		info.nlink !== 1n ||
		(info.mode & 0o077n) !== 0n ||
		info.size > MAX_ROW_BYTES
	) {
		return undefined;
	}
	const data = Buffer.alloc(Number(info.size));
	pinnedPrivateEntry(path, info, (fd) => {
		if (readSync(fd, data) !== data.length) {
			throw Error("incomplete-cache-status");
		}
	});
	const envelope = objectOf(JSON.parse(data.toString("utf8")));
	if (
		envelope &&
		Object.keys(envelope).length === 4 &&
		envelope.v === 1 &&
		envelope.context === scope.pin.context &&
		envelope.daemonId === scope.pin.daemonId
	) {
		return cacheRow(envelope.cache, builder);
	}
}

export function savedDefault(scope: CacheScope): DockerCacheRow | undefined {
	try {
		const dir = join(scope.root, ".cleanup");
		const info = stateDirectory(scope.root) && stateDirectory(dir);
		if (info && (info.mode & 0o777n) === 0o700n) {
			return readSaved(scope, join(dir, DEFAULT_FILE), scope.pin.context);
		}
	} catch {}
}

export function savedDedicated(scope: CacheScope): DockerCacheRow | undefined {
	try {
		const names = e2eNames(scope.pin.e2eRepository);
		return names && readSaved(scope, join(sharedState(scope), DEDICATED_FILE), names.builder);
	} catch {}
}

export function dockerCacheStatus(scope: CacheScope): DockerCacheRow[] {
	return [savedDefault(scope), savedDedicated(scope)].filter((row) => row !== undefined);
}

export function saveDefault(scope: CacheScope, cache: DockerCacheRow): void {
	if (!scope.held() || !stateDirectory(scope.root)) {
		return;
	}
	const dir = join(scope.root, ".cleanup");
	const info = stateDirectory(dir, true);
	if (!info || (info.mode & 0o777n) !== 0o700n) {
		return;
	}
	const pending = join(dir, `.${DEFAULT_FILE}.${randomBytes(12).toString("hex")}`);
	const { context, daemonId } = scope.pin;
	writeFileSync(pending, `${JSON.stringify({ v: 1, context, daemonId, cache })}\n`, {
		flag: "wx",
		mode: 0o600,
		flush: true,
	});
	try {
		if (scope.held()) {
			renameSync(pending, join(dir, DEFAULT_FILE));
			return;
		}
	} finally {
		try {
			unlinkSync(pending);
		} catch {}
	}
}
