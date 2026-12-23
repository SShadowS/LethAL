/**
 * Blank out everything the AL compiler does not read as code — comments, and optionally the
 * contents of string literals — preserving every offset, so any index into the result is also an
 * index into the original. An "offset" here is a UTF-16 unit, as in tree-sitter's offsets (R418).
 *
 * ONE implementation, because there were two (R80). `stripAlComments` (schemata) and
 * `maskNonCode` (runner, R79) were written three weeks apart, in the same codebase, for the same
 * class of bug — prose parsed as a declaration — without either knowing about the other, and they
 * disagreed about string literals. Nothing misbehaved, but the next person to hit this class would
 * have written a third one.
 *
 * The callers have two policies:
 *
 *   - **Every scan for a declaration, test discovery and mutant attribution above all**
 *     (`blankStringContents: true`) must blank string
 *     CONTENTS: a literal `'codeunit 50100 "Sales Post"'` has the same shape as a header, and R79
 *     measured it opening a bogus section that swallowed every `[Test]` after it — silently, as
 *     `no-coverage`. Attribution kept the contents until R1513: a header needs a line of its own, so
 *     no one-line string could pose as one, but a line of a multi-line string can.
 *   - **Two name scans of the operators** (`identifierTokens`, `declaredProcedureNames`;
 *     `blankStringContents: false`), where a match inside a string only adds a refusal.
 *
 * Both policies share the lexing that is genuinely common, and that is the point: a future fix to
 * quote handling lands in one place instead of drifting between two.
 */

export interface AlMaskOptions {
  /**
   * Blank the contents of single-quoted string literals (and their quotes) as well as comments.
   *
   * `false` steps over a string intact — which is NOT the same as ignoring quotes. Strings are
   * tracked either way, because AL text may legally contain `//` or `/*` (`Error('use // here')`)
   * and a stripper blind to them would blank the rest of the file and report "no AL object header"
   * on a perfectly valid one.
   */
  readonly blankStringContents: boolean;
}

/**
 * DOUBLE quotes are AL's QUOTED IDENTIFIER, not a string — `codeunit 79210 "First Suite"` needs
 * its name — so they are stepped over intact under both policies, never blanked.
 *
 * `@'...'` is AL's multi-line string: it runs over line ends to its closing quote (R1513).
 *
 * Any other `'`, and a `"`, that does not close on its line stops at end of line rather than running
 * to EOF, and so does an `@'` that never closes. None of them compiles in AL, so a project LethAL can
 * actually build holds one only in the free text of a compiled-out `#if` arm; the rule matters there and
 * for the project that does NOT compile, where running a quote to EOF would blank the remainder of the file and recreate exactly the silent
 * whole-file drop this masking exists to prevent (R79). An unterminated block comment still runs to
 * EOF, because that IS what the AL compiler does with it.
 */
export function maskAlNonCode(source: string, options: AlMaskOptions): string {
  // R418: one element per UTF-16 UNIT, not per code point (`Array.from` splits by code point).
  // Every index in this function is a UTF-16 unit, matching tree-sitter's offsets, so a surrogate
  // pair (an emoji) in a blanked region becomes two spaces and the output keeps `source.length`
  // and every offset. A pair is never split: every blank boundary is an ASCII character (`/`,
  // `'`, `\n`, or just after `*/`).
  const out = source.split("");
  const blank = (from: number, to: number): void => {
    for (let k = from; k < to; k++) {
      const ch = out[k];
      // Newlines survive so line numbers, and the `^`/`$` anchors of every multiline regex reading
      // this text, keep addressing the same lines they did in the original.
      if (ch !== "\n" && ch !== "\r") out[k] = " ";
    }
  };
  const endOfLine = (from: number): number => {
    const nl = source.indexOf("\n", from);
    return nl === -1 ? source.length : nl;
  };
  /** The index after the quote that closes the string opened at `open`, or -1 if none is before `limit`. */
  const stringEnd = (open: number, limit: number): number => {
    let j = open + 1;
    while (j < limit) {
      if (source[j] !== "'") j += 1;
      // `''` inside a string is AL's escaped quote, not a close followed by an open.
      else if (source[j + 1] === "'") j += 2;
      else return j + 1;
    }
    return -1;
  };
  /** R1513: `@'...'` runs over line ends, but not over an `#else`, `#elif` or `#endif` line: the text of
   *  a compiled-out arm is free, and an `@'` in it must not blank the code after the arm. */
  const multiLineEnd = (open: number): number => {
    const end = stringEnd(open, source.length);
    return /^[ \t]*#(?:else|elif|endif)\b/im.test(source.slice(open, end)) ? -1 : end;
  };

  let i = 0;
  while (i < source.length) {
    const c = source[i];
    const next = source[i + 1];

    // The text after `#region` or `#pragma` is free: only a `//` in it is a comment, no quote in it
    // opens a string and no `/*` a comment (alc 18.1).
    if (c === "#" && source.slice(source.lastIndexOf("\n", i) + 1, i).trim() === "") {
      const end = endOfLine(i);
      const line = source.slice(i, end);
      if (/^#\s*(?:region|endregion|pragma)\b/i.test(line)) {
        const comment = line.indexOf("//");
        if (comment !== -1) blank(i + comment, end);
        i = end;
        continue;
      }
    }
    if (c === "/" && next === "/") {
      const end = endOfLine(i);
      blank(i, end);
      i = end;
      continue;
    }
    if (c === "/" && next === "*") {
      const close = source.indexOf("*/", i + 2);
      const end = close === -1 ? source.length : close + 2;
      blank(i, end);
      i = end;
      continue;
    }
    if (c === "'") {
      const whole = source[i - 1] === "@" ? multiLineEnd(i) : -1;
      const j = whole === -1 ? stringEnd(i, endOfLine(i)) : whole;
      if (j === -1) {
        i += 1;
        continue;
      }
      if (options.blankStringContents) blank(i, j);
      i = j;
      continue;
    }
    if (c === '"') {
      const lineEnd = endOfLine(i);
      const close = source.indexOf('"', i + 1);
      i = close === -1 || close >= lineEnd ? i + 1 : close + 1;
      continue;
    }
    i += 1;
  }
  return out.join("");
}
