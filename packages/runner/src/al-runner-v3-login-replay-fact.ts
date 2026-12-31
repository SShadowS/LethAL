/**
 * PR-918 step 1 (PR-443 r2, with the changes of `docs/superpowers/specs/2026-11-25-pr443-login-replay-fact.md`): the
 * leg-C fact `login-replay`. GATE-ONLY, like `stop-groups`: `loginReplayFor` (al-runner-v3-pins.ts) reads the build's
 * record, never a session's own measurement. The corpus is three invented apps (a stand-in login `--dep`, the PR-443
 * app, the PR-918 app), run on OFF / ON / ON+CHECK daemons in both isolation modes, with test data OFF by design.
 *
 * Why the pins are what they are: a login that writes IsolatedStorage IS imaged and replayed (upstream al-runner #10124,
 * commit 86112a1082), and a recording also serves other test codeunits (#11026, R1518).
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { AlRunnerServer, type ServerSpawnFn, defaultServerSpawn } from "./al-runner-server";
import { v3TestDataOffNote } from "./al-runner-v3-backend";
import type { V3ContractVerdict, V3ProbeEnv } from "./al-runner-v3-contract";
import { v3MutantDaemonEnv } from "./al-runner-v3-seed";
import { absToolPath } from "./publisher";

export const LOGIN_REPLAY_FACT_NAME = "login-replay";

/** `measured` starts with this when the build has no login-replay switch (ON prints no `login start:` line). */
export const LOGIN_REPLAY_ABSENT_PREFIX = "absent:";
/** `measured` starts with this when the rows are not the pinned ones: the probe is dead or the build is wrong. */
export const LOGIN_REPLAY_DEAD_PREFIX = "dead probe:";

// ---- the corpus: invented AL --------------------------------------------------------------------------------------

const APP_PUBLISHER = "LethAL Repro";
const LOGIN_APP_ID = "82110000-0000-4000-8000-000000000420";
const dep = `"dependencies":[{"id":"${LOGIN_APP_ID}","name":"PR420 Login Stand-in","publisher":"${APP_PUBLISHER}","version":"1.0.0.0"}]`;

const LOGIN_APP_JSON = `{"id":"${LOGIN_APP_ID}","name":"PR420 Login Stand-in","publisher":"${APP_PUBLISHER}","version":"1.0.0.0","platform":"28.0.0.0","runtime":"17.0","idRanges":[{"from":1,"to":2000}],"dependencies":[]}`;

/** PR-420's stand-in login, a `--dep` app: OnAfterLogin -> OnRegisterManualSetup. */
const LOGIN_AL = `table 1990 "Guided Experience Item" { fields { field(1; "Object ID"; Integer) { } } keys { key(PK; "Object ID") { Clustered = true; } } }
table 1996 "Checklist Setup" { fields { field(1; K; Code[10]) { } } keys { key(PK; K) { Clustered = true; } } }
codeunit 150 "System Initialization" { [IntegrationEvent(false, false, true)] internal procedure OnAfterLogin() begin end; }
codeunit 151 "System Initialization Impl."
{
    SingleInstance = true;
    [EventSubscriber(ObjectType::Codeunit, Codeunit::"Company Triggers", 'OnCompanyOpenCompleted', '', false, false)]
    local procedure InitCompany() var SystemInitialization: Codeunit "System Initialization"; begin SystemInitialization.OnAfterLogin(); end;
}
codeunit 1990 "Guided Experience"
{
    procedure InsertAssistedSetup(ObjectID: Integer) var G: Record "Guided Experience Item"; begin G."Object ID" := ObjectID; G.Insert(); end;
    procedure Register() begin OnRegisterManualSetup(); end;
    [IntegrationEvent(false, false)] local procedure OnRegisterManualSetup() begin end;
}
codeunit 1997 "Checklist Events"
{
    [EventSubscriber(ObjectType::Codeunit, Codeunit::"System Initialization", 'OnAfterLogin', '', false, false)]
    local procedure OnAfterLogIn() var S: Record "Checklist Setup"; G: Codeunit "Guided Experience";
    begin
        if S.Get('') then exit;
        G.Register();
        S.Insert();
    end;
}
`;

const P443_APP_JSON = `{"id":"82110000-0000-4000-8000-000000000443","name":"PR443 Login Probe","publisher":"${APP_PUBLISHER}","version":"1.0.0.0","platform":"28.0.0.0","runtime":"17.0","idRanges":[{"from":50830,"to":50849}],"resourceFolders":["LethALResources"],${dep}}`;

/**
 * The PR-443 app. Its login path (`P443 Login Writer`) reads the BODY file `active-mutant.txt` (through `P443 Key`) and
 * writes DISTINCT values per key (NONE 1, M1 2, M2 3) into every channel a later test reads. Only M2's login writes
 * IsolatedStorage. THE E CASE depends on this: "login reads the body file: entry 2 never replays". Editing the
 * login to stop reading the file leaves the case testing nothing; `al-runner-v3-login-replay-fact.test.ts` pins the read.
 */
