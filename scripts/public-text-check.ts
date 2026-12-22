/**
 * R1476: this repo is public, so a line may name a partner's product, or give a figure about a partner's project, but not
 * both. This checks the lines a branch ADDS (since it left origin/master, edits and new files too), so old text does not fail it.
 *
 * It refuses, on one added line:
 *   1. a product name and any digit figure. What is NOT a figure is named below (`NOT_FIGURE`); there is no list of what is
 *      one. An earlier clean-up kept such a list ("a number right before mutants, tests, sites"), and it lost "412 BC kills".
 *   2. in a document or a comment of a file that names a product anywhere: an AL statement that holds a compound identifier we
 *      do not know (`PUBLIC_WORDS`), so it may be quoted from the project. Quote it with an invented short name instead.
 * A name alone, an object, file, procedure or test name alone, and a figure without a name all pass.
 *
 * It cannot catch: a number written as a word; a name and its figure on two lines of one paragraph; a figure beside an object or
 * folder name that itself shows the product (not allowed either); quoted AL that is only a call or a declaration, or has only
 * short names; a customer's name (a list of those would itself be public). Those need a reader.
 *
 * A line that is right but refused goes into `public-text-allow.json` with its reason, in the same commit.
 *
 *   bun scripts/public-text-check.ts [--base <ref>]     # exit 1 if a line is refused
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..");
const ALLOW_FILE = join(import.meta.dir, "public-text-allow.json");

/** Product names, case-sensitive: `do` is AL. An upper-case `DO` that closes a loop header or opens a block is AL too. */
const NAME =
  /(?<![A-Za-z0-9_])(?:DO(?! NOT\b| BEGIN\b)|DC|CDO)(?![A-Za-z0-9_])|Continia|Document Output|Document Capture/;
const AL_LOOP = /\b(?:WHILE|FOR|FOREACH|WITH)\b.*?\bDO\b/g;
/** An object name with a product's prefix: `CDO Sample Setup`, `CDCSampleMgt`. */
const PREFIXED = /(?<![A-Za-z0-9_])CD[OC](?= [A-Z]|[A-Z][a-z])/;

