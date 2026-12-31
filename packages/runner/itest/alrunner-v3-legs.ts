/**
 * R654 S2: the pure leg lists and judges of `itest:alrunner-v3`'s new legs. Pure on purpose: no IO
 * and no `src` import except `V3_SERVE_SAFE_REFUSALS` (R804, a constant table), so `scripts/agentflow`
 * can import the leg list (as it does `alrunner-legs.ts`).
 *
 * Plan `docs/superpowers/plans/2026-10-22-r654-retire-dotnet-alrunner.md` §S2; pre-commitment
 * `docs/superpowers/specs/2026-10-22-r654-v3-gate-legs-precommitment.md` (43115c78).
 *
 * K (the CLI's own defaults) is OUT of the update gate's `V3_GATE_LEGS` by the orchestrator's
 * ruling, because the CLI's v3 config has no `candidate` key and a CLI-built backend refuses every
 * ungated build. Two conditions keep that honest:
 * 1. on a candidate build K is skipped with `V3_K_CANDIDATE_SKIP` in the itest's leg summary, never
 *    silently;
 * 2. on a gated build K that is anything but a pass (a skip included) FAILS the itest
 *    (`v3ItestFailures`), so K can never become an always-skipped leg.
 */

import { createHash } from "node:crypto"; // PR-537: SR's source pin (no IO)
import { type ServerSpawnFn, V3_SERVE_SAFE_REFUSALS } from "../src/al-runner-server"; // R804: the one commit-refusal regex (a constant; no IO at import)
import { CT_REFUSED_TEST, CT_SESSIONS, V3_CT_LEG } from "./v3-changed-tests-leg"; // pure too
import { SA_STOPPED_TEST, V3_SA_LEG } from "./v3-stopped-alone-leg"; // R1530: pure too
import { V3_TS_LEG } from "./v3-two-steps-leg"; // PR-906: pure too

export const V3_K_LEG = "K";
/** Condition 1: K's leg-summary value on a candidate build. */
export const V3_K_CANDIDATE_SKIP = "skipped (candidate build)";

/**
 * R722: N1's dotted test name (`Dot.Step`) under serve-entries. A leg of the update gate
 * (`V3_GATE_LEGS`), so a build that fixes #5798 reads `held` there, never silence. alpha.2 has no
 * serve-entries path: `V3_NO_SERVE_ENTRIES` names it, and its refusal of `entries` is `pass`.
 */
export const V3_N1E_LEG = "N1E";

/** R763: N1's project without `Dot.Step`, one-shot then serve-entries (`legN1S`); in `V3_GATE_LEGS`. */
export const V3_N1S_LEG = "N1S";

/**
 * R784: the serve order probe. One daemon, nine requests (five, then R804's four commit requests),
 * Writer, CommitWriter and Reader codeunits; every Reader
 * entry must read the defaults (no state carried over from a Writer entry, within or across requests).
 * R778's kill-pair batching rests on that. In `V3_GATE_LEGS`.
 */
export const V3_O1_LEG = "O1";

/**
 * R857: does `runSelectedOnly` really run a test alone? A build that accepted the field and ignored
 * it would still give one row per entry, so `--isolate-tests` would read clean while state leaked.
 * Raw requests on one daemon: a whole-codeunit entry, the control that shows the probe can see a
 * leak, then each test as its own entry. The codeunit is `ISO_PROBE_AL`, added to a scratch copy of
 * `fixtures/sandbox-order-tests`, as a fixture file would move R-307's golden list. Not in
 * `V3_GATE_LEGS`, so a build gated before this leg stays gated; every gate runs it from now on.
 */
export const V3_ISO_LEG = "ISO";
export const ISO_CODEUNIT = 77056;
const ISO_SET_DATE = "2020-03-15";

/** A writer and a reader in ONE codeunit, unlike the Writer and Reader of `OrderProbe.al`. */
export const ISO_PROBE_AL = `codeunit ${ISO_CODEUNIT} "Order Isolate Probe"
{
    Subtype = Test;

    [Test]
    procedure W1SetDate()
    begin
        WorkDate(20200315D);
    end;

    [Test]
    procedure R2ReadDate()
    begin
        Error('ISODATE=%1', Format(WorkDate(), 0, 9));
    end;
}
`;

/** Why leg ISO's readings are not the measured ones, or `undefined`. */
export function judgeIsolateProbe(
  whole: readonly { readonly name?: string; readonly message?: string }[],
  alone: readonly { readonly name?: string; readonly message?: string }[],
): string | undefined {
  const read = (rows: typeof whole) =>
    rows.filter((r) => r.name === `Codeunit${ISO_CODEUNIT}.R2ReadDate`).map((r) => r.message ?? "");
  const [w, a] = [read(whole), read(alone)];
  if (w.length !== 1 || a.length !== 1) {
    return `ISO: reader rows whole ${w.length}, alone ${a.length}; one each was pre-committed`;
  }
  if (!w[0]?.includes(`ISODATE=${ISO_SET_DATE}`)) {
    return `ISO: the whole-codeunit control no longer leaks (${w[0]}), so the probe proves nothing`;
  }
  if (!a[0]?.startsWith("ISODATE=") || a[0].includes(ISO_SET_DATE)) {
    return `ISO: a test run alone read the writer's date or nothing (${a[0]}), so --isolate-tests does not isolate`;
  }
  return undefined;
}

/** O1's Reader codeunit (`fixtures/sandbox-order-tests`). */
export const O1_READER_CODEUNIT = 77051;
/** O1's Writer codeunit. */
export const O1_WRITER_CODEUNIT = 77052;

/** The seven kinds (eight Reader tests): method, then the message it must give with no carry-over. */
const O1_READ_DEFAULTS: readonly (readonly [string, (today: string) => string])[] = [
  ["ReadWorkDate", (d) => `WORKDATE=${d}`],
  ["ReadLanguage", () => "LANGUAGE=1033"],
  ["ReadRows", () => "ROWS=0"],
  ["ReadMark", () => "MARK=DEFAULT"],
  ["ReadDepMark", () => "DEPMARK=DEFAULT"],
  ["ReadDepRows", () => "DEPROWS=0"],
  ["ReadNumSeq", () => "NUMSEQ=ABSENT"],
  ["ReadIso", () => "ISO=ABSENT"],
];

/** What the Writer entries set; a Reader message that holds one of these is a carry-over. */
const O1_WRITER_VALUES = [
  "2001-01-01",
  "=1030",
  "ROWS=1",
  "=WRITER",
  "DEPWRITER",
  "PRESENT",
  "WRITERISO",
];

const O1_WRITE_TESTS: readonly string[] = [
  "SetWorkDate",
  "SetLanguage",
  "InsertRow",
  "SetMark",
  "SetDepMark",
  "InsertDepRow",
  "AdvanceNumSeq",
  "SetIso",
];

/** R804: O1's CommitWriter codeunit (`C` entries), one test per kind. */
export const O1_COMMIT_CODEUNIT = 77054;
const O1_COMMIT_TESTS: readonly string[] = [
  "CommitLocalRow",
  "CommitDepRow",
  "CommitMark",
  "CommitDepMark",
  "CommitNumSeq",
  "CommitIso",
];

type O1Kind = "R" | "W" | "C";

/**
 * The requests of the order probe, in order: R784's five (pre-commitment 6aa7700c), then R804's four
 * commit requests (`C` = CommitWriter; pre-commitment master 3185d706).
 */
export const O1_PLAN: readonly (readonly O1Kind[])[] = [
  ["R"],
  ["W", "R"],
  ["R", "W"],
  ["W", "R", "W", "R", "R"],
  ["R"],
  ["C", "R"],
  ["R", "C"],
  ["C", "R", "C", "R"],
  ["R"],
];

/** The test codeunit an entry kind runs. */
export const O1_KIND_CODEUNIT: Readonly<Record<O1Kind, number>> = {
  R: O1_READER_CODEUNIT,
  W: O1_WRITER_CODEUNIT,
  C: O1_COMMIT_CODEUNIT,
};

/**
 * R804: true when the build's pin records `commit-under-test-isolation` as `gone`, i.e. the build no
 * longer refuses a Commit under TestIsolation = Function. Read from the pin's leg-C entry. The pin
 * says only that Commit runs; that nothing it wrote is carried over is proved by O1's Readers.
 */
export function o1CommitRuns(
  pin: { readonly legC: Readonly<Record<string, { readonly verdict: string }>> } | undefined,
): boolean {
  return pin?.legC["commit-under-test-isolation"]?.verdict === "gone";
}

/**
 * S1: the verdict over all package sets, after every set ran: any gate-fail wins, then any held.
 * Lines carry the set name.
 */
export function combineO1Sets(
  results: readonly {
    readonly set: string;
    readonly outcome: "pass" | "held" | "gate-fail";
    readonly lines: readonly string[];
  }[],
): { readonly outcome: "pass" | "held" | "gate-fail"; readonly lines: string[] } {
  const lines = (o: string) =>
    results.filter((r) => r.outcome === o).flatMap((r) => r.lines.map((l) => `${r.set} set: ${l}`));
  if (results.some((r) => r.outcome === "gate-fail"))
    return { outcome: "gate-fail", lines: lines("gate-fail") };
  if (results.some((r) => r.outcome === "held")) return { outcome: "held", lines: lines("held") };
  return { outcome: "pass", lines: [] };
}

/** One request of the probe: its entries in order, and the `test` lines the daemon answered. */
export interface O1Request {
  readonly label: string;
  readonly entries: readonly { readonly id: string; readonly kind: O1Kind }[];
  readonly lines: readonly {
    readonly entry?: string;
    readonly name: string;
    readonly status: string;
    readonly message?: string;
  }[];
}

/** R771: the login WorkDate O1 judges a set against: the pin's, for the CDO set only (it holds Base Application). */
export function o1LoginWorkDate(
  set: string,
  pin: { readonly o1?: { readonly cdoWorkDate: string } } | undefined,
): string | undefined {
  return set === "cdo" ? pin?.o1?.cdoWorkDate : undefined;
}

/**
 * PR-233: `judgeOrderProbe`'s `partnerLogin` for a set: the CDO set (the one with partner apps) only, `pinned` from the
 * pin's `o1.partnerLoginRefusal.text`; the own set gets none, so it is judged as before.
 */
export function o1PartnerLogin(
  set: string,
  pin: { readonly o1?: { readonly partnerLoginRefusal?: { readonly text: string } } } | undefined,
): { readonly pinned?: string } | undefined {
  if (set !== "cdo") return undefined;
  const text = pin?.o1?.partnerLoginRefusal?.text;
  return text !== undefined ? { pinned: text } : {};
}

/** R807: how many package apps O1's CDO set must load: the pin's `cdoApps`, else 17 (alpha.7 to alpha.11). */
export function o1CdoApps(
  pin: { readonly o1?: { readonly cdoApps?: number } } | undefined,
): number {
  return pin?.o1?.cdoApps ?? 17;
}

/**
 * R784, pre-committed (master 6aa7700c): `gate-fail` when a Reader entry reads a writer value, reads
 * anything but the default, or lacks a row; or a Writer test does not pass (the state was never set,
 * so the leg proves nothing). `today` lists the dates the clock may show (WorkDate defaults to it).
 * R771: `loginWorkDate`, from a build pin, replaces the clock for WorkDate: the build runs Base
 * Application's login code, so in a demo company every Reader entry starts at that one date (R0.0 on
 * the fresh daemon included). A writer value still fails, and a pin naming a writer value is refused.
 * PR-233 (pre-commitment master d46eaa1ee): `partnerLogin` is the CDO set's only (absent: the own set, judged as before).
 * With `pinned` (a pin's `o1.partnerLoginRefusal.text`), exactly `O1_PARTNER_LOGIN_TESTS` must be refused with exactly that
 * text in every W and C entry; a pass or any other answer there is a gate-fail. Without it (PR-477, R1149: #8239 is fixed
 * on current), those tests are judged like every other W or C test: anything but a pass (or the commit refusal) is a
 * gate-fail. There is no held path for the partner-login text.
 */
