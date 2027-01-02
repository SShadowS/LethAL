/**
 * Leg KP (R1429): in an answer without echoes, the entries before the first kept refusal stand, and only the rest is sent again.
 * Two sessions: echoes in every request, then the echoes dropped. The leg WRITES the app into its scratch folder, as leg TS
 * does. Every figure here was derived by hand before the first run (docs/superpowers/specs/2027-01-01-r1429-leg-kp.md). No
 * baseline file: the table and the figures pin everything.
 */
import type { V3RequestTimed } from "../src/backend";
import type { SessionReport } from "../src/report";
import { differences } from "./v3-changed-tests-leg";

export const V3_KP_LEG = "KP";
export const KP_IDS = { selectorId: 76749, controlId: 76748, tableId: 76747 } as const;
/** `KP-echo` first: it shows whether al-runner still refuses the statement. */
export const KP_SESSIONS = ["KP-echo", "KP-drop"] as const;
export type KpSession = (typeof KP_SESSIONS)[number];

const TARGET = {
  id: "9b3e6d21-58fa-4c07-a1d9-2e7c40b8f635",
  name: "LethAL Kept Target",
  publisher: "LethAL",
  version: "1.0.0.0",
} as const;
/** With `platform`, as leg SR: Company is a system table. No test is refused at baseline, so R904's stop has no reason to fire. */
const COMMON = { platform: "28.0.0.0", runtime: "17.0" } as const;

/** One procedure as every one here is: two lines of code under a condition that the tests never meet. */
const proc = (
  name: string,
  add: number,
  far = "100",
): string => `    procedure ${name}(X: Integer): Integer
    begin
        if X > 10 then
            exit(${far});
        exit(X + ${add});
    end;
`;
const WANT: Readonly<Record<string, number>> = { First: 2, Second: 3, Remote: 4, Third: 5 };
const testCodeunit = (id: number, name: string, calls: readonly string[]): string =>
  `// Leg KP (R1429). Invented.
codeunit ${id} "${name}"
{
    Subtype = Test;

    var
        Logic: Codeunit "Kept Logic";
${calls
  .map(
    (c) => `
    [Test]
    procedure ${c}Works()
    begin
        if Logic.${c}(1) <> ${WANT[c]} then
            Error('${c} gave a wrong number');
    end;
`,
  )
  .join("")}}
`;

export const KP_FILES: Readonly<Record<string, string>> = {
  "target/app.json": `${JSON.stringify({ ...TARGET, ...COMMON, idRanges: [{ from: 76700, to: 76749 }] }, null, 2)}\n`,
  "target/src/KeptLogic.Codeunit.al": `// Leg KP (R1429). A changed condition in Remote makes al-runner refuse a test. Invented.
codeunit 76700 "Kept Logic"
{
${[proc("First", 1), proc("Second", 2), proc("Remote", 3, "ReadNothing()"), proc("Third", 4)].join("\n")}
    local procedure ReadNothing(): Integer
    var
        Firm: Record Company;
    begin
        if Firm.FindSet() then;
        exit(0);
    end;
}
`,
  "tests/app.json": `${JSON.stringify(
    {
      id: "d47f0c5a-3e82-4b96-8f1c-60a9e2b7d318",
      name: "LethAL Kept Tests",
      publisher: "LethAL",
      version: "1.0.0.0",
      ...COMMON,
      idRanges: [{ from: 76750, to: 76799 }],
      dependencies: [TARGET],
    },
    null,
    2,
  )}\n`,
  "tests/src/KeptTestsA.Codeunit.al": testCodeunit(76750, "Kept Tests A", [
    "First",
    "Remote",
    "Third",
  ]),
  "tests/src/KeptTestsB.Codeunit.al": testCodeunit(76751, "Kept Tests B", ["Second"]),
  "tests/src/KeptTestsC.Codeunit.al": testCodeunit(76752, "Kept Tests C", [
    "First",
    "Second",
    "Remote",
    "Third",
  ]),
};

/** The start of the one mutant's note: the refusal as al-runner words it (`company-table-read-named`). */
const REFUSAL = "NotRun: out-of-scope: FindSet on the Company table";
const REFUSED = "error, FindSet on Company refused";
/** The one mutant that reaches `FindSet`. */
export const KP_REFUSED_SITE = "20 condition-true";
/** Its row once al-runner serves the statement: the test gets 0 and wants 4. */
const SERVED = "killed by RemoteWorks";

const at = (sites: readonly string[], says: string): Readonly<Record<string, string>> =>
  Object.fromEntries(sites.map((s) => [s, says]));
