import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { repeatedKeys } from "../extension/references.ts";
import { sandboxOfThePlatform } from "../extension/sandbox-settings.ts";
import type { Limits } from "../loop/world.ts";
import { type ArtifactRecipes, artifactRecipes, type MergeChecks, mergeChecks } from "./artifact-config.ts";
import {
	absolutePathAt,
	listAt,
	listedAt,
	NAME_IN_A_LABEL,
	objectAt,
	partOf,
	textAt,
	wholeNumberAbove0,
	wrong,
} from "./config-fields.ts";
import type { DockerPin } from "./docker-pin.ts";
import { type EngineConfig, engineAt, enginesAt, extensionGrantsOf, extensionListsOf } from "./engine-config.ts";
import { messageOf } from "./error-facts.ts";
import type { LimenPlaces } from "./limen-home.ts";
import { checkReferenceBoundary, type Grants, grantsOf } from "./reference-grants.ts";
import { type MachineOfTheSandbox, type SandboxConfig, sandboxChoiceOf } from "./sandbox-choice.ts";
import { refuseAnEntryInAWritableFolder, sandboxFieldsOf } from "./sandbox-config.ts";
import { type SkillGrant, skillGrants } from "./skills.ts";
import { type TraceProjects, traceProjectsOf } from "./trace-projects.ts";

export { NAME_IN_A_LABEL } from "./config-fields.ts";
export type { EngineDefaults } from "./engine-config.ts";

type ConfiguredLimits = Partial<Limits> & { readonly tickMs?: number; readonly mostRunsAtOneTime?: number };
export type MachineConfig = SandboxConfig &
	EngineConfig & {
		readonly file: string;
		readonly repositories: readonly string[];
		readonly pushOnEvents?: readonly string[];
		readonly taskOwnerIds?: Readonly<Record<string, number>>;
		readonly targetBranches?: Readonly<Record<string, string>>;
		readonly baseArtifacts?: ArtifactRecipes;
		readonly mergeCheck?: MergeChecks;
		readonly references?: Grants;
		readonly knowledge?: Grants;
		readonly skills?: Readonly<Record<string, SkillGrant>>;
		readonly traceProjects?: TraceProjects;
		readonly machine?: string;
		readonly places?: readonly string[];
		readonly limits: ConfiguredLimits;
		readonly cleanup?: { readonly docker?: DockerPin };
	};
type ConfigPath = { readonly path: string };

const LIMIT_FIELDS = [
	"tickMs",
	"renewMs",
	"leaseMs",
	"stallMs",
	"mostRunMs",
	"mostRunsForOneIssue",
	"mostReviewRounds",
	"mostRunsAtOneTime",
] as const;
const WRITABLE_FOLDERS_FIELD = "writableFolders";
const MACH_SERVICES_FIELD = "machServices";
const LOCAL_SOCKETS_FIELD = "localSockets";
const COMMAND_VARIABLES_FIELD = "commandVariables";
const RUNS_FOLDER_FIELD = "runsFolder";
const TOP_FIELDS = [
	"repositories",
	"pushOnEvents",
	"taskOwnerIds",
	"targetBranches",
	"baseArtifacts",
	"machine",
	"places",
	"limits",
	"engine",
	"engines",
	"extensionGrants",
	"references",
	"knowledge",
	"skills",
	"traceProjects",
	"cleanup",
	"mergeCheck",
	"sandbox",
	"readOnlyFolders",
	WRITABLE_FOLDERS_FIELD,
	MACH_SERVICES_FIELD,
	LOCAL_SOCKETS_FIELD,
	COMMAND_VARIABLES_FIELD,
	RUNS_FOLDER_FIELD,
] as const;
export const REPOSITORY_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const thisMachine = (): MachineOfTheSandbox => ({
	platform: process.platform,
	home: homedir(),
	environment: process.env,
});

function taskOwners(value: unknown, repositories: readonly string[]) {
	const ids = objectAt(value, "taskOwnerIds", repositories);
	return Object.fromEntries(
		Object.entries(ids).map(([name, id]) => [name.toLowerCase(), wholeNumberAbove0(id, `taskOwnerIds.${name}`)]),
	);
}

