import { relative } from "node:path";
import {
	type CommandVariables,
	commandVariablesProblemOf,
	isCommandVariables,
	machServiceProblemOf,
	NO_SANDBOX,
	platformProblemOf,
	SANDBOX_NAMES,
	type SandboxName,
	sandboxNamed,
	sandboxOfThePlatform,
} from "../extension/sandbox-settings.ts";
import { absolutePathsAt, type Fields, listAt, partOf, textAt } from "./config-fields.ts";
import { hiddenFoldersOf, type MachineOfTheSandbox, type SandboxConfig } from "./sandbox-choice.ts";

type FieldOfFolders = "readOnlyFolders" | "writableFolders";

const WRITABLE_FOLDERS_FIELD = "writableFolders";
const MACH_SERVICES_FIELD = "machServices";
const LOCAL_SOCKETS_FIELD = "localSockets";
const COMMAND_VARIABLES_FIELD = "commandVariables";
const RUNS_FOLDER_FIELD = "runsFolder";
export const SANDBOX_FIELDS = [
	"sandbox",
	"readOnlyFolders",
	WRITABLE_FOLDERS_FIELD,
	MACH_SERVICES_FIELD,
	LOCAL_SOCKETS_FIELD,
	COMMAND_VARIABLES_FIELD,
	RUNS_FOLDER_FIELD,
] as const;
const ABSOLUTE_PATH = /^\/\S*$/;
const SANDBOX_THAT_LOOKS_UP_MACH_SERVICES: SandboxName = "sandbox-exec";
const SANDBOX_THAT_NAMES_LOCAL_SOCKETS: SandboxName = "sandbox-exec";

const holdsTheHome = (folder: string, home: string) => !relative(folder, home).startsWith("..");
const isInside = (folder: string, root: string) => !relative(root, folder).startsWith("..");

function sandboxNameAt(value: unknown, machine: MachineOfTheSandbox): SandboxName {
	const name = sandboxNamed(typeof value === "string" ? value : undefined);
	if (!name) {
		throw new Error(`the field "sandbox" must be one of ${SANDBOX_NAMES.join(", ")}`);
	}
	const problem = platformProblemOf(name, machine.platform);
	if (problem !== undefined) {
		throw new Error(`the field "sandbox" names ${problem}`);
	}
	return name;
}

function foldersAt(value: unknown, field: FieldOfFolders, machine: MachineOfTheSandbox): string[] {
	const folders = absolutePathsAt(value, field);
	const holdsTheHomeFolder = folders.find((folder) => holdsTheHome(folder, machine.home));
	if (holdsTheHomeFolder !== undefined) {
		throw new Error(`the field "${field}" names ${holdsTheHomeFolder}, which holds the home folder`);
	}
	return folders;
}

function machServicesAt(value: unknown, sandbox: SandboxName): string[] {
	const entries = listAt(value, MACH_SERVICES_FIELD, /^/);
	entries.forEach((entry, index) => {
		const problem = machServiceProblemOf(entry);
		if (problem !== undefined) {
			throw new Error(`the field "${MACH_SERVICES_FIELD}[${index}]" ${problem}`);
		}
	});
	if (sandbox !== SANDBOX_THAT_LOOKS_UP_MACH_SERVICES) {
		throw new Error(
			`the field "${MACH_SERVICES_FIELD}" needs the sandbox ${SANDBOX_THAT_LOOKS_UP_MACH_SERVICES}, because only it looks up Mach services, and the sandbox is ${sandbox}`,
		);
	}
	return entries;
}

function localSocketsAt(value: unknown, sandbox: SandboxName): string[] {
	const sockets = absolutePathsAt(value, LOCAL_SOCKETS_FIELD);
	if (sandbox !== SANDBOX_THAT_NAMES_LOCAL_SOCKETS) {
		throw new Error(
			`the field "${LOCAL_SOCKETS_FIELD}" needs the sandbox ${SANDBOX_THAT_NAMES_LOCAL_SOCKETS}, because only its profile opens a Unix socket by its path, and the sandbox is ${sandbox}`,
		);
	}
	return sockets;
}

function commandVariablesAt(value: unknown, sandbox: SandboxName): CommandVariables {
	if (!isCommandVariables(value)) {
		throw new Error(`the field "${COMMAND_VARIABLES_FIELD}" ${commandVariablesProblemOf(value)}`);
	}
	if (sandbox === NO_SANDBOX && Object.keys(value).length > 0) {
		throw new Error(
			`the field "${COMMAND_VARIABLES_FIELD}" needs a sandbox, because with the sandbox ${NO_SANDBOX} a command runs with the environment of the engine, which this field does not change`,
		);
	}
	return { ...value };
}

