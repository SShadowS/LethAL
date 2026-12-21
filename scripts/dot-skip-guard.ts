/**
 * R1491's guard: a file walk that skips dot-named entries reads less than the product does. The product's `walkFiles`
 * skips no name, so a project's `.dependencies` (or `.vscode`, `.git`) is read and mutated. A census that skips them
 * undercounts: R737's census did, for one partner project (30 receivers where the product's reading gives 51).
 *
 * Two shapes are refused unless the line (or the line above it) carries `dot-skip-ok: <reason>`:
 * - a `Bun.Glob` `scan(...)` or `scanSync(...)` whose argument has no `dot: true` (scan's default is `dot: false`,
 *   measured on Bun 1.5.0; `Glob.match` does not skip dot-names, so it is not judged);
 * - in a file that reads directories, a dot-name test: `startsWith(".")` or `startsWith(".x")`, `[0] === "."`, or an
 *   `===` / list against a known dot-folder name.
 *
 * It is a text check, not a parse: it can miss a walker written another way. It exists so the common shapes cannot come
 * back unmarked. The allow comment's reason says why the skip cannot change a figure.
 */

export interface DotSkip {
  readonly line: number;
  readonly kind: "glob-scan-without-dot" | "dot-name-skip";
  readonly text: string;
}

const ALLOW = /dot-skip-ok:\s*\S/;
const DOT_FOLDERS = "git|alpackages|vscode|dependencies|github|claude|cache|netpackages";
const DOT_NAME_TEST = new RegExp(
  [
    String.raw`startsWith\(\s*["']\.(["']|[A-Za-z])`,
    String.raw`\[0\]\s*===\s*["']\.["']`,
    String.raw`===\s*["']\.(${DOT_FOLDERS})["']`,
    String.raw`["']\.(${DOT_FOLDERS})["']\s*===`,
    String.raw`\[\s*["']\.(${DOT_FOLDERS})["']\s*,`,
  ].join("|"),
);
const READS_DIRS = /\breaddir(Sync)?\(|\bopendir(Sync)?\(|\bGlob\b|\bwalkFiles(Sync)?\(/;
const SCAN_CALL = /\.scan(Sync)?\(/g;

/** The argument text of the call whose `(` is at `open`, by paren matching (strings with parens are rare here). */
function argumentAt(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  return text.slice(open + 1);
}

function allowed(lines: readonly string[], index: number): boolean {
  const here = lines[index] ?? "";
  const above = lines[index - 1] ?? "";
  return ALLOW.test(here) || ALLOW.test(above);
}

/** Every unmarked dot-skipping shape in one file's text, 1-based lines. */
export function findDotSkips(text: string): DotSkip[] {
  const lines = text.split(/\r?\n/);
  const found: DotSkip[] = [];
  if (/\bGlob\b/.test(text)) {
    for (const m of text.matchAll(SCAN_CALL)) {
      const at = m.index;
      if (at === undefined) continue;
      const arg = argumentAt(text, at + m[0].length - 1);
      if (/\bdot\s*:\s*true\b/.test(arg)) continue;
      const line = text.slice(0, at).split(/\r?\n/).length;
      if (allowed(lines, line - 1)) continue;
      found.push({ line, kind: "glob-scan-without-dot", text: (lines[line - 1] ?? "").trim() });
    }
  }
  if (READS_DIRS.test(text)) {
    lines.forEach((l, i) => {
      if (!DOT_NAME_TEST.test(l) || allowed(lines, i)) return;
      found.push({ line: i + 1, kind: "dot-name-skip", text: l.trim() });
    });
  }
  return found;
}
