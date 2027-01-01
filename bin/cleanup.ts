import { parseArgs } from "node:util";
import { write } from "../cli/terminal.ts";
import { artifactInventory } from "../host/artifact-inventory.ts";
import { performCleanup, requestWatchCleanup } from "../host/cleanup-control.ts";
import {
	artifactMode,
	type CleanupRequest,
	cleanupApplies,
	cleanupHandshake,
	cleanupRequest,
	cleanupScopeKey,
	MAX_CANDIDATES,
	MAX_REPLY_BYTES,
	manualMode,
} from "../host/cleanup-protocol.ts";
import { configPathOf, type MachineConfig, readMachineConfig } from "../host/config.ts";
import { dockerCacheStatus } from "../host/docker-cache-state.ts";
import { e2eScope } from "../host/docker-cleanup-scope.ts";
import { e2eStatus } from "../host/e2e-status.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { liveWatchOf, takeWatchLock } from "../host/lock-file.ts";
import { privateFolder } from "../host/private-inventory.ts";
import {
	type CleanupReport,
	type CleanupRun,
	type CleanupScope,
	cleanupIds,
	cleanupReport,
	cleanupStatus,
} from "../host/retirement-record.ts";
import { type Settings, settingsOf } from "../host/settings.ts";
import { hostsOfThisTick } from "../host/watch-hosts.ts";
import type { LimenParts } from "./parts.ts";

const OPTIONS = {
	json: { type: "boolean" },
	expanded: { type: "boolean" },
	"inventory-only": { type: "boolean" },
	"last-run": { type: "string" },
	run: { type: "string", multiple: true },
	legacy: { type: "boolean" },
	candidate: { type: "string", multiple: true },
	"e2e-candidate": { type: "string", multiple: true },
} as const;

const cleanupHosts = (parts: LimenParts["watch"], config: MachineConfig, settings: Settings) =>
	hostsOfThisTick(
		{ ...parts, memory: new Map(), print: () => undefined, cleanupReadOnly: true },
		settings,
		config.repositories,
		new Map(),
		[],
	);

async function manualPages(handshake: ReturnType<typeof cleanupHandshake>, request: CleanupRequest, lastRun?: string) {
	const ids = cleanupIds(handshake.root);
	const focused = ids.indexOf(lastRun ?? "");
	if (focused >= 0) {
		ids.push(...ids.splice(focused, 1));
	}
	const runs: CleanupRun[] = [];
	const pageSize = 12;
	if (!ids.length) {
		return requestWatchCleanup(handshake, request);
	}
	let bytes = 0;
	for (let start = 0; start < ids.length; start += pageSize) {
		const page = ids.slice(start, start + pageSize);
		const report = await requestWatchCleanup(handshake, { ...request, previewRuns: page });
		bytes += Buffer.byteLength(JSON.stringify(report));
		if (bytes > MAX_REPLY_BYTES) {
			throw Error("inventory-limit");
		}
		if (report.runs.some((row) => !row.run || !page.includes(row.run))) {
			throw Error("incompatible-watch-preview");
		}
		runs.push(...report.runs);
	}
	return { ...cleanupReport(handshake.root, runs), kind: "manual" as const };
}

async function previewOrApply(
	root: string,
	parts: LimenParts["watch"],
	config: MachineConfig | string,
	request: CleanupRequest,
	lastRun?: string,
): Promise<CleanupReport> {
	if (typeof config === "string") {
		throw Error("cleanup-configuration-unavailable");
	}
	if (request.e2eCandidates?.length && !config.cleanup?.docker) {
		throw Error("docker-not-configured");
	}
	const settings = settingsOf(config, { machine: undefined, places: undefined }, parts);
	const key = cleanupScopeKey(config, settings, parts.platform);
	privateFolder(root);
	const lock = takeWatchLock(root, process.pid, false);
	if (typeof lock === "string") {
		const pid = liveWatchOf(root);
		if (pid === undefined) {
			throw Error("watch-lock-unavailable");
		}
		const handshake = cleanupHandshake(root, key, pid);
		if (request.previewRuns) {
			const report = await requestWatchCleanup(handshake, request);
			if (report.runs.some((row) => !row.run || !request.previewRuns?.includes(row.run))) {
				throw Error("incompatible-watch-preview");
			}
			return report;
		}
		return request.mode === "manual-preview"
			? manualPages(handshake, request, lastRun)
			: requestWatchCleanup(handshake, request);
	}
	try {
		const hosts =
			request.mode !== "discard-work" &&
			!manualMode(request.mode) &&
			(!cleanupApplies(request.mode) || request.candidates.length)
				? await cleanupHosts(parts, config, settings)
				: new Map();
		const scope: CleanupScope = {
			root,
			platform: parts.platform,
			key: `${key}:standalone`,
			now: parts.now,
			held: lock.held,
			manualRepositories: config.repositories,
			host: (repository) => {
				const host = hosts.get(repository);
				return typeof host === "object" ? host : undefined;
			},
		};
		const e2e =
			artifactMode(request.mode) || request.mode === "discard-work" ? undefined : e2eScope(scope, config, parts);
		return performCleanup(e2e ? { ...scope, e2e } : scope, request);
	} finally {
		lock.release();
	}
}

