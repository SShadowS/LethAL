#!/usr/bin/env bun
/**
 * PreToolUse(Bash) hook, ADVISORY: warn when a shell command writes a file by redirect (`>`, `>>`, `&>`, `2>`), `tee`, or a
 * heredoc into such a redirect, OUTSIDE the scratch places (`/tmp/claude-*`, `/coord/handoff/`). Owner ruling
 * q-20261117T160215-30a6c3a9 (2026-11-17): advisory first (design mantra principle 4); count what it catches; propose
 * blocking once real use shows the numbers. Coord task PR-122.
 *
 * It NEVER blocks: it always exits 0 and sets no permission decision, so the normal permission flow is unchanged. A warning
 * is printed (stderr, and a `systemMessage` for the user), and each caught target is appended to a log: one line per target,
 * `<ISO time>\t<session id>\t<target path>`. The command's text is never logged (it can hold secrets).
 *
 * Not caught on purpose: `/dev/null`, `/dev/stdout`, `/dev/stderr`, `/dev/fd/*`, fd duplications (`2>&1`, `>&2`), and a `>`
 * inside quotes or inside a heredoc body. Variables assigned in the same command (`H=/coord/handoff ...`) are expanded first.
 * A relative target is resolved against the directory a `cd` earlier in the same command moved to (PR-401; R1132's week:
 * 892 of 1,121 lines were `cd /coord/handoff/X && ... > name` caught at the session's directory). A target the hook cannot
 * resolve (it holds a variable it cannot expand) is caught as written, unless its literal text before the first `$` names a
 * scratch directory (PR-401: 82 such lines, e.g. `/coord/handoff/R-984/x1.$w.txt`).
 *
 * Log: `$SHELL_WRITE_ADVISORY_LOG`, else `/coord/logs/shell-write-advisory.tsv`. Tests always set the variable.
 *
 * PR-684 (owner q-20261205T173745-af1e0657): a write into a TRACKED tree (`packages`, `scripts`, `docs`, `fixtures`,
 * `extensions` or `.claude` directly below a directory holding `.git`) is BLOCKED by no-shell-edits.ts, which shares this
 * module's parser (`shellWrites`), so this hook no longer warns about those: it warns about the rest, as before.
 */
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, posix } from "node:path";

// Bash commands carry POSIX paths, also under Git Bash on Windows, so targets resolve as POSIX paths on every host.
const { isAbsolute, resolve } = posix;