function cleanupDockerAt(value: unknown, repositories: readonly string[]): DockerPin {
	const fields = objectAt(value, "cleanup.docker", [
		"context",
		"socketPath",
		"daemonId",
		"e2eRepository",
		"reapE2E",
		"defaultCacheMaxBytes",
		"maintenanceScript",
	]);
	if ("reapE2E" in fields && typeof fields.reapE2E !== "boolean") {
		throw wrong("cleanup.docker.reapE2E", "must be a boolean");
	}
	if (fields.reapE2E === true && !("e2eRepository" in fields)) {
		throw wrong("cleanup.docker.reapE2E", 'needs the field "cleanup.docker.e2eRepository"');
	}
	const e2eRepository = () => {
		const name = textAt(fields.e2eRepository, "cleanup.docker.e2eRepository", REPOSITORY_NAME);
		listedAt([name], "cleanup.docker.e2eRepository", repositories);
		return name;
	};
	return {
		context: textAt(fields.context, "cleanup.docker.context", /^[A-Za-z0-9][A-Za-z0-9_.-]*$/),
		socketPath: absolutePathAt(fields.socketPath, "cleanup.docker.socketPath"),
		daemonId: textAt(fields.daemonId, "cleanup.docker.daemonId", /^[A-Za-z0-9][A-Za-z0-9:_.-]*$/),
		...("e2eRepository" in fields ? { e2eRepository: e2eRepository() } : {}),
		...(typeof fields.reapE2E === "boolean" ? { reapE2E: fields.reapE2E } : {}),
		...("defaultCacheMaxBytes" in fields
			? { defaultCacheMaxBytes: wholeNumberAbove0(fields.defaultCacheMaxBytes, "cleanup.docker.defaultCacheMaxBytes") }
			: {}),
		...("maintenanceScript" in fields
			? { maintenanceScript: absolutePathAt(fields.maintenanceScript, "cleanup.docker.maintenanceScript") }
			: {}),
	};
}

function cleanupAt(value: unknown, repositories: readonly string[]): NonNullable<MachineConfig["cleanup"]> {
	const fields = objectAt(value, "cleanup", ["docker"]);
	return "docker" in fields ? { docker: cleanupDockerAt(fields.docker, repositories) } : {};
}

const RESERVED_TARGET = /^(?:run|refs|heads|tags|remotes|origin|HEAD)(?:\/|$)/i;
const PSEUDO_REF =
	/^(?:(?:FETCH|ORIG|MERGE|REBASE|REVERT|BISECT|CHERRY_PICK)_HEAD|AUTO_MERGE|MERGE_AUTOSTASH|BISECT_EXPECTED_REV)$/i;
const OBJECT_ID = /^[a-f0-9]{4,64}$/i;

function isTargetBranch(branch: unknown): branch is string {
	return (
		typeof branch === "string" &&
		!RESERVED_TARGET.test(branch) &&
		!PSEUDO_REF.test(branch) &&
		!OBJECT_ID.test(branch) &&
		!branch.includes("..") &&
		branch.split("/").every((part) => /^[a-z0-9_][a-z0-9_.-]*$/i.test(part) && !/\.(?:lock)?$/i.test(part))
	);
}

function targetBranchesOf(value: unknown, repositories: readonly string[]) {
	const entries = Object.entries(objectAt(value, "targetBranches"));
	if (!entries.length) {
		throw wrong("targetBranches", "must map at least one listed repository to a branch");
	}
	const targets: Record<string, string> = {};
	for (const [name, branch] of entries) {
		if (!repositories.includes(name) || name.split("/").some((part) => part === "." || part === "..")) {
			throw wrong("targetBranches", 'must name full repositories exactly as listed in "repositories"');
		}
		if (!isTargetBranch(branch)) {
			throw wrong(`targetBranches.${name}`, "must be a safe short branch name, not a revision, ref path or run branch");
		}
		targets[name.toLowerCase()] = branch;
	}
	return targets;
}

