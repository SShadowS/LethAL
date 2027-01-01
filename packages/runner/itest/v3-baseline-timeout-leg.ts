/**
 * Leg BT (R1591): a test that reaches the time limit at baseline is left out, and the run goes on. Two sessions on one store:
 * a full run, then a resume that takes the stored baseline and measures four mutants again. The leg WRITES the app into its
 * scratch folder, as leg TS does. Every row here was derived by hand before the first run. No baseline file: the table pins
 * every row. Unlike SA, TC, TS and CT it needs no test that al-runner refuses, so it never reads "no subject".
 */
import { AlRunnerV3EntriesRefusedError } from "../src/al-runner-v3-entries";
import type { RunEvent } from "../src/events";
import type { SessionReport } from "../src/report";
import { ResumeBaselineDriftError, ResumeNoGreenBaselineError } from "../src/resume-baseline-drift";
import { differences } from "./v3-changed-tests-leg";

export const V3_BT_LEG = "BT";
export const BT_IDS = { selectorId: 76649, controlId: 76648, tableId: 76647 } as const;
export const BT_SESSIONS = ["BT-full", "BT-resume"] as const;
export type BtSession = (typeof BT_SESSIONS)[number];
/** The baseline's limit. A and C took 0 ms of their own on a cold al-runner (2026-12-31), B never ends. */
export const BT_LIMIT_MS = 5_000;
/** The endless test, as al-runner names it and as the report does. */
export const BT_ENDLESS = "Codeunit76650.B";
const ENDLESS_IN_REPORT = "Timeout Tests.B";

const TARGET = {
  id: "3f8a1c6d-94b7-4e25-8d02-b6e5a7f1c930",
  name: "LethAL Timeout Target",
  publisher: "LethAL",
  version: "1.0.0.0",
} as const;
/** No `platform`, for leg TS's reason (R904). */
const COMMON = { runtime: "17.0" } as const;

export const BT_FILES: Readonly<Record<string, string>> = {
  "target/app.json": `${JSON.stringify({ ...TARGET, ...COMMON, idRanges: [{ from: 76600, to: 76649 }] }, null, 2)}\n`,
  "target/src/TimeoutLogic.Codeunit.al": `// Leg BT (R1591). No loop here, so no mutant can hang. Invented.
codeunit 76600 "Timeout Logic"
{
    procedure AtStart(X: Integer): Integer
    begin
        if X > 10 then
            exit(100);
        exit(X + 1);
    end;

    procedure Other(X: Integer): Integer
    begin
        exit(X + 5);
    end;

    procedure OnlySlow(X: Integer): Integer
    begin
        exit(X + 7);
    end;
}
`,
  "target/src/TimeoutRow.Table.al": `// Leg BT (R1591). Only the endless test inserts a row. Invented.
table 76600 "Timeout Row"
{
    fields
    {
        field(1; "No."; Integer) { }
        field(2; Amount; Integer) { }
    }
    keys
    {
        key(PK; "No.") { }
    }

    trigger OnInsert()
    begin
        Amount := "No." + 1;
    end;
}
`,
  "tests/app.json": `${JSON.stringify(
    {
      id: "a05d7e92-1b3c-4f68-9c47-e8d2f6b0a314",
      name: "LethAL Timeout Tests",
      publisher: "LethAL",
      version: "1.0.0.0",
      ...COMMON,
      idRanges: [{ from: 76650, to: 76699 }],
      dependencies: [TARGET],
    },
    null,
    2,
  )}\n`,
  "tests/src/TimeoutTests.Codeunit.al": `// Leg BT (R1591). B never ends, with or without a mutant: al-runner stops it at the time limit. Invented.
codeunit 76650 "Timeout Tests"
{
    Subtype = Test;

    var
        Logic: Codeunit "Timeout Logic";

    [Test]
    procedure A()
    begin
        if Logic.AtStart(1) <> 2 then
            Error('AtStart gave a wrong number');
    end;

    [Test]
    procedure B()
    var
        Row: Record "Timeout Row";
        N: Integer;
    begin
        Row."No." := 1;
        Row.Insert(true);
        while Logic.AtStart(1) + Logic.Other(1) + Logic.OnlySlow(1) > 0 do
            N := 1 - N;
    end;

    [Test]
    procedure C()
    begin
        if Logic.Other(1) <> 6 then
            Error('Other gave a wrong number');
    end;
}
`,
};

