// PR-77: the survivors of a line-narrowed run, split into the ones that count and the ones listed
// apart because al-runner-v3 gives their site a caveat. Spec: docs/superpowers/specs/2026-11-16-pr77-changed-line-survivors.md
import { ACCEPT_LIST_FILENAME } from "./accept-list";
import type { AcceptResult } from "./accept-list";
import { BCDEV_CLIENT } from "./backend";
import { isClientFencedMode } from "./backend";
import { CLIENT_NO_COVERAGE_TEXT } from "./client-mode";
import { SURVIVING_VERDICTS, judgedOnLine } from "./equivalence-marks";
import { notRunLine, refusedMarkLines, survivorMark } from "./not-run-survivors";
import { RAN_NOTHING_TEXT, mutantRef } from "./report";
import type { MutantOutcome, SessionReport } from "./report";

// Positive signals only. An unknown flag (R949, upstream #7954) or an unrecorded
// one (a resumed run) never puts a survivor apart: it counts, and the section says how many.
export type ApartReason = "baselineFlagged" | "coverageOff" | "restrictiveDefault";

export interface ChangedLineSurvivor {
  readonly batchIndex: number;
  readonly mutantCode: string;
  readonly file: string;
  readonly line: number;
  readonly operatorName: string;
  readonly procedureName: string;
  /** R1520: `MutantOutcome.ranNothing`. */
  readonly ranNothing?: true;
}

export interface ApartSurvivor extends ChangedLineSurvivor {
  readonly reasons: readonly ApartReason[];
}

/** PR-79: a survivor an entry of `lethal.accepted.json` accepts, with the entry's reason. */
export interface AcceptedSurvivor extends ChangedLineSurvivor {
  readonly reason: string;
}

export interface ChangedLineSurvivors {
  readonly counted: readonly ChangedLineSurvivor[];
  /** Taken out of `counted` and `apart` by the accept list; never counted. */
  readonly accepted: readonly AcceptedSurvivor[];
  readonly apart: readonly ApartSurvivor[];
  /** Counted survivors with a covering test whose al-runner flag is unknown or unrecorded (v3 only). */
  readonly unknownFlagCount: number;
  /** R1530: how many of `counted` are marked as possibly false. They count. */
  readonly markedCount: number;
  /** R1550: how many of `counted` this run did not measure but took from earlier runs, and which; absent when none. */
  readonly reused?: string;
  /** Set when the run stopped early (quarantine or time budget): the lists are not complete. */
  readonly partial?: string;
  /** PR-381 (R1197): `notRunLine` of the run, shown under the counted survivors; absent when nothing to say. */
  readonly notRun?: string;
  /** R1530: `refusedMarkLines` of the run; empty when no test was refused. */
  readonly refusedMarks: readonly string[];
  /** PR-479: `CLIENT_NO_COVERAGE_TEXT`, set on a bcdev-client report: its survivors may be mutants no test reached. */
  readonly clientNoCoverage?: string;
  /** R1568: `judgedOnLine` of the accept list; absent when it has nothing to say. */
  readonly judgedOn?: string;
}

// Only `validity` is required: `exitCodeForReport` is also called with a bare validity in tests, and a
// report that is line-narrowed but lacks `mutants` has no survivors to list.
export type ReportView = {
  readonly validity: { readonly caveats: readonly string[] };
} & Partial<
  Pick<
    SessionReport,
    | "backend"
    | "coverageMode"
    | "mutants"
    | "testMethods"
    | "coverageOffFiles"
    | "restrictiveDefault"
    | "resumedFrom"
    | "quarantined"
    | "notRunAtBaseline"
    | "failedAtBaseline"
    | "stalePartRefused"
    | "survivorsBesideUnrunTests"
    | "testsOnly"
    | "changedTests"
    | "acceptList"
    | "sourceSha256"
  >
>;

const byFileLineCode = (a: ChangedLineSurvivor, b: ChangedLineSurvivor): number =>
  a.file.localeCompare(b.file) ||
  a.line - b.line ||
  a.batchIndex - b.batchIndex ||
  a.mutantCode.localeCompare(b.mutantCode);

