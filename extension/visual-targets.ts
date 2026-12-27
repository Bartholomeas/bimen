const FRAME_PATH = /^docs\/design\/frames\/[\w.-]+\.webp$/i;
const IMAGE_PATH = /\.(?:avif|gif|jpe?g|png|svg|webp)$/i;
const HTML_PATH = /\.html?$/i;
const ASSIGNMENT =
	/^(?:(?:visual|design) (?:references?|targets?)|(?:approved|assigned) (?:(?:figma|design|ui) )?(?:frames?|mockups?|screenshots?)|(?:approved|assigned) (?:figma|design|visual) (?:references?|designs?|nodes?)(?: at [\w.-]+)?|(?:(?:html|ui|visual) )?prototypes?|prototyp(?: html)?|(?:referencj[ae]|odniesieni[ae]|wzorzec|wzorce|cele?) wizualn[aye]|(?:projekt|ekran) docelowy|docelowy wygląd|makieta docelowa|(?:zatwierdzon|przypisan)[aye] (?:makiet[ay]|kadry figma))(?:\s*(?::|[—–]|$))/iu;
const ASSIGNMENT_VERB =
	/^(?:(?:match|implement|recreate|compare (?:with|against)|use|follow)(?: the)?|(?:odwzoruj|wdroż|użyj|porównaj z))\s+/iu;
const ITEM_LEAD = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?$/;
const PLACEHOLDER = /(?:^|[\s/_-])(?:placeholder|todo|tbd|your[-_ ]image|insert[-_ ]image)(?=[\s/_.-]|$)/i;
const UNRELATED =
	/\b(?:design system|design library|component library|style guide|bug screenshot|screenshot of (?:the )?bug|(?:actual|current|old) (?:behavior|behaviour|result|state|screenshot)|for context only|implementation (?:guide|files?)|source (?:code|files?))\b|^(?:actual|current|before)$|(?:biblioteka komponentów|obecny stan|zrzut błędu)/iu;
const NEGATIVE =
	/\b(?:do not|don['’]t|never)\s+(?:use|match|implement|compare(?:\s+against)?|follow)\b|\b(?:ignore|exclude|out of scope|not in scope|not approved|unapproved|not (?:an? |the )?(?:(?:approved|assigned|visual|design) )*(?:target|reference)|obsolete|superseded|deprecated)\b|(?:nie używaj|nie używać|nie odwzorowuj|nie porównuj|niezatwierdzon|poza zakresem|nie jest (?:celem|referencją|wzorcem))/iu;
const EXAMPLE = /\b(?:examples?|syntax|sample (?:markdown|ticket|format))\b|(?:przykład|składnia)/iu;
const TOKEN =
	/(?<html><img\b(?:"[^"]*"|'[^']*'|[^'">])*>)|(?<embed>!?)\[(?<label>[^[\]\n]*)\]\(\s*(?<destination><[^>\n]+>|[^\s)]+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)|!\[(?<referenceAlt>[^[\]\n]*)\](?:\[(?<referenceId>[^[\]\n]*)\])?|(?<ticks>`+)(?<code>[^\n]*?)\k<ticks>|<(?<autolink>https?:\/\/[^<>\s]+)>|(?<literal>https?:\/\/[^\s<>`]+|(?:\.\/)?[\p{L}\d_./-]+\.(?:avif|gif|html?|jpe?g|png|svg|webp)(?=$|[\s,;:)\]]|\.(?=\s|$)))/giu;
const IMAGE_DEFINITION = /^ {0,3}\[(?<id>[^[\]]+)\]:[ \t]*(?<url><[^>]+>|\S+)(?:[ \t]+(?:"[^"]*"|'[^']*'))?[ \t]*$/;

type Role = "assigned" | "excluded" | undefined;
type Target = { value: string; key: string };

function role(text: string): Role {
	const label = text
		.trim()
		.replace(/^(?:[-*+]|\d+[.)])\s+/, "")
		.replace(/[*_]/g, "")
		.trim();
	if (NEGATIVE.test(label) || UNRELATED.test(label) || EXAMPLE.test(label)) {
		return "excluded";
	}
	if (/^(?:(?:html|ui) )?prototypes?(?:\s*:|$)|^prototyp(?: html)?(?:\s*:|$)/iu.test(label)) {
		return;
	}
	if (ASSIGNMENT.test(label.replace(ASSIGNMENT_VERB, ""))) {
		return "assigned";
	}
}