const P443_AL = `codeunit 50830 "P443 Key"
{
    procedure Index(): Integer
    var
        Res: Text;
    begin
        Res := NavApp.GetResourceAsText('active-mutant.txt');
        case Res of
            'NONE':
                exit(1);
            'M1':
                exit(2);
            'M2':
                exit(3);
        end;
        exit(9);
    end;
}

table 50831 "P443 Buf"
{
    fields
    {
        field(1; "Entry No."; Integer) { }
    }
    keys
    {
        key(PK; "Entry No.") { Clustered = true; }
    }
}

codeunit 50832 "P443 Login State"
{
    SingleInstance = true;

    var
        Value: Integer;
        TempBuf: Record "P443 Buf" temporary;
        Sub: Codeunit "P443 Manual Sub";

    procedure SetValue(V: Integer)
    begin
        Value := V;
    end;

    procedure GetValue(): Integer
    begin
        exit(Value);
    end;

    procedure AddTemp(N: Integer)
    begin
        TempBuf.Init();
        TempBuf."Entry No." := N;
        if TempBuf.Insert() then;
    end;

    procedure TempList(): Text
    var
        T: Text;
    begin
        if TempBuf.FindSet() then
            repeat
                T += Format(TempBuf."Entry No.") + ';';
            until TempBuf.Next() = 0;
        exit(T);
    end;

    procedure BindSub()
    begin
        if BindSubscription(Sub) then;
    end;
}

codeunit 50833 "P443 Events"
{
    [IntegrationEvent(false, false)]
    procedure OnPing(var Hits: Integer)
    begin
    end;

    procedure Ping(): Integer
    var
        Hits: Integer;
    begin
        OnPing(Hits);
        exit(Hits);
    end;
}

codeunit 50834 "P443 Manual Sub"
{
    EventSubscriberInstance = Manual;

    [EventSubscriber(ObjectType::Codeunit, Codeunit::"P443 Events", 'OnPing', '', false, false)]
    local procedure HandlePing(var Hits: Integer)
    begin
        Hits += 1;
    end;
}

codeunit 50835 "P443 Login Writer"
{
    [EventSubscriber(ObjectType::Codeunit, Codeunit::"Guided Experience", 'OnRegisterManualSetup', '', false, false)]
    local procedure WriteFromLogin()
    var
        K: Codeunit "P443 Key";
        G: Codeunit "Guided Experience";
        State: Codeunit "P443 Login State";
        Buf: Record "P443 Buf";
        I: Integer;
    begin
        I := K.Index();
        G.InsertAssistedSetup(50800 + I);
        WorkDate(DMY2Date(1, 1, 2030 + I));
        GlobalLanguage(1030 + I);
        State.SetValue(100 + I);
        State.AddTemp(200 + I);
        State.BindSub();
        Buf.Init();
        Buf."Entry No." := 300 + I;
        if Buf.Insert() then;
        // Only M2's login writes IsolatedStorage (upstream al-runner #10124 images and replays such a login).
        if I = 3 then
            IsolatedStorage.Set('P443', Format(400 + I), DataScope::Module);
        if not NumberSequence.Exists(StrSubstNo('P443Seq%1', I)) then
            NumberSequence.Insert(StrSubstNo('P443Seq%1', I), 500, 1);
    end;
}

codeunit 50836 "P443 Report"
{
    procedure Text(): Text
    var
        Item: Record "Guided Experience Item";
        State: Codeunit "P443 Login State";
        Events: Codeunit "P443 Events";
        Buf: Record "P443 Buf";
        Iso: Text;
        Rows: Text;
        Bufs: Text;
        Seqs: Text;
        I: Integer;
    begin
        if Item.FindSet() then
            repeat
                Rows += Format(Item."Object ID") + ';';
            until Item.Next() = 0;
        if Buf.FindSet() then
            repeat
                Bufs += Format(Buf."Entry No.") + ';';
            until Buf.Next() = 0;
        if not IsolatedStorage.Get('P443', DataScope::Module, Iso) then
            Iso := '-';
        for I := 1 to 3 do
            if NumberSequence.Exists(StrSubstNo('P443Seq%1', I)) then
                Seqs += Format(I) + ';';
        exit(StrSubstNo('items=%1 workdate=%2 language=%3 si=%4 temp=%5 manual=%6 rows=%7 iso=%8 seq=%9',
            Rows, Format(WorkDate(), 0, 9), GlobalLanguage(), State.GetValue(), State.TempList(), Events.Ping(), Bufs, Iso,
            Seqs));
    end;
}

codeunit 50840 "P443 Tests A"
{
    Subtype = Test;

    [Test]
    procedure A1_KeyRow()
    var
        Item: Record "Guided Experience Item";
    begin
        if not Item.Get(50801) then
            Error('no NONE row');
    end;

    [Test]
    procedure A2_State()
    var
        R: Codeunit "P443 Report";
    begin
        Error('A %1', R.Text());
    end;
}

codeunit 50841 "P443 Tests B"
{
    Subtype = Test;

    [Test]
    procedure B1_KeyRow()
    var
        Item: Record "Guided Experience Item";
    begin
        if not Item.Get(50801) then
            Error('no NONE row');
    end;

    [Test]
    procedure B2_State()
    var
        R: Codeunit "P443 Report";
    begin
        Error('B %1', R.Text());
    end;
}
`;

const P918_APP_JSON = `{"id":"82110000-0000-4000-8000-000000000918","name":"PR918 Start-file Probe","publisher":"${APP_PUBLISHER}","version":"1.0.0.0","platform":"28.0.0.0","runtime":"17.0","idRanges":[{"from":50850,"to":50869}],"resourceFolders":["LethALResources"],${dep}}`;

/**
 * The PR-918 app. Its login reads the START file `start-mutant.txt` and IsolatedStorage key `P918K`, never the body file
 * `active-mutant.txt`; the tests (C, D, F) report what their login saw plus the body file. F2 writes K from the body file.
 */
const P918_AL = `codeunit 50850 "P918 Login State"
{
    SingleInstance = true;

    var
        StartSeen: Text;
        IsoSeen: Text;

    procedure SetSeen(S: Text; I: Text)
    begin
        StartSeen := S;
        IsoSeen := I;
    end;

    procedure Report(Tag: Text): Text
    begin
        exit(StrSubstNo('%1 start=%2 iso=%3 body=%4', Tag, StartSeen, IsoSeen, NavApp.GetResourceAsText('active-mutant.txt')));
    end;
}

codeunit 50851 "P918 Login Reader"
{
    [EventSubscriber(ObjectType::Codeunit, Codeunit::"Guided Experience", 'OnRegisterManualSetup', '', false, false)]
    local procedure ReadFromLogin()
    var
        State: Codeunit "P918 Login State";
        V: Text;
    begin
        if not IsolatedStorage.Get('P918K', DataScope::Module, V) then
            V := '-';
        State.SetSeen(NavApp.GetResourceAsText('start-mutant.txt'), V);
    end;
}

codeunit 50860 "P918 Tests C"
{
    Subtype = Test;

    [Test]
    procedure C1_State()
    var
        State: Codeunit "P918 Login State";
    begin
        Error(State.Report('C'));
    end;
}

codeunit 50861 "P918 Tests D"
{
    Subtype = Test;

    [Test]
    procedure D1_State()
    var
        State: Codeunit "P918 Login State";
    begin
        Error(State.Report('D'));
    end;
}

codeunit 50862 "P918 Tests F"
{
    Subtype = Test;

    [Test]
    procedure F1_State()
    var
        State: Codeunit "P918 Login State";
    begin
        Error(State.Report('F'));
    end;

    [Test]
    procedure F2_Write()
    begin
        // Passes, so nothing rolls the write back on an error: the next entry's login may read it.
        IsolatedStorage.Set('P918K', NavApp.GetResourceAsText('active-mutant.txt'), DataScope::Module);
    end;
}
`;

