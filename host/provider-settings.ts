import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EngineChoice } from "./engine.ts";
import {
	AGENT_FOLDER_VARIABLE,
	agentFolderOf,
	type EngineToJudge,
	fieldsInTheFile,
	usesAntigravity,
} from "./own-tools.ts";

type EngineWithSettings = EngineToJudge & Partial<Pick<EngineChoice, "model">>;

const SETTINGS = "settings.json";
const CATALOG_OF_MODELS = "models-store.json";
const SOL = { provider: "openai-codex", model: "gpt-6.2-sol" } as const;
const TOKENS_BEFORE_SOL_COMPACTS = 200_000;
const ANTIGRAVITY_FOLDER = "antigravity-acp-provider";
const ANTIGRAVITY_SETTINGS = `${ANTIGRAVITY_FOLDER}/config.json`;
const ANTIGRAVITY_HOME = `${ANTIGRAVITY_FOLDER}/gemini`;
const ANTIGRAVITY_LOGIN = `${ANTIGRAVITY_HOME}/antigravity-acp`;
const ONLY_THE_OWNER = 0o700;
const ONLY_THE_TOOLS_OF_THE_RUN = {
	enabledTools: [],
	nativeWorkflows: false,
	permissions: "yolo",
	toolActivity: "compact",
} as const;

function linkAllBut(own: string, ofTheOwner: string, folder: string): void {
	const names = existsSync(ofTheOwner) ? readdirSync(ofTheOwner) : [];
	for (const name of names.filter((each) => each !== own)) {
		symlinkSync(join(ofTheOwner, name), join(folder, name));
	}
}

const fieldsIn = (value: unknown): Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? { ...value } : {};

function windowOfSol(ofTheOwner: string): number {
	const { models } = fieldsIn(fieldsInTheFile(join(ofTheOwner, CATALOG_OF_MODELS))[SOL.provider]);
	const sol = Array.isArray(models) ? models.map(fieldsIn).find(({ id }) => id === SOL.model) : undefined;
	return typeof sol?.contextWindow === "number" ? sol.contextWindow : 0;
}

function settingsOfSol(ofTheOwner: string, reserveTokens: number): Record<string, unknown> {
	const settings = fieldsInTheFile(join(ofTheOwner, SETTINGS));
	const compaction = fieldsIn(settings.compaction);
	const overrides = fieldsIn(compaction.modelOverrides);
	const key = `${SOL.provider}/${SOL.model}`;
	const modelOverrides = { ...overrides, [key]: { ...fieldsIn(overrides[key]), reserveTokens } };
	return { ...settings, compaction: { ...compaction, modelOverrides } };
}

export function settingsOfTheProvider(engine: EngineWithSettings, folder: string): Readonly<Record<string, string>> {
	const ofTheOwner = agentFolderOf(engine.environment);
	if (engine.provider === SOL.provider && engine.model === SOL.model) {
		const reserveTokens = windowOfSol(ofTheOwner) - TOKENS_BEFORE_SOL_COMPACTS;
		if (reserveTokens <= 0) {
			return {};
		}
		mkdirSync(folder, { recursive: true, mode: ONLY_THE_OWNER });
		linkAllBut(SETTINGS, ofTheOwner, folder);
		writeFileSync(join(folder, SETTINGS), `${JSON.stringify(settingsOfSol(ofTheOwner, reserveTokens), null, 2)}\n`);
		return { [AGENT_FOLDER_VARIABLE]: folder };
	}
	if (!usesAntigravity(engine)) {
		return {};
	}
	mkdirSync(join(folder, ANTIGRAVITY_HOME), { recursive: true, mode: ONLY_THE_OWNER });
	linkAllBut(ANTIGRAVITY_FOLDER, ofTheOwner, folder);
	if (existsSync(join(ofTheOwner, ANTIGRAVITY_LOGIN))) {
		symlinkSync(join(ofTheOwner, ANTIGRAVITY_LOGIN), join(folder, ANTIGRAVITY_LOGIN));
	}
	const ofTheRun = { ...fieldsInTheFile(join(ofTheOwner, ANTIGRAVITY_SETTINGS)), ...ONLY_THE_TOOLS_OF_THE_RUN };
	writeFileSync(join(folder, ANTIGRAVITY_SETTINGS), `${JSON.stringify(ofTheRun, null, 2)}\n`);
	return { [AGENT_FOLDER_VARIABLE]: folder };
}