function localStatus(root: string, parts: LimenParts["watch"], config: MachineConfig | string): CleanupReport {
	const report = cleanupStatus(root);
	const scope =
		typeof config === "string"
			? undefined
			: e2eScope(
					{
						root,
						key: "",
						platform: parts.platform,
						now: parts.now,
						held: () => false,
						host: () => undefined,
					},
					config,
					parts,
				);
	return scope
		? { ...report, docker: { context: scope.pin.context, projects: e2eStatus(scope), cache: dockerCacheStatus(scope) } }
		: report;
}

function cleanupOptions(mode: "status" | CleanupRequest["mode"], args: readonly string[]) {
	const { values } = parseArgs({ args: [...args], options: OPTIONS });
	if (
		!values.json ||
		(values.run &&
			(mode !== "manual-preview" ||
				values["last-run"] !== undefined ||
				values.run.length > MAX_CANDIDATES ||
				new Set(values.run).size !== values.run.length ||
				values.run.includes(""))) ||
		(values["last-run"] !== undefined && mode !== "manual-preview") ||
		(values.expanded !== undefined && mode !== "artifact-preview") ||
		(values["inventory-only"] && !values.expanded) ||
		((mode === "status" || artifactMode(mode)) && values.legacy !== undefined) ||
		((mode === "status" || values.expanded) && (values.candidate || values["e2e-candidate"]))
	) {
		throw Error("invalid-cleanup-arguments");
	}
	return values;
}

async function expandedInventory(root: string, watch: LimenParts["watch"], config: MachineConfig | string) {
	if (typeof config === "string") {
		throw Error("cleanup-configuration-unavailable");
	}
	privateFolder(root);
	const settings = settingsOf(config, { machine: undefined, places: undefined }, watch);
	const hosts = await cleanupHosts(watch, config, settings);
	return artifactInventory(root, watch.git, config.repositories, (repository) => {
		const host = hosts.get(repository);
		return typeof host === "object" ? host.gh : undefined;
	});
}

export async function cleanupCommand(
	mode: "status" | CleanupRequest["mode"],
	args: readonly string[],
	{ terminal, watch }: Pick<LimenParts, "terminal" | "watch">,
) {
	let root = "";
	try {
		const values = cleanupOptions(mode, args);
		const places = limenPlacesOf(watch);
		const config = readMachineConfig(configPathOf(undefined, places), watch);
		const here = { ...watch, ...(typeof config === "object" ? { runsFolder: config.runsFolder } : {}) };
		root = limenPlacesOf(here).runs;
		const inventory = values.expanded ? await expandedInventory(root, here, config) : undefined;
		if (values["inventory-only"]) {
			write(terminal, JSON.stringify({ version: 1, kind: "artifact-inventory", inventory }));
			return 0;
		}
		const result =
			mode === "status"
				? localStatus(root, here, config)
				: await previewOrApply(
						root,
						here,
						config,
						{
							...cleanupRequest(mode, values.legacy === true, values.candidate ?? [], values["e2e-candidate"] ?? []),
							...(values.run ? { previewRuns: values.run } : {}),
						},
						values["last-run"],
					);
		write(terminal, JSON.stringify(inventory ? { ...result, inventory } : result));
		const failed = ({ state }: { state: string }) => state !== "removed" && state !== "absent";
		return mode !== "status" &&
			cleanupApplies(mode) &&
			(result.runs.some(failed) || result.docker?.projects.some(failed))
			? 1
			: 0;
	} catch (error) {
		const message = error instanceof Error ? error.message : "";
		const reason = /^[a-z-]+$/.test(message) ? message : "cleanup-unavailable";
		write(terminal, JSON.stringify({ ...cleanupReport(root, []), error: reason }));
		return 1;
	}
}
