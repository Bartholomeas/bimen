import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { COMMAND_NAME } from "../host/command-name.ts";
import { type Environment, limenPlacesOf } from "../host/limen-home.ts";
import { replaceFile } from "./duty-file.ts";
import { dutyPlacesOf } from "./duty-journal.ts";
import { type ServiceFacts, whyTheCommandFailed } from "./update-service.ts";

export const LABEL_OF_THE_DUTY_AGENT = "bimen.duty";

export type DutyServiceFacts = ServiceFacts & {
	readonly environment: Environment;
	readonly sleep: (ms: number) => Promise<unknown>;
};

const TEMPLATE = join(
	dirname(fileURLToPath(import.meta.url)),
	"..",
	"templates",
	"service",
	`${LABEL_OF_THE_DUTY_AGENT}.plist`,
);
const PATH_OF_A_BARE_SYSTEM = "/usr/bin:/bin:/usr/sbin:/sbin";
const MOST_LOOKS_FOR_THE_END = 50;
const MS_BETWEEN_TWO_LOOKS = 100;

const domainOf = ({ uid }: DutyServiceFacts) => `gui/${uid}`;
const targetOf = (facts: DutyServiceFacts) => `${domainOf(facts)}/${LABEL_OF_THE_DUTY_AGENT}`;
const plistIn = (home: string) => join(home, "Library", "LaunchAgents", `${LABEL_OF_THE_DUTY_AGENT}.plist`);
const launcherIn = (home: string) => join(home, ".local", "bin", COMMAND_NAME);

export const dutyIsOn = (facts: DutyServiceFacts) =>
	facts.platform === "darwin" && facts.program("launchctl")({ argv: ["print", targetOf(facts)] }).status === 0;

export function whyDutyCannotRun(facts: DutyServiceFacts): string | undefined {
	if (facts.platform !== "darwin") {
		return "The duty agent runs only on macOS.";
	}
	const needed = [launcherIn(facts.home), dutyPlacesOf(facts).agent];
	const missing = needed.find((file) => !existsSync(file));
	return missing && `The duty agent needs the executable ${missing}, and it does not exist.`;
}

const inXml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function renderedPlist(facts: DutyServiceFacts): string {
	const { folder, log } = dutyPlacesOf(facts);
	const values: Readonly<Record<string, string>> = {
		LAUNCHER: launcherIn(facts.home),
		PATH: facts.environment.PATH || PATH_OF_A_BARE_SYSTEM,
		CONFIG: limenPlacesOf(facts).configFile,
		FOLDER: folder,
		LOG: log,
	};
	return readFileSync(TEMPLATE, "utf8").replace(/@([A-Z]+)@/g, (token, name: string) => inXml(values[name] ?? token));
}

async function stopped(facts: DutyServiceFacts): Promise<string | undefined> {
	if (!dutyIsOn(facts)) {
		return undefined;
	}
	const problem = whyTheCommandFailed(facts, { binary: "launchctl", argv: ["bootout", targetOf(facts)] });
	for (let look = 0; look < MOST_LOOKS_FOR_THE_END; look++) {
		if (!dutyIsOn(facts)) {
			return undefined;
		}
		await facts.sleep(MS_BETWEEN_TWO_LOOKS);
	}
	return problem ?? "launchctl still runs the duty agent after bootout.";
}

export async function turnDutyOn(facts: DutyServiceFacts): Promise<string | undefined> {
	const problem = whyDutyCannotRun(facts) ?? (await stopped(facts));
	if (problem) {
		return problem;
	}
	const plist = plistIn(facts.home);
	mkdirSync(dirname(plist), { recursive: true });
	mkdirSync(dutyPlacesOf(facts).folder, { recursive: true, mode: 0o700 });
	replaceFile(plist, renderedPlist(facts));
	return whyTheCommandFailed(facts, { binary: "launchctl", argv: ["bootstrap", domainOf(facts), plist] });
}

export async function turnDutyOff(facts: DutyServiceFacts): Promise<string | undefined> {
	const problem = await stopped(facts);
	if (!problem) {
		rmSync(plistIn(facts.home), { force: true });
	}
	return problem;
}