export const LOGIN_REPLAY_APP_SOURCES = {
  login: { appJson: LOGIN_APP_JSON, al: LOGIN_AL },
  p443: { appJson: P443_APP_JSON, al: P443_AL },
  p918: { appJson: P918_APP_JSON, al: P918_AL },
} as const;

// ---- the requests and the pins ------------------------------------------------------------------------------------

export type LoginReplayApp = "p443" | "p918";
export const LOGIN_REPLAY_MODES = ["test", "codeunit"] as const;
export const LOGIN_REPLAY_ARMS = ["off", "on", "on-check"] as const;
type Arm = (typeof LOGIN_REPLAY_ARMS)[number];

/** The test codeunit of each letter. */
const CODEUNIT: Readonly<Record<string, number>> = {
  A: 50840,
  B: 50841,
  C: 50860,
  D: 50861,
  F: 50862,
};

/** PR-443 app, per request: `KEY@codeunit`, key in {NONE, M1, M2}. R1 is case E: the login reads the BODY file. */
const P443_ORDERS: readonly (readonly string[])[] = [
  ["NONE@A", "M1@A", "NONE@A"],
  ["M1@A", "M1@B", "NONE@B"],
  ["NONE@A", "M1@B", "NONE@B"],
  ["M1@A", "M2@A", "NONE@A"],
  ["M2@B", "NONE@B", "M2@A"],
];
/** PR-918 app, per request: `codeunit:start:body`. R1 is C and D (one recording for both), R2 C (the start file), R3 F. */
const P918_ORDERS: readonly (readonly string[])[] = [
  ["C:S1:B1", "D:S1:B1", "C:S1:B2", "D:S2:B1"],
  ["C:S1:B1", "C:S2:B1", "C:S1:B2", "C:S1:B1"],
  ["F:S1:v1", "F:S1:v2", "F:S1:v1"],
];
const ORDERS: Readonly<Record<LoginReplayApp, readonly (readonly string[])[]>> = {
  p443: P443_ORDERS,
  p918: P918_ORDERS,
};

/** What each request proves, named in `measured` when a pin fails. */
export const LOGIN_REPLAY_CASES: Readonly<Record<LoginReplayApp, readonly string[]>> = {
  p443: [
    "E: login reads the body file: entry 2 never replays, entry 3 replays and reports NONE's values",
    "the login never reads the codeunit: M1@B takes M1@A's recording (al-runner #11026)",
    "replay across test codeunits",
    "M2's login writes IsolatedStorage: imaged and replayed since c45721d7d (al-runner #10124, 86112a1082)",
    "M2 replayed for both test codeunits, and the rows still read iso=403",
  ],
  p918: [
    "C and D: the login never reads the codeunit: D1 takes C1's recording (al-runner #11026), D2 (start S2) does not replay",
    "C: login reads the start file: entry 2 (S2) never replays, entries 3 and 4 replay",
    "F: a test body's IsolatedStorage write never reaches the next entry's login, so a replay cannot lose or keep it wrongly",
  ],
};

interface Pin {
  /** ON `login start:` cumulative counts, per request. */
  readonly replayed: readonly number[];
  readonly kept: readonly number[];
  readonly notImaged: readonly number[];
  /** ON+CHECK `login replay check:` and `replay vs run`, per request. */
  readonly sessions: readonly number[];
  readonly compared: readonly number[];
  readonly replayVsRun: readonly number[];
}
/**
 * R1518: the counts since al-runner #11026, where a recording also serves other test codeunits unless its login read the
 * codeunit. The reason for each count: `docs/superpowers/specs/2026-12-29-r1518-login-replay-pins.md`. Both isolation modes
 * alike. An older build replays less (c45721d7d: 9 of 15 and 6 of 11), so it reads `diverged` here.
 */
export const LOGIN_REPLAY_PINS: Readonly<Record<LoginReplayApp, Pin>> = {
  p443: {
    replayed: [1, 4, 7, 9, 12],
    kept: [2, 2, 2, 3, 3],
    notImaged: [0, 0, 0, 0, 0],
    sessions: [3, 6, 9, 12, 15],
    compared: [1, 4, 7, 9, 12],
    replayVsRun: [1, 4, 7, 9, 12],
  },
  p918: {
    replayed: [2, 6, 9],
    kept: [2, 2, 2],
    notImaged: [0, 0, 0],
    sessions: [4, 8, 11],
    compared: [2, 6, 9],
    replayVsRun: [2, 6, 9],
  },
};

const entryId = (i: number, x: string): string => `e${i}-${x.replaceAll(":", "")}`;
const KEY_INDEX: Readonly<Record<string, number>> = { NONE: 1, M1: 2, M2: 3 };

/** The exact rows of one request (the same for OFF, ON and ON+CHECK, in both modes): `entry:test:status(message)`. */
export function expectedLoginReplayRows(app: LoginReplayApp, request: number): string[] {
  const order = ORDERS[app][request] ?? [];
  return order.flatMap((x, i) => {
    if (app === "p443") {
      const [key = "", cu = ""] = x.split("@");
      const n = KEY_INDEX[key] ?? 0;
      const id = `e${i}-${x}`;
      return [
        `${id}:${cu}1_KeyRow:${n === 1 ? "pass" : "fail(no NONE row)"}`,
        `${id}:${cu}2_State:fail(${cu} items=5080${n}; workdate=203${n}-01-01 language=103${n} si=10${n} temp=20${n}; manual=1 rows=30${n}; iso=${n === 3 ? "403" : "-"} seq=${n};)`,
      ];
    }
    const [cu = "", s = "", b = ""] = x.split(":");
    const id = entryId(i, x);
    // iso=- everywhere, OFF included (judge rule F): a K value in any row is a move, never `matches`.
    return [
      `${id}:${cu}1_State:fail(${cu} start=${s} iso=- body=${b})`,
      ...(cu === "F" ? [`${id}:F2_Write:pass`] : []),
    ];
  });
}