/**
 * `undefined` when the run was not line-narrowed. Otherwise every `survived` mutant, split into
 * `counted` and `apart`. Only an al-runner-v3 report (its own `backend` field) can put a survivor
 * apart; on any other backend `apart` is empty. PR-79: a survivor in `accept.accepted` is listed
 * under `accepted` instead, whatever else it is. Equivalence marks never take a survivor out.
 */
export function changedLineSurvivors(
  report: ReportView,
  accept?: Pick<AcceptResult, "accepted">,
): ChangedLineSurvivors | undefined {
  if (!report.validity.caveats.includes("line-narrowed")) return undefined;
  const v3 = report.backend === "al-runner-v3";
  const flagged = new Set<string>();
  const unknown = new Set<string>();
  for (const t of report.testMethods ?? []) {
    if (t.baselineFlagged === true) flagged.add(t.name);
    if (t.baselineFlaggedUnknown === true) unknown.add(t.name);
  }
  // The rule for the summary line: a covering test is "unknown" when it is marked
  // baselineFlaggedUnknown, or, on a RESUMED report (`resumedFrom` present, which records no flags),
  // when it is not marked baselineFlagged. A fresh run without either mark is truly unflagged.
  const resumed = report.resumedFrom !== undefined;
  const isUnknown = (t: string) => unknown.has(t) || (resumed && !flagged.has(t));
  const coverageOff = new Set(report.coverageOffFiles ?? []);
  const restrictive = new Set(report.restrictiveDefault?.survivors ?? []);

  const reasonsOf = (m: MutantOutcome): ApartReason[] => {
    if (!v3) return [];
    const reasons: ApartReason[] = [];
    if (m.coveringTests.some((t) => flagged.has(t))) reasons.push("baselineFlagged");
    if (coverageOff.has(m.file)) reasons.push("coverageOff");
    if (restrictive.has(mutantRef(m.batchIndex, m.mutantCode))) reasons.push("restrictiveDefault");
    return reasons;
  };

  const counted: ChangedLineSurvivor[] = [];
  const apart: ApartSurvivor[] = [];
  const accepted: AcceptedSurvivor[] = [];
  let unknownFlagCount = 0;
  let markedCount = 0;
  const reused: MutantOutcome[] = [];
  for (const m of report.mutants ?? []) {
    if (!SURVIVING_VERDICTS.has(m.verdict)) continue;
    const row = {
      batchIndex: m.batchIndex,
      mutantCode: m.mutantCode,
      file: m.file,
      line: m.line,
      operatorName: m.operatorName,
      procedureName: m.procedureName,
      ...(m.ranNothing === true ? { ranNothing: true as const } : {}),
    };
    const reason = accept?.accepted.get(mutantRef(m.batchIndex, m.mutantCode));
    if (reason !== undefined) {
      accepted.push({ ...row, reason });
      continue;
    }
    const reasons = reasonsOf(m);
    if (reasons.length === 0) {
      counted.push(row);
      if (v3 && m.coveringTests.some(isUnknown)) unknownFlagCount++;
      if (survivorMark(m) !== undefined) markedCount++;
      if (m.carried === true || m.verdict === "known-survivor") reused.push(m);
    } else apart.push({ ...row, reasons });
  }
  const stopped =
    report.quarantined !== undefined
      ? "the run was quarantined"
      : report.validity.caveats.includes("time-budget-reached")
        ? "the run was stopped by its time budget"
        : undefined;
  const notRun =
    report.backend !== undefined ? notRunLine({ ...report, backend: report.backend }) : undefined;
  const judgedOn =
    report.acceptList !== undefined
      ? judgedOnLine(ACCEPT_LIST_FILENAME, report.acceptList.judgedOn, report.sourceSha256)
      : undefined;
  return {
    counted: counted.sort(byFileLineCode),
    accepted: accepted.sort(byFileLineCode),
    apart: apart.sort(byFileLineCode),
    unknownFlagCount,
    markedCount,
    ...(reused.length > 0 ? { reused: reusedLine(reused) } : {}),
    refusedMarks:
      report.backend !== undefined ? refusedMarkLines({ ...report, backend: report.backend }) : [],
    ...(stopped !== undefined ? { partial: stopped } : {}),
    ...(notRun !== undefined ? { notRun } : {}),
    // PR-511: not on a run with client coverage on, where a survivor ran against its covering codeunits.
    ...(report.backend === BCDEV_CLIENT && !isClientFencedMode(report.coverageMode)
      ? { clientNoCoverage: CLIENT_NO_COVERAGE_TEXT }
      : {}),
    ...(judgedOn !== undefined ? { judgedOn } : {}),
  };
}