export function judgeOrderProbe(
  requests: readonly O1Request[],
  today: readonly string[],
  loginWorkDate?: string,
  commitRuns = false,
  partnerLogin?: { readonly pinned?: string },
): { readonly outcome: "pass" | "held" | "gate-fail"; readonly lines: string[] } {
  const bad: string[] = [];
  const held: string[] = [];
  /** PR-233: one of the 4 row-insert tests in a partner project's set; returns true when it judged the row (else: judge as before). */
  const partnerRow = (
    at: string,
    t: string,
    l: { readonly status: string; readonly message?: string },
  ): boolean => {
    if (partnerLogin === undefined || !O1_PARTNER_LOGIN_TESTS.includes(t)) return false;
    const refused = l.status === "error";
    if (partnerLogin.pinned !== undefined) {
      if (!refused || l.message !== partnerLogin.pinned)
        bad.push(
          `${at}: ${t} is ${l.status} (${l.message ?? ""}), pre-committed refused by the pin's partner-login text (PR-233, #8239)`,
        );
      return true;
    }
    return false;
  };
  if (
    loginWorkDate !== undefined &&
    O1_WRITER_VALUES.some((v) => `WORKDATE=${loginWorkDate}`.includes(v))
  )
    bad.push(`the pinned login WorkDate ${loginWorkDate} is a writer value`);
  if (loginWorkDate !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(loginWorkDate))
    bad.push(`the pinned login WorkDate ${JSON.stringify(loginWorkDate)} is not YYYY-MM-DD`);
  const dates = loginWorkDate !== undefined ? [loginWorkDate] : today;
  // N3: the requests must be the plan's, else an empty or short list would "match" (empty-vs-empty).
  if (requests.length !== O1_PLAN.length)
    bad.push(`${requests.length} requests, pre-committed ${O1_PLAN.length}`);
  for (const [i, rq] of requests.entries()) {
    const shape = O1_PLAN[i];
    if (shape !== undefined && rq.entries.map((e) => e.kind).join() !== shape.join())
      bad.push(
        `${rq.label}: entries [${rq.entries.map((e) => e.kind).join(",")}], pre-committed [${shape.join(",")}]`,
      );
    // S1: we observe the ANSWER order; execution order is inferred from it. Each entry's rows must be
    // one block, and the blocks must follow the order sent.
    const seen: string[] = [];
    for (const l of rq.lines) {
      if (l.entry === undefined) bad.push(`${rq.label}: a row without an entry id (${l.name})`);
      else if (seen[seen.length - 1] !== l.entry) seen.push(l.entry);
    }
    const sent = rq.entries.map((e) => e.id);
    if (seen.join() !== sent.join())
      bad.push(
        `${rq.label}: answer order differs from sent order: sent [${sent.join(",")}], answered blocks [${seen.join(",")}]`,
      );
    for (const e of rq.entries) {
      const mine = rq.lines.filter((l) => l.entry === e.id);
      const at = `${rq.label} entry ${e.id} (${e.kind})`;
      if (e.kind === "C") {
        // R804: a flagged build runs every Commit and keeps nothing; any other build refuses it by name.
        for (const t of O1_COMMIT_TESTS) {
          const l = mine.find((x) => x.name.endsWith(`.${t}`));
          if (l === undefined) bad.push(`${at}: no row for ${t}`);
          else if (partnerRow(at, t, l)) continue;
          else if (commitRuns) {
            if (l.status !== "pass")
              bad.push(`${at}: ${t} is ${l.status} (${l.message ?? ""}), pre-committed pass`);
          } else if (l.status === "pass")
            held.push(
              `${at}: ${t} passes on a build whose pin does not record commit-under-test-isolation gone: re-pre-commit`,
            );
          else if (!V3_SERVE_SAFE_REFUSALS.commit?.test(l.message ?? ""))
            bad.push(
              `${at}: ${t} is ${l.status} (${l.message ?? ""}), pre-committed the commit refusal`,
            );
        }
        continue;
      }
      if (e.kind === "W") {
        for (const t of O1_WRITE_TESTS) {
          const l = mine.find((x) => x.name.endsWith(`.${t}`));
          if (l === undefined) bad.push(`${at}: no row for ${t}`);
          else if (partnerRow(at, t, l)) continue;
          else if (l.status !== "pass")
            bad.push(`${at}: ${t} is ${l.status} (${l.message ?? ""}), pre-committed pass`);
        }
        continue;
      }
      for (const [t, want] of O1_READ_DEFAULTS) {
        const l = mine.find((x) => x.name.endsWith(`.${t}`));
        if (l === undefined) {
          bad.push(`${at}: no row for ${t}`);
          continue;
        }
        const got = l.message ?? "";
        const ok = t === "ReadWorkDate" ? dates.some((d) => got === want(d)) : got === want("");
        if (ok) continue;
        const carried = O1_WRITER_VALUES.some((v) => got.includes(v));
        bad.push(
          `${at}: ${t} read ${JSON.stringify(got)}${carried ? " (a writer value: CARRY-OVER)" : ""}, pre-committed ${JSON.stringify(want(dates[0] ?? ""))}`,
        );
      }
    }
  }
  if (bad.length > 0) return { outcome: "gate-fail", lines: bad };
  return held.length > 0 ? { outcome: "held", lines: held } : { outcome: "pass", lines: [] };
}

/**
 * PR-233: the tests O1's partner set loses on builds carrying al-runner f9116dc96: the 4 that insert a row (measured on plain
 * 0e6397742, `/coord/handoff/PR-233/o1-base/gate.log`: in every W and C entry, these and no others).
 */
export const O1_PARTNER_LOGIN_TESTS: readonly string[] = [
  "InsertRow",
  "InsertDepRow",
  "CommitLocalRow",
  "CommitDepRow",
];

/** PR-233: the refusal text those tests answer, exactly (status `error`, `notRun`). */
export const O1_PARTNER_LOGIN_TEXT =
  "NotRun: out-of-scope: a read of a global of SingleInstance codeunit Server Setting Impl.: OnAfterLogin raised to the login subscribers of the partner dependency apps changed it before the first test, and it is not the one codeunit of the one subscriber's app with the measured globals (two Integer, a List of [Text], a Text): what BC leaves there is not pinned";

/** R807: O1's seed sub-check codeunit (`fixtures/sandbox-order-tests`): one test that reports Random, CreateGuid and a SystemId. */
export const O1_SEED_CODEUNIT = 77055;
export const O1_SEED_TEST = "ReadSeedValues";

/** One request of the seed sub-check: the test's message, and the seed and source the summary reported (absent: none). */
export interface O1SeedRequest {
  readonly message: string | undefined;
  readonly seed?: unknown;
  readonly seedSource?: unknown;
}

/**
 * R807, pre-committed (master 94b3337d): the seed sub-check of leg O1. `pinned` is two separate requests to
 * a daemon started with LethAL's environment, `sensitive` two to a daemon with `ALRUNNER_SEED` removed.
 * - Pinned values must be identical (and a real `SEEDVALUES=` message: empty-vs-empty proves nothing).
 * - A build that reports `seed` (in any of the four answers; they must agree): the sensitive values must
 *   DIFFER, else the check could not see a difference (hollow); the pinned answers must read seed 1,
 *   `seedSource` `env`.
 * - A build that reports none: the sensitive values must be identical (its values are fixed).
 * Any failure is `gate-fail`.
 */
export function judgeO1Seed(r: {
  readonly pinned: readonly O1SeedRequest[];
  readonly sensitive: readonly O1SeedRequest[];
}): { readonly outcome: "pass" | "gate-fail"; readonly lines: string[] } {
  const bad: string[] = [];
  if (r.pinned.length !== 2 || r.sensitive.length !== 2)
    return {
      outcome: "gate-fail",
      lines: [
        `seed: ${r.pinned.length} pinned and ${r.sensitive.length} sensitive requests, pre-committed 2 and 2`,
      ],
    };
  const [p0, p1] = r.pinned;
  const [s0, s1] = r.sensitive;
  if (p0 === undefined || p1 === undefined || s0 === undefined || s1 === undefined)
    return { outcome: "gate-fail", lines: ["seed: a request is missing"] };
  for (const [name, q] of [
    ["pinned 1", p0],
    ["pinned 2", p1],
    ["sensitive 1", s0],
    ["sensitive 2", s1],
  ] as const)
    if (q.message === undefined || !q.message.startsWith("SEEDVALUES="))
      bad.push(`seed: ${name} has no SEEDVALUES message (${JSON.stringify(q.message)})`);
  if (bad.length > 0) return { outcome: "gate-fail", lines: bad };
  if (p0.message !== p1.message)
    bad.push(
      `seed: the pinned daemon's two requests read different values (${p0.message} | ${p1.message}): the pin does not hold`,
    );
  const reports = [p0, p1, s0, s1].map((q) => q.seed !== undefined);
  const reporting = reports[0] === true;
  if (reports.some((x) => x !== reporting))
    bad.push("seed: only some answers report a seed; the build must report it in all or none");
  if (reporting) {
    if (s0.message === s1.message)
      bad.push(
        `seed: the unpinned daemon's two requests read the same values (${s0.message}) on a build that reports a seed: the check cannot see a difference`,
      );
    for (const [name, q] of [
      ["pinned 1", p0],
      ["pinned 2", p1],
    ] as const)
      if (q.seed !== 1 || q.seedSource !== "env")
        bad.push(
          `seed: ${name} read seed ${JSON.stringify(q.seed)} source ${JSON.stringify(q.seedSource)}, pre-committed 1 and "env"`,
        );
  } else {
    if (s0.message !== s1.message)
      bad.push(
        `seed: a build that reports no seed read different values without the variable (${s0.message} | ${s1.message})`,
      );
    // Pre-commitment 94b3337d: with and without the variable the values are identical there. A build
    // that drops `seed`, ignores the variable and draws one seed per process differs here.
    if (p0.message !== s0.message)
      bad.push(
        `seed: a build that reports no seed read different values with and without the variable (${p0.message} | ${s0.message})`,
      );
  }
  return bad.length > 0 ? { outcome: "gate-fail", lines: bad } : { outcome: "pass", lines: [] };
}

/** The exact `--version` lines of builds that have no serve-entries path (alpha.2's `.gated`). */
export const V3_NO_SERVE_ENTRIES: readonly string[] = ["alrunner 3.0.0-alpha.2 (91253f2d6)"];

const UNKNOWN_ENTRIES_FIELD = 'the request was refused: "unknown field `entries` for runTests"';

/** R761: S1's project under serve-entries (`legS1E`); serve by construction, whatever the run's transport. */
export const V3_S1E_LEG = "S1E";

/**
 * PR-679 (R1327 step 2): S1E's session again with the group echoes dropped (condition 1 forced through the backend's
 * `echoDropRecord` seam, so every candidate measures it), judged against S1E's report and counters from the same run
 * (pre-commitment: docs/superpowers/specs/2026-12-05-pr679-echo-drop.md). In `V3_GATE_LEGS`: only a pass writes the
 * record's `echoDropFacts`, without which no session drops an echo.
 */
export const V3_ED_LEG = "ED";

/**
 * R948: S1E with the baseline through one serve daemon (`daemonBaseline`) and the memory guard on at
 * its default headroom, per mutant equal to the same frozen table S1E reads (`bcdev.baseline.json`),
 * the same serve counters, and the daemon baseline asserted USED (not dropped) with its cross-check
 * sample run and compared. Serve by construction. Not in `V3_GATE_LEGS` (a build gated before this
 * leg stays gated); every gate runs it from now on. Only the CLI sets `daemonBaseline`, so without
 * this leg no gate would run the path users get.
 */
export const V3_DB_LEG = "DB";

/** R948: leg ISO's session under `--isolate-tests` with the daemon baseline and the memory guard on (the per-test path). */
export const V3_DBI_LEG = "DBI";

/**
 * PR-114a: the daemon baseline over `sandbox-optin` (4 test codeunits, no OnRun), against the same
 * fixture with the one-shot baseline: per mutant equal, one request per codeunit. Batching is off, so
 * these are today's counts; PR-114b turns batching on for this leg. Not in `V3_GATE_LEGS`, as DB and DBI are not.
 */
export const V3_DBM_LEG = "DBM";

/** What `AlRunnerV3Backend.daemonBaselineReport()` says, as far as the legs read it. */
export interface DaemonBaselineFacts {
  readonly served: number;
  readonly compared: number;
  readonly skippedTooSlow: readonly string[];
  readonly skippedError: readonly string[];
  readonly skippedOther: readonly string[];
  readonly sampledSkipped: readonly string[];
  /** R951: skipped samples replaced by another item (that item leaves the served pool and joins the sample). */
  readonly replaced: number;
}

/**
 * R948 (legs DB and DBI): every expected daemon answer is either taken or SKIPPED BY NAME (too slow for
 * a warm duration, a request error, a refusal), and every sampled item is compared or skipped by
 * name. A skip is reported in `notes`, never a failure, so a loaded container cannot BLOCK the gate by
 * itself; a silent all-drop (nothing taken, nothing named) still fails. `expected` = items less the sample.
 */