function configFrom(file: string, content: unknown, machine: MachineOfTheSandbox): MachineConfig {
	const top = objectAt(content, undefined, TOP_FIELDS);
	const limits = objectAt(top.limits ?? {}, "limits", LIMIT_FIELDS);
	const repositories = listAt(top.repositories, "repositories", REPOSITORY_NAME);
	const sandbox = sandboxFieldsOf(top, machine);
	const chosen = sandbox.sandbox ?? sandboxOfThePlatform(machine.platform);
	if ("references" in top || "knowledge" in top) {
		checkReferenceBoundary(sandboxChoiceOf(sandbox, machine), file);
	}
	const engine = engineAt(top.engine ?? {});
	const engines = "engines" in top ? enginesAt(top.engines) : undefined;
	for (const { field, paths } of extensionListsOf(engine, engines)) {
		refuseAnEntryInAWritableFolder(paths, field, sandbox.writableFolders ?? []);
	}
	const onEvents = () =>
		listedAt(listAt(top.pushOnEvents, "pushOnEvents", REPOSITORY_NAME), "pushOnEvents", repositories);
	return {
		file,
		repositories,
		...("pushOnEvents" in top ? { pushOnEvents: onEvents() } : {}),
		...("taskOwnerIds" in top ? { taskOwnerIds: taskOwners(top.taskOwnerIds, repositories) } : {}),
		...("targetBranches" in top ? { targetBranches: targetBranchesOf(top.targetBranches, repositories) } : {}),
		...("mergeCheck" in top ? { mergeCheck: mergeChecks(top.mergeCheck, repositories, chosen) } : {}),
		...("baseArtifacts" in top ? { baseArtifacts: artifactRecipes(top.baseArtifacts, repositories, chosen) } : {}),
		...("machine" in top ? { machine: textAt(top.machine, "machine", NAME_IN_A_LABEL) } : {}),
		...("places" in top ? { places: listAt(top.places, "places", NAME_IN_A_LABEL) } : {}),
		limits: partOf(limits, LIMIT_FIELDS, (value, name) => wholeNumberAbove0(value, `limits.${name}`)),
		engine,
		...(engines ? { engines } : {}),
		...("cleanup" in top ? { cleanup: cleanupAt(top.cleanup, repositories) } : {}),
		...("extensionGrants" in top ? { extensionGrants: extensionGrantsOf(top.extensionGrants, repositories) } : {}),
		...sandbox,
		...partOf(top, ["references", "knowledge"], (value, field) => grantsOf(value, repositories, field)),
		...("skills" in top ? { skills: skillGrants(top.skills, repositories) } : {}),
		...("traceProjects" in top ? { traceProjects: traceProjectsOf(top.traceProjects, repositories) } : {}),
	};
}

export const configPathOf = (flag: string | undefined, { configFile }: LimenPlaces) => ({ path: flag || configFile });

const FIELDS_THAT_MAP_NAMES = [
	"skills",
	"knowledge",
	"traceProjects",
	"references",
	"taskOwnerIds",
	"cleanup",
	"targetBranches",
	"engines",
	"extensionGrants",
	"baseArtifacts",
	"mergeCheck",
];

export function parseMachineConfig(text: string): unknown {
	const content: unknown = JSON.parse(text);
	if (typeof content === "object" && content) {
		const field = FIELDS_THAT_MAP_NAMES.find((name) => name in content);
		if (field && repeatedKeys(text, content)) {
			throw new Error(`a configuration with ${field} must have no duplicate JSON keys`);
		}
	}
	return content;
}

export function readMachineConfig(where: ConfigPath, machine = thisMachine()): MachineConfig | string {
	if (!existsSync(where.path)) {
		return `The configuration file ${where.path} does not exist.`;
	}
	let content: unknown;
	try {
		content = parseMachineConfig(readFileSync(where.path, "utf8"));
	} catch (error) {
		return `${where.path} is not JSON: ${messageOf(error)}.`;
	}
	return configOfContent(where.path, content, machine);
}

export function configOfContent(file: string, content: unknown, machine = thisMachine()): MachineConfig | string {
	try {
		return configFrom(file, content, machine);
	} catch (error) {
		return `${file}: ${messageOf(error)}.`;
	}
}
