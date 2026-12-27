import { join } from "node:path";

export const OPERATOR_PAUSE_FILE = ".operator-pause";

export const operatorPauseFileIn = (runsRoot: string) => join(runsRoot, OPERATOR_PAUSE_FILE);
