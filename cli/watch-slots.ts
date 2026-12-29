import { parseArgs } from "node:util";
import type { LimenParts } from "../bin/parts.ts";
import { configPathOf, readMachineConfig } from "../host/config.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { writeOperatorSlots } from "../host/operator-slots.ts";
import { endCommand } from "./end.ts";
import { write } from "./terminal.ts";

const USAGE = "Usage: bimen watch slots <N|default> [--config <file>]";

export function watchSlotsCommand(
	args: readonly string[],
	{ watch, terminal }: Pick<LimenParts, "watch" | "terminal">,
): number {
	const { values, positionals } = parseArgs({
		args: [...args],
		options: { config: { type: "string" } },
		allowPositionals: true,
	});
	if (positionals.length !== 1) {
		throw endCommand(USAGE, 2);
	}
	const value = positionals[0];
	const slots = value === "default" ? undefined : Number(value);
	if (slots !== undefined && (!/^\d+$/.test(value ?? "") || !Number.isSafeInteger(slots))) {
		throw endCommand(USAGE, 2);
	}
	const config = readMachineConfig(configPathOf(values.config, limenPlacesOf(watch)), watch);
	if (typeof config === "string") {
		throw endCommand(config, 1);
	}
	const runs = limenPlacesOf({ ...watch, runsFolder: config.runsFolder }).runs;
	try {
		writeOperatorSlots(runs, slots);
	} catch (error) {
		throw endCommand(error instanceof Error ? error.message : String(error), 1);
	}
	write(
		terminal,
		slots === undefined ? "Worker target cleared. Configured run limits apply." : `Worker target set to ${slots}.`,
	);
	return 0;
}
