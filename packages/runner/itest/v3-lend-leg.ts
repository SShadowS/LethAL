/**
 * Leg SR's lending sessions: a stopped run and its resume (R1505), and `--skip-known-survivors` between two al-runner v3
 * runs (R474, R896, R1523). Seven sessions on two stores, over an app the leg WRITES into its scratch folder, so there is no
 * `fixtures/` project. Every figure was derived by hand from the sources below, before the first run: `docs/gates/alrunner-v3.md`,
 * leg SR, "Seven sessions that lend". No baseline file: the table here pins every row.
 */
import { SR_FILES, SR_KILLER } from "./alrunner-v3-legs";

/** Store 1 (isolation `auto`): SR-stop, SR-resume, SR-auto. Store 2 (isolation `test`): the four others. In run order. */
export const LEND_SESSIONS = [
  "SR-stop",
  "SR-resume",
  "SR-auto",
  "SR-lend1",
  "SR-lend2",
  "SR-lend3",
  "SR-lend4",
] as const;
export type LendSession = (typeof LEND_SESSIONS)[number];

/** Batch 0 is `Shaped Calc` (4 guards), batch 1 is `Step Calc` (14): the stop after batch 0 leaves batch 1 not run. */
export const LEND_GUARD_CAP = 14;
/** SR-stop calls the session's stop at this many scored mutants: a count, never a time. */
export const LEND_STOP_AFTER = 4;

const STEP_PATH = "target/src/StepCalc.Codeunit.al";
const stepCalc = (
  edited: string,
) => `// R1505 (leg SR, the lending sessions): two procedures of the same shape. Invented.
codeunit 76201 "Step Calc"
{
    procedure Kept(X: Integer): Integer
    begin
        if X > 10 then
            exit(100);
        exit(X + 1);
    end;

    procedure Edited(X: Integer): Integer
    begin
        if X > 10 then
            exit(${edited});
        exit(X + 1);
    end;
}
`;
const STEP_FILES: Readonly<Record<string, string>> = {
  [STEP_PATH]: stepCalc("200"),
  "tests/src/StepTests.Codeunit.al": `// R1505 (leg SR): each test takes the short way once and never the branch above 10. Invented.
codeunit 76251 "Step Tests"
{
    Subtype = Test;
    TestPermissions = Disabled;

    [Test]
    procedure KeptAddsOne()
    var
        Calc: Codeunit "Step Calc";
    begin
        if Calc.Kept(1) <> 2 then
            Error('Kept gave a wrong number');
    end;

    [Test]
    procedure EditedAddsOne()
    var
        Calc: Codeunit "Step Calc";
    begin
        if Calc.Edited(1) <> 2 then
            Error('Edited gave a wrong number');
    end;
}
`,
};
/** Store 1's app: SR's Initialize pair and `Step Calc`. */
export const RESUME_FILES: Readonly<Record<string, string>> = { ...SR_FILES, ...STEP_FILES };
/** Store 2's app: `Step Calc` alone, in SR's two projects. */
export const LEND_FILES: Readonly<Record<string, string>> = {
  ...Object.fromEntries(Object.entries(SR_FILES).filter(([path]) => path.endsWith("app.json"))),
  ...STEP_FILES,
};
/** SR-edit's and SR-lend4's edit: another number in a branch that no test takes, so the sites and the true verdicts stay. */
export const LEND_EDIT: Readonly<Record<string, string>> = { [STEP_PATH]: stepCalc("300") };

/**
 * R1565: SR-edit resumes the stopped run after `LEND_EDIT`, on store 1. It must be refused by name and make no run; SR-resume then
 * resumes the same run with the edit undone. It gives no report, so it is not one of `LEND_SESSIONS`.
 */
export const LEND_EDIT_SESSION = "SR-edit";
/** SR-edit's own answer, or what is wrong with it. `runs`: the store's highest run id after it. Pure. */
export function judgeLendEdit(message: string | undefined, runs: number): readonly string[] {
  const want =
    "--resume: run 1 was measured on another version of the app. src/StepCalc.Codeunit.al (changed). To keep its verdicts, undo that and resume again.";
  return [
    ...(message?.startsWith(want) === true
      ? []
      : [
          `${LEND_EDIT_SESSION}: the resume said ${JSON.stringify(message ?? "nothing: it was not refused")}, pre-committed ${JSON.stringify(want)}`,
        ]),
    ...(runs === 1
      ? []
      : [`${LEND_EDIT_SESSION}: the store's last run is ${runs}, pre-committed 1 (SR-stop's)`]),
  ];
}
/** The edit undone. */
export const LEND_UNDO: Readonly<Record<string, string>> = { [STEP_PATH]: stepCalc("200") };

