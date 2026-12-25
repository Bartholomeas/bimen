import { hash } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { SHARED_FOLDER_IN_THE_RUNS_FOLDER } from "../extension/sandbox-plan.ts";
import { type ManagedE2eEnvironment, NO_SANDBOX, sandboxOfThePlatform } from "../extension/sandbox-settings.ts";
import type { MachineConfig } from "./config.ts";
import type { DockerPin } from "./docker-pin.ts";
import type { E2eScope } from "./e2e-cleanup.ts";
import { privateFolder } from "./private-inventory.ts";
import { type CleanupScope, cleanupRunRepository } from "./retirement.ts";

const BEDE = "bartholomeas/bede-app";
const ownerOf = (hostName: string, root: string) => `${hostName}:${hash("sha256", root)}`;

function clientDirectory(home: string) {
	const path = join(home, ".docker");
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

type DockerHost = { readonly hostName: string; readonly home: string };

export function e2eScope(scope: CleanupScope, config: MachineConfig, host: DockerHost): E2eScope | undefined {
	const pin = config.cleanup?.docker;
	if (!pin) {
		return undefined;
	}
	const allowed = config.repositories.some((repository) => repository.toLowerCase() === BEDE);
	const { root, key, now, held } = scope;
	return {
		root,
		key,
		now,
		held,
		owner: ownerOf(host.hostName, root),
		pin,
		clientDir: clientDirectory(host.home),
		writableFolders: config.writableFolders ?? [],
		rootOwnedCacheInstall: (config.sandbox ?? sandboxOfThePlatform(scope.platform)) === NO_SANDBOX,
		acceptsRun: (id) => allowed && cleanupRunRepository(root, id)?.toLowerCase() === BEDE,
	};
}

export function managedE2eEnvironment(pin: DockerPin | undefined, repository: string, root: string, host: DockerHost) {
	if (!pin?.reapE2E || repository.toLowerCase() !== BEDE) {
		return undefined;
	}
	return (run: string, sandbox: string, shared: string | undefined): ManagedE2eEnvironment | undefined => {
		// The current bwrap policy isolates PIDs. Do not register a runner the host cannot observe.
		if (sandbox !== "sandbox-exec" || shared !== join(root, SHARED_FOLDER_IN_THE_RUNS_FOLDER)) {
			return undefined;
		}
		try {
			privateFolder(root);
			return {
				LIMEN_E2E_OWNER: ownerOf(host.hostName, root),
				LIMEN_E2E_RUN: run,
				LIMEN_E2E_STATE_DIR: join(shared, "e2e"),
				LIMEN_E2E_CONTEXT: pin.context,
				LIMEN_E2E_SOCKET: pin.socketPath,
				LIMEN_E2E_DAEMON: pin.daemonId,
				LIMEN_E2E_DOCKER_CONFIG: clientDirectory(host.home),
			};
		} catch {
			return undefined;
		}
	};
}
