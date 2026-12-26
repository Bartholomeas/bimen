import { parseArgs } from "node:util";
import { write } from "../cli/terminal.ts";
import { performCleanup, requestWatchCleanup } from "../host/cleanup-control.ts";
import { type CleanupRequest, cleanupHandshake, cleanupRequest, cleanupScopeKey } from "../host/cleanup-protocol.ts";
import { configPathOf, type MachineConfig, readMachineConfig } from "../host/config.ts";
import { dockerCacheStatus } from "../host/docker-cache-state.ts";
import { e2eScope } from "../host/docker-cleanup-scope.ts";
import { e2eStatus } from "../host/e2e-status.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { liveWatchOf, takeWatchLock } from "../host/lock-file.ts";
import { privateFolder } from "../host/private-inventory.ts";
import { type CleanupReport, type CleanupScope, cleanupReport, cleanupStatus } from "../host/retirement-record.ts";
import { settingsOf } from "../host/settings.ts";
import { hostsOfThisTick } from "../host/watch-hosts.ts";
import type { LimenParts } from "./parts.ts";

const OPTIONS = {
	json: { type: "boolean" },
	legacy: { type: "boolean" },
	candidate: { type: "string", multiple: true },
	"e2e-candidate": { type: "string", multiple: true },
} as const;

async function previewOrApply(
	root: string,
	parts: LimenParts["watch"],
	config: MachineConfig | string,
	request: CleanupRequest,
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
		return requestWatchCleanup(cleanupHandshake(root, key, pid), request);
	}
	try {
		const readonly = { ...parts, memory: new Map(), print: () => undefined, cleanupReadOnly: true };
		const hosts =
			request.mode === "preview" || request.candidates.length
				? await hostsOfThisTick(readonly, settings, config.repositories, new Map(), [])
				: new Map();
		const scope: CleanupScope = {
			root,
			platform: parts.platform,
			key: `${key}:standalone`,
			now: parts.now,
			held: lock.held,
			host: (repository) => {
				const host = hosts.get(repository);
				return typeof host === "object" ? host : undefined;
			},
		};
		const e2e = e2eScope(scope, config, parts);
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

export async function cleanupCommand(
	mode: "status" | "preview" | "apply",
	args: readonly string[],
	{ terminal, watch }: Pick<LimenParts, "terminal" | "watch">,
) {
	let root = "";
	try {
		const { values } = parseArgs({ args: [...args], options: OPTIONS });
		if (!values.json || (mode === "status" && values.legacy !== undefined)) {
			throw Error("invalid-cleanup-arguments");
		}
		if (mode === "status" && (values.candidate?.length || values["e2e-candidate"]?.length)) {
			throw Error("invalid-cleanup-arguments");
		}
		const places = limenPlacesOf(watch);
		const config = readMachineConfig(configPathOf(undefined, places), watch);
		const here = { ...watch, ...(typeof config === "object" ? { runsFolder: config.runsFolder } : {}) };
		root = limenPlacesOf(here).runs;
		const result =
			mode === "status"
				? localStatus(root, here, config)
				: await previewOrApply(
						root,
						here,
						config,
						cleanupRequest(mode, values.legacy === true, values.candidate ?? [], values["e2e-candidate"] ?? []),
					);
		write(terminal, JSON.stringify(result));
		const failed = ({ state }: { state: string }) => state !== "removed" && state !== "absent";
		return mode === "apply" && (result.runs.some(failed) || result.docker?.projects.some(failed)) ? 1 : 0;
	} catch (error) {
		const message = error instanceof Error ? error.message : "";
		const reason = /^[a-z-]+$/.test(message) ? message : "cleanup-unavailable";
		write(terminal, JSON.stringify({ ...cleanupReport(root, []), error: reason }));
		return 1;
	}
}