function imageAttributes(tag: string): Record<string, string> {
	const attributes: Record<string, string> = Object.create(null);
	for (const { groups } of tag.matchAll(
		/\s(?<name>[\w:-]+)\s*=\s*(?:"(?<double>[^"]*)"|'(?<single>[^']*)'|(?<bare>[^\s"'=<>`]+))/g,
	)) {
		if (groups?.name) {
			attributes[groups.name.toLowerCase()] = groups.double ?? groups.single ?? groups.bare ?? "";
		}
	}
	return attributes;
}

function figmaKey(url: URL): string | undefined {
	if (!/^(?:www\.)?figma\.com$/i.test(url.hostname)) {
		return;
	}
	const file = /^\/(?:design|file)\/([\w-]+)(?:\/|$)/.exec(url.pathname)?.[1];
	const node = url.searchParams.get("node-id");
	if (file && node && /^\d+[-:]\d+$/.test(node)) {
		return `figma:${file}:${node.replace("-", ":")}`;
	}
}

function remoteTarget(value: string, imageSyntax: boolean): Target | undefined {
	const url = URL.parse(value);
	if (!url || url.username || url.password) {
		return;
	}
	const github = url.hostname === "github.com";
	const blob = github && /^\/[^/]+\/[^/]+\/blob\/.+\/(docs\/design\/frames\/[^/]+)$/.exec(url.pathname)?.[1];
	if (blob && FRAME_PATH.test(blob)) {
		return { value: blob, key: blob };
	}
	if (UNRELATED.test(url.pathname.replace(/[-_/]/g, " "))) {
		return;
	}
	if (/(?:^|\.)figma\.com(?:\.|$)/i.test(url.hostname)) {
		const node = !imageSyntax && figmaKey(url);
		return node ? { value, key: node } : undefined;
	}
	const attachment = github && /^\/(?:user-attachments\/assets|[^/]+\/[^/]+\/assets\/\d+)\/[\w-]+$/.test(url.pathname);
	if (IMAGE_PATH.test(url.pathname) || (imageSyntax && attachment)) {
		url.hash = "";
		return { value, key: url.href };
	}
	if (
		!github &&
		!imageSyntax &&
		(HTML_PATH.test(url.pathname) || !/\.[^/]+$/.test(url.pathname)) &&
		!/(?:^|\/)(?:api(?:-docs)?|docs?|documentation|readme|reference|swagger)(?:[/.]|$)/i.test(url.pathname)
	) {
		return { value, key: url.href };
	}
}

