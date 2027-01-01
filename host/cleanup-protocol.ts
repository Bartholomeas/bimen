import { hash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { type MachineConfig, REPOSITORY_NAME } from "./config.ts";
import { artifactTarget } from "./incremental-cache.ts";
import { WATCH_LOCK_FILE } from "./lock-file.ts";
import { privateFolder } from "./private-inventory.ts";
import { CANDIDATE, type CleanupCandidate, type CleanupReport } from "./retirement-record.ts";
import type { Settings } from "./settings.ts";

export const MAX_CANDIDATES = 64;
export const MAX_REQUEST_BYTES = 64 * 1024;
export const MAX_REPLY_BYTES = 8 * 1024 * 1024;
export const REQUEST_MS = 15 * 60_000;

type ManualMode = "manual-preview" | "manual-apply" | "manual-remove";
type ArtifactMode = "artifact-preview" | "artifact-apply" | ManualMode;
type ManualTarget = { readonly id: string; readonly repository: string };

export type CleanupRequest = {
	readonly legacy: boolean;
	readonly previewRuns?: readonly string[];
	readonly e2eCandidates?: readonly CleanupCandidate[];
} & (
	| { readonly mode: "manual-remove" | "discard-work"; readonly candidates: readonly ManualTarget[] }
	| {
			readonly mode: Exclude<ArtifactMode, "manual-remove"> | "preview" | "apply";
			readonly candidates: readonly CleanupCandidate[];
	  }
);
export type Handshake = {
	readonly version: 1;
	readonly root: string;
	readonly scope: string;
	readonly pid: number;
	readonly generation: string;
};
export type CleanupReply = { readonly result: CleanupReport } | { readonly error: string };

export const manualMode = (mode: CleanupRequest["mode"]): mode is ManualMode =>
	mode === "manual-preview" || mode === "manual-apply" || mode === "manual-remove";
export const artifactMode = (mode: CleanupRequest["mode"]): mode is ArtifactMode =>
	mode === "artifact-preview" || mode === "artifact-apply" || manualMode(mode);
export const cleanupApplies = (mode: CleanupRequest["mode"]) =>
	mode === "apply" ||
	mode === "artifact-apply" ||
	mode === "manual-apply" ||
	mode === "manual-remove" ||
	mode === "discard-work";

function orderedFields(_key: string, value: unknown) {
	return value && typeof value === "object" && !Array.isArray(value)
		? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : Number(a > b))))
		: value;
}

const UNSCOPED_CONFIG_FIELDS: Readonly<Record<string, true>> = {
	commandVariables: true,
	cleanup: true,
	file: true,
	repositories: true,
};

export function cleanupScopeKey(config: MachineConfig, settings: Settings, platform: string) {
	const { commandVariables, cleanup, repositories } = config;
	const scope = Object.fromEntries(Object.entries(config).filter(([key]) => UNSCOPED_CONFIG_FIELDS[key] !== true));
	return hash(
		"sha256",
		JSON.stringify(
			[
				scope,
				repositories.toSorted(),
				Object.keys(commandVariables ?? {}).sort(),
				cleanup?.work === true,
				settings.machine.machine,
				settings.machine.places.toSorted(),
				platform,
				...(cleanup?.docker ? [cleanup.docker] : []),
			],
			orderedFields,
		),
	);
}

export function cleanupHandshake(root: string, scope: string, pid: number): Handshake {
	const entry = lstatSync(join(root, WATCH_LOCK_FILE), { bigint: true });
	if (!entry.isFile() || entry.nlink !== 1n || entry.uid !== BigInt(process.getuid?.() ?? -1)) {
		throw Error("unverifiable-watch-lock");
	}
	const generation = `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`;
	return { version: 1, root, scope, pid, generation };
}

export function cleanupSocketPath(root: string) {
	const dir = join(root, ".cleanup");
	const path = join(dir, "control.sock");
	if (Buffer.byteLength(path) >= 104) {
		throw Error("cleanup-socket-path-too-long");
	}
	return { dir, path };
}

export function checkSocketDir(root: string, dir: string) {
	const info = privateFolder(dir);
	if (
		info.uid !== BigInt(process.getuid?.() ?? -1) ||
		(info.mode & 0o777n) !== 0o700n ||
		info.dev !== privateFolder(root).dev
	) {
		throw Error("unsafe-cleanup-socket");
	}
	return info;
}

