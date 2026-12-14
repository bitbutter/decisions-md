import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { lintFile } from "../../core/lint.ts";
import { parseDecisions } from "../../core/parse.ts";

function lint(content: string | Buffer, name = "DECISIONS.md") {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "decisions-lint-"));
	const file = path.join(dir, name);
	fs.writeFileSync(file, content);
	return lintFile(file);
}

test("errors carry line numbers and a stable code", () => {
	const result = lint(
		[
			"DEC-AA-001: fine",
			"Status: Active",
			"",
			"  DEC-AA-002: indented entry",
			"",
			"DEC-AA 003: space inside the identifier",
			"",
			"DEC-AA-004d: retired suffix",
			"",
			"DEC-AA_005: underscore",
			"",
			"DEC-AA-006: duplicate",
			"",
			"DEC-AA-006: again",
			"",
			"DEC-AA-007:",
		].join("\n"),
	);
	assert.deepEqual(
		result.errors.map((e) => [e.line, e.code]),
		[
			[2, "status_line"],
			[4, "malformed_id"],
			[6, "malformed_id"],
			[8, "override_suffix_id"],
			[10, "malformed_id"],
			[14, "duplicate_id"],
			[16, "missing_statement"],
		],
	);
});

test("file-level issues are ordered before line issues", () => {
	const result = lint(Buffer.concat([Buffer.from("Status: Active\n"), Buffer.from([0xff, 0xfe]), Buffer.from("\n")]));
	assert.equal(result.errors[0]?.code, "not_utf8");
	assert.equal(result.errors[0]?.line, undefined);
	assert.ok(result.errors.some((e) => e.code === "status_line"));
});

test("an unreadable file reports unreadable", () => {
	const result = lintFile(path.join(os.tmpdir(), "definitely-not-here", "DECISIONS.md"));
	assert.deepEqual(result.errors.map((e) => e.code), ["unreadable"]);
});

test("warnings fire on bloat, never on format", () => {
	const longEntry = ["DEC-AA-001: a rule", ...Array.from({ length: 8 }, () => "more text")].join("\n");
	const fingerprint = "DEC-AA-003: the file player.gd owns this.";
	const duplicate = "DEC-AA-004: the same rule as its sibling here.\n\nDEC-AA-005: the same rule as its sibling here.\n";
	const result = lint([longEntry, "", fingerprint, "", duplicate].join("\n"));
	const codes = result.warnings.map((w) => w.code);
	assert.ok(codes.includes("entry_too_long"));
	assert.ok(codes.includes("code_fingerprint"));
	assert.ok(codes.includes("near_duplicate"));
	assert.equal(result.errors.length, 0);
});

test("atomicity checks block long statements and compound rules", () => {
	const ok60 = `DEC-AA-001: ${Array.from({ length: 60 }, () => "word").join(" ")}.`;
	const tooLong = `DEC-AA-002: ${Array.from({ length: 61 }, () => "word").join(" ")}.`;
	const parenList = "DEC-AA-003: Rules apply in order: (1) add flat bonus, (2) multiply total.";
	const numList = "DEC-AA-004: Follow 1. first step and 2. second step.";
	const twoSemicolons = "DEC-AA-005: Gold comes from combat; items come from shops; lore comes from books.";
	const longSemicolon = "DEC-AA-006: Gold is earned exclusively from combat encounters during the main arena circuit every evening; players never receive gold from exploring side corridors or opening decorative containers.";
	const shortSemicolon = "DEC-AA-007: A shop purchase is final; there are no refunds.";
	const threeSentences = "DEC-AA-008: First rule holds. Second rule holds. Third rule also holds.";
	const quotedThree = "DEC-AA-009: First rule. \"Second rule.\" Third rule.";
	const codeLeadThree = "DEC-AA-010: First rule. `Status:` is banned. `Context:` is optional.";
	const unmatchedBacktick = "DEC-AA-011: Stray ` backtick does not hide; second clause; third clause.";
	const twoSentencesWithAbbrev = "DEC-AA-012: Use plain values [e.g. Integers] per Dr. Smith. Double backticks ``a; b; c`` are fine.";

	const result = lint(
		[
			ok60, "", tooLong, "", parenList, "", numList, "", twoSemicolons, "",
			longSemicolon, "", shortSemicolon, "", threeSentences, "", quotedThree, "",
			codeLeadThree, "", unmatchedBacktick, "", twoSentencesWithAbbrev,
		].join("\n"),
	);
	assert.deepEqual(
		result.errors.map((e) => [e.line, e.code]),
		[
			[3, "statement_too_long"],
			[5, "compound_statement"],
			[7, "compound_statement"],
			[9, "compound_statement"],
			[11, "compound_statement"],
			[15, "compound_statement"],
			[17, "compound_statement"],
			[19, "compound_statement"],
			[21, "compound_statement"],
		],
	);
});