/** Pre-committed: `srSourcesSha256` over `RESUME_FILES`, `LEND_FILES` and `LEND_EDIT`. */
export const LEND_SOURCES_SHA256 = {
  resume: "ae989fc248c39a98d9efad448cccfcb9fb374e12694a98bcc09272161148dbfb",
  lend: "47e54cd61817833f20261f4a0538e7d373c690943a9199279bbe39cee67eb4d4",
  edit: "f8e0350d53d71cae33c9826531332c87e14672818aa5d0e66ab700327a7545c4",
} as const;

export interface LendReport {
  readonly mutants: readonly {
    readonly file: string;
    readonly line: number;
    readonly operatorName: string;
    readonly verdict: string;
    readonly killingTest?: string;
    readonly carried?: boolean;
    readonly coveringTests?: readonly string[];
    readonly shapedRecheck?: unknown;
  }[];
  readonly shapedRecheck?: {
    readonly targets: number;
    readonly killed: number;
    readonly skipped?: string;
  };
  readonly resumedFrom?: { readonly runId: number; readonly carriedMutants: number };
  /** `carriedMutants` here counts the rows the resume took over, also those the recheck then killed (R1505). */
  readonly costlyTests?: { readonly carriedMutants: number };
  readonly validity: { readonly caveats: readonly string[] };
}

type Row = readonly [site: string, answer: string];
const shaped = (answer: string): readonly Row[] =>
  [
    "8 lethal.empty-block",
    "9 lethal.remove-assignment",
    "9 lethal.shift-integer",
    "10 lethal.return-value",
  ].map((s) => [`ShapedCalc:${s}`, answer]);
/** One procedure of `Step Calc` whose `begin` stands on `line`. `survivor`: the answer of the two that no test can kill. */
const step = (
  line: number,
  test: string,
  survivor: "survived" | "known-survivor",
): readonly Row[] =>
  (
    [
      [0, "empty-block", true],
      [1, "condition-true", true],
      [1, "conditional-boundary", false],
      [2, "return-value", false],
      [3, "return-value", true],
      [3, "swap-additive", true],
      [3, "delete-additive-right", true],
    ] as const
  ).map(([at, op, dies]) => [
    `StepCalc:${line + at} lethal.${op}`,
    dies ? `killed by ${test}` : survivor,
  ]);
const kept = (s: "survived" | "known-survivor" = "survived") => step(5, "KeptAddsOne", s);
const edited = (s: "survived" | "known-survivor" = "survived") => step(12, "EditedAddsOne", s);

interface LendTable {
  readonly rows: readonly Row[];
  /** The nested recheck's targets and kills; `skipped`: the session was stopped before it. Absent: no recheck in the report. */
  readonly recheck?: { readonly targets: number; readonly killed: number; readonly skipped?: true };
  readonly stopped?: true;
  readonly resumed?: true;
  /** A warning's code and a part of its text. The SET of codes is pinned in `GATE_WARNINGS`. */
  readonly says?: readonly [code: string, text: string];
}

export const LEND_TABLE: Readonly<Record<LendSession, LendTable>> = {
  "SR-stop": {
    rows: shaped("survived"),
    recheck: { targets: 0, killed: 0, skipped: true },
    stopped: true,
  },
  "SR-resume": {
    rows: [...shaped(`killed by ${SR_KILLER} in the recheck`), ...kept(), ...edited()],
    recheck: { targets: 4, killed: 4 },
    resumed: true,
  },
  "SR-auto": {
    rows: [...shaped("survived"), ...kept(), ...edited()],
    says: ["history-backend-build-changed", "(R896)"],
  },
  "SR-lend1": { rows: [...kept(), ...edited()] },
  "SR-lend2": { rows: [...kept("known-survivor"), ...edited("known-survivor")] },
  "SR-lend3": {
    rows: [...kept(), ...edited()],
    says: ["history-backend-build-changed", "did not record which LethAL made it"],
  },
  "SR-lend4": {
    rows: [...kept("known-survivor"), ...edited()],
    // `Edited`'s conditional-boundary: the same key, another procedure. The other survivor has a new key, so it matches nothing.
    says: ["carry-refused-renumbered", "[lethal] 1 mutant(s) matched"],
  },
};

