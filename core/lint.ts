/**
 * Format checking. Normative rules: spec/FORMAT.md §6.
 *
 * Errors are format violations and block. Warnings are bloat signals, never
 * block, and are never auto-edited.
 */

import { blankFencedBlocks, isLegacySuffixId, parseDecisions, parseId, readDecisionsFile } from "./parse.ts";
import { tokenize } from "./match.ts";
import type { Entry, Issue } from "./types.ts";

export const MAX_ENTRY_LINES = 8;
export const MAX_STATEMENT_WORDS = 60;
export const MAX_STATEMENT_SENTENCES = 2;
export const MAX_SEMICOLON_STATEMENT_WORDS = 25;
export const MAX_AREA_ENTRIES = 25;
export const NEAR_DUPLICATE_RATIO = 0.6;
export const NEAR_DUPLICATE_MAX_AREA = 250;
export const NEAR_DUPLICATE_PAIR_BUDGET = 60000;
export const NEAR_DUPLICATE_MAX_TOKENS = 60;

const STATUS_LINE_RE = /^Status:/;
/** A decision ID as it appears in prose: DEC-INPUT-007, DEC-ENEMY-AI-003. */
const REFERENCE_RE = /\bDEC-[A-Z]{2,}(?:-[A-Z]{2,})*-\d{3}\b/g;
/** An identifier-shaped line from any other vocabulary: OPEN-001, TODO-12. */
const FOREIGN_ID_RE = /^([A-Z][A-Z0-9]*(?:-[A-Za-z0-9]+)+)\s*:/;
/** The leading ID-shaped token, at any indentation. */
const ID_TOKEN_RE = /^([ \t]*)(DEC[-_][^\s:]*)[ \t]*:/i;
/** The same, with one extra token before the colon: "DEC-INPUT 003: ...". */
const ID_TOKEN_SPACED_RE = /^[ \t]*DEC[-_][^\s:]*[ \t]+[^\s:]+[ \t]*:/i;

const SOURCE_EXTENSIONS = "gd|tscn|tres|gdshader|py|js|jsx|mjs|cjs|ts|tsx|rb|go|rs|lua|sh|ps1|json|cfg";
const FILENAME_WORD_RE = new RegExp(
	`^[\\w/\\\\-]{1,60}(?:\\.[\\w/\\\\-]{1,20}){0,4}\\.(?:${SOURCE_EXTENSIONS})[.,;:)]?$`,
	"i",
);
const CALL_WORD_RE = /^\w{1,60}\(\)[.,;:]?$/;
const IDENTIFIER_WORD_RE = /^[a-z]{1,30}(?:_[a-z]{1,30}){2,}$/;

export interface LintResult {
	errors: Issue[];
	warnings: Issue[];
	entries: number;
}

function lineOf(text: string, offset: number): number {
	let line = 1;
	for (let i = 0; i < offset && i < text.length; i += 1) if (text[i] === "\n") line += 1;
	return line;
}

const ABBREVIATIONS = new Set(["e.g.", "i.e.", "vs.", "etc.", "dr.", "mr.", "ms.", "mrs.", "st.", "no."]);

/** Replace matched Markdown inline backtick spans with "X" in strictly linear time (ReDoS-safe). */
function stripBackticks(text: string): string {
	const runsByLen = new Map<number, number[]>();
	for (let i = 0; i < text.length; ) {
		if (text[i] !== "`") {
			i += 1;
			continue;
		}
		let run = 1;
		while (i + run < text.length && text[i + run] === "`") run += 1;
		const list = runsByLen.get(run);
		if (list) list.push(i);
		else runsByLen.set(run, [i]);
		i += run;
	}
	const cursorByLen = new Map<number, number>();
	let out = "";
	for (let i = 0; i < text.length; ) {
		if (text[i] !== "`") {
			out += text[i];
			i += 1;
			continue;
		}
		let run = 1;
		while (i + run < text.length && text[i + run] === "`") run += 1;
		const list = runsByLen.get(run) ?? [];
		let idx = cursorByLen.get(run) ?? 0;
		while (idx < list.length && (list[idx] ?? -1) <= i) idx += 1;
		cursorByLen.set(run, idx);
		const close = idx < list.length ? list[idx] : undefined;
		if (close !== undefined) {
			out += "X";
			i = close + run;
		} else {
			out += text.slice(i, i + run);
			i += run;
		}
	}
	return out;
}