export function judgeDaemonBaseline(
  leg: string,
  d: DaemonBaselineFacts,
  expected: number,
  sampled: number,
): { readonly fail?: string; readonly notes: readonly string[] } {
  const skipped = d.skippedTooSlow.length + d.skippedError.length + d.skippedOther.length;
  const notes = [
    ...(d.skippedTooSlow.length > 0
      ? [`${leg}: skipped, too slow: ${d.skippedTooSlow.join(", ")}`]
      : []),
    ...(d.skippedError.length > 0
      ? [`${leg}: skipped, request error: ${d.skippedError.join(", ")}`]
      : []),
    ...(d.skippedOther.length > 0
      ? [`${leg}: skipped, refused or odd row: ${d.skippedOther.join(", ")}`]
      : []),
    ...(d.sampledSkipped.length > 0
      ? [`${leg}: sample skipped: ${d.sampledSkipped.join(", ")}`]
      : []),
    ...(d.replaced > 0 ? [`${leg}: ${d.replaced} skipped sample(s) replaced by another item`] : []),
  ];
  // R951: each replacement is one more sample, taken from the items that would have been served.
  if (d.compared + d.sampledSkipped.length !== sampled + d.replaced) {
    return {
      fail: `${leg}: ${d.compared} sampled compared and ${d.sampledSkipped.length} skipped by name, pre-committed ${sampled} in all plus ${d.replaced} replaced`,
      notes,
    };
  }
  if (d.served + skipped + d.replaced !== expected) {
    return {
      fail: `${leg}: ${d.served} daemon answers taken, ${skipped} skipped by name and ${d.replaced} moved to the sample, pre-committed ${expected} in all (a silent drop is not a skip)`,
      notes,
    };
  }
  return { notes };
}

/** True when a build with no serve-entries path refused the `entries` field by name (N1E and S1E: not applicable). */
export function isNoServeRefusal(version: string, threw: string): boolean {
  return V3_NO_SERVE_ENTRIES.includes(version) && threw.includes(UNKNOWN_ENTRIES_FIELD);
}

/** What the N1E session did: it finished, or it threw this message. */
export type N1EReading = { readonly completed: true } | { readonly threw: string };

/**
 * R722, pre-committed (r19): on alpha.5 the serve request fails closed with `the entries answer is
 * invalid: a test line without v3's row shape: {...}` for `Codeunit<n>.Dot.Step`, a line that has no
 * `codeunit` and no `method` (upstream #5798). That is a `pass`. A finished session, or a line that
 * now has `codeunit` or `method`, is `held` (upstream may have fixed it: re-pre-commit).
 * R782: on a FLAGGED build (its pin records #5798 fixed, so serveRow reads the
 * row's own fields) the reading flips: a completed session is `pass` (the leg then asserts 36/0/0,
 * per-mutant equality and 0 echo mismatches) and any error is `gate-fail`. Any
 * other error, or the refusal for another test, is `gate-fail`. One exception: a build in
 * `V3_NO_SERVE_ENTRIES` that refuses the `entries` field by name is `pass` (not applicable); any
 * other build refusing `entries` is `gate-fail`.
 */
export function judgeN1Serve(
  r: N1EReading,
  version: string,
  flagged = false,
): {
  readonly outcome: "pass" | "held" | "gate-fail";
  readonly lines: string[];
} {
  const held = (why: string) => ({
    outcome: "held" as const,
    lines: [`re-pre-commit: upstream may have fixed #5798 (${why})`],
  });
  if (flagged) {
    return "completed" in r
      ? {
          outcome: "pass",
          lines: [
            "N1E: completed: #5798 fixed upstream, serveRow reads the row's codeunit and method (R782)",
          ],
        }
      : {
          outcome: "gate-fail",
          lines: [
            `N1E: a flagged build must complete the dotted test (R782): ${r.threw.slice(0, 300)}`,
          ],
        };
  }
  if ("completed" in r) return held("the serve-entries session completed");
  if (isNoServeRefusal(version, r.threw)) {
    return {
      outcome: "pass",
      lines: ["N1E: not applicable: this build has no serve-entries path"],
    };
  }
  const m = /the entries answer is invalid: a test line without v3's row shape: (\{.*\})/.exec(
    r.threw,
  );
  const line = m?.[1];
  if (line === undefined) {
    return {
      outcome: "gate-fail",
      lines: [`N1E: not the pre-committed refusal (#5798): ${r.threw.slice(0, 300)}`],
    };
  }
  if (/"codeunit"|"method"/.test(line)) {
    return held(`the refused line now has codeunit or method: ${line}`);
  }
  if (!/Codeunit\d+\.Dot\.Step/.test(line)) {
    return { outcome: "gate-fail", lines: [`N1E: the refused line is not Dot.Step's: ${line}`] };
  }
  return { outcome: "pass", lines: [`N1E: failed closed as pre-committed (#5798): ${line}`] };
}

/**
 * PR-144, leg RC: `sandbox-recheck` under `"isolation": "test"`, serve, `recheckWithheldKills`, one worker.
 * Pre-commitment: `docs/superpowers/specs/2026-11-18-pr144-withheld-kill-recheck.md` §0f (amendment 6, PR-162) with
 * §0g (amendment 7: the refused tests cover no mutant); §0b is the leg's design and §0c its warning set.
 * Not in `V3_GATE_LEGS` (a build gated before this leg stays gated); every gate runs it from now on.
 */
export const V3_RC_LEG = "RC";

/** The test the recovered `Sevens` kill must name, the test the main pass withheld after, and the test whose loss
 *  (rule (e)) keeps the `SevensB` kill withheld. */
export const RC_SEVENS_KILLER = "A1_OneSeven";
export const RC_SEVENS_AFTER_TEST = "A0_RefusedWithUnknownReach";
export const RC_SEVENSB_AFTER_TEST = "B0_RefusedWithUnknownReach";
export const RC_SEVENSB_LOST_TEST = "B2_SeesTheMark";

/**
 * The baseline is 3 of 5 passing BY DESIGN (§0g): exactly A0 and B0 are refused, and nothing else. Returns the
 * failures (each starting `RC:`), empty when `unsupportedTests` names exactly those two tests. A name may be
 * qualified by its codeunit.
 */
export function judgeRecheckBaseline(unsupportedTests: readonly string[]): readonly string[] {
  const fails: string[] = [];
  for (const want of [RC_SEVENS_AFTER_TEST, RC_SEVENSB_AFTER_TEST])
    if (unsupportedTests.filter((t) => t.endsWith(want)).length !== 1)
      fails.push(
        `RC: ${want} must be refused at baseline (refused: ${unsupportedTests.join(", ") || "none"})`,
      );
  const extra = unsupportedTests.filter(
    (t) => !t.endsWith(RC_SEVENS_AFTER_TEST) && !t.endsWith(RC_SEVENSB_AFTER_TEST),
  );
  if (extra.length > 0)
    fails.push(`RC: unexpected refused test(s) at baseline: ${extra.join(", ")}`);
  return fails;
}

/** The report row's fields the RC judge reads. */
export interface RcRow {
  readonly mutantCode: string;
  readonly procedureName: string;
  readonly operatorName?: string;
  readonly originalText?: string;
  readonly verdict: string;
  readonly killingTest?: string;
  readonly killReproduced?: boolean;
  readonly failureNote?: string;
  readonly withheldKill?: { readonly failure: string; readonly afterTest?: string } | undefined;
  readonly isolatedRecheck?: { readonly afterTest?: string } | undefined;
}

/** The `lethal.remove-assignment` mutant of `C := '7'` (whitespace-insensitive) in `procedureName`. */
const isSevenSite = (r: RcRow, procedureName: string): boolean =>
  r.procedureName === procedureName &&
  r.operatorName === "lethal.remove-assignment" &&
  (r.originalText ?? "").replace(/\s+/g, "").replace(/;$/, "") === "C:='7'";

/**
 * RC's pre-committed table, for the remove-assignment mutant of `C := '7'` in `Sevens` and in `SevensB`
 * (§0f, amendment 6; names per §0g, amendment 7). Returns every failure, each starting `RC:`, the three the pre-commitment names first.
 * Other mutants are outside the judge (the leg's baseline holds them). Pure, so it is red-checked offline.
 *  - the main pass held at least one withheld kill (any row recovered, or still withheld);
 *  - the `Sevens` mutant is `killed` by `A1_OneSeven` with `killReproduced` and `isolatedRecheck` (its main-pass
 *    withheld kill came after `A0_RefusedWithUnknownReach`);
 *  - the `SevensB` mutant stays `error` as a withheld kill after `B0_RefusedWithUnknownReach`, its note naming rule (e) and
 *    `B2_SeesTheMark`, and is not recovered;
 *  - the caveats `isolated-recheck-kills` and `withheld-kills` are present.
 */
export function judgeRecheckLeg(
  rows: readonly RcRow[],
  caveats: readonly string[],
): readonly string[] {
  const fails: string[] = [];
  if (!rows.some((r) => r.isolatedRecheck !== undefined || r.withheldKill !== undefined))
    fails.push(
      "RC: the main pass held 0 withheld kills (a fixed refusal would make the leg empty)",
    );
  const sevens = rows.filter((r) => isSevenSite(r, "Sevens"));
  const sevensB = rows.filter((r) => isSevenSite(r, "SevensB"));
  const sevensOk = sevens.filter(
    (r) =>
      r.verdict === "killed" &&
      r.killReproduced === true &&
      r.killingTest === RC_SEVENS_KILLER &&
      r.isolatedRecheck !== undefined,
  );
  if (sevensOk.length === 0)
    fails.push(
      `RC: the Sevens remove-assignment mutant was not recovered (${sevens.map((r) => `${r.mutantCode} ${r.verdict} by ${r.killingTest ?? "no test"}, reproduced ${r.killReproduced === true}`).join("; ") || "no such mutant"}), pre-committed killed by ${RC_SEVENS_KILLER}, reproduced, isolatedRecheck`,
    );
  for (const r of sevensOk)
    if (r.isolatedRecheck?.afterTest !== RC_SEVENS_AFTER_TEST)
      fails.push(
        `RC: Sevens ${r.mutantCode} was withheld after ${r.isolatedRecheck?.afterTest ?? "no test"}, pre-committed ${RC_SEVENS_AFTER_TEST}`,
      );
  const recoveredB = sevensB.filter(
    (r) => r.isolatedRecheck !== undefined || r.verdict === "killed",
  );
  if (recoveredB.length > 0)
    fails.push(
      `RC: the SevensB remove-assignment mutant was recovered (${recoveredB.map((r) => r.mutantCode).join(", ")}): rule (e) must keep it error`,
    );
  const keptB = sevensB.filter(
    (r) => r.withheldKill !== undefined && r.isolatedRecheck === undefined,
  );
  if (keptB.length === 0 && recoveredB.length === 0)
    fails.push("RC: the SevensB remove-assignment mutant is not a withheld kill");
  for (const r of keptB) {
    const note = r.failureNote ?? "";
    if (
      r.verdict !== "error" ||
      r.withheldKill?.afterTest !== RC_SEVENSB_AFTER_TEST ||
      !note.includes("rule (e)") ||
      !note.includes(RC_SEVENSB_LOST_TEST)
    )
      fails.push(
        `RC: SevensB ${r.mutantCode} is ${r.verdict} after ${r.withheldKill?.afterTest ?? "no test"}; pre-committed error after ${RC_SEVENSB_AFTER_TEST}, its note naming rule (e) and ${RC_SEVENSB_LOST_TEST}`,
      );
  }
  const has = (c: string) => caveats.includes(c);
  if (sevensOk.length > 0 && !has("isolated-recheck-kills"))
    fails.push("RC: caveat isolated-recheck-kills is absent with the Sevens mutant recovered");
  if (keptB.length > 0 && !has("withheld-kills"))
    fails.push("RC: caveat withheld-kills is absent with the SevensB mutant withheld");
  return fails;
}

/**
 * PR-537, leg SR (R1269 (b)): the shaped-survivor recheck under isolation `auto`, on an invented Initialize pair the leg
 * WRITES into its own scratch folder (`SR_FILES`; no `fixtures/` project, so no symbol tar). Pre-commitment:
 * `docs/superpowers/specs/2026-11-29-pr537-shaped-survivor-recheck.md`, amendments 1 to 3. Not in `V3_GATE_LEGS` (a build
 * gated before this leg stays gated), as RC and TC are not. The generated sources are pinned by sha256
 * (`SR_SOURCES_SHA256`): a silent edit to them fails the leg by name, never passes.
 *
 * R1431 (amendment 3): the pair's setup runs in the codeunit's FIRST test, so the main pass now runs `B_ValueIsRight`
 * against the setup's mutants too and kills them: nothing is left for the recheck. So the leg's app has a test before the
 * pair that does not run the setup, and the pair alone (`SR_FIRST_FILES`) is a second session, `SR_FIRST_SESSION`, that
 * holds R1431 itself.
 */