/** The five killed mutants and the two survivors of a procedure that starts on line `p`. */
const procedureRows = (p: number, name: string): Readonly<Record<string, string>> => ({
  ...at(
    [
      `${p + 1} empty-block`,
      `${p + 2} condition-true`,
      `${p + 4} return-value`,
      `${p + 4} delete-additive-right`,
      `${p + 4} swap-additive`,
    ],
    `killed by ${name}Works`,
  ),
  ...at([`${p + 2} conditional-boundary`, `${p + 3} return-value`], "survived"),
});
/** The 31 mutants by source line and operator (without `lethal.`), the same in both sessions. */
export const KP_TABLE: Readonly<Record<string, string>> = {
  ...procedureRows(4, "First"),
  ...procedureRows(11, "Second"),
  ...procedureRows(18, "Remote"),
  [KP_REFUSED_SITE]: REFUSED,
  ...procedureRows(25, "Third"),
  ...at(["35 empty-block", "36 condition-true", "36 negate-guard"], "no-coverage"),
};

/** The prefetch requests in the order they were sent, as `requestSays` words them. */
export const KP_REQUESTS: Readonly<Record<KpSession, readonly string[]>> = {
  "KP-echo": ["24", "60"],
  // 20 mutants, two entries each: the refused one is the eighth, so 14 entries stand. 13 go again, each with its echo.
  "KP-drop": ["16", "40 after-refusal at 14", "39 again after-refusal"],
};
const ZERO = {
  keptParts: 0,
  keptPartEntries: 0,
  discardedEntries: 0,
  echoFallbacksKept: 0,
  echoFallbacksCut: 0,
  echoFallbacksBatch: 0,
  keptDrifts: 0,
  echoMismatches: 0,
  resourcesHashMismatches: 0,
  // R1604: every answer after the refusal holds a row to compare, so none is sent again on a fresh daemon.
  unprovenAlone: 0,
  unprovenFirst: 0,
  unprovenBaseline: 0,
  unprovenOther: 0,
  unprovenAgain: 0,
  keptCuts: 0,
  // R1609: the only refusal is one the daemon is kept for, so no thrown-away answer closes it, nor is a warm-up sent twice.
  discardedUnkept: 0,
  warmupsDiscardedUnkept: 0,
} as const;
/** The baseline's daemon and the mutants' one. */
const DAEMONS = 2;
/** The answers compared after a kept refusal: the live one, and in `KP-drop` also the 39 entries sent again. */
const CHECKED: Readonly<Record<KpSession, number>> = { "KP-echo": 1, "KP-drop": 2 };
/**
 * R1072: the rows behind the refusal in its own answer, the same in both sessions: in `KP-drop` the answer that stands in part
 * is not counted, and the entries sent again begin with the refused mutant. Comparable are the tests before the first
 * covering one: 2 in the refused mutant's entry for C, 3 for each of the 5 later mutants of Remote, 5 for each of Third's 7.
 */
const BEHIND = {
  behindAnswers: 1,
  behindUnproven: 0,
  behindCompared: 2 + 5 * 3 + 7 * 5,
  behindOther: 1 + 5 * 2 + 7 * 2,
  behindDiffer: 0,
} as const;
/** Without `entriesSent`, which also counts the kills' checks, and `armedRequests` and `BEHIND` (`want` below). */
const KP_STATS: Readonly<Record<KpSession, Readonly<Record<keyof typeof ZERO, number>>>> = {
  "KP-echo": ZERO,
  "KP-drop": { ...ZERO, keptParts: 1, keptPartEntries: 14, discardedEntries: 26 },
};
/** Entries sent for the warm-up (4) and the prefetch; an entry thrown away is not counted. */
const SENT: Readonly<Record<KpSession, number>> = {
  "KP-echo": 4 + 24 + 60,
  "KP-drop": 4 + 16 + 14 + 39,
};

/** One stored test row. `mutant` null: a baseline row or the check of a kill without a mutant. */
export interface KpRow {
  readonly mutant: string | null;
  readonly codeunit: number;
  readonly method: string;
  readonly outcome: string;
  readonly message: string | null;
}
/** What the leg collects from a session. */
export interface KpSeen {
  readonly report: Pick<SessionReport, "mutants">;
  readonly rows: readonly KpRow[];
  readonly requests: readonly V3RequestTimed[];
  readonly stats: Readonly<
    Record<
      keyof typeof ZERO | keyof typeof BEHIND | "entriesSent" | "armedRequests" | "daemons",
      number
    >
  >;
}

