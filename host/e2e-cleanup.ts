import { createHash, randomBytes } from "node:crypto";
import {
	type BigIntStats,
	closeSync,
	constants,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readSync,
	realpathSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { SHARED_FOLDER_IN_THE_RUNS_FOLDER } from "../extension/sandbox-plan.ts";
import { type DockerPin, pinnedDocker } from "./docker-pin.ts";
import { type Answer, type Exec, execOf } from "./exec.ts";
import { pinnedPrivateEntry } from "./private-inventory.ts";
import { processGroupPresence } from "./process-group.ts";

export const SHARED_E2E_FOLDER = "e2e";
export const MANAGED_E2E_FOLDER = "managed";
export const CLEANUP_STATUS_FILE = "cleanup-status.json";
export const E2E_PROOF_MS = 15 * 60_000;

const MOST_INVENTORY_BYTES = 16 * 1024 * 1024;
const MOST_DELETE_BYTES = 256 * 1024;
const MOST_REGISTRATION_BYTES = 8 * 1024;
const MOST_STATUS_BYTES = 1024 * 1024;
const MOST_STATUS_PROJECTS = 4096;
const MOST_OBJECTS = 10_000;
const MOST_LABELS = 1024;
const MOST_LABEL_KEY = 256;
const MOST_LABEL_VALUE = 4096;
const MOST_TEXT = 512;

const MANAGED_PROJECT =
	/^limen-bede-app-(?:e2e|stripe-smoke)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LEGACY_PROJECT = /^bede-app-(?:e2e|stripe-smoke)-/;
const MANAGED_PREFIXES = ["limen-bede-app-e2e-", "limen-bede-app-stripe-smoke-"];
const LEGACY_PREFIXES = ["bede-app-e2e-", "bede-app-stripe-smoke-"];
const FULL_ID = /^[0-9a-f]{64}$/;
const VOLUME_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const BOOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PROOF = /^(\d{1,15})\.([0-9a-f]{64})$/;
const REASON = /^[a-z-]{1,64}$/;
const SAVED_STATES = new Set(["active", "unverified", "blocked", "removed", "absent", "interrupted"]);
const PIN_REASONS = new Set(["docker-endpoint", "docker-daemon", "docker-endpoint-changed", "docker-client-config"]);
const LABEL_KEYS = {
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

class Refusal extends Error {}

function refuse(reason: string): never {
	throw new Refusal(reason);
}

function knownReason(error: unknown): string {
	if (error instanceof Refusal) {
		return REASON.test(error.message) ? error.message : "unverified";
	}
	return "unverified";
}

function pinReason(error: unknown): string {
	const message = error instanceof Error ? error.message : "";
	return PIN_REASONS.has(message) ? message : "docker-unavailable";
}

function uid(): bigint {
	const value = process.getuid?.();
	if (value === undefined) {
		return -1n;
	}
	return BigInt(value);
}

function hasControl(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) {
			return true;
		}
	}
	return false;
}

function shortText(value: unknown, fallback: string, most = MOST_TEXT): string {
	if (typeof value !== "string" || value.length === 0 || value.length > most || hasControl(value)) {
		refuse(fallback);
	}
	return value;
}

function row(id: string, run: string | null, state: E2eState, reason: string, proof?: string): E2eProject {
	return proof === undefined ? { id, run, state, reason } : { id, run, state, reason, proof };
}

function held(scope: E2eScope): boolean {
	try {
		return scope.held() === true;
	} catch {
		return false;
	}
}

function activeReader(active?: () => boolean): boolean {
	if (!active) {
		return true;
	}
	try {
		return active() === true;
	} catch {
		return false;
	}
}

function clockOf(scope: E2eScope): number | undefined {
	try {
		const value = scope.now();
		return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
	} catch {
		return undefined;
	}
}

function currentRunAccepted(scope: E2eScope, run: string): boolean {
	try {
		return scope.acceptsRun(run) === true;
	} catch {
		return false;
	}
}

function rootInfo(scope: E2eScope): BigIntStats {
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
	// Keep the parent value live in the type of this helper; callers already validated it.
	if (parent.uid !== uid()) {
		refuse("registration-invalid");
	}
	return info;
}

function stateDirectories(scope: E2eScope) {
	const root = rootInfo(scope);
	const sharedPath = join(scope.root, SHARED_FOLDER_IN_THE_RUNS_FOLDER);
	const shared = childDirectory(root, sharedPath);
	const e2ePath = join(sharedPath, SHARED_E2E_FOLDER);
	const e2e = shared ? childDirectory(shared, e2ePath) : undefined;
	const managedPath = join(e2ePath, MANAGED_E2E_FOLDER);
	const managed = e2e ? childDirectory(e2e, managedPath) : undefined;
	return { root, sharedPath, shared, e2ePath, e2e, managedPath, managed };
}