function identify(raw: string, imageSyntax: boolean): Target | undefined {
	const value = raw.trim().replace(/^<|>$/g, "").replace(/&amp;/gi, "&");
	if (!value || PLACEHOLDER.test(value)) {
		return;
	}
	if (/^https?:\/\//i.test(value)) {
		return remoteTarget(value, imageSyntax);
	}
	const path = value.replace(/^\.\//, "");
	if (
		(IMAGE_PATH.test(path) || (!imageSyntax && HTML_PATH.test(path))) &&
		/^[\p{L}\d_.%/-][\p{L}\d_.%/ -]*$/u.test(path) &&
		!/^\/|(?:^|\/)\.\.(?:\/|$)/.test(path)
	) {
		return { value: path, key: path };
	}
}

function contentLines(body: string): string[] {
	return body
		.replace(
			/^(?: {0,3}>[ \t]?)* {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^(?: {0,3}>[ \t]?)* {0,3}\1[`~]*[\t ]*\r?$|(?![\s\S]))|<!--[\s\S]*?(?:-->|(?![\s\S]))|<(pre|code|blockquote)\b[^>]*>[\s\S]*?<\/\2\s*>/gim,
			" ",
		)
		.replace(/<img\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi, (tag) => tag.replace(/\r?\n/g, " "))
		.split(/\r?\n/);
}

function matchTarget(
	match: RegExpMatchArray,
	context: Role,
	clause: Role,
	standalone: boolean,
	rest: string,
	definitions: Map<string, string>,
): Target | undefined {
	const { html, embed, label, destination, referenceAlt, referenceId, code, autolink, literal } = match.groups ?? {};
	const attrs = html ? imageAttributes(html) : undefined;
	const labelRole = role(attrs?.alt ?? label ?? referenceAlt ?? "");
	const suffix = rest.match(/^[^\n;[<·]*/)?.[0] ?? "";
	if (context === "excluded" || clause === "excluded" || labelRole === "excluded" || role(suffix) === "excluded") {
		return;
	}
	if (clause !== "assigned" && !(standalone && (labelRole === "assigned" || context === "assigned"))) {
		return;
	}
	const reference = referenceAlt === undefined ? undefined : definitions.get(referenceKey(referenceId || referenceAlt));
	const raw = attrs?.src ?? destination ?? reference ?? code ?? autolink ?? literal?.replace(/[.,;:)\]]+$/, "");
	if (!raw || (code && /[<>!`]/.test(code))) {
		return;
	}
	return identify(raw, Boolean(html || embed || reference));
}

function referenceKey(id: string): string {
	return id.trim().replace(/\s+/g, " ").toLowerCase();
}

function lineTargets(
	line: string,
	section: Role,
	targets: Map<string, string>,
	definitions: Map<string, string>,
	declaration?: Role,
): Role {
	const context = section === "excluded" ? section : (declaration ?? section);
	let previousEnd = 0;
	let entry = false;
	let clause: Role;
	for (const match of line.matchAll(TOKEN)) {
		const prose = line.slice(previousEnd, match.index);
		if (previousEnd === 0) {
			entry = ITEM_LEAD.test(prose);
		}
		previousEnd = match.index + match[0].length;
		if (prose.endsWith("\\")) {
			continue;
		}
		if (match.groups?.literal?.endsWith(";")) {
			previousEnd--;
		}
		const separator = Math.max(prose.lastIndexOf(";"), prose.lastIndexOf(". "));
		const lead = prose.slice(separator + 1);
		clause = role(lead) ?? (separator < 0 && /^\s*(?:(?:[,·]|\band\b)\s*)*$/i.test(lead) ? clause : undefined);
		const target = matchTarget(match, context, clause, ITEM_LEAD.test(lead), line.slice(previousEnd), definitions);
		if (target && !targets.has(target.key)) {
			targets.set(target.key, target.value);
		}
	}
	if (previousEnd > 0) {
		return entry ? declaration : undefined;
	}
	const label = line.match(/^(.+?):[*_\s]*$/)?.[1];
	return label ? role(label) : undefined;
}

function imageDefinitions(lines: string[]) {
	const definitions = new Map<string, string>();
	for (const line of lines) {
		const { id, url } = IMAGE_DEFINITION.exec(line)?.groups ?? {};
		if (id && url && !definitions.has(referenceKey(id))) {
			definitions.set(referenceKey(id), url);
		}
	}
	return definitions;
}

type Section = { level: number; role: Role };
function enterSection(sections: Section[], level: number, title: string) {
	while ((sections.at(-1)?.level ?? 0) >= level) {
		sections.pop();
	}
	const inherited = sections.at(-1)?.role;
	const headingRole = inherited === "excluded" ? inherited : (role(title) ?? inherited);
	sections.push({ level, role: headingRole });
	return headingRole;
}

export function visualTargets(body: string): string[] {
	const targets = new Map<string, string>();
	const sections: Section[] = [];
	let declaration: Role;
	const lines = contentLines(body);
	const definitions = imageDefinitions(lines);
	for (const line of lines) {
		if (!line.trim() || /^(?: {4}|\t| {0,3}>)/.test(line) || IMAGE_DEFINITION.test(line)) {
			continue;
		}
		const [, hashes, title] = /^ {0,3}(#{1,6})\s+(.+)$/.exec(line) ?? [];
		if (hashes && title) {
			const heading = title.replace(/\s+#+\s*$/, "");
			lineTargets(heading, enterSection(sections, hashes.length, heading), targets, definitions);
			declaration = undefined;
			continue;
		}
		declaration = lineTargets(line, sections.at(-1)?.role, targets, definitions, declaration);
	}
	return [...targets.values()];
}