function problemOfARunsFolder(folder: string, home: string): string | undefined {
	if (!ABSOLUTE_PATH.test(folder)) {
		return `must be text of the form ${ABSOLUTE_PATH.source}`;
	}
	return holdsTheHome(folder, home) ? `names ${folder}, which holds the home folder` : undefined;
}

function runsFolderAt(value: unknown, machine: MachineOfTheSandbox): string {
	const folder = textAt(value, RUNS_FOLDER_FIELD, /^/);
	const problem = problemOfARunsFolder(folder, machine.home);
	if (problem !== undefined) {
		throw new Error(`the field "${RUNS_FOLDER_FIELD}" ${problem}`);
	}
	return folder;
}

export function refuseAnEntryInAWritableFolder(
	entries: readonly string[],
	field: string,
	listed: readonly string[],
): void {
	for (const entry of entries) {
		const listedAbove = listed.find((each) => isInside(entry, each));
		if (listedAbove !== undefined) {
			throw new Error(
				`the field "${field}" names ${entry}, which is inside ${listedAbove}, a folder of the field "${WRITABLE_FOLDERS_FIELD}": a command that writes that folder could put a symbolic link in the place of the entry, and the next run would open what the link leads to`,
			);
		}
	}
}

function refuseAWritableFolderAtAFolderThatACommandCannotOpenOrWrites(
	config: SandboxConfig,
	machine: MachineOfTheSandbox,
): void {
	const hidden = hiddenFoldersOf(machine, config.runsFolder);
	const listed = config.writableFolders ?? [];
	refuseAnEntryInAWritableFolder(config.readOnlyFolders ?? [], "readOnlyFolders", listed);
	refuseAnEntryInAWritableFolder(config.localSockets ?? [], LOCAL_SOCKETS_FIELD, listed);
	for (const folder of listed) {
		const hiddenAbove = hidden.find((each) => isInside(folder, each));
		if (hiddenAbove !== undefined) {
			throw new Error(
				`the field "${WRITABLE_FOLDERS_FIELD}" names ${folder}, which is inside ${hiddenAbove}, a folder of Limen that a command of a run cannot open`,
			);
		}
		const hiddenBelow = hidden.find((each) => isInside(each, folder));
		if (hiddenBelow !== undefined) {
			throw new Error(
				`the field "${WRITABLE_FOLDERS_FIELD}" names ${folder}, which holds ${hiddenBelow}, a folder of Limen that a command of a run cannot open: a command that writes the outer folder could move a folder between them, and open the folder of Limen under the new name`,
			);
		}
		const listedAbove = listed.find((each) => each !== folder && isInside(folder, each));
		if (listedAbove !== undefined) {
			throw new Error(
				`the field "${WRITABLE_FOLDERS_FIELD}" names ${folder}, which is inside ${listedAbove}, another folder of the field: a command that writes the outer folder could put a symbolic link on the path of the inner one, and the outer folder opens the inner one already`,
			);
		}
	}
}

export function sandboxFieldsOf(top: Fields, machine: MachineOfTheSandbox): SandboxConfig {
	const sandbox = "sandbox" in top ? sandboxNameAt(top.sandbox, machine) : undefined;
	const chosen = sandbox ?? sandboxOfThePlatform(machine.platform);
	const config: SandboxConfig = {
		...(sandbox !== undefined ? { sandbox } : {}),
		...partOf(top, ["readOnlyFolders", WRITABLE_FOLDERS_FIELD], (value, field) => foldersAt(value, field, machine)),
		...(MACH_SERVICES_FIELD in top ? { machServices: machServicesAt(top[MACH_SERVICES_FIELD], chosen) } : {}),
		...(LOCAL_SOCKETS_FIELD in top ? { localSockets: localSocketsAt(top[LOCAL_SOCKETS_FIELD], chosen) } : {}),
		...(COMMAND_VARIABLES_FIELD in top
			? { commandVariables: commandVariablesAt(top[COMMAND_VARIABLES_FIELD], chosen) }
			: {}),
		...(RUNS_FOLDER_FIELD in top ? { runsFolder: runsFolderAt(top[RUNS_FOLDER_FIELD], machine) } : {}),
	};
	refuseAWritableFolderAtAFolderThatACommandCannotOpenOrWrites(config, machine);
	return config;
}