// ---- the judge ---------------------------------------------------------------------------------------------------

export interface LoginReplayRequestRead {
  /** `entry:test:status(message)` per streamed row, in order. */
  readonly rows: readonly string[];
  /** This request's own lines starting `login start:` / `login replay check:`, trimmed. */
  readonly lines: readonly string[];
}
export type LoginReplayDaemonRead =
  | { readonly requests: readonly LoginReplayRequestRead[]; readonly dataOff: boolean }
  | { readonly unmeasurable: string };
/** Keyed `<app>/<mode>-<arm>`, 2 apps x 2 modes x 3 arms. */
export type LoginReplayRead = Readonly<Record<string, LoginReplayDaemonRead>>;

export const loginReplayKey = (app: LoginReplayApp, mode: string, arm: string): string =>
  `${app}/${mode}-${arm}`;

// R1518: al-runner names the reasons behind three of the counts, `1 refused by the gate (1: single instances moved in)`. The
// judge below pins each of those counts, so a reason alone never makes a difference and never hides one.
const START =
  /^login start: (\d+) replayed, (\d+) kept \([\d.]+ MB\), (\d+) not imaged(?: \(\d+: .+?\))?, (\d+) too large, (\d+) refused by the gate(?: \(\d+: .+?\))?, (\d+) no key(?: \(\d+: .+?\))?(?:; replay vs run: (\d+) checked, (\d+) differ(?:; no kept start: (\d+))?)?$/;
/** PR-918: one `login start:` line as numbers (they start again at a walk, R1518), or `undefined` when it does not parse. */
export function parseLoginStartLine(line: string):
  | {
      readonly replayed: number;
      readonly kept: number;
      readonly notImaged: number;
      readonly tooLarge: number;
      readonly refused: number;
      readonly noKey: number;
    }
  | undefined {
  const m = START.exec(line.trim());
  if (m === null) return undefined;
  const n = (i: number): number => Number(m[i]);
  return {
    replayed: n(1),
    kept: n(2),
    notImaged: n(3),
    tooLarge: n(4),
    refused: n(5),
    noKey: n(6),
  };
}
const CHECK =
  /^login replay check: (\d+) sessions over \d+ keys \(a key seen before: \d+ sessions, \d+%\), (\d+) compared, (\d+) differ(?:; across test codeunits: (\d+) compared, (\d+) differ)?$/;
// R1518: a CHECK daemon prints one of two pairs. Before al-runner #11026 the check line ends in `across test codeunits`; since
// then it does not, and the start line ends in `no kept start`. `START` group 9 and `CHECK` group 4 tell them apart: the
// judge refuses a line that fits neither, and one old line beside one new line.

/**
 * The `login-replay` verdict (pure). `matches` only when ALL hold, in both isolation modes, for both apps:
 * 1. every daemon answered and its stderr carried LethAL's own test-data-off note (the fact is measured with test data
 *    OFF, by design); else `unmeasurable`;
 * 2. the rows of OFF, ON and ON+CHECK are EXACTLY the pinned rows (including the F case's OFF rows `iso=-`; rows that
 *    merely agree with each other never give `matches`); else `diverged`, `measured` starting `dead probe:`;
 * 3. OFF prints no `login start:` / `login replay check:` line; ON prints exactly one `login start:` per request with
 *    replayed / kept / not imaged equal to the pins and 0 too large, 0 refused, 0 no key; ON+CHECK prints one of each
 *    with sessions, compared and replay-vs-run equal to the pins; every `N differ` and `no kept start` is 0; a line that
 *    does not parse, or an old line beside a new one (R1518), is a difference.
 * `absent` (recorded `diverged`, `measured` starting `absent:`): rows right, and no ON daemon printed a `login start:` line
 * (a build without the switch). Anything else failing is `diverged`.
 */