export const V3_SR_LEG = "SR";
export const SR_IDS = { selectorId: 76249, controlId: 76248, tableId: 76247 } as const;
export const SR_KILLER = "B_ValueIsRight";
export const SR_SHAPED_CODEUNIT = "Shaped Pair Tests";
export const SR_MUTANTS = 4;

/** R1431: the session on the pair alone, and the folder it runs in. */
export const SR_FIRST_SESSION = "SR-first";

/**
 * The invented pair, then a test that runs nothing (R1434), by path under its session's folder: the target project and its tests
 * project.
 */
export const SR_FIRST_FILES: Readonly<Record<string, string>> = {
  "target/app.json": `${JSON.stringify(
    {
      id: "7d4a1c58-2b6e-4f39-8e15-3a9c0b7d6e21",
      name: "LethAL Shaped Target",
      publisher: "LethAL",
      version: "1.0.0.0",
      platform: "28.0.0.0",
      runtime: "17.0",
      idRanges: [{ from: 76200, to: 76249 }],
      features: ["NoImplicitWith"],
    },
    null,
    2,
  )}\n`,
  "target/src/ShapedCalc.Codeunit.al": `// PR-537 (leg SR, R1269): the code under test of the invented Initialize pair (PR-534's, renamed). Only test B
// checks what Compute returns; test A only calls the setup that computes it. Invented.
codeunit 76200 "Shaped Calc"
{
    procedure Compute(): Integer
    var
        Base: Integer;
    begin
        Base := 6;
        exit(Base * 7);
    end;
}
`,
  "tests/app.json": `${JSON.stringify(
    {
      id: "2e8b5f17-9c3a-4d60-a1b7-4c6e8d2f0a39",
      name: "LethAL Shaped Tests",
      publisher: "LethAL",
      version: "1.0.0.0",
      platform: "28.0.0.0",
      runtime: "17.0",
      idRanges: [{ from: 76250, to: 76299 }],
      dependencies: [
        {
          id: "7d4a1c58-2b6e-4f39-8e15-3a9c0b7d6e21",
          name: "LethAL Shaped Target",
          publisher: "LethAL",
          version: "1.0.0.0",
        },
      ],
      features: ["NoImplicitWith"],
    },
    null,
    2,
  )}\n`,
  "tests/src/ShapedPairTests.Codeunit.al": `// PR-537 (leg SR, R1269): Microsoft's common Initialize guard. Run whole (v3 \`test\`), only the first test executes
// the setup; one method at a time (BC's path, v3 \`method\`), every test does. So a mutant of Compute survives under
// \`test\` and is killed by B_ValueIsRight under \`method\`. Invented.
// R1434: C_RunsNothing has an empty body and is not the first test, so al-runner gives it no coverage entry.
codeunit 76250 "Shaped Pair Tests"
{
    Subtype = Test;
    TestPermissions = Disabled;

    var
        Calc: Codeunit "Shaped Calc";
        IsInitialized: Boolean;
        Expected: Integer;

    local procedure Initialize()
    begin
        if IsInitialized then
            exit;
        Expected := Calc.Compute();
        IsInitialized := true;
    end;

    [Test]
    procedure A_SetupRuns()
    begin
        Initialize();
    end;

    [Test]
    procedure B_ValueIsRight()
    begin
        Initialize();
        if Expected <> 42 then
            Error('Compute gave %1, not 42', Expected);
    end;

    [Test]
    procedure C_RunsNothing()
    begin
    end;
}
`,
};

/** R1434: SR-first's empty test. Before R1434 its green row without a coverage entry stopped the session at baseline. */
export const SR_EMPTY_TEST = "C_RunsNothing";

/** `spawn`, with every stdout line of its daemons also pushed to `lines`. */
export const tapServe =
  (spawn: ServerSpawnFn, lines: string[]): ServerSpawnFn =>
  (argv, opts) => {
    const handle = spawn(argv, opts);
    async function* tee(): AsyncGenerator<Uint8Array> {
      const decoder = new TextDecoder();
      let rest = "";
      for await (const chunk of handle.stdout) {
        const parts = (rest + decoder.decode(chunk, { stream: true })).split("\n");
        rest = parts.pop() ?? "";
        lines.push(...parts);
        yield chunk;
      }
    }
    return { ...handle, stdout: tee() };
  };

/**
 * R1434: what SR-first proves nothing without, read from al-runner's own answers (`tapServe`): at least one answer with per-test
 * coverage ran `SR_EMPTY_TEST` green, and each such answer has no entry for it and one for the first test. An answer without a
 * row of the first test is not judged: a request may leave tests out. Pure.
 */
export function judgeEmptyTestAnswers(lines: readonly string[]): readonly string[] {
  const fails: string[] = [];
  const name = (method: string) => `Codeunit76250.${method}`;
  let rows: { name?: string; status?: string }[] = [];
  let seen = 0;
  for (const line of lines) {
    if (line.trim() === "") continue;
    const m = JSON.parse(line) as {
      type?: string;
      name?: string;
      status?: string;
      perTestCoverage?: readonly { test: string }[];
    };
    if (m.type === "test") rows.push(m);
    if (m.type !== "summary") continue;
    const row = rows.find((r) => r.name === name(SR_EMPTY_TEST));
    const ranFirst = rows.some((r) => r.name === name("A_SetupRuns"));
    rows = [];
    if (row === undefined || !ranFirst || m.perTestCoverage === undefined) continue;
    seen += 1;
    const entries = (method: string) =>
      m.perTestCoverage?.filter((e) => e.test === name(method)).length;
    const got = [row.status, entries("A_SetupRuns"), entries(SR_EMPTY_TEST)].join("/");
    if (got !== "pass/1/0")
      fails.push(
        `${SR_FIRST_SESSION}: al-runner's answer has (status of ${SR_EMPTY_TEST} / entries of the first test / entries of ${SR_EMPTY_TEST}) ${got}, pre-committed pass/1/0 (R1434)`,
      );
  }
  if (seen === 0)
    fails.push(
      `${SR_FIRST_SESSION}: no daemon answer with per-test coverage has a row of ${SR_EMPTY_TEST}, so the session shows nothing about R1434`,
    );
  return fails;
}

/**
 * Leg SR's own app: the pair with a first test that runs one statement, is green, and reaches neither `Initialize` nor
 * the code under test. So the codeunit's start lines (R1431) hold no mutant, and the four mutants survive the main pass.
 */
export const SR_FILES: Readonly<Record<string, string>> = {
  ...SR_FIRST_FILES,
  "tests/src/ShapedPairTests.Codeunit.al": `// PR-537 (leg SR, R1269): Microsoft's common Initialize guard. Run whole (v3 \`test\`), only the first test that calls
// Initialize executes the setup; one method at a time (BC's path, v3 \`method\`), every such test does. So a mutant of
// Compute survives under \`test\` and is killed by B_ValueIsRight under \`method\`. Invented.
// R1431: FirstTest_NoSetup comes first, so that the setup is not in the codeunit's first test. It must not call Initialize.
codeunit 76250 "Shaped Pair Tests"
{
    Subtype = Test;
    TestPermissions = Disabled;

    var
        Calc: Codeunit "Shaped Calc";
        IsInitialized: Boolean;
        Expected: Integer;

    local procedure Initialize()
    begin
        if IsInitialized then
            exit;
        Expected := Calc.Compute();
        IsInitialized := true;
    end;

    [Test]
    procedure FirstTest_NoSetup()
    var
        Sum: Integer;
    begin
        Sum := 1 + 2;
        if Sum <> 3 then
            Error('1 + 2 gave %1, not 3', Sum);
    end;

    [Test]
    procedure A_SetupRuns()
    begin
        Initialize();
    end;

    [Test]
    procedure B_ValueIsRight()
    begin
        Initialize();
        if Expected <> 42 then
            Error('Compute gave %1, not 42', Expected);
    end;
}
`,
};

/** R1431 (amendment 6): the session on state that the first test's own body leaves behind, and the folder it runs in. */
export const SR_CARRY_SESSION = "SR-carry";

const { "tests/src/ShapedPairTests.Codeunit.al": _pair, ...SR_PROJECTS } = SR_FIRST_FILES;

/**
 * SR-carry's app: the same target. Only the first test runs `Compute`, through a `SingleInstance` cache, and only the third
 * checks the value. No test codeunit has an Initialize guard, so no shaped recheck can make the kills instead.
 */
export const SR_CARRY_FILES: Readonly<Record<string, string>> = {
  ...SR_PROJECTS,
  "tests/src/ShapedCache.Codeunit.al": `// R1431 (leg SR, session SR-carry): keeps what Compute gave the first caller. Invented.
codeunit 76252 "Shaped Cache"
{
    SingleInstance = true;

    var
        Value: Integer;
        Filled: Boolean;

    procedure Get(): Integer
    var
        Calc: Codeunit "Shaped Calc";
    begin
        if not Filled then begin
            Value := Calc.Compute();
            Filled := true;
        end;
        exit(Value);
    end;
}
`,
  "tests/src/ShapedCarryTests.Codeunit.al": `// R1431 (leg SR, session SR-carry): A_FillsCache runs Compute and checks nothing. C_ValueIsRight checks the kept value and
// does not run Compute itself. So only the rule "a mutant of the first test's code also meets the later tests" kills. Invented.
codeunit 76250 "Shaped Carry Tests"
{
    Subtype = Test;
    TestPermissions = Disabled;

    [Test]
    procedure A_FillsCache()
    var
        Cache: Codeunit "Shaped Cache";
    begin
        Cache.Get();
    end;

    [Test]
    procedure B_Unrelated()
    var
        Sum: Integer;
    begin
        Sum := 1 + 2;
    end;

    [Test]
    procedure C_ValueIsRight()
    var
        Cache: Codeunit "Shaped Cache";
    begin
        if Cache.Get() <> 42 then
            Error('the cache holds %1, not 42', Cache.Get());
    end;
}
`,
  "tests/src/ShapedOtherTests.Codeunit.al": `// R1431 (leg SR, session SR-carry): a second test codeunit, whose first test runs no code of the target. Invented.
codeunit 76251 "Shaped Other Tests"
{
    Subtype = Test;
    TestPermissions = Disabled;

    [Test]
    procedure A_NoTargetCode()
    var
        Sum: Integer;
    begin
        Sum := 2 + 3;
        if Sum <> 5 then
            Error('2 + 3 gave %1, not 5', Sum);
    end;
}
`,
};

/** sha256 over the files in path order, each as `path NUL text NUL`. */
export function srSourcesSha256(files: Readonly<Record<string, string>> = SR_FILES): string {
  const h = createHash("sha256");
  for (const p of Object.keys(files).sort()) h.update(`${p}\0${files[p] ?? ""}\0`);
  return h.digest("hex");
}
/** Pre-committed (amendment 3): the sha256 of leg SR's generated sources. */
export const SR_SOURCES_SHA256 = "487617e7917b65e8eaf0d2d4a66fcdd5d3097b7441598eb70e7a19f705b7939c";
/** Pre-committed (R1434, amendment 5): the sha256 of the pair with `SR_EMPTY_TEST` after it. */
export const SR_FIRST_SOURCES_SHA256 =
  "ada7bf53a2fbdbb6937fca8d02d7a970576d64eb7c8029307e1302ad981457c2";
/** Pre-committed (R1431, amendment 6): the sha256 of SR-carry's sources. */
export const SR_CARRY_SOURCES_SHA256 =
  "84dbcc8b2818c7b4337ba387e36b9e909133e47f4021c4a9c26cb1e936168859";
/**
 * Pre-committed (amendment 3): the nested baseline runs every test of the targets' shaped codeunits (`shapedTestsOf`), so the
 * pair's two and the new first test.
 */
export const SR_BASELINE_TESTS = 3;
/**
 * Pre-committed (amendment 4): the mutants of `Compute`, `<file> line <line> <operator>`, sorted. SR's baseline file holds the same
 * four by key; SR-first has no such file, so its judge compares them here.
 */
export const SR_MUTANT_SITES: readonly string[] = [
  "src/ShapedCalc.Codeunit.al line 10 lethal.return-value",
  "src/ShapedCalc.Codeunit.al line 8 lethal.empty-block",
  "src/ShapedCalc.Codeunit.al line 9 lethal.remove-assignment",
  "src/ShapedCalc.Codeunit.al line 9 lethal.shift-integer",
];

