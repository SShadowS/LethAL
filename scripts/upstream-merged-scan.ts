/**
 * R1494: an al-runner issue can stay OPEN after its fix is merged (label `waits: pin-bump`: "Runtime work merged; only the
 * corpus pin that deletes the assumption is missing"). `upstream-fixed-scan.ts` reads comments that name a build and says
 * `no-build-named` for it. This scan names the merged pull requests that refer to an open issue which a live record waits on,
 * and says whether `current` and the newest candidate carry each merge.
 *
 *   bun scripts/upstream-merged-scan.ts [<issue> ...]
 *
 * - The issues come from the records: every number `#dddd` in a `docs/roadmap/R*.md` whose status is `tracked`, if that
 *   issue is open upstream. With arguments, only those of them.
 * - It says "merged, in current", never "fixed": only the record's own repro shows that our case is served.
 * - What could not be read is a NOT READ line, never "nothing merged".
 * - A record says that its repro was run on a merge with the words `PR <n> read on <build>`. Until then each day's scan asks
 *   for it. Only naming the pull request is not enough: a record often names it while it is still a draft.
 * - A record that does not wait on an issue it names says so with the words `#<n> is only named here`. The scan then skips that
 *   issue for that record, and prints the skip.
 * - A merge train gives no action when its members give theirs (`trainIsCovered`). Its row is always printed.
 * - A pull request that never names the issue is not seen.
 *
 * READ-ONLY toward GitHub: `readOnlyApi` lets through one list and two GET paths, and throws on anything else.
 * The daily update logs the lines (`al-runner-v3-update.ts`, `fixedScan`); it never decides a gate.
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { CLONE, type ScanDeps, UPSTREAM, realScanDeps, run } from "./upstream-fixed-scan";

/**
 * The build of the re-checks of 2026-12-14, which read the waiting records by hand. A merge that this build carries is only
 * counted ("older"), so the first run does not ask for 100 old readings again.
 */
export const READ_THROUGH = "c45721d7d";
/** The most open issues one list call reads (790 were open on 2026-12-21); a full list is reported as maybe cut off. */
export const OPEN_LIMIT = 3000;
/** So many issues in a row that cannot be read mean GitHub is down: the rest are named NOT READ without a try. */
const MAX_FAILED_READS = 3;

export interface MergedDeps extends Pick<ScanDeps, "known" | "fetch" | "isAncestor"> {
  /** Runs `gh <args>`; returns stdout. */
  gh(args: readonly string[]): Promise<string>;
  current: string;
  /** The newest build that is not `current` and is newer than it, if there is one. */
  candidate?: string;
  /** File name and text of every record. */
  records: readonly { readonly id: string; readonly text: string }[];
}

const TIMELINE = new RegExp(`^repos/${UPSTREAM}/issues/\\d+/timeline\\?per_page=100$`);
const PULL = new RegExp(`^repos/${UPSTREAM}/pulls/\\d+$`);

/** Wraps a gh runner so that anything but the scan's own three reads throws (the "never post" guard). */
export function readOnlyApi(call: (args: readonly string[]) => Promise<string>) {
  return (args: readonly string[]): Promise<string> => {
    const [a, b, c, d] = args;
    const ok =
      (a === "issue" && b === "list") ||
      (a === "api" && args.length === 2 && PULL.test(b ?? "")) ||
      (a === "api" &&
        args.length === 4 &&
        b === "--paginate" &&
        c === "--slurp" &&
        TIMELINE.test(d ?? ""));
    if (!ok)
      throw new Error(
        `upstream-merged-scan is read-only: refused gh ${args.slice(0, 3).join(" ")}`,
      );
    return call(args);
  };
}