export function judgeLoginReplay(read: LoginReplayRead): {
  readonly verdict: V3ContractVerdict;
  readonly measured: string;
} {
  const apps = Object.keys(ORDERS) as LoginReplayApp[];
  const keys = apps.flatMap((app) =>
    LOGIN_REPLAY_MODES.flatMap((m) =>
      LOGIN_REPLAY_ARMS.map((a) => ({ app, m, a, k: loginReplayKey(app, m, a) })),
    ),
  );
  const missing: string[] = [];
  for (const { app, k } of keys) {
    const d = read[k];
    if (d === undefined) missing.push(`${k}: no answer`);
    else if ("unmeasurable" in d) missing.push(`${k}: ${d.unmeasurable}`);
    else if (!d.dataOff)
      missing.push(
        `${k}: test data is ON or its stderr has no data-off note (the fact is measured with data off)`,
      );
    else if (d.requests.length !== ORDERS[app].length)
      missing.push(`${k}: ${d.requests.length} requests answered, expected ${ORDERS[app].length}`);
  }
  const ids = read[LOGIN_IDS_CASE_KEY];
  if (ids === undefined) missing.push(`${LOGIN_IDS_CASE_KEY}: no answer`);
  else if ("unmeasurable" in ids) missing.push(`${LOGIN_IDS_CASE_KEY}: ${ids.unmeasurable}`);
  else if (!ids.dataOff)
    missing.push(`${LOGIN_IDS_CASE_KEY}: test data is ON or its stderr has no data-off note`);
  else if (ids.requests.length !== LOGIN_IDS_CASE_REQUESTS.length)
    missing.push(
      `${LOGIN_IDS_CASE_KEY}: ${ids.requests.length} requests answered, expected ${LOGIN_IDS_CASE_REQUESTS.length}`,
    );
  if (missing.length > 0) return { verdict: "unmeasurable", measured: missing.join("; ") };

  const dead: string[] = [];
  const diffs: string[] = [];
  let onStarts = 0;
  // case 3: a login that asks no mutation id; the nonce request must NOT replay (R1223), the plain ones must
  if (ids !== undefined && !("unmeasurable" in ids)) {
    for (const [i, r] of ids.requests.entries()) {
      const where = `${LOGIN_IDS_CASE_KEY} request ${i + 1} [case 3: ${LOGIN_IDS_CASE_REQUESTS[i] ?? "?"}]`;
      const want = loginIdsCaseRows(i);
      if (JSON.stringify(r.rows) !== JSON.stringify(want))
        dead.push(
          `${where}: rows ${JSON.stringify(r.rows).slice(0, 400)}, pinned ${JSON.stringify(want)}`,
        );
      const [s0, ...more] = r.lines;
      const sm = s0 === undefined ? null : START.exec(s0);
      if (more.length > 0 || sm === null) {
        // no line at all on every daemon is `absent` (read below); a line that does not parse is a difference
        if (s0 !== undefined || more.length > 0)
          diffs.push(
            `${where}: ${r.lines.length} lines, the first ${JSON.stringify(s0 ?? "").slice(0, 200)} (one parsing 'login start:' line expected)`,
          );
        else diffs.push(`${where}: no 'login start:' line`);
        continue;
      }
      const got = [1, 2, 3, 4, 5, 6].map((g) => Number(sm[g]));
      const exp = [
        LOGIN_IDS_CASE_PINS.replayed[i] ?? -1,
        LOGIN_IDS_CASE_PINS.kept[i] ?? -1,
        0,
        0,
        0,
        0,
      ];
      if (got.some((v, j) => v !== exp[j]) || sm[7] !== undefined)
        diffs.push(
          `${where}: replayed/kept/not imaged/too large/refused/no key ${got.join("/")}${sm[7] !== undefined ? " with a 'replay vs run' suffix (CHECK mode is on)" : ""}, pinned ${exp.join("/")}`,
        );
    }
  }
  for (const { app, a, k } of keys) {
    const d = read[k];
    if (d === undefined || "unmeasurable" in d) continue;
    const pin = LOGIN_REPLAY_PINS[app];
    for (const [i, r] of d.requests.entries()) {
      const where = `${k} request ${i + 1} [${LOGIN_REPLAY_CASES[app][i] ?? "?"}]`;
      const want = expectedLoginReplayRows(app, i);
      if (JSON.stringify(r.rows) !== JSON.stringify(want))
        dead.push(
          `${where}: rows ${JSON.stringify(r.rows).slice(0, 400)}, pinned ${JSON.stringify(want).slice(0, 400)}`,
        );
      const starts = r.lines.filter((l) => l.startsWith("login start:"));
      const checks = r.lines.filter((l) => l.startsWith("login replay check:"));
      const n = (arr: readonly number[]): number => arr[i] ?? -1;
      if (a === "off") {
        if (r.lines.length > 0)
          diffs.push(`${where}: OFF printed ${JSON.stringify(r.lines[0]).slice(0, 200)}`);
        continue;
      }
      onStarts += starts.length; // ON and ON+CHECK: absent only when neither printed a start line
      const [s0] = starts;
      const sm = s0 === undefined ? null : START.exec(s0);
      const [c0] = checks;
      const cm = c0 === undefined ? null : CHECK.exec(c0);
      const num = (x: RegExpExecArray | null, g: number): number => Number(x?.[g] ?? Number.NaN);
      if (starts.length !== 1 || sm === null) {
        diffs.push(
          `${where}: ${starts.length} 'login start:' lines${s0 !== undefined && sm === null ? ` (does not parse: ${s0.slice(0, 200)})` : ""}`,
        );
      } else if (a === "on") {
        const got = [num(sm, 1), num(sm, 2), num(sm, 3), num(sm, 4), num(sm, 5), num(sm, 6)];
        const exp = [n(pin.replayed), n(pin.kept), n(pin.notImaged), 0, 0, 0];
        if (got.some((v, j) => v !== exp[j]) || checks.length > 0 || sm[7] !== undefined)
          diffs.push(
            `${where}: ON replayed/kept/not imaged/too large/refused/no key ${got.join("/")}, pinned ${exp.join("/")}${checks.length > 0 || sm[7] !== undefined ? ", and a check line or a replay-vs-run suffix on a non-CHECK daemon" : ""}`,
          );
      } else {
        // PR-918 read, MUST 1: the CHECK daemon's start line is pinned too (c45721d7d: replayed 0 on every request, kept = ON's)
        const sGot = [num(sm, 1), num(sm, 2), num(sm, 3), num(sm, 4), num(sm, 5), num(sm, 6)];
        const sExp = [0, n(pin.kept), n(pin.notImaged), 0, 0, 0];
        if (sGot.some((v, j) => v !== sExp[j]))
          diffs.push(
            `${where}: CHECK 'login start:' replayed/kept/not imaged/too large/refused/no key ${sGot.join("/")}, pinned ${sExp.join("/")}`,
          );
        if (checks.length !== 1 || cm === null)
          diffs.push(
            `${where}: ${checks.length} 'login replay check:' lines${c0 !== undefined && cm === null ? ` (does not parse: ${c0.slice(0, 200)})` : ""}`,
          );
        else {
          const got = [num(cm, 1), num(cm, 2), num(sm, 7)];
          const exp = [n(pin.sessions), n(pin.compared), n(pin.replayVsRun)];
          const old = cm[4] !== undefined;
          // the across count itself has no pin: only builds before #11026 print it, and their other counts differ anyway
          const zeros = [num(cm, 3), num(sm, 8), old ? num(cm, 5) : num(sm, 9)];
          if (old === (sm[9] !== undefined))
            diffs.push(
              `${where}: the 'login start:' and 'login replay check:' lines are not of one known format (R1518)`,
            );
          else if (got.some((v, j) => v !== exp[j]) || zeros.some((v) => v !== 0))
            diffs.push(
              `${where}: CHECK sessions/compared/replay vs run ${got.join("/")}, pinned ${exp.join("/")}; differ, differ in replay vs run, ${old ? "differ across codeunits" : "no kept start"} ${zeros.join("/")} (all must be 0)`,
            );
        }
      }
    }
  }
  if (dead.length > 0)
    return { verdict: "diverged", measured: `${LOGIN_REPLAY_DEAD_PREFIX} ${dead.join("; ")}` };
  if (onStarts === 0)
    return {
      verdict: "diverged",
      measured: `${LOGIN_REPLAY_ABSENT_PREFIX} no ON or ON+CHECK daemon printed a 'login start:' line in any request (a build without the login-replay switch); rows equal the pins`,
    };
  if (diffs.length > 0) return { verdict: "diverged", measured: diffs.join("; ") };
  return {
    verdict: "matches",
    measured: `all ${keys.length + 1} daemons (case 3 replayed ${LOGIN_IDS_CASE_PINS.replayed.join(",")}): rows equal the pins (OFF, ON, ON+CHECK), ON counts replayed ${LOGIN_REPLAY_PINS.p443.replayed.join(",")} and ${LOGIN_REPLAY_PINS.p918.replayed.join(",")}, every differ 0, OFF prints no login line (al-runner #10124, #11026)`,
  };
}