/** The report fields SR's judge reads. */
export interface SrReport {
  readonly mutants: readonly {
    readonly mutantCode: string;
    readonly file: string;
    readonly line: number;
    readonly operatorName: string;
    readonly verdict: string;
    readonly killingTest?: string;
    readonly killReproduced?: boolean;
    readonly coveredByStart?: readonly string[];
    readonly shapedRecheck?: { readonly shapedCodeunits: readonly string[] };
  }[];
  readonly shapedRecheck?: {
    readonly targets: number;
    readonly killed: number;
    readonly baselineTests: number;
    readonly skipped?: string;
  };
  readonly validity: { readonly caveats: readonly string[] };
}

/**
 * SR's pre-committed table (amendments 1, 3 and 4). Returns every failure, each starting `SR:`. Pure, so it is red-checked offline:
 *  - the generated sources' sha256 is `SR_SOURCES_SHA256`;
 *  - exactly `SR_MUTANTS` mutants, each `killed` by `SR_KILLER`, reproduced, with `shapedRecheck` naming exactly
 *    `SR_SHAPED_CODEUNIT` (the main pass under `auto` left each `survived`; the recheck killed it);
 *  - no mutant has `coveredByStart` (R1431): the first test runs none of their code;
 *  - `shapedRecheck`: targets 4, killed 4, the nested baseline `SR_BASELINE_TESTS` tests, not skipped; the caveat
 *    `shaped-recheck-kills`.
 */
export function judgeShapedLeg(r: SrReport, sourcesSha256: string): readonly string[] {
  const fails: string[] = [];
  if (sourcesSha256 !== SR_SOURCES_SHA256)
    fails.push(
      `SR: the generated sources' sha256 is ${sourcesSha256}, pre-committed ${SR_SOURCES_SHA256} (an edit to SR_FILES needs a new pre-commitment)`,
    );
  if (r.mutants.length !== SR_MUTANTS)
    fails.push(`SR: ${r.mutants.length} mutant(s), pre-committed ${SR_MUTANTS}`);
  for (const m of r.mutants) {
    const marked =
      m.shapedRecheck !== undefined &&
      m.shapedRecheck.shapedCodeunits.length === 1 &&
      m.shapedRecheck.shapedCodeunits[0] === SR_SHAPED_CODEUNIT;
    if (
      m.verdict !== "killed" ||
      m.killingTest !== SR_KILLER ||
      m.killReproduced !== true ||
      !marked
    )
      fails.push(
        `SR: ${m.mutantCode} is ${m.verdict} by ${m.killingTest ?? "no test"} (reproduced ${String(m.killReproduced)}, shapedRecheck ${JSON.stringify(m.shapedRecheck?.shapedCodeunits ?? null)}), pre-committed killed by ${SR_KILLER}, reproduced, shapedRecheck [${SR_SHAPED_CODEUNIT}]`,
      );
    if (m.coveredByStart !== undefined)
      fails.push(
        `SR: ${m.mutantCode} has coveredByStart ${JSON.stringify(m.coveredByStart)}, pre-committed none (R1431)`,
      );
  }
  const s = r.shapedRecheck;
  if (
    s === undefined ||
    s.targets !== SR_MUTANTS ||
    s.killed !== SR_MUTANTS ||
    s.baselineTests !== SR_BASELINE_TESTS ||
    s.skipped !== undefined
  )
    fails.push(
      `SR: shapedRecheck is ${JSON.stringify(s ?? null)}, pre-committed targets ${SR_MUTANTS}, killed ${SR_MUTANTS}, baselineTests ${SR_BASELINE_TESTS}, not skipped`,
    );
  if (!r.validity.caveats.includes("shaped-recheck-kills"))
    fails.push("SR: the caveat shaped-recheck-kills is missing");
  return fails;
}

/** What the two sessions whose kills the main pass makes differ in. */
export interface SrMainPassTable {
  readonly session: string;
  readonly sourcesSha256: string;
  readonly killer: string;
  /** `coveredByStart` of every mutant: the first test codeunit's later tests (R1434: an empty test is one too). */
  readonly later: readonly string[];
  /** The test codeunits with an Initialize guard. With 0 the recheck does not start, and the report has no `shapedRecheck`. */
  readonly shaped: 0 | 1;
}

/** Amendments 3, 4 and 5: the setup runs in the codeunit's first test. */
export const SR_FIRST_TABLE: SrMainPassTable = {
  session: SR_FIRST_SESSION,
  sourcesSha256: SR_FIRST_SOURCES_SHA256,
  killer: SR_KILLER,
  later: [SR_KILLER, SR_EMPTY_TEST].map((t) => `${SR_SHAPED_CODEUNIT}.${t}`),
  shaped: 1,
};

/** Amendment 6: the first test leaves the value in a `SingleInstance` codeunit. */
export const SR_CARRY_TABLE: SrMainPassTable = {
  session: SR_CARRY_SESSION,
  sourcesSha256: SR_CARRY_SOURCES_SHA256,
  killer: "C_ValueIsRight",
  later: ["Shaped Carry Tests.B_Unrelated", "Shaped Carry Tests.C_ValueIsRight"],
  shaped: 0,
};

/**
 * R1431: the pre-committed table of a session whose kills the main pass makes, each failure starting with its name. Pure. The
 * mutants' code runs in the codeunit's first test, so the main pass itself must run the later tests against them:
 *  - the generated sources' sha256 is the table's;
 *  - exactly `SR_MUTANTS` mutants, each `killed` by the table's killer, reproduced, with no `shapedRecheck` mark and with
 *    `coveredByStart` exactly the table's later tests;
 *  - they are exactly `SR_MUTANT_SITES`, each with a `mutantCode` of its own;
 *  - with a shaped codeunit the recheck ran (not skipped), had 0 targets and so no nested baseline (0 tests); without one the
 *    report has no `shapedRecheck`. No caveat `shaped-recheck-kills`.
 */
export function judgeMainPassKills(
  r: SrReport,
  sourcesSha256: string,
  t: SrMainPassTable,
): readonly string[] {
  const fails: string[] = [];
  const at = `${t.session}:`;
  if (sourcesSha256 !== t.sourcesSha256)
    fails.push(
      `${at} the generated sources' sha256 is ${sourcesSha256}, pre-committed ${t.sourcesSha256} (an edit to its files needs a new pre-commitment)`,
    );
  if (r.mutants.length !== SR_MUTANTS)
    fails.push(`${at} ${r.mutants.length} mutant(s), pre-committed ${SR_MUTANTS}`);
  const sites = r.mutants.map((m) => `${m.file} line ${m.line} ${m.operatorName}`).sort();
  if (JSON.stringify(sites) !== JSON.stringify(SR_MUTANT_SITES))
    fails.push(
      `${at} the mutants are ${JSON.stringify(sites)}, pre-committed ${JSON.stringify(SR_MUTANT_SITES)}`,
    );
  const codes = r.mutants.map((m) => m.mutantCode);
  if (new Set(codes).size !== codes.length)
    fails.push(`${at} a mutantCode stands twice: ${codes.join(", ")}`);
  for (const m of r.mutants)
    if (
      m.verdict !== "killed" ||
      m.killingTest !== t.killer ||
      m.killReproduced !== true ||
      m.shapedRecheck !== undefined ||
      JSON.stringify(m.coveredByStart) !== JSON.stringify(t.later)
    )
      fails.push(
        `${at} ${m.mutantCode} is ${m.verdict} by ${m.killingTest ?? "no test"} (reproduced ${String(m.killReproduced)}, shapedRecheck ${JSON.stringify(m.shapedRecheck ?? null)}, coveredByStart ${JSON.stringify(m.coveredByStart ?? null)}), pre-committed killed by ${t.killer} in the main pass, reproduced, no shapedRecheck, coveredByStart ${JSON.stringify(t.later)} (R1431, R1434)`,
      );
  const s = r.shapedRecheck;
  if (t.shaped === 0) {
    if (s !== undefined)
      fails.push(
        `${at} shapedRecheck is ${JSON.stringify(s)}, pre-committed none (no shaped codeunit)`,
      );
  } else if (
    s === undefined ||
    s.targets !== 0 ||
    s.killed !== 0 ||
    s.baselineTests !== 0 ||
    s.skipped !== undefined
  )
    fails.push(
      `${at} shapedRecheck is ${JSON.stringify(s ?? null)}, pre-committed targets 0, killed 0, baselineTests 0, not skipped`,
    );
  if (r.validity.caveats.includes("shaped-recheck-kills"))
    fails.push(`${at} the caveat shaped-recheck-kills is present`);
  return fails;
}

/**
 * PR-347, leg TC: `sandbox-tailcut` (codeunit 76100 "Tailcut Logic", tests 76150 "Tailcut Tests") on serve-entries,
 * `"isolation": "test"`, three sessions on `current`: TC-off (`refusedCutTail: false`), TC-on (the key absent, the new
 * default) and TC-alone (`isolateTests`, where `refusedCut()` is undefined). Pre-commitment:
 * `docs/superpowers/specs/2026-11-23-pr347-refused-cut-tail-default.md` (the table, and the judge's order (a1)-(e)).
 * Not in `V3_GATE_LEGS` (a build gated before this leg stays gated), as RC is not.
 */
export const V3_TC_LEG = "TC";
export const TC_SESSIONS = ["TC-off", "TC-on", "TC-alone"] as const;
export type TcSession = (typeof TC_SESSIONS)[number];

/** The report row's fields the TC judge reads. */
export interface TcRow {
  readonly procedureName: string;
  readonly operatorName?: string;
  readonly verdict: string;
  readonly killingTest?: string;
  readonly killingTestFailure?: string;
}

/** The test codeunit, its stable tail tests after the refused test T0, and the unstable test T4. */
export const TC_CODEUNIT_ID = 76150;
export const TC_STABLE_TAIL = [
  "T1_DoubleTwo",
  "T2_IsBigTen",
  "T3_SetsMark",
  "T5_IsSmallOne",
  "T6_HalveZero",
  "T7_HalveTen",
];
export const TC_UNSTABLE_TAIL = ["T4_SeesTheMark"];
/** (a3) PR-393: TC-on sends exactly one pack per Halve mutant. */
export const TC_PACKS = 2;
/** The note the tail kills carry (`al-runner-v3-backend.ts`, `[refused-cut tail: ...]`). */
export const TC_TAIL_NOTE = "[refused-cut tail";

interface TcExpect {
  readonly verdict: "killed" | "survived" | "error";
  readonly killingTest?: string;
}
interface TcSite {
  readonly procedureName: string;
  readonly operator: string;
  /** The row under TC-off, TC-on, TC-alone (the spec's table). */
  readonly expect: Readonly<Record<TcSession, TcExpect>>;
  /** Under TC-on the kill is a tail kill (alone, noted). */
  readonly tailKillOn: boolean;
}
const cut: TcExpect = { verdict: "error" };
const killedBy = (t: string): TcExpect => ({ verdict: "killed", killingTest: t });
const sameKill = (t: string, off: TcExpect = cut): Record<TcSession, TcExpect> => ({
  "TC-off": off,
  "TC-on": killedBy(t),
  "TC-alone": killedBy(t),
});

/** The ten mutants of codeunit 76100, as the offline census gave them (empty-block, return-value, boundary). */
export const TC_TABLE: readonly TcSite[] = [
  ...["lethal.empty-block", "lethal.return-value"].map((operator) => ({
    procedureName: "Triple",
    operator,
    expect: sameKill("G0_TripleTwo", killedBy("G0_TripleTwo")),
    tailKillOn: false,
  })),
  ...["lethal.empty-block", "lethal.return-value"].map((operator) => ({
    procedureName: "Double",
    operator,
    expect: sameKill("T1_DoubleTwo"),
    tailKillOn: true,
  })),
  ...["lethal.empty-block", "lethal.return-value"].map((operator) => ({
    procedureName: "IsBig",
    operator,
    expect: sameKill("T2_IsBigTen"),
    tailKillOn: true,
  })),
  {
    // T4 covers it and passes only after T3: the tail never measures T4, so under TC-on it stays a cut `error`.
    procedureName: "IsBig",
    operator: "lethal.conditional-boundary",
    expect: {
      "TC-off": cut,
      "TC-on": cut,
      "TC-alone": { verdict: "survived" },
    },
    tailKillOn: false,
  },
  ...["lethal.empty-block", "lethal.return-value"].map((operator) => ({
    procedureName: "IsSmall",
    operator,
    expect: sameKill("T5_IsSmallOne"),
    tailKillOn: true,
  })),
  {
    procedureName: "IsSmall",
    operator: "lethal.conditional-boundary",
    expect: {
      "TC-off": cut,
      "TC-on": { verdict: "survived" },
      "TC-alone": { verdict: "survived" },
    },
    tailKillOn: false,
  },
  // PR-393: Halve returns 0 under both; T6 passes, so T7 kills whichever the walk reaches first (a pack of [T, mate]).
  ...["lethal.empty-block", "lethal.return-value"].map((operator) => ({
    procedureName: "Halve",
    operator,
    expect: sameKill("T7_HalveTen"),
    tailKillOn: true,
  })),
];