const SCRATCH = [/^\/tmp\/claude-/, /^\/coord\/handoff(\/|$)/];
const HARMLESS = [/^\/dev\/(null|stdout|stderr|tty)$/, /^\/dev\/fd\//];

/** PR-684: the tracked trees the owner named (q-20261205T173745-af1e0657). */
export const TRACKED_TREES = ["packages", "scripts", "docs", "fixtures", "extensions", ".claude"];

/**
 * PR-684: a Windows path (`C:\x` or `C:/x`) in the form Git Bash uses (`/c/x`); any other path unchanged. Claude Code on a
 * Windows host hands the hook a Windows cwd, while commands carry Git Bash paths.
 */
export function posixPath(p: string): string {
  const m = /^([A-Za-z]):[\\/]([\s\S]*)$/.exec(p);
  return m === null ? p : `/${(m[1] ?? "").toLowerCase()}/${(m[2] ?? "").replace(/\\/g, "/")}`;
}

/** PR-684: existsSync for a Git Bash path; on Windows `/c/x` is `c:/x`. */
function hostExists(p: string): boolean {
  const win = process.platform === "win32" && /^\/[A-Za-z](\/|$)/.test(p);
  return existsSync(win ? `${p[1]}:${p.slice(2) || "/"}` : p);
}

/** PR-684: the tracked tree `path` lies in (one of TRACKED_TREES directly below a directory holding `.git`), else undefined. */
export function trackedTree(
  path: string,
  exists: (p: string) => boolean = hostExists,
): string | undefined {
  const parts = path.split("/");
  for (let k = 1; k < parts.length - 1; k++) {
    const seg = parts[k] ?? "";
    if (TRACKED_TREES.includes(seg) && exists(`${parts.slice(0, k).join("/") || ""}/.git`))
      return seg;
  }
  return undefined;
}

/** The command with quoted text and heredoc bodies blanked (same length), so operators inside them are not seen. */
export function blankQuotesAndHeredocs(command: string): string {
  const out = [...command];
  const n = command.length;
  const tags: string[] = [];
  const blank = (a: number, b: number) => {
    for (let j = a; j < b && j < n; j++) out[j] = " ";
  };
  // A heredoc operator at `at` (not part of a `<<<` here-string): its tag and the operator's length, else undefined.
  // PR-684: a tag may hold `-` (`<<END-OF`, `<<'EOF-1'`); a quoted tag is everything inside its quotes.
  const heredocAt = (at: number): { tag: string; len: number } | undefined => {
    if (command[at] !== "<" || command[at + 1] !== "<" || command[at + 2] === "<") return undefined;
    if (at > 0 && command[at - 1] === "<") return undefined;
    const m = /^<<-?[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s'"<>;&|()`]+))/.exec(
      command.slice(at, at + 200),
    );
    const tag = m?.[1] ?? m?.[2] ?? m?.[3];
    return m === null || tag === undefined ? undefined : { tag, len: m[0].length };
  };
  // Blank heredoc bodies from `pos` (a line start) up to and including each pending terminator; returns where it stopped.
  const skipBodies = (start: number): number => {
    let pos = start;
    while (tags.length > 0 && pos < n) {
      const nl = command.indexOf("\n", pos);
      const lineEnd = nl < 0 ? n : nl;
      blank(pos, lineEnd);
      if (command.slice(pos, lineEnd).trim() === tags[0]) tags.shift();
      pos = nl < 0 ? n : lineEnd + 1;
    }
    return pos;
  };
  let i = 0;
  while (i < n) {
    const c = command[i];
    if (c === "\\") {
      // An escaped character is text (`\>` is not a redirect); a line continuation keeps its newline.
      if (command[i + 1] !== "\n") blank(i + 1, i + 2);
      i += 2;
      continue;
    }
    if (c === "'") {
      const end = command.indexOf("'", i + 1);
      const stop = end < 0 ? n : end;
      blank(i + 1, stop);
      i = stop + 1;
      continue;
    }
    if (c === '"') {
      // PR-684: inside "...", a `$( ... )` may hold its own quotes and a heredoc (the `"$(cat <<'EOF' ... EOF)"`
      // commit message), whose body may hold a lone `"`.
      let j = i + 1;
      let depth = 0;
      while (j < n) {
        const d = command[j];
        if (d === "\\") j += 2;
        else if (d === '"' && depth === 0) break;
        else if (command.startsWith("$(", j)) {
          depth++;
          j += 2;
        } else if (depth > 0 && d === ")") {
          depth--;
          j++;
        } else if (depth > 0 && (d === "'" || d === '"')) {
          const end = command.indexOf(d, j + 1);
          j = end < 0 ? n : end + 1;
        } else if (depth > 0 && heredocAt(j) !== undefined) {
          const h = heredocAt(j);
          if (h !== undefined) tags.push(h.tag);
          j += h?.len ?? 2;
        } else if (d === "\n" && tags.length > 0) j = skipBodies(j + 1);
        else j++;
      }
      const stop = Math.min(j, n);
      blank(i + 1, stop);
      i = stop + 1;
      continue;
    }
    // PR-684: arithmetic `$((a>b))` / `((a>b))` and a test `[[ a > b ]]` compare; their `>` is not a redirect.
    const arith = command.startsWith("$((", i) ? i + 3 : command.startsWith("((", i) ? i + 2 : -1;
    const isTest =
      command.startsWith("[[", i) && (i === 0 || /[\s;&|(!]/.test(command[i - 1] ?? ""));
    if (arith >= 0 || isTest) {
      const from = arith >= 0 ? arith : i + 2;
      const end = command.indexOf(arith >= 0 ? "))" : "]]", from);
      const stop = end < 0 ? n : end;
      blank(from, stop);
      i = stop + 2;
      continue;
    }
    const h = heredocAt(i);
    if (h !== undefined) {
      tags.push(h.tag);
      i += h.len;
      continue;
    }
    if (c === "\n" && tags.length > 0) {
      i = skipBodies(i + 1);
      continue;
    }
    i++;
  }
  return out.join("");
}

/**
 * PR-684: a command position (the start of the command or of any line, or after `;`, `&`, `|`, `(`, `{`, `$(`, a
 * backtick, or find's `-exec`), optionally behind `sudo`, `env`, `command`, `xargs [flags]`, `timeout [flags] N` and the
 * keywords `then`, `do`, `else`, `time`, `if`, `while`, `until`, `!`, and a directory (`/usr/bin/`). Used before a command
 * name. (`\x60` is a backtick.)
 */
const POSITION = String.raw`(?:^|[;&|(\n{]|\$\(|\x60|[ \t]-exec(?=[ \t]))[ \t]*(?:(?:sudo|env|command|then|do|else|time|if|while|until|!)[ \t]+|xargs(?:[ \t]+-\S+)*[ \t]+|timeout(?:[ \t]+-\S+)*[ \t]+\S+[ \t]+)*(?:[^\s;&|()<>\x60]*\/)?`;

/** Read one shell word starting at `at` in the ORIGINAL command (quotes removed), and where it ends. */
function wordSpan(command: string, at: number): { word: string; end: number } {
  let i = at;
  while (command[i] === " " || command[i] === "\t") i++;
  let word = "";
  while (i < command.length) {
    const c = command[i] ?? "";
    if (c === "'") {
      const end = command.indexOf(c, i + 1);
      const stop = end < 0 ? command.length : end;
      word += command.slice(i + 1, stop);
      i = stop + 1;
      continue;
    }
    if (c === '"') {
      // PR-684: inside "...", a backslash escapes `"`, `\`, `$` and a backtick (`bash -c "echo \"x\" > f"`).
      let j = i + 1;
      while (j < command.length && command[j] !== '"') {
        if (command[j] === "\\" && /["\\$`]/.test(command[j + 1] ?? "")) j++;
        word += command[j] ?? "";
        j++;
      }
      i = j + 1;
      continue;
    }
    if (/[\s;&|()<>`]/.test(c)) break;
    word += c;
    i++;
  }
  return { word, end: i };
}

function wordAt(command: string, at: number): string {
  return wordSpan(command, at).word;
}

/** The words of the ORIGINAL command between `from` and `to` (quotes removed), each with where it starts. */
function wordsIn(command: string, from: number, to: number): { word: string; at: number }[] {
  const out: { word: string; at: number }[] = [];
  let i = from;
  while (i < to) {
    while (i < to && (command[i] === " " || command[i] === "\t")) i++;
    if (i >= to) break;
    const { word, end } = wordSpan(command, i);
    if (end <= i) break;
    out.push({ word, at: i });
    i = end;
  }
  return out;
}

/** PR-684: what kind of shell write a target comes from. */
export type WriteKind = "redirect" | "heredoc" | "tee" | "sed -i" | "perl -i";

/** A write, or ("nested") the body of `bash -c '...'` / `sh -c` / `eval ...`, which is parsed as a command of its own. */
type Write = { word: string; at: number; kind: WriteKind | "nested" };

/** Every file a command writes by redirect or tee, as written (before expansion), with where it stands in the command. */
function targetsAt(command: string): Write[] {
  const seen = blankQuotesAndHeredocs(command);
  const targets: Write[] = [];
  // Redirects: optional fd or &, then > or >>, not followed by & (an fd duplication) or ( (process substitution).
  // PR-684: `>|` (write past noclobber) too.
  for (const m of seen.matchAll(/(?:^|[^<>&0-9])(?:[0-9]|&)?>(?:>|\|)?(?![&(])/g)) {
    const end = (m.index ?? 0) + m[0].length;
    const w = wordAt(command, end);
    if (w === "") continue;
    // PR-684: a redirect on a line that opens a heredoc writes the heredoc's body.
    const lineStart = seen.lastIndexOf("\n", end - 1) + 1;
    const nl = seen.indexOf("\n", end);
    const line = seen.slice(lineStart, nl < 0 ? seen.length : nl);
    targets.push({ word: w, at: end, kind: /(^|[^<])<<(?!<)/.test(line) ? "heredoc" : "redirect" });
  }
  // tee [-a|-i|--append|...] FILE... (PR-684: only at a command position, so `grep -rn tee docs/` is a read; its files
  // end at the line's end, never on the next line)
  const tee = new RegExp(`${POSITION}tee(?=[ \\t;&|)\\n]|$)((?:[ \\t]+[^\\s;&|)\`]+)*)`, "g");
  for (const m of seen.matchAll(tee)) {
    const end = (m.index ?? 0) + m[0].length;
    const start = end - (m[1] ?? "").length;
    for (const { word, at } of wordsIn(command, start, end)) {
      if (word === "" || word.startsWith("-")) continue;
      targets.push({ word, at, kind: "tee" });
    }
  }
  // PR-684: a shell's `-c` string and `eval`'s words are commands too; blanking their quotes would hide them.
  const shell = new RegExp(
    `${POSITION}(?:bash|sh|zsh|dash|ksh)((?:[ \\t]+-[A-Za-z]+)*)(?=[ \\t])`,
    "g",
  );
  for (const m of seen.matchAll(shell)) {
    if (!/c/.test((m[1] ?? "").replace(/[^A-Za-z]/g, ""))) continue;
    const end = (m.index ?? 0) + m[0].length;
    const body = wordAt(command, end);
    if (body !== "") targets.push({ word: body, at: end, kind: "nested" });
  }
  const evalRe = new RegExp(`${POSITION}eval((?:[ \\t]+[^\\s;&|)\`]+)*)`, "g");
  for (const m of seen.matchAll(evalRe)) {
    const end = (m.index ?? 0) + m[0].length;
    const start = end - (m[1] ?? "").length;
    const body = wordsIn(command, start, end)
      .map((w) => w.word)
      .join(" ");
    if (body !== "") targets.push({ word: body, at: start, kind: "nested" });
  }
  return [...targets, ...inPlaceAt(command)].sort((a, b) => a.at - b.at);
}

/**
 * PR-684: the files `sed -i` and `perl -i` edit in place, as written. A command position is the start of the command or of
 * ANY line (R1348: a newline was missing, so a `sed -i` on a later line, or after a heredoc's terminator, was never seen),
 * or after `;`, `&`, `|`, `(`, `$(`, a backtick, `xargs`, `sudo`, `env`, optionally behind `then`, `do`, `else`, `time` or
 * `!`. Quoted text and heredoc bodies are blanked first, so `sed -i` inside them is not seen. An in-place `sed` that names
 * no file (`xargs sed -i ...`) is one write with an empty word.
 */
function inPlaceAt(command: string): Write[] {
  const seen = blankQuotesAndHeredocs(command);
  const out: Write[] = [];
  const invocation = new RegExp(
    `${POSITION}(sed|perl)(?=[ \\t]|$)((?:[ \\t]+[^\\s;&|)\`]+)*)`,
    "g",
  );
  for (const m of seen.matchAll(invocation)) {
    const tool = m[1] ?? "";
    const end = (m.index ?? 0) + m[0].length;
    const words = wordsIn(command, end - (m[2] ?? "").length, end);
    let inPlace = false;
    let script = false;
    let takeNext = false;
    let flagsDone = false;
    const files: { word: string; at: number }[] = [];
    for (const w of words) {
      const a = w.word;
      if (takeNext) {
        takeNext = false;
        script = true;
        continue;
      }
      if (!flagsDone && a === "--") {
        flagsDone = true;
        continue;
      }
      if (!flagsDone && a.startsWith("-") && a !== "-") {
        if (tool === "sed") {
          if (a === "--in-place" || a.startsWith("--in-place=")) inPlace = true;
          else if (/^-[a-zA-Z]*i/.test(a) && !a.startsWith("--")) inPlace = true;
          if (a === "-e" || a === "-f" || a === "--expression" || a === "--file") takeNext = true;
          else if (/^-[a-zA-Z]*[ef].+/.test(a) || /^--(expression|file)=/.test(a)) script = true;
        } else {
          if (/^-[pnalsw0-9]*i/.test(a)) inPlace = true;
          if (/^-[a-zA-Z0-9]*[eE]$/.test(a)) takeNext = true;
          else if (/^-[a-zA-Z0-9]*[eE]./.test(a)) script = true;
        }
        continue;
      }
      if (!script) {
        script = true;
        continue;
      }
      files.push(w);
    }
    if (!inPlace) continue;
    const kind: WriteKind = tool === "sed" ? "sed -i" : "perl -i";
    if (files.length === 0) out.push({ word: "", at: m.index ?? 0, kind });
    for (const f of files) out.push({ ...f, kind });
  }
  return out;
}

/** Every file a command writes by redirect or tee, as written (before expansion). Exported for the test. */
export function writeTargets(command: string): string[] {
  return targetsAt(command)
    .filter((t) => t.kind !== "sed -i" && t.kind !== "perl -i" && t.kind !== "nested")
    .map((t) => t.word);
}

/**
 * PR-401: the working directory each target is written from. A `cd DIR` (at the start of the command or after `;`, `&&`,
 * `||`, `|`, `(` or a newline) moves it for everything after it; a subshell `( ... )` puts it back at its `)`. `cd` alone is
 * $HOME; `cd -` or a DIR the hook cannot resolve leaves it unknown (`undefined`), so a relative target after it is caught as
 * written. Quoted text and heredoc bodies are blanked first, so a `cd` or a paren inside them is not seen.
 */
function cwdAtTargets(
  command: string,
  cwd: string,
  vars: Map<string, string>,
  env: NodeJS.ProcessEnv,
): (Write & { cwd: string | undefined })[] {
  const seen = blankQuotesAndHeredocs(command);
  type Ev = { at: number; kind: "cd" | "open" | "close"; dir?: string };
  const evs: Ev[] = [];
  for (const m of seen.matchAll(/(?:^|[;&|(\n])\s*cd(?=[\s;&|)]|$)/g)) {
    const end = (m.index ?? 0) + m[0].length;
    evs.push({ at: end, kind: "cd", dir: wordAt(command, end) });
  }
  for (let i = 0; i < seen.length; i++) {
    if (seen[i] === "(") evs.push({ at: i, kind: "open" });
    else if (seen[i] === ")") evs.push({ at: i, kind: "close" });
  }
  evs.sort((a, b) => a.at - b.at);
  const out: (Write & { cwd: string | undefined })[] = [];
  let cur: string | undefined = cwd;
  const stack: (string | undefined)[] = [];
  let e = 0;
  for (const t of targetsAt(command)) {
    for (; e < evs.length && (evs[e]?.at ?? 0) < t.at; e++) {
      const ev = evs[e];
      if (ev === undefined) continue;
      if (ev.kind === "open") stack.push(cur);
      else if (ev.kind === "close") cur = stack.length > 0 ? stack.pop() : cur;
      else {
        const dir = ev.dir ?? "";
        if (dir === "" || dir === "~")
          cur = env.HOME === undefined ? undefined : posixPath(env.HOME);
        else if (dir === "-") cur = undefined;
        else if (
          cur === undefined &&
          !isAbsolute(dir) &&
          !dir.startsWith("~/") &&
          !dir.startsWith("$")
        )
          cur = undefined;
        else cur = resolveTarget(dir, cur ?? "/", vars, env);
      }
    }
    out.push({ ...t, cwd: cur });
  }
  return out;
}

/**
 * PR-401: for a target that still holds an unknown variable, the directory its literal text names before the first `$`
 * (everything up to the last `/` before it), resolved against `cwd`; `undefined` when there is no such directory to tell.
 * `/coord/handoff/R-984/x1.$w.txt` -> `/coord/handoff/R-984`; `base-$w.tsv` in `cwd` -> `cwd`; `$P/v3.json` -> undefined.
 * (A variable could still hold `../`; the hook is advisory, and a literal scratch directory is taken at its word.)
 */
function literalDir(
  target: string,
  cwd: string | undefined,
  vars: Map<string, string>,
  env: NodeJS.ProcessEnv,
): string | undefined {
  let t = target;
  for (let n = 0; n < 5 && /\$/.test(t); n++)
    t = t.replace(
      /\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g,
      (all, name: string) => vars.get(name) ?? env[name] ?? all,
    );
  if (t.startsWith("~/")) t = `${env.HOME ?? "~"}/${t.slice(2)}`;
  const lit = t.split("$", 1)[0] ?? "";
  if (lit === "") return undefined; // `$X/f`: the directory is the variable's, not known
  const slash = lit.lastIndexOf("/");
  const dirPart = slash < 0 ? "" : lit.slice(0, slash + 1);
  if (isAbsolute(dirPart)) return resolve(dirPart);
  if (cwd === undefined) return undefined;
  return resolve(cwd, dirPart === "" ? "." : dirPart);
}

/** `VAR=value` words of the command (values unquoted), for expanding targets. */
function assignments(command: string): Map<string, string> {
  const vars = new Map<string, string>();
  const seen = blankQuotesAndHeredocs(command);
  for (const m of seen.matchAll(/(?:^|[;&|(\s])([A-Za-z_][A-Za-z0-9_]*)=/g)) {
    const name = m[1] ?? "";
    const valueAt = (m.index ?? 0) + m[0].length;
    vars.set(name, wordAt(command, valueAt));
  }
  return vars;
}

/** The target as an absolute path where it can be resolved; `undefined` when it still holds an unknown variable. */
export function resolveTarget(
  target: string,
  cwd: string,
  vars: Map<string, string>,
  env: NodeJS.ProcessEnv,
): string | undefined {
  let t = target;
  for (let n = 0; n < 5 && /\$/.test(t); n++)
    t = t.replace(
      /\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g,
      (all, name: string) => vars.get(name) ?? env[name] ?? all,
    );
  if (t.startsWith("~/")) t = `${env.HOME ?? "~"}/${t.slice(2)}`;
  if (/\$/.test(t)) return undefined;
  t = posixPath(t);
  return isAbsolute(t) ? resolve(t) : resolve(posixPath(cwd), t);
}

/** PR-684: one file a command writes, where it lands, and on which line of the command (1-based). */
export type ShellWrite = {
  kind: WriteKind;
  /** The target as written. */
  word: string;
  /** The absolute path, or undefined when it cannot be resolved (an unknown variable, or after an unknown `cd`). */
  path: string | undefined;
  line: number;
  place: "harmless" | "scratch" | "tracked" | "other";
  /** For place "tracked": which of TRACKED_TREES. */
  tree?: string;
};

/** PR-684: every file a command writes by redirect, heredoc, tee, `sed -i` or `perl -i`, placed. */
export function shellWrites(
  command: string,
  cwdIn: string,
  env: NodeJS.ProcessEnv = process.env,
  exists: (p: string) => boolean = hostExists,
  depth = 0,
): ShellWrite[] {
  const cwd = posixPath(cwdIn);
  const vars = assignments(command);
  const out: ShellWrite[] = [];
  const newlines: number[] = [];
  for (let i = command.indexOf("\n"); i >= 0; i = command.indexOf("\n", i + 1)) newlines.push(i);
  for (const { word, kind, at: pos, cwd: at } of cwdAtTargets(command, cwd, vars, env)) {
    let line = 1;
    while (line - 1 < newlines.length && (newlines[line - 1] ?? 0) < pos) line++;
    if (kind === "nested") {
      // PR-684: the body runs in the directory the outer command was in (an unknown one: "/", so nothing is placed).
      if (depth < 3)
        for (const w of shellWrites(word, at ?? "/", env, exists, depth + 1))
          out.push({ ...w, line: line + w.line - 1 });
      continue;
    }
    // A relative target after an unresolvable `cd` cannot be placed: caught as written.
    const path =
      word === "" ||
      (at === undefined && !isAbsolute(word) && !word.startsWith("~/") && !word.startsWith("$"))
        ? undefined
        : resolveTarget(word, at ?? "/", vars, env);
    let place: ShellWrite["place"] = "other";
    let tree: string | undefined;
    if (path !== undefined) {
      if (HARMLESS.some((re) => re.test(path))) place = "harmless";
      else if (SCRATCH.some((re) => re.test(path))) place = "scratch";
      else {
        tree = trackedTree(path, exists);
        if (tree !== undefined) place = "tracked";
      }
    } else if (word !== "") {
      // PR-401: an unknown variable inside a literal scratch directory is scratch too.
      const dir = literalDir(word, at, vars, env);
      if (dir !== undefined && SCRATCH.some((re) => re.test(`${dir}/`))) place = "scratch";
    }
    out.push({ kind, word, path, line, place, ...(tree !== undefined ? { tree } : {}) });
  }
  return out;
}

/** The targets the hook warns about (outside scratch, not harmless), each as resolved or as written. Exported for the test. */
export function caught(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  return shellWrites(command, cwd, env)
    .filter(
      (w) =>
        w.kind !== "sed -i" &&
        w.kind !== "perl -i" &&
        (w.place === "other" || w.place === "tracked"),
    )
    .map((w) => w.path ?? w.word);
}

if (import.meta.main) {
  let input: { tool_input?: { command?: unknown }; cwd?: unknown; session_id?: unknown } = {};
  try {
    input = JSON.parse(await Bun.stdin.text());
  } catch {
    process.exit(0);
  }
  const command = typeof input.tool_input?.command === "string" ? input.tool_input.command : "";
  if (command === "") process.exit(0);
  const cwd = typeof input.cwd === "string" ? input.cwd : process.cwd();
  let hits: string[] = [];
  try {
    // PR-684: tracked-tree writes and in-place edits are blocked (and logged) by no-shell-edits.ts, not warned about here.
    hits = shellWrites(command, cwd)
      .filter((w) => w.kind !== "sed -i" && w.kind !== "perl -i" && w.place === "other")
      .map((w) => w.path ?? w.word);
  } catch {
    process.exit(0);
  }
  if (hits.length === 0) process.exit(0);
  const session = typeof input.session_id === "string" ? input.session_id : "-";
  const log = process.env.SHELL_WRITE_ADVISORY_LOG ?? "/coord/logs/shell-write-advisory.tsv";
  try {
    mkdirSync(dirname(log), { recursive: true });
    const at = new Date().toISOString();
    appendFileSync(
      log,
      hits.map((p) => `${at}\t${session}\t${p.replace(/[\t\n\r]/g, " ")}\n`).join(""),
    );
  } catch {
    // counting must never stop a command
  }
  const msg = `shell-write-advisory (owner, advisory only): this command writes ${hits.join(", ")} by shell redirect/tee outside /tmp/claude-* and /coord/handoff. Prefer the Write/Edit tools for files (CLAUDE.md). Not blocked; counted.`;
  console.error(msg);
  console.log(JSON.stringify({ systemMessage: msg }));
  process.exit(0);
}