// ---- the probe ---------------------------------------------------------------------------------------------------

const count = (t: string, re: RegExp): number => (t.match(re) ?? []).length;
const ISO: Readonly<Record<string, Record<string, unknown>>> = {
  test: { testIsolation: "test" },
  codeunit: { testIsolation: "codeunit", runSelectedOnly: true },
};
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** `unmeasurable` after this long without a request's own stderr lines (the premise probe's rule). */
export const LOGIN_REPLAY_WAIT_MS = 30_000;
/**
 * Before any `login start:` line has ever appeared on a daemon, a request's lines get only this long after its `request N
 * done` marker. Measured on c45721d7d (premise stderr, test-on and test-on-check): each request's `login start:` and
 * `login replay check:` lines are printed BEFORE that request's `[server] request N done` marker, so 3 s is a margin
 * for a slow pipe, and a build with no switch costs 3 s per request.
 */
const NO_LINE_GRACE_MS = 3_000;

function requestEntries(app: LoginReplayApp, order: readonly string[]): Record<string, unknown>[] {
  return order.map((x, i) => {
    if (app === "p443") {
      const [key = "", cu = ""] = x.split("@");
      return {
        id: `e${i}-${x}`,
        resources: { "active-mutant.txt": key },
        test: `Codeunit${CODEUNIT[cu]}.`,
      };
    }
    const [cu = "", s = "", b = ""] = x.split(":");
    return {
      id: entryId(i, x),
      resources: { "start-mutant.txt": s, "active-mutant.txt": b },
      test: `Codeunit${CODEUNIT[cu]}.`,
    };
  });
}

/**
 * Writes the corpus under `<root>/login-replay` and runs the 13 daemons (2 apps x 2 modes x 3 arms, then case 3's one): OFF,
 * ON (`=1`), ON+CHECK (`=1` and `ALRUNNER_LOGIN_REPLAY_CHECK=1` in `extra` only; R1185's `=0` off pin is untouched).
 * Never throws: a daemon that cannot be read is `{ unmeasurable }`.
 */
export async function runLoginReplayProbe(
  env: V3ProbeEnv,
  root: string,
  waitMs: number = LOGIN_REPLAY_WAIT_MS,
): Promise<LoginReplayRead> {
  const base = join(root, "login-replay");
  const dirs = { login: join(base, "login"), p443: join(base, "p443"), p918: join(base, "p918") };
  const read: Record<string, LoginReplayDaemonRead> = {};
  try {
    for (const [name, src] of Object.entries(LOGIN_REPLAY_APP_SOURCES)) {
      const d = dirs[name as keyof typeof dirs];
      await mkdir(join(d, "src"), { recursive: true });
      await writeFile(join(d, "app.json"), src.appJson);
      await writeFile(join(d, "src", `${name}.al`), src.al);
    }
    for (const app of ["p443", "p918"] as const) {
      await mkdir(join(dirs[app], "LethALResources"), { recursive: true });
      if (app === "p443")
        await writeFile(join(dirs.p443, "LethALResources", "active-mutant.txt"), "NONE");
      else {
        await writeFile(join(dirs.p918, "LethALResources", "start-mutant.txt"), "S1");
        await writeFile(join(dirs.p918, "LethALResources", "active-mutant.txt"), "B1");
      }
    }
  } catch (err) {
    for (const app of ["p443", "p918"] as const)
      for (const m of LOGIN_REPLAY_MODES)
        for (const a of LOGIN_REPLAY_ARMS)
          read[loginReplayKey(app, m, a)] = { unmeasurable: String(err) };
    read[LOGIN_IDS_CASE_KEY] = { unmeasurable: String(err) };
    return read;
  }
  const cache = env.cacheDir !== undefined ? { ALRUNNER_CACHE: resolve(env.cacheDir) } : undefined;
  for (const app of ["p443", "p918"] as const)
    for (const mode of LOGIN_REPLAY_MODES)
      for (const arm of LOGIN_REPLAY_ARMS)
        read[loginReplayKey(app, mode, arm)] = await oneDaemon(
          env,
          base,
          dirs,
          cache,
          app,
          mode,
          arm,
          waitMs,
        );
  // PR-918 case 3 (R1223): the 13th daemon, ON, test mode
  read[LOGIN_IDS_CASE_KEY] = await runLoginIdsCase(env, base, waitMs);
  return read;
}