test("an area over 25 entries warns once", () => {
	const lines = Array.from({ length: 26 }, (_, i) => `DEC-BIG-${String(i + 1).padStart(3, "0")}: rule number ${i}.`).join("\n\n");
	const result = lint(lines + "\n");
	const areaWarnings = result.warnings.filter((w) => w.code === "area_too_large");
	assert.equal(areaWarnings.length, 1);
});

test("near-duplicate checking is skipped for an oversized area and says so", () => {
	const lines = Array.from({ length: 251 }, (_, i) => `DEC-BIG-${String(i + 1).padStart(3, "0")}: rule number ${i}.`).join("\n\n");
	const result = lint(lines + "\n");
	assert.ok(result.warnings.some((w) => w.code === "near_duplicate_skipped"));
});

test("a status line inside a closed fence is still reported", () => {
	const result = lint("DEC-AA-001: live\n\n```\nStatus: Active\n```\n");
	assert.deepEqual(result.errors.map((e) => e.code), ["status_line"]);
	assert.equal(parseDecisions("DEC-AA-001: live\n\n```\nStatus: Active\n```\n").length, 1);
});

test("a malformed ID with no colon is not reported, and an indented valid ID is", () => {
	const result = lint("DEC-AA-001: rule mentioning DEC-BB-002 in passing\n");
	assert.equal(result.errors.length, 0);
	const indented = lint("DEC-AA-001: rule\n  DEC-BB-002: absorbed\n");
	assert.deepEqual(indented.errors.map((e) => [e.line, e.code]), [[2, "malformed_id"]]);
});

test("lint does not modify the file", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "decisions-lint-"));
	const file = path.join(dir, "DECISIONS.md");
	const content = "Status: Active\nDEC-AA-001: x\n";
	fs.writeFileSync(file, content);
	lintFile(file);
	assert.equal(fs.readFileSync(file, "utf8"), content);
});

test("a reference to an ID that is not an entry is a warning, and does not block", () => {
	const result = lint(
		[
			"DEC-AA-001: Jumping is bound to the A button (DEC-AA-002).",
			"",
			"DEC-AA-003: Running costs twice the turn budget.",
		].join("\n"),
	);
	assert.equal(result.errors.length, 0, "a dangling reference is not an error");
	const dangling = result.warnings.filter((w) => w.code === "dangling_reference");
	assert.deepEqual(dangling.map((w) => w.line), [1]);
	assert.ok(dangling[0]?.message.includes("DEC-AA-002"), dangling[0]?.message ?? "no message");
});

test("a reference inside a Context field counts, and a live reference does not", () => {
	const result = lint(
		[
			"DEC-BB-001: One rule.",
			"Context: see DEC-BB-002 for the reason this is not a timer.",
			"",
			"DEC-BB-002: The second rule.",
		].join("\n"),
	);
	assert.deepEqual(result.warnings.filter((w) => w.code === "dangling_reference"), [], "DEC-BB-002 is an entry");
});

test("a block written in another ID vocabulary warns once per line", () => {
	const result = lint(
		[
			"DEC-CC-001: The rule.",
			"",
			"## Open",
			"",
			"OPEN-001: Behaviour of an empty cell is undecided.",
			"OPEN-002: Sack rules are undecided.",
		].join("\n"),
	);
	assert.equal(result.errors.length, 0);
	const foreign = result.warnings.filter((w) => w.code === "foreign_id_block");
	assert.deepEqual(foreign.map((w) => w.line), [5, 6]);
	assert.ok(foreign[0]?.message.includes("OPEN-001"), foreign[0]?.message ?? "no message");
});