/** What the judge reads: the three sessions' rows, the cut counts, the tail's alone calls and its notices. */
export interface TcInput {
  readonly rows: Readonly<Record<TcSession, readonly TcRow[]>>;
  /** The stats line's `cut before a baseline-refused test (PR-250)` of TC-off and TC-on. */
  readonly cutEntries: { readonly off: number; readonly on: number };
  /** TC-on's `refusedCutTailStats()`: alone calls of the stability pass and under a mutant. */
  readonly tailCalls: {
    readonly stability: number;
    readonly mutant: number;
    /** PR-393: the pack stats of the same call (PR-344). */
    readonly packs: number;
    readonly failedPacks: number;
    readonly servedFromPack: number;
  };
  /** TC-on's `al-runner-v3-refused-cut-tail` notices (messages). */
  readonly tailNotices: readonly string[];
  /** What T0 showed in TC-off and TC-on: the refused tests and the `baseline-refused-cut` notice, printed on (a1). */
  readonly t0Evidence: { readonly off: string; readonly on: string };
  /** Each session's report: `notRunAtBaseline` and `survivorsBesideUnrunTests` (PR-381), judged by (f). */
  readonly notRun: Readonly<
    Record<
      TcSession,
      {
        readonly notRunAtBaseline: readonly string[] | undefined;
        readonly caveat: { readonly survivors: number; readonly notRunTests: number } | undefined;
        /** PR-856: the report's `survivorsBesideUnrunTests.onlyAloneTests`. */
        readonly onlyAloneTests: number | undefined;
        /** R1530: each marked survivor, `<procedure> <what survivorMark says, as JSON>`. */
        readonly marks: readonly string[];
      }
    >
  >;
}

/** (f): T0, qualified as the report names it, is the one test not run at baseline in every session. */
export const TC_NOT_RUN_TEST = "Tailcut Tests.T0_Refused";

/** R1522: the sessions that prove something only while al-runner refuses one test at baseline, and that test. */
export const REFUSED_SUBJECT: Readonly<Record<string, string>> = {
  "TC-off": TC_NOT_RUN_TEST,
  "TC-on": TC_NOT_RUN_TEST,
  "TC-alone": TC_NOT_RUN_TEST,
  "TS-off": "Steps B Tests.B4_Refused",
  "TS-2": "Steps B Tests.B4_Refused",
  [V3_SA_LEG]: SA_STOPPED_TEST, // R1530: refused because of an EARLIER test, so its replacement must be too
  ...Object.fromEntries(CT_SESSIONS.map((s) => [s, CT_REFUSED_TEST])),
};

/** R1522: why the session has no subject on this build, or `undefined`. Read BEFORE its warning set, which only shows a missing code. */
export function lostSubject(
  leg: string,
  notRunAtBaseline: readonly string[] | undefined,
): string | undefined {
  const subject = REFUSED_SUBJECT[leg];
  if (subject === undefined || notRunAtBaseline?.includes(subject) === true) return undefined;
  return `${leg}: this build serves ${subject}, which must be refused at baseline: the leg has no subject. Give the test another statement that al-runner refuses (R1522). Not run at baseline: ${notRunAtBaseline?.join(", ") || "none"}`;
}

/** (f): the caveat's counts per session; TC-off has none (no survivor). */
export const TC_CAVEAT: Readonly<
  Record<TcSession, { readonly survivors: number; readonly notRunTests: number } | undefined>
> = {
  "TC-off": undefined,
  "TC-on": { survivors: 1, notRunTests: 1 },
  "TC-alone": { survivors: 2, notRunTests: 1 },
};
/**
 * (f), PR-856: TC-on's one survivor (`IsSmall` `N <= 3`) is covered by T5 only, a stable tail test. TC-alone has no cut, so
 * no survivor there is marked although every test runs alone.
 */
export const TC_ONLY_ALONE: Readonly<Record<TcSession, number | undefined>> = {
  "TC-off": undefined,
  "TC-on": 1,
  "TC-alone": undefined,
};
/** (f), R1530: the same survivor's mark names T0, whose refusal cut the codeunit. T0 ran no code of the target, so nothing else. */
export const TC_MARKS: Readonly<Record<TcSession, readonly string[]>> = {
  "TC-off": [],
  "TC-on": [`IsSmall {"onlyAloneAfter":["${TC_NOT_RUN_TEST}"]}`],
  "TC-alone": [],
};