const NUM = String.raw`\d[\d,.]*(?:\s?(?:-|–|to)\s?\d[\d,.]*)?`;
/** Digits that are no figure about a project. Add a kind here when a right line is refused often. */
const NOT_FIGURE: readonly RegExp[] = [
  /^\s*(?:(?:\/\/|\*|#+|>)\s*)*\d+[.)]\s/, // a list number
  /https?:\/\/\S+/g,
  /[^\s`"'()]*[A-Za-z_][^\s`"'()]*\/[^\s`"'()]*|[^\s`"'()]*\/[^\s`"'()]*[A-Za-z_][^\s`"'()]*/g, // a path
  /\b(?:R|PR)-?\d+\b|#\d+|§\s?\d[\d.]*/g, // our records, coord tasks, issue numbers
  /\b\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z?|\/\d{2})?\b|\b\d{1,2}[:.]\d{2}(?::\d{2})?Z\b|\b\d{1,2}:\d{2}(?::\d{2})?\b/g, // dates, times
  /\bv?\d+\.\d+\.\d+[\w.+-]*/g, // versions
  /\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/g, // commit ids; an all-digit object id is not one
  /\b(?:BC|bc|alc|runtime|al-runner|Bun|HTTP|AL)\s?v?\d+(?:\.\d+)*\b/g,
  /\b(?:[Ss]tep|[Pp]art|[Pp]hase|[Rr]ule|[Ss]ection|[Ll]eg|[Tt]ask|[Ll]ever|[Rr]evision|[Aa]mendment|[Ll]ines?|[Tt]ier|[Cc]ores?|[Rr]ung|[Ll]ayer|[Aa]ddendum|[Ll]ane|[Oo]ption|Fable|Opus|Sonnet|Haiku)\s\d+(?:[-–.]\d+)*\b(?!,\d)/g,
  /\b[A-Za-z]\s?=\s?\d+\b|--[a-z][\w-]*[ =]\d+\b/g, // a setting: N = 4, --workers 4
  /:\d+(?:-\d+)?\b/g, // file:line
  new RegExp(
    String.raw`\b${NUM}\s?(?:ms|s|sec|seconds?|min|minutes?|h|hours?|days?|weeks?|[KMG]i?B|bytes|cores?|lanes?|workers?)\b`,
    "g",
  ), // LethAL's own time, memory and machine use
];

const AL_STATEMENT = /:=|\+=|\bif\b.+\bthen\b|\bwhile\b\s.+|\buntil\b\s.+|\brepeat\b\s.+/i;
/** Two-hump words of the AL language and of our own examples; any other one in a statement may be a project's own. */
const PUBLIC_WORDS =
  /^(?:StrPos|StrLen|CopyStr|StrSubstNo|MaxStrLen|UpperCase|LowerCase|DelChr|ConvertStr|IncStr|FindFirst|FindLast|FindSet|IsEmpty|SetRange|SetFilter|GetFilter|GetFilters|ModifyAll|DeleteAll|CalcFields|CalcSums|SetLoadFields|LockTable|RecRef|RecordRef|FieldRef|KeyRef|GetTable|SetTable|GuiAllowed|WorkDate|CurrentDateTime|CreateGuid|TestField|FieldNo|RecordId|HasValue|CreateInStream|CreateOutStream|ReadText|WriteText|GetLastErrorText|ClearLastError|DataMain|MutationSelector|NextRow)$/i;

export type Finding = {
  readonly file: string;
  readonly line: number;
  readonly key: string;
  readonly why: string;
  readonly text: string;
};
export type AllowEntry = { readonly file: string; readonly key: string; readonly reason: string };

/** Whether a text names a product, by its name or by an object name with its prefix. */
export function namesProduct(text: string): boolean {
  const prose = text.replace(AL_LOOP, " ");
  return NAME.test(prose) || PREFIXED.test(prose);
}

/** Rule 1: a product name and a figure on one line. */
export function figureRefusal(text: string): string | undefined {
  let rest = text.replace(AL_LOOP, " ");
  if (!NAME.test(rest)) return undefined;
  rest = rest.replace(/`[^`]*(?:[<>=]|:=)[^`]*`/g, " "); // an operand in quoted code is no figure
  for (const r of NOT_FIGURE) rest = rest.replace(r, " ");
  const figure = /(?<![\w-])\d[\d,.]*\s?%?/.exec(rest);
  return figure === null ? undefined : `a figure ("${figure[0].trim()}") beside a product name`;
}

/** Rule 2, for a line of a file that names a product. */
export function sourceRefusal(file: string, text: string): string | undefined {
  const doc = file.endsWith(".md");
  if (!doc && !/^\s*(?:\/\/|\*|\/\*|#)/.test(text)) return undefined;
  const spans = [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? "");
  // A line of a fenced block, told from prose by its assignment or its first word.
  if (doc && spans.length === 0 && /:=|\+=|^\s*(?:if|while|until|repeat)\b/.test(text))
    spans.push(text);
  for (const span of spans.filter((s) => AL_STATEMENT.test(s))) {
    const words = span.match(/\b[A-Z][A-Za-z0-9]*[a-z0-9][A-Z][A-Za-z0-9]*\b|\b[A-Z]{2,}[a-z]\w*/g);
    const own = (words ?? []).find((w) => !PUBLIC_WORDS.test(w));
    if (own !== undefined) return `an AL statement with "${own}" in a file that names a product`;
  }
  return undefined;
}

/** Reports and other data may hold names and counts (CLAUDE.md); ROADMAP.md is generated from checked records. */
export function isChecked(file: string): boolean {
  return (
    file !== "ROADMAP.md" &&
    /(?:\.(?:md|ts|al|sh|ps1|py|txt|yml|yaml|rs|toml|cs)|^LICENSE|^NOTICE)$/.test(file)
  );
}

export function keyOf(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text.trim()).digest("hex").slice(0, 12);
}

/** The added lines of a `git diff -U0 --no-prefix`. Hunk lengths are counted, so text that looks like a header is still text. */
export function addedLines(
  diff: string,
): { readonly file: string; readonly line: number; readonly text: string }[] {
  const out: { file: string; line: number; text: string }[] = [];
  const lines = diff.split("\n");
  let file = "";
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i] ?? "";
    if (l.startsWith("+++ ")) {
      file = l.slice(4).replace(/\t$/, "");
      continue;
    }
    const h = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(l);
    if (h === null) continue;
    let gone = Number(h[1] ?? "1");
    let come = Number(h[3] ?? "1");
    let at = Number(h[2]);
    while (gone > 0 || come > 0) {
      i += 1;
      const b = lines[i];
      if (b === undefined)
        throw new Error(`public-text-check: the diff of ${file} ends inside a hunk`);
      if (b.startsWith("-")) gone -= 1;
      else if (b.startsWith("+")) {
        out.push({ file, line: at, text: b.slice(1) });
        at += 1;
        come -= 1;
      } else if (!b.startsWith("\\")) {
        throw new Error(
          `public-text-check: unexpected line in a hunk of ${file}: ${b.slice(0, 40)}`,
        );
      }
    }
  }
  return out;
}

/** `fileText`: a changed file as it now is. */
export function check(
  added: readonly { readonly file: string; readonly line: number; readonly text: string }[],
  allow: readonly AllowEntry[],
  fileText: (file: string) => string = (file) => readFileSync(join(REPO, file), "utf8"),
): Finding[] {
  const out: Finding[] = [];
  const named = new Map<string, boolean>();
  for (const a of added) {
    if (!isChecked(a.file)) continue;
    let why = figureRefusal(a.text);
    if (why === undefined) {
      const source = sourceRefusal(a.file, a.text);
      if (source !== undefined) {
        const n = named.get(a.file) ?? namesProduct(fileText(a.file));
        named.set(a.file, n);
        if (n) why = source;
      }
    }
    if (why === undefined) continue;
    const key = keyOf(a.text);
    if (allow.some((e) => e.file === a.file && e.key === key)) continue;
    out.push({ ...a, key, why });
  }
  return out;
}

export function loadAllow(raw: string = readFileSync(ALLOW_FILE, "utf8")): AllowEntry[] {
  const entries: unknown = JSON.parse(raw);
  if (!Array.isArray(entries)) throw new Error("public-text-allow.json is not a list");
  return entries.map((e: Partial<AllowEntry>) => {
    const { file, key, reason } = e;
    if (file === undefined || key === undefined || !/^[0-9a-f]{12}$/.test(key))
      throw new Error("public-text-allow.json: an entry needs a file and a 12-digit key");
    if (reason === undefined || reason.trim().length < 15)
      throw new Error(`public-text-allow.json: ${file} ${key} needs a reason`);
    return { file, key, reason };
  });
}

function git(args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd: REPO });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString().trim()}`);
  return r.stdout.toString();
}

/** What the branch adds since `base`: commits, edits and untracked files. */
export function branchAdditions(
  base: string = git(["merge-base", "HEAD", "origin/master"]).trim(),
): ReturnType<typeof addedLines> {
  const added = addedLines(
    git(["diff", "-U0", "--no-color", "--no-ext-diff", "--no-prefix", base]),
  );
  const fresh = git(["ls-files", "--others", "--exclude-standard", "-z"])
    .split("\0")
    .filter((f) => f !== "" && isChecked(f));
  for (const file of fresh) {
    const text = readFileSync(join(REPO, file), "utf8");
    for (const [i, t] of text.split("\n").entries()) added.push({ file, line: i + 1, text: t });
  }
  return added;
}

export function report(findings: readonly Finding[]): string {
  return [
    `${findings.length} added line(s) refused: this repo is public (R1476).`,
    ...findings.map(
      (f) => `  ${f.file}:${f.line}: ${f.why}\n    key ${f.key}: ${f.text.trim().slice(0, 160)}`,
    ),
    'Keep the figure and write "a partner project", or keep the name and drop the figure. For quoted AL, describe the shape.',
    "If the line is right, add { file, key, reason } to scripts/public-text-allow.json in the same commit.",
  ].join("\n");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const [flag, ref] = args;
  if (args.length !== 0 && !(flag === "--base" && ref !== undefined && args.length === 2)) {
    console.error("usage: bun scripts/public-text-check.ts [--base <ref>]");
    process.exit(2);
  }
  const findings = check(branchAdditions(ref), loadAllow());
  if (findings.length > 0) {
    console.error(report(findings));
    process.exit(1);
  }
  console.log("public-text-check: no added line is refused");
}