/** Each issue number that a tracked record names, with those records. */
export function waitedIssues(records: MergedDeps["records"]): Map<number, string[]> {
  const out = new Map<number, string[]>();
  for (const r of records) {
    if (!/^status: "?tracked/m.test(r.text)) continue;
    for (const n of new Set([...r.text.matchAll(/#(\d{4,5})\b/g)].map((m) => Number(m[1]))))
      out.set(n, [...(out.get(n) ?? []), r.id]);
  }
  return out;
}

/** Has this record written down that its repro was run on a build with this merge? */
export function isRead(text: string, pr: number): boolean {
  return new RegExp(`\\bPR\\s+#?${pr}\\s+read\\s+on\\s+\\S`).test(text);
}

/** Does this record say that it names the issue without waiting on it? */
export function onlyNames(text: string, issue: number): boolean {
  return new RegExp(`#${issue}\\s+is\\s+only\\s+named\\s+here\\b`).test(text);
}

interface Pull {
  readonly merge_commit_sha?: string | null;
  readonly title?: string;
  readonly body?: string | null;
}

/**
 * The pull requests a merge train lists, one `- <title> (#<n>)` line each, or undefined when it is not a train or when the list
 * does not have as many as its title says ("Merge train train-261217e: 9 reviewed PRs"; true of the 60 newest on 2026-12-22).
 */
export function trainMembers(pull: Pull): number[] | undefined {
  const said = /^Merge train\b.*\b(\d+) reviewed PRs?\b/.exec(pull.title ?? "")?.[1];
  const listed = [...(pull.body ?? "").matchAll(/^- .*\(#(\d+)\)\s*$/gm)].map((m) => Number(m[1]));
  return listed.length > 0 && listed.length === Number(said) ? listed : undefined;
}

interface TimelineEvent {
  readonly event?: string;
  readonly source?: {
    readonly issue?: {
      readonly number: number;
      readonly title: string;
      readonly repository?: { readonly full_name?: string };
      readonly pull_request?: { readonly merged_at?: string | null };
    };
  };
}
interface Merge {
  readonly pr: number;
  readonly title: string;
  readonly date: string;
}

async function mergesOf(gh: MergedDeps["gh"], issue: number): Promise<Merge[]> {
  const pages = JSON.parse(
    await gh([
      "api",
      "--paginate",
      "--slurp",
      `repos/${UPSTREAM}/issues/${issue}/timeline?per_page=100`,
    ]),
  ) as TimelineEvent[][];
  const found = new Map<number, Merge>();
  for (const e of pages.flat()) {
    const i = e.source?.issue;
    const at = i?.pull_request?.merged_at;
    if (e.event !== "cross-referenced" || i === undefined || !at) continue;
    if (i.repository?.full_name !== UPSTREAM) continue;
    found.set(i.number, { pr: i.number, title: i.title, date: at.slice(0, 10) });
  }
  return [...found.values()].sort((a, b) => a.pr - b.pr);
}

const why = (err: unknown) => String(err).replace(/\s+/g, " ").slice(0, 160);

export async function mergedScanLines(
  deps: MergedDeps,
  only: readonly number[] = [],
): Promise<string[]> {
  const waited = waitedIssues(deps.records);
  if (waited.size === 0)
    throw new Error("no tracked record names an upstream issue: wrong folder?");
  const open = JSON.parse(
    await deps.gh([
      "issue",
      "list",
      "-R",
      UPSTREAM,
      "--state",
      "open",
      "--limit",
      String(OPEN_LIMIT),
      "--json",
      "number,labels",
    ]),
  ) as { number: number; labels: { name: string }[] }[];
  if (open.length === 0) throw new Error("GitHub gave no open issue at all");

  let fetched = false;
  const known = async (c: string): Promise<boolean> => {
    if (await deps.known(c)) return true;
    if (!fetched) {
      fetched = true;
      await deps.fetch();
    }
    return deps.known(c);
  };
  const builds = [deps.current, ...(deps.candidate !== undefined ? [deps.candidate] : [])];
  for (const b of [...builds, READ_THROUGH])
    if (!(await known(b))) throw new Error(`build ${b} is not in the clone, even after a fetch`);

  const pulls = new Map<number, Promise<Pull>>();
  const pullOf = (pr: number): Promise<Pull> => {
    const had = pulls.get(pr);
    if (had !== undefined) return had;
    const p = deps
      .gh(["api", `repos/${UPSTREAM}/pulls/${pr}`])
      .then((out) => JSON.parse(out) as Pull);
    pulls.set(pr, p);
    return p;
  };
  const shaOf = async (pr: number): Promise<string> => {
    const sha = (await pullOf(pr)).merge_commit_sha;
    if (!sha) throw new Error("no merge commit in the answer");
    if (!(await known(sha))) throw new Error(`merge ${sha.slice(0, 9)} is not in the clone`);
    return sha;
  };
  /**
   * Does every member of this train speak for itself? Each was either `settled` (it names the issue, and current or the hand-read
   * build has it) or was read here and its title and text do not name the issue. At least one must be settled: else the train is the
   * only trace of the issue. A member that cannot be read leaves the train its action.
   */
  const trainIsCovered = async (
    train: number,
    issue: number,
    merges: readonly Merge[],
    settled: ReadonlySet<number>,
  ): Promise<boolean> => {
    try {
      const members = trainMembers(await pullOf(train));
      if (members === undefined || !members.some((m) => settled.has(m))) return false;
      const names = new RegExp(`(?:#|/issues/)${issue}\\b`);
      for (const m of members) {
        if (settled.has(m)) continue;
        if (merges.some((x) => x.pr === m)) return false;
        const { title, body } = await pullOf(m);
        if (title === undefined || names.test(`${title}\n${body ?? ""}`)) return false;
      }
      return true;
    } catch {
      return false;
    }
  };

  const text = new Map(deps.records.map((r) => [r.id, r.text]));
  const lines: string[] = [];
  const actions: string[] = [];
  const quiet: string[] = [];
  let failedInARow = 0;
  const issues = open
    .filter((i) => waited.has(i.number) && (only.length === 0 || only.includes(i.number)))
    .sort((a, b) => a.number - b.number);
  for (const issue of issues) {
    const all = waited.get(issue.number) ?? [];
    const ids = all.filter((id) => !onlyNames(text.get(id) ?? "", issue.number));
    for (const id of all)
      if (!ids.includes(id))
        lines.push(
          `merged: #${issue.number} skipped for ${id}: the record says "is only named here"`,
        );
    if (ids.length === 0) continue;
    const head = `merged: #${issue.number} for ${ids.join(",")}`;
    if (failedInARow >= MAX_FAILED_READS) {
      lines.push(`${head}: NOT READ (${MAX_FAILED_READS} issues in a row could not be read)`);
      continue;
    }
    let merges: Merge[];
    try {
      merges = await mergesOf(deps.gh, issue.number);
      failedInARow = 0;
    } catch (err) {
      failedInARow++;
      lines.push(`${head}: NOT READ: ${why(err)}`);
      continue;
    }
    let older = 0;
    let told = 0;
    /** The records that have not read a merge, and those merges. */
    const due = new Map<string, number[]>();
    /** The merges that were read and that current or the hand-read build has. */
    const settled = new Set<number>();
    const asks: { readonly unread: string; readonly pr: number }[] = [];
    for (const m of merges) {
      const label = `PR ${m.pr} merged ${m.date}`;
      try {
        const sha = await shaOf(m.pr);
        if (await deps.isAncestor(sha, READ_THROUGH)) {
          older++;
          settled.add(m.pr);
          continue;
        }
        const inCurrent = await deps.isAncestor(sha, deps.current);
        const where = [`${inCurrent ? "in" : "NOT in"} current ${deps.current}`];
        if (deps.candidate !== undefined)
          where.push(
            `${(await deps.isAncestor(sha, deps.candidate)) ? "in" : "NOT in"} candidate ${deps.candidate}`,
          );
        lines.push(
          `${head}: ${label} ${sha.slice(0, 9)}, ${where.join(", ")} | ${m.title.slice(0, 80)}`,
        );
        const unread = ids.filter((id) => !isRead(text.get(id) ?? "", m.pr)).join(", ");
        if (inCurrent) settled.add(m.pr);
        if (inCurrent && unread !== "") asks.push({ unread, pr: m.pr });
      } catch (err) {
        lines.push(`${head}: ${label}: NOT READ whether a build has it: ${why(err)}`);
      }
      told++;
    }
    // After the loop: a train is only judged once all its members' rows are known.
    for (const { unread, pr } of asks)
      if (!(await trainIsCovered(pr, issue.number, merges, settled)))
        due.set(unread, [...(due.get(unread) ?? []), pr]);
    for (const [unread, prs] of due)
      actions.push(
        `merged: action: #${issue.number}: merged and in current: PR ${prs.join(", PR ")}: run the repro of ${unread}, write "PR <n> read on edge-${deps.current}" for each with the reading into the record, then tell the orchestrator`,
      );
    if (told === 0) quiet.push(`#${issue.number}${older > 0 ? ` (${older} older)` : ""}`);
  }
  if (quiet.length > 0)
    lines.push(
      `merged: no merged pull request names these since edge-${READ_THROUGH}: ${quiet.join(", ")}`,
    );
  if (open.length >= OPEN_LIMIT)
    lines.push(`merged: ${open.length} open issues read, the limit; the list may be cut off`);
  return [...lines, ...(actions.length > 0 ? actions : ["merged: action: none"])];
}

/** For the daily: each scan's lines in turn. One that throws leaves a line that says so, and hides no other. */
export async function scansOrWhy(
  scans: readonly { readonly name: string; run(): Promise<readonly string[]> }[],
): Promise<string[]> {
  const out: string[] = [];
  for (const s of scans)
    try {
      out.push(...(await s.run()));
    } catch (err) {
      out.push(
        `THE ${s.name} SCAN DID NOT RUN, a line for the orchestrator: ${String(err).slice(0, 300)}`,
      );
    }
  return out;
}

/** The build commits in folder names like `edge-b9ee01f4a@<lethal commit>` or `edge-dcdf9e821`. */
export function edgeCommits(names: readonly string[]): string[] {
  return [...new Set(names.flatMap((n) => /^edge-([0-9a-f]{7,40})(?:@|$)/.exec(n)?.[1] ?? []))];
}

/** The newest of `commits` that is newer than `current`; one the clone does not know is not looked at. */
export async function newestCandidate(
  commits: readonly string[],
  current: string,
  timeOf: (commit: string) => Promise<number | undefined>,
): Promise<string | undefined> {
  let best: string | undefined;
  let at = await timeOf(current);
  if (at === undefined) throw new Error(`no commit date for current ${current}`);
  for (const c of commits) {
    const t = await timeOf(c);
    if (t !== undefined && t > at) {
      best = c;
      at = t;
    }
  }
  return best;
}

const TOOL_ROOT = "/work/tools/al-runner-v3";
const ROADMAP = join(dirname(import.meta.path), "..", "docs", "roadmap");

export async function realMergedDeps(): Promise<MergedDeps> {
  const base = realScanDeps();
  const current = await base.currentCommit();
  await base.fetch();
  const candidate = await newestCandidate(
    edgeCommits(["failed", "held"].flatMap((d) => readdirSync(join(TOOL_ROOT, d)))),
    current,
    async (c) =>
      (await base.known(c))
        ? Number(await run(["git", "-C", CLONE, "show", "-s", "--format=%ct", c]))
        : undefined,
  );
  return {
    gh: readOnlyApi((a) => run(["gh", ...a])),
    known: base.known,
    fetch: base.fetch,
    isAncestor: base.isAncestor,
    current,
    ...(candidate !== undefined ? { candidate } : {}),
    records: readdirSync(ROADMAP)
      .filter((f) => /^R\d+\.md$/.test(f))
      .map((f) => ({ id: f.slice(0, -3), text: readFileSync(join(ROADMAP, f), "utf8") })),
  };
}

if (import.meta.main) {
  const only = process.argv.slice(2).map(Number);
  if (only.some((n) => !Number.isInteger(n) || n <= 0))
    throw new Error("usage: bun scripts/upstream-merged-scan.ts [<issue number> ...]");
  console.log((await mergedScanLines(await realMergedDeps(), only)).join("\n"));
}