/** The names after `<label>: ` up to `;` or the end of the list, from the stability notice (`none` is empty). */
function tcNoticeList(notice: string, label: "stable" | "unstable"): string[] | undefined {
  const m = (
    label === "stable" ? /(?:^|[ ;(])stable: ([^;]*?);/ : /unstable: ([^;(]*?)(?: \(|$)/
  ).exec(notice);
  const text = m?.[1];
  if (text === undefined) return undefined;
  return text === "none" ? [] : text.split(", ").map((s) => s.trim());
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && [...a].sort().join("|") === [...b].sort().join("|");

/**
 * TC's judge, in the pre-committed order. Returns every failure, each starting `TC:`, in order:
 * (a1) the cut fired, (a2) the tail ran, (a3) TC-on sent exactly 2 packs and none failed (PR-393), (b) the three tables per mutant, (c) TC-on equals TC-alone but for the one
 * T4-only mutant, (d) tail kills carry the note, (f) PR-381's not-run field and caveat per session. (e), the frozen
 * baseline, is the caller's (R332). (a1), (a2) and (a3) return early; (b), (c), (d) and (f) all report together.
 * Pure, so it is red-checked offline.
 */
export function judgeTailcutLeg(input: TcInput): readonly string[] {
  const fails: string[] = [];
  for (const [s, n, evidence] of [
    ["TC-off", input.cutEntries.off, input.t0Evidence.off],
    ["TC-on", input.cutEntries.on, input.t0Evidence.on],
  ] as const)
    if (n <= 0)
      fails.push(
        `TC: no PR-250 cut: ${s} read "cut before a baseline-refused test (PR-250)" ${n}, pre-committed above 0 for codeunit ${TC_CODEUNIT_ID}. T0's evidence (${s}): ${evidence || "none"}`,
      );
  if (fails.length > 0) return fails;
  const stabilityNotice = input.tailNotices.find((n) => n.includes(`codeunit ${TC_CODEUNIT_ID}:`));
  const notRun = input.tailNotices.filter(
    (n) => n.includes("stability pass was not run") || n.includes("stability pass failed"),
  );
  const stable =
    stabilityNotice === undefined ? undefined : tcNoticeList(stabilityNotice, "stable");
  const unstable =
    stabilityNotice === undefined ? undefined : tcNoticeList(stabilityNotice, "unstable");
  if (
    stable === undefined ||
    unstable === undefined ||
    !sameSet(stable, TC_STABLE_TAIL) ||
    !sameSet(unstable, TC_UNSTABLE_TAIL) ||
    input.tailCalls.mutant <= 0
  )
    fails.push(
      `TC: the tail route did not run: stability notice ${stabilityNotice === undefined ? "absent" : `"${stabilityNotice.slice(0, 400)}"`}, pre-committed stable ${TC_STABLE_TAIL.join(", ")} and unstable ${TC_UNSTABLE_TAIL.join(", ")}; tail alone calls under a mutant ${input.tailCalls.mutant}, pre-committed above 0${notRun.length > 0 ? `; ${notRun.map((n) => n.slice(0, 300)).join(" | ")}` : ""}`,
    );
  if (fails.length > 0) return fails;
  // (a3) PR-393: PR-344's packing ran live: one pack per Halve mutant, none failed. servedFromPack is recorded only.
  if (input.tailCalls.packs !== TC_PACKS || input.tailCalls.failedPacks !== 0)
    fails.push(
      `TC: packing did not run as pre-committed: packs ${input.tailCalls.packs} (pre-committed ${TC_PACKS}), failedPacks ${input.tailCalls.failedPacks} (pre-committed 0), servedFromPack ${input.tailCalls.servedFromPack} (recorded only)`,
    );
  if (fails.length > 0) return fails;
  const find = (s: TcSession, site: TcSite): TcRow[] =>
    input.rows[s].filter(
      (r) => r.procedureName === site.procedureName && r.operatorName === site.operator,
    );
  for (const s of TC_SESSIONS) {
    if (input.rows[s].length !== TC_TABLE.length)
      fails.push(`${s}: ${input.rows[s].length} mutants, pre-committed ${TC_TABLE.length}`);
    for (const site of TC_TABLE) {
      const rows = find(s, site);
      const want = site.expect[s];
      const [row] = rows;
      if (
        rows.length !== 1 ||
        row === undefined ||
        row.verdict !== want.verdict ||
        row.killingTest !== want.killingTest
      )
        fails.push(
          `${s}: ${site.procedureName} ${site.operator} is ${rows.map((r) => `${r.verdict} by ${r.killingTest ?? "no test"}`).join("; ") || "absent"}, pre-committed ${want.verdict} by ${want.killingTest ?? "no test"}`,
        );
    }
  }
  // (c) the equality TC-on = TC-alone, but for the one mutant only T4 covers (error vs survived): by name, exactly 1.
  const moved = TC_TABLE.filter((site) => {
    const [on] = find("TC-on", site);
    const [alone] = find("TC-alone", site);
    return on?.verdict !== alone?.verdict || on?.killingTest !== alone?.killingTest;
  });
  if (
    moved.length !== 1 ||
    moved[0]?.operator !== "lethal.conditional-boundary" ||
    moved[0]?.procedureName !== "IsBig"
  )
    fails.push(
      `TC: TC-on differs from TC-alone at ${moved.map((s) => `${s.procedureName} ${s.operator}`).join(", ") || "no mutant"}, pre-committed exactly IsBig lethal.conditional-boundary (error, never survived)`,
    );
  // (d)
  for (const site of TC_TABLE.filter((x) => x.tailKillOn)) {
    for (const r of find("TC-on", site))
      if (r.verdict === "killed" && r.killingTestFailure?.includes(TC_TAIL_NOTE) !== true)
        fails.push(
          `TC: TC-on ${site.procedureName} ${site.operator} was killed without the "${TC_TAIL_NOTE} ..." note`,
        );
  }
  // (f) PR-381's not-run field and caveat (amendment 3), checked even when (b)-(d) failed (only (a1) and (a2) return
  // early). `sharingACodeunit` is recorded, never judged.
  for (const s of TC_SESSIONS) {
    const got = input.notRun[s];
    const names = got.notRunAtBaseline;
    if (names === undefined || names.length !== 1 || names[0] !== TC_NOT_RUN_TEST)
      fails.push(
        `TC: ${s} notRunAtBaseline is ${names === undefined ? "absent" : JSON.stringify(names)}, pre-committed exactly ["${TC_NOT_RUN_TEST}"]`,
      );
    const want = TC_CAVEAT[s];
    const c = got.caveat;
    const ok =
      want === undefined
        ? c === undefined
        : c !== undefined && c.survivors === want.survivors && c.notRunTests === want.notRunTests;
    if (!ok)
      fails.push(
        `TC: ${s} survivors-beside-unrun-tests is ${c === undefined ? "absent" : `survivors ${c.survivors}, notRunTests ${c.notRunTests}`}, pre-committed ${want === undefined ? "absent" : `survivors ${want.survivors}, notRunTests ${want.notRunTests}`}`,
      );
    if (got.onlyAloneTests !== TC_ONLY_ALONE[s])
      fails.push(
        `TC: ${s} onlyAloneTests is ${got.onlyAloneTests ?? "absent"}, pre-committed ${TC_ONLY_ALONE[s] ?? "absent"} (PR-856)`,
      );
    if (!sameSet(got.marks, TC_MARKS[s]))
      fails.push(
        `TC: ${s} marked survivors are ${got.marks.join("; ") || "none"}, pre-committed ${TC_MARKS[s].join("; ") || "none"} (R1530)`,
      );
  }
  return fails;
}

/** The legs the itest runs when `LETHAL_ITEST_V3_LEGS` is unset, in run order. */
export function v3DefaultLegs(o: { readonly cdo: boolean; readonly tables: boolean }): string[] {
  return [
    "C",
    "S1",
    V3_S1E_LEG,
    V3_ED_LEG, // PR-679: after S1E, whose report and counters it is judged against
    V3_DB_LEG, // R948: not in V3_GATE_LEGS, as ISO is not
    V3_DBI_LEG, // R948: the per-test path, likewise
    V3_DBM_LEG, // PR-114a: the daemon baseline over several codeunits; likewise
    "S3",
    "N1",
    V3_N1E_LEG,
    V3_N1S_LEG,
    V3_O1_LEG,
    V3_ISO_LEG,
    "X",
    "L1",
    "Y-A",
    "Y-B",
    // R602: coverage on for multi-object files (MO) and single-wrapper `#if` files (WR).
    "MO",
    "WR",
    // R918: the same two on serve-entries, per mutant equal to the one-shot legs' baselines.
    "MOE",
    "WRE",
    V3_RC_LEG, // PR-144: the withheld-kill recheck; not in V3_GATE_LEGS, as ISO and DB are not
    V3_TC_LEG, // PR-347: the refused-cut tail, off / default / alone; not in V3_GATE_LEGS, as RC is not
    V3_SR_LEG, // PR-537: the shaped-survivor recheck under `auto`; not in V3_GATE_LEGS, as RC is not
    V3_TS_LEG, // PR-906: the two-step send, unset and `2`; not in V3_GATE_LEGS, as RC is not
    V3_SA_LEG, // R1530: a stopped test runs once alone and marks by statement; not in V3_GATE_LEGS, as RC is not
    V3_CT_LEG, // `--changed-tests`, after an edit of the tests and one of the app; also in V3_GATE_LEGS
    V3_K_LEG,
    ...(o.cdo ? ["D1", "D1c"] : []),
    ...(o.tables ? ["T"] : []),
  ];
}

/**
 * R913: the PASS line's note for every leg of the FULL set (corpus and tables configured) that did not
 * run, with the reason. A PASS that measured less than the full gate says so on its own line, so a
 * receipt cannot be read as the full gate. "" when every leg of the full set ran. A leg left out by
 * an explicit `LETHAL_ITEST_V3_LEGS` selection is named as "not selected"; one left out because its
 * variable is unset names the variable.
 */
export function v3PartialNote(
  ran: Readonly<Record<string, string>>,
  o: { readonly cdo: boolean; readonly tables: boolean; readonly explicitLegs: boolean },
): string {
  const full = v3DefaultLegs({ cdo: true, tables: true });
  const missing = full.filter((l) => !(l in ran));
  if (missing.length === 0) return "";
  const why = (l: string): string => {
    if ((l === "D1" || l === "D1c") && !o.cdo) return "LETHAL_ITEST_V3_CDO unset";
    if (l === "T" && !o.tables) return "LETHAL_ITEST_V3_TABLES unset";
    return o.explicitLegs ? "not selected by LETHAL_ITEST_V3_LEGS" : "not run";
  };
  const groups = new Map<string, string[]>();
  for (const l of missing) groups.set(why(l), [...(groups.get(why(l)) ?? []), l]);
  return ` (PARTIAL, not the full gate: ${[...groups].map(([w, ls]) => `${ls.join(", ")} ${w}`).join("; ")})`;
}

/** Agentflow's exact subleg list: the default set with no corpus leg and no tables leg. */
export const V3_AGENTFLOW_LEGS: readonly string[] = v3DefaultLegs({ cdo: false, tables: false });

/**
 * The legs that fail the itest, as `<leg>=<value>`. Every SELECTED leg must be in `legs` (a missing
 * one is `<leg>=missing`, so no leg drops out silently), and every leg in `legs` must be a pass,
 * except K on a candidate build, which must be exactly `V3_K_CANDIDATE_SKIP`. A run whose
 * selection leaves K out (`LETHAL_ITEST_V3_LEGS=T`, a record run of L1,Y-A,Y-B) is not judged on K.
 * Build review M2: a run in which NO leg passed (a candidate run of K alone, an empty selection)
 * is a failure, `no leg passed`: a PASS line must mean that something was measured.
 */
export function v3ItestFailures(
  legs: Readonly<Record<string, string>>,
  candidate: boolean,
  selected: readonly string[],
  /** R586c: K was asked to run on a candidate, so a skip is a failure there too. */
  kRuns = false,
): string[] {
  const out: string[] = [];
  for (const leg of selected) if (!(leg in legs)) out.push(`${leg}=missing`);
  for (const [leg, v] of Object.entries(legs)) {
    if (candidate && !kRuns && leg === V3_K_LEG && v === V3_K_CANDIDATE_SKIP) continue;
    if (v !== "pass") out.push(`${leg}=${v}`);
  }
  if (!Object.values(legs).includes("pass")) out.push("no leg passed");
  return out;
}

/**
 * R586c: `LETHAL_ITEST_V3_K_ON_CANDIDATE=1` runs K on a candidate build (the CLI-built backend gets
 * the test-only `alRunnerCandidate` seam). Unset: K is skipped there as before. Any other value is
 * refused by name.
 */
export function v3KOnCandidate(env: Readonly<Record<string, string | undefined>>): boolean {
  const v = env.LETHAL_ITEST_V3_K_ON_CANDIDATE;
  if (v === undefined) return false;
  if (v !== "1") {
    throw new Error(
      `al-runner-v3-itest-k-on-candidate-refused: LETHAL_ITEST_V3_K_ON_CANDIDATE=${JSON.stringify(v)}; allowed: 1 or unset (R586c)`,
    );
  }
  return true;
}

/**
 * Build review M4: a record run exits 3 ("baselines recorded, not a pass") only when every leg it
 * did NOT record passed. The legs that recorded (`recorded`) count as passed here; any other leg's
 * failure is returned, and the run exits 1 naming it, so a failed table never hides behind a 3.
 */
export function v3RecordRunFailures(
  legs: Readonly<Record<string, string>>,
  recorded: ReadonlySet<string>,
  candidate: boolean,
  selected: readonly string[],
): string[] {
  const asPassed = Object.fromEntries(
    Object.entries(legs).map(([l, v]) => [l, recorded.has(l) ? "pass" : v]),
  );
  return v3ItestFailures(asPassed, candidate, selected);
}

/**
 * Build review M3: one of the backend's own mutant or baseline `test` calls (`v3CallArgv`: the
 * subcommand `test`, the session's test folder LAST), never the contract probe's or the
 * predefined-symbol probe's, which run against their own scratch projects. `testDirs` holds the
 * session's test folder as given and as resolved (the backend runs the real path).
 */
export function isSessionTestCall(argv: readonly string[], testDirs: readonly string[]): boolean {
  const last = argv.at(-1);
  return argv[1] === "test" && last !== undefined && testDirs.includes(last);
}

/**
 * R602 (durable killer check). A killer: `[mutantCode, file, line, operator, killing test]` of a
 * mutant that `--mode none` (the ground truth: every green test runs against every mutant) KILLS.
 * Legs MO and WR assert each is killed by the same test with coverage ON. They live in code, NOT in
 * the R332 baselines, so a re-record of a baseline can never absorb a lost kill. Built from
 * `/coord/handoff/R-602/measure/out/{multi,wrapped}.pin.none` (pin and edge identical), mutant
 * codes at identity scheme 42.
 */
export type V3Killer = readonly [
  code: string,
  file: string,
  line: number,
  operator: string,
  test: string,
];

/** `sandbox-multiobject`: the 6 kills of `none`, plus R855's line 14 delete-additive-right. */
export const V3_MO_KILLERS: readonly V3Killer[] = [
  ["M0001", "src/MultiControl.Codeunit.al", 4, "empty-block", "ControlDoubles"],
  ["M0002", "src/MultiControl.Codeunit.al", 5, "return-value", "ControlDoubles"],
  ["M0007", "src/MultiPair.Codeunit.al", 12, "empty-block", "ReachedBothWays"],
  // PR-209 amendment 4 (§0e item 3): MO runs `--profile slim`, so these are the pre-flip codes again.
  ["M0009", "src/MultiPair.Codeunit.al", 14, "return-value", "ReachedBothWays"],
  ["M0010", "src/MultiPair.Codeunit.al", 14, "delete-additive-right", "ReachedBothWays"],
  ["M0011", "src/MultiPair.Codeunit.al", 14, "swap-additive", "ReachedBothWays"],
  ["M0012", "src/MultiPair.Codeunit.al", 15, "return-value", "ReachedBothWays"],
];

/**
 * `sandbox-wrapped`: the 60 kills of `none` plus R855's four `Grow` delete-additive-right kills
 * (predicted, proved on BC), minus M0001 and M0003 (the two `WrappedArms` kills, which the by-name
 * refusal of a two-arm wrapper costs; `judgeWrArms` pins that refusal instead). 62 rows.
 */
export const V3_WR_KILLERS: readonly V3Killer[] = [
  ["M0005", "src/WrappedPairA.Codeunit.al", 10, "empty-block", "PairPick"],
  ["M0008", "src/WrappedPairA.Codeunit.al", 12, "return-value", "PairPick"],
  ["M0009", "src/WrappedPre.Codeunit.al", 9, "empty-block", "GrowPre"],
  ["M0012", "src/WrappedPre.Codeunit.al", 11, "return-value", "GrowPre"],
  ["M0013", "src/WrappedPre.Codeunit.al", 11, "delete-additive-right", "GrowPre"],
  ["M0014", "src/WrappedPre.Codeunit.al", 11, "swap-additive", "GrowPre"],
  ["M0016", "src/WrappedPre.Codeunit.al", 35, "empty-block", "TwicePre"],
  ["M0017", "src/WrappedPre.Codeunit.al", 36, "return-value", "TwicePre"],
  ["M0018", "src/WrappedPreTwin.Codeunit.al", 9, "empty-block", "GrowPreTwin"],
  ["M0021", "src/WrappedPreTwin.Codeunit.al", 11, "return-value", "GrowPreTwin"],
  ["M0022", "src/WrappedPreTwin.Codeunit.al", 11, "delete-additive-right", "GrowPreTwin"],
  ["M0023", "src/WrappedPreTwin.Codeunit.al", 11, "swap-additive", "GrowPreTwin"],
  ["M0025", "src/WrappedPreTwin.Codeunit.al", 35, "empty-block", "TwicePreTwin"],
  ["M0026", "src/WrappedPreTwin.Codeunit.al", 36, "return-value", "TwicePreTwin"],
  ["M0027", "src/WrappedTop.Codeunit.al", 7, "empty-block", "GrowTop"],
  ["M0030", "src/WrappedTop.Codeunit.al", 9, "return-value", "GrowTop"],
  ["M0031", "src/WrappedTop.Codeunit.al", 9, "delete-additive-right", "GrowTop"],
  ["M0032", "src/WrappedTop.Codeunit.al", 9, "swap-additive", "GrowTop"],
  ["M0034", "src/WrappedTop.Codeunit.al", 32, "empty-block", "TwiceTop"],
  ["M0035", "src/WrappedTop.Codeunit.al", 34, "remove-assignment", "TwiceTop"],
  ["M0036", "src/WrappedTop.Codeunit.al", 36, "return-value", "TwiceTop"],
  ["M0037", "src/WrappedTopTwin.Codeunit.al", 7, "empty-block", "GrowTopTwin"],
  ["M0040", "src/WrappedTopTwin.Codeunit.al", 9, "return-value", "GrowTopTwin"],
  ["M0041", "src/WrappedTopTwin.Codeunit.al", 9, "delete-additive-right", "GrowTopTwin"],
  ["M0042", "src/WrappedTopTwin.Codeunit.al", 9, "swap-additive", "GrowTopTwin"],
  ["M0044", "src/WrappedTopTwin.Codeunit.al", 32, "empty-block", "TwiceTopTwin"],
  ["M0045", "src/WrappedTopTwin.Codeunit.al", 34, "remove-assignment", "TwiceTopTwin"],
  ["M0046", "src/WrappedTopTwin.Codeunit.al", 36, "return-value", "TwiceTopTwin"],
  ["M0047", "src/WrappedTrigger.Table.al", 19, "empty-block", "ClampTrigger"],
  ["M0050", "src/WrappedTrigger.Table.al", 21, "remove-assignment", "ClampTrigger"],
  ["M0051", "src/WrappedTrigger.Table.al", 21, "shift-integer", "ClampTrigger"],
  ["M0052", "src/WrappedTrigger.Table.al", 35, "empty-block", "DoubledTrigger"],
  ["M0053", "src/WrappedTrigger.Table.al", 36, "return-value", "DoubledTrigger"],
  ["M0054", "src/WrappedTriggerTwin.Table.al", 19, "empty-block", "ClampTriggerTwin"],
  ["M0057", "src/WrappedTriggerTwin.Table.al", 21, "remove-assignment", "ClampTriggerTwin"],
  ["M0058", "src/WrappedTriggerTwin.Table.al", 21, "shift-integer", "ClampTriggerTwin"],
  ["M0059", "src/WrappedTriggerTwin.Table.al", 35, "empty-block", "DoubledTriggerTwin"],
  ["M0060", "src/WrappedTriggerTwin.Table.al", 36, "return-value", "DoubledTriggerTwin"],
  ["M0064", "src/WrappedView.Page.al", 32, "empty-block", "LabelView"],
  ["M0070", "src/WrappedViewTwin.Page.al", 32, "empty-block", "LabelViewTwin"],
  ["M0076", "src/WrappedXtra.PageExt.al", 19, "empty-block", "ScaledXtra"],
  ["M0079", "src/WrappedXtra.PageExt.al", 21, "return-value", "ScaledXtra"],
  ["M0083", "src/WrappedXtraTwin.PageExt.al", 19, "empty-block", "ScaledXtraTwin"],
  ["M0086", "src/WrappedXtraTwin.PageExt.al", 21, "return-value", "ScaledXtraTwin"],
  ["M0087", "src/WrappedYBand.Report.al", 22, "empty-block", "BandYRun"],
  ["M0088", "src/WrappedYBand.Report.al", 23, "remove-assignment", "BandYRun"],
  ["M0094", "src/WrappedYBand.Report.al", 53, "shift-integer", "BandYRun"],
  ["M0095", "src/WrappedYBand.Report.al", 57, "empty-block", "BandYDirect"],
  ["M0097", "src/WrappedYBand.Report.al", 58, "conditional-boundary", "BandYDirect"],
  ["M0098", "src/WrappedYBand.Report.al", 59, "return-value", "BandYDirect"],
  ["M0099", "src/WrappedYBand.Report.al", 60, "return-value", "BandYDirect"],
  ["M0100", "src/WrappedYBand.Report.al", 64, "empty-block", "BandYRun"],
  ["M0101", "src/WrappedYBand.Report.al", 65, "return-value", "BandYRun"],
  ["M0102", "src/WrappedYBandTwin.Report.al", 22, "empty-block", "BandYRunTwin"],
  ["M0103", "src/WrappedYBandTwin.Report.al", 23, "remove-assignment", "BandYRunTwin"],
  ["M0109", "src/WrappedYBandTwin.Report.al", 53, "shift-integer", "BandYRunTwin"],
  ["M0110", "src/WrappedYBandTwin.Report.al", 57, "empty-block", "BandYDirectTwin"],
  ["M0112", "src/WrappedYBandTwin.Report.al", 58, "conditional-boundary", "BandYDirectTwin"],
  ["M0113", "src/WrappedYBandTwin.Report.al", 59, "return-value", "BandYDirectTwin"],
  ["M0114", "src/WrappedYBandTwin.Report.al", 60, "return-value", "BandYDirectTwin"],
  ["M0115", "src/WrappedYBandTwin.Report.al", 64, "empty-block", "BandYRunTwin"],
  ["M0116", "src/WrappedYBandTwin.Report.al", 65, "return-value", "BandYRunTwin"],
];

/**
 * Leg WR's pre-committed `[v3-codeunit-state-possible]` notes, `<batchIndex>/<code>` sorted (#5611:
 * BandYRun and BandYRunTwin run after BandYDirect and BandYDirectTwin in one codeunit call). They are
 * kills that stay kills; the note changes no verdict. Measured on the pin and the edge build alike.
 * Every other leg, MO included, pre-commits none. R975 (R-965 amendment 3): M0090 and M0096 lost
 * theirs, because line attribution no longer counts BandYDirectTwin as covering their trigger lines.
 * R976 (R-973 amendment 1): M0089, the same trigger's body `empty-block`, too, since it carries
 * M0090's line. The three left are the `#if`-wrapped original's, which carry no line.
 */
export const V3_WR_STATE_NOTES: readonly string[] = ["0/M0087", "0/M0088", "0/M0094"];

/** One line when the run's state notes are not exactly `want` (both as `batch/code`); else none. */
export function judgeStateNotes(got: readonly string[], want: readonly string[]): string[] {
  const g = [...got].sort().join(",");
  const w = [...want].sort().join(",");
  return g === w ? [] : [`state notes [${g}], pre-committed [${w}]`];
}

/** R602: MO and WR were measured one-shot only. A named refusal for another transport, else undefined. */
export function moWrTransportRefusal(
  leg: string,
  transport: string | undefined,
): string | undefined {
  return transport === undefined || transport === "one-shot"
    ? undefined
    : `${leg}: al-runner-v3-itest-leg-transport-refused: legs MO and WR were measured on the one-shot transport only (R602), not ${transport}`;
}

/** The fields of a report row the judges read. */
export interface V3RowFacts {
  readonly mutantCode: string;
  readonly file: string;
  readonly line: number;
  readonly operatorName: string;
  readonly verdict: string;
  readonly killingTest?: string;
  readonly failureNote?: string;
}

/**
 * One line per killer that is not killed by its test at its site; empty is a pass. A missing
 * mutant, a moved site and a kill by another test each count: the list is the ground truth, so a
 * changed identity is a difference too, never a skip.
 */
export function judgeKillers(rows: readonly V3RowFacts[], killers: readonly V3Killer[]): string[] {
  const byCode = new Map(rows.map((r) => [r.mutantCode, r]));
  const out: string[] = [];
  for (const [code, file, line, op, test] of killers) {
    const r = byCode.get(code);
    if (r === undefined) {
      out.push(
        `${code} (${file}:${line} ${op}) is missing from the run, \`none\` killed it by ${test}`,
      );
      continue;
    }
    const at = `${r.file.replace(/\\/g, "/")}:${r.line} ${r.operatorName}`;
    if (at !== `${file}:${line} lethal.${op}`) {
      out.push(`${code} is at ${at}, the killer list has ${file}:${line} lethal.${op}`);
    } else if (r.verdict !== "killed" || r.killingTest !== test) {
      out.push(
        `${code} (${file}:${line} ${op}) is ${r.verdict}${r.killingTest !== undefined ? ` by ${r.killingTest}` : ""}, \`none\` killed it by ${test}`,
      );
    }
  }
  return out;
}

const WR_ARMS_FILE = "src/WrappedArms.Codeunit.al";

/**
 * Leg WR's by-name refusal: exactly four `WrappedArms` rows, each `no-coverage` with `refusal` as
 * its note, and no other row carrying that note. Empty is a pass. PR-209 amendment 6 item 1: four since condition-true
 * is default-on (`Pick` gains one; the BC twin `bcdev.wrapped.baseline.json` holds the same four), three before.
 */
export function judgeWrArms(rows: readonly V3RowFacts[], refusal: string): string[] {
  const out: string[] = [];
  const arms = rows.filter((r) => r.file.replace(/\\/g, "/") === WR_ARMS_FILE);
  if (arms.length !== 4) out.push(`${arms.length} WrappedArms row(s), pre-committed 4`);
  for (const r of arms) {
    if (r.verdict !== "no-coverage" || r.failureNote !== refusal) {
      out.push(
        `${r.mutantCode} (WrappedArms) is ${r.verdict}, note ${JSON.stringify(r.failureNote)}; pre-committed no-coverage with the refusal`,
      );
    }
  }
  for (const r of rows) {
    if (r.file.replace(/\\/g, "/") !== WR_ARMS_FILE && r.failureNote === refusal) {
      out.push(`${r.mutantCode} (${r.file}) carries the WrappedArms refusal`);
    }
  }
  return out;
}

/**
 * K's `alRunnerV3` section: what a user writes when they rely on the defaults, so NO `coverage`
 * and NO `transport` key (R387/R394's question, asked of v3).
 */
export function legKSection(o: {
  readonly path: string;
  readonly packagesDir: string;
  readonly bcVersion: string;
  readonly alcPath: string;
  readonly cacheDir: string;
  /** R938: required since an unknown environment is refused. */
  readonly environment: "saas" | "onprem";
}): Record<string, string> {
  return {
    environment: o.environment,
    path: o.path,
    packagesDir: o.packagesDir,
    bcVersion: o.bcVersion,
    alcPath: o.alcPath,
    cacheDir: o.cacheDir,
  };
}

/** The file whose 4 mutants no test reaches on `sandbox-app` (`ALRUNNER_FIGURES.noCoverageFile`). */
const NO_COVERAGE_FILE = "SandboxPricing.Codeunit.al";

/** What K measured, beside the per-mutant comparison with `bcdev.baseline.json`. */
export interface LegKFacts {
  /** The built backend's `capabilities().coverage`. */
  readonly coverage: string;
  /** `inRunStopIsBudget`: true on one-shot, false on serve-entries (R635). */
  readonly inRunStopIsBudget: boolean | undefined;
  /** Serve daemons the CLI-built backend spawned. */
  readonly serveSpawns: number;
  /** One-shot `test` calls it spawned. */
  readonly oneShotTestCalls: number;
  /** `AL_RUNNER_V3_NOT_AUTHORITATIVE` was printed while the backend was built. */
  readonly warned: boolean;
  /** The file of each `no-coverage` mutant. */
  readonly noCoverageFiles: readonly string[];
}

/** K's pre-committed facts; each that moved is one line. Empty is a pass. */
export function judgeLegK(f: LegKFacts): string[] {
  const out: string[] = [];
  if (f.coverage !== "al-runner")
    out.push(`K: coverage ${JSON.stringify(f.coverage)} by default, pre-committed "al-runner"`);
  // R761 (pre-commitment master a86927e1): the default is serve-entries where proven, and K's
  // sandbox-app is proven (plain names, no MO/WR shapes, no resume), so K serves. R948 (pre-commitment
  // amendment 3, master bf8a68cf): cli.ts runs the baseline through its own daemon, so two daemons
  // (the baseline's and the mutant phase's), and the one one-shot call is now the cross-check sample of
  // K's single test codeunit, no longer the baseline.
  if (f.inRunStopIsBudget !== false)
    out.push("K: the default transport is not serve-entries (inRunStopIsBudget is not false)");
  if (f.serveSpawns !== 2) out.push(`K: ${f.serveSpawns} serve daemon(s) spawned, pre-committed 2`);
  if (f.oneShotTestCalls !== 1)
    out.push(
      `K: ${f.oneShotTestCalls} one-shot test call(s), pre-committed 1 (the daemon baseline's cross-check sample)`,
    );
  if (!f.warned) out.push("K: AL_RUNNER_V3_NOT_AUTHORITATIVE was not printed");
  const off = f.noCoverageFiles.filter((p) => !p.replace(/\\/g, "/").endsWith(NO_COVERAGE_FILE));
  // PR-209 amendment 9 addendum: 6 (DiscountedPrice condition-true joins; bcdev.baseline.json), was 5.
  if (f.noCoverageFiles.length !== 6 || off.length > 0)
    out.push(
      `K: ${f.noCoverageFiles.length} no-coverage mutant(s) (${off.length} outside ${NO_COVERAGE_FILE}), pre-committed 6, all in ${NO_COVERAGE_FILE}`,
    );
  return out;
}

/**
 * PR-340 (S1): the carry gate's "the daemon is clean after a walk" pin only means something when an
 * ORDINARY serve request goes to the lane's daemon AFTER the last walk. `order` is the run's events in
 * time: "walk" at the first send of each walk that REALLY sent (a call that sends nothing leaves no mark),
 * "close" for each `serve-daemon-closed`, and "req:<kind>" for each `serve-request-timed`. A prefetch that
 * came before every walk does not count (every mutant's prefetch rows predate the walks), and a request
 * that follows a daemon close does not either: it ran on a FRESH daemon, which proves nothing about the
 * walked one. Returns the problem, or `undefined` when the order holds.
 */
export function judgeCarryOrder(order: readonly string[]): string | undefined {
  const lastWalk = order.lastIndexOf("walk");
  if (lastWalk < 0) return "no walk ran in the walk arm";
  const after = order.slice(lastWalk + 1);
  const firstReq = after.findIndex((e) => e === "req:live" || e === "req:prefetch");
  if (firstReq < 0)
    return "no ordinary serve request came after the last walk, so the after-walk pin would be empty";
  return after.slice(0, firstReq).includes("close")
    ? "the lane's daemon was closed between the last walk and the next ordinary request, which ran on a fresh daemon: the pin would prove nothing about the walked one"
    : undefined;
}