function ensureChildDirectory(parent: BigIntStats, path: string): BigIntStats {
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

function readPinnedText(path: string, mostBytes: number, kind: "registration" | "status"): string | undefined {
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

function jsonObject(value: unknown, reason: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		refuse(reason);
	}
	return value as Record<string, unknown>;
}

function parseJson(text: string, reason: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		refuse(reason);
	}
}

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

const REGISTRATION_KEYS = [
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

function canonicalRegistration(reg: E2eRegistration): string {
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

function readRegistration(scope: E2eScope, project: string): E2eRegistration | undefined {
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

function registrationMatches(scope: E2eScope, project: string, reg: E2eRegistration): boolean {
	return (
		reg.project === project &&
		reg.owner === scope.owner &&
		reg.daemonId === scope.pin.daemonId &&
		reg.platform === process.platform
	);
}

function groupPresence(reg: E2eRegistration): "gone" | "live" | "unknown" {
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

function labelsFromRaw(raw: unknown): ReadonlyMap<string, string> {
	if (raw === undefined || raw === null) {
		return new Map();
	}
	if (typeof raw !== "object" || Array.isArray(raw)) {
		refuse("inventory-incomplete");
	}
	const entries = Object.entries(raw as Record<string, unknown>);
	if (entries.length > MOST_LABELS) {
		refuse("inventory-limit");
	}
	const labels = new Map<string, string>();
	for (const [key, value] of entries) {
		if (
			key.length === 0 ||
			key.length > MOST_LABEL_KEY ||
			typeof value !== "string" ||
			value.length > MOST_LABEL_VALUE
		) {
			refuse("inventory-incomplete");
		}
		if (labels.has(key)) {
			refuse("inventory-incomplete");
		}
		labels.set(key, value);
	}
	return labels;
}

function compareText(one: string, other: string): number {
	if (one < other) {
		return -1;
	}
	return one === other ? 0 : 1;
}

function sortedLabelEntries(labels: ReadonlyMap<string, string>): readonly (readonly [string, string])[] {
	return [...labels.entries()].sort(([one], [other]) => compareText(one, other));
}

type ParsedContainer = {
	readonly id: string;
	readonly name: string;
	readonly labels: ReadonlyMap<string, string>;
	readonly mounts: readonly string[];
	readonly networks: readonly { readonly name: string; readonly id: string }[];
};

type ParsedNetwork = {
	readonly id: string;
	readonly name: string;
	readonly labels: ReadonlyMap<string, string>;
	readonly containerIds: readonly string[];
};

type ParsedVolume = {
	readonly name: string;
	readonly labels: ReadonlyMap<string, string>;
	readonly createdAt: string;
};

function fullId(value: unknown): string {
	if (typeof value !== "string" || !FULL_ID.test(value)) {
		refuse("inventory-incomplete");
	}
	return value;
}

function containerMounts(rawMounts: unknown): string[] {
	const mounts: string[] = [];
	if (rawMounts !== undefined && rawMounts !== null) {
		if (!Array.isArray(rawMounts)) {
			refuse("inventory-incomplete");
		}
		for (const mount of rawMounts) {
			const item = jsonObject(mount, "inventory-incomplete");
			if (item.Name === undefined || item.Name === null) {
				continue;
			}
			if (typeof item.Name !== "string" || item.Name.length > 255) {
				refuse("inventory-incomplete");
			}
			if (item.Name.length > 0) {
				mounts.push(item.Name);
			}
		}
	}
	return mounts;
}

function containerNetworks(rawNetworks: unknown): ParsedContainer["networks"] {
	const networks: { name: string; id: string }[] = [];
	if (rawNetworks !== undefined && rawNetworks !== null) {
		if (typeof rawNetworks !== "object" || Array.isArray(rawNetworks)) {
			refuse("inventory-incomplete");
		}
		for (const [networkName, rawNetwork] of Object.entries(rawNetworks as Record<string, unknown>)) {
			if (networkName.length === 0 || networkName.length > 255) {
				refuse("inventory-incomplete");
			}
			const network = jsonObject(rawNetwork, "inventory-incomplete");
			let networkId = "";
			const rawId = network.NetworkID;
			if (rawId !== undefined && rawId !== null && rawId !== "") {
				networkId = fullId(rawId);
			}
			networks.push({ name: networkName, id: networkId });
		}
	}
	return networks;
}

function parseContainer(raw: unknown): ParsedContainer {
	const value = jsonObject(raw, "inventory-incomplete");
	const config = jsonObject(value.Config, "inventory-incomplete");
	const settings = jsonObject(value.NetworkSettings, "inventory-incomplete");
	return {
		id: fullId(value.Id),
		name: shortText(value.Name, "inventory-incomplete"),
		labels: labelsFromRaw(config.Labels),
		mounts: containerMounts(value.Mounts),
		networks: containerNetworks(settings.Networks),
	};
}

function parseNetwork(raw: unknown): ParsedNetwork {
	const value = jsonObject(raw, "inventory-incomplete");
	const id = fullId(value.Id);
	const name = shortText(value.Name, "inventory-incomplete", 255);
	const labels = labelsFromRaw(value.Labels);
	const containerIds: string[] = [];
	const rawContainers = value.Containers;
	if (rawContainers !== undefined && rawContainers !== null) {
		if (typeof rawContainers !== "object" || Array.isArray(rawContainers)) {
			refuse("inventory-incomplete");
		}
		for (const [containerId, endpoint] of Object.entries(rawContainers as Record<string, unknown>)) {
			fullId(containerId);
			jsonObject(endpoint, "inventory-incomplete");
			containerIds.push(containerId);
		}
	}
	return { id, name, labels, containerIds };
}

function parseVolume(raw: unknown): ParsedVolume {
	const value = jsonObject(raw, "inventory-incomplete");
	if (typeof value.Name !== "string" || value.Name.length > 255 || !VOLUME_NAME.test(value.Name)) {
		refuse("inventory-incomplete");
	}
	const labels = labelsFromRaw(value.Labels);
	const createdAt = shortText(value.CreatedAt, "inventory-incomplete", 128);
	return { name: value.Name, labels, createdAt };
}

type Inventory = {
	readonly containers: readonly ParsedContainer[];
	readonly networks: readonly ParsedNetwork[];
	readonly volumes: readonly ParsedVolume[];
};

function callDocker(docker: Exec, argv: readonly string[], mostBytes: number): Answer {
	let answer: Answer;
	try {
		answer = docker({ argv });
	} catch (error) {
		refuse(pinReason(error));
	}
	if (answer.status !== 0 || answer.stderr.length > 0) {
		refuse("docker-command-failed");
	}
	if (Buffer.byteLength(answer.stdout, "utf8") > mostBytes) {
		refuse("inventory-limit");
	}
	return answer;
}

function parseDockerObjects(text: string): Record<string, unknown>[] {
	const trimmed = text.trim();
	if (trimmed.length === 0) {
		return [];
	}
	let raw: unknown;
	try {
		if (trimmed.startsWith("[")) {
			raw = JSON.parse(trimmed);
			if (!Array.isArray(raw)) {
				refuse("inventory-incomplete");
			}
		} else {
			const lines = trimmed.split(/\r?\n/);
			const values: unknown[] = [];
			for (const line of lines) {
				if (line.trim().length === 0) {
					continue;
				}
				try {
					values.push(JSON.parse(line));
				} catch {
					refuse("inventory-incomplete");
				}
			}
			raw = values;
		}
	} catch (error) {
		if (error instanceof Refusal) {
			throw error;
		}
		refuse("inventory-incomplete");
	}
	if (!Array.isArray(raw)) {
		refuse("inventory-incomplete");
	}
	if (raw.length > MOST_OBJECTS) {
		refuse("inventory-limit");
	}
	return raw.map((item) => jsonObject(item, "inventory-incomplete"));
}

function listContainerIds(text: string): string[] {
	const lines = text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	if (lines.length > MOST_OBJECTS) {
		refuse("inventory-limit");
	}
	const ids = new Set<string>();
	for (const line of lines) {
		fullId(line);
		if (ids.has(line)) {
			refuse("inventory-incomplete");
		}
		ids.add(line);
	}
	return [...ids].sort();
}

function listVolumes(text: string): string[] {
	const lines = text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	if (lines.length > MOST_OBJECTS) {
		refuse("inventory-limit");
	}
	const names = new Set<string>();
	for (const line of lines) {
		if (line.length > 255 || !VOLUME_NAME.test(line)) {
			refuse("inventory-incomplete");
		}
		if (names.has(line)) {
			refuse("inventory-incomplete");
		}
		names.add(line);
	}
	return [...names].sort();
}

function inspectObjects<T>(
	docker: Exec,
	ids: readonly string[],
	argv: readonly string[],
	parse: (raw: unknown) => T,
	key: (value: T) => string,
): T[] {
	if (ids.length === 0) {
		return [];
	}
	const answer = callDocker(docker, [...argv, ...ids], MOST_INVENTORY_BYTES);
	const raws = parseDockerObjects(answer.stdout);
	if (raws.length !== ids.length) {
		refuse("inventory-incomplete");
	}
	const expected = new Set(ids);
	const seen = new Set<string>();
	const values: T[] = [];
	for (const raw of raws) {
		const parsed = parse(raw);
		const id = key(parsed);
		if (!expected.has(id) || seen.has(id)) {
			refuse("inventory-incomplete");
		}
		seen.add(id);
		values.push(parsed);
	}
	if (seen.size !== expected.size) {
		refuse("inventory-incomplete");
	}
	return values.sort((one, other) => compareText(key(one), key(other)));
}

function readAll(docker: Exec): Inventory {
	const containerIds = listContainerIds(callDocker(docker, ["ps", "-aq", "--no-trunc"], MOST_INVENTORY_BYTES).stdout);
	const containers = inspectObjects(
		docker,
		containerIds,
		["inspect", "--type", "container", "--format", "{{json .}}"],
		parseContainer,
		(value) => value.id,
	);
	const networkIds = listContainerIds(
		callDocker(docker, ["network", "ls", "-q", "--no-trunc"], MOST_INVENTORY_BYTES).stdout,
	);
	const networks = inspectObjects(
		docker,
		networkIds,
		["network", "inspect", "--format", "{{json .}}"],
		parseNetwork,
		(value) => value.id,
	);
	const volumeNames = listVolumes(callDocker(docker, ["volume", "ls", "-q"], MOST_INVENTORY_BYTES).stdout);
	const volumes = inspectObjects(
		docker,
		volumeNames,
		["volume", "inspect", "--format", "{{json .}}"],
		parseVolume,
		(value) => value.name,
	);
	return { containers, networks, volumes };
}

function openDocker(scope: E2eScope): Exec {
	try {
		const base = scope.exec ?? execOf("docker");
		return pinnedDocker(scope.pin, scope.clientDir, base);
	} catch (error) {
		refuse(pinReason(error));
	}
}

function labelValue(labels: ReadonlyMap<string, string>, kind: "compose" | "e2e-project"): string | undefined {
	return labels.get(kind === "compose" ? "com.docker.compose.project" : "io.limen.e2e.project");
}

function resourceProjectIds(labels: ReadonlyMap<string, string>): string[] {
	const values = new Set<string>();
	const compose = labelValue(labels, "compose");
	if (compose !== undefined) {
		values.add(compose);
	}
	const e2e = labelValue(labels, "e2e-project");
	if (e2e !== undefined) {
		values.add(e2e);
	}
	return [...values];
}

function isCandidateProject(id: string, legacy: boolean): boolean {
	if (MANAGED_PREFIXES.some((prefix) => id.startsWith(prefix))) {
		return true;
	}
	if (legacy && LEGACY_PREFIXES.some((prefix) => id.startsWith(prefix))) {
		return true;
	}
	if (id.startsWith("limen-bede-app-")) {
		return true;
	}
	return false;
}

function candidateProjects(inventory: Inventory, legacy: boolean): string[] {
	const ids = new Set<string>();
	for (const resource of [...inventory.containers, ...inventory.networks, ...inventory.volumes]) {
		for (const id of resourceProjectIds(resource.labels)) {
			if (id.length > 255) {
				refuse("inventory-limit");
			}
			if (isCandidateProject(id, legacy)) {
				ids.add(id);
			}
		}
	}
	return [...ids].sort();
}

function belongsToProject(labels: ReadonlyMap<string, string>, project: string): boolean {
	return labelValue(labels, "compose") === project || labelValue(labels, "e2e-project") === project;
}

function resourceSnapshot(inventory: Inventory, project: string) {
	const containers = inventory.containers
		.filter((item) => belongsToProject(item.labels, project))
		.map((item) => ({
			kind: "container" as const,
			id: item.id,
			name: item.name,
			labels: sortedLabelEntries(item.labels),
		}));
	const networks = inventory.networks
		.filter((item) => belongsToProject(item.labels, project))
		.map((item) => ({
			kind: "network" as const,
			id: item.id,
			name: item.name,
			labels: sortedLabelEntries(item.labels),
		}));
	const volumes = inventory.volumes
		.filter((item) => belongsToProject(item.labels, project))
		.map((item) => ({
			kind: "volume" as const,
			name: item.name,
			createdAt: item.createdAt,
			labels: sortedLabelEntries(item.labels),
		}));
	return { containers, networks, volumes };
}

function expectedLabels(reg: E2eRegistration): ReadonlyMap<string, string> {
	const labels = new Map<string, string>();
	for (const field of REGISTRATION_KEYS) {
		labels.set(`io.limen.e2e.${LABEL_KEYS[field]}`, String(reg[field]));
	}
	return labels;
}

function validateLabels(
	labels: ReadonlyMap<string, string>,
	expected: ReadonlyMap<string, string>,
	project: string,
	kind: "container" | "network" | "volume",
): void {
	for (const [key, value] of expected) {
		if (labels.get(key) !== value) {
			refuse("label-mismatch");
		}
	}
	for (const key of labels.keys()) {
		if (key.startsWith("io.limen.e2e.") && !expected.has(key)) {
			refuse("label-mismatch");
		}
	}
	const compose = labels.get("com.docker.compose.project");
	if (kind === "volume") {
		if (compose !== undefined && compose !== project) {
			refuse("label-mismatch");
		}
	} else if (compose !== project) {
		refuse("label-mismatch");
	}
}

function validateSnapshotResources(snapshot: SnapshotResources, project: string, reg: E2eRegistration): void {
	const expected = expectedLabels(reg);
	for (const container of snapshot.containers) {
		validateLabels(new Map(container.labels), expected, project, "container");
	}
	for (const network of snapshot.networks) {
		validateLabels(new Map(network.labels), expected, project, "network");
	}
	for (const volume of snapshot.volumes) {
		if (/^[0-9a-f]{64}$/.test(volume.name)) {
			refuse("anonymous-volume");
		}
		validateLabels(new Map(volume.labels), expected, project, "volume");
	}
}

function hasResources(snapshot: SnapshotResources): boolean {
	return snapshot.containers.length + snapshot.networks.length + snapshot.volumes.length > 0;
}

function ensureSameResources(
	inventory: Inventory,
	project: string,
	snapshot: SnapshotResources,
	complete: boolean,
): void {
	const current = resourceSnapshot(inventory, project);
	const expected = new Map<string, string>();
	for (const item of snapshot.containers) {
		expected.set(`container:${item.id}`, JSON.stringify(item));
	}
	for (const item of snapshot.networks) {
		expected.set(`network:${item.id}`, JSON.stringify(item));
	}
	for (const item of snapshot.volumes) {
		expected.set(`volume:${item.name}`, JSON.stringify(item));
	}
	const seen = new Set<string>();
	for (const item of current.containers) {
		const key = `container:${item.id}`;
		if (expected.get(key) !== JSON.stringify(item) || seen.has(key)) {
			refuse("changed");
		}
		seen.add(key);
	}
	for (const item of current.networks) {
		const key = `network:${item.id}`;
		if (expected.get(key) !== JSON.stringify(item) || seen.has(key)) {
			refuse("changed");
		}
		seen.add(key);
	}
	for (const item of current.volumes) {
		const key = `volume:${item.name}`;
		if (expected.get(key) !== JSON.stringify(item) || seen.has(key)) {
			refuse("changed");
		}
		seen.add(key);
	}
	if (complete && seen.size !== expected.size) {
		refuse("changed");
	}
}

function ensureUnused(inventory: Inventory, snapshot: SnapshotResources): void {
	const targetContainerIds = new Set(snapshot.containers.map((item) => item.id));
	const targetNetworkIds = new Set(snapshot.networks.map((item) => item.id));
	const targetNetworkNames = new Set(snapshot.networks.map((item) => item.name));
	const targetVolumeNames = new Set(snapshot.volumes.map((item) => item.name));
	for (const network of inventory.networks) {
		if (!targetNetworkIds.has(network.id)) {
			continue;
		}
		if (network.containerIds.some((id) => !targetContainerIds.has(id))) {
			refuse("network-in-use");
		}
	}
	for (const container of inventory.containers) {
		if (targetContainerIds.has(container.id)) {
			continue;
		}
		if (
			container.networks.some((network) => targetNetworkIds.has(network.id) || targetNetworkNames.has(network.name))
		) {
			refuse("network-in-use");
		}
		if (container.mounts.some((mount) => targetVolumeNames.has(mount))) {
			refuse("volume-in-use");
		}
	}
}

type SnapshotResources = {
	readonly containers: readonly {
		readonly kind: "container";
		readonly id: string;
		readonly name: string;
		readonly labels: readonly (readonly [string, string])[];
	}[];
	readonly networks: readonly {
		readonly kind: "network";
		readonly id: string;
		readonly name: string;
		readonly labels: readonly (readonly [string, string])[];
	}[];
	readonly volumes: readonly {
		readonly kind: "volume";
		readonly name: string;
		readonly createdAt: string;
		readonly labels: readonly (readonly [string, string])[];
	}[];
};

type Snapshot = SnapshotResources & {
	readonly registration: E2eRegistration;
};

function fingerprint(scope: E2eScope, project: string, snapshot: Snapshot, expires: number): string {
	const input = [
		"limen-e2e-project-v1",
		scope.owner,
		scope.root,
		scope.key,
		scope.pin.context,
		scope.pin.socketPath,
		scope.pin.daemonId,
		project,
		canonicalRegistration(snapshot.registration),
		snapshot.containers.map((item) => [item.kind, item.id, item.name, item.labels]),
		snapshot.networks.map((item) => [item.kind, item.id, item.name, item.labels]),
		snapshot.volumes.map((item) => [item.kind, item.name, item.createdAt, item.labels]),
		expires,
	];
	return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

type Evaluation = {
	readonly result: E2eProject;
	readonly snapshot?: Snapshot;
	readonly fingerprint?: string;
};

function evaluate(
	scope: E2eScope,
	project: string,
	inventory: Inventory,
	expires: number,
	includeProof: boolean,
): Evaluation {
	if (!MANAGED_PROJECT.test(project)) {
		if (LEGACY_PROJECT.test(project)) {
			return { result: row(project, null, "unverified", "legacy") };
		}
		return { result: row(project, null, "blocked", "invalid-project-name") };
	}
	let run: string | null = null;
	try {
		const reg = readRegistration(scope, project);
		const snapshot = resourceSnapshot(inventory, project);
		if (!reg) {
			if (!hasResources(snapshot)) {
				return { result: row(project, null, "absent", "no-resources") };
			}
			return { result: row(project, null, "unverified", "no-registration") };
		}
		run = reg.run;
		if (!registrationMatches(scope, project, reg)) {
			refuse("registration-mismatch");
		}
		if (!currentRunAccepted(scope, reg.run)) {
			refuse("run-unverified");
		}
		const presence = groupPresence(reg);
		if (presence === "live") {
			return { result: row(project, run, "active", "process-live") };
		}
		if (presence !== "gone") {
			return { result: row(project, run, "unverified", "process-unknown") };
		}
		if (!hasResources(snapshot)) {
			return { result: row(project, run, "absent", "no-resources") };
		}
		validateSnapshotResources(snapshot, project, reg);
		ensureUnused(inventory, snapshot);
		const pinned: Snapshot = { registration: reg, ...snapshot };
		const digest = fingerprint(scope, project, pinned, expires);
		const proof = includeProof ? `${expires}.${digest}` : undefined;
		return { result: row(project, run, "eligible", "verified", proof), snapshot: pinned, fingerprint: digest };
	} catch (error) {
		return { result: row(project, run, "blocked", knownReason(error)) };
	}
}

export function e2eProjects(
	scope: E2eScope,
	legacy: boolean,
): { readonly projects: readonly E2eProject[]; readonly inventoryError?: string } {
	try {
		if (!held(scope)) {
			refuse("request-expired-or-lock-lost");
		}
		const now = clockOf(scope);
		if (now === undefined || !Number.isSafeInteger(now + E2E_PROOF_MS)) {
			refuse("clock-unavailable");
		}
		rootInfo(scope);
		const expires = now + E2E_PROOF_MS;
		const inventory = readAll(openDocker(scope));
		const projects = candidateProjects(inventory, legacy).map(
			(id) => evaluate(scope, id, inventory, expires, true).result,
		);
		return { projects };
	} catch (error) {
		return { projects: [], inventoryError: knownReason(error) };
	}
}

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

function parseSavedProject(raw: unknown): SavedProject {
	const value = jsonObject(raw, "status-invalid");
	const keys = Object.keys(value);
	if (keys.length !== 4 || !["id", "run", "state", "reason"].every((key) => Object.hasOwn(value, key))) {
		refuse("status-invalid");
	}
	const id = value.id;
	if (typeof id !== "string" || !MANAGED_PROJECT.test(id)) {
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
	const projects: SavedProject[] = [];
	const ids = new Set<string>();
	for (const item of value.projects) {
		const project = parseSavedProject(item);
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
			} catch {
				// Best-effort descriptor cleanup.
			}
		}
		try {
			unlinkSync(tempPath);
		} catch {
			// Best-effort temporary file cleanup.
		}
		if (error instanceof Refusal) {
			throw error;
		}
		refuse("status-unavailable");
	}
}

function saveStatus(scope: E2eScope, result: E2eProject): void {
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

function guardedCurrent(scope: E2eScope, active: () => boolean, expires: number): boolean {
	if (!held(scope) || !activeReader(active)) {
		return false;
	}
	const now = clockOf(scope);
	return now !== undefined && now < expires;
}

function validateProof(
	scope: E2eScope,
	proof: string,
): { readonly expires: number; readonly digest: string } | undefined {
	const parsed = PROOF.exec(proof);
	if (!parsed) {
		return undefined;
	}
	const expires = Number(parsed[1]);
	const digest = parsed[2];
	if (!Number.isSafeInteger(expires) || !digest) {
		return undefined;
	}
	const now = clockOf(scope);
	if (now === undefined || expires <= now || expires > now + E2E_PROOF_MS) {
		return undefined;
	}
	return { expires, digest };
}

type StepState = { started: boolean };

type StepResult = { readonly docker: Exec } | { readonly result: E2eProject };

function stepFailure(project: string, run: string, state: StepState, reason: string): StepResult {
	const normalized = REASON.test(reason) ? reason : "changed";
	return {
		result: row(
			project,
			run,
			state.started ? "interrupted" : "blocked",
			state.started && normalized === "request-expired-or-lock-lost" ? "lock-lost" : normalized,
		),
	};
}

type Resource = SnapshotResources[keyof SnapshotResources][number];

function verifyResource(current: ParsedContainer | ParsedNetwork | ParsedVolume | undefined, target: Resource): void {
	if (!current || current.name !== target.name) {
		refuse("changed");
	}
	if (target.kind === "volume" && (!("createdAt" in current) || current.createdAt !== target.createdAt)) {
		refuse("changed");
	}
	if (JSON.stringify(sortedLabelEntries(current.labels)) !== JSON.stringify(target.labels)) {
		refuse("changed");
	}
}

function verifyRemovalInventory(
	docker: Exec,
	project: string,
	snapshot: Snapshot,
	target: Resource,
	started: boolean,
): void {
	const inventory = readAll(docker);
	ensureSameResources(inventory, project, snapshot, !started);
	ensureUnused(inventory, snapshot);
	switch (target.kind) {
		case "container":
			verifyResource(
				inventory.containers.find((item) => item.id === target.id),
				target,
			);
			break;
		case "network":
			verifyResource(
				inventory.networks.find((item) => item.id === target.id),
				target,
			);
			break;
		case "volume":
			verifyResource(
				inventory.volumes.find((item) => item.name === target.name),
				target,
			);
			break;
	}
}

function verifyRemovalOwner(scope: E2eScope, project: string, expected: E2eRegistration): void {
	const reg = readRegistration(scope, project);
	if (!reg || canonicalRegistration(reg) !== canonicalRegistration(expected)) {
		refuse("changed");
	}
	if (!registrationMatches(scope, project, reg)) {
		refuse("registration-mismatch");
	}
	if (!currentRunAccepted(scope, reg.run)) {
		refuse("run-unverified");
	}
	const presence = groupPresence(reg);
	if (presence === "live") {
		refuse("process-live");
	}
	if (presence !== "gone") {
		refuse("process-unknown");
	}
}

function prepareStep(
	scope: E2eScope,
	project: string,
	snapshot: Snapshot,
	target: Resource,
	state: StepState,
	active: () => boolean,
	expires: number,
): StepResult {
	const current = () => (state.started ? held(scope) : guardedCurrent(scope, active, expires));
	try {
		if (!current()) {
			refuse("request-expired-or-lock-lost");
		}
		const docker = openDocker(scope);
		verifyRemovalInventory(docker, project, snapshot, target, state.started);
		verifyRemovalOwner(scope, project, snapshot.registration);
		if (!current()) {
			refuse("request-expired-or-lock-lost");
		}
		return { docker };
	} catch (error) {
		return stepFailure(project, snapshot.registration.run, state, knownReason(error));
	}
}

function removalArgs(target: Resource): string[] {
	switch (target.kind) {
		case "container":
			return ["rm", "-f", target.id];
		case "network":
			return ["network", "rm", target.id];
		case "volume":
			return ["volume", "rm", target.name];
	}
}

function removeProject(
	scope: E2eScope,
	project: string,
	snapshot: Snapshot,
	active: () => boolean,
	expires: number,
): E2eProject {
	const run = snapshot.registration.run;
	const state: StepState = { started: false };
	const interrupted = (reason: string): E2eProject =>
		row(project, run, "interrupted", REASON.test(reason) ? reason : "changed");
	const execute = (docker: Exec, argv: readonly string[]): string | undefined => {
		state.started = true;
		try {
			callDocker(docker, argv, MOST_DELETE_BYTES);
			return undefined;
		} catch (error) {
			return knownReason(error);
		}
	};
	for (const group of [snapshot.containers, snapshot.networks, snapshot.volumes]) {
		for (const target of group) {
			const ready = prepareStep(scope, project, snapshot, target, state, active, expires);
			if ("result" in ready) {
				return ready.result;
			}
			const failure = execute(ready.docker, removalArgs(target));
			if (failure) {
				return interrupted(failure);
			}
		}
	}
	if (!held(scope)) {
		return interrupted("lock-lost");
	}
	let inventory: Inventory;
	try {
		const docker = openDocker(scope);
		inventory = readAll(docker);
	} catch (error) {
		return interrupted(knownReason(error));
	}
	const remainingContainers = inventory.containers.filter((item) => belongsToProject(item.labels, project));
	const remainingNetworks = inventory.networks.filter((item) => belongsToProject(item.labels, project));
	const remainingVolumes = inventory.volumes.filter((item) => belongsToProject(item.labels, project));
	if (remainingContainers.length + remainingNetworks.length + remainingVolumes.length > 0) {
		const parts: string[] = [];
		if (remainingContainers.length > 0) {
			parts.push("containers");
		}
		if (remainingNetworks.length > 0) {
			parts.push("networks");
		}
		if (remainingVolumes.length > 0) {
			parts.push("volumes");
		}
		return interrupted(`remnants-${parts.join("-")}`);
	}
	return row(project, run, "removed", "removed");
}

export function assessE2e(
	scope: E2eScope,
	id: string,
	mode: "automatic" | { readonly proof: string },
	active?: () => boolean,
): E2eProject {
	const isAutomatic = mode === "automatic";
	const finish = (result: E2eProject): E2eProject => {
		try {
			saveStatus(scope, result);
		} catch {
			// The tree and Docker inventory remain the source of truth if the status cannot be published.
		}
		return result;
	};
	if (isAutomatic && scope.pin.reapE2E !== true) {
		return row(id, null, "unverified", "not-opted-in");
	}
	if (!MANAGED_PROJECT.test(id)) {
		return row(id, null, "blocked", LEGACY_PROJECT.test(id) ? "legacy-excluded" : "invalid-project-name");
	}
	if (!held(scope)) {
		return row(id, null, "blocked", "request-expired-or-lock-lost");
	}
	const now = clockOf(scope);
	if (now === undefined) {
		return row(id, null, "blocked", "request-expired-or-lock-lost");
	}
	let expires: number;
	let suppliedDigest: string | undefined;
	if (isAutomatic) {
		expires = now + E2E_PROOF_MS;
		if (!Number.isSafeInteger(expires)) {
			return row(id, null, "blocked", "request-expired-or-lock-lost");
		}
	} else {
		const parsed = validateProof(scope, mode.proof);
		if (!parsed) {
			return row(id, null, "blocked", "request-expired-or-lock-lost");
		}
		expires = parsed.expires;
		suppliedDigest = parsed.digest;
	}
	const requestActive = () => activeReader(active);
	if (!guardedCurrent(scope, requestActive, expires)) {
		return row(id, null, "blocked", "request-expired-or-lock-lost");
	}
	let initial: Evaluation;
	try {
		const docker = openDocker(scope);
		const inventory = readAll(docker);
		initial = evaluate(scope, id, inventory, expires, false);
	} catch (error) {
		return finish(row(id, null, "blocked", knownReason(error)));
	}
	if (initial.result.state !== "eligible") {
		return finish(initial.result);
	}
	if (!isAutomatic && initial.fingerprint !== suppliedDigest) {
		return finish(row(id, initial.result.run, "blocked", "proof-changed"));
	}
	const snapshot = initial.snapshot;
	if (!snapshot) {
		return finish(row(id, initial.result.run, "blocked", "changed"));
	}
	const result = removeProject(scope, id, snapshot, requestActive, expires);
	return finish(result);
}
