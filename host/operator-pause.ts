import { existsSync } from "node:fs";
import { join } from "node:path";

export const OPERATOR_PAUSE_FILE = ".operator-pause";

export const operatorPauseFileIn = (runsRoot: string) => join(runsRoot, OPERATOR_PAUSE_FILE);

export const operatorPausedIn = (runsRoot: string) => existsSync(operatorPauseFileIn(runsRoot));