const requestSays = (q: V3RequestTimed): string =>
  [
    q.entries,
    ...(q.discarded !== undefined ? [`${q.discarded} at ${q.firstRefusedEntry}`] : []),
    ...(q.resend !== undefined ? [`again ${q.resend}`] : []),
  ].join(" ");

function judge(name: KpSession, seen: KpSeen, table: typeof KP_TABLE): readonly string[] {
  const says = (m: SessionReport["mutants"][number]): string =>
    m.verdict === "killed"
      ? `killed by ${m.killingTest}`
      : m.verdict === "error"
        ? m.failureNote?.startsWith(REFUSAL) === true
          ? REFUSED
          : `error: ${m.failureNote}`
        : m.verdict;
  const wanted = Object.values(table);
  const kills = wanted.filter((s) => s.startsWith("killed")).length;
  const refused = wanted.filter((s) => s === REFUSED).length;
  const want = {
    // 8 baseline rows; each kill's check without a mutant, its kill and its reproduction; the refused mutant in A and C; the
    // survivors: First's two in all of A and C (7 rows each), the other six in two tests each.
    rows: 8 + 3 * kills + 2 * refused + 26,
    // A kill's check is 4 entries: without the mutant and with it, each with an echo.
    entriesSent: SENT[name] + 4 * kills,
    // No refusal, nothing to check (the lost subject).
    armedRequests: refused > 0 ? CHECKED[name] : 0,
  };
  const requests = seen.requests.filter((q) => q.kind === "prefetch").map(requestSays);
  const none = { behindAnswers: 0, behindUnproven: 0, behindCompared: 0, behindOther: 0 };
  const stats = {
    ...KP_STATS[name],
    ...BEHIND,
    ...(refused > 0 ? {} : none), // nor a row behind one
    entriesSent: want.entriesSent,
    armedRequests: want.armedRequests,
    daemons: DAEMONS,
  };
  return [
    ...differences(
      name,
      seen.report.mutants.map(
        (m) => [`${m.line} ${m.operatorName.replace("lethal.", "")}`, says(m)] as const,
      ),
      table,
    ),
    ...(seen.rows.length === want.rows
      ? []
      : [`${name}: ${seen.rows.length} stored test rows, pre-committed ${want.rows}`]),
    ...(Bun.deepEquals(requests, [...KP_REQUESTS[name]])
      ? []
      : [
          `${name}: the prefetch requests are ${JSON.stringify(requests)}, pre-committed ${JSON.stringify(KP_REQUESTS[name])}`,
        ]),
    ...(Object.keys(stats) as (keyof typeof stats)[])
      .filter((k) => seen.stats[k] !== stats[k])
      .map((k) => `${name}: ${k} ${seen.stats[k]}, pre-committed ${stats[k]}`),
  ];
}

/** A finished session against its table, its rows' number, its prefetch requests and its counters. Pure. */
export const judgeKp = (name: KpSession, seen: KpSeen): readonly string[] =>
  judge(name, seen, KP_TABLE);

/**
 * Why `KP-echo` has no subject on this build, or `undefined`. Only when the refused mutant is now killed by its own test and
 * EVERYTHING else is as pinned: any other difference is a failure, a refusal with another text included.
 */
export function kpLostSubject(seen: KpSeen): string | undefined {
  return judge("KP-echo", seen, { ...KP_TABLE, [KP_REFUSED_SITE]: SERVED }).length > 0
    ? undefined
    : "KP: this build serves FindSet on the Company table, which it must refuse under a mutant: the leg has no subject. Give ReadNothing another statement whose refusal LethAL keeps the daemon for (V3_SERVE_SAFE_REFUSALS), and pre-commit its text (R1429, R1522)";
}

/** The stored rows of the two sessions, one for one. An empty set fails in `judgeKp`, by its number. Pure. */
export function judgeKpRows(echo: readonly KpRow[], drop: readonly KpRow[]): readonly string[] {
  // A failed test's message names the staged app's version, which is new in every run.
  const keys = (rows: readonly KpRow[]) =>
    rows.map((r) => JSON.stringify(r).replace(/version \d+(\.\d+){3}/g, "version <staged>")).sort();
  const [a, b] = [keys(echo), keys(drop)];
  if (Bun.deepEquals(a, b)) return [];
  const i = a.findIndex((k, n) => k !== b[n]);
  const n = i < 0 ? a.length : i;
  return [
    `KP: the stored test rows differ: first ${a[n] ?? "none"} with echoes, ${b[n] ?? "none"} without`,
  ];
}
