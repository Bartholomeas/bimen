import assert from "node:assert/strict";
import test from "node:test";
import { visualTargets } from "../extension/visual-targets.ts";

const blob = "https://github.com/Bartholomeas/bede-app/blob/d4133876543c7c72350114e41fa25b0698d141b4";
const attachment = "https://github.com/user-attachments/assets/8c965c0d-e2a7-4036-97dc-e748c50a20be";
const figma = "https://www.figma.com/design/AbC123/Invitations?node-id=16-4&t=share";

test("returns assigned frames from Bede #140 in their declaration order", () => {
	const body = [
		"## Where to look",
		`- Start in the existing guests tab. See [implementation guide](${blob}/docs/design/README.md).`,
		`- Approved Figma references at d4133876 — [06.3](${blob}/docs/design/frames/06.3.webp) · [16.4](${blob}/docs/design/frames/16.4.webp) · [S.30](${blob}/docs/design/frames/S.30.webp)`,
		"- Open the actual local images, starting with `docs/design/frames/06.3.webp` and `docs/design/frames/16.4.webp`.",
		`![06.3 / Rodzina Kowalskich · Panel boczny](${blob}/docs/design/frames/06.3.webp?raw=true)`,
		"The index explains why `docs/design/frames/99.1.webp` exists.",
	].join("\n");
	assert.deepEqual(visualTargets(body), [
		"docs/design/frames/06.3.webp",
		"docs/design/frames/16.4.webp",
		"docs/design/frames/S.30.webp",
	]);
});

test("returns a concrete Figma node once despite alternate share URLs", () => {
	const second = "https://www.figma.com/file/AbC123/Invitations?node-id=18%3A3";
	const body = [
		`Visual reference: [Invitation sheet](${figma})`,
		`Referencja wizualna: <${second}>`,
		"Visual target: https://figma.com/file/AbC123/Invitations?node-id=16%3A4",
		"Visual reference: [Figma file](https://www.figma.com/design/AbC123/Invitations)",
		"Visual reference: [Board](https://www.figma.com/board/AbC123/Planning?node-id=16-4)",
		"Visual reference: [Component library](https://www.figma.com/design/Library/Kit?node-id=1-2)",
		"Visual reference: [Invalid node](https://www.figma.com/design/AbC123/Invitations?node-id=some-screen)",
		"Visual reference: [Lookalike](https://www.figma.com.invalid/design/AbC123/Invitations?node-id=16-4)",
	].join("\n");
	assert.deepEqual(visualTargets(body), [figma, second]);
});

test("uses image alt, HTML headings, and explicit English or Polish labels", () => {
	const body = [
		`![Design target: invitation sheet](${attachment})`,
		`<img alt="Design reference: invitation sheet" src="${attachment}" />`,
		"**Visual reference:** `./docs/design/frames/17.2.webp`",
		"Referencja wizualna: <https://assets.test/mobile.webp?width=320&height=600>",
		"Wzorzec wizualny: [panel](mockups/panel.png)",
		"Cel wizualny: mockups/menu.svg",
		"Use the approved mockup: mockups/panel.jpg",
		"## Design references",
		"### Tablet",
		"<img width=420",
		"     alt='Tablet'",
		"     src='https://assets.test/tablet.png' />",
		"## Background",
		"![A photo](https://assets.test/photo.jpg)",
		"**Visual targets:**",
		"![Desktop](mockups/desktop.png)",
		"<img alt='wide' src='mockups/wide.png'>",
		"![Design reference: full-size panel][FULL PANEL]",
		"[Full Panel]: mockups/full.png",
	].join("\n");
	assert.deepEqual(visualTargets(body), [
		attachment,
		"docs/design/frames/17.2.webp",
		"https://assets.test/mobile.webp?width=320&height=600",
		"mockups/panel.png",
		"mockups/menu.svg",
		"mockups/panel.jpg",
		"https://assets.test/tablet.png",
		"mockups/desktop.png",
		"mockups/wide.png",
		"mockups/full.png",
	]);
});

