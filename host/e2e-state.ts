import { type BigIntStats, lstatSync, mkdirSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { SHARED_FOLDER_IN_THE_RUNS_FOLDER } from "../extension/sandbox-plan.ts";
import type { DockerPin } from "./docker-pin.ts";
import type { Exec } from "./exec.ts";
import { pinnedPrivateEntry } from "./private-inventory.ts";

export const SHARED_E2E_FOLDER = "e2e";

export const MANAGED_E2E_FOLDER = "managed";

export const CLEANUP_STATUS_FILE = "cleanup-status.json";

export const E2E_PROOF_MS = 15 * 60_000;

export const MOST_INVENTORY_BYTES = 16 * 1024 * 1024;

export const MOST_DELETE_BYTES = 256 * 1024;

export const MOST_REGISTRATION_BYTES = 8 * 1024;

export const MOST_STATUS_BYTES = 1024 * 1024;

export const MOST_STATUS_PROJECTS = 4096;

export const MOST_OBJECTS = 10_000;

export const MOST_LABELS = 1024;

export const MOST_LABEL_KEY = 256;

export const MOST_LABEL_VALUE = 4096;

export const MOST_TEXT = 512;

export type E2eNames = {
	readonly managed: RegExp;
	readonly legacy: RegExp;
	readonly candidatePrefix: string;
	readonly builder: string;
};

export function e2eNames(repository: string | undefined): E2eNames | undefined {
	if (repository === undefined) {
		return undefined;
	}
	const name = repository
		.slice(repository.indexOf("/") + 1)
		.toLowerCase()
		.replaceAll(".", "-");
	const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
	return {
		managed: new RegExp(`^limen-${name}-(?:e2e|stripe-smoke)-${uuid}$`),
		legacy: new RegExp(`^${name}-(?:e2e|stripe-smoke)-`),
		candidatePrefix: `limen-${name}-`,
		builder: `${name}-e2e`,
	};
}

export const FULL_ID = /^[0-9a-f]{64}$/;

export const VOLUME_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export const BOOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const PROOF = /^(\d{1,15})\.([0-9a-f]{64})$/;

export const REASON = /^[a-z-]{1,64}$/;

export const SAVED_STATES = new Set(["active", "unverified", "blocked", "removed", "absent", "interrupted"]);

const PIN_REASONS = new Set(["docker-endpoint", "docker-daemon", "docker-endpoint-changed", "docker-client-config"]);

export const LABEL_KEYS = {
	v: "version",
	owner: "owner",
	run: "run",
	project: "project",
	daemonId: "daemon-id",
	platform: "platform",
	boot: "boot",
	pid: "pid",
	processStart: "process-start",
	pgid: "pgid",
} as const;

export type E2eScope = {
	readonly root: string;
	readonly owner: string;
	readonly pin: DockerPin;
	readonly clientDir: string;
	readonly writableFolders?: readonly string[];
	readonly rootOwnedCacheInstall?: boolean;
	readonly key: string;
	readonly now: () => number;
	readonly held: () => boolean;
	readonly acceptsRun: (id: string) => boolean;
	readonly exec?: Exec;
};

export type E2eState = "active" | "unverified" | "blocked" | "eligible" | "removed" | "absent" | "interrupted";

export type E2eProject = {
	readonly id: string;
	readonly run: string | null;
	readonly state: E2eState;
	readonly reason: string;
	readonly proof?: string;
};

export class Refusal extends Error {}

export function refuse(reason: string): never {
	throw new Refusal(reason);
}

export function knownReason(error: unknown): string {
	if (error instanceof Refusal) {
		return REASON.test(error.message) ? error.message : "unverified";
	}
	return "unverified";
}

export function pinReason(error: unknown): string {
	const message = error instanceof Error ? error.message : "";
	return PIN_REASONS.has(message) ? message : "docker-unavailable";
}

export function uid(): bigint {
	const value = process.getuid?.();
	if (value === undefined) {
		return -1n;
	}
	return BigInt(value);
}

export function hasControl(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) {
			return true;
		}
	}
	return false;
}

export function shortText(value: unknown, fallback: string, most = MOST_TEXT): string {
	if (typeof value !== "string" || value.length === 0 || value.length > most || hasControl(value)) {
		refuse(fallback);
	}
	return value;
}

