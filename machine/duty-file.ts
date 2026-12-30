import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";

export function replaceFile(file: string, text: string): void {
	const unfinished = `${file}.${process.pid}.${randomUUID()}.tmp`;
	try {
		writeFileSync(unfinished, text, { flag: "wx", mode: 0o600 });
		renameSync(unfinished, file);
	} finally {
		rmSync(unfinished, { force: true });
	}
}