export function candidateList(values: readonly string[], required: boolean): CleanupCandidate[] {
	if (values.length > MAX_CANDIDATES || (required && values.length === 0) || (!required && values.length !== 0)) {
		throw Error("cleanup-candidate-count");
	}
	const ids = new Set<string>();
	return values.map((value) => {
		const match = CANDIDATE.exec(value);
		const id = match?.[1];
		const proof = match?.[2];
		if (!id || !proof || id.startsWith(".") || ids.has(id)) {
			throw Error("invalid-or-duplicate-candidate");
		}
		ids.add(id);
		return { id, proof };
	});
}

function manualTargets(values: readonly string[]): ManualTarget[] {
	const ids = new Set<string>();
	return values.map((value) => {
		const [id, repository, extra] = value.split(":", 3);
		if (
			!id?.startsWith("manual-") ||
			id.length > 255 ||
			!artifactTarget(id) ||
			!repository ||
			!REPOSITORY_NAME.test(repository) ||
			extra !== undefined ||
			ids.has(id)
		) {
			throw Error("invalid-or-duplicate-candidate");
		}
		ids.add(id);
		return { id, repository };
	});
}

export function cleanupRequest(
	mode: CleanupRequest["mode"],
	legacy: boolean,
	work: readonly string[],
	e2e: readonly string[],
): CleanupRequest {
	const count = work.length + e2e.length;
	if (cleanupApplies(mode) ? count === 0 || count > MAX_CANDIDATES : count !== 0) {
		throw Error("cleanup-candidate-count");
	}
	if (mode === "discard-work") {
		const [id, repository, extra] = work[0]?.split(":", 3) ?? [];
		if (
			legacy ||
			e2e.length ||
			work.length !== 1 ||
			!id ||
			id.startsWith(".") ||
			!/^[A-Za-z0-9_.+-]{1,255}$/.test(id) ||
			!repository ||
			!REPOSITORY_NAME.test(repository) ||
			extra !== undefined
		) {
			throw Error("invalid-workspace-discard");
		}
		return { mode, legacy, candidates: [{ id, repository }] };
	}
	if (mode === "manual-remove") {
		if (legacy || e2e.length) {
			throw Error("invalid-artifact-request");
		}
		return { mode, legacy, candidates: manualTargets(work) };
	}
	const candidates = candidateList(work, work.length !== 0);
	if (artifactMode(mode)) {
		if (
			legacy ||
			e2e.length ||
			candidates.some(({ id }) => !artifactTarget(id) || id.startsWith("manual-") !== manualMode(mode))
		) {
			throw Error("invalid-artifact-request");
		}
	} else if (candidates.some(({ id }) => artifactTarget(id))) {
		throw Error("invalid-artifact-request");
	}
	const e2eCandidates = candidateList(e2e, e2e.length !== 0);
	return { mode, legacy, candidates, ...(e2eCandidates.length ? { e2eCandidates } : {}) };
}

export function parseCleanupRequest(text: string, expected: Handshake): CleanupRequest {
	const { handshake, mode, legacy, candidates, e2eCandidates = [], previewRuns } = JSON.parse(text);
	if (
		handshake?.version !== expected.version ||
		handshake.root !== expected.root ||
		handshake.scope !== expected.scope ||
		handshake.pid !== expected.pid ||
		handshake.generation !== expected.generation
	) {
		throw Error("incompatible-watch-scope-or-generation");
	}
	if (
		(mode !== "preview" && mode !== "apply" && mode !== "discard-work" && !artifactMode(mode)) ||
		typeof legacy !== "boolean" ||
		!Array.isArray(candidates) ||
		candidates.some((candidate) => typeof candidate !== "string") ||
		!Array.isArray(e2eCandidates) ||
		e2eCandidates.some((candidate) => typeof candidate !== "string")
	) {
		throw Error("invalid-cleanup-request");
	}
	const request = cleanupRequest(mode, legacy, candidates, e2eCandidates);
	if (previewRuns === undefined) {
		return request;
	}
	if (
		mode !== "manual-preview" ||
		!Array.isArray(previewRuns) ||
		!previewRuns.length ||
		previewRuns.length > MAX_CANDIDATES ||
		previewRuns.some((id) => typeof id !== "string") ||
		new Set(previewRuns).size !== previewRuns.length
	) {
		throw Error("invalid-cleanup-request");
	}
	return { ...request, previewRuns };
}