type Rows = Readonly<Record<string, string>>;
const rows = (sites: readonly string[], says: string): Rows =>
  Object.fromEntries(sites.map((s) => [s, says]));
const BY_A = [
  "5 empty-block",
  "6 condition-true",
  "8 return-value",
  "8 swap-additive",
  "8 delete-additive-right",
];
const REACHED = ["6 conditional-boundary", "7 return-value"];
/** The procedure whose verdicts the leg deletes before the resume, so that the resume sends mutants again. */
export const BT_AGAIN = "Other";
const BY_C = [
  "12 empty-block",
  "13 return-value",
  "13 swap-additive",
  "13 delete-additive-right",
] as const;
const ONLY_B = [
  "17 empty-block",
  "18 return-value",
  "18 swap-additive",
  "18 delete-additive-right",
  // The table's trigger. No line of it is a mutant's line in the codeunit.
  "15 empty-block",
  "16 remove-assignment",
];
const NOT_JUDGED = "error, not judged because of B";

/** The 17 mutants by source line and operator (without `lethal.`). */
export const BT_TABLE: Readonly<Record<BtSession, Rows>> = {
  "BT-full": {
    ...rows(BY_A, "killed by A"),
    ...rows(REACHED, "survived, reached by B"),
    ...rows(BY_C, "killed by C"),
    ...rows(ONLY_B, NOT_JUDGED),
  },
  "BT-resume": {
    ...rows(BY_A, "killed by A, carried"),
    ...rows(REACHED, "survived, reached by B, carried"),
    ...rows(BY_C, "killed by C"),
    ...rows(ONLY_B, NOT_JUDGED),
  },
};
/** Killed, survived, no-coverage, errors: the same in both sessions. */
export const BT_COUNTS = [9, 2, 0, 6] as const;

/** What the leg collects from a session's events. */
export interface BtSeen {
  /** The `baseline-timeout-left-out` messages. */
  readonly said: readonly string[];
  /** From the moment B is left out (in the resume: from the start), each request or process that holds B's codeunit. */
  readonly calls: readonly BtCall[];
  /** In the resume, every process that ran a baseline. There must be none. */
  readonly oneShots: number;
}
interface BtCall {
  readonly what: string;
  readonly wallMs: number;
  /** From here on it is slow. */
  readonly slowMs: number;
}

/**
 * Collects `BtSeen`; `slow` is called once, at the first slow call. At baseline al-runner stops a test at `BT_LIMIT_MS`, in the
 * warm-up and with mutants at `mutantStopMs`. Half of that is slow there: B would cost all of it, and a busy machine little.
 */
export function btWatch(name: BtSession, mutantStopMs: number, slow: () => void) {
  const said: string[] = [];
  const calls: BtCall[] = [];
  let oneShots = 0;
  let out = name === "BT-resume"; // it reads from the store that B is left out
  let told = false;
  const call = (what: string, wallMs: number, slowMs: number) => {
    calls.push({ what, wallMs, slowMs });
    if (wallMs < slowMs || told) return;
    told = true;
    slow();
  };
  return {
    event(e: RunEvent): void {
      if (e.type === "warning" && e.code === "baseline-timeout-left-out") {
        said.push(e.message);
        out = true;
      } else if (e.type === "serve-request-timed") {
        if (out)
          call(
            `${e.kind} request`,
            e.wallMs,
            e.kind === "baseline" ? BT_LIMIT_MS : mutantStopMs / 2,
          );
      } else if (e.type === "baseline-one-shot-timed") {
        oneShots += 1;
        if (out) call(`baseline process (${e.reason})`, e.wallMs, BT_LIMIT_MS);
      }
    },
    seen: (): BtSeen => ({ said, calls, oneShots }),
  };
}

