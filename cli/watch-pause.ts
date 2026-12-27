import { lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { LimenParts } from "../bin/parts.ts";
import { configPathOf, readMachineConfig } from "../host/config.ts";
import { codeOf, messageOf } from "../host/error-facts.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { operatorPauseFileIn } from "../host/operator-pause.ts";
import { endCommand } from "./end.ts";
import { write } from "./terminal.ts";

export function watchPauseCommand(
	action: "pause" | "resume",
	args: readonly string[],
	{ watch, terminal }: Pick<LimenParts, "watch" | "terminal">,
): number {
	const { values } = parseArgs({ args: [...args], options: { config: { type: "string" } } });
	const config = readMachineConfig(configPathOf(values.config, limenPlacesOf(watch)), watch);
	if (typeof config === "string") {
		throw endCommand(config, 1);
	}
	const runs = limenPlacesOf({ ...watch, runsFolder: config.runsFolder }).runs;
	const marker = operatorPauseFileIn(runs);
	try {
		if (action === "pause") {
			mkdirSync(runs, { recursive: true, mode: 0o700 });
			try {
				writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
			} catch (error) {
				if (codeOf(error) !== "EEXIST" || !lstatSync(marker).isFile()) {
					throw error;
				}
			}
		} else {
			rmSync(marker, { force: true });
		}
	} catch (error) {
		throw endCommand(messageOf(error), 1);
	}
	write(
		terminal,
		action === "pause"
			? "New runs paused. Current runs continue and publish as usual."
			: "Operator pause cleared. Maintenance and other start limits still apply.",
	);
	return 0;
}