/**
 * What a row says about its mutant. A carried row is another answer than a measured one, and so is a measured row that names no
 * covering test: v3 charges a packed mutant 0 ms, so a duration cannot show that the mutant ran.
 */
function answerOf(m: LendReport["mutants"][number]): string {
  const parts = [m.verdict];
  if (m.killingTest !== undefined) parts.push(`by ${m.killingTest}`);
  if (m.shapedRecheck !== undefined) parts.push("in the recheck");
  if (m.carried === true) parts.push("(carried)");
  if (m.verdict !== "known-survivor" && (m.coveringTests ?? []).length === 0)
    parts.push("(no covering test)");
  return parts.join(" ");
}

/**
 * The contract probes of one session, read from its printed lines. `share`: SR-stop runs one fresh and the other six read its result;
 * else every one is fresh. SR-resume has two, its own and the nested recheck's. Pure.
 */
export function judgeLendProbes(
  name: LendSession,
  lines: readonly string[],
  share: boolean,
): readonly string[] {
  const count = (text: string) =>
    lines.filter((l) => l.startsWith("[lethal] al-runner-v3 contract probe") && l.includes(text))
      .length;
  const got = { fresh: count("probe ran fresh"), read: count("probe from cache") };
  const all = name === "SR-resume" ? 2 : 1;
  const want = share && name !== "SR-stop" ? { fresh: 0, read: all } : { fresh: all, read: 0 };
  return got.fresh === want.fresh && got.read === want.read
    ? []
    : [
        `${name}: contract probes ${JSON.stringify(got)}, pre-committed ${JSON.stringify(want)} (R762)`,
      ];
}

/** Every difference between a session and `LEND_TABLE`, each starting with the session's name. Pure. */
export function judgeLendSession(
  name: LendSession,
  r: LendReport,
  warnings: Readonly<Record<string, string>>,
): readonly string[] {
  const t = LEND_TABLE[name];
  const fails: string[] = [];
  const want = new Map(t.rows);
  const seen = new Set<string>();
  for (const m of r.mutants) {
    const site = `${(m.file.split("/").at(-1) ?? m.file).split(".")[0]}:${m.line} ${m.operatorName}`;
    const expected = want.get(site) ?? "not in the table";
    if (seen.has(site)) fails.push(`${name}: ${site} stands twice in the report`);
    seen.add(site);
    const got = answerOf(m);
    if (got !== expected) fails.push(`${name}: ${site} is "${got}", pre-committed "${expected}"`);
  }
  for (const [site, answer] of want)
    if (!seen.has(site)) fails.push(`${name}: ${site} is missing, pre-committed "${answer}"`);
  const s = r.shapedRecheck;
  if (
    (s === undefined) !== (t.recheck === undefined) ||
    s?.targets !== t.recheck?.targets ||
    s?.killed !== t.recheck?.killed ||
    (s?.skipped !== undefined) !== (t.recheck?.skipped === true)
  )
    fails.push(
      `${name}: shapedRecheck is ${JSON.stringify(s ?? null)}, pre-committed ${JSON.stringify(t.recheck ?? null)}`,
    );
  if (r.validity.caveats.includes("time-budget-reached") !== (t.stopped === true))
    fails.push(
      `${name}: the caveats are ${JSON.stringify(r.validity.caveats)}, pre-committed ${t.stopped === true ? "with" : "without"} time-budget-reached`,
    );
  if (
    (r.resumedFrom !== undefined) !== (t.resumed === true) ||
    (r.resumedFrom?.carriedMutants ?? 0) !== 0
  )
    fails.push(
      `${name}: resumedFrom is ${JSON.stringify(r.resumedFrom ?? null)}, pre-committed ${t.resumed === true ? "a run, with 0 carried mutants" : "none"}`,
    );
  // Without this a resume that took over nothing passes: the 4 survive again in its own main pass, and the recheck kills them.
  const tookOver = r.costlyTests?.carriedMutants;
  const wantOver = t.resumed === true ? LEND_STOP_AFTER : 0;
  if (tookOver !== wantOver)
    fails.push(
      `${name}: ${tookOver ?? "an unknown number of"} row(s) taken over from the stopped run, pre-committed ${wantOver}`,
    );
  if (t.says !== undefined) {
    const [code, text] = t.says;
    if (!(warnings[code] ?? "").includes(text))
      fails.push(
        `${name}: warning ${code} is "${warnings[code] ?? "absent"}", pre-committed with "${text}"`,
      );
  }
  return fails;
}
