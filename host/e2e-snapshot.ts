import { createHash } from "node:crypto";
import { type Inventory, openDocker, readAll, sortedLabelEntries } from "./e2e-inventory.ts";
import {
	canonicalRegistration,
	type E2eRegistration,
	groupPresence,
	REGISTRATION_KEYS,
	readRegistration,
	registrationMatches,
} from "./e2e-registration.ts";
import {
	clockOf,
	currentRunAccepted,
	E2E_PROOF_MS,
	type E2eProject,
	type E2eScope,
	held,
	knownReason,
	LABEL_KEYS,
	LEGACY_PREFIXES,
	LEGACY_PROJECT,
	MANAGED_PREFIXES,
	MANAGED_PROJECT,
	refuse,
	rootInfo,
	row,
} from "./e2e-state.ts";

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

export function belongsToProject(labels: ReadonlyMap<string, string>, project: string): boolean {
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

export function ensureSameResources(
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

export function ensureUnused(inventory: Inventory, snapshot: SnapshotResources): void {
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

export type SnapshotResources = {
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

export type Snapshot = SnapshotResources & {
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

export type Evaluation = {
	readonly result: E2eProject;
	readonly snapshot?: Snapshot;
	readonly fingerprint?: string;
};

export function evaluate(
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