/** The slow calls, although B was left out. */
function judgeBtCalls(name: BtSession, seen: BtSeen): readonly string[] {
  return seen.calls
    .filter((c) => c.wallMs >= c.slowMs)
    .map(
      (c) =>
        `${name}: a ${c.what} took ${(c.wallMs / 1000).toFixed(1)} s after ${BT_ENDLESS} was left out; it must take less than ${c.slowMs / 1000} s. Possible causes: al-runner still runs the left-out test and hides its row, LethAL did not send the left-out list, or the machine was busy`,
    );
}

/**
 * What a session's own error means for the leg: LethAL's words first, because they name the cause, then a slow call.
 * `undefined`: neither, so the error stays what it is (untyped it reads `infra-fail`, which blames nobody).
 */
export function judgeBtThrown(name: BtSession, e: unknown, seen: BtSeen): string | undefined {
  const named =
    e instanceof AlRunnerV3EntriesRefusedError ||
    e instanceof ResumeBaselineDriftError ||
    e instanceof ResumeNoGreenBaselineError ||
    (e instanceof Error && e.message.startsWith("--resume "));
  const said = [
    ...(named ? [`${name}: the run stopped: ${e.message}`] : []),
    ...judgeBtCalls(name, seen),
  ];
  return said.length > 0 ? said.join("; ") : undefined;
}

/** A finished session against `BT_TABLE`, its counts, its one warning, and its calls. Pure. */
export function judgeBt(
  name: BtSession,
  r: Pick<SessionReport, "mutants" | "counts" | "notRunAtBaseline">,
  seen: BtSeen,
): readonly string[] {
  const says = (m: SessionReport["mutants"][number]): string => {
    const note = m.failureNote ?? "";
    const is =
      m.verdict === "killed"
        ? `killed by ${m.killingTest}`
        : m.verdict === "survived"
          ? Bun.deepEquals(m.unjudged, { state: "reached", notRun: [ENDLESS_IN_REPORT] })
            ? "survived, reached by B"
            : `survived, unjudged ${JSON.stringify(m.unjudged)}`
          : m.verdict === "error" &&
              note.startsWith("not judged: ") &&
              note.includes(
                `that reached the time limit at baseline, without any mutant (${ENDLESS_IN_REPORT})`,
              )
            ? NOT_JUDGED
            : `${m.verdict}: ${note}`;
    return `${is}${m.carried === true ? ", carried" : ""}`;
  };
  const counts = [r.counts.killed, r.counts.survived, r.counts.noCoverage, r.counts.errors];
  const [first] = seen.said;
  const start = `${BT_ENDLESS} reached the time limit of ${BT_LIMIT_MS / 1000} s without any mutant`;
  return [
    // First: it is the cause of a slow call, when there is one.
    ...(name === "BT-full" || seen.oneShots === 0
      ? []
      : [
          `${name}: ${seen.oneShots} baseline process(es) ran, pre-committed none: the stored baseline was not reused`,
        ]),
    ...judgeBtCalls(name, seen),
    ...differences(
      name,
      r.mutants.map(
        (m) => [`${m.line} ${m.operatorName.replace("lethal.", "")}`, says(m)] as const,
      ),
      BT_TABLE[name],
    ),
    ...(Bun.deepEquals(counts, [...BT_COUNTS])
      ? []
      : [`${name}: the counts are ${counts.join(", ")}, pre-committed ${BT_COUNTS.join(", ")}`]),
    ...(Bun.deepEquals(r.notRunAtBaseline, [ENDLESS_IN_REPORT])
      ? []
      : [
          `${name}: not run at baseline: ${JSON.stringify(r.notRunAtBaseline)}, pre-committed ${ENDLESS_IN_REPORT} alone`,
        ]),
    ...(seen.said.length === 1 && first?.includes(start) === true
      ? []
      : [`${name}: the warning said ${JSON.stringify(seen.said)}, pre-committed once "${start}"`]),
    ...(seen.calls.length > 0
      ? []
      : [`${name}: no request was timed after ${BT_ENDLESS} was left out`]),
  ];
}