export function row(id: string, run: string | null, state: E2eState, reason: string, proof?: string): E2eProject {
	return proof === undefined ? { id, run, state, reason } : { id, run, state, reason, proof };
}

export function held(scope: E2eScope): boolean {
	try {
		return scope.held() === true;
	} catch {
		return false;
	}
}

export function activeReader(active?: () => boolean): boolean {
	if (!active) {
		return true;
	}
	try {
		return active() === true;
	} catch {
		return false;
	}
}

export function clockOf(scope: E2eScope): number | undefined {
	try {
		const value = scope.now();
		return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
	} catch {
		return undefined;
	}
}

export function currentRunAccepted(scope: E2eScope, run: string): boolean {
	try {
		return scope.acceptsRun(run) === true;
	} catch {
		return false;
	}
}

export function rootInfo(scope: E2eScope): BigIntStats {
	let info: BigIntStats;
	try {
		const path = scope.root;
		if (!isAbsolute(path) || realpathSync.native(path) !== path) {
			refuse("root-invalid");
		}
		info = lstatSync(path, { bigint: true });
	} catch (error) {
		if (error instanceof Refusal) {
			throw error;
		}
		refuse("root-invalid");
	}
	if (!info.isDirectory() || info.uid !== uid()) {
		refuse("root-invalid");
	}
	return info;
}

function childDirectory(parent: BigIntStats, path: string): BigIntStats | undefined {
	let info: BigIntStats | undefined;
	try {
		info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
		if (!info) {
			return undefined;
		}
		if (
			!info.isDirectory() ||
			info.uid !== uid() ||
			(info.mode & 0o022n) !== 0n ||
			realpathSync.native(path) !== path
		) {
			refuse("registration-invalid");
		}
	} catch (error) {
		if (error instanceof Refusal) {
			throw error;
		}
		refuse("registration-invalid");
	}

	if (parent.uid !== uid()) {
		refuse("registration-invalid");
	}
	return info;
}

export function stateDirectories(scope: E2eScope) {
	const root = rootInfo(scope);
	const sharedPath = join(scope.root, SHARED_FOLDER_IN_THE_RUNS_FOLDER);
	const shared = childDirectory(root, sharedPath);
	const e2ePath = join(sharedPath, SHARED_E2E_FOLDER);
	const e2e = shared ? childDirectory(shared, e2ePath) : undefined;
	const managedPath = join(e2ePath, MANAGED_E2E_FOLDER);
	const managed = e2e ? childDirectory(e2e, managedPath) : undefined;
	return { root, sharedPath, shared, e2ePath, e2e, managedPath, managed };
}

export function ensureChildDirectory(parent: BigIntStats, path: string): BigIntStats {
	const existing = childDirectory(parent, path);
	if (existing) {
		return existing;
	}
	try {
		mkdirSync(path, { mode: 0o700 });
	} catch (error) {
		const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
		if (code !== "EEXIST") {
			refuse("state-directory-unavailable");
		}
	}
	const created = childDirectory(parent, path);
	if (!created) {
		refuse("state-directory-unavailable");
	}
	return created;
}

export function readPinnedText(path: string, mostBytes: number, kind: "registration" | "status"): string | undefined {
	const invalid = () => refuse(kind === "registration" ? "registration-invalid" : "status-invalid");
	let info: BigIntStats | undefined;
	try {
		info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	} catch {
		invalid();
	}
	if (!info) {
		return undefined;
	}
	if (
		!info.isFile() ||
		info.nlink !== 1n ||
		info.uid !== uid() ||
		info.size > BigInt(mostBytes) ||
		(info.mode & 0o077n) !== 0n
	) {
		invalid();
	}
	const size = Number(info.size);
	const bytes = Buffer.alloc(size);
	try {
		pinnedPrivateEntry(path, info, (fd) => {
			let offset = 0;
			while (offset < size) {
				const count = readSync(fd, bytes, offset, size - offset, offset);
				if (count <= 0) {
					invalid();
				}
				offset += count;
			}
		});
	} catch (error) {
		if (error instanceof Refusal) {
			throw error;
		}
		invalid();
	}
	const text = bytes.toString("utf8");
	if (Buffer.byteLength(text, "utf8") !== bytes.length) {
		invalid();
	}
	return text;
}

export function jsonObject(value: unknown, reason: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		refuse(reason);
	}
	return value as Record<string, unknown>;
}

export function parseJson(text: string, reason: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		refuse(reason);
	}
}
