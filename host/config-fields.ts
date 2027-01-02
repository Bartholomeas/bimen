import { delimiter } from "node:path";
import { sameName } from "../github/names.ts";

export type Fields = Readonly<Record<string, unknown>>;

export const NAME_IN_A_LABEL = /^[A-Za-z0-9_.-]+$/;
export const EXTENSION_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
export const ABSOLUTE_PATH_WITH_ANY_SIGN = /^\//;

export const wrong = (field: string, rule: string) => new Error(`the field "${field}" ${rule}`);

export function objectAt(value: unknown, field: string | undefined, known?: readonly string[]): Fields {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw field === undefined ? new Error("the file must hold one JSON object") : wrong(field, "must be an object");
	}
	if (known) {
		const unknown = Object.keys(value).find((name) => !known.includes(name));
		if (unknown !== undefined) {
			const where = field === undefined ? "" : `${field}.`;
			throw wrong(`${where}${unknown}`, `is not known; the known fields are ${known.join(", ")}`);
		}
	}
	return { ...value };
}

export function textAt(value: unknown, field: string, form: RegExp): string {
	if (typeof value !== "string" || !form.test(value)) {
		throw wrong(field, `must be text of the form ${form.source}`);
	}
	return value;
}

export function listAt(value: unknown, field: string, form: RegExp): string[] {
	if (!Array.isArray(value) || value.length === 0) {
		throw wrong(field, "must be a list with at least one entry");
	}
	const texts = value.map((entry, index) => textAt(entry, `${field}[${index}]`, form));
	if (new Set(texts.map((text) => text.toLowerCase())).size !== texts.length) {
		throw wrong(field, "names one entry two times");
	}
	return texts;
}

export function listedAt(named: readonly string[], field: string, listed: readonly string[]): readonly string[] {
	const missing = named.find((name) => !listed.some((each) => sameName(each, name)));
	if (missing !== undefined) {
		throw wrong(field, `names ${missing}, which the field "repositories" does not list`);
	}
	return named;
}

const SIGNS_THAT_THE_SANDBOX_CANNOT_CARRY: readonly (readonly [string, string])[] = [
	[delimiter, `the path delimiter "${delimiter}"`],
	['"', 'a quote (")'],
	["\\", "a backslash (\\)"],
	["\n", "a line break"],
	["\r", "a line break"],
];

export function absolutePathsAt(value: unknown, field: string): string[] {
	const paths = listAt(value, field, ABSOLUTE_PATH_WITH_ANY_SIGN);
	paths.forEach((path, index) => {
		const sign = SIGNS_THAT_THE_SANDBOX_CANNOT_CARRY.find(([text]) => path.includes(text));
		if (sign !== undefined) {
			throw wrong(`${field}[${index}]`, `holds ${sign[1]}, which the sandbox cannot carry`);
		}
	});
	return paths;
}

export function absolutePathAt(value: unknown, field: string): string {
	if (typeof value !== "string" || !ABSOLUTE_PATH_WITH_ANY_SIGN.test(value)) {
		throw wrong(field, 'must be an absolute path, which starts with "/"');
	}
	return value;
}

export function partOf<K extends string, V>(fields: Fields, names: readonly K[], read: (value: unknown, name: K) => V) {
	return Object.fromEntries(names.filter((name) => name in fields).map((name) => [name, read(fields[name], name)]));
}

export function wholeNumberAbove0(value: unknown, field: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
		throw wrong(field, "must be a whole number above 0");
	}
	return value;
}