/** Count sentences in a statement without regex backtracking. */
function countSentences(plain: string): number {
	let boundaries = 0;
	for (let i = 0; i < plain.length; i += 1) {
		const ch = plain[i];
		if (ch !== "." && ch !== "!" && ch !== "?") continue;
		let j = i + 1;
		while (j < plain.length && (plain[j] === ")" || plain[j] === "\"" || plain[j] === "'")) j += 1;
		if (j >= plain.length || (plain[j] !== " " && plain[j] !== "\t")) continue;
		while (
			j < plain.length
			&& (plain[j] === " " || plain[j] === "\t" || plain[j] === "\"" || plain[j] === "'" || plain[j] === "(")
		) {
			j += 1;
		}
		const next = plain[j];
		if (!next || next < "A" || next > "Z") continue;
		if (ch === ".") {
			let start = i;
			while (start > 0 && !/[\s("'[]/.test(plain[start - 1] ?? "")) {
				start -= 1;
			}
			const token = plain.slice(start, i + 1).toLowerCase();
			if (ABBREVIATIONS.has(token)) continue;
		}
		boundaries += 1;
	}
	return boundaries + 1;
}

/** Detect structural multi-rule statements that violate decision atomicity. */
function detectCompoundStatement(statement: string, words: number): string | null {
	const plain = stripBackticks(statement);
	const hasParenList = /(?:^|[\s:(])\(1\)\s/.test(plain) && /(?:^|[\s,;])\(2\)\s/.test(plain);
	const hasNumberedList = /(?:^|\s)1[.)]\s/.test(plain) && /(?:^|\s)2[.)]\s/.test(plain);
	if (hasParenList || hasNumberedList) {
		return "contains an inline numbered list -- split each numbered rule into its own atomic decision.";
	}
	let semicolons = 0;
	for (let i = 0; i < plain.length; i += 1) {
		if (plain[i] === ";") semicolons += 1;
	}
	if (semicolons >= 2 || (semicolons === 1 && words > MAX_SEMICOLON_STATEMENT_WORDS)) {
		return "joins multiple clauses with semicolons -- split each rule into its own atomic decision.";
	}
	const sentences = countSentences(plain);
	if (sentences > MAX_STATEMENT_SENTENCES) {
		return `uses ${sentences} sentences (max ${MAX_STATEMENT_SENTENCES}) -- split into atomic one-rule decisions.`;
	}
	return null;
}

/** (matched text, label) for the first code fingerprint in a statement. */
function fingerprint(statement: string): { shown: string; label: string } | null {
	for (const word of statement.split(/\s+/)) {
		for (const [re, label] of [
			[FILENAME_WORD_RE, "a file name"],
			[CALL_WORD_RE, "a function call"],
			[IDENTIFIER_WORD_RE, "a code identifier"],
		] as const) {
			if (!re.test(word)) continue;
			let shown = word.replace(/[.,;:]+$/, "");
			// A function call ends in a paren that is part of the call, not punctuation.
			if (shown.endsWith(")") && !shown.includes("(")) shown = shown.slice(0, -1);
			return { shown, label };
		}
	}
	return null;
}

/**
 * Find lines that look like decisions but are not entries.
 *
 * Two shapes: the leading token at any indentation (an indented valid ID is
 * reported, because an indented entry is not an entry), and one extra token
 * before the colon (a space where the hyphen belongs). The second shape allows
 * only one extra token, so a wrapped statement line that merely mentions an ID
 * is not reported.
 */
function scanIdShapedLines(text: string, errors: Issue[]): void {
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i] ?? "";
		const lineNo = i + 1;
		const token = ID_TOKEN_RE.exec(line);
		if (token && token[2] !== undefined) {
			const indent = (token[1] ?? "").length;
			const id = token[2];
			if (parseId(id) !== null) {
				if (indent > 0) {
					errors.push({
						code: "malformed_id",
						line: lineNo,
						message: `line ${lineNo}: \`${id}\` starts an entry but is indented, so it is read as part of the entry above instead of an entry of its own. Start it at column 0.`,
					});
				}
				continue;
			}
			if (isLegacySuffixId(id)) {
				errors.push({
					code: "override_suffix_id",
					line: lineNo,
					message: `line ${lineNo}: ${id} uses the retired override-suffix form. Fold its rule into ${id.slice(0, -1)}, edit that entry in place, and delete this one.`,
				});
				continue;
			}
			errors.push({
				code: "malformed_id",
				line: lineNo,
				message: `line ${lineNo}: \`${id}\` looks like a decision but does not parse as one, so it is not binding and nothing else will mention it again. Expected DEC-<AREA>-<NNN>, with uppercase areas of two or more letters and a three-digit number.`,
			});
			continue;
		}
		if (ID_TOKEN_SPACED_RE.test(line)) {
			const shown = line.trim().split(":")[0] ?? "";
			errors.push({
				code: "malformed_id",
				line: lineNo,
				message: `line ${lineNo}: \`${shown}\` looks like a decision but has a space inside the identifier, so it is not binding and nothing else will mention it again. Areas are hyphen-separated, e.g. DEC-INPUT-001.`,
			});
		}
	}
}

