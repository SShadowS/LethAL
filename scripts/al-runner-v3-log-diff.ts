/**
 * R1577: what one gate log has that another has not. On 2026-12-31 al-runner's own `warning:` stood in a gate's log and nobody
 * saw it, because only LethAL's leg lines were compared. Times, durations, ids, temp folders and build names are masked;
 * counts are NOT: masking every digit hid a changed count the same day.
 */

/** The line with everything masked that differs between two runs of the same thing. */
export function maskLogLine(line: string): string {
  // Two lines per leg hold durations only, most of them without a unit.
  if (/^\s*\S+: (?:split ms:|timings \{)/.test(line)) return line.replace(/\d+(?:\.\d+)?/g, "N");
  return line
    .replace(/wall ms .*? checks \([^)]*\)/g, "WALL TIMES")
    .replace(/SEEDVALUES=\S+/g, "SEEDVALUES")
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)?/g, "TIME")
    .replace(/"(\w*(?:Ms|Bytes|Kb|Seconds))":\s*[\d.]+/g, '"$1":N')
    .replace(/\b\d+(?:\.\d+)? ?(?:ms|s|MB|MiB|GB|GiB|KB|KiB)\b/g, "SIZE")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{22}\b/g, "UUID")
    .replace(/al-runner \d+\.\d+\.\d+\S*(?: \([0-9a-f]+\))?/g, "al-runner BUILD")
    .replace(/\b(?:edge|main)(?:-[0-9a-f]{9})+\b/g, "BUILD")
    .replace(/\.work-\w+/g, ".work-X")
    .replace(/\/tmp\/[^\s"',;:)]+/g, "/tmp/X")
    .replace(/\b(SC:N)?[0-9a-f]{12,64}\b/g, "HEX")
    .replace(/\b(pid|core|seed:?) \d+/gi, "$1 N");
}

/** al-runner's own warning, as it prints it. */
const isWarning = (line: string): boolean => /^\s*(?:stderr: )?warning: /.test(line);

export interface LogDifferences {
  /** al-runner's own `warning:` lines that only the new log has, in full, each once. */
  readonly newWarnings: readonly string[];
  /** Every other difference: `- <count>` only or more often in the old log, `+ <count>` in the new one. Masked lines. */
  readonly lines: readonly string[];
}

export function logDifferences(before: string, after: string): LogDifferences {
  const count = (text: string) => {
    const m = new Map<string, { n: number; raw: string }>();
    for (const raw of text.split("\n")) {
      if (raw.trim() === "") continue;
      const k = maskLogLine(raw);
      const at = m.get(k);
      if (at === undefined) m.set(k, { n: 1, raw });
      else at.n += 1;
    }
    return m;
  };
  const [a, b] = [count(before), count(after)];
  const newWarnings: string[] = [];
  const lines: string[] = [];
  for (const k of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const [was, now] = [a.get(k)?.n ?? 0, b.get(k)?.n ?? 0];
    if (was === now) continue;
    lines.push(now < was ? `- ${was - now}\t${k}` : `+ ${now - was}\t${k}`);
    const raw = b.get(k)?.raw;
    if (was === 0 && raw !== undefined && isWarning(raw)) newWarnings.push(raw.trim());
  }
  return { newWarnings, lines };
}

/** The file with `lines`, kept beside the gate's receipt. */
export const LOG_DIFF_FILE = "log-differences.txt";

/** What a person must read of one gate. A field that stays undefined was never reached, and the block says so. */
export interface MustRead {
  readonly tag: string;
  /** Legs SC and EM, one entry per key. */
  readings?: readonly { readonly text: string; readonly bad: boolean }[];
  /** Against the last gate log of `current`, or why there is none to compare with. */
  differences?: LogDifferences | { readonly notCompared: string };
  diffFile?: string;
  /** What `current`'s record has and the new record lost (`lostFields`). */
  missing?: readonly string[];
  /** R1602: the family sweep's loud lines (`isLoudSweepLine`). Undefined or empty: nothing to read, and the block says nothing. */
  sweep?: readonly string[];
  /** How a pass ended. A gate that ended any other way leaves it undefined, and the block says so. */
  end?: { readonly text: string; readonly bad: boolean };
}

/**
 * The block that ends the update script's output. Always printed: an absent block must never read as "nothing". Its first
 * line says whether there is something to read.
 */
export function mustReadBlock(
  gates: readonly MustRead[],
  troubles: readonly string[] = [],
): string {
  if (gates.length === 0 && troubles.length === 0)
    return "MUST READ: no gate ran; the lines above say why";
  let something = false;
  const out: string[] = [];
  const say = (bad: boolean, text: string): void => {
    something ||= bad;
    out.push(`  ${bad ? "!!" : "ok"} ${text}`);
  };
  for (const g of gates) {
    out.push(`${g.tag}:`);
    if (g.end === undefined) say(true, "it did not end in a pass; the lines above say why");
    else say(g.end.bad, g.end.text);
    const d = g.differences;
    if (d === undefined) say(true, "gate log: not compared, the gate gave no result");
    else if ("notCompared" in d) say(true, `gate log: NOT COMPARED: ${d.notCompared}`);
    else {
      if (d.newWarnings.length === 0) say(false, "al-runner's own warnings: no new one");
      for (const w of d.newWarnings) say(true, `new al-runner warning: ${w}`);
      say(false, `other log differences: ${d.lines.length} line(s), ${g.diffFile ?? "not kept"}`);
    }
    if (g.readings === undefined) say(true, "legs SC and EM: not run");
    for (const r of g.readings ?? []) say(r.bad, r.text);
    if (g.missing === undefined) say(true, "the gate record: none was written");
    else if (g.missing.length === 0)
      say(false, "the gate record: every field of current's is there");
    else say(true, `the gate record lost what current's has: ${g.missing.join(", ")}`);
    for (const l of g.sweep ?? []) say(true, l);
  }
  for (const t of troubles) say(true, t);
  return [`MUST READ: ${something ? "the lines marked !!" : "nothing, all ok"}`, ...out].join("\n");
}