async function oneDaemon(
  env: V3ProbeEnv,
  base: string,
  dirs: { readonly login: string; readonly p443: string; readonly p918: string },
  cache: { ALRUNNER_CACHE: string } | undefined,
  app: LoginReplayApp,
  mode: string,
  arm: Arm,
  waitMs: number,
): Promise<LoginReplayDaemonRead> {
  const dir = resolve(base, "run", `${app}-${mode}-${arm}`);
  const errFile = join(dir, "stderr.txt");
  const daemonEnv = {
    ...v3MutantDaemonEnv(cache, arm !== "off"),
    // al-runner turns CHECK mode on when the variable is SET, whatever its value: so it is ABSENT on OFF and ON (the
    // child env drops an inherited one) and "1" only on ON+CHECK
    ...(arm === "on-check" ? { ALRUNNER_LOGIN_REPLAY_CHECK: "1" } : {}),
  };
  const spawn: ServerSpawnFn = (argv) =>
    (env.serveSpawn ?? defaultServerSpawn)(argv, { cwd: dir, env: daemonEnv });
  const s = new AlRunnerServer(absToolPath(env.alRunnerPath), spawn, [], "serve", () => errFile);
  const requests: LoginReplayRequestRead[] = [];
  let started = false;
  try {
    await mkdir(dir, { recursive: true });
    await s.start(env.serveDeadlineMs ?? 600_000, [env.packagesDir], 30, [
      "--bc-version",
      env.bcVersion,
      "--no-download",
      "--dep",
      resolve(dirs.login),
      ...(env.environment !== undefined ? ["--environment", env.environment] : []),
    ]);
    started = true;
    let seen = 0;
    for (const [n, order] of ORDERS[app].entries()) {
      const r = await s.runEntries(
        {
          command: "runTests",
          sourcePaths: [resolve(dirs[app])],
          ...ISO[mode],
          entries: requestEntries(app, order),
        },
        env.serveDeadlineMs ?? 300_000,
      );
      const text = async (): Promise<string> => readFile(errFile, "utf8").catch(() => "");
      let t = "";
      // 1. the request's own `request N done` marker (30 s, else unmeasurable)
      for (let waited = 0; ; waited += 100) {
        t = await text();
        if (count(t, /request \d+ done/g) >= n + 1) break;
        if (waited >= waitMs)
          return {
            unmeasurable: `request ${n + 1}: its 'request ${n + 1} done' marker did not reach the stderr file within ${waitMs} ms`,
          };
        await sleep(100);
      }
      // 2. its own login lines: all of them, or, on a build that has never printed one, a short grace (an absent switch)
      for (let waited = 0; ; waited += 100) {
        t = await text();
        const starts = count(t, START_LINE);
        const haveAll =
          starts >= (arm === "off" ? 0 : n + 1) &&
          count(t, CHECK_LINE) >= (arm === "on-check" ? n + 1 : 0);
        const cap = starts > 0 ? waitMs : Math.min(NO_LINE_GRACE_MS, waitMs);
        if (haveAll || waited >= cap) break;
        await sleep(100);
      }
      // only COMPLETE lines (the text after the last newline may be half written): the next request starts after them
      const all = t.split("\n").slice(0, -1);
      const lines = all
        .slice(seen)
        .filter((l) => /^\s*(login start:|login replay check:)/.test(l))
        .map((l) => l.trim());
      seen = all.length;
      requests.push({
        rows: r.tests.map(
          (x) =>
            `${String(x.entry)}:${String(x.name).replace(/^Codeunit\d+\./, "")}:${String(x.status)}${x.message !== undefined ? `(${String(x.message)})` : ""}`,
        ),
        lines,
      });
    }
  } catch (err) {
    return {
      unmeasurable: `${started ? "a request failed" : "the daemon did not start"}: ${String(err).slice(0, 300)}`,
    };
  } finally {
    await s.close();
  }
  const full = await readFile(errFile, "utf8").catch(() => "");
  if (full.length === 0) return { unmeasurable: "no stderr file, or an empty one" };
  // Lines that arrived after the wait are an infra condition (a slow stderr), not a build difference.
  const late = lateLoginLines(full, requests);
  if (late !== undefined) return { unmeasurable: late };
  return { requests, dataOff: v3TestDataOffNote(full) !== undefined };
}

/** A reason when the daemon's whole stderr holds login lines that no request read (they arrived after its wait). */
export function lateLoginLines(
  fullStderr: string,
  requests: readonly LoginReplayRequestRead[],
): string | undefined {
  const seen = requests.reduce((s, r) => s + r.lines.length, 0);
  const all = count(fullStderr, START_LINE) + count(fullStderr, CHECK_LINE);
  return all === seen
    ? undefined
    : `${all - seen} login line(s) reached stderr after their request's wait ended (late stderr, not a build difference)`;
}

const START_LINE = /^\s*login start:/gm;
const CHECK_LINE = /^\s*login replay check:/gm;

// ---- case 3 (PR-918 R1223, form G): a login that asks NO mutation id, with a nonce line in `login-ids.txt` -------------
// The question: does a login that reads only `login-ids.txt` replay when the file holds the run's plain set, and not replay
// when a confirm request adds one fresh nonce line (so the key can never match a recording)? Measured on c45721d7d with
// ALRUNNER_LOGIN_REPLAY_CHECK unset (`/coord/handoff/PR-918/case3b.out`); a set variable, any value, is CHECK mode.

const IDS_APP_JSON = `{"id":"82110000-0000-4000-8000-000000000919","name":"PR918 Login-ids Probe","publisher":"${APP_PUBLISHER}","version":"1.0.0.0","platform":"28.0.0.0","runtime":"17.0","idRanges":[{"from":50870,"to":50889}],"resourceFolders":["LethALResources"],${dep}}`;

/** The login reads `login-ids.txt` and nothing else; the test body reads no resource. */
const IDS_AL = `codeunit 50870 "P918 Ids Reader"
{
    [EventSubscriber(ObjectType::Codeunit, Codeunit::"Guided Experience", 'OnRegisterManualSetup', '', false, false)]
    local procedure ReadFromLogin()
    var
        Seen: Text;
    begin
        Seen := NavApp.GetResourceAsText('login-ids.txt');
    end;
}

codeunit 50871 "P918 Ids Tests"
{
    Subtype = Test;

    [Test]
    procedure G1_Body()
    begin
    end;
}

codeunit 50872 "P918 Ids Tests H"
{
    Subtype = Test;

    [Test]
    procedure H1_Body()
    begin
    end;
}
`;

export const LOGIN_IDS_CASE_SOURCES = { appJson: IDS_APP_JSON, al: IDS_AL } as const;
/**
 * What each request writes into `login-ids.txt`: the plain set, or the plain set plus one nonce line of its own (a confirm).
 * `H-`: the request runs the second test codeunit (R1518: a recording also serves other codeunits, a confirm must not).
 * `walk-`: a carry walk over G, with no entries: the plain set and a nonce line go into the file on DISK. al-runner's key does
 * not hold a text read from disk; it drops its engine, recordings included, when such a file changed, and this measures that.
 */
export const LOGIN_IDS_CASE_REQUESTS = [
  "plain",
  "plain",
  "nonce",
  "plain",
  "H-plain",
  "H-nonce",
  "walk-1",
  "walk-2",
] as const;
/** The judge's key for case 3's daemon (ON, test mode). */
export const LOGIN_IDS_CASE_KEY = "ids/test-on";
/**
 * Request 2 replays, request 3 (the nonce) does not, request 4 replays; request 5 takes G's recording for H, request 6 (H with
 * a nonce) does not. Cumulative `login start:` counts per request; not imaged, too large, refused and no key are 0, and no
 * `replay vs run` suffix. Each walk starts the counts again (a new engine): one login recorded and replayed in the same walk.
 */
