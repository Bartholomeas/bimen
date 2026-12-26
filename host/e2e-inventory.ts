import { pinnedDocker } from "./docker-pin.ts";
import {
	type E2eScope,
	FULL_ID,
	jsonObject,
	MOST_INVENTORY_BYTES,
	MOST_LABEL_KEY,
	MOST_LABEL_VALUE,
	MOST_LABELS,
	MOST_OBJECTS,
	pinReason,
	Refusal,
	refuse,
	shortText,
	VOLUME_NAME,
} from "./e2e-state.ts";
import { type Answer, type Exec, execOf } from "./exec.ts";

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

export function compareText(one: string, other: string): number {
	if (one < other) {
		return -1;
	}
	return one === other ? 0 : 1;
}

export function sortedLabelEntries(labels: ReadonlyMap<string, string>): readonly (readonly [string, string])[] {
	return [...labels.entries()].sort(([one], [other]) => compareText(one, other));
}

export type ParsedContainer = {
	readonly id: string;
	readonly name: string;
	readonly labels: ReadonlyMap<string, string>;
	readonly mounts: readonly string[];
	readonly networks: readonly { readonly name: string; readonly id: string }[];
};

export type ParsedNetwork = {
	readonly id: string;
	readonly name: string;
	readonly labels: ReadonlyMap<string, string>;
	readonly containerIds: readonly string[];
};

export type ParsedVolume = {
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

export type Inventory = {
	readonly containers: readonly ParsedContainer[];
	readonly networks: readonly ParsedNetwork[];
	readonly volumes: readonly ParsedVolume[];
};

export function callDocker(docker: Exec, argv: readonly string[], mostBytes: number): Answer {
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

export function readAll(docker: Exec): Inventory {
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

export function openDocker(scope: E2eScope): Exec {
	try {
		const base = scope.exec ?? execOf("docker");
		return pinnedDocker(scope.pin, scope.clientDir, base);
	} catch (error) {
		refuse(pinReason(error));
	}
}
