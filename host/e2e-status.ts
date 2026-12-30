import { randomBytes } from "node:crypto";
import { closeSync, constants, fsyncSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { SHARED_FOLDER_IN_THE_RUNS_FOLDER } from "../extension/sandbox-plan.ts";
import { compareText } from "./e2e-inventory.ts";
import {
	CLEANUP_STATUS_FILE,
	clockOf,
	type E2eNames,
	type E2eProject,
	type E2eScope,
	type E2eState,
	e2eNames,
	ensureChildDirectory,
	hasControl,
	held,
	jsonObject,
	MOST_STATUS_BYTES,
	MOST_STATUS_PROJECTS,
	MOST_TEXT,
	parseJson,
	REASON,
	Refusal,
	readPinnedText,
	refuse,
	rootInfo,
	row,
	SAVED_STATES,
	SHARED_E2E_FOLDER,
	shortText,
	stateDirectories,
	uid,
} from "./e2e-state.ts";

function readStatusText(scope: E2eScope): string | undefined {
	const dirs = stateDirectories(scope);
	if (!dirs.e2e) {
		return undefined;
	}
	return readPinnedText(join(dirs.e2ePath, CLEANUP_STATUS_FILE), MOST_STATUS_BYTES, "status");
}

type SavedProject = {
	readonly id: string;
	readonly run: string | null;
	readonly state: E2eState;
	readonly reason: string;
};

type SavedStatus = {
	readonly owner: string;
	readonly daemonId: string;
	readonly context: string;
	readonly at: number;
	readonly projects: readonly SavedProject[];
};

function parseSavedProject(names: E2eNames | undefined, raw: unknown): SavedProject {
	const value = jsonObject(raw, "status-invalid");
	const keys = Object.keys(value);
	if (keys.length !== 4 || !["id", "run", "state", "reason"].every((key) => Object.hasOwn(value, key))) {
		refuse("status-invalid");
	}
	const id = value.id;
	if (typeof id !== "string" || !names?.managed.test(id)) {
		refuse("status-invalid");
	}
	const run = value.run;
	if (run !== null && (typeof run !== "string" || run.length === 0 || run.length > MOST_TEXT || hasControl(run))) {
		refuse("status-invalid");
	}
	const state = value.state;
	if (typeof state !== "string" || !SAVED_STATES.has(state)) {
		refuse("status-invalid");
	}
	const reason = value.reason;
	if (typeof reason !== "string" || !REASON.test(reason)) {
		refuse("status-invalid");
	}
	return { id, run: run as string | null, state: state as E2eState, reason };
}

function parseSavedStatus(scope: E2eScope, text: string): SavedStatus | undefined {
	const parsed = parseJson(text, "status-invalid");
	const value = jsonObject(parsed, "status-invalid");
	const keys = Object.keys(value);
	if (
		keys.length !== 6 ||
		!["v", "owner", "daemonId", "context", "at", "projects"].every((key) => Object.hasOwn(value, key))
	) {
		refuse("status-invalid");
	}
	if (value.v !== 1) {
		refuse("status-invalid");
	}
	const owner = shortText(value.owner, "status-invalid");
	const daemonId = shortText(value.daemonId, "status-invalid");
	const context = shortText(value.context, "status-invalid");
	if (owner !== scope.owner || daemonId !== scope.pin.daemonId || context !== scope.pin.context) {
		return undefined;
	}
	const at = value.at;
	if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 0) {
		refuse("status-invalid");
	}
	if (!Array.isArray(value.projects) || value.projects.length > MOST_STATUS_PROJECTS) {
		refuse("status-invalid");
	}
	const names = e2eNames(scope.pin.e2eRepository);
	const projects: SavedProject[] = [];
	const ids = new Set<string>();
	for (const item of value.projects) {
		const project = parseSavedProject(names, item);
		if (ids.has(project.id)) {
			refuse("status-invalid");
		}
		ids.add(project.id);
		projects.push(project);
	}
	return { owner, daemonId, context, at, projects };
}

function savedStatus(scope: E2eScope): SavedStatus | undefined {
	const text = readStatusText(scope);
	if (text === undefined) {
		return undefined;
	}
	return parseSavedStatus(scope, text);
}

export function e2eStatus(scope: E2eScope): E2eProject[] {
	try {
		const saved = savedStatus(scope);
		if (!saved) {
			return [];
		}
		return saved.projects.map((project) => row(project.id, project.run, project.state, project.reason));
	} catch {
		return [];
	}
}

function writeStatusAtomically(scope: E2eScope, content: string): void {
	const root = rootInfo(scope);
	const dirs = stateDirectories(scope);
	const sharedPath = join(scope.root, SHARED_FOLDER_IN_THE_RUNS_FOLDER);
	const shared = dirs.shared ?? ensureChildDirectory(root, sharedPath);
	const e2ePath = join(sharedPath, SHARED_E2E_FOLDER);
	const e2eInfo = dirs.e2e ?? ensureChildDirectory(shared, e2ePath);
	if (e2eInfo.uid !== uid()) {
		refuse("status-invalid");
	}
	const tempName = `.${CLEANUP_STATUS_FILE}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
	const tempPath = join(e2ePath, tempName);
	let fd: number | undefined;
	try {
		fd = openSync(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
		const bytes = Buffer.from(content, "utf8");
		let offset = 0;
		while (offset < bytes.length) {
			const count = writeSync(fd, bytes, offset, bytes.length - offset, offset);
			if (count <= 0) {
				refuse("status-invalid");
			}
			offset += count;
		}
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		renameSync(tempPath, join(e2ePath, CLEANUP_STATUS_FILE));
	} catch (error) {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {}
		}
		try {
			unlinkSync(tempPath);
		} catch {}
		if (error instanceof Refusal) {
			throw error;
		}
		refuse("status-unavailable");
	}
}

export function saveStatus(scope: E2eScope, result: E2eProject): void {
	if (!held(scope) || !SAVED_STATES.has(result.state)) {
		return;
	}
	const at = clockOf(scope);
	if (at === undefined) {
		return;
	}
	let previous: SavedStatus | undefined;
	try {
		previous = savedStatus(scope);
	} catch {
		previous = undefined;
	}
	const projects = new Map<string, SavedProject>();
	for (const item of previous?.projects ?? []) {
		projects.set(item.id, item);
	}
	projects.set(result.id, {
		id: result.id,
		run: result.run,
		state: result.state,
		reason: result.reason,
	});
	const list = [...projects.values()].sort((one, other) => compareText(one.id, other.id));
	if (list.length > MOST_STATUS_PROJECTS) {
		refuse("inventory-limit");
	}
	const content = `${JSON.stringify({
		v: 1,
		owner: scope.owner,
		daemonId: scope.pin.daemonId,
		context: scope.pin.context,
		at,
		projects: list,
	})}\n`;
	writeStatusAtomically(scope, content);
}
