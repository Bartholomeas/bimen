import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";

export type DeveloperTools = { readonly folder: string; readonly sdk?: string };

const XCODE_SELECT_LINK = "/private/var/db/xcode_select_link";
const XCODE = "/Applications/Xcode.app/Contents/Developer";
const COMMAND_LINE_TOOLS = "/Library/Developer/CommandLineTools";
const SDK_IN_A_DEVELOPER_FOLDER = ["SDKs/MacOSX.sdk", "Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk"];

export function developerToolsOf(
	environment: Readonly<Record<string, string | undefined>>,
): DeveloperTools | undefined {
	const candidates = [environment.DEVELOPER_DIR, COMMAND_LINE_TOOLS, XCODE_SELECT_LINK, XCODE];
	const folder = candidates.flatMap((path) => (path && existsSync(path) ? [realpathSync(path)] : []))[0];
	if (folder === undefined) {
		return undefined;
	}
	const sdk = SDK_IN_A_DEVELOPER_FOLDER.map((path) => join(folder, path)).find((path) => existsSync(path));
	return { folder, ...(sdk ? { sdk } : {}) };
}