/** R1550: "<n> of them were not measured in this run but taken from an earlier one: 2 from run 3 (2026-12-29)". */
function reusedLine(rows: readonly MutantOutcome[]): string {
  const byRun = new Map<string, number>();
  const order = (m: MutantOutcome) => m.measuredIn?.runId ?? Number.MAX_SAFE_INTEGER; // not known: last
  for (const { measuredIn } of [...rows].sort((a, b) => order(a) - order(b))) {
    const run =
      measuredIn === undefined
        ? "a run that is not known"
        : `run ${measuredIn.runId} (${measuredIn.startedAt.slice(0, 10)})`;
    byRun.set(run, (byRun.get(run) ?? 0) + 1);
  }
  const from = [...byRun].map(([run, n]) => `${n} from ${run}`).join(", ");
  return `${rows.length} of them were not measured in this run but taken from an earlier one: ${from}. They are counted`;
}

/**
 * The console section; call only with a defined result. PR-79: with the run's accept result it also
 * lists the accepted survivors, one line per entry that is not accepted, and a ready entry under
 * each counted survivor.
 */
export function renderChangedLineSurvivors(s: ChangedLineSurvivors, accept?: AcceptResult): string {
  const row = (m: ChangedLineSurvivor) =>
    `  ${mutantRef(m.batchIndex, m.mutantCode)} ${m.file}:${m.line} ${m.operatorName} ${m.procedureName}${m.ranNothing === true ? `  (${RAN_NOTHING_TEXT})` : ""}`;
  const head =
    s.partial !== undefined
      ? `SURVIVORS ON THE CHANGED LINES (partial: ${s.partial}; the counts are not a full list)`
      : "SURVIVORS ON THE CHANGED LINES";
  const lines = ["", head, `counted: ${s.counted.length}`];
  if (s.markedCount > 0) {
    lines.push(
      `${s.markedCount} of them are marked as possibly false: they are counted, so check them on BC (R1530)`,
    );
  }
  if (s.reused !== undefined) lines.push(s.reused);
  // These sentences count the whole run's survivors, not only the counted ones above.
  if (s.notRun !== undefined) lines.push(`of the whole run: ${s.notRun}`);
  for (const l of s.refusedMarks) lines.push(`of the whole run: ${l}`);
  if (s.clientNoCoverage !== undefined) lines.push(s.clientNoCoverage);
  for (const m of s.counted) {
    lines.push(row(m));
    const ready = accept?.ready.get(mutantRef(m.batchIndex, m.mutantCode));
    if (ready === undefined) continue;
    lines.push(
      "entry" in ready
        ? `    to accept it, add to ${ACCEPT_LIST_FILENAME} "accepted" (write the reason): ${JSON.stringify(ready.entry)}`
        : `    ${ready.cannot}`,
    );
  }
  if (accept !== undefined && s.counted.length > 0 && !accept.fileFound) {
    lines.push(`no ${ACCEPT_LIST_FILENAME} at ${accept.path}`);
  }
  if (s.accepted.length > 0) {
    lines.push(`accepted (never counted): ${s.accepted.length}`);
    for (const m of s.accepted) lines.push(`${row(m)}  accepted: ${m.reason}`);
  }
  for (const l of accept?.entryLines ?? []) lines.push(l);
  if (s.judgedOn !== undefined) lines.push(s.judgedOn);
  if (s.unknownFlagCount > 0) {
    lines.push(
      `${s.unknownFlagCount} survivor(s) on the changed lines have a covering test whose al-runner flag is unknown or not recorded (R1215, upstream #7954): they are counted.`,
    );
  }
  lines.push(`listed apart (al-runner-v3 caveat, never fails): ${s.apart.length}`);
  for (const m of s.apart) lines.push(`${row(m)}  [${m.reasons.join(", ")}]`);
  return lines.join("\n");
}