export const LOGIN_IDS_CASE_PINS = {
  replayed: [0, 1, 1, 2, 3, 3, 1, 1],
  kept: [1, 1, 2, 2, 2, 3, 1, 1],
} as const;
const isH = (kind: string | undefined): boolean => kind?.startsWith("H-") === true;
const isWalk = (kind: string | undefined): boolean => kind?.startsWith("walk-") === true;
/** The rows of request `n` (0-based): one passing test; a walk's row names no entry. */
export const loginIdsCaseRows = (n: number): string[] => {
  const kind = LOGIN_IDS_CASE_REQUESTS[n];
  return [`${isWalk(kind) ? "walk" : `r${n + 1}-${kind}`}:${isH(kind) ? "H" : "G"}1_Body:pass`];
};

/**
 * Runs case 3 on ONE ON daemon in test mode and returns what the judge reads: each request's rows and its own
 * `login start:` lines. Never throws: a daemon that cannot be read is `{ unmeasurable }`.
 */
export async function runLoginIdsCase(
  env: V3ProbeEnv,
  basePath: string,
  waitMs: number = LOGIN_REPLAY_WAIT_MS,
): Promise<LoginReplayDaemonRead> {
  try {
    return await loginIdsCaseDaemon(env, basePath, waitMs);
  } catch (err) {
    return { unmeasurable: `case 3: ${String(err).slice(0, 300)}` };
  }
}

async function loginIdsCaseDaemon(
  env: V3ProbeEnv,
  base: string,
  waitMs: number,
): Promise<LoginReplayDaemonRead> {
  const dirs = { login: join(base, "login"), ids: join(base, "ids") };
  for (const [d, src, file] of [
    [dirs.login, LOGIN_APP_JSON, ["src", "login.al", LOGIN_AL]],
    [dirs.ids, IDS_APP_JSON, ["src", "ids.al", IDS_AL]],
  ] as const) {
    await mkdir(join(d, file[0]), { recursive: true });
    await writeFile(join(d, "app.json"), src);
    await writeFile(join(d, file[0], file[1]), file[2]);
  }
  await mkdir(join(dirs.ids, "LethALResources"), { recursive: true });
  await writeFile(join(dirs.ids, "LethALResources", "login-ids.txt"), "M0001\n");
  const dir = resolve(base, "run", "ids-test-on");
  const errFile = join(dir, "stderr.txt");
  await mkdir(dir, { recursive: true });
  const cache = env.cacheDir !== undefined ? { ALRUNNER_CACHE: resolve(env.cacheDir) } : undefined;
  const daemonEnv = v3MutantDaemonEnv(cache, true); // CHECK is ABSENT: any value turns CHECK mode on
  const spawn: ServerSpawnFn = (argv) =>
    (env.serveSpawn ?? defaultServerSpawn)(argv, { cwd: dir, env: daemonEnv });
  const s = new AlRunnerServer(absToolPath(env.alRunnerPath), spawn, [], "serve", () => errFile);
  const out: LoginReplayRequestRead[] = [];
  await s.start(env.serveDeadlineMs ?? 600_000, [env.packagesDir], 30, [
    "--bc-version",
    env.bcVersion,
    "--no-download",
    "--dep",
    resolve(dirs.login),
    ...(env.environment !== undefined ? ["--environment", env.environment] : []),
  ]);
  try {
    let seen = 0;
    for (const [n, kind] of LOGIN_IDS_CASE_REQUESTS.entries()) {
      const text = kind.endsWith("plain")
        ? "M0001\n"
        : `M0001\n#nonce:${String(n + 1).padStart(32, "0")}\n`;
      const base = {
        command: "runTests",
        sourcePaths: [resolve(dirs.ids)],
        testIsolation: "test",
      };
      if (isWalk(kind)) await writeFile(join(dirs.ids, "LethALResources", "login-ids.txt"), text);
      const r = await s.runEntries(
        isWalk(kind)
          ? { ...base, strictOrder: true, excludeTests: ["Codeunit50872."] } // as `carryWalkSend`
          : {
              ...base,
              entries: [
                {
                  id: `r${n + 1}-${kind}`,
                  resources: { "login-ids.txt": text },
                  test: isH(kind) ? "Codeunit50872." : "Codeunit50871.",
                },
              ],
            },
        env.serveDeadlineMs ?? 300_000,
      );
      let t = "";
      for (let waited = 0; ; waited += 100) {
        t = await readFile(errFile, "utf8").catch(() => "");
        if (count(t, /request \d+ done/g) >= n + 1) break;
        if (waited >= waitMs)
          throw new Error(
            `request ${n + 1}: its 'request ${n + 1} done' marker did not arrive within ${waitMs} ms`,
          );
        await sleep(100);
      }
      // its start line: all of them, or, on a build that has never printed one, a short grace (an absent switch)
      for (let waited = 0; ; waited += 100) {
        t = await readFile(errFile, "utf8").catch(() => "");
        const starts = count(t, START_LINE);
        if (starts >= n + 1 || waited >= (starts > 0 ? waitMs : Math.min(NO_LINE_GRACE_MS, waitMs)))
          break;
        await sleep(100);
      }
      const all = t.split("\n").slice(0, -1);
      out.push({
        rows: r.tests.map(
          (x) =>
            `${String(x.entry ?? "walk")}:${String(x.name).replace(/^Codeunit\d+\./, "")}:${String(x.status)}`,
        ),
        lines: all
          .slice(seen)
          .filter((l) => /^\s*(login start:|login replay check:)/.test(l))
          .map((l) => l.trim()),
      });
      seen = all.length;
    }
  } finally {
    await s.close();
  }
  const full = await readFile(errFile, "utf8").catch(() => "");
  if (full.length === 0) return { unmeasurable: "case 3: no stderr file, or an empty one" };
  const late = lateLoginLines(full, out);
  if (late !== undefined) return { unmeasurable: `case 3: ${late}` };
  return { requests: out, dataOff: v3TestDataOffNote(full) !== undefined };
}