test("ordinary ticket links and attachments do not assign a visual goal", () => {
	for (const body of [
		figma,
		`[Invitation sheet](${figma})`,
		`Figma: ${figma}`,
		`## Design\nWe discussed the [design](${figma}) and still need to choose a layout.`,
		`## Background\n[Open Figma](${figma})`,
		`## Reference\n${figma}\n${attachment}`,
		"Target: assets/icon.svg",
		"Reference: https://api.test/v1",
		`<img alt="Reference: reproduction" src="${attachment}" />`,
		"Fix the [HTML prototype](demo/index.html) links.",
		"Prototype: demo/index.html",
		"[HTML prototype](demo/index.html)",
		"Prototyp HTML: demo/index.html",
		"## Design\nEdit index.html and regenerate logo.png.",
		"Use `docs/design/frames/04.2.webp` to test the downloader.",
		"docs/design/frames/04.2.webp",
		`[06.3](${blob}/docs/design/frames/06.3.webp)`,
		`![PNG attachment](${attachment})`,
		`- ${attachment}`,
		`Visual reference: ${attachment}`,
		"Visual reference: src/Screen.tsx",
		"Visual reference: https://preview.test/src/Screen.tsx",
		"Visual reference: https://preview.test/api/reference.html",
		"Visual reference: [Implementation file](src/index.html)",
		"Visual reference:\n- The approved design will be attached later.\n- [Reproduction](current.png)",
	]) {
		assert.deepEqual(visualTargets(body), [], body);
	}
});

test("ignores screenshots, prose mentions, placeholders, comments and examples", () => {
	const body = [
		"The field references docs/design/frames/12.3.webp in the inventory.",
		"Here is a screenshot of the bug: ![Design screenshot](bug.png)",
		`![Current screenshot](${attachment})`,
		"<img src='logo.svg' alt='Bede logo'>",
		`<!-- Visual reference: ${figma}`,
		"![Design](comment.png) -->",
		"```markdown",
		"## Visual references",
		"![Design](example.png)",
		"```",
		"    ![Design](indented.png)",
		"> ~~~markdown",
		"> ![Design](quoted-example.png)",
		"> ~~~",
		"`![Design target](inline-code.png)`",
		"Example: ![Design target](inline-example.png)",
		"> Visual reference: quoted.png",
		"<blockquote>Visual reference: quoted.html</blockquote>",
		'"Visual reference: sample.png"',
		"## Example ticket",
		"### Visual references",
		"![Design target](example-ticket.png)",
		"## Actual work",
		"Visual reference: placeholder.png",
		"Visual reference: https://assets.test/your-image.png",
		"Visual reference: [Implementation guide](docs/design/README.md)",
		"Visual reference: ../../other/private.png",
	].join("\n");
	assert.deepEqual(visualTargets(body), []);
});

test("explicit prototypes preserve remote screen selectors and exclude implementation links", () => {
	const body = [
		"Visual reference: demo/view.html",
		"Odwzoruj prototyp HTML: `makiety/wersja A.htm`",
		"Visual target: [HTML prototype](https://preview.test/start.html#menu)",
		"Visual reference: https://preview.test/app#/detail",
		"Visual reference: https://preview.test/app#/list",
		"Edit index.html",
		"Do not use this prototype: draft.html",
		"Prototype: ../outside.html",
		"Example prototype: sample.html",
		"Visual reference: https://user:password@preview.test/private.html",
		"Visual reference: https://figma.com/design/abc/Page",
		"Visual reference: https://preview.test/docs/guide",
		"Visual reference: https://preview.test/README.md",
		"## Design",
		"Update index.html and https://preview.test/help",
	].join("\n");
	assert.deepEqual(visualTargets(body), [
		"demo/view.html",
		"makiety/wersja A.htm",
		"https://preview.test/start.html#menu",
		"https://preview.test/app#/detail",
		"https://preview.test/app#/list",
	]);
});

test("does not assign negative references even when they have valid destinations", () => {
	const body = [
		`Do not use the [old Figma screen](${figma}); use the approved Figma frame: [new frame](${blob}/docs/design/frames/18.3.webp)`,
		"Nie używaj tej makiety: ![Projekt docelowy](old.png)",
		"Visual reference: [draft](draft.png) (not an approved visual target)",
		"Visual reference: [previous](previous.png) — obsolete",
		"## Out of scope",
		"### Visual targets",
		"![Design target](off-scope.png)",
		"## Visual references",
		"![Design target](mockups/new.png)",
	].join("\n");
	assert.deepEqual(visualTargets(body), ["docs/design/frames/18.3.webp", "mockups/new.png"]);
});