/**
 * Report a block written in some other ID vocabulary, at column 0, once.
 *
 * `OPEN-001:` is prose: it is not a decision, nothing serves it, and lint does
 * not check what follows it. Saying so once is the difference between a document
 * that happens to hold open questions and a rule nobody is being shown.
 */
function scanForeignIds(text: string, warnings: Issue[]): void {
	const lines = text.split(/\n/);
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i] ?? "";
		const match = FOREIGN_ID_RE.exec(line);
		const id = match?.[1];
		if (!id || id.toUpperCase().startsWith("DEC-")) continue;
		const lineNo = i + 1;
		warnings.push({
			code: "foreign_id_block",
			line: lineNo,
			message: `line ${lineNo}: \`${id}\` is written like an identifier but is not a decision, so it is prose: nothing serves it and nothing below it is linted. Either rewrite it as a DEC-<AREA>-<NNN> entry or move it out of this file.`,
		});
	}
}

/** Check one file. Issues are ordered by line, file-level first, then by code. */
export function lintFile(file: string): LintResult {
	const read = readDecisionsFile(file);
	if (!read) {
		return {
			errors: [{ code: "unreadable", message: `cannot read ${file}` }],
			warnings: [],
			entries: 0,
		};
	}
	const { text, validUtf8 } = read;
	const errors: Issue[] = [];
	const warnings: Issue[] = [];

	if (!validUtf8) {
		errors.push({
			code: "not_utf8",
			message:
				"the file is not valid UTF-8 -- some characters were read as replacements. Re-save it as UTF-8 (a Windows editor defaulting to the system codepage is the usual cause).",
		});
	}

	for (const match of text.matchAll(/^Status:.*$/gm)) {
		const line = lineOf(text, match.index ?? 0);
		errors.push({
			code: "status_line",
			line,
			message: `line ${line}: \`Status:\` lines are no longer part of the format -- delete this line. Every entry in the file is binding; git holds the history.`,
		});
	}

	const fenceScan = blankFencedBlocks(text.split("\n"));
	if (fenceScan.unclosedFenceLine !== undefined) {
		const line = fenceScan.unclosedFenceLine;
		errors.push({
			code: "unclosed_fence",
			line,
			message: `line ${line}: a code fence is opened here and never closed. An unclosed fence is how a decision stops being binding without anyone noticing, so close it or delete the marker.`,
		});
	}

	scanIdShapedLines(text, errors);
	scanForeignIds(text, warnings);

	const entries = parseDecisions(text);
	const seen = new Map<string, number>();
	for (const entry of entries) {
		const first = seen.get(entry.id);
		if (first !== undefined) {
			errors.push({
				code: "duplicate_id",
				line: entry.line,
				message: `line ${entry.line}: duplicate ID ${entry.id} (first seen at line ${first})`,
			});
		} else {
			seen.set(entry.id, entry.line);
		}
		if (entry.statement === "") {
			errors.push({
				code: "missing_statement",
				line: entry.line,
				message: `line ${entry.line}: ${entry.id} has no statement`,
			});
		}
	}

	const presentIds = new Set(entries.map((item) => item.id));

	for (const entry of entries) {
		if (entry.lineCount > MAX_ENTRY_LINES) {
			warnings.push({
				code: "entry_too_long",
				line: entry.line,
				message: `line ${entry.line}: ${entry.id} is ${entry.lineCount} lines. A decision is a rule, not a design document -- state the rule and cut the rest.`,
			});
		}
		const words = entry.statement.split(/\s+/).filter(Boolean).length;
		if (words > MAX_STATEMENT_WORDS) {
			errors.push({
				code: "statement_too_long",
				line: entry.line,
				message: `line ${entry.line}: ${entry.id} states its rule in ${words} words (max ${MAX_STATEMENT_WORDS}). Split it into atomic one-rule entries or cut it back to a single rule.`,
			});
		}
		const compoundReason = detectCompoundStatement(entry.statement, words);
		if (compoundReason !== null) {
			errors.push({
				code: "compound_statement",
				line: entry.line,
				message: `line ${entry.line}: ${entry.id} ${compoundReason}`,
			});
		}
		const referenced = [...new Set((`${entry.statement} ${entry.fields.map((f) => f.value).join(" ")}`.match(REFERENCE_RE) ?? []))]
			.filter((id) => !presentIds.has(id));
		if (referenced.length > 0) {
			const missing = referenced.length === 1 ? "which is not an entry" : "which are not entries";
			warnings.push({
				code: "dangling_reference",
				line: entry.line,
				message: `line ${entry.line}: ${entry.id} refers to ${referenced.join(", ")}, ${missing} in this file. A reference is not a rule, and an archived record stops binding, so say what is true here or point at an entry that exists.`,
			});
		}
		const hit = fingerprint(entry.statement);
		if (hit) {
			warnings.push({
				code: "code_fingerprint",
				line: entry.line,
				message: `line ${entry.line}: ${entry.id} names ${hit.label} (\`${hit.shown}\`) in its statement. Decisions record intent; implementation belongs in a code comment citing ${entry.id}.`,
			});
		}
	}

	const byArea = new Map<string, Entry[]>();
	for (const entry of entries) {
		const group = byArea.get(entry.area);
		if (group) group.push(entry);
		else byArea.set(entry.area, [entry]);
	}

	for (const [area, group] of [...byArea.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
		if (group.length > MAX_AREA_ENTRIES) {
			warnings.push({
				code: "area_too_large",
				message: `area ${area.toUpperCase()} holds ${group.length} decisions. Past ~${MAX_AREA_ENTRIES} an area stops being memory and starts being noise -- consider whether some are dead and can be deleted.`,
			});
		}
	}

	let budget = NEAR_DUPLICATE_PAIR_BUDGET;
	const skipped: string[] = [];
	for (const [area, group] of [...byArea.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
		const pairs = (group.length * (group.length - 1)) / 2;
		if (group.length > NEAR_DUPLICATE_MAX_AREA || pairs > budget) {
			skipped.push(`${area.toUpperCase()} (${group.length})`);
			continue;
		}
		budget -= pairs;
		const tokenSets = group.map((entry) => ({
			entry,
			tokens: new Set([...tokenize(entry.statement)].slice(0, NEAR_DUPLICATE_MAX_TOKENS)),
		}));
		for (let i = 0; i < tokenSets.length; i += 1) {
			const a = tokenSets[i] as { entry: Entry; tokens: Set<string> };
			if (a.tokens.size < 4) continue;
			for (let j = i + 1; j < tokenSets.length; j += 1) {
				const b = tokenSets[j] as { entry: Entry; tokens: Set<string> };
				if (b.tokens.size < 4) continue;
				let shared = 0;
				for (const token of a.tokens) if (b.tokens.has(token)) shared += 1;
				const union = a.tokens.size + b.tokens.size - shared;
				if (union > 0 && shared / union >= NEAR_DUPLICATE_RATIO) {
					warnings.push({
						code: "near_duplicate",
						line: b.entry.line,
						message: `line ${b.entry.line}: ${b.entry.id} says nearly the same thing as ${a.entry.id} (line ${a.entry.line}). Keep one.`,
					});
				}
			}
		}
	}
	if (skipped.length > 0) {
		warnings.push({
			code: "near_duplicate_skipped",
			message: `near-duplicate checking was skipped for ${skipped.join(", ")} -- too many entries to compare without stalling the editor.`,
		});
	}

	const rank = (issue: Issue): number => (issue.line === undefined ? 0 : issue.line);
	errors.sort((a, b) => rank(a) - rank(b) || a.code.localeCompare(b.code));

	return { errors, warnings, entries: entries.length };
}
