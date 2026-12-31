#!/usr/bin/env bun
/**
 * PR-01 (process review item 5): a generator per refusal family. It emits one invented AL app whose cells are type x method x
 * state, each in its own test codeunit (a refusal in one test of a codeunit cascades to the tests after it), runs it on an
 * al-runner build, and lists every cell al-runner refuses, grouped into classes by its refusal text.
 *
 *   bun scripts/refusal-family.ts --family untouched-handle [--bin <al-runner>] [--out <dir>] [--json <report.json>]
 *
 * Each test only makes its call: a pass means the call returned, a fail that it raised an error (its message is kept), a
 * refusal that al-runner would not run it. What BC does in each cell is not known here (an error or a no-op): only a later BC
 * differential measures it, so the report lists refusals, never "differs from BC". A class is NEW when no text of the family's
 * upstream issue names it (`known`, by its stable part).
 *
 * PR-417, the culture rule: every BC differential so far ran on bc2 or bc4, which are BC on LINUX. A culture-dependent answer
 * (Format, FormatRegion, a report language, dates, decimals, digit grouping, sort order) is Linux ICU data, which Windows BC
 * (NLS) need not share. Each family records where it was measured (`bcMeasured`), and `--join` names its Linux culture cells.
 * Such a cell's difference is recorded as "measured on Linux BC <build>" and is filed upstream only after Windows BC gives the
 * same answer.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { V3_TIMEOUT_MESSAGE, isV3RefusalText } from "../packages/runner/src/al-runner-rows";
import { BASELINE_CLASSIFICATIONS } from "../packages/runner/src/events";

export interface Cell {
  readonly type: string;
  readonly method: string;
  readonly state: string;
  /** AL `var` lines the call needs (besides the handle). */
  readonly vars?: readonly string[];
  /** AL statements that put the handle in its state (none: untouched). */
  readonly setup?: readonly string[];
  /** The one AL statement under test. */
  readonly call: string;
  /** PR-17: whole handler procedures the cell binds (`[HandlerFunctions]`), for a call that shows UI. */
  readonly handlers?: readonly string[];
  /** PR-52: what the answer depends on besides the call: the session's language and region, or its time zone. */
  readonly depends?: "locale" | "tz" | "carry";
  /**
   * PR-63: a second test in the same codeunit, run after the first. The cell's own body becomes `SetLanguage` (it must pass);
   * this becomes `ReadLanguage`, and its failure message is the cell's answer.
   */
  readonly reader?: {
    readonly vars?: readonly string[];
    readonly setup?: readonly string[];
    readonly call: string;
    /** PR-530: attribute lines above the second test's `[Test]`. */
    readonly attributes?: readonly string[];
    /** PR-530: handlers bound to the SECOND test (emitted too). Without it the second test binds none. */
    readonly handlers?: readonly string[];
  };
  /** PR-530: attribute lines (`[TransactionModel(...)]`) above the `[Test]` of the cell's first or only test. */
  readonly attributes?: readonly string[];
  /** PR-530: the codeunit's `var` section (globals that outlive one test). */
  readonly globals?: readonly string[];
  /** PR-530: the statements of the codeunit's OnRun trigger. */
  readonly onRun?: readonly string[];
  /** PR-530: whole helper procedures in the cell's codeunit; unlike `handlers` they are never bound to a test. */
  readonly procs?: readonly string[];
  /**
   * PR-530: where the cell's answer applies. Absent: to a single test, on both of LethAL's BC paths. `codeunit`: it depends on an
   * earlier test of the same codeunit (a two-test cell), so only a whole-codeunit run measures it, and LethAL's per-method
   * `Codeunit.Run` path does not. `dev-session`: it needs an interactive session (a UI call with no handler), so only the
   * dev-endpoint session answers it; LethAL's control-app session is non-GUI and BC returns the default there silently (R55, R57).
   */
  readonly scope?: "codeunit" | "dev-session";
}

/** PR-530: a family's cells whose answer applies to one kind of run only, by kind (`Type.Method`). */
export function scopeCells(f: Family): Record<"codeunit" | "dev-session", string[]> {
  const out: Record<"codeunit" | "dev-session", string[]> = { codeunit: [], "dev-session": [] };
  for (const c of f.cells) if (c.scope !== undefined) out[c.scope].push(contrastKey(c));
  return out;
}

/** PR-63: the two test names of a two-test cell. */
// the A_/B_ prefixes make alphabetical and declaration order agree
export const SET_TEST = "A_SetLanguage";
export const READ_TEST = "B_ReadLanguage";

export interface Family {
  readonly name: string;
  readonly issue: string;
  /** Stable parts of refusal texts the family's issue already names. */
  readonly known: readonly string[];
  /** AL objects the cells need besides the test codeunits (a table to open). */
  readonly support: string;
  /** The handle's declaration, per type. */
  readonly handles: Readonly<Record<string, string>>;
  readonly cells: readonly Cell[];
  /** PR-191: support codeunits after the last cell's id (cell ids end at BASE + cells.length); widens app.json's idRanges. */
  readonly extraIds?: number;
  /**
   * PR-191: extra census readers. Each is an AL Text `expr` (using the `vars` it declares) that keep-census folds into the
   * observation it compares, beside the kit's own state, so state the kit cannot see (a bound subscriber, a SingleInstance
   * global, XML runtime state) shows up as a difference. A family without it is measured exactly as before.
   */
  readonly readers?: readonly {
    readonly name: string;
    readonly vars: readonly string[];
    readonly expr: string;
  }[];
  /** PR-02: the app's `target` when the cells need one (DotNet needs `OnPrem`). */
  readonly target?: "OnPrem";
  /**
   * PR-611: translation files, by path in the app (`Translations/<name>.<lang>.xlf`). When present, app.json carries the
   * `TranslationFile` feature and each file is emitted beside `src/`. Absent: the app is byte-identical to before.
   */
  readonly translations?: Readonly<Record<string, string>>;
  /**
   * PR-83: `TestPermissions = Disabled` on every test codeunit, for a family whose cells write tables. On LethAL's web-service
   * path BC runs a test without it under a restrictive default (#8160), so a cell's own Insert is refused before it runs.
   */
  readonly testPermissions?: "Disabled";
  /**
   * PR-533: leg C runs this family's keep app with every dependency from the probe's package folder (`--package-cache`), as
   * LethAL's own runs do, so a refusal that holds only there (the missing-object text, upstream #9714) does not hang on what
   * al-runner's artifact cache happens to hold. Absent: as before (no package folder).
   */
  readonly keepLocalDeps?: true;
  /** PR-17: al-runner arguments the family's run needs (`--no-client`), put before the app. */
  readonly args?: readonly string[];
  /** PR-16: apps the cells call (Microsoft's Permissions Mock), as app.json `dependencies`. */
  readonly dependencies?: readonly {
    readonly id: string;
    readonly name: string;
    readonly publisher: string;
    readonly version: string;
  }[];
  /**
   * PR-417: where the family's BC answers were measured. bc1-bc4 run BC on LINUX, whose culture data (ICU) is not Windows BC's
   * (NLS): see `linuxBcCultureCells`. Recorded for every family with culture cells (a test pins it); the earlier families
   * (PR-17 to PR-33, also measured on bc2) have none and carry no record.
   */
  readonly bcMeasured?: {
    readonly os: "linux" | "windows";
    readonly server: string;
    readonly build: string;
    readonly task: string;
  };
  /**
   * PR-417: "all" when EVERY cell's answer comes from culture data (a FormatRegion, a report language), not only the cells
   * marked `depends: "locale"` (those follow the session's language and region).
   */
  readonly cultureData?: "all";
  /**
   * PR-524: pairs of cells (`contrastKey`: `type.method`) that differ only in their input, so their answers MUST differ. A pair
   * whose two answers are equal measured nothing (the feature was not seen): `vacuousPairs` reports it as VACUOUS, on the
   * al-runner run and on each side of `--join`, and it is never counted as a measurement.
   */
  readonly contrast?: readonly (readonly [string, string])[];
}

/** PR-524: a cell's name in a contrast pair. */
export const contrastKey = (c: Cell): string => `${c.type}.${c.method}`;

/**
 * PR-524: the `VACUOUS: <a> = <b>` line of every contrast pair whose two answers are equal. `answers[i]` is cell i's answer
 * (outcome and message). A pair naming a cell the family lacks, or too few answers, is an error, never an empty result.
 */
export function vacuousPairs(f: Family, answers: readonly string[]): string[] {
  if (answers.length !== f.cells.length)
    throw new Error(
      `refusal-family: ${answers.length} answers for the ${f.cells.length} cells of ${f.name}`,
    );
  const at = new Map(f.cells.map((c, i) => [contrastKey(c), i] as const));
  return (f.contrast ?? []).flatMap(([a, b]) => {
    const [i, j] = [at.get(a), at.get(b)];
    if (i === undefined || j === undefined)
      throw new Error(`refusal-family: contrast pair ${a} / ${b} names a cell ${f.name} lacks`);
    // PR-531: a test LethAL's path did not run (`notrun:`) measured nothing, whatever the other answer or the text
    // PR-531: a test LethAL's path did not run (`notrun:`) measured nothing, whatever the other answer or the text
    if ((answers[i] ?? "").startsWith("notrun:") || (answers[j] ?? "").startsWith("notrun:"))
      return [`REFUSED (not measured): ${a} = ${b}`];
    if (answers[i] !== answers[j]) return [];
    // two cells refused with the same text were not run: that is no measurement, but not a vacuous pair either
    return [
      `${(answers[i] ?? "").startsWith("refused:") ? "REFUSED (not measured)" : "VACUOUS"}: ${a} = ${b}`,
    ];
  });
}

/** PR-524: the counts of `vacuousPairs` lines, kept apart: a vacuous pair and a refused pair are different things. */
export function pairCounts(side: string, lines: readonly string[]): Record<string, number> {
  return {
    [`vacuous (${side})`]: lines.filter((l) => l.startsWith("VACUOUS")).length,
    [`refused pairs (${side})`]: lines.filter((l) => l.startsWith("REFUSED")).length,
  };
}

/**
 * PR-417: the cells (0-based) whose BC answer is culture data measured on LINUX BC. Such an answer is recorded as "measured on
 * Linux BC <build>" and is never filed upstream as an al-runner bug unless Windows BC gives it too: #8861, #8862 and #8871 were
 * Linux ICU data, and Windows BC (NLS) matched al-runner.
 */
export function linuxBcCultureCells(f: Family): number[] {
  if (f.bcMeasured?.os !== "linux") return [];
  return f.cells.flatMap((c, i) => (f.cultureData === "all" || c.depends === "locale" ? [i] : []));
}

/** PR-417: the line `--join` prints for a family with Linux culture cells. */
export function linuxBcCultureNote(f: Family, n: number): string {
  const m = f.bcMeasured;
  return `PR-417: ${n} of ${f.cells.length} cells of ${f.name} are culture data measured on Linux BC (${m?.server}, ${m?.build}; ${m?.task}): record each difference there as "measured on Linux BC", and file none upstream unless Windows BC gives the same answer`;
}

/** PR-417: bc2's BC-check runs (PR-52, PR-63, PR-83, PR-86, PR-87), as their results name the server and build. */
const BC2_LINUX = { os: "linux", server: "bc2", build: "BC 28.4 W1, en-US session" } as const;
/** PR-417: bc4's BC-check runs (PR-373, PR-374, PR-375). */
const BC4_LINUX = {
  os: "linux",
  server: "bc4",
  build: "BC 29.0.54011.57673 W1, en-US session",
} as const;
/** PR-488: bc1's BC-check runs with culture cells (numbers-text; errors-temp ran on bc1 too but has none). */
const BC1_LINUX = {
  os: "linux",
  server: "bc1",
  build: "BC 28.4.53241.56590 W1, en-US session",
} as const;

/** PR-611: bc3 (BC 28.4 W1 on Linux, the Continia server; a later build than bc1). */
const BC3_LINUX = {
  os: "linux",
  server: "bc3",
  build: "BC 28.4.53241.56646 W1, en-US session",
} as const;

const untouched = (type: string, method: string, call: string, vars: string[] = []): Cell => ({
  type,
  method,
  state: "untouched",
  vars,
  call,
});
const closedRef = (method: string, call: string, vars: string[] = []): Cell => ({
  type: "RecordRef",
  method,
  state: "closed",
  vars,
  setup: ['RR.Open(Database::"Cell Row");', "RR.Close();"],
  call,
});

/** #7760's family: a handle used before anything assigned, created or opened it. */
export const UNTOUCHED_HANDLE: Family = {
  name: "untouched-handle",
  issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/7760",
  known: [
    "an InStream was expected, got an untouched handle",
    "an OutStream was expected, got an untouched handle",
    "use of an InStream that was never created",
    "use of an OutStream that was never created",
    "RecordRef.FieldCount on a RecordRef that is not open",
    "FieldRef.Class on a FieldRef that was never assigned",
    "KeyRef.FieldCount on a KeyRef that was never assigned",
    "CopyStream from an untouched handle into a DotNet stream",
  ],
  support:
    'table 51000 "Cell Row"\n{\n    fields\n    {\n        field(1; "Code"; Code[10]) { }\n    }\n    keys { key(PK; "Code") { Clustered = true; } }\n}\n',
  handles: {
    InStream: "InS: InStream;",
    OutStream: "OutS: OutStream;",
    XmlElement: "E: XmlElement;",
    KeyRef: "K: KeyRef;",
    FieldRef: "FR: FieldRef;",
    RecordRef: "RR: RecordRef;",
  },
  cells: [
    untouched("InStream", "EOS", "B := InS.EOS();", ["B: Boolean;"]),
    untouched("InStream", "ReadText", "InS.ReadText(T);", ["T: Text;"]),
    untouched("InStream", "Read", "InS.Read(T);", ["T: Text;"]),
    untouched("InStream", "Length", "I := InS.Length();", ["I: BigInteger;"]),
    untouched("InStream", "Position", "I := InS.Position();", ["I: BigInteger;"]),
    untouched("InStream", "ResetPosition", "InS.ResetPosition();"),
    untouched("OutStream", "WriteText", "OutS.WriteText('x');"),
    untouched("OutStream", "Write", "OutS.Write('x');"),
    untouched("OutStream", "CopyStream", "CopyStream(OutS, InS);", ["InS: InStream;"]),
    untouched("XmlElement", "Name", "T := E.Name();", ["T: Text;"]),
    untouched("XmlElement", "InnerText", "T := E.InnerText();", ["T: Text;"]),
    untouched("XmlElement", "InnerXml", "T := E.InnerXml();", ["T: Text;"]),
    untouched("XmlElement", "Add", "E.Add(XmlText.Create('x'));"),
    untouched("XmlElement", "SetAttribute", "E.SetAttribute('a', 'b');"),
    untouched("XmlElement", "GetChildElements", "L := E.GetChildElements();", ["L: XmlNodeList;"]),
    untouched("XmlElement", "Attributes", "A := E.Attributes();", ["A: XmlAttributeCollection;"]),
    untouched("XmlElement", "AsXmlNode", "N := E.AsXmlNode();", ["N: XmlNode;"]),
    untouched("XmlElement", "WriteTo", "E.WriteTo(T);", ["T: Text;"]),
    untouched("KeyRef", "FieldCount", "I := K.FieldCount();", ["I: Integer;"]),
    untouched("KeyRef", "Active", "B := K.Active();", ["B: Boolean;"]),
    untouched("KeyRef", "FieldIndex", "F := K.FieldIndex(1);", ["F: FieldRef;"]),
    untouched("KeyRef", "Record", "R := K.Record();", ["R: RecordRef;"]),
    untouched("FieldRef", "Class", "C := FR.Class();", ["C: FieldClass;"]),
    untouched("FieldRef", "Name", "T := FR.Name();", ["T: Text;"]),
    untouched("FieldRef", "Number", "I := FR.Number();", ["I: Integer;"]),
    untouched("FieldRef", "Type", "Y := FR.Type();", ["Y: FieldType;"]),
    untouched("FieldRef", "Length", "I := FR.Length();", ["I: Integer;"]),
    untouched("FieldRef", "Caption", "T := FR.Caption();", ["T: Text;"]),
    untouched("FieldRef", "Value", "V := FR.Value();", ["V: Variant;"]),
    untouched("FieldRef", "SetRange", "FR.SetRange();"),
    untouched("FieldRef", "GetFilter", "T := FR.GetFilter();", ["T: Text;"]),
    untouched("FieldRef", "Active", "B := FR.Active();", ["B: Boolean;"]),
    untouched("FieldRef", "Relation", "I := FR.Relation();", ["I: Integer;"]),
    untouched("FieldRef", "Record", "R := FR.Record();", ["R: RecordRef;"]),
    untouched("RecordRef", "Number", "I := RR.Number();", ["I: Integer;"]),
    untouched("RecordRef", "Name", "T := RR.Name();", ["T: Text;"]),
    untouched("RecordRef", "FieldCount", "I := RR.FieldCount();", ["I: Integer;"]),
    untouched("RecordRef", "KeyCount", "I := RR.KeyCount();", ["I: Integer;"]),
    untouched("RecordRef", "FindSet", "B := RR.FindSet();", ["B: Boolean;"]),
    untouched("RecordRef", "FindFirst", "B := RR.FindFirst();", ["B: Boolean;"]),
    untouched("RecordRef", "IsEmpty", "B := RR.IsEmpty();", ["B: Boolean;"]),
    untouched("RecordRef", "Count", "I := RR.Count();", ["I: Integer;"]),
    untouched("RecordRef", "SetRecFilter", "RR.SetRecFilter();"),
    untouched("RecordRef", "GetFilters", "T := RR.GetFilters();", ["T: Text;"]),
    untouched("RecordRef", "ReadPermission", "B := RR.ReadPermission();", ["B: Boolean;"]),
    untouched("RecordRef", "WritePermission", "B := RR.WritePermission();", ["B: Boolean;"]),
    untouched("RecordRef", "Close", "RR.Close();"),
    untouched("RecordRef", "IsTemporary", "B := RR.IsTemporary();", ["B: Boolean;"]),
    untouched("RecordRef", "Reset", "RR.Reset();"),
    untouched("RecordRef", "Field", "F := RR.Field(1);", ["F: FieldRef;"]),
    untouched("RecordRef", "KeyIndex", "K := RR.KeyIndex(1);", ["K: KeyRef;"]),
    untouched("RecordRef", "Caption", "T := RR.Caption();", ["T: Text;"]),
    untouched("RecordRef", "Init", "RR.Init();"),
    untouched("RecordRef", "SetLoadFields", "RR.SetLoadFields(1);"),
    closedRef("Number", "I := RR.Number();", ["I: Integer;"]),
    closedRef("FieldCount", "I := RR.FieldCount();", ["I: Integer;"]),
    closedRef("FindSet", "B := RR.FindSet();", ["B: Boolean;"]),
    closedRef("IsEmpty", "B := RR.IsEmpty();", ["B: Boolean;"]),
    closedRef("Field", "F := RR.Field(1);", ["F: FieldRef;"]),
  ],
};

const noObject = (type: string, method: string, call: string, vars: string[] = []): Cell => ({
  type,
  method,
  state: "no object",
  vars,
  call,
});

/**
 * PR-02, #8036's family: a member of a DotNet variable that holds no object (declared, never constructed or assigned; a mutant
 * that removes the line making the object leaves exactly this), over .NET types BC apps use. Properties and methods; each
 * statement only makes the one access.
 */
export const DOTNET_NO_OBJECT: Family = {
  name: "dotnet-no-object",
  issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/8036",
  target: "OnPrem",
  known: [
    // #8036 item 1, as worded upstream now (still a refusal): a member of a DotNet variable that holds no object (Uri.AbsoluteUri, UriBuilder.Query).
    "DotNet System.Uri.AbsoluteUri: 'System.Uri.AbsoluteUri' is an instance member and the variable holds no object",
  ],
  support: `dotnet
{
    assembly(System)
    {
        type(System.Uri; GenUri) { }
        type(System.UriBuilder; GenUriBuilder) { }
        type(System.Text.RegularExpressions.Regex; GenRegex) { }
    }
    assembly(mscorlib)
    {
        type(System.Text.StringBuilder; GenStringBuilder) { }
        type(System.TimeZoneInfo; GenTimeZoneInfo) { }
        type(System.Globalization.CultureInfo; GenCultureInfo) { }
        type(System.IO.MemoryStream; GenMemoryStream) { }
        type(System.Text.Encoding; GenEncoding) { }
    }
    assembly(System.Xml)
    {
        type(System.Xml.XmlDocument; GenXmlDocument) { }
    }
}
`,
  handles: {
    Uri: "U: DotNet GenUri;",
    UriBuilder: "UB: DotNet GenUriBuilder;",
    Regex: "RX: DotNet GenRegex;",
    StringBuilder: "SB: DotNet GenStringBuilder;",
    TimeZoneInfo: "Z: DotNet GenTimeZoneInfo;",
    CultureInfo: "CI: DotNet GenCultureInfo;",
    MemoryStream: "MS: DotNet GenMemoryStream;",
    Encoding: "EN: DotNet GenEncoding;",
    XmlDocument: "XD: DotNet GenXmlDocument;",
  },
  cells: [
    noObject("Uri", "AbsoluteUri", "T := U.AbsoluteUri;", ["T: Text;"]),
    noObject("Uri", "Host", "T := U.Host;", ["T: Text;"]),
    noObject("Uri", "Port", "I := U.Port;", ["I: Integer;"]),
    noObject("Uri", "IsAbsoluteUri", "B := U.IsAbsoluteUri;", ["B: Boolean;"]),
    noObject("Uri", "ToString", "T := U.ToString();", ["T: Text;"]),
    noObject("UriBuilder", "Query", "T := UB.Query;", ["T: Text;"]),
    noObject("UriBuilder", "Host", "T := UB.Host;", ["T: Text;"]),
    noObject("UriBuilder", "ToString", "T := UB.ToString();", ["T: Text;"]),
    noObject("Regex", "IsMatch", "B := RX.IsMatch('a');", ["B: Boolean;"]),
    noObject("Regex", "Replace", "T := RX.Replace('a', 'b');", ["T: Text;"]),
    noObject("Regex", "ToString", "T := RX.ToString();", ["T: Text;"]),
    noObject("StringBuilder", "Append", "SB.Append('x');"),
    noObject("StringBuilder", "ToString", "T := SB.ToString();", ["T: Text;"]),
    noObject("StringBuilder", "Length", "I := SB.Length;", ["I: Integer;"]),
    noObject("StringBuilder", "Clear", "SB.Clear();"),
    noObject("TimeZoneInfo", "Id", "T := Z.Id;", ["T: Text;"]),
    noObject("TimeZoneInfo", "DisplayName", "T := Z.DisplayName;", ["T: Text;"]),
    noObject("TimeZoneInfo", "GetUtcOffset", "Z.GetUtcOffset(CurrentDateTime());"),
    noObject("CultureInfo", "Name", "T := CI.Name;", ["T: Text;"]),
    noObject("CultureInfo", "DisplayName", "T := CI.DisplayName;", ["T: Text;"]),
    noObject("CultureInfo", "ToString", "T := CI.ToString();", ["T: Text;"]),
    noObject("MemoryStream", "Length", "L := MS.Length;", ["L: BigInteger;"]),
    noObject("MemoryStream", "Position", "L := MS.Position;", ["L: BigInteger;"]),
    noObject("MemoryStream", "Close", "MS.Close();"),
    noObject("Encoding", "WebName", "T := EN.WebName;", ["T: Text;"]),
    noObject("Encoding", "EncodingName", "T := EN.EncodingName;", ["T: Text;"]),
    noObject("XmlDocument", "OuterXml", "T := XD.OuterXml;", ["T: Text;"]),
    noObject("XmlDocument", "InnerText", "T := XD.InnerText;", ["T: Text;"]),
    noObject("XmlDocument", "LoadXml", "XD.LoadXml('<a/>');"),
  ],
};

/**
 * PR-13: #7415's family, the ledger's largest open one (3,054 sightings, nearly all `Api Web Service`): a read of a platform
 * table al-runner's store has no provider for. One cell per platform table and read: `IsEmpty` and `FindFirst` of each
 * non-temporary table of BC 28.4's System app (`refusal-family-platform-tables.json`, read from al-runner's own artifact),
 * so every table without a provider shows up before a corpus meets it.
 */
const PLATFORM_TABLES = (await Bun.file(
  join(import.meta.dir, "refusal-family-platform-tables.json"),
).json()) as readonly (readonly [number, string])[];
const tableType = (name: string) => `T${name.replace(/[^A-Za-z0-9]/g, "")}`;
export const PLATFORM_TABLE_READ: Family = {
  name: "platform-table-read",
  issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/7415",
  target: "OnPrem",
  known: ["store error platform table 'All Control Fields' (2000000202) has no provider"],
  support: "",
  handles: Object.fromEntries(
    PLATFORM_TABLES.map(([, name]) => [tableType(name), `R: Record "${name}";`]),
  ),
  cells: PLATFORM_TABLES.flatMap(([, name]) => [
    { type: tableType(name), method: "IsEmpty", state: "fresh", call: "if R.IsEmpty() then;" },
    { type: tableType(name), method: "FindFirst", state: "fresh", call: "if R.FindFirst() then;" },
  ]),
};

/**
 * PR-16: #7854's family, the ledger's largest open one after #7415 (843 sightings; its own permission denials 493): a read of a
 * system table under permission sets a test assigned with Microsoft's Permissions Mock (as Library - Lower Permissions
 * does). One pair of cells per platform table whose plain read runs on al-runner (PR-13's run on edge-5a58a0f16): the read
 * under a set that does not grant the table, and under one that grants it Read.
 */
const READABLE = new Set(
  (
    "PermissionSet Permission Date Session Integer AllObj Printer Field WindowsLanguage CodeCoverage LanguageSelection " +
    "AccessControl AllObjWithCaption Key RecordLink UserPersonalization WebService Chart PageDataPersonalization " +
    "TenantProfileSetting APIWebhookSubscription APIWebhookNotification APIWebhookNotificationAggr ActiveSession " +
    "ServerInstance DocumentService DocumentServiceScenario User UserProperty Device EntityText TableSynchSetup " +
    "TableMetadata CodeUnitMetadata PageMetadata ReportMetadata EventSubscription TableRelationsMetadata QueryMetadata " +
    "IntelligentCloud NAVAppInstalledApp NAVAppExtra DataSensitivity TimeZone TenantPermissionSet TenantPermission " +
    "AggregatePermissionSet TenantWebService ConfigurationPackageFile ScheduledTask TenantProfile AllProfile " +
    "ODataEdmType MediaResources TenantMedia TenantProfilePageMetadata TenantLicenseState PageControlField " +
    "WebhookNotification ObjectOptions WebhookSubscription NAVAppSetting ReportDataItems ObjectAccessIntentOverride " +
    "PublishedApplication FeatureKey InstalledApplication ReportSettingsOverride TenantReportLayout " +
    "TenantReportLayoutSelection ReportLayoutList PrivacyNotice PrivacyNoticeApproval MetadataPermissionSet " +
    "MetadataPermissionSetRel TenantPermissionSetRel SignupContext XmlPortMetadata CodeCoverageTestLookup " +
    "CodeCoverageTestsRun MCPConfiguration MCPConfigurationTool AgentCreationControl"
  ).split(" "),
);
const READABLE_TABLES = PLATFORM_TABLES.filter(([, name]) =>
  READABLE.has(tableType(name).slice(1)),
);
// IsEmpty and FindFirst: BC allows an IsEmpty without Read permission on an ordinary table (#7854, measured upstream),
// while FindFirst reads a row
const underSet = (name: string, set: string, method: "IsEmpty" | "FindFirst") => ({
  type: tableType(name),
  method,
  state: set === "Cell No Grant" ? "denied" : "granted",
  vars: ['PermissionsMock: Codeunit "Permissions Mock";'],
  call: `PermissionsMock.Set('${set}');\n        if R.${method}() then;`,
});
export const PERMISSION_DENIAL: Family = {
  name: "permission-denial",
  issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/7854",
  target: "OnPrem",
  dependencies: [
    {
      id: "40860557-a18d-42ad-aecb-22b7dd80dc80",
      name: "Permissions Mock",
      publisher: "Microsoft",
      version: "28.0.0.0",
    },
  ],
  known: [
    "a permission denial (read permission on object type 1 id 2000000183) whose error is not pinned yet (on a system table; probe P13 pins Tenant Media only); the test is not run",
    "ReadPermission on a system table under sets that do not grant it is not pinned (ADR-062 probe P19)",
  ],
  // ids 51000/51001: BASE_ID (declared below), the first id of the app's range; codeunits start at BASE_ID + 1
  support: `table 51000 "Perm Cell Row"
{
    fields { field(1; "Code"; Code[20]) { } }
    keys { key(PK; "Code") { Clustered = true; } }
}

permissionset 51000 "Cell No Grant"
{
    Assignable = true;
    Permissions = tabledata "Perm Cell Row" = R;
}

permissionset 51001 "Cell Grant Read"
{
    Assignable = true;
    Permissions = tabledata "Perm Cell Row" = R${READABLE_TABLES.map(([, name]) => `,\n        tabledata "${name}" = R`).join("")};
}
`,
  handles: Object.fromEntries(
    READABLE_TABLES.map(([, name]) => [tableType(name), `R: Record "${name}";`]),
  ),
  cells: READABLE_TABLES.flatMap(([, name]) =>
    (["IsEmpty", "FindFirst"] as const).flatMap((m) => [
      underSet(name, "Cell No Grant", m),
      underSet(name, "Cell Grant Read", m),
    ]),
  ),
};

/**
 * PR-17: #8028's family, the ledger's largest open one after #7854 (429 sightings over six causes, every one "... in a session
 * without a client (--no-client): what BC does there is not pinned"). LethAL runs al-runner with `--no-client` because BC's
 * web-service path, where LethAL runs tests on BC, has no client. One cell per call that asks the client something or shows
 * UI, with its handler bound and without (BC's answer may differ: a handler can take the UI, or a session with no client
 * can answer without one).
 */
const handler = (attr: string, sig: string, body = "") =>
  `    [${attr}]\n    procedure ${sig}\n    begin\n${body ? `        ${body}\n` : ""}    end;\n`;
const H = {
  confirm: handler(
    "ConfirmHandler",
    "OnConfirm(Question: Text[1024]; var Reply: Boolean)",
    "Reply := true;",
  ),
  message: handler("MessageHandler", "OnMessage(Msg: Text[1024])"),
  strMenu: handler(
    "StrMenuHandler",
    "OnStrMenu(Options: Text[1024]; var Choice: Integer; Instruction: Text[1024])",
    "Choice := 1;",
  ),
  page: handler("PageHandler", 'OnPage(var P: TestPage "Cell Card")', "P.Close();"),
  modal: handler("ModalPageHandler", 'OnModal(var P: TestPage "Cell Card")', "P.OK().Invoke();"),
  request: handler(
    "RequestPageHandler",
    'OnRequest(var R: TestRequestPage "Cell Report")',
    "R.OK().Invoke();",
  ),
  report: handler("ReportHandler", 'OnReport(var R: Report "Cell Report")'),
  notify: handler("SendNotificationHandler", "OnNotify(var N: Notification): Boolean"),
  link: handler("HyperlinkHandler", "OnLink(Link: Text[1024])"),
};
const insertRow = ["Row.Code := 'A';", "if Row.Insert() then;"];
const ui = (
  type: string,
  method: string,
  call: string,
  h: string | undefined,
  extra: Partial<Cell> = {},
): Cell[] => [
  ...(h !== undefined ? [{ type, method, state: "handler", call, handlers: [h], ...extra }] : []),
  { type, method, state: "nohandler", call, ...extra },
];
export const NO_CLIENT: Family = {
  name: "no-client",
  issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/8028",
  args: ["--no-client"],
  known: [
    "CurrentClientType in a session without a client (--no-client): what BC does there is not pinned (probe wanted, docs/probes-needed.md P1)",
    // the text names the report; the family's report is always "Cell Report"
    'the request page of report "Cell Report" with a RequestPageHandler or ReportHandler bound in a session without a client (--no-client): what BC does there is not pinned',
    "Page.Run with a record or a page name in a session without a client (--no-client): what BC does there is not pinned",
    "Page.RunModal with a record or a page name in a session without a client (--no-client): what BC does there is not pinned",
  ],
  // ids 51000: BASE_ID, the first id of the app's range (codeunits start at BASE_ID + 1)
  support: `table 51000 "Cell Client Row"
{
    fields { field(1; "Code"; Code[20]) { } }
    keys { key(PK; "Code") { Clustered = true; } }
}

page 51000 "Cell Card"
{
    PageType = Card;
    SourceTable = "Cell Client Row";
    layout { area(Content) { field(Code; Rec.Code) { } } }
}

report 51000 "Cell Report"
{
    ProcessingOnly = true;
    dataset { dataitem(Row; "Cell Client Row") { } }
    requestpage { layout { area(Content) { } } }
}
`,
  handles: {
    Page: 'Row: Record "Cell Client Row";',
    TestPage: 'P: TestPage "Cell Card";',
    Dialog: "D: Dialog;",
    Notification: "N: Notification;",
  },
  cells: [
    {
      type: "Session",
      method: "CurrentClientType",
      state: "noclient",
      call: "if CurrentClientType() = ClientType::Web then;",
    },
    {
      type: "Session",
      method: "DefaultClientType",
      state: "noclient",
      call: "if DefaultClientType() = ClientType::Web then;",
    },
    { type: "Session", method: "GuiAllowed", state: "noclient", call: "if GuiAllowed() then;" },
    ...ui("Dialog", "Confirm", "if Confirm('Go on?') then;", H.confirm),
    ...ui("Dialog", "Message", "Message('Done.');", H.message),
    ...ui("Dialog", "StrMenu", "if StrMenu('One,Two') = 1 then;", H.strMenu),
    ...ui("Dialog", "Open", "D.Open('Working');\n        D.Close();", undefined),
    ...ui("Page", "Run", 'Page.Run(Page::"Cell Card");', H.page),
    ...ui("Page", "RunRecord", 'Page.Run(Page::"Cell Card", Row);', H.page, { setup: insertRow }),
    ...ui(
      "Page",
      "RunModal",
      'if Page.RunModal(Page::"Cell Card", Row) = Action::LookupOK then;',
      H.modal,
      {
        setup: insertRow,
      },
    ),
    ...ui("TestPage", "OpenView", "P.OpenView();\n        P.Close();", undefined),
    ...ui("Report", "Run", 'Report.Run(Report::"Cell Report");', H.request),
    ...ui("Report", "RunModal", 'Report.RunModal(Report::"Cell Report");', H.request),
    ...ui(
      "Report",
      "RunRequestPage",
      "if Report.RunRequestPage(Report::\"Cell Report\") <> '' then;",
      H.request,
    ),
    {
      type: "Report",
      method: "Run",
      state: "reporthandler",
      call: 'Report.Run(Report::"Cell Report");',
      handlers: [H.report],
    },
    ...ui("Notification", "Send", "N.Message('Note');\n        N.Send();", H.notify),
    ...ui("Session", "Hyperlink", "Hyperlink('https://example.invalid/');", H.link),
  ],
};

/**
 * PR-26: #7586's family, the largest coherent open one after families 1-5 (213 standing sightings over all v3 stores after
 * R1036, 292 in PR-13's run): `GetUrl` in a form al-runner does not pin ("GetUrl(ClientType::<x>; the call had N arguments):
 * this object type or argument list (not pinned)"). One cell per client type and argument form: the client type alone, with the
 * company, with an object type and id (each object type), with a record, and with a record and UseFilters. Each cell fails on
 * purpose with `GETURL <url>`, so a run shows the URL each runtime builds (al-runner's and BC's hosts differ; the form is the
 * comparison), not only whether the call returned.
 */
const GETURL_CLIENTS = [
  "Current",
  "Default",
  "Web",
  "Windows",
  "Tablet",
  "Phone",
  "Desktop",
  "SOAP",
  "OData",
  "ODataV4",
  "Api",
] as const;
const INSERT_A = ["Row.Code := 'A';", "if Row.Insert() then;"];
const GETURL_FORMS: readonly (readonly [string, string, (readonly string[])?])[] = [
  ["Plain", ""],
  ["Company", ", CompanyName()"],
  ["Page", ', CompanyName(), ObjectType::Page, Page::"Cell Url Card"'],
  ["Report", ', CompanyName(), ObjectType::Report, Report::"Cell Url Report"'],
  ["Codeunit", ', CompanyName(), ObjectType::Codeunit, Codeunit::"Cell Url Service"'],
  ["Query", ', CompanyName(), ObjectType::Query, Query::"Cell Url Query"'],
  ["Table", ', CompanyName(), ObjectType::Table, Database::"Cell Url Row"'],
  ["PageRecord", ', CompanyName(), ObjectType::Page, Page::"Cell Url Card", Row', INSERT_A],
  [
    "PageFilters",
    ', CompanyName(), ObjectType::Page, Page::"Cell Url Card", Row, true',
    [...INSERT_A, "Row.SetRange(Code, 'A');"],
  ],
];
export const GET_URL: Family = {
  name: "get-url",
  issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/7586",
  // the issue's own text (the ledger's two #7586 keys). al-runner prints it with "(not pinned)", which `refusalText` strips
  // before classOf sees it; classOf folds both forms.
  known: [
    "GetUrl(ClientType::ODataV4; the call had 5 arguments): this object type or argument list (not pinned)",
  ],
  // ids 51000: BASE_ID (object types share ids; the cells' codeunits start at BASE_ID + 1)
  support: `table 51000 "Cell Url Row"
{
    fields { field(1; "Code"; Code[20]) { } }
    keys { key(PK; "Code") { Clustered = true; } }
}

page 51000 "Cell Url Card"
{
    PageType = Card;
    SourceTable = "Cell Url Row";
    layout { area(Content) { field(Code; Rec.Code) { } } }
}

report 51000 "Cell Url Report"
{
    ProcessingOnly = true;
    dataset { dataitem(Row; "Cell Url Row") { } }
}

codeunit 51000 "Cell Url Service"
{
    procedure Ping(): Text
    begin
        exit('pong');
    end;
}

query 51000 "Cell Url Query"
{
    elements { dataitem(Row; "Cell Url Row") { column(Code; Code) { } } }
}
`,
  handles: { GetUrl: 'Row: Record "Cell Url Row";' },
  cells: GETURL_CLIENTS.flatMap((client) =>
    GETURL_FORMS.map(
      ([form, args, setup]): Cell => ({
        type: "GetUrl",
        method: form,
        state: client,
        ...(setup !== undefined ? { setup } : {}),
        call: `Error('GETURL %1', GetUrl(ClientType::${client}${args}));`,
      }),
    ),
  ),
};

/**
 * PR-30: #7837's family, the largest coherent open one after families 1-7 under R1036's count (380 standing sightings in 11
 * stores, Field Service Integration's): a Dataverse table connection. The app builds `Url=%1; UserName=%2; ...` around the
 * test marker `@@test@@`, and al-runner pins only the exact string `@@test@@` ("RegisterTableConnection with a connection string
 * other than @@test@@"). One cell per connection string and operation (register; register and set as default; register and
 * unregister), and one per operation on a TableType = CRM table after the exact marker is registered (the family's second
 * cause, "Insert on a TableType = CRM table through a table connection").
 */
const TC_STRINGS: readonly (readonly [string, string])[] = [
  ["Marker", "@@test@@"],
  ["UrlMarker", "Url=@@test@@"],
  ["AppShape", "Url=@@test@@; UserName=cell; Password=cell; ProxyVersion=9; AuthType=Office365"],
  ["MarkerUpper", "@@TEST@@"],
  ["RealUrl", "Url=https://cell.example.invalid; AuthType=Office365"],
];
// Review (PR-30): BC keeps a table connection for the whole session and refuses a second registration of the same name ("...
// has already been registered"), while al-runner starts each codeunit fresh. So every cell uses its own connection name, and
// first unregisters a leftover of it, so no cell meets another's connection on BC.
const TC_FRESH = (name: string) =>
  `if HasTableConnection(TableConnectionType::CRM, '${name}') then UnregisterTableConnection(TableConnectionType::CRM, '${name}');`;
const TC_REGISTER = (name: string, s: string) =>
  `RegisterTableConnection(TableConnectionType::CRM, '${name}', '${s}');`;
export const TABLE_CONNECTION: Family = {
  name: "table-connection",
  issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/7837",
  known: [
    "RegisterTableConnection with a connection string other than @@test@@ (no Dataverse in the runtime)",
    "Insert on a TableType = CRM table through a table connection: whether the database trigger runs is not pinned",
  ],
  // ids 51000: BASE_ID (the cells' codeunits start at BASE_ID + 1)
  support: `table 51000 "Cell CRM Row"
{
    TableType = CRM;
    ExternalName = 'cell_row';
    fields
    {
        field(1; "Id"; Guid) { ExternalName = 'cell_rowid'; ExternalType = 'Uniqueidentifier'; ExternalAccess = Insert; }
        field(2; "Name"; Text[100]) { ExternalName = 'cell_name'; ExternalType = 'String'; }
    }
    keys { key(PK; "Id") { Clustered = true; } }
}

table 51001 "Cell CRM Trigger Row"
{
    // the second cause: a CRM table with a database trigger
    TableType = CRM;
    ExternalName = 'cell_trigger_row';
    fields
    {
        field(1; "Id"; Guid) { ExternalName = 'cell_trigger_rowid'; ExternalType = 'Uniqueidentifier'; ExternalAccess = Insert; }
        field(2; "Name"; Text[100]) { ExternalName = 'cell_name'; ExternalType = 'String'; }
    }
    keys { key(PK; "Id") { Clustered = true; } }

    trigger OnInsert()
    begin
        Name := 'set by OnInsert';
    end;
}
`,
  handles: {
    CRMRow: 'Row: Record "Cell CRM Row";',
    CRMTriggerRow: 'Row: Record "Cell CRM Trigger Row";',
  },
  cells: [
    ...TC_STRINGS.flatMap(([name, s]): Cell[] => [
      {
        type: "Connection",
        method: "Register",
        state: name,
        setup: [TC_FRESH(`${name}Register`)],
        call: TC_REGISTER(`${name}Register`, s),
      },
      {
        type: "Connection",
        method: "SetDefault",
        state: name,
        setup: [TC_FRESH(`${name}SetDefault`), TC_REGISTER(`${name}SetDefault`, s)],
        call: `SetDefaultTableConnection(TableConnectionType::CRM, '${name}SetDefault');`,
      },
      {
        type: "Connection",
        method: "Unregister",
        state: name,
        setup: [TC_FRESH(`${name}Unregister`), TC_REGISTER(`${name}Unregister`, s)],
        call: `UnregisterTableConnection(TableConnectionType::CRM, '${name}Unregister');`,
      },
    ]),
    ...(
      [
        ["Insert", ["Row.Id := CreateGuid();", "Row.Name := 'A';"], "Row.Insert();"],
        ["FindFirst", [], "if Row.FindFirst() then;"],
        ["IsEmpty", [], "if Row.IsEmpty() then;"],
        [
          "Modify",
          ["Row.Id := CreateGuid();", "Row.Name := 'A';", "Row.Insert();", "Row.Name := 'B';"],
          "Row.Modify();",
        ],
        [
          "Delete",
          ["Row.Id := CreateGuid();", "Row.Name := 'A';", "Row.Insert();"],
          "Row.Delete();",
        ],
      ] as const
    ).map(
      ([method, more, call]): Cell => ({
        type: "CRMRow",
        method,
        state: "marker",
        setup: [
          TC_FRESH(`CRM${method}`),
          TC_REGISTER(`CRM${method}`, "@@test@@"),
          `SetDefaultTableConnection(TableConnectionType::CRM, 'CRM${method}');`,
          ...more,
        ],
        call,
      }),
    ),
    // the same with a database trigger: OnInsert sets a field, read back
    ...(
      [
        ["Insert", "Row.Insert(true);"],
        ["InsertNoTrigger", "Row.Insert(false);"],
      ] as const
    ).map(
      ([method, call]): Cell => ({
        type: "CRMTriggerRow",
        method,
        state: "marker",
        setup: [
          TC_FRESH(`CRMT${method}`),
          TC_REGISTER(`CRMT${method}`, "@@test@@"),
          `SetDefaultTableConnection(TableConnectionType::CRM, 'CRMT${method}');`,
          "Row.Id := CreateGuid();",
          "Row.Name := 'A';",
        ],
        call,
      }),
    ),
  ],
};

/**
 * PR-32: #7924's family, the largest open coherent one after families 1-8 under R1036's count (265 standing sightings, 18 ledger
 * keys): a .NET exception raised inside AL ("DotNet <member> raised the .NET exception <type>: <message>; the text AL would see is
 * not pinned"). One site per .NET member the ledger names (invented calls that raise the same exception type), each in two
 * shapes: `guarded`, under asserterror alone, so the test's outcome does not depend on the text (the issue's claim); and `text`,
 * which carries the text AL sees (GetLastErrorText) out through Error, so BC's run gives upstream the texts. Plus three controls
 * that raise nothing. Left out: the BC-internal QR-code and PDF converters (a TypeInitializationException of the environment) and
 * XmlDocument.Validate (needs a schema set).
 */
interface DotnetSite {
  type: string;
  method: string;
  vars?: string[];
  setup?: string[];
  stmt: string;
}
/** PR-32: a throwing site in two shapes: under asserterror alone, and with GetLastErrorText carried out through Error. */
const guardedAndText = (s: DotnetSite): Cell[] =>
  (["guarded", "text"] as const).map((state) => ({
    type: s.type,
    method: s.method,
    state,
    ...(s.vars !== undefined ? { vars: s.vars } : {}),
    ...(s.setup !== undefined ? { setup: s.setup } : {}),
    call:
      state === "guarded"
        ? `asserterror ${s.stmt}`
        : `asserterror ${s.stmt} Error('DOTNET %1', GetLastErrorText());`,
  }));
const DOTNET_SITES: readonly DotnetSite[] = [
  { type: "Uri", method: "Ctor", stmt: "U := U.Uri('not a uri');" },
  { type: "UriBuilder", method: "Ctor", stmt: "UB := UB.UriBuilder('http://cell.example:port/');" },
  {
    type: "UriBuilder",
    method: "Port",
    setup: ["UB := UB.UriBuilder('http://cell.example/');"],
    stmt: "UB.Port := -5;",
  },
  {
    type: "UriBuilder",
    method: "Scheme",
    setup: ["UB := UB.UriBuilder('http://cell.example/');"],
    stmt: "UB.Scheme := '1 bad';",
  },
  { type: "CultureInfo", method: "Ctor", stmt: "CI := CI.CultureInfo('xx-NOPE-zz');" },
  {
    type: "ZipArchive",
    method: "Ctor",
    vars: ["MS: DotNet GenMemoryStream;"],
    setup: ["MS := MS.MemoryStream();"],
    stmt: "ZA := ZA.ZipArchive(MS);",
  },
  {
    type: "XmlTextWriter",
    method: "WriteEndDocument",
    vars: ["MS: DotNet GenMemoryStream;", "EN: DotNet GenEncoding;"],
    setup: ["MS := MS.MemoryStream();", "XW := XW.XmlTextWriter(MS, EN.UTF8);"],
    stmt: "XW.WriteEndDocument();",
  },
  {
    type: "DataTable",
    method: "RowsItem",
    vars: ["DR: DotNet GenDataRow;"],
    setup: ["DT := DT.DataTable();"],
    stmt: "DR := DT.Rows.Item(0);",
  },
  {
    type: "DataTable",
    method: "ColumnsItem",
    vars: ["DC: DotNet GenDataColumn;"],
    setup: ["DT := DT.DataTable();"],
    stmt: "DC := DT.Columns.Item(0);",
  },
  {
    type: "DataTable",
    method: "RowItem",
    vars: ["DR: DotNet GenDataRow;", "V: Variant;"],
    setup: ["DT := DT.DataTable();", "DR := DT.NewRow();"],
    stmt: "V := DR.Item('nope');",
  },
  {
    type: "JObject",
    method: "AddTwice",
    vars: ["JO2: DotNet GenJObject;"],
    setup: ["JO := JO.JObject();", "JO2 := JO2.JObject();", "JO.Add('a', JO2);"],
    stmt: "JO.Add('a', JO2);",
  },
  {
    type: "X509Certificate2",
    method: "Ctor",
    vars: ["Conv: DotNet GenConvert;"],
    stmt: "C := C.X509Certificate2(Conv.FromBase64String('AAAA'));",
  },
  {
    type: "RSACryptoServiceProvider",
    method: "Decrypt",
    vars: ["Conv: DotNet GenConvert;", "Bytes: DotNet GenArray;"],
    setup: ["RSA := RSA.RSACryptoServiceProvider();"],
    stmt: "Bytes := RSA.Decrypt(Conv.FromBase64String('AAAA'), false);",
  },
  {
    type: "Aes",
    method: "TransformFinalBlock",
    vars: ["D: DotNet GenICryptoTransform;", "Conv: DotNet GenConvert;", "Bytes: DotNet GenArray;"],
    setup: ["A := A.Create();", "D := A.CreateDecryptor();"],
    stmt: "Bytes := D.TransformFinalBlock(Conv.FromBase64String('AAAA'), 0, 3);",
  },
];
export const DOTNET_EXCEPTION: Family = {
  name: "dotnet-exception",
  issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/7924",
  target: "OnPrem",
  known: [
    "DotNet System.Data.DataRowCollection.Item raised the .NET exception System.IndexOutOfRangeException: <message>; the text AL would see is not pinned (ADR-014 section 7)",
  ],
  support: `dotnet
{
    assembly(System)
    {
        type(System.Uri; GenUri) { }
        type(System.UriBuilder; GenUriBuilder) { }
        type(System.Security.Cryptography.X509Certificates.X509Certificate2; GenX509Certificate2) { }
    }
    assembly(mscorlib)
    {
        type(System.Globalization.CultureInfo; GenCultureInfo) { }
        type(System.IO.MemoryStream; GenMemoryStream) { }
        type(System.Text.Encoding; GenEncoding) { }
        type(System.Convert; GenConvert) { }
        type(System.Array; GenArray) { }
        type(System.Security.Cryptography.RSACryptoServiceProvider; GenRSACryptoServiceProvider) { }
        type(System.Security.Cryptography.ICryptoTransform; GenICryptoTransform) { }
    }
    assembly(System.Core)
    {
        type(System.Security.Cryptography.Aes; GenAes) { }
    }
    assembly(System.IO.Compression)
    {
        type(System.IO.Compression.ZipArchive; GenZipArchive) { }
    }
    assembly(System.Xml)
    {
        type(System.Xml.XmlTextWriter; GenXmlTextWriter) { }
    }
    assembly(System.Data)
    {
        type(System.Data.DataTable; GenDataTable) { }
        type(System.Data.DataRow; GenDataRow) { }
        type(System.Data.DataColumn; GenDataColumn) { }
    }
    assembly(Newtonsoft.Json)
    {
        type(Newtonsoft.Json.Linq.JObject; GenJObject) { }
    }
}
`,
  handles: {
    Uri: "U: DotNet GenUri;",
    UriBuilder: "UB: DotNet GenUriBuilder;",
    CultureInfo: "CI: DotNet GenCultureInfo;",
    ZipArchive: "ZA: DotNet GenZipArchive;",
    XmlTextWriter: "XW: DotNet GenXmlTextWriter;",
    DataTable: "DT: DotNet GenDataTable;",
    JObject: "JO: DotNet GenJObject;",
    X509Certificate2: "C: DotNet GenX509Certificate2;",
    RSACryptoServiceProvider: "RSA: DotNet GenRSACryptoServiceProvider;",
    Aes: "A: DotNet GenAes;",
  },
  cells: [
    ...DOTNET_SITES.flatMap(guardedAndText),
    // controls: the same members with arguments that raise nothing
    { type: "Uri", method: "Ctor", state: "ok", call: "U := U.Uri('https://cell.example/');" },
    {
      type: "UriBuilder",
      method: "Ctor",
      state: "ok",
      call: "UB := UB.UriBuilder('http://cell.example/');",
    },
    { type: "CultureInfo", method: "Ctor", state: "ok", call: "CI := CI.CultureInfo('en-US');" },
  ],
};

/**
 * PR-33: R1044's uncovered form, the OpenSSL one of #7924's two largest keys (RSAWrapper.Decrypt 43, RSACryptoServiceProvider.Decrypt
 * 38 standing sightings, all Microsoft's crypto test apps): "raised the .NET exception Interop+Crypto+OpenSslCryptographicException".
 * The stored texts name three OpenSSL causes: "oaep decoding error" (PKCS1 ciphertext decrypted with OAEP), "padding check failed"
 * (OAEP ciphertext decrypted with PKCS1) and "value missing" (a key holding only its public part used to decrypt or sign). Each on
 * both RSA paths (RSACryptoServiceProvider; RSA.Create(), whose type is RSAWrapper), in PR-32's guarded and text shapes, plus a
 * control per path that decrypts with the padding it encrypted with.
 */
const CSP_VARS = ["EN: DotNet GenEncoding;", "Data: DotNet GenArray;", "Bytes: DotNet GenArray;"];
const WRAP_VARS = [...CSP_VARS, "P: DotNet GenRSAEncryptionPadding;"];
const CSP = (s: Omit<DotnetSite, "type" | "vars">): DotnetSite => ({
  type: "CSP",
  vars: CSP_VARS,
  ...s,
});
const WRAP = (s: Omit<DotnetSite, "type" | "vars">): DotnetSite => ({
  type: "RSA",
  vars: WRAP_VARS,
  ...s,
});
const CSP_KEY = ["R := R.RSACryptoServiceProvider();", "Data := EN.UTF8.GetBytes('cell');"];
const CSP_PUBLIC = [
  ...CSP_KEY,
  "R2 := R2.RSACryptoServiceProvider();",
  "R2.FromXmlString(R.ToXmlString(false));",
];
const WRAP_KEY = ["W := W.Create();", "Data := EN.UTF8.GetBytes('cell');"];
const WRAP_PUBLIC = [...WRAP_KEY, "W2 := W2.Create();", "W2.FromXmlString(W.ToXmlString(false));"];
const RSA_SITES: readonly DotnetSite[] = [
  CSP({
    method: "PkcsThenOaep",
    setup: [...CSP_KEY, "Bytes := R.Encrypt(Data, false);"],
    stmt: "Bytes := R.Decrypt(Bytes, true);",
  }),
  CSP({
    method: "OaepThenPkcs",
    setup: [...CSP_KEY, "Bytes := R.Encrypt(Data, true);"],
    stmt: "Bytes := R.Decrypt(Bytes, false);",
  }),
  CSP({
    method: "PublicOnlyDecrypt",
    setup: [...CSP_PUBLIC, "Bytes := R2.Encrypt(Data, false);"],
    stmt: "Bytes := R2.Decrypt(Bytes, false);",
  }),
  CSP({
    method: "PublicOnlySignData",
    setup: CSP_PUBLIC,
    stmt: "Bytes := R2.SignData(Data, 'SHA256');",
  }),
  WRAP({
    method: "PkcsThenOaep",
    setup: [...WRAP_KEY, "Bytes := W.Encrypt(Data, P.Pkcs1);"],
    stmt: "Bytes := W.Decrypt(Bytes, P.OaepSHA1);",
  }),
  WRAP({
    method: "OaepThenPkcs",
    setup: [...WRAP_KEY, "Bytes := W.Encrypt(Data, P.OaepSHA1);"],
    stmt: "Bytes := W.Decrypt(Bytes, P.Pkcs1);",
  }),
  WRAP({
    method: "PublicOnlyDecrypt",
    setup: [...WRAP_PUBLIC, "Bytes := W2.Encrypt(Data, P.Pkcs1);"],
    stmt: "Bytes := W2.Decrypt(Bytes, P.Pkcs1);",
  }),
];
export const DOTNET_EXCEPTION_RSA: Family = {
  name: "dotnet-exception-rsa",
  issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/7924",
  target: "OnPrem",
  known: DOTNET_EXCEPTION.known,
  support: `dotnet
{
    assembly(mscorlib)
    {
        type(System.Text.Encoding; GenEncoding) { }
        type(System.Array; GenArray) { }
        type(System.Security.Cryptography.RSACryptoServiceProvider; GenRSACryptoServiceProvider) { }
        type(System.Security.Cryptography.RSA; GenRSA) { }
        type(System.Security.Cryptography.RSAEncryptionPadding; GenRSAEncryptionPadding) { }
    }
}
`,
  handles: {
    CSP: "R: DotNet GenRSACryptoServiceProvider;\n        R2: DotNet GenRSACryptoServiceProvider;",
    RSA: "W: DotNet GenRSA;\n        W2: DotNet GenRSA;",
  },
  cells: [
    ...RSA_SITES.flatMap(guardedAndText),
    // controls: decrypt with the padding the data was encrypted with
    {
      type: "CSP",
      method: "SamePadding",
      state: "ok",
      vars: CSP_VARS,
      setup: [...CSP_KEY, "Bytes := R.Encrypt(Data, true);"],
      call: "Bytes := R.Decrypt(Bytes, true);",
    },
    {
      type: "RSA",
      method: "SamePadding",
      state: "ok",
      vars: WRAP_VARS,
      setup: [...WRAP_KEY, "Bytes := W.Encrypt(Data, P.OaepSHA1);"],
      call: "Bytes := W.Decrypt(Bytes, P.OaepSHA1);",
    },
  ],
};

/**
 * PR-33: family 10, #8038's, the largest open coherent one after families 1-9 under R1036's count (133 standing sightings, one
 * key): "a permission denial (read permission on object type 0 id 2000000157) whose error is not pinned yet (a FlowField over a
 * system table)". Published Application's own FlowFields read system tables the caller never names: Tenant Visible and PerTenant
 * Or Installed look up NAV App Extra (2000000157), Installed checks Installed Application. Upstream has pinned two shapes (a
 * FindFirst with ID and Tenant Visible; an app table's FlowField over Published Application with ID and Tenant Visible); four
 * Extension Management tests still meet the refusal. One cell per read that makes such a FlowField read, under a set that grants
 * Published Application and under one that grants only the app's own table, plus a plain FindFirst as the control.
 */
const PUBAPP_READS: readonly (readonly [
  type: "PubApp" | "Item",
  method: string,
  setup: string[],
  read: string,
])[] = [
  [
    "PubApp",
    "FindFirstIdTenantVisible",
    ["PA.SetRange(ID, Me.Id());", 'PA.SetRange("Tenant Visible", true);'],
    "if PA.FindFirst() then;",
  ],
  [
    "PubApp",
    "FindFirstTenantVisible",
    ['PA.SetRange("Tenant Visible", true);'],
    "if PA.FindFirst() then;",
  ],
  [
    "PubApp",
    "FindFirstIdPerTenant",
    ["PA.SetRange(ID, Me.Id());", 'PA.SetRange("PerTenant Or Installed", true);'],
    "if PA.FindFirst() then;",
  ],
  [
    "PubApp",
    "FindFirstIdInstalled",
    ["PA.SetRange(ID, Me.Id());", "PA.SetRange(Installed, true);"],
    "if PA.FindFirst() then;",
  ],
  [
    "PubApp",
    "CalcTenantVisible",
    ["PA.SetRange(ID, Me.Id());"],
    'if PA.FindFirst() then PA.CalcFields("Tenant Visible");',
  ],
  [
    "PubApp",
    "CalcPerTenant",
    ["PA.SetRange(ID, Me.Id());"],
    'if PA.FindFirst() then PA.CalcFields("PerTenant Or Installed");',
  ],
  [
    "PubApp",
    "CalcInstalled",
    ["PA.SetRange(ID, Me.Id());"],
    "if PA.FindFirst() then PA.CalcFields(Installed);",
  ],
  [
    "PubApp",
    "IsEmptyTenantVisible",
    ['PA.SetRange("Tenant Visible", true);'],
    "if PA.IsEmpty() then;",
  ],
  [
    "PubApp",
    "CountTenantVisible",
    ['PA.SetRange("Tenant Visible", true);'],
    "if PA.Count() = 0 then;",
  ],
  ["Item", "LookupNameTenantVisible", [], 'Item.CalcFields("Name TV");'],
  ["Item", "ExistTenantVisible", [], 'Item.CalcFields("Exists TV");'],
  ["Item", "CountTenantVisible", [], 'Item.CalcFields("Count TV");'],
  ["Item", "LookupNamePerTenant", [], 'Item.CalcFields("Name PerTenant");'],
  ["Item", "LookupTenantVisible", [], 'Item.CalcFields("Tenant Visible Of App");'],
];
const PUBAPP_SETS = [
  ["granted", "Cell Grant PubApp"],
  ["item only", "Cell Grant Item"],
] as const;
const PUBAPP_VARS = ["Me: ModuleInfo;", 'PermissionsMock: Codeunit "Permissions Mock";'];
const PUBAPP_ITEM = ["Item.Code := 'A';", 'Item."Extension ID" := Me.Id();', "Item.Insert();"];
export const PUBAPP_FLOWFIELD: Family = {
  name: "pubapp-flowfield",
  issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/8038",
  target: "OnPrem",
  dependencies: PERMISSION_DENIAL.dependencies ?? [],
  known: [
    "a permission denial (read permission on object type 0 id 2000000157) whose error is not pinned yet (a FlowField over a system table); the test is not run",
    // family 4's (#7854): under the set without Published Application, the read of Published Application itself
    ...(PERMISSION_DENIAL.known[0] !== undefined ? [PERMISSION_DENIAL.known[0]] : []),
  ],
  support: `table 51000 "Cell Item"
{
    fields
    {
        field(1; "Code"; Code[20]) { }
        field(2; "Extension ID"; Guid) { }
        field(3; "Name TV"; Text[250])
        {
            FieldClass = FlowField;
            CalcFormula = lookup("Published Application".Name where(ID = field("Extension ID"), "Tenant Visible" = const(true)));
        }
        field(4; "Exists TV"; Boolean)
        {
            FieldClass = FlowField;
            CalcFormula = exist("Published Application" where(ID = field("Extension ID"), "Tenant Visible" = const(true)));
        }
        field(5; "Count TV"; Integer)
        {
            FieldClass = FlowField;
            CalcFormula = count("Published Application" where("Tenant Visible" = const(true)));
        }
        field(6; "Name PerTenant"; Text[250])
        {
            FieldClass = FlowField;
            CalcFormula = lookup("Published Application".Name where(ID = field("Extension ID"), "PerTenant Or Installed" = const(true)));
        }
        field(7; "Tenant Visible Of App"; Boolean)
        {
            FieldClass = FlowField;
            CalcFormula = lookup("Published Application"."Tenant Visible" where(ID = field("Extension ID")));
        }
    }
    keys { key(PK; "Code") { Clustered = true; } }
}

permissionset 51000 "Cell Grant PubApp"
{
    Assignable = true;
    Permissions = tabledata "Cell Item" = RIMD,
        tabledata "Published Application" = R;
}

permissionset 51001 "Cell Grant Item"
{
    Assignable = true;
    Permissions = tabledata "Cell Item" = RIMD;
}
`,
  handles: {
    PubApp: 'PA: Record "Published Application";',
    Item: 'Item: Record "Cell Item";',
  },
  cells: [
    ...PUBAPP_READS.flatMap(([type, method, filters, read]) =>
      PUBAPP_SETS.map(
        ([state, set]): Cell => ({
          type,
          method,
          state,
          vars: PUBAPP_VARS,
          // BC review (lethal-bugs, bc2): a test codeunit without TestPermissions runs Restrictive on BC, so an Item cell's own
          // Insert is refused before the set is applied; an Item cell applies its set (which grants Cell Item RIMD) first
          setup:
            type === "Item"
              ? [
                  "NavApp.GetCurrentModuleInfo(Me);",
                  `PermissionsMock.Set('${set}');`,
                  ...PUBAPP_ITEM,
                ]
              : ["NavApp.GetCurrentModuleInfo(Me);", ...filters],
          call: type === "Item" ? read : `PermissionsMock.Set('${set}');\n        ${read}`,
        }),
      ),
    ),
    // control: a read of Published Application that touches none of its FlowFields
    ...PUBAPP_SETS.map(
      ([state, set]): Cell => ({
        type: "PubApp",
        method: "FindFirstIdOnly",
        state,
        vars: PUBAPP_VARS,
        setup: ["NavApp.GetCurrentModuleInfo(Me);", "PA.SetRange(ID, Me.Id());"],
        call: `PermissionsMock.Set('${set}');\n        if PA.FindFirst() then;`,
      }),
    ),
  ],
};

/**
 * PR-52: Format, Evaluate and the text functions. Every cell makes ONE call and ends in `Error('V:%1', <result>)`: a text result
 * goes in as it is, any other value through `Format(<value>, 0, 9)` (the XML format: fixed, locale-free), and an Evaluate cell
 * reports `V:<ok>|<value>`. So a cell's answer is its failure message (or "refused"); nothing is asserted. A message that does
 * not start with `V:` is an error the call itself raised.
 */
type FmtValue = {
  readonly type: string;
  readonly decl: string;
  readonly picture?: string;
  readonly states: readonly (readonly [string, string])[];
};
const FMT_VALUES: readonly FmtValue[] = [
  {
    type: "Decimal",
    decl: "Decimal",
    picture: "<Precision,2:2><Standard Format,0>",
    states: [
      ["zero", "V := 0;"],
      ["negative", "V := -1234.5;"],
      ["large", "V := 123456789012.345;"],
      ["many decimals", "V := 1.23456789;"],
      ["half cent", "V := 0.005;"],
    ],
  },
  {
    type: "Integer",
    decl: "Integer",
    picture: "<Sign><Integer,6><Filler Character,0>",
    states: [
      ["zero", "V := 0;"],
      ["negative", "V := -42;"],
      ["max", "V := 2147483647;"],
      ["min", "V := -2147483647;\nV -= 1;"],
    ],
  },
  {
    type: "BigInteger",
    decl: "BigInteger",
    states: [
      ["zero", "V := 0;"],
      // no constant above the Integer range compiles, so the limits are built (2^63 - 1 and -2^63)
      [
        "max",
        "V := 2147483647;\nV := V * 65536;\nV := V * 65536;\nV += 2147483647;\nV += 2147483647;\nV += 1;",
      ],
      [
        "min",
        "V := -2147483647;\nV := V * 65536;\nV := V * 65536;\nV -= 2147483647;\nV -= 2147483647;\nV -= 2;",
      ],
    ],
  },
  {
    type: "Boolean",
    decl: "Boolean",
    states: [
      ["true", "V := true;"],
      ["false", "V := false;"],
    ],
  },
  {
    type: "Date",
    decl: "Date",
    picture: "<Day,2>/<Month,2>/<Year4>",
    states: [
      ["undefined", "V := 0D;"],
      ["normal", "V := DMY2Date(15, 3, 2024);"],
      ["closing date", "V := ClosingDate(DMY2Date(31, 12, 2023));"],
    ],
  },
  {
    type: "Time",
    decl: "Time",
    picture: "<Hours24>:<Minutes,2>",
    states: [
      ["undefined", "V := 0T;"],
      ["afternoon", "V := 143015T;"],
    ],
  },
  {
    type: "DateTime",
    decl: "DateTime",
    picture: "<Day,2>/<Month,2>/<Year4> <Hours24>:<Minutes,2>",
    states: [
      ["undefined", "V := 0DT;"],
      ["normal", "V := CreateDateTime(DMY2Date(15, 3, 2024), 143015T);"],
    ],
  },
  {
    type: "Duration",
    decl: "Duration",
    states: [
      ["zero", "V := 0;"],
      ["day and more", "V := 90061001;"],
    ],
  },
  {
    type: "Option",
    decl: "Option Alpha,Beta,Gamma",
    states: [
      ["first", "V := V::Alpha;"],
      ["third", "V := V::Gamma;"],
    ],
  },
  {
    type: "Guid",
    decl: "Guid",
    states: [
      ["null", "Evaluate(V, '{00000000-0000-0000-0000-000000000000}');"],
      ["set", "Evaluate(V, '{12345678-1234-1234-1234-123456789ABC}');"],
    ],
  },
  {
    type: "Code",
    decl: "Code[10]",
    states: [
      ["lower", "V := 'abc';"],
      ["empty", "V := '';"],
    ],
  },
  {
    type: "Text",
    decl: "Text",
    states: [
      ["plain", "V := 'Hello';"],
      ["empty", "V := '';"],
      ["padded", "V := '  x  ';"],
    ],
  },
];
const FMT_VARIANTS: readonly (readonly [string, string])[] = [
  ["Format", "Format(V)"],
  ["Format 0,9", "Format(V, 0, 9)"],
];
const FMT_EXTRA: readonly (readonly [string, string])[] = [
  ["Format len6", "Format(V, 6)"],
  ["Format 0,0", "Format(V, 0, 0)"],
  ["Format 0,1", "Format(V, 0, 1)"],
  ["Format 0,2", "Format(V, 0, 2)"],
];

/** Evaluate cells: the type, its declaration, and (state, text) pairs. */
const EVAL_TYPES: readonly (readonly [string, string, readonly (readonly [string, string])[]])[] = [
  [
    "Integer",
    "Integer",
    [
      ["valid", "42"],
      ["padded", " 42 "],
      ["negative", "-7"],
      ["plus sign", "+5"],
      ["decimal text", "4.2"],
      ["comma text", "4,2"],
      ["invalid", "abc"],
      ["empty", ""],
      ["overflow", "2147483648"],
      ["thousands", "1,234"],
    ],
  ],
  [
    "Decimal",
    "Decimal",
    [
      ["dot", "1.5"],
      ["comma", "1,5"],
      ["thousands", "1,234.56"],
      ["padded", " 12.5 "],
      ["exponent", "1e3"],
      ["invalid", "abc"],
      ["empty", ""],
      ["two dots", "1.2.3"],
    ],
  ],
  [
    "Boolean",
    "Boolean",
    [
      ["true", "true"],
      ["upper", "TRUE"],
      ["yes", "Yes"],
      ["one", "1"],
      ["no", "No"],
      ["zero", "0"],
      ["invalid", "maybe"],
      ["empty", ""],
    ],
  ],
  [
    "Date",
    "Date",
    [
      ["iso", "2024-03-15"],
      ["dotted", "15.03.2024"],
      ["slashed", "03/15/2024"],
      ["short", "150324"],
      ["invalid", "99.99.2024"],
      ["empty", ""],
      ["padded", " 2024-03-15 "],
      ["text", "abc"],
    ],
  ],
  [
    "Time",
    "Time",
    [
      ["hms", "14:30:15"],
      ["hm", "14:30"],
      ["pm", "2:30 PM"],
      ["millis", "14:30:15.123"],
      ["invalid", "25:00:00"],
      ["empty", ""],
      ["text", "abc"],
    ],
  ],
  [
    "DateTime",
    "DateTime",
    [
      ["iso", "2024-03-15T14:30:15"],
      ["iso z", "2024-03-15T14:30:15.000Z"],
      ["date only", "15.03.2024"],
      ["date and time", "15.03.2024 14:30:15"],
      ["invalid", "abc"],
      ["empty", ""],
    ],
  ],
  [
    "Duration",
    "Duration",
    [
      ["millis", "1500"],
      ["days", "1 day"],
      ["hours", "2 hours"],
      ["compound", "1 day 2 hours"],
      ["invalid", "abc"],
      ["empty", ""],
    ],
  ],
  [
    "Guid",
    "Guid",
    [
      ["braced", "{12345678-1234-1234-1234-123456789ABC}"],
      ["bare", "12345678-1234-1234-1234-123456789ABC"],
      ["lower", "{12345678-1234-1234-1234-123456789abc}"],
      ["short", "{1234}"],
      ["invalid", "abc"],
      ["empty", ""],
    ],
  ],
  [
    "Option",
    "Option Alpha,Beta,Gamma",
    [
      ["name", "Beta"],
      ["lower name", "beta"],
      ["index", "2"],
      ["out of range", "7"],
      ["invalid", "Delta"],
      ["empty", ""],
      ["padded", " Gamma "],
    ],
  ],
  [
    "Code",
    "Code[5]",
    [
      ["lower", "abc"],
      ["too long", "abcdefgh"],
      ["padded", " ab "],
      ["empty", ""],
    ],
  ],
];
/** Evaluate cells that also run with format number 9 (the XML text each type reads). */
const EVAL_XML = new Set([
  "Decimal|dot",
  "Decimal|comma",
  "Boolean|true",
  "Boolean|one",
  "Date|iso",
  "Date|dotted",
  "Time|hms",
  "DateTime|iso",
  "DateTime|iso z",
  "Integer|valid",
  "Integer|decimal text",
  "Guid|braced",
]);

const withDepends = (d: Cell["depends"]) => (d !== undefined ? { depends: d } : {});
/** Evaluate cells start with X set to this, so a failed Evaluate shows whether X was kept or reset. */
const EVAL_SENTINEL: Readonly<Record<string, string>> = {
  Integer: "X := 77;",
  Decimal: "X := 7.25;",
  Boolean: "X := true;",
  Date: "X := DMY2Date(1, 1, 2000);",
  Time: "X := 120000T;",
  DateTime: "X := CreateDateTime(DMY2Date(1, 1, 2000), 120000T);",
  Duration: "X := 5000;",
  Guid: "Evaluate(X, '{AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE}');",
  Option: "X := X::Gamma;",
  Code: "X := 'zz';",
};
/** A value cell's dependence: the DateTime built with CreateDateTime reads the time zone; default formats read language and region. */
const fmtDepends = (v: FmtValue, state: string, method: string): Cell["depends"] =>
  v.type === "DateTime" && state === "normal"
    ? "tz"
    : ["Text", "Code", "Guid"].includes(v.type) || method === "Format 0,9"
      ? undefined
      : "locale";
const fmtCell = (
  v: FmtValue,
  state: string,
  setup: string,
  method: string,
  expr: string,
): Cell => ({
  type: v.type,
  method,
  state,
  vars: [`V: ${v.decl};`],
  setup: setup.split("\n"),
  call: `Error('V:[%1]', ${expr});`,
  ...withDepends(fmtDepends(v, state, method)),
});
/** A text-function cell; a `vars` entry holding `:=` is a setup statement. */
const textCell = (
  type: string,
  method: string,
  expr: string,
  text = true,
  vars: string[] = [],
  depends?: Cell["depends"],
): Cell => ({
  type,
  method,
  state: "",
  vars: vars.filter((v) => !v.includes(":=")),
  setup: vars.filter((v) => v.includes(":=")),
  call: `Error('V:[%1]', ${text ? expr : `Format(${expr}, 0, 9)`});`,
  ...withDepends(depends),
});
/** A text-function cell whose answer reads the session's language and region. */
const localeCell = (
  type: string,
  method: string,
  expr: string,
  text = true,
  vars: string[] = [],
): Cell => textCell(type, method, expr, text, vars, "locale");
const evalCell = (
  [type, decl]: readonly [string, string],
  state: string,
  text: string,
  n9: boolean,
): Cell => ({
  type,
  method: n9 ? "Evaluate 9" : "Evaluate",
  state,
  vars: [`X: ${decl};`, "Ok: Boolean;"],
  setup: [EVAL_SENTINEL[type] ?? ""],
  call: `Ok := Evaluate(X, '${text}'${n9 ? ", 9" : ""}); Error('V:[%1|%2]', Format(Ok, 0, 9), Format(X, 0, 9));`,
  ...withDepends(
    type === "DateTime" && ["iso", "date only", "date and time"].includes(state)
      ? "tz"
      : n9
        ? undefined
        : "locale",
  ),
});

const S_ABCDEF = ["S: Text;", "S := 'abcdef';"];
const S_ABAN = ["S: Text;", "S := 'banana';"];
const S_CSV = ["S: Text;", "S := 'a,b,,c';"];
const FORMAT_EVALUATE_CELLS: Cell[] = [
  ...FMT_VALUES.flatMap((v) =>
    v.states.flatMap(([state, setup], si) => [
      ...FMT_VARIANTS.map(([m, e]) => fmtCell(v, state, setup, m, e)),
      ...(si === 0 ? FMT_EXTRA.map(([m, e]) => fmtCell(v, state, setup, m, e)) : []),
      ...(v.picture !== undefined && si < 2
        ? [fmtCell(v, state, setup, "Format picture", `Format(V, 0, '${v.picture}')`)]
        : []),
    ]),
  ),
  ...EVAL_TYPES.flatMap(([type, decl, states]) =>
    states.flatMap(([state, text]) => [
      evalCell([type, decl], state, text, false),
      ...(EVAL_XML.has(`${type}|${state}`) ? [evalCell([type, decl], state, text, true)] : []),
    ]),
  ),
  textCell("CopyStr", "start 0", "CopyStr('abcdef', 0, 2)"),
  textCell("CopyStr", "start past end", "CopyStr('abcdef', 9, 2)"),
  textCell("CopyStr", "length past end", "CopyStr('abcdef', 4, 99)"),
  textCell("CopyStr", "negative length", "CopyStr('abcdef', 2, -1)"),
  textCell("CopyStr", "length 0", "CopyStr('abcdef', 2, 0)"),
  textCell("CopyStr", "no length", "CopyStr('abcdef', 3)"),
  textCell("CopyStr", "start negative", "CopyStr('abcdef', -2, 2)"),
  textCell("PadStr", "pad longer", "PadStr('ab', 5)"),
  textCell("PadStr", "pad filler", "PadStr('ab', 5, 'xy')"),
  textCell("PadStr", "cut shorter", "PadStr('abcdef', 3)"),
  textCell("PadStr", "negative length", "PadStr('ab', -1)"),
  textCell("PadStr", "length 0", "PadStr('ab', 0)"),
  textCell("PadStr", "empty filler", "PadStr('ab', 5, '')"),
  textCell("SelectStr", "second", "SelectStr(2, 'a,b,c')"),
  textCell("SelectStr", "out of range", "SelectStr(4, 'a,b,c')"),
  textCell("SelectStr", "zero", "SelectStr(0, 'a,b,c')"),
  textCell("SelectStr", "negative", "SelectStr(-1, 'a,b,c')"),
  textCell("SelectStr", "empty item", "SelectStr(2, 'a,,c')"),
  textCell("SelectStr", "empty text", "SelectStr(1, '')"),
  textCell("ConvertStr", "equal lengths", "ConvertStr('abcabc', 'ab', 'xy')"),
  textCell("ConvertStr", "to shorter", "ConvertStr('abcabc', 'abc', 'x')"),
  textCell("ConvertStr", "to longer", "ConvertStr('abcabc', 'a', 'xyz')"),
  textCell("ConvertStr", "empty from", "ConvertStr('abc', '', '')"),
  ...["<", ">", "="].map((w) => textCell("DelChr", `where ${w}`, `DelChr('  a b  ', '${w}', ' ')`)),
  textCell("DelChr", "no where", "DelChr('  a b  ')"),
  textCell("DelChr", "several chars", "DelChr('a.b-c', '=', '.-')"),
  textCell("DelChr", "empty set", "DelChr(' a ', '<>', '')"),
  textCell("IncStr", "no digits", "IncStr('ABC')"),
  textCell("IncStr", "nine", "IncStr('9')"),
  textCell("IncStr", "letter nine", "IncStr('A9')"),
  textCell("IncStr", "Z99", "IncStr('Z99')"),
  textCell("IncStr", "leading zeros", "IncStr('A007')"),
  textCell("IncStr", "empty", "IncStr('')"),
  textCell("IncStr", "digits then text", "IncStr('12AB')"),
  textCell("IncStr", "negative", "IncStr('-5')"),
  textCell("StrSubstNo", "missing arg", "StrSubstNo('%1 %2', 'a')"),
  textCell("StrSubstNo", "extra arg", "StrSubstNo('%1', 'a', 'b')"),
  textCell("StrSubstNo", "percent ten", "StrSubstNo('%10', 'a')"),
  textCell("StrSubstNo", "hash slots", "StrSubstNo('#1###', 'ab')"),
  textCell("StrSubstNo", "no slot", "StrSubstNo('plain', 'a')"),
  textCell("StrSubstNo", "slot twice", "StrSubstNo('%1-%1', 'a')"),
  localeCell("StrSubstNo", "integer arg", "StrSubstNo('%1', 12)"),
  localeCell("StrSubstNo", "boolean arg", "StrSubstNo('%1', true)"),
  localeCell("StrSubstNo", "decimal arg", "StrSubstNo('%1', 1.5)"),
  localeCell("StrSubstNo", "date arg", "StrSubstNo('%1', DMY2Date(15, 3, 2024))"),
  localeCell("UpperCase", "non-ASCII", "UpperCase('äöüßé')"),
  localeCell("LowerCase", "non-ASCII", "LowerCase('ÄÖÜÉ')"),
  textCell("UpperCase", "ASCII", "UpperCase('abc xyz')"),
  textCell("LowerCase", "ASCII", "LowerCase('ABC XYZ')"),
  textCell("StrPos", "found", "StrPos('abcabc', 'ca')", false),
  textCell("StrPos", "not found", "StrPos('abcabc', 'zz')", false),
  textCell("StrPos", "empty needle", "StrPos('abc', '')", false),
  textCell("StrPos", "empty hay", "StrPos('', 'a')", false),
  textCell("StrPos", "case differs", "StrPos('abc', 'B')", false),
  textCell("StrLen", "padded", "StrLen('  ab  ')", false),
  textCell("StrLen", "empty", "StrLen('')", false),
  textCell("MaxStrLen", "text var", "MaxStrLen(C)", false, ["C: Text[7];"]),
  textCell("Substring", "from 1", "S.Substring(1)", true, S_ABCDEF),
  textCell("Substring", "from 3", "S.Substring(3)", true, S_ABCDEF),
  textCell("Substring", "from 3 len 2", "S.Substring(3, 2)", true, S_ABCDEF),
  textCell("Substring", "from 0", "S.Substring(0)", true, S_ABCDEF),
  textCell("Substring", "past end", "S.Substring(9)", true, S_ABCDEF),
  textCell("Substring", "length past end", "S.Substring(3, 99)", true, S_ABCDEF),
  textCell("Split", "count", "S.Split(',').Count()", false, S_CSV),
  textCell("Split", "second", "S.Split(',').Get(2)", true, S_CSV),
  textCell("Split", "empty item", "S.Split(',').Get(3)", true, S_CSV),
  textCell("Split", "no separator", "S.Split(',').Count()", false, ["S: Text;", "S := 'abc';"]),
  textCell("Split", "empty text", "S.Split(',').Count()", false, ["S: Text;", "S := '';"]),
  textCell("Split", "several seps", "S.Split(',', ';').Count()", false, [
    "S: Text;",
    "S := 'a,b;c';",
  ]),
  textCell("Split", "get past end", "S.Split(',').Get(9)", true, ["S: Text;", "S := 'a,b';"]),
  textCell("Replace", "all", "S.Replace('a', 'x')", true, S_ABAN),
  textCell("Replace", "empty old", "S.Replace('', 'x')", true, S_ABAN),
  textCell("Trim", "both ends", "S.Trim()", true, ["S: Text;", "S := '  a b  ';"]),
  textCell("TrimStart", "chars", "S.TrimStart('x')", true, ["S: Text;", "S := 'xxaxx';"]),
  textCell("TrimEnd", "chars", "S.TrimEnd('x')", true, ["S: Text;", "S := 'xxaxx';"]),
  textCell("IndexOf", "found", "S.IndexOf('na')", false, S_ABAN),
  textCell("IndexOf", "from 4", "S.IndexOf('na', 4)", false, S_ABAN),
  textCell("IndexOfAny", "set", "S.IndexOfAny('nb')", false, S_ABAN),
  textCell("PadLeft", "pad", "S.PadLeft(5, '0')", true, ["S: Text;", "S := '12';"]),
  textCell("PadRight", "pad", "S.PadRight(5, '0')", true, ["S: Text;", "S := '12';"]),
  textCell("PadLeft", "shorter", "S.PadLeft(1, '0')", true, ["S: Text;", "S := '12';"]),
  localeCell("ToUpper", "non-ASCII", "S.ToUpper()", true, ["S: Text;", "S := 'äöüß';"]),
  localeCell("ToLower", "non-ASCII", "S.ToLower()", true, ["S: Text;", "S := 'ÄÖÜ';"]),
  textCell("StartsWith", "case differs", "S.StartsWith('AB')", false, ["S: Text;", "S := 'abc';"]),
  textCell("EndsWith", "empty", "S.EndsWith('')", false, ["S: Text;", "S := 'abc';"]),
  textCell("Contains", "case differs", "S.Contains('B')", false, ["S: Text;", "S := 'abc';"]),
  textCell("Format", "text literal", "Format('abc')"),
  textCell("Format", "text literal len 2", "Format('abc', 2)"),
  textCell("Format", "text literal 0,9", "Format('a<b&c', 0, 9)"),
  // the control for Error's own substitution: a `%1`, a `#1#` and a backslash inside the argument, passed through unchanged?
  textCell("Error", "own substitution", "'%1#1#\\x'"),
  // the time-zone probe: local midnight 2000-01-01 printed as UTC, so the answer IS the session's UTC offset
  textCell(
    "TimeZone",
    "probe",
    "Format(CreateDateTime(DMY2Date(1, 1, 2000), 0T), 0, 9)",
    true,
    [],
    "tz",
  ),
];

/** The same cell under Danish (GlobalLanguage 1030), set before the one call; each is its own codeunit, so nothing is restored. */
const inLang = (c: Cell, code = 1030): Cell => ({
  ...c,
  state: `lang${code} ${c.state}`.trim(),
  setup: [`GlobalLanguage(${code});`, ...(c.setup ?? [])],
  depends: "locale",
});
const fmtIn = (type: string, state: string, method: string, expr: string, code = 1030): Cell => {
  const v = FMT_VALUES.find((x) => x.type === type);
  const s = v?.states.find(([n]) => n === state);
  if (v === undefined || s === undefined) throw new Error(`no value ${type} ${state}`);
  return inLang(fmtCell(v, state, s[1], method, expr), code);
};
const LANG_FORMATS: readonly (readonly [string, string, string])[] = [
  ["Boolean", "true", "6"],
  ["Decimal", "negative", "12"],
  ["Decimal", "large", ""],
  ["Date", "normal", "12"],
  ["Date", "closing date", ""],
  ["Time", "afternoon", "10"],
  ["DateTime", "normal", "20"],
  ["Option", "third", "8"],
];
const LANG_CELLS: Cell[] = [
  ...LANG_FORMATS.flatMap(([type, state, len]) => [
    fmtIn(type, state, "Format", "Format(V)"),
    ...(len !== "" ? [fmtIn(type, state, `Format len${len}`, `Format(V, ${len})`)] : []),
  ]),
  ...["Ja", "Nej", "Yes", "true"].map((t) => inLang(evalCell(["Boolean", "Boolean"], t, t, false))),
  ...["1,5", "1.5"].map((t) => inLang(evalCell(["Decimal", "Decimal"], t, t, false))),
  ...["15.03.2024", "15-03-2024", "2024-03-15"].map((t) =>
    inLang(evalCell(["Date", "Date"], t, t, false)),
  ),
  inLang(textCell("StrSubstNo", "decimal arg", "StrSubstNo('%1', 1234.5)")),
  inLang(textCell("StrSubstNo", "date arg", "StrSubstNo('%1', DMY2Date(15, 3, 2024))")),
  inLang(textCell("UpperCase", "Danish letters", "UpperCase('æøåé')")),
  inLang(textCell("LowerCase", "Danish letters", "LowerCase('ÆØÅÉ')")),
  // the session probes: the language the set took, and the Windows language (read-only; no AL call sets a region or format)
  inLang(textCell("GlobalLanguage", "probe", "GlobalLanguage()", false)),
  textCell("WindowsLanguage", "probe", "WindowsLanguage()", false, [], "locale"),
];

/**
 * PR-63: the same language set under German, French, Norwegian and Swedish, then what Danish lacked, then month and day names
 * under all five and English, then the GlobalLanguage carry-over. All appended after the 326 PR-52 cells, so their ids stay.
 */
const LR_ENUM: FmtValue = {
  type: "Enum",
  decl: 'Enum "LR Color"',
  states: [
    // the captions are the enum's default ones: no translation files, so these cells are no evidence about translated captions
    ["first default caption", 'V := "LR Color"::Red;'],
    ["third default caption", 'V := "LR Color"::Blue;'],
  ],
};
const ENUM_SUPPORT = `enum 51000 "LR Color"
{
    Extensible = false;

    value(0; Red) { Caption = 'Red'; }
    value(1; Green) { Caption = 'Green'; }
    value(2; Blue) { Caption = 'Blue'; }
}

codeunit 51540 "LR Carry Mark"
{
    SingleInstance = true;

    var
        Counter: Integer;

    procedure Increment()
    begin
        Counter += 1;
    end;

    procedure Count(): Integer
    begin
        exit(Counter);
    end;
}
`;
const PICTURES: readonly (readonly [string, string])[] = [
  ["precision", "<Precision,2:2><Standard Format,0>"],
  ["thousands", "<Integer Thousand><Decimals>"],
];
const LANG_WORDS: Readonly<
  Record<number, { yes: string; no: string; lower: string; upper: string }>
> = {
  1031: { yes: "Ja", no: "Nein", lower: "äöüßé", upper: "ÄÖÜÉ" },
  1036: { yes: "Oui", no: "Non", lower: "éèçœ", upper: "ÉÈÇŒ" },
  1044: { yes: "Ja", no: "Nei", lower: "æøåé", upper: "ÆØÅÉ" },
  1053: { yes: "Ja", no: "Nej", lower: "åäöé", upper: "ÅÄÖÉ" },
};
/** What every language gets: Enum, the two Decimal pictures, and the Boolean text "1". */
const langExtras = (code: number): Cell[] => [
  ...LR_ENUM.states.flatMap(([state, setup]) => [
    inLang(fmtCell(LR_ENUM, state, setup, "Format", "Format(V)"), code),
    ...(state.startsWith("third")
      ? [inLang(fmtCell(LR_ENUM, state, setup, "Format len8", "Format(V, 8)"), code)]
      : []),
  ]),
  ...["negative", "large"].flatMap((state) =>
    PICTURES.map(([name, pic]) =>
      fmtIn("Decimal", state, `Format picture ${name}`, `Format(V, 0, '${pic}')`, code),
    ),
  ),
  inLang(evalCell(["Boolean", "Boolean"], "1", "1", false), code),
];
/** The Danish cells' counterpart under another language. */
const langSet = (code: number): Cell[] => {
  const w = LANG_WORDS[code];
  if (w === undefined) throw new Error(`no words for ${code}`);
  return [
    ...LANG_FORMATS.flatMap(([type, state, len]) => [
      fmtIn(type, state, "Format", "Format(V)", code),
      ...(len !== "" ? [fmtIn(type, state, `Format len${len}`, `Format(V, ${len})`, code)] : []),
    ]).map((c) =>
      // an Option variable has no captions: its cells are no evidence about translated captions
      c.type === "Option" ? { ...c, state: `${c.state} default caption` } : c,
    ),
    ...[w.yes, w.no, "Yes", "true"].map((t) =>
      inLang(evalCell(["Boolean", "Boolean"], t, t, false), code),
    ),
    ...["1,5", "1.5"].map((t) => inLang(evalCell(["Decimal", "Decimal"], t, t, false), code)),
    ...["15.03.2024", "15-03-2024", "2024-03-15"].map((t) =>
      inLang(evalCell(["Date", "Date"], t, t, false), code),
    ),
    inLang(textCell("StrSubstNo", "decimal arg", "StrSubstNo('%1', 1234.5)"), code),
    inLang(textCell("StrSubstNo", "date arg", "StrSubstNo('%1', DMY2Date(15, 3, 2024))"), code),
    inLang(textCell("UpperCase", "language letters", `UpperCase('${w.lower}')`), code),
    inLang(textCell("LowerCase", "language letters", `LowerCase('${w.upper}')`), code),
    inLang(textCell("GlobalLanguage", "probe", "GlobalLanguage()", false), code),
    ...langExtras(code),
  ];
};
const NAME_DATES: readonly (readonly [string, string])[] = [
  ["15 March 2024", "V := DMY2Date(15, 3, 2024);"],
  ["6 August 2024", "V := DMY2Date(6, 8, 2024);"],
];
const NAME_PICTURES: readonly (readonly [string, string])[] = [
  ["month", "<Month Text>"],
  ["month 3", "<Month Text,3>"],
  ["weekday", "<Weekday Text>"],
  ["weekday 2", "<Weekday Text,2>"],
  ["day month year", "<Day,2>. <Month Text> <Year4>"],
];
const nameCells = (code: number): Cell[] =>
  NAME_DATES.flatMap(([state, setup]) =>
    NAME_PICTURES.map(([name, pic]) =>
      inLang(
        {
          type: "Date",
          method: `Format ${name}`,
          state,
          vars: ["V: Date;"],
          setup: [setup],
          call: `Error('V:[%1]', Format(V, 0, '${pic}'));`,
        },
        code,
      ),
    ),
  );
/** Two tests, one codeunit: Danish is set in the first; the second reads the language back and Formats a closing date. */
const CARRY_CELL: Cell = {
  type: "GlobalLanguage",
  method: "carry-over",
  state: "set 1030 then read",
  // the counter says whether the setter ran first in the same session (1) or not (0)
  vars: ['Mark: Codeunit "LR Carry Mark";'],
  call: "GlobalLanguage(1030); Mark.Increment();",
  reader: {
    vars: ["V: Date;", 'Mark: Codeunit "LR Carry Mark";'],
    setup: ["V := ClosingDate(DMY2Date(31, 12, 2023));"],
    call: "Error('V:[%1|%2|%3]', Format(GlobalLanguage(), 0, 9), Format(V), Format(Mark.Count(), 0, 9));",
  },
  depends: "carry",
};
const LANGUAGES_1031_1053 = [1031, 1036, 1044, 1053];
const LANGUAGE_CELLS: Cell[] = [
  ...LANGUAGES_1031_1053.flatMap(langSet),
  ...langExtras(1030),
  ...[1030, ...LANGUAGES_1031_1053, 1033].flatMap(nameCells),
  CARRY_CELL,
];

export const FORMAT_EVALUATE: Family = {
  name: "format-evaluate",
  bcMeasured: { ...BC2_LINUX, task: "PR-52, PR-63" },
  issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues",
  known: [],
  support: ENUM_SUPPORT,
  handles: {},
  cells: [...FORMAT_EVALUATE_CELLS, ...LANG_CELLS, ...LANGUAGE_CELLS],
};

/**
 * PR-74: the refusal texts DO window t9 met that PR-56 does not keep, each driven by an invented cell (no corpus source text).
 * Cell i is codeunit BASE_ID + 1 + i; the support objects (a table and a report) share id 51000 as in the other families.
 */
const t9 = (
  type: string,
  method: string,
  state: string,
  call: string,
  extra: Partial<Cell> = {},
): Cell => ({
  type,
  method,
  state,
  call,
  ...extra,
});
const JSON_VARS = ["SW: DotNet T9StringWriter;", "JW: DotNet T9JsonTextWriter;"];
const JSON_SETUP = ["SW := SW.StringWriter();", "JW := JW.JsonTextWriter(SW);"];
export const T9_REFUSALS: Family = {
  name: "t9-refusals",
  issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/7924",
  target: "OnPrem",
  known: [],
  support: `table 51000 "T9 Row"
{
    fields
    {
        field(1; "Code"; Code[20]) { }
        field(2; Amount; Decimal) { }
        field(3; Count; BigInteger) { }
        field(4; Blob; Blob) { }
    }
    keys { key(PK; "Code") { Clustered = true; } }
}

report 51000 "T9 Report"
{
    ProcessingOnly = true;
    dataset { dataitem(Row; "T9 Row") { } }
    requestpage { layout { area(Content) { } } }
}

report 51001 "T9 Print Report"
{
    dataset { dataitem(Row; "T9 Row") { column(CodeCol; "Code") { } } }
}

dotnet
{
    assembly(mscorlib)
    {
        type(System.IO.MemoryStream; T9MemoryStream) { }
        type(System.IO.StringWriter; T9StringWriter) { }
    }
    assembly(System.IO.Compression)
    {
        type(System.IO.Compression.ZipArchive; T9ZipArchive) { }
    }
    assembly(Newtonsoft.Json)
    {
        type(Newtonsoft.Json.JsonTextWriter; T9JsonTextWriter) { }
    }
}
`,
  handles: {},
  cells: [
    t9("Filter", "SetFilterDots", "t9", "R.SetFilter(Amount, '..');", {
      vars: ['R: Record "T9 Row";'],
    }),
    t9("Filter", "SetFilterAt", "t9", "R.SetFilter(Amount, '@');", {
      vars: ['R: Record "T9 Row";'],
    }),
    t9("Evaluate", "Gt100", "t9", "if Evaluate(D, '>100') then;", { vars: ["D: Decimal;"] }),
    t9("Evaluate", "Gt1000", "t9", "if Evaluate(D, '>1000') then;", { vars: ["D: Decimal;"] }),
    t9("Evaluate", "Lt1000", "t9", "if Evaluate(D, '<1000') then;", { vars: ["D: Decimal;"] }),
    t9("RecordRef", "Duplicate", "closed", "R2 := RR.Duplicate();", {
      vars: ["RR: RecordRef;", "R2: RecordRef;"],
    }),
    t9(
      "Report",
      "RunRequestPage",
      "t9",
      "T := Report.RunRequestPage(Report::\"T9 Report\", '<a/>');",
      {
        vars: ["T: Text;"],
        // a write before the call leaves a transaction open, and then the run stops before the refusal (the census kit writes first)
        setup: ["Commit();"],
      },
    ),
    t9(
      "Report",
      "SaveAs",
      "t9",
      "Report.SaveAs(Report::\"T9 Print Report\", '<a/>', ReportFormat::Xml, OutS);",
      {
        vars: ["OutS: OutStream;", 'R: Record "T9 Row";'],
        setup: ["R.Blob.CreateOutStream(OutS);"],
      },
    ),
    t9("ZipArchive", "Ctor", "t9", "ZA := ZA.ZipArchive(MS);", {
      vars: ["MS: DotNet T9MemoryStream;", "ZA: DotNet T9ZipArchive;"],
      setup: ["MS := MS.MemoryStream();"],
    }),
    t9("JsonTextWriter", "WriteEndObject", "t9", "JW.WriteEndObject();", {
      vars: JSON_VARS,
      setup: JSON_SETUP,
    }),
    t9("JsonTextWriter", "WriteStartObject", "t9", "JW.WriteStartObject();", {
      vars: JSON_VARS,
      setup: [
        ...JSON_SETUP,
        "JW.WriteStartObject();",
        "JW.WritePropertyName('a');",
        "JW.WriteStartObject();",
        "JW.WritePropertyName('b');",
        "JW.WriteValue('v');",
      ],
    }),
    t9("JsonTextWriter", "WritePropertyName", "t9", "JW.WritePropertyName('b');", {
      vars: JSON_VARS,
      setup: [
        ...JSON_SETUP,
        "JW.WriteStartObject();",
        "JW.WritePropertyName('a');",
        "JW.WriteStartArray();",
      ],
    }),
    t9("Conversion", "FieldValue", "t9", "RR.Field(3).Value := false;", {
      vars: ["RR: RecordRef;"],
      setup: ['RR.Open(Database::"T9 Row");'],
    }),
    t9("RecordRef", "ClearMarks", "untouched", "RR.ClearMarks();", { vars: ["RR: RecordRef;"] }),
    t9("FieldRef", "SetFilter", "untouched", "FR.SetFilter('%1', 5);", { vars: ["FR: FieldRef;"] }),
  ],
};

/**
 * PR-93: the refusal texts DO windows t10 and t11 still closed on after PR-74, each driven by an invented cell (no corpus source
 * text; values such as 'GL00000000' and the JSON path are names only). Cell i is codeunit BASE_ID + 1 + i; the support objects
 * share id 51000 as in the other families.
 */
const T10_JSON_VARS = ["SW: DotNet T10StringWriter;", "JW: DotNet T10JsonTextWriter;"];
const T10_JSON_SETUP = ["SW := SW.StringWriter();", "JW := JW.JsonTextWriter(SW);"];
const T10_TO_RECIPIENTS = [
  ...T10_JSON_SETUP,
  "JW.WriteStartObject();",
  "JW.WritePropertyName('message');",
  "JW.WriteStartObject();",
  "JW.WritePropertyName('toRecipients');",
  "JW.WriteStartArray();",
];
const T10_ROW = ['R: Record "T10 Row";'];
export const T10_REFUSALS: Family = {
  name: "t10-refusals",
  issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/7924",
  target: "OnPrem",
  known: [],
  support: `table 51000 "T10 Row"
{
    fields
    {
        field(1; "Code"; Code[20]) { }
        field(2; Amount; Decimal) { }
        field(3; Count; BigInteger) { }
        field(4; Blob; Blob) { }
        field(5; "Doc Date"; Date) { }
        field(6; Img; Media) { }
    }
    keys { key(PK; "Code") { Clustered = true; } }
}

page 51000 "T10 Page"
{
    PageType = List;
    SourceTable = "T10 Row";
    layout { area(Content) { repeater(Rows) { field(CodeCol; Rec."Code") { } } } }
}

report 51000 "T10 Report"
{
    ProcessingOnly = true;
    dataset { dataitem(Row; "T10 Row") { } }
    requestpage { layout { area(Content) { } } }
}

dotnet
{
    assembly(mscorlib)
    {
        type(System.IO.StringWriter; T10StringWriter) { }
    }
    assembly(Newtonsoft.Json)
    {
        type(Newtonsoft.Json.JsonTextWriter; T10JsonTextWriter) { }
    }
}
`,
  handles: {},
  cells: [
    t9("Date", "CalcDate", "t10", "D := CalcDate('<+2Y>', DMY2Date(1, 1, 9998));", {
      vars: ["D: Date;"],
    }),
    t9("JsonTextWriter", "WriteEndArray", "t10", "JW.WriteEndArray();", {
      vars: T10_JSON_VARS,
      setup: T10_JSON_SETUP,
    }),
    t9("JsonTextWriter", "WritePropertyName", "state Array", "JW.WritePropertyName('x');", {
      vars: T10_JSON_VARS,
      setup: [...T10_TO_RECIPIENTS, "JW.WriteValue('a');"],
    }),
    t9("JsonTextWriter", "WritePropertyName", "state ArrayStart", "JW.WritePropertyName('x');", {
      vars: T10_JSON_VARS,
      setup: T10_TO_RECIPIENTS,
    }),
    t9("Evaluate", "Lt300", "t10", "if Evaluate(D, '<300') then;", { vars: ["D: Decimal;"] }),
    t9("FieldRef", "EnumValueCount", "never assigned", "N := FR.EnumValueCount();", {
      vars: ["FR: FieldRef;", "N: Integer;"],
    }),
    // a call whose result is dropped (a statement) is the form al-runner refuses; as a value it fails with .NET's own text
    t9("FieldRef", "Value", "never assigned", "FR.Value := 1;", { vars: ["FR: FieldRef;"] }),
    // PR-618: this KeyRef pair, GetFilters and KeyIndex were statements that drop the result, which alc rejects
    // (AL0192); each now keeps its value
    t9("KeyRef", "FieldCount", "never assigned", "N := KR.FieldCount();", {
      vars: ["KR: KeyRef;", "N: Integer;"],
    }),
    t9("KeyRef", "FieldIndex", "never assigned", "FR := KR.FieldIndex(1);", {
      vars: ["KR: KeyRef;", "FR: FieldRef;"],
    }),
    // PR-516 (R1251): through a Variant, since BC's alc refuses a RecordRef argument (AL0133) and al-runner does too from
    // bea6186ff; an UNOPENED RecordRef in the Variant keeps the same refusal (an opened one reaches the page instead)
    t9("Page", "Run", "RecordRef", 'Page.Run(Page::"T10 Page", V);', {
      vars: ["RR: RecordRef;", "V: Variant;"],
      setup: ["V := RR;"],
    }),
    t9("Page", "Run", "unassigned Variant", 'Page.Run(Page::"T10 Page", V);', {
      vars: ["V: Variant;"],
    }),
    t9("RecordRef", "FindFirst", "closed", "RR.FindFirst();", { vars: ["RR: RecordRef;"] }),
    t9("RecordRef", "GetFilters", "closed", "T := RR.GetFilters();", {
      vars: ["RR: RecordRef;", "T: Text;"],
    }),
    t9("RecordRef", "GetTable", "Text", "RR.GetTable(V);", {
      vars: ["RR: RecordRef;", "V: Variant;"],
      setup: ["V := 'Not a record';"],
    }),
    t9("RecordRef", "KeyIndex", "closed", "K := RR.KeyIndex(1);", {
      vars: ["RR: RecordRef;", "K: KeyRef;"],
    }),
    t9("Report", "SaveAs", "id 0", "Report.SaveAs(0, '<a/>', ReportFormat::Xml, OutS);", {
      vars: ["OutS: OutStream;", ...T10_ROW],
      setup: ["R.Blob.CreateOutStream(OutS);"],
    }),
    t9("Filter", "SetFilterBigInt", "GL00000000", "R.SetFilter(Count, 'GL00000000');", {
      vars: T10_ROW,
    }),
    t9("Filter", "SetFilterBigInt", "GU00000001", "R.SetFilter(Count, 'GU00000001');", {
      vars: T10_ROW,
    }),
    t9("Filter", "SetFilterEmptyTerm", "t10", "R.SetFilter(Amount, '|');", { vars: T10_ROW }),
    t9("Filter", "SetFilterDate", "-1M", "R.SetFilter(\"Doc Date\", '-1M');", { vars: T10_ROW }),
    t9("Filter", "SetFilterDate", "-2026-09-01", "R.SetFilter(\"Doc Date\", '-2026-09-01');", {
      vars: T10_ROW,
    }),
    t9("Filter", "SetFilterAngle", "t10", "R.SetFilter(Code, '<-1M>..<CM>');", { vars: T10_ROW }),
    t9("Filter", "SetFilterNotEqual", "t10", "R.SetFilter(Amount, '<>');", { vars: T10_ROW }),
    // PR-618: was ReadFrom of an OutStream, which no legal AL can write (alc AL0133); the same place now reads an
    // InStream that was never opened, so every later cell keeps its id
    t9("XmlDocument", "ReadFrom", "untouched InStream", "B := XmlDocument.ReadFrom(InS, XD);", {
      vars: ["InS: InStream;", "XD: XmlDocument;", "B: Boolean;"],
    }),
    t9(
      "Report",
      "RunRequestPage",
      "after Commit",
      "T := Report.RunRequestPage(Report::\"T10 Report\", '<a/>');",
      { vars: ["T: Text;"], setup: ["Commit();"] },
    ),
    t9(
      "Report",
      "RunRequestPage",
      "in write transaction",
      "T := Report.RunRequestPage(Report::\"T10 Report\", '<a/>');",
      { vars: ["T: Text;", ...T10_ROW], setup: ["R.Code := 'W1';", "R.Insert();"] },
    ),
    // a Media value is written out to an untouched OutStream: the text names the OutStream
    t9("Media", "ExportStream", "untouched OutStream", "R.Img.ExportStream(OutS);", {
      vars: ["OutS: OutStream;", "InS: InStream;", "IO: OutStream;", ...T10_ROW],
      setup: [
        "R.Blob.CreateOutStream(IO);",
        "IO.WriteText('x');",
        "R.Blob.CreateInStream(InS);",
        "R.Img.ImportStream(InS, 'x');",
      ],
    }),
    t9("Conversion", "FieldRefSetRange", "Code", "RR.Field(3).SetRange(C);", {
      vars: ["RR: RecordRef;", "C: Code[20];"],
      setup: ['RR.Open(Database::"T10 Row");', "C := 'GL00000000';"],
    }),
  ],
};

/**
 * PR-105: the refusal texts DO windows t12 and t13 still closed on after PR-93, each driven by an invented cell (no corpus source
 * text; the JSON path and the filter code are names only). Cell i is codeunit BASE_ID + 1 + i; the support objects share id
 * 51000 as in the other families. Not driven: the SaveAs-with-layout errors and the placeholder Pdf read (they need Base
 * Application's reports) and RunRequestPage (PR-74 review H1, PR-93). Not produced either: "a list without the new-row line
 * that lost its only row to an action" (class 7). Every cell tried (a list page opened by OpenView, a read-only page, a page
 * with InsertAllowed = false) either passed or gave the "a filtered list without the new-row line ..." text, a different one.
 */
const T12_JSON_VARS = ["SW: DotNet T12StringWriter;", "JW: DotNet T12JsonTextWriter;"];
const T12_JSON_SETUP = ["SW := SW.StringWriter();", "JW := JW.JsonTextWriter(SW);"];
const T12_ROW = ['R: Record "T12 Row";'];
const T12_LIST_VARS = ['R: Record "T12 Row";', 'TP: TestPage "T12 List";'];
export const T12_REFUSALS: Family = {
  name: "t12-refusals",
  issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/7924",
  target: "OnPrem",
  known: [],
  support: `table 51000 "T12 Row"
{
    fields
    {
        field(1; "Code"; Code[20]) { }
        field(2; Amount; Decimal) { }
        field(3; Count; BigInteger) { }
        field(4; Blob; Blob) { }
        field(5; Num; Integer) { }
    }
    keys { key(PK; "Code") { Clustered = true; } }
}

page 51000 "T12 List"
{
    PageType = List;
    SourceTable = "T12 Row";
    layout { area(Content) { repeater(Rows) { field(CodeCol; Rec."Code") { } } } }
    actions
    {
        area(Processing)
        {
            action(TouchOther) { trigger OnAction() begin Rec.Get('B'); Rec.Amount := 7; end; }
        }
    }
}

report 51000 "T12 Report"
{
    ProcessingOnly = true;
    dataset { dataitem(Row; "T12 Row") { } }
    requestpage { layout { area(Content) { } } }
}

dotnet
{
    assembly(mscorlib)
    {
        type(System.IO.StringWriter; T12StringWriter) { }
        type(System.IO.MemoryStream; T12MemoryStream) { }
    }
    assembly(Newtonsoft.Json)
    {
        type(Newtonsoft.Json.JsonTextWriter; T12JsonTextWriter) { }
    }
}
`,
  handles: {},
  cells: [
    t9("FieldRef", "CalcField", "not a FlowField", "FR.CalcField();", {
      vars: ["RR: RecordRef;", "FR: FieldRef;"],
      setup: ['RR.Open(Database::"T12 Row");', "FR := RR.Field(2);"],
    }),
    t9("Filter", "SetFilterBigInt", "C10000", "R.SetFilter(Count, 'C10000');", { vars: T12_ROW }),
    // the texts are runs of NUL characters (code 0), built in AL: a literal cannot hold one
    ...[6, 5, 4].map((n) =>
      t9("Evaluate", "NulDecimal", `${n} NULs`, "if Evaluate(D, T) then;", {
        vars: ["D: Decimal;", "T: Text;", "Ch: Char;", "I: Integer;"],
        setup: ["Ch := 0;", `for I := 1 to ${n} do T += Format(Ch);`],
      }),
    ),
    t9("Conversion", "TextToBlob", "xml", "RR.Field(4).Value := T;", {
      vars: ["RR: RecordRef;", "T: Text;"],
      setup: [
        'RR.Open(Database::"T12 Row");',
        'T := \'<?xml version="1.0" encoding="utf-8"?><a/>\';',
      ],
    }),
    t9("Page", "Action", "another row in Rec", "TP.TouchOther.Invoke();", {
      vars: T12_LIST_VARS,
      setup: [
        "R.Code := 'A';",
        "R.Insert();",
        "R.Code := 'B';",
        "R.Insert();",
        "TP.OpenView();",
        "TP.GoToKey('A');",
      ],
    }),
    t9("Conversion", "TextToInteger", "=18", "RR.Field(5).SetRange(T);", {
      vars: ["RR: RecordRef;", "T: Text;"],
      setup: ['RR.Open(Database::"T12 Row");', "T := '=18';"],
    }),
    t9("Conversion", "TextToInteger", "1=18", "RR.Field(5).SetRange(T);", {
      vars: ["RR: RecordRef;", "T: Text;"],
      setup: ['RR.Open(Database::"T12 Row");', "T := '1=18';"],
    }),
    t9("CopyStream", "DotNetStream", "untouched handle", "CopyStream(MS, InS);", {
      vars: ["MS: DotNet T12MemoryStream;", "InS: InStream;"],
      setup: ["MS := MS.MemoryStream();"],
    }),
    t9("JsonTextWriter", "WriteStartObject", "state Object", "JW.WriteStartObject();", {
      vars: T12_JSON_VARS,
      setup: [
        ...T12_JSON_SETUP,
        "JW.WriteStartObject();",
        "JW.WritePropertyName('message');",
        "JW.WriteStartObject();",
        "JW.WritePropertyName('body');",
        "JW.WriteStartObject();",
        "JW.WritePropertyName('ccRecipients');",
        "JW.WriteStartArray();",
        "JW.WriteStartObject();",
        "JW.WritePropertyName('emailAddress');",
        "JW.WriteStartObject();",
        "JW.WritePropertyName('address');",
        "JW.WriteValue('a');",
      ],
    }),
    t9(
      "Report",
      "SaveAs",
      "untouched handle",
      "Report.SaveAs(Report::\"T12 Report\", '<a/>', ReportFormat::Xml, OutS);",
      { vars: ["OutS: OutStream;"] },
    ),
  ],
};

/**
 * PR-133: two refusal texts DO's x2 window still closed its serve daemon on, each driven by an invented cell (no corpus source
 * text); the C* text has a second, nested cell. Cell i is codeunit BASE_ID + 1 + i (51001 to 51003); the support objects are
 * table 51000, codeunit 51000 and pages 51000 and 51001, all inside the family's id block (51000 to 51004).
 */
export const X2_REFUSALS: Family = {
  name: "x2-refusals",
  issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/7924",
  target: "OnPrem",
  known: [],
  support: `table 51000 "X2 Row"
{
    fields
    {
        field(1; Id; Integer) { }
        field(2; Amount; BigInteger) { }
        field(3; Trig; Integer)
        {
            trigger OnValidate()
            var
                R: Record "X2 Row";
            begin
                R.SetFilter(Amount, 'C*');
                if R.FindFirst() then;
            end;
        }
    }
    keys { key(PK; Id) { Clustered = true; } }
}

codeunit 51000 "X2 Helper"
{
    [TryFunction]
    procedure ValidateTrig(var R: Record "X2 Row")
    begin
        R.Validate(Trig, 1);
    end;
}

page 51000 "X2 Wizard"
{
    PageType = Card;
    SourceTable = "X2 Row";
    UsageCategory = None;
    layout { area(Content) { field(IdCtl; Rec.Id) { ApplicationArea = All; } } }
    actions
    {
        area(Processing)
        {
            action(Go)
            {
                ApplicationArea = All;
                trigger OnAction()
                var
                    Helper: Codeunit "X2 Helper";
                    Row: Record "X2 Row";
                begin
                    Row.Id := 1;
                    if not Helper.ValidateTrig(Row) then;
                end;
            }
        }
    }
}

page 51001 "X2 Card"
{
    PageType = Card;
    SourceTable = "X2 Row";
    UsageCategory = None;
    layout { area(Content) { field(IdCtl; Rec.Id) { ApplicationArea = All; } } }
    actions
    {
        area(Processing)
        {
            action(OpenWizard)
            {
                ApplicationArea = All;
                trigger OnAction()
                begin
                    Page.RunModal(Page::"X2 Wizard");
                end;
            }
        }
    }
}
`,
  handles: {},
  cells: [
    t9(
      "Filter",
      "SetFilterBigIntWildcard",
      "C*",
      "R.SetFilter(Amount, 'C*'); if R.FindFirst() then;",
      {
        vars: ['R: Record "X2 Row";'],
      },
    ),
    t9("RecordRef", "GetTable", "Integer 123", "RR.GetTable(V);", {
      vars: ["RR: RecordRef;", "V: Variant;"],
      setup: ["V := 123;"],
    }),
    // PR-133 amendment 1: the C* text reached as DO reaches it: a card TestPage action runs a wizard with Page.RunModal,
    // a modal handler invokes the wizard's action, which calls a [TryFunction] that validates a field whose OnValidate
    // runs the SetFilter. The refusal must unwind through all of it.
    t9("Page", "NestedValidate", "C*", "TP.OpenWizard.Invoke();", {
      vars: ['R: Record "X2 Row";', 'TP: TestPage "X2 Card";'],
      setup: ["R.Id := 1;", "R.Insert();", "TP.OpenView();"],
      handlers: [
        '    [ModalPageHandler]\n    procedure WizHandler(var W: TestPage "X2 Wizard")\n    begin\n        W.Go.Invoke();\n    end;\n',
      ],
    }),
  ],
};

/**
 * PR-139: the NUL-run Evaluate text at the widths a partner project's x3 window closed on (3, 10, 12, 14, 30, 37, 40), each driven by an
 * invented cell: the plain shape, a bare array-element Evaluate, a TryFunction, a nested TestPage/modal/TryFunction/OnValidate
 * chain (as X2's NestedValidate) and an OnInsert trigger after writes to a SingleInstance Dictionary. Amendment 1 appends the
 * widths 7, 9, 11, 13, 16, 21, 25 and 27 (the other NUL widths in one mutant's requests there). Every cell must give
 * "Evaluate of `<N NULs>` into Decimal (form not pinned by the corpus)". Cell i is codeunit BASE_ID + 1 + i (51001 to 51019);
 * support codeunits 51000 and 51020, tables 51000 and 51001, pages 51000 and 51001 (the id block is 51000 to 51020).
 */
const X3_VARS = ["T: Text;", "Ch: Char;", "I: Integer;"];
const x3Nul = (n: number): string[] => ["Ch := 0;", `for I := 1 to ${n} do T += Format(Ch);`];
const X3_NUL_BODY = `        T := '';
        Ch := 0;
        for I := 1 to 10 do T += Format(Ch);`;
export const X3_REFUSALS: Family = {
  name: "x3-refusals",
  issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/7924",
  target: "OnPrem",
  known: [],
  support: `table 51000 "X3 Row"
{
    fields
    {
        field(1; Id; Integer) { }
        field(3; Trig; Integer)
        {
            trigger OnValidate()
            var
                T: Text;
                Ch: Char;
                I: Integer;
                V: Integer;
            begin
${X3_NUL_BODY}
                if not Evaluate(V, T) then;
            end;
        }
    }
    keys { key(PK; Id) { Clustered = true; } }
}

table 51001 "X3 Ins"
{
    fields { field(1; Id; Integer) { } }
    keys { key(PK; Id) { Clustered = true; } }

    trigger OnInsert()
    var
        T: Text;
        Ch: Char;
        I: Integer;
        V: Integer;
    begin
${X3_NUL_BODY}
        if not Evaluate(V, T) then;
    end;
}

codeunit 51000 "X3 Helper"
{
    [TryFunction]
    procedure ValidateTrig(var R: Record "X3 Row")
    begin
        R.Validate(Trig, 1);
    end;

    [TryFunction]
    procedure EvalBare()
    var
        T: Text;
        Ch: Char;
        I: Integer;
        V: Integer;
    begin
${X3_NUL_BODY}
        Evaluate(V, T);
    end;
}

codeunit 51020 "X3 Cache"
{
    SingleInstance = true;

    var
        Seen: Dictionary of [Text, Integer];

    procedure Put(K: Text; V: Integer)
    begin
        Seen.Set(K, V);
    end;
}

page 51000 "X3 Wizard"
{
    PageType = Card;
    SourceTable = "X3 Row";
    UsageCategory = None;
    layout { area(Content) { field(IdCtl; Rec.Id) { ApplicationArea = All; } } }
    actions
    {
        area(Processing)
        {
            action(Go)
            {
                ApplicationArea = All;
                trigger OnAction()
                var
                    Helper: Codeunit "X3 Helper";
                    Row: Record "X3 Row";
                begin
                    Row.Id := 1;
                    if not Helper.ValidateTrig(Row) then;
                end;
            }
        }
    }
}

page 51001 "X3 Card"
{
    PageType = Card;
    SourceTable = "X3 Row";
    UsageCategory = None;
    layout { area(Content) { field(IdCtl; Rec.Id) { ApplicationArea = All; } } }
    actions
    {
        area(Processing)
        {
            action(OpenWizard)
            {
                ApplicationArea = All;
                trigger OnAction()
                begin
                    Page.RunModal(Page::"X3 Wizard");
                end;
            }
        }
    }
}
`,
  handles: {},
  cells: [
    ...[3, 10, 12, 14, 30, 37, 40].map((n) =>
      t9("Evaluate", "NulInteger", `${n} NULs`, "if not Evaluate(V, T) then;", {
        vars: ["V: Integer;", ...X3_VARS],
        setup: x3Nul(n),
      }),
    ),
    t9("Evaluate", "NulIntArray", "10 NULs", "Evaluate(A[1], T);", {
      vars: ["A: array[3] of Integer;", ...X3_VARS],
      setup: x3Nul(10),
    }),
    t9("Evaluate", "NulTryFunction", "10 NULs", "if not Helper.EvalBare() then;", {
      vars: ['Helper: Codeunit "X3 Helper";'],
    }),
    t9("Page", "NestedEvaluate", "10 NULs", "TP.OpenWizard.Invoke();", {
      vars: ['R: Record "X3 Row";', 'TP: TestPage "X3 Card";'],
      setup: ["R.Id := 1;", "R.Insert();", "TP.OpenView();"],
      handlers: [
        '    [ModalPageHandler]\n    procedure WizHandler(var W: TestPage "X3 Wizard")\n    begin\n        W.Go.Invoke();\n    end;\n',
      ],
    }),
    t9("Evaluate", "NulOnInsert", "10 NULs", "R.Insert(true);", {
      vars: ['R: Record "X3 Ins";', 'Cache: Codeunit "X3 Cache";'],
      setup: ["Cache.Put('a', 1);", "R.Id := 1;"],
    }),
    // amendment 1: the other NUL widths that mutant's requests hold (7, 9, 11, 13, 16, 21, 25, 27), appended so C0-C10 keep
    // their codeunit ids
    ...[7, 9, 11, 13, 16, 21, 25, 27].map((n) =>
      t9("Evaluate", "NulInteger", `${n} NULs`, "if not Evaluate(V, T) then;", {
        vars: ["V: Integer;", ...X3_VARS],
        setup: x3Nul(n),
      }),
    ),
  ],
};

/**
 * PR-159: the two sibling texts DO's y1 window still closed on, each driven by an invented cell (no corpus source text):
 * `RecordRef.GetTable of Integer 12345` plainly and through a procedure that first checks `IsRecord` (the remove-not mutant
 * of DO's guard), and the JSON writer's WriteStartObject at path `message.body.toRecipients[0].emailAddress`. Cell i is
 * codeunit BASE_ID + 1 + i (51001 to 51003); the support codeunit is 51000 (the family's id block is 51000 to 51003).
 */
export const Y1_REFUSALS: Family = {
  name: "y1-refusals",
  issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/7924",
  target: "OnPrem",
  known: [],
  support: `codeunit 51000 "Y1 Helper"
{
    procedure GetLog(VariantRecord: Variant)
    var
        RecRef: RecordRef;
    begin
        if VariantRecord.IsRecord then
            exit;
        RecRef.GetTable(VariantRecord);
    end;
}

dotnet
{
    assembly(mscorlib)
    {
        type(System.IO.StringWriter; Y1StringWriter) { }
    }
    assembly(Newtonsoft.Json)
    {
        type(Newtonsoft.Json.JsonTextWriter; Y1JsonTextWriter) { }
    }
}
`,
  handles: {},
  cells: [
    t9("RecordRef", "GetTable", "Integer 12345", "RR.GetTable(V);", {
      vars: ["RR: RecordRef;", "V: Variant;"],
      setup: ["V := 12345;"],
    }),
    t9("RecordRef", "GetTableGuarded", "Integer 12345", "Helper.GetLog(V);", {
      vars: ['Helper: Codeunit "Y1 Helper";', "V: Variant;"],
      setup: ["V := 12345;"],
    }),
    t9("JsonTextWriter", "WriteStartObject", "state Object", "JW.WriteStartObject();", {
      vars: ["SW: DotNet Y1StringWriter;", "JW: DotNet Y1JsonTextWriter;"],
      setup: [
        "SW := SW.StringWriter();",
        "JW := JW.JsonTextWriter(SW);",
        "JW.WriteStartObject();",
        "JW.WritePropertyName('message');",
        "JW.WriteStartObject();",
        "JW.WritePropertyName('body');",
        "JW.WriteStartObject();",
        "JW.WritePropertyName('toRecipients');",
        "JW.WriteStartArray();",
        "JW.WriteStartObject();",
        "JW.WritePropertyName('emailAddress');",
        "JW.WriteStartObject();",
        "JW.WritePropertyName('address');",
        "JW.WriteValue('a');",
      ],
    }),
  ],
};

/**
 * PR-83: record filters. Invented header and line tables; every cell reloads a fixed data set (`Seed.Load`: DeleteAll, then the
 * inserts), does one operation, and reports its answer as `V:[...]` (the ordered primary keys joined with ',', counts and
 * numbers through Format(x, 0, 9), filter text as returned). Cell i is codeunit BASE_ID + 1 + i; the support codeunit is 51000.
 */
const RF_SUPPORT = `enum 51000 "RF Color"
{
    Extensible = false;

    value(0; Red) { Caption = 'Red'; }
    value(1; Green) { Caption = 'Green'; }
    value(2; Blue) { Caption = 'Blue'; }
}

table 51000 "RF Header"
{
    fields
    {
        field(1; "Code"; Code[20]) { }
        field(2; Name; Text[50]) { }
        field(3; Kind; Option) { OptionMembers = Alpha,Beta,Gamma; }
        field(4; Color; Enum "RF Color") { }
        field(5; "Doc Date"; Date) { }
        field(6; Qty; Integer) { }
        field(7; Amount; Decimal) { }
        field(8; Active; Boolean) { }
        field(9; Region; Code[10]) { }
        field(10; "Date Filter"; Date) { FieldClass = FlowFilter; }
        field(20; "Line Total"; Decimal)
        {
            FieldClass = FlowField;
            Editable = false;
            CalcFormula = sum("RF Line".Amount where("Header Code" = field("Code"), "Line Date" = field("Date Filter")));
        }
        field(21; "Line Count"; Integer)
        {
            FieldClass = FlowField;
            Editable = false;
            CalcFormula = count("RF Line" where("Header Code" = field("Code"), "Line Date" = field("Date Filter")));
        }
        field(22; "Has Lines"; Boolean)
        {
            FieldClass = FlowField;
            Editable = false;
            CalcFormula = exist("RF Line" where("Header Code" = field("Code"), "Line Date" = field("Date Filter")));
        }
        field(23; "Max Qty"; Integer)
        {
            FieldClass = FlowField;
            Editable = false;
            CalcFormula = max("RF Line".Qty where("Header Code" = field("Code"), "Line Date" = field("Date Filter")));
        }
        field(24; "Min Qty"; Integer)
        {
            FieldClass = FlowField;
            Editable = false;
            CalcFormula = min("RF Line".Qty where("Header Code" = field("Code"), "Line Date" = field("Date Filter")));
        }
    }
    keys
    {
        key(PK; "Code") { Clustered = true; }
        key(ByRegion; Region) { SumIndexFields = Amount, Qty; }
        key(ByKindQty; Kind, Qty) { }
    }
}

table 51001 "RF Line"
{
    fields
    {
        field(1; "Header Code"; Code[20]) { }
        field(2; "Line No."; Integer) { }
        field(3; Amount; Decimal) { }
        field(4; Qty; Integer) { }
        field(5; "Line Date"; Date) { }
    }
    keys
    {
        key(PK; "Header Code", "Line No.") { Clustered = true; SumIndexFields = Amount, Qty; }
    }
}

codeunit 51000 "RF Seed"
{
    procedure Load()
    var
        Hd: Record "RF Header";
        Ln: Record "RF Line";
    begin
        Hd.DeleteAll();
        Ln.DeleteAll();
        AddHeader('A001', 'Alpha', 0, "RF Color"::Red, DMY2Date(10, 1, 2024), 5, 10.5, true, 'N');
        AddHeader('A002', 'alpha two', 1, "RF Color"::Green, DMY2Date(15, 2, 2024), 5, 20, true, 'S');
        AddHeader('B001', 'Bravo', 2, "RF Color"::Blue, DMY2Date(15, 3, 2024), 12, -3.25, false, 'N');
        AddHeader('B002', 'Émile', 0, "RF Color"::Red, DMY2Date(15, 3, 2024), 12, 0, true, 'S');
        AddHeader('C001', 'Ærø', 1, "RF Color"::Green, DMY2Date(31, 12, 2024), 0, 100, false, 'E');
        AddHeader('C002', 'Zebra', 2, "RF Color"::Blue, 0D, 7, 7, true, '');
        AddHeader('D001', 'a*b?', 0, "RF Color"::Red, DMY2Date(1, 1, 2025), 7, 1000.123, true, 'N');
        AddHeader('D002', '', 1, "RF Color"::Green, DMY2Date(30, 6, 2025), -1, 0.5, false, 'S');
        AddLine('A001', 1, 10, 2, DMY2Date(5, 1, 2024));
        AddLine('A001', 2, 20, 4, DMY2Date(5, 2, 2024));
        AddLine('A001', 3, 5.5, 1, DMY2Date(5, 3, 2024));
        AddLine('A002', 1, 7.25, 3, DMY2Date(20, 2, 2024));
        AddLine('B001', 1, 100, 10, DMY2Date(1, 3, 2024));
        AddLine('B001', 2, -40, 5, DMY2Date(1, 4, 2024));
    end;

    local procedure AddHeader(C: Code[20]; N: Text[50]; K: Integer; Col: Enum "RF Color"; D: Date; Q: Integer; A: Decimal; Act: Boolean; Reg: Code[10])
    var
        Hd: Record "RF Header";
    begin
        Hd.Init();
        Hd.Code := C;
        Hd.Name := N;
        Hd.Kind := K;
        Hd.Color := Col;
        Hd."Doc Date" := D;
        Hd.Qty := Q;
        Hd.Amount := A;
        Hd.Active := Act;
        Hd.Region := Reg;
        Hd.Insert();
    end;

    local procedure AddLine(HC: Code[20]; No: Integer; A: Decimal; Q: Integer; D: Date)
    var
        Ln: Record "RF Line";
    begin
        Ln.Init();
        Ln."Header Code" := HC;
        Ln."Line No." := No;
        Ln.Amount := A;
        Ln.Qty := Q;
        Ln."Line Date" := D;
        Ln.Insert();
    end;

    procedure Keys(var R: Record "RF Header"): Text
    var
        Result: Text;
    begin
        if R.FindSet() then
            repeat
                if Result <> '' then
                    Result += ',';
                Result += R.Code;
            until R.Next() = 0;
        exit(Result);
    end;

    procedure KeysBack(var R: Record "RF Header"): Text
    var
        Result: Text;
    begin
        if R.FindLast() then
            repeat
                if Result <> '' then
                    Result += ',';
                Result += R.Code;
            until R.Next(-1) = 0;
        exit(Result);
    end;

    procedure Rows(): Text
    var
        R: Record "RF Header";
        Result: Text;
    begin
        if R.FindSet() then
            repeat
                Result += R.Code + ':' + Format(R.Qty, 0, 9) + ':' + R.Name + ':' + Format(R.Active, 0, 9) + ':' + Format(R.Color, 0, 9) + ';';
            until R.Next() = 0;
        exit(Result);
    end;

    procedure LRows(): Text
    var
        R: Record "RF Line";
        Result: Text;
    begin
        if R.FindSet() then
            repeat
                Result += R."Header Code" + '/' + Format(R."Line No.", 0, 9) + ';';
            until R.Next() = 0;
        exit(Result);
    end;

    procedure FindText(var R: Record "RF Header"; Mode: Text): Text
    begin
        if R.Find(Mode) then
            exit(R.Code);
        exit('none');
    end;

    procedure FirstText(var R: Record "RF Header"): Text
    begin
        if R.FindFirst() then
            exit(R.Code);
        exit('none');
    end;

    procedure LastText(var R: Record "RF Header"): Text
    begin
        if R.FindLast() then
            exit(R.Code);
        exit('none');
    end;

    procedure NextText(var R: Record "RF Header"; Start: Code[20]; Step: Integer): Text
    var
        Moved: Integer;
    begin
        if not R.Get(Start) then
            exit('no start');
        Moved := R.Next(Step);
        exit(Format(Moved, 0, 9) + '/' + R.Code);
    end;
}
`;
const RF_VARS = ['H: Record "RF Header";', 'Seed: Codeunit "RF Seed";'];
const rf = (
  type: string,
  method: string,
  state: string,
  setup: string[],
  answer: string,
  o: { vars?: string[]; depends?: Cell["depends"] } = {},
): Cell => ({
  type,
  method,
  state,
  vars: [...RF_VARS, ...(o.vars ?? [])],
  setup: ["Seed.Load();", ...setup],
  call: `Error('V:[%1]', ${answer});`,
  ...withDepends(o.depends),
});
const al = (s: string) => `'${s.replace(/'/g, "''")}'`;
const n9 = (e: string) => `Format(${e}, 0, 9)`;
const KEYS = "Seed.Keys(H)";
const dt = (d: number, m: number, y: number) => `DMY2Date(${d}, ${m}, ${y})`;
const RF_FIELD = {
  Code: "H.Code",
  Text: "H.Name",
  Option: "H.Kind",
  Enum: "H.Color",
  Date: 'H."Doc Date"',
  Integer: "H.Qty",
  Decimal: "H.Amount",
  Boolean: "H.Active",
} as const;

/** SetRange: [field type, state, the SetRange arguments after the field]. */
const RF_RANGES: readonly (readonly [keyof typeof RF_FIELD, string, string])[] = [
  ["Code", "single", al("B001")],
  ["Code", "range", `${al("A002")}, ${al("B002")}`],
  ["Code", "upper empty", `${al("B001")}, ''`],
  ["Code", "lower above upper", `${al("B002")}, ${al("B001")}`],
  ["Code", "lowercase value", al("b001")],
  ["Code", "absent value", al("Z999")],
  ["Text", "single", al("Alpha")],
  ["Text", "other case", al("alpha")],
  ["Text", "no accent", al("Emile")],
  ["Text", "accent", al("Émile")],
  ["Text", "range", `${al("A")}, ${al("B")}`],
  ["Text", "empty", "''"],
  ["Text", "wildcard text", al("a*b?")],
  ["Option", "single", "H.Kind::Beta"],
  ["Option", "range", "H.Kind::Alpha, H.Kind::Beta"],
  ["Enum", "single", '"RF Color"::Green'],
  ["Enum", "range", '"RF Color"::Red, "RF Color"::Green'],
  ["Date", "single", dt(15, 3, 2024)],
  ["Date", "range", `${dt(1, 2, 2024)}, ${dt(31, 3, 2024)}`],
  ["Date", "upper 0D", `${dt(1, 1, 2025)}, 0D`],
  ["Date", "0D single", "0D"],
  ["Date", "lower above upper", `${dt(31, 3, 2024)}, ${dt(1, 2, 2024)}`],
  ["Integer", "single", "5"],
  ["Integer", "range", "0, 7"],
  ["Integer", "negative", "-1"],
  ["Integer", "lower above upper", "7, 0"],
  ["Integer", "zero", "0"],
  ["Decimal", "zero", "0"],
  ["Decimal", "fraction", "10.5"],
  ["Decimal", "range", "0, 20"],
  ["Decimal", "negative range", "-3.25, 0.5"],
  ["Decimal", "five decimals", "1000.123"],
  ["Boolean", "true", "true"],
  ["Boolean", "false", "false"],
];

/** SetFilter: [field type, filter text, extra %1.. arguments, depends on locale]. */
const RF_FILTERS: readonly (readonly [
  keyof typeof RF_FIELD,
  string,
  (string | undefined)?,
  boolean?,
])[] = [
  ["Code", "A001|B001"],
  ["Code", "A001..B001"],
  ["Code", "A*"],
  ["Code", "*001"],
  ["Code", "A00?"],
  ["Code", "<>A001"],
  ["Code", "<B"],
  ["Code", ">=C"],
  ["Code", "<>A001&<>A002"],
  ["Code", "A001|B*"],
  ["Code", "a001"],
  ["Code", "@a*"],
  ["Code", "%1", al("B001")],
  ["Text", "Alpha"],
  ["Text", "@alpha"],
  ["Text", "alpha*"],
  ["Text", "@alpha*"],
  ["Text", "@*a"],
  ["Text", "a*b?"],
  ["Text", "a'*'b'?'"],
  ["Text", "É*"],
  ["Text", "@é*"],
  ["Text", "@emile"],
  ["Text", "''"],
  ["Text", "<>''"],
  ["Integer", "5|12"],
  ["Integer", "5..12"],
  ["Integer", "5.."],
  ["Integer", "<5"],
  ["Integer", ">5"],
  ["Integer", "<>5&<>12"],
  ["Integer", ">5&<12"],
  ["Integer", "5.5"],
  ["Integer", "abc"],
  ["Integer", ">%1", "5"],
  ["Integer", "%1..%2", "5, 12"],
  ["Decimal", "10.5", undefined, true],
  ["Decimal", ">10"],
  ["Decimal", "10.5..100", undefined, true],
  ["Decimal", "0"],
  ["Decimal", "<0"],
  ["Decimal", "<>0"],
  ["Decimal", "%1", "10.5", true],
  ["Date", "150324", undefined, true],
  ["Date", "150324..", undefined, true],
  ["Date", "..150324", undefined, true],
  ["Date", "150324|100124", undefined, true],
  ["Date", "2024-03-15", undefined, true],
  ["Date", "%1", dt(15, 3, 2024), true],
  ["Date", "%1..%2", `${dt(1, 2, 2024)}, ${dt(31, 3, 2024)}`, true],
  ["Date", "<>%1", "0D", true],
  ["Option", "Beta"],
  ["Option", "Alpha|Gamma"],
  ["Option", "Alpha..Beta"],
  ["Option", "<>Alpha"],
  ["Option", "1"],
  ["Option", "Delta"],
  ["Option", "%1", "H.Kind::Beta"],
  ["Enum", "Green"],
  ["Enum", "Red|Blue"],
  ["Enum", "<>Red"],
  ["Enum", "Purple"],
  ["Enum", "%1", '"RF Color"::Blue'],
  ["Boolean", "Yes"],
  ["Boolean", "No"],
  ["Boolean", "true"],
  ["Boolean", "<>Yes"],
];

/** The CalcFields cells: five FlowFields, each on a header with lines, one without, under a FlowFilter. */
const RF_FLOWS: readonly (readonly [string, (e: string) => string])[] = [
  ["Line Total", (e) => n9(e)],
  ["Line Count", (e) => n9(e)],
  ["Has Lines", (e) => n9(e)],
  ["Max Qty", (e) => n9(e)],
  ["Min Qty", (e) => n9(e)],
];
const RF_SCENES: readonly (readonly [string, string[]])[] = [
  ["A001 no filter", ["H.Get('A001');"]],
  ["C001 no lines", ["H.Get('C001');"]],
  [
    "A001 February",
    [`H.SetRange(H."Date Filter", ${dt(1, 2, 2024)}, ${dt(29, 2, 2024)});`, "H.Get('A001');"],
  ],
  ["B001 from April", [`H.SetRange(H."Date Filter", ${dt(1, 4, 2024)}, 0D);`, "H.Get('B001');"]],
];

// the record is the field's own prefix (`H.Qty` or `H2.Qty`)
const sr = (f: string, a: string) => `${f.split(".")[0]}.SetRange(${f}, ${a});`;
const RF_DANISH = (method: string, state: string, setup: string[], answer: string): Cell => ({
  type: "Danish",
  method,
  state,
  call: "GlobalLanguage(1030);",
  // the reader sets the language itself too, so a build that does not carry it from the first test is still measured in Danish
  reader: {
    vars: RF_VARS,
    setup: ["GlobalLanguage(1030);", "Seed.Load();", ...setup],
    call: `Error('V:[%1|%2]', ${n9("GlobalLanguage()")}, ${answer});`,
  },
  depends: "locale",
});

const RF_ORDER_CELLS: Cell[] = [
  ["default key", [], KEYS],
  ["default key descending", ["H.Ascending(false);"], KEYS],
  ["Region key", ["H.SetCurrentKey(H.Region);"], KEYS],
  ["Region key descending", ["H.SetCurrentKey(H.Region);", "H.Ascending(false);"], KEYS],
  ["Kind,Qty key", ["H.SetCurrentKey(H.Kind, H.Qty);"], KEYS],
  ["Kind,Qty key descending", ["H.SetCurrentKey(H.Kind, H.Qty);", "H.Ascending(false);"], KEYS],
  ["non-key Name", ["H.SetCurrentKey(H.Name);"], KEYS],
  ["non-key Doc Date", ['H.SetCurrentKey(H."Doc Date");'], KEYS],
  ["non-key Amount", ["H.SetCurrentKey(H.Amount);"], KEYS],
  ["Region key backwards", ["H.SetCurrentKey(H.Region);"], "Seed.KeysBack(H)"],
  ["Region key filtered", ["H.SetCurrentKey(H.Region);", sr("H.Qty", "5, 12")], KEYS],
  ["FindFirst default", [], "Seed.FirstText(H)"],
  ["FindLast default", [], "Seed.LastText(H)"],
  ["FindFirst Region key", ["H.SetCurrentKey(H.Region);"], "Seed.FirstText(H)"],
  ["FindLast Region key", ["H.SetCurrentKey(H.Region);"], "Seed.LastText(H)"],
  [
    "FindLast Region desc",
    ["H.SetCurrentKey(H.Region);", "H.Ascending(false);"],
    "Seed.LastText(H)",
  ],
  ["Find - Region key", ["H.SetCurrentKey(H.Region);"], "Seed.FindText(H, '-')"],
  ["Find + Region key", ["H.SetCurrentKey(H.Region);"], "Seed.FindText(H, '+')"],
  [
    "Find + Region desc",
    ["H.SetCurrentKey(H.Region);", "H.Ascending(false);"],
    "Seed.FindText(H, '+')",
  ],
  ["Find - filtered", [sr("H.Kind", "H.Kind::Beta")], "Seed.FindText(H, '-')"],
  ...["B001", "B000"].flatMap((c) =>
    ["=", ">", "<"].map((m): [string, string[], string] => [
      `Find ${m} ${c}`,
      [`H.Code := ${al(c)};`],
      `Seed.FindText(H, ${al(m)})`,
    ]),
  ),
  ["Find >= B000", [`H.Code := ${al("B000")};`], "Seed.FindText(H, '>=')"],
  ["Find <= B000", [`H.Code := ${al("B000")};`], "Seed.FindText(H, '<=')"],
  ...(
    [
      ["Next 1 from A001", "A001", 1],
      ["Next 2 from A001", "A001", 2],
      ["Next -1 from B001", "B001", -1],
      ["Next -1 from first", "A001", -1],
      ["Next 99 from B001", "B001", 99],
      ["Next -2 from D002", "D002", -2],
    ] as const
  ).map((x): [string, string[], string] => [x[0], [], `Seed.NextText(H, ${al(x[1])}, ${x[2]})`]),
  ["Next -1 Region key", ["H.SetCurrentKey(H.Region);"], "Seed.NextText(H, 'B001', -1)"],
  ["Get ignores filter", [sr("H.Kind", "H.Kind::Gamma")], "Format(H.Get('A001'), 0, 9)"],
].map(([state, setup, answer]) =>
  rf("Order", "order", state as string, setup as string[], answer as string),
);

const RF_FILTERGROUP_CELLS: Cell[] = [
  rf(
    "FilterGroup",
    "group 2",
    "then group 0 keys",
    ["H.FilterGroup(2);", sr("H.Kind", "H.Kind::Beta"), "H.FilterGroup(0);"],
    KEYS,
  ),
  rf(
    "FilterGroup",
    "group 2",
    "and group 0 combine",
    ["H.FilterGroup(2);", sr("H.Kind", "H.Kind::Beta"), "H.FilterGroup(0);", sr("H.Qty", "12")],
    KEYS,
  ),
  rf(
    "FilterGroup",
    "group 2",
    "same field both groups",
    ["H.FilterGroup(2);", sr("H.Qty", "5"), "H.FilterGroup(0);", sr("H.Qty", "12")],
    KEYS,
  ),
  rf(
    "FilterGroup",
    "GetFilters",
    "group 0 hides group 2",
    [
      "H.FilterGroup(2);",
      sr("H.Region", "'N'"),
      "H.FilterGroup(0);",
      sr("H.Kind", "H.Kind::Alpha"),
    ],
    "H.GetFilters()",
  ),
  rf(
    "FilterGroup",
    "GetFilters",
    "inside group 2",
    [
      "H.FilterGroup(2);",
      sr("H.Region", "'N'"),
      "H.FilterGroup(0);",
      sr("H.Kind", "H.Kind::Alpha"),
      "H.FilterGroup(2);",
    ],
    "H.GetFilters()",
  ),
  rf(
    "FilterGroup",
    "GetFilter",
    "group 0 of group 2 field",
    ["H.FilterGroup(2);", sr("H.Region", "'N'"), "H.FilterGroup(0);"],
    "H.GetFilter(H.Region)",
  ),
  rf(
    "FilterGroup",
    "GetFilter",
    "group 2",
    ["H.FilterGroup(2);", sr("H.Region", "'N'")],
    "H.GetFilter(H.Region)",
  ),
  rf("FilterGroup", "return value", "previous group", [], n9("H.FilterGroup(2)")),
  rf(
    "FilterGroup",
    "return value",
    "current group after set",
    ["H.FilterGroup(2);"],
    n9("H.FilterGroup()"),
  ),
  rf("FilterGroup", "return value", "group 10", ["H.FilterGroup(10);"], n9("H.FilterGroup()")),
  rf(
    "FilterGroup",
    "Reset",
    "clears all groups",
    [
      "H.FilterGroup(2);",
      sr("H.Kind", "H.Kind::Beta"),
      "H.FilterGroup(0);",
      sr("H.Qty", "12"),
      "H.Reset();",
    ],
    KEYS,
  ),
  rf(
    "FilterGroup",
    "Reset",
    "group back to 0",
    ["H.FilterGroup(2);", "H.Reset();"],
    n9("H.FilterGroup()"),
  ),
  rf("FilterGroup", "Reset", "clears the key", ["H.SetCurrentKey(H.Region);", "H.Reset();"], KEYS),
  rf("FilterGroup", "Reset", "clears descending", ["H.Ascending(false);", "H.Reset();"], KEYS),
  rf(
    "FilterGroup",
    "CopyFilters",
    "group 0",
    [sr("H2.Kind", "H2.Kind::Gamma"), "H.CopyFilters(H2);"],
    KEYS,
    { vars: ['H2: Record "RF Header";'] },
  ),
  rf(
    "FilterGroup",
    "CopyFilters",
    "group 2 source",
    [
      "H2.FilterGroup(2);",
      sr("H2.Kind", "H2.Kind::Gamma"),
      "H2.FilterGroup(0);",
      "H.CopyFilters(H2);",
    ],
    KEYS,
    { vars: ['H2: Record "RF Header";'] },
  ),
  rf(
    "FilterGroup",
    "CopyFilters",
    "replaces own",
    [sr("H.Region", "'N'"), sr("H2.Kind", "H2.Kind::Gamma"), "H.CopyFilters(H2);"],
    KEYS,
    { vars: ['H2: Record "RF Header";'] },
  ),
  rf(
    "FilterGroup",
    "CopyFilter",
    "one field",
    [sr("H2.Qty", "5, 12"), "H2.CopyFilter(H2.Qty, H.Qty);"],
    KEYS,
    { vars: ['H2: Record "RF Header";'] },
  ),
  rf(
    "FilterGroup",
    "SetRecFilter",
    "GetFilters",
    ["H.Get('B001');", "H.SetRecFilter();"],
    "H.GetFilters()",
  ),
  rf("FilterGroup", "SetRecFilter", "keys", ["H.Get('B001');", "H.SetRecFilter();"], KEYS),
];

const RF_GETFILTERS: [string, string[], boolean][] = [
  ["no filter", [], false],
  ["Code range", [sr("H.Code", "'A001', 'B001'")], false],
  ["Code SetFilter wildcard", ["H.SetFilter(H.Code, 'A*|?002');"], false],
  ["Text accent", [sr("H.Name", al("Émile"))], false],
  ["Option name", [sr("H.Kind", "H.Kind::Beta")], false],
  ["Option range", [sr("H.Kind", "H.Kind::Alpha, H.Kind::Beta")], false],
  ["Enum", [sr("H.Color", '"RF Color"::Green')], false],
  ["Boolean", [sr("H.Active", "true")], false],
  ["Integer range", [sr("H.Qty", "5, 12")], false],
  ["Integer open", [sr("H.Qty", "5, 0")], false],
  ["Decimal", [sr("H.Amount", "10.5, 1000.123")], true],
  ["Date single", [sr('H."Doc Date"', dt(15, 3, 2024))], true],
  ["Date range", [sr('H."Doc Date"', `${dt(1, 2, 2024)}, ${dt(31, 3, 2024)}`)], true],
  ["two fields", [sr("H.Qty", "5"), sr("H.Code", "'A001', 'B001'")], false],
  ["SetFilter placeholder", ["H.SetFilter(H.Qty, '%1|%2', 5, 12);"], false],
];

const RF_CELLS: Cell[] = [
  ...RF_RANGES.map(([t, state, a]) => rf("SetRange", t, state, [sr(RF_FIELD[t], a)], KEYS)),
  rf("SetRange", "Code", "set then cleared", [sr("H.Code", "'B001'"), "H.SetRange(H.Code);"], KEYS),
  rf(
    "SetRange",
    "Code",
    "second call replaces first",
    [sr("H.Code", "'B001'"), sr("H.Code", "'A001'")],
    KEYS,
  ),
  rf("SetRange", "Code", "empty Region", [sr("H.Region", "''")], KEYS),
  rf(
    "SetRange",
    "Code",
    "two fields",
    [sr("H.Region", "'N'"), sr("H.Kind", "H.Kind::Alpha")],
    KEYS,
  ),
  ...RF_FILTERS.map(([t, text, args, loc]) =>
    rf(
      "SetFilter",
      t,
      args !== undefined ? `${text} with args` : text,
      [`H.SetFilter(${RF_FIELD[t]}, ${al(text)}${args !== undefined ? `, ${args}` : ""});`],
      KEYS,
      loc === true ? { depends: "locale" } : {},
    ),
  ),
  ...RF_ORDER_CELLS,
  ...RF_FILTERGROUP_CELLS,
  ...RF_GETFILTERS.map(([state, setup, loc]) =>
    rf(
      "GetFilters",
      "GetFilters",
      state,
      setup,
      "H.GetFilters()",
      loc ? { depends: "locale" } : {},
    ),
  ),
  rf("Count", "Count", "no filter", [], n9("H.Count()")),
  rf("Count", "Count", "Kind filter", [sr("H.Kind", "H.Kind::Alpha")], n9("H.Count()")),
  rf("Count", "Count", "no match", [sr("H.Code", "'Z999'")], n9("H.Count()")),
  rf(
    "Count",
    "Count",
    "after Reset",
    [sr("H.Kind", "H.Kind::Alpha"), "H.Reset();"],
    n9("H.Count()"),
  ),
  rf("Count", "Count", "FlowField filter", ['H.SetRange(H."Line Count", 2);'], n9("H.Count()")),
  rf("Count", "IsEmpty", "no filter", [], n9("H.IsEmpty()")),
  rf("Count", "IsEmpty", "matching filter", [sr("H.Kind", "H.Kind::Alpha")], n9("H.IsEmpty()")),
  rf("Count", "IsEmpty", "no match", [sr("H.Code", "'Z999'")], n9("H.IsEmpty()")),
  rf("Count", "IsEmpty", "after DeleteAll", ["H.DeleteAll();"], n9("H.IsEmpty()")),
  rf("Count", "IsEmpty", "filter on empty text", [sr("H.Name", "''")], n9("H.IsEmpty()")),
  ...RF_FLOWS.flatMap(([f, show]) =>
    RF_SCENES.slice(0, f === "Line Total" || f === "Line Count" ? 4 : 3).map(([scene, setup]) =>
      rf("CalcFields", f, scene, [...setup, `H.CalcFields(H."${f}");`], show(`H."${f}"`)),
    ),
  ),
  rf("FlowField", "Get without CalcFields", "A001", ["H.Get('A001');"], n9('H."Line Count"')),
  rf(
    "FlowField",
    "all at once",
    "A001",
    ["H.Get('A001');", 'H.CalcFields(H."Line Total", H."Line Count", H."Max Qty");'],
    `${n9('H."Line Total"')} + '|' + ${n9('H."Line Count"')} + '|' + ${n9('H."Max Qty"')}`,
  ),
  rf("FlowField", "filter on FlowField", "Line Count 2", ['H.SetRange(H."Line Count", 2);'], KEYS),
  rf("FlowField", "filter on FlowField", "Line Count 0", ['H.SetRange(H."Line Count", 0);'], KEYS),
  rf(
    "FlowField",
    "filter on FlowField",
    "Line Total > 0",
    ["H.SetFilter(H.\"Line Total\", '>0');"],
    KEYS,
  ),
  rf(
    "FlowField",
    "filter on FlowField",
    "Has Lines true",
    ['H.SetRange(H."Has Lines", true);'],
    KEYS,
  ),
  rf("FlowField", "filter on FlowField", "Max Qty 10", ['H.SetRange(H."Max Qty", 10);'], KEYS),
  rf(
    "FlowField",
    "filter on FlowField",
    "Line Total with Feb",
    [
      `H.SetRange(H."Date Filter", ${dt(1, 2, 2024)}, ${dt(29, 2, 2024)});`,
      "H.SetFilter(H.\"Line Total\", '>0');",
    ],
    KEYS,
  ),
  rf(
    "FlowField",
    "SetAutoCalcFields",
    "then Get",
    ['H.SetAutoCalcFields(H."Line Count");', "H.Get('A001');"],
    n9('H."Line Count"'),
  ),
  rf(
    "FlowField",
    "FlowFilter",
    "GetFilter",
    [`H.SetRange(H."Date Filter", ${dt(1, 2, 2024)}, ${dt(29, 2, 2024)});`],
    'H.GetFilter(H."Date Filter")',
    { depends: "locale" },
  ),
  rf("CalcSums", "Amount", "no filter", ["H.CalcSums(H.Amount);"], n9("H.Amount")),
  rf(
    "CalcSums",
    "Amount",
    "Region key",
    ["H.SetCurrentKey(H.Region);", "H.CalcSums(H.Amount);"],
    n9("H.Amount"),
  ),
  rf(
    "CalcSums",
    "Amount",
    "Kind filter",
    [sr("H.Kind", "H.Kind::Beta"), "H.CalcSums(H.Amount);"],
    n9("H.Amount"),
  ),
  rf(
    "CalcSums",
    "Amount",
    "Region filter on key",
    ["H.SetCurrentKey(H.Region);", sr("H.Region", "'N'"), "H.CalcSums(H.Amount);"],
    n9("H.Amount"),
  ),
  rf(
    "CalcSums",
    "Amount",
    "no match",
    [sr("H.Code", "'Z999'"), "H.CalcSums(H.Amount);"],
    n9("H.Amount"),
  ),
  rf(
    "CalcSums",
    "Amount and Qty",
    "Region key",
    ["H.SetCurrentKey(H.Region);", "H.CalcSums(H.Amount, H.Qty);"],
    `${n9("H.Amount")} + '|' + ${n9("H.Qty")}`,
  ),
  rf(
    "CalcSums",
    "Qty",
    "range",
    ["H.SetCurrentKey(H.Region);", sr("H.Qty", "5, 12"), "H.CalcSums(H.Qty);"],
    n9("H.Qty"),
  ),
  rf("CalcSums", "Line Amount", "no filter", ["L.CalcSums(L.Amount);"], n9("L.Amount"), {
    vars: ['L: Record "RF Line";'],
  }),
  rf(
    "CalcSums",
    "Line Amount",
    "header filter",
    ["L.SetRange(L.\"Header Code\", 'A001');", "L.CalcSums(L.Amount, L.Qty);"],
    `${n9("L.Amount")} + '|' + ${n9("L.Qty")}`,
    { vars: ['L: Record "RF Line";'] },
  ),
  rf(
    "CalcSums",
    "Line Amount",
    "negative amounts",
    ["L.SetFilter(L.Amount, '<0');", "L.CalcSums(L.Amount);"],
    n9("L.Amount"),
    { vars: ['L: Record "RF Line";'] },
  ),
  rf(
    "ModifyAll",
    "Qty",
    "Kind Alpha",
    [sr("H.Kind", "H.Kind::Alpha"), "H.ModifyAll(H.Qty, 99);"],
    "Seed.Rows()",
  ),
  rf(
    "ModifyAll",
    "Active",
    "Region S",
    [sr("H.Region", "'S'"), "H.ModifyAll(H.Active, false);"],
    "Seed.Rows()",
  ),
  rf(
    "ModifyAll",
    "Name",
    "case-insensitive filter",
    ["H.SetFilter(H.Name, '@a*');", "H.ModifyAll(H.Name, 'X');"],
    "Seed.Rows()",
  ),
  rf(
    "ModifyAll",
    "Qty",
    "no match",
    [sr("H.Code", "'Z999'"), "H.ModifyAll(H.Qty, 99);"],
    "Seed.Rows()",
  ),
  rf("ModifyAll", "Qty", "no filter", ["H.ModifyAll(H.Qty, 1);"], "Seed.Rows()"),
  rf(
    "ModifyAll",
    "Qty",
    "no trigger",
    [sr("H.Qty", "5"), "H.ModifyAll(H.Qty, 6, false);"],
    "Seed.Rows()",
  ),
  rf(
    "ModifyAll",
    "Color",
    "Red to Blue",
    [sr("H.Color", '"RF Color"::Red'), 'H.ModifyAll(H.Color, "RF Color"::Blue);'],
    "Seed.Rows()",
  ),
  rf(
    "ModifyAll",
    "Qty",
    "group 2 filter",
    [
      "H.FilterGroup(2);",
      sr("H.Kind", "H.Kind::Gamma"),
      "H.FilterGroup(0);",
      "H.ModifyAll(H.Qty, 50);",
    ],
    "Seed.Rows()",
  ),
  rf(
    "ModifyAll",
    "Qty",
    "MarkedOnly",
    ["H.Get('A001');", "H.Mark(true);", "H.MarkedOnly(true);", "H.ModifyAll(H.Qty, 77);"],
    "Seed.Rows()",
  ),
  rf(
    "DeleteAll",
    "DeleteAll",
    "Kind Alpha",
    [sr("H.Kind", "H.Kind::Alpha"), "H.DeleteAll();"],
    "Seed.Rows()",
  ),
  rf(
    "DeleteAll",
    "DeleteAll",
    "no match",
    [sr("H.Code", "'Z999'"), "H.DeleteAll();"],
    "Seed.Rows()",
  ),
  rf(
    "DeleteAll",
    "DeleteAll",
    "empty Region",
    [sr("H.Region", "''"), "H.DeleteAll();"],
    "Seed.Rows()",
  ),
  rf("DeleteAll", "DeleteAll", "no filter", ["H.DeleteAll();"], "Seed.Rows()"),
  rf(
    "DeleteAll",
    "DeleteAll",
    "Qty range",
    [sr("H.Qty", "5, 12"), "H.DeleteAll(true);"],
    "Seed.Rows()",
  ),
  rf(
    "DeleteAll",
    "DeleteAll",
    "MarkedOnly",
    [
      "H.Get('A001');",
      "H.Mark(true);",
      "H.Get('D002');",
      "H.Mark(true);",
      "H.MarkedOnly(true);",
      "H.DeleteAll();",
    ],
    "Seed.Rows()",
  ),
  rf(
    "DeleteAll",
    "DeleteAll",
    "group 2 filter",
    ["H.FilterGroup(2);", sr("H.Region", "'N'"), "H.FilterGroup(0);", "H.DeleteAll();"],
    "Seed.Rows()",
  ),
  rf(
    "DeleteAll",
    "DeleteAll",
    "lines of A001",
    ["L.SetRange(L.\"Header Code\", 'A001');", "L.DeleteAll();"],
    "Seed.LRows()",
    { vars: ['L: Record "RF Line";'] },
  ),
  rf(
    "Mark",
    "MarkedOnly",
    "two rows",
    ["H.Get('A001');", "H.Mark(true);", "H.Get('C001');", "H.Mark(true);", "H.MarkedOnly(true);"],
    KEYS,
  ),
  rf(
    "Mark",
    "MarkedOnly",
    "set back to false",
    ["H.Get('A001');", "H.Mark(true);", "H.MarkedOnly(true);", "H.MarkedOnly(false);"],
    KEYS,
  ),
  rf("Mark", "Marked", "after Mark true", ["H.Get('A001');", "H.Mark(true);"], n9("H.Mark()")),
  rf("Mark", "Marked", "unmarked row", ["H.Get('A001');"], n9("H.Mark()")),
  rf(
    "Mark",
    "Mark false",
    "unmarks",
    ["H.Get('A001');", "H.Mark(true);", "H.Mark(false);", "H.MarkedOnly(true);"],
    KEYS,
  ),
  rf(
    "Mark",
    "MarkedOnly",
    "with a Kind filter",
    [
      "H.Get('A001');",
      "H.Mark(true);",
      "H.Get('C001');",
      "H.Mark(true);",
      sr("H.Kind", "H.Kind::Alpha"),
      "H.MarkedOnly(true);",
    ],
    KEYS,
  ),
  rf(
    "Mark",
    "MarkedOnly",
    "mark outside the filter",
    [sr("H.Kind", "H.Kind::Alpha"), "H.Get('C001');", "H.Mark(true);", "H.MarkedOnly(true);"],
    KEYS,
  ),
  rf(
    "Mark",
    "ClearMarks",
    "then MarkedOnly",
    ["H.Get('A001');", "H.Mark(true);", "H.ClearMarks();", "H.MarkedOnly(true);"],
    KEYS,
  ),
  rf(
    "Mark",
    "Reset",
    "keeps marks",
    ["H.Get('A001');", "H.Mark(true);", "H.Reset();", "H.MarkedOnly(true);"],
    KEYS,
  ),
  rf(
    "Mark",
    "Mark in loop",
    "Qty above 6",
    ["if H.FindSet() then repeat H.Mark(H.Qty > 6); until H.Next() = 0;", "H.MarkedOnly(true);"],
    KEYS,
  ),
  rf(
    "Mark",
    "MarkedOnly",
    "Region key order",
    [
      "H.Get('A002');",
      "H.Mark(true);",
      "H.Get('A001');",
      "H.Mark(true);",
      "H.SetCurrentKey(H.Region);",
      "H.MarkedOnly(true);",
    ],
    KEYS,
  ),
  rf(
    "Mark",
    "MarkedOnly",
    "Count",
    ["H.Get('A001');", "H.Mark(true);", "H.MarkedOnly(true);"],
    n9("H.Count()"),
  ),
  RF_DANISH("GetFilters", "Decimal range", [sr("H.Amount", "10.5, 1000.123")], "H.GetFilters()"),
  RF_DANISH(
    "GetFilters",
    "Date range",
    [sr('H."Doc Date"', `${dt(1, 2, 2024)}, ${dt(31, 3, 2024)}`)],
    "H.GetFilters()",
  ),
  RF_DANISH("GetFilters", "Boolean true", [sr("H.Active", "true")], "H.GetFilters()"),
  RF_DANISH("GetFilters", "Option name", [sr("H.Kind", "H.Kind::Beta")], "H.GetFilters()"),
  RF_DANISH(
    "GetFilters",
    "SetFilter Decimal placeholder",
    ["H.SetFilter(H.Amount, '%1', 10.5);"],
    "H.GetFilters()",
  ),
  RF_DANISH(
    "GetFilters",
    "SetFilter Date placeholders",
    [`H.SetFilter(H."Doc Date", '%1..%2', ${dt(1, 2, 2024)}, ${dt(31, 3, 2024)});`],
    "H.GetFilters()",
  ),
  ...["10,5", "10.5", "1000,123"].map((t) =>
    RF_DANISH("SetFilter", `Decimal ${t}`, [`H.SetFilter(H.Amount, ${al(t)});`], KEYS),
  ),
  ...["15.03.2024", "15-03-2024..", "150324", "2024-03-15"].map((t) =>
    RF_DANISH("SetFilter", `Date ${t}`, [`H.SetFilter(H."Doc Date", ${al(t)});`], KEYS),
  ),
  ...["Ja", "Nej", "Yes"].map((t) =>
    RF_DANISH("SetFilter", `Boolean ${t}`, [`H.SetFilter(H.Active, ${al(t)});`], KEYS),
  ),
  RF_DANISH("SetFilter", "Text @æ*", ["H.SetFilter(H.Name, '@æ*');"], KEYS),
  RF_DANISH("Format", "Decimal field", ["H.Get('D001');"], "Format(H.Amount)"),
];

export const RECORD_FILTERS: Family = {
  name: "record-filters",
  bcMeasured: { ...BC2_LINUX, task: "PR-83" },
  issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues",
  known: [],
  support: RF_SUPPORT,
  handles: {},
  cells: RF_CELLS,
  // bc2 run 1 was void: RF Seed's Insert was refused under BC's restrictive test default (lethal-bugs, PR-83)
  testPermissions: "Disabled",
};

/**
 * PR-86: date formulas and date/time arithmetic. No tables: every cell works on invented dates and reports `V:[...]`, dates
 * through Format(x, 0, 9) (locale-free). Cells that print a local DateTime are marked `tz`; DateFormula text cells `locale`.
 * The WorkDate cells set WorkDate first, so none assumes a session default.
 */
const dfc = (
  type: string,
  method: string,
  state: string,
  vars: string[],
  setup: string[],
  answer: string,
  depends?: Cell["depends"],
): Cell => ({
  type,
  method,
  state,
  vars,
  setup,
  call: `Error('V:[%1]', ${answer});`,
  ...withDepends(depends),
});
const cdCell = (formula: string, label: string, base: string): Cell =>
  dfc("CalcDate", formula, label, [], [], n9(`CalcDate(${al(formula)}, ${base})`));
const D15 = dt(15, 3, 2024); // a Friday
const CD_FORMULAS = [
  "<1D>",
  "<-1D>",
  "<1W>",
  "<-1W>",
  "<1M>",
  "<-1M>",
  "<1Q>",
  "<-1Q>",
  "<1Y>",
  "<-1Y>",
  "<CD>",
  "<CW>",
  "<CM>",
  "<CQ>",
  "<CY>",
  "<-CM>",
  "<-CY>",
  "<CM+1D>",
  "<-CM-1M>",
  "<CM-1D>",
  "<CQ+1D>",
  "<-CQ-1D>",
  "<CY+1D>",
  "<1M+1D>",
  "<1M-1D>",
  "<-1M+1D>",
  "<1Y+1M+1D>",
  "<-1Y-1M-1D>",
  "<12M>",
  "<100D>",
  "<0D>",
  "<WD1>",
  "<WD2>",
  "<WD4>",
  "<WD5>",
  "<WD7>",
  "<+1W-WD1>",
  "<-1W+WD1>",
  "<CW-WD7>",
  "<1M-WD1>",
  "<-WD1>",
  "1M",
  "<1m>",
  "<cm>",
];
const CD_EDGES: readonly (readonly [string, string, readonly string[]])[] = [
  ["31 Jan 2024", dt(31, 1, 2024), ["<1M>", "<-1M>", "<CM>", "<1Y>", "<1M-1D>", "<2M>"]],
  [
    "29 Feb 2024",
    dt(29, 2, 2024),
    ["<1Y>", "<-1Y>", "<1M>", "<CM>", "<CY>", "<4Y>", "<-4Y>", "<1D>"],
  ],
  ["30 Mar 2024", dt(30, 3, 2024), ["<-1M>", "<1M>", "<-1M-1M>"]],
  ["31 Mar 2024", dt(31, 3, 2024), ["<-1M>", "<1M>"]],
  ["31 May 2024", dt(31, 5, 2024), ["<1M>", "<-3M>"]],
  ["31 Dec 2024", dt(31, 12, 2024), ["<1D>", "<CM+1D>", "<1Y>", "<CW>"]],
  ["1 Jan 2024", dt(1, 1, 2024), ["<-1D>", "<-1M>", "<-CM-1D>", "<CW>"]],
  ["28 Feb 2100", dt(28, 2, 2100), ["<1D>", "<1Y>", "<CM>"]],
  ["28 Feb 2000", dt(28, 2, 2000), ["<1D>", "<1Y>", "<CM>"]],
  ["29 Feb 2000", dt(29, 2, 2000), ["<1Y>", "<-1Y>", "<100Y>"]],
  ["31 Dec 9999", dt(31, 12, 9999), ["<1D>", "<-1D>", "<CY>"]],
  [
    "closing date of 2023",
    "ClosingDate(DMY2Date(31, 12, 2023))",
    ["<1D>", "<-1D>", "<CM>", "<CY>", "<0D>"],
  ],
  ["closing date of 2024-02-29", "ClosingDate(DMY2Date(29, 2, 2024))", ["<CM>", "<1D>"]],
  ["0D", "0D", ["<0D>"]],
];
const DF_EVAL_TEXTS = [
  "1M",
  "<1M>",
  "1D",
  "-1D",
  "CM",
  "<CM>",
  "1W",
  "CM+1D",
  "-CM-1M",
  "WD1",
  "1Y",
  "1Q",
  "0D",
  "",
  "abc",
  "1X",
  "<1M",
  "1M>",
  "1 M",
  "1d",
  "cm",
  "<-1Y+2M>",
  "100D",
  "++1D",
  "D",
];
const DF_FORMATS = ["1M", "-1D", "CM+1D", "WD1", "1Y+1M+1D", ""];
const DF_VARS = ["DF: DateFormula;", "Ok: Boolean;"];
const dfEval = (text: string, n: boolean): Cell =>
  dfc(
    "DateFormula",
    n ? "Evaluate 9" : "Evaluate",
    text === "" ? "empty" : text,
    DF_VARS,
    ["Evaluate(DF, '<1Y>');"],
    `${n9(`Evaluate(DF, ${al(text)}${n ? ", 9" : ""})`)} + '|' + Format(DF, 0, 9)`,
    n ? undefined : "locale",
  );
const DWY_DATES: readonly (readonly [string, string])[] = [
  ["31 Dec 2024", dt(31, 12, 2024)],
  ["1 Jan 2021", dt(1, 1, 2021)],
  ["29 Dec 2025", dt(29, 12, 2025)],
  ["1 Jan 2024", dt(1, 1, 2024)],
  ["0D", "0D"],
];
const DOUBLE_DT = "CreateDateTime(DMY2Date(14, 3, 2024), 230000T)";
const dtCell = (method: string, state: string, setup: string[], answer: string, tz = false): Cell =>
  dfc(
    "DateTime",
    method,
    state,
    ["A: DateTime;", "B: DateTime;", "Dur: Duration;", "T: Time;", "D: Date;"],
    setup,
    answer,
    tz ? "tz" : undefined,
  );
const tmCell = (method: string, state: string, setup: string[], answer: string): Cell =>
  dfc(
    "Time",
    method,
    state,
    ["T: Time;", "U: Time;", "Dur: Duration;", "I: Integer;"],
    setup,
    answer,
  );
const wdCell = (
  method: string,
  state: string,
  setup: string[],
  answer: string,
  depends?: Cell["depends"],
): Cell =>
  dfc(
    "WorkDate",
    method,
    state,
    ["DF: DateFormula;"],
    [`WorkDate(${D15});`, ...setup],
    answer,
    depends,
  );
const clCell = (method: string, state: string, setup: string[], answer: string): Cell =>
  dfc("ClosingDate", method, state, ["D: Date;", "E: Date;"], setup, answer);
/** Two-test language cell: the setter sets the language; the reader sets it too (so a build that does not carry it still measures it). */
const dfLang = (
  code: number,
  method: string,
  state: string,
  vars: string[],
  setup: string[],
  answer: string,
): Cell => ({
  type: `Lang${code}`,
  method,
  state,
  call: `GlobalLanguage(${code});`,
  reader: {
    vars,
    setup: [`GlobalLanguage(${code});`, ...setup],
    call: `Error('V:[%1|%2]', ${n9("GlobalLanguage()")}, ${answer});`,
  },
  depends: "locale",
});
const LANG_FORMULAS: Readonly<Record<number, readonly string[]>> = {
  1030: ["1D", "1U", "1W", "1M", "1K", "1Q", "1Å", "1Y", "NU", "CW", "AM"],
  1031: ["1T", "1D", "1W", "1M", "1J", "1Y", "1Q", "AJ", "CW"],
};
const langCells = (code: number): Cell[] => [
  ...(LANG_FORMULAS[code] ?? []).map((t) =>
    dfLang(
      code,
      "Evaluate",
      t,
      DF_VARS,
      ["Evaluate(DF, '<1Y>');", `Ok := Evaluate(DF, ${al(t)});`],
      `${n9("Ok")} + '|' + Format(DF, 0, 9) + '|' + Format(DF)`,
    ),
  ),
  ...["1M", "-1D", "CM+1D", "1Y+1M+1D", "-CW", "WD1"].map((t) =>
    dfLang(code, "Format", t, ["DF: DateFormula;"], [`Evaluate(DF, ${al(t)}, 9);`], "Format(DF)"),
  ),
  ...(code === 1030 ? ["<1U>", "<1K>", "<1Å>", "<1D>"] : ["<1T>", "<1J>", "<1W>", "<1D>"]).map(
    (t) => dfLang(code, "CalcDate text", t, [], [], n9(`CalcDate(${al(t)}, ${D15})`)),
  ),
];

const DATES_CELLS: Cell[] = [
  ...CD_FORMULAS.map((f) => cdCell(f, "15 Mar 2024", D15)),
  ...CD_EDGES.flatMap(([label, base, fs]) => fs.map((f) => cdCell(f, label, base))),
  dfc(
    "CalcDate",
    "DateFormula variable",
    "1M+1D",
    ["DF: DateFormula;"],
    ["Evaluate(DF, '1M+1D');"],
    n9(`CalcDate(DF, ${D15})`),
    "locale",
  ),
  dfc(
    "CalcDate",
    "DateFormula variable",
    "empty",
    ["DF: DateFormula;"],
    [],
    n9(`CalcDate(DF, ${D15})`),
  ),
  dfc("CalcDate", "invalid formula", "<1X>", [], [], n9(`CalcDate('<1X>', ${D15})`)),
  dfc("CalcDate", "invalid formula", "empty text", [], [], n9(`CalcDate('', ${D15})`)),
  dfc("CalcDate", "invalid formula", "<>", [], [], n9(`CalcDate('<>', ${D15})`)),
  ...DF_EVAL_TEXTS.map((t) => dfEval(t, false)),
  ...["1M", "<1M>", "CM", "abc", ""].map((t) => dfEval(t, true)),
  ...DF_FORMATS.flatMap((t) => [
    dfc(
      "DateFormula",
      "Format",
      t === "" ? "empty" : t,
      DF_VARS,
      [`Ok := Evaluate(DF, ${al(t)});`],
      "Format(DF)",
      "locale",
    ),
    dfc(
      "DateFormula",
      "Format 0,9",
      t === "" ? "empty" : t,
      DF_VARS,
      [`Ok := Evaluate(DF, ${al(t)});`],
      "Format(DF, 0, 9)",
      "locale", // the setup's Evaluate reads letters in the session language
    ),
  ]),
  dfc(
    "DateFormula",
    "Format len4",
    "1Y+1M+1D",
    DF_VARS,
    ["Ok := Evaluate(DF, '1Y+1M+1D');"],
    "Format(DF, 4)",
    "locale",
  ),
  dfc(
    "DateFormula",
    "Format len20",
    "1M",
    DF_VARS,
    ["Ok := Evaluate(DF, '1M');"],
    "Format(DF, 20)",
    "locale",
  ),
  ...(
    [
      ["first of the year", 1, 1, 2024],
      ["last of the year", 31, 12, 2024],
      ["leap day", 29, 2, 2024],
      ["non-leap 29 Feb", 29, 2, 2023],
      ["day 0", 0, 1, 2024],
      ["day 32", 32, 1, 2024],
      ["31 April", 31, 4, 2024],
      ["month 13", 1, 13, 2024],
      ["month 0", 1, 0, 2024],
      ["year 1753", 1, 1, 1753],
      ["year 1752", 31, 12, 1752],
      ["year 9999", 31, 12, 9999],
      ["year 10000", 1, 1, 10000],
      ["year 0", 1, 1, 0],
      ["2100 not leap", 29, 2, 2100],
      ["2000 leap", 29, 2, 2000],
      ["negative day", -1, 1, 2024],
    ] as const
  ).map(([s, d, m, y]) => dfc("DMY2Date", "DMY2Date", s, [], [], n9(`DMY2Date(${d}, ${m}, ${y})`))),
  ...DWY_DATES.flatMap(([label, d]) =>
    [1, 2, 3].map((p) => dfc("Date2DMY", `part ${p}`, label, [], [], n9(`Date2DMY(${d}, ${p})`))),
  ),
  dfc("Date2DMY", "part 4", "15 Mar 2024", [], [], n9(`Date2DMY(${D15}, 4)`)),
  dfc("Date2DMY", "part 0", "15 Mar 2024", [], [], n9(`Date2DMY(${D15}, 0)`)),
  ...DWY_DATES.flatMap(([label, d]) =>
    [1, 2, 3].map((p) => dfc("Date2DWY", `part ${p}`, label, [], [], n9(`Date2DWY(${d}, ${p})`))),
  ),
  dfc("Date2DWY", "part 4", "15 Mar 2024", [], [], n9(`Date2DWY(${D15}, 4)`)),
  ...(
    [
      ["Monday week 1 of 2025", 1, 1, 2025],
      ["week 53 of 2020", 1, 53, 2020],
      ["week 53 of 2021 (has 52)", 1, 53, 2021],
      ["week 53 of 2026", 3, 53, 2026],
      ["Sunday week 52 of 2024", 7, 52, 2024],
      ["week 0", 1, 0, 2024],
      ["day 8", 8, 1, 2024],
      ["day 0", 0, 1, 2024],
      ["week 54", 1, 54, 2024],
      ["Friday week 1 of 2021", 5, 1, 2021],
      ["week 1 of 1753", 1, 1, 1753],
      ["week 52 of 2025", 1, 52, 2025],
      ["Monday week 1 of 2026", 1, 1, 2026],
      ["Monday week 1 of 2024", 1, 1, 2024],
    ] as const
  ).map(([s, a, b, c]) => dfc("DWY2Date", "DWY2Date", s, [], [], n9(`DWY2Date(${a}, ${b}, ${c})`))),
  dfc(
    "Date",
    "difference",
    "two days",
    ["D: Date;", "E: Date;"],
    [`D := ${dt(17, 3, 2024)};`, `E := ${D15};`],
    n9("D - E"),
  ),
  dfc(
    "Date",
    "difference",
    "negative",
    ["D: Date;", "E: Date;"],
    [`D := ${D15};`, `E := ${dt(17, 3, 2024)};`],
    n9("D - E"),
  ),
  dfc(
    "Date",
    "difference",
    "across a leap day",
    ["D: Date;", "E: Date;"],
    [`D := ${dt(1, 3, 2024)};`, `E := ${dt(28, 2, 2024)};`],
    n9("D - E"),
  ),
  dtCell(
    "Duration",
    "across midnight",
    [`A := ${DOUBLE_DT};`, "B := CreateDateTime(DMY2Date(15, 3, 2024), 010000T);", "Dur := B - A;"],
    n9("Dur"),
  ),
  dtCell(
    "Duration",
    "same day",
    [
      `A := CreateDateTime(${D15}, 080000T);`,
      `B := CreateDateTime(${D15}, 163000T);`,
      "Dur := B - A;",
    ],
    n9("Dur"),
  ),
  dtCell(
    "Duration",
    "negative",
    [
      `A := CreateDateTime(${D15}, 163000T);`,
      `B := CreateDateTime(${D15}, 080000T);`,
      "Dur := B - A;",
    ],
    n9("Dur"),
  ),
  dtCell("Duration", "zero", [`A := CreateDateTime(${D15}, 080000T);`, "Dur := A - A;"], n9("Dur")),
  dtCell(
    "Duration",
    "over a leap day",
    [
      `A := CreateDateTime(${dt(28, 2, 2024)}, 120000T);`,
      `B := CreateDateTime(${dt(1, 3, 2024)}, 120000T);`,
      "Dur := B - A;",
    ],
    n9("Dur"),
  ),
  dtCell(
    "Duration",
    "with milliseconds",
    [
      `A := CreateDateTime(${D15}, 120000.000T);`,
      `B := CreateDateTime(${D15}, 120000.250T);`,
      "Dur := B - A;",
    ],
    n9("Dur"),
  ),
  dtCell(
    "Duration",
    "one day in ms",
    [
      `A := CreateDateTime(${D15}, 120000T);`,
      `B := CreateDateTime(${dt(16, 3, 2024)}, 120000T);`,
      "Dur := B - A;",
    ],
    n9("Dur"),
  ),
  dtCell("Duration", "compare", ["Dur := 3600000;"], n9("Dur = 3600000")),
  dtCell("Duration", "compare less", ["Dur := 3600000;"], n9("Dur < 7200000")),
  dtCell("DT2Date", "evening", [`A := ${DOUBLE_DT};`], n9("DT2Date(A)")),
  dtCell("DT2Time", "evening", [`A := ${DOUBLE_DT};`], n9("DT2Time(A)")),
  dtCell("DT2Date", "midnight time", [`A := CreateDateTime(${D15}, 000000T);`], n9("DT2Date(A)")),
  dtCell("DT2Time", "midnight time", [`A := CreateDateTime(${D15}, 000000T);`], n9("DT2Time(A)")),
  dtCell("DT2Date", "0DT", ["A := 0DT;"], n9("DT2Date(A)")),
  dtCell("DT2Time", "0DT", ["A := 0DT;"], n9("DT2Time(A)")),
  dtCell("CreateDateTime", "0D and 0T", ["A := CreateDateTime(0D, 0T);"], n9("A = 0DT")),
  dtCell("CreateDateTime", "date and 0T", [`A := CreateDateTime(${D15}, 0T);`], n9("DT2Time(A)")),
  dtCell("CreateDateTime", "0D and a time", ["A := CreateDateTime(0D, 120000T);"], n9("A = 0DT")),
  dtCell(
    "CreateDateTime",
    "date and 235959.999",
    [`A := CreateDateTime(${D15}, 235959.999T);`],
    n9("DT2Time(A)"),
  ),
  dtCell("CreateDateTime", "Format 9 evening", [`A := ${DOUBLE_DT};`], n9("A"), true),
  dtCell(
    "CreateDateTime",
    "Format 9 midnight",
    [`A := CreateDateTime(${D15}, 0T);`],
    n9("A"),
    true,
  ),
  dtCell("CreateDateTime", "Format 9 0DT", ["A := 0DT;"], n9("A")),
  dtCell(
    "DateTime plus",
    "one hour",
    [`A := ${DOUBLE_DT};`, "A := A + 3600000;"],
    `${n9("DT2Date(A)")} + '|' + ${n9("DT2Time(A)")}`,
  ),
  dtCell(
    "DateTime plus",
    "two hours across midnight",
    [`A := ${DOUBLE_DT};`, "A := A + 7200000;"],
    `${n9("DT2Date(A)")} + '|' + ${n9("DT2Time(A)")}`,
  ),
  dtCell(
    "DateTime plus",
    "one day",
    [`A := ${DOUBLE_DT};`, "A := A + 86400000;"],
    `${n9("DT2Date(A)")} + '|' + ${n9("DT2Time(A)")}`,
  ),
  dtCell(
    "DateTime plus",
    "minus one ms",
    [`A := CreateDateTime(${D15}, 0T);`, "A := A - 1;"],
    `${n9("DT2Date(A)")} + '|' + ${n9("DT2Time(A)")}`,
  ),
  dtCell(
    "DateTime plus",
    "0DT plus one hour",
    ["A := 0DT;", "A := A + 3600000;"],
    `${n9("DT2Date(A)")} + '|' + ${n9("DT2Time(A)")}`,
  ),
  dtCell(
    "DateTime plus",
    "Duration variable",
    [`A := ${DOUBLE_DT};`, "Dur := 5400000;", "A := A + Dur;"],
    `${n9("DT2Date(A)")} + '|' + ${n9("DT2Time(A)")}`,
  ),
  dtCell(
    "DateTime compare",
    "earlier is less",
    [`A := ${DOUBLE_DT};`, `B := CreateDateTime(${D15}, 0T);`],
    n9("A < B"),
  ),
  dtCell("DateTime compare", "equal", [`A := ${DOUBLE_DT};`, `B := ${DOUBLE_DT};`], n9("A = B")),
  dtCell("DateTime compare", "0DT is least", [`A := ${DOUBLE_DT};`, "B := 0DT;"], n9("B < A")),
  tmCell("Time plus", "noon plus one hour", ["T := 120000T;", "T := T + 3600000;"], n9("T")),
  tmCell("Time plus", "23:59:59 plus 1000 ms", ["T := 235959T;", "T := T + 1000;"], n9("T")),
  tmCell("Time plus", "23:59:59 plus 2000 ms", ["T := 235959T;", "T := T + 2000;"], n9("T")),
  tmCell("Time plus", "23:59:59.999 plus 1 ms", ["T := 235959.999T;", "T := T + 1;"], n9("T")),
  tmCell("Time plus", "midnight minus 1 ms", ["T := 000000T;", "T := T - 1;"], n9("T")),
  tmCell("Time plus", "noon minus 13 hours", ["T := 120000T;", "T := T - 46800000;"], n9("T")),
  tmCell("Time plus", "noon plus 25 hours", ["T := 120000T;", "T := T + 90000000;"], n9("T")),
  tmCell("Time plus", "0T plus one hour", ["T := 0T;", "T := T + 3600000;"], n9("T")),
  tmCell(
    "Time plus",
    "noon plus Duration",
    ["T := 120000T;", "Dur := 1800000;", "T := T + Dur;"],
    n9("T"),
  ),
  tmCell(
    "Time minus",
    "Time minus Time",
    ["T := 150000T;", "U := 120000T;", "Dur := T - U;"],
    n9("Dur"),
  ),
  tmCell(
    "Time minus",
    "earlier minus later",
    ["T := 120000T;", "U := 150000T;", "Dur := T - U;"],
    n9("Dur"),
  ),
  tmCell("Time compare", "less", ["T := 120000T;", "U := 150000T;"], n9("T < U")),
  tmCell("Time compare", "equal", ["T := 120000T;", "U := 120000T;"], n9("T = U")),
  tmCell("Time compare", "0T is least", ["T := 0T;", "U := 000001T;"], n9("T < U")),
  tmCell("Time", "milliseconds kept", ["T := 120000.123T;"], n9("T")),
  tmCell("Time", "Format 9 of 0T", ["T := 0T;"], n9("T")),
  clCell("ClosingDate", "Format 9", ["D := ClosingDate(DMY2Date(31, 12, 2023));"], n9("D")),
  clCell(
    "ClosingDate",
    "NormalDate Format 9",
    ["D := ClosingDate(DMY2Date(31, 12, 2023));"],
    n9("NormalDate(D)"),
  ),
  clCell(
    "ClosingDate",
    "NormalDate of normal date",
    ["D := DMY2Date(31, 12, 2023);"],
    n9("NormalDate(D)"),
  ),
  clCell("ClosingDate", "NormalDate of 0D", ["D := 0D;"], n9("NormalDate(D)")),
  clCell("ClosingDate", "ClosingDate of 0D", ["D := ClosingDate(0D);"], n9("D")),
  clCell(
    "ClosingDate",
    "of a mid-year date",
    ["D := ClosingDate(DMY2Date(15, 3, 2024));"],
    n9("NormalDate(D)"),
  ),
  clCell(
    "ClosingDate",
    "twice",
    ["D := ClosingDate(ClosingDate(DMY2Date(31, 12, 2023)));"],
    n9("NormalDate(D)"),
  ),
  clCell(
    "ClosingDate",
    "equals its normal date",
    ["D := ClosingDate(DMY2Date(31, 12, 2023));", "E := DMY2Date(31, 12, 2023);"],
    n9("D = E"),
  ),
  clCell(
    "ClosingDate",
    "greater than its normal date",
    ["D := ClosingDate(DMY2Date(31, 12, 2023));", "E := DMY2Date(31, 12, 2023);"],
    n9("D > E"),
  ),
  clCell(
    "ClosingDate",
    "less than its normal date",
    ["D := ClosingDate(DMY2Date(31, 12, 2023));", "E := DMY2Date(31, 12, 2023);"],
    n9("D < E"),
  ),
  clCell(
    "ClosingDate",
    "less than next day",
    ["D := ClosingDate(DMY2Date(31, 12, 2023));", "E := DMY2Date(1, 1, 2024);"],
    n9("D < E"),
  ),
  clCell(
    "ClosingDate",
    "greater than day before",
    ["D := ClosingDate(DMY2Date(31, 12, 2023));", "E := DMY2Date(30, 12, 2023);"],
    n9("D > E"),
  ),
  clCell(
    "ClosingDate",
    "two closing dates",
    ["D := ClosingDate(DMY2Date(31, 12, 2023));", "E := ClosingDate(DMY2Date(31, 12, 2024));"],
    n9("D < E"),
  ),
  clCell(
    "ClosingDate",
    "equal closing dates",
    ["D := ClosingDate(DMY2Date(31, 12, 2023));", "E := ClosingDate(DMY2Date(31, 12, 2023));"],
    n9("D = E"),
  ),
  clCell(
    "ClosingDate",
    "closing date of next year vs 31 Dec",
    ["D := ClosingDate(DMY2Date(31, 12, 2024));", "E := DMY2Date(31, 12, 2024);"],
    n9("D > E"),
  ),
  clCell(
    "ClosingDate",
    "against 0D",
    ["D := ClosingDate(DMY2Date(31, 12, 2023));", "E := 0D;"],
    n9("D > E"),
  ),
  clCell(
    "ClosingDate",
    "Date2DMY day",
    ["D := ClosingDate(DMY2Date(31, 12, 2023));"],
    n9("Date2DMY(D, 1)"),
  ),
  clCell(
    "ClosingDate",
    "Date2DMY year",
    ["D := ClosingDate(DMY2Date(31, 12, 2023));"],
    n9("Date2DMY(D, 3)"),
  ),
  clCell(
    "ClosingDate",
    "Date2DWY week",
    ["D := ClosingDate(DMY2Date(31, 12, 2023));"],
    n9("Date2DWY(D, 2)"),
  ),
  clCell(
    "ClosingDate",
    "CalcDate plus a day",
    ["D := ClosingDate(DMY2Date(31, 12, 2023));"],
    n9("CalcDate('<1D>', D)"),
  ),
  clCell(
    "ClosingDate",
    "CalcDate current year",
    ["D := ClosingDate(DMY2Date(31, 12, 2023));"],
    n9("CalcDate('<CY>', D)"),
  ),
  clCell(
    "ClosingDate",
    "difference",
    ["D := ClosingDate(DMY2Date(31, 12, 2023));", "E := DMY2Date(31, 12, 2023);"],
    n9("D - E"),
  ),
  clCell(
    "ClosingDate",
    "equals its own normal date again",
    ["D := ClosingDate(DMY2Date(31, 12, 2023));"],
    n9("D = NormalDate(D)"),
  ),
  wdCell("WorkDate", "read back", [], n9("WorkDate()")),
  wdCell("WorkDate", "set twice", [`WorkDate(${dt(1, 1, 2025)});`], n9("WorkDate()")),
  wdCell("WorkDate", "set to 0D", ["WorkDate(0D);"], n9("WorkDate() = 0D")),
  wdCell("CalcDate", "0D base plus a day", [], n9("CalcDate('<1D>', 0D)")),
  wdCell("CalcDate", "0D base current month", [], n9("CalcDate('<CM>', 0D)")),
  wdCell("CalcDate", "0D base Monday", [], n9("CalcDate('<-WD1>', 0D)")),
  wdCell("CalcDate", "WorkDate base plus a month", [], n9("CalcDate('<1M>', WorkDate())")),
  wdCell("CalcDate", "WorkDate base current year", [], n9("CalcDate('<CY>', WorkDate())")),
  wdCell(
    "CalcDate",
    "after a second WorkDate",
    [`WorkDate(${dt(31, 1, 2024)});`],
    n9("CalcDate('<1M>', WorkDate())"),
  ),
  wdCell(
    "CalcDate",
    "0D base after a second WorkDate",
    [`WorkDate(${dt(31, 1, 2024)});`],
    n9("CalcDate('<1M>', 0D)"),
  ),
  wdCell(
    "CalcDate",
    "DateFormula variable on 0D",
    ["Evaluate(DF, '1W');"],
    n9("CalcDate(DF, 0D)"),
    "locale",
  ),
  wdCell("Date2DMY", "of WorkDate", [], n9("Date2DMY(WorkDate(), 1)")),
  wdCell("Date2DWY", "week of WorkDate", [], n9("Date2DWY(WorkDate(), 2)")),
  wdCell(
    "WorkDate",
    "ClosingDate as WorkDate",
    ["WorkDate(ClosingDate(DMY2Date(31, 12, 2023)));"],
    n9("NormalDate(WorkDate())"),
  ),
  wdCell("WorkDate", "year 1753", [`WorkDate(${dt(1, 1, 1753)});`], n9("WorkDate()")),
  ...[1030, 1031].flatMap(langCells),
];

export const DATES_FORMULAS: Family = {
  name: "dates-formulas",
  bcMeasured: { ...BC2_LINUX, task: "PR-86" },
  issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues",
  known: [],
  support: "",
  handles: {},
  cells: DATES_CELLS,
  // as record-filters: BC's restrictive default would refuse a table write; this family writes none, but the option is the family's from the start
  testPermissions: "Disabled",
};

/**
 * PR-87: JSON objects, arrays, tokens and values; TextBuilder; text functions and text comparison on Danish letters.
 * No tables. Every cell reports `V:[...]`; an error the call raises IS the answer. A cell whose text holds a non-ASCII
 * letter, every TextCompare cell, and AsDate/AsTime/AsDecimal of JSON text are marked `locale` (case mapping, text
 * order and text conversion follow the session language and region). Two pairs of cells have the same AL (Keys count /
 * Keys count DOC; less a vs B / ordered a before B): they were measured so, and cell ids are positions, so they stay. `FORMAT_EVALUATE` already has the
 * ASCII text-function cells and `äöüßé` case mapping, so these use other inputs. AsDateTime cells are `tz`.
 */
const NON_ASCII = /[^ -~]/;
const jx = (
  type: string,
  method: string,
  state: string,
  vars: string[],
  setup: string[],
  answer: string,
  depends?: Cell["depends"],
): Cell => {
  const c = dfc(type, method, state, vars, setup, answer, depends);
  // every text compare is culture-ordered on BC ('a' < 'B' is true), ASCII or not
  return depends === undefined &&
    (type === "TextCompare" || NON_ASCII.test([...vars, ...setup, answer].join(" ")))
    ? { ...c, depends: "locale" }
    : c;
};
const JO_VARS = ["O: JsonObject;", "P: JsonObject;", "T: JsonToken;", "Ok: Boolean;", "S: Text;"];
const JO_DOC =
  '{"a":1,"b":"x","c":null,"d":{"e":[10,20,{"f":"deep"}],"g h":7},"a b":5,"arr":[[1,2],[3]]}';
const joc = (
  method: string,
  state: string,
  json: string,
  stmts: string[],
  answer: string,
  type = "JsonObject",
): Cell => jx(type, method, state, JO_VARS, [`Ok := O.ReadFrom(${al(json)});`, ...stmts], answer);
const JO_WT = "O.WriteTo(S);";
/** Gets the token at `path` of O and writes it. */
const tokenOf = (path: string) => `Ok := O.SelectToken(${al(path)}, T); if Ok then T.WriteTo(S);`;
const OK_S = `${n9("Ok")} + '|' + S`;
const keyLabel = (k: string) => `key ${k === "" ? "empty" : k.replace(/ /g, "_")}`;
const JO_ADDS: readonly (readonly [string, string])[] = [
  ["new text", "O.Add('k', 'v');"],
  ["new integer", "O.Add('k', 5);"],
  ["new decimal 1.50", "O.Add('k', 1.50);"],
  ["new boolean", "O.Add('k', true);"],
  ["new date", `O.Add('k', ${dt(15, 3, 2024)});`],
  ["text with quote", `O.Add('k', 'x"y');`],
  ["empty key", "O.Add('', 1);"],
  ["key aeoeaa", "O.Add('æøå', 1);"],
  ["existing key", "O.Add('a', 2);"],
  ["existing key other case", "O.Add('A', 2);"],
  ["same key twice", "O.Add('k', 1); O.Add('k', 2);"],
  ["object value", `P.ReadFrom('{"x":1}'); O.Add('k', P);`],
];
const JO_PATHS: readonly (readonly [string, string])[] = [
  ["plain key", "a"],
  ["dollar dot key", "$.a"],
  ["nested", "d.e"],
  ["array index 0", "d.e[0]"],
  ["array then key", "d.e[2].f"],
  ["index past end", "d.e[3]"],
  ["negative index", "d.e[-1]"],
  ["quoted key in brackets", "['a']"],
  ["quoted key with space", "['a b']"],
  ["dollar quoted key", "$['a b']"],
  ["nested quoted key", "d['g h']"],
  ["double quoted key", 'd["g h"]'],
  ["array of arrays", "arr[1][0]"],
  ["missing key", "x"],
  ["into a value", "a.b"],
  ["null value", "c"],
  ["dollar only", "$"],
  ["empty path", ""],
  ["wildcard", "d.e[*]"],
  ["recursive", "$..f"],
  ["key case differs", "A"],
];
const JV_VARS = ["O: JsonObject;", "T: JsonToken;", "Ok: Boolean;"];
const JV_CONV = [
  "AsInteger",
  "AsDecimal",
  "AsBigInteger",
  "AsBoolean",
  "AsText",
  "AsCode",
  "AsDate",
  "AsTime",
  "AsDateTime",
];
const JV_ALL = ["1.50", "1e3", '"12"', '"abc"', "null"];
const JV_SOME: readonly (readonly [string, readonly string[]])[] = [
  ["true", ["AsBoolean", "AsInteger", "AsText"]],
  ['"2024-03-15"', ["AsDate", "AsDateTime", "AsText"]],
  ['"10:20:30"', ["AsTime", "AsDate", "AsText"]],
  ["-0", ["AsInteger", "AsDecimal", "AsText"]],
  ["12345678901234567890", ["AsInteger", "AsBigInteger", "AsDecimal", "AsText"]],
  ['"2024-03-15T10:20:30Z"', ["AsDateTime", "AsDate", "AsText"]],
  ['"true"', ["AsBoolean", "AsText"]],
  ['""', ["AsInteger", "AsText", "AsBoolean", "AsDate"]],
  ['"æøå"', ["AsText", "AsCode", "AsInteger"]],
  ['{"a":1}', ["AsText"]],
  ["[1]", ["AsText"]],
];
const jvSetup = (lit: string) => [
  `Ok := O.ReadFrom(${al(`{"v":${lit}}`)});`,
  "Ok := O.Get('v', T);",
];
const jvCell = (lit: string, conv: string): Cell =>
  jx(
    "JsonValue",
    conv,
    lit.replace(/"/g, "'"),
    JV_VARS,
    jvSetup(lit),
    n9(`T.AsValue().${conv}()`),
    conv === "AsDateTime"
      ? "tz"
      : conv === "AsDate" || conv === "AsTime" || (conv === "AsDecimal" && lit.startsWith('"'))
        ? "locale" // text read as a date, time or decimal follows the region
        : undefined,
  );
const JT_OBJECT: readonly (readonly [string, string])[] = [
  ["spaces around", '{ "a" : 1 }'],
  ["unicode escape", '{"a":"\\u00e6\\u00f8"}'],
  ["literal aeoeaa", '{"a":"æøå"}'],
  ["escaped quote", '{"a":"x\\"y"}'],
  ["escaped backslash", '{"a":"x\\\\y"}'],
  ["escaped newline", '{"a":"x\\ny"}'],
  ["number 1e3", '{"a":1e3}'],
  ["number minus zero", '{"a":-0}'],
  ["number 1.50", '{"a":1.50}'],
  ["number very large", '{"a":123456789012345678901234567890}'],
  ["number many digits", '{"a":0.1234567890123456789}'],
  ["number overflow", '{"a":1e400}'],
  ["number leading zero", '{"a":007}'],
  ["number NaN", '{"a":NaN}'],
  ["duplicate keys", '{"a":1,"a":2}'],
  ["empty object", "{}"],
  ["null value", '{"a":null}'],
  ["empty text", ""],
  ["missing close", '{"a":1'],
  ["unquoted key", "{a:1}"],
  ["trailing comma", '{"a":1,}'],
  ["top-level array", "[1,2]"],
  ["top-level text", '"s"'],
  ["trailing garbage", "{} x"],
];
const JT_ARRAY: readonly (readonly [string, string])[] = [
  ["array plain", "[1,2]"],
  ["array trailing comma", "[1,]"],
  ["array of objects", '[{"a":1},{"b":2}]'],
  ["array from object text", '{"a":1}'],
  ["array empty text", ""],
  ["array nested", "[[1],[2,[3]]]"],
];
const JT_TOKEN: readonly (readonly [string, string])[] = [
  ["token number", "1.50"],
  ["token text", '"s"'],
  ["token true", "true"],
  ["token null", "null"],
  ["token object", '{"a":1}'],
  ["token array", "[1]"],
  ["token empty", ""],
  ["token bare word", "abc"],
  ["token escaped text", '"x\\u00e6y"'],
];
const JA_VARS = ["A: JsonArray;", "B: JsonArray;", "T: JsonToken;", "Ok: Boolean;", "S: Text;"];
const jac = (
  method: string,
  state: string,
  stmts: string[],
  answer: string,
  json = '[10,20,30,"x"]',
): Cell =>
  jx("JsonArray", method, state, JA_VARS, [`Ok := A.ReadFrom(${al(json)});`, ...stmts], answer);
const JA_WT = "A.WriteTo(S);";
const JA_GET = "if Ok then T.WriteTo(S);";
const flags = `${n9("T.IsValue()")} + ${n9("T.IsObject()")} + ${n9("T.IsArray()")}`;

const TB_VARS = ["TB: TextBuilder;", "CR: Char;", "LF: Char;", "S: Text;"];
const TB_INIT = "CR := 13; LF := 10;";
/** Shows CR and LF as `\r` and `\n`, so the answer is one line. */
const vis = (e: string) => `${e}.Replace(Format(CR), '\\r').Replace(Format(LF), '\\n')`;
const tbc = (method: string, state: string, stmts: string[], answer: string): Cell =>
  jx("TextBuilder", method, state, TB_VARS, [TB_INIT, ...stmts], answer);
const TB_TEXT = vis("TB.ToText()");
const tbBase = "TB.Append('abcdef');";

/** A text-function cell: the name is the type and the label is the method. */
const tfc = (
  type: string,
  label: string,
  expr: string,
  vars: string[] = [],
  setup: string[] = [],
  text = true,
): Cell => jx(type, label, "", vars, setup, text ? expr : n9(expr));
const sIs = (v: string) => [`S := ${al(v)};`];
const DK = "æøåÆØÅ";

const TC_PAIRS: readonly (readonly [string, string, string])[] = [
  ["a vs A", "a", "A"],
  ["ae letter vs capital", "æ", "Æ"],
  ["e vs e acute", "e", "é"],
  ["A ring vs AA", "Å", "AA"],
  ["a ring vs aa", "å", "aa"],
  ["a vs B", "a", "B"],
  ["z vs ae letter", "z", "æ"],
  ["o slash vs a ring", "ø", "å"],
  ["a vs a space", "a", "a "],
];
const TC_OPS: readonly (readonly [string, string])[] = [
  ["equals", "="],
  ["less", "<"],
  ["greater", ">"],
];
const tcCell = (method: string, state: string, a: string, b: string, e: string): Cell =>
  jx(
    "TextCompare",
    method,
    state,
    ["X: Text;", "Y: Text;"],
    [`X := ${al(a)};`, `Y := ${al(b)};`],
    n9(e),
  );

const JSON_TEXT_CELLS: Cell[] = [
  // JsonObject
  ...JO_ADDS.map(([s, st]) => joc("Add", s, "{}", [st, JO_WT], "S")),
  joc("Replace", "existing key", '{"a":1}', ["O.Replace('a', 'new');", JO_WT], "S"),
  joc("Replace", "missing key", '{"a":1}', ["O.Replace('zz', 1);", JO_WT], "S"),
  joc("Replace", "to object", '{"a":1}', ["P.ReadFrom('{}'); O.Replace('a', P);", JO_WT], "S"),
  joc("Replace", "to boolean", '{"a":1}', ["O.Replace('a', false);", JO_WT], "S"),
  joc("Replace", "key case differs", '{"a":1}', ["O.Replace('A', 2);", JO_WT], "S"),
  ...(
    [
      ["existing", "a"],
      ["missing", "zz"],
      ["case differs", "A"],
      ["key with space", "a b"],
      ["null valued", "c"],
    ] as const
  ).map(([s, k]) =>
    joc("Remove", s, '{"a":1,"c":null,"a b":2}', [`Ok := O.Remove(${al(k)});`, JO_WT], OK_S),
  ),
  joc("Remove", "twice", '{"a":1}', ["O.Remove('a'); Ok := O.Remove('a');", JO_WT], OK_S),
  ...["a", "c", "d", "a b", "zz", "A"].map((k) =>
    joc(
      "Get",
      keyLabel(k),
      JO_DOC,
      [`Ok := O.Get(${al(k)}, T); if Ok then begin T.WriteTo(S); S := S + '|' + ${flags}; end;`],
      OK_S,
    ),
  ),
  ...["a", "a b", "A", "zz", "", "æ"].map((k) =>
    joc("Contains", keyLabel(k), JO_DOC, [], n9(`O.Contains(${al(k)})`)),
  ),
  joc("Keys", "count", JO_DOC, [], n9("O.Keys().Count()")),
  joc("Keys", "first", JO_DOC, [], "O.Keys().Get(1)"),
  joc("Keys", "last", JO_DOC, [], "O.Keys().Get(6)"),
  joc("Keys", "past end", JO_DOC, [], "O.Keys().Get(7)"),
  joc("Keys", "insertion order", "{}", ["O.Add('z', 1); O.Add('a', 2);"], "O.Keys().Get(1)"),
  joc("Keys", "duplicate keys", '{"a":1,"a":2}', [], n9("O.Keys().Count()")),
  joc("Keys", "empty object", "{}", [], n9("O.Keys().Count()")),
  // JsonObject has no Count: the key count is Keys().Count()
  joc("Keys count", "DOC", JO_DOC, [], n9("O.Keys().Count()")),
  joc("Keys count", "after add", "{}", ["O.Add('k', 1);"], n9("O.Keys().Count()")),
  joc("Keys count", "after remove", '{"a":1}', ["O.Remove('a');"], n9("O.Keys().Count()")),
  joc("Keys count", "after replace", '{"a":1}', ["O.Replace('a', 2);"], n9("O.Keys().Count()")),
  joc(
    "Clone",
    "add object then change it",
    "{}",
    [`P.ReadFrom('{"x":1}'); O.Add('q', P); P.Add('y', 2);`, JO_WT],
    "S",
  ),
  joc(
    "Clone",
    "add clone then change original",
    "{}",
    [`P.ReadFrom('{"x":1}'); O.Add('q', P.Clone()); P.Add('y', 2);`, JO_WT],
    "S",
  ),
  joc("Clone", "assign then change", '{"a":1}', ["P := O; P.Add('b', 2);", JO_WT], "S"),
  joc(
    "Clone",
    "clone then change",
    '{"a":1}',
    ["P := O.Clone().AsObject(); P.Add('b', 2);", JO_WT],
    "S",
  ),
  joc(
    "Clone",
    "AsToken then change",
    '{"a":1}',
    ["T := O.AsToken(); T.AsObject().Add('b', 2);", JO_WT],
    "S",
  ),
  joc(
    "Clone",
    "get nested then change",
    '{"d":{"x":1}}',
    ["O.Get('d', T); T.AsObject().Add('y', 2);", JO_WT],
    "S",
  ),
  // SelectToken on an object
  ...JO_PATHS.map(([s, p]) => joc("SelectToken", s, JO_DOC, [tokenOf(p)], OK_S)),
  ...(
    [
      ["path of nested array item", "d.e[2].f"],
      ["path of quoted key", "['a b']"],
      ["path of array of arrays", "arr[1][0]"],
    ] as const
  ).map(([s, p]) =>
    joc(
      "SelectToken Path",
      s,
      JO_DOC,
      [`Ok := O.SelectToken(${al(p)}, T); if Ok then S := T.Path();`],
      OK_S,
    ),
  ),
  // JsonToken
  ...(
    [
      ["number", "a"],
      ["text", "b"],
      ["null", "c"],
      ["object", "d"],
      ["array", "d.e"],
      ["object in array", "d.e[2]"],
    ] as const
  ).map(([s, p]) =>
    joc(
      "kind flags",
      s,
      JO_DOC,
      [`Ok := O.SelectToken(${al(p)}, T); if Ok then S := ${flags};`],
      OK_S,
      "JsonToken",
    ),
  ),
  ...(
    [
      ["AsObject on array", "d.e", "T.AsObject().WriteTo(S);"],
      ["AsArray on object", "d", "T.AsArray().WriteTo(S);"],
      ["AsValue on object", "d", "S := T.AsValue().AsText();"],
      ["AsObject on number", "a", "T.AsObject().WriteTo(S);"],
      ["AsValue on array", "d.e", "S := T.AsValue().AsText();"],
      ["AsArray on null", "c", "T.AsArray().WriteTo(S);"],
    ] as const
  ).map(([s, p, st]) =>
    joc("mismatch", s, JO_DOC, [`Ok := O.SelectToken(${al(p)}, T); ${st}`], OK_S, "JsonToken"),
  ),
  joc(
    "Clone",
    "clone token then change",
    '{"d":{"x":1}}',
    ["O.Get('d', T); T.Clone().AsObject().Add('y', 2); O.WriteTo(S);"],
    "S",
    "JsonToken",
  ),
  joc("Path", "root", '{"a":1}', ["T := O.AsToken(); S := T.Path();"], "S", "JsonToken"),
  // JsonValue conversions
  ...JV_ALL.flatMap((lit) => JV_CONV.map((conv) => jvCell(lit, conv))),
  ...JV_SOME.flatMap(([lit, convs]) => convs.map((conv) => jvCell(lit, conv))),
  ...JV_ALL.slice(2, 7).map((lit) =>
    jx(
      "JsonValue",
      "IsNull",
      lit.replace(/"/g, "'"),
      JV_VARS,
      jvSetup(lit),
      n9("T.AsValue().IsNull()"),
    ),
  ),
  ...(
    [
      ["SetValueToNull then IsNull", "V.SetValueToNull();", n9("V.IsNull()")],
      ["SetValueToNull then AsText", "V.SetValueToNull();", "V.AsText()"],
      ["SetValue text then AsInteger", "V.SetValue('12');", n9("V.AsInteger()")],
      ["SetValue integer then AsText", "V.SetValue(12);", "V.AsText()"],
      ["SetValue decimal then AsText", "V.SetValue(1.50);", "V.AsText()"],
      ["SetValue boolean then AsInteger", "V.SetValue(true);", n9("V.AsInteger()")],
      ["SetValue text then AsBoolean", "V.SetValue('true');", n9("V.AsBoolean()")],
      ["SetValue date then AsText", `V.SetValue(${dt(15, 3, 2024)});`, n9("V.AsText()")],
      ["fresh value IsNull", "", n9("V.IsNull()")],
      ["fresh value IsUndefined", "", n9("V.IsUndefined()")],
      ["fresh value AsText", "", "V.AsText()"],
    ] as const
  ).map(([s, st, a]) => jx("JsonValue", "SetValue", s, ["V: JsonValue;"], [st], a)),
  // ReadFrom / WriteTo
  ...JT_OBJECT.map(([s, t]) =>
    joc("ReadFrom object", s, t, [`if Ok then ${JO_WT}`], OK_S, "JsonText"),
  ),
  ...JT_ARRAY.map(([s, t]) =>
    jx(
      "JsonText",
      "ReadFrom array",
      s,
      JA_VARS,
      [`Ok := A.ReadFrom(${al(t)});`, `if Ok then ${JA_WT}`],
      OK_S,
    ),
  ),
  ...JT_TOKEN.map(([s, t]) =>
    jx(
      "JsonText",
      "ReadFrom token",
      s,
      JA_VARS,
      [`Ok := T.ReadFrom(${al(t)});`, "if Ok then T.WriteTo(S);"],
      OK_S,
    ),
  ),
  // JsonArray
  ...(
    [
      ["text", "A.Add('v');"],
      ["integer", "A.Add(5);"],
      ["decimal 1.50", "A.Add(1.50);"],
      ["boolean", "A.Add(false);"],
      ["array value", "B.ReadFrom('[1]'); A.Add(B);"],
      ["same array into itself", "A.Add(A);"],
    ] as const
  ).map(([s, st]) => jac("Add", s, [st, JA_WT], "S")),
  ...[0, 1, 4, 5, -1].map((i) => jac("Insert", `index ${i}`, [`A.Insert(${i}, 99);`, JA_WT], "S")),
  ...[0, 3, 4, -1].map((i) => jac("Set", `index ${i}`, [`A.Set(${i}, 99);`, JA_WT], "S")),
  ...[0, 3, 4, -1].map((i) => jac("RemoveAt", `index ${i}`, [`A.RemoveAt(${i});`, JA_WT], "S")),
  ...(
    [
      ["integer 20", "20"],
      ["text x", "'x'"],
      ["missing 99", "99"],
      ["text 20", "'20'"],
      ["decimal 20.0", "20.0"],
      ["first", "10"],
    ] as const
  ).map(([s, v]) => jac("IndexOf", s, [], n9(`A.IndexOf(${v})`))),
  ...[0, 1, 3, 4, -1].map((i) =>
    jac("Get", `index ${i}`, [`Ok := A.Get(${i}, T); ${JA_GET}`], OK_S),
  ),
  jac("Count", "four items", [], n9("A.Count()")),
  jac("Count", "empty", [], n9("A.Count()"), "[]"),
  jac("Clone", "clone then change", ["B := A.Clone().AsArray(); B.Add(1);", JA_WT], "S"),
  jac("Clone", "assign then change", ["B := A; B.Add(1);", JA_WT], "S"),
  jac("Clone", "add array then change it", ["B.ReadFrom('[1]'); A.Add(B); B.Add(2);", JA_WT], "S"),
  jac("Clone", "AsToken then change", ["T := A.AsToken(); T.AsArray().Add(5);", JA_WT], "S"),
  jac(
    "SelectToken",
    "index",
    [`Ok := A.SelectToken('[1].a', T); ${JA_GET}`],
    OK_S,
    '[{"a":1},{"a":2}]',
  ),
  jac(
    "SelectToken",
    "dollar index",
    [`Ok := A.SelectToken('$[0]', T); ${JA_GET}`],
    OK_S,
    "[[1,2],[3]]",
  ),
  jac("SelectToken", "index past end", [`Ok := A.SelectToken('[5]', T); ${JA_GET}`], OK_S, "[1]"),
  jac("SelectToken", "key on array", [`Ok := A.SelectToken('a', T); ${JA_GET}`], OK_S, "[1]"),
  // TextBuilder
  tbc("Append", "once", [tbBase], TB_TEXT),
  tbc("Append", "twice", [tbBase, "TB.Append('gh');"], TB_TEXT),
  tbc("Append", "empty", [tbBase, "TB.Append('');"], TB_TEXT),
  tbc("Append", "letters", ["TB.Append('æøå');"], TB_TEXT),
  tbc(
    "Append",
    "line break char",
    ["TB.Append('a'); TB.Append(Format(CR)); TB.Append(Format(LF)); TB.Append('b');"],
    TB_TEXT,
  ),
  tbc("AppendLine", "empty", ["TB.AppendLine();"], TB_TEXT),
  tbc("AppendLine", "text", ["TB.AppendLine('x');"], TB_TEXT),
  tbc("AppendLine", "twice", ["TB.AppendLine('x'); TB.AppendLine('y');"], TB_TEXT),
  tbc(
    "AppendLine",
    "after Append",
    ["TB.Append('a'); TB.AppendLine('b'); TB.Append('c');"],
    TB_TEXT,
  ),
  tbc("AppendLine", "length", ["TB.AppendLine('x');"], n9("TB.Length()")),
  ...[0, 1, 3, 6, 7, -1].map((i) =>
    tbc("Insert", `index ${i}`, [tbBase, `TB.Insert(${i}, 'XY');`], TB_TEXT),
  ),
  tbc("Insert", "empty text", [tbBase, "TB.Insert(2, '');"], TB_TEXT),
  tbc("Replace", "one letter", [tbBase, "TB.Replace('b', 'X');"], TB_TEXT),
  tbc("Replace", "not found", [tbBase, "TB.Replace('z', 'X');"], TB_TEXT),
  tbc("Replace", "to empty", [tbBase, "TB.Replace('b', '');"], TB_TEXT),
  tbc("Replace", "empty old", [tbBase, "TB.Replace('', 'X');"], TB_TEXT),
  tbc("Replace", "all matches", ["TB.Append('abab'); TB.Replace('a', 'XX');"], TB_TEXT),
  tbc("Replace", "case differs", [tbBase, "TB.Replace('B', 'X');"], TB_TEXT),
  ...(
    [
      [0, 1],
      [1, 2],
      [2, 0],
      [5, 1],
      [6, 1],
      [-1, 1],
      [0, 9],
      [3, -1],
    ] as const
  ).map(([s, n]) =>
    tbc("Remove", `start ${s} length ${n}`, [tbBase, `TB.Remove(${s}, ${n});`], TB_TEXT),
  ),
  tbc("Length", "empty", [], n9("TB.Length()")),
  tbc("Length", "after append", [tbBase], n9("TB.Length()")),
  tbc("Length", "letters", ["TB.Append('æøå');"], n9("TB.Length()")),
  tbc("Length", "after clear", [tbBase, "TB.Clear();"], n9("TB.Length()")),
  tbc("Capacity", "empty", [], n9("TB.Capacity()")),
  tbc("Capacity", "after append", [tbBase], n9("TB.Capacity()")),
  tbc("EnsureCapacity", "100", [], n9("TB.EnsureCapacity(100)")),
  tbc("EnsureCapacity", "0", [], n9("TB.EnsureCapacity(0)")),
  tbc("EnsureCapacity", "negative", [], n9("TB.EnsureCapacity(-1)")),
  tbc("EnsureCapacity", "then Capacity", ["TB.EnsureCapacity(100);"], n9("TB.Capacity()")),
  tbc("MaxCapacity", "default", [], n9("TB.MaxCapacity()")),
  ...(
    [
      [0, 2],
      [1, 2],
      [3, 0],
      [2, 9],
      [-1, 1],
      [9, 1],
      [0, 6],
      [6, 0],
      [5, 1],
    ] as const
  ).map(([s, n]) => tbc("ToText", `start ${s} count ${n}`, [tbBase], vis(`TB.ToText(${s}, ${n})`))),
  tbc("ToText", "empty", [], vis("TB.ToText()")),
  // text functions on Danish letters
  tfc("UpperCase", "Danish lower", `UpperCase(${al(DK.slice(0, 3))})`),
  tfc("UpperCase", "mixed", "UpperCase('Blåbærgrød')"),
  tfc("UpperCase", "e acute", "UpperCase('é')"),
  tfc("UpperCase", "y diaeresis", "UpperCase('ÿ')"),
  tfc("LowerCase", "Danish upper", `LowerCase(${al(DK.slice(3))})`),
  tfc("LowerCase", "A ring first", "LowerCase('Ålborg')"),
  tfc("LowerCase", "E acute", "LowerCase('É')"),
  tfc("ToUpper", "Danish lower", "S.ToUpper()", ["S: Text;"], sIs(DK.slice(0, 3))),
  tfc("ToLower", "Danish upper", "S.ToLower()", ["S: Text;"], sIs(DK.slice(3))),
  tfc("StrPos", "A ring found", "StrPos('Blåbær', 'å')", [], [], false),
  tfc("StrPos", "ae found", "StrPos('Blåbær', 'æ')", [], [], false),
  tfc("StrPos", "case differs", "StrPos('æøå', 'Å')", [], [], false),
  tfc("StrPos", "aa vs a ring", "StrPos('Århus', 'aa')", [], [], false),
  tfc("StrPos", "ae vs ae letter", "StrPos('æ', 'ae')", [], [], false),
  tfc("IncStr", "a ring nine", "IncStr('å9')"),
  tfc("IncStr", "ae 99", "IncStr('æ99')"),
  tfc("IncStr", "letter only", "IncStr('ø')"),
  tfc("IncStr", "digit then letter", "IncStr('1å')"),
  tfc("PadStr", "pad", "PadStr('æøå', 6)"),
  tfc("PadStr", "pad with letter", "PadStr('æøå', 6, 'ø')"),
  tfc("PadStr", "cut", "PadStr('æøå', 2)"),
  tfc("PadStr", "two letter filler", "PadStr('æøå', 6, 'åæ')"),
  tfc("ConvertStr", "to ASCII", "ConvertStr('bærgrød', 'æø', 'ae')"),
  tfc("ConvertStr", "capitals", "ConvertStr('ÆØÅ', 'ÆØÅ', 'AOA')"),
  tfc("ConvertStr", "to letter", "ConvertStr('aeoeaa', 'a', 'å')"),
  tfc("ConvertStr", "case differs", "ConvertStr('æ', 'Æ', 'x')"),
  ...["<", ">", "="].map((w) => tfc("DelChr", `where ${w} ae`, `DelChr('ææxææ', '${w}', 'æ')`)),
  tfc("DelChr", "several letters", "DelChr('åæøåæø', '=', 'æå')"),
  tfc("DelChr", "case differs", "DelChr('Ææ', '=', 'æ')"),
  tfc("SelectStr", "second", "SelectStr(2, 'æ,ø,å')"),
  tfc("SelectStr", "third", "SelectStr(3, 'æ,ø,å')"),
  tfc("SelectStr", "long first", "SelectStr(1, 'æøå,ab')"),
  tfc("SelectStr", "no comma", "SelectStr(2, 'æ;ø')"),
  tfc("CopyStr", "middle", "CopyStr('æøåÆØÅ', 2, 3)"),
  tfc("CopyStr", "to end", "CopyStr('æøåÆØÅ', 5)"),
  tfc("CopyStr", "last", "CopyStr('æøåÆØÅ', 6, 1)"),
  tfc("CopyStr", "past end", "CopyStr('æøåÆØÅ', 7)"),
  tfc("StrLen", "Danish", "StrLen('æøå')", [], [], false),
  tfc("StrLen", "Japanese", "StrLen('日本語')", [], [], false),
  tfc("StrLen", "emoji", "StrLen('😀')", [], [], false),
  tfc("StrLen", "e plus combining accent", "StrLen('é')", [], [], false),
  tfc("StrLen", "e acute", "StrLen('é')", [], [], false),
  tfc("Text[5]", "StrLen fits", "StrLen(C)", ["C: Text[5];"], ["C := 'æøåÆØ';"], false),
  tfc("Text[5]", "MaxStrLen", "MaxStrLen(C)", ["C: Text[5];"], ["C := 'æø';"], false),
  tfc("Text[5]", "too long", "StrLen(C)", ["C: Text[5];"], ["C := 'æøåÆØÅ';"], false),
  tfc("Code[5]", "StrLen fits", "StrLen(C)", ["C: Code[5];"], ["C := 'æøå';"], false),
  tfc("Code[5]", "assigned value", "C", ["C: Code[5];"], ["C := 'æøå';"]),
  tfc("Code[5]", "MaxStrLen", "MaxStrLen(C)", ["C: Code[5];"], ["C := 'æ';"], false),
  tfc("Code[5]", "too long", "C", ["C: Code[5];"], ["C := 'æøåÆØÅ';"]),
  tfc("Code[5]", "lower e acute", "C", ["C: Code[5];"], ["C := 'é';"]),
  tfc("Contains", "letter found", "S.Contains('å')", ["S: Text;"], sIs("Blåbærgrød"), false),
  tfc("Contains", "capital differs", "S.Contains('Å')", ["S: Text;"], sIs("Blåbærgrød"), false),
  tfc("StartsWith", "capital", "S.StartsWith('Æ')", ["S: Text;"], sIs("æøå"), false),
  tfc("StartsWith", "same case", "S.StartsWith('æ')", ["S: Text;"], sIs("æøå"), false),
  tfc("EndsWith", "capital", "S.EndsWith('Å')", ["S: Text;"], sIs("æøå"), false),
  tfc("EndsWith", "same case", "S.EndsWith('å')", ["S: Text;"], sIs("æøå"), false),
  tfc("IndexOf", "o slash", "S.IndexOf('ø')", ["S: Text;"], sIs("Blåbærgrød"), false),
  tfc("IndexOf", "capital", "S.IndexOf('Ø')", ["S: Text;"], sIs("Blåbærgrød"), false),
  tfc("LastIndexOf", "o slash", "S.LastIndexOf('ø')", ["S: Text;"], sIs("grødgrød"), false),
  tfc("LastIndexOf", "not found", "S.LastIndexOf('x')", ["S: Text;"], sIs("grødgrød"), false),
  tfc("Split", "on a ring count", "S.Split('å').Count()", ["S: Text;"], sIs("åaåbå"), false),
  tfc("Split", "on ae first", "S.Split('æ').Get(1)", ["S: Text;"], sIs("xæyæz")),
  tfc("Trim", "no-break space", "S.Trim()", ["S: Text;"], sIs(" æ ")),
  tfc("PadLeft", "letter filler", "S.PadLeft(5, 'å')", ["S: Text;"], sIs("æ")),
  tfc("Replace", "ae letter", "S.Replace('æ', 'ae')", ["S: Text;"], sIs("bærgrød")),
  tfc("Replace", "capital differs", "S.Replace('Æ', 'ae')", ["S: Text;"], sIs("bærgrød")),
  tfc("Substring", "middle", "S.Substring(2, 3)", ["S: Text;"], sIs(DK)),
  // text comparison
  ...TC_PAIRS.flatMap(([s, a, b]) => TC_OPS.map(([m, op]) => tcCell(m, s, a, b, `X ${op} Y`))),
  ...(
    [
      ["Code vs Text same letters", "abc", "abc"],
      ["Code vs Text upper", "abc", "ABC"],
      ["Code ae letter vs capital", "æ", "Æ"],
      ["Code a ring vs aa", "å", "AA"],
    ] as const
  ).map(([s, a, b]) =>
    jx(
      "TextCompare",
      "Code equals Text",
      s,
      ["Cd: Code[10];", "Tx: Text;"],
      [`Cd := ${al(a)};`, `Tx := ${al(b)};`],
      n9("Cd = Tx"),
    ),
  ),
  ...(
    [
      ["Code less Text", "<"],
      ["Code greater Text", ">"],
    ] as const
  ).map(([m, op]) =>
    jx(
      "TextCompare",
      m,
      "ae letter vs z",
      ["Cd: Code[10];", "Tx: Text;"],
      ["Cd := 'æ';", "Tx := 'z';"],
      n9(`Cd ${op} Tx`),
    ),
  ),
  ...(
    [
      ["ae letter", "æ", "Æ"],
      ["e acute", "é", "É"],
      ["a ring vs aa", "å", "AA"],
    ] as const
  ).map(([s, a, b]) => tcCell("lowercased equal", s, a, b, "X.ToLower() = Y.ToLower()")),
  tcCell("ordered", "a before B", "a", "B", "X < Y"),
];

export const JSON_TEXT: Family = {
  name: "json-text",
  bcMeasured: { ...BC2_LINUX, task: "PR-87" },
  issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues",
  known: [],
  support: "",
  handles: {},
  cells: JSON_TEXT_CELLS,
  // as dates-formulas: no table write, but the option is the family's from the start
  testPermissions: "Disabled",
};

/**
 * PR-191: the XML refusal texts DO's y2 window closed on, each driven by an invented cell (no corpus source text). A
 * non-SingleInstance wrapper codeunit (51000) holds a global XmlNode; the cells call it through 2 to 4 procedures. The deep
 * cells (depth 6, two codeunits) bind a manual subscriber and set a SingleInstance codeunit first. Cell i is codeunit
 * BASE_ID + 1 + i (51001 to 51021); the support codeunits are 51000 and 51022 to 51025 (`extraIds`).
 * Amendment 1 MED-3: `WriteTo(OutStream)` on an unassigned XmlNode fails with an engine error (no refusal), so it has no cell.
 */
const Y2_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const y2 = (method: string, call: string, vars: string[] = [], setup: string[] = []): Cell =>
  t9("XmlCell", method, "y2", call, {
    vars: ['W: Codeunit "Y2 Xml Node";', ...vars],
    setup,
  });
const y2Name = (method: string, name: string): Cell => y2(method, `W.CreateNamed(${name});`);
const Y2_DEEP_VARS = [
  'Chain: Codeunit "Y2 Chain";',
  'Sub: Codeunit "Y2 Subscriber";',
  'Single: Codeunit "Y2 Single";',
];
// the SingleInstance global and the binding, then a real blob row written through an OutStream, then a Commit (DO's deep tests)
const Y2_DEEP_SETUP = [
  "Single.SetValue('x');",
  "BindSubscription(Sub);",
  "W.WriteBlob();",
  "Commit();",
];
export const Y2_XML: Family = {
  name: "y2-xml",
  issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/7924",
  known: [],
  extraIds: 4,
  support: `codeunit 51000 "Y2 Xml Node"
{
    var
        Node: XmlNode;

    procedure Init()
    var
        Root: XmlElement;
    begin
        Root := XmlElement.Create('root');
        Root.Add(XmlElement.Create('child'));
        Node := Root.AsXmlNode();
    end;

    procedure SetNode(var N: XmlNode)
    begin
        Node := N;
    end;

    procedure UnassignedAfterChildren()
    begin
        UnassignedAfterChildrenInner();
    end;

    local procedure UnassignedAfterChildrenInner()
    var
        Root: XmlElement;
        Children: XmlNodeList;
        Unset: XmlNode;
        B: Boolean;
    begin
        Root := Node.AsXmlElement();
        Children := Root.GetChildNodes();
        B := Unset.IsXmlText();
    end;

    procedure CopyUnassignedInto(Target: Codeunit "Y2 Xml Node")
    var
        Unset: XmlNode;
    begin
        Target.SetNode(Unset);
        Target.UseNode();
    end;

    procedure UseNode()
    var
        B: Boolean;
    begin
        B := Node.IsXmlText();
    end;

    // M36794/5's shape: the target is passed by var and the setter is never called, so its global stays unset
    procedure SkipSetter(var Target: Codeunit "Y2 Xml Node")
    begin
        // nothing touches Target or any XML value: the first refusing statement is the caller's Target.UseNode()
    end;

    procedure SetOnlyInto(Target: Codeunit "Y2 Xml Node")
    var
        Unset: XmlNode;
    begin
        Target.SetNode(Unset);
    end;

    procedure Deep6Noop()
    begin
    end;

    // the deep setup's state, read inside the same test (the DeepSetupOnly control)
    procedure AssertDeepState(Single: Codeunit "Y2 Single")
    var
        Row: Record "Y2 Blob Row";
        Hits: Integer;
    begin
        Hits := Single.TakeHits();
        if Hits <> 1 then
            Error('subscriber ran %1 times, expected 1', Hits);
        if Single.GetValue() <> 'x' then
            Error('Y2 Single value is [%1], expected [x]', Single.GetValue());
        if not Row.Get('B1') then
            Error('blob row B1 is missing');
        Row.CalcFields(Blob);
        if not Row.Blob.HasValue() then
            Error('blob row B1 has an empty blob');
    end;

    procedure MultiContentWithUnassigned()
    begin
        MultiContentInner();
    end;

    local procedure MultiContentInner()
    var
        Root: XmlElement;
        Unset: XmlNode;
    begin
        Root := XmlElement.Create('root');
        Root.Add(XmlText.Create('first'), Unset);
    end;

    procedure WriteBlob()
    var
        Row: Record "Y2 Blob Row";
        OutS: OutStream;
    begin
        Row.Init();
        Row."Code" := 'B1';
        Row.Blob.CreateOutStream(OutS);
        OutS.WriteText('payload');
        Row.Insert();
    end;

    procedure SetAttributeOnUnassigned()
    begin
        SetAttributeInner();
    end;

    local procedure SetAttributeInner()
    var
        E: XmlElement;
    begin
        E.SetAttribute('a', '', 'b');
    end;

    procedure HasAttributesOnUnassigned()
    begin
        HasAttributesInner();
    end;

    local procedure HasAttributesInner()
    var
        E: XmlElement;
        B: Boolean;
    begin
        B := E.HasAttributes();
    end;

    procedure AddUnassignedToDocument()
    begin
        AddUnassignedInner();
    end;

    local procedure AddUnassignedInner()
    var
        Doc: XmlDocument;
        Unset: XmlNode;
    begin
        Doc := XmlDocument.Create();
        Doc.Add(Unset);
    end;

    procedure GetFromUnassignedCollection()
    begin
        GetFromCollectionInner();
    end;

    local procedure GetFromCollectionInner()
    var
        Coll: XmlAttributeCollection;
        Attr: XmlAttribute;
        B: Boolean;
    begin
        B := Coll.Get('a', Attr);
    end;

    procedure CreateNamed(Name: Text)
    begin
        CreateNamedInner(Name);
    end;

    local procedure CreateNamedInner(Name: Text)
    var
        E: XmlElement;
    begin
        E := XmlElement.Create(Name);
    end;

    procedure AlphabetName(Len: Integer): Text
    var
        Alphabet: Text;
        R: Text;
        i: Integer;
    begin
        Alphabet := '${Y2_ALPHABET}';
        for i := 0 to Len - 1 do
            R += CopyStr(Alphabet, (i mod StrLen(Alphabet)) + 1, 1);
        exit(R);
    end;

    procedure Deep6AddUnassigned()
    begin
        AddUnassignedInner();
    end;

    procedure Deep6CreateNamed(Name: Text)
    begin
        CreateNamedInner(Name);
    end;
}

codeunit 51022 "Y2 Chain"
{
    procedure RaiseProbe()
    begin
        OnY2Step();
    end;

    procedure ContentDeep(W: Codeunit "Y2 Xml Node")
    begin
        ContentStep2(W);
    end;

    local procedure ContentStep2(W: Codeunit "Y2 Xml Node")
    begin
        OnY2Step();
        ContentStep3(W);
    end;

    local procedure ContentStep3(W: Codeunit "Y2 Xml Node")
    begin
        ContentStep4(W);
    end;

    local procedure ContentStep4(W: Codeunit "Y2 Xml Node")
    begin
        W.Deep6AddUnassigned();
    end;

    procedure NoopDeep(W: Codeunit "Y2 Xml Node")
    begin
        NoopStep2(W);
    end;

    local procedure NoopStep2(W: Codeunit "Y2 Xml Node")
    begin
        OnY2Step();
        NoopStep3(W);
    end;

    local procedure NoopStep3(W: Codeunit "Y2 Xml Node")
    begin
        NoopStep4(W);
    end;

    local procedure NoopStep4(W: Codeunit "Y2 Xml Node")
    begin
        W.Deep6Noop();
    end;

    procedure NameDeep(W: Codeunit "Y2 Xml Node"; Name: Text)
    begin
        NameStep2(W, Name);
    end;

    local procedure NameStep2(W: Codeunit "Y2 Xml Node"; Name: Text)
    begin
        OnY2Step();
        NameStep3(W, Name);
    end;

    local procedure NameStep3(W: Codeunit "Y2 Xml Node"; Name: Text)
    begin
        NameStep4(W, Name);
    end;

    local procedure NameStep4(W: Codeunit "Y2 Xml Node"; Name: Text)
    begin
        W.Deep6CreateNamed(Name);
    end;

    [IntegrationEvent(false, false)]
    local procedure OnY2Step()
    begin
    end;
}

codeunit 51023 "Y2 Subscriber"
{
    EventSubscriberInstance = Manual;

    [EventSubscriber(ObjectType::Codeunit, Codeunit::"Y2 Chain", 'OnY2Step', '', false, false)]
    local procedure HandleStep()
    var
        Single: Codeunit "Y2 Single";
    begin
        Single.AddHit();
    end;
}

codeunit 51024 "Y2 Single"
{
    SingleInstance = true;

    var
        Value: Text;
        Hits: Integer;
        Left: Codeunit "Y2 Subscriber";

    procedure SetValue(V: Text)
    begin
        Value := V;
    end;

    procedure GetValue(): Text
    begin
        exit(Value);
    end;

    procedure AddHit()
    begin
        Hits += 1;
    end;

    procedure TakeHits(): Integer
    var
        R: Integer;
    begin
        R := Hits;
        Hits := 0;
        exit(R);
    end;

    // a binding that outlives the test that made it (the sensitivity smoke)
    procedure BindAndLeave()
    begin
        BindSubscription(Left);
    end;
}

table 51000 "Y2 Blob Row"
{
    fields
    {
        field(1; "Code"; Code[20]) { }
        field(2; Blob; Blob) { }
    }
    keys { key(PK; "Code") { Clustered = true; } }
}

// the census readers (Family.readers): each answer is folded into the observation the census compares
codeunit 51025 "Y2 Probe"
{
    procedure EventRan(): Text
    var
        Chain: Codeunit "Y2 Chain";
        Single: Codeunit "Y2 Single";
        Dummy: Integer;
    begin
        Dummy := Single.TakeHits();
        Chain.RaiseProbe();
        exit(Format(Single.TakeHits()));
    end;

    procedure SingleValue(): Text
    var
        Single: Codeunit "Y2 Single";
    begin
        exit(Single.GetValue());
    end;

    procedure XmlText(): Text
    var
        Doc: XmlDocument;
        Root: XmlElement;
        Nodes: XmlNodeList;
        T: Text;
    begin
        if not XmlDocument.ReadFrom('<r a="1"><c>x</c><c>y</c></r>', Doc) then
            exit('readfail');
        if not Doc.GetRoot(Root) then
            exit('noroot');
        Root.SetAttribute('b', '2');
        if not Root.SelectNodes('c', Nodes) then
            exit('noselect');
        Doc.WriteTo(T);
        exit(T + ' n=' + Format(Nodes.Count()));
    end;
}
`,
  readers: [
    { name: "y2event", vars: ['Y2P1: Codeunit "Y2 Probe";'], expr: "Y2P1.EventRan()" },
    { name: "y2single", vars: ['Y2P2: Codeunit "Y2 Probe";'], expr: "Y2P2.SingleValue()" },
    { name: "y2xml", vars: ['Y2P3: Codeunit "Y2 Probe";'], expr: "Y2P3.XmlText()" },
  ],
  handles: {},
  cells: [
    y2("UnassignedNodeAfterChildren", "W.UnassignedAfterChildren();", [], ["W.Init();"]),
    y2(
      "UnassignedNodeByVar",
      "W2.UseNode();",
      ['W2: Codeunit "Y2 Xml Node";'],
      ["W.Init();", "W.SkipSetter(W2);"],
    ),
    y2(
      "UnassignedNodeByValue",
      "W.CopyUnassignedInto(W2);",
      ['W2: Codeunit "Y2 Xml Node";'],
      ["W.Init();", "W2.Init();"],
    ),
    y2("UnassignedElementSetAttr", "W.SetAttributeOnUnassigned();"),
    y2("UnassignedElementHasAttrs", "W.HasAttributesOnUnassigned();"),
    y2("NodeAsContent", "W.AddUnassignedToDocument();"),
    y2("AttrCollectionGet", "W.GetFromUnassignedCollection();"),
    y2Name("Name1Plus", "'+'"),
    y2Name("NameDigitStart", "'1abc'"),
    y2Name("NameImageJpeg", "'image/jpeg'"),
    y2Name("NamePdf", "'application/pdf'"),
    y2Name("Name16Eq", "W.AlphabetName(15) + '='"),
    y2Name("Name76", "W.AlphabetName(75) + '='"),
    y2Name("Name1336", "W.AlphabetName(1336)"),
    y2Name("Name2000", "W.AlphabetName(2000)"),
    y2("NodeAsSecondContent", "W.MultiContentWithUnassigned();"),
    y2("DeepNodeAsContent", "Chain.ContentDeep(W);", Y2_DEEP_VARS, Y2_DEEP_SETUP),
    y2("DeepName76", "Chain.NameDeep(W, W.AlphabetName(75) + '=');", Y2_DEEP_VARS, Y2_DEEP_SETUP),
    // controls (passing; the census ignores them): where each XmlNode cell refuses
    y2("CtlByVarSetterOnly", "W.SkipSetter(W2);", ['W2: Codeunit "Y2 Xml Node";'], ["W.Init();"]),
    y2(
      "CtlByValueSetOnly",
      "W.SetOnlyInto(W2);",
      ['W2: Codeunit "Y2 Xml Node";'],
      ["W.Init();", "W2.Init();"],
    ),
    y2("CtlDeepSetupOnly", "W.AssertDeepState(Single);", Y2_DEEP_VARS, [
      ...Y2_DEEP_SETUP,
      "Single.TakeHits();",
      "Chain.NoopDeep(W);",
    ]),
  ],
};

/**
 * PR-195: the collation refusal DO's y2 window closed on (`ordering of the character U+516C (no collation weight)`), driven by
 * an invented cell (no corpus source text). `IsPlain` is written in the shape the mutant has: `Ch >= 'A'` turned into
 * `Ch >= ''`, so a Char compare becomes a Text compare. Depth 3: test -> Derive -> Clean -> IsPlain. Cell i is codeunit
 * BASE_ID + 1 + i (51001 to 51007); the support codeunits are 51000 and 51008 to 51009 (`extraIds`).
 */
const y2c = (method: string, code: string, setup: string[] = [], vars: string[] = []): Cell =>
  t9("Collation", method, "y2c", "W.SetOverride(7); Result := W.Derive(T);", {
    vars: ['W: Codeunit "Y2C Derive";', "Ch: Char;", "T: Text;", "Result: Text;", ...vars],
    setup: [`Ch := ${code};`, "T := Format(Ch) + 'AB';", ...setup],
  });
const Y2C_ROW = ['Row: Record "Y2C Row";'];
const Y2C_ROW_SETUP = ["Row.Init();", "Row.Code := 'R1';", "Row.Insert();"];
const Y2C_SINGLE = ['Single: Codeunit "Y2C Single";'];
const Y2C_SINGLE_SETUP = ["Single.SetValue('x');"];
export const Y2_COLLATION: Family = {
  name: "y2-collation",
  issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/8203",
  known: [],
  extraIds: 2,
  testPermissions: "Disabled",
  support: `codeunit 51000 "Y2C Derive"
{
    SingleInstance = true;

    var
        Override: Integer;

    procedure SetOverride(N: Integer)
    begin
        Override := N;
    end;

    procedure GetOverride(): Integer
    begin
        exit(Override);
    end;

    procedure Derive(Name: Text): Text
    begin
        exit(Clean(Name));
    end;

    local procedure Clean(Value: Text): Text
    var
        Result: TextBuilder;
        Ch: Char;
        i: Integer;
    begin
        Value := UpperCase(Value);
        for i := 1 to StrLen(Value) do begin
            Ch := Value[i];
            if IsPlain(Ch) then
                Result.Append(Format(Ch))
            else
                Result.Append('-');
        end;
        exit(Result.ToText());
    end;

    local procedure IsPlain(Ch: Char): Boolean
    begin
        if (Ch <= '9') and (Ch >= '0') then
            exit(true);
        exit((Ch >= '') and (Ch <= 'Z'));
    end;
}

codeunit 51008 "Y2C Single"
{
    SingleInstance = true;

    var
        Value: Text;

    procedure SetValue(V: Text)
    begin
        Value := V;
    end;

    procedure GetValue(): Text
    begin
        exit(Value);
    end;
}

codeunit 51009 "Y2C Probe"
{
    procedure SingleValue(): Text
    var
        Single: Codeunit "Y2C Single";
    begin
        exit(Single.GetValue());
    end;

    // PR-195 build review MED-2: the rows the "after an insert" cells write, so a row that outlived a refusal shows.
    procedure RowCount(): Text
    var
        Row: Record "Y2C Row";
    begin
        exit(Format(Row.Count()));
    end;

    procedure OverrideValue(): Text
    var
        D: Codeunit "Y2C Derive";
    begin
        exit(Format(D.GetOverride()));
    end;

    // text al-runner already orders: reported, so a change in it shows in the census
    procedure OrderText(): Text
    var
        Row: Record "Y2C Order Row" temporary;
        Acute: Text;
        Tilde: Text;
        R: Text;
    begin
        Acute := 'é';
        Tilde := '~';
        R := Format(Acute > 'Z') + Format(Acute < 'a') + Format(Acute > 'z') + Format(Acute < 'z');
        R += '|' + Format(Tilde > 'a') + Format(Tilde < 'a') + Format(Tilde > 'Z') + Format(Tilde < 'Z');
        Row.Code := 'Z';
        Row.Insert();
        Row.Code := 'É';
        Row.Insert();
        R += '|';
        if Row.FindSet() then
            repeat
                R += Row.Code + ',';
            until Row.Next() = 0;
        exit(R);
    end;
}

table 51000 "Y2C Row"
{
    fields
    {
        field(1; "Code"; Code[20]) { }
    }
    keys { key(PK; "Code") { Clustered = true; } }
}

table 51001 "Y2C Order Row"
{
    fields
    {
        field(1; "Code"; Code[20]) { }
    }
    keys { key(PK; "Code") { Clustered = true; } }
}
`,
  readers: [
    { name: "y2single", vars: ['Y2P1: Codeunit "Y2C Probe";'], expr: "Y2P1.SingleValue()" },
    { name: "y2cover", vars: ['Y2P2: Codeunit "Y2C Probe";'], expr: "Y2P2.OverrideValue()" },
    { name: "y2order", vars: ['Y2P3: Codeunit "Y2C Probe";'], expr: "Y2P3.OrderText()" },
    { name: "y2rows", vars: ['Y2P4: Codeunit "Y2C Probe";'], expr: "Y2P4.RowCount()" },
  ],
  handles: {},
  cells: [
    y2c("CjkPlain", "20844"),
    y2c("CyrillicPlain", "1050"),
    y2c("CjkAfterInsert", "20844", Y2C_ROW_SETUP, Y2C_ROW),
    y2c("CyrillicAfterInsert", "1050", Y2C_ROW_SETUP, Y2C_ROW),
    y2c("CjkAfterSingle", "20844", Y2C_SINGLE_SETUP, Y2C_SINGLE),
    y2c("CyrillicAfterSingle", "1050", Y2C_SINGLE_SETUP, Y2C_SINGLE),
    // control (passing; the census ignores it): ASCII only, so no collation weight is needed. The expected text follows the
    // AL above: UpperCase, then every character kept. The mutated shape compares as Text, and ' ' >= '' and ' ' <= 'Z' hold,
    // so the space is kept too (measured on al-runner). It errors only on a mismatch.
    t9(
      "Collation",
      "CtlAscii",
      "y2c",
      "Result := W.Derive('ABC 12'); if Result <> 'ABC 12' then Error('Derive gave [%1], expected [ABC 12]', Result);",
      { vars: ['W: Codeunit "Y2C Derive";', "Result: Text;"] },
    ),
  ],
};

/**
 * PR-373: #8094's family, the largest open coherent one after families 1-22 under R1036's count over c3 and c3off
 * (main-bf3a3e863; 20 standing sightings of "Format of a value (standard format N) while CurrReport.FormatRegion is <x> is not
 * pinned"). A document report sets `CurrReport.Language` and `CurrReport.FormatRegion`, then formats a value. Here an invented
 * report (51000) does that in its data item's OnAfterGetRecord and hands the text to a SingleInstance holder (codeunit 51000).
 * The cell runs the report with `SaveAs` (Xml, the dataset only: no layout) and reports the text with `Error('V:[...]')`, so
 * every cell is expected to FAIL with its answer. Cell i is codeunit BASE_ID + 1 + i; the support objects all have id 51000.
 */
const FR_REGIONS: readonly (readonly [string, number])[] = [
  ["en-GB", 2057],
  ["de-DE", 1031],
  ["fr-FR", 1036],
  ["da-DK", 1030],
  ["en-US", 1033],
];
const FR_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];
/** The report's `Kind` values (its `Compute` case) with the cell's method name. */
const FR_KINDS: readonly (readonly [number, string])[] = [
  [0, "Date std0"],
  [10, "Decimal neg"],
  [11, "Decimal big"],
  [20, "Enum caption"],
  [30, "DateTime"],
  [31, "Time"],
  [40, "Date picture"],
];
const frCell = (
  state: string,
  lang: number,
  region: string,
  kind: number,
  method: string,
  month = 1,
): Cell => ({
  type: "Region",
  method,
  state,
  vars: [
    'Rep: Report "FR Report";',
    'Buf: Record "FR Buf";',
    "OS: OutStream;",
    'Holder: Codeunit "FR Holder";',
  ],
  setup: [
    "Buf.Data.CreateOutStream(OS);",
    `Rep.SetCase(${lang}, '${region}', ${region === "" ? "false" : "true"}, ${kind}, DMY2Date(17, ${month}, 2026));`,
    "Rep.SaveAs('', ReportFormat::Xml, OS);",
  ],
  // ponytail: the SingleInstance holder is not cleared before the report runs, so a report that never fires OnAfterGetRecord
  // would report the previous cell's text. Not seen on bc4 or main-bf3a3e863 (every answer matches its own month and kind).
  // Add `Holder.Put('');` first when the cells are next re-measured on both sides (it changes the BC-check app).
  call: "Error('V:[%1]', Holder.Get());",
  // without the report language, month names and captions follow the session's language
  ...(lang === 0 ? { depends: "locale" as const } : {}),
});
const frSet = (state: string, lang: number, region: string): Cell[] => [
  ...FR_MONTHS.map((m, i) => frCell(state, lang, region, 4, `Date f4 ${m}`, i + 1)),
  ...FR_KINDS.map(([k, m]) => frCell(state, lang, region, k, m)),
];
export const FORMAT_REGION: Family = {
  name: "format-region",
  // PR-417: every cell reads region or language data; #8861 and #8862 (da-DK, fr-FR) came from these cells and were Linux ICU
  // data, which Windows BC (NLS) does not share
  bcMeasured: { ...BC4_LINUX, task: "PR-373" },
  cultureData: "all",
  issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/8094",
  // the two texts #8094 itself quotes; a class is matched whole, so every other region's text stays NEW
  known: [
    "Format of a value (standard format 4) while CurrReport.FormatRegion is 'en-GB' is not pinned (docs/probes-needed.md)",
    "Format of a value (standard format 0) while CurrReport.FormatRegion is 'de-DE' is not pinned (docs/probes-needed.md)",
  ],
  testPermissions: "Disabled",
  support: `enum 51000 "FR Kind"
{
    value(0; First) { Caption = 'First Value'; }
    value(1; Second) { Caption = 'Second Value'; }
}

table 51000 "FR Buf"
{
    fields
    {
        field(1; Id; Integer) { }
        field(2; Data; Blob) { }
    }
    keys { key(PK; Id) { Clustered = true; } }
}

codeunit 51000 "FR Holder"
{
    SingleInstance = true;

    var
        Value: Text;

    procedure Put(V: Text)
    begin
        Value := V;
    end;

    procedure Get(): Text
    begin
        exit(Value);
    end;
}

report 51000 "FR Report"
{
    UsageCategory = None;

    dataset
    {
        dataitem(Row; Integer)
        {
            DataItemTableView = where(Number = const(1));

            column(Answer; Answer) { }

            trigger OnAfterGetRecord()
            var
                Holder: Codeunit "FR Holder";
            begin
                if Lang <> 0 then
                    CurrReport.Language := Lang;
                if SetRegion then
                    CurrReport.FormatRegion := Region;
                Answer := Compute();
                Holder.Put(Answer);
            end;
        }
    }

    var
        Lang: Integer;
        Region: Text[80];
        SetRegion: Boolean;
        Kind: Integer;
        D: Date;
        Answer: Text;

    procedure SetCase(NewLang: Integer; NewRegion: Text[80]; NewSetRegion: Boolean; NewKind: Integer; NewDate: Date)
    begin
        Lang := NewLang;
        Region := NewRegion;
        SetRegion := NewSetRegion;
        Kind := NewKind;
        D := NewDate;
    end;

    local procedure Compute(): Text
    var
        E: Enum "FR Kind";
    begin
        case Kind of
            0:
                exit(Format(D));
            4:
                exit(Format(D, 0, 4));
            10:
                exit(Format(-1234.5));
            11:
                exit(Format(1234567.891));
            20:
                begin
                    E := E::Second;
                    exit(Format(E));
                end;
            30:
                exit(Format(CreateDateTime(D, 133015T)));
            31:
                exit(Format(133015T));
            40:
                exit(Format(D, 0, '<Day,2>. <Month Text> <Year4>'));
        end;
        Error('FR Report: no kind %1', Kind);
    end;
}
`,
  handles: {},
  cells: [
    ...FR_REGIONS.flatMap(([r, lang]) => [
      ...frSet(`${r} lang`, lang, r),
      ...frSet(`${r} only`, 0, r),
    ]),
    // control: no language and no region set, so the session's own formats
    ...frSet("none", 0, ""),
  ],
};

/**
 * PR-374: #8219's family, the largest open coherent one after families 1-23 under R1036's count over c3 and c3off
 * (main-bf3a3e863): "conversion of Boolean false to BigInteger" (6) and "conversion of Code <x> to BigInteger" (2), met where
 * RecordRef code hands a FieldRef a value of another type. Each cell opens table 51000 through a RecordRef, takes one field,
 * gives it one typed value through one FieldRef method, and reports what the field then holds: the filter after SetRange or
 * SetFilter, the formatted value after `Value :=` or Validate. No row is written. Cell i is codeunit BASE_ID + 1 + i.
 */
const FC_FIELDS: readonly (readonly [string, number])[] = [
  ["BigInteger", 2],
  ["Integer", 3],
  ["Decimal", 4],
  ["Code", 5],
  ["Text", 6],
  ["Date", 7],
  ["Boolean", 8],
  ["Option", 9],
  ["Guid", 10],
];
/** The value's name, its AL declaration and the statement that sets it. */
const FC_VALUES: readonly (readonly [string, string, string])[] = [
  ["Boolean false", "Boolean", "V := false;"],
  ["Code ABC", "Code[20]", "V := 'ABC';"],
  ["Code 123", "Code[20]", "V := '123';"],
  ["Text XY", "Text[30]", "V := 'XY';"],
  ["Integer 5", "Integer", "V := 5;"],
  ["BigInteger 5", "BigInteger", "V := 5L;"],
  ["Decimal 1.5", "Decimal", "V := 1.5;"],
  ["Date", "Date", "V := DMY2Date(17, 1, 2026);"],
];
/** The method, the statement under test and the read-back that becomes the answer. */
const FC_METHODS: readonly (readonly [string, string, string])[] = [
  ["SetRange", "FR.SetRange(V);", "FR.GetFilter()"],
  ["SetFilter", "FR.SetFilter('%1', V);", "FR.GetFilter()"],
  ["Value", "FR.Value := V;", "Format(FR.Value, 0, 9)"],
  ["Validate", "FR.Validate(V);", "Format(FR.Value, 0, 9)"],
];
export const FIELDREF_CONVERT: Family = {
  name: "fieldref-convert",
  bcMeasured: { ...BC4_LINUX, task: "PR-374" },
  issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/8219",
  known: ["conversion of Boolean false to BigInteger"],
  testPermissions: "Disabled",
  support: `table 51000 "FC Row"
{
    fields
    {
        field(1; "Key"; Integer) { }
        field(2; BigInt; BigInteger) { }
        field(3; Int; Integer) { }
        field(4; Dec; Decimal) { }
        field(5; Cod; Code[20]) { }
        field(6; Txt; Text[50]) { }
        field(7; Dat; Date) { }
        field(8; Bool; Boolean) { }
        field(9; Opt; Option) { OptionMembers = A,B,C; }
        field(10; Gid; Guid) { }
    }
    keys { key(PK; "Key") { Clustered = true; } }
}
`,
  handles: {},
  cells: FC_FIELDS.flatMap(([field, no]) =>
    FC_VALUES.flatMap(([value, decl, set]) =>
      FC_METHODS.map(([method, call, read]) => ({
        type: `FC ${field}`,
        method,
        state: value,
        vars: ["RecRef: RecordRef;", "FR: FieldRef;", `V: ${decl};`],
        setup: ["RecRef.Open(51000);", `FR := RecRef.Field(${no});`, set],
        call: `${call} Error('V:[%1]', ${read});`,
      })),
    ),
  ),
};

/**
 * PR-374: the refusal PR-373 found (19 cells): "CurrReport.FormatRegion := '<x>' in a report not started by Run (its formats and
 * dataset in that region are not built)", and its sibling "after CurrReport.Language := N in a report not started by Run".
 * al-runner pins a few (language, region) pairs in a report run by SaveAs and refuses the rest. Here each cell is one pair: an
 * invented report sets `CurrReport.Language`, then `CurrReport.FormatRegion`, in OnAfterGetRecord, and formats a long date, an
 * amount, a short date and a time in one text. The holder is cleared before each run (PR-373's review), so a run that never
 * fires the trigger answers `[]`, never the previous cell's text. Cell i is codeunit BASE_ID + 1 + i; support objects at 51000.
 */
const LR_LANGUAGES = [1030, 1031, 1033, 1034, 1036, 1040, 1043, 1044, 1053, 2057, 3084];
const LR_REGIONS = [
  "da-DK",
  "de-DE",
  "en-US",
  "es-ES",
  "fr-FR",
  "it-IT",
  "nl-NL",
  "nb-NO",
  "sv-SE",
  "en-GB",
  "fr-CA",
  "de-CH",
];
const lrCell = (lang: number, region: string): Cell => ({
  type: "Pair",
  method: region,
  state: lang === 0 ? "no language" : `lang ${lang}`,
  vars: [
    'Rep: Report "LR Report";',
    'Buf: Record "LR Buf";',
    "OS: OutStream;",
    'Holder: Codeunit "LR Holder";',
  ],
  setup: [
    "Holder.Put('');",
    "Buf.Data.CreateOutStream(OS);",
    `Rep.SetCase(${lang}, '${region}');`,
    "Rep.SaveAs('', ReportFormat::Xml, OS);",
  ],
  call: "Error('V:[%1]', Holder.Get());",
  // without the report language, month names follow the session's language
  ...(lang === 0 ? { depends: "locale" as const } : {}),
});
export const LANGUAGE_REGION: Family = {
  name: "language-region",
  // PR-417: every cell reads a (language, region) pair's data; #8871 (sv-SE) came from these cells and was Linux ICU data
  bcMeasured: { ...BC4_LINUX, task: "PR-374" },
  cultureData: "all",
  issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/8094",
  known: [],
  testPermissions: "Disabled",
  support: `table 51000 "LR Buf"
{
    fields
    {
        field(1; Id; Integer) { }
        field(2; Data; Blob) { }
    }
    keys { key(PK; Id) { Clustered = true; } }
}

codeunit 51000 "LR Holder"
{
    SingleInstance = true;

    var
        Value: Text;

    procedure Put(V: Text)
    begin
        Value := V;
    end;

    procedure Get(): Text
    begin
        exit(Value);
    end;
}

report 51000 "LR Report"
{
    UsageCategory = None;

    dataset
    {
        dataitem(Row; Integer)
        {
            DataItemTableView = where(Number = const(1));

            column(Answer; Answer) { }

            trigger OnAfterGetRecord()
            var
                Holder: Codeunit "LR Holder";
                D: Date;
            begin
                if Lang <> 0 then
                    CurrReport.Language := Lang;
                CurrReport.FormatRegion := Region;
                D := DMY2Date(17, 1, 2026);
                Answer := Format(D, 0, 4) + '|' + Format(1234567.891) + '|' + Format(D) + '|' + Format(133015T);
                Holder.Put(Answer);
            end;
        }
    }

    var
        Lang: Integer;
        Region: Text[80];
        Answer: Text;

    procedure SetCase(NewLang: Integer; NewRegion: Text[80])
    begin
        Lang := NewLang;
        Region := NewRegion;
    end;
}
`,
  handles: {},
  cells: [
    ...LR_LANGUAGES.flatMap((lang) => LR_REGIONS.map((r) => lrCell(lang, r))),
    // the region alone (the shape that ran in PR-373's fr-FR cells)
    ...LR_REGIONS.map((r) => lrCell(0, r)),
  ],
};

/**
 * PR-375: the largest open coherent cause after families 1-25 under R1036's count over c3 and c3off (main-bf3a3e863): "DotNet
 * System.IO.Compression.ZipArchive.Dispose: a .NET write over the bytes an AL OutStream held before the call (what the Blob then
 * holds is not pinned)" (6 sightings, all at baseline). It is met where an app keeps a zip in a Blob and adds a file to it through
 * the System Application's "Data Compression" codeunit: it opens the archive from the Blob's InStream, clears the Blob, and saves
 * the archive back into the same Blob through an OutStream. Each cell runs one such sequence on an invented table's Blob fields
 * (A = 2, B = 3, C = 4; the record is never inserted) and reports what the target Blob then holds, through codeunit 51000's
 * Describe: `empty`, `notzip:<text>`, or `zip|<entry>:<length>:<first 12 characters>|...`. Compressed bytes are never compared.
 * Cell i is codeunit BASE_ID + 1 + i; the support objects are at 51000.
 */
const ZC_PAYLOADS: readonly (readonly [string, string])[] = [
  ["hello", "'hello'"],
  ["empty", "''"],
  ["long", "PadStr('', 2000, 'x')"],
];
/** The scenario's name, its statements (`<payload>` is the entry text) and the field its result is read from. */
const ZC_SCENARIOS: readonly (readonly [string, readonly string[], number])[] = [
  [
    "new to other blob",
    [
      "P.PutText(R, 2, <payload>);",
      "R.A.CreateInStream(IS);",
      "DC.CreateZipArchive();",
      "DC.AddEntry(IS, 'a.txt');",
      "R.B.CreateOutStream(OS);",
      "DC.SaveZipArchive(OS);",
    ],
    3,
  ],
  [
    "new to source via copy",
    [
      "P.PutText(R, 2, <payload>);",
      "Copy.A := R.A;",
      "Copy.A.CreateInStream(IS);",
      "Clear(R.A);",
      "R.A.CreateOutStream(OS);",
      "DC.CreateZipArchive();",
      "DC.AddEntry(IS, 'a.txt');",
      "DC.SaveZipArchive(OS);",
    ],
    2,
  ],
  [
    "new to source same blob",
    [
      "P.PutText(R, 2, <payload>);",
      "R.A.CreateInStream(IS);",
      "Clear(R.A);",
      "R.A.CreateOutStream(OS);",
      "DC.CreateZipArchive();",
      "DC.AddEntry(IS, 'a.txt');",
      "DC.SaveZipArchive(OS);",
    ],
    2,
  ],
  [
    "update to other blob",
    [
      "P.MakeZip(R, 2, 'a.txt', 'first');",
      "P.PutText(R, 4, <payload>);",
      "R.A.CreateInStream(IS);",
      "DC.OpenZipArchive(IS, true);",
      "R.C.CreateInStream(IS2);",
      "DC.AddEntry(IS2, 'c.txt');",
      "R.B.CreateOutStream(OS);",
      "DC.SaveZipArchive(OS);",
    ],
    3,
  ],
  [
    "update to source cleared",
    [
      "P.MakeZip(R, 2, 'a.txt', 'first');",
      "P.PutText(R, 4, <payload>);",
      "R.A.CreateInStream(IS);",
      "DC.OpenZipArchive(IS, true);",
      "R.C.CreateInStream(IS2);",
      "DC.AddEntry(IS2, 'c.txt');",
      "Clear(R.A);",
      "R.A.CreateOutStream(OS);",
      "DC.SaveZipArchive(OS);",
    ],
    2,
  ],
  [
    "update to source not cleared",
    [
      "P.MakeZip(R, 2, 'a.txt', 'first');",
      "P.PutText(R, 4, <payload>);",
      "R.A.CreateInStream(IS);",
      "DC.OpenZipArchive(IS, true);",
      "R.C.CreateInStream(IS2);",
      "DC.AddEntry(IS2, 'c.txt');",
      "R.A.CreateOutStream(OS);",
      "DC.SaveZipArchive(OS);",
    ],
    2,
  ],
  [
    "read only then add",
    [
      "P.MakeZip(R, 2, 'a.txt', 'first');",
      "P.PutText(R, 4, <payload>);",
      "R.A.CreateInStream(IS);",
      "DC.OpenZipArchive(IS, false);",
      "R.C.CreateInStream(IS2);",
      "DC.AddEntry(IS2, 'c.txt');",
      "R.B.CreateOutStream(OS);",
      "DC.SaveZipArchive(OS);",
    ],
    3,
  ],
  [
    "remove and add to source",
    [
      "P.MakeZip(R, 2, 'a.txt', 'first');",
      "P.PutText(R, 4, <payload>);",
      "R.A.CreateInStream(IS);",
      "DC.OpenZipArchive(IS, true);",
      "DC.RemoveEntry('a.txt');",
      "R.C.CreateInStream(IS2);",
      "DC.AddEntry(IS2, 'c.txt');",
      "Clear(R.A);",
      "R.A.CreateOutStream(OS);",
      "DC.SaveZipArchive(OS);",
    ],
    2,
  ],
  [
    "extract entry",
    [
      "P.MakeZip(R, 2, 'a.txt', <payload>);",
      "R.A.CreateInStream(IS);",
      "DC.OpenZipArchive(IS, false);",
      "R.B.CreateOutStream(OS);",
      "Len := DC.ExtractEntry('a.txt', OS);",
      "DC.CloseZipArchive();",
    ],
    3,
  ],
  [
    "close then save",
    [
      "P.MakeZip(R, 2, 'a.txt', <payload>);",
      "R.A.CreateInStream(IS);",
      "DC.OpenZipArchive(IS, true);",
      "DC.CloseZipArchive();",
      "R.B.CreateOutStream(OS);",
      "DC.SaveZipArchive(OS);",
    ],
    3,
  ],
  // IsZip itself (target 0: the answer is Format(DC.IsZip(IS)) of the InStream the statements leave)
  ["IsZip of a zip", ["P.MakeZip(R, 2, 'a.txt', <payload>);", "R.A.CreateInStream(IS);"], 0],
  ["IsZip of the text", ["P.PutText(R, 2, <payload>);", "R.A.CreateInStream(IS);"], 0],
];
export const ZIP_BLOB: Family = {
  name: "zip-blob",
  bcMeasured: { ...BC4_LINUX, task: "PR-375" },
  issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/7924",
  known: [],
  testPermissions: "Disabled",
  // Data Compression wraps .NET's ZipArchive: al-runner needs its .NET helper (and the exact BC build, which every family now
  // runs on: REFUSAL_FAMILY_BC_VERSION, PR-377), as LethAL's own serve runs pass them.
  // ponytail: box paths (the pinned build's sidecar, the cached service tier); take them from the run's config when a second box needs this.
  args: [
    "--dotnet-sidecar",
    "/work/tools/al-runner-v3/current/dotnet-sidecar/AlDotNetSidecar.dll",
    "--dotnet-assembly-dir",
    "/coord/cache/bc28-service-windows",
  ],
  dependencies: [
    {
      id: "63ca2fa4-4f03-4f2b-a480-172fef340d3f",
      name: "System Application",
      publisher: "Microsoft",
      version: "28.0.0.0",
    },
  ],
  support: `table 51000 "ZC Buf"
{
    fields
    {
        field(1; Id; Integer) { }
        field(2; A; Blob) { }
        field(3; B; Blob) { }
        field(4; C; Blob) { }
    }
    keys { key(PK; Id) { Clustered = true; } }
}

codeunit 51000 "ZC Probe"
{
    procedure PutText(var R: Record "ZC Buf"; Which: Integer; T: Text)
    var
        OS: OutStream;
    begin
        ClearField(R, Which);
        OpenOut(R, Which, OS);
        OS.WriteText(T);
    end;

    // a zip with one entry, built from its own record so the target Blob holds nothing else
    procedure MakeZip(var R: Record "ZC Buf"; Which: Integer; EntryName: Text; Content: Text)
    var
        Src: Record "ZC Buf";
        DC: Codeunit "Data Compression";
        IS: InStream;
        OS: OutStream;
    begin
        PutText(Src, 4, Content);
        Src.C.CreateInStream(IS);
        DC.CreateZipArchive();
        DC.AddEntry(IS, EntryName);
        ClearField(R, Which);
        OpenOut(R, Which, OS);
        DC.SaveZipArchive(OS);
        DC.CloseZipArchive();
    end;

    procedure Describe(var R: Record "ZC Buf"; Which: Integer): Text
    var
        Tmp: Record "ZC Buf";
        DC: Codeunit "Data Compression";
        IS: InStream;
        EntryIS: InStream;
        OS: OutStream;
        Names: List of [Text];
        EntryName: Text;
        T: Text;
        Res: Text;
        B1: Byte;
        B2: Byte;
    begin
        if not HasData(R, Which) then
            exit('empty');
        // a zip starts with 'PK' (80, 75); read as bytes, so the probe does not lean on IsZip (it has cells of its own)
        OpenIn(R, Which, IS);
        IS.Read(B1);
        IS.Read(B2);
        if not ((B1 = 80) and (B2 = 75)) then begin
            OpenIn(R, Which, IS);
            exit('notzip:' + ReadAll(IS));
        end;
        OpenIn(R, Which, IS);
        DC.OpenZipArchive(IS, false);
        DC.GetEntryList(Names);
        Res := 'zip';
        foreach EntryName in Names do begin
            Clear(Tmp.B);
            Tmp.B.CreateOutStream(OS);
            DC.ExtractEntry(EntryName, OS);
            Tmp.B.CreateInStream(EntryIS);
            T := ReadAll(EntryIS);
            Res += '|' + EntryName + ':' + Format(StrLen(T)) + ':' + CopyStr(T, 1, 12);
        end;
        DC.CloseZipArchive();
        exit(Res);
    end;

    local procedure ReadAll(var IS: InStream): Text
    var
        Line: Text;
        Res: Text;
    begin
        while not IS.EOS() do begin
            IS.ReadText(Line);
            Res += Line;
        end;
        exit(Res);
    end;

    local procedure HasData(var R: Record "ZC Buf"; Which: Integer): Boolean
    begin
        case Which of
            2:
                exit(R.A.HasValue());
            3:
                exit(R.B.HasValue());
            4:
                exit(R.C.HasValue());
        end;
        Error('ZC Probe: no field %1', Which);
    end;

    local procedure ClearField(var R: Record "ZC Buf"; Which: Integer)
    begin
        case Which of
            2:
                Clear(R.A);
            3:
                Clear(R.B);
            4:
                Clear(R.C);
            else
                Error('ZC Probe: no field %1', Which);
        end;
    end;

    local procedure OpenIn(var R: Record "ZC Buf"; Which: Integer; var IS: InStream)
    begin
        case Which of
            2:
                R.A.CreateInStream(IS);
            3:
                R.B.CreateInStream(IS);
            4:
                R.C.CreateInStream(IS);
            else
                Error('ZC Probe: no field %1', Which);
        end;
    end;

    local procedure OpenOut(var R: Record "ZC Buf"; Which: Integer; var OS: OutStream)
    begin
        case Which of
            2:
                R.A.CreateOutStream(OS);
            3:
                R.B.CreateOutStream(OS);
            4:
                R.C.CreateOutStream(OS);
            else
                Error('ZC Probe: no field %1', Which);
        end;
    end;
}
`,
  handles: {},
  cells: ZC_SCENARIOS.flatMap(([scenario, statements, target]) =>
    ZC_PAYLOADS.map(([payload, expr]) => ({
      type: "Zip",
      method: scenario,
      state: payload,
      vars: [
        'R: Record "ZC Buf";',
        'Copy: Record "ZC Buf";',
        'DC: Codeunit "Data Compression";',
        'P: Codeunit "ZC Probe";',
        "IS: InStream;",
        "IS2: InStream;",
        "OS: OutStream;",
        "Len: Integer;",
      ],
      setup: statements.map((s) => s.replace("<payload>", expr)),
      call:
        target === 0
          ? "Error('V:[%1]', Format(DC.IsZip(IS)));"
          : `Error('V:[%1]', P.Describe(R, ${target}));`,
    })),
  ),
};

/**
 * PR-431 (R1214): the refusal texts edge e5176a9fd closes its serve daemon on, driven by invented cells: SetRange or SetFilter
 * of a Code or Text value into a BigInteger or Integer field (assumption setrange-other-type-convert), and #8801's restamped
 * rows (a SystemRowVersion read, or a find on it, of a row inserted before a row version sent ahead of it). The values are
 * invented ones of DO's shapes. Cell i is codeunit BASE_ID + 1 + i; the support tables are 51000 and 51001. Measured on edge
 * e5176a9fd: the Text cells refuse only through the key (a plain Field(n) fails with an Evaluate error), and inserting A then B
 * and reading A back passes unless B is read (sent) in between.
 */
const ER_ROWS = ['A: Record "ER Row A";', 'B: Record "ER Row B";', "V: BigInteger;"];
const ER_INSERT_TWO = [
  "A.Code := 'A';",
  "A.Insert();",
  "B.Code := 'B';",
  "B.Insert();",
  "B.Get('B');",
  "V := B.SystemRowVersion;",
  "A.Get('A', 0);",
];
export const EDGE_REFUSALS: Family = {
  name: "edge-refusals",
  issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/8801",
  known: [],
  testPermissions: "Disabled",
  support: `table 51000 "ER Row A"
{
    fields
    {
        field(1; "Code"; Code[20]) { }
        field(2; Line; Integer) { }
        field(3; Big; BigInteger) { }
    }
    keys { key(PK; "Code", Line) { Clustered = true; } }
}

table 51001 "ER Row B"
{
    fields { field(1; "Code"; Code[20]) { } }
    keys { key(PK; "Code") { Clustered = true; } }
}
`,
  handles: {},
  cells: [
    t9("Conversion", "SetRangeCodeToBigInt", "ABCDE1", "RR.Field(3).SetRange(C);", {
      vars: ["RR: RecordRef;", "C: Code[20];"],
      setup: ['RR.Open(Database::"ER Row A");', "C := 'ABCDE1';"],
    }),
    t9("Conversion", "SetFilterCodeToBigInt", "ABCDE1", "RR.Field(3).SetFilter('%1', C);", {
      vars: ["RR: RecordRef;", "C: Code[20];"],
      setup: ['RR.Open(Database::"ER Row A");', "C := 'ABCDE1';"],
    }),
    // the Text cells reach the Integer field through the key (a plain Field(n) only fails with an Evaluate error on edge)
    ...[
      ["SetRangeTextToInt", "QWERTYUIOPASDFGHJKLZ", "FR.SetRange(T);"],
      ["SetRangeTextToInt", "empty", "FR.SetRange(T);"],
      ["SetFilterTextToInt", "QWERTYUIOPASDFGHJKLZ", "FR.SetFilter('%1', T);"],
    ].map(([method = "", state = "", call = ""]) =>
      t9("Conversion", method, state, call, {
        vars: ["RR: RecordRef;", "FR: FieldRef;", "T: Text;"],
        setup: [
          'RR.Open(Database::"ER Row A");',
          "FR := RR.KeyIndex(1).FieldIndex(2);",
          `T := '${state === "empty" ? "" : state}';`,
        ],
      }),
    ),
    t9("RowVersion", "RestampedRead", "er", "V := A.SystemRowVersion;", {
      vars: ER_ROWS,
      setup: ER_INSERT_TWO,
    }),
    t9("RowVersion", "RestampedFind", "er", "if A.FindFirst() then;", {
      vars: ER_ROWS,
      setup: [...ER_INSERT_TWO, "A.SetCurrentKey(SystemRowVersion);"],
    }),
  ],
};

/**
 * PR-533: the three mutant-phase daemon-closing refusal families of DO's c6 that a keep row covers
 * (docs/superpowers/specs/2026-11-29-pr533-c6-keep-families.md, v2), each driven by an invented cell (no corpus source text).
 * The by-id subscriber is a support codeunit after the last cell (`extraIds`); a cell must reach it, or the runtime does not
 * compile it and nothing subscribes. The missing-object cell refuses only where the run reads no emit version: every
 * dependency from `--package-cache`, as in LethAL's runs (upstream #9714). Without a package folder, whether it refuses
 * hangs on al-runner's artifact cache (a cached build of the resolved version gives BC's text, a fail), so leg C runs this
 * family with the probe's package folder (`keepLocalDeps`), as `keep-census.ts --package-cache` does. The IncludeCaption
 * cell's column is a field of a global record: BC's alc refuses IncludeCaption on an expression (AL0385).
 */
const C6_ROW = ['Row: Record "C6 Row" temporary;', "OS: OutStream;"];
const C6_OUT = ["Row.Init();", "Row.Blob.CreateOutStream(OS);"];
export const C6_REFUSALS: Family = {
  name: "c6-refusals",
  issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/8470",
  known: [],
  extraIds: 1,
  keepLocalDeps: true,
  support: `table 51000 "C6 Row"
{
    fields
    {
        field(1; Id; Integer) { }
        field(2; Blob; Blob) { }
    }
    keys { key(PK; Id) { Clustered = true; } }
}

report 51000 "C6 Caption"
{
    UsageCategory = None;
    dataset
    {
        dataitem(P; Integer)
        {
            DataItemTableView = where(Number = const(1));
            // a named field (so BC's alc takes IncludeCaption, AL0385), of a global record, not of the data item
            column(OtherId; Other.Id) { IncludeCaption = true; }
        }
    }
    var
        Other: Record "C6 Row";
}

codeunit 51004 "C6 Printer Subscriber"
{
    [EventSubscriber(ObjectType::Codeunit, 2000000005, 'GetPrinterName', '', false, false)]
    local procedure NotePrinter(ReportID: Integer; var PrinterName: Text[250])
    begin
    end;

    procedure Touch()
    begin
    end;
}
`,
  handles: {},
  cells: [
    // the publisher called directly raises the event to its subscribers; the by-id one is refused at the raise
    t9("EventById", "RaiseDirect", "byid", "RT.GetPrinterName(0, P);", {
      vars: [
        'Sub: Codeunit "C6 Printer Subscriber";',
        'RT: Codeunit "Reporting Triggers";',
        "P: Text[250];",
      ],
      setup: ["Sub.Touch();"],
    }),
    t9("MissingObject", "CodeunitRun", "absent", "Codeunit.Run(51900);"),
    t9(
      "IncludeCaption",
      "SaveAsXml",
      "computed",
      "Report.SaveAs(Report::\"C6 Caption\", '', ReportFormat::Xml, OS);",
      {
        vars: C6_ROW,
        setup: C6_OUT,
      },
    ),
  ],
};

/**
 * PR-487: error handling, transactions and temporary records, for a per-cell BC differential (a family no earlier one covered).
 * Each cell makes its calls, then reports through `Error('V:[...]')`, or fails with the runtime's own error (the answer).
 * Cells that write a real table use their OWN key range (`etKey`), never DeleteAll: a DeleteAll is a write, and a write
 * before `Codeunit.Run`'s return value is used changes what BC does. So counts hold whether or not BC rolls back between
 * tests. Booleans are read through Format(x, 0, 9). Two cells Commit (asserterror after Commit, Codeunit.Run after Commit),
 * as Y2_XML's cells did on bc2. Their committed rows stay, so on BC those two cells answer only on a fresh install: run the
 * app again only after uninstalling it WITH its data (they would answer "already exists"). Cell i is codeunit BASE_ID + 1 + i;
 * tables 51000-51002; the support codeunits follow the last cell (`extraIds`: the helper, the failing Run target, the passing
 * Run target). What the cells do NOT reach (both runtimes stop earlier) is listed in R1236.
 */
let etNext = 0;
/** A fresh key range of 10 for one cell. */
const etKey = (): number => {
  etNext += 1;
  return 1000 + etNext * 10;
};
const ET_VARS = [
  'H: Codeunit "ET Helper";',
  'Row: Record "ET Row";',
  'Row2: Record "ET Row";',
  "R: Boolean;",
];
const et = (
  type: string,
  method: string,
  setup: string[],
  call: string,
  vars: string[] = [],
): Cell => ({
  type: `ET ${type}`,
  method,
  state: "et",
  vars: [...ET_VARS, ...vars],
  setup,
  call,
});
/** Row2 filtered to a cell's key range, for counting. */
const etRange = (k: number): string => `Row2.SetRange("Key", ${k}, ${k + 9});`;
const TMP_VARS = ['Tmp: Record "ET Row" temporary;', 'Tmp2: Record "ET Row" temporary;'];
const tmpAdd = (rec: string, key: number): string =>
  `${rec}.Init(); ${rec}."Key" := ${key}; ${rec}.Insert();`;
const ET_CELLS: readonly Cell[] = (() => {
  const cells: Cell[] = [];
  const add = (c: Cell): void => {
    cells.push(c);
  };
  // --- TryFunction ---
  add(
    et(
      "Try",
      "ReturnError",
      ["ClearLastError();", "R := H.TryError();"],
      "Error('V:[%1|%2]', Format(R, 0, 9), GetLastErrorText());",
    ),
  );
  add(
    et(
      "Try",
      "ReturnOk",
      ["ClearLastError();", "R := H.TryOk();"],
      "Error('V:[%1|%2]', Format(R, 0, 9), GetLastErrorText());",
    ),
  );
  add(et("Try", "UnusedError", [], "H.TryError(); Error('V:[reached]');"));
  add(et("Try", "UnusedOk", [], "H.TryOk(); Error('V:[reached]');"));
  {
    const k = etKey();
    add(
      et(
        "Try",
        "InsertThenError",
        [`R := H.TryInsertThenError(${k});`, etRange(k)],
        "Error('V:[%1|%2|%3]', Format(R, 0, 9), Row2.Count(), GetLastErrorText());",
      ),
    );
  }
  {
    const k = etKey();
    add(
      et(
        "Try",
        "InsertOk",
        [`R := H.TryInsertOk(${k});`, etRange(k)],
        "Error('V:[%1|%2]', Format(R, 0, 9), Row2.Count());",
      ),
    );
  }
  add(et("Try", "LastErrorCode", ["R := H.TryError();"], "Error('V:[%1]', GetLastErrorCode());"));
  add(
    et(
      "Try",
      "CallStack",
      ["R := H.TryError();"],
      "Error('V:[%1]', Format(StrLen(GetLastErrorCallStack()) > 0, 0, 9));",
    ),
  );
  add(
    et(
      "Try",
      "ClearLastError",
      ["R := H.TryError();", "ClearLastError();"],
      "Error('V:[%1|%2]', GetLastErrorText(), GetLastErrorCode());",
    ),
  );
  add(
    et(
      "Try",
      "ErrorInfo",
      ["R := H.TryErrorInfo();"],
      "Error('V:[%1|%2]', Format(R, 0, 9), GetLastErrorText());",
    ),
  );
  add(
    et("Try", "Substituted", ["R := H.TryLabelError();"], "Error('V:[%1]', GetLastErrorText());"),
  );
  add(
    et(
      "Try",
      "OkAfterError",
      ["R := H.TryError();", "R := H.TryOk();"],
      "Error('V:[%1|%2]', Format(R, 0, 9), GetLastErrorText());",
    ),
  );
  add(
    et(
      "Try",
      "TempThenError",
      ["R := H.TryInsertTempThenError(Tmp);"],
      "Error('V:[%1|%2]', Format(R, 0, 9), Tmp.Count());",
      TMP_VARS,
    ),
  );
  // --- Codeunit.Run ---
  {
    const k = etKey();
    add(
      et(
        "Run",
        "FailReturn",
        [
          "ClearLastError();",
          "Row.Init();",
          `Row."Key" := ${k};`,
          'R := Codeunit.Run(Codeunit::"ET Run Fail", Row);',
          etRange(k),
        ],
        "Error('V:[%1|%2|%3]', Format(R, 0, 9), Row2.Count(), GetLastErrorText());",
      ),
    );
  }
  {
    const k = etKey();
    add(
      et(
        "Run",
        "OkReturn",
        [
          "Row.Init();",
          `Row."Key" := ${k};`,
          'R := Codeunit.Run(Codeunit::"ET Run Ok", Row);',
          etRange(k),
        ],
        "Error('V:[%1|%2]', Format(R, 0, 9), Row2.Count());",
      ),
    );
  }
  {
    const k = etKey();
    add(
      et(
        "Run",
        "FailUnused",
        ["Row.Init();", `Row."Key" := ${k};`],
        "Codeunit.Run(Codeunit::\"ET Run Fail\", Row); Error('V:[reached]');",
      ),
    );
  }
  {
    const k = etKey();
    add(
      et(
        "Run",
        "OkAfterWrite",
        [
          `H.InsertRow(${k});`,
          "Row.Init();",
          `Row."Key" := ${k + 1};`,
          'R := Codeunit.Run(Codeunit::"ET Run Ok", Row);',
          etRange(k),
        ],
        "Error('V:[%1|%2]', Format(R, 0, 9), Row2.Count());",
      ),
    );
  }
  {
    const k = etKey();
    add(
      et(
        "Run",
        "FailAfterWrite",
        [
          `H.InsertRow(${k});`,
          "Row.Init();",
          `Row."Key" := ${k + 1};`,
          'R := Codeunit.Run(Codeunit::"ET Run Fail", Row);',
          etRange(k),
        ],
        "Error('V:[%1|%2|%3]', Format(R, 0, 9), Row2.Count(), GetLastErrorText());",
      ),
    );
  }
  {
    const k = etKey();
    add(
      et(
        "Run",
        "OkAfterWriteUnused",
        [
          `H.InsertRow(${k});`,
          "Row.Init();",
          `Row."Key" := ${k + 1};`,
          'Codeunit.Run(Codeunit::"ET Run Ok", Row);',
          etRange(k),
        ],
        "Error('V:[%1]', Row2.Count());",
      ),
    );
  }
  {
    const k = etKey();
    add(
      et(
        "Run",
        "FailLastErrorCode",
        ["Row.Init();", `Row."Key" := ${k};`, 'R := Codeunit.Run(Codeunit::"ET Run Fail", Row);'],
        "Error('V:[%1]', GetLastErrorCode());",
      ),
    );
  }
  {
    const k = etKey();
    add(
      et(
        "Run",
        "FailCallStack",
        ["Row.Init();", `Row."Key" := ${k};`, 'R := Codeunit.Run(Codeunit::"ET Run Fail", Row);'],
        "Error('V:[%1]', Format(StrLen(GetLastErrorCallStack()) > 0, 0, 9));",
      ),
    );
  }
  {
    const k = etKey();
    add(
      et(
        "Run",
        "FailAfterCommit",
        [
          `H.InsertRow(${k});`,
          "Commit();",
          "Row.Init();",
          `Row."Key" := ${k + 1};`,
          'R := Codeunit.Run(Codeunit::"ET Run Fail", Row);',
          etRange(k),
        ],
        "Error('V:[%1|%2]', Format(R, 0, 9), Row2.Count());",
      ),
    );
  }
  // --- asserterror ---
  add(et("Assert", "NoError", [], "asserterror Row.SetRange(\"Key\", 1); Error('V:[reached]');"));
  add(
    et(
      "Assert",
      "Text",
      ["asserterror Error('ET asserted');"],
      "Error('V:[%1]', GetLastErrorText());",
    ),
  );
  add(
    et(
      "Assert",
      "Code",
      ["asserterror Error('ET asserted');"],
      "Error('V:[%1]', GetLastErrorCode());",
    ),
  );
  {
    const k = etKey();
    add(
      et(
        "Assert",
        "RollbackInside",
        [`asserterror H.InsertThenError(${k});`, etRange(k)],
        "Error('V:[%1|%2]', Row2.Count(), GetLastErrorText());",
      ),
    );
  }
  {
    const k = etKey();
    add(
      et(
        "Assert",
        "RollbackBefore",
        [`H.InsertRow(${k});`, "asserterror Error('ET asserted');", etRange(k)],
        "Error('V:[%1]', Row2.Count());",
      ),
    );
  }
  {
    const k = etKey();
    add(
      et(
        "Assert",
        "AfterCommit",
        [`H.InsertRow(${k});`, "Commit();", `asserterror H.InsertThenError(${k + 1});`, etRange(k)],
        "Error('V:[%1|%2]', Row2.Count(), GetLastErrorText());",
      ),
    );
  }
  add(
    et(
      "Assert",
      "ErrorInfo",
      ["asserterror H.RaiseInfo();"],
      "Error('V:[%1]', GetLastErrorText());",
    ),
  );
  add(
    et(
      "Assert",
      "TempNotRolledBack",
      ["asserterror H.InsertTempThenError(Tmp);"],
      "Error('V:[%1]', Tmp.Count());",
      TMP_VARS,
    ),
  );
  // --- ErrorInfo values ---
  const EI = ["EI: ErrorInfo;"];
  add(
    et(
      "Info",
      "Defaults",
      [],
      "Error('V:[%1|%2|%3|%4]', Format(EI.Collectible, 0, 9), Format(EI.ErrorType), Format(EI.Verbosity), EI.Message);",
      EI,
    ),
  );
  add(
    et(
      "Info",
      "Create",
      ["EI := ErrorInfo.Create('ET m');"],
      "Error('V:[%1|%2]', EI.Message, Format(EI.Collectible, 0, 9));",
      EI,
    ),
  );
  add(
    et(
      "Info",
      "CreateCollectible",
      ["EI := ErrorInfo.Create('ET m', true);"],
      "Error('V:[%1|%2]', EI.Message, Format(EI.Collectible, 0, 9));",
      EI,
    ),
  );
  add(
    et(
      "Info",
      "Title",
      ["EI.Title('ET title');", "EI.Message('ET body');", "asserterror Error(EI);"],
      "Error('V:[%1|%2]', GetLastErrorText(), EI.Title);",
      EI,
    ),
  );
  add(
    et(
      "Info",
      "Detailed",
      ["EI.Message('ET body');", "EI.DetailedMessage('ET detail');", "asserterror Error(EI);"],
      "Error('V:[%1|%2]', GetLastErrorText(), EI.DetailedMessage);",
      EI,
    ),
  );
  add(
    et(
      "Info",
      "Dimensions",
      ["Dims.Add('ET k', 'ET v');", "EI.CustomDimensions(Dims);"],
      "Error('V:[%1|%2]', EI.CustomDimensions.Count(), EI.CustomDimensions.Get('ET k'));",
      [...EI, "Dims: Dictionary of [Text, Text];"],
    ),
  );
  add(
    et(
      "Info",
      "ClientType",
      ["EI.Message('ET client');", "EI.ErrorType(ErrorType::Client);", "asserterror Error(EI);"],
      "Error('V:[%1]', GetLastErrorText());",
      EI,
    ),
  );
  add(
    et(
      "Info",
      "Percent",
      ["asserterror Error(ErrorInfo.Create('ET 100% done'));"],
      "Error('V:[%1]', GetLastErrorText());",
    ),
  );
  // --- collectible errors ---
  add(
    et(
      "Collect",
      "AndClear",
      [],
      "Error('V:[%1|%2]', H.CollectAndClear(), Format(HasCollectedErrors(), 0, 9));",
    ),
  );
  add(et("Collect", "AndKeep", [], "H.CollectAndKeep(); Error('V:[reached]');"));
  add(et("Collect", "ThenPlain", [], "H.CollectThenPlain(); Error('V:[reached]');"));
  add(et("Collect", "KeepGoing", [], "Error('V:[%1]', H.CollectKeepGoing());"));
  add(
    et(
      "Collect",
      "Outside",
      ["asserterror H.RaiseCollectibleOutside();"],
      "Error('V:[%1|%2]', GetLastErrorText(), Format(HasCollectedErrors(), 0, 9));",
    ),
  );
  add(
    et(
      "Collect",
      "NoneYet",
      [],
      "Error('V:[%1|%2]', Format(HasCollectedErrors(), 0, 9), GetCollectedErrors().Count());",
    ),
  );
  add(
    et(
      "Collect",
      "KeepInTry",
      ["R := H.TryCollectKeep();"],
      "Error('V:[%1|%2]', Format(R, 0, 9), GetLastErrorText());",
    ),
  );
  // --- triggers of a temporary record ---
  const TRIG = ['T: Record "ET Trig" temporary;'];
  add(
    et(
      "Trig",
      "TempInsertTrue",
      ["T.Init();", 'T."Key" := 1;', "T.Val := 'BAD';", "T.Insert(true);"],
      "Error('V:[%1]', T.Count());",
      TRIG,
    ),
  );
  add(
    et(
      "Trig",
      "TempInsertFalse",
      ["T.Init();", 'T."Key" := 1;', "T.Val := 'BAD';", "T.Insert(false);"],
      "Error('V:[%1]', T.Count());",
      TRIG,
    ),
  );
  add(
    et(
      "Trig",
      "TempModifyTrue",
      ["T.Init();", 'T."Key" := 1;', "T.Insert(false);", "T.Val := 'BAD';", "T.Modify(true);"],
      "Error('V:[%1]', T.Val);",
      TRIG,
    ),
  );
  add(
    et(
      "Trig",
      "TempDeleteTrue",
      ["T.Init();", 'T."Key" := 1;', "T.Val := 'BAD';", "T.Insert(false);", "T.Delete(true);"],
      "Error('V:[%1]', T.Count());",
      TRIG,
    ),
  );
  {
    const k = etKey();
    add(
      et(
        "Trig",
        "RealInsertTrue",
        ["RT.Init();", `RT."Key" := ${k};`, "RT.Val := 'BAD';", "RT.Insert(true);"],
        "Error('V:[reached]');",
        ['RT: Record "ET Trig";'],
      ),
    );
  }
  // --- temporary records ---
  add(
    et(
      "Temp",
      "IsTemporary",
      [],
      "Error('V:[%1|%2]', Format(Tmp.IsTemporary, 0, 9), Format(Row.IsTemporary, 0, 9));",
      TMP_VARS,
    ),
  );
  add(
    et(
      "Temp",
      "CopyShared",
      [tmpAdd("Tmp2", 1), "Tmp.Copy(Tmp2, true);", tmpAdd("Tmp2", 2)],
      "Error('V:[%1|%2]', Tmp.Count(), Tmp2.Count());",
      TMP_VARS,
    ),
  );
  add(
    et(
      "Temp",
      "CopyNotShared",
      [tmpAdd("Tmp2", 1), "Tmp.Copy(Tmp2);", tmpAdd("Tmp2", 2)],
      "Error('V:[%1|%2]', Tmp.Count(), Tmp2.Count());",
      TMP_VARS,
    ),
  );
  add(
    et(
      "Temp",
      "CopySharedInsertOther",
      ["Tmp.Copy(Tmp2, true);", tmpAdd("Tmp", 1)],
      "Error('V:[%1|%2]', Tmp.Count(), Tmp2.Count());",
      TMP_VARS,
    ),
  );
  add(
    et(
      "Temp",
      "CopySharedDeleteAll",
      [tmpAdd("Tmp2", 1), tmpAdd("Tmp2", 2), "Tmp.Copy(Tmp2, true);", "Tmp.DeleteAll();"],
      "Error('V:[%1|%2]', Tmp.Count(), Tmp2.Count());",
      TMP_VARS,
    ),
  );
  add(
    et(
      "Temp",
      "ResetClearsFilter",
      [
        tmpAdd("Tmp", 1),
        tmpAdd("Tmp", 2),
        tmpAdd("Tmp", 3),
        'Tmp.SetRange("Key", 2);',
        "Tmp.Reset();",
      ],
      "Error('V:[%1|%2]', Tmp.Count(), Tmp.GetFilters());",
      TMP_VARS,
    ),
  );
  add(
    et(
      "Temp",
      "FilteredDeleteAll",
      [
        tmpAdd("Tmp", 1),
        tmpAdd("Tmp", 2),
        tmpAdd("Tmp", 3),
        'Tmp.SetRange("Key", 2, 3);',
        "Tmp.DeleteAll();",
        "Tmp.Reset();",
      ],
      "Error('V:[%1]', Tmp.Count());",
      TMP_VARS,
    ),
  );
  add(et("Temp", "ByVar", ["H.AddByVar(Tmp, 1);"], "Error('V:[%1]', Tmp.Count());", TMP_VARS));
  add(et("Temp", "ByValue", ["H.AddByValue(Tmp, 1);"], "Error('V:[%1]', Tmp.Count());", TMP_VARS));
  {
    const k = etKey();
    add(
      et(
        "Temp",
        "ByValueToRealParam",
        [`H.AddByValueReal(Tmp, ${k});`, etRange(k)],
        "Error('V:[%1|%2]', Tmp.Count(), Row2.Count());",
        TMP_VARS,
      ),
    );
  }
  add(
    et(
      "Temp",
      "AutoIncTemp",
      [
        "TA.Val := 'a';",
        "TA.Insert();",
        "I1 := TA.Id;",
        "TA.Val := 'b';",
        "TA.Id := 0;",
        "TA.Insert();",
      ],
      "Error('V:[%1|%2]', I1, TA.Id);",
      ['TA: Record "ET Auto" temporary;', "I1: Integer;"],
    ),
  );
  add(
    et(
      "Temp",
      "AutoIncReal",
      [
        "RA.Val := 'a';",
        "RA.Insert();",
        "I1 := RA.Id;",
        "RA.Val := 'b';",
        "RA.Id := 0;",
        "RA.Insert();",
      ],
      "Error('V:[%1]', RA.Id - I1);",
      ['RA: Record "ET Auto";', "I1: Integer;"],
    ),
  );
  add(
    et(
      "Temp",
      "DuplicateKey",
      [tmpAdd("Tmp", 1), tmpAdd("Tmp", 1)],
      "Error('V:[reached]');",
      TMP_VARS,
    ),
  );
  add(
    et(
      "Temp",
      "ClearShared",
      [tmpAdd("Tmp2", 1), "Tmp.Copy(Tmp2, true);", "Clear(Tmp);"],
      "Error('V:[%1|%2]', Tmp.Count(), Tmp2.Count());",
      TMP_VARS,
    ),
  );
  add(
    et(
      "Temp",
      "ClearSingle",
      [tmpAdd("Tmp", 1), "Clear(Tmp);"],
      "Error('V:[%1|%2]', Tmp.Count(), Format(Tmp.IsTemporary, 0, 9));",
      TMP_VARS,
    ),
  );
  add(
    et(
      "Temp",
      "RealShareTemp",
      [tmpAdd("Tmp", 1), "Row.Copy(Tmp, true);"],
      "Error('V:[%1|%2]', Row.Count(), Format(Row.IsTemporary, 0, 9));",
      TMP_VARS,
    ),
  );
  add(
    et(
      "Temp",
      "ModifyAll",
      [
        tmpAdd("Tmp", 1),
        tmpAdd("Tmp", 2),
        "Tmp.ModifyAll(Val, 'ET x');",
        "Tmp.SetRange(Val, 'ET x');",
      ],
      "Error('V:[%1]', Tmp.Count());",
      TMP_VARS,
    ),
  );
  return cells;
})();
/** The helper and the two Codeunit.Run targets follow the last cell. */
const ET_HELPER = 51000 + 1 + ET_CELLS.length;
export const ERRORS_TEMP: Family = {
  name: "errors-temp",
  issue: "",
  known: [],
  testPermissions: "Disabled",
  extraIds: 3,
  support: `table 51000 "ET Row"
{
    fields
    {
        field(1; "Key"; Integer) { }
        field(2; Val; Text[30]) { }
    }
    keys { key(PK; "Key") { Clustered = true; } }
}

table 51001 "ET Auto"
{
    fields
    {
        field(1; Id; Integer) { AutoIncrement = true; }
        field(2; Val; Text[30]) { }
    }
    keys { key(PK; Id) { Clustered = true; } }
}

table 51002 "ET Trig"
{
    fields
    {
        field(1; "Key"; Integer) { }
        field(2; Val; Text[30]) { }
    }
    keys { key(PK; "Key") { Clustered = true; } }

    trigger OnInsert()
    begin
        if Val = 'BAD' then
            Error('ET insert refused');
    end;

    trigger OnModify()
    begin
        if Val = 'BAD' then
            Error('ET modify refused');
    end;

    trigger OnDelete()
    begin
        if Val = 'BAD' then
            Error('ET delete refused');
    end;
}

codeunit ${ET_HELPER} "ET Helper"
{
    [TryFunction]
    procedure TryError()
    begin
        Error('ET try failed');
    end;

    [TryFunction]
    procedure TryOk()
    begin
    end;

    [TryFunction]
    procedure TryInsertThenError(K: Integer)
    begin
        InsertRow(K);
        Error('ET try failed after insert');
    end;

    [TryFunction]
    procedure TryInsertOk(K: Integer)
    begin
        InsertRow(K);
    end;

    [TryFunction]
    procedure TryErrorInfo()
    begin
        RaiseInfo();
    end;

    [TryFunction]
    procedure TryLabelError()
    begin
        Error('ET value %1', 7);
    end;

    [TryFunction]
    procedure TryInsertTempThenError(var T: Record "ET Row" temporary)
    begin
        InsertTempThenError(T);
    end;

    [TryFunction]
    procedure TryCollectKeep()
    begin
        CollectAndKeep();
    end;

    procedure InsertRow(K: Integer)
    var
        Row: Record "ET Row";
    begin
        Row.Init();
        Row."Key" := K;
        Row.Insert();
    end;

    procedure InsertThenError(K: Integer)
    begin
        InsertRow(K);
        Error('ET after insert');
    end;

    procedure InsertTempThenError(var T: Record "ET Row" temporary)
    begin
        T.Init();
        T."Key" := 1;
        T.Insert();
        Error('ET after temp insert');
    end;

    procedure RaiseInfo()
    var
        EI: ErrorInfo;
    begin
        EI.Message('ET info message');
        EI.DetailedMessage('ET info detail');
        Error(EI);
    end;

    [ErrorBehavior(ErrorBehavior::Collect)]
    procedure CollectAndClear(): Text
    var
        EI: ErrorInfo;
        Errs: List of [ErrorInfo];
        T: Text;
    begin
        EI.Collectible(true);
        EI.Message('ET c1');
        Error(EI);
        EI.Message('ET c2');
        Error(EI);
        Errs := GetCollectedErrors();
        T := StrSubstNo('%1|%2|%3|%4', Format(HasCollectedErrors(), 0, 9), Errs.Count(), Errs.Get(1).Message, Errs.Get(2).Message);
        ClearCollectedErrors();
        exit(T + '|' + Format(HasCollectedErrors(), 0, 9));
    end;

    [ErrorBehavior(ErrorBehavior::Collect)]
    procedure CollectAndKeep()
    var
        EI: ErrorInfo;
    begin
        EI.Collectible(true);
        EI.Message('ET k1');
        Error(EI);
        EI.Message('ET k2');
        Error(EI);
    end;

    [ErrorBehavior(ErrorBehavior::Collect)]
    procedure CollectThenPlain()
    var
        EI: ErrorInfo;
    begin
        EI.Collectible(true);
        EI.Message('ET p1');
        Error(EI);
        Error('ET plain stops');
    end;

    [ErrorBehavior(ErrorBehavior::Collect)]
    procedure CollectKeepGoing(): Text
    var
        EI: ErrorInfo;
    begin
        EI.Collectible(true);
        EI.Message('ET g1');
        Error(EI);
        exit('ET reached the end');
    end;

    procedure RaiseCollectibleOutside()
    var
        EI: ErrorInfo;
    begin
        EI.Collectible(true);
        EI.Message('ET outside');
        Error(EI);
    end;

    procedure AddByVar(var T: Record "ET Row" temporary; K: Integer)
    begin
        T.Init();
        T."Key" := K;
        T.Insert();
    end;

    procedure AddByValue(T: Record "ET Row" temporary; K: Integer)
    begin
        T.Init();
        T."Key" := K;
        T.Insert();
    end;

    procedure AddByValueReal(T: Record "ET Row"; K: Integer)
    begin
        T.Init();
        T."Key" := K;
        T.Insert();
    end;
}

codeunit ${ET_HELPER + 1} "ET Run Fail"
{
    TableNo = "ET Row";

    trigger OnRun()
    begin
        Rec.Insert();
        Error('ET run failed');
    end;
}

codeunit ${ET_HELPER + 2} "ET Run Ok"
{
    TableNo = "ET Row";

    trigger OnRun()
    begin
        Rec.Insert();
    end;
}
`,
  handles: {},
  cells: ET_CELLS,
};

/**
 * PR-488: numbers and text builtins, for a per-cell BC differential: Round, Decimal precision, Power, div/mod, divide by
 * zero, overflow, Duration arithmetic, IncStr, the text functions at 0 / negative / past-the-end positions, SelectStr,
 * ConvertStr, DelChr, text-length overflow, Code trimming, StrSubstNo forms, case mapping beyond Danish (json-text holds the
 * Danish cells), and R1236's cheap follow-ups. Each cell reports one value through `Error('V:[%1]', ...)` or fails with the
 * runtime's own error. Every number is read through Format(x, 0, 9) (R1210: no culture formats); the case cells are
 * `depends: "locale"`. Operands are variables, so the compiler folds nothing. Cell i is codeunit BASE_ID + 1 + i; the
 * support codeunits follow the last cell (`extraIds`: the helper, a Codeunit.Run target that does nothing).
 */
const NT_VARS = [
  'H: Codeunit "NT Helper";',
  "A: Integer;",
  "B: Integer;",
  "I: Integer;",
  "BI: BigInteger;",
  "D: Decimal;",
  "Dur: Duration;",
  "T: Text;",
  "R: Boolean;",
];
const nt = (
  type: string,
  method: string,
  expr: string,
  setup: string[] = [],
  extra: { vars?: string[]; locale?: true } = {},
): Cell => ({
  type: `NT ${type}`,
  method,
  state: "nt",
  vars: [...NT_VARS, ...(extra.vars ?? [])],
  setup,
  call: `Error('V:[%1]', ${expr});`,
  ...(extra.locale === true ? { depends: "locale" as const } : {}),
});
/** A Decimal expression read with format 9. */
const f9 = (e: string): string => `Format(${e}, 0, 9)`;
const NT_CELLS: readonly Cell[] = [
  // --- Round ---
  ...(
    [
      ["half up 1.005", "1.005", "0.01", ""],
      ["half 2.5", "2.5", "1", ""],
      ["half -2.5", "-2.5", "1", ""],
      ["down 2.5", "2.5", "1", "<"],
      ["up 2.1", "2.1", "1", ">"],
      ["up -2.1", "-2.1", "1", ">"],
      ["to 0.05", "1.234", "0.05", ""],
      ["near -1.25", "-1.25", "0.1", "="],
      ["to 100", "12345", "100", ""],
      ["tiny", "0.000000000000000001", "0.00001", ""],
      ["precision 0", "1.5", "0", ""],
      ["direction x", "2.5", "1", "x"],
    ] as const
  ).map(([m, v, p, dir]) =>
    nt("Round", m, f9(dir === "" ? `Round(D, ${p})` : `Round(D, ${p}, '${dir}')`), [`D := ${v};`]),
  ),
  // --- Decimal and Power ---
  nt("Decimal", "third times 3", f9("D / 3 * 3"), ["D := 1;"]),
  nt("Decimal", "third", f9("D / 3"), ["D := 1;"]),
  nt("Decimal", "0.1 + 0.2", f9("D + 0.2"), ["D := 0.1;"]),
  nt("Decimal", "divide by zero", f9("1 / D"), ["D := 0;"]),
  nt("Decimal", "max times 10", f9("D * 10"), ["D := 79228162514264337593543950335.0;"]),
  nt("Power", "sqrt 2", f9("Power(D, 0.5)"), ["D := 2;"]),
  nt("Power", "0 ^ 0", f9("Power(D, 0)"), ["D := 0;"]),
  nt("Power", "negative cube root", f9("Power(D, 1 / 3)"), ["D := -8;"]),
  nt("Power", "10 ^ 30", f9("Power(D, 30)"), ["D := 10;"]),
  nt("Power", "2 ^ -1", f9("Power(D, -1)"), ["D := 2;"]),
  nt("Abs", "negative half", f9("Abs(D)"), ["D := -0.5;"]),
  nt("Abs", "Integer min", f9("Abs(A)"), ["A := -2147483647 - 1;"]),
  // --- Integer arithmetic ---
  nt("Int", "-7 div 2", f9("A div B"), ["A := -7;", "B := 2;"]),
  nt("Int", "7 mod -2", f9("A mod B"), ["A := 7;", "B := -2;"]),
  nt("Int", "-7 mod 2", f9("A mod B"), ["A := -7;", "B := 2;"]),
  nt("Int", "7 / 2", f9("A / B"), ["A := 7;", "B := 2;"]),
  nt("Int", "div by zero", f9("A div B"), ["A := 7;", "B := 0;"]),
  nt("Int", "mod by zero", f9("A mod B"), ["A := 7;", "B := 0;"]),
  nt("Int", "slash by zero", f9("A / B"), ["A := 7;", "B := 0;"]),
  nt("Int", "max plus 1", f9("I"), ["I := 2147483647;", "I := I + 1;"]),
  nt("Int", "square overflow", f9("I"), ["I := 100000;", "I := I * I;"]),
  nt("Int", "BigInteger max plus 1", f9("BI"), ["BI := 9223372036854775807L;", "BI := BI + 1;"]),
  nt("Int", "Decimal div", f9("D div 2"), ["D := 7.5;"]),
  // --- Duration ---
  nt("Duration", "1d1h1m1s1ms", f9("Dur"), ["Dur := 90061001;"]),
  nt("Duration", "negative", f9("Dur"), ["Dur := -1500;"]),
  nt("Duration", "times 1.5", f9("Dur * 1.5"), ["Dur := 1001;"]),
  nt("Duration", "over 3", f9("Dur / 3"), ["Dur := 1000;"]),
  nt("Duration", "zero", f9("Dur"), ["Dur := 0;"]),
  // --- IncStr ---
  ...(
    [
      ["empty", "''"],
      ["no digit", "'ABC'"],
      ["all nines", "'99'"],
      ["leading zeros", "'A0099'"],
      ["digit inside", "'A9B'"],
      ["minus sign", "'A-9'"],
      ["spaces", "'A 9 '"],
    ] as const
  ).map(([m, v]) => nt("IncStr", m, "'[' + IncStr(T) + ']'", [`T := ${v};`])),
  nt("IncStr", "by 5", "'[' + IncStr(T, 5) + ']'", ["T := 'A1';"]),
  nt("IncStr", "by -5", "'[' + IncStr(T, -5) + ']'", ["T := 'A10';"]),
  nt("IncStr", "by -5 below zero", "'[' + IncStr(T, -5) + ']'", ["T := 'A3';"]),
  // --- text edges (ASCII) ---
  ...(
    [
      ["CopyStr", "from 0", "CopyStr(T, A)", "0"],
      ["CopyStr", "from -1", "CopyStr(T, A)", "-1"],
      ["CopyStr", "length 0", "CopyStr(T, 1, A)", "0"],
      ["CopyStr", "length -1", "CopyStr(T, 1, A)", "-1"],
      ["CopyStr", "from past end", "CopyStr(T, A, 2)", "10"],
      ["CopyStr", "length past end", "CopyStr(T, 2, A)", "100"],
      ["PadStr", "to 0", "PadStr(T, A)", "0"],
      ["PadStr", "to -1", "PadStr(T, A)", "-1"],
      ["PadStr", "empty filler", "PadStr(T, A, '')", "9"],
      ["DelStr", "2 for 2", "DelStr(T, 2, A)", "2"],
      ["DelStr", "at 0", "DelStr(T, A, 1)", "0"],
      ["DelStr", "length past end", "DelStr(T, 5, A)", "100"],
      ["DelStr", "from past end", "DelStr(T, A)", "7"],
      ["DelStr", "length 0", "DelStr(T, 1, A)", "0"],
      ["DelStr", "to the end", "DelStr(T, A)", "2"],
      ["DelStr", "from -1", "DelStr(T, A)", "-1"],
      ["InsStr", "at 1", "InsStr(T, 'X', A)", "1"],
      ["InsStr", "at the end", "InsStr(T, 'X', A)", "7"],
      ["InsStr", "past the end", "InsStr(T, 'X', A)", "10"],
      ["InsStr", "at 0", "InsStr(T, 'X', A)", "0"],
      ["InsStr", "at -1", "InsStr(T, 'X', A)", "-1"],
    ] as const
  ).map(([fn, m, e, a]) => nt(fn, m, `'[' + ${e} + ']'`, ["T := 'abcdef';", `A := ${a};`])),
  nt("CopyStr", "empty text", "'[' + CopyStr(T, 1, 1) + ']'", ["T := '';"]),
  nt("PadStr", "empty text", "'[' + PadStr(T, 3, '*') + ']'", ["T := '';"]),
  nt("InsStr", "into empty", "'[' + InsStr(T, 'X', 1) + ']'", ["T := '';"]),
  ...(
    [
      ["0 of 2", "0", "'a,b'"],
      ["3 of 2", "3", "'a,b'"],
      ["1 of empty", "1", "''"],
      ["empty middle", "2", "'a,,b'"],
      ["after trailing comma", "3", "'a,b,'"],
      ["-1", "-1", "'a,b'"],
    ] as const
  ).map(([m, n, v]) =>
    nt("SelectStr", m, `'[' + SelectStr(A, T) + ']'`, [`A := ${n};`, `T := ${v};`]),
  ),
  nt("ConvertStr", "unequal lengths", "'[' + ConvertStr(T, 'ab', 'b') + ']'", ["T := 'abc';"]),
  nt("ConvertStr", "empty sets", "'[' + ConvertStr(T, '', '') + ']'", ["T := 'abc';"]),
  nt("ConvertStr", "repeated from", "'[' + ConvertStr(T, 'aa', 'xy') + ']'", ["T := 'aaa';"]),
  nt("DelChr", "default", "'[' + DelChr(T) + ']'", ["T := '  a b  ';"]),
  nt("DelChr", "both ends", "'[' + DelChr(T, '<>', 'x') + ']'", ["T := 'xxaxx';"]),
  nt("DelChr", "empty set", "'[' + DelChr(T, '=', '') + ']'", ["T := 'abc';"]),
  nt("DelChr", "leading all", "'[' + DelChr(T, '<', 'a') + ']'", ["T := 'aaa';"]),
  nt("DelChr", "two chars", "'[' + DelChr(T, '=', 'ba') + ']'", ["T := 'abcab';"]),
  nt("DelChr", "where x", "'[' + DelChr(T, 'x', 'a') + ']'", ["T := 'abc';"]),
  nt("DelChr", "where <=>", "'[' + DelChr(T, '<=>', 'a') + ']'", ["T := 'abaca';"]),
  nt("Length", "Text[5] overflow", "T5", ["T := 'abcdefg';", "T5 := T;"], {
    vars: ["T5: Text[5];"],
  }),
  nt("Length", "Code[5] overflow", "C5", ["T := 'abcdefg';", "C5 := T;"], {
    vars: ["C5: Code[5];"],
  }),
  nt("Length", "Code trims", "'[' + C10 + ']'", ["T := '  ab  ';", "C10 := T;"], {
    vars: ["C10: Code[10];"],
  }),
  nt(
    "Length",
    "CopyStr into Text[5]",
    "T5",
    ["T := 'abcdefg';", "T5 := CopyStr(T, 1, MaxStrLen(T5));"],
    { vars: ["T5: Text[5];"] },
  ),
  nt("Length", "MaxStrLen Text", f9("MaxStrLen(T)"), []),
  nt("Length", "surrogate StrLen", f9("StrLen(T)"), ["T := '😀a';"]),
  nt("Length", "surrogate CopyStr 2", f9("StrLen(CopyStr(T, 2))"), ["T := '😀a';"]),
  // --- StrSubstNo (Text arguments only) ---
  ...(
    [
      ["missing arg", "'%1 %2', 'a'"],
      ["extra arg", "'%1', 'a', 'b'"],
      ["only %3", "'%3', 'a'"],
      ["%%1", "'%%1', 'a'"],
      ["percent alone", "'100% done', 'a'"],
      ["#1### cut", "'#1###', 'abcdefg'"],
      ["#1##### pad", "'#1#####|', 'ab'"],
      ["%10", "'%10', 'a'"],
      ["%1%1", "'%1%1', 'a'"],
      ["arg holds %1", "'[%1]', 'x%1y'"],
      ["%1 empty", "'<%1>', ''"],
    ] as const
  ).map(([m, args]) => nt("StrSubstNo", m, `'[' + StrSubstNo(${args}) + ']'`)),
  // --- case mapping beyond Danish (culture data: R1210) ---
  ...(
    [
      ["UpperCase", "sharp s", "ß"],
      ["LowerCase", "dotted capital I", "İ"],
      ["UpperCase", "dotless i", "ı"],
      ["UpperCase", "dz digraph", "ǆ"],
      ["UpperCase", "fi ligature", "ﬁ"],
      ["LowerCase", "final sigma", "ΣΑΣ"],
      ["UpperCase", "n apostrophe", "ŉ"],
    ] as const
  ).map(([fn, m, v]) =>
    nt("Case", `${fn} ${m}`, `'[' + ${fn}(T) + ']' + ${f9(`StrLen(${fn}(T))`)}`, [`T := '${v}';`], {
      locale: true,
    }),
  ),
  // --- R1236's cheap follow-ups ---
  nt("Follow", "nested asserterror text", "GetLastErrorText()", ["asserterror H.AssertNothing();"]),
  nt(
    "Follow",
    "ErrorInfo enums format 9",
    `${f9("EI.ErrorType")} + '|' + ${f9("EI.Verbosity")}`,
    [],
    { vars: ["EI: ErrorInfo;"] },
  ),
  nt("Follow", "one collected counted", "H.CollectOneCount()"),
  nt("Follow", "Run ok clears last error", `${f9("R")} + '|' + GetLastErrorText()`, [
    "asserterror Error('NT before');",
    'R := Codeunit.Run(Codeunit::"NT Run Ok");',
  ]),
  nt("Follow", "HasCollectedErrors in Run", "H.HasCollectedInRun()"),
];
const NT_HELPER = 51000 + 1 + NT_CELLS.length;
export const NUMBERS_TEXT: Family = {
  name: "numbers-text",
  // PR-417: the 7 case-mapping cells are culture data; measured on bc1 (Linux BC)
  bcMeasured: { ...BC1_LINUX, task: "PR-488" },
  issue: "https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/9267",
  known: [],
  testPermissions: "Disabled",
  extraIds: 2,
  support: `codeunit ${NT_HELPER} "NT Helper"
{
    procedure AssertNothing()
    var
        X: Integer;
    begin
        asserterror X := 1;
    end;

    [ErrorBehavior(ErrorBehavior::Collect)]
    procedure CollectOneCount(): Text
    var
        EI: ErrorInfo;
        N: Text;
    begin
        EI.Collectible(true);
        EI.Message('NT one');
        Error(EI);
        N := Format(GetCollectedErrors().Count(), 0, 9);
        ClearCollectedErrors();
        exit(N);
    end;

    procedure HasCollectedInRun(): Text
    var
        Probe: Codeunit "NT Run Ok";
    begin
        Probe.Run();
        exit(Format(Probe.Seen(), 0, 9) + '|' + Format(Probe.Count(), 0, 9));
    end;
}

codeunit ${NT_HELPER + 1} "NT Run Ok"
{
    var
        SeenHas: Boolean;
        SeenCount: Integer;

    trigger OnRun()
    begin
        SeenHas := HasCollectedErrors();
        SeenCount := GetCollectedErrors().Count();
    end;

    procedure Seen(): Boolean
    begin
        exit(SeenHas);
    end;

    procedure Count(): Integer
    begin
        exit(SeenCount);
    end;
}
`,
  handles: {},
  cells: NT_CELLS,
};

/**
 * PR-489: I/O, for a per-cell BC differential: WriteText/ReadText, Write/Read, each TextEncoding and its byte-order mark,
 * EOS, Blob fields with and without CalcFields, CopyStream, the System Application's Temp Blob and Base64 Convert, and
 * XMLport Export/Import over a stream. Uncreated streams are R1010's (left out). Each cell reports one text through
 * `Error('V:[%1]', ...)` or fails with the runtime's own error; numbers through Format(x, 0, 9). Cells that write a real
 * table use their own key (`ioKey`), never DeleteAll. A Windows or MSDos encoding of a non-ASCII letter follows the OS code
 * page, so those cells are `depends: "locale"` (Linux BC, R1210). Cell i is codeunit BASE_ID + 1 + i; tables 51000-51001,
 * XMLports 51000-51001; the helper codeunit follows the last cell (`extraIds`).
 */
let ioNext = 0;
/** A fresh key for one cell (a Blob row id, and the stem of its item codes). */
const ioKey = (): number => {
  ioNext += 1;
  return 1000 + ioNext * 10;
};
const IO_VARS = [
  'H: Codeunit "IO Helper";',
  'TB: Record "IO Blob" temporary;',
  'TB2: Record "IO Blob" temporary;',
  "OutS: OutStream;",
  "OutS2: OutStream;",
  "InS: InStream;",
  "InS2: InStream;",
  "T: Text;",
  "T2: Text;",
  "N: Integer;",
  "R: Boolean;",
];
const io = (
  type: string,
  method: string,
  setup: string[],
  expr: string,
  extra: { vars?: string[]; locale?: true } = {},
): Cell => ({
  type: `IO ${type}`,
  method,
  state: "io",
  vars: [...IO_VARS, ...(extra.vars ?? [])],
  setup,
  call: `Error('V:[%1]', ${expr});`,
  ...(extra.locale === true ? { depends: "locale" as const } : {}),
});
// numbers through `n9` (Format(x, 0, 9)), declared with record-filters above
/** Write lines into TB, then open TB for reading. */
const ioWrite = (lines: string[], enc?: string): string[] => [
  enc === undefined
    ? "TB.Data.CreateOutStream(OutS);"
    : `TB.Data.CreateOutStream(OutS, TextEncoding::${enc});`,
  ...lines,
  enc === undefined
    ? "TB.Data.CreateInStream(InS);"
    : `TB.Data.CreateInStream(InS, TextEncoding::${enc});`,
];
const IO_ENCODINGS = ["UTF8", "UTF16", "Windows", "MSDos"] as const;
const IO_CELLS: readonly Cell[] = (() => {
  const cells: Cell[] = [];
  const add = (c: Cell): void => {
    cells.push(c);
  };
  // --- WriteText / ReadText / Write / Read ---
  add(
    io(
      "Text",
      "three lines",
      ioWrite(["OutS.WriteText('ab');", "OutS.WriteText();", "OutS.WriteText('cd');"]),
      "H.ReadAll(InS)",
    ),
  );
  add(
    io("Text", "WriteText length 3", ioWrite(["OutS.WriteText('abcdef', 3);"]), "H.ReadAll(InS)"),
  );
  add(
    io(
      "Text",
      "ReadText length 2",
      [...ioWrite(["OutS.WriteText('abcdef');"]), "N := InS.ReadText(T, 2);"],
      `T + '|' + ${n9("N")}`,
    ),
  );
  add(
    io(
      "Text",
      "ReadText returns",
      [...ioWrite(["OutS.WriteText('abc');"]), "N := InS.ReadText(T);"],
      `T + '|' + ${n9("N")}`,
    ),
  );
  add(
    io(
      "Text",
      "ReadText at EOS",
      [
        ...ioWrite(["OutS.WriteText('a');"]),
        "InS.ReadText(T);",
        "T2 := 'x';",
        "N := InS.ReadText(T2);",
      ],
      `'[' + T2 + ']' + ${n9("N")}`,
    ),
  );
  add(
    io(
      "Text",
      "Write then ReadAll",
      ioWrite(["OutS.Write('ab');"]),
      `H.ReadAll(InS) + ${n9("TB.Data.Length")}`,
    ),
  );
  add(
    io(
      "Text",
      "Write twice Read",
      [...ioWrite(["OutS.Write('ab');", "OutS.Write('cd');"]), "InS.Read(T);", "InS.Read(T2);"],
      "T + '|' + T2",
    ),
  );
  add(
    io(
      "Text",
      "Integer binary",
      [...ioWrite(["N := 258;", "OutS.Write(N);"]), "N := 0;", "InS.Read(N);"],
      `${n9("N")} + '|' + ${n9("TB.Data.Length")}`,
    ),
  );
  add(io("Text", "WriteText length", ioWrite(["OutS.WriteText('abc');"]), n9("TB.Data.Length")));
  add(
    io(
      "Text",
      "empty WriteText",
      ioWrite(["OutS.WriteText('');"]),
      `${n9("TB.Data.Length")} + '|' + ${n9("TB.Data.HasValue")}`,
    ),
  );
  add(
    io(
      "Text",
      "WriteText newline only",
      ioWrite(["OutS.WriteText();"]),
      `${n9("TB.Data.Length")} + '|' + H.ReadAll(InS)`,
    ),
  );
  add(
    io(
      "Text",
      "bytes of two lines",
      ioWrite(["OutS.WriteText('a');", "OutS.WriteText();", "OutS.WriteText('b');"]),
      "H.Bytes(InS, 8)",
    ),
  );
  // --- EOS ---
  add(io("EOS", "new Blob", ["TB.Data.CreateInStream(InS);"], n9("InS.EOS")));
  add(
    io(
      "EOS",
      "after last line",
      [...ioWrite(["OutS.WriteText('a');"]), "InS.ReadText(T);"],
      n9("InS.EOS"),
    ),
  );
  add(
    io(
      "EOS",
      "between lines",
      [
        ...ioWrite(["OutS.WriteText('a');", "OutS.WriteText();", "OutS.WriteText('b');"]),
        "InS.ReadText(T);",
      ],
      n9("InS.EOS"),
    ),
  );
  add(io("EOS", "before reading", ioWrite(["OutS.WriteText('a');"]), n9("InS.EOS")));
  // --- encodings: length, first bytes, read back ---
  for (const enc of IO_ENCODINGS) {
    for (const [name, v] of [
      ["a", "a"],
      ["ae letter", "æ"],
    ] as const) {
      const codePage = (enc === "Windows" || enc === "MSDos") && name !== "a";
      add(
        io(
          "Enc",
          `${enc} ${name}`,
          [
            ...ioWrite([`OutS.WriteText('${v}');`], enc),
            `TB.Data.CreateInStream(InS2, TextEncoding::${enc});`,
          ],
          `${n9("TB.Data.Length")} + '|' + H.Bytes(InS, 6) + '|' + H.ReadAll(InS2)`,
          codePage ? { locale: true } : {},
        ),
      );
    }
  }
  add(
    io(
      "Enc",
      "UTF16 read as UTF8",
      [
        ...ioWrite(["OutS.WriteText('a');"], "UTF16"),
        "TB.Data.CreateInStream(InS2, TextEncoding::UTF8);",
      ],
      "H.Bytes(InS2, 6) + '|' + H.ReadAll(InS2)",
    ),
  );
  add(
    io(
      "Enc",
      "UTF8 ae read as UTF16",
      [
        ...ioWrite(["OutS.WriteText('æ');"], "UTF8"),
        "TB.Data.CreateInStream(InS2, TextEncoding::UTF16);",
      ],
      n9("StrLen(H.ReadAll(InS2))"),
    ),
  );
  add(
    io(
      "Enc",
      "UTF8 ae read as Windows",
      [
        ...ioWrite(["OutS.WriteText('æ');"], "UTF8"),
        "TB.Data.CreateInStream(InS2, TextEncoding::Windows);",
      ],
      "H.ReadAll(InS2)",
      { locale: true },
    ),
  );
  add(
    io(
      "Enc",
      "UTF8 ae read without encoding",
      [...ioWrite(["OutS.WriteText('æ');"], "UTF8"), "TB.Data.CreateInStream(InS2);"],
      "H.ReadAll(InS2)",
      // no encoding: the default one decodes the non-ASCII bytes by the OS code page
      { locale: true },
    ),
  );
  add(
    io(
      "Enc",
      "default ae bytes",
      ioWrite(["OutS.WriteText('æ');"]),
      `${n9("TB.Data.Length")} + '|' + H.Bytes(InS, 6)`,
      { locale: true },
    ),
  );
  // --- Blob fields on a real table ---
  {
    const k = ioKey();
    add(
      io(
        "Field",
        "HasValue without CalcFields",
        [`H.InsertBlob(${k}, 'abc');`, `B.Get(${k});`],
        `${n9("B.Data.HasValue")} + '|' + ${n9("B.Data.Length")}`,
        { vars: ['B: Record "IO Blob";'] },
      ),
    );
  }
  {
    const k = ioKey();
    add(
      io(
        "Field",
        "after CalcFields",
        [
          `H.InsertBlob(${k}, 'abc');`,
          `B.Get(${k});`,
          "B.CalcFields(Data);",
          "B.Data.CreateInStream(InS);",
        ],
        `${n9("B.Data.Length")} + '|' + H.ReadAll(InS)`,
        { vars: ['B: Record "IO Blob";'] },
      ),
    );
  }
  {
    const k = ioKey();
    add(
      io(
        "Field",
        "Clear then Modify",
        [
          `H.InsertBlob(${k}, 'abc');`,
          `B.Get(${k});`,
          "Clear(B.Data);",
          "B.Modify();",
          `B.Get(${k});`,
          "B.CalcFields(Data);",
        ],
        n9("B.Data.HasValue"),
        { vars: ['B: Record "IO Blob";'] },
      ),
    );
  }
  {
    const k = ioKey();
    add(
      io(
        "Field",
        "rewrite and Modify",
        [
          `H.InsertBlob(${k}, 'a');`,
          `B.Get(${k});`,
          "B.Data.CreateOutStream(OutS);",
          "OutS.WriteText('bb');",
          "B.Modify();",
          "Clear(B);",
          `B.Get(${k});`,
          "B.CalcFields(Data);",
          "B.Data.CreateInStream(InS);",
        ],
        "H.ReadAll(InS)",
        { vars: ['B: Record "IO Blob";'] },
      ),
    );
  }
  {
    const k = ioKey();
    add(
      io(
        "Field",
        "never written",
        ["B.Init();", `B.Id := ${k};`, "B.Insert();", `B.Get(${k});`, "B.CalcFields(Data);"],
        `${n9("B.Data.HasValue")} + '|' + ${n9("B.Data.Length")}`,
        { vars: ['B: Record "IO Blob";'] },
      ),
    );
  }
  {
    const k = ioKey();
    add(
      io(
        "Field",
        "empty text written",
        [`H.InsertBlob(${k}, '');`, `B.Get(${k});`, "B.CalcFields(Data);"],
        `${n9("B.Data.HasValue")} + '|' + ${n9("B.Data.Length")}`,
        { vars: ['B: Record "IO Blob";'] },
      ),
    );
  }
  {
    const k = ioKey();
    add(
      io(
        "Field",
        "read without CalcFields",
        [`H.InsertBlob(${k}, 'abc');`, `B.Get(${k});`, "B.Data.CreateInStream(InS);"],
        "'[' + H.ReadAll(InS) + ']'",
        { vars: ['B: Record "IO Blob";'] },
      ),
    );
  }
  // --- CopyStream ---
  add(
    io(
      "Copy",
      "whole",
      [
        ...ioWrite(["OutS.WriteText('ab');", "OutS.WriteText();", "OutS.WriteText('cd');"]),
        "TB2.Data.CreateOutStream(OutS2);",
        "CopyStream(OutS2, InS);",
        "TB2.Data.CreateInStream(InS2);",
      ],
      "H.ReadAll(InS2)",
    ),
  );
  add(
    io(
      "Copy",
      "2 bytes",
      [
        ...ioWrite(["OutS.WriteText('abcdef');"]),
        "TB2.Data.CreateOutStream(OutS2);",
        "CopyStream(OutS2, InS, 2);",
        "TB2.Data.CreateInStream(InS2);",
      ],
      `H.ReadAll(InS2) + '|' + H.ReadAll(InS)`,
    ),
  );
  add(
    io(
      "Copy",
      "from empty",
      [
        "TB.Data.CreateInStream(InS);",
        "TB2.Data.CreateOutStream(OutS2);",
        "R := CopyStream(OutS2, InS);",
      ],
      `${n9("R")} + '|' + ${n9("TB2.Data.Length")}`,
    ),
  );
  add(
    io(
      "Copy",
      "returns",
      [
        ...ioWrite(["OutS.WriteText('ab');"]),
        "TB2.Data.CreateOutStream(OutS2);",
        "R := CopyStream(OutS2, InS);",
      ],
      `${n9("R")} + '|' + ${n9("TB2.Data.Length")}`,
    ),
  );
  add(
    io(
      "Copy",
      "after partial read",
      [
        ...ioWrite(["OutS.WriteText('ab');", "OutS.WriteText();", "OutS.WriteText('cd');"]),
        "InS.ReadText(T);",
        "TB2.Data.CreateOutStream(OutS2);",
        "CopyStream(OutS2, InS);",
        "TB2.Data.CreateInStream(InS2);",
      ],
      "H.ReadAll(InS2)",
    ),
  );
  add(
    io(
      "Copy",
      "Temp Blob to Temp Blob",
      [
        "Blob1.CreateOutStream(OutS);",
        "OutS.WriteText('ab');",
        "Blob1.CreateInStream(InS);",
        "Blob2.CreateOutStream(OutS2);",
        "CopyStream(OutS2, InS);",
        "Blob2.CreateInStream(InS2);",
      ],
      `H.ReadAll(InS2) + ${n9("Blob2.Length()")}`,
      { vars: ['Blob1: Codeunit "Temp Blob";', 'Blob2: Codeunit "Temp Blob";'] },
    ),
  );
  // --- Temp Blob ---
  const TEMP_BLOB = { vars: ['Blob1: Codeunit "Temp Blob";'] };
  add(
    io(
      "TempBlob",
      "round trip",
      ["Blob1.CreateOutStream(OutS);", "OutS.WriteText('ab');", "Blob1.CreateInStream(InS);"],
      `H.ReadAll(InS) + ${n9("Blob1.Length()")} + '|' + ${n9("Blob1.HasValue()")}`,
      TEMP_BLOB,
    ),
  );
  add(
    io(
      "TempBlob",
      "empty",
      [],
      `${n9("Blob1.Length()")} + '|' + ${n9("Blob1.HasValue()")}`,
      TEMP_BLOB,
    ),
  );
  add(
    io(
      "TempBlob",
      "UTF16 a",
      ["Blob1.CreateOutStream(OutS, TextEncoding::UTF16);", "OutS.WriteText('a');"],
      n9("Blob1.Length()"),
      TEMP_BLOB,
    ),
  );
  add(
    io(
      "TempBlob",
      "read twice",
      [
        "Blob1.CreateOutStream(OutS);",
        "OutS.WriteText('ab');",
        "Blob1.CreateInStream(InS);",
        "T := H.ReadAll(InS);",
        "Blob1.CreateInStream(InS2);",
      ],
      "T + H.ReadAll(InS2)",
      TEMP_BLOB,
    ),
  );
  // --- Base64 Convert ---
  const B64 = { vars: ['B64: Codeunit "Base64 Convert";'] };
  add(io("Base64", "To abc", [], "B64.ToBase64('abc')", B64));
  add(io("Base64", "From YWJj", [], "B64.FromBase64('YWJj')", B64));
  add(io("Base64", "To ae", [], "B64.ToBase64('æ')", B64));
  add(io("Base64", "To ae UTF8", [], "B64.ToBase64('æ', TextEncoding::UTF8)", B64));
  add(io("Base64", "From w6Y= UTF8", [], "B64.FromBase64('w6Y=', TextEncoding::UTF8)", B64));
  add(io("Base64", "From invalid", [], "B64.FromBase64('not base64!')", B64));
  add(io("Base64", "To empty", [], "'[' + B64.ToBase64('') + ']'", B64));
  add(io("Base64", "From empty", [], "'[' + B64.FromBase64('') + ']'", B64));
  add(io("Base64", "To stream", ioWrite(["OutS.WriteText('abc');"]), "B64.ToBase64(InS)", B64));
  add(
    io(
      "Base64",
      "From to stream",
      [
        "TB.Data.CreateOutStream(OutS);",
        "B64.FromBase64('YWJj', OutS);",
        "TB.Data.CreateInStream(InS);",
      ],
      "H.ReadAll(InS)",
      B64,
    ),
  );
  add(
    io("Base64", "To ae Windows", [], "B64.ToBase64('æ', TextEncoding::Windows)", {
      ...B64,
      locale: true,
    }),
  );
  add(io("Base64", "From padding missing", [], "B64.FromBase64('YWI')", B64));
  // --- XMLport over a stream ---
  const XP = (port: string) => ({ vars: [`Xp: XmlPort "${port}";`, 'Item: Record "IO Item";'] });
  {
    const k = ioKey();
    add(
      io(
        "Xmlport",
        "Export Xml",
        [
          `H.InsertItems('X${k}');`,
          `Item.SetRange(Code, 'X${k}1', 'X${k}9');`,
          "Xp.SetTableView(Item);",
          "TB.Data.CreateOutStream(OutS);",
          "Xp.SetDestination(OutS);",
          "Xp.Export();",
          "TB.Data.CreateInStream(InS);",
        ],
        "H.ReadAll(InS)",
        // the UTF-16 export read through the default encoding: its byte-order mark and NULs decode by the OS code page
        { ...XP("IO Items Xml"), locale: true },
      ),
    );
  }
  {
    const k = ioKey();
    add(
      io(
        "Xmlport",
        "Export Csv",
        [
          `H.InsertItems('X${k}');`,
          `Item.SetRange(Code, 'X${k}1', 'X${k}9');`,
          "Xp.SetTableView(Item);",
          "TB.Data.CreateOutStream(OutS);",
          "Xp.SetDestination(OutS);",
          "Xp.Export();",
          "TB.Data.CreateInStream(InS);",
        ],
        "H.ReadAll(InS)",
        XP("IO Items Csv"),
      ),
    );
  }
  {
    const k = ioKey();
    add(
      io(
        "Xmlport",
        "Import Xml",
        [
          ...ioWrite([
            `OutS.WriteText('<Items><Item><Code>X${k}1</Code><Name>N1</Name></Item><Item><Code>X${k}2</Code><Name>N2</Name></Item></Items>');`,
          ]),
          "Xp.SetSource(InS);",
          "Xp.Import();",
          `Item.SetRange(Code, 'X${k}1', 'X${k}9');`,
        ],
        `${n9("Item.Count()")} + '|' + H.ItemNames('X${k}')`,
        XP("IO Items Xml"),
      ),
    );
  }
  {
    const k = ioKey();
    add(
      io(
        "Xmlport",
        "Import Csv",
        [
          ...ioWrite([
            `OutS.WriteText('X${k}1,N1');`,
            "OutS.WriteText();",
            `OutS.WriteText('X${k}2,N2');`,
          ]),
          "Xp.SetSource(InS);",
          "Xp.Import();",
          `Item.SetRange(Code, 'X${k}1', 'X${k}9');`,
        ],
        `${n9("Item.Count()")} + '|' + H.ItemNames('X${k}')`,
        XP("IO Items Csv"),
      ),
    );
  }
  add(
    io(
      "Xmlport",
      "Import malformed Xml",
      [...ioWrite(["OutS.WriteText('<Items><Item>');"]), "Xp.SetSource(InS);", "Xp.Import();"],
      "'reached'",
      XP("IO Items Xml"),
    ),
  );
  add(
    io(
      "Xmlport",
      "Import empty stream",
      ["TB.Data.CreateInStream(InS);", "Xp.SetSource(InS);", "Xp.Import();"],
      "'reached'",
      XP("IO Items Xml"),
    ),
  );
  {
    const k = ioKey();
    add(
      io(
        "Xmlport",
        "Import Xml with declaration",
        [
          ...ioWrite([
            `OutS.WriteText('<?xml version="1.0" encoding="UTF-8"?><Items><Item><Code>X${k}1</Code><Name>N1</Name></Item></Items>');`,
          ]),
          "Xp.SetSource(InS);",
          "Xp.Import();",
          `Item.SetRange(Code, 'X${k}1', 'X${k}9');`,
        ],
        n9("Item.Count()"),
        XP("IO Items Xml"),
      ),
    );
  }
  return cells;
})();
const IO_HELPER = 51000 + 1 + IO_CELLS.length;
export const IO_STREAMS: Family = {
  name: "io-streams",
  // PR-417: the 6 code-page cells are culture data; measured on bc1 (Linux BC)
  bcMeasured: { ...BC1_LINUX, task: "PR-489" },
  issue: "",
  known: [],
  testPermissions: "Disabled",
  extraIds: 1,
  dependencies: [
    {
      id: "63ca2fa4-4f03-4f2b-a480-172fef340d3f",
      name: "System Application",
      publisher: "Microsoft",
      version: "28.0.0.0",
    },
  ],
  support: `table 51000 "IO Blob"
{
    fields
    {
        field(1; Id; Integer) { }
        field(2; Data; Blob) { }
    }
    keys { key(PK; Id) { Clustered = true; } }
}

table 51001 "IO Item"
{
    fields
    {
        field(1; Code; Code[20]) { }
        field(2; Name; Text[30]) { }
    }
    keys { key(PK; Code) { Clustered = true; } }
}

xmlport 51000 "IO Items Xml"
{
    Format = Xml;
    Direction = Both;
    schema
    {
        textelement(Items)
        {
            tableelement(Item; "IO Item")
            {
                fieldelement(Code; Item.Code) { }
                fieldelement(Name; Item.Name) { }
            }
        }
    }
}

xmlport 51001 "IO Items Csv"
{
    Format = VariableText;
    Direction = Both;
    schema
    {
        textelement(Root)
        {
            tableelement(Item; "IO Item")
            {
                fieldelement(Code; Item.Code) { }
                fieldelement(Name; Item.Name) { }
            }
        }
    }
}

codeunit ${IO_HELPER} "IO Helper"
{
    /// Every line to the end, each followed by '|'.
    procedure ReadAll(var InS: InStream): Text
    var
        Line: Text;
        Result: Text;
    begin
        while not InS.EOS do begin
            InS.ReadText(Line);
            Result += Line + '|';
        end;
        exit(Result);
    end;

    /// The first N bytes as numbers, space separated.
    procedure Bytes(var InS: InStream; N: Integer): Text
    var
        B: Byte;
        V: Integer;
        I: Integer;
        Result: Text;
    begin
        while (I < N) and not InS.EOS do begin
            InS.Read(B);
            V := B;
            Result += Format(V, 0, 9) + ' ';
            I += 1;
        end;
        exit(Result);
    end;

    procedure InsertBlob(K: Integer; V: Text)
    var
        B: Record "IO Blob";
        OutS: OutStream;
    begin
        B.Init();
        B.Id := K;
        B.Data.CreateOutStream(OutS);
        OutS.WriteText(V);
        B.Insert();
    end;

    procedure InsertItems(Stem: Text)
    var
        Item: Record "IO Item";
    begin
        Item.Init();
        Item.Code := CopyStr(Stem + '1', 1, 20);
        Item.Name := 'N1';
        Item.Insert();
        Item.Init();
        Item.Code := CopyStr(Stem + '2', 1, 20);
        Item.Name := 'N2';
        Item.Insert();
    end;

    procedure ItemNames(Stem: Text): Text
    var
        Item: Record "IO Item";
        Result: Text;
    begin
        Item.SetFilter(Code, '%1', Stem + '*');
        if Item.FindSet() then
            repeat
                Result += Item.Code + '=' + Item.Name + ';';
            until Item.Next() = 0;
        exit(Result);
    end;
}
`,
  handles: {},
  cells: IO_CELLS,
};

/**
 * PR-500: errors-temp-2, R1236's follow-up items 2-11 as a second per-cell BC differential. Same rules as errors-temp: a cell
 * that writes a real table counts its own key range (`e2Key`) and never DeleteAll; booleans go through Format(x, 0, 9),
 * while counts and keys are printed bare through %1 (all below 1000, so no locale grouping); each cell reports through `Error('V:[...]')` or fails with the runtime's own error. The two kinds of cell
 * that stopped early on both runtimes in errors-temp are re-shaped: a write inside a try with the return value UNUSED, and
 * Codeunit.Run after a Commit (not after an uncommitted write). Cells that Commit (Run.AfterCommit*, Run.CommitInTarget*,
 * Assert.CommitInside) leave rows behind: on BC run the app again only after uninstalling it WITH its data. Cell i is
 * codeunit BASE_ID + 1 + i; tables 51000-51002; the helper and ten Run targets follow the last cell (`extraIds`).
 */
let e2Next = 0;
/** A fresh key range of 10 for one cell. */
const e2Key = (): number => {
  e2Next += 1;
  return 1000 + e2Next * 10;
};
const E2_VARS = [
  'H: Codeunit "E2 Helper";',
  'Row: Record "E2 Row";',
  'Row2: Record "E2 Row";',
  "R: Boolean;",
];
const e2 = (
  type: string,
  method: string,
  setup: string[],
  call: string,
  vars: string[] = [],
): Cell => ({
  type: `E2 ${type}`,
  method,
  state: "e2",
  vars: [...E2_VARS, ...vars],
  setup,
  call,
});
const e2Range = (k: number): string => `Row2.SetRange("Key", ${k}, ${k + 9});`;
const E2_TMP = ['Tmp: Record "E2 Row" temporary;', 'Tmp2: Record "E2 Row" temporary;'];
const E2_EI = ["EI: ErrorInfo;"];
const E2_TRIG = ['T: Record "E2 Trig" temporary;'];
/** A new row of `Row` with its key, not inserted. */
const e2Row = (k: number): string[] => ["Row.Init();", `Row."Key" := ${k};`];
const E2_CELLS: readonly Cell[] = (() => {
  const cells: Cell[] = [];
  const add = (c: Cell): void => {
    cells.push(c);
  };
  // --- item 2: collectible errors read through a Codeunit.Run boundary ---
  add(
    e2(
      "Collect",
      "HasInRun",
      [...e2Row(1), 'R := Codeunit.Run(Codeunit::"E2 Run Probe", Row);'],
      "Error('V:[%1|%2]', Format(R, 0, 9), Row.Val);",
    ),
  );
  add(e2("Collect", "KeepGoingCount", [], "Error('V:[%1]', H.CollectKeepGoingCount());"));
  add(
    e2(
      "Collect",
      "CountInRun",
      [...e2Row(1), 'R := Codeunit.Run(Codeunit::"E2 Run Collect", Row);'],
      "Error('V:[%1|%2]', Format(R, 0, 9), Row.Val);",
    ),
  );
  // --- item 3: TryFunction, re-shaped (return value unused), Commit, Run ---
  {
    const k = e2Key();
    add(
      e2(
        "Try",
        "WriteUnused",
        [`H.TryInsertOk(${k});`, e2Range(k)],
        "Error('V:[%1]', Row2.Count());",
      ),
    );
  }
  {
    const k = e2Key();
    add(
      e2(
        "Try",
        "WriteUnusedThenError",
        [`asserterror H.TryInsertThenError(${k});`, e2Range(k)],
        "Error('V:[%1|%2]', Row2.Count(), GetLastErrorText());",
      ),
    );
  }
  add(
    e2(
      "Try",
      "CommitInside",
      ["R := H.TryCommit();"],
      "Error('V:[%1|%2]', Format(R, 0, 9), GetLastErrorText());",
    ),
  );
  add(
    e2(
      "Try",
      "CallsRun",
      [...e2Row(1), "R := H.TryRunProbe(Row);"],
      "Error('V:[%1|%2|%3]', Format(R, 0, 9), Row.Val, GetLastErrorText());",
    ),
  );
  add(
    e2(
      "Try",
      "CallsRunErr",
      ["R := H.TryRunErr();"],
      "Error('V:[%1|%2]', Format(R, 0, 9), GetLastErrorText());",
    ),
  );
  // --- item 4: Codeunit.Run ---
  add(
    e2(
      "Run",
      "ProbeSeesLastError",
      [
        "asserterror Error('E2 before');",
        ...e2Row(1),
        'R := Codeunit.Run(Codeunit::"E2 Run Last", Row);',
      ],
      "Error('V:[%1|%2|%3]', Format(R, 0, 9), Row.Val, GetLastErrorText());",
    ),
  );
  add(
    e2(
      "Run",
      "Nested",
      [...e2Row(1), 'R := Codeunit.Run(Codeunit::"E2 Run Nest", Row);'],
      "Error('V:[%1|%2]', Format(R, 0, 9), Row.Val);",
    ),
  );
  add(
    e2(
      "Run",
      "NestedFail",
      [...e2Row(1), 'R := Codeunit.Run(Codeunit::"E2 Run NestFail", Row);'],
      "Error('V:[%1|%2|%3]', Format(R, 0, 9), Row.Val, GetLastErrorText());",
    ),
  );
  for (const [method, target, fails] of [
    ["AfterCommitOk", "E2 Run Ok", false],
    ["AfterCommitFail", "E2 Run Fail", true],
  ] as const) {
    const k = e2Key();
    add(
      e2(
        "Run",
        method,
        [
          `H.InsertRow(${k});`,
          "Commit();",
          ...e2Row(k + 1),
          `R := Codeunit.Run(Codeunit::"${target}", Row);`,
          e2Range(k),
        ],
        fails
          ? "Error('V:[%1|%2|%3]', Format(R, 0, 9), Row2.Count(), GetLastErrorText());"
          : "Error('V:[%1|%2]', Format(R, 0, 9), Row2.Count());",
      ),
    );
  }
  for (const [method, target, fails] of [
    ["CommitInTarget", "E2 Run Commit", true],
    ["CommitInTargetOk", "E2 Run CommitOk", false],
  ] as const) {
    const k = e2Key();
    add(
      e2(
        "Run",
        method,
        [...e2Row(k), `R := Codeunit.Run(Codeunit::"${target}", Row);`, e2Range(k)],
        fails
          ? "Error('V:[%1|%2|%3]', Format(R, 0, 9), Row2.Count(), GetLastErrorText());"
          : "Error('V:[%1|%2]', Format(R, 0, 9), Row2.Count());",
      ),
    );
  }
  // --- item 5: ErrorInfo ---
  add(
    e2(
      "Info",
      "TypeInternal",
      [
        "EI.Message('E2 internal');",
        "EI.ErrorType(ErrorType::Internal);",
        "asserterror Error(EI);",
      ],
      "Error('V:[%1|%2]', GetLastErrorText(), Format(EI.ErrorType, 0, 9));",
      E2_EI,
    ),
  );
  add(
    e2(
      "Info",
      "RecordId",
      [...e2Row(5), "EI.RecordId(Row.RecordId);"],
      "Error('V:[%1|%2]', Format(EI.RecordId.TableNo, 0, 9), Format(EI.RecordId = Row.RecordId, 0, 9));",
      E2_EI,
    ),
  );
  add(
    e2(
      "Info",
      "TableId",
      ["EI.TableId(51000);"],
      "Error('V:[%1]', Format(EI.TableId, 0, 9));",
      E2_EI,
    ),
  );
  add(
    e2("Info", "FieldNo", ["EI.FieldNo(2);"], "Error('V:[%1]', Format(EI.FieldNo, 0, 9));", E2_EI),
  );
  add(
    e2(
      "Info",
      "RefDefaults",
      [],
      "Error('V:[%1|%2|%3]', Format(EI.TableId, 0, 9), Format(EI.FieldNo, 0, 9), Format(EI.RecordId.TableNo, 0, 9));",
      E2_EI,
    ),
  );
  add(e2("Info", "CollectedTitleDetail", [], "Error('V:[%1]', H.CollectedTitleDetail());"));
  add(e2("Info", "CollectedRefs", [], "Error('V:[%1]', H.CollectedRefs());"));
  add(
    e2(
      "Info",
      // `.AsInteger()` does not compile on these two types (AL0132), so the values are read through format 9
      "EnumSetFormat9",
      ["EI.ErrorType(ErrorType::Internal);", "EI.Verbosity(Verbosity::Warning);"],
      "Error('V:[%1|%2]', Format(EI.ErrorType, 0, 9), Format(EI.Verbosity, 0, 9));",
      E2_EI,
    ),
  );
  // --- item 6: collect scopes ---
  add(e2("Collect", "Nested", [], "Error('V:[%1]', H.CollectNested());"));
  add(e2("Collect", "GetClear", [], "Error('V:[%1]', H.CollectGetClear());"));
  add(e2("Collect", "TryInScope", [], "Error('V:[%1]', H.CollectTryInScope());"));
  // --- item 7: a Commit inside the asserterror body ---
  {
    const k = e2Key();
    add(
      e2(
        "Assert",
        "CommitInside",
        [`asserterror H.InsertCommitThenError(${k});`, e2Range(k)],
        "Error('V:[%1|%2]', Row2.Count(), GetLastErrorText());",
      ),
    );
  }
  // --- item 8: triggers of a temporary record ---
  const bad = (n: number): string[] => [
    "T.Init();",
    `T."Key" := ${n};`,
    "T.Val := 'BAD';",
    "T.Insert(false);",
  ];
  add(
    e2(
      "Trig",
      "InsertTrueRow",
      ["T.Init();", 'T."Key" := 1;', "T.Val := 'BAD';", "asserterror T.Insert(true);"],
      "Error('V:[%1|%2]', T.Count(), GetLastErrorText());",
      E2_TRIG,
    ),
  );
  add(
    e2(
      "Trig",
      "ModifyFalseBad",
      [...bad(1), "T.Val := 'BAD';", "T.Modify(false);"],
      "Error('V:[%1|%2]', T.Count(), T.Val);",
      E2_TRIG,
    ),
  );
  add(
    e2(
      "Trig",
      "DeleteFalseBad",
      [...bad(1), "T.Delete(false);"],
      "Error('V:[%1]', T.Count());",
      E2_TRIG,
    ),
  );
  add(
    e2(
      "Trig",
      "DeleteAllTrueBad",
      [...bad(1), ...bad(2), "asserterror T.DeleteAll(true);"],
      "Error('V:[%1|%2]', T.Count(), GetLastErrorText());",
      E2_TRIG,
    ),
  );
  add(
    e2(
      "Trig",
      "DeleteAllFalseBad",
      [...bad(1), ...bad(2), "T.DeleteAll(false);"],
      "Error('V:[%1]', T.Count());",
      E2_TRIG,
    ),
  );
  add(
    e2(
      "Trig",
      "ValidateBad",
      ["T.Init();", 'T."Key" := 1;', "asserterror T.Validate(Val, 'NOPE');"],
      "Error('V:[%1|%2]', GetLastErrorText(), T.Val);",
      E2_TRIG,
    ),
  );
  add(
    e2(
      "Trig",
      "RenameOk",
      ["T.Init();", 'T."Key" := 1;', "T.Val := 'ok';", "T.Insert(false);", "T.Rename(2);"],
      "Error('V:[%1|%2]', T.Count(), T.\"Key\");",
      E2_TRIG,
    ),
  );
  add(
    e2(
      "Trig",
      "RenameBad",
      [...bad(1), "asserterror T.Rename(2);"],
      "Error('V:[%1|%2]', GetLastErrorText(), T.\"Key\");",
      E2_TRIG,
    ),
  );
  // --- item 9: Copy shared, filters on each side ---
  const three = [tmpAdd("Tmp2", 1), tmpAdd("Tmp2", 2), tmpAdd("Tmp2", 3)];
  const filters =
    'Error(\'V:[%1|%2|%3|%4]\', Tmp.Count(), Tmp2.Count(), Tmp.GetFilter("Key"), Tmp2.GetFilter("Key"));';
  add(
    e2(
      "Temp",
      "CopySharedSetRange",
      [...three, "Tmp.Copy(Tmp2, true);", 'Tmp.SetRange("Key", 2);'],
      filters,
      E2_TMP,
    ),
  );
  add(
    e2(
      "Temp",
      "CopySharedSetRangeSource",
      [...three, "Tmp.Copy(Tmp2, true);", 'Tmp2.SetRange("Key", 3);'],
      filters,
      E2_TMP,
    ),
  );
  add(
    e2(
      "Temp",
      "CopySharedResetCopy",
      [...three, 'Tmp2.SetRange("Key", 2);', "Tmp.Copy(Tmp2, true);", "Tmp.Reset();"],
      filters,
      E2_TMP,
    ),
  );
  add(
    e2(
      "Temp",
      "CopySharedResetSource",
      [...three, 'Tmp2.SetRange("Key", 2);', "Tmp.Copy(Tmp2, true);", "Tmp2.Reset();"],
      filters,
      E2_TMP,
    ),
  );
  // --- item 10: var vs value ---
  {
    const k = e2Key();
    add(
      e2(
        "Temp",
        "RealToTempParam",
        [`H.AddByValueTemp(Row, ${k});`, e2Range(k)],
        "Error('V:[%1]', Row2.Count());",
      ),
    );
  }
  add(
    e2(
      "Temp",
      "TempReturn",
      ["Tmp := H.MakeTemp(7);"],
      "Error('V:[%1|%2]', Tmp.Count(), Format(Tmp.IsTemporary, 0, 9));",
      E2_TMP,
    ),
  );
  add(
    e2(
      "Temp",
      "TempReturnToReal",
      ["Row := H.MakeTemp(7);"],
      "Error('V:[%1|%2]', Row.\"Key\", Format(Row.IsTemporary, 0, 9));",
    ),
  );
  // --- item 11: AutoIncrement ---
  add(
    e2(
      "Auto",
      "TempExplicit",
      ["TA.Id := 5;", "TA.Val := 'a';", "TA.Insert();"],
      "Error('V:[%1|%2]', TA.Id, TA.Count());",
      ['TA: Record "E2 Auto" temporary;'],
    ),
  );
  add(
    e2(
      "Auto",
      "TempExplicitThenZero",
      [
        "TA.Id := 5;",
        "TA.Val := 'a';",
        "TA.Insert();",
        "TA.Id := 0;",
        "TA.Val := 'b';",
        "TA.Insert();",
      ],
      "Error('V:[%1|%2]', TA.Id, TA.Count());",
      ['TA: Record "E2 Auto" temporary;'],
    ),
  );
  add(
    e2(
      "Auto",
      "RealAfterRollback",
      [
        "RA.Val := 'a';",
        "RA.Insert();",
        "I1 := RA.Id;",
        "asserterror H.InsertAutoThenError();",
        "RA2.Val := 'c';",
        "RA2.Insert();",
      ],
      "Error('V:[%1]', Format(RA2.Id - I1, 0, 9));",
      ['RA: Record "E2 Auto";', 'RA2: Record "E2 Auto";', "I1: Integer;"],
    ),
  );
  return cells;
})();
const E2_HELPER = 51000 + 1 + E2_CELLS.length;
export const ERRORS_TEMP_2: Family = {
  name: "errors-temp-2",
  issue: "",
  known: [],
  testPermissions: "Disabled",
  extraIds: 11,
  support: `table 51000 "E2 Row"
{
    fields
    {
        field(1; "Key"; Integer) { }
        field(2; Val; Text[30]) { }
    }
    keys { key(PK; "Key") { Clustered = true; } }
}

table 51001 "E2 Auto"
{
    fields
    {
        field(1; Id; Integer) { AutoIncrement = true; }
        field(2; Val; Text[30]) { }
    }
    keys { key(PK; Id) { Clustered = true; } }
}

table 51002 "E2 Trig"
{
    fields
    {
        field(1; "Key"; Integer) { }
        field(2; Val; Text[30])
        {
            trigger OnValidate()
            begin
                if Val = 'NOPE' then
                    Error('E2 validate refused');
            end;
        }
    }
    keys { key(PK; "Key") { Clustered = true; } }

    trigger OnInsert()
    begin
        if Val = 'BAD' then
            Error('E2 insert refused');
    end;

    trigger OnModify()
    begin
        if Val = 'BAD' then
            Error('E2 modify refused');
    end;

    trigger OnDelete()
    begin
        if Val = 'BAD' then
            Error('E2 delete refused');
    end;

    trigger OnRename()
    begin
        if Val = 'BAD' then
            Error('E2 rename refused');
    end;
}

codeunit ${E2_HELPER} "E2 Helper"
{
    [TryFunction]
    procedure TryInsertOk(K: Integer)
    begin
        InsertRow(K);
    end;

    [TryFunction]
    procedure TryInsertThenError(K: Integer)
    begin
        InsertRow(K);
        Error('E2 try failed after insert');
    end;

    [TryFunction]
    procedure TryCommit()
    begin
        Commit();
    end;

    [TryFunction]
    procedure TryRunProbe(var Row: Record "E2 Row")
    begin
        Codeunit.Run(Codeunit::"E2 Run Probe", Row);
    end;

    [TryFunction]
    procedure TryRunErr()
    begin
        Codeunit.Run(Codeunit::"E2 Run Err");
    end;

    [TryFunction]
    procedure TryRaiseCollectible()
    var
        EI: ErrorInfo;
    begin
        EI.Collectible(true);
        EI.Message('E2 try collectible');
        Error(EI);
    end;

    procedure InsertRow(K: Integer)
    var
        Row: Record "E2 Row";
    begin
        Row.Init();
        Row."Key" := K;
        Row.Insert();
    end;

    procedure InsertCommitThenError(K: Integer)
    begin
        InsertRow(K);
        Commit();
        Error('E2 after commit');
    end;

    procedure InsertAutoThenError()
    var
        RA: Record "E2 Auto";
    begin
        RA.Val := 'x';
        RA.Insert();
        Error('E2 auto rolled back');
    end;

    procedure AddByValueTemp(T: Record "E2 Row" temporary; K: Integer)
    begin
        T.Init();
        T."Key" := K;
        T.Insert();
    end;

    procedure MakeTemp(K: Integer) Result: Record "E2 Row" temporary
    begin
        Result.Init();
        Result."Key" := K;
        Result.Insert();
    end;

    [ErrorBehavior(ErrorBehavior::Collect)]
    procedure CollectKeepGoingCount(): Text
    var
        EI: ErrorInfo;
    begin
        EI.Collectible(true);
        EI.Message('E2 g1');
        Error(EI);
        exit(StrSubstNo('%1|%2', Format(GetCollectedErrors().Count(), 0, 9), 'reached'));
    end;

    [ErrorBehavior(ErrorBehavior::Collect)]
    procedure CollectNested(): Text
    var
        EI: ErrorInfo;
        Inner: Text;
    begin
        EI.Collectible(true);
        EI.Message('E2 outer');
        Error(EI);
        Inner := CollectInner();
        exit(StrSubstNo('%1|%2', Inner, Format(GetCollectedErrors().Count(), 0, 9)));
    end;

    [ErrorBehavior(ErrorBehavior::Collect)]
    procedure CollectInner(): Text
    var
        EI: ErrorInfo;
    begin
        EI.Collectible(true);
        EI.Message('E2 inner');
        Error(EI);
        exit(Format(GetCollectedErrors().Count(), 0, 9));
    end;

    [ErrorBehavior(ErrorBehavior::Collect)]
    procedure CollectGetClear(): Text
    var
        EI: ErrorInfo;
        Errs: List of [ErrorInfo];
    begin
        EI.Collectible(true);
        EI.Message('E2 a');
        Error(EI);
        EI.Message('E2 b');
        Error(EI);
        Errs := GetCollectedErrors(true);
        exit(StrSubstNo('%1|%2|%3', Format(Errs.Count(), 0, 9), Format(HasCollectedErrors(), 0, 9), Format(GetCollectedErrors().Count(), 0, 9)));
    end;

    [ErrorBehavior(ErrorBehavior::Collect)]
    procedure CollectTryInScope(): Text
    var
        R: Boolean;
    begin
        R := TryRaiseCollectible();
        exit(StrSubstNo('%1|%2|%3', Format(R, 0, 9), Format(GetCollectedErrors().Count(), 0, 9), GetLastErrorText()));
    end;

    [ErrorBehavior(ErrorBehavior::Collect)]
    procedure CollectedTitleDetail(): Text
    var
        EI: ErrorInfo;
        E: ErrorInfo;
        Errs: List of [ErrorInfo];
    begin
        EI.Collectible(true);
        EI.Title('E2 title');
        EI.Message('E2 body');
        EI.DetailedMessage('E2 detail');
        Error(EI);
        Errs := GetCollectedErrors();
        E := Errs.Get(1);
        exit(StrSubstNo('%1|%2|%3|%4', Format(Errs.Count(), 0, 9), E.Message, E.Title, E.DetailedMessage));
    end;

    [ErrorBehavior(ErrorBehavior::Collect)]
    procedure CollectedRefs(): Text
    var
        EI: ErrorInfo;
        E: ErrorInfo;
        Row: Record "E2 Row";
        Errs: List of [ErrorInfo];
    begin
        Row."Key" := 5;
        EI.Collectible(true);
        EI.Message('E2 refs');
        EI.TableId(51000);
        EI.FieldNo(2);
        EI.RecordId(Row.RecordId);
        Error(EI);
        Errs := GetCollectedErrors();
        E := Errs.Get(1);
        exit(StrSubstNo('%1|%2|%3', Format(E.TableId, 0, 9), Format(E.FieldNo, 0, 9), Format(E.RecordId.TableNo, 0, 9)));
    end;
}

codeunit ${E2_HELPER + 1} "E2 Run Probe"
{
    TableNo = "E2 Row";

    trigger OnRun()
    begin
        Rec.Val := CopyStr(StrSubstNo('%1|%2', Format(HasCollectedErrors(), 0, 9), Format(GetCollectedErrors().Count(), 0, 9)), 1, 30);
    end;
}

codeunit ${E2_HELPER + 2} "E2 Run Last"
{
    TableNo = "E2 Row";

    trigger OnRun()
    begin
        Rec.Val := CopyStr(GetLastErrorText(), 1, 30);
    end;
}

codeunit ${E2_HELPER + 3} "E2 Run Collect"
{
    TableNo = "E2 Row";

    trigger OnRun()
    var
        H: Codeunit "E2 Helper";
    begin
        Rec.Val := CopyStr(H.CollectKeepGoingCount(), 1, 30);
    end;
}

codeunit ${E2_HELPER + 4} "E2 Run Err"
{
    trigger OnRun()
    begin
        Error('E2 run err');
    end;
}

codeunit ${E2_HELPER + 5} "E2 Run Nest"
{
    TableNo = "E2 Row";

    trigger OnRun()
    begin
        if Codeunit.Run(Codeunit::"E2 Run Probe", Rec) then
            Rec.Val := CopyStr('N:' + Rec.Val, 1, 30);
    end;
}

codeunit ${E2_HELPER + 6} "E2 Run NestFail"
{
    TableNo = "E2 Row";

    trigger OnRun()
    var
        Ok: Boolean;
    begin
        Ok := Codeunit.Run(Codeunit::"E2 Run Err");
        Rec.Val := CopyStr(Format(Ok, 0, 9) + '|' + GetLastErrorText(), 1, 30);
    end;
}

codeunit ${E2_HELPER + 7} "E2 Run Commit"
{
    TableNo = "E2 Row";

    trigger OnRun()
    begin
        Rec.Insert();
        Commit();
        Error('E2 after commit');
    end;
}

codeunit ${E2_HELPER + 8} "E2 Run CommitOk"
{
    TableNo = "E2 Row";

    trigger OnRun()
    begin
        Rec.Insert();
        Commit();
    end;
}

codeunit ${E2_HELPER + 9} "E2 Run Ok"
{
    TableNo = "E2 Row";

    trigger OnRun()
    begin
        Rec.Insert();
    end;
}

codeunit ${E2_HELPER + 10} "E2 Run Fail"
{
    TableNo = "E2 Row";

    trigger OnRun()
    begin
        Rec.Insert();
        Error('E2 run failed');
    end;
}
`,
  handles: {},
  cells: E2_CELLS,
};

/**
 * PR-500: io-streams-2, R1238's follow-up cells and cheap gaps as a second per-cell BC differential. Same rules as
 * io-streams: cells that write a real table use their own key (`i2Key`), never DeleteAll; numbers go through Format(x, 0, 9);
 * a code-page decode of a non-ASCII letter is `depends: "locale"` (Linux BC, R1210). Cell i is codeunit BASE_ID + 1 + i;
 * tables 51000-51001, XMLports 51000-51005; the helper codeunit follows the last cell (`extraIds`).
 */
let i2Next = 0;
/** A fresh key for one cell (a Blob row id, and the stem of its item codes). */
const i2Key = (): number => {
  i2Next += 1;
  return 1000 + i2Next * 10;
};
const I2_VARS = [
  'H: Codeunit "I2 Helper";',
  'TB: Record "I2 Blob" temporary;',
  "OutS: OutStream;",
  "InS: InStream;",
  "InS2: InStream;",
  "T: Text;",
  "T2: Text;",
  "N: Integer;",
  "N2: Integer;",
  "N3: Integer;",
];
const i2 = (
  type: string,
  method: string,
  setup: string[],
  expr: string,
  extra: { vars?: string[]; locale?: true } = {},
): Cell => ({
  type: `I2 ${type}`,
  method,
  state: "i2",
  vars: [...I2_VARS, ...(extra.vars ?? [])],
  setup,
  call: `Error('V:[%1]', ${expr});`,
  ...(extra.locale === true ? { depends: "locale" as const } : {}),
});
const I2_CELLS: readonly Cell[] = (() => {
  const cells: Cell[] = [];
  const add = (c: Cell): void => {
    cells.push(c);
  };
  // --- byte dumps: Write of text, and the binary form of each simple type, then Read back ---
  add(
    i2(
      "Bytes",
      "Write ab",
      ioWrite(["OutS.Write('ab');"]),
      `${n9("TB.Data.Length")} + '|' + H.Bytes(InS, 8)`,
    ),
  );
  for (const [method, vars, write, read, back] of [
    ["Integer", [], ["N := 258;", "OutS.Write(N);"], "InS2.Read(N2);", n9("N2")],
    [
      "Char",
      ["Ch: Char;", "Ch2: Char;"],
      ["Ch := 65;", "OutS.Write(Ch);"],
      "InS2.Read(Ch2); N2 := Ch2;",
      n9("N2"),
    ],
    [
      "Boolean",
      ["R2: Boolean;"],
      ["R2 := true;", "OutS.Write(R2);"],
      "R2 := false; InS2.Read(R2);",
      n9("R2"),
    ],
    ["Decimal", ["D: Decimal;"], ["D := 1.5;", "OutS.Write(D);"], "D := 0; InS2.Read(D);", n9("D")],
    [
      "Date",
      ["Dt: Date;"],
      ["Dt := 20260102D;", "OutS.Write(Dt);"],
      "Dt := 0D; InS2.Read(Dt);",
      n9("Dt"),
    ],
  ] as const) {
    add(
      i2(
        "Bytes",
        method,
        [...ioWrite([...write]), "TB.Data.CreateInStream(InS2);", read],
        `${n9("TB.Data.Length")} + '|' + H.Bytes(InS, 24) + '|' + ${back}`,
        { vars: [...vars] },
      ),
    );
  }
  // --- ReadText's count ---
  add(
    i2(
      "ReadText",
      "UTF8 ae count",
      [...ioWrite(["OutS.WriteText('æ');"], "UTF8"), "N := InS.ReadText(T);"],
      `${n9("N")} + '|' + ${n9("StrLen(T)")}`,
    ),
  );
  add(
    i2(
      "ReadText",
      "over CRLF count",
      [
        ...ioWrite(["OutS.WriteText('ab');", "OutS.WriteText();", "OutS.WriteText('cde');"]),
        "N := InS.ReadText(T);",
        "N2 := InS.ReadText(T2);",
      ],
      `${n9("N")} + '|' + ${n9("N2")} + '|' + T + '|' + T2`,
    ),
  );
  for (const [method, code] of [
    ["LF only", 10],
    ["CR only", 13],
  ] as const) {
    add(
      i2(
        "ReadText",
        method,
        [
          "T2 := 'ab cd';",
          `T2[3] := ${code};`,
          ...ioWrite(["OutS.WriteText(T2);"]),
          "N := InS.ReadText(T);",
        ],
        `${n9("TB.Data.Length")} + '|' + T + '|' + ${n9("N")} + '|' + H.ReadAll(InS)`,
      ),
    );
  }
  // --- a byte-order mark at the start of a stream being read ---
  add(
    i2(
      "ReadText",
      "UTF8 BOM",
      [
        "TB.Data.CreateOutStream(OutS);",
        "H.WriteByte(OutS, 239);",
        "H.WriteByte(OutS, 187);",
        "H.WriteByte(OutS, 191);",
        "OutS.WriteText('ab');",
        "TB.Data.CreateInStream(InS, TextEncoding::UTF8);",
        "N := InS.ReadText(T);",
        "if StrLen(T) > 0 then N2 := T[1];",
      ],
      `${n9("StrLen(T)")} + '|' + ${n9("N")} + '|' + ${n9("N2")}`,
    ),
  );
  add(
    i2(
      "ReadText",
      "UTF16 BOM",
      [
        "TB.Data.CreateOutStream(OutS);",
        "H.WriteByte(OutS, 255);",
        "H.WriteByte(OutS, 254);",
        "H.WriteByte(OutS, 97);",
        "H.WriteByte(OutS, 0);",
        "H.WriteByte(OutS, 98);",
        "H.WriteByte(OutS, 0);",
        "TB.Data.CreateInStream(InS, TextEncoding::UTF16);",
        "N := InS.ReadText(T);",
        "if StrLen(T) > 0 then N2 := T[1];",
      ],
      `${n9("StrLen(T)")} + '|' + ${n9("N")} + '|' + ${n9("N2")}`,
    ),
  );
  // --- encodings read from a FRESH stream, as numbers ---
  add(
    i2(
      "Enc",
      "UTF16 read as UTF8 fresh",
      [
        ...ioWrite(["OutS.WriteText('a');"], "UTF16"),
        "TB.Data.CreateInStream(InS2, TextEncoding::UTF8);",
        "T := H.ReadAll(InS2);",
        "if StrLen(T) > 0 then N2 := T[1];",
      ],
      `${n9("StrLen(T)")} + '|' + ${n9("N2")}`,
    ),
  );
  add(
    i2(
      "Enc",
      "UTF8 ae read as UTF16 code point",
      [
        ...ioWrite(["OutS.WriteText('æ');"], "UTF8"),
        "TB.Data.CreateInStream(InS2, TextEncoding::UTF16);",
        "T := H.ReadAll(InS2);",
        "if StrLen(T) > 0 then N2 := T[1];",
      ],
      `${n9("StrLen(T)")} + '|' + ${n9("N2")}`,
    ),
  );
  add(
    i2(
      "Enc",
      "UTF8 ae read as MSDos",
      [
        ...ioWrite(["OutS.WriteText('æ');"], "UTF8"),
        "TB.Data.CreateInStream(InS2, TextEncoding::MSDos);",
        "T := H.ReadAll(InS2);",
        "if StrLen(T) > 0 then N2 := T[1];",
        "if StrLen(T) > 1 then N3 := T[2];",
      ],
      `${n9("StrLen(T)")} + '|' + ${n9("N2")} + '|' + ${n9("N3")}`,
      { locale: true },
    ),
  );
  // --- InStream Length, Position, ResetPosition ---
  const ABC = ioWrite(["OutS.WriteText('ab');", "OutS.WriteText();", "OutS.WriteText('cd');"]);
  add(i2("InStream", "Length", ABC, n9("InS.Length()")));
  add(i2("InStream", "Position at start", ABC, n9("InS.Position()")));
  add(
    i2(
      "InStream",
      "Position after ReadText",
      [...ABC, "InS.ReadText(T);"],
      `${n9("InS.Position()")} + '|' + ${n9("InS.Length()")}`,
    ),
  );
  add(
    i2(
      "InStream",
      "ResetPosition",
      [...ABC, "InS.ReadText(T);", "InS.ResetPosition();"],
      `${n9("InS.Position()")} + '|' + H.ReadAll(InS)`,
    ),
  );
  add(
    i2(
      "InStream",
      "ResetPosition after EOS",
      [...ABC, "T := H.ReadAll(InS);", "InS.ResetPosition();"],
      `${n9("InS.EOS")} + '|' + ${n9("InS.Position()")}`,
    ),
  );
  // --- XMLport ---
  const XP = (port: string, extraVars: string[] = []) => ({
    vars: [`Xp: XmlPort "${port}";`, 'Item: Record "I2 Item";', ...extraVars],
  });
  /** Insert two items, then export them through `Xp` into TB and open TB for reading. */
  const exportSetup = (k: number): string[] => [
    `H.InsertItems('X${k}');`,
    `Item.SetRange(Code, 'X${k}1', 'X${k}9');`,
    "Xp.SetTableView(Item);",
    "TB.Data.CreateOutStream(OutS);",
    "Xp.SetDestination(OutS);",
    "Xp.Export();",
    "TB.Data.CreateInStream(InS);",
  ];
  const exportItem = (k: number, name: string): string[] => [
    `H.InsertItem('X${k}1', '${name}');`,
    `Item.SetRange(Code, 'X${k}1', 'X${k}9');`,
    "Xp.SetTableView(Item);",
    "TB.Data.CreateOutStream(OutS);",
    "Xp.SetDestination(OutS);",
    "Xp.Export();",
    "TB.Data.CreateInStream(InS);",
  ];
  const emptyExport = (k: number): string[] => [
    `Item.SetRange(Code, 'X${k}1', 'X${k}9');`,
    "Xp.SetTableView(Item);",
    "TB.Data.CreateOutStream(OutS);",
    "Xp.SetDestination(OutS);",
    "Xp.Export();",
    "TB.Data.CreateInStream(InS);",
  ];
  {
    const k = i2Key();
    add(
      i2(
        "Xmlport",
        "Xml export first bytes",
        exportSetup(k),
        `${n9("TB.Data.Length")} + '|' + H.Bytes(InS, 12)`,
        XP("I2 Items Xml"),
      ),
    );
  }
  {
    const k = i2Key();
    add(
      i2(
        "Xmlport",
        "Xml export read as UTF16",
        [...exportSetup(k), "TB.Data.CreateInStream(InS2, TextEncoding::UTF16);"],
        "H.ReadAll(InS2)",
        XP("I2 Items Xml"),
      ),
    );
  }
  {
    const k = i2Key();
    add(
      i2(
        "Xmlport",
        "Xml Encoding UTF8",
        [...exportSetup(k), "TB.Data.CreateInStream(InS2, TextEncoding::UTF8);"],
        `${n9("TB.Data.Length")} + '|' + H.Bytes(InS, 12) + '|' + H.ReadAll(InS2)`,
        XP("I2 Items Xml8"),
      ),
    );
  }
  for (const [method, port, locale] of [
    ["Csv UTF8 export", "I2 Csv U8", false],
    ["Csv UTF16 export", "I2 Csv U16", false],
    ["Csv Windows export", "I2 Csv Win", true],
  ] as const) {
    const k = i2Key();
    add(
      i2(
        "Xmlport",
        method,
        exportItem(k, "æ"),
        `${n9("TB.Data.Length")} + '|' + H.Bytes(InS, 40)`,
        { ...XP(port), ...(locale ? { locale: true as const } : {}) },
      ),
    );
  }
  {
    const k = i2Key();
    add(
      i2(
        "Xmlport",
        "Xml 0 rows",
        [...emptyExport(k), "TB.Data.CreateInStream(InS2, TextEncoding::UTF16);"],
        `${n9("TB.Data.Length")} + '|' + H.ReadAll(InS2)`,
        XP("I2 Items Xml"),
      ),
    );
  }
  {
    const k = i2Key();
    add(
      i2(
        "Xmlport",
        "Csv 0 rows",
        emptyExport(k),
        `${n9("TB.Data.Length")} + '|' + H.Bytes(InS, 8)`,
        XP("I2 Items Csv"),
      ),
    );
  }
  {
    const k = i2Key();
    add(
      i2(
        "Xmlport",
        "reimport UTF16 export",
        [
          ...exportSetup(k),
          `H.DeleteItem('X${k}1');`,
          `H.DeleteItem('X${k}2');`,
          "TB.Data.CreateInStream(InS2);",
          "Xp2.SetSource(InS2);",
          "Xp2.Import();",
        ],
        `${n9("Item.Count()")} + '|' + H.ItemNames('X${k}')`,
        XP("I2 Items Xml", ['Xp2: XmlPort "I2 Items Xml";']),
      ),
    );
  }
  for (const [method, name] of [
    ["Csv export comma", "a,b"],
    ["Csv export quote", 'c"d'],
  ] as const) {
    const k = i2Key();
    add(i2("Xmlport", method, exportItem(k, name), "H.ReadAll(InS)", XP("I2 Items Csv")));
  }
  for (const [method, text] of [
    ["Csv import comma", '"a,b"'],
    ["Csv import quote", '"c""d"'],
  ] as const) {
    const k = i2Key();
    add(
      i2(
        "Xmlport",
        method,
        [
          ...ioWrite([`OutS.WriteText('X${k}1,${text}');`]),
          "Xp.SetSource(InS);",
          "Xp.Import();",
          `Item.SetRange(Code, 'X${k}1', 'X${k}9');`,
        ],
        `${n9("Item.Count()")} + '|' + H.ItemNames('X${k}')`,
        XP("I2 Items Csv"),
      ),
    );
  }
  // --- Temp Blob: FromRecord and ToRecordRef ---
  const BLOB = { vars: ['B: Record "I2 Blob";', 'Blob1: Codeunit "Temp Blob";'] };
  for (const [method, calc] of [
    ["FromRecord", true],
    ["FromRecord no CalcFields", false],
  ] as const) {
    const k = i2Key();
    add(
      i2(
        "TempBlob",
        method,
        [
          `H.InsertBlob(${k}, 'abc');`,
          `B.Get(${k});`,
          ...(calc ? ["B.CalcFields(Data);"] : []),
          "Blob1.FromRecord(B, B.FieldNo(Data));",
          "Blob1.CreateInStream(InS);",
        ],
        `H.ReadAll(InS) + ${n9("Blob1.Length()")}`,
        BLOB,
      ),
    );
  }
  {
    const k = i2Key();
    add(
      i2(
        "TempBlob",
        "ToRecordRef",
        [
          "B.Init();",
          `B.Id := ${k};`,
          "B.Insert();",
          "Blob1.CreateOutStream(OutS);",
          "OutS.WriteText('xy');",
          "RR.GetTable(B);",
          "Blob1.ToRecordRef(RR, B.FieldNo(Data));",
          "RR.Modify();",
          "Clear(B);",
          `B.Get(${k});`,
          "B.CalcFields(Data);",
          "B.Data.CreateInStream(InS);",
        ],
        `H.ReadAll(InS) + ${n9("B.Data.Length")}`,
        { vars: [...BLOB.vars, "RR: RecordRef;"] },
      ),
    );
  }
  return cells;
})();
const I2_HELPER = 51000 + 1 + I2_CELLS.length;
export const IO_STREAMS_2: Family = {
  name: "io-streams-2",
  // PR-500: the 2 code-page cells are culture data; to be measured on a Linux BC (R1210)
  bcMeasured: { ...BC1_LINUX, task: "PR-500" },
  issue: "",
  known: [],
  testPermissions: "Disabled",
  extraIds: 1,
  dependencies: [
    {
      id: "63ca2fa4-4f03-4f2b-a480-172fef340d3f",
      name: "System Application",
      publisher: "Microsoft",
      version: "28.0.0.0",
    },
  ],
  support: `table 51000 "I2 Blob"
{
    fields
    {
        field(1; Id; Integer) { }
        field(2; Data; Blob) { }
    }
    keys { key(PK; Id) { Clustered = true; } }
}

table 51001 "I2 Item"
{
    fields
    {
        field(1; Code; Code[20]) { }
        field(2; Name; Text[30]) { }
    }
    keys { key(PK; Code) { Clustered = true; } }
}

xmlport 51000 "I2 Items Xml"
{
    Format = Xml;
    Direction = Both;
    schema
    {
        textelement(Items)
        {
            tableelement(Item; "I2 Item")
            {
                fieldelement(Code; Item.Code) { }
                fieldelement(Name; Item.Name) { }
            }
        }
    }
}

xmlport 51001 "I2 Items Csv"
{
    Format = VariableText;
    Direction = Both;
    schema
    {
        textelement(Root)
        {
            tableelement(Item; "I2 Item")
            {
                fieldelement(Code; Item.Code) { }
                fieldelement(Name; Item.Name) { }
            }
        }
    }
}

xmlport 51002 "I2 Items Xml8"
{
    Format = Xml;
    Direction = Both;
    Encoding = UTF8;
    schema
    {
        textelement(Items)
        {
            tableelement(Item; "I2 Item")
            {
                fieldelement(Code; Item.Code) { }
                fieldelement(Name; Item.Name) { }
            }
        }
    }
}

xmlport 51003 "I2 Csv U8"
{
    Format = VariableText;
    Direction = Both;
    TextEncoding = UTF8;
    schema
    {
        textelement(Root)
        {
            tableelement(Item; "I2 Item")
            {
                fieldelement(Code; Item.Code) { }
                fieldelement(Name; Item.Name) { }
            }
        }
    }
}

xmlport 51004 "I2 Csv U16"
{
    Format = VariableText;
    Direction = Both;
    TextEncoding = UTF16;
    schema
    {
        textelement(Root)
        {
            tableelement(Item; "I2 Item")
            {
                fieldelement(Code; Item.Code) { }
                fieldelement(Name; Item.Name) { }
            }
        }
    }
}

xmlport 51005 "I2 Csv Win"
{
    Format = VariableText;
    Direction = Both;
    TextEncoding = WINDOWS;
    schema
    {
        textelement(Root)
        {
            tableelement(Item; "I2 Item")
            {
                fieldelement(Code; Item.Code) { }
                fieldelement(Name; Item.Name) { }
            }
        }
    }
}

codeunit ${I2_HELPER} "I2 Helper"
{
    /// Every line to the end, each followed by '|'.
    procedure ReadAll(var InS: InStream): Text
    var
        Line: Text;
        Result: Text;
    begin
        while not InS.EOS do begin
            InS.ReadText(Line);
            Result += Line + '|';
        end;
        exit(Result);
    end;

    /// The first N bytes as numbers, space separated.
    procedure Bytes(var InS: InStream; N: Integer): Text
    var
        B: Byte;
        V: Integer;
        I: Integer;
        Result: Text;
    begin
        while (I < N) and not InS.EOS do begin
            InS.Read(B);
            V := B;
            Result += Format(V, 0, 9) + ' ';
            I += 1;
        end;
        exit(Result);
    end;

    procedure WriteByte(var OutS: OutStream; V: Integer)
    var
        B: Byte;
    begin
        B := V;
        OutS.Write(B);
    end;

    procedure InsertBlob(K: Integer; V: Text)
    var
        B: Record "I2 Blob";
        OutS: OutStream;
    begin
        B.Init();
        B.Id := K;
        B.Data.CreateOutStream(OutS);
        OutS.WriteText(V);
        B.Insert();
    end;

    procedure InsertItem(C: Text; Name: Text)
    var
        Item: Record "I2 Item";
    begin
        Item.Init();
        Item.Code := CopyStr(C, 1, 20);
        Item.Name := CopyStr(Name, 1, 30);
        Item.Insert();
    end;

    procedure InsertItems(Stem: Text)
    begin
        InsertItem(Stem + '1', 'N1');
        InsertItem(Stem + '2', 'N2');
    end;

    procedure DeleteItem(C: Text)
    var
        Item: Record "I2 Item";
    begin
        if Item.Get(CopyStr(C, 1, 20)) then
            Item.Delete();
    end;

    procedure ItemNames(Stem: Text): Text
    var
        Item: Record "I2 Item";
        Result: Text;
    begin
        Item.SetFilter(Code, '%1', Stem + '*');
        if Item.FindSet() then
            repeat
                Result += Item.Code + '=' + Item.Name + ';';
            until Item.Next() = 0;
        exit(Result);
    end;
}
`,
  handles: {},
  cells: I2_CELLS,
};

/**
 * PR-523: queries, the first generated BC differential over Query objects (pre-commitment
 * docs/superpowers/specs/2026-11-29-pr523-query-report-differentials.md). Invented AL: a header table, a line table (with
 * FlowFields on the header) and 22 Query objects. Every cell seeds ONE key range of 100 (`qKey`: header keys K+1..K+3, line
 * keys K+11..K+31, an orphan line K+31 whose header key K+9 has no header), reads only that range and never DeleteAlls a
 * real table; the rows roll back with the test. Numbers go through Format(x, 0, 9). A query reads in no fixed order unless
 * OrderBy (or a group) fixes it, so an unordered answer is collected into a temporary table and read back sorted by its
 * integer columns. Cell i is codeunit BASE_ID + 1 + i; tables 51000-51002, queries 51000-51021; the helper codeunit follows
 * the last cell (`extraIds`).
 */
let qNext = 0;
/** A fresh key range of 100 for one cell. */
const qKey = (): number => {
  qNext += 1;
  return 1000 + qNext * 100;
};
const qDefs: string[] = [];
/** One Query object (ids run from 51000 in declaration order); `head` holds its query-level properties. */
const defQuery = (name: string, head: string[], items: string): string => {
  qDefs.push(`query ${51000 + qDefs.length} "${name}"
{
    QueryType = Normal;
${head.map((h) => `    ${h}\n`).join("")}
    elements
    {
${items}
    }
}
`);
  return name;
};
const Q_LCOLS = `            column(HK; "Header Key") { }
            column(LK; "Line Key") { }
            column(Qty; Qty) { }
            column(Cat; Cat) { }`;
const qLines = (name: string, head: string[] = [], dataitemProps = "", cols = Q_LCOLS): string =>
  defQuery(
    name,
    head,
    `        dataitem(L; "Q Line")
        {
${dataitemProps}${cols}
        }`,
  );
const Q_LINES = qLines("Q Lines");
const Q_ORD_ASC = qLines("Q Ord Asc", ["OrderBy = ascending(LK);"]);
const Q_ORD_DESC = qLines("Q Ord Desc", ["OrderBy = descending(LK);"]);
const Q_ORD_MULTI = qLines("Q Ord Multi", ["OrderBy = ascending(Cat), descending(LK);"]);
const Q_TOP_ASC = qLines("Q Top Asc", ["TopNumberOfRows = 3;", "OrderBy = ascending(LK);"]);
const Q_TOP_DESC = qLines("Q Top Desc", ["TopNumberOfRows = 2;", "OrderBy = descending(LK);"]);
const Q_FILT_COL = qLines(
  "Q Filt Col",
  [],
  "",
  Q_LCOLS.replace("column(Qty; Qty) { }", "column(Qty; Qty) { ColumnFilter = Qty = filter(>=6); }"),
);
const Q_FILT_DIT = qLines(
  "Q Filt Dit",
  [],
  "            DataItemTableFilter = Cat = filter('A');\n",
);
/** A one-aggregate query over the lines, filtered through a `filter` element (no column, so no grouping). */
const qAgg = (name: string, method: string, field: string): string =>
  defQuery(
    name,
    [],
    `        dataitem(L; "Q Line")
        {
            filter(FK; "Line Key") { }
            column(V${field === "" ? "" : `; ${field}`}) { Method = ${method}; }
        }`,
  );
const Q_AGG = (
  [
    ["Sum", "Qty"],
    ["Count", ""],
    ["Min", "Qty"],
    ["Max", "Qty"],
    ["Average", "Qty"],
  ] as const
).map(([m, field]) => qAgg(`Q Agg ${m === "Average" ? "Avg" : m}`, m, field));
const Q_GRP_ITEMS = `        dataitem(L; "Q Line")
        {
            filter(FK; "Line Key") { }
            column(Cat; Cat) { }
            column(S; Qty) { Method = Sum; }
            column(C) { Method = Count; }
        }`;
const Q_AGG_GRP = defQuery("Q Agg Grp", ["OrderBy = ascending(Cat);"], Q_GRP_ITEMS);
// ascending on the aggregate: the sums are A 18, B 16, C 8, so C, B, A (the grouping order of Q Agg Grp is A, B, C)
const Q_AGG_ORD = defQuery("Q Agg Ord", ["OrderBy = ascending(S), ascending(Cat);"], Q_GRP_ITEMS);
const Q_HDR_FLOW = defQuery(
  "Q Hdr Flow",
  [],
  `        dataitem(H; "Q Header")
        {
            column(HK; "Key") { }
            column(LS; "Line Sum") { }
            column(LC; "Line Count") { }
        }`,
);
/** Header with its lines; `jt` is the line data item's SqlJoinType. */
const qJoin = (name: string, jt: string, k?: number): string =>
  defQuery(
    name,
    [],
    `        dataitem(H; "Q Header")
        {
${k === undefined ? "" : `            DataItemTableFilter = "Key" = filter(${k}..${k + 99});\n`}            column(HK; "Key") { }
            dataitem(L; "Q Line")
            {
${jt === "CrossJoin" ? "" : '                DataItemLink = "Header Key" = H."Key";\n'}${k === undefined ? "" : `                DataItemTableFilter = "Line Key" = filter(${k}..${k + 99});\n`}                SqlJoinType = ${jt};
                column(LK; "Line Key") { }
                column(Qty; Qty) { }
            }
        }`,
  );
/** Unfiltered joins: Cross, and the two outer joins the *Only cells filter on a column. */
const Q_JOINS = (["LeftOuter", "RightOuter", "Cross"] as const).map((t) =>
  qJoin(`Q Join ${t}`, `${t}Join`),
);
const Q_JOIN_SUM = defQuery(
  "Q Join Sum",
  [],
  `        dataitem(H; "Q Header")
        {
            column(HK; "Key") { }
            dataitem(L; "Q Line")
            {
                DataItemLink = "Header Key" = H."Key";
                SqlJoinType = LeftOuterJoin;
                column(SQ; Qty) { Method = Sum; }
                column(LC) { Method = Count; }
            }
        }`,
);
const Q_VARS = [
  'H: Codeunit "Q Helper";',
  'Out: Record "Q Out" temporary;',
  "T: Text;",
  "N: Integer;",
  "R: Boolean;",
  "R2: Boolean;",
];
const q = (type: string, method: string, query: string, setup: string[], expr: string): Cell => ({
  type: `Q ${type}`,
  method,
  state: "q",
  vars: [...Q_VARS, `Q: Query "${query}";`],
  setup,
  call: `Error('V:[%1]', ${expr});`,
});
const qSeed = (k: number): string => `H.Seed(${k});`;
const qRange = (k: number): string => `Q.SetRange(LK, ${k}, ${k + 99});`;
/** Read every row of Q Lines into N and Out. */
const Q_ALL = "while Q.Read() do begin N += 1; H.Add(Out, Q.HK, Q.LK, Q.Qty); end;";
const Q_ANSWER = `${f9("N")} + '|' + H.Dump(Out)`;
/** Read every row in the order the query gives, as key:category. */
const Q_ORDERED = "while Q.Read() do T += Format(Q.LK, 0, 9) + ':' + Q.Cat + ';';";
const Q_GROUPED =
  "while Q.Read() do T += Q.Cat + ':' + Format(Q.S, 0, 9) + ':' + Format(Q.C, 0, 9) + ';';";
const Q_JOINED = "while Q.Read() do begin N += 1; H.Add(Out, Q.HK, Q.LK, Q.Qty); end;";
const Q_CELLS: readonly Cell[] = (() => {
  const cells: Cell[] = [];
  const add = (c: Cell): void => {
    cells.push(c);
  };
  // --- the lifecycle ---
  {
    const k = qKey();
    add(
      q(
        "Life",
        "ReadAll",
        Q_LINES,
        [qSeed(k), qRange(k), "Q.Open();", Q_ALL, "Q.Close();"],
        Q_ANSWER,
      ),
    );
  }
  {
    const k = qKey();
    add(
      q(
        "Life",
        "ReadAfterEnd",
        Q_LINES,
        [qSeed(k), qRange(k), "Q.Open();", Q_ALL, "R := Q.Read();", "Q.Close();"],
        `${f9("N")} + '|' + ${f9("R")}`,
      ),
    );
  }
  {
    const k = qKey();
    add(
      q(
        "Life",
        "ReadAfterClose",
        Q_LINES,
        [qSeed(k), qRange(k), "Q.Open();", "Q.Close();", "R := H.TryRead(Q);"],
        `${f9("R")} + '|' + GetLastErrorText()`,
      ),
    );
  }
  {
    const k = qKey();
    add(
      q(
        "Life",
        "Reopen",
        Q_LINES,
        [
          qSeed(k),
          qRange(k),
          "Q.Open();",
          "R := Q.Read();",
          "R2 := Q.Read();",
          "Q.Close();",
          "Q.Open();",
          Q_ALL,
          "Q.Close();",
        ],
        `${f9("R")} + '|' + ${f9("R2")} + '|' + ${Q_ANSWER}`,
      ),
    );
  }
  {
    const k = qKey();
    add(
      q(
        "Life",
        "OpenTwice",
        Q_LINES,
        [
          qSeed(k),
          qRange(k),
          "Q.Open();",
          "R := Q.Read();",
          "R2 := H.TryOpen(Q);",
          "while Q.Read() do N += 1;",
          "Q.Close();",
        ],
        `${f9("R")} + '|' + ${f9("R2")} + '|' + GetLastErrorText() + '|' + ${f9("N")}`,
      ),
    );
  }
  {
    const k = qKey();
    add(
      q(
        "Life",
        "SetRangeAfterOpen",
        Q_LINES,
        [
          qSeed(k),
          qRange(k),
          "Q.Open();",
          `R := H.TrySetRange(Q, ${k + 11}, ${k + 12});`,
          Q_ALL,
          "Q.Close();",
        ],
        `${f9("R")} + '|' + GetLastErrorText() + '|' + ${Q_ANSWER}`,
      ),
    );
  }
  add(
    q(
      "Life",
      "ReadWithoutOpen",
      Q_LINES,
      ["R := H.TryRead(Q);"],
      `${f9("R")} + '|' + GetLastErrorText()`,
    ),
  );
  // --- each column Method, over rows and over no rows ---
  for (const [i, m] of ["Sum", "Count", "Min", "Max", "Avg"].entries()) {
    for (const rows of [true, false]) {
      const k = qKey();
      add(
        q(
          "Agg",
          `${m} ${rows ? "rows" : "no rows"}`,
          Q_AGG[i] ?? "",
          [
            ...(rows ? [qSeed(k)] : []),
            `Q.SetRange(FK, ${k}, ${k + 99});`,
            "Q.Open();",
            "R := Q.Read();",
            "if R then T := Format(Q.V, 0, 9) else T := 'none';",
            "R2 := Q.Read();",
            "Q.Close();",
          ],
          `${f9("R")} + '|' + T + '|' + ${f9("R2")}`,
        ),
      );
    }
  }
  // --- grouping, and a HAVING-like filter on an aggregate ---
  for (const [method, filter] of [
    ["ByCat", ""],
    ["HavingSumRange", "Q.SetRange(S, 10, 100);"],
    ["HavingCountFilter", "Q.SetFilter(C, '>=2');"],
    ["HavingCountOne", "Q.SetRange(C, 1);"],
    ["CatRange", "Q.SetRange(Cat, 'A', 'B');"],
  ] as const) {
    const k = qKey();
    add(
      q(
        "Group",
        method,
        Q_AGG_GRP,
        [
          qSeed(k),
          `Q.SetRange(FK, ${k}, ${k + 99});`,
          ...(filter === "" ? [] : [filter]),
          "Q.Open();",
          Q_GROUPED,
          "Q.Close();",
        ],
        "T",
      ),
    );
  }
  // --- the OrderBy property, and TopNumberOfRows ---
  for (const [method, query] of [
    ["Asc", Q_ORD_ASC],
    ["Desc", Q_ORD_DESC],
    ["CatThenKeyDesc", Q_ORD_MULTI],
  ] as const) {
    const k = qKey();
    add(
      q("Order", method, query, [qSeed(k), qRange(k), "Q.Open();", Q_ORDERED, "Q.Close();"], "T"),
    );
  }
  {
    const k = qKey();
    add(
      q(
        "Order",
        "OnAggregate",
        Q_AGG_ORD,
        [qSeed(k), `Q.SetRange(FK, ${k}, ${k + 99});`, "Q.Open();", Q_GROUPED, "Q.Close();"],
        "T",
      ),
    );
  }
  for (const [method, query, lo, hi, seed] of [
    ["Asc3", Q_TOP_ASC, 0, 99, true],
    ["Desc2", Q_TOP_DESC, 0, 99, true],
    ["FewerRows", Q_TOP_ASC, 11, 12, true],
    ["NoRows", Q_TOP_ASC, 0, 99, false],
  ] as const) {
    const k = qKey();
    add(
      q(
        "Top",
        method,
        query,
        [
          ...(seed ? [qSeed(k)] : []),
          `Q.SetRange(LK, ${k + lo}, ${k + hi});`,
          "Q.Open();",
          Q_ORDERED,
          "Q.Close();",
        ],
        "T",
      ),
    );
  }
  // --- filters: SetRange and SetFilter on columns, the ColumnFilter and DataItemTableFilter properties ---
  for (const [method, query, filters] of [
    ["SetRangeSingle", Q_LINES, (k: number) => [`Q.SetRange(LK, ${k + 21});`]],
    ["SetRangeBounds", Q_LINES, (k: number) => [`Q.SetRange(LK, ${k + 12}, ${k + 22});`]],
    ["SetFilterOr", Q_LINES, (k: number) => [qRange(k), "Q.SetFilter(Cat, 'A|C');"]],
    ["SetFilterNot", Q_LINES, (k: number) => [qRange(k), "Q.SetFilter(Cat, '<>A');"]],
    [
      "Combined",
      Q_LINES,
      (k: number) => [qRange(k), "Q.SetFilter(Qty, '>=6');", "Q.SetRange(Cat, 'A');"],
    ],
    [
      "ClearFilter",
      Q_LINES,
      (k: number) => [qRange(k), "Q.SetRange(Cat, 'A');", "Q.SetRange(Cat);"],
    ],
    ["ColumnFilterProp", Q_FILT_COL, (k: number) => [qRange(k)]],
    ["DataItemTableFilterProp", Q_FILT_DIT, (k: number) => [qRange(k)]],
    ["ColumnFilterThenSetRange", Q_FILT_COL, (k: number) => [qRange(k), "Q.SetRange(Qty, 2, 4);"]],
    [
      "DataItemTableFilterThenSetRange",
      Q_FILT_DIT,
      (k: number) => [qRange(k), "Q.SetRange(Cat, 'B');"],
    ],
  ] as const) {
    const k = qKey();
    add(
      q(
        "Filter",
        method,
        query,
        [qSeed(k), ...filters(k), "Q.Open();", Q_ALL, "Q.Close();"],
        Q_ANSWER,
      ),
    );
  }
  {
    const k = qKey();
    add(
      q(
        "Filter",
        "ChangedAfterClose",
        Q_LINES,
        [
          qSeed(k),
          qRange(k),
          "Q.Open();",
          Q_ALL,
          "Q.Close();",
          `Q.SetRange(LK, ${k + 11}, ${k + 12});`,
          "N := 0;",
          "Out.DeleteAll();",
          "Q.Open();",
          Q_ALL,
          "Q.Close();",
        ],
        Q_ANSWER,
      ),
    );
  }
  // --- a query column over a FlowField, and a filter over it ---
  for (const [method, filter] of [
    ["Columns", ""],
    ["FilterOnSum", "Q.SetRange(LS, 10, 100);"],
    ["FilterOnCount", "Q.SetRange(LC, 0);"],
  ] as const) {
    const k = qKey();
    add(
      q(
        "Flow",
        method,
        Q_HDR_FLOW,
        [
          qSeed(k),
          `Q.SetRange(HK, ${k}, ${k + 99});`,
          ...(filter === "" ? [] : [filter]),
          "Q.Open();",
          "while Q.Read() do begin N += 1; H.Add(Out, Q.HK, Q.LC, Q.LS); end;",
          "Q.Close();",
        ],
        Q_ANSWER,
      ),
    );
  }
  // --- joins: each SqlJoinType, with unmatched rows on each side (header k+3 has no lines; line k+31 has no header) ---
  // The range is a DataItemTableFilter on each data item's OWN key (not a filter on the joined key, which would drop the
  // null side): Inner 5 rows, LeftOuter adds header k+3, RightOuter adds the orphan line k+31, FullOuter both.
  for (const t of ["Inner", "LeftOuter", "RightOuter", "FullOuter"]) {
    const k = qKey();
    add(
      q(
        "Join",
        t,
        qJoin(`Q JoinR ${t}`, `${t}Join`, k),
        [qSeed(k), "Q.Open();", Q_JOINED, "Q.Close();"],
        Q_ANSWER,
      ),
    );
  }
  {
    const k = qKey();
    add(
      q(
        "Join",
        "Cross",
        Q_JOINS[2] ?? "",
        [
          qSeed(k),
          `Q.SetRange(HK, ${k}, ${k + 99});`,
          `Q.SetRange(LK, ${k}, ${k + 99});`,
          "Q.Open();",
          Q_JOINED,
          "Q.Close();",
        ],
        Q_ANSWER,
      ),
    );
  }
  for (const [method, query, filter] of [
    ["LeftHeaderOnly", Q_JOINS[0], (k: number) => `Q.SetRange(HK, ${k}, ${k + 99});`],
    ["RightLineOnly", Q_JOINS[1], (k: number) => `Q.SetRange(LK, ${k}, ${k + 99});`],
  ] as const) {
    const k = qKey();
    add(
      q(
        "Join",
        method,
        query ?? "",
        [qSeed(k), filter(k), "Q.Open();", Q_JOINED, "Q.Close();"],
        Q_ANSWER,
      ),
    );
  }
  {
    const k = qKey();
    add(
      q(
        "Join",
        "LeftSumGrouped",
        Q_JOIN_SUM,
        [
          qSeed(k),
          `Q.SetRange(HK, ${k}, ${k + 99});`,
          "Q.Open();",
          "while Q.Read() do begin N += 1; H.Add(Out, Q.HK, Q.LC, Q.SQ); end;",
          "Q.Close();",
        ],
        Q_ANSWER,
      ),
    );
  }
  return cells;
})();
const Q_HELPER = 51000 + 1 + Q_CELLS.length;
export const QUERIES: Family = {
  name: "queries",
  issue: "",
  known: [],
  testPermissions: "Disabled",
  extraIds: 1,
  support: `table 51000 "Q Header"
{
    fields
    {
        field(1; "Key"; Integer) { }
        field(2; Name; Text[30]) { }
        field(10; "Line Sum"; Decimal)
        {
            FieldClass = FlowField;
            CalcFormula = sum("Q Line".Qty where("Header Key" = field("Key")));
            Editable = false;
        }
        field(11; "Line Count"; Integer)
        {
            FieldClass = FlowField;
            CalcFormula = count("Q Line" where("Header Key" = field("Key")));
            Editable = false;
        }
    }
    keys { key(PK; "Key") { Clustered = true; } }
}

table 51001 "Q Line"
{
    fields
    {
        field(1; "Line Key"; Integer) { }
        field(2; "Header Key"; Integer) { }
        field(3; Qty; Decimal) { }
        field(4; Cat; Code[10]) { }
    }
    keys
    {
        key(PK; "Line Key") { Clustered = true; }
        key(HK; "Header Key") { }
    }
}

table 51002 "Q Out"
{
    fields
    {
        field(1; Seq; Integer) { }
        field(2; A; Integer) { }
        field(3; B; Integer) { }
        field(4; C; Decimal) { }
    }
    keys
    {
        key(PK; Seq) { Clustered = true; }
        key(Sort; A, B, C) { }
    }
}

${qDefs.join("\n")}
codeunit ${Q_HELPER} "Q Helper"
{
    procedure Seed(K: Integer)
    begin
        Hdr(K + 1, 'H1');
        Hdr(K + 2, 'H2');
        Hdr(K + 3, 'H3');
        Ln(K + 11, K + 1, 2, 'A');
        Ln(K + 12, K + 1, 4, 'B');
        Ln(K + 21, K + 2, 6, 'A');
        Ln(K + 22, K + 2, 8, 'C');
        Ln(K + 23, K + 2, 10, 'A');
        Ln(K + 31, K + 9, 12, 'B');
    end;

    local procedure Hdr(K: Integer; Name: Text[30])
    var
        Header: Record "Q Header";
    begin
        Header.Init();
        Header."Key" := K;
        Header.Name := Name;
        Header.Insert();
    end;

    local procedure Ln(K: Integer; HeaderKey: Integer; Qty: Decimal; Cat: Code[10])
    var
        Line: Record "Q Line";
    begin
        Line.Init();
        Line."Line Key" := K;
        Line."Header Key" := HeaderKey;
        Line.Qty := Qty;
        Line.Cat := Cat;
        Line.Insert();
    end;

    procedure Add(var Out: Record "Q Out" temporary; A: Integer; B: Integer; C: Decimal)
    begin
        Out.Init();
        Out.Seq := Out.Count() + 1;
        Out.A := A;
        Out.B := B;
        Out.C := C;
        Out.Insert();
    end;

    procedure Dump(var Out: Record "Q Out" temporary): Text
    var
        T: Text;
    begin
        Out.SetCurrentKey(A, B, C);
        if Out.FindSet() then
            repeat
                T += Format(Out.A, 0, 9) + ':' + Format(Out.B, 0, 9) + ':' + Format(Out.C, 0, 9) + ';';
            until Out.Next() = 0;
        exit(T);
    end;

    [TryFunction]
    procedure TryRead(var Q: Query "${Q_LINES}")
    begin
        Q.Read();
    end;

    [TryFunction]
    procedure TryOpen(var Q: Query "${Q_LINES}")
    begin
        Q.Open();
    end;

    [TryFunction]
    procedure TrySetRange(var Q: Query "${Q_LINES}"; Lo: Integer; Hi: Integer)
    begin
        Q.SetRange(LK, Lo, Hi);
    end;
}
`,
  handles: {},
  cells: Q_CELLS,
};

/**
 * PR-523: report-items, the first generated BC differential over report data items (pre-commitment
 * docs/superpowers/specs/2026-11-29-pr523-query-report-differentials.md). Invented ProcessingOnly reports (no layout, so no
 * rendering can differ) write what each trigger sees into a SingleInstance capture codeunit (`RI Capture`), and the cell runs
 * ONE report with the request page off (`Report.Run(id, false, false)`) and reads the capture. Three non-processing reports
 * are answered through `Report.SaveAsXml`, read back for VALUES only (an XPath over the column names, never the raw XML).
 * Every cell that reads tables seeds ONE key range of 100 (`riKey`: parent keys K+1..K+4, child keys K+11..K+31), tells the
 * capture codeunit the range (each report's data item filters its key to it in OnPreDataItem) and never DeleteAlls a real
 * table; the rows roll back with the test. The Integer and temporary data items use no table range. Numbers go through
 * Format(x, 0, 9). Cell i is codeunit BASE_ID + 1 + i; tables 51000-51002, reports 51000-51032; the capture codeunit and the
 * helper follow the last cell (`extraIds`).
 */
let riNext = 0;
/** A fresh key range of 100 for one cell. */
const riKey = (): number => {
  riNext += 1;
  return 1000 + riNext * 100;
};
const riReportDefs: string[] = [];
const riLines = (ls: readonly string[], indent: string): string =>
  ls.map((l) => `${indent}${l}\n`).join("");
const riDefReport = (
  name: string,
  dataset: string,
  vars: readonly string[] = [],
  processing = true,
): string => {
  riReportDefs.push(`report ${51000 + riReportDefs.length} "${name}"
{
${processing ? "    ProcessingOnly = true;" : "    UsageCategory = None;"}

    dataset
    {
${dataset}
    }
${
  processing
    ? `
    var
        Cap: Codeunit "RI Capture";
${riLines(vars, "        ")}
    trigger OnPreReport()
    begin
        Cap.Add('<');
    end;

    trigger OnPostReport()
    begin
        Cap.Add('>');
    end;
`
    : ""
}}
`);
  return name;
};
/** One data item whose triggers write to the capture; by default the parent table, filtered to the cell's key range. */
const riItem = (o: {
  name?: string;
  table?: string;
  props?: readonly string[];
  pre?: readonly string[];
  after?: readonly string[];
  child?: string;
  range?: boolean;
}): string => {
  const name = o.name ?? "P";
  const pre = [
    ...(o.range === false ? [] : [`${name}.SetRange("Key", Cap.Lo(), Cap.Hi());`]),
    ...(o.pre ?? []),
  ];
  const after = o.after ?? [`Cap.Add('${name}' + Format(${name}."Key", 0, 9));`];
  return `        dataitem(${name}; "${o.table ?? "RI Parent"}")
        {
${riLines(o.props ?? [], "            ")}${o.child ?? ""}
            trigger OnPreDataItem()
            begin
${riLines(pre, "                ")}            end;

            trigger OnAfterGetRecord()
            begin
${riLines(after, "                ")}            end;

            trigger OnPostDataItem()
            begin
                Cap.Add('/');
            end;
        }`;
};
const riChild = (
  after: readonly string[] = ["Cap.Add('c' + Format(C.\"Key\", 0, 9));"],
): string => `
            dataitem(C; "RI Child")
            {
                DataItemLinkReference = P;
                DataItemLink = "Parent Key" = field("Key");

                trigger OnAfterGetRecord()
                begin
${riLines(after, "                    ")}                end;
            }
`;
const RI_SORT = 'DataItemTableView = sorting("Key");';
/** The reports, by role. */
const RI = {
  asc: riDefReport(
    "RI Asc",
    riItem({ props: ['DataItemTableView = sorting("Key") order(ascending);'] }),
  ),
  desc: riDefReport(
    "RI Desc",
    riItem({ props: ['DataItemTableView = sorting("Key") order(descending);'] }),
  ),
  sortKey: riDefReport(
    "RI SortKey",
    riItem({ props: ['DataItemTableView = sorting("Sort Val");'] }),
  ),
  sortKeyDesc: riDefReport(
    "RI SortKey Desc",
    riItem({ props: ['DataItemTableView = sorting("Sort Val") order(descending);'] }),
  ),
  where1: riDefReport(
    "RI Where1",
    riItem({ props: ['DataItemTableView = sorting("Key") where(Grp = const(1));'] }),
  ),
  where2: riDefReport(
    "RI Where2",
    riItem({
      props: ['DataItemTableView = sorting("Key") order(descending) where(Grp = const(2));'],
    }),
  ),
  link: riDefReport("RI Link", riItem({ props: [RI_SORT], child: riChild() })),
  calcProp: riDefReport(
    "RI CalcProp",
    riItem({
      props: [RI_SORT, 'CalcFields = "Child Sum", "Child Count";'],
      after: [
        'Cap.Add(Format(P."Key", 0, 9) + \'=\' + Format(P."Child Sum", 0, 9) + \'/\' + Format(P."Child Count", 0, 9));',
      ],
    }),
  ),
  calcTrig: riDefReport(
    "RI CalcTrig",
    riItem({
      props: [RI_SORT],
      after: [
        'P.CalcFields("Child Sum", "Child Count");',
        'Cap.Add(Format(P."Key", 0, 9) + \'=\' + Format(P."Child Sum", 0, 9) + \'/\' + Format(P."Child Count", 0, 9));',
      ],
    }),
  ),
  calcNone: riDefReport(
    "RI CalcNone",
    riItem({
      props: [RI_SORT],
      after: [
        'Cap.Add(Format(P."Key", 0, 9) + \'=\' + Format(P."Child Sum", 0, 9) + \'/\' + Format(P."Child Count", 0, 9));',
      ],
    }),
  ),
  preRange: riDefReport("RI Pre Range", riItem({ props: [RI_SORT], pre: ["P.SetRange(Grp, 2);"] })),
  preFilter: riDefReport(
    "RI Pre Filter",
    riItem({
      props: [RI_SORT],
      pre: ["P.SetFilter(Grp, '1|2');", "P.SetFilter(\"Sort Val\", '>%1', 20);"],
    }),
  ),
  preKey: riDefReport(
    "RI Pre Key",
    riItem({ props: [RI_SORT], pre: ['P.SetCurrentKey("Sort Val");'] }),
  ),
  preKeyDesc: riDefReport(
    "RI Pre Key Desc",
    riItem({ props: [RI_SORT], pre: ['P.SetCurrentKey("Sort Val");', "P.Ascending(false);"] }),
  ),
  skip: riDefReport(
    "RI Skip",
    riItem({
      props: [RI_SORT],
      after: ["if P.Grp = 2 then CurrReport.Skip();", "Cap.Add('P' + Format(P.\"Key\", 0, 9));"],
    }),
  ),
  skipParent: riDefReport(
    "RI SkipParent",
    riItem({
      props: [RI_SORT],
      after: ["if P.Grp = 1 then CurrReport.Skip();", "Cap.Add('P' + Format(P.\"Key\", 0, 9));"],
      child: riChild(),
    }),
  ),
  skipChild: riDefReport(
    "RI SkipChild",
    riItem({
      props: [RI_SORT],
      child: riChild([
        "if C.Qty >= 5 then CurrReport.Skip();",
        "Cap.Add('c' + Format(C.\"Key\", 0, 9));",
      ]),
    }),
  ),
  break: riDefReport(
    "RI Break",
    riItem({
      props: [RI_SORT],
      after: [
        'if P."Key" = Cap.Lo() + 3 then CurrReport.Break();',
        "Cap.Add('P' + Format(P.\"Key\", 0, 9));",
      ],
    }),
  ),
  breakPre: riDefReport("RI Break Pre", riItem({ props: [RI_SORT], pre: ["CurrReport.Break();"] })),
  quit: riDefReport(
    "RI Quit",
    riItem({
      props: [RI_SORT],
      after: [
        "Cap.Add('P' + Format(P.\"Key\", 0, 9));",
        'if P."Key" = Cap.Lo() + 2 then CurrReport.Quit();',
      ],
    }),
  ),
  quitChild: riDefReport(
    "RI Quit Child",
    riItem({
      props: [RI_SORT],
      child: riChild([
        "Cap.Add('c' + Format(C.\"Key\", 0, 9));",
        'if C."Key" = Cap.Lo() + 12 then CurrReport.Quit();',
      ]),
    }),
  ),
  temp: riDefReport(
    "RI Temp",
    riItem({
      name: "T",
      props: ["UseTemporary = true;", RI_SORT],
      range: false,
      pre: [
        'T.Init(); T."Key" := Cap.Lo() + 3; T.Grp := 1; T.Insert();',
        'T.Init(); T."Key" := Cap.Lo() + 1; T.Grp := 2; T.Insert();',
        'T.Init(); T."Key" := Cap.Lo() + 2; T.Grp := 1; T.Insert();',
      ],
    }),
  ),
  tempWhere: riDefReport(
    "RI Temp Where",
    riItem({
      name: "T",
      props: ["UseTemporary = true;", 'DataItemTableView = sorting("Key") where(Grp = const(1));'],
      range: false,
      pre: [
        'T.Init(); T."Key" := Cap.Lo() + 3; T.Grp := 1; T.Insert();',
        'T.Init(); T."Key" := Cap.Lo() + 2; T.Grp := 2; T.Insert();',
        'T.Init(); T."Key" := Cap.Lo() + 1; T.Grp := 1; T.Insert();',
      ],
    }),
  ),
  int: riDefReport(
    "RI Int",
    riItem({
      name: "N",
      table: "Integer",
      props: ["DataItemTableView = sorting(Number);"],
      range: false,
      pre: ["N.SetRange(Number, 1, Cap.Count());"],
      after: ["Cap.Add('N' + Format(N.Number, 0, 9));"],
    }),
  ),
  intDesc: riDefReport(
    "RI Int Desc",
    riItem({
      name: "N",
      table: "Integer",
      props: ["DataItemTableView = sorting(Number) order(descending);"],
      range: false,
      pre: ["N.SetRange(Number, 2, Cap.Count());"],
      after: ["Cap.Add('N' + Format(N.Number, 0, 9));"],
    }),
  ),
  intEmpty: riDefReport(
    "RI Int Empty",
    riItem({
      name: "N",
      table: "Integer",
      props: ["DataItemTableView = sorting(Number);"],
      range: false,
      pre: ["N.SetRange(Number, Cap.Count() + 1, Cap.Count());"],
      after: ["Cap.Add('N' + Format(N.Number, 0, 9));"],
    }),
  ),
  maxInt: riDefReport(
    "RI MaxIter Int",
    riItem({
      name: "N",
      table: "Integer",
      props: ["DataItemTableView = sorting(Number);", "MaxIteration = 3;"],
      range: false,
      pre: ["N.SetRange(Number, 1, Cap.Count());"],
      after: ["Cap.Add('N' + Format(N.Number, 0, 9));"],
    }),
  ),
  maxTbl: riDefReport("RI MaxIter Table", riItem({ props: [RI_SORT, "MaxIteration = 2;"] })),
  counter: riDefReport(
    "RI Counter",
    riItem({
      props: [RI_SORT],
      after: ["Counter += 1;", "Cap.Add(Format(Counter, 0, 9) + ':' + Format(P.\"Key\", 0, 9));"],
    }),
    ["Counter: Integer;"],
  ),
  xmlPlain: riDefReport(
    "RI Xml Plain",
    `        dataitem(P; "RI Parent")
        {
            DataItemTableView = sorting("Key");
            column(KeyCol; "Key") { }
            column(NameCol; Name) { }
            column(GrpCol; Grp) { }
        }`,
    [],
    false,
  ),
  xmlLink: riDefReport(
    "RI Xml Link",
    `        dataitem(P; "RI Parent")
        {
            DataItemTableView = sorting("Key");
            column(KeyCol; "Key") { }
            dataitem(C; "RI Child")
            {
                DataItemLinkReference = P;
                DataItemLink = "Parent Key" = field("Key");
                column(CKey; "Key") { }
                column(CQty; Qty) { }
            }
        }`,
    [],
    false,
  ),
  // A non-processing report (ProcessingOnly capture cannot see PrintOnlyIfDetail: the parent's OnAfterGetRecord runs before
  // the child is read): the property is measured through the XML data set, as the parent rows it contains.
  xmlPiod: riDefReport(
    "RI Xml Piod",
    `        dataitem(P; "RI Parent")
        {
            DataItemTableView = sorting("Key");
            PrintOnlyIfDetail = true;
            column(KeyCol; "Key") { }
            dataitem(C; "RI Child")
            {
                DataItemLinkReference = P;
                DataItemLink = "Parent Key" = field("Key");
                column(CKey; "Key") { }
            }
        }`,
    [],
    false,
  ),
  xmlPiodOff: riDefReport(
    "RI Xml Piod Off",
    `        dataitem(P; "RI Parent")
        {
            DataItemTableView = sorting("Key");
            column(KeyCol; "Key") { }
            dataitem(C; "RI Child")
            {
                DataItemLinkReference = P;
                DataItemLink = "Parent Key" = field("Key");
                column(CKey; "Key") { }
            }
        }`,
    [],
    false,
  ),
  xmlCalc: riDefReport(
    "RI Xml Calc",
    `        dataitem(P; "RI Parent")
        {
            DataItemTableView = sorting("Key");
            column(KeyCol; "Key") { }
            column(SumCol; "Child Sum") { }
            column(CountCol; "Child Count") { }
        }`,
    [],
    false,
  ),
};
const RI_VARS = ['H: Codeunit "RI Helper";', 'Cap: Codeunit "RI Capture";'];
const ri = (
  type: string,
  method: string,
  setup: string[],
  vars: string[] = [],
  expr = "Cap.Get()",
): Cell => ({
  type: `RI ${type}`,
  method,
  state: "ri",
  vars: [...RI_VARS, ...vars],
  setup,
  call: `Error('V:[%1]', ${expr});`,
});
const riRun = (name: string): string => `Report.Run(Report::"${name}", false, false);`;
/** A cell over the standard seed: the capture knows the range, the rows are seeded, the reports run in order. */
const riStd = (
  type: string,
  method: string,
  reports: readonly string[],
  range?: [number, number],
): Cell => {
  const k = riKey();
  const [lo, hi] = range === undefined ? [k, k + 99] : [k + range[0], k + range[1]];
  return ri(type, method, [`Cap.Reset(${lo}, ${hi}, 0);`, `H.Seed(${k});`, ...reports.map(riRun)]);
};
/** A cell on the Integer or temporary data item: no table range, `count` for the Integer range. */
const riNoTable = (type: string, method: string, report: string, count: number): Cell =>
  ri(type, method, [`Cap.Reset(0, 0, ${count});`, riRun(report)]);
/**
 * A temporary data item fed from code: its keys sit in the cell's own range, and after the run the REAL "RI Parent" rows in
 * that range are counted, so a runtime that ignores UseTemporary (and writes the table) answers differently.
 */
const riTemp = (method: string, report: string): Cell => {
  const k = riKey();
  return ri(
    "Temp",
    method,
    [`Cap.Reset(${k}, ${k + 99}, 0);`, riRun(report), `Prec.SetRange("Key", ${k}, ${k + 99});`],
    ['Prec: Record "RI Parent";'],
    "Cap.Get() + '|real=' + Format(Prec.Count(), 0, 9)",
  );
};
/**
 * A cell that reads the data set through Report.SaveAs (Xml): values only, by XPath over the `name` attribute of the data
 * set's Column elements. The answer carries the XML text length and, per column, the matched node count, so an empty read
 * never looks like a value; when every value read is empty the cell stops with its own `EMPTY:` answer.
 */
const riXml = (
  method: string,
  report: string,
  columns: readonly string[],
  type = "Xml",
  range: [number, number] = [0, 99],
): Cell => {
  const k = riKey();
  return {
    type: `RI ${type}`,
    method,
    state: "ri",
    vars: [
      ...RI_VARS,
      'Buf: Record "RI Buf" temporary;',
      'Prec: Record "RI Parent";',
      "OS: OutStream;",
      "N: Integer;",
      `Rep: Report "${report}";`,
    ],
    // Report.SaveAsXml is OnPrem-only (AL0296): the report variable's SaveAs with ReportFormat::Xml gives the same data set
    setup: [
      `H.Seed(${k});`,
      `Prec.SetRange("Key", ${k + range[0]}, ${k + range[1]});`,
      "Buf.Data.CreateOutStream(OS);",
      "Rep.SetTableView(Prec);",
      "Rep.SaveAs('', ReportFormat::Xml, OS);",
      `if DelChr(${columns.map((c) => `H.Select(Buf, '${c}', N)`).join(" + ")}, '=', ';') = '' then Error('EMPTY:[len=%1]', H.Len(Buf));`,
    ],
    call: `Error('V:[%1]', 'len=' + Format(H.Len(Buf), 0, 9) + '|' + ${columns.map((c) => `'${c}=' + H.Values(Buf, '${c}')`).join(" + '|' + ")});`,
  };
};
const RI_CELLS: readonly Cell[] = [
  // --- DataItemTableView: sorting key, direction, WHERE ---
  riStd("View", "Asc", [RI.asc]),
  riStd("View", "Desc", [RI.desc]),
  riStd("View", "SortKey", [RI.sortKey]),
  riStd("View", "SortKeyDesc", [RI.sortKeyDesc]),
  riStd("View", "Where1", [RI.where1]),
  riStd("View", "Where2Desc", [RI.where2]),
  // --- DataItemLink parent/child (parent 4 has no child), PrintOnlyIfDetail ---
  riStd("Link", "Full", [RI.link]),
  riStd("Link", "NoChild", [RI.link], [4, 4]),
  // PrintOnlyIfDetail, through the XML data set: parents 1-4 (4 has no child) with the property, without it, and parent 4 alone
  riXml("PrintOnlyIfDetail", RI.xmlPiod, ["KeyCol", "CKey"], "Link"),
  riXml("PrintOnlyIfDetailOff", RI.xmlPiodOff, ["KeyCol", "CKey"], "Link"),
  riXml("PrintOnlyIfDetailNoChild", RI.xmlPiod, ["KeyCol", "CKey"], "Link", [4, 4]),
  riXml("PrintOnlyIfDetailNoChildOff", RI.xmlPiodOff, ["KeyCol", "CKey"], "Link", [4, 4]),
  // --- CalcFields: the property, the trigger, none ---
  riStd("Calc", "Property", [RI.calcProp]),
  riStd("Calc", "InTrigger", [RI.calcTrig]),
  riStd("Calc", "NotCalculated", [RI.calcNone]),
  // --- OnPreDataItem filtering ---
  riStd("Pre", "SetRange", [RI.preRange]),
  riStd("Pre", "SetFilter", [RI.preFilter]),
  riStd("Pre", "SetCurrentKey", [RI.preKey]),
  riStd("Pre", "SetCurrentKeyDesc", [RI.preKeyDesc]),
  // --- Skip, Break, Quit ---
  riStd("Flow", "SkipRecord", [RI.skip]),
  riStd("Flow", "SkipParent", [RI.skipParent]),
  riStd("Flow", "SkipChild", [RI.skipChild]),
  riStd("Flow", "BreakRecord", [RI.break]),
  riStd("Flow", "BreakPre", [RI.breakPre]),
  riStd("Flow", "QuitRecord", [RI.quit]),
  riStd("Flow", "QuitChild", [RI.quitChild]),
  // --- a temporary data item fed from code, an Integer data item, MaxIteration ---
  riTemp("Filled", RI.temp),
  riTemp("FilledWhere", RI.tempWhere),
  riNoTable("Integer", "Asc", RI.int, 4),
  riNoTable("Integer", "Desc", RI.intDesc, 4),
  riNoTable("Integer", "Empty", RI.intEmpty, 4),
  riNoTable("Integer", "MaxIteration", RI.maxInt, 5),
  riStd("Table", "MaxIteration", [RI.maxTbl]),
  // --- a report run twice in one test ---
  (() => {
    const k = riKey();
    return ri("Twice", "StaticRun", [
      `Cap.Reset(${k}, ${k + 99}, 0);`,
      `H.Seed(${k});`,
      riRun(RI.counter),
      "Cap.Add('|');",
      riRun(RI.counter),
    ]);
  })(),
  (() => {
    const k = riKey();
    return ri(
      "Twice",
      "SameVariable",
      [
        `Cap.Reset(${k}, ${k + 99}, 0);`,
        `H.Seed(${k});`,
        "Rep.UseRequestPage(false);",
        "Rep.Run();",
        "Cap.Add('|');",
        "R := H.TryRun(Rep);",
      ],
      [`Rep: Report "${RI.counter}";`, "R: Boolean;"],
      "Cap.Get() + '|' + Format(R, 0, 9) + '|' + GetLastErrorCode() + '|' + GetLastErrorText()",
    );
  })(),
  (() => {
    const k = riKey();
    return ri("Twice", "OtherRange", [
      `Cap.Reset(${k}, ${k + 99}, 0);`,
      `H.Seed(${k});`,
      riRun(RI.counter),
      "Cap.Add('|');",
      `Cap.SetRange(${k + 2}, ${k + 3});`,
      riRun(RI.counter),
    ]);
  })(),
  (() => {
    const k = riKey();
    return ri("Twice", "QuitThenQuit", [
      `Cap.Reset(${k}, ${k + 99}, 0);`,
      `H.Seed(${k});`,
      riRun(RI.quit),
      "Cap.Add('|');",
      riRun(RI.quit),
    ]);
  })(),
  // --- the data set through Report.SaveAsXml, values only ---
  riXml("Plain", RI.xmlPlain, ["KeyCol", "NameCol", "GrpCol"]),
  riXml("Link", RI.xmlLink, ["KeyCol", "CKey", "CQty"]),
  riXml("CalcColumns", RI.xmlCalc, ["KeyCol", "SumCol", "CountCol"]),
];
const RI_CAPTURE = 51000 + 1 + RI_CELLS.length;
const RI_HELPER = RI_CAPTURE + 1;
export const REPORT_ITEMS: Family = {
  name: "report-items",
  issue: "",
  known: [],
  testPermissions: "Disabled",
  extraIds: 2,
  support: `table 51000 "RI Parent"
{
    fields
    {
        field(1; "Key"; Integer) { }
        field(2; Name; Text[30]) { }
        field(3; Grp; Integer) { }
        field(4; "Sort Val"; Integer) { }
        field(10; "Child Sum"; Decimal)
        {
            FieldClass = FlowField;
            CalcFormula = sum("RI Child".Qty where("Parent Key" = field("Key")));
            Editable = false;
        }
        field(11; "Child Count"; Integer)
        {
            FieldClass = FlowField;
            CalcFormula = count("RI Child" where("Parent Key" = field("Key")));
            Editable = false;
        }
    }
    keys
    {
        key(PK; "Key") { Clustered = true; }
        key(SV; "Sort Val") { }
    }
}

table 51001 "RI Child"
{
    fields
    {
        field(1; "Key"; Integer) { }
        field(2; "Parent Key"; Integer) { }
        field(3; Qty; Decimal) { }
    }
    keys { key(PK; "Key") { Clustered = true; } }
}

table 51002 "RI Buf"
{
    fields
    {
        field(1; Id; Integer) { }
        field(2; Data; Blob) { }
    }
    keys { key(PK; Id) { Clustered = true; } }
}

${riReportDefs.join("\n")}
codeunit ${RI_CAPTURE} "RI Capture"
{
    SingleInstance = true;

    var
        Log: Text;
        LoV: Integer;
        HiV: Integer;
        Cnt: Integer;

    procedure Reset(NewLo: Integer; NewHi: Integer; NewCnt: Integer)
    begin
        Log := '';
        LoV := NewLo;
        HiV := NewHi;
        Cnt := NewCnt;
    end;

    procedure SetRange(NewLo: Integer; NewHi: Integer)
    begin
        LoV := NewLo;
        HiV := NewHi;
    end;

    procedure Add(S: Text)
    begin
        Log += S + ';';
    end;

    procedure Get(): Text
    begin
        exit(Log);
    end;

    procedure Lo(): Integer
    begin
        exit(LoV);
    end;

    procedure Hi(): Integer
    begin
        exit(HiV);
    end;

    procedure Count(): Integer
    begin
        exit(Cnt);
    end;
}

codeunit ${RI_HELPER} "RI Helper"
{
    procedure Seed(K: Integer)
    begin
        Par(K + 1, 'P1', 1, 40);
        Par(K + 2, 'P2', 2, 30);
        Par(K + 3, 'P3', 1, 20);
        Par(K + 4, 'P4', 2, 10);
        Chi(K + 11, K + 1, 2);
        Chi(K + 12, K + 1, 3);
        Chi(K + 21, K + 2, 5);
        Chi(K + 22, K + 2, 7);
        Chi(K + 31, K + 3, 11);
    end;

    local procedure Par(K: Integer; Name: Text[30]; Grp: Integer; SortVal: Integer)
    var
        Parent: Record "RI Parent";
    begin
        Parent.Init();
        Parent."Key" := K;
        Parent.Name := Name;
        Parent.Grp := Grp;
        Parent."Sort Val" := SortVal;
        Parent.Insert();
    end;

    local procedure Chi(K: Integer; ParentKey: Integer; Qty: Decimal)
    var
        Child: Record "RI Child";
    begin
        Child.Init();
        Child."Key" := K;
        Child."Parent Key" := ParentKey;
        Child.Qty := Qty;
        Child.Insert();
    end;

    /// The text of every element whose name attribute is ColumnName (a report data set writes Column elements with a name attribute), each followed by ';'.
    procedure Select(var Buf: Record "RI Buf" temporary; ColumnName: Text; var Count: Integer): Text
    var
        InS: InStream;
        Doc: XmlDocument;
        Nodes: XmlNodeList;
        Node: XmlNode;
        T: Text;
    begin
        Buf.Data.CreateInStream(InS);
        XmlDocument.ReadFrom(InS, Doc);
        Doc.SelectNodes(StrSubstNo('//*[@name=''%1'']', ColumnName), Nodes);
        Count := Nodes.Count();
        foreach Node in Nodes do
            T += Node.AsXmlElement().InnerText() + ';';
        exit(T);
    end;

    /// The matched node count, then the values.
    procedure Values(var Buf: Record "RI Buf" temporary; ColumnName: Text): Text
    var
        C: Integer;
        T: Text;
    begin
        T := Select(Buf, ColumnName, C);
        exit('n=' + Format(C, 0, 9) + ':' + T);
    end;

    /// The length of the XML text.
    procedure Len(var Buf: Record "RI Buf" temporary): Integer
    var
        InS: InStream;
        Doc: XmlDocument;
        T: Text;
    begin
        Buf.Data.CreateInStream(InS);
        XmlDocument.ReadFrom(InS, Doc);
        Doc.WriteTo(T);
        exit(StrLen(T));
    end;

    [TryFunction]
    procedure TryRun(var Rep: Report "${RI.counter}")
    begin
        Rep.Run();
    end;
}
`,
  handles: {},
  cells: RI_CELLS,
};

/**
 * PR-524: events-binding, the generated BC differential over events and their binding (pre-commitment
 * docs/superpowers/specs/2026-11-29-pr524-events-interfaces-differentials.md). Invented AL: one table with triggers, a
 * publisher codeunit, static, Manual, SingleInstance and Isolated subscribers, and a SingleInstance log every subscriber writes
 * to. The log's `Mode` (set by the cell) tells a subscriber what to do, so two cells can differ in that input alone (see
 * `contrast`). Each cell that touches the table uses ONE key range of 100 (`ebKey`), reads only it, and never DeleteAlls a real
 * table; rows roll back with the test. Numbers go through Format(x, 0, 9). Where BC fixes no subscriber order, the answer
 * is recorded as observed and the cell's name says so (`ObservedOrder`); the other cells ask only which subscribers ran.
 * Cell i is codeunit BASE_ID + 1 + i; the table is 51000; the support codeunits follow the last cell (`extraIds`).
 */
let ebNext = 0;
/** A fresh key range of 100 for one cell. */
const ebKey = (): number => {
  ebNext += 1;
  return 1000 + ebNext * 100;
};
const EB_VARS = [
  'Log: Codeunit "EB Log";',
  'Pub: Codeunit "EB Pub";',
  'H: Codeunit "EB Helper";',
  'M1: Codeunit "EB Manual Sub";',
  'M2: Codeunit "EB Manual Sub";',
  'SingleSub: Codeunit "EB Single Sub";',
  'PlainSub: Codeunit "EB Plain Sub";',
  'Item: Record "EB Item";',
  'Tmp: Record "EB Item" temporary;',
  "R: Boolean;",
  "N: Integer;",
  "N2: Integer;",
  "T: Text;",
];
const eb = (type: string, method: string, setup: string[], expr: string): Cell => ({
  type,
  method,
  state: "eb",
  vars: EB_VARS,
  // the last error carries over between cells on BC: every cell starts with none
  setup: ["ClearLastError();", ...setup],
  call: `Error('V:[%1]', ${expr});`,
});
const EB_LOG = "Log.Get()";
const ebRows = (k: number): string => `Format(H.RowCount(${k}, ${k + 99}), 0, 9)`;
const EB_CELLS: readonly Cell[] = (() => {
  const cells: Cell[] = [];
  const add = (c: Cell): void => {
    cells.push(c);
  };
  // --- raise: integration and business events, with and without a subscriber ---
  add(
    eb(
      "Raise",
      "IntegrationNoSub",
      ["Log.Reset('');"],
      `Format(Pub.RaiseNoSub(), 0, 9) + '|' + ${EB_LOG}`,
    ),
  );
  add(
    eb(
      "Raise",
      "IntegrationSub",
      ["Log.Reset('');"],
      `Format(Pub.RaiseCounted(), 0, 9) + '|' + ${EB_LOG}`,
    ),
  );
  add(
    eb(
      "Raise",
      "BusinessNoSub",
      ["Log.Reset('');"],
      `Format(Pub.RaiseBizNoSub(), 0, 9) + '|' + ${EB_LOG}`,
    ),
  );
  add(
    eb(
      "Raise",
      "BusinessSub",
      ["Log.Reset('');"],
      `Format(Pub.RaiseBiz(), 0, 9) + '|' + ${EB_LOG}`,
    ),
  );
  add(
    eb(
      "Raise",
      "SenderTagA",
      ["Log.Reset('');", "Pub.SetTag('ta');", "N := Pub.RaiseSender();"],
      EB_LOG,
    ),
  );
  add(
    eb(
      "Raise",
      "SenderTagB",
      ["Log.Reset('');", "Pub.SetTag('tb');", "N := Pub.RaiseSender();"],
      EB_LOG,
    ),
  );
  // --- table triggers: OnBefore/OnAfter events and the table trigger, RunTrigger true and false, real and temporary ---
  const ins = (method: string, stmt: string): void => {
    const k = ebKey();
    add(
      eb(
        "Trig",
        method,
        ["Log.Reset('');", `Item."Key" := ${k + 1};`, stmt],
        `${EB_LOG} + '|' + ${ebRows(k)}`,
      ),
    );
  };
  ins("InsertTrue", "Item.Insert(true);");
  ins("InsertFalse", "Item.Insert(false);");
  ins("InsertDefault", "Item.Insert();");
  const mod = (method: string, flag: string): void => {
    const k = ebKey();
    add(
      eb(
        "Trig",
        method,
        [
          "Log.Reset('');",
          `H.SeedRow(${k + 1});`,
          "Log.Clear();",
          `Item.Get(${k + 1});`,
          "Item.Qty := 5;",
          `Item.Modify(${flag});`,
        ],
        EB_LOG,
      ),
    );
  };
  mod("ModifyTrue", "true");
  mod("ModifyFalse", "false");
  const del = (method: string, flag: string): void => {
    const k = ebKey();
    add(
      eb(
        "Trig",
        method,
        [
          "Log.Reset('');",
          `H.SeedRow(${k + 1});`,
          "Log.Clear();",
          `Item.Get(${k + 1});`,
          `Item.Delete(${flag});`,
        ],
        `${EB_LOG} + '|' + ${ebRows(k)}`,
      ),
    );
  };
  del("DeleteTrue", "true");
  del("DeleteFalse", "false");
  {
    const k = ebKey();
    add(
      eb(
        "Trig",
        "ValidateCall",
        ["Log.Reset('');", `Item."Key" := ${k + 1};`, "Item.Validate(Qty, 5);"],
        `${EB_LOG} + '|' + Format(Item.Qty, 0, 9)`,
      ),
    );
  }
  {
    const k = ebKey();
    add(
      eb(
        "Trig",
        "ValidateAssign",
        ["Log.Reset('');", `Item."Key" := ${k + 1};`, "Item.Qty := 5;"],
        `${EB_LOG} + '|' + Format(Item.Qty, 0, 9)`,
      ),
    );
  }
  const tmpIns = (method: string, flag: string): void => {
    const k = ebKey();
    add(
      eb(
        "Trig",
        method,
        ["Log.Reset('');", `Tmp."Key" := ${k + 1};`, `Tmp.Insert(${flag});`],
        `${EB_LOG} + '|' + Format(Tmp.Count(), 0, 9)`,
      ),
    );
  };
  tmpIns("TempInsertTrue", "true");
  tmpIns("TempInsertFalse", "false");
  const tmpMod = (method: string, flag: string): void => {
    const k = ebKey();
    add(
      eb(
        "Trig",
        method,
        [
          "Log.Reset('');",
          `Tmp."Key" := ${k + 1};`,
          "Tmp.Insert(false);",
          "Log.Clear();",
          "Tmp.Qty := 5;",
          `Tmp.Modify(${flag});`,
        ],
        `${EB_LOG} + '|' + Format(Tmp.Count(), 0, 9)`,
      ),
    );
  };
  tmpMod("TempModifyTrue", "true");
  tmpMod("TempModifyFalse", "false");
  const tmpDel = (method: string, flag: string): void => {
    const k = ebKey();
    add(
      eb(
        "Trig",
        method,
        [
          "Log.Reset('');",
          `Tmp."Key" := ${k + 1};`,
          "Tmp.Insert(false);",
          "Log.Clear();",
          `Tmp.Delete(${flag});`,
        ],
        `${EB_LOG} + '|' + Format(Tmp.Count(), 0, 9)`,
      ),
    );
  };
  tmpDel("TempDeleteTrue", "true");
  tmpDel("TempDeleteFalse", "false");
  {
    const k = ebKey();
    add(
      eb(
        "Trig",
        "TempValidateCall",
        ["Log.Reset('');", `Tmp."Key" := ${k + 1};`, "Tmp.Validate(Qty, 5);"],
        `${EB_LOG} + '|' + Format(Tmp.Qty, 0, 9)`,
      ),
    );
  }
  {
    const k = ebKey();
    add(
      eb(
        "Trig",
        "TempValidateAssign",
        ["Log.Reset('');", `Tmp."Key" := ${k + 1};`, "Tmp.Qty := 5;"],
        `${EB_LOG} + '|' + Format(Tmp.Qty, 0, 9)`,
      ),
    );
  }
  {
    // a duplicate key: the insert's error is the cell's answer (no TryFunction, BC blocks a write inside one whose result is used)
    const k = ebKey();
    add(
      eb(
        "Trig",
        "InsertDuplicate",
        [
          "Log.Reset('');",
          `H.SeedRow(${k + 1});`,
          "Log.Clear();",
          `Item."Key" := ${k + 1};`,
          "Item.Insert(true);",
        ],
        "'not reached'",
      ),
    );
  }
  // --- order: several subscribers to one event ---
  add(eb("Order", "ObservedOrder", ["Log.Reset('');"], "Pub.RaiseMany()"));
  add(eb("Order", "AllRun", ["Log.Reset('');"], "H.Members(Pub.RaiseMany())"));
  add(eb("Order", "BSkips", ["Log.Reset('skipB');"], "H.Members(Pub.RaiseMany())"));
  add(eb("Order", "SameCodeunitObservedOrder", ["Log.Reset('');"], "Pub.RaisePair()"));
  // --- manual binding ---
  add(
    eb(
      "Man",
      "NotBound",
      ["Log.Reset('');"],
      `Format(Pub.RaiseManual(), 0, 9) + '|' + ${EB_LOG} + '|' + Format(M1.Hits(), 0, 9)`,
    ),
  );
  add(
    eb(
      "Man",
      "Bound",
      ["Log.Reset('');", "BindSubscription(M1);"],
      `Format(Pub.RaiseManual(), 0, 9) + '|' + ${EB_LOG} + '|' + Format(M1.Hits(), 0, 9)`,
    ),
  );
  add(
    eb(
      "Man",
      "BindTwiceSameInstance",
      ["Log.Reset('');", "BindSubscription(M1);", "R := H.TryBind(M1);", "N := Pub.RaiseManual();"],
      `Format(R, 0, 9) + '|' + Format(N, 0, 9) + '|' + ${EB_LOG} + '|' + Format(M1.Hits(), 0, 9)`,
    ),
  );
  add(
    eb(
      "Man",
      "BindTwoInstances",
      ["Log.Reset('');", "BindSubscription(M1);", "BindSubscription(M2);"],
      `Format(Pub.RaiseManual(), 0, 9) + '|' + ${EB_LOG} + '|' + Format(M1.Hits(), 0, 9) + Format(M2.Hits(), 0, 9)`,
    ),
  );
  add(
    eb(
      "Man",
      "UnbindUnbound",
      ["Log.Reset('');", "R := H.TryUnbind(M1);"],
      "Format(R, 0, 9) + '|' + GetLastErrorCode()",
    ),
  );
  add(
    eb(
      "Man",
      "UnbindAfterBind",
      ["Log.Reset('');", "BindSubscription(M1);", "UnbindSubscription(M1);"],
      `Format(Pub.RaiseManual(), 0, 9) + '|' + ${EB_LOG} + '|' + Format(M1.Hits(), 0, 9)`,
    ),
  );
  add(
    eb(
      "Man",
      "ScopeEndsLocal",
      ["Log.Reset('');", "H.BindLocal();"],
      `Format(Pub.RaiseManual(), 0, 9) + '|' + ${EB_LOG}`,
    ),
  );
  add(
    eb(
      "Man",
      "ScopeCallerVar",
      ["Log.Reset('');", "H.BindInto(M1);"],
      `Format(Pub.RaiseManual(), 0, 9) + '|' + ${EB_LOG}`,
    ),
  );
  add(
    eb(
      "Man",
      "ObservedOrderStaticAndManual",
      ["Log.Reset('');", "BindSubscription(M1);"],
      "Pub.RaiseManualTrail()",
    ),
  );
  // BC fixes no order between a static and a manual subscriber: the answer says which ran, not in what order
  const tableHas = ["BI:1:0;", "TI;", "AI:1:0;", "MAI;"]
    .map((s) => `H.Has(${EB_LOG}, '${s}')`)
    .join(" + '|' + ");
  for (const [method, bind] of [
    ["TableUnbound", []],
    ["TableBound", ["BindSubscription(M1);"]],
    ["TableBoundObservedOrder", ["BindSubscription(M1);"]],
  ] as const) {
    const k = ebKey();
    add(
      eb(
        "Man",
        method,
        ["Log.Reset('');", ...bind, `Item."Key" := ${k + 1};`, "Item.Insert(true);"],
        method === "TableBoundObservedOrder" ? EB_LOG : tableHas,
      ),
    );
  }
  // --- errors: a subscriber that errors, and an Isolated event ---
  // BC fixes no order between subscriber codeunits: whether B ran after A failed depends on it, so the Try cells answer the
  // result and the error text (A and B fail with their own text); only the no-error cell, where both run, adds the set that ran
  add(
    eb(
      "Err",
      "TryErrorInA",
      ["Log.Reset('errA');", "R := H.TryFail();"],
      "Format(R, 0, 9) + '|' + GetLastErrorText()",
    ),
  );
  add(
    eb(
      "Err",
      "TryErrorInB",
      ["Log.Reset('errB');", "R := H.TryFail();"],
      "Format(R, 0, 9) + '|' + GetLastErrorText()",
    ),
  );
  add(
    eb(
      "Err",
      "TryNoError",
      ["Log.Reset('');", "R := H.TryFail();"],
      `Format(R, 0, 9) + '|' + GetLastErrorText() + '|' + H.Members(${EB_LOG})`,
    ),
  );
  add(
    eb(
      "Err",
      "ErrorInAObservedOrder",
      ["Log.Reset('errA');", "R := H.TryFail();"],
      `Format(R, 0, 9) + '|' + ${EB_LOG}`,
    ),
  );
  add(eb("Err", "ErrorPropagates", ["Log.Reset('errA');", "Pub.RaiseFail();"], "'not reached'"));
  // No TryFunction wraps a write whose result is used (BC blocks it). The Isolated event catches its subscriber's error
  // itself, so the raiser carries on; the non-isolated one fails inside Codeunit.Run, which rolls its writes back.
  const iso = (method: string, mode: string): void => {
    const k = ebKey();
    add(
      eb(
        "Err",
        method,
        [`Log.Reset('${mode}');`, `Log.SetKey(${k + 1});`, "Pub.RaiseIso();"],
        `${EB_LOG} + '|' + ${ebRows(k)}`,
      ),
    );
  };
  iso("IsolatedError", "error");
  iso("IsolatedOk", "");
  {
    const k = ebKey();
    add(
      eb(
        "Err",
        "NonIsolatedError",
        [
          "Log.Reset('error');",
          `Log.SetKey(${k + 1});`,
          'R := Codeunit.Run(Codeunit::"EB NonIso Runner");',
        ],
        `Format(R, 0, 9) + '|' + ${EB_LOG} + '|' + ${ebRows(k)}`,
      ),
    );
  }
  for (const [method, mode] of [
    ["TableSubErrorInsert", "errAI"],
    ["TableSubOkInsert", ""],
  ] as const) {
    const k = ebKey();
    add(
      eb(
        "Err",
        method,
        [
          `Log.Reset('${mode}');`,
          `Item."Key" := ${k + 1};`,
          'R := Codeunit.Run(Codeunit::"EB Insert Runner", Item);',
        ],
        `Format(R, 0, 9) + '|' + ${EB_LOG} + '|' + ${ebRows(k)}`,
      ),
    );
  }
  // --- IsHandled and var parameters ---
  // the subscribers' order is not fixed: the log part is the set that ran (sorted), never the trail
  const hndAnswer = `Format(Pub.Compute(), 0, 9) + '|' + H.Members(${EB_LOG})`;
  add(eb("Hnd", "HandledSet", ["Log.Reset('handled');"], hndAnswer));
  add(eb("Hnd", "HandledNot", ["Log.Reset('');"], hndAnswer));
  add(eb("Hnd", "BumpOn", ["Log.Reset('bump');"], hndAnswer));
  add(eb("Hnd", "BumpOff", ["Log.Reset('other');"], hndAnswer));
  for (const [method, mode] of [
    ["RecChanged", "mutate"],
    ["RecUnchanged", ""],
  ] as const) {
    const k = ebKey();
    add(
      eb(
        "Hnd",
        method,
        [
          `Log.Reset('${mode}');`,
          `Item."Key" := ${k + 1};`,
          "Item.Note := 'orig';",
          "Item.Insert(true);",
        ],
        `Item.Note + '|' + H.Note(${k + 1})`,
      ),
    );
  }
  // --- SingleInstance ---
  add(
    eb(
      "Single",
      "SingleTwoRaises",
      ["SingleSub.Reset();", "N := Pub.RaiseSingle();", "N2 := Pub.RaiseSingle();"],
      "Format(N, 0, 9) + '|' + Format(N2, 0, 9)",
    ),
  );
  add(
    eb(
      "Single",
      "PlainTwoRaises",
      ["N := Pub.RaisePlain();", "N2 := Pub.RaisePlain();"],
      "Format(N, 0, 9) + '|' + Format(N2, 0, 9)",
    ),
  );
  add(
    eb(
      "Single",
      "SingleStateInTest",
      ["SingleSub.Reset();", "N := Pub.RaiseSingle();", "N := Pub.RaiseSingle();"],
      "Format(SingleSub.Count(), 0, 9)",
    ),
  );
  add(
    eb(
      "Single",
      "PlainStateInTest",
      ["N := Pub.RaisePlain();", "N := Pub.RaisePlain();"],
      "Format(PlainSub.Count(), 0, 9)",
    ),
  );
  return cells;
})();
/** The support codeunits, in id order after the last cell. */
const EB_CU = [
  "EB Log",
  "EB Pub",
  "EB Sub A",
  "EB Sub B",
  "EB Sub C",
  "EB Table Sub",
  "EB Manual Sub",
  "EB Single Sub",
  "EB Plain Sub",
  "EB Iso Sub",
  "EB Helper",
  "EB NonIso Runner",
  "EB Insert Runner",
] as const;
const ebCu = (name: (typeof EB_CU)[number]): string =>
  `codeunit ${51000 + 1 + EB_CELLS.length + EB_CU.indexOf(name)} "${name}"`;
const ebSub = (publisher: string, event: string, sig: string, body: string[]): string =>
  `    [EventSubscriber(ObjectType::Codeunit, Codeunit::"${publisher}", '${event}', '', false, false)]
    local procedure ${event}(${sig})
    begin
${body.map((b) => `        ${b}`).join("\n")}
    end;
`;
const ebPub = (event: string, attr: string): string =>
  `    [${attr}]
    procedure ${event}
    begin
    end;
`;
export const EVENTS_BINDING: Family = {
  name: "events-binding",
  issue: "",
  known: [],
  testPermissions: "Disabled",
  extraIds: EB_CU.length,
  contrast: [
    ["Raise.IntegrationNoSub", "Raise.IntegrationSub"],
    ["Raise.BusinessNoSub", "Raise.BusinessSub"],
    ["Raise.SenderTagA", "Raise.SenderTagB"],
    ["Trig.InsertTrue", "Trig.InsertFalse"],
    ["Trig.ModifyTrue", "Trig.ModifyFalse"],
    ["Trig.DeleteTrue", "Trig.DeleteFalse"],
    ["Trig.ValidateCall", "Trig.ValidateAssign"],
    ["Trig.TempInsertTrue", "Trig.TempInsertFalse"],
    ["Trig.TempModifyTrue", "Trig.TempModifyFalse"],
    ["Trig.TempDeleteTrue", "Trig.TempDeleteFalse"],
    ["Trig.TempValidateCall", "Trig.TempValidateAssign"],
    ["Order.AllRun", "Order.BSkips"],
    ["Man.NotBound", "Man.Bound"],
    ["Man.Bound", "Man.UnbindAfterBind"],
    ["Man.ScopeEndsLocal", "Man.ScopeCallerVar"],
    ["Man.TableUnbound", "Man.TableBound"],
    ["Err.TryErrorInA", "Err.TryNoError"],
    ["Err.TryErrorInA", "Err.TryErrorInB"],
    ["Err.IsolatedError", "Err.IsolatedOk"],
    ["Err.IsolatedError", "Err.NonIsolatedError"],
    ["Err.TableSubErrorInsert", "Err.TableSubOkInsert"],
    ["Hnd.HandledSet", "Hnd.HandledNot"],
    ["Hnd.BumpOn", "Hnd.BumpOff"],
    ["Hnd.RecChanged", "Hnd.RecUnchanged"],
    ["Single.SingleTwoRaises", "Single.PlainTwoRaises"],
    ["Single.SingleStateInTest", "Single.PlainStateInTest"],
  ],
  support: `table 51000 "EB Item"
{
    fields
    {
        field(1; "Key"; Integer) { }
        field(2; Name; Text[30]) { }
        field(3; Qty; Integer)
        {
            trigger OnValidate()
            var
                Log: Codeunit "EB Log";
            begin
                Log.Add('TV');
            end;
        }
        field(4; Note; Text[30]) { }
    }
    keys { key(PK; "Key") { Clustered = true; } }

    trigger OnInsert()
    var
        Log: Codeunit "EB Log";
    begin
        Log.Add('TI');
    end;

    trigger OnModify()
    var
        Log: Codeunit "EB Log";
    begin
        Log.Add('TM');
    end;

    trigger OnDelete()
    var
        Log: Codeunit "EB Log";
    begin
        Log.Add('TD');
    end;
}

${ebCu("EB Log")}
{
    SingleInstance = true;

    var
        Trail: Text;
        ModeText: Text;
        KeyValue: Integer;

    procedure Reset(NewMode: Text)
    begin
        Trail := '';
        ModeText := NewMode;
        KeyValue := 0;
    end;

    procedure Clear()
    begin
        Trail := '';
    end;

    procedure Add(S: Text)
    begin
        Trail += S + ';';
    end;

    procedure Get(): Text
    begin
        exit(Trail);
    end;

    procedure Mode(): Text
    begin
        exit(ModeText);
    end;

    procedure SetKey(K: Integer)
    begin
        KeyValue := K;
    end;

    procedure WriteKey(): Integer
    begin
        exit(KeyValue);
    end;
}

${ebCu("EB Pub")}
{
    var
        Log: Codeunit "EB Log";
        TagText: Text;

    procedure SetTag(NewTag: Text)
    begin
        TagText := NewTag;
    end;

    procedure Tag(): Text
    begin
        exit(TagText);
    end;

${ebPub("OnNoSub(var V: Integer)", "IntegrationEvent(false, false)")}
${ebPub("OnCounted(var V: Integer)", "IntegrationEvent(false, false)")}
${ebPub("OnBizNoSub(var V: Integer)", "BusinessEvent(false)")}
${ebPub("OnBiz(var V: Integer)", "BusinessEvent(false)")}
${ebPub("OnSender(var V: Integer)", "IntegrationEvent(true, false)")}
${ebPub("OnMany(var T: Text)", "IntegrationEvent(false, false)")}
${ebPub("OnPair(var T: Text)", "IntegrationEvent(false, false)")}
${ebPub("OnManual(var V: Integer)", "IntegrationEvent(false, false)")}
${ebPub("OnManualTrail(var T: Text)", "IntegrationEvent(false, false)")}
${ebPub("OnFail()", "IntegrationEvent(false, false)")}
${ebPub("OnIso()", "IntegrationEvent(false, false, true)")}
${ebPub("OnNonIso()", "IntegrationEvent(false, false)")}
${ebPub("OnCompute(var IsHandled: Boolean; var V: Integer)", "IntegrationEvent(false, false)")}
${ebPub("OnSingleCount(var N: Integer)", "IntegrationEvent(false, false)")}
${ebPub("OnPlainCount(var N: Integer)", "IntegrationEvent(false, false)")}
    procedure RaiseNoSub(): Integer
    var
        V: Integer;
    begin
        V := 7;
        OnNoSub(V);
        exit(V);
    end;

    procedure RaiseCounted(): Integer
    var
        V: Integer;
    begin
        V := 7;
        OnCounted(V);
        exit(V);
    end;

    procedure RaiseBizNoSub(): Integer
    var
        V: Integer;
    begin
        V := 7;
        OnBizNoSub(V);
        exit(V);
    end;

    procedure RaiseBiz(): Integer
    var
        V: Integer;
    begin
        V := 7;
        OnBiz(V);
        exit(V);
    end;

    procedure RaiseSender(): Integer
    var
        V: Integer;
    begin
        OnSender(V);
        exit(V);
    end;

    procedure RaiseMany(): Text
    var
        T: Text;
    begin
        OnMany(T);
        exit(T);
    end;

    procedure RaisePair(): Text
    var
        T: Text;
    begin
        OnPair(T);
        exit(T);
    end;

    procedure RaiseManual(): Integer
    var
        V: Integer;
    begin
        OnManual(V);
        exit(V);
    end;

    procedure RaiseManualTrail(): Text
    var
        T: Text;
    begin
        OnManualTrail(T);
        exit(T);
    end;

    procedure RaiseFail()
    begin
        OnFail();
    end;

    procedure RaiseIso()
    begin
        OnIso();
        Log.Add('RAISER');
    end;

    procedure RaiseNonIso()
    begin
        OnNonIso();
        Log.Add('RAISER');
    end;

    procedure Compute(): Integer
    var
        V: Integer;
        Handled: Boolean;
    begin
        V := 1;
        OnCompute(Handled, V);
        if not Handled then
            V += 100;
        exit(V);
    end;

    procedure RaiseSingle(): Integer
    var
        N: Integer;
    begin
        OnSingleCount(N);
        exit(N);
    end;

    procedure RaisePlain(): Integer
    var
        N: Integer;
    begin
        OnPlainCount(N);
        exit(N);
    end;
}

${ebCu("EB Sub A")}
{
    var
        Log: Codeunit "EB Log";

${ebSub("EB Pub", "OnCounted", "var V: Integer", ["Log.Add('C');", "V += 5;"])}
${ebSub("EB Pub", "OnBiz", "var V: Integer", ["Log.Add('B');", "V += 2;"])}
    [EventSubscriber(ObjectType::Codeunit, Codeunit::"EB Pub", 'OnSender', '', false, false)]
    local procedure OnSender(sender: Codeunit "EB Pub"; var V: Integer)
    begin
        Log.Add('S:' + sender.Tag());
    end;

${ebSub("EB Pub", "OnMany", "var T: Text", ["if Log.Mode() <> 'skipA' then", "    T += 'A;';"])}
${ebSub("EB Pub", "OnManual", "var V: Integer", ["V += 1;"])}
${ebSub("EB Pub", "OnManualTrail", "var T: Text", ["T += 'A;';"])}
${ebSub("EB Pub", "OnFail", "", ["Log.Add('A');", "if Log.Mode() = 'errA' then", "    Error('sub failed in A');"])}
${ebSub("EB Pub", "OnCompute", "var IsHandled: Boolean; var V: Integer", ["Log.Add('A');", "case Log.Mode() of", "    'handled':", "        IsHandled := true;", "    'bump':", "        V += 10;", "end;"])}
}

${ebCu("EB Sub B")}
{
    var
        Log: Codeunit "EB Log";

${ebSub("EB Pub", "OnMany", "var T: Text", ["if Log.Mode() <> 'skipB' then", "    T += 'B;';"])}
    [EventSubscriber(ObjectType::Codeunit, Codeunit::"EB Pub", 'OnPair', '', false, false)]
    local procedure OnPairFirst(var T: Text)
    begin
        T += 'P1;';
    end;

    [EventSubscriber(ObjectType::Codeunit, Codeunit::"EB Pub", 'OnPair', '', false, false)]
    local procedure OnPairSecond(var T: Text)
    begin
        T += 'P2;';
    end;

${ebSub("EB Pub", "OnFail", "", ["Log.Add('B');", "if Log.Mode() = 'errB' then", "    Error('sub failed in B');"])}
${ebSub("EB Pub", "OnCompute", "var IsHandled: Boolean; var V: Integer", ["Log.Add('B');", "case Log.Mode() of", "    'handled':", "        IsHandled := true;", "    'bump':", "        V += 20;", "end;"])}
}

${ebCu("EB Sub C")}
{
${ebSub("EB Pub", "OnMany", "var T: Text", ["T += 'C;';"])}
}

${ebCu("EB Table Sub")}
{
    var
        Log: Codeunit "EB Log";

    [EventSubscriber(ObjectType::Table, Database::"EB Item", 'OnBeforeInsertEvent', '', false, false)]
    local procedure OnBeforeInsert(var Rec: Record "EB Item"; RunTrigger: Boolean)
    begin
        Log.Add('BI:' + Format(RunTrigger, 0, 9) + ':' + Format(Rec.IsTemporary(), 0, 9));
        if Log.Mode() = 'mutate' then
            Rec.Note := 'changed';
    end;

    [EventSubscriber(ObjectType::Table, Database::"EB Item", 'OnAfterInsertEvent', '', false, false)]
    local procedure OnAfterInsert(var Rec: Record "EB Item"; RunTrigger: Boolean)
    begin
        Log.Add('AI:' + Format(RunTrigger, 0, 9) + ':' + Format(Rec.IsTemporary(), 0, 9));
        if Log.Mode() = 'errAI' then
            Error('after insert failed');
    end;

    [EventSubscriber(ObjectType::Table, Database::"EB Item", 'OnBeforeModifyEvent', '', false, false)]
    local procedure OnBeforeModify(var Rec: Record "EB Item"; var xRec: Record "EB Item"; RunTrigger: Boolean)
    begin
        Log.Add('BM:' + Format(RunTrigger, 0, 9) + ':' + Format(Rec.IsTemporary(), 0, 9));
    end;

    [EventSubscriber(ObjectType::Table, Database::"EB Item", 'OnAfterModifyEvent', '', false, false)]
    local procedure OnAfterModify(var Rec: Record "EB Item"; var xRec: Record "EB Item"; RunTrigger: Boolean)
    begin
        Log.Add('AM:' + Format(RunTrigger, 0, 9) + ':' + Format(Rec.IsTemporary(), 0, 9));
    end;

    [EventSubscriber(ObjectType::Table, Database::"EB Item", 'OnBeforeDeleteEvent', '', false, false)]
    local procedure OnBeforeDelete(var Rec: Record "EB Item"; RunTrigger: Boolean)
    begin
        Log.Add('BD:' + Format(RunTrigger, 0, 9) + ':' + Format(Rec.IsTemporary(), 0, 9));
    end;

    [EventSubscriber(ObjectType::Table, Database::"EB Item", 'OnAfterDeleteEvent', '', false, false)]
    local procedure OnAfterDelete(var Rec: Record "EB Item"; RunTrigger: Boolean)
    begin
        Log.Add('AD:' + Format(RunTrigger, 0, 9) + ':' + Format(Rec.IsTemporary(), 0, 9));
    end;

    [EventSubscriber(ObjectType::Table, Database::"EB Item", 'OnBeforeValidateEvent', 'Qty', false, false)]
    local procedure OnBeforeValidate(var Rec: Record "EB Item"; var xRec: Record "EB Item"; CurrFieldNo: Integer)
    begin
        Log.Add('BV');
    end;

    [EventSubscriber(ObjectType::Table, Database::"EB Item", 'OnAfterValidateEvent', 'Qty', false, false)]
    local procedure OnAfterValidate(var Rec: Record "EB Item"; var xRec: Record "EB Item"; CurrFieldNo: Integer)
    begin
        Log.Add('AV');
    end;
}

${ebCu("EB Manual Sub")}
{
    EventSubscriberInstance = Manual;

    var
        Log: Codeunit "EB Log";
        HitCount: Integer;

    procedure Hits(): Integer
    begin
        exit(HitCount);
    end;

${ebSub("EB Pub", "OnManual", "var V: Integer", ["HitCount += 1;", "Log.Add('M');", "V += 1000;"])}
${ebSub("EB Pub", "OnManualTrail", "var T: Text", ["T += 'M;';"])}
    [EventSubscriber(ObjectType::Table, Database::"EB Item", 'OnAfterInsertEvent', '', false, false)]
    local procedure OnAfterInsert(var Rec: Record "EB Item"; RunTrigger: Boolean)
    begin
        Log.Add('MAI');
    end;
}

${ebCu("EB Single Sub")}
{
    SingleInstance = true;

    var
        HitCount: Integer;

    procedure Reset()
    begin
        HitCount := 0;
    end;

    procedure Count(): Integer
    begin
        exit(HitCount);
    end;

${ebSub("EB Pub", "OnSingleCount", "var N: Integer", ["HitCount += 1;", "N := HitCount;"])}
}

${ebCu("EB Plain Sub")}
{
    var
        HitCount: Integer;

    procedure Count(): Integer
    begin
        exit(HitCount);
    end;

${ebSub("EB Pub", "OnPlainCount", "var N: Integer", ["HitCount += 1;", "N := HitCount;"])}
}

${ebCu("EB Iso Sub")}
{
    var
        Log: Codeunit "EB Log";

    [EventSubscriber(ObjectType::Codeunit, Codeunit::"EB Pub", 'OnIso', '', false, false)]
    local procedure OnIso()
    begin
        WriteAndMaybeFail();
    end;

    [EventSubscriber(ObjectType::Codeunit, Codeunit::"EB Pub", 'OnNonIso', '', false, false)]
    local procedure OnNonIso()
    begin
        WriteAndMaybeFail();
    end;

    local procedure WriteAndMaybeFail()
    var
        Item: Record "EB Item";
    begin
        Item.Init();
        Item."Key" := Log.WriteKey();
        Item.Insert();
        Log.Add('ISO');
        if Log.Mode() = 'error' then
            Error('iso failed');
    end;
}

${ebCu("EB Helper")}
{
    var
        Pub: Codeunit "EB Pub";

    procedure SeedRow(K: Integer)
    var
        Item: Record "EB Item";
    begin
        Item.Init();
        Item."Key" := K;
        Item.Name := 'n';
        Item.Qty := 1;
        Item.Insert(false);
    end;

    procedure RowCount(Lo: Integer; Hi: Integer): Integer
    var
        Item: Record "EB Item";
    begin
        Item.SetRange("Key", Lo, Hi);
        exit(Item.Count());
    end;

    procedure Note(K: Integer): Text
    var
        Item: Record "EB Item";
    begin
        if Item.Get(K) then
            exit(Item.Note);
        exit('<none>');
    end;

    [TryFunction]
    procedure TryFail()
    begin
        Pub.RaiseFail();
    end;

    [TryFunction]
    procedure TryBind(var M: Codeunit "EB Manual Sub")
    begin
        BindSubscription(M);
    end;

    [TryFunction]
    procedure TryUnbind(var M: Codeunit "EB Manual Sub")
    begin
        UnbindSubscription(M);
    end;

    procedure BindLocal()
    var
        M: Codeunit "EB Manual Sub";
    begin
        BindSubscription(M);
    end;

    procedure BindInto(var M: Codeunit "EB Manual Sub")
    begin
        BindSubscription(M);
    end;

    procedure Members(T: Text): Text
    begin
        exit('A=' + Has(T, 'A;') + ';B=' + Has(T, 'B;') + ';C=' + Has(T, 'C;'));
    end;

    procedure Has(T: Text; S: Text): Text
    begin
        exit(Format(StrPos(T, S) > 0, 0, 9));
    end;
}

${ebCu("EB NonIso Runner")}
{
    var
        Pub: Codeunit "EB Pub";

    trigger OnRun()
    begin
        Pub.RaiseNonIso();
    end;
}

${ebCu("EB Insert Runner")}
{
    TableNo = "EB Item";

    trigger OnRun()
    begin
        Rec.Insert(true);
    end;
}
`,
  handles: {},
  cells: EB_CELLS,
};

/**
 * PR-524: interfaces-collections, the generated BC differential over interfaces (implemented by codeunits and by extensible
 * enum values, with a default and an unknown-value implementation), List of [T], Dictionary of [K, V] and Variant (pre-commitment
 * docs/superpowers/specs/2026-11-29-pr524-events-interfaces-differentials.md). Invented AL, no table is written (the one table
 * only gives a Variant a record to hold), so every cell is keyless. Numbers go through Format(x, 0, 9). Where AL fixes no order
 * (a Dictionary's Keys and Values) the answer is recorded as observed and the cell's name says so (`KeysObserved`). A
 * `contrast` pair per group changes one input and so must change the answer. Cell i is codeunit BASE_ID + 1 + i; the support
 * codeunits follow the last cell (`extraIds`).
 */
const IC_VARS = [
  'S: Interface "IC Shape";',
  'S2: Interface "IC Shape";',
  'Nm: Interface "IC Named";',
  'Sq: Codeunit "IC Square";',
  'Dbl: Codeunit "IC Double";',
  'K: Enum "IC Kind";',
  'H: Codeunit "IC Helper";',
  "L: List of [Integer];",
  "L2: List of [Integer];",
  'LS: List of [Interface "IC Shape"];',
  "D: Dictionary of [Integer, Text];",
  "D2: Dictionary of [Integer, Text];",
  "DL: Dictionary of [Text, List of [Integer]];",
  "V: Variant;",
  'Rec: Record "IC Rec";',
  'Rec2: Record "IC Rec";',
  "R: Boolean;",
  "N1: Integer;",
  "N2: Integer;",
  "T: Text;",
];
const ic = (type: string, method: string, setup: string[], expr: string): Cell => ({
  type,
  method,
  state: "ic",
  vars: IC_VARS,
  // the last error carries over between cells on BC: every cell starts with none
  setup: ["ClearLastError();", ...setup],
  call: `Error('V:[%1]', ${expr});`,
});
const IC_LIST = ["L.Add(10);", "L.Add(20);", "L.Add(30);", "L.Add(20);"];
const IC_DICT = ["D.Add(3, 'c');", "D.Add(1, 'a');", "D.Add(2, 'b');"];
const IC_NAMED = "S.Name() + ':' + Format(S.Calc(5), 0, 9)";
const IC_TRY = "Format(R, 0, 9) + '|' + GetLastErrorCode()";
const IC_CELLS: readonly Cell[] = (() => {
  const cells: Cell[] = [];
  const add = (type: string, method: string, setup: string[], expr: string): void => {
    cells.push(ic(type, method, setup, expr));
  };
  // --- interfaces: codeunits, extensible enum values, unassigned variables, is and as ---
  add("Intf", "ImplSq", ["S := Sq;"], IC_NAMED);
  add("Intf", "ImplDbl", ["S := Dbl;"], IC_NAMED);
  add(
    "Intf",
    "Reassign",
    ["S := Sq;", "N1 := S.Calc(5);", "S := Dbl;"],
    "Format(N1, 0, 9) + '|' + Format(S.Calc(5), 0, 9)",
  );
  add("Intf", "EnumSq", ["K := K::Sq;", "S := K;"], IC_NAMED);
  add("Intf", "EnumDefault", ["K := K::Plain;", "S := K;"], IC_NAMED);
  add("Intf", "EnumUnknown", ['K := Enum::"IC Kind".FromInteger(99);', "S := K;"], IC_NAMED);
  add(
    "Intf",
    "EnumUnknownNoImpl",
    ["R := H.TryKind2(99, N1);"],
    `${IC_TRY} + '|' + Format(N1, 0, 9)`,
  );
  add("Intf", "EnumKnownKind2", ["R := H.TryKind2(1, N1);"], `${IC_TRY} + '|' + Format(N1, 0, 9)`);
  add("Intf", "UnassignedCall", ["R := H.TryCalc(S, N1);"], `${IC_TRY} + '|' + Format(N1, 0, 9)`);
  add(
    "Intf",
    "AssignedCall",
    ["S := Sq;", "R := H.TryCalc(S, N1);"],
    `${IC_TRY} + '|' + Format(N1, 0, 9)`,
  );
  add("Intf", "IsNamedSq", ["S := Sq;", 'R := S is "IC Named";'], "Format(R, 0, 9)");
  add("Intf", "IsNamedDbl", ["S := Dbl;", 'R := S is "IC Named";'], "Format(R, 0, 9)");
  add("Intf", "IsUnassigned", ['R := S is "IC Named";'], "Format(R, 0, 9)");
  add("Intf", "AsNamed", ["S := Sq;", 'Nm := S as "IC Named";'], "Nm.Name()");
  add("Intf", "AsNamedFail", ["S := Dbl;", "R := H.TryAsNamed(S, T);"], `${IC_TRY} + '|' + T`);
  add(
    "Intf",
    "ListOfInterface",
    ["LS.Add(Sq);", "LS.Add(Dbl);", "LS.Get(1, S);", "LS.Get(2, S2);"],
    "S.Name() + ',' + S2.Name() + '|' + Format(LS.Count(), 0, 9)",
  );
  // --- List of [T] ---
  add(
    "List",
    "GetInRange",
    [...IC_LIST, "R := H.TryGet(L, 2, N1);"],
    `${IC_TRY} + '|' + Format(N1, 0, 9)`,
  );
  add(
    "List",
    "GetOutOfRange",
    [...IC_LIST, "R := H.TryGet(L, 9, N1);"],
    `${IC_TRY} + '|' + Format(N1, 0, 9)`,
  );
  add("List", "IndexOfPresent", IC_LIST, "Format(L.IndexOf(20), 0, 9)");
  add("List", "IndexOfMissing", IC_LIST, "Format(L.IndexOf(99), 0, 9)");
  add("List", "ContainsTrue", IC_LIST, "Format(L.Contains(30), 0, 9)");
  add("List", "ContainsFalse", IC_LIST, "Format(L.Contains(99), 0, 9)");
  add("List", "GetRangeTwo", [...IC_LIST, "L2 := L.GetRange(2, 2);"], "H.Join(L2)");
  add("List", "GetRangeOne", [...IC_LIST, "L2 := L.GetRange(1, 1);"], "H.Join(L2)");
  add(
    "List",
    "RemoveValue",
    [...IC_LIST, "R := L.Remove(20);"],
    "Format(R, 0, 9) + '|' + H.Join(L)",
  );
  add(
    "List",
    "RemoveMissing",
    [...IC_LIST, "R := L.Remove(99);"],
    "Format(R, 0, 9) + '|' + H.Join(L)",
  );
  add(
    "List",
    "RemoveForwardLoop",
    [...IC_LIST, "R := H.TryRemoveForward(L);"],
    `${IC_TRY} + '|' + H.Join(L)`,
  );
  add(
    "List",
    "RemoveBackwardLoop",
    [...IC_LIST, "R := H.TryRemoveBackward(L);"],
    `${IC_TRY} + '|' + H.Join(L)`,
  );
  add("List", "Insert", [...IC_LIST, "L.Insert(2, 99);"], "H.Join(L)");
  add("List", "Set", [...IC_LIST, "L.Set(2, 77);"], "H.Join(L)");
  add(
    "List",
    "ValueAssign",
    [...IC_LIST, "L2 := L;", "L2.Add(99);"],
    "Format(L.Count(), 0, 9) + '|' + Format(L2.Count(), 0, 9)",
  );
  add("List", "PassByValue", [...IC_LIST, "H.AddByValue(L);"], "Format(L.Count(), 0, 9)");
  add("List", "PassByVar", [...IC_LIST, "H.AddByVar(L);"], "Format(L.Count(), 0, 9)");
  // --- Dictionary of [K, V] ---
  add("Dict", "GetPresent", [...IC_DICT, "R := H.TryGetD(D, 2, T);"], `${IC_TRY} + '|' + T`);
  add("Dict", "GetMissing", [...IC_DICT, "R := H.TryGetD(D, 9, T);"], `${IC_TRY} + '|' + T`);
  add(
    "Dict",
    "AddFresh",
    [...IC_DICT, "R := H.TryAddD(D, 9, 'n');"],
    `${IC_TRY} + '|' + Format(D.Count(), 0, 9)`,
  );
  add(
    "Dict",
    "AddDuplicate",
    [...IC_DICT, "R := H.TryAddD(D, 2, 'n');"],
    `${IC_TRY} + '|' + Format(D.Count(), 0, 9)`,
  );
  add(
    "Dict",
    "RemovePresent",
    [...IC_DICT, "R := D.Remove(2);"],
    "Format(R, 0, 9) + '|' + Format(D.Count(), 0, 9)",
  );
  add(
    "Dict",
    "RemoveMissing",
    [...IC_DICT, "R := D.Remove(9);"],
    "Format(R, 0, 9) + '|' + Format(D.Count(), 0, 9)",
  );
  add("Dict", "ContainsKeyTrue", IC_DICT, "Format(D.ContainsKey(2), 0, 9)");
  add("Dict", "ContainsKeyFalse", IC_DICT, "Format(D.ContainsKey(9), 0, 9)");
  add("Dict", "KeysObserved", IC_DICT, "H.JoinKeys(D)");
  add("Dict", "ValuesObserved", IC_DICT, "H.JoinValues(D)");
  add(
    "Dict",
    "SetExisting",
    [...IC_DICT, "D.Set(1, 'z');"],
    "D.Get(1) + '|' + Format(D.Count(), 0, 9)",
  );
  add("Dict", "SetNew", [...IC_DICT, "D.Set(9, 'n');"], "D.Get(9) + '|' + Format(D.Count(), 0, 9)");
  add(
    "Dict",
    "ValueAssign",
    [...IC_DICT, "D2 := D;", "D2.Add(9, 'x');"],
    "Format(D.Count(), 0, 9) + '|' + Format(D2.Count(), 0, 9)",
  );
  add(
    "Dict",
    "NestedAddThenMutate",
    ["L.Add(1);", "DL.Add('a', L);", "L.Add(2);", "DL.Get('a', L2);"],
    "Format(L2.Count(), 0, 9)",
  );
  add(
    "Dict",
    "NestedGetThenMutate",
    ["L.Add(1);", "DL.Add('a', L);", "DL.Get('a', L2);", "L2.Add(2);", "DL.Get('a', L);"],
    "Format(L.Count(), 0, 9) + '|' + Format(L2.Count(), 0, 9)",
  );
  // --- Variant ---
  // a Variant cannot be assigned back to an interface (AL0122): its Is* answers are all that can be read
  add("Var", "HoldsInterface", ["S := Sq;", "V := S;"], "H.Kinds(V)");
  add(
    "Var",
    "HoldsList",
    [...IC_LIST, "V := L;", "L2 := V;"],
    "H.Kinds(V) + '|' + Format(L2.Count(), 0, 9)",
  );
  add(
    "Var",
    "HoldsDict",
    [...IC_DICT, "V := D;", "D2 := V;"],
    "H.Kinds(V) + '|' + Format(D2.Count(), 0, 9)",
  );
  add(
    "Var",
    "HoldsRecord",
    ['Rec."Key" := 5;', "V := Rec;", "Rec2 := V;"],
    "H.Kinds(V) + '|' + Format(Rec2.\"Key\", 0, 9)",
  );
  add("Var", "HoldsCodeunit", ["V := Sq;"], "H.Kinds(V)");
  add("Var", "HoldsInteger", ["V := 7;"], "H.Kinds(V)");
  add(
    "Var",
    "ListCopiedIn",
    [...IC_LIST, "V := L;", "L.Add(99);", "L2 := V;"],
    "Format(L.Count(), 0, 9) + '|' + Format(L2.Count(), 0, 9)",
  );
  return cells;
})();
const IC_CU = ["IC Square", "IC Double", "IC Default", "IC Unknown", "IC Helper"] as const;
const icCu = (name: (typeof IC_CU)[number]): string =>
  `codeunit ${51000 + 1 + IC_CELLS.length + IC_CU.indexOf(name)} "${name}"`;
const icImpl = (name: string, tag: string, calc: string): string => `procedure Name(): Text
    begin
        exit('${tag}');
    end;

    procedure Calc(X: Integer): Integer
    begin
        exit(${calc});
    end;`;
export const INTERFACES_COLLECTIONS: Family = {
  name: "interfaces-collections",
  issue: "",
  known: [],
  testPermissions: "Disabled",
  extraIds: IC_CU.length,
  contrast: [
    ["Intf.ImplSq", "Intf.ImplDbl"],
    ["Intf.EnumSq", "Intf.EnumDefault"],
    ["Intf.EnumUnknown", "Intf.EnumDefault"],
    ["Intf.EnumUnknownNoImpl", "Intf.EnumKnownKind2"],
    ["Intf.UnassignedCall", "Intf.AssignedCall"],
    ["Intf.IsNamedSq", "Intf.IsNamedDbl"],
    ["Intf.AsNamed", "Intf.AsNamedFail"],
    ["List.GetInRange", "List.GetOutOfRange"],
    ["List.IndexOfPresent", "List.IndexOfMissing"],
    ["List.ContainsTrue", "List.ContainsFalse"],
    ["List.GetRangeTwo", "List.GetRangeOne"],
    ["List.RemoveValue", "List.RemoveMissing"],
    ["List.RemoveForwardLoop", "List.RemoveBackwardLoop"],
    ["Dict.GetPresent", "Dict.GetMissing"],
    ["Dict.AddFresh", "Dict.AddDuplicate"],
    ["Dict.RemovePresent", "Dict.RemoveMissing"],
    ["Dict.ContainsKeyTrue", "Dict.ContainsKeyFalse"],
    ["Dict.SetExisting", "Dict.SetNew"],
    ["Var.HoldsList", "Var.HoldsDict"],
    ["Var.HoldsRecord", "Var.HoldsCodeunit"],
    ["Var.HoldsCodeunit", "Var.HoldsInteger"],
  ],
  support: `interface "IC Shape"
{
    procedure Name(): Text;
    procedure Calc(X: Integer): Integer;
}

interface "IC Named"
{
    procedure Name(): Text;
}

enum 51000 "IC Kind" implements "IC Shape"
{
    Extensible = true;
    DefaultImplementation = "IC Shape" = "IC Default";
    UnknownValueImplementation = "IC Shape" = "IC Unknown";
    value(0; Plain) { }
    value(1; Sq) { Implementation = "IC Shape" = "IC Square"; }
    value(2; Dbl) { Implementation = "IC Shape" = "IC Double"; }
}

enum 51001 "IC Kind2" implements "IC Shape"
{
    Extensible = true;
    value(1; Sq) { Implementation = "IC Shape" = "IC Square"; }
    value(2; Dbl) { Implementation = "IC Shape" = "IC Double"; }
}

table 51000 "IC Rec"
{
    fields
    {
        field(1; "Key"; Integer) { }
    }
    keys { key(PK; "Key") { Clustered = true; } }
}

${icCu("IC Square")} implements "IC Shape", "IC Named"
{
    ${icImpl("IC Square", "sq", "X * X")}
}

${icCu("IC Double")} implements "IC Shape"
{
    ${icImpl("IC Double", "dbl", "X * 2")}
}

${icCu("IC Default")} implements "IC Shape"
{
    ${icImpl("IC Default", "def", "X + 100")}
}

${icCu("IC Unknown")} implements "IC Shape"
{
    ${icImpl("IC Unknown", "unk", "-1")}
}

${icCu("IC Helper")}
{
    [TryFunction]
    procedure TryCalc(Shape: Interface "IC Shape"; var Out: Integer)
    begin
        Out := Shape.Calc(5);
    end;

    [TryFunction]
    procedure TryKind2(Ordinal: Integer; var Out: Integer)
    var
        Kind: Enum "IC Kind2";
        Shape: Interface "IC Shape";
    begin
        Kind := Enum::"IC Kind2".FromInteger(Ordinal);
        Shape := Kind;
        Out := Shape.Calc(5);
    end;

    [TryFunction]
    procedure TryAsNamed(Shape: Interface "IC Shape"; var Out: Text)
    var
        Named: Interface "IC Named";
    begin
        Named := Shape as "IC Named";
        Out := Named.Name();
    end;

    [TryFunction]
    procedure TryGet(Items: List of [Integer]; Index: Integer; var Out: Integer)
    begin
        Out := Items.Get(Index);
    end;

    [TryFunction]
    procedure TryRemoveForward(var Items: List of [Integer])
    var
        I: Integer;
    begin
        for I := 1 to Items.Count() do
            if Items.Get(I) = 20 then
                Items.RemoveAt(I);
    end;

    [TryFunction]
    procedure TryRemoveBackward(var Items: List of [Integer])
    var
        I: Integer;
    begin
        for I := Items.Count() downto 1 do
            if Items.Get(I) = 20 then
                Items.RemoveAt(I);
    end;

    procedure AddByValue(Items: List of [Integer])
    begin
        Items.Add(99);
    end;

    procedure AddByVar(var Items: List of [Integer])
    begin
        Items.Add(99);
    end;

    procedure Join(Items: List of [Integer]): Text
    var
        I: Integer;
        T: Text;
    begin
        for I := 1 to Items.Count() do
            T += Format(Items.Get(I), 0, 9) + ',';
        exit(T);
    end;

    [TryFunction]
    procedure TryGetD(Map: Dictionary of [Integer, Text]; MapKey: Integer; var Out: Text)
    begin
        Out := Map.Get(MapKey);
    end;

    [TryFunction]
    procedure TryAddD(var Map: Dictionary of [Integer, Text]; MapKey: Integer; Value: Text)
    begin
        Map.Add(MapKey, Value);
    end;

    procedure JoinKeys(Map: Dictionary of [Integer, Text]): Text
    var
        MapKey: Integer;
        T: Text;
    begin
        foreach MapKey in Map.Keys() do
            T += Format(MapKey, 0, 9) + ',';
        exit(T);
    end;

    procedure JoinValues(Map: Dictionary of [Integer, Text]): Text
    var
        Value: Text;
        T: Text;
    begin
        foreach Value in Map.Values() do
            T += Value + ',';
        exit(T);
    end;

    procedure Kinds(Holder: Variant): Text
    begin
        exit(
            'rec=' + Format(Holder.IsRecord(), 0, 9) +
            ';cu=' + Format(Holder.IsCodeunit(), 0, 9) +
            ';int=' + Format(Holder.IsInteger(), 0, 9) +
            ';list=' + Format(Holder.IsList(), 0, 9) +
            ';dict=' + Format(Holder.IsDictionary(), 0, 9));
    end;
}
`,
  handles: {},
  cells: IC_CELLS,
};

/**
 * PR-526: transactions, the generated BC differential over rollback and what survives it (pre-commitment
 * docs/superpowers/specs/2026-11-29-pr526-transactions-differential.md). Invented AL: a real table with OnInsert/OnModify/
 * OnDelete triggers and a static table subscriber (both write a side row, then maybe fail), a second table with neither,
 * runner codeunits for `Codeunit.Run`, and a SingleInstance state codeunit whose `Mode` the cell sets. What errors-temp and
 * errors-temp-2 already measure is not repeated: a caller's write before a failing Run, a write in the target before its error,
 * Commit in a target that then errors, Commit in a TryFunction and in asserterror, temporary records, AutoIncrement.
 * Each cell that touches a table uses ONE key range of 100 (`txKey`), reads only it, never DeleteAlls a real table. Every
 * write inside a failing Run is made by the runner, never inside a TryFunction whose result is used. A cell that must pass in
 * test A (a `reader` cell), and a seed that is committed before a `Codeunit.Run`, write with the idempotent `PutRow`
 * (`PutRowVal`, `PutPlain`). That is NOT a rerun guard: committed rows (these seeds, a `Commit()` in a cell, a successful
 * `if Codeunit.Run` target) stay. The family is run ONCE, and its app is uninstalled WITH its data before any rerun, as
 * errors-temp-2's is. BC refuses a `Codeunit.Run` whose result is used while a write is open, so no cell and no runner has an
 * uncommitted write before such a Run: a seed is followed by `Commit();`, and the Outer target runs its inner Run first. A
 * `NumberSequence` Delete/Insert is treated as a write: `Commit();` follows `H.ResetSeq()`. Numbers go through
 * Format(x, 0, 9). Cell i is codeunit BASE_ID + 1 + i; the tables are 51000 and 51001; the support codeunits follow the last
 * cell (`extraIds`). Not built: "Commit then Error in one test, read by a second test" (an Error fails test A, and a `reader`
 * cell needs A to pass); the asserterror forms stand in for it.
 */
let txNext = 0;
/** A fresh key range of 100 for one cell. */
const txKey = (): number => {
  txNext += 1;
  return 1000 + txNext * 100;
};
const TX_VARS = [
  'H: Codeunit "TX Helper";',
  'State: Codeunit "TX State";',
  'Target: Codeunit "TX Global Run";',
  'Row: Record "TX Row";',
  'Plain: Record "TX Plain";',
  "R: Boolean;",
  "N: BigInteger;",
];
/** The setup every cell starts with: no last error, and the state codeunit back at mode '' with no hits. */
const TX_START = ["ClearLastError();", "State.Reset('');"];
const txRows = (k: number): string => `Format(H.RowCount(${k}, ${k + 99}), 0, 9)`;
const txPlainRows = (k: number): string => `Format(H.PlainCount(${k}, ${k + 99}), 0, 9)`;
const tx = (type: string, method: string, setup: string[], call: string): Cell => ({
  type,
  method,
  state: "tx",
  vars: TX_VARS,
  setup: [...TX_START, ...setup],
  call,
});
/** A cell whose call is one Error('V:[..]', expr). */
const txv = (type: string, method: string, setup: string[], expr: string): Cell =>
  tx(type, method, setup, `Error('V:[%1]', ${expr});`);
/** A two-test cell: test A (the setup and the call) must pass; test B reads the key range. */
const txReader = (
  type: string,
  method: string,
  k: number,
  setup: string[],
  call: string,
): Cell => ({
  ...tx(type, method, setup, call),
  reader: {
    vars: ['H: Codeunit "TX Helper";'],
    call: `Error('V:[%1]', ${txRows(k)});`,
  },
});
const TX_CELLS: readonly Cell[] = (() => {
  const cells: Cell[] = [];
  const add = (c: Cell): void => {
    cells.push(c);
  };
  const newRow = (k: number, val: string): string[] => [
    "Row.Init();",
    `Row."Key" := ${k};`,
    `Row.Val := '${val}';`,
  ];
  // --- run: Codeunit.Run inside Codeunit.Run, and a TryFunction inside a target ---
  for (const [method, mode] of [
    ["NestedInnerFail", "innerfail"],
    ["NestedInnerOk", "innerok"],
    ["NestedOuterErr", "outererr"],
  ] as const) {
    const k = txKey();
    add(
      txv(
        "Run",
        method,
        [
          `State.Reset('${mode}');`,
          "Row.Init();",
          `Row."Key" := ${k + 1};`,
          'R := Codeunit.Run(Codeunit::"TX Outer", Row);',
        ],
        `Format(R, 0, 9) + '|' + Row.Val + '|' + ${txRows(k)}`,
      ),
    );
  }
  for (const [method, mode] of [
    ["TryInTargetFails", "tryfail"],
    ["TryInTargetOk", ""],
  ] as const) {
    const k = txKey();
    add(
      txv(
        "Run",
        method,
        [
          `State.Reset('${mode}');`,
          "Row.Init();",
          `Row."Key" := ${k + 1};`,
          'R := Codeunit.Run(Codeunit::"TX Try Runner", Row);',
        ],
        `Format(R, 0, 9) + '|' + Row.Val + '|' + ${txRows(k)}`,
      ),
    );
  }
  // --- commit: what test B sees of test A's writes ---
  {
    const k = txKey();
    add(
      txReader(
        "Commit",
        "CommitThenAssertError",
        k,
        [`H.PutRow(${k + 1});`, "Commit();"],
        "asserterror Error('TX A failed');",
      ),
    );
  }
  {
    const k = txKey();
    add(
      txReader(
        "Commit",
        "AssertErrorNoCommit",
        k,
        [`H.PutRow(${k + 1});`],
        "asserterror Error('TX A failed');",
      ),
    );
  }
  {
    const k = txKey();
    add(txReader("Commit", "WrittenCommitted", k, [`H.PutRow(${k + 1});`], "Commit();"));
  }
  {
    const k = txKey();
    add(txReader("Commit", "WrittenUncommitted", k, [], `H.PutRow(${k + 1});`));
  }
  {
    const k = txKey();
    // nothing is written: a control whose key range stays empty
    add(txReader("Commit", "NotWritten", k, [], "Commit();"));
  }
  // (a Run that fails, then a Commit, is errors-temp-2's Run.AfterCommitFail: not repeated)
  // --- locks and isolation: reads after a lock, ReadIsolation read back, Consistent ---
  for (const [method, seed, stmt] of [
    ["LockTableRow", true, "Row.LockTable();"],
    ["LockTableEmpty", false, "Row.LockTable();"],
    ["LatestRow", true, 'SelectLatestVersion(Database::"TX Row");'],
    ["LatestEmpty", false, 'SelectLatestVersion(Database::"TX Row");'],
  ] as const) {
    const k = txKey();
    add(txv("Lock", method, [...(seed ? [`H.InsertRow(${k + 1});`] : []), stmt], txRows(k)));
  }
  for (const [method, level] of [
    ["IsoDefault", ""],
    ["IsoReadUncommitted", "ReadUncommitted"],
    ["IsoReadCommitted", "ReadCommitted"],
    ["IsoRepeatableRead", "RepeatableRead"],
    ["IsoUpdLock", "UpdLock"],
  ] as const) {
    add(
      txv(
        "Lock",
        method,
        level === "" ? [] : [`Row.ReadIsolation := IsolationLevel::${level};`],
        "Format(Row.ReadIsolation, 0, 9)",
      ),
    );
  }
  // a Commit is the answer: BC's error text if it refuses (the cell fails with it), else the cell's own marker
  for (const [method, flag] of [
    ["ConsistentFalse", "false"],
    ["ConsistentTrue", "true"],
  ] as const) {
    const k = txKey();
    add(
      tx(
        "Lock",
        method,
        // PutRow: a Commit that succeeds keeps the row, so a rerun must not hit a duplicate key
        [`H.PutRow(${k + 1});`, `Row.Get(${k + 1});`, `Row.Consistent(${flag});`, "Commit();"],
        "Error('V:[committed]');",
      ),
    );
  }
  // --- state across rollback: a SingleInstance codeunit, a codeunit instance's global, a number sequence ---
  add(txv("State", "SingleNoRun", ["State.Reset('fail');"], "Format(State.Hits(), 0, 9)"));
  add(
    txv(
      "State",
      "SingleAfterFail",
      ["State.Reset('fail');", 'R := Codeunit.Run(Codeunit::"TX Bump Run");'],
      "Format(State.Hits(), 0, 9)",
    ),
  );
  add(
    txv(
      "State",
      "SingleAfterOk",
      ['R := Codeunit.Run(Codeunit::"TX Bump Run");'],
      "Format(State.Hits(), 0, 9)",
    ),
  );
  add(txv("State", "GlobalNoRun", ["State.Reset('fail');"], "Format(Target.Hits(), 0, 9)"));
  add(
    txv(
      "State",
      "GlobalAfterFail",
      ["State.Reset('fail');", "R := Target.Run();"],
      "Format(Target.Hits(), 0, 9)",
    ),
  );
  add(txv("State", "GlobalAfterOk", ["R := Target.Run();"], "Format(Target.Hits(), 0, 9)"));
  add(
    txv(
      "State",
      "SeqNoRun",
      ["H.ResetSeq();", "N := NumberSequence.Next('TXSeqA');"],
      "Format(N, 0, 9)",
    ),
  );
  add(
    txv(
      "State",
      "SeqAfterFail",
      [
        "H.ResetSeq();",
        "Commit();",
        "State.Reset('fail');",
        'R := Codeunit.Run(Codeunit::"TX Seq Run");',
        "N := NumberSequence.Next('TXSeqA');",
      ],
      "Format(N, 0, 9)",
    ),
  );
  add(
    txv(
      "State",
      "SeqAfterOk",
      [
        "H.ResetSeq();",
        "Commit();",
        'R := Codeunit.Run(Codeunit::"TX Seq Run");',
        "N := NumberSequence.Next('TXSeqA');",
      ],
      "Format(N, 0, 9)",
    ),
  );
  // --- trigger errors after a partial write: the table's own trigger (TRIG) and a table subscriber (SUB) ---
  // the row writes a side row (+50 for the trigger, +60 for the subscriber) and then fails or not; the Run rolls both back
  for (const [tag, runner] of [
    ["TRIG", "TX Ins Runner"],
    ["SUB", "TX Ins Runner"],
  ] as const) {
    const label = tag === "TRIG" ? "Trigger" : "Sub";
    for (const [suffix, val] of [
      ["Err", `${tag}ERR`],
      ["Ok", `${tag}OK`],
    ] as const) {
      const k = txKey();
      add(
        txv(
          "Trig",
          `${label}Insert${suffix}`,
          [...newRow(k + 1, val), `R := Codeunit.Run(Codeunit::"${runner}", Row);`],
          `Format(R, 0, 9) + '|' + ${txRows(k)} + '|' + H.ValOf(${k + 1})`,
        ),
      );
    }
    for (const [suffix, val] of [
      ["Err", `${tag}ERR`],
      ["Ok", `${tag}OK`],
    ] as const) {
      const k = txKey();
      add(
        txv(
          "Trig",
          `${label}Modify${suffix}`,
          [
            `H.PutRow(${k + 1});`,
            "Commit();",
            `Row.Get(${k + 1});`,
            `Row.Val := '${val}';`,
            'R := Codeunit.Run(Codeunit::"TX Mod Runner", Row);',
          ],
          `Format(R, 0, 9) + '|' + ${txRows(k)} + '|' + H.ValOf(${k + 1})`,
        ),
      );
    }
    for (const [suffix, val] of [
      ["Err", `${tag}ERR`],
      ["Ok", `${tag}OK`],
    ] as const) {
      const k = txKey();
      add(
        txv(
          "Trig",
          `${label}Delete${suffix}`,
          [
            `H.PutRowVal(${k + 1}, '${val}');`,
            "Commit();",
            `Row.Get(${k + 1});`,
            'R := Codeunit.Run(Codeunit::"TX Del Runner", Row);',
          ],
          `Format(R, 0, 9) + '|' + ${txRows(k)} + '|' + H.ValOf(${k + 1})`,
        ),
      );
    }
  }
  // --- R1261: the second insert of a key that exists, on a real table (triggers and a subscriber) and on a plain one ---
  // Every answer says whether the error text holds `already exists` (never the raw text: BC may group the key's digits, 4,001)
  // and the row count. Direct: the insert and a read of the count sit in one asserterror. DirectNoRead is the original
  // events-binding cell's exact shape: nothing is read after the insert, the cell ends in Error('V:[not reached]'), so the
  // answer is BC's own error text if the insert raises at once (raw: the one cell that cannot be culture-neutral), else the
  // marker. Run: the Run's result, the flag and the count. Bool: the insert's return value is used.
  // A seed before a Run is idempotent and committed (BC refuses a used-result Run with a write open); the Direct and the
  // DirectNoRead cells seed with a plain uncommitted insert, as the original did.
  for (const [table, rec, put, ins, count] of [
    ["Real", "Row", "H.PutRow", "H.InsertRow", txRows],
    ["Plain", "Plain", "H.PutPlain", "H.InsertPlain", txPlainRows],
  ] as const) {
    const runner = table === "Real" ? "TX Ins Runner" : "TX Plain Runner";
    const countCall = (k: number): string =>
      table === "Real" ? `H.RowCount(${k}, ${k + 99})` : `H.PlainCount(${k}, ${k + 99})`;
    const dup = (k: number, seed: string): string[] => [
      `${seed}(${k + 1});`,
      ...(seed === put ? ["Commit();"] : []),
      `${rec}.Init();`,
      `${rec}."Key" := ${k + 1};`,
      `${rec}.Val := 'dup';`,
    ];
    const exists = "Format(StrPos(GetLastErrorText(), 'already exists') > 0, 0, 9)";
    for (const flag of ["true", "false"]) {
      const name = flag === "true" ? "True" : "False";
      {
        const k = txKey();
        add(
          tx(
            "Dup",
            `${table}${name}Direct`,
            dup(k, ins),
            `asserterror begin ${rec}.Insert(${flag}); N := ${countCall(k)}; end; Error('V:[%1|%2]', ${exists}, ${count(k)});`,
          ),
        );
      }
      {
        const k = txKey();
        add(
          tx(
            "Dup",
            `${table}${name}DirectNoRead`,
            dup(k, ins),
            `${rec}.Insert(${flag}); Error('V:[not reached]');`,
          ),
        );
      }
      {
        const k = txKey();
        add(
          txv(
            "Dup",
            `${table}${name}Run`,
            [
              ...dup(k, put),
              ...(flag === "false" ? ["State.Reset('notrigger');"] : []),
              `R := Codeunit.Run(Codeunit::"${runner}", ${rec});`,
            ],
            `Format(R, 0, 9) + '|' + ${exists} + '|' + ${count(k)}`,
          ),
        );
      }
    }
    {
      const k = txKey();
      add(
        txv(
          "Dup",
          `${table}BoolTrue`,
          [...dup(k, ins), `R := ${rec}.Insert(true);`],
          `Format(R, 0, 9) + '|' + ${count(k)}`,
        ),
      );
    }
    {
      const k = txKey();
      add(
        txv(
          "Dup",
          `${table}NoDupRun`,
          [
            `${put}(${k + 1});`,
            "Commit();",
            `${rec}.Init();`,
            `${rec}."Key" := ${k + 2};`,
            `${rec}.Val := 'dup';`,
            `R := Codeunit.Run(Codeunit::"${runner}", ${rec});`,
          ],
          `Format(R, 0, 9) + '|' + ${exists} + '|' + ${count(k)}`,
        ),
      );
    }
  }
  return cells;
})();
/** The support codeunits, in id order after the last cell. */
const TX_CU = [
  "TX State",
  "TX Helper",
  "TX Ins Runner",
  "TX Mod Runner",
  "TX Del Runner",
  "TX Plain Runner",
  "TX Run Fail",
  "TX Run Ok",
  "TX Outer",
  "TX Try Runner",
  "TX Bump Run",
  "TX Global Run",
  "TX Seq Run",
  "TX Table Sub",
] as const;
const txCu = (name: (typeof TX_CU)[number]): string =>
  `codeunit ${51000 + 1 + TX_CELLS.length + TX_CU.indexOf(name)} "${name}"`;
export const TRANSACTIONS: Family = {
  name: "transactions",
  issue: "",
  known: [],
  testPermissions: "Disabled",
  extraIds: TX_CU.length,
  contrast: [
    ["Run.NestedInnerFail", "Run.NestedInnerOk"],
    ["Run.NestedInnerOk", "Run.NestedOuterErr"],
    ["Run.TryInTargetFails", "Run.TryInTargetOk"],
    ["Commit.WrittenCommitted", "Commit.NotWritten"],
    ["Commit.CommitThenAssertError", "Commit.AssertErrorNoCommit"],
    // Lock.LockTable*, Lock.Latest* (they differ only by the seed) and Lock.Iso* (they read back what they set) are observed
    // only: they prove nothing about the feature, so they are not pairs
    ["Lock.ConsistentFalse", "Lock.ConsistentTrue"],
    ["State.SingleAfterFail", "State.SingleNoRun"],
    ["State.GlobalAfterFail", "State.GlobalNoRun"],
    ["State.SeqAfterFail", "State.SeqNoRun"],
    ["Trig.TriggerInsertErr", "Trig.TriggerInsertOk"],
    ["Trig.TriggerModifyErr", "Trig.TriggerModifyOk"],
    ["Trig.TriggerDeleteErr", "Trig.TriggerDeleteOk"],
    ["Trig.SubInsertErr", "Trig.SubInsertOk"],
    ["Trig.SubModifyErr", "Trig.SubModifyOk"],
    ["Trig.SubDeleteErr", "Trig.SubDeleteOk"],
    ["Dup.RealTrueRun", "Dup.RealNoDupRun"],
    ["Dup.PlainTrueRun", "Dup.PlainNoDupRun"],
    // R1261's cause: the same insert with and without a read after it
    ["Dup.RealTrueDirect", "Dup.RealTrueDirectNoRead"],
    ["Dup.PlainTrueDirect", "Dup.PlainTrueDirectNoRead"],
    ["Dup.RealFalseDirect", "Dup.RealFalseDirectNoRead"],
    ["Dup.PlainFalseDirect", "Dup.PlainFalseDirectNoRead"],
  ],
  support: `table 51000 "TX Row"
{
    fields
    {
        field(1; "Key"; Integer) { }
        field(2; Val; Text[30]) { }
        field(3; Qty; Integer) { }
    }
    keys { key(PK; "Key") { Clustered = true; } }

    trigger OnInsert()
    begin
        Probe();
    end;

    trigger OnModify()
    begin
        Probe();
    end;

    trigger OnDelete()
    begin
        Probe();
    end;

    // TRIGERR / TRIGOK: write a side row at key + 50, then fail (TRIGERR) or carry on (TRIGOK)
    local procedure Probe()
    var
        Side: Record "TX Row";
    begin
        if (Rec.Val <> 'TRIGERR') and (Rec.Val <> 'TRIGOK') then
            exit;
        Side.Init();
        Side."Key" := Rec."Key" + 50;
        Side.Val := 'side';
        Side.Insert(false);
        if Rec.Val = 'TRIGERR' then
            Error('TX trigger failed');
    end;
}

table 51001 "TX Plain"
{
    fields
    {
        field(1; "Key"; Integer) { }
        field(2; Val; Text[30]) { }
    }
    keys { key(PK; "Key") { Clustered = true; } }
}

${txCu("TX State")}
{
    SingleInstance = true;

    var
        ModeText: Text;
        HitCount: Integer;

    procedure Reset(NewMode: Text)
    begin
        ModeText := NewMode;
        HitCount := 0;
    end;

    procedure Mode(): Text
    begin
        exit(ModeText);
    end;

    procedure Bump()
    begin
        HitCount += 1;
    end;

    procedure Hits(): Integer
    begin
        exit(HitCount);
    end;
}

${txCu("TX Helper")}
{
    var
        State: Codeunit "TX State";

    procedure InsertRow(K: Integer)
    begin
        InsertRowVal(K, 'plain');
    end;

    procedure InsertRowVal(K: Integer; V: Text)
    var
        Row: Record "TX Row";
    begin
        Row.Init();
        Row."Key" := K;
        Row.Val := CopyStr(V, 1, 30);
        Row.Qty := 1;
        Row.Insert(false);
    end;

    // idempotent: a row a cell commits stays, and the same call must not hit a duplicate key
    procedure PutRow(K: Integer)
    begin
        PutRowVal(K, 'plain');
    end;

    procedure PutRowVal(K: Integer; V: Text)
    var
        Row: Record "TX Row";
    begin
        if Row.Get(K) then
            exit;
        InsertRowVal(K, V);
    end;

    procedure PutPlain(K: Integer)
    var
        Plain: Record "TX Plain";
    begin
        if Plain.Get(K) then
            exit;
        InsertPlain(K);
    end;

    procedure InsertPlain(K: Integer)
    var
        Plain: Record "TX Plain";
    begin
        Plain.Init();
        Plain."Key" := K;
        Plain.Val := 'plain';
        Plain.Insert(false);
    end;

    procedure RowCount(Lo: Integer; Hi: Integer): Integer
    var
        Row: Record "TX Row";
    begin
        Row.SetRange("Key", Lo, Hi);
        exit(Row.Count());
    end;

    procedure PlainCount(Lo: Integer; Hi: Integer): Integer
    var
        Plain: Record "TX Plain";
    begin
        Plain.SetRange("Key", Lo, Hi);
        exit(Plain.Count());
    end;

    procedure ValOf(K: Integer): Text
    var
        Row: Record "TX Row";
    begin
        if Row.Get(K) then
            exit(Row.Val);
        exit('<none>');
    end;

    procedure ResetSeq()
    begin
        if NumberSequence.Exists('TXSeqA') then
            NumberSequence.Delete('TXSeqA');
        NumberSequence.Insert('TXSeqA', 1, 1);
    end;

    // no write: a TryFunction that fails in mode 'tryfail'
    [TryFunction]
    procedure TryStep()
    begin
        if State.Mode() = 'tryfail' then
            Error('TX try failed');
    end;
}

${txCu("TX Ins Runner")}
{
    TableNo = "TX Row";

    var
        State: Codeunit "TX State";

    trigger OnRun()
    begin
        if State.Mode() = 'notrigger' then
            Rec.Insert(false)
        else
            Rec.Insert(true);
    end;
}

${txCu("TX Mod Runner")}
{
    TableNo = "TX Row";

    trigger OnRun()
    begin
        Rec.Modify(true);
    end;
}

${txCu("TX Del Runner")}
{
    TableNo = "TX Row";

    trigger OnRun()
    begin
        Rec.Delete(true);
    end;
}

${txCu("TX Plain Runner")}
{
    TableNo = "TX Plain";

    var
        State: Codeunit "TX State";

    trigger OnRun()
    begin
        if State.Mode() = 'notrigger' then
            Rec.Insert(false)
        else
            Rec.Insert(true);
    end;
}

${txCu("TX Run Fail")}
{
    TableNo = "TX Row";

    trigger OnRun()
    begin
        Rec.Insert();
        Error('TX run failed');
    end;
}

${txCu("TX Run Ok")}
{
    TableNo = "TX Row";

    trigger OnRun()
    begin
        Rec.Insert();
    end;
}

${txCu("TX Outer")}
{
    TableNo = "TX Row";

    var
        State: Codeunit "TX State";

    // writes its own row, runs an inner target (failing in mode 'innerfail'), keeps going; fails itself in mode 'outererr'
    trigger OnRun()
    var
        Inner: Record "TX Row";
        Ok: Boolean;
    begin
        // BC refuses a Run whose result is used while a write is open: the inner Run comes first, the write after it
        Inner.Init();
        Inner."Key" := Rec."Key" + 1;
        if State.Mode() = 'innerfail' then
            Ok := Codeunit.Run(Codeunit::"TX Run Fail", Inner)
        else
            Ok := Codeunit.Run(Codeunit::"TX Run Ok", Inner);
        Rec.Val := Format(Ok, 0, 9);
        Rec.Insert(false);
        if State.Mode() = 'outererr' then
            Error('TX outer failed');
    end;
}

${txCu("TX Try Runner")}
{
    TableNo = "TX Row";

    var
        H: Codeunit "TX Helper";

    // a TryFunction inside the target (no write in it), then the target's own write
    trigger OnRun()
    var
        Ok: Boolean;
    begin
        Ok := H.TryStep();
        Rec.Val := CopyStr(Format(Ok, 0, 9) + '|' + GetLastErrorText(), 1, 30);
        Rec.Insert();
    end;
}

${txCu("TX Bump Run")}
{
    var
        State: Codeunit "TX State";

    trigger OnRun()
    begin
        State.Bump();
        if State.Mode() = 'fail' then
            Error('TX bump failed');
    end;
}

${txCu("TX Global Run")}
{
    var
        State: Codeunit "TX State";
        HitCount: Integer;

    procedure Hits(): Integer
    begin
        exit(HitCount);
    end;

    trigger OnRun()
    begin
        HitCount += 1;
        if State.Mode() = 'fail' then
            Error('TX global failed');
    end;
}

${txCu("TX Seq Run")}
{
    var
        State: Codeunit "TX State";

    trigger OnRun()
    var
        V: BigInteger;
    begin
        V := NumberSequence.Next('TXSeqA');
        if State.Mode() = 'fail' then
            Error('TX seq failed');
    end;
}

${txCu("TX Table Sub")}
{
    // SUBERR / SUBOK on the row's Val, only when the trigger runs (the seeds insert with false): write a side row at key + 60,
    // then fail (SUBERR) or carry on (SUBOK)
    [EventSubscriber(ObjectType::Table, Database::"TX Row", 'OnAfterInsertEvent', '', false, false)]
    local procedure OnAfterInsert(var Rec: Record "TX Row"; RunTrigger: Boolean)
    begin
        Probe(Rec, RunTrigger);
    end;

    [EventSubscriber(ObjectType::Table, Database::"TX Row", 'OnAfterModifyEvent', '', false, false)]
    local procedure OnAfterModify(var Rec: Record "TX Row"; var xRec: Record "TX Row"; RunTrigger: Boolean)
    begin
        Probe(Rec, RunTrigger);
    end;

    [EventSubscriber(ObjectType::Table, Database::"TX Row", 'OnAfterDeleteEvent', '', false, false)]
    local procedure OnAfterDelete(var Rec: Record "TX Row"; RunTrigger: Boolean)
    begin
        Probe(Rec, RunTrigger);
    end;

    local procedure Probe(var Rec: Record "TX Row"; RunTrigger: Boolean)
    var
        Side: Record "TX Row";
    begin
        if not RunTrigger then
            exit;
        if (Rec.Val <> 'SUBERR') and (Rec.Val <> 'SUBOK') then
            exit;
        Side.Init();
        Side."Key" := Rec."Key" + 60;
        Side.Val := 'side';
        Side.Insert(false);
        if Rec.Val = 'SUBERR' then
            Error('TX subscriber failed');
    end;
}
`,
  handles: {},
  cells: TX_CELLS,
};

/**
 * PR-527: record and RecordRef operations, the generated BC differential (pre-commitment
 * docs/superpowers/specs/2026-11-29-pr527-record-ops-differential.md). Invented AL: a real table `RO Row` with OnInsert/OnModify/
 * OnDelete/OnRename triggers, an OnValidate on Qty and a table subscriber (both only COUNT what ran and note xRec, through a
 * SingleInstance state codeunit: nothing writes to the database inside a trigger or subscriber), a parent and a child table with
 * a TableRelation, a FlowFilter and a FlowField over a line table, and three copy tables whose same-numbered fields differ.
 * Not repeated, as record-filters, fieldref-convert, pubapp-flowfield, errors-temp and errors-temp-2 already measure them: the
 * SetRange/SetFilter forms, the 36 Order cells (Region/Kind keys, Ascending(false) with FindSet, Find('=','<','>'), Next(n) with
 * n past the end and negative n, FirstText/LastText), FilterGroup 2 and 10, the group cells of GetFilters/CopyFilters/
 * CopyFilter/SetRecFilter/Reset, Count and IsEmpty, CalcFields, FlowFilter on a FlowField, CalcSums on a key, ModifyAll and
 * DeleteAll WITHOUT triggers, Mark, Rename ok/bad and trigger cells on bad rows, temporary records. Each cell seeds six rows in
 * ONE key range of 50 (`roKey`; the rows sit at offsets 1..6, a rename or an insert goes to 10, 30 or 40), reads only that range
 * (a loop guard or `H.Own`) and never DeleteAlls a table except the filtered `Row.DeleteAll` of the Bulk group. Rows are
 * inserted in the order 3,1,5,2,6,4, so a runtime that sorts ties by insertion order is told from BC. An order with ties on a key
 * is answered in the full-key order (the key's fields, then the primary key). `SetCurrentKey(Grp)` has real ties: the table has a
 * key on Grp alone (`ByGrpOnly`, listed before `ByGrp (Grp, Qty)`), so BC orders the Grp ties by the primary key (2,4,6,1,3,5), where
 * `SetCurrentKey(Grp, Qty)` gives 4,6,2,3,1,5. No cell commits, no Codeunit.Run, no TryFunction:
 * every write rolls back with its test. The family is run ONCE per install and its app is uninstalled WITH its data before any
 * rerun. Numbers and booleans go through Format(x, 0, 9). Cell i is codeunit BASE_ID + 1 + i; the tables are 51000..51006; the
 * support codeunits follow the last cell (`extraIds`).
 */
let roNext = 0;
/** A fresh key range of 50 for one cell. */
const roKey = (): number => {
  roNext += 1;
  return 1000 + roNext * 50;
};
const RO_VARS = [
  'H: Codeunit "RO Helper";',
  'State: Codeunit "RO State";',
  'Row: Record "RO Row";',
  'Src: Record "RO Row";',
  'Other: Record "RO Row";',
  'Par: Record "RO Parent";',
  'Par2: Record "RO Parent";',
  'Chi: Record "RO Child";',
  'CopyA: Record "RO Copy A";',
  'CopyB: Record "RO Copy B";',
  'CopyC: Record "RO Copy C";',
  "RecRef: RecordRef;",
  "RecRef2: RecordRef;",
  "FldRef: FieldRef;",
  "R: Boolean;",
  "N: Integer;",
  "T0: Text;",
  "T1: Text;",
];
/** The setup every cell starts with: no last error, and the state codeunit emptied. */
const RO_START = ["ClearLastError();", "State.Reset();"];
/** What ran, as the counts the trigger (T), and the subscriber with RunTrigger true (S1) and false (S0) saw. */
const roHits = (kind: string): string =>
  `'T=' + ${n9(`State.Count('T:${kind}')`)} + '|S1=' + ${n9(`State.Count('S:${kind}:1')`)} + '|S0=' + ${n9(`State.Count('S:${kind}:0')`)}`;
const RO_CELLS: readonly Cell[] = (() => {
  const cells: Cell[] = [];
  const add = (type: string, method: string, f: (k: number) => [string[], string]): void => {
    const k = roKey();
    const [setup, expr] = f(k);
    // the tokens a cell may use for its own range: @own, @get2 (the row at offset 2) and @k40 (the key at offset 40)
    const sub = (s: string): string =>
      s
        .replaceAll("@own", `H.Own(Row, ${k});`)
        .replaceAll("@get2", `Row.Get(${k + 2});`)
        .replaceAll("@k40", String(k + 40));
    cells.push({
      type,
      method,
      state: "ro",
      vars: RO_VARS,
      setup: [...RO_START, ...setup.map(sub)],
      call: `Error('V:[%1]', ${expr});`,
    });
  };
  const seed = (k: number): string => `H.Seed(${k});`;
  const own = (k: number): string => `H.Own(Row, ${k});`;
  const keys = (k: number): string => `H.Keys(Row, ${k})`;
  // --- bulk: ModifyAll, DeleteAll, Modify, Insert with RunTrigger true, false and left out ---
  for (const [method, arg] of [
    ["ModAllTrue", ", true"],
    ["ModAllFalse", ", false"],
    ["ModAllDefault", ""],
  ] as const)
    add("Bulk", method, (k) => [
      [seed(k), own(k), "Row.SetRange(Grp, 'A');", `Row.ModifyAll(Qty, 99${arg});`],
      `${roHits("mod")} + '|' + H.Rows(${k})`,
    ]);
  add("Bulk", "ModAllNone", (k) => [
    [seed(k), own(k), "Row.SetRange(Grp, 'Z');", "Row.ModifyAll(Qty, 99, true);"],
    `${roHits("mod")} + '|' + H.Rows(${k})`,
  ]);
  for (const [method, arg] of [
    ["DelAllTrue", "true"],
    ["DelAllFalse", "false"],
    ["DelAllDefault", ""],
  ] as const)
    add("Bulk", method, (k) => [
      [seed(k), own(k), "Row.SetRange(Grp, 'A');", `Row.DeleteAll(${arg});`],
      `${roHits("del")} + '|' + H.Rows(${k})`,
    ]);
  for (const [method, arg] of [
    ["ModOneTrue", "true"],
    ["ModOneFalse", "false"],
  ] as const)
    add("Bulk", method, (k) => [
      [seed(k), `Row.Get(${k + 2});`, "Row.Qty := 5;", `Row.Modify(${arg});`],
      `${roHits("mod")} + '|' + H.Rows(${k})`,
    ]);
  for (const [method, arg] of [
    ["InsOneTrue", "true"],
    ["InsOneFalse", "false"],
  ] as const)
    add("Bulk", method, (k) => [
      [
        seed(k),
        "Row.Init();",
        `Row."Key" := ${k + 10};`,
        "Row.Name := 'New';",
        `Row.Insert(${arg});`,
      ],
      `${roHits("ins")} + '|' + H.Rows(${k})`,
    ]);
  // --- rename: the rows a TableRelation refers to, the OnRename trigger, a rename onto an existing key ---
  add("Rename", "ChildRelated", (k) => [
    [
      `H.SeedFamily('P${k + 1}', ${k + 1});`,
      `Par.Get('P${k + 1}');`,
      `Par.Rename('P${k + 2}');`,
      `Chi.Get(${k + 1});`,
    ],
    `Chi."Parent Code" + '|' + Chi."Other Ref"`,
  ]);
  add("Rename", "NoChild", (k) => [
    [`H.SeedParent('P${k + 1}');`, `Par.Get('P${k + 1}');`, `Par.Rename('P${k + 2}');`],
    `${n9(`Par2.Get('P${k + 1}')`)} + '|' + ${n9(`Par2.Get('P${k + 2}')`)}`,
  ]);
  add("Rename", "ParentRenameNote", (k) => [
    [`H.SeedFamily('P${k + 1}', ${k + 1});`, `Par.Get('P${k + 1}');`, `Par.Rename('P${k + 2}');`],
    "State.NoteOf('P:xr')",
  ]);
  add("Rename", "ToExisting", (k) => [
    [
      `H.SeedParent('P${k + 1}');`,
      `H.SeedParent('P${k + 2}');`,
      `Par.Get('P${k + 1}');`,
      // the read inside the block: a write BC buffers shows its error at the next read of the table
      `asserterror begin Par.Rename('P${k + 2}'); R := Par2.Get('P${k + 1}'); end;`,
    ],
    `${n9("GetLastErrorText() <> ''")} + '|' + ${n9(`Par2.Get('P${k + 1}')`)}`,
  ]);
  add("Rename", "ToFree", (k) => [
    [`H.SeedParent('P${k + 1}');`, `Par.Get('P${k + 1}');`, `Par.Rename('P${k + 3}');`],
    `${n9("GetLastErrorText() <> ''")} + '|' + ${n9(`Par2.Get('P${k + 1}')`)}`,
  ]);
  add("Rename", "RowRenameHits", (k) => [
    [seed(k), `Row.Get(${k + 2});`, `Row.Rename(${k + 30});`],
    `${roHits("ren")} + '|' + H.Rows(${k})`,
  ]);
  add("Rename", "RowRenameSameKey", (k) => [
    [
      seed(k),
      `Row.Get(${k + 2});`,
      `asserterror begin Row.Rename(${k + 2}); R := Src.Get(${k + 2}); end;`,
    ],
    `${n9("GetLastErrorText() <> ''")} + '|' + ${roHits("ren")}`,
  ]);
  // --- transfer: TransferFields with and without InitPrimaryKeyFields, across tables whose same-numbered fields differ ---
  const xfer = (method: string, extra: string[], expr: (k: number) => string): void =>
    add("Xfer", method, (k) => [[seed(k), "@get2", ...extra], expr(k)]);
  const rowOut = (k: number): string =>
    `${n9(`Other."Key" - ${k}`)} + '|' + Other.Name + '|' + ${n9("Other.Qty")}`;
  xfer("Same", ["Other.TransferFields(Row);"], rowOut);
  xfer("NoInitPk", ['Other."Key" := @k40;', "Other.TransferFields(Row, false);"], rowOut);
  xfer("InitPkTrue", ['Other."Key" := @k40;', "Other.TransferFields(Row, true);"], rowOut);
  const copyOut =
    (v: string) =>
    (k: number): string =>
      `${n9(`${v}."Key" - ${k}`)} + '|' + ${v}.Name + '|' + ${n9(`${v}.Qty`)}`;
  xfer("ToCopyA", ["CopyA.TransferFields(Row);"], copyOut("CopyA"));
  xfer("ToCopyBText", ["CopyB.TransferFields(Row);"], () => "CopyB.Qty");
  xfer("NameFits", ["CopyC.TransferFields(Row);"], () => "CopyC.Name");
  xfer(
    "NameTooLong",
    ["Row.Name := 'Robert Bobby Bobson Bobbings';", "CopyC.TransferFields(Row);"],
    () => "CopyC.Name",
  );
  // Copy C has Qty as Integer (as Row) and the extra field, so nothing else can fail before Extra shows
  xfer("KeepsExtra", ["CopyC.Extra := 'keep';", "CopyC.TransferFields(Row);"], () => "CopyC.Extra");
  // --- filter groups: -1 (cross-column), 3 and 9, two groups at once, CopyFilters carrying a group ---
  const fg = (method: string, setup: (k: number) => string[], expr = keys): void =>
    add("Fgrp", method, (k) => [[seed(k), ...setup(k)], expr(k)]);
  // Grp 'B' and Qty 10 meet in row 3 only: the OR answers 1,3 (all B rows, and row 3) and the AND answers 3
  const cross = ["Row.FilterGroup(-1);", "Row.SetRange(Grp, 'B');", "Row.SetRange(Qty, 10);"];
  fg("CrossOr", () => [...cross, "Row.FilterGroup(0);"]);
  fg("CrossAnd", () => ["Row.SetRange(Grp, 'B');", "Row.SetRange(Qty, 10);"]);
  const crossG3 = [
    ...cross,
    "Row.FilterGroup(3);",
    "Row.SetRange(Qty, 0, 20);",
    "Row.FilterGroup(0);",
  ];
  fg("CrossWithGroup3", () => crossG3);
  fg("ResetAllGroups", () => [...crossG3, "Row.Reset();"]);
  fg("Group3Hit", () => [
    "Row.FilterGroup(3);",
    "Row.SetRange(Grp, 'A');",
    "Row.FilterGroup(0);",
    "Row.SetRange(Qty, 15, 45);",
  ]);
  fg("Group3Other", () => [
    "Row.FilterGroup(3);",
    "Row.SetRange(Grp, 'A');",
    "Row.FilterGroup(0);",
    "Row.SetRange(Qty, 50, 70);",
  ]);
  fg("Group9", () => ["Row.FilterGroup(9);", "Row.SetRange(Grp, 'C');", "Row.FilterGroup(0);"]);
  // (two groups on one field: record-filters has it, so not repeated here)
  fg(
    "GroupVisible",
    () => [
      "Row.FilterGroup(3);",
      "Row.SetRange(Grp, 'B');",
      "Row.FilterGroup(0);",
      "T0 := Row.GetFilter(Grp);",
      "Row.FilterGroup(3);",
      "T1 := Row.GetFilter(Grp);",
    ],
    () => "'g0=[' + T0 + ']|g3=[' + T1 + ']'",
  );
  fg(
    "GroupNumberMinusOne",
    () => ["Row.FilterGroup(-1);"],
    () => n9("Row.FilterGroup()"),
  );
  fg(
    "GroupNumberFive",
    () => ["Row.FilterGroup(5);"],
    () => n9("Row.FilterGroup()"),
  );
  // CopyFilters: the rows that match, and the Grp filter read back in group 0 and in group 3 (a copy that lands the filter in the
  // wrong group answers the same rows but a different g0/g3)
  const cfRead = [
    "T0 := Row.GetFilter(Grp);",
    "Row.FilterGroup(3);",
    "T1 := Row.GetFilter(Grp);",
    "Row.FilterGroup(0);",
  ];
  const cfExpr = (k: number): string => `${keys(k)} + '|g0=[' + T0 + ']|g3=[' + T1 + ']'`;
  const srcG3 = ["Src.FilterGroup(3);", "Src.SetRange(Grp, 'A');", "Src.FilterGroup(0);"];
  fg("CopyFiltersCarries", () => [...srcG3, "Row.CopyFilters(Src);", ...cfRead], cfExpr);
  fg("CopyFiltersEmptySrc", () => ["Row.CopyFilters(Src);", ...cfRead], cfExpr);
  // filters in two groups at once: group 3 (Grp) and group 0 (Qty); rows 4,6 if both are carried, 2,4,6 or 1,4,6 if one is lost
  fg(
    "CopyFiltersTwoGroups",
    () => [...srcG3, "Src.SetRange(Qty, 15, 45);", "Row.CopyFilters(Src);", ...cfRead],
    cfExpr,
  );
  // --- order: ties on a key, descending, a range on the key's first field ---
  const ord = (method: string, setup: string[], expr = keys): void =>
    add("Order", method, (k) => [[seed(k), ...setup], expr(k)]);
  ord("TiesGrp", ["Row.SetCurrentKey(Grp);"]);
  ord("TiesGrpDesc", ["Row.SetCurrentKey(Grp);", "Row.Ascending(false);"]);
  ord("GrpQty", ["Row.SetCurrentKey(Grp, Qty);"]);
  ord("GrpQtyDesc", ["Row.SetCurrentKey(Grp, Qty);", "Row.Ascending(false);"]);
  ord("RangeA", ["Row.SetCurrentKey(Grp, Qty);", "Row.SetRange(Grp, 'A');"]);
  ord("RangeB", ["Row.SetCurrentKey(Grp, Qty);", "Row.SetRange(Grp, 'B');"]);
  ord("FilterOnQty", ["Row.SetCurrentKey(Grp, Qty);", "Row.SetFilter(Qty, '>25');"]);
  ord(
    "DescFindFirst",
    ["Row.SetCurrentKey(Grp);", "Row.Ascending(false);", "@own"],
    (k) => `H.FirstOff(Row, ${k})`,
  );
  ord(
    "DescFindLast",
    ["Row.SetCurrentKey(Grp);", "Row.Ascending(false);", "@own"],
    (k) => `H.LastOff(Row, ${k})`,
  );
  // --- navigation inside a filter: Next(n), Find with a filter, a filter that matches nothing ---
  const nav = (method: string, setup: (k: number) => string[], expr: (k: number) => string): void =>
    add("Nav", method, (k) => [[seed(k), own(k), ...setup(k)], expr(k)]);
  const step = (n: number) => (k: number) => `H.StepText(Row, ${k + 2}, ${n}, ${k})`;
  const gA = (): string[] => ["Row.SetRange(Grp, 'A');"];
  nav("NextFilt1", gA, step(1));
  nav("NextFilt2", gA, step(2));
  nav("NextFilt3", gA, step(3));
  nav("NextFiltBack", gA, (k) => `H.StepText(Row, ${k + 6}, -1, ${k})`);
  nav("Next0", gA, step(0));
  nav(
    "NextEmpty",
    () => ["Row.SetRange(Grp, 'Z');", "N := Row.Next(1);"],
    () => n9("N"),
  );
  const found = (k: number): string => `${n9("R")} + '/' + ${n9(`Row."Key" - ${k}`)}`;
  nav(
    "FindEqInside",
    (k) => [`Row.Get(${k + 2});`, ...gA(), "R := Row.Find('=');"],
    () => n9("R"),
  );
  nav(
    "FindEqOutside",
    (k) => [`Row.Get(${k + 1});`, ...gA(), "R := Row.Find('=');"],
    () => n9("R"),
  );
  // (Find('-') on a filter: record-filters has it, so only Find('+') on a filter stays, unpaired)
  nav("FindPlus", () => ["Row.SetRange(Grp, 'B');", "R := Row.Find('+');"], found);
  nav("FindGtFilt", (k) => [`Row.Get(${k + 2});`, ...gA(), "R := Row.Find('>');"], found);
  nav("FindLtFilt", (k) => [`Row.Get(${k + 2});`, ...gA(), "R := Row.Find('<');"], found);
  nav(
    "FindFirstNone",
    () => ["Row.SetRange(Grp, 'Z');", "R := Row.FindFirst();"],
    () => n9("R"),
  );
  nav(
    "FindLastNone",
    () => ["Row.SetRange(Grp, 'Z');", "R := Row.FindLast();"],
    () => n9("R"),
  );
  nav(
    "FindSetEmpty",
    () => ["Row.SetRange(Grp, 'Z');", "R := Row.FindSet();", "N := Row.Next();"],
    () => `${n9("R")} + '|' + ${n9("N")}`,
  );
  // --- counting: Count and CountApprox side by side ---
  const cnt = (method: string, setup: string[]): void =>
    add("Count", method, (k) => [
      [seed(k), own(k), ...setup],
      `${n9("Row.Count()")} + '|' + ${n9("Row.CountApprox()")}`,
    ]);
  cnt("CountAll", []);
  cnt("CountFiltered", ["Row.SetRange(Grp, 'A');"]);
  cnt("CountNone", ["Row.SetRange(Grp, 'Z');"]);
  // --- flowfilters: SetAutoCalcFields with the FlowFilter set before and after, CalcSums under a FlowFilter ---
  const feb = "20240201D";
  const flow = (
    method: string,
    setup: (k: number) => string[],
    expr: (k: number) => string,
  ): void => add("Flow", method, (k) => [[seed(k), `H.SeedLines(${k});`, ...setup(k)], expr(k)]);
  const child = () => n9('Row."Child Qty"');
  flow(
    "AutoCalcFilterBefore",
    (k) => [
      `Row.SetRange("Day Filter", ${feb});`,
      'Row.SetAutoCalcFields("Child Qty");',
      `Row.Get(${k + 1});`,
    ],
    child,
  );
  flow(
    "AutoCalcNoFilter",
    (k) => ['Row.SetAutoCalcFields("Child Qty");', `Row.Get(${k + 1});`],
    child,
  );
  flow(
    "AutoCalcFilterAfter",
    (k) => [
      'Row.SetAutoCalcFields("Child Qty");',
      `Row.Get(${k + 1});`,
      `Row.SetRange("Day Filter", ${feb});`,
    ],
    child,
  );
  flow(
    "AutoCalcFindSetSum",
    (k) => ['Row.SetAutoCalcFields("Child Qty");', own(k)],
    (k) => n9(`H.ChildSum(Row, ${k})`),
  );
  flow(
    "NoAutoCalcFindSetSum",
    (k) => [own(k)],
    (k) => n9(`H.ChildSum(Row, ${k})`),
  );
  flow(
    "CalcFieldsStaleFilter",
    (k) => [
      `Row.Get(${k + 1});`,
      `Row.SetRange("Day Filter", ${feb});`,
      'Row.CalcFields("Child Qty");',
      'N := Row."Child Qty";',
      'Row.SetRange("Day Filter", 20240301D);',
      'T0 := Format(Row."Child Qty", 0, 9);',
      'Row.CalcFields("Child Qty");',
    ],
    () => `${n9("N")} + '|' + T0 + '|' + ${child()}`,
  );
  const sumAmt = () => n9("Row.Amt");
  flow(
    "CalcSumsUnderFlowFilter",
    (k) => [own(k), `Row.SetRange("Day Filter", ${feb});`, "Row.CalcSums(Amt);"],
    sumAmt,
  );
  // (CalcSums on a key, filtered and unfiltered: record-filters has them, so not repeated here)
  // --- RecordRef and KeyRef ---
  const refOwn = (k: number): string[] => [
    'RecRef.Open(Database::"RO Row");',
    "FldRef := RecRef.Field(1);",
    `FldRef.SetRange(${k + 1}, ${k + 49});`,
  ];
  const ref = (method: string, setup: (k: number) => string[], expr: (k: number) => string): void =>
    add("Ref", method, (k) => [[seed(k), ...setup(k)], expr(k)]);
  ref("CountAll", refOwn, () => n9("RecRef.Count()"));
  ref(
    "CountFiltered",
    (k) => [...refOwn(k), "FldRef := RecRef.Field(4);", "FldRef.SetRange('A');"],
    () => n9("RecRef.Count()"),
  );
  ref("KeyCount", refOwn, () => n9("RecRef.KeyCount()"));
  ref(
    "KeyFields",
    refOwn,
    () =>
      "H.KeyFields(RecRef, 1) + '|' + H.KeyFields(RecRef, 2) + '|' + H.KeyFields(RecRef, 3) + '|' + H.KeyFields(RecRef, 4)",
  );
  ref("CurrentKeyDefault", refOwn, () => n9("RecRef.CurrentKeyIndex()"));
  ref(
    "CurrentKeySet",
    (k) => [...refOwn(k), "N := RecRef.CurrentKeyIndex(2);"],
    () => n9("RecRef.CurrentKeyIndex()"),
  );
  ref("OrderPk", refOwn, (k) => `H.RefKeys(RecRef, ${k})`);
  ref(
    "OrderKey2",
    (k) => [...refOwn(k), "N := RecRef.CurrentKeyIndex(2);"],
    (k) => `H.RefKeys(RecRef, ${k})`,
  );
  ref("FindEnds", refOwn, (k) => `H.RefEnds(RecRef, ${k})`);
  ref(
    "GetSetTable",
    (k) => [
      `Row.Get(${k + 2});`,
      "RecRef.GetTable(Row);",
      "FldRef := RecRef.Field(2);",
      "RecRef.SetTable(Other);",
    ],
    () => "Format(FldRef.Value, 0, 9) + '|' + Other.Name",
  );
  ref(
    "GetTableFilters",
    (k) => [own(k), "Row.SetRange(Grp, 'A');", "RecRef.GetTable(Row);"],
    () => n9("RecRef.Count()"),
  );
  ref(
    "GetTableNoFilter",
    (k) => [own(k), "RecRef.GetTable(Row);"],
    () => n9("RecRef.Count()"),
  );
  ref(
    "Duplicate",
    (k) => [
      `Row.Get(${k + 2});`,
      "RecRef.GetTable(Row);",
      "RecRef2 := RecRef.Duplicate();",
      "FldRef := RecRef2.Field(3);",
      "FldRef.Value := 5;",
    ],
    () => "Format(RecRef.Field(3).Value, 0, 9) + '|' + Format(RecRef2.Field(3).Value, 0, 9)",
  );
  ref(
    "CopyFiltered",
    (k) => [
      ...refOwn(k),
      "FldRef := RecRef.Field(4);",
      "FldRef.SetRange('A');",
      "RecRef2.Copy(RecRef);",
    ],
    () => n9("RecRef2.Count()"),
  );
  ref(
    "CopyNoFilter",
    (k) => [...refOwn(k), "RecRef2.Copy(RecRef);"],
    () => n9("RecRef2.Count()"),
  );
  // the two above Copy into a RecordRef never opened (both fail on BC with "not open"); these open it first, so what Copy
  // carries is measured apart
  ref(
    "CopyOpenFiltered",
    (k) => [
      ...refOwn(k),
      "FldRef := RecRef.Field(4);",
      "FldRef.SetRange('A');",
      'RecRef2.Open(Database::"RO Row");',
      "RecRef2.Copy(RecRef);",
    ],
    () => n9("RecRef2.Count()"),
  );
  ref(
    "CopyOpenNoFilter",
    (k) => [...refOwn(k), 'RecRef2.Open(Database::"RO Row");', "RecRef2.Copy(RecRef);"],
    () => n9("RecRef2.Count()"),
  );
  const rid = "Row.RecordId().TableNo()";
  ref(
    "RecordIdSame",
    (k) => [`Row.Get(${k + 2});`, "RecRef.GetTable(Row);"],
    () => `${n9(rid)} + '|' + ${n9("RecRef.RecordId() = Row.RecordId()")}`,
  );
  ref(
    "RecordIdOther",
    (k) => [`Row.Get(${k + 2});`, `Other.Get(${k + 3});`, "RecRef.GetTable(Other);"],
    () => `${n9(rid)} + '|' + ${n9("RecRef.RecordId() = Row.RecordId()")}`,
  );
  ref(
    "FieldIndexes",
    refOwn,
    () =>
      `${n9("RecRef.FieldCount()")} + '|' + ${n9("RecRef.FieldIndex(1).Number()")} + '|' + RecRef.FieldIndex(RecRef.FieldCount()).Name()`,
  );
  // --- reset family: Init, Clear and Reset ---
  const rst = (method: string, setup: string[], expr: (k: number) => string): void =>
    add("Reset", method, (k) => [[seed(k), ...setup], expr(k)]);
  const fields = (k: number): string =>
    `${n9(`Row."Key" - ${k}`)} + '|' + Row.Name + '|' + ${n9("Row.Qty")} + '|' + ${n9("Row.Flag")}`;
  rst("InitFields", ["@get2", "Row.Init();"], fields);
  rst("ClearFields", ["@get2", "Clear(Row);"], fields);
  const grp = () => "Row.GetFilter(Grp)";
  rst("InitKeepsFilter", ["Row.SetRange(Grp, 'A');", "Row.Init();"], grp);
  rst("ClearDropsFilter", ["Row.SetRange(Grp, 'A');", "Clear(Row);"], grp);
  rst("ResetFilter", ["Row.SetRange(Grp, 'A');", "Row.Reset();"], grp);
  rst(
    "ResetKeepsFields",
    ["@get2", "Row.SetRange(Grp, 'A');", "Row.Reset();"],
    () => `Row.Name + '|' + ${n9("Row.Qty")}`,
  );
  rst(
    "ResetKeyOrder",
    ["Row.SetCurrentKey(Grp);", "Row.Reset();", "@own"],
    (k) => `H.FirstOff(Row, ${k})`,
  );
  rst("NoResetKeyOrder", ["Row.SetCurrentKey(Grp);", "@own"], (k) => `H.FirstOff(Row, ${k})`);
  rst(
    "ClearKeyOrder",
    ["Row.SetCurrentKey(Grp);", "Clear(Row);", "@own"],
    (k) => `H.FirstOff(Row, ${k})`,
  );
  // marks: Reset (filters, key) and whether it clears the marks; the marks are read back through MarkedOnly after the range
  const markRows = (k: number, reset: string[]): string[] => [
    seed(k),
    `Row.Get(${k + 1});`,
    "Row.Mark(true);",
    `Row.Get(${k + 2});`,
    "Row.Mark(true);",
    ...reset,
    own(k),
    "Row.MarkedOnly(true);",
  ];
  add("Reset", "ResetMarks", (k) => [markRows(k, ["Row.Reset();"]), keys(k)]);
  add("Reset", "KeepMarks", (k) => [markRows(k, []), keys(k)]);
  // --- xRec: in the table's triggers, in the subscriber, after Modify and after Validate ---
  const xr = (method: string, setup: (k: number) => string[], expr: string): void =>
    add("XRec", method, (k) => [[seed(k), ...setup(k)], expr]);
  const get2 = (k: number): string => `Row.Get(${k + 2});`;
  const xm = "State.NoteOf('xm') + '|' + State.NoteOf('S:mod')";
  xr("Modify", (k) => [get2(k), "Row.Qty := 5;", "Row.Modify(true);"], xm);
  xr("NoModify", (k) => [get2(k), "Row.Qty := 5;"], xm);
  xr(
    "ModifyTwice",
    (k) => [get2(k), "Row.Qty := 5;", "Row.Modify(true);", "Row.Qty := 7;", "Row.Modify(true);"],
    xm,
  );
  xr("ModifyFalse", (k) => [get2(k), "Row.Qty := 5;", "Row.Modify(false);"], xm);
  xr("Validate", (k) => [get2(k), "Row.Validate(Qty, 9);"], "State.NoteOf('xv')");
  // xRec in a table subscriber (OnAfterValidateEvent) after Validate, against an assignment that fires nothing
  xr("SubValidate", (k) => [get2(k), "Row.Validate(Qty, 9);"], "State.NoteOf('S:val')");
  xr("SubNoValidate", (k) => [get2(k), "Row.Qty := 9;"], "State.NoteOf('S:val')");
  xr(
    "Rename",
    (k) => [get2(k), `Row.Rename(${k + 30});`],
    "State.NoteOf('xr') + '|' + State.NoteOf('S:ren')",
  );
  xr(
    "Insert",
    (k) => ["Row.Init();", `Row."Key" := ${k + 10};`, "Row.Insert(true);"],
    "State.NoteOf('xi')",
  );
  return cells;
})();
/** The support codeunits, in id order after the last cell. */
const RO_CU = ["RO State", "RO Helper", "RO Table Sub"] as const;
const roCu = (name: (typeof RO_CU)[number]): string =>
  `codeunit ${51000 + 1 + RO_CELLS.length + RO_CU.indexOf(name)} "${name}"`;
export const RECORD_OPS: Family = {
  name: "record-ops",
  issue: "",
  known: [],
  testPermissions: "Disabled",
  extraIds: RO_CU.length,
  contrast: [
    ["Bulk.ModAllTrue", "Bulk.ModAllFalse"],
    ["Bulk.ModAllTrue", "Bulk.ModAllNone"],
    ["Bulk.DelAllTrue", "Bulk.DelAllFalse"],
    ["Bulk.ModOneTrue", "Bulk.ModOneFalse"],
    ["Bulk.InsOneTrue", "Bulk.InsOneFalse"],
    ["Rename.ChildRelated", "Rename.NoChild"],
    ["Rename.ToExisting", "Rename.ToFree"],
    ["Xfer.NoInitPk", "Xfer.InitPkTrue"],
    ["Xfer.NameFits", "Xfer.NameTooLong"],
    ["Xfer.ToCopyA", "Xfer.ToCopyBText"],
    ["Fgrp.CrossOr", "Fgrp.CrossAnd"],
    ["Fgrp.CrossWithGroup3", "Fgrp.ResetAllGroups"],
    ["Fgrp.Group3Hit", "Fgrp.Group3Other"],
    ["Fgrp.CopyFiltersCarries", "Fgrp.CopyFiltersEmptySrc"],
    ["Fgrp.CopyFiltersCarries", "Fgrp.CopyFiltersTwoGroups"],
    ["Order.TiesGrp", "Order.TiesGrpDesc"],
    ["Order.TiesGrp", "Order.GrpQty"],
    ["Order.RangeA", "Order.RangeB"],
    ["Order.DescFindFirst", "Order.DescFindLast"],
    ["Nav.NextFilt1", "Nav.NextFilt2"],
    ["Nav.FindEqInside", "Nav.FindEqOutside"],
    ["Nav.FindGtFilt", "Nav.FindLtFilt"],
    ["Count.CountFiltered", "Count.CountNone"],
    ["Flow.AutoCalcFilterBefore", "Flow.AutoCalcNoFilter"],
    ["Flow.AutoCalcFindSetSum", "Flow.NoAutoCalcFindSetSum"],
    ["Ref.CountAll", "Ref.CountFiltered"],
    ["Ref.OrderPk", "Ref.OrderKey2"],
    ["Ref.GetTableFilters", "Ref.GetTableNoFilter"],
    ["Ref.CopyFiltered", "Ref.CopyNoFilter"],
    ["Ref.CopyOpenFiltered", "Ref.CopyOpenNoFilter"],
    ["Ref.RecordIdSame", "Ref.RecordIdOther"],
    ["Reset.InitFields", "Reset.ClearFields"],
    ["Reset.InitKeepsFilter", "Reset.ClearDropsFilter"],
    ["Reset.ResetKeyOrder", "Reset.NoResetKeyOrder"],
    ["Reset.ResetMarks", "Reset.KeepMarks"],
    ["XRec.Modify", "XRec.NoModify"],
    ["XRec.Modify", "XRec.ModifyFalse"],
    ["XRec.SubValidate", "XRec.SubNoValidate"],
  ],
  support: `table 51000 "RO Row"
{
    fields
    {
        field(1; "Key"; Integer) { }
        field(2; Name; Text[30]) { }
        field(3; Qty; Integer)
        {
            trigger OnValidate()
            begin
                State.Note('xv', Format(xRec.Qty, 0, 9) + '>' + Format(Qty, 0, 9));
            end;
        }
        field(4; Grp; Code[10]) { }
        field(5; Amt; Decimal) { }
        field(6; "Day Filter"; Date) { FieldClass = FlowFilter; }
        field(7; "Child Qty"; Integer)
        {
            FieldClass = FlowField;
            Editable = false;
            CalcFormula = sum("RO Row Line".Qty where("Row Key" = field("Key"), Day = field("Day Filter")));
        }
        field(8; Flag; Integer) { InitValue = 7; }
    }
    keys
    {
        key(PK; "Key") { Clustered = true; SumIndexFields = Qty, Amt; }
        key(ByGrpOnly; Grp) { }
        key(ByGrp; Grp, Qty) { SumIndexFields = Amt; }
        key(ByName; Name) { }
    }

    var
        State: Codeunit "RO State";

    trigger OnInsert()
    begin
        State.Hit('T:ins');
        State.Note('xi', Format(xRec."Key", 0, 9));
    end;

    trigger OnModify()
    begin
        State.Hit('T:mod');
        State.Note('xm', Format(xRec.Qty, 0, 9) + '>' + Format(Qty, 0, 9));
    end;

    trigger OnDelete()
    begin
        State.Hit('T:del');
    end;

    trigger OnRename()
    begin
        State.Hit('T:ren');
        State.Note('xr', Format(xRec."Key", 0, 9) + '>' + Format("Key", 0, 9));
    end;
}

table 51001 "RO Parent"
{
    fields
    {
        field(1; Code; Code[20]) { }
        field(2; Name; Text[30]) { }
    }
    keys { key(PK; Code) { Clustered = true; } }

    var
        State: Codeunit "RO State";

    trigger OnRename()
    begin
        State.Note('P:xr', xRec.Code + '>' + Code);
    end;
}

table 51002 "RO Child"
{
    fields
    {
        field(1; "Key"; Integer) { }
        field(2; "Parent Code"; Code[20]) { TableRelation = "RO Parent".Code; }
        field(3; "Other Ref"; Code[20]) { }
    }
    keys { key(PK; "Key") { Clustered = true; } }
}

table 51003 "RO Row Line"
{
    fields
    {
        field(1; "Row Key"; Integer) { }
        field(2; "Line No."; Integer) { }
        field(3; Day; Date) { }
        field(4; Qty; Integer) { }
    }
    keys { key(PK; "Row Key", "Line No.") { Clustered = true; } }
}

table 51004 "RO Copy A"
{
    fields
    {
        field(1; "Key"; Integer) { }
        field(2; Name; Text[30]) { }
        field(3; Qty; Decimal) { }
        field(4; Grp; Code[10]) { }
        field(5; Amt; Decimal) { }
    }
    keys { key(PK; "Key") { Clustered = true; } }
}

table 51005 "RO Copy B"
{
    fields
    {
        field(1; "Key"; Integer) { }
        field(2; Name; Text[30]) { }
        field(3; Qty; Text[10]) { }
        field(4; Grp; Code[10]) { }
        field(5; Amt; Decimal) { }
    }
    keys { key(PK; "Key") { Clustered = true; } }
}

table 51006 "RO Copy C"
{
    fields
    {
        field(1; "Key"; Integer) { }
        field(2; Name; Text[10]) { }
        field(3; Qty; Integer) { }
        field(4; Grp; Code[10]) { }
        field(5; Amt; Decimal) { }
        field(9; Extra; Text[20]) { }
    }
    keys { key(PK; "Key") { Clustered = true; } }
}

${roCu("RO State")}
{
    SingleInstance = true;

    var
        Counts: Dictionary of [Text, Integer];
        Notes: Dictionary of [Text, Text];

    procedure Reset()
    begin
        Clear(Counts);
        Clear(Notes);
    end;

    procedure Hit(Tag: Text)
    begin
        if Counts.ContainsKey(Tag) then
            Counts.Set(Tag, Counts.Get(Tag) + 1)
        else
            Counts.Add(Tag, 1);
    end;

    // what the table subscribers write: 'S:<kind>:1' when RunTrigger was true, 'S:<kind>:0' when false (what roHits reads)
    procedure HitSub(Kind: Text; RunTrigger: Boolean)
    begin
        if RunTrigger then
            Hit('S:' + Kind + ':1')
        else
            Hit('S:' + Kind + ':0');
    end;

    procedure Count(Tag: Text): Integer
    begin
        if Counts.ContainsKey(Tag) then
            exit(Counts.Get(Tag));
        exit(0);
    end;

    procedure Note(Tag: Text; Value: Text)
    begin
        if Notes.ContainsKey(Tag) then
            Notes.Set(Tag, Value)
        else
            Notes.Add(Tag, Value);
    end;

    procedure NoteOf(Tag: Text): Text
    begin
        if Notes.ContainsKey(Tag) then
            exit(Notes.Get(Tag));
        exit('<none>');
    end;
}

${roCu("RO Helper")}
{
    var
        State: Codeunit "RO State";

    // six rows at offsets 1..6 of the cell's range, inserted in the order 3,1,5,2,6,4:
    // 1 Ann 40 B, 2 Bob 60 A, 3 Cy 10 B, 4 Di 20 A, 5 Ed 50 C, 6 Flo 30 A (Amt: offset + 0.5)
    procedure Seed(Lo: Integer)
    begin
        Put(Lo, 3, 'Cy', 10, 'B');
        Put(Lo, 1, 'Ann', 40, 'B');
        Put(Lo, 5, 'Ed', 50, 'C');
        Put(Lo, 2, 'Bob', 60, 'A');
        Put(Lo, 6, 'Flo', 30, 'A');
        Put(Lo, 4, 'Di', 20, 'A');
        State.Reset();
    end;

    local procedure Put(Lo: Integer; Off: Integer; Nm: Text; Q: Integer; G: Code[10])
    var
        Row: Record "RO Row";
    begin
        Row.Init();
        Row."Key" := Lo + Off;
        Row.Name := CopyStr(Nm, 1, 30);
        Row.Qty := Q;
        Row.Grp := G;
        Row.Amt := Off + 0.5;
        Row.Insert(false);
    end;

    // lines: row 1 has 5 on 2024-02-01 and 7 on 2024-03-01, row 2 has 11 on 2024-02-01
    procedure SeedLines(Lo: Integer)
    begin
        PutLine(Lo + 1, 1, 20240201D, 5);
        PutLine(Lo + 1, 2, 20240301D, 7);
        PutLine(Lo + 2, 1, 20240201D, 11);
    end;

    local procedure PutLine(RowKey: Integer; LineNo: Integer; D: Date; Q: Integer)
    var
        Line: Record "RO Row Line";
    begin
        Line.Init();
        Line."Row Key" := RowKey;
        Line."Line No." := LineNo;
        Line.Day := D;
        Line.Qty := Q;
        Line.Insert(false);
    end;

    procedure SeedParent(P: Code[20])
    var
        Par: Record "RO Parent";
    begin
        Par.Init();
        Par.Code := P;
        Par.Insert(false);
    end;

    procedure SeedFamily(P: Code[20]; ChildKey: Integer)
    var
        Chi: Record "RO Child";
    begin
        SeedParent(P);
        Chi.Init();
        Chi."Key" := ChildKey;
        Chi."Parent Code" := P;
        Chi."Other Ref" := P;
        Chi.Insert(false);
    end;

    procedure Own(var R: Record "RO Row"; Lo: Integer)
    begin
        R.SetRange("Key", Lo + 1, Lo + 49);
    end;

    // the keys of the rows in the cell's range, as offsets, in the record's current order
    procedure Keys(var R: Record "RO Row"; Lo: Integer): Text
    var
        Result: Text;
    begin
        if R.FindSet() then
            repeat
                if (R."Key" > Lo) and (R."Key" <= Lo + 49) then begin
                    if Result <> '' then
                        Result += ',';
                    Result += Format(R."Key" - Lo, 0, 9);
                end;
            until R.Next() = 0;
        exit(Result);
    end;

    procedure Rows(Lo: Integer): Text
    var
        Row: Record "RO Row";
        Result: Text;
    begin
        Row.SetRange("Key", Lo + 1, Lo + 49);
        if Row.FindSet() then
            repeat
                Result += Format(Row."Key" - Lo, 0, 9) + ':' + Format(Row.Qty, 0, 9) + ':' + Row.Name + ';';
            until Row.Next() = 0;
        exit(Result);
    end;

    procedure FirstOff(var R: Record "RO Row"; Lo: Integer): Text
    begin
        if R.FindFirst() then
            exit(Format(R."Key" - Lo, 0, 9));
        exit('none');
    end;

    procedure LastOff(var R: Record "RO Row"; Lo: Integer): Text
    begin
        if R.FindLast() then
            exit(Format(R."Key" - Lo, 0, 9));
        exit('none');
    end;

    procedure StepText(var R: Record "RO Row"; From: Integer; Step: Integer; Lo: Integer): Text
    var
        Moved: Integer;
    begin
        if not R.Get(From) then
            exit('no start');
        Moved := R.Next(Step);
        exit(Format(Moved, 0, 9) + '/' + Format(R."Key" - Lo, 0, 9));
    end;

    procedure ChildSum(var R: Record "RO Row"; Lo: Integer): Integer
    var
        Total: Integer;
    begin
        if R.FindSet() then
            repeat
                if (R."Key" > Lo) and (R."Key" <= Lo + 49) then
                    Total += R."Child Qty";
            until R.Next() = 0;
        exit(Total);
    end;

    procedure KeyFields(var RecRef: RecordRef; I: Integer): Text
    var
        KRef: KeyRef;
        J: Integer;
        Names: Text;
    begin
        KRef := RecRef.KeyIndex(I);
        for J := 1 to KRef.FieldCount() do begin
            if J > 1 then
                Names += ',';
            Names += KRef.FieldIndex(J).Name();
        end;
        exit(Format(KRef.FieldCount(), 0, 9) + ':' + Names);
    end;

    procedure RefKeys(var RecRef: RecordRef; Lo: Integer): Text
    var
        FldRef: FieldRef;
        V: Integer;
        Result: Text;
    begin
        if RecRef.FindSet() then
            repeat
                FldRef := RecRef.Field(1);
                V := FldRef.Value;
                if (V > Lo) and (V <= Lo + 49) then begin
                    if Result <> '' then
                        Result += ',';
                    Result += Format(V - Lo, 0, 9);
                end;
            until RecRef.Next() = 0;
        exit(Result);
    end;

    procedure RefEnds(var RecRef: RecordRef; Lo: Integer): Text
    var
        FldRef: FieldRef;
        V: Integer;
        First: Text;
        Last: Text;
    begin
        First := 'none';
        Last := 'none';
        if RecRef.Find('-') then begin
            FldRef := RecRef.Field(1);
            V := FldRef.Value;
            First := Format(V - Lo, 0, 9);
        end;
        if RecRef.Find('+') then begin
            FldRef := RecRef.Field(1);
            V := FldRef.Value;
            Last := Format(V - Lo, 0, 9);
        end;
        exit(First + '|' + Last);
    end;
}

${roCu("RO Table Sub")}
{
    var
        State: Codeunit "RO State";

    [EventSubscriber(ObjectType::Table, Database::"RO Row", 'OnAfterInsertEvent', '', false, false)]
    local procedure OnAfterInsert(var Rec: Record "RO Row"; RunTrigger: Boolean)
    begin
        State.HitSub('ins', RunTrigger);
    end;

    [EventSubscriber(ObjectType::Table, Database::"RO Row", 'OnAfterModifyEvent', '', false, false)]
    local procedure OnAfterModify(var Rec: Record "RO Row"; var xRec: Record "RO Row"; RunTrigger: Boolean)
    begin
        State.HitSub('mod', RunTrigger);
        State.Note('S:mod', Format(xRec.Qty, 0, 9) + '>' + Format(Rec.Qty, 0, 9));
    end;

    [EventSubscriber(ObjectType::Table, Database::"RO Row", 'OnAfterDeleteEvent', '', false, false)]
    local procedure OnAfterDelete(var Rec: Record "RO Row"; RunTrigger: Boolean)
    begin
        State.HitSub('del', RunTrigger);
    end;

    [EventSubscriber(ObjectType::Table, Database::"RO Row", 'OnAfterRenameEvent', '', false, false)]
    local procedure OnAfterRename(var Rec: Record "RO Row"; var xRec: Record "RO Row"; RunTrigger: Boolean)
    begin
        State.HitSub('ren', RunTrigger);
        State.Note('S:ren', Format(xRec."Key", 0, 9) + '>' + Format(Rec."Key", 0, 9));
    end;

    [EventSubscriber(ObjectType::Table, Database::"RO Row", 'OnAfterValidateEvent', 'Qty', false, false)]
    local procedure OnAfterValidateQty(var Rec: Record "RO Row"; var xRec: Record "RO Row"; CurrFieldNo: Integer)
    begin
        State.Note('S:val', Format(xRec.Qty, 0, 9) + '>' + Format(Rec.Qty, 0, 9));
    end;
}
`,
  handles: {},
  cells: RO_CELLS,
};

/**
 * PR-529: value and reference semantics, the generated BC differential (pre-commitment
 * docs/superpowers/specs/2026-11-29-pr529-value-semantics-differential.md). Invented AL: a real table `VS Row` (six rows per cell, a
 * FlowFilter field, and procedures that take a record of their own table by value and by var: #8596's neighbourhood),
 * a table with a Blob field (`VS Blob`, only ever a temporary record), a codeunit with globals of every kind (`VS Counter`: an
 * Integer, a Text, a record and a nested codeunit; it implements the interface `VS Intf`), a SingleInstance codeunit and a helper
 * whose procedures take the SAME argument by value and by var. Not repeated, as errors-temp, errors-temp-2, interfaces-collections
 * and record-ops already measure them: a temporary record by value or var, Copy and Clear of a temporary record's shared store,
 * List and Dictionary value semantics, Init, Reset (with marks) and TransferFields. Each cell seeds six rows in ONE key range of 50
 * (`vsKey`), reads only that range (`H.Own`) and never DeleteAlls a table. No cell commits, runs a codeunit or tries a function:
 * every write rolls back with its test. SingleInstance state outlives a test, so a cell that uses it resets it first. A cell never
 * answers an order BC does not define: two calls in one answer are made in setup, one statement each. The family is run ONCE per
 * install and its app is uninstalled WITH its data before any rerun. Numbers and booleans go through Format(x, 0, 9). Cell i is
 * codeunit BASE_ID + 1 + i; the tables are 51000 and 51001; the support codeunits follow the last cell (`extraIds`).
 */
let vsNext = 0;
/** A fresh key range of 50 for one cell. */
const vsKey = (): number => {
  vsNext += 1;
  return 1000 + vsNext * 50;
};
const VS_VARS = [
  'H: Codeunit "VS Helper";',
  'Row: Record "VS Row";',
  'Row2: Record "VS Row";',
  'Bl: Record "VS Blob" temporary;',
  'Arr: array[3] of Record "VS Row";',
  "TxtArr: array[3] of Text;",
  'CuArr: array[2] of Codeunit "VS Counter";',
  'Cu1: Codeunit "VS Counter";',
  'Cu2: Codeunit "VS Counter";',
  'I1: Codeunit "VS Inner";',
  'Sg1: Codeunit "VS Single";',
  'Sg2: Codeunit "VS Single";',
  'Intf: Interface "VS Intf";',
  "OutS: OutStream;",
  "InS: InStream;",
  "Big: BigText;",
  "J1: JsonObject;",
  "T0: Text;",
  "C0: Code[10];",
  "N: Integer;",
];
const VS_CELLS: readonly Cell[] = (() => {
  const cells: Cell[] = [];
  const add = (type: string, method: string, f: (k: number) => [string[], string]): void => {
    const k = vsKey();
    const [setup, expr] = f(k);
    cells.push({
      type,
      method,
      state: "vs",
      vars: VS_VARS,
      setup,
      call: `Error('V:[%1]', ${expr});`,
    });
  };
  const seed = (k: number): string => `H.Seed(${k});`;
  const own = (r: string, k: number): string => `H.Own(${r}, ${k});`;
  const get = (r: string, k: number, off: number): string => `${r}.Get(${k + off});`;
  const keys = (r: string, k: number): string => `H.Keys(${r}, ${k})`;
  const first = (r: string, k: number): string => `H.FirstOff(${r}, ${k})`;
  const key9 = (r: string, k: number): string => n9(`${r}."Key" - ${k}`);
  // --- Param: a real record handed to a procedure by value and by var, and a record returned from one ---
  const both = (
    method: string,
    setup: (k: number) => string[],
    call: (w: "Val" | "Var", k: number) => string,
    expr: (k: number) => string,
  ): void => {
    for (const w of ["Val", "Var"] as const)
      add("Param", `${w}${method}`, (k) => [[...setup(k), call(w, k)], expr(k)]);
  };
  both(
    "Name",
    (k) => [seed(k), get("Row", k, 2)],
    (w) => `H.${w}Name(Row);`,
    () => "Row.Name",
  );
  both(
    "Filter",
    (k) => [seed(k)],
    (w) => `H.${w}Filter(Row);`,
    () => "Row.GetFilter(Grp)",
  );
  both(
    "Key",
    (k) => [seed(k), own("Row", k)],
    (w) => `H.${w}Key(Row);`,
    (k) => first("Row", k),
  );
  both(
    "Next",
    (k) => [seed(k), get("Row", k, 2)],
    (w) => `H.${w}Next(Row);`,
    (k) => key9("Row", k),
  );
  both(
    "Insert",
    (k) => [seed(k), get("Row", k, 2)],
    (w, k) => `H.${w}Insert(Row, ${k + 10});`,
    (k) => `${n9(`Row2.Get(${k + 10})`)} + '|' + ${key9("Row", k)}`,
  );
  both(
    "Modify",
    (k) => [seed(k), get("Row", k, 2)],
    (w, k) => `H.${w}Modify(Row); Row2.Get(${k + 2});`,
    () => `${n9("Row.Qty")} + '|' + ${n9("Row2.Qty")}`,
  );
  // the callee reports the filter it was handed
  for (const w of ["Val", "Var"] as const)
    add("Param", `${w}SeesFilter`, (k) => [
      [seed(k), "Row.SetRange(Grp, 'A');"],
      `H.${w}SeesFilter(Row)`,
    ]);
  // (a by-value copy may keep the filters on BC: the Val/Var pair could be vacuous there, so the pair is filter or no filter)
  add("Param", "ValSeesNoFilter", (k) => [[seed(k)], "H.ValSeesFilter(Row)"]);
  add("Param", "RetFilter", (k) => [
    [seed(k), `Row := H.Filtered(${k});`],
    `Row.GetFilter(Grp) + '|' + ${key9("Row", k)}`,
  ]);
  add("Param", "RetNext", (k) => [
    [seed(k), `Row := H.Filtered(${k});`, "Row.Next();"],
    key9("Row", k),
  ]);
  // --- Tbl: a record handed BY VALUE or by var to a table's OWN procedure (#8596's neighbourhood). `Sees` answers what the callee's
  // copy holds: the Grp filter, the FlowFilter and the FilterGroup(2) filter. Only the Position pair can differ on a correct BC.
  const tbl = (name: string, setup: string[], call: (w: "Val" | "Var") => string): void => {
    for (const w of ["Val", "Var"] as const) add("Tbl", `${w}${name}`, () => [setup, call(w)]);
  };
  const inA = ["Row.SetRange(Grp, 'A');"];
  tbl("RecArg", inA, (w) => `Row.${w}Sees(Row)`);
  tbl("OtherArg", inA, (w) => `Row2.${w}Sees(Row)`);
  tbl("SelfRec", inA, (w) => `Row.${w}SelfRec()`);
  tbl("FlowFilter", ["Row.SetRange(GrpFilter, 'A');"], (w) => `Row.${w}Sees(Row)`);
  tbl(
    "FgFilter",
    ["Row.FilterGroup(2);", "Row.SetRange(Grp, 'A');", "Row.FilterGroup(0);"],
    (w) => `Row.${w}Sees(Row)`,
  );
  tbl("LocalRecCall", [], (w) => `Row.${w}Local()`);
  for (const w of ["Val", "Var"] as const)
    add("Tbl", `${w}Position`, (k) => [
      [seed(k), get("Row", k, 2), `T0 := Row.${w}Step(Row, ${k});`],
      `T0 + '|' + ${key9("Row", k)}`,
    ]);
  add("Tbl", "ImplicitRec", () => [inA, "Row.RecSees()"]);
  // --- Assign: Row2 := Row, and Copy, on a real record: which of fields, filters, key, marks, FilterGroup filters, load fields carry ---
  add("Assign", "Fields", (k) => [[seed(k), get("Row", k, 2), "Row2 := Row;"], "Row2.Name"]);
  add("Assign", "NoAssign", (k) => [[seed(k), get("Row", k, 2)], "Row2.Name"]);
  add("Assign", "AssignThenChange", (k) => [
    [seed(k), get("Row", k, 2), "Row2 := Row;", "Row.Name := 'X';"],
    "Row2.Name",
  ]);
  add("Assign", "ChangeThenAssign", (k) => [
    [seed(k), get("Row", k, 2), "Row.Name := 'X';", "Row2 := Row;"],
    "Row2.Name",
  ]);
  add("Assign", "FilterAssign", (k) => [
    [seed(k), "Row.SetRange(Grp, 'A');", "Row2 := Row;"],
    "Row2.GetFilter(Grp)",
  ]);
  add("Assign", "CopyFilter", (k) => [
    [seed(k), "Row.SetRange(Grp, 'A');", "Row2.Copy(Row);"],
    "Row2.GetFilter(Grp)",
  ]);
  add("Assign", "CopyNoFilter", (k) => [[seed(k), "Row2.Copy(Row);"], "Row2.GetFilter(Grp)"]);
  add("Assign", "KeyAssign", (k) => [
    [seed(k), own("Row", k), "Row.SetCurrentKey(Grp);", "Row2 := Row;", own("Row2", k)],
    first("Row2", k),
  ]);
  add("Assign", "CopyKey", (k) => [
    [seed(k), own("Row", k), "Row.SetCurrentKey(Grp);", "Row2.Copy(Row);", own("Row2", k)],
    first("Row2", k),
  ]);
  add("Assign", "CopyNoKey", (k) => [
    [seed(k), own("Row", k), "Row2.Copy(Row);", own("Row2", k)],
    first("Row2", k),
  ]);
  const marked = (k: number, mark: boolean, take: string): string[] => [
    seed(k),
    ...(mark ? [get("Row", k, 1), "Row.Mark(true);", get("Row", k, 2), "Row.Mark(true);"] : []),
    take,
    own("Row2", k),
    "Row2.MarkedOnly(true);",
  ];
  add("Assign", "MarksAssign", (k) => [marked(k, true, "Row2 := Row;"), keys("Row2", k)]);
  add("Assign", "CopyMarks", (k) => [marked(k, true, "Row2.Copy(Row);"), keys("Row2", k)]);
  add("Assign", "CopyNoMarks", (k) => [marked(k, false, "Row2.Copy(Row);"), keys("Row2", k)]);
  const fgroup = (k: number, filter: boolean, take: string): string[] => [
    seed(k),
    "Row.FilterGroup(2);",
    ...(filter ? ["Row.SetRange(Grp, 'A');"] : []),
    "Row.FilterGroup(0);",
    take,
    "Row2.FilterGroup(2);",
  ];
  add("Assign", "FgAssign", (k) => [fgroup(k, true, "Row2 := Row;"), "Row2.GetFilter(Grp)"]);
  add("Assign", "CopyFg", (k) => [fgroup(k, true, "Row2.Copy(Row);"), "Row2.GetFilter(Grp)"]);
  add("Assign", "CopyNoFg", (k) => [fgroup(k, false, "Row2.Copy(Row);"), "Row2.GetFilter(Grp)"]);
  const loaded = (k: number, how: string[]): [string[], string] => [
    [seed(k), ...how, own("Row2", k), "Row2.FindFirst();"],
    n9("Row2.AreFieldsLoaded(Row2.Qty)"),
  ];
  add("Assign", "LoadAssign", (k) => loaded(k, ["Row.SetLoadFields(Name);", "Row2 := Row;"]));
  add("Assign", "LoadCopy", (k) => loaded(k, ["Row.SetLoadFields(Name);", "Row2.Copy(Row);"]));
  add("Assign", "LoadOwn", (k) => loaded(k, ["Row2.SetLoadFields(Name);"]));
  add("Assign", "LoadNone", (k) => loaded(k, []));
  // --- Arr: an array of records and of codeunits, assigned and passed by value and by var ---
  add("Arr", "RecChangeAfter", (k) => [
    [seed(k), get("Arr[1]", k, 1), "Arr[2] := Arr[1];", "Arr[1].Name := 'X';"],
    "Arr[2].Name",
  ]);
  add("Arr", "RecChangeBefore", (k) => [
    [seed(k), get("Arr[1]", k, 1), "Arr[1].Name := 'X';", "Arr[2] := Arr[1];"],
    "Arr[2].Name",
  ]);
  for (const w of ["Val", "Var"] as const) {
    add("Arr", `${w}RecArr`, (k) => [
      [seed(k), get("Arr[1]", k, 1), `H.${w}RecArr(Arr);`],
      "Arr[1].Name",
    ]);
    add("Arr", `${w}TxtArr`, () => [["TxtArr[1] := 'a';", `H.${w}TxtArr(TxtArr);`], "TxtArr[1]"]);
    add("Arr", `${w}CuArr`, () => [[`H.${w}CuArr(CuArr);`], n9("CuArr[1].Value()")]);
  }
  const both2 = `${n9("CuArr[1].Value()")} + '|' + ${n9("CuArr[2].Value()")}`;
  add("Arr", "CuElemOwn", () => [["CuArr[1].Bump();", "CuArr[2].Bump();"], both2]);
  add("Arr", "CuElemAssign", () => [
    ["CuArr[1].Bump();", "CuArr[2] := CuArr[1];", "CuArr[2].Bump();"],
    both2,
  ]);
  // --- Cu: codeunit variables ---
  const pair = (a: string, b: string): string =>
    `${n9(`${a}.Value()`)} + '|' + ${n9(`${b}.Value()`)}`;
  add("Cu", "AssignShared", () => [
    ["Cu1.Bump();", "Cu2 := Cu1;", "Cu2.Bump();"],
    pair("Cu1", "Cu2"),
  ]);
  add("Cu", "TwoInstances", () => [["Cu1.Bump();", "Cu2.Bump();"], pair("Cu1", "Cu2")]);
  for (const w of ["Val", "Var"] as const)
    add("Cu", `${w}Cu`, () => [[`H.${w}Cu(Cu1);`], n9("Cu1.Value()")]);
  add("Cu", "IntfBump", () => [["Cu1.Bump();", "Intf := Cu1;", "Intf.Bump();"], n9("Cu1.Value()")]);
  add("Cu", "IntfNoBump", () => [["Cu1.Bump();", "Intf := Cu1;"], n9("Cu1.Value()")]);
  add("Cu", "IntfRead", () => [["Cu1.Bump();", "Intf := Cu1;", "Cu1.Bump();"], n9("Intf.Value()")]);
  add("Cu", "SingleTwoVars", () => [
    ["Sg1.Reset();", "Sg1.Bump();", "Sg2.Bump();"],
    pair("Sg1", "Sg2"),
  ]);
  add("Cu", "ClearPlain", () => [["Cu1.Bump();", "Clear(Cu1);"], n9("Cu1.Value()")]);
  add("Cu", "ClearNone", () => [["Cu1.Bump();"], n9("Cu1.Value()")]);
  add("Cu", "ClearSingle", () => [
    ["Sg1.Reset();", "Sg1.Bump();", "Clear(Sg1);"],
    n9("Sg1.Value()"),
  ]);
  const globals = (k: number, drop: string[]): string[] => [
    seed(k),
    "Cu1.SetTxt('x');",
    "Cu1.Bump();",
    `Cu1.SetHeld(${k + 2});`,
    "Cu1.BumpInner();",
    ...drop,
  ];
  const globalsOut = `${n9("Cu1.Value()")} + '|' + Cu1.GetTxt() + '|' + ${n9("Cu1.HasHeld()")} + '|' + ${n9("Cu1.InnerValue()")}`;
  add("Cu", "AllClear", (k) => [globals(k, ["Cu1.DropAll();"]), globalsOut]);
  add("Cu", "NoClearAll", (k) => [globals(k, []), globalsOut]);
  add("Cu", "DropText", (k) => [globals(k, ["Cu1.DropTxt();"]), globalsOut]);
  add("Cu", "LocalLife", () => [
    [`T0 := ${n9("H.LocalBump()")};`, "N := H.LocalBump();"],
    `T0 + '|' + ${n9("N")}`,
  ]);
  add("Cu", "GlobalLife", () => [
    [`T0 := ${n9("H.GlobalBump()")};`, "N := H.GlobalBump();"],
    `T0 + '|' + ${n9("N")}`,
  ]);
  const heldBoth = "Cu1.HeldName() + '|' + Cu2.HeldName()";
  add("Cu", "HeldOwn", (k) => [
    [seed(k), `Cu1.SetHeld(${k + 1});`, `Cu2.SetHeld(${k + 2});`],
    heldBoth,
  ]);
  add("Cu", "HeldShared", (k) => [
    [seed(k), `Cu1.SetHeld(${k + 1});`, "Cu2 := Cu1;", `Cu2.SetHeld(${k + 2});`],
    heldBoth,
  ]);
  // --- the #9483 neighbourhood: ClearAll on an instance that others share, and on every kind of global ---
  add("Cu", "AllClearShared", () => [
    ["Cu1.Bump();", "Cu2 := Cu1;", "Cu2.DropAll();"],
    n9("Cu1.Value()"),
  ]);
  add("Cu", "ClearShared", () => [
    ["Cu1.Bump();", "Cu2 := Cu1;", "Clear(Cu2);"],
    n9("Cu1.Value()"),
  ]);
  add("Cu", "AllClearIntf", () => [
    ["Cu1.Bump();", "Intf := Cu1;", "Intf.DropAll();"],
    n9("Cu1.Value()"),
  ]);
  add("Cu", "AllClearTemp", () => [["Cu1.AddTmp();", "Cu1.DropAll();"], n9("Cu1.TmpCount()")]);
  add("Cu", "AllClearNestedShared", () => [
    ["I1.Bump();", "Cu1.SetInner(I1);", "Cu1.DropAll();"],
    `${n9("I1.Value()")} + '|' + ${n9("Cu1.InnerValue()")}`,
  ]);
  add("Cu", "AllClearSingle", () => [
    ["Sg1.Reset();", "Cu1.BumpSingle();", "Cu1.DropAll();"],
    n9("Sg1.Value()"),
  ]);
  add("Cu", "AllClearHeldFilter", () => [
    ["Cu1.FilterHeld();", "Cu1.DropAll();"],
    "Cu1.HeldFilter()",
  ]);
  // --- Clear on a record: the temporary flag, a temporary record's rows, marks, load fields, FilterGroup filters ---
  // (a temporary record's flag and rows under Clear are errors-temp's: not repeated)
  const clrMarks = (k: number, clear: boolean): string[] => [
    seed(k),
    get("Row", k, 1),
    "Row.Mark(true);",
    ...(clear ? ["Clear(Row);"] : []),
    own("Row", k),
    "Row.MarkedOnly(true);",
  ];
  add("Clear", "ClearMarks", (k) => [clrMarks(k, true), keys("Row", k)]);
  add("Clear", "NoClearMarks", (k) => [clrMarks(k, false), keys("Row", k)]);
  const clrLoad = (k: number, clear: boolean): string[] => [
    seed(k),
    "Row.SetLoadFields(Name);",
    ...(clear ? ["Clear(Row);"] : []),
    own("Row", k),
    "Row.FindFirst();",
  ];
  add("Clear", "LoadAfterClear", (k) => [clrLoad(k, true), n9("Row.AreFieldsLoaded(Row.Qty)")]);
  add("Clear", "LoadNoClear", (k) => [clrLoad(k, false), n9("Row.AreFieldsLoaded(Row.Qty)")]);
  const clrFg = (clear: boolean): string[] => [
    "Row.FilterGroup(2);",
    "Row.SetRange(Grp, 'A');",
    "Row.FilterGroup(0);",
    ...(clear ? ["Clear(Row);"] : []),
    "Row.FilterGroup(2);",
  ];
  add("Clear", "FgClear", (k) => [[seed(k), ...clrFg(true)], "Row.GetFilter(Grp)"]);
  add("Clear", "FgNoClear", (k) => [[seed(k), ...clrFg(false)], "Row.GetFilter(Grp)"]);
  // --- Ref: Text, Code, BigText, JsonObject and the streams ---
  for (const w of ["Val", "Var"] as const) {
    add("Ref", `${w}Text`, () => [["T0 := 'abc';", `H.${w}Text(T0);`], "T0"]);
    add("Ref", `${w}Code`, () => [["C0 := 'ABC';", `H.${w}Code(C0);`], "C0"]);
    add("Ref", `${w}Big`, () => [["Big.AddText('abc');", `H.${w}Big(Big);`], n9("Big.Length()")]);
  }
  add("Ref", "JsonValAdd", () => [["H.ValJson(J1);"], n9("J1.Contains('k')")]);
  add("Ref", "JsonVarAdd", () => [["H.VarJson(J1);"], n9("J1.Contains('k')")]);
  add("Ref", "JsonNop", () => [["H.ValJsonNop(J1);"], n9("J1.Contains('k')")]);
  // a stream is created BEFORE anything reads or writes it
  const stream = (mid: string[], read: string[]): string[] => [
    "Bl.Data.CreateOutStream(OutS);",
    "OutS.WriteText('abc');",
    ...mid,
    "Bl.Data.CreateInStream(InS);",
    ...read,
  ];
  add("Ref", "InRead", () => [stream([], ["H.ReadOne(InS);", "InS.ReadText(T0, 1);"]), "T0"]);
  add("Ref", "InNoRead", () => [stream([], ["InS.ReadText(T0, 1);"]), "T0"]);
  add("Ref", "OutWrite", () => [stream(["H.WriteZ(OutS);"], ["InS.ReadText(T0);"]), "T0"]);
  add("Ref", "OutNoWrite", () => [stream([], ["InS.ReadText(T0);"]), "T0"]);
  return cells;
})();
/** The support codeunits, in id order after the last cell. */
const VS_CU = ["VS Helper", "VS Counter", "VS Inner", "VS Single"] as const;
const vsCu = (name: (typeof VS_CU)[number]): string =>
  `codeunit ${51000 + 1 + VS_CELLS.length + VS_CU.indexOf(name)} "${name}"`;
/** The helper's procedures that take the same argument by value and by var, one pair per operation. */
const vsPairs = (): string =>
  (
    [
      ["Name", "", "R.Name := 'Changed';"],
      ["Filter", "", "R.SetRange(Grp, 'A');"],
      ["Key", "", "R.SetCurrentKey(Grp);"],
      ["Next", "", "R.Next();"],
      ["Insert", "; K: Integer", `R.Init(); R."Key" := K; R.Name := 'New'; R.Insert();`],
      ["Modify", "", "R.Qty := 99; R.Modify();"],
    ] as const
  )
    .flatMap(([n, extra, body]) => [
      `    procedure Val${n}(R: Record "VS Row"${extra})\n    begin\n        ${body}\n    end;\n`,
      `    procedure Var${n}(var R: Record "VS Row"${extra})\n    begin\n        ${body}\n    end;\n`,
    ])
    .join("\n");
export const VALUE_SEMANTICS: Family = {
  name: "value-semantics",
  issue: "",
  known: [],
  testPermissions: "Disabled",
  extraIds: VS_CU.length,
  contrast: [
    ["Param.ValName", "Param.VarName"],
    ["Param.ValFilter", "Param.VarFilter"],
    ["Param.ValKey", "Param.VarKey"],
    ["Param.ValNext", "Param.VarNext"],
    ["Param.ValInsert", "Param.VarInsert"],
    ["Param.ValModify", "Param.VarModify"],
    ["Param.ValSeesFilter", "Param.ValSeesNoFilter"],
    ["Tbl.ValPosition", "Tbl.VarPosition"],
    ["Assign.Fields", "Assign.NoAssign"],
    ["Assign.AssignThenChange", "Assign.ChangeThenAssign"],
    ["Assign.CopyFilter", "Assign.CopyNoFilter"],
    ["Assign.CopyKey", "Assign.CopyNoKey"],
    ["Assign.CopyMarks", "Assign.CopyNoMarks"],
    ["Assign.CopyFg", "Assign.CopyNoFg"],
    ["Assign.LoadOwn", "Assign.LoadNone"],
    ["Arr.RecChangeAfter", "Arr.RecChangeBefore"],
    ["Arr.ValRecArr", "Arr.VarRecArr"],
    ["Arr.ValTxtArr", "Arr.VarTxtArr"],
    ["Arr.CuElemOwn", "Arr.CuElemAssign"],
    ["Cu.AssignShared", "Cu.TwoInstances"],
    ["Cu.IntfBump", "Cu.IntfNoBump"],
    ["Cu.SingleTwoVars", "Cu.TwoInstances"],
    ["Cu.ClearPlain", "Cu.ClearNone"],
    ["Cu.ClearPlain", "Cu.ClearSingle"],
    ["Cu.AllClear", "Cu.NoClearAll"],
    ["Cu.AllClearShared", "Cu.ClearShared"],
    ["Cu.HeldShared", "Cu.HeldOwn"],
    ["Cu.LocalLife", "Cu.GlobalLife"],
    ["Clear.ClearMarks", "Clear.NoClearMarks"],
    ["Clear.LoadAfterClear", "Clear.LoadNoClear"],
    ["Clear.FgClear", "Clear.FgNoClear"],
    ["Ref.ValText", "Ref.VarText"],
    ["Ref.ValCode", "Ref.VarCode"],
    ["Ref.ValBig", "Ref.VarBig"],
    ["Ref.JsonValAdd", "Ref.JsonNop"],
    ["Ref.InRead", "Ref.InNoRead"],
    ["Ref.OutWrite", "Ref.OutNoWrite"],
  ],
  support: `table 51000 "VS Row"
{
    fields
    {
        field(1; "Key"; Integer) { }
        field(2; Name; Text[30]) { }
        field(3; Qty; Integer) { }
        field(4; Grp; Code[10]) { }
        field(5; GrpFilter; Code[10]) { FieldClass = FlowFilter; }
    }
    keys
    {
        key(PK; "Key") { Clustered = true; }
        key(ByGrp; Grp) { }
    }

    // what a copy of the record holds: its Grp filter, its FlowFilter and its FilterGroup(2) filter
    procedure ValSees(R: Record "VS Row"): Text
    var
        G2: Text;
    begin
        R.FilterGroup(2);
        G2 := R.GetFilter(Grp);
        R.FilterGroup(0);
        exit(R.GetFilter(Grp) + '/' + R.GetFilter(GrpFilter) + '/' + G2);
    end;

    procedure VarSees(var R: Record "VS Row"): Text
    var
        G2: Text;
    begin
        R.FilterGroup(2);
        G2 := R.GetFilter(Grp);
        R.FilterGroup(0);
        exit(R.GetFilter(Grp) + '/' + R.GetFilter(GrpFilter) + '/' + G2);
    end;

    // a step on the copy: the key it lands on, as an offset
    procedure ValStep(R: Record "VS Row"; Lo: Integer): Text
    begin
        R.Next();
        exit(Format(R."Key" - Lo, 0, 9));
    end;

    procedure VarStep(var R: Record "VS Row"; Lo: Integer): Text
    begin
        R.Next();
        exit(Format(R."Key" - Lo, 0, 9));
    end;

    // the implicit Rec, and Rec handed on by value and by var from the table's own code
    procedure RecSees(): Text
    begin
        exit(Rec.GetFilter(Grp));
    end;

    procedure ValSelfRec(): Text
    begin
        exit(ValSees(Rec));
    end;

    procedure VarSelfRec(): Text
    begin
        exit(VarSees(Rec));
    end;

    // a LOCAL record of the table handed to the table's own procedure
    procedure ValLocal(): Text
    var
        R: Record "VS Row";
    begin
        R.SetRange(Grp, 'A');
        exit(ValSees(R));
    end;

    procedure VarLocal(): Text
    var
        R: Record "VS Row";
    begin
        R.SetRange(Grp, 'A');
        exit(VarSees(R));
    end;
}

table 51001 "VS Blob"
{
    fields
    {
        field(1; Id; Integer) { }
        field(2; Data; Blob) { }
    }
    keys { key(PK; Id) { Clustered = true; } }
}

interface "VS Intf"
{
    procedure Bump();
    procedure Value(): Integer;
    procedure DropAll();
}

${vsCu("VS Helper")}
{
    var
        G: Codeunit "VS Counter";

    // six rows at offsets 1..6 of the cell's range, inserted in the order 3,1,5,2,6,4:
    // 1 Ann 40 B, 2 Bob 60 A, 3 Cy 10 B, 4 Di 20 A, 5 Ed 50 C, 6 Flo 30 A
    procedure Seed(Lo: Integer)
    begin
        Put(Lo, 3, 'Cy', 10, 'B');
        Put(Lo, 1, 'Ann', 40, 'B');
        Put(Lo, 5, 'Ed', 50, 'C');
        Put(Lo, 2, 'Bob', 60, 'A');
        Put(Lo, 6, 'Flo', 30, 'A');
        Put(Lo, 4, 'Di', 20, 'A');
    end;

    local procedure Put(Lo: Integer; Off: Integer; Nm: Text; Q: Integer; Gr: Code[10])
    var
        Row: Record "VS Row";
    begin
        Row.Init();
        Row."Key" := Lo + Off;
        Row.Name := CopyStr(Nm, 1, 30);
        Row.Qty := Q;
        Row.Grp := Gr;
        Row.Insert(false);
    end;

    procedure Own(var R: Record "VS Row"; Lo: Integer)
    begin
        R.SetRange("Key", Lo + 1, Lo + 49);
    end;

    // the keys of the rows in the cell's range, as offsets, in the record's current order
    procedure Keys(var R: Record "VS Row"; Lo: Integer): Text
    var
        Result: Text;
    begin
        if R.FindSet() then
            repeat
                if (R."Key" > Lo) and (R."Key" <= Lo + 49) then begin
                    if Result <> '' then
                        Result += ',';
                    Result += Format(R."Key" - Lo, 0, 9);
                end;
            until R.Next() = 0;
        exit(Result);
    end;

    procedure FirstOff(var R: Record "VS Row"; Lo: Integer): Text
    begin
        if R.FindFirst() then
            exit(Format(R."Key" - Lo, 0, 9));
        exit('none');
    end;

    // a record returned from a procedure: the cell's range, Grp A, on the first row
    procedure Filtered(Lo: Integer): Record "VS Row"
    var
        R: Record "VS Row";
    begin
        R.SetRange("Key", Lo + 1, Lo + 49);
        R.SetRange(Grp, 'A');
        R.FindFirst();
        exit(R);
    end;

${vsPairs()}
    procedure ValSeesFilter(R: Record "VS Row"): Text
    begin
        exit(R.GetFilter(Grp));
    end;

    procedure VarSeesFilter(var R: Record "VS Row"): Text
    begin
        exit(R.GetFilter(Grp));
    end;

    procedure ValRecArr(A: array[3] of Record "VS Row")
    begin
        A[1].Name := 'Changed';
    end;

    procedure VarRecArr(var A: array[3] of Record "VS Row")
    begin
        A[1].Name := 'Changed';
    end;

    procedure ValTxtArr(A: array[3] of Text)
    begin
        A[1] := 'z';
    end;

    procedure VarTxtArr(var A: array[3] of Text)
    begin
        A[1] := 'z';
    end;

    procedure ValCuArr(A: array[2] of Codeunit "VS Counter")
    begin
        A[1].Bump();
    end;

    procedure VarCuArr(var A: array[2] of Codeunit "VS Counter")
    begin
        A[1].Bump();
    end;

    procedure ValCu(C: Codeunit "VS Counter")
    begin
        C.Bump();
    end;

    procedure VarCu(var C: Codeunit "VS Counter")
    begin
        C.Bump();
    end;

    // a fresh instance on every call, against one held in a global of this helper
    procedure LocalBump(): Integer
    var
        C: Codeunit "VS Counter";
    begin
        C.Bump();
        exit(C.Value());
    end;

    procedure GlobalBump(): Integer
    begin
        G.Bump();
        exit(G.Value());
    end;

    procedure ValText(T: Text)
    begin
        T := 'changed';
    end;

    procedure VarText(var T: Text)
    begin
        T := 'changed';
    end;

    procedure ValCode(C: Code[10])
    begin
        C := 'CHG';
    end;

    procedure VarCode(var C: Code[10])
    begin
        C := 'CHG';
    end;

    procedure ValBig(B: BigText)
    begin
        B.AddText('X');
    end;

    procedure VarBig(var B: BigText)
    begin
        B.AddText('X');
    end;

    procedure ValJson(J: JsonObject)
    begin
        J.Add('k', 1);
    end;

    procedure VarJson(var J: JsonObject)
    begin
        J.Add('k', 1);
    end;

    procedure ValJsonNop(J: JsonObject)
    begin
    end;

    procedure ReadOne(S: InStream)
    var
        Skip: Text;
    begin
        S.ReadText(Skip, 1);
    end;

    procedure WriteZ(O: OutStream)
    begin
        O.WriteText('Z');
    end;
}

${vsCu("VS Counter")} implements "VS Intf"
{
    var
        Num: Integer;
        Txt: Text;
        Held: Record "VS Row";
        Tmp: Record "VS Row" temporary;
        Inner: Codeunit "VS Inner";
        Sg: Codeunit "VS Single";

    procedure Bump()
    begin
        Num += 1;
    end;

    procedure Value(): Integer
    begin
        exit(Num);
    end;

    procedure SetTxt(T: Text)
    begin
        Txt := T;
    end;

    procedure GetTxt(): Text
    begin
        exit(Txt);
    end;

    procedure SetHeld(K: Integer)
    begin
        Held.Get(K);
    end;

    procedure HeldName(): Text
    begin
        exit(Held.Name);
    end;

    procedure HasHeld(): Boolean
    begin
        exit(Held."Key" <> 0);
    end;

    procedure BumpInner()
    begin
        Inner.Bump();
    end;

    procedure InnerValue(): Integer
    begin
        exit(Inner.Value());
    end;

    procedure AddTmp()
    begin
        Tmp."Key" := 1;
        Tmp.Insert();
        Tmp."Key" := 2;
        Tmp.Insert();
    end;

    procedure TmpCount(): Integer
    begin
        exit(Tmp.Count());
    end;

    procedure SetInner(I: Codeunit "VS Inner")
    begin
        Inner := I;
    end;

    procedure BumpSingle()
    begin
        Sg.Bump();
    end;

    procedure FilterHeld()
    begin
        Held.SetRange(Grp, 'A');
    end;

    procedure HeldFilter(): Text
    begin
        exit(Held.GetFilter(Grp));
    end;

    procedure DropAll()
    begin
        ClearAll();
    end;

    procedure DropTxt()
    begin
        Clear(Txt);
    end;
}

${vsCu("VS Inner")}
{
    var
        Num: Integer;

    procedure Bump()
    begin
        Num += 1;
    end;

    procedure Value(): Integer
    begin
        exit(Num);
    end;
}

${vsCu("VS Single")}
{
    SingleInstance = true;

    var
        Num: Integer;

    procedure Reset()
    begin
        Num := 0;
    end;

    procedure Bump()
    begin
        Num += 1;
    end;

    procedure Value(): Integer
    begin
        exit(Num);
    end;
}
`,
  handles: {},
  cells: VS_CELLS,
};

/**
 * PR-530: how the test framework decides pass or fail, the generated BC differential (pre-commitment
 * docs/superpowers/specs/2026-11-29-pr530-test-framework-differential.md). Earlier families carried the answer out through
 * `Error('V:[...]')`; here the answer IS the test's outcome (a pass, or the framework's own failure text), so many cells end
 * without a `V:` value and some are meant to pass. A cell that reports a value ends in `Error('V:[...]')`; a cell whose answer is
 * the framework's failure ends with the call that fails. Invented AL, with Microsoft's Library Assert as a dependency. Groups:
 * UI (handlers), Tx (TransactionModel), Err (asserterror edges), Last (GetLastError*), Glob (globals, OnRun, init order), Asrt
 * (Library Assert) and Col (collectible errors on the test itself; last, as a collected error may outlive its test). Not repeated:
 * errors-temp, errors-temp-2, transactions and no-client already measure TryFunction and GetLastError*, asserterror's rollback,
 * ErrorInfo, Collect inside procedures, Commit and Codeunit.Run, and the basic handlers.
 *
 * Scope (`Cell.scope`): LethAL's own BC path runs ONE method per Codeunit.Run, in a non-GUI control-app session. A two-test cell
 * (a `reader`: globals, rows, the last error) depends on an EARLIER test of its codeunit, so it is `codeunit` scope: only a
 * whole-codeunit run (bcdev, al-runner) measures it. A UI call with no handler (`UI.MsgNoHandler`, `UI.ConfNoHandler`,
 * `UI.MenuNoHandler`, `Err.UiNoHandlerMsg`, `-Confirm`, `-Menu`) is `dev-session` scope: BC raises "Unhandled UI" in the
 * interactive dev-endpoint session, but returns the default silently in the control-app session (R55, R57). The one-test OnRun
 * cells are NOT scoped: OnRun runs under LethAL's per-method path too. Every other cell is one test's outcome and applies to
 * both paths. Every cell starts with ClearLastError() (the reader of `Last.SurviveError` and `Last.SurviveNone` does
 * not: it measures what the earlier test left). No write sits in a TryFunction, no Codeunit.Run result is used beside a write,
 * and no answer depends on an order BC does not define (`UI.TwoMsgHandlers`, from PR-531, binds handlers adding 1 and 10: its answer names the one BC picks). Each cell that writes
 * a real table uses a key range of 10 of its own (`tfKey`) and never DeleteAlls; rows a cell commits stay, so run the app once
 * per install and uninstall it WITH its data before any rerun. Numbers and booleans go through Format(x, 0, 9). Cell i is
 * codeunit BASE_ID + 1 + i; the table is 51000; the support codeunits follow the last cell (`extraIds`).
 * alc rejected no cell: two handlers of one kind, the same handler named twice and ErrorBehavior on a [Test] all compile (0 errors,
 * 0 warnings, 2026-11-29). A cell alc rejects is dropped, with a comment naming its AL error code.
 */
let tfNext = 0;
/** A fresh key range of 10 for one cell. Below 1000, so no failure text carries a 4-digit number (and a range starts at a multiple of 10). */
const tfKey = (): number => {
  tfNext += 1;
  return 10 + tfNext * 10;
};
const TF_VARS = [
  'H: Codeunit "TF Helper";',
  'Assert: Codeunit "Library Assert";',
  'Row: Record "TF Row";',
  "B: Boolean;",
  "N: Integer;",
  "T0: Text;",
  "C0: Text;",
];
type TfExtra = Partial<
  Pick<Cell, "attributes" | "globals" | "onRun" | "procs" | "handlers" | "reader" | "scope">
> & { vars?: string[] };
const tf = (
  type: string,
  method: string,
  setup: string[],
  call: string,
  extra: TfExtra = {},
): Cell => {
  const { vars, ...rest } = extra;
  return {
    type,
    method,
    state: "tf",
    vars: [...TF_VARS, ...(vars ?? [])],
    setup: ["ClearLastError();", ...setup],
    call,
    // a two-test cell applies to whole-codeunit runs only
    ...(rest.reader !== undefined ? { scope: "codeunit" as const } : {}),
    ...rest,
  };
};
/** A UI call with no handler: the dev-endpoint session raises "Unhandled UI", the control-app session does not. */
const DEV_SESSION: TfExtra = { scope: "dev-session" };
/** A cell's value answer. */
const tfV = (expr: string): string => `Error('V:[%1]', ${expr});`;
const LAST_TEXT = "GetLastErrorText()";
const tfMsg = (name: string, body = ""): string =>
  handler("MessageHandler", `${name}(Msg: Text[1024])`, body);
const tfConfirm = (name: string, body = ""): string =>
  handler("ConfirmHandler", `${name}(Question: Text[1024]; var Reply: Boolean)`, body);
const tfMenu = (name: string, body = ""): string =>
  handler(
    "StrMenuHandler",
    `${name}(Options: Text[1024]; var Choice: Integer; Instruction: Text[1024])`,
    body,
  );
/** The second test of a two-test cell. */
const tfRead = (
  call: string,
  setup: string[] = ["ClearLastError();"],
  vars: string[] = [],
): NonNullable<Cell["reader"]> => ({ vars, setup, call });
const tfModel = (m: string): string[] => [`[TransactionModel(TransactionModel::${m})]`];
const TF_CELLS: readonly Cell[] = (() => {
  const cells: Cell[] = [];
  const add = (c: Cell): void => {
    cells.push(c);
  };
  // --- UI: bound and unbound handlers. Each Message handler appends what it saw, so a used handler and an unused one answer apart ---
  const seen = (): TfExtra => ({
    globals: ["Seen: Text;"],
    handlers: [tfMsg("MsgH", "Seen := Seen + Msg + '|';")],
  });
  add(tf("UI", "MsgUsed", ["Message('m1');"], tfV("Seen"), seen()));
  add(tf("UI", "MsgUnused", [], tfV("Seen"), seen()));
  add(tf("UI", "MsgTwice", ["Message('m1');", "Message('m2');"], tfV("Seen"), seen()));
  add(tf("UI", "MsgBound", [], "Message('m1');", seen()));
  // a handler bound and never used, the test ending cleanly: does the framework fail a test for an unused handler? (al-runner does)
  add(tf("UI", "MsgUnusedPass", [], "N := 1;", seen()));
  add(tf("UI", "MsgNoHandler", [], "Message('m1');", DEV_SESSION));
  // two handlers of one kind bound: PR-531 makes them differ (1 and 10), so the answer names the handler the framework picks (11: both)
  add(
    tf("UI", "TwoMsgHandlers", ["Message('m1');"], tfV(n9("Hits")), {
      globals: ["Hits: Integer;"],
      handlers: [tfMsg("MsgH1", "Hits := Hits + 1;"), tfMsg("MsgH2", "Hits := Hits + 10;")],
    }),
  );
  // the same handler named twice: the handler is a plain procedure here, bound by the attribute written out
  add(
    tf("UI", "SameHandlerTwice", ["Message('m1');"], tfV(n9("Hits")), {
      globals: ["Hits: Integer;"],
      procs: [tfMsg("MsgH", "Hits := Hits + 1;")],
      attributes: ["[HandlerFunctions('MsgH,MsgH')]"],
    }),
  );
  add(
    tf("UI", "ConfTrue", ["B := Confirm('q1');"], tfV(n9("B")), {
      handlers: [tfConfirm("ConfH", "Reply := true;")],
    }),
  );
  add(
    tf("UI", "ConfFalse", ["B := Confirm('q1');"], tfV(n9("B")), {
      handlers: [tfConfirm("ConfH", "Reply := false;")],
    }),
  );
  // a handler that never sets Reply: the reply is whatever the framework starts with
  add(
    tf("UI", "ConfNoSet", ["B := Confirm('q1');"], tfV(n9("B")), {
      handlers: [tfConfirm("ConfH")],
    }),
  );
  add(
    tf("UI", "ConfBound", [], "if Confirm('q1') then;", {
      handlers: [tfConfirm("ConfH", "Reply := true;")],
    }),
  );
  add(
    tf("UI", "ConfUnusedPass", [], "N := 1;", {
      handlers: [tfConfirm("ConfH", "Reply := true;")],
    }),
  );
  add(tf("UI", "ConfNoHandler", [], "if Confirm('q1') then;", DEV_SESSION));
  add(
    tf("UI", "MenuChoice2", ["N := StrMenu('One,Two,Three');"], tfV(n9("N")), {
      handlers: [tfMenu("MenuH", "Choice := 2;")],
    }),
  );
  add(
    tf("UI", "MenuChoice0", ["N := StrMenu('One,Two,Three');"], tfV(n9("N")), {
      handlers: [tfMenu("MenuH", "Choice := 0;")],
    }),
  );
  add(
    tf("UI", "MenuNoSet", ["N := StrMenu('One,Two,Three');"], tfV(n9("N")), {
      handlers: [tfMenu("MenuH")],
    }),
  );
  add(
    tf("UI", "MenuBound", [], "if StrMenu('One,Two') = 1 then;", {
      handlers: [tfMenu("MenuH", "Choice := 1;")],
    }),
  );
  add(tf("UI", "MenuNoHandler", [], "if StrMenu('One,Two') = 1 then;", DEV_SESSION));
  // a handler that raises an error: outside asserterror the test fails with it; inside, asserterror takes it
  add(
    tf("UI", "HandlerErr", [], "Message('m1');", {
      handlers: [tfMsg("MsgH", "Error('handler boom');")],
    }),
  );
  add(
    tf("UI", "HandlerErrCaught", ["asserterror Message('m1');"], tfV(LAST_TEXT), {
      handlers: [tfMsg("MsgH", "Error('handler boom');")],
    }),
  );
  // a handler that takes the UI call inside asserterror: no error is raised, so asserterror itself fails
  add(
    tf("UI", "AssertHandled", [], "asserterror Message('m1');", {
      globals: ["Hits: Integer;"],
      handlers: [tfMsg("MsgH", "Hits := Hits + 1;")],
    }),
  );
  // --- Tx: TransactionModel on the test, a write with no Commit (unless named), and the second test counts the rows ---
  const txCell = (
    method: string,
    model: string | undefined,
    how: "plain" | "commit" | "assert",
  ): void => {
    const k = tfKey();
    const ins = ["Row.Init();", `Row."Key" := ${k};`, "Row.Val := 'a';"];
    const setup = how === "plain" ? ins : [...ins, "Row.Insert();"];
    const call =
      how === "plain"
        ? "Row.Insert();"
        : how === "commit"
          ? "Commit();"
          : "asserterror Error('tf after write');";
    add(
      tf("Tx", method, setup, call, {
        ...(model !== undefined ? { attributes: tfModel(model) } : {}),
        reader: tfRead(
          tfV(n9("Row.Count()")),
          ["ClearLastError();", `Row.SetRange("Key", ${k}, ${k + 9});`],
          ['Row: Record "TF Row";'],
        ),
      }),
    );
  };
  txCell("AutoCommit", "AutoCommit", "plain");
  txCell("AutoRollback", "AutoRollback", "plain");
  txCell("None", "None", "plain");
  // Tx.Default, Tx.AutoCommitCommit and Tx.AutoCommitAssert are CONTROLS: they repeat shapes the transactions family measures
  // (the default model, a Commit, a write then asserterror), on purpose, so each TransactionModel cell has its control here.
  txCell("Default", undefined, "plain");
  txCell("AutoCommitCommit", "AutoCommit", "commit");
  txCell("AutoRollbackCommit", "AutoRollback", "commit");
  // (no None + Commit cell: under None the Insert is refused first, so a Commit after it is never reached; Tx.None shows that)
  txCell("AutoCommitAssert", "AutoCommit", "assert");
  txCell("AutoRollbackAssert", "AutoRollback", "assert");
  // --- Err: asserterror edge cases ---
  add(
    tf(
      "Err",
      "NestedAssert",
      ["asserterror begin asserterror Error('inner'); Error('outer'); end;"],
      tfV(LAST_TEXT),
    ),
  );
  add(tf("Err", "NestedNoOuter", [], "asserterror begin asserterror Error('inner'); end;"));
  add(tf("Err", "EmptyAssert", ["asserterror Error('');"], tfV(LAST_TEXT)));
  add(tf("Err", "EmptyPlain", [], "Error('');"));
  add(tf("Err", "AssertFails", ["asserterror Assert.AreEqual(1, 2, 'm1');"], tfV(LAST_TEXT)));
  add(tf("Err", "AssertNoFail", [], "asserterror Assert.AreEqual(1, 1, 'm1');"));
  // (a UI call with no handler: the dev-endpoint session only, see `scope`)
  add(tf("Err", "UiNoHandlerMsg", ["asserterror Message('m1');"], tfV(LAST_TEXT), DEV_SESSION));
  add(
    tf(
      "Err",
      "UiNoHandlerConfirm",
      ["asserterror B := Confirm('q1');"],
      tfV(LAST_TEXT),
      DEV_SESSION,
    ),
  );
  add(
    tf(
      "Err",
      "UiNoHandlerMenu",
      ["asserterror N := StrMenu('One,Two');"],
      tfV(LAST_TEXT),
      DEV_SESSION,
    ),
  );
  // Codeunit.Run inside asserterror, its result used or not (no write is open)
  add(tf("Err", "RunUsedFail", [], 'asserterror B := Codeunit.Run(Codeunit::"TF Fail");'));
  add(
    tf("Err", "RunUnusedFail", ['asserterror Codeunit.Run(Codeunit::"TF Fail");'], tfV(LAST_TEXT)),
  );
  // the last error after a later statement that succeeds
  add(tf("Err", "LastAfterAssign", ["asserterror Error('first');", "N := 2;"], tfV(LAST_TEXT)));
  add(
    tf("Err", "LastAfterTry", ["asserterror Error('first');", "B := H.TryOk();"], tfV(LAST_TEXT)),
  );
  add(tf("Err", "LastNone", ["N := 2;"], tfV(LAST_TEXT)));
  // --- Last: GetLastError* across tests, of an Assert failure, and of an ErrorInfo raised in a handler ---
  // (the reader does NOT clear the last error: it reads what the first test left. The stock test runner (codeunits 130450 and
  // 130454) may clear the last error between methods, so this pair may be vacuous on BC by the runner's own code.)
  add(
    tf("Last", "SurviveError", [], "asserterror Error('left over');", {
      reader: tfRead(tfV(LAST_TEXT), []),
    }),
  );
  add(tf("Last", "SurviveNone", [], "N := 1;", { reader: tfRead(tfV(LAST_TEXT), []) }));
  add(tf("Last", "AssertText", ["asserterror Assert.AreEqual(1, 2, 'm1');"], tfV(LAST_TEXT)));
  add(
    tf(
      "Last",
      "AssertCode",
      ["asserterror Assert.AreEqual(1, 2, 'm1');"],
      tfV("GetLastErrorCode()"),
    ),
  );
  add(tf("Last", "ErrorCode", ["asserterror Error('plain');"], tfV("GetLastErrorCode()")));
  add(
    tf("Last", "HandlerInfoText", ["asserterror Message('m1');"], tfV(LAST_TEXT), {
      globals: ["EI: ErrorInfo;"],
      handlers: [
        tfMsg("MsgH", "EI.Message('info text'); EI.DetailedMessage('info detail'); Error(EI);"),
      ],
    }),
  );
  add(
    tf("Last", "HandlerPlainText", ["asserterror Message('m1');"], tfV(LAST_TEXT), {
      handlers: [tfMsg("MsgH", "Error('plain text');")],
    }),
  );
  // --- Glob: globals and init order. Two-test cells and OnRun cells apply to whole-codeunit runs only ---
  const gl = (): TfExtra => ({ globals: ["G: Integer;"] });
  add(tf("Glob", "SetRead", [], "G := 5;", { ...gl(), reader: tfRead(tfV(n9("G"))) }));
  add(tf("Glob", "NoSetRead", [], "N := 5;", { ...gl(), reader: tfRead(tfV(n9("G"))) }));
  add(tf("Glob", "OnRunSets", [], tfV(n9("G")), { ...gl(), onRun: ["G := 7;"] }));
  add(tf("Glob", "OnRunNone", [], tfV(n9("G")), gl()));
  // (OnRunErrOne has the same global as OnRunOkOne, so the pair differs only in the OnRun body)
  add(tf("Glob", "OnRunErrOne", [], "N := 1;", { ...gl(), onRun: ["Error('tf onrun boom');"] }));
  add(tf("Glob", "OnRunOkOne", [], "N := 1;", { ...gl(), onRun: ["G := 1;"] }));
  add(
    tf("Glob", "OnRunErrTwo", [], "N := 1;", {
      onRun: ["Error('tf onrun boom');"],
      reader: tfRead("N := 2;", ["ClearLastError();"], ["N: Integer;"]),
    }),
  );
  const initProc =
    "    local procedure Initialize()\n    begin\n        if Inited then\n            exit;\n        Inited := true;\n        G := G + 1;\n    end;\n";
  const init = (): TfExtra => ({ globals: ["Inited: Boolean;", "G: Integer;"], procs: [initProc] });
  const initAnswer = tfV(`${n9("Inited")} + '|' + ${n9("G")}`);
  add(tf("Glob", "InitOnce", [], "Initialize();", { ...init(), reader: tfRead(initAnswer) }));
  add(tf("Glob", "InitNone", [], "N := 1;", { ...init(), reader: tfRead(initAnswer) }));
  add(
    tf("Glob", "InitBoth", ["Initialize();"], "Initialize();", {
      ...init(),
      reader: tfRead(initAnswer, ["ClearLastError();", "Initialize();"]),
    }),
  );
  const tmp = (): TfExtra => ({ globals: ['Tmp: Record "TF Row" temporary;'] });
  add(
    tf("Glob", "TmpAcross", ["Tmp.Init();", 'Tmp."Key" := 1;'], "Tmp.Insert();", {
      ...tmp(),
      reader: tfRead(tfV(n9("Tmp.Count()"))),
    }),
  );
  add(tf("Glob", "TmpNone", [], "N := 1;", { ...tmp(), reader: tfRead(tfV(n9("Tmp.Count()"))) }));
  // --- Asrt: Library Assert. A failing call ends the cell (the failure is the answer); a passing one ends it without Error ---
  const asrt = (method: string, setup: string[], call: string, vars: string[] = []): void =>
    add(tf("Asrt", method, setup, call, { vars }));
  asrt("EqualFail", [], "Assert.AreEqual(1, 2, 'm1');");
  asrt("EqualPass", [], "Assert.AreEqual(1, 1, 'm1');");
  asrt("NotEqualPass", [], "Assert.AreNotEqual(1, 2, 'm1');");
  asrt("NotEqualFail", [], "Assert.AreNotEqual(1, 1, 'm1');");
  asrt("TruePass", [], "Assert.IsTrue(true, 'm1');");
  asrt("TrueFail", [], "Assert.IsTrue(false, 'm1');");
  asrt("FalsePass", [], "Assert.IsFalse(false, 'm1');");
  asrt("FalseFail", [], "Assert.IsFalse(true, 'm1');");
  asrt("FailCall", [], "Assert.Fail('m1');");
  // AreEqual across types
  // (Library Assert compares Integer with Decimal by value, so 1.5 against 1 is what can differ; a Code is upper-cased, so
  // 'abc' in a Code is 'ABC' against a Text 'abc')
  asrt("IntDec", ["N := 1;", "D := 1.5;"], "Assert.AreEqual(N, D, 'm1');", ["D: Decimal;"]);
  asrt("IntInt", ["N := 1;", "I := 1;"], "Assert.AreEqual(N, I, 'm1');", ["I: Integer;"]);
  asrt("IntBool", ["N := 1;", "B := true;"], "Assert.AreEqual(N, B, 'm1');");
  asrt("CodeText", ["Ci := 'abc';", "T0 := 'abc';"], "Assert.AreEqual(Ci, T0, 'm1');", [
    "Ci: Code[10];",
  ]);
  asrt("TextText", ["C0 := 'abc';", "T0 := 'abc';"], "Assert.AreEqual(C0, T0, 'm1');");
  asrt("CaseDiff", ["C0 := 'abc';", "T0 := 'ABC';"], "Assert.AreEqual(C0, T0, 'm1');");
  asrt("CaseSame", ["C0 := 'abc';", "T0 := 'abc';"], "Assert.AreEqual(C0, T0, 'm1');");
  asrt("OptionInt", ["Opt := Opt::B;", "N := 1;"], "Assert.AreEqual(N, Opt, 'm1');", [
    "Opt: Option A,B,C;",
  ]);
  asrt(
    "OptionOption",
    ["Opt := Opt::B;", "Opt2 := Opt2::B;"],
    "Assert.AreEqual(Opt2, Opt, 'm1');",
    ["Opt: Option A,B,C;", "Opt2: Option A,B,C;"],
  );
  // ExpectedError: the exact text, a part of it, a different text, and no error at all
  const experr = (method: string, setup: string[], expected: string): void =>
    asrt(method, setup, `Assert.ExpectedError('${expected}');`);
  experr("ExpErrExact", ["asserterror Error('abc def');"], "abc def");
  experr("ExpErrPart", ["asserterror Error('abc def');"], "abc");
  experr("ExpErrDifferent", ["asserterror Error('abc def');"], "xyz");
  experr("ExpErrNone", [], "abc def");
  asrt("ExpCodeDialog", ["asserterror Error('abc def');"], "Assert.ExpectedErrorCode('Dialog');");
  asrt("ExpCodeOther", ["asserterror Error('abc def');"], "Assert.ExpectedErrorCode('Other');");
  // RecordIsEmpty and RecordCount on the cell's own key range
  const range = (k: number): string => `Row.SetRange("Key", ${k}, ${k + 9});`;
  const insertRows = (k: number, n: number): string[] =>
    Array.from(
      { length: n },
      (_, j) => `Row.Init(); Row."Key" := ${k + j}; Row.Val := 'a'; Row.Insert();`,
    );
  {
    const k = tfKey();
    asrt("RecEmpty", [range(k)], "Assert.RecordIsEmpty(Row);");
  }
  {
    const k = tfKey();
    asrt("RecEmptyFilled", [...insertRows(k, 1), range(k)], "Assert.RecordIsEmpty(Row);");
  }
  {
    const k = tfKey();
    asrt("RecCountOk", [...insertRows(k, 2), range(k)], "Assert.RecordCount(Row, 2);");
  }
  {
    const k = tfKey();
    asrt("RecCountWrong", [...insertRows(k, 2), range(k)], "Assert.RecordCount(Row, 3);");
  }
  // an Assert failure against Error() with the same text: the two codes, and whether the texts match
  add(
    tf(
      "Asrt",
      "SameTextCode",
      [
        "asserterror Assert.AreEqual(1, 2, 'm1');",
        "T0 := GetLastErrorText();",
        "C0 := GetLastErrorCode();",
        "ClearLastError();",
        "asserterror Error(T0);",
      ],
      tfV(`C0 + '|' + GetLastErrorCode() + '|' + ${n9("GetLastErrorText() = T0")}`),
    ),
  );
  // --- Col: collectible errors on the test itself. ClearCollectedErrors comes first: a collected error may outlive its test ---
  const col = (method: string, setup: string[], call: string, extra: TfExtra = {}): void =>
    add(
      tf("Col", method, ["ClearCollectedErrors();", ...setup], call, {
        vars: ["EI: ErrorInfo;"],
        ...extra,
      }),
    );
  const collect = ["[ErrorBehavior(ErrorBehavior::Collect)]"];
  const raise = ["EI.Collectible(true);", "EI.Message('tf c1');"];
  col("TestCollect", raise, "Error(EI);", { attributes: collect });
  col("TestCollectCleared", [...raise, "Error(EI);"], "ClearCollectedErrors();", {
    attributes: collect,
  });
  col("TestCollectPlain", [...raise, "Error(EI);"], "Error('tf plain stops');", {
    attributes: collect,
  });
  col("TestCollectOnlyPlain", [], "Error('tf plain stops');", { attributes: collect });
  col("NoScope", raise, "Error(EI);");
  col("NoScopePlain", [...raise, "Error(EI);"], "Error('tf plain stops');");
  col(
    "AssertCollectKeep",
    [
      "asserterror H.CollectKeep();",
      "T0 := GetLastErrorText();",
      "B := HasCollectedErrors();",
      "ClearCollectedErrors();",
    ],
    tfV(`T0 + '|' + ${n9("B")}`),
  );
  col("AssertCollectNone", [], "asserterror H.CollectNone();");
  return cells;
})();
const TF_CU = ["TF Helper", "TF Fail"] as const;
const tfCu = (name: (typeof TF_CU)[number]): string =>
  `codeunit ${51000 + 1 + TF_CELLS.length + TF_CU.indexOf(name)} "${name}"`;
export const TEST_FRAMEWORK: Family = {
  name: "test-framework",
  issue: "",
  known: [],
  testPermissions: "Disabled",
  extraIds: TF_CU.length,
  dependencies: [
    {
      id: "dd0be2ea-f733-4d65-bb34-a28f4624fb14",
      name: "Library Assert",
      publisher: "Microsoft",
      version: "28.0.0.0",
    },
  ],
  contrast: [
    ["UI.MsgUsed", "UI.MsgUnused"],
    ["UI.MsgUsed", "UI.MsgTwice"],
    ["UI.MsgBound", "UI.MsgNoHandler"],
    ["UI.MsgBound", "UI.MsgUnusedPass"],
    ["UI.ConfTrue", "UI.ConfFalse"],
    ["UI.ConfBound", "UI.ConfNoHandler"],
    ["UI.ConfBound", "UI.ConfUnusedPass"],
    ["UI.MenuChoice2", "UI.MenuChoice0"],
    ["UI.MenuBound", "UI.MenuNoHandler"],
    ["UI.HandlerErr", "UI.HandlerErrCaught"],
    ["Tx.AutoCommit", "Tx.AutoRollback"],
    ["Tx.AutoCommitCommit", "Tx.AutoRollbackCommit"],
    ["Err.NestedAssert", "Err.NestedNoOuter"],
    ["Err.EmptyAssert", "Err.EmptyPlain"],
    ["Err.AssertFails", "Err.AssertNoFail"],
    ["Err.RunUsedFail", "Err.RunUnusedFail"],
    ["Err.LastAfterAssign", "Err.LastNone"],
    ["Last.SurviveError", "Last.SurviveNone"],
    ["Last.HandlerInfoText", "Last.HandlerPlainText"],
    ["Glob.SetRead", "Glob.NoSetRead"],
    ["Glob.OnRunSets", "Glob.OnRunNone"],
    ["Glob.OnRunErrOne", "Glob.OnRunOkOne"],
    ["Glob.InitOnce", "Glob.InitNone"],
    ["Glob.TmpAcross", "Glob.TmpNone"],
    ["Asrt.EqualFail", "Asrt.EqualPass"],
    ["Asrt.NotEqualPass", "Asrt.NotEqualFail"],
    ["Asrt.TruePass", "Asrt.TrueFail"],
    ["Asrt.FalsePass", "Asrt.FalseFail"],
    ["Asrt.IntDec", "Asrt.IntInt"],
    ["Asrt.IntBool", "Asrt.IntInt"],
    ["Asrt.CodeText", "Asrt.TextText"],
    ["Asrt.CaseDiff", "Asrt.CaseSame"],
    // (no OptionInt pair: Library Assert maps an Option to an Integer, so OptionInt and OptionOption are observed only)
    ["Asrt.ExpErrExact", "Asrt.ExpErrDifferent"],
    ["Asrt.ExpCodeDialog", "Asrt.ExpCodeOther"],
    ["Asrt.RecEmpty", "Asrt.RecEmptyFilled"],
    ["Asrt.RecCountOk", "Asrt.RecCountWrong"],
    ["Col.TestCollect", "Col.TestCollectCleared"],
    // (TestCollectPlain and NoScopePlain share every statement but the attribute; TestCollect against NoScope would not contrast
    // if the runner failed a test for a collected error alike in both)
    ["Col.TestCollectPlain", "Col.NoScopePlain"],
    ["Col.AssertCollectKeep", "Col.AssertCollectNone"],
  ],
  support: `table 51000 "TF Row"
{
    fields
    {
        field(1; "Key"; Integer) { }
        field(2; Val; Text[30]) { }
    }
    keys { key(PK; "Key") { Clustered = true; } }
}

${tfCu("TF Helper")}
{
    [TryFunction]
    procedure TryOk()
    begin
    end;

    [ErrorBehavior(ErrorBehavior::Collect)]
    procedure CollectKeep()
    var
        EI: ErrorInfo;
    begin
        EI.Collectible(true);
        EI.Message('tf k1');
        Error(EI);
        EI.Message('tf k2');
        Error(EI);
    end;

    [ErrorBehavior(ErrorBehavior::Collect)]
    procedure CollectNone()
    begin
    end;
}

${tfCu("TF Fail")}
{
    trigger OnRun()
    begin
        Error('tf run failed');
    end;
}
`,
  handles: {},
  cells: TF_CELLS,
};

/**
 * PR-548: followups-1130, three open follow-ups as one per-cell BC differential (spec
 * docs/superpowers/specs/2026-11-30-pr548-rerun-and-followups.md, part 2). Invented AL.
 * - R1236: the six Collect-scope cells that stopped early in errors-temp-2. Each helper below reads the PAYLOAD inside its
 *   `ErrorBehavior::Collect` procedure, stores it in a local text, CLEARS the collected errors with `GetCollectedErrors(true)`
 *   BEFORE the scope ends (so nothing is pending and the scope raises nothing), and returns the text. The test then reports it
 *   through `Error('V:[...]')`. Groups: Count (the count; through Codeunit.Run), Info (Title and DetailedMessage; RecordId,
 *   TableId and FieldNo, both read back through GetCollectedErrors), Nested (nested scopes) and Try (a collectible error in a
 *   TryFunction in a scope). Each has contrast partners that raise less, or nothing.
 * - R1260: a query per join type (Inner, LeftOuter, RightOuter, FullOuter) over two tables where BOTH sides have rows with no
 *   match, with NO DataItemTableFilter and no range on either data item: an earlier query family showed that a filter on the
 *   outer-joined data item acts as a WHERE. Each cell seeds its own rows (the tests roll back, and no other cell writes these
 *   tables) and reads every row the query gives; the rows go into a temporary table keyed by (head, line) and are printed in
 *   that key's order, so no answer depends on the order the query returns rows in. Inner is the control: the four row sets
 *   must differ, and each pair against Inner is a contrast pair.
 * - R1263 item 2: CountApprox against Count on a table with 2000 inserted rows in the cell's own key range, and the same on 20
 *   rows. CountApprox may legitimately differ from Count by design on BC (it is an estimate): the two numbers are printed side
 *   by side and no cell expects them to be equal.
 * Rules kept: ClearLastError first in every cell; no write inside a TryFunction; no Codeunit.Run whose result is used while a
 * write is open (the Run cells write nothing); no answer depends on an order BC does not define; booleans and numbers go through
 * Format(x, 0, 9); the answers hold no culture data; a cell that writes keeps a key range of its own (`fuKey` for the join
 * rows, `fuBig` for the CountApprox table); no Commit, so the family leaves nothing behind and runs once per install. Cell i
 * is codeunit BASE_ID + 1 + i; the tables are 51000-51004, the queries 51000-51003; the helper and one Run target follow the
 * last cell (`extraIds`).
 */
let fuNext = 0;
/** A fresh key range of 100 for one join cell (its seed uses K+1 .. K+91). */
const fuKey = (): number => {
  fuNext += 1;
  return 1000 + fuNext * 100;
};
let fuBigNext = 0;
/** A fresh key range of 10000 for one CountApprox cell. */
const fuBig = (): number => {
  fuBigNext += 1;
  return fuBigNext * 10000;
};
const FU_VARS = [
  'H: Codeunit "FU Helper";',
  'Row: Record "FU Row";',
  'Big: Record "FU Big";',
  'Out: Record "FU Out" temporary;',
  "R: Boolean;",
  "N: Integer;",
];
const fu = (
  type: string,
  method: string,
  setup: string[],
  expr: string,
  vars: string[] = [],
): Cell => ({
  type,
  method,
  state: "fu",
  vars: [...FU_VARS, ...vars],
  setup: ["ClearLastError();", ...setup],
  call: `Error('V:[%1]', ${expr});`,
});
const FU_JOINS = ["Inner", "LeftOuter", "RightOuter", "FullOuter"] as const;
/** The four join queries, 51000 on: Head with its Line, `SqlJoinType` on the line data item, nothing filtered. */
const fuQueries = (): string =>
  FU_JOINS.map(
    (t, i) => `query ${51000 + i} "FU Join ${t}"
{
    QueryType = Normal;

    elements
    {
        dataitem(H; "FU Head")
        {
            column(HK; "Key") { }
            dataitem(L; "FU Line")
            {
                DataItemLink = HeadKey = H."Key";
                SqlJoinType = ${t}Join;
                column(LK; LineKey) { }
            }
        }
    }
}
`,
  ).join("\n");
const FU_CELLS: readonly Cell[] = (() => {
  const cells: Cell[] = [];
  const add = (c: Cell): void => {
    cells.push(c);
  };
  // --- R1236 item 2: how many errors a Collect scope holds, read before the clear (a Run target is the second form) ---
  for (const [method, n] of [
    ["KeepGoingCount", 1],
    ["KeepGoingTwo", 2],
    ["KeepGoingNone", 0],
  ] as const)
    add(fu("Count", method, [], `H.CollectN(${n})`));
  for (const [method, n] of [
    ["CountInRun", 1],
    ["CountInRunTwo", 2],
    ["CountInRunNone", 0],
  ] as const)
    add(
      fu(
        "Count",
        method,
        [
          "Row.Init();",
          `Row."Key" := ${n};`,
          'R := Codeunit.Run(Codeunit::"FU Run Collect", Row);',
        ],
        "Format(R, 0, 9) + '|' + Row.Val",
      ),
    );
  // --- R1236 item 5: Title, DetailedMessage and the references of a collected error, read back through the list ---
  for (const [method, mode] of [
    ["TitleDetail", 1],
    ["TitleOnly", 2],
    ["MessageOnly", 3],
  ] as const)
    add(fu("Info", method, [], `H.TitleDetail(${mode})`));
  for (const [method, mode] of [
    ["RefsSet", 1],
    ["RefsNone", 2],
  ] as const)
    add(fu("Info", method, [], `H.Refs(${mode})`));
  // --- R1236 item 6: nested scopes, and a collectible error in a try in a scope ---
  for (const [method, mode] of [
    ["InnerRaises", 1],
    ["InnerQuiet", 2],
    ["OuterClearsFirst", 3],
  ] as const)
    add(fu("Nested", method, [], `H.Nested(${mode})`));
  for (const [method, mode] of [
    ["CollectibleInTry", 1],
    ["OkInTry", 2],
    ["PlainInTry", 3],
  ] as const)
    add(fu("Try", method, [], `H.TryInScope(${mode})`));
  // --- R1260: each join type over rows that match, rows with no line and lines with no head ---
  for (const t of FU_JOINS) {
    const k = fuKey();
    add(
      fu(
        "Join",
        t,
        [
          `H.Seed(${k});`,
          "Q.Open();",
          `while Q.Read() do begin N += 1; H.Add(Out, Q.HK, Q.LK, ${k}); end;`,
          "Q.Close();",
        ],
        "Format(N, 0, 9) + '|' + H.Dump(Out)",
        [`Q: Query "FU Join ${t}";`],
      ),
    );
  }
  // --- R1263 item 2: Count and CountApprox side by side, on 2000 rows and on 20 ---
  // only the Count half is an exact comparison; CountApprox is recorded as data
  for (const [method, n] of [
    ["Big", 2000],
    ["Small", 20],
  ] as const) {
    const k = fuBig();
    add(
      fu(
        "Approx",
        method,
        [`H.Fill(${k}, ${n});`, `Big.SetRange("Key", ${k}, ${k + 9999});`],
        "Format(Big.Count(), 0, 9) + '|' + Format(Big.CountApprox(), 0, 9)",
      ),
    );
  }
  return cells;
})();
const FU_HELPER = 51000 + 1 + FU_CELLS.length;
export const FOLLOWUPS_1130: Family = {
  name: "followups-1130",
  issue: "",
  known: [],
  testPermissions: "Disabled",
  extraIds: 2,
  contrast: [
    ["Count.KeepGoingCount", "Count.KeepGoingTwo"],
    ["Count.KeepGoingCount", "Count.KeepGoingNone"],
    ["Count.CountInRun", "Count.CountInRunTwo"],
    ["Count.CountInRun", "Count.CountInRunNone"],
    ["Info.TitleDetail", "Info.TitleOnly"],
    ["Info.TitleOnly", "Info.MessageOnly"],
    ["Info.RefsSet", "Info.RefsNone"],
    ["Nested.InnerRaises", "Nested.InnerQuiet"],
    ["Nested.InnerRaises", "Nested.OuterClearsFirst"],
    ["Try.CollectibleInTry", "Try.OkInTry"],
    ["Try.CollectibleInTry", "Try.PlainInTry"],
    ["Join.Inner", "Join.LeftOuter"],
    ["Join.Inner", "Join.RightOuter"],
    ["Join.Inner", "Join.FullOuter"],
    ["Join.LeftOuter", "Join.RightOuter"],
    ["Approx.Big", "Approx.Small"],
  ],
  support: `table 51000 "FU Head"
{
    fields
    {
        field(1; "Key"; Integer) { }
        field(2; Name; Text[30]) { }
    }
    keys { key(PK; "Key") { Clustered = true; } }
}

table 51001 "FU Line"
{
    fields
    {
        field(1; LineKey; Integer) { }
        field(2; HeadKey; Integer) { }
    }
    keys
    {
        key(PK; LineKey) { Clustered = true; }
        key(ByHead; HeadKey) { }
    }
}

table 51002 "FU Big"
{
    fields
    {
        field(1; "Key"; Integer) { }
        field(2; Val; Text[30]) { }
    }
    keys { key(PK; "Key") { Clustered = true; } }
}

table 51003 "FU Row"
{
    fields
    {
        field(1; "Key"; Integer) { }
        field(2; Val; Text[30]) { }
    }
    keys { key(PK; "Key") { Clustered = true; } }
}

table 51004 "FU Out"
{
    fields
    {
        field(1; A; Integer) { }
        field(2; B; Integer) { }
    }
    keys { key(PK; A, B) { Clustered = true; } }
}

${fuQueries()}
codeunit ${FU_HELPER} "FU Helper"
{
    // heads K+1 and K+2 have lines, K+3 and K+4 have none; lines K+31 and K+32 name heads that do not exist
    procedure Seed(K: Integer)
    begin
        Hd(K + 1);
        Hd(K + 2);
        Hd(K + 3);
        Hd(K + 4);
        Ln(K + 11, K + 1);
        Ln(K + 12, K + 1);
        Ln(K + 21, K + 2);
        Ln(K + 31, K + 90);
        Ln(K + 32, K + 91);
    end;

    local procedure Hd(K: Integer)
    var
        Head: Record "FU Head";
    begin
        Head.Init();
        Head."Key" := K;
        Head.Name := 'fu';
        Head.Insert();
    end;

    local procedure Ln(K: Integer; HeadKey: Integer)
    var
        Line: Record "FU Line";
    begin
        Line.Init();
        Line.LineKey := K;
        Line.HeadKey := HeadKey;
        Line.Insert();
    end;

    // a null side reads as 0; the others are printed relative to the seed
    procedure Add(var Out: Record "FU Out" temporary; HK: Integer; LK: Integer; K: Integer)
    begin
        Out.Init();
        // Init leaves primary-key fields as they were: a null side must be reset by hand, or it keeps the previous row's value
        Out.A := 0;
        Out.B := 0;
        if HK <> 0 then
            Out.A := HK - K;
        if LK <> 0 then
            Out.B := LK - K;
        if not Out.Insert() then
            Out.Modify();
    end;

    procedure Dump(var Out: Record "FU Out" temporary): Text
    var
        T: Text;
    begin
        if Out.FindSet() then
            repeat
                T += Format(Out.A, 0, 9) + ':' + Format(Out.B, 0, 9) + ';';
            until Out.Next() = 0;
        exit(T);
    end;

    procedure Fill(K: Integer; N: Integer)
    var
        Big: Record "FU Big";
        I: Integer;
    begin
        for I := 0 to N - 1 do begin
            Big.Init();
            Big."Key" := K + I;
            Big.Val := 'fu';
            Big.Insert();
        end;
    end;

    [TryFunction]
    procedure TryRaiseCollectible()
    var
        EI: ErrorInfo;
    begin
        EI.Collectible(true);
        EI.Message('fu try collectible');
        Error(EI);
    end;

    [TryFunction]
    procedure TryRaisePlain()
    begin
        Error('fu try plain');
    end;

    [TryFunction]
    procedure TryNothing()
    begin
    end;

    // N collectible errors; the count before the clear, then 'reached', then the count after it
    [ErrorBehavior(ErrorBehavior::Collect)]
    procedure CollectN(N: Integer): Text
    var
        EI: ErrorInfo;
        Errs: List of [ErrorInfo];
        I: Integer;
        T: Text;
    begin
        for I := 1 to N do begin
            EI.Collectible(true);
            EI.Message('fu e');
            Error(EI);
        end;
        T := Format(GetCollectedErrors().Count(), 0, 9) + '|reached';
        Errs := GetCollectedErrors(true);
        exit(T + '|' + Format(GetCollectedErrors().Count(), 0, 9));
    end;

    // Mode 1: Title and DetailedMessage set; 2: Title only; 3: neither
    [ErrorBehavior(ErrorBehavior::Collect)]
    procedure TitleDetail(Mode: Integer): Text
    var
        EI: ErrorInfo;
        E: ErrorInfo;
        Errs: List of [ErrorInfo];
        T: Text;
    begin
        EI.Collectible(true);
        EI.Message('fu body');
        if Mode <= 2 then
            EI.Title('fu title');
        if Mode = 1 then
            EI.DetailedMessage('fu detail');
        Error(EI);
        Errs := GetCollectedErrors();
        E := Errs.Get(1);
        T := Format(Errs.Count(), 0, 9) + '|' + E.Message + '|' + E.Title + '|' + E.DetailedMessage;
        Errs := GetCollectedErrors(true);
        exit(T);
    end;

    // Mode 1: TableId (of FU Head), FieldNo and RecordId (of a FU Row) set, so the answer shows whether TableId is derived from the
    // RecordId; 2: none of them
    [ErrorBehavior(ErrorBehavior::Collect)]
    procedure Refs(Mode: Integer): Text
    var
        EI: ErrorInfo;
        E: ErrorInfo;
        Row: Record "FU Row";
        Errs: List of [ErrorInfo];
        T: Text;
    begin
        Row."Key" := 5;
        EI.Collectible(true);
        EI.Message('fu refs');
        if Mode = 1 then begin
            EI.TableId(51000);
            EI.FieldNo(2);
            EI.RecordId(Row.RecordId);
        end;
        Error(EI);
        Errs := GetCollectedErrors();
        E := Errs.Get(1);
        T := Format(E.TableId, 0, 9) + '|' + Format(E.FieldNo, 0, 9) + '|' + Format(E.RecordId.TableNo, 0, 9);
        Errs := GetCollectedErrors(true);
        exit(T);
    end;

    // the outer scope raises one error and calls the inner scope; the answer is what the inner saw, then what the outer saw after
    // it returned. Mode 1: the inner raises one too; 2: the inner raises none; 3: the outer clears first, then the inner raises
    [ErrorBehavior(ErrorBehavior::Collect)]
    procedure Nested(Mode: Integer): Text
    var
        EI: ErrorInfo;
        Errs: List of [ErrorInfo];
        Inner: Text;
        Outer: Text;
    begin
        EI.Collectible(true);
        EI.Message('fu outer');
        Error(EI);
        if Mode = 3 then
            Errs := GetCollectedErrors(true);
        Inner := NestedInner(Mode <> 2);
        Outer := Format(GetCollectedErrors().Count(), 0, 9);
        Errs := GetCollectedErrors(true);
        exit(Inner + '|' + Outer);
    end;

    [ErrorBehavior(ErrorBehavior::Collect)]
    procedure NestedInner(Raise: Boolean): Text
    var
        EI: ErrorInfo;
        Errs: List of [ErrorInfo];
        T: Text;
    begin
        if Raise then begin
            EI.Collectible(true);
            EI.Message('fu inner');
            Error(EI);
        end;
        T := Format(GetCollectedErrors().Count(), 0, 9);
        Errs := GetCollectedErrors(true);
        exit(T);
    end;

    // Mode 1: a collectible error in a try; 2: a try that raises nothing; 3: a plain error in a try
    [ErrorBehavior(ErrorBehavior::Collect)]
    procedure TryInScope(Mode: Integer): Text
    var
        Errs: List of [ErrorInfo];
        Ok: Boolean;
        T: Text;
    begin
        ClearLastError();
        case Mode of
            1:
                Ok := TryRaiseCollectible();
            2:
                Ok := TryNothing();
            3:
                Ok := TryRaisePlain();
        end;
        T := Format(Ok, 0, 9) + '|' + Format(GetCollectedErrors().Count(), 0, 9) + '|' + GetLastErrorText();
        Errs := GetCollectedErrors(true);
        exit(T);
    end;
}

codeunit ${FU_HELPER + 1} "FU Run Collect"
{
    TableNo = "FU Row";

    trigger OnRun()
    var
        H: Codeunit "FU Helper";
    begin
        Rec.Val := CopyStr(H.CollectN(Rec."Key"), 1, 30);
    end;
}
`,
  handles: {},
  cells: FU_CELLS,
};

/**
 * PR-607: XML as a generated BC differential: the XmlDocument DOM (create, ReadFrom, WriteTo, declarations, round trips,
 * whitespace), escaping of the five XML specials and non-ASCII, XPath with and without an XmlNamespaceManager, the read
 * and write options, and XmlPort shapes io-streams does not hold (attributes, a default namespace, repeated rows,
 * specials, R1275's import with no source). Every name is invented (`XD`). Each cell answers through `V:[...]`.
 */
const XD_VARS = [
  "Doc: XmlDocument;",
  "Root: XmlElement;",
  "E: XmlElement;",
  "E2: XmlElement;",
  "A: XmlAttribute;",
  "N: XmlNode;",
  "NL: XmlNodeList;",
  "NS: XmlNamespaceManager;",
  "Decl: XmlDeclaration;",
  "RO: XmlReadOptions;",
  "WO: XmlWriteOptions;",
  "S: Text;",
  "T: Text;",
  "Ok: Boolean;",
  "C: Char;",
  "Lf: Text;",
  "Cr: Text;",
  'TB: Codeunit "Temp Blob";',
  "OS: OutStream;",
  "InS: InStream;",
];
/** Lf and Cr as one-character texts (an AL literal cannot hold a line break). */
const XD_LF = ["C := 10;", "Lf := Format(C);", "C := 13;", "Cr := Format(C);"];
/** `<r>` NL `  <a/>` NL `</r>`, with Lf. */
const XD_WS = "'<r>' + Lf + '  <a/>' + Lf + '</r>'";
/**
 * Review B2: a written text with CR dropped and LF shown as `\n`, so the answer is one line and a CR LF against LF
 * difference (host OS, Linux BC) cannot move every WriteTo cell; `Decl.LineEndings` measures that fact alone.
 */
const XD_S = "S.Replace(Cr, '').Replace(Lf, '\\n')";
/** Every cell sets Cr and Lf first; a bare `S` answer is XD_S. */
const xd = (type: string, method: string, setup: string[], answer: string): Cell =>
  dfc(type, method, "", XD_VARS, [...XD_LF, ...setup], answer === "S" ? XD_S : answer);
/** Reads `xml` into Doc (Ok says whether it parsed). */
const xdRead = (xml: string) => `Ok := XmlDocument.ReadFrom(${al(xml)}, Doc);`;
/** A document whose root element is Root. */
const XD_NEW = [
  "Doc := XmlDocument.Create();",
  "Root := XmlElement.Create('r');",
  "Doc.Add(Root);",
];
const XD_WT = "Doc.WriteTo(S);";
const XD_SPECIALS: readonly (readonly [string, string])[] = [
  ["amp", "a&b"],
  ["lt", "a<b"],
  ["gt", "a>b"],
  ["quot", 'a"b'],
  ["apos", "a'b"],
  ["ae letters", "æøå"],
  ["euro", "€5"],
];
const XD_PATHDOC = "<r><b id='1'>x</b><b id='2'>y</b><c>z</c><d><b id='3'>w</b></d></r>";
const XD_NSDOC = "<r xmlns='urn:d' xmlns:p='urn:p'><b>x</b><p:c>y</p:c></r>";
const XD_PORT_VARS = [
  'Item: Record "XD Item";',
  'TB: Codeunit "Temp Blob";',
  'H: Codeunit "XD Helper";',
  "OS: OutStream;",
  "InS: InStream;",
  "S: Text;",
  "Ok: Boolean;",
  "Doc: XmlDocument;",
  "Root: XmlElement;",
  "Decl: XmlDeclaration;",
  "RO: XmlReadOptions;",
  "C: Char;",
  "Lf: Text;",
  "Cr: Text;",
];
/** As xd: Cr and Lf set first, and a bare `S` answer is one line (CR dropped, LF shown as `\n`). */
const xdPort = (method: string, port: string, setup: string[], answer: string): Cell =>
  dfc(
    "Port",
    method,
    "",
    [`Xp: XmlPort "${port}";`, ...XD_PORT_VARS],
    [...XD_LF, ...setup],
    answer === "S" ? XD_S : answer,
  );
/** Rows of XD Item, after the table is emptied. */
const xdRows = (rows: readonly (readonly [string, string])[]): string[] => [
  "Item.DeleteAll();",
  ...rows.map(
    ([c, n]) => `Item.Init(); Item.Code := ${al(c)}; Item.Name := ${al(n)}; Item.Insert();`,
  ),
];
/**
 * Review B1: the export is read back as XML (its declared encoding and the root's InnerXml), not as text through the
 * stream's default encoding, so the answer is the XmlPort's XML, not a code page; `Port.ExportRawUtf16` keeps one raw read.
 */
const XD_EXPORT = [
  "TB.CreateOutStream(OS);",
  "Xp.SetDestination(OS);",
  "Xp.Export();",
  "TB.CreateInStream(InS);",
  // whitespace dropped explicitly, so the indentation the port writes never puts a line break in the answer
  "RO.PreserveWhitespace := false;",
  "Ok := XmlDocument.ReadFrom(InS, RO, Doc);",
  "if Doc.GetDeclaration(Decl) then S := Decl.Encoding();",
  "if Doc.GetRoot(Root) then S := S + '|' + Root.InnerXml();",
];
/** Imports `xml` through Xp after emptying the table. */
const xdImport = (xml: string): string[] => [
  "Item.DeleteAll();",
  "TB.CreateOutStream(OS);",
  `OS.WriteText(${al(xml)});`,
  "TB.CreateInStream(InS);",
  "Xp.SetSource(InS);",
  "Xp.Import();",
];
const XD_ROWS3: readonly (readonly [string, string])[] = [
  ["A1", "one"],
  ["A2", "two"],
  ["A3", "three"],
];
/** PR-638: N := the node at `path` of XD_PATHDOC (an XmlNode, the context of the cell's own XPath). */
const xdAt = (path: string): string[] => [
  xdRead(XD_PATHDOC),
  `Ok := Doc.SelectSingleNode(${al(path)}, N);`,
];
const XD_ELEM = "N.AsXmlElement().Name()";
const XD_NODE_CELLS: Cell[] = [
  xd("NodeXPath", "Relative", [...xdAt("/r/d"), "N.SelectNodes('b', NL);"], n9("NL.Count()")),
  xd(
    "NodeXPath",
    "AbsoluteFromNode",
    [...xdAt("/r/d"), "N.SelectNodes('//b', NL);"],
    n9("NL.Count()"),
  ),
  // from /r, `.//b` is 3 and a child step `b` would be 2 (the review: from /r/d both are 1)
  xd("NodeXPath", "DotDescendant", [...xdAt("/r"), "N.SelectNodes('.//b', NL);"], n9("NL.Count()")),
  xd(
    "NodeXPath",
    "ChildPosition",
    [...xdAt("/r"), "N.SelectNodes('*[position()>1]', NL);"],
    n9("NL.Count()"),
  ),
  xd(
    "NodeXPath",
    "Parent",
    [...xdAt("/r/d/b"), "Ok := N.SelectSingleNode('..', N);"],
    `${n9("Ok")} + '|' + ${XD_ELEM}`,
  ),
  xd(
    "NodeXPath",
    "Attribute",
    [...xdAt("/r/b[2]"), "Ok := N.SelectSingleNode('@id', N);"],
    `${n9("Ok")} + '|' + ${n9("N.IsXmlAttribute()")} + '|' + N.AsXmlAttribute().Value()`,
  ),
  xd(
    "NodeXPath",
    "FollowingSibling",
    [...xdAt("/r/b[1]"), "Ok := N.SelectSingleNode('following-sibling::*[1]', N);"],
    `${n9("Ok")} + '|' + N.AsXmlElement().InnerText()`,
  ),
  xd(
    "NodeXPath",
    "FromListItem",
    [
      xdRead(XD_PATHDOC),
      "Doc.SelectNodes('/r/b', NL);",
      "NL.Get(2, N);",
      "Ok := N.SelectSingleNode('@id', N);",
    ],
    `${n9("Ok")} + '|' + N.AsXmlAttribute().Value()`,
  ),
  xd(
    "NodeXPath",
    "ParentOfText",
    [...xdAt("/r/c/text()"), "Ok := N.SelectSingleNode('..', N);"],
    `${n9("Ok")} + '|' + ${XD_ELEM}`,
  ),
  xd(
    "NodeXPath",
    "ParentOfAttribute",
    [
      ...xdAt("/r/b[1]/@id"),
      "Ok := N.SelectSingleNode('..', N);",
      "if N.IsXmlElement() then begin",
      "    S := N.AsXmlElement().Name();",
      "    if N.AsXmlElement().Attributes().Get('id', A) then S += '|' + A.Value();",
      "end;",
    ],
    `${n9("Ok")} + '|' + S`,
  ),
  xd(
    "NodeXPath",
    "NoMatchKeepsNode",
    [
      ...xdAt("/r/d"),
      "Ok := N.SelectSingleNode('zz', N);",
      "if N.IsXmlElement() then S := N.AsXmlElement().Name();",
    ],
    `${n9("Ok")} + '|' + ${n9("N.IsXmlElement()")} + '|' + S`,
  ),
  xd("NodeXPath", "Invalid", [...xdAt("/r"), "Ok := N.SelectNodes('b[', NL);"], n9("Ok")),
  xd(
    "NodeXPath",
    "ChainedAsXmlNode",
    [xdRead(XD_PATHDOC), "Doc.GetRoot(Root);", "Root.AsXmlNode().SelectNodes('b', NL);"],
    n9("NL.Count()"),
  ),
  xd(
    "NodeXPath",
    "Namespace",
    [
      xdRead(XD_NSDOC),
      "NS.NameTable(Doc.NameTable());",
      "NS.AddNamespace('d', 'urn:d');",
      "Doc.GetRoot(Root);",
      "N := Root.AsXmlNode();",
      "N.SelectNodes('d:b', NS, NL);",
    ],
    n9("NL.Count()"),
  ),
  // XPath 1.0: a bare name never matches an element in the default namespace
  xd(
    "NodeXPath",
    "NamespaceNoManager",
    [xdRead(XD_NSDOC), "Doc.GetRoot(Root);", "N := Root.AsXmlNode();", "N.SelectNodes('b', NL);"],
    n9("NL.Count()"),
  ),
];
const XD_CELLS: Cell[] = [
  // the DOM: create and write
  xd("Dom", "EmptyElement", [...XD_NEW, XD_WT], "S"),
  xd(
    "Dom",
    "WithContent",
    ["Doc := XmlDocument.Create();", "Doc.Add(XmlElement.Create('r', '', 'x')); ", XD_WT],
    "S",
  ),
  xd(
    "Dom",
    "WithNamespace",
    ["Doc := XmlDocument.Create();", "Doc.Add(XmlElement.Create('r', 'urn:x')); ", XD_WT],
    "S",
  ),
  xd(
    "Dom",
    "PrefixedName",
    ["Doc := XmlDocument.Create();", "Doc.Add(XmlElement.Create('p:r', 'urn:x')); ", XD_WT],
    "S",
  ),
  xd(
    "Dom",
    "ChildOrder",
    [
      ...XD_NEW,
      "Root.Add(XmlElement.Create('a'));",
      "Root.Add(XmlElement.Create('b'));",
      "Root.AddFirst(XmlElement.Create('z'));",
      XD_WT,
    ],
    "S",
  ),
  xd(
    "Dom",
    "AddAfterSelf",
    [
      ...XD_NEW,
      "E := XmlElement.Create('a');",
      "Root.Add(E);",
      "E.AddAfterSelf(XmlElement.Create('b'));",
      "E.AddBeforeSelf(XmlElement.Create('c'));",
      XD_WT,
    ],
    "S",
  ),
  xd(
    "Dom",
    "RemoveChild",
    [
      ...XD_NEW,
      "E := XmlElement.Create('a');",
      "Root.Add(E);",
      "Root.Add(XmlElement.Create('b'));",
      "E.Remove();",
      XD_WT,
    ],
    "S",
  ),
  xd(
    "Dom",
    "ReplaceWith",
    [
      ...XD_NEW,
      "E := XmlElement.Create('a');",
      "Root.Add(E);",
      "E.ReplaceWith(XmlElement.Create('b'));",
      XD_WT,
    ],
    "S",
  ),
  xd(
    "Dom",
    "SetAttribute",
    [...XD_NEW, "Root.SetAttribute('k', 'v');", "Root.SetAttribute('a', '1');", XD_WT],
    "S",
  ),
  xd(
    "Dom",
    "SetAttributeAgain",
    [...XD_NEW, "Root.SetAttribute('k', 'v');", "Root.SetAttribute('k', 'w');", XD_WT],
    "S",
  ),
  xd(
    "Dom",
    "RemoveAttribute",
    [
      ...XD_NEW,
      "Root.SetAttribute('k', 'v');",
      "Root.SetAttribute('m', 'n');",
      "Root.RemoveAttribute('k');",
      XD_WT,
    ],
    "S",
  ),
  xd(
    "Dom",
    "AttributeCount",
    [...XD_NEW, "Root.SetAttribute('k', 'v');", "Root.SetAttribute('m', 'n');"],
    n9("Root.Attributes().Count()"),
  ),
  xd(
    "Dom",
    "AttributeGet",
    [
      ...XD_NEW,
      "Root.SetAttribute('k', 'v');",
      "Ok := Root.Attributes().Get('k', A);",
      "if Ok then S := A.Value();",
    ],
    `${n9("Ok")} + '|' + S`,
  ),
  xd("Dom", "AttributeGetMissing", [...XD_NEW, "Ok := Root.Attributes().Get('zz', A);"], n9("Ok")),
  xd(
    "Dom",
    "NamespacedAttribute",
    [...XD_NEW, "Root.SetAttribute('k', 'urn:a', 'v');", XD_WT],
    "S",
  ),
  xd(
    "Dom",
    "Text",
    [
      ...XD_NEW,
      "Root.Add(XmlText.Create('t'));",
      "Root.Add(XmlElement.Create('e'));",
      "Root.Add(XmlText.Create('u'));",
      XD_WT,
    ],
    "S",
  ),
  xd("Dom", "CData", [...XD_NEW, "Root.Add(XmlCData.Create('a<b&c'));", XD_WT], "S"),
  xd(
    "Dom",
    "CDataInnerText",
    [...XD_NEW, "Root.Add(XmlCData.Create('a<b&c'));"],
    "Root.InnerText()",
  ),
  xd("Dom", "Comment", [...XD_NEW, "Root.Add(XmlComment.Create(' c '));", XD_WT], "S"),
  xd(
    "Dom",
    "ProcessingInstruction",
    [...XD_NEW, "Root.Add(XmlProcessingInstruction.Create('pi', 'x=1'));", XD_WT],
    "S",
  ),
  xd(
    "Dom",
    "InnerTextNested",
    [xdRead("<r>a<b>b<c>c</c></b>d</r>"), "Doc.GetRoot(Root);"],
    "Root.InnerText()",
  ),
  xd(
    "Dom",
    "InnerXml",
    [xdRead("<r>a<b k='1'>b</b>&amp;</r>"), "Doc.GetRoot(Root);"],
    "Root.InnerXml()",
  ),
  xd(
    "Dom",
    "ChildElementsCount",
    [xdRead("<r>t<a/><b/>u<c/></r>"), "Doc.GetRoot(Root);"],
    n9("Root.GetChildElements().Count()"),
  ),
  xd(
    "Dom",
    "ChildNodesCount",
    [xdRead("<r>t<a/><b/>u<c/></r>"), "Doc.GetRoot(Root);"],
    n9("Root.GetChildNodes().Count()"),
  ),
  xd(
    "Dom",
    "DescendantsByName",
    [xdRead(XD_PATHDOC), "Doc.GetRoot(Root);"],
    n9("Root.GetDescendantElements('b').Count()"),
  ),
  xd(
    "Dom",
    "NameParts",
    [xdRead("<p:r xmlns:p='urn:p'/>"), "Doc.GetRoot(Root);"],
    "Root.Name() + '|' + Root.LocalName() + '|' + Root.NamespaceUri()",
  ),
  xd("Dom", "RootParent", [...XD_NEW], n9("Root.GetParent(E)")),
  xd(
    "Dom",
    "IsEmptyAfterRemove",
    [...XD_NEW, "E := XmlElement.Create('a');", "Root.Add(E);", "E.Remove();"],
    n9("Root.IsEmpty()"),
  ),
  xd(
    "Dom",
    "TextNodeAsElement",
    [
      xdRead("<r>t</r>"),
      "Doc.GetRoot(Root);",
      "Root.GetChildNodes().Get(1, N);",
      "E := N.AsXmlElement();",
    ],
    "E.Name()",
  ),
  xd("Dom", "NameWithSpace", ["E := XmlElement.Create('a b');"], "E.Name()"),
  xd(
    "Dom",
    "EmptyContentElement",
    ["Doc := XmlDocument.Create();", "Doc.Add(XmlElement.Create('r', '', ''));", XD_WT],
    "S",
  ),
  // declarations
  xd(
    "Decl",
    "Utf8Standalone",
    [
      ...XD_NEW,
      "Decl := XmlDeclaration.Create('1.0', 'UTF-8', 'yes');",
      "Doc.SetDeclaration(Decl);",
      XD_WT,
    ],
    "S",
  ),
  xd(
    "Decl",
    "Utf16",
    [
      ...XD_NEW,
      "Decl := XmlDeclaration.Create('1.0', 'UTF-16', '');",
      "Doc.SetDeclaration(Decl);",
      XD_WT,
    ],
    "S",
  ),
  xd("Decl", "None", [...XD_NEW, XD_WT], "S"),
  xd(
    "Decl",
    "ReadBack",
    [xdRead("<?xml version='1.0' encoding='ISO-8859-1'?><r/>"), "Ok := Doc.GetDeclaration(Decl);"],
    `${n9("Ok")} + '|' + Decl.Version() + '|' + Decl.Encoding() + '|' + Decl.Standalone()`,
  ),
  xd("Decl", "ReadBackNone", [xdRead("<r/>"), "Ok := Doc.GetDeclaration(Decl);"], n9("Ok")),
  xd(
    "Decl",
    "RoundTrip",
    [xdRead("<?xml version='1.0' encoding='utf-8' standalone='no'?><r/>"), XD_WT],
    "S",
  ),
  // ReadFrom and round trips
  xd("Read", "RoundTripAttributes", [xdRead("<r b='2' a='1'><c/></r>"), XD_WT], "S"),
  xd("Read", "RoundTripSelfClosing", [xdRead("<r><a></a><b/></r>"), XD_WT], "S"),
  xd("Read", "Invalid", [xdRead("<r><a></r>")], n9("Ok")),
  xd("Read", "Empty", [xdRead("")], n9("Ok")),
  xd("Read", "TwoRoots", [xdRead("<a/><b/>")], n9("Ok")),
  xd("Read", "Comment", [xdRead("<!-- c --><r><!--d--></r>"), XD_WT], "S"),
  xd("Read", "Doctype", [xdRead("<!DOCTYPE r><r/>"), XD_WT], `${n9("Ok")} + '|' + S`),
  xd(
    "Read",
    "CharReference",
    [xdRead("<r>&#65;&#x42;&lt;</r>"), "Doc.GetRoot(Root);"],
    "Root.InnerText()",
  ),
  xd(
    "Read",
    "AttributeEntity",
    [xdRead("<r k='a&amp;b&quot;c'/>"), "Doc.GetRoot(Root);", "Root.Attributes().Get('k', A);"],
    "A.Value()",
  ),
  xd(
    "Read",
    "CrLfInText",
    [
      ...XD_LF,
      "Ok := XmlDocument.ReadFrom('<r>a' + Cr + Lf + 'b</r>', Doc);",
      "Doc.GetRoot(Root);",
    ],
    n9("StrLen(Root.InnerText())"),
  ),
  xd(
    "Read",
    "WhitespaceDefault",
    [...XD_LF, `Ok := XmlDocument.ReadFrom(${XD_WS}, Doc);`, "Doc.GetRoot(Root);"],
    n9("Root.GetChildNodes().Count()"),
  ),
  xd(
    "Read",
    "WhitespaceDefaultWrite",
    [...XD_LF, `Ok := XmlDocument.ReadFrom(${XD_WS}, Doc);`, XD_WT],
    n9("StrLen(S)"),
  ),
  // read and write options
  xd(
    "Opts",
    "ReadPreserveWhitespace",
    [
      ...XD_LF,
      "RO.PreserveWhitespace := true;",
      `Ok := XmlDocument.ReadFrom(${XD_WS}, RO, Doc);`,
      "Doc.GetRoot(Root);",
    ],
    n9("Root.GetChildNodes().Count()"),
  ),
  xd(
    "Opts",
    "ReadDropWhitespace",
    [
      ...XD_LF,
      "RO.PreserveWhitespace := false;",
      `Ok := XmlDocument.ReadFrom(${XD_WS}, RO, Doc);`,
      "Doc.GetRoot(Root);",
    ],
    n9("Root.GetChildNodes().Count()"),
  ),
  xd(
    "Opts",
    "WritePreserveWhitespace",
    [
      ...XD_LF,
      "RO.PreserveWhitespace := true;",
      `Ok := XmlDocument.ReadFrom(${XD_WS}, RO, Doc);`,
      "WO.PreserveWhitespace := true;",
      "Doc.WriteTo(WO, S);",
    ],
    n9("StrLen(S)"),
  ),
  xd(
    "Opts",
    "WriteDropWhitespace",
    [
      ...XD_LF,
      "RO.PreserveWhitespace := true;",
      `Ok := XmlDocument.ReadFrom(${XD_WS}, RO, Doc);`,
      "WO.PreserveWhitespace := false;",
      "Doc.WriteTo(WO, S);",
    ],
    n9("StrLen(S)"),
  ),
  xd(
    "Opts",
    "WriteBuiltPreserveFalse",
    [
      ...XD_NEW,
      "Root.Add(XmlElement.Create('a'));",
      "Root.Add(XmlElement.Create('b'));",
      "WO.PreserveWhitespace := false;",
      "Doc.WriteTo(WO, S);",
    ],
    "S",
  ),
  // escaping (review B2: the element is written alone, so no declaration or indentation can move these cells)
  ...XD_SPECIALS.map(([label, v]) =>
    xd(
      "Escape",
      `Text ${label}`,
      [`Root := XmlElement.Create('r', '', ${al(v)});`, "Root.WriteTo(S);"],
      "S",
    ),
  ),
  ...XD_SPECIALS.map(([label, v]) =>
    xd(
      "Escape",
      `Attribute ${label}`,
      ["Root := XmlElement.Create('r');", `Root.SetAttribute('k', ${al(v)});`, "Root.WriteTo(S);"],
      "S",
    ),
  ),
  ...XD_SPECIALS.map(([label, v]) =>
    xd(
      "Escape",
      `InnerText back ${label}`,
      [
        "Doc := XmlDocument.Create();",
        `Doc.Add(XmlElement.Create('r', '', ${al(v)}));`,
        XD_WT,
        "Ok := XmlDocument.ReadFrom(S, Doc);",
        "Doc.GetRoot(Root);",
      ],
      `${n9("Ok")} + '|' + Root.InnerText()`,
    ),
  ),
  xd("Escape", "NonAsciiName", ["Root := XmlElement.Create('æble');", "Root.WriteTo(S);"], "S"),
  xd(
    "Escape",
    "ControlChar",
    [
      "C := 1;",
      "T := 'a' + Format(C) + 'b';",
      "Root := XmlElement.Create('r', '', T);",
      "Root.WriteTo(S);",
    ],
    // review S2: the length, and the U+0001 shown as ^A, so the raw character never travels in the answer
    `${n9("StrLen(S)")} + '|' + S.Replace(Format(C), '^A')`,
  ),
  // XPath
  xd(
    "XPath",
    "SelectNodesCount",
    [xdRead(XD_PATHDOC), "Doc.SelectNodes('//b', NL);"],
    n9("NL.Count()"),
  ),
  xd(
    "XPath",
    "ChildOnlyCount",
    [xdRead(XD_PATHDOC), "Doc.SelectNodes('/r/b', NL);"],
    n9("NL.Count()"),
  ),
  xd(
    "XPath",
    "Position",
    [
      xdRead(XD_PATHDOC),
      "Ok := Doc.SelectSingleNode('/r/b[2]', N);",
      "if Ok then S := N.AsXmlElement().InnerText();",
    ],
    `${n9("Ok")} + '|' + S`,
  ),
  xd(
    "XPath",
    "Last",
    [
      xdRead(XD_PATHDOC),
      "Ok := Doc.SelectSingleNode('/r/b[last()]', N);",
      "if Ok then S := N.AsXmlElement().InnerText();",
    ],
    `${n9("Ok")} + '|' + S`,
  ),
  xd(
    "XPath",
    "AttributePredicate",
    [
      xdRead(XD_PATHDOC),
      "Ok := Doc.SelectSingleNode('//b[@id=''3'']', N);",
      "if Ok then S := N.AsXmlElement().InnerText();",
    ],
    `${n9("Ok")} + '|' + S`,
  ),
  xd(
    "XPath",
    "AttributeNode",
    [xdRead(XD_PATHDOC), "Ok := Doc.SelectSingleNode('/r/b[1]/@id', N);"],
    `${n9("Ok")} + '|' + ${n9("N.IsXmlAttribute()")}`,
  ),
  xd(
    "XPath",
    "TextNode",
    [xdRead(XD_PATHDOC), "Ok := Doc.SelectSingleNode('/r/c/text()', N);"],
    `${n9("Ok")} + '|' + ${n9("N.IsXmlText()")}`,
  ),
  xd("XPath", "Union", [xdRead(XD_PATHDOC), "Doc.SelectNodes('//b|//c', NL);"], n9("NL.Count()")),
  xd("XPath", "NoMatch", [xdRead(XD_PATHDOC), "Ok := Doc.SelectSingleNode('/r/zz', N);"], n9("Ok")),
  xd(
    "XPath",
    "RelativeFromElement",
    [xdRead(XD_PATHDOC), "Doc.GetRoot(Root);", "Root.SelectNodes('d/b', NL);"],
    n9("NL.Count()"),
  ),
  xd("XPath", "Invalid", [xdRead(XD_PATHDOC), "Ok := Doc.SelectNodes('//b[', NL);"], n9("Ok")),
  xd(
    "XPath",
    "ListGetPastEnd",
    [xdRead(XD_PATHDOC), "Doc.SelectNodes('//c', NL);", "NL.Get(2, N);"],
    n9("N.IsXmlElement()"),
  ),
  xd(
    "XPath",
    "ListOrder",
    [
      xdRead(XD_PATHDOC),
      "Doc.SelectNodes('//b', NL);",
      "foreach N in NL do S += N.AsXmlElement().InnerText();",
    ],
    "S",
  ),
  // namespaces
  xd("Ns", "DefaultNoManager", [xdRead(XD_NSDOC), "Doc.SelectNodes('//b', NL);"], n9("NL.Count()")),
  xd(
    "Ns",
    "DefaultMapped",
    [
      xdRead(XD_NSDOC),
      "NS.NameTable(Doc.NameTable());",
      "NS.AddNamespace('d', 'urn:d');",
      "Doc.SelectNodes('//d:b', NS, NL);",
    ],
    n9("NL.Count()"),
  ),
  xd(
    "Ns",
    "PrefixMapped",
    [
      xdRead(XD_NSDOC),
      "NS.NameTable(Doc.NameTable());",
      "NS.AddNamespace('q', 'urn:p');",
      "Doc.SelectNodes('//q:c', NS, NL);",
    ],
    n9("NL.Count()"),
  ),
  xd(
    "Ns",
    "PrefixUnmapped",
    [xdRead(XD_NSDOC), "Ok := Doc.SelectNodes('//p:c', NL);"],
    `${n9("Ok")} + '|' + ${n9("NL.Count()")}`,
  ),
  xd(
    "Ns",
    "LocalNameFunction",
    [xdRead(XD_NSDOC), "Doc.SelectNodes('//*[local-name()=''b'']', NL);"],
    n9("NL.Count()"),
  ),
  xd(
    "Ns",
    "HasNamespace",
    ["NS.AddNamespace('q', 'urn:q');"],
    `${n9("NS.HasNamespace('q')")} + '|' + ${n9("NS.HasNamespace('zz')")}`,
  ),
  xd(
    "Ns",
    "LookupNamespace",
    ["NS.AddNamespace('q', 'urn:q');", "Ok := NS.LookupNamespace('q', S);"],
    `${n9("Ok")} + '|' + S`,
  ),
  xd(
    "Ns",
    "LookupPrefix",
    ["NS.AddNamespace('q', 'urn:q');", "Ok := NS.LookupPrefix('urn:q', S);"],
    `${n9("Ok")} + '|' + S`,
  ),
  xd(
    "Ns",
    "ChildInheritsDefault",
    [xdRead(XD_NSDOC), "Doc.GetRoot(Root);", "Root.GetChildElements().Get(1, N);"],
    "N.AsXmlElement().NamespaceUri()",
  ),
  xd(
    "Ns",
    "BuiltChildNamespace",
    [
      "Root := XmlElement.Create('r', 'urn:d');",
      "Root.Add(XmlElement.Create('b', 'urn:d'));",
      "Root.Add(XmlElement.Create('c'));",
      "Root.WriteTo(S);",
    ],
    "S",
  ),
  xd(
    "Ns",
    "XmlnsAttribute",
    [
      "Root := XmlElement.Create('r');",
      "Root.Add(XmlAttribute.CreateNamespaceDeclaration('p', 'urn:p'));",
      "Root.Add(XmlElement.Create('c', 'urn:p'));",
      "Root.WriteTo(S);",
    ],
    "S",
  ),
  // review B2: the line-ending fact alone (how many CRs WriteTo puts in an indented document)
  xd(
    "Decl",
    "LineEndings",
    [...XD_NEW, "Root.Add(XmlElement.Create('a'));", XD_WT],
    `${n9("StrLen(S) - StrLen(S.Replace(Cr, ''))")} + '|' + ${n9("StrLen(S) - StrLen(S.Replace(Lf, ''))")}`,
  ),
  // review S1: the stream path E-Documents uses: WriteTo(OutStream), then ReadFrom(InStream)
  ...(
    [
      ["StreamUtf8", "UTF-8"],
      ["StreamUtf16", "UTF-16"],
    ] as const
  ).map(([m, enc]) =>
    xd(
      "Read",
      m,
      [
        ...XD_NEW,
        `Doc.SetDeclaration(XmlDeclaration.Create('1.0', '${enc}', ''));`,
        "Root.Add(XmlElement.Create('a', '', 'æ€'));",
        "TB.CreateOutStream(OS);",
        "Doc.WriteTo(OS);",
        "TB.CreateInStream(InS);",
        "Ok := XmlDocument.ReadFrom(InS, Doc);",
        "Doc.GetRoot(Root);",
      ],
      `${n9("TB.Length()")} + '|' + ${n9("Ok")} + '|' + Root.InnerText()`,
    ),
  ),
  // review S1: xml:space="preserve" read with the default options
  xd(
    "Read",
    "XmlSpacePreserve",
    [
      ...XD_LF,
      `Ok := XmlDocument.ReadFrom('<r xml:space=''preserve''>' + Lf + '  <a/>' + Lf + '</r>', Doc);`,
      "Doc.GetRoot(Root);",
    ],
    n9("Root.GetChildNodes().Count()"),
  ),
  // review S1: a relative XPath from an element, with the default namespace mapped
  xd(
    "Ns",
    "RelativeMapped",
    [
      xdRead(XD_NSDOC),
      "NS.NameTable(Doc.NameTable());",
      "NS.AddNamespace('d', 'urn:d');",
      "Doc.GetRoot(Root);",
      "Ok := Root.SelectSingleNode('d:b', NS, N);",
      "if Ok then S := N.AsXmlElement().InnerText();",
    ],
    `${n9("Ok")} + '|' + S`,
  ),
  // XmlPort shapes io-streams does not hold
  xdPort(
    "ExportAttribute",
    "XD Items Attr",
    [
      ...xdRows([
        ["A1", "one"],
        ["A2", "two"],
      ]),
      ...XD_EXPORT,
    ],
    "S",
  ),
  xdPort("ExportNamespace", "XD Items Ns", [...xdRows([["A1", "one"]]), ...XD_EXPORT], "S"),
  xdPort("ExportRepeated", "XD Items Plain", [...xdRows(XD_ROWS3), ...XD_EXPORT], "S"),
  xdPort(
    "ExportSpecials",
    "XD Items Plain",
    [...xdRows([["A1", `a&b<c>"d'e æ€`]]), ...XD_EXPORT],
    "S",
  ),
  // an empty table still exports one empty Item element (MinOccurs defaults to Once): measured as it is
  xdPort("ExportEmptyTable", "XD Items Plain", ["Item.DeleteAll();", ...XD_EXPORT], "S"),
  // review B1: the one raw read, with the encoding named
  xdPort(
    "ExportRawUtf16",
    "XD Items Plain",
    [
      ...xdRows([["A1", "one"]]),
      "TB.CreateOutStream(OS);",
      "Xp.SetDestination(OS);",
      "Xp.Export();",
      "TB.CreateInStream(InS, TextEncoding::UTF16);",
      "S := H.ReadAll(InS);",
    ],
    "S",
  ),
  // review S1: the UTF-8 XmlPort (E-Documents' shape), read raw as UTF-8
  xdPort(
    "ExportUtf8Raw",
    "XD Items Utf8",
    [
      ...xdRows([["A1", "æ€"]]),
      "TB.CreateOutStream(OS);",
      "Xp.SetDestination(OS);",
      "Xp.Export();",
      "TB.CreateInStream(InS, TextEncoding::UTF8);",
      "S := H.ReadAll(InS);",
    ],
    "S",
  ),
  // review S1: export then import of that export, on the attribute port
  xdPort(
    "ExportImportRoundTrip",
    "XD Items Attr",
    [
      ...xdRows([
        ["R1", "a&b"],
        ["R2", "æ"],
      ]),
      "TB.CreateOutStream(OS);",
      "Xp.SetDestination(OS);",
      "Xp.Export();",
      "Item.DeleteAll();",
      "TB.CreateInStream(InS);",
      'Xmlport.Import(Xmlport::"XD Items Attr", InS);',
      "if Item.FindLast() then S := Item.Code + '|' + Item.Name;",
    ],
    `${n9("Item.Count()")} + '|' + S`,
  ),
  xdPort(
    "ImportRepeated",
    "XD Items Plain",
    xdImport(
      "<Items><Item><Code>B1</Code><Name>x</Name></Item><Item><Code>B2</Code><Name>y</Name></Item><Item><Code>B3</Code><Name>z</Name></Item></Items>",
    ),
    n9("Item.Count()"),
  ),
  xdPort(
    "ImportAttribute",
    "XD Items Attr",
    [...xdImport("<Items><Item Code='C1'><Name>n1</Name></Item></Items>"), "Item.FindFirst();"],
    "Item.Code + '|' + Item.Name",
  ),
  xdPort(
    "ImportEntities",
    "XD Items Plain",
    [
      ...xdImport("<Items><Item><Code>D1</Code><Name>a&amp;b&lt;c&#233;</Name></Item></Items>"),
      "Item.FindFirst();",
    ],
    "Item.Name",
  ),
  xdPort(
    "ImportNamespaceMatch",
    "XD Items Ns",
    xdImport("<Items xmlns='urn:xd'><Item><Code>E1</Code><Name>n</Name></Item></Items>"),
    n9("Item.Count()"),
  ),
  xdPort(
    "ImportNamespaceMissing",
    "XD Items Ns",
    xdImport("<Items><Item><Code>E2</Code><Name>n</Name></Item></Items>"),
    n9("Item.Count()"),
  ),
  xdPort(
    "ImportUnknownElement",
    "XD Items Plain",
    xdImport("<Items><Item><Code>F1</Code><Zz>q</Zz></Item></Items>"),
    n9("Item.Count()"),
  ),
  xdPort(
    "ImportCodeTooLong",
    "XD Items Plain",
    xdImport("<Items><Item><Code>ABCDEFGHIJKLMNOPQRSTUVWXYZ</Code><Name>n</Name></Item></Items>"),
    n9("Item.Count()"),
  ),
  // R1275: an import whose stream was never created, and #8024's import with no SetSource
  xdPort(
    "ImportStreamNotCreated",
    "XD Items Plain",
    ["Item.DeleteAll();", 'Ok := Xmlport.Import(Xmlport::"XD Items Plain", InS);'],
    n9("Ok"),
  ),
  xdPort(
    "ImportNoSource",
    "XD Items Plain",
    ["Item.DeleteAll();", "Xp.Import();"],
    n9("Item.Count()"),
  ),
  // PR-608 (R1303): appended, so every earlier cell keeps its codeunit id and PR-607's BC rows still join.
  // The stream round trip again, without the empty standalone StreamUtf8 carried: standalone 'yes', and no declaration.
  ...(
    [
      ["StreamUtf8Standalone", "Doc.SetDeclaration(XmlDeclaration.Create('1.0', 'UTF-8', 'yes'));"],
      ["StreamNoDeclaration", ""],
    ] as const
  ).map(([m, decl]) =>
    xd(
      "Read",
      m,
      [
        ...XD_NEW,
        ...(decl === "" ? [] : [decl]),
        "Root.Add(XmlElement.Create('a', '', 'æ€'));",
        "TB.CreateOutStream(OS);",
        "Doc.WriteTo(OS);",
        "TB.CreateInStream(InS);",
        "Ok := XmlDocument.ReadFrom(InS, Doc);",
        "if Doc.GetRoot(Root) then S := Root.InnerText();",
      ],
      // the indentation WriteTo wrote comes back as text, so the InnerText is one line only after XD_S
      `${n9("TB.Length()")} + '|' + ${n9("Ok")} + '|' + ${XD_S}`,
    ),
  ),
  // A prefixed namespace in an XmlPort: export, and import of a prefixed document.
  xdPort(
    "ExportPrefixedNamespace",
    "XD Items Prefixed",
    [...xdRows([["P1", "one"]]), ...XD_EXPORT],
    "S",
  ),
  xdPort(
    "ImportPrefixedNamespace",
    "XD Items Prefixed",
    [
      ...xdImport(
        "<p:Items xmlns:p='urn:xp'><p:Item><p:Code>Q1</p:Code><p:Name>n</p:Name></p:Item></p:Items>",
      ),
      "if Item.FindFirst() then S := Item.Code + '|' + Item.Name;",
    ],
    `${n9("Item.Count()")} + '|' + S`,
  ),
  // PR-638: appended (so every cell above keeps its codeunit id). XPath from an XmlNode as the context, as DO calls
  // it (PR-637's census: XmlNode.SelectSingleNode/SelectNodes and a chained AsXmlNode had no cell)
  ...XD_NODE_CELLS,
];
// BASE_ID is declared after FAMILIES, so the literal, as IO_HELPER does
const XD_HELPER = 51000 + 1 + XD_CELLS.length;
export const XML_DOM: Family = {
  name: "xml-dom",
  // PR-607 then PR-608: measured on bc1 (Linux BC) 2026-12-02: 120 of 127 equal; no culture cell
  // PR-638: 15 NodeXPath cells appended, measured on bc1 2026-12-03 (the 127 keep PR-608's BC rows, same build): 134 of
  // 142 equal on edge-39aee3ead; PR-608's 7 differences unchanged, and NodeXPath.ParentOfAttribute new (#10153)
  bcMeasured: { ...BC1_LINUX, task: "PR-638" },
  issue: "",
  known: [],
  testPermissions: "Disabled",
  extraIds: 1,
  dependencies: [
    {
      id: "63ca2fa4-4f03-4f2b-a480-172fef340d3f",
      name: "System Application",
      publisher: "Microsoft",
      version: "28.0.0.0",
    },
  ],
  support: `table 51000 "XD Item"
{
    fields
    {
        field(1; Code; Code[20]) { }
        field(2; Name; Text[50]) { }
    }
    keys { key(PK; Code) { Clustered = true; } }
}

xmlport 51000 "XD Items Attr"
{
    Format = Xml;
    Direction = Both;
    schema
    {
        textelement(Items)
        {
            tableelement(Item; "XD Item")
            {
                fieldattribute(Code; Item.Code) { }
                fieldelement(Name; Item.Name) { }
            }
        }
    }
}

xmlport 51001 "XD Items Ns"
{
    Format = Xml;
    Direction = Both;
    DefaultNamespace = 'urn:xd';
    UseDefaultNamespace = true;
    schema
    {
        textelement(Items)
        {
            tableelement(Item; "XD Item")
            {
                fieldelement(Code; Item.Code) { }
                fieldelement(Name; Item.Name) { }
            }
        }
    }
}

xmlport 51004 "XD Items Prefixed"
{
    Format = Xml;
    Direction = Both;
    Namespaces = p = 'urn:xp';
    schema
    {
        textelement(Items)
        {
            NamespacePrefix = 'p';
            tableelement(Item; "XD Item")
            {
                NamespacePrefix = 'p';
                fieldelement(Code; Item.Code) { NamespacePrefix = 'p'; }
                fieldelement(Name; Item.Name) { NamespacePrefix = 'p'; }
            }
        }
    }
}

xmlport 51003 "XD Items Utf8"
{
    Format = Xml;
    Direction = Both;
    Encoding = UTF8;
    schema
    {
        textelement(Items)
        {
            tableelement(Item; "XD Item")
            {
                fieldelement(Code; Item.Code) { }
                fieldelement(Name; Item.Name) { }
            }
        }
    }
}

xmlport 51002 "XD Items Plain"
{
    Format = Xml;
    Direction = Both;
    schema
    {
        textelement(Items)
        {
            tableelement(Item; "XD Item")
            {
                fieldelement(Code; Item.Code) { }
                fieldelement(Name; Item.Name) { }
            }
        }
    }
}

codeunit ${XD_HELPER} "XD Helper"
{
    /// Every line to the end, each followed by '|'.
    procedure ReadAll(var InS: InStream): Text
    var
        Line: Text;
        Result: Text;
    begin
        while not InS.EOS do begin
            InS.ReadText(Line);
            Result += Line + '|';
        end;
        exit(Result);
    end;
}
`,
  handles: {},
  cells: XD_CELLS,
};

/**
 * PR-609: hashing and HMAC (System Application's Cryptography Management), Guid, RecordId and Variant formatting as a
 * generated BC differential. Every name is invented (`GH`). Each cell answers through `V:[...]`; numbers, Booleans and
 * Variant formats in format 9, so no answer depends on the session's culture except the code-page stream cells,
 * which are marked `locale` (Linux BC's code-page data, PR-417).
 */
const GH_VARS = [
  'CM: Codeunit "Cryptography Management";',
  "HAT: Option MD5,SHA1,SHA256,SHA384,SHA512;",
  "HMAC: Option HMACMD5,HMACSHA1,HMACSHA256,HMACSHA384,HMACSHA512;",
  'TB: Codeunit "Temp Blob";',
  "OS: OutStream;",
  "InS: InStream;",
  "S: Text;",
  "T: Text;",
  "Ok: Boolean;",
  "G: Guid;",
  "G2: Guid;",
  'Row: Record "GH Row";',
  'Two: Record "GH Two";',
  "RId: RecordId;",
  "RecRef: RecordRef;",
  "V: Variant;",
  // review S1: the keyed (HMAC) overloads used here take the text as Text and the key as SecretText, and return Text
  "SKey: SecretText;",
  "Ch: Char;",
  "DT: DateTime;",
  "By: Byte;",
  "L: List of [Integer];",
  "JO: JsonObject;",
  'Pg: Enum "GH Kind";',
];
/** Review S2: every cell starts from empty tables, so no insert depends on an earlier test's rollback. */
const GH_CLEAN = ["Row.DeleteAll();", "Two.DeleteAll();"];
const gh = (type: string, method: string, setup: string[], answer: string, locale = false): Cell =>
  dfc(type, method, "", GH_VARS, [...GH_CLEAN, ...setup], answer, locale ? "locale" : undefined);
const GH_ALGOS = ["MD5", "SHA1", "SHA256", "SHA384", "SHA512"] as const;
const GH_INPUTS: readonly (readonly [string, string])[] = [
  ["abc", "'abc'"],
  ["empty", "''"],
  ["ae letters", "'æøå€'"],
  ["long", "PadStr('', 1000, 'x')"],
];
/** A fixed Guid, read through Evaluate so every cell starts from the same value. */
const GH_GUID = "Evaluate(G, '{6B1F3C2E-8D4A-4F6B-9A1E-91550C0DE001}');";
/** Each Variant test, as a flag, then the Variant's format 9. */
const GH_VARIANT_FLAGS = [
  "IsInteger",
  "IsBigInteger",
  "IsDecimal",
  "IsText",
  "IsCode",
  "IsBoolean",
  "IsDate",
  "IsTime",
  "IsDateTime",
  "IsChar",
  "IsOption",
  "IsGuid",
  "IsRecordId",
  "IsRecord",
  "IsRecordRef",
  "IsDuration",
  // review: the flags of the kinds the first 16 did not hold
  "IsByte",
  "IsList",
  "IsJsonObject",
];
const GH_VARIANT_ANSWER = `${GH_VARIANT_FLAGS.map((f) => `Format(V.${f}(), 0, 2)`).join(" + ")} + '|' + Format(V, 0, 9)`;
const GH_CELLS: Cell[] = [
  // GenerateHash (hex) and GenerateHashAsBase64String, every algorithm
  ...GH_ALGOS.flatMap((a) =>
    GH_INPUTS.map(([label, text]) =>
      gh("Hash", `${a} ${label}`, [`HAT := HAT::${a};`], `CM.GenerateHash(${text}, HAT)`),
    ),
  ),
  ...GH_ALGOS.flatMap((a) =>
    GH_INPUTS.slice(0, 3).map(([label, text]) =>
      gh(
        "HashBase64",
        `${a} ${label}`,
        [`HAT := HAT::${a};`],
        `CM.GenerateHashAsBase64String(${text}, HAT)`,
      ),
    ),
  ),
  // HMAC (review S1: the Text-input overloads cloud code uses): a key and a non-ASCII key per algorithm; the
  // empty key once (review S3: the System App returns '' before any cryptography for every algorithm); the Base64 form
  ...GH_ALGOS.flatMap((a) =>
    (
      [
        ["key", "'k3y'"],
        ["ae key", "'æk'"],
      ] as const
    ).map(([label, key]) =>
      gh(
        "Hmac",
        `${a} ${label}`,
        [`HMAC := HMAC::HMAC${a};`, `SKey := SecretStrSubstNo(${key});`],
        "CM.GenerateHash('abc', SKey, HMAC)",
      ),
    ),
  ),
  gh(
    "Hmac",
    "SHA256 empty key",
    ["HMAC := HMAC::HMACSHA256;", "SKey := SecretStrSubstNo('');"],
    "CM.GenerateHash('abc', SKey, HMAC)",
  ),
  ...GH_ALGOS.map((a) =>
    gh(
      "HmacBase64",
      a,
      [`HMAC := HMAC::HMAC${a};`, "SKey := SecretStrSubstNo('k3y');"],
      "CM.GenerateHashAsBase64String('abc', SKey, HMAC)",
    ),
  ),
  gh(
    "Hmac",
    "ae text",
    ["HMAC := HMAC::HMACSHA256;", "SKey := SecretStrSubstNo('k3y');"],
    "CM.GenerateHash('æøå€', SKey, HMAC)",
  ),
  // review: the Base64-keyed hashes, a valid Base64 key and an invalid one (Convert.FromBase64String raises)
  ...(
    [
      ["valid key", "'azN5'"],
      ["invalid key", "'not base64!'"],
    ] as const
  ).flatMap(([label, key]) => [
    gh(
      "Base64Keyed",
      `Hex ${label}`,
      ["HMAC := HMAC::HMACSHA256;", `SKey := SecretStrSubstNo(${key});`],
      "CM.GenerateBase64KeyedHash('abc', SKey, HMAC)",
    ),
    gh(
      "Base64Keyed",
      `Base64 ${label}`,
      ["HMAC := HMAC::HMACSHA256;", `SKey := SecretStrSubstNo(${key});`],
      "CM.GenerateBase64KeyedHashAsBase64String('abc', SKey, HMAC)",
    ),
  ]),
  // hashing from an InStream, the text written in each encoding. Review S4: Windows and MSDos are Linux BC's code-page
  // data (`locale`): a difference there is never filed upstream unless Windows BC gives the same answer (PR-417).
  ...(["UTF8", "UTF16", "Windows", "MSDos"] as const).map((enc) =>
    gh(
      "HashStream",
      enc,
      [
        "HAT := HAT::SHA256;",
        `TB.CreateOutStream(OS, TextEncoding::${enc});`,
        "OS.WriteText('æøå');",
        "TB.CreateInStream(InS);",
      ],
      "CM.GenerateHash(InS, HAT)",
      enc === "Windows" || enc === "MSDos",
    ),
  ),
  gh(
    "HashStream",
    "empty",
    ["HAT := HAT::SHA256;", "TB.CreateOutStream(OS);", "TB.CreateInStream(InS);"],
    "CM.GenerateHash(InS, HAT)",
  ),
  gh(
    "HashStream",
    "ascii UTF8",
    [
      "HAT := HAT::SHA256;",
      "TB.CreateOutStream(OS, TextEncoding::UTF8);",
      "OS.WriteText('abc');",
      "TB.CreateInStream(InS);",
    ],
    "CM.GenerateHash(InS, HAT)",
  ),
  // Guid: the shape of CreateGuid, Format numbers, Evaluate, IsNullGuid, comparison
  gh(
    "Guid",
    "CreateShape",
    ["G := CreateGuid();", "S := Format(G);"],
    `${n9("StrLen(S)")} + '|' + CopyStr(S, 1, 1) + CopyStr(S, 38, 1) + '|' + ${n9("StrLen(S) - StrLen(DelChr(S, '=', '-'))")} + '|' + ${n9("S = UpperCase(S)")}`,
  ),
  gh("Guid", "CreateTwiceDiffer", ["G := CreateGuid();", "G2 := CreateGuid();"], n9("G = G2")),
  ...[0, 1, 2, 3, 4, 9].map((n) => gh("Guid", `Format ${n}`, [GH_GUID], `Format(G, 0, ${n})`)),
  ...(
    [
      ["braces", "{6B1F3C2E-8D4A-4F6B-9A1E-91550C0DE001}"],
      ["no braces", "6B1F3C2E-8D4A-4F6B-9A1E-91550C0DE001"],
      ["lowercase", "{6b1f3c2e-8d4a-4f6b-9a1e-91550c0de001}"],
      ["no hyphens", "6B1F3C2E8D4A4F6B9A1E91550C0DE001"],
      ["too short", "{6B1F3C2E-8D4A}"],
      ["empty", ""],
      ["spaces", " {6B1F3C2E-8D4A-4F6B-9A1E-91550C0DE001} "],
    ] as const
  ).map(([label, text]) =>
    gh(
      "Guid",
      `Evaluate ${label}`,
      [`Ok := Evaluate(G, ${al(text)});`],
      `${n9("Ok")} + '|' + Format(G)`,
    ),
  ),
  gh("Guid", "IsNullGuid empty", [], n9("IsNullGuid(G)")),
  gh(
    "Guid",
    "IsNullGuid zeros",
    ["Evaluate(G, '{00000000-0000-0000-0000-000000000000}');"],
    n9("IsNullGuid(G)"),
  ),
  gh("Guid", "IsNullGuid created", ["G := CreateGuid();"], n9("IsNullGuid(G)")),
  gh(
    "Guid",
    "Equal",
    [GH_GUID, "Evaluate(G2, '6b1f3c2e-8d4a-4f6b-9a1e-91550c0de001');"],
    n9("G = G2"),
  ),
  gh(
    "Guid",
    "Order",
    [
      "Evaluate(G, '{00000000-0000-0000-0000-000000000001}');",
      "Evaluate(G2, '{01000000-0000-0000-0000-000000000000}');",
    ],
    `${n9("G < G2")} + '|' + ${n9("G > G2")}`,
  ),
  gh(
    "Guid",
    "OrderLastGroup",
    [
      "Evaluate(G, '{00000000-0000-0000-0000-000000000001}');",
      "Evaluate(G2, '{00000000-0000-0000-0001-000000000000}');",
    ],
    `${n9("G < G2")} + '|' + ${n9("G > G2")}`,
  ),
  gh("Guid", "FormatInText", [GH_GUID], "'x' + Format(G) + 'y'"),
  // review: the parenthesis form and .NET's hex-group form, which .NET's Guid parser accepts
  ...(
    [
      ["Evaluate parentheses", "(6B1F3C2E-8D4A-4F6B-9A1E-91550C0DE001)"],
      [
        "Evaluate hex groups",
        "{0x6B1F3C2E,0x8D4A,0x4F6B,{0x9A,0x1E,0x91,0x55,0x0C,0x0D,0xE0,0x01}}",
      ],
    ] as const
  ).map(([label, text]) =>
    gh("Guid", label, [`Ok := Evaluate(G, ${al(text)});`], `${n9("Ok")} + '|' + Format(G)`),
  ),
  // RecordId: Format, GetRecord, Evaluate, TableNo, comparison
  gh(
    "RecordId",
    "FormatSimple",
    ["Row.Init(); Row.Code := 'A1'; Row.Insert();"],
    "Format(Row.RecordId())",
  ),
  gh(
    "RecordId",
    "FormatComposite",
    ["Two.Init(); Two.Code := 'A1'; Two.Line := 5; Two.Insert();"],
    "Format(Two.RecordId())",
  ),
  gh(
    "RecordId",
    "FormatKeyComma",
    ["Row.Init(); Row.Code := 'A,B'; Row.Insert();"],
    "Format(Row.RecordId())",
  ),
  gh(
    "RecordId",
    "FormatKeyColon",
    ["Row.Init(); Row.Code := 'A:B'; Row.Insert();"],
    "Format(Row.RecordId())",
  ),
  gh(
    "RecordId",
    "FormatKeyEmpty",
    ["Row.Init(); Row.Code := ''; Row.Insert();"],
    "Format(Row.RecordId())",
  ),
  gh("RecordId", "FormatNotInserted", ["Row.Init(); Row.Code := 'N1';"], "Format(Row.RecordId())"),
  gh(
    "RecordId",
    "Format9",
    ["Row.Init(); Row.Code := 'A1'; Row.Insert();"],
    "Format(Row.RecordId(), 0, 9)",
  ),
  gh(
    "RecordId",
    "TableNo",
    ["Row.Init(); Row.Code := 'A1'; Row.Insert();"],
    n9("Row.RecordId().TableNo()"),
  ),
  gh(
    "RecordId",
    "GetRecord",
    [
      "Row.Init(); Row.Code := 'A1'; Row.Name := 'nm'; Row.Insert();",
      "RId := Row.RecordId();",
      "RecRef := RId.GetRecord();",
      "RecRef.Find();",
    ],
    "Format(RecRef.Field(2).Value())",
  ),
  gh(
    "RecordId",
    "GetRecordDeleted",
    [
      "Row.Init(); Row.Code := 'D1'; Row.Insert();",
      "RId := Row.RecordId();",
      "Row.Delete();",
      "RecRef := RId.GetRecord();",
    ],
    n9("RecRef.Find()"),
  ),
  ...(
    [
      ["own format", "GH Row: E1"],
      ["by number", "51000: E1"],
      ["unknown table", "No Such Table: E1"],
      ["no key", "GH Row"],
      ["empty", ""],
    ] as const
  ).map(([label, text]) =>
    gh(
      "RecordId",
      `Evaluate ${label}`,
      [`Ok := Evaluate(RId, ${al(text)});`],
      `${n9("Ok")} + '|' + Format(RId) + '|' + ${n9("RId.TableNo()")}`,
    ),
  ),
  gh(
    "RecordId",
    "Equal",
    ["Row.Init(); Row.Code := 'A1'; Row.Insert();", "RId := Row.RecordId();", "Row.Get('A1');"],
    n9("RId = Row.RecordId()"),
  ),
  // review: a RecordId round trip (Evaluate, then the row, then GetRecord), and one held in a Variant and assigned back
  gh(
    "RecordId",
    "EvaluateThenGetRecord",
    [
      "Ok := Evaluate(RId, 'GH Row: E1');",
      "Row.Init(); Row.Code := 'E1'; Row.Name := 'ev'; Row.Insert();",
      "RecRef := RId.GetRecord();",
    ],
    `${n9("Ok")} + '|' + ${n9("RecRef.Find()")} + '|' + Format(RecRef.Field(2).Value())`,
  ),
  gh(
    "RecordId",
    "ViaVariantGet",
    [
      "Row.Init(); Row.Code := 'W1'; Row.Name := 'vv'; Row.Insert();",
      "V := Row.RecordId();",
      "RId := V;",
      'RecRef.Open(Database::"GH Row");',
    ],
    `${n9("RecRef.Get(RId)")} + '|' + Format(RecRef.Field(2).Value())`,
  ),
  // review: an Integer key of five digits (a thousands separator would be the culture's), so `locale`
  gh(
    "RecordId",
    "FormatIntegerKey",
    ["Two.Init(); Two.Code := 'A1'; Two.Line := 12345; Two.Insert();"],
    "Format(Two.RecordId())",
    true,
  ),
  // Variant: each kind's tests and its format 9
  ...(
    [
      ["Integer", "V := 7;"],
      ["BigInteger", "V := 7L;"],
      ["Decimal", "V := 7.5;"],
      ["Text", "T := 'txt'; V := T;"],
      ["Code", "Row.Code := 'CD'; V := Row.Code;"],
      ["Boolean", "V := true;"],
      ["Date", "V := DMY2Date(15, 3, 2024);"],
      ["Time", "V := 101500T;"],
      // review BLOCK: a DateTime read from UTC text, so the session's time zone cannot move it
      ["DateTime", "Evaluate(DT, '2024-03-15T10:15:00Z', 9); V := DT;"],
      ["Char", "Ch := 'A'; V := Ch;"],
      ["Option", "HAT := HAT::SHA1; V := HAT;"],
      ["Guid", `${GH_GUID} V := G;`],
      ["RecordId", "Row.Init(); Row.Code := 'A1'; Row.Insert(); V := Row.RecordId();"],
      ["Record", "Row.Init(); Row.Code := 'A1'; V := Row;"],
      ["RecordRef", 'RecRef.Open(Database::"GH Row"); V := RecRef;'],
      [
        "Duration",
        "V := CreateDateTime(DMY2Date(15, 3, 2024), 101500T) - CreateDateTime(DMY2Date(14, 3, 2024), 101500T);",
      ],
      // review: kinds the first 16 did not hold
      ["Enum", 'Pg := Enum::"GH Kind"::Second; V := Pg;'],
      ["Byte", "By := 65; V := By;"],
      ["List", "L.Add(1); L.Add(2); V := L;"],
      ["JsonObject", "JO.Add('k', 1); V := JO;"],
    ] as const
  ).map(([kind, set]) => gh("Variant", kind, [set], GH_VARIANT_ANSWER)),
];
// BASE_ID is declared after FAMILIES, so the literal, as IO_HELPER does
export const HASH_GUID_RECORDID: Family = {
  name: "hash-guid-recordid",
  issue: "",
  known: [],
  testPermissions: "Disabled",
  dependencies: [
    {
      id: "63ca2fa4-4f03-4f2b-a480-172fef340d3f",
      name: "System Application",
      publisher: "Microsoft",
      version: "28.0.0.0",
    },
  ],
  support: `table 51000 "GH Row"
{
    fields
    {
        field(1; Code; Code[20]) { }
        field(2; Name; Text[30]) { }
    }
    keys { key(PK; Code) { Clustered = true; } }
}

enum 51000 "GH Kind"
{
    value(0; First) { }
    value(1; Second) { }
}

table 51001 "GH Two"
{
    fields
    {
        field(1; Code; Code[20]) { }
        field(2; Line; Integer) { }
    }
    keys { key(PK; Code, Line) { Clustered = true; } }
}
`,
  handles: {},
  cells: GH_CELLS,
  // PR-609: 121 of 125 equal; #10049, #10050 and #10051 filed; Variant.List refused (#8086)
  bcMeasured: { ...BC1_LINUX, task: "PR-609" },
};

/**
 * PR-610: enums and options, plus read isolation and locking as far as one session can observe them, as a generated BC
 * differential. Every name is invented (`EO`). The extensible enum "EO Status" is extended in this app, and System
 * Application's extensible "Email Recipient Type" (To 0, Cc 1, Bcc 3) is extended by it: a second app's enum. Each
 * cell answers through `V:[...]`; numbers and Booleans in format 9.
 */
const EO_VARS = [
  'St: Enum "EO Status";',
  'St2: Enum "EO Status";',
  'Fx: Enum "EO Fixed";',
  'Rt: Enum "Email Recipient Type";',
  'Nm: Interface "EO Named";',
  'Row: Record "EO Row";',
  'Row2: Record "EO Row";',
  'TempRow: Record "EO Row" temporary;',
  'H: Codeunit "EO Helper";',
  "RR: RecordRef;",
  "FR: FieldRef;",
  "Opt: Option Alpha,Beta,Gamma;",
  "I: Integer;",
  "T: Text;",
  "Ok: Boolean;",
  "V: Variant;",
];
/** Every cell starts from an empty table, so no insert depends on an earlier test's rollback (PR-609's review S2). */
const EO_CLEAN = ["Row.DeleteAll();"];
const eo = (type: string, method: string, setup: string[], answer: string): Cell =>
  dfc(type, method, "", EO_VARS, [...EO_CLEAN, ...setup], answer);
/** An enum's text in format 0, 1, 2 and 9, then its integer. */
const eoFmt = (x: string): string =>
  `Format(${x}) + '|' + Format(${x}, 0, 1) + '|' + Format(${x}, 0, 2) + '|' + Format(${x}, 0, 9) + '|' + ${n9(`${x}.AsInteger()`)}`;
/** An option's text in format 0, 1, 2 and 9. */
const eoOpt = (x: string): string =>
  `Format(${x}) + '|' + Format(${x}, 0, 1) + '|' + Format(${x}, 0, 2) + '|' + Format(${x}, 0, 9)`;
const EO_ST = (v: string): string => `St := Enum::"EO Status"::${v};`;
const EO_SEED = "Row.Init(); Row.K := 1; Row.Insert();";
const EO_ISO = [
  "Default",
  "ReadUncommitted",
  "ReadCommitted",
  "RepeatableRead",
  "UpdLock",
] as const;
const EO_CELLS: Cell[] = [
  // --- enums: Format, FromInteger, Names and Ordinals, Evaluate ---
  ...["Open", "Released", "Archived", "Extra"].map((v) =>
    eo("Enum", `Format ${v}`, [EO_ST(v)], eoFmt("St")),
  ),
  eo("Enum", "Format second-app Bcc", ["Rt := Rt::Bcc;"], eoFmt("Rt")),
  eo("Enum", "Format second-app extension", ["Rt := Rt::EOFax;"], eoFmt("Rt")),
  eo("Enum", "Format fixed", ["Fx := Fx::B;"], eoFmt("Fx")),
  ...(
    [
      ["valid", '"EO Status"', "5", "St"],
      ["extension", '"EO Status"', "51000", "St"],
      ["gap", '"EO Status"', "2", "St"],
      ["negative", '"EO Status"', "-1", "St"],
      ["fixed invalid", '"EO Fixed"', "7", "Fx"],
      ["second-app gap", '"Email Recipient Type"', "2", "Rt"],
      // review: the second app's enum, at this app's extension ordinal
      ["second-app extension", '"Email Recipient Type"', "51000", "Rt"],
    ] as const
  ).map(([label, e, n, x]) =>
    eo("Enum", `FromInteger ${label}`, [`${x} := Enum::${e}.FromInteger(${n});`], eoFmt(x)),
  ),
  ...(
    [
      ["EO Status", '"EO Status"'],
      ["fixed", '"EO Fixed"'],
    ] as const
  ).map(([label, e]) =>
    eo(
      "Enum",
      `NamesOrdinals ${label}`,
      [],
      `H.JoinT(Enum::${e}.Names()) + '|' + H.JoinI(Enum::${e}.Ordinals())`,
    ),
  ),
  // review S1: other apps on the server may extend the second app's enum too, so ask only for named values
  eo(
    "Enum",
    "NamesOrdinals second app",
    [],
    `${["To", "Cc", "Bcc", "EOFax"].map((n) => `Format(Enum::"Email Recipient Type".Names().Contains('${n}'), 0, 2)`).join(" + ")} + '|' + ${[0, 1, 2, 3, 51000].map((n) => `Format(Enum::"Email Recipient Type".Ordinals().Contains(${n}), 0, 2)`).join(" + ")}`,
  ),
  eo(
    "Enum",
    "NamesOrdinals instance",
    [EO_ST("Extra")],
    "H.JoinT(St.Names()) + '|' + H.JoinI(St.Ordinals())",
  ),
  // Evaluate starts from Archived, so an Evaluate that fails shows whether it kept or reset the value
  ...(
    [
      ["name", "Released"],
      ["caption", "Released Cap"],
      ["ordinal text", "5"],
      ["lowercase", "released"],
      ["prefix", "Rel"],
      ["unknown", "Nope"],
      ["empty", ""],
      ["extension name", "Extra"],
      ["extension caption", "Extra Cap"],
    ] as const
  ).map(([label, text]) =>
    eo(
      "Enum",
      `Evaluate ${label}`,
      [EO_ST("Archived"), `Ok := Evaluate(St, ${al(text)});`],
      `${n9("Ok")} + '|' + ${n9("St.AsInteger()")}`,
    ),
  ),
  ...(
    [
      ["caption", "EO Fax"],
      ["name", "EOFax"],
    ] as const
  ).map(([label, text]) =>
    eo(
      "Enum",
      `Evaluate second-app ${label}`,
      [`Ok := Evaluate(Rt, ${al(text)});`],
      `${n9("Ok")} + '|' + ${n9("Rt.AsInteger()")}`,
    ),
  ),
  // --- enum to interface: an explicit implementation and an extension value's (review S2: the default and the
  // unknown value are interfaces-collections' Intf.EnumDefault and Intf.EnumUnknown) ---
  ...(
    [
      ["Open", EO_ST("Open")],
      ["extension", EO_ST("Extra")],
    ] as const
  ).map(([label, set]) => eo("Enum", `Interface ${label}`, [set, "Nm := St;"], "Nm.Name()")),
  // --- comparison and CASE ---
  ...(
    [
      ["same", "Open", 'St2 := Enum::"EO Status".FromInteger(0);'],
      ["base and extension", "Released", 'St2 := Enum::"EO Status"::Extra;'],
      ["ordinal order", "Archived", 'St2 := Enum::"EO Status"::Released;'],
    ] as const
  ).map(([label, v, set2]) =>
    eo(
      "Enum",
      `Compare ${label}`,
      [EO_ST(v), set2],
      `${n9("St = St2")} + '|' + ${n9("St <> St2")} + '|' + ${n9("St < St2")} + '|' + ${n9("St > St2")}`,
    ),
  ),
  ...["Open", "Archived", "Extra"].map((v) =>
    eo(
      "Enum",
      `Case ${v}`,
      [
        EO_ST(v),
        `case St of Enum::"EO Status"::Open: T := 'o'; Enum::"EO Status"::Released, Enum::"EO Status"::Archived: T := 'ra'; else T := 'else'; end;`,
      ],
      "T",
    ),
  ),
  // --- an enum in a record field, and out-of-range ordinals through a FieldRef ---
  eo("Field", "Init", ["Row.Init();"], eoFmt("Row.Status")),
  eo(
    "Field",
    "ExtensionStored",
    ["Row.Init(); Row.K := 1; Row.Status := Row.Status::Extra; Row.Insert();", "Row.Get(1);"],
    eoFmt("Row.Status"),
  ),
  eo(
    "Field",
    "SecondAppStored",
    ["Row.Init(); Row.K := 1; Row.Rcpt := Row.Rcpt::EOFax; Row.Insert();", "Row.Get(1);"],
    eoFmt("Row.Rcpt"),
  ),
  eo(
    "Field",
    "ValueOutOfRange",
    [
      EO_SEED,
      "RR.GetTable(Row);",
      "FR := RR.Field(2);",
      "FR.Value := 7;",
      "RR.Modify();",
      "Row.Get(1);",
    ],
    eoFmt("Row.Status"),
  ),
  ...(
    [
      ["ValidateOutOfRange", "7"],
      ["ValidateValid", "5"],
      ["ValidateExtension", "51000"],
    ] as const
  ).map(([m, n]) =>
    eo(
      "Field",
      m,
      [EO_SEED, "RR.GetTable(Row);", "FR := RR.Field(2);", `FR.Validate(${n});`],
      "Format(FR.Value) + '|' + Format(FR.Value, 0, 9)",
    ),
  ),
  // review S3: an out-of-range ordinal on a NON-extensible enum field, and through the record's own Validate
  eo(
    "Field",
    "ValidateFixedOutOfRange",
    [EO_SEED, "RR.GetTable(Row);", "FR := RR.Field(5);", "FR.Validate(7);"],
    "Format(FR.Value) + '|' + Format(FR.Value, 0, 9)",
  ),
  eo(
    "Field",
    "RecValidateOutOfRange",
    ["Row.Init();", 'Row.Validate(Status, Enum::"EO Status".FromInteger(7));'],
    eoFmt("Row.Status"),
  ),
  // review S4e: a field whose ValuesAllowed leaves Archived out
  eo(
    "Field",
    "ValuesAllowedRefused",
    ["Row.Init();", "Row.Validate(Limited, Row.Limited::Archived);"],
    eoFmt("Row.Limited"),
  ),
  eo(
    "Field",
    "ValuesAllowedAllowed",
    ["Row.Init();", "Row.Validate(Limited, Row.Limited::Released);"],
    eoFmt("Row.Limited"),
  ),
  ...(
    [
      ["Status", 2],
      ["Fixed", 5],
    ] as const
  ).map(([label, no]) =>
    eo(
      "Field",
      `OptionMembers ${label}`,
      ['RR.Open(Database::"EO Row");', `FR := RR.Field(${no});`],
      "FR.OptionMembers() + '|' + FR.OptionCaption() + '|' + Format(FR.Type, 0, 9)",
    ),
  ),
  // review S1: other apps on the server may extend the second app's enum too, so ask only for named members
  eo(
    "Field",
    "OptionMembers SecondApp",
    ['RR.Open(Database::"EO Row");', "FR := RR.Field(6);"],
    `${["To", "Cc", "Bcc", "EOFax"].map((n) => `Format(StrPos(',' + FR.OptionMembers() + ',', ',${n},') > 0, 0, 2)`).join(" + ")} + '|' + Format(StrPos(',' + FR.OptionCaption() + ',', ',EO Fax,') > 0, 0, 2) + '|' + Format(FR.Type, 0, 9)`,
  ),
  // review S4b: the FieldRef enum functions, on the extensible enum field (its 4th value is the extension's)
  eo(
    "Field",
    "FieldRefEnumFunctions",
    ['RR.Open(Database::"EO Row");', "FR := RR.Field(2);"],
    `Format(FR.IsEnum(), 0, 2) + '|' + ${n9("FR.EnumValueCount()")} + '|' + FR.GetEnumValueName(4) + '|' + FR.GetEnumValueCaption(4) + '|' + ${n9("FR.GetEnumValueOrdinal(4)")} + '|' + FR.GetEnumValueNameFromOrdinalValue(51000) + '|' + FR.GetEnumValueCaptionFromOrdinalValue(5)`,
  ),
  eo(
    "Field",
    "FieldRefIsEnumOption",
    ['RR.Open(Database::"EO Row");', "FR := RR.Field(3);"],
    "Format(FR.IsEnum(), 0, 2)",
  ),
  // review S4a: filters on an enum field by name, caption and ordinal; the filter text a SetRange gives back
  ...(
    [
      ["name", "Released"],
      ["caption", "Released Cap"],
      ["ordinal", "1"],
      ["extension caption", "Extra Cap"],
    ] as const
  ).map(([label, text]) =>
    eo(
      "Field",
      `SetFilter ${label}`,
      [
        "Row.Init(); Row.K := 1; Row.Status := Row.Status::Released; Row.Insert();",
        "Row.Init(); Row.K := 2; Row.Status := Row.Status::Extra; Row.Insert();",
        `Row.SetFilter(Status, ${al(text)});`,
      ],
      `${n9("Row.Count()")} + '|' + Row.GetFilter(Status)`,
    ),
  ),
  eo(
    "Field",
    "SetRangeGetFilter",
    ["Row.SetRange(Status, Row.Status::Extra);"],
    "Row.GetFilter(Status)",
  ),
  eo(
    "Field",
    "Variant",
    [EO_ST("Extra"), "V := St;"],
    "Format(V) + '|' + Format(V, 0, 9) + '|' + Format(V.IsOption(), 0, 2) + Format(V.IsInteger(), 0, 2)",
  ),
  // --- options: a variable, a field with captions, a blank member, out of range ---
  eo("Option", "Var", ["Opt := Opt::Beta;"], eoOpt("Opt")),
  eo("Option", "VarOutOfRange", ["Opt := 7;"], eoOpt("Opt")),
  eo("Option", "FieldCaption", ["Row.Opt := Row.Opt::Closed;"], eoOpt("Row.Opt")),
  eo("Option", "FieldBlankMember", ['Row.Opt := Row.Opt::" ";'], eoOpt("Row.Opt")),
  eo("Option", "BlankMiddle", ["Row.Opt2 := 1;"], eoOpt("Row.Opt2")),
  eo("Option", "AfterBlankMiddle", ["Row.Opt2 := Row.Opt2::Gamma;"], eoOpt("Row.Opt2")),
  eo(
    "Option",
    "FieldOutOfRangeStored",
    ["Row.Init(); Row.K := 1; Row.Opt := 7; Row.Insert();", "Row.Get(1);"],
    eoOpt("Row.Opt"),
  ),
  // review S4d: format strings, for an option and an enum, one string per cell so a refusal hides no other
  ...(
    [
      ["Text", "<Text>"],
      ["Number", "<Number>"],
      ["StandardFormat2", "<Standard Format,2>"],
    ] as const
  ).flatMap(([label, fmt]) => [
    eo(
      "Option",
      `FormatString ${label}`,
      ["Row.Opt := Row.Opt::Closed;"],
      `Format(Row.Opt, 0, ${al(fmt)})`,
    ),
    eo("Enum", `FormatString ${label}`, [EO_ST("Extra")], `Format(St, 0, ${al(fmt)})`),
  ]),
  // review S4a: an option filter's text, from a SetRange and by caption
  eo("Option", "SetRangeGetFilter", ["Row.SetRange(Opt, Row.Opt::Closed);"], "Row.GetFilter(Opt)"),
  eo(
    "Option",
    "SetFilterCaption",
    [
      "Row.Init(); Row.K := 1; Row.Opt := Row.Opt::Closed; Row.Insert();",
      "Row.SetFilter(Opt, 'Closed Cap');",
    ],
    `${n9("Row.Count()")} + '|' + Row.GetFilter(Opt)`,
  ),
  // Evaluate starts from Open (1), so an Evaluate that fails shows whether it kept or reset the value
  ...(
    [
      ["name", "Closed"],
      ["caption", "Closed Cap"],
      ["integer text", "2"],
      ["lowercase", "closed"],
      ["prefix", "Clo"],
      ["unknown", "Zed"],
      ["empty", ""],
      ["space", " "],
    ] as const
  ).map(([label, text]) =>
    eo(
      "Option",
      `Evaluate ${label}`,
      ["Row.Opt := Row.Opt::Open;", `Ok := Evaluate(Row.Opt, ${al(text)});`],
      `${n9("Ok")} + '|' + ${n9("Row.Opt")}`,
    ),
  ),
  eo(
    "Option",
    "Evaluate blank middle",
    ["Row.Opt2 := Row.Opt2::Gamma;", "Ok := Evaluate(Row.Opt2, '');"],
    `${n9("Ok")} + '|' + ${n9("Row.Opt2")}`,
  ),
  eo(
    "Option",
    "Evaluate var lowercase",
    ["Ok := Evaluate(Opt, 'gamma');"],
    `${n9("Ok")} + '|' + ${n9("Opt")}`,
  ),
  ...(
    [
      ["captions", 3],
      ["blank middle", 4],
    ] as const
  ).map(([label, no]) =>
    eo(
      "Option",
      `OptionMembers ${label}`,
      ['RR.Open(Database::"EO Row");', `FR := RR.Field(${no});`],
      "FR.OptionMembers() + '|' + FR.OptionCaption() + '|' + Format(FR.Type, 0, 9)",
    ),
  ),
  eo(
    "Option",
    "FieldRefValue",
    [EO_SEED, "RR.GetTable(Row);", "FR := RR.Field(3);", "FR.Value := 2;"],
    "Format(FR.Value) + '|' + Format(FR.Value, 0, 9)",
  ),
  eo(
    "Option",
    "FieldRefValidateText",
    [EO_SEED, "RR.GetTable(Row);", "FR := RR.Field(3);", "FR.Validate('Closed');"],
    "Format(FR.Value) + '|' + Format(FR.Value, 0, 9)",
  ),
  eo(
    "Option",
    "Variant",
    ["Row.Opt := Row.Opt::Closed;", "V := Row.Opt;"],
    "Format(V) + '|' + Format(V, 0, 9) + '|' + Format(V.IsOption(), 0, 2) + Format(V.IsInteger(), 0, 2)",
  ),
  // --- read isolation and locking, as one session sees them: accepted or refused, and the ReadIsolation read back.
  // Lock behaviour across sessions is transactions' (Lock.*); a read here can only find the row, so these cells prove
  // acceptance and the value read back, never a lock (review S2/NIT) ---
  eo(
    "Iso",
    "FormatLevels",
    [],
    EO_ISO.map(
      (l) => `Format(IsolationLevel::${l}) + ',' + Format(IsolationLevel::${l}, 0, 9)`,
    ).join(" + '|' + "),
  ),
  eo(
    "Iso",
    "Temporary",
    ["TempRow.ReadIsolation := IsolationLevel::UpdLock;", "TempRow.K := 1; TempRow.Insert();"],
    `${n9("TempRow.Get(1)")} + '|' + Format(TempRow.ReadIsolation, 0, 9)`,
  ),
  eo(
    "Iso",
    "RecordRef",
    [
      EO_SEED,
      'RR.Open(Database::"EO Row");',
      "RR.ReadIsolation := IsolationLevel::RepeatableRead;",
    ],
    `${n9("RR.FindFirst()")} + '|' + Format(RR.ReadIsolation, 0, 9)`,
  ),
  eo(
    "Iso",
    "AfterReset",
    ["Row2.ReadIsolation := IsolationLevel::UpdLock;", "Row2.Reset();"],
    "Format(Row2.ReadIsolation, 0, 9)",
  ),
  eo(
    "Iso",
    "AfterCopy",
    ["Row2.ReadIsolation := IsolationLevel::UpdLock;", "Row.Copy(Row2);"],
    "Format(Row.ReadIsolation, 0, 9)",
  ),
  eo(
    "Iso",
    "LockTableWaitVersion",
    [EO_SEED, "Row2.LockTable(true, true);"],
    `${n9("Row2.Get(1)")} + '|' + Format(Row2.ReadIsolation, 0, 9)`,
  ),
  eo(
    "Iso",
    "IsolationThenLockTable",
    [EO_SEED, "Row2.ReadIsolation := IsolationLevel::ReadUncommitted;", "Row2.LockTable();"],
    `${n9("Row2.Get(1)")} + '|' + Format(Row2.ReadIsolation, 0, 9)`,
  ),
  eo(
    "Iso",
    "SelectLatestVersionAfterIsolation",
    [
      EO_SEED,
      "Row2.ReadIsolation := IsolationLevel::UpdLock;",
      'SelectLatestVersion(Database::"EO Row");',
    ],
    `${n9("Row2.Get(1)")} + '|' + Format(Row2.ReadIsolation, 0, 9)`,
  ),
];
const EO_CU = ["EO Open", "EO Default", "EO Unknown", "EO Ext", "EO Helper"] as const;
const eoCu = (name: (typeof EO_CU)[number]): string =>
  `codeunit ${51000 + 1 + EO_CELLS.length + EO_CU.indexOf(name)} "${name}"`;
const eoImpl = (
  name: (typeof EO_CU)[number],
  tag: string,
): string => `${eoCu(name)} implements "EO Named"
{
    procedure Name(): Text
    begin
        exit('${tag}');
    end;
}
`;
export const ENUMS_OPTIONS: Family = {
  name: "enums-options",
  issue: "",
  known: [],
  testPermissions: "Disabled",
  extraIds: EO_CU.length,
  dependencies: [
    {
      id: "63ca2fa4-4f03-4f2b-a480-172fef340d3f",
      name: "System Application",
      publisher: "Microsoft",
      version: "28.0.0.0",
    },
  ],
  support: `interface "EO Named"
{
    procedure Name(): Text;
}

enum 51000 "EO Status" implements "EO Named"
{
    Extensible = true;
    DefaultImplementation = "EO Named" = "EO Default";
    UnknownValueImplementation = "EO Named" = "EO Unknown";
    value(0; Open) { Caption = 'Open Cap'; Implementation = "EO Named" = "EO Open"; }
    value(1; Released) { Caption = 'Released Cap'; }
    value(5; Archived) { }
}

enumextension 51001 "EO Status Ext" extends "EO Status"
{
    value(51000; Extra) { Caption = 'Extra Cap'; Implementation = "EO Named" = "EO Ext"; }
}

enumextension 51002 "EO Recipient Ext" extends "Email Recipient Type"
{
    value(51000; EOFax) { Caption = 'EO Fax'; }
}

enum 51003 "EO Fixed"
{
    value(0; A) { }
    value(1; B) { }
}

table 51000 "EO Row"
{
    fields
    {
        field(1; K; Integer) { }
        field(2; Status; Enum "EO Status") { }
        field(3; Opt; Option) { OptionMembers = " ",Open,Closed; OptionCaption = ' ,Open Cap,Closed Cap'; }
        field(4; Opt2; Option) { OptionMembers = Alpha,,Gamma; }
        field(5; Fixed; Enum "EO Fixed") { }
        field(6; Rcpt; Enum "Email Recipient Type") { }
        field(7; Limited; Enum "EO Status") { ValuesAllowed = Open, Released; }
    }
    keys { key(PK; K) { Clustered = true; } }
}

${eoImpl("EO Open", "open")}
${eoImpl("EO Default", "def")}
${eoImpl("EO Unknown", "unk")}
${eoImpl("EO Ext", "ext")}
${eoCu("EO Helper")}
{
    procedure JoinT(L: List of [Text]): Text
    var
        S: Text;
        Out: Text;
    begin
        foreach S in L do
            Out += S + ',';
        exit(Out);
    end;

    procedure JoinI(L: List of [Integer]): Text
    var
        N: Integer;
        Out: Text;
    begin
        foreach N in L do
            Out += Format(N, 0, 9) + ',';
        exit(Out);
    end;
}
`,
  handles: {},
  cells: EO_CELLS,
  // PR-610: 91 of 97 equal; #10054 filed (a silent wrong answer); the 5 refusals are #10055 (2), #10056, #10058, #10059
  bcMeasured: { ...BC1_LINUX, task: "PR-610" },
};

/**
 * PR-611: captions, labels and languages as a generated BC differential (follows #10054). Every name is invented (`CL`).
 * The app carries a Danish (da-DK) translation file, so each caption cell runs under English (1033) and Danish (1030);
 * every cell sets its language first, so no cell depends on what an earlier test left. Format of dates and decimals
 * under a language is Linux BC's culture data (PR-417): those cells are `locale`.
 */
const CL_VARS = [
  'Row: Record "CL Row";',
  'Plain: Record "CL Plain";',
  'H: Codeunit "CL Labels";',
  'St: Enum "CL Kind";',
  "RR: RecordRef;",
  "FR: FieldRef;",
  "V: Variant;",
  "T: Text;",
  "Ok: Boolean;",
];
const CL_LANGS = [
  ["ENU", 1033],
  ["DAN", 1030],
] as const;
const cl = (
  type: string,
  method: string,
  lang: number,
  setup: string[],
  answer: string,
  locale = false,
): Cell =>
  dfc(
    type,
    method,
    "",
    CL_VARS,
    [`GlobalLanguage(${lang});`, ...setup],
    answer,
    locale ? "locale" : undefined,
  );
/** The same cell under each language. */
const clBoth = (
  type: string,
  method: string,
  setup: string[],
  answer: string,
  locale = false,
): Cell[] =>
  CL_LANGS.map(([tag, lang]) => cl(type, `${method} ${tag}`, lang, setup, answer, locale));
// the review (PR-611): MLField (CaptionML, no XLIFF unit) has its own cells, so a refusal of it hides no XLIFF caption
const CL_FIELDS = ["K", "Amount", "NoCap", "Opt", "St"];
const CL_CELLS: Cell[] = [
  // --- controls, first: did BC load the XLIFF, and the CaptionML text source? If Control.Xliff answers `CL Row Cap`
  // on BC, the translation did not load, and no Danish difference is filed (the pre-commitment's join rule) ---
  cl("Control", "Xliff", 1030, [], "Row.TableCaption()"),
  cl("Control", "CaptionML", 1030, [], "Row.FieldCaption(MLField)"),
  // --- table and field captions: the record functions, FieldRef and RecordRef, FieldName ---
  ...clBoth("Caption", "TableCaption", [], "Row.TableCaption() + '|' + Plain.TableCaption()"),
  ...clBoth(
    "Caption",
    "FieldCaption",
    [],
    CL_FIELDS.map((x) => `Row.FieldCaption(${x})`).join(" + '|' + "),
  ),
  ...clBoth(
    "Caption",
    "FieldRefCaption",
    ['RR.Open(Database::"CL Row");'],
    `RR.Caption() + '|' + ${[1, 2, 3, 4, 5].map((n) => `RR.Field(${n}).Caption()`).join(" + '|' + ")}`,
  ),
  ...clBoth(
    "Caption",
    "CaptionML",
    ['RR.Open(Database::"CL Row");'],
    "Row.FieldCaption(MLField) + '|' + RR.Field(6).Caption()",
  ),
  // a FieldRef taken under Danish, read after the switch to English: does its caption follow the language?
  cl(
    "Caption",
    "FieldRef held across switch",
    1030,
    [
      'RR.Open(Database::"CL Row");',
      "FR := RR.Field(4);",
      "T := FR.Caption() + ',' + FR.OptionCaption();",
      "GlobalLanguage(1033);",
    ],
    "T + '|' + FR.Caption() + ',' + FR.OptionCaption()",
  ),
  ...clBoth(
    "Caption",
    "FieldName",
    [],
    CL_FIELDS.map((x) => `Row.FieldName(${x})`).join(" + '|' + "),
  ),
  // --- option and enum captions through Format, a Variant, a FieldRef and Evaluate ---
  ...clBoth(
    "Option",
    "Format",
    ["Row.Opt := Row.Opt::Posted;"],
    "Format(Row.Opt) + '|' + Format(Row.Opt, 0, 1) + '|' + Format(Row.Opt, 0, 9)",
  ),
  ...clBoth(
    "Option",
    "Variant",
    ["Row.Opt := Row.Opt::Posted;", "V := Row.Opt;"],
    "Format(V) + '|' + Format(V, 0, 9)",
  ),
  ...clBoth(
    "Option",
    "FieldRef",
    ["Row.Init(); Row.Opt := Row.Opt::Posted;", "RR.GetTable(Row);", "FR := RR.Field(4);"],
    "Format(FR.Value) + '|' + FR.OptionCaption() + '|' + FR.OptionMembers()",
  ),
  ...clBoth(
    "Option",
    "FieldRef Variant",
    ["Row.Init(); Row.Opt := Row.Opt::Posted;", "RR.GetTable(Row);", "V := RR.Field(4).Value;"],
    "Format(V) + '|' + Format(V, 0, 9)",
  ),
  ...(
    [
      ["English caption", "Posted Cap"],
      ["Danish caption", "Bogført"],
      ["member name", "Posted"],
    ] as const
  ).flatMap(([label, text]) =>
    clBoth(
      "Option",
      `Evaluate ${label}`,
      ["Row.Opt := Row.Opt::Draft;", `Ok := Evaluate(Row.Opt, ${al(text)});`],
      `${n9("Ok")} + '|' + ${n9("Row.Opt")}`,
    ),
  ),
  ...clBoth(
    "Enum",
    "Format",
    ["St := St::High;", "V := St;"],
    "Format(St) + '|' + Format(St, 0, 9) + '|' + Format(V)",
  ),
  // one FieldRef function per cell, so one refusal hides no other answer
  ...(
    [
      ["FieldRef OptionCaption", "FR.OptionCaption()"],
      ["FieldRef GetEnumValueCaption", "FR.GetEnumValueCaption(2)"],
      ["FieldRef CaptionFromOrdinal", "FR.GetEnumValueCaptionFromOrdinalValue(1)"],
    ] as const
  ).flatMap(([label, expr]) =>
    clBoth("Enum", label, ['RR.Open(Database::"CL Row");', "FR := RR.Field(5);"], expr),
  ),
  ...(
    [
      ["English caption", "High Cap"],
      ["Danish caption", "Høj"],
    ] as const
  ).flatMap(([label, text]) =>
    clBoth(
      "Enum",
      `Evaluate ${label}`,
      ["St := St::Low;", `Ok := Evaluate(St, ${al(text)});`],
      `${n9("Ok")} + '|' + ${n9("St.AsInteger()")}`,
    ),
  ),
  // --- labels: a translated label with a Comment, a Locked one, one with MaxLength ---
  ...clBoth(
    "Label",
    "Texts",
    [],
    `H.Hello() + '|' + StrSubstNo(H.Hello(), 'x') + '|' + H.Locked() + '|' + H.Short() + '|' + ${n9("StrLen(H.Short())")}`,
  ),
  ...clBoth("Label", "ErrorText", ["asserterror Error(H.Hello(), 'x');"], "GetLastErrorText()"),
  // MaxLength 3, whose Danish target is 6 characters: cut, kept, or raised?
  ...clBoth("Label", "MaxLength exceeded", [], `H.Cut() + '|' + ${n9("StrLen(H.Cut())")}`),
  // a translated label filled with a translated caption
  ...clBoth("Label", "StrSubstNo caption", [], "StrSubstNo(H.Hello(), Row.FieldCaption(Amount))"),
  // --- text built from captions ---
  ...clBoth(
    "Text",
    "StrSubstNo",
    [],
    "StrSubstNo('%1: %2 = %3', Row.TableCaption(), Row.FieldCaption(Amount), Format(Row.Opt::Posted))",
  ),
  ...clBoth(
    "Text",
    "ErrorFromCaptions",
    ["asserterror Error('%1 %2', Row.FieldCaption(Opt), Row.TableCaption());"],
    "GetLastErrorText()",
  ),
  // the platform's own message templates (FieldError, TestField): under Danish their wording is BC's language data
  cl(
    "Text",
    "FieldError ENU",
    1033,
    ["Row.Init(); Row.K := 7;", "asserterror Row.FieldError(Amount, 'is wrong');"],
    "GetLastErrorText()",
  ),
  cl(
    "Text",
    "FieldError DAN",
    1030,
    ["Row.Init(); Row.K := 7;", "asserterror Row.FieldError(Amount, 'is wrong');"],
    "GetLastErrorText()",
    true,
  ),
  cl(
    "Text",
    "TestField ENU",
    1033,
    ["Row.Init(); Row.K := 7;", "asserterror Row.TestField(Amount);"],
    "GetLastErrorText()",
  ),
  cl(
    "Text",
    "TestField DAN",
    1030,
    ["Row.Init(); Row.K := 7;", "asserterror Row.TestField(Amount);"],
    "GetLastErrorText()",
    true,
  ),
  // --- GlobalLanguage get and set, switched mid-test, and WindowsLanguage ---
  cl(
    "Lang",
    "Switch captions",
    1030,
    [
      "T := Row.TableCaption() + ',' + Format(Row.Opt::Posted) + ',' + H.Hello();",
      "GlobalLanguage(1033);",
    ],
    "T + '|' + Row.TableCaption() + ',' + Format(Row.Opt::Posted) + ',' + H.Hello() + '|' + Format(GlobalLanguage(), 0, 9)",
  ),
  cl(
    "Lang",
    "Switch formats",
    1030,
    [
      "T := Format(1234.5) + ',' + Format(DMY2Date(5, 3, 2024)) + ',' + Format(true);",
      "GlobalLanguage(1033);",
    ],
    "T + '|' + Format(1234.5) + ',' + Format(DMY2Date(5, 3, 2024)) + ',' + Format(true)",
    true,
  ),
  cl(
    "Lang",
    "Untranslated language",
    1031,
    [],
    "Row.TableCaption() + '|' + H.Hello() + '|' + Format(Row.Opt::Posted)",
  ),
  // only whether it raises: the platform's wording is not the answer
  cl("Lang", "Unknown language", 1033, ["asserterror GlobalLanguage(9999);"], "'raised'"),
  cl("Lang", "WindowsLanguage", 1030, [], n9("WindowsLanguage()"), true),
];
const CL_CU = ["CL Labels"] as const;
const clCu = (name: (typeof CL_CU)[number]): string =>
  `codeunit ${51000 + 1 + CL_CELLS.length + CL_CU.indexOf(name)} "${name}"`;
/** The Danish translation: [trans-unit id (alc's, from the object and member names), English source, Danish target]. */
const CL_DA: readonly (readonly [string, string, string])[] = [
  ["Table 3761398503 - Property 2879900210", "CL Row Cap", "CL Række"],
  ["Table 3761398503 - Field 1726892861 - Property 2879900210", "Key Cap", "Nøgle"],
  ["Table 3761398503 - Field 636392376 - Property 2879900210", "Amount Cap", "Beløb"],
  ["Table 3761398503 - Field 4085362997 - Property 2879900210", "NoCap", "UdenTekst"],
  ["Table 3761398503 - Field 3698291261 - Property 2879900210", "Opt Cap", "Valg"],
  [
    "Table 3761398503 - Field 3698291261 - Property 62802879",
    "Draft Cap,Posted Cap",
    "Kladde,Bogført",
  ],
  ["Table 3761398503 - Field 478283073 - Property 2879900210", "St Cap", "Tilstand"],
  ["Codeunit 2808983798 - NamedType 868134460", "Hello %1", "Hej %1"],
  ["Codeunit 2808983798 - NamedType 461926420", "Short", "Kort"],
  ["Enum 114284217 - EnumValue 3592530208 - Property 2879900210", "Low Cap", "Lav"],
  ["Enum 114284217 - EnumValue 3116416530 - Property 2879900210", "High Cap", "Høj"],
  // MaxLength 3, translated past it on purpose
  ["Codeunit 2808983798 - NamedType 1117537996", "Abc", "Abcdef"],
];
const CL_XLF = `<?xml version="1.0" encoding="utf-8"?>
<xliff version="1.2" xmlns="urn:oasis:names:tc:xliff:document:1.2">
  <file datatype="xml" source-language="en-US" target-language="da-DK" original="CL">
    <body>
      <group id="body">
${CL_DA.map(
  ([
    id,
    source,
    target,
  ]) => `        <trans-unit id="${id}" size-unit="char" translate="yes" xml:space="preserve">
          <source>${source}</source>
          <target state="translated">${target}</target>
        </trans-unit>`,
).join("\n")}
      </group>
    </body>
  </file>
</xliff>
`;
export const CAPTIONS_LANGUAGES: Family = {
  name: "captions-languages",
  issue: "",
  known: [],
  testPermissions: "Disabled",
  extraIds: CL_CU.length,
  translations: { "Translations/CL.da-DK.xlf": CL_XLF },
  support: `enum 51000 "CL Kind"
{
    value(0; Low) { Caption = 'Low Cap'; }
    value(1; High) { Caption = 'High Cap'; }
}

table 51000 "CL Row"
{
    Caption = 'CL Row Cap';
    fields
    {
        field(1; K; Integer) { Caption = 'Key Cap'; }
        field(2; Amount; Decimal) { Caption = 'Amount Cap'; }
        field(3; NoCap; Code[10]) { }
        field(4; Opt; Option) { OptionMembers = Draft,Posted; OptionCaption = 'Draft Cap,Posted Cap'; Caption = 'Opt Cap'; }
        field(5; St; Enum "CL Kind") { Caption = 'St Cap'; }
        field(6; MLField; Text[20]) { CaptionML = ENU = 'ML Field', DAN = 'ML Felt'; }
    }
    keys { key(PK; K) { Clustered = true; } }
}

table 51001 "CL Plain"
{
    fields
    {
        field(1; K; Integer) { }
    }
    keys { key(PK; K) { Clustered = true; } }
}

${clCu("CL Labels")}
{
    var
        HelloLbl: Label 'Hello %1', Comment = '%1 = a name';
        LockedLbl: Label 'LOCKED TEXT', Locked = true;
        ShortLbl: Label 'Short', MaxLength = 10;
        CutLbl: Label 'Abc', MaxLength = 3;

    procedure Cut(): Text
    begin
        exit(CutLbl);
    end;

    procedure Hello(): Text
    begin
        exit(HelloLbl);
    end;

    procedure Locked(): Text
    begin
        exit(LockedLbl);
    end;

    procedure Short(): Text
    begin
        exit(ShortLbl);
    end;
}
`,
  handles: {},
  cells: CL_CELLS,
  // PR-611: 44 of 60 equal (the XLIFF loaded on BC); silent #10063, #10064, #10065 (and #10054's Variant shape);
  // refusals #10066, #10067, #10068; the two Danish platform-message cells are locale
  bcMeasured: { ...BC3_LINUX, task: "PR-611" },
};

/**
 * PR-612: Code-type semantics and key sort order as a generated BC differential. Every name is invented (`CK`).
 * The heart is the ORDER a walk gives over a Code primary key whose values look numeric, mixed, zero-padded, spaced,
 * signed or dotted: FindSet/Next, Ascending(false), FindFirst/FindLast, ranges, Find('<'/'>'), a secondary key on a
 * Code field, and the same sets in a temporary record. Each cell empties the table first and seeds its own values in a
 * scrambled insertion order; a walk answers the keys in the order read.
 */
const CK_VARS = [
  'Row: Record "CK Row";',
  'TempRow: Record "CK Row" temporary;',
  'H: Codeunit "CK Helper";',
  "RR: RecordRef;",
  "C2: Code[2];",
  "C10: Code[10];",
  "C20: Code[20];",
  "C20b: Code[20];",
  "Kc: Code[10];",
  "D: Dictionary of [Code[10], Integer];",
  "T: Text;",
  "I: Integer;",
  "Ok: Boolean;",
];
const CK_CLEAN = ["Row.DeleteAll();"];
const ck = (
  type: string,
  method: string,
  setup: string[],
  answer: string,
  depends?: Cell["depends"],
): Cell => dfc(type, method, "", CK_VARS, [...CK_CLEAN, ...setup], answer, depends);
const ckSeed = (list: string): string => `H.Seed(${al(list)});`;
/** An error's code and text (the review: the wording alone is platform text). */
const CK_ERR = "GetLastErrorCode() + '|' + GetLastErrorText()";
/**
 * The value sets, each in a scrambled insertion order. The review (BLOCK): the database's collation can decide an
 * order; `Mixed` avoids `AA` (a Danish collation sorts it as Å), and `Sign`'s hyphen is ignorable in culture compares,
 * so every Sign cell is `locale`. Space and Dot order the same under string and numeric rules: they probe spaces and
 * a decimal-parse rule (`9.5` before `10.5` only if parsed), not the numeric rule.
 */
const CK_SETS = [
  ["Numeric", "10,9,100,1,20,2"],
  ["LeadingZero", "010,10,1,01,001,0"],
  ["Mixed", "10,A,2,B1,1A,9,AB,1"],
  ["Space", "1 0,10,1,A B,A,1 1"],
  ["Big", "12345678901234567890,9,100000000000,99999999999999999999"],
  ["Sign", "-1,-10,1,-2,0"],
  ["Dot", "1.10,1.9,10.5,1.5,9.5,10,1"],
  ["Plus", "+1,1E3,1,10,2"],
] as const;
const ckDep = (set: string): Cell["depends"] => (set === "Sign" ? "locale" : undefined);
const CK_RANGES = [
  ["SetRange 2 10", "Row.SetRange(K, '2', '10');"],
  ["SetFilter 2..10", "Row.SetFilter(K, '2..10');"],
  ["SetFilter 1..20", "Row.SetFilter(K, '1..20');"],
  ["SetFilter <10", "Row.SetFilter(K, '<10');"],
  ["SetFilter >9", "Row.SetFilter(K, '>9');"],
  ["Wildcard 1*", "Row.SetFilter(K, '1*');"],
  ["SetFilter ..2", "Row.SetFilter(K, '..2');"],
  ["SetFilter 9|10|2", "Row.SetFilter(K, '9|10|2');"],
] as const;
const ckRangeSet = (name: string): string => CK_SETS.find(([n]) => n === name)?.[1] ?? "";
const ckFind = (set: string, key: string, which: string): Cell =>
  ck(
    "Nav",
    `${set} Find ${which} from ${key}`,
    [ckSeed(ckRangeSet(set)), `Row.K := ${al(key)};`, `Ok := Row.Find(${al(which)});`],
    "Format(Ok) + '|' + Row.K",
  );
const CK_CELLS: Cell[] = [
  // --- key order of a Code primary key: a walk ascending and descending, first and last ---
  ...CK_SETS.flatMap(([name, list]) => [
    ck("Order", `${name} asc`, [ckSeed(list)], "H.Walk(Row)", ckDep(name)),
    ck(
      "Order",
      `${name} desc`,
      [ckSeed(list), "Row.Ascending(false);"],
      "H.Walk(Row)",
      ckDep(name),
    ),
    ck(
      "Order",
      `${name} first last`,
      [ckSeed(list), "Row.FindFirst();", "T := Row.K;", "Row.FindLast();"],
      "T + '|' + Row.K",
      ckDep(name),
    ),
  ]),
  // --- the same sets in a temporary record (in memory: the runtime's own comparer, no SQL) ---
  ...CK_SETS.map(([name, list]) =>
    ck(
      "Temp",
      `${name} asc`,
      [`H.SeedTemp(TempRow, ${al(list)});`],
      "H.Walk(TempRow)",
      ckDep(name),
    ),
  ),
  // the review (S2): the runtime-only twins of the order cells an upstream report would lean on
  ck(
    "Temp",
    "Numeric desc",
    [`H.SeedTemp(TempRow, ${al(ckRangeSet("Numeric"))});`, "TempRow.Ascending(false);"],
    "H.Walk(TempRow)",
  ),
  ...(
    [
      ["Numeric SetRange 2 10", "TempRow.SetRange(K, '2', '10');"],
      ["Numeric SetFilter 1..20", "TempRow.SetFilter(K, '1..20');"],
    ] as const
  ).map(([label, filter]) =>
    ck(
      "Temp",
      label,
      [`H.SeedTemp(TempRow, ${al(ckRangeSet("Numeric"))});`, filter],
      "H.Walk(TempRow)",
    ),
  ),
  ck(
    "Temp",
    "Numeric Find =< from 3",
    [
      `H.SeedTemp(TempRow, ${al(ckRangeSet("Numeric"))});`,
      "TempRow.K := '3';",
      "Ok := TempRow.Find('=<');",
    ],
    "Format(Ok) + '|' + TempRow.K",
  ),
  ck(
    "Temp",
    "Numeric Next 2",
    [
      `H.SeedTemp(TempRow, ${al(ckRangeSet("Numeric"))});`,
      "TempRow.FindFirst();",
      "I := TempRow.Next(2);",
    ],
    `${n9("I")} + '|' + TempRow.K`,
  ),
  ck(
    "Temp",
    "Get 09 with 9 seeded",
    ["H.SeedTemp(TempRow, '9,10');", "Ok := TempRow.Get('09');"],
    "Format(Ok)",
  ),
  // --- collation controls (the review's BLOCK), on the database and in memory: AA against Å, an ignorable hyphen ---
  ...(
    [
      ["AA", "AA,B,AB"],
      ["hyphen", "-1,0,1,A-B,AB"],
    ] as const
  ).flatMap(([label, list]) => [
    ck("Collation", `${label} database`, [ckSeed(list)], "H.Walk(Row)", "locale"),
    ck(
      "Collation",
      `${label} temp`,
      [`H.SeedTemp(TempRow, ${al(list)});`],
      "H.Walk(TempRow)",
      "locale",
    ),
  ]),
  // --- ranges on the numeric, zero-padded and mixed sets ---
  ...(["Numeric", "LeadingZero", "Mixed"] as const).flatMap((set) =>
    CK_RANGES.map(([label, filter]) =>
      ck("Range", `${set} ${label}`, [ckSeed(ckRangeSet(set)), filter], "H.Walk(Row)"),
    ),
  ),
  // --- navigation: Next(n), Get then Next, Find from a key that is or is not there ---
  ck(
    "Nav",
    "Numeric Next 2",
    [ckSeed(ckRangeSet("Numeric")), "Row.FindFirst();", "I := Row.Next(2);"],
    `${n9("I")} + '|' + Row.K`,
  ),
  ck(
    "Nav",
    "Numeric Get then Next",
    [ckSeed(ckRangeSet("Numeric")), "Row.Get('2');", "Row.Next();"],
    "Row.K",
  ),
  ckFind("Numeric", "2", ">"),
  ckFind("Numeric", "10", "<"),
  ckFind("Numeric", "3", "=<"),
  // the review (S3): from 11, not 3 (3 gives 9 under both orders)
  ckFind("Numeric", "11", "=>"),
  ckFind("Mixed", "9", ">"),
  ckFind("Mixed", "A", "<"),
  // --- a secondary key on a Code field (ties fall back to the primary key) ---
  ...(
    [
      ["ByGrp asc", []],
      ["ByGrp desc", ["Row.Ascending(false);"]],
      ["ByGrp SetRange 2 10", ["Row.SetRange(Grp, '2', '10');"]],
      ["ByGrp SetFilter <9", ["Row.SetFilter(Grp, '<9');"]],
    ] as const
  ).map(([label, more]) =>
    ck(
      "SecKey",
      label,
      ["H.SeedG('R1,R2,R3,R4,R5,R6', '10,9,2,10,1,A');", "Row.SetCurrentKey(Grp);", ...more],
      "H.WalkG(Row)",
    ),
  ),
  // the review (d): a two-field Code key, numeric-looking values in both fields
  ...(
    [
      ["ByGrpK asc", []],
      ["ByGrpK desc", ["Row.Ascending(false);"]],
    ] as const
  ).map(([label, more]) =>
    ck(
      "SecKey",
      label,
      ["H.SeedG('9,10,2,1,20', '10,9,10,9,10');", "Row.SetCurrentKey(Grp, K);", ...more],
      "H.WalkG(Row)",
    ),
  ),
  // --- lowercase reaching a Code key: Get, filters, a FieldRef, Validate ---
  ck("Lower", "Get", [ckSeed("A,B"), "Ok := Row.Get('a');"], "Format(Ok)"),
  ck("Lower", "SetRange", [ckSeed("A,AB,B"), "Row.SetRange(K, 'a');"], "H.Walk(Row)"),
  ck("Lower", "SetFilter star", [ckSeed("A,AB,B"), "Row.SetFilter(K, 'a*');"], "H.Walk(Row)"),
  ck("Lower", "SetFilter at", [ckSeed("A,AB,B"), "Row.SetFilter(K, '@a*');"], "H.Walk(Row)"),
  ck(
    "Lower",
    "FieldRef",
    ['RR.Open(Database::"CK Row");', "RR.Init();", "RR.Field(1).Value := 'xy';", "RR.Insert();"],
    "H.Walk(Row)",
  ),
  ck(
    "Lower",
    "Validate",
    ["Row.Init();", "Row.Validate(K, 'qr');", "Row.Insert();"],
    "H.Walk(Row)",
  ),
  // --- assignment: uppercasing, trimming, length ---
  ck("Assign", "lowercase", ["C10 := 'abc';"], "'[' + C10 + ']'"),
  ck("Assign", "outer spaces", ["C10 := '  ab  ';"], `'[' + C10 + ']|' + ${n9("StrLen(C10)")}`),
  ck("Assign", "inner spaces", ["C10 := 'a  b';"], "'[' + C10 + ']'"),
  ck("Assign", "from Text", ["T := 'xyz ';", "C10 := T;"], "'[' + C10 + ']'"),
  ck("Assign", "overlong", ["T := 'ABCDEFGHIJK';", "asserterror C10 := T;"], CK_ERR),
  ck(
    "Assign",
    "overlong by trailing spaces",
    ["T := 'ABCDEFGHIJ  ';", "C10 := T;"],
    "'[' + C10 + ']'",
  ),
  ck(
    "Assign",
    "CopyStr to fit",
    ["C10 := CopyStr('abcdefghijkl', 1, MaxStrLen(C10));"],
    "'[' + C10 + ']'",
  ),
  // --- comparison: Code against Text, and Code against Code ---
  ck(
    "Compare",
    "Code = Text literal",
    ["C10 := 'abc';"],
    "Format(C10 = 'abc') + '|' + Format(C10 = 'ABC')",
  ),
  ck("Compare", "Code = Text var", ["T := 'abc';", "C10 := 'ABC';"], "Format(C10 = T)"),
  ...(
    [
      ["9 < 10", "9", "10"],
      ["09 < 9", "09", "9"],
      ["A < 1", "A", "1"],
      ["10 < 9A", "10", "9A"],
    ] as const
  ).map(([label, a, b]) =>
    ck("Compare", label, [`C10 := ${al(a)};`, `C20 := ${al(b)};`], "Format(C10 < C20)"),
  ),
  ck("Compare", "Code < Text", ["C10 := '9';"], "Format(C10 < '10')"),
  // the review (a, e, S5): numeric equality, a sign, and two 20-digit values past Int64
  ck("Compare", "09 = 9", ["C10 := '09';", "C20 := '9';"], "Format(C10 = C20)"),
  ck("Compare", "+1 < 2", ["C10 := '+1';", "C20 := '2';"], "Format(C10 < C20)"),
  ck(
    "Compare",
    "20 digits",
    ["C20 := '99999999999999999999';", "C20b := '100000000000';"],
    "Format(C20 < C20b) + '|' + Format(C20 > C20b)",
  ),
  // --- IncStr on Code ---
  ck("IncStr", "lowercase", ["C10 := 'a9';", "C10 := IncStr(C10);"], "'[' + C10 + ']'"),
  ck("IncStr", "leading zeros", ["C10 := '0099';", "C10 := IncStr(C10);"], "'[' + C10 + ']'"),
  ck("IncStr", "overflow", ["C2 := '99';", "asserterror C2 := IncStr(C2);"], CK_ERR),
  // --- Format and Evaluate ---
  ck(
    "FmtEval",
    "Format",
    ["C10 := 'ab';"],
    "Format(C10) + '|' + Format(C10, 0, 9) + '|[' + Format(C10, 5) + ']'",
  ),
  ck("FmtEval", "Evaluate", ["Ok := Evaluate(C10, ' ab c ');"], "Format(Ok) + '|[' + C10 + ']'"),
  ck(
    "FmtEval",
    "Evaluate overlong",
    ["Ok := Evaluate(C2, 'abc');"],
    "Format(Ok) + '|[' + C2 + ']'",
  ),
  // --- Code as a Dictionary key ---
  ck(
    "Dict",
    "ContainsKey",
    ["D.Add('abc', 1);"],
    "Format(D.ContainsKey('ABC')) + '|' + Format(D.ContainsKey('abc'))",
  ),
  ck("Dict", "Add other case", ["D.Add('abc', 1);", "asserterror D.Add('ABC', 2);"], CK_ERR),
  ck(
    "Dict",
    "Keys order",
    [
      "D.Add('10', 1);",
      "D.Add('9', 2);",
      "D.Add('2', 3);",
      "foreach Kc in D.Keys() do T += Kc + ',';",
    ],
    "T",
  ),
  // --- CASE on Code ---
  ck(
    "CaseStmt",
    "lowercase",
    [
      "C10 := 'abc';",
      "case C10 of 'ABC': T := 'upper'; 'abc': T := 'lower'; else T := 'none'; end;",
    ],
    "T",
  ),
  ck(
    "CaseStmt",
    "range",
    ["C10 := '10';", "case C10 of '1'..'5': T := 'in'; else T := 'out'; end;"],
    "T",
  ),
  ck(
    "CaseStmt",
    "zero-padded",
    ["C10 := '010';", "case C10 of '10': T := 'ten'; else T := 'other'; end;"],
    "T",
  ),
];
const CK_CU = ["CK Helper"] as const;
const ckCu = (name: (typeof CK_CU)[number]): string =>
  `codeunit ${51000 + 1 + CK_CELLS.length + CK_CU.indexOf(name)} "${name}"`;
export const CODE_KEYS: Family = {
  name: "code-keys",
  issue: "",
  known: [],
  testPermissions: "Disabled",
  extraIds: CK_CU.length,
  support: `table 51000 "CK Row"
{
    fields
    {
        field(1; K; Code[20]) { }
        field(2; N; Integer) { }
        field(3; Grp; Code[10]) { }
    }
    keys
    {
        key(PK; K) { Clustered = true; }
        key(ByGrp; Grp) { }
        key(ByGrpK; Grp, K) { }
    }
}

${ckCu("CK Helper")}
{
    procedure Seed(List: Text)
    var
        R: Record "CK Row";
        P: Text;
        I: Integer;
    begin
        foreach P in List.Split(',') do begin
            I += 1;
            R.Init();
            R.K := CopyStr(P, 1, MaxStrLen(R.K));
            R.N := I;
            R.Insert();
        end;
    end;

    procedure SeedG(List: Text; Grps: Text)
    var
        R: Record "CK Row";
        Ks: List of [Text];
        Gs: List of [Text];
        I: Integer;
    begin
        Ks := List.Split(',');
        Gs := Grps.Split(',');
        for I := 1 to Ks.Count() do begin
            R.Init();
            R.K := CopyStr(Ks.Get(I), 1, MaxStrLen(R.K));
            R.Grp := CopyStr(Gs.Get(I), 1, MaxStrLen(R.Grp));
            R.N := I;
            R.Insert();
        end;
    end;

    procedure SeedTemp(var R: Record "CK Row" temporary; List: Text)
    var
        P: Text;
        I: Integer;
    begin
        foreach P in List.Split(',') do begin
            I += 1;
            R.Init();
            R.K := CopyStr(P, 1, MaxStrLen(R.K));
            R.N := I;
            R.Insert();
        end;
    end;

    procedure Walk(var R: Record "CK Row"): Text
    var
        S: Text;
    begin
        if not R.FindSet() then
            exit('(none)');
        repeat
            if S <> '' then
                S += ',';
            S += R.K;
        until R.Next() = 0;
        exit(S);
    end;

    procedure WalkG(var R: Record "CK Row"): Text
    var
        S: Text;
    begin
        if not R.FindSet() then
            exit('(none)');
        repeat
            if S <> '' then
                S += ',';
            S += R.Grp + ':' + R.K;
        until R.Next() = 0;
        exit(S);
    end;
}
`,
  handles: {},
  cells: CK_CELLS,
  // PR-612: 113 of 115 equal on bc1. Numeric-looking Code keys walk in plain string order on both, through every
  // FindSet, Next, Find, range, filter and secondary key here. The two differences are temporary records holding a
  // hyphen (Linux BC orders by character code; al-runner and BC's own database skip the hyphen): locale, not filed
  bcMeasured: { ...BC1_LINUX, task: "PR-612" },
};

/**
 * PR-616: what dates-formulas (PR-86) does not cover. Closing dates and 0D in a Date key, in SetRange and SetFilter
 * ranges, in Find and FindLast, in GetRangeMax and after a Modify; 0D against 1-1-1753; an invalid day; ISO weeks (option
 * 3) across a year end. Cells PR-86 already holds were dropped (the Opus review). Every name is invented (`DK`). Other
 * cells answer keys or Format(x, 0, 9); the two formatting cells are a group of their own (`Fmt`) and use one fixed
 * picture, never the session's culture.
 * Each table cell empties the table and seeds the same six rows in a scrambled order: R1 31-12-2024, R2 its closing
 * date, R3 1-1-2025, R4 0D, R5 30-12-2024, R6 its closing date.
 */
const DK_VARS = [
  'Row: Record "DK Row";',
  'TempRow: Record "DK Row" temporary;',
  'H: Codeunit "DK Helper";',
  "D: Date;",
  "T: Text;",
  "Ok: Boolean;",
];
const DK_D30 = dt(30, 12, 2024);
const DK_D31 = dt(31, 12, 2024);
const DK_C30 = `ClosingDate(${DK_D30})`;
const DK_C31 = `ClosingDate(${DK_D31})`;
const DK_SEED = ["Row.DeleteAll();", "H.Seed(Row);"];
const DK_SEED_TEMP = ["H.Seed(TempRow);"];
const dk = (type: string, method: string, setup: string[], answer: string): Cell =>
  dfc(type, method, "", DK_VARS, setup, answer);
const dkRow = (type: string, method: string, setup: string[], answer = "H.Walk(Row)"): Cell =>
  dk(type, method, [...DK_SEED, ...setup], answer);
const dkFind = (label: string, d: string, k: string, which: string): Cell =>
  dkRow(
    "Find",
    label,
    [
      "Row.SetCurrentKey(D);",
      `Row.D := ${d};`,
      `Row.K := ${al(k)};`,
      `Ok := Row.Find(${al(which)});`,
    ],
    `${n9("Ok")} + '|' + Row.K`,
  );
const dkIso = (d: number, m: number, y: number): Cell =>
  dk(
    "ISO",
    `Date2DWY ${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`,
    [`D := ${dt(d, m, y)};`],
    `${n9("Date2DWY(D, 1)")} + '|' + ${n9("Date2DWY(D, 2)")} + '|' + ${n9("Date2DWY(D, 3)")}`,
  );
const DK_PICTURE = "'<Closing><Year4>-<Month,2>-<Day,2>'";
const DK_CELLS: Cell[] = [
  // --- the order of a Date key holding 0D and closing dates ---
  dkRow("Order", "D asc", ["Row.SetCurrentKey(D);"]),
  dkRow("Order", "D desc", ["Row.SetCurrentKey(D);", "Row.Ascending(false);"]),
  dkRow(
    "Order",
    "D first last",
    ["Row.SetCurrentKey(D);", "Row.FindFirst();", "T := Row.K;", "Row.FindLast();"],
    "T + '|' + Row.K",
  ),
  // --- the same in a temporary record (the runtime's own comparer, no SQL) ---
  dk("Temp", "D asc", [...DK_SEED_TEMP, "TempRow.SetCurrentKey(D);"], "H.Walk(TempRow)"),
  dk(
    "Temp",
    "D desc",
    [...DK_SEED_TEMP, "TempRow.SetCurrentKey(D);", "TempRow.Ascending(false);"],
    "H.Walk(TempRow)",
  ),
  dk(
    "Temp",
    "SetRange 30 to 31",
    [...DK_SEED_TEMP, `TempRow.SetRange(D, ${DK_D30}, ${DK_D31});`],
    "H.Walk(TempRow)",
  ),
  // --- ranges and filters over the same rows (walked in primary-key order) ---
  ...(
    [
      ["SetRange 31", `Row.SetRange(D, ${DK_D31});`],
      ["SetRange C31", `Row.SetRange(D, ${DK_C31});`],
      ["SetRange 31 to C31", `Row.SetRange(D, ${DK_D31}, ${DK_C31});`],
      ["SetRange 30 to 31", `Row.SetRange(D, ${DK_D30}, ${DK_D31});`],
      ["SetRange 0D", "Row.SetRange(D, 0D);"],
      ["SetRange 0D to 30", `Row.SetRange(D, 0D, ${DK_D30});`],
      ["SetFilter 30..C30", `Row.SetFilter(D, '%1..%2', ${DK_D30}, ${DK_C30});`],
      ["SetFilter C30..", `Row.SetFilter(D, '%1..', ${DK_C30});`],
      ["SetFilter ..C30", `Row.SetFilter(D, '..%1', ${DK_C30});`],
      ["SetFilter ..30", `Row.SetFilter(D, '..%1', ${DK_D30});`],
      ["SetFilter <>0D", "Row.SetFilter(D, '<>%1', 0D);"],
      ["SetFilter >31", `Row.SetFilter(D, '>%1', ${DK_D31});`],
      ["SetFilter <C31", `Row.SetFilter(D, '<%1', ${DK_C31});`],
      ["SetFilter C30|C31", `Row.SetFilter(D, '%1|%2', ${DK_C30}, ${DK_C31});`],
    ] as const
  ).map(([label, filter]) => dkRow("Range", label, [filter])),
  // --- Find on the Date key, from a key value that is or is not there ---
  dkFind("=> from 31 blank", DK_D31, "", "=>"),
  dkFind("< from 31 blank", DK_D31, "", "<"),
  dkFind("> from 31 R1", DK_D31, "R1", ">"),
  // the review (d): the last entry up to a date, the period-end pattern
  dkRow(
    "Find",
    "FindLast up to 31",
    ["Row.SetCurrentKey(D);", `Row.SetFilter(D, '..%1', ${DK_D31});`, "Row.FindLast();"],
    "Row.K",
  ),
  // --- the review (a-c, e-h): more ranges, a write-back and the in-memory twins ---
  dkRow("Range", "SetRange 0D vs 1753", [
    "Row.Init();",
    "Row.K := 'R7';",
    `Row.D := ${dt(1, 1, 1753)};`,
    "Row.Insert();",
    "Row.SetRange(D, 0D);",
  ]),
  dkRow("Range", "SetRange reversed", [`Row.SetRange(D, ${DK_D31}, ${DK_D30});`]),
  dkRow(
    "Range",
    "GetRangeMax keeps C",
    [`Row.SetRange(D, ${DK_D30}, ${DK_C31});`],
    n9(`Row.GetRangeMax(D) = ${DK_C31}`),
  ),
  dkRow("Range", "exclude closing", [`Row.SetFilter(D, '<>%1&<>%2', ${DK_C30}, ${DK_C31});`]),
  dkRow("Modify", "C to normal", [
    "Row.Get('R2');",
    "Row.D := NormalDate(Row.D);",
    "Row.Modify();",
    `Row.SetRange(D, ${DK_D31});`,
  ]),
  dk(
    "Temp",
    "SetFilter ..C30",
    [...DK_SEED_TEMP, `TempRow.SetFilter(D, '..%1', ${DK_C30});`],
    "H.Walk(TempRow)",
  ),
  dk(
    "Temp",
    "SetRange C31",
    [...DK_SEED_TEMP, `TempRow.SetRange(D, ${DK_C31});`],
    "H.Walk(TempRow)",
  ),
  // --- a compare across a closing date (PR-86's ClosingDate cells hold the rest) ---
  dk("Compare", "C30 < 31", [], n9(`${DK_C30} < ${DK_D31}`)),
  // --- an invalid day (PR-86's DMY2Date cells hold the rest); plain, so a value that comes back is kept ---
  dk("Invalid", "DMY2Date 30 Feb 2024", [`D := ${dt(30, 2, 2024)};`], n9("D")),
  // the review: D set first, so "left alone" and "reset to 0D" differ
  dk(
    "Invalid",
    "Evaluate 2024-02-30",
    [`D := ${dt(1, 1, 2020)};`, "Ok := Evaluate(D, '2024-02-30', 9);"],
    `${n9("Ok")} + '|' + ${n9("D")}`,
  ),
  // --- ISO weeks across a year end: day, week and year (option 3) ---
  dkIso(31, 12, 2020),
  dkIso(3, 1, 2021),
  dkIso(4, 1, 2021),
  dkIso(31, 12, 2018),
  dkIso(30, 12, 2024),
  dkIso(31, 12, 2026),
  dkIso(1, 1, 2027),
  dk("ISO", "DWY2Date 4 53 2020", ["D := DWY2Date(4, 53, 2020);"], n9("D")),
  // --- formatting: kept apart, a fixed format only (the review: <Closing>, so the flag shows) ---
  dk("Fmt", "C31 picture", [], `Format(${DK_C31}, 0, ${DK_PICTURE})`),
  dk("Fmt", "0D picture", [], `'[' + Format(0D, 0, ${DK_PICTURE}) + ']'`),
];
export const DATE_KEYS: Family = {
  name: "date-keys",
  issue: "",
  known: [],
  testPermissions: "Disabled",
  extraIds: 1,
  support: `table 51000 "DK Row"
{
    fields
    {
        field(1; K; Code[10]) { }
        field(2; D; Date) { }
    }
    keys
    {
        key(PK; K) { Clustered = true; }
        key(ByD; D) { }
    }
}

codeunit ${51000 + 1 + DK_CELLS.length} "DK Helper"
{
    procedure Seed(var R: Record "DK Row")
    begin
        Add(R, 'R3', DMY2Date(1, 1, 2025));
        Add(R, 'R2', ClosingDate(DMY2Date(31, 12, 2024)));
        Add(R, 'R4', 0D);
        Add(R, 'R1', DMY2Date(31, 12, 2024));
        Add(R, 'R6', ClosingDate(DMY2Date(30, 12, 2024)));
        Add(R, 'R5', DMY2Date(30, 12, 2024));
    end;

    local procedure Add(var R: Record "DK Row"; K: Code[10]; D: Date)
    begin
        R.Init();
        R.K := K;
        R.D := D;
        R.Insert();
    end;

    procedure Walk(var R: Record "DK Row"): Text
    var
        S: Text;
    begin
        if not R.FindSet() then
            exit('(none)');
        repeat
            if S <> '' then
                S += ',';
            S += R.K;
        until R.Next() = 0;
        exit(S);
    end;
}
`,
  handles: {},
  cells: DK_CELLS,
  // PR-616: 44 of 44 equal on bc1, al-runner edge-39aee3ead. Closing dates and 0D order, filter and Find the same on
  // both, in the database and in a temporary record; both refuse to store 1-1-1753 in a Date field, with the same text
  bcMeasured: { ...BC1_LINUX, task: "PR-616" },
};

// --- PR-637: views, positions, marks and ranges of Record and RecordRef (invented identifiers, `RV`) ---
const RV_VARS = [
  'Row: Record "RV Row";',
  'Row2: Record "RV Row";',
  'H: Codeunit "RV Helper";',
  "RR: RecordRef;",
  "RR2: RecordRef;",
  "G: Guid;",
  "P: Text;",
  "Ok: Boolean;",
];
/** Every cell starts from the same six rows (K, Grp, N): R1 A 4, R2 B 2, R3 A 6, R4 B 1, R5 A 5, R6 B 3. */
const RV_SEED = ["Row.DeleteAll();", "H.Seed();"];
const rv = (type: string, method: string, setup: string[], answer: string): Cell =>
  dfc(type, method, "", RV_VARS, [...RV_SEED, ...setup], answer);
const RV_OPEN = 'RR.Open(Database::"RV Row");';
const RV_CELLS: Cell[] = [
  // --- RecordRef views: the text GetView gives, and what SetView selects ---
  rv("RRView", "GetView fresh", [RV_OPEN], "RR.GetView()"),
  rv(
    "RRView",
    "GetView after SetView",
    [RV_OPEN, "RR.SetView('SORTING(Grp,N) ORDER(Descending) WHERE(N=FILTER(2..4))');"],
    "RR.GetView() + '|' + RR.GetView(false)",
  ),
  rv(
    "RRView",
    "SetView walk",
    [RV_OPEN, "RR.SetView('SORTING(Grp,N) ORDER(Descending) WHERE(N=FILTER(2..4))');"],
    "H.WalkRR(RR)",
  ),
  rv(
    "RRView",
    "SetView lowercase",
    [RV_OPEN, "RR.SetView('sorting(Grp,N) where(Grp=const(B))');"],
    "H.WalkRR(RR)",
  ),
  rv(
    "RRView",
    "SetView field numbers",
    [RV_OPEN, "RR.SetView('SORTING(Field3) WHERE(Field2=FILTER(>3))');"],
    "H.WalkRR(RR)",
  ),
  rv(
    "RRView",
    "SetView empty after filter",
    [RV_OPEN, "RR.SetView('WHERE(Grp=CONST(A))');", "RR.SetView('');"],
    "H.WalkRR(RR) + '|' + RR.GetView()",
  ),
  // --- Record views: the text, and a view carried to another record ---
  rv("RecView", "GetView fresh", [], "Row.GetView()"),
  rv(
    "RecView",
    "GetView SetRange",
    ["Row.SetRange(N, 2, 4);"],
    "Row.GetView() + '|' + Row.GetView(false)",
  ),
  rv(
    "RecView",
    "GetView key desc filter",
    ["Row.SetCurrentKey(Grp, N);", "Row.Ascending(false);", "Row.SetFilter(Grp, 'A|B');"],
    "Row.GetView()",
  ),
  rv(
    "RecView",
    "round trip",
    ["Row.SetCurrentKey(Grp, N);", "Row.SetFilter(N, '>2');", "Row2.SetView(Row.GetView());"],
    "H.Walk(Row2)",
  ),
  rv(
    "RecView",
    "round trip via RecordRef",
    ["Row.SetFilter(Grp, 'B');", "RR.GetTable(Row);", "Row2.SetView(RR.GetView());"],
    "H.Walk(Row2)",
  ),
  rv("RecView", "SetView order only", ["Row.SetView('ORDER(Descending)');"], "H.Walk(Row)"),
  // the review (4): honored gives R1,R5; a literal `*5` gives R1 only
  rv("RecView", "SetView wildcard", ["Row.SetView('WHERE(K=FILTER(*5|R1))');"], "H.Walk(Row)"),
  rv(
    "RecView",
    "SetView replaces SetRange",
    // Grp B holds no N >= 4: replaced gives R1,R3,R5; combined gives (none)
    ["Row.SetRange(Grp, 'B');", "Row.SetView('WHERE(N=FILTER(>=4))');"],
    "H.Walk(Row) + '|' + Row.GetFilters()",
  ),
  // --- GetRangeMin: a range, a filter range, one value, no filter, an open filter, a Code field ---
  rv("Range", "GetRangeMin SetRange", ["Row.SetRange(N, 2, 5);"], n9("Row.GetRangeMin(N)")),
  rv(
    "Range",
    "GetRangeMin SetFilter range",
    ["Row.SetFilter(N, '3..7');"],
    n9("Row.GetRangeMin(N)"),
  ),
  rv("Range", "GetRangeMin one value", ["Row.SetRange(N, 4);"], n9("Row.GetRangeMin(N)")),
  rv("Range", "GetRangeMin no filter", [], n9("Row.GetRangeMin(N)")),
  rv("Range", "GetRangeMin open filter", ["Row.SetFilter(N, '>3');"], n9("Row.GetRangeMin(N)")),
  rv("Range", "GetRangeMin Code", ["Row.SetFilter(K, 'R2..R5');"], "Row.GetRangeMin(K)"),
  // --- RecordRef positions ---
  rv(
    "Pos",
    "GetPosition",
    [RV_OPEN, "RR.FindFirst();"],
    "RR.GetPosition() + '|' + RR.GetPosition(false)",
  ),
  rv(
    "Pos",
    "SetPosition numbers",
    [RV_OPEN, "RR.SetPosition('Field1=0(R4)');", "Ok := RR.Find('=');"],
    `${n9("Ok")} + '|' + H.KeyOf(RR)`,
  ),
  rv(
    "Pos",
    "SetPosition names",
    [RV_OPEN, "RR.SetPosition('K=CONST(R4)');", "Ok := RR.Find('=');"],
    `${n9("Ok")} + '|' + H.KeyOf(RR)`,
  ),
  rv(
    "Pos",
    "round trip",
    [
      RV_OPEN,
      "RR.FindLast();",
      "P := RR.GetPosition();",
      'RR2.Open(Database::"RV Row");',
      "RR2.SetPosition(P);",
      "Ok := RR2.Find('=');",
    ],
    `${n9("Ok")} + '|' + H.KeyOf(RR2)`,
  ),
  rv(
    "Pos",
    "SetPosition missing key",
    [RV_OPEN, "RR.SetPosition('Field1=0(R9)');", "Ok := RR.Find('=');"],
    n9("Ok"),
  ),
  // --- RecordRef navigation and metadata ---
  rv("RRNav", "FindLast", [RV_OPEN, "RR.FindLast();"], "H.KeyOf(RR)"),
  // the review (BLOCK 1): Grp A, so the filter shows (filtered R5, unfiltered R6)
  rv(
    "RRNav",
    "FindLast filtered",
    [RV_OPEN, "RR.SetView('WHERE(Grp=CONST(A))');", "RR.FindLast();"],
    "H.KeyOf(RR)",
  ),
  // the review (BLOCK 2): the key shows (Grp,N desc over Grp B ends at R4; primary-key desc at R2)
  rv(
    "RRNav",
    "FindLast key desc",
    [
      RV_OPEN,
      "RR.SetView('SORTING(Grp,N) ORDER(Descending) WHERE(Grp=CONST(B))');",
      "RR.FindLast();",
    ],
    "H.KeyOf(RR)",
  ),
  rv("RRNav", "FindLast empty", ["Row.DeleteAll();", RV_OPEN, "Ok := RR.FindLast();"], n9("Ok")),
  // a smoke cell: it shows only that LockTable does not raise, never what it locks
  rv("RRNav", "LockTable", [RV_OPEN, "RR.LockTable();", "RR.FindFirst();"], "H.KeyOf(RR)"),
  rv(
    "RRNav",
    "FieldExist",
    [RV_OPEN],
    `${n9("RR.FieldExist(1)")} + '|' + ${n9("RR.FieldExist(3)")} + '|' + ${n9("RR.FieldExist(99)")} + '|' + ${n9("RR.FieldExist(0)")}`,
  ),
  // the review (6-8): system fields, a position on a secondary key, a view carried by SetTable
  rv(
    "RRNav",
    "FieldExist system fields",
    [RV_OPEN],
    `${n9("RR.FieldExist(2000000000)")} + '|' + ${n9("RR.FieldExist(2000000001)")}`,
  ),
  rv(
    "Pos",
    "GetPosition secondary key",
    [RV_OPEN, "RR.SetView('SORTING(Grp,N)');", "RR.FindFirst();"],
    "RR.GetPosition() + '|' + RR.GetPosition(false)",
  ),
  rv(
    "RRView",
    "SetView then SetTable",
    [RV_OPEN, "RR.SetView('SORTING(Grp,N) WHERE(Grp=CONST(B))');", "RR.SetTable(Row2);"],
    "H.Walk(Row2)",
  ),
  rv("RRNav", "SystemIdNo", [RV_OPEN], n9("RR.SystemIdNo()")),
  rv(
    "RRNav",
    "GetBySystemId",
    ["Row.Get('R3');", "G := Row.SystemId;", RV_OPEN, "Ok := RR.GetBySystemId(G);"],
    `${n9("Ok")} + '|' + H.KeyOf(RR)`,
  ),
  rv(
    "RRNav",
    "GetBySystemId missing",
    [RV_OPEN, "Ok := RR.GetBySystemId('{00000000-0000-0000-0000-0000000000AB}');"],
    n9("Ok"),
  ),
  rv(
    "RecNav",
    "GetBySystemId",
    ["Row.Get('R5');", "G := Row.SystemId;", "Ok := Row2.GetBySystemId(G);"],
    `${n9("Ok")} + '|' + Row2.K`,
  ),
  // --- RecordRef marks ---
  rv(
    "Mark",
    "MarkedOnly walk",
    [
      RV_OPEN,
      "RR.SetPosition('Field1=0(R2)');",
      "RR.Find('=');",
      "RR.Mark(true);",
      "RR.SetPosition('Field1=0(R5)');",
      "RR.Find('=');",
      "RR.Mark(true);",
      "RR.MarkedOnly(true);",
    ],
    `H.WalkRR(RR) + '|' + ${n9("RR.MarkedOnly()")} + '|' + ${n9("RR.Count()")}`,
  ),
  rv(
    "Mark",
    "MarkedOnly none marked",
    [RV_OPEN, "RR.MarkedOnly(true);"],
    `${n9("RR.Count()")} + '|' + H.WalkRR(RR)`,
  ),
  rv(
    "Mark",
    "Reset clears marks",
    [RV_OPEN, "RR.FindFirst();", "RR.Mark(true);", "RR.Reset();", "RR.MarkedOnly(true);"],
    n9("RR.Count()"),
  ),
  // (ReadPermission/WritePermission left out, the review BLOCK 3: under TestPermissions = Disabled BC answers from the
  // server login's own permissions, so the answer is the server's; it belongs in a permission-denial family)
  // --- ChangeCompany: reads only, never a write in another company ---
  rv(
    "Company",
    "own company",
    ["Ok := Row2.ChangeCompany(CompanyName());"],
    `${n9("Ok")} + '|' + ${n9("Row2.Count()")}`,
  ),
  rv("Company", "unknown company", [], n9("Row2.ChangeCompany('RV No Such Company')")),
];
export const RECORD_VIEWS: Family = {
  name: "record-views",
  issue: "",
  known: [],
  testPermissions: "Disabled",
  extraIds: 1,
  support: `table 51000 "RV Row"
{
    fields
    {
        field(1; K; Code[10]) { }
        field(2; N; Integer) { }
        field(3; Grp; Code[10]) { }
    }
    keys
    {
        key(PK; K) { Clustered = true; }
        key(ByGrp; Grp, N) { }
    }
}

codeunit ${51000 + 1 + RV_CELLS.length} "RV Helper"
{
    procedure Seed()
    begin
        Add('R1', 'A', 4);
        Add('R2', 'B', 2);
        Add('R3', 'A', 6);
        Add('R4', 'B', 1);
        Add('R5', 'A', 5);
        Add('R6', 'B', 3);
    end;

    local procedure Add(K: Code[10]; Grp: Code[10]; N: Integer)
    var
        R: Record "RV Row";
    begin
        R.Init();
        R.K := K;
        R.Grp := Grp;
        R.N := N;
        R.Insert();
    end;

    procedure Walk(var R: Record "RV Row"): Text
    var
        S: Text;
    begin
        if not R.FindSet() then
            exit('(none)');
        repeat
            if S <> '' then
                S += ',';
            S += R.K;
        until R.Next() = 0;
        exit(S);
    end;

    procedure WalkRR(var RR: RecordRef): Text
    var
        S: Text;
    begin
        if not RR.FindSet() then
            exit('(none)');
        repeat
            if S <> '' then
                S += ',';
            S += KeyOf(RR);
        until RR.Next() = 0;
        exit(S);
    end;

    procedure KeyOf(var RR: RecordRef): Text
    begin
        exit(Format(RR.Field(1).Value()));
    end;
}
`,
  handles: {},
  cells: RV_CELLS,
  // PR-637: 43 of 43 equal on bc1, al-runner edge-39aee3ead. Views, positions, marks, GetRangeMin (also over `>3` and
  // with no filter), FieldExist and GetBySystemId give the same answers on both, `GetView(false)`'s `ORDER(1)` included
  bcMeasured: { ...BC1_LINUX, task: "PR-637" },
};

// --- PR-638: IsolatedStorage (invented identifiers, `IS`) ---
// Whether BC rolls an isolated storage write back was unmeasured before this (R890 is the between-tests case), so no
// cell may leave a key behind on a shared server: each one computes its answer into T, then deletes every key it can
// have written (`H.Clean()`, in all four scopes) BEFORE the final Error. Uninstalling the app with its data removes the
// rest. Exception: a cell whose body raises (Enc.Len215 on BC, Enc.Len216 on both) never reaches its trailing Clean;
// it relies on the rollback, which the Txn cells measured on bc1 (BC rolls the write back), and on FinalClean.
const IS_VARS = [
  'H: Codeunit "IS Helper";',
  'Row: Record "IS Row";',
  "V: Text;",
  "T: Text;",
  "Ok: Boolean;",
];
/** A cell: clean, the body (which sets T), clean again, answer T. */
const isc = (type: string, method: string, body: string[]): Cell =>
  dfc(type, method, "", IS_VARS, ["H.Clean();", ...body, "H.Clean();"], "T");
const IS_SCOPES = ["Module", "Company", "User", "CompanyAndUser"];
/** `Contains(key, scope)` in each of the four scopes, joined by `|`. */
const isAllScopes = (key: string): string =>
  `T := ${IS_SCOPES.map((s) => n9(`IsolatedStorage.Contains('${key}', DataScope::${s})`)).join(" + '|' + ")};`;
const IS_CELLS: Cell[] = [
  // --- Basic: Set/Get/Contains/Delete in the default scope ---
  isc("Basic", "SetGet", [
    "Ok := IsolatedStorage.Set('IS-A', 'v1');",
    `T := ${n9("Ok")};`,
    "Ok := IsolatedStorage.Get('IS-A', V);",
    `T += '|' + ${n9("Ok")} + '|' + V;`,
  ]),
  isc("Basic", "GetMissing", [
    "V := 'keep';",
    "Ok := IsolatedStorage.Get('IS-B', V);",
    `T := ${n9("Ok")} + '|' + V;`,
  ]),
  isc("Basic", "ContainsCycle", [
    `T := ${n9("IsolatedStorage.Contains('IS-A')")};`,
    "IsolatedStorage.Set('IS-A', 'x');",
    `T += '|' + ${n9("IsolatedStorage.Contains('IS-A')")};`,
    "IsolatedStorage.Delete('IS-A');",
    `T += '|' + ${n9("IsolatedStorage.Contains('IS-A')")};`,
  ]),
  isc("Basic", "DeleteMissing", [`T := ${n9("IsolatedStorage.Delete('IS-B')")};`]),
  isc("Basic", "DeleteExisting", [
    "IsolatedStorage.Set('IS-A', 'x');",
    `T := ${n9("IsolatedStorage.Delete('IS-A')")} + '|' + ${n9("IsolatedStorage.Contains('IS-A')")};`,
  ]),
  isc("Basic", "Overwrite", [
    "IsolatedStorage.Set('IS-A', 'v1');",
    "IsolatedStorage.Set('IS-A', 'v2');",
    "IsolatedStorage.Get('IS-A', V);",
    "T := V;",
  ]),
  isc("Basic", "EmptyValue", [
    "IsolatedStorage.Set('IS-A', '');",
    "V := 'keep';",
    "Ok := IsolatedStorage.Get('IS-A', V);",
    `T := ${n9("IsolatedStorage.Contains('IS-A')")} + '|' + ${n9("Ok")} + '|[' + V + ']';`,
  ]),
  isc("Basic", "LongValue", [
    "V := PadStr('', 5000, 'y');",
    "IsolatedStorage.Set('IS-A', V);",
    "Clear(V);",
    "IsolatedStorage.Get('IS-A', V);",
    `T := ${n9("StrLen(V)")} + '|' + CopyStr(V, 4999);`,
  ]),
  // the long key is cleaned here only (the review: if BC refused it in Contains, a shared Clean would fail every cell)
  isc("Basic", "Key200", [
    "H.CleanKey(H.Long200());",
    "Ok := IsolatedStorage.Set(H.Long200(), 'x');",
    `T := ${n9("Ok")} + '|' + ${n9("IsolatedStorage.Contains(H.Long200())")};`,
    "H.CleanKey(H.Long200());",
  ]),
  // data only, never filed: key case may follow the database collation, a server setting (the review)
  isc("Basic", "KeyCase", [
    "IsolatedStorage.Set('IS-A', 'up');",
    "V := '';",
    "Ok := IsolatedStorage.Get('is-a', V);",
    `T := ${n9("IsolatedStorage.Contains('is-a')")} + '|' + ${n9("Ok")} + '|' + V;`,
  ]),
  // --- Scope: where a key set in one DataScope is visible ---
  isc("Scope", "DefaultIsModule", ["IsolatedStorage.Set('IS-S', 'm');", isAllScopes("IS-S")]),
  isc("Scope", "CompanyOnly", [
    "IsolatedStorage.Set('IS-S', 'c', DataScope::Company);",
    isAllScopes("IS-S"),
  ]),
  isc("Scope", "UserOnly", [
    "IsolatedStorage.Set('IS-S', 'u', DataScope::User);",
    isAllScopes("IS-S"),
  ]),
  isc("Scope", "CompanyAndUserOnly", [
    "IsolatedStorage.Set('IS-S', 'cu', DataScope::CompanyAndUser);",
    isAllScopes("IS-S"),
  ]),
  isc("Scope", "SameKeyTwoScopes", [
    "IsolatedStorage.Set('IS-S', 'm', DataScope::Module);",
    "IsolatedStorage.Set('IS-S', 'c', DataScope::Company);",
    "IsolatedStorage.Get('IS-S', DataScope::Module, V);",
    "T := V;",
    "IsolatedStorage.Get('IS-S', DataScope::Company, V);",
    "T += '|' + V;",
  ]),
  isc("Scope", "DeleteWrongScope", [
    "IsolatedStorage.Set('IS-S', 'm');",
    `T := ${n9("IsolatedStorage.Delete('IS-S', DataScope::Company)")} + '|' + ${n9("IsolatedStorage.Contains('IS-S')")};`,
  ]),
  // --- Txn: does a rollback take an isolated storage write with it? A table row is the control ---
  isc("Txn", "AssertErrorRollback", [
    "Row.DeleteAll();",
    "Row.K := 'R1';",
    "Row.Insert();",
    "IsolatedStorage.Set('IS-AE', 'x');",
    "asserterror Error('IS boom');",
    `T := ${n9("Row.Count()")} + '|' + ${n9("IsolatedStorage.Contains('IS-AE')")};`,
  ]),
  isc("Txn", "AssertErrorIsOnly", [
    "IsolatedStorage.Set('IS-AE', 'x');",
    "asserterror Error('IS boom');",
    `T := ${n9("IsolatedStorage.Contains('IS-AE')")};`,
  ]),
  // `if Codeunit.Run` needs no write before it in the transaction, so this cell reads first and cleans only after
  dfc(
    "Txn",
    "CodeunitRunRollback",
    "",
    IS_VARS,
    [
      "if IsolatedStorage.Contains('IS-RB') then T := 'dirty|';",
      'Ok := Codeunit.Run(Codeunit::"IS Setter");',
      `T += ${n9("Ok")} + '|' + ${n9("Row.Get('R9')")} + '|' + ${n9("IsolatedStorage.Contains('IS-RB')")};`,
      "H.Clean();",
    ],
    "T",
  ),
  // --- Enc: SetEncrypted. Enc.Config reads the server's configuration and is never filed ---
  isc("Enc", "Config", [
    `T := ${n9("EncryptionEnabled()")} + '|' + ${n9("EncryptionKeyExists()")};`,
  ]),
  isc("Enc", "RoundTrip", [
    "Ok := IsolatedStorage.SetEncrypted('IS-E', 'secret');",
    `T := ${n9("Ok")};`,
    "Ok := IsolatedStorage.Get('IS-E', V);",
    `T += '|' + ${n9("Ok")} + '|' + V;`,
  ]),
  isc("Enc", "Contains", [
    "IsolatedStorage.SetEncrypted('IS-E', 's');",
    `T := ${n9("IsolatedStorage.Contains('IS-E')")} + '|' + ${n9("IsolatedStorage.Contains('IS-E', DataScope::Company)")};`,
  ]),
  isc("Enc", "Len215", [
    "Ok := IsolatedStorage.SetEncrypted('IS-E', PadStr('', 215, 'z'));",
    "IsolatedStorage.Get('IS-E', V);",
    `T := ${n9("Ok")} + '|' + ${n9("StrLen(V)")};`,
  ]),
  isc("Enc", "Len216", [
    "Ok := IsolatedStorage.SetEncrypted('IS-E', PadStr('', 216, 'z'));",
    `T := ${n9("Ok")} + '|' + ${n9("IsolatedStorage.Contains('IS-E')")};`,
  ]),
  isc("Enc", "ThenPlain", [
    "IsolatedStorage.SetEncrypted('IS-E', 's');",
    "IsolatedStorage.Set('IS-E', 'p');",
    "IsolatedStorage.Get('IS-E', V);",
    "T := V;",
  ]),
  isc("Enc", "Scope", [
    "IsolatedStorage.SetEncrypted('IS-E', 'c', DataScope::Company);",
    "IsolatedStorage.Get('IS-E', DataScope::Company, V);",
    `T := V + '|' + ${n9("IsolatedStorage.Contains('IS-E')")};`,
  ]),
  isc("Enc", "Delete", [
    "IsolatedStorage.SetEncrypted('IS-E', 's');",
    `T := ${n9("IsolatedStorage.Delete('IS-E')")} + '|' + ${n9("IsolatedStorage.Contains('IS-E')")};`,
  ]),
  // the last cell cleans after all the others (the review); run the family in one batch, in id order
  isc("Zz", "FinalClean", ["T := 'clean';"]),
];
const IS_KEYS = ["IS-A", "is-a", "IS-B", "IS-S", "IS-E", "IS-RB", "IS-AE"];
export const ISOLATED_STORAGE: Family = {
  name: "isolated-storage",
  issue: "",
  known: [],
  testPermissions: "Disabled",
  extraIds: 2,
  support: `table 51000 "IS Row"
{
    fields { field(1; K; Code[10]) { } }
    keys { key(PK; K) { Clustered = true; } }
}

codeunit ${51000 + 1 + IS_CELLS.length} "IS Helper"
{
    procedure Clean()
    begin
${IS_KEYS.map((k) => `        CleanKey('${k}');`).join("\n")}
    end;

    procedure CleanKey(K: Text)
    begin
${IS_SCOPES.map((s) => `        if IsolatedStorage.Contains(K, DataScope::${s}) then\n            IsolatedStorage.Delete(K, DataScope::${s});`).join("\n")}
    end;

    procedure Long200(): Text
    begin
        exit(PadStr('IS-L', 200, 'x'));
    end;
}

codeunit ${51000 + 2 + IS_CELLS.length} "IS Setter"
{
    trigger OnRun()
    var
        Row: Record "IS Row";
    begin
        Row.K := 'R9';
        Row.Insert();
        IsolatedStorage.Set('IS-RB', 'x');
        Error('IS setter fails');
    end;
}
`,
  handles: {},
  cells: IS_CELLS,
  // PR-638: 27 of 28 equal on bc1, al-runner edge-39aee3ead; Enc.Len215 refused by al-runner (BC: "Unknown error"; data
  // only, Linux BC). Enc.Config reads true|true, so the other Enc cells stand. Both roll an isolated storage write back
  // with asserterror and with a failed Codeunit.Run
  bcMeasured: { ...BC1_LINUX, task: "PR-638" },
};

// --- PR-638: ArrayLen over one, two and three dimensions, a variable dimension, and array kinds (invented, `AL`) ---
const AL_VARS = [
  "A1: array[5] of Integer;",
  "A2: array[3, 4] of Integer;",
  "A3: array[2, 3, 4] of Decimal;",
  "AT: array[7] of Text[10];",
  "AC: array[6] of Code[10];",
  "AR: array[4] of Record Integer;",
  "D: Integer;",
  "I: Integer;",
  "J: Integer;",
  "S: Integer;",
];
const alc = (method: string, setup: string[], answer: string, procs?: string[]): Cell => ({
  ...dfc("ArrayLen", method, "", AL_VARS, setup, answer),
  ...(procs !== undefined ? { procs } : {}),
});
const ARRAY_LEN_CELLS: Cell[] = [
  alc("One", [], n9("ArrayLen(A1)")),
  alc("OneDim1", [], n9("ArrayLen(A1, 1)")),
  alc("TwoNoDim", [], n9("ArrayLen(A2)")),
  alc("TwoDim1", [], n9("ArrayLen(A2, 1)")),
  alc("TwoDim2", [], n9("ArrayLen(A2, 2)")),
  alc("ThreeNoDim", [], n9("ArrayLen(A3)")),
  alc("ThreeDim2", [], n9("ArrayLen(A3, 2)")),
  alc("ThreeDim3", [], n9("ArrayLen(A3, 3)")),
  // a dimension given as a variable: one in range (the review: else "not supported" and "out of range handled wrongly"
  // cannot be told apart), then three the array lacks (a literal one may be refused at compile time). Those answer
  // whether it raised, never BC's error text (the user's language)
  alc("TwoDimVar2", ["D := 2;"], n9("ArrayLen(A2, D)")),
  alc("TwoDimVar3", ["D := 3;", "asserterror S := ArrayLen(A2, D);"], "'err'"),
  alc("TwoDimVar0", ["D := 0;", "asserterror S := ArrayLen(A2, D);"], "'err'"),
  alc("OneDimVar2", ["D := 2;", "asserterror S := ArrayLen(A1, D);"], "'err'"),
  alc("Text", [], n9("ArrayLen(AT)")),
  alc("Record", [], n9("ArrayLen(AR)")),
  alc("VarParam", [], n9("Len(AC)"), [
    "local procedure Len(var X: array[6] of Code[10]): Integer\n    begin\n        exit(ArrayLen(X));\n    end;",
  ]),
  alc(
    "LoopSum",
    [
      "for I := 1 to ArrayLen(A1) do",
      "    A1[I] := I;",
      "for I := 1 to ArrayLen(A1) do",
      "    S += A1[I];",
    ],
    n9("S"),
  ),
  alc(
    "NestedLoop",
    [
      "for I := 1 to ArrayLen(A2, 1) do",
      "    for J := 1 to ArrayLen(A2, 2) do",
      "        A2[I, J] := 1;",
      "for I := 1 to ArrayLen(A2, 1) do",
      "    for J := 1 to ArrayLen(A2, 2) do",
      "        S += A2[I, J];",
    ],
    n9("S"),
  ),
];
export const ARRAY_LEN: Family = {
  name: "array-len",
  issue: "",
  known: [],
  testPermissions: "Disabled",
  support: "",
  handles: {},
  cells: ARRAY_LEN_CELLS,
  // PR-638: 13 of 17 equal on bc1, al-runner edge-39aee3ead; the 4 with a variable dimension refused by al-runner (#10152)
  bcMeasured: { ...BC1_LINUX, task: "PR-638" },
};

// --- PR-652: notifications without Send, ErrorInfo actions and call stacks, and Database.IsInWriteTransaction (invented,
// `NW`). Picked by `census-builtin-use.ts` (typed keys) as DO's most-reached built-ins no family covered. Every
// IsInWriteTransaction cell but Wtx.AtStart puts the state it asks about in place first; AtStart reads what the runner
// left. The cells whose answer depends on the runner are pre-committed in NW_RUNNER_DEPENDENT. A Row key is always a
// fresh Guid, so no cell deletes (a write) to clean. ---
const NW_VARS = [
  "N: Notification;",
  "N2: Notification;",
  "EI: ErrorInfo;",
  "EI2: ErrorInfo;",
  'Row: Record "NW Row";',
  'TRow: Record "NW Row" temporary;',
  "RR: RecordRef;",
  "T: Text;",
  "Ok: Boolean;",
];
const NW_ID = "'{0D6F1E2A-1111-4222-8333-444455556666}'";
const nwNewRow = ["Row.Init();", "Row.K := CreateGuid();", "Row.Insert();"];
const nwWtx = n9("IsInWriteTransaction()");
const nwc = (
  type: string,
  method: string,
  setup: string[],
  answer: string,
  extra: { handlers?: string[]; globals?: string[]; procs?: string[] } = {},
): Cell => ({
  // only the variables the cell names, so a Notification declaration does not make every cell a path cell (PR-531)
  ...dfc(
    type,
    method,
    "",
    NW_VARS.filter((v) =>
      new RegExp(`\\b${v.split(":")[0]?.trim() ?? ""}\\b`).test([...setup, answer].join("\n")),
    ),
    setup,
    answer,
  ),
  ...(extra.handlers !== undefined ? { handlers: extra.handlers } : {}),
  ...(extra.globals !== undefined ? { globals: extra.globals } : {}),
  ...(extra.procs !== undefined ? { procs: extra.procs } : {}),
});
/** A SendNotificationHandler whose body is `body` (it may set the cell's global G). */
const nwNotify = (body: string): string =>
  handler("SendNotificationHandler", "OnNotify(var N: Notification): Boolean", body);
/**
 * The review: BC's test framework treats Recall as UI too. A bound RecallNotificationHandler sets G and returns `ret`;
 * the unbound Recall cells measure the handler rule itself.
 */
const nwRecall = (ret: boolean): string =>
  handler(
    "RecallNotificationHandler",
    "OnRecall(var N: Notification): Boolean",
    `G += 'r';\n        exit(${ret});`,
  );
const NW_G = ["G: Text;"];
const NW_COLLECT = (body: string[]): string =>
  [
    "[ErrorBehavior(ErrorBehavior::Collect)]",
    "    local procedure NwCollProc(): Text",
    "    var",
    "        CE: ErrorInfo;",
    "        L: List of [ErrorInfo];",
    "        R: Text;",
    "    begin",
    ...body.map((s) => `        ${s}`),
    "        exit(R);",
    "    end;",
  ].join("\n");
const NW_CELLS: Cell[] = [
  // --- Ntf: a Notification's own state, with no Send ---
  nwc("Ntf", "IdDefault", [], n9("IsNullGuid(N.Id)")),
  nwc("Ntf", "IdSet", [`N.Id := ${NW_ID};`], "Format(N.Id)"),
  nwc("Ntf", "SetGet", ["N.SetData('k', 'v1');"], "N.GetData('k')"),
  nwc("Ntf", "GetMissing", [], "'[' + N.GetData('nope') + ']'"),
  nwc(
    "Ntf",
    "HasData",
    ["T := Format(N.HasData('k'), 0, 9);", "N.SetData('k', 'v');"],
    `T + '|' + ${n9("N.HasData('k')")}`,
  ),
  nwc("Ntf", "Overwrite", ["N.SetData('k', 'v1');", "N.SetData('k', 'v2');"], "N.GetData('k')"),
  nwc(
    "Ntf",
    "NameCase",
    ["N.SetData('Key', 'v');"],
    `'[' + N.GetData('KEY') + ']|' + ${n9("N.HasData('key')")}`,
  ),
  nwc("Ntf", "EmptyName", ["N.SetData('', 'e');"], "'[' + N.GetData('') + ']'"),
  nwc("Ntf", "LongValue", ["N.SetData('k', PadStr('', 3000, 'x'));"], n9("StrLen(N.GetData('k'))")),
  nwc(
    "Ntf",
    "CopyIsValue",
    ["N.SetData('k', 'a');", "N2 := N;", "N2.SetData('k', 'b');"],
    "N.GetData('k') + '|' + N2.GetData('k')",
  ),
  nwc(
    "Ntf",
    "Clear",
    [`N.Id := ${NW_ID};`, "N.SetData('k', 'a');", "N.Message('m');", "Clear(N);"],
    `'[' + N.GetData('k') + '|' + N.Message() + ']|' + ${n9("IsNullGuid(N.Id)")}`,
  ),
  nwc("Ntf", "MessageDefault", [], "'[' + N.Message() + ']'"),
  nwc("Ntf", "ScopeDefault", [], `Format(N.Scope()) + '|' + ${n9("N.Scope()")}`),
  nwc(
    "Ntf",
    "ScopeLocal",
    ["N.Scope(NotificationScope::LocalScope);"],
    `Format(N.Scope()) + '|' + ${n9("N.Scope()")}`,
  ),
  nwc(
    "Ntf",
    "ScopeGlobal",
    ["N.Scope(NotificationScope::GlobalScope);"],
    `Format(N.Scope()) + '|' + ${n9("N.Scope()")}`,
  ),
  // --- Act: AddAction is validated when? (no getter: the answer is whether it raised) ---
  nwc("Act", "Valid", ["N.AddAction('Go', Codeunit::\"NW Actions\", 'OnNote');"], "'ok'"),
  nwc("Act", "Tooltip", ["N.AddAction('Go', Codeunit::\"NW Actions\", 'OnNote', 'Tip');"], "'ok'"),
  nwc(
    "Act",
    "UnknownMethod",
    ["N.AddAction('Go', Codeunit::\"NW Actions\", 'NoSuchMethod');"],
    "'ok'",
  ),
  nwc("Act", "CodeunitZero", ["N.AddAction('Go', 0, 'OnNote');"], "'ok'"),
  nwc("Act", "EmptyCaption", ["N.AddAction('', Codeunit::\"NW Actions\", 'OnNote');"], "'ok'"),
  // --- Send: Recall, and what a SendNotificationHandler sees. A handled Recall's handler returns the value Recall would
  // not otherwise be expected to give, so the answer shows whose value Recall returned ---
  nwc("Send", "RecallUnsent", [], n9("N.Recall()")),
  nwc("Send", "RecallUnsentHandled", [], `${n9("N.Recall()")} + '|' + G`, {
    globals: NW_G,
    handlers: [nwRecall(true)],
  }),
  nwc("Send", "RecallUnsentId", [`N.Id := ${NW_ID};`], n9("N.Recall()")),
  nwc("Send", "RecallUnsentIdHandled", [`N.Id := ${NW_ID};`], `${n9("N.Recall()")} + '|' + G`, {
    globals: NW_G,
    handlers: [nwRecall(true)],
  }),
  nwc(
    "Send",
    "SendThenRecall",
    [`N.Id := ${NW_ID};`, "N.Message('m');", "N.Send();"],
    `${n9("N.Recall()")} + '|' + G`,
    { globals: NW_G, handlers: [nwNotify("G := 's';")] },
  ),
  nwc(
    "Send",
    "SendThenRecallHandled",
    [`N.Id := ${NW_ID};`, "N.Message('m');", "N.Send();"],
    `${n9("N.Recall()")} + '|' + G`,
    { globals: NW_G, handlers: [nwNotify("G := 's';"), nwRecall(false)] },
  ),
  nwc("Send", "SendReturnTrue", ["N.Message('m');", "Ok := N.Send();"], `${n9("Ok")} + '|' + G`, {
    globals: NW_G,
    handlers: [nwNotify("G := 's';\n        exit(true);")],
  }),
  nwc("Send", "SendReturnFalse", ["N.Message('m');", "Ok := N.Send();"], `${n9("Ok")} + '|' + G`, {
    globals: NW_G,
    handlers: [nwNotify("G := 's';\n        exit(false);")],
  }),
  nwc("Send", "HandlerSeesData", ["N.SetData('k', 'v');", "N.Message('m');", "N.Send();"], "G", {
    globals: NW_G,
    handlers: [nwNotify("G := N.GetData('k') + '|' + N.Message();")],
  }),
  nwc(
    "Send",
    "HandlerSeesScope",
    ["N.Scope(NotificationScope::LocalScope);", "N.Message('m');", "N.Send();"],
    "G",
    { globals: NW_G, handlers: [nwNotify("G := Format(N.Scope(), 0, 9);")] },
  ),
  nwc(
    "Send",
    "SendAssignsId",
    ["N.Message('m');", "N.Send();"],
    `G + '|' + ${n9("IsNullGuid(N.Id)")}`,
    { globals: NW_G, handlers: [nwNotify("G := Format(IsNullGuid(N.Id), 0, 9);")] },
  ),
  nwc(
    "Send",
    "GlobalScope",
    ["N.Scope(NotificationScope::GlobalScope);", "N.Message('m');", "N.Send();"],
    "'sent|' + G",
    { globals: NW_G, handlers: [nwNotify("G := 'h';")] },
  ),
  nwc(
    "Send",
    "HandlerWritesBack",
    ["N.SetData('k', 'a');", "N.Message('m');", "N.Send();"],
    "N.GetData('k') + '|' + G",
    { globals: NW_G, handlers: [nwNotify("N.SetData('k', 'h');\n        G := 's';")] },
  ),
  nwc(
    "Send",
    "WithAction",
    ["N.Message('m');", "N.AddAction('Go', Codeunit::\"NW Actions\", 'OnNote');", "N.Send();"],
    "'sent|' + G",
    { globals: NW_G, handlers: [nwNotify("G := 'h';")] },
  ),
  nwc(
    "Send",
    "TwiceRecall",
    [`N.Id := ${NW_ID};`, "N.Message('m');", "N.Send();", "N.Send();"],
    `${n9("N.Recall()")} + '|' + G`,
    { globals: NW_G, handlers: [nwNotify("G += 's';"), nwRecall(false)] },
  ),
  // --- Err: ErrorInfo.AddAction, then the error raised (the action never runs) ---
  nwc(
    "Err",
    "ActionThenError",
    [
      "EI := ErrorInfo.Create('NT boom');",
      "EI.AddAction('Fix', Codeunit::\"NW Actions\", 'OnErr');",
      "asserterror Error(EI);",
    ],
    "GetLastErrorText()",
  ),
  nwc(
    "Err",
    "ActionUnknownMethod",
    [
      "EI := ErrorInfo.Create('NT boom');",
      "EI.AddAction('Fix', Codeunit::\"NW Actions\", 'NoSuchMethod');",
      "asserterror Error(EI);",
    ],
    "GetLastErrorText()",
  ),
  nwc(
    "Err",
    "ActionCodeunitZero",
    [
      "EI := ErrorInfo.Create('NT boom');",
      "EI.AddAction('Fix', 0, 'OnErr');",
      "asserterror Error(EI);",
    ],
    "GetLastErrorText()",
  ),
  nwc(
    "Err",
    "TwoActions",
    [
      "EI := ErrorInfo.Create('NT boom');",
      "EI.AddAction('A', Codeunit::\"NW Actions\", 'OnErr');",
      "EI.AddAction('B', Codeunit::\"NW Actions\", 'OnErr', 'Tip');",
      "asserterror Error(EI);",
    ],
    "GetLastErrorText()",
  ),
  nwc(
    "Err",
    "ActionOnCopy",
    [
      "EI := ErrorInfo.Create('NT boom');",
      "EI.AddAction('A', Codeunit::\"NW Actions\", 'OnErr');",
      "EI2 := EI;",
      "EI2.Message('NT copy');",
      "asserterror Error(EI2);",
    ],
    "GetLastErrorText() + '|' + EI.Message",
  ),
  nwc(
    "Err",
    "NavigationAction",
    [
      "EI := ErrorInfo.Create('NT boom');",
      "EI.AddNavigationAction('Open');",
      "asserterror Error(EI);",
    ],
    "GetLastErrorText()",
  ),
  // --- Stack: ErrorInfo.Callstack. The text is runner rendering; the cells answer only empty or not, and a name ---
  nwc("Stack", "Fresh", [], "'[' + EI.Callstack() + ']'"),
  nwc("Stack", "Created", ["EI := ErrorInfo.Create('NT x');"], "'[' + EI.Callstack() + ']'"),
  nwc("Stack", "Collected", [], "NwCollProc()", {
    procs: [
      NW_COLLECT([
        "CE := ErrorInfo.Create('NT c');",
        "CE.Collectible := true;",
        "Error(CE);",
        "L := GetCollectedErrors(true);",
        "L.Get(1, CE);",
        // the procedure's own name, which neither the codeunit name nor the test names contain (the review)
        "R := Format(CE.Callstack() <> '', 0, 9) + '|' + Format(CE.Callstack().Contains('NwCollProc'), 0, 9);",
      ]),
    ],
  }),
  nwc("Stack", "CollectedAction", [], "NwCollProc()", {
    procs: [
      NW_COLLECT([
        "CE := ErrorInfo.Create('NT c');",
        "CE.Collectible := true;",
        "CE.AddAction('Fix', Codeunit::\"NW Actions\", 'OnErr');",
        "Error(CE);",
        "L := GetCollectedErrors(true);",
        "L.Get(1, CE);",
        "R := Format(L.Count(), 0, 9) + '|' + CE.Message + '|' + Format(HasCollectedErrors(), 0, 9);",
      ]),
    ],
  }),
  // --- Wtx: Database.IsInWriteTransaction after a state the cell sets up ---
  nwc("Wtx", "AtStart", [], nwWtx),
  nwc("Wtx", "AfterInsert", nwNewRow, nwWtx),
  nwc("Wtx", "Qualified", nwNewRow, n9("Database.IsInWriteTransaction()")),
  // the read cells answer whether a row was found too: rows other cells committed may be there (the review)
  nwc("Wtx", "AfterRead", ["Ok := Row.FindFirst();"], `${n9("Ok")} + '|' + ${nwWtx}`),
  nwc("Wtx", "AfterGetMissing", ["if Row.Get(CreateGuid()) then;"], nwWtx),
  nwc(
    "Wtx",
    "AfterTempInsert",
    ["TRow.Init();", "TRow.K := CreateGuid();", "TRow.Insert();"],
    nwWtx,
  ),
  nwc("Wtx", "AfterLockTable", ["Row.LockTable();"], nwWtx),
  nwc(
    "Wtx",
    "AfterLockTableRead",
    ["Row.LockTable();", "Ok := Row.FindFirst();"],
    `${n9("Ok")} + '|' + ${nwWtx}`,
  ),
  nwc(
    "Wtx",
    "AfterUpdLockRead",
    ["Row.ReadIsolation := IsolationLevel::UpdLock;", "Ok := Row.FindFirst();"],
    `${n9("Ok")} + '|' + ${nwWtx}`,
  ),
  nwc("Wtx", "AfterCommitOnly", ["Commit();"], nwWtx),
  nwc("Wtx", "AfterInsertCommit", [...nwNewRow, "Commit();"], nwWtx),
  nwc("Wtx", "AfterCommitInsert", [...nwNewRow, "Commit();", ...nwNewRow], nwWtx),
  nwc("Wtx", "AfterRollback", [...nwNewRow, "asserterror Error('NT');"], nwWtx),
  nwc("Wtx", "AfterRollbackInsert", [...nwNewRow, "asserterror Error('NT');", ...nwNewRow], nwWtx),
  nwc("Wtx", "AfterDeleteAllEmpty", ["Row.SetRange(K, CreateGuid());", "Row.DeleteAll();"], nwWtx),
  nwc(
    "Wtx",
    "AfterModifyAllEmpty",
    ["Row.SetRange(K, CreateGuid());", "Row.ModifyAll(V, 'x');"],
    nwWtx,
  ),
  nwc(
    "Wtx",
    "AfterRecordRefInsert",
    ['RR.Open(Database::"NW Row");', "RR.Field(1).Value := CreateGuid();", "RR.Insert();"],
    nwWtx,
  ),
  nwc(
    "Wtx",
    "AfterTempRecordRefInsert",
    ['RR.Open(Database::"NW Row", true);', "RR.Field(1).Value := CreateGuid();", "RR.Insert();"],
    nwWtx,
  ),
  nwc("Wtx", "AfterInsertSelectLatest", [...nwNewRow, "SelectLatestVersion();"], nwWtx),
  nwc(
    "Wtx",
    "InTryFunction",
    ["if TryIns(T) then T += '|ok' else T += '|err';"],
    `T + '|' + ${nwWtx}`,
    {
      procs: [
        [
          "[TryFunction]",
          "    local procedure TryIns(var R: Text)",
          "    var",
          '        Row: Record "NW Row";',
          "    begin",
          "        Row.Init();",
          "        Row.K := CreateGuid();",
          "        Row.Insert();",
          "        R := Format(IsInWriteTransaction(), 0, 9);",
          "    end;",
        ].join("\n"),
      ],
    },
  ),
  nwc(
    "Wtx",
    "InCodeunitRun",
    ['if not Codeunit.Run(Codeunit::"NW Writer") then T := GetLastErrorText();'],
    `T + '|' + ${nwWtx}`,
  ),
  // the review: a target that succeeds, its return value used (does the successful run commit?)
  nwc(
    "Wtx",
    "InCodeunitRunOk",
    ['Ok := Codeunit.Run(Codeunit::"NW Writer Ok");'],
    `${n9("Ok")} + '|' + ${nwWtx}`,
  ),
];
/**
 * PR-652, pre-committed (the review): cells whose BC answer depends on the test runner or its isolation, whatever BC's two
 * routes answer. Never filed, never counted as a difference.
 */
export const NW_RUNNER_DEPENDENT = [
  "Wtx.AtStart",
  "Wtx.AfterCommitOnly",
  "Wtx.AfterInsertCommit",
  "Wtx.AfterCommitInsert",
  "Wtx.AfterRollback",
  "Wtx.AfterRollbackInsert",
  "Wtx.AfterInsertSelectLatest",
  "Wtx.InCodeunitRun",
  "Wtx.InCodeunitRunOk",
] as const;
export const NOTICES_WRITE_TX: Family = {
  name: "notices-write-tx",
  issue: "",
  known: [],
  testPermissions: "Disabled",
  extraIds: 3,
  support: `table 51000 "NW Row"
{
    fields
    {
        field(1; K; Guid) { }
        field(2; V; Text[30]) { }
    }
    keys { key(PK; K) { Clustered = true; } }
}

codeunit ${51000 + 1 + NW_CELLS.length} "NW Actions"
{
    procedure OnNote(N: Notification)
    begin
    end;

    procedure OnErr(E: ErrorInfo)
    begin
    end;
}

codeunit ${51000 + 2 + NW_CELLS.length} "NW Writer"
{
    trigger OnRun()
    var
        Row: Record "NW Row";
    begin
        Row.Init();
        Row.K := CreateGuid();
        Row.Insert();
        Error('W:%1', Format(IsInWriteTransaction(), 0, 9));
    end;
}

codeunit ${51000 + 3 + NW_CELLS.length} "NW Writer Ok"
{
    trigger OnRun()
    var
        Row: Record "NW Row";
    begin
        Row.Init();
        Row.K := CreateGuid();
        Row.Insert();
    end;
}
`,
  handles: {},
  cells: NW_CELLS,
  // PR-652: 67 of 67 equal on bc2 by bcdev_test_run, al-runner main-10dd50ecb; 66 by LethAL's own route, where
  // Wtx.InTryFunction's text names the runner's frame (`RunTests`, against `RootMethodScope`): runner rendering
  bcMeasured: { ...BC2_LINUX, task: "PR-652" },
};

// --- PR-654: Session.LogMessage, Page.SetTableView and XmlNode.AsXmlText (invented, `LX`), the next groups of the typed
// census. LogMessage has no output AL can read: its cells answer whether a call shape raised. The Page cells read what
// a page opened with SetTableView shows through a handler (G); they are UI, so both BC routes measure them. ---
const LX_VARS = [
  "D: Dictionary of [Text, Text];",
  "I: Integer;",
  'Row: Record "LX Row";',
  'R2: Record "LX Row";',
  'TRow: Record "LX Row" temporary;',
  'P: Page "LX List";',
  'H: Codeunit "LX Seed";',
  "Doc: XmlDocument;",
  "E: XmlElement;",
  "N: XmlNode;",
  "XT: XmlText;",
  "Ro: XmlReadOptions;",
  "T: Text;",
];
const lxc = (
  type: string,
  method: string,
  setup: string[],
  answer: string,
  extra: { handlers?: string[]; globals?: string[]; procs?: string[] } = {},
): Cell => ({
  // only the variables the cell names (as PR-652's nwc), so a Page declaration does not make every cell a path cell
  ...dfc(
    type,
    method,
    "",
    LX_VARS.filter((v) =>
      new RegExp(`\\b${v.split(":")[0]?.trim() ?? ""}\\b`).test(
        [...setup, answer, ...(extra.procs ?? [])].join("\n"),
      ),
    ),
    setup,
    answer,
  ),
  ...(extra.handlers !== undefined ? { handlers: extra.handlers } : {}),
  ...(extra.globals !== undefined ? { globals: extra.globals } : {}),
  ...(extra.procs !== undefined ? { procs: extra.procs } : {}),
});
// --- Log ---
const lxLog = (args: string): string => `Session.LogMessage(${args});`;
const LX_STD =
  "Verbosity::Normal, DataClassification::SystemMetadata, TelemetryScope::ExtensionPublisher";
// ClearLastError first (review BLOCK 1): route A runs every cell in one session, each ending in Error('V:[...]')
const lxLogCell = (method: string, setup: string[]): Cell =>
  lxc("Log", method, ["ClearLastError();", ...setup], "'ok|' + GetLastErrorText()");
// --- Pg: what the page shows. G is the visible filter on K, then the keys of the rows in page order ---
const LX_G = ["G: Text;"];
const LX_SHOW =
  "G := TP.Filter.GetFilter(K) + '|';\n        if TP.First() then\n            repeat\n                G += TP.K.Value;\n            until not TP.Next();";
// the current row; 'h|' marks that the handler ran, so an empty answer never means "opened empty" (review BLOCK 2)
const LX_AT = "G := 'h|' + TP.K.Value;";
const lxModal = (body: string): string =>
  handler("ModalPageHandler", 'OnModal(var TP: TestPage "LX List")', body);
const lxPage = (body: string): string =>
  handler("PageHandler", 'OnPage(var TP: TestPage "LX List")', body);
const lxPg = (method: string, setup: string[], extraHandlers?: string[]): Cell =>
  lxc("Pg", method, ["H.Seed();", ...setup], "G", {
    globals: LX_G,
    handlers: extraHandlers ?? [lxModal(LX_SHOW)],
  });
// --- Xt: the first child of <a> ---
const LX_TRY = [
  "[TryFunction]",
  "    local procedure TryAsText(Node: XmlNode)",
  "    var",
  "        V: XmlText;",
  "    begin",
  "        V := Node.AsXmlText();",
  "    end;",
].join("\n");
const LX_TRY_ANSWER = n9("TryAsText(N)");
const lxDoc = (xml: string, i = 1): string[] => [
  `XmlDocument.ReadFrom('${xml}', Doc);`,
  "Doc.GetRoot(E);",
  `E.GetChildNodes().Get(${i}, N);`,
];
const LX_CELLS: Cell[] = [
  // --- Log: Session.LogMessage call shapes (answer: ok, and the last error text, which a call must not change) ---
  lxLogCell("Dict", ["D.Add('a', '1');", lxLog(`'LX0001', 'm', ${LX_STD}, D`)]),
  lxLogCell("EmptyDict", [lxLog(`'LX0001', 'm', ${LX_STD}, D`)]),
  lxLogCell("Pair1", [lxLog(`'LX0001', 'm', ${LX_STD}, 'a', '1'`)]),
  lxLogCell("Pair2", [lxLog(`'LX0001', 'm', ${LX_STD}, 'a', '1', 'b', '2'`)]),
  lxLogCell("PairSameKey", [lxLog(`'LX0001', 'm', ${LX_STD}, 'a', '1', 'a', '2'`)]),
  lxLogCell("EmptyEventId", [lxLog(`'', 'm', ${LX_STD}, 'a', '1'`)]),
  lxLogCell("EventIdSpaces", [lxLog(`'LX 0001 x', 'm', ${LX_STD}, 'a', '1'`)]),
  lxLogCell("EmptyMessage", [lxLog(`'LX0001', '', ${LX_STD}, 'a', '1'`)]),
  lxLogCell("LongMessage", [lxLog(`'LX0001', PadStr('', 40000, 'x'), ${LX_STD}, 'a', '1'`)]),
  lxLogCell("EmptyDimensionName", [lxLog(`'LX0001', 'm', ${LX_STD}, '', '1'`)]),
  lxLogCell("VerbosityCritical", [
    lxLog(
      "'LX0001', 'm', Verbosity::Critical, DataClassification::SystemMetadata, TelemetryScope::ExtensionPublisher, 'a', '1'",
    ),
  ]),
  lxLogCell("VerbosityVerbose", [
    lxLog(
      "'LX0001', 'm', Verbosity::Verbose, DataClassification::SystemMetadata, TelemetryScope::ExtensionPublisher, 'a', '1'",
    ),
  ]),
  lxLogCell("CustomerContent", [
    lxLog(
      "'LX0001', 'm', Verbosity::Normal, DataClassification::CustomerContent, TelemetryScope::ExtensionPublisher, 'a', '1'",
    ),
  ]),
  lxLogCell("ScopeAll", [
    lxLog(
      "'LX0001', 'm', Verbosity::Normal, DataClassification::SystemMetadata, TelemetryScope::All, 'a', '1'",
    ),
  ]),
  lxLogCell("BigDict", [
    "for I := 1 to 200 do",
    "    D.Add('k' + Format(I), Format(I));",
    lxLog(`'LX0001', 'm', ${LX_STD}, D`),
  ]),
  lxLogCell("AfterAsserterror", [
    "asserterror Error('LX before');",
    lxLog(`'LX0001', 'm', ${LX_STD}, 'a', '1'`),
  ]),
  lxc("Log", "InTryFunction", [], "Format(TryLog(), 0, 9)", {
    procs: [
      [
        "[TryFunction]",
        "    local procedure TryLog()",
        "    begin",
        `        ${lxLog(`'LX0001', 'm', ${LX_STD}, 'a', '1'`)}`,
        "    end;",
      ].join("\n"),
    ],
  }),
  // --- Pg: Page.SetTableView. Rows A (N 3), B (N 1), C (N 2) ---
  lxc(
    "Pg",
    "GetRecordNoRun",
    ["H.Seed();", "Row.SetRange(K, 'B');", "P.SetTableView(Row);", "P.GetRecord(R2);"],
    "'[' + R2.K + ']|' + R2.GetFilters()",
  ),
  lxPg("NoSetTableView", ["P.RunModal();"]),
  lxPg("NoFilter", ["P.SetTableView(Row);", "P.RunModal();"]),
  lxPg("Range", ["Row.SetRange(K, 'B', 'C');", "P.SetTableView(Row);", "P.RunModal();"]),
  lxPg("FilterExpr", ["Row.SetFilter(K, '<>B');", "P.SetTableView(Row);", "P.RunModal();"]),
  lxPg("FilterOnN", ["Row.SetFilter(N, '>1');", "P.SetTableView(Row);", "P.RunModal();"]),
  lxPg("FilterGroup2", [
    "Row.FilterGroup(2);",
    "Row.SetRange(K, 'A');",
    "Row.FilterGroup(0);",
    "P.SetTableView(Row);",
    "P.RunModal();",
  ]),
  lxPg("KeyN", ["Row.SetCurrentKey(N);", "P.SetTableView(Row);", "P.RunModal();"]),
  lxPg("KeyNDescending", [
    "Row.SetCurrentKey(N);",
    "Row.Ascending(false);",
    "P.SetTableView(Row);",
    "P.RunModal();",
  ]),
  lxPg("Twice", [
    "Row.SetRange(K, 'A');",
    "P.SetTableView(Row);",
    "Row.SetRange(K, 'C');",
    "P.SetTableView(Row);",
    "P.RunModal();",
  ]),
  lxPg("ChangedAfter", [
    "Row.SetRange(K, 'A');",
    "P.SetTableView(Row);",
    "Row.SetRange(K, 'C');",
    "P.RunModal();",
  ]),
  lxPg("Marked", [
    "Row.Get('A');",
    "Row.Mark(true);",
    "Row.Get('C');",
    "Row.Mark(true);",
    "Row.MarkedOnly(true);",
    "P.SetTableView(Row);",
    "P.RunModal();",
  ]),
  lxPg("TemporaryRecord", [
    "TRow.K := 'Z';",
    "TRow.Insert();",
    "TRow.SetRange(K, 'A', 'Z');",
    "P.SetTableView(TRow);",
    "P.RunModal();",
  ]),
  // the control: the record given to RunModal, not SetTableView
  lxPg("RunModalRecord", ["Row.SetRange(K, 'B', 'C');", 'Page.RunModal(Page::"LX List", Row);']),
  lxPg(
    "RunNonModal",
    ["Row.SetRange(K, 'B', 'C');", "P.SetTableView(Row);", "P.Run();"],
    [lxPage(LX_SHOW)],
  ),
  // where the page opens: the current row when it opens
  lxPg(
    "OpensAt",
    ["Row.SetRange(K, 'A', 'C');", "Row.FindLast();", "P.SetTableView(Row);", "P.RunModal();"],
    [lxModal(LX_AT)],
  ),
  lxPg(
    "SetRecordAfter",
    [
      "Row.SetRange(K, 'A', 'C');",
      "P.SetTableView(Row);",
      "Row.Get('C');",
      "P.SetRecord(Row);",
      "P.RunModal();",
    ],
    [lxModal(LX_AT)],
  ),
  // LookupMode: the handler picks C; the answer is the action and GetRecord's row
  lxc(
    "Pg",
    "LookupPick",
    [
      "H.Seed();",
      "Row.SetRange(K, 'B', 'C');",
      "P.SetTableView(Row);",
      "P.LookupMode(true);",
      "T := Format(P.RunModal() = Action::LookupOK, 0, 9);",
      "P.GetRecord(R2);",
    ],
    "T + '|' + R2.K + '|' + G",
    {
      globals: LX_G,
      handlers: [lxModal("G := 'h';\n        TP.GoToKey('C');\n        TP.OK().Invoke();")],
    },
  ),
  // r3: a field with no ApplicationArea. Whether BC hides it depends on the experience setting (Env.AppAreaSetting)
  lxPg(
    "NoAppArea",
    ["Row.SetRange(K, 'B');", "P.SetTableView(Row);", "P.RunModal();"],
    [lxModal("G := 'h|' + TP.M.Value;")],
  ),
  // r3: the session's application areas, recorded next to Pg.NoAppArea (server and company configuration)
  lxc("Env", "AppAreaSetting", [], "ApplicationArea()"),
  // --- Xt: XmlNode.AsXmlText. Does a write through it change the document? ---
  lxc("Xt", "ReadValue", lxDoc("<a>old</a>"), "N.AsXmlText().Value"),
  lxc(
    "Xt",
    "WriteThrough",
    [...lxDoc("<a>old</a>"), "N.AsXmlText().Value := 'new';"],
    "E.InnerXml",
  ),
  lxc(
    "Xt",
    "WriteViaVariable",
    [...lxDoc("<a>old</a>"), "XT := N.AsXmlText();", "XT.Value := 'new';"],
    "E.InnerXml",
  ),
  lxc(
    "Xt",
    "WriteThenNodeRead",
    [...lxDoc("<a>old</a>"), "N.AsXmlText().Value := 'new';"],
    "N.AsXmlText().Value + '|' + E.InnerText",
  ),
  lxc("Xt", "IsXmlTextText", lxDoc("<a>old</a>"), n9("N.IsXmlText")),
  lxc("Xt", "IsXmlTextElement", lxDoc("<a><b/></a>"), n9("N.IsXmlText")),
  // whether it raised, through a TryFunction (review NOTE 2): never BC's error text (the user's language)
  lxc("Xt", "AsXmlTextElement", lxDoc("<a><b/></a>"), LX_TRY_ANSWER, { procs: [LX_TRY] }),
  lxc(
    "Xt",
    "CData",
    lxDoc("<a><![CDATA[x<y]]></a>"),
    `${n9("N.IsXmlText")} + '|' + ${n9("N.IsXmlCData")}`,
  ),
  lxc("Xt", "AsXmlTextCData", lxDoc("<a><![CDATA[x<y]]></a>"), LX_TRY_ANSWER, {
    procs: [LX_TRY],
  }),
  lxc(
    "Xt",
    "EscapeOnWrite",
    [...lxDoc("<a>old</a>"), "N.AsXmlText().Value := 'a<b&c';"],
    "E.InnerXml",
  ),
  lxc("Xt", "EntityRead", lxDoc("<a>x&amp;y</a>"), "N.AsXmlText().Value"),
  lxc(
    "Xt",
    "EmptyWrite",
    [...lxDoc("<a>old</a>"), "N.AsXmlText().Value := '';"],
    `E.InnerXml + '|' + ${n9("E.GetChildNodes().Count")}`,
  ),
  lxc(
    "Xt",
    "MixedSecond",
    [...lxDoc("<a>x<b/>y</a>", 3), "N.AsXmlText().Value := 'z';"],
    "E.InnerXml",
  ),
  lxc(
    "Xt",
    "CreatedText",
    [
      "E := XmlElement.Create('a');",
      "XT := XmlText.Create('t');",
      "E.Add(XT);",
      "E.GetChildNodes().Get(1, N);",
      "N.AsXmlText().Value := 'u';",
    ],
    "E.InnerXml + '|' + XT.Value",
  ),
  lxc(
    "Xt",
    "Whitespace",
    [
      "Ro.PreserveWhitespace := true;",
      "XmlDocument.ReadFrom('<a> <b/></a>', Ro, Doc);",
      "Doc.GetRoot(E);",
      "E.GetChildNodes().Get(1, N);",
    ],
    `${n9("N.IsXmlText")} + '|' + ${n9("E.GetChildNodes().Count")}`,
  ),
  // Whitespace's control (review NOTE 3): the default read options
  lxc(
    "Xt",
    "WhitespaceDefault",
    [
      "XmlDocument.ReadFrom('<a> <b/></a>', Doc);",
      "Doc.GetRoot(E);",
      "E.GetChildNodes().Get(1, N);",
    ],
    `${n9("N.IsXmlText")} + '|' + ${n9("E.GetChildNodes().Count")}`,
  ),
];
export const LOG_PAGE_XMLTEXT: Family = {
  name: "log-page-xmltext",
  issue: "",
  known: [
    // #8097 (open): GetRecord of a page variable that never ran. BC answers an empty record with no filters (PR-654)
    "Page.GetRecord of a page that never ran",
  ],
  testPermissions: "Disabled",
  extraIds: 1,
  support: `table 51000 "LX Row"
{
    fields
    {
        field(1; K; Code[10]) { }
        field(2; N; Integer) { }
    }
    keys
    {
        key(PK; K) { Clustered = true; }
        key(ByN; N) { }
    }
}

page 51000 "LX List"
{
    PageType = List;
    SourceTable = "LX Row";
    layout
    {
        area(Content)
        {
            repeater(Rows)
            {
                field(K; Rec.K) { ApplicationArea = All; }
                field(N; Rec.N) { ApplicationArea = All; }
                // no ApplicationArea: the control cell Pg.NoAppArea (r3); BC may hide it, by the experience setting
                field(M; Rec.N) { }
            }
        }
    }
}

codeunit ${51000 + 1 + LX_CELLS.length} "LX Seed"
{
    procedure Seed()
    begin
        Add('A', 3);
        Add('B', 1);
        Add('C', 2);
    end;

    local procedure Add(K: Code[10]; N: Integer)
    var
        Row: Record "LX Row";
    begin
        Row.K := K;
        Row.N := N;
        if Row.Insert() then;
    end;
}
`,
  handles: {},
  cells: LX_CELLS,
  // PR-654: on bc2, bcdev_test_run (route B), al-runner main-10dd50ecb: 50 of 53 equal (Log 17/17, Xt 16/16, Pg 17/17
  // SetTableView cells). Not equal: GetRecordNoRun (refused, #8097), and NoAppArea and Env.AppAreaSetting, which follow
  // the session's application areas (route A's session has none and equals al-runner). LethAL's own route (A) refuses
  // every page (NotSupportedException, a non-GUI session); A equals al-runner on all 34 other cells but GetRecordNoRun
  bcMeasured: { ...BC2_LINUX, task: "PR-654" },
};

// --- PR-655: module info, permissions and the session's environment (invented, `ME`), the typed census's next
// groups. al-runner's build and the BC check app differ in app id and name (`Refusal Family …` against
// `LethAL BC Check …`), so no cell answers either: a Mod cell answers what both builds share (publisher, version, the
// one dependency) or compares the module with itself. ---
const ME_MI = ["MI: ModuleInfo;"];
const ME_MI2 = ["MI: ModuleInfo;", "MI2: ModuleInfo;"];
const ME_UNKNOWN = "'{0D6F1E2A-0000-4000-8000-0000000000AB}'";
const ME_SYSAPP = "'{63CA2FA4-4F03-4F2B-A480-172FEF340D3F}'";
const mec = (type: string, method: string, vars: string[], setup: string[], answer: string): Cell =>
  dfc(type, method, "", vars, setup, answer);
const ME_CELLS: Cell[] = [
  // --- Mod: the test app's own module ---
  mec(
    "Mod",
    "CurNameEndsWithFamily",
    ME_MI,
    ["NavApp.GetCurrentModuleInfo(MI);"],
    n9("MI.Name.EndsWith('module-env')"),
  ),
  mec("Mod", "CurPublisher", ME_MI, ["NavApp.GetCurrentModuleInfo(MI);"], "MI.Publisher"),
  mec("Mod", "CurAppVersion", ME_MI, ["NavApp.GetCurrentModuleInfo(MI);"], "Format(MI.AppVersion)"),
  mec(
    "Mod",
    "CurVersionParts",
    ME_MI,
    ["NavApp.GetCurrentModuleInfo(MI);"],
    "Format(MI.AppVersion.Major) + '.' + Format(MI.AppVersion.Minor) + '.' + Format(MI.AppVersion.Build) + '.' + Format(MI.AppVersion.Revision)",
  ),
  mec(
    "Mod",
    "CurVersionCompare",
    ME_MI,
    ["NavApp.GetCurrentModuleInfo(MI);"],
    `${n9("MI.AppVersion > Version.Create(0, 9, 0, 0)")} + '|' + ${n9("MI.AppVersion = Version.Create(1, 0, 0, 0)")}`,
  ),
  mec("Mod", "CurIdNotNull", ME_MI, ["NavApp.GetCurrentModuleInfo(MI);"], n9("IsNullGuid(MI.Id)")),
  mec(
    "Mod",
    "ByOwnId",
    ME_MI2,
    ["NavApp.GetCurrentModuleInfo(MI);"],
    `${n9("NavApp.GetModuleInfo(MI.Id, MI2)")} + '|' + ${n9("MI2.Name = MI.Name")} + '|' + ${n9("MI2.Id = MI.Id")}`,
  ),
  mec(
    "Mod",
    "CurDependencies",
    [...ME_MI, "D: ModuleDependencyInfo;"],
    // Get only when there is one, so a runtime that reports none still answers its count (review NOTE 3)
    [
      "NavApp.GetCurrentModuleInfo(MI);",
      "if MI.Dependencies.Count > 0 then",
      "    MI.Dependencies.Get(1, D);",
    ],
    "Format(MI.Dependencies.Count) + '|' + D.Name + '|' + D.Publisher",
  ),
  mec("Mod", "UnknownId", ME_MI2, [], n9(`NavApp.GetModuleInfo(${ME_UNKNOWN}, MI2)`)),
  // what the info holds after a lookup that found nothing
  mec(
    "Mod",
    "UnknownIdFields",
    ME_MI2,
    [`if NavApp.GetModuleInfo(${ME_UNKNOWN}, MI2) then;`],
    `MI2.Name + '|' + ${n9("IsNullGuid(MI2.Id)")}`,
  ),
  // DO's shape: the return not used
  mec("Mod", "UnknownIdStatement", ME_MI2, [`NavApp.GetModuleInfo(${ME_UNKNOWN}, MI2);`], "'ok'"),
  mec("Mod", "NullGuid", [...ME_MI2, "G: Guid;"], [], n9("NavApp.GetModuleInfo(G, MI2)")),
  // --- Rec: recorded, never compared (server-assigned) ---
  mec("Rec", "DataVersion", ME_MI, ["NavApp.GetCurrentModuleInfo(MI);"], "Format(MI.DataVersion)"),
  mec(
    "Rec",
    "PackageIdNull",
    ME_MI,
    ["NavApp.GetCurrentModuleInfo(MI);"],
    n9("IsNullGuid(MI.PackageId)"),
  ),
  // --- Dep: a dependency's module (DO's shape: GetModuleInfo by a dependency's id). Depends on what is installed ---
  mec(
    "Dep",
    "SystemApp",
    ME_MI2,
    [],
    `${n9(`NavApp.GetModuleInfo(${ME_SYSAPP}, MI2)`)} + '|' + MI2.Name + '|' + MI2.Publisher`,
  ),
  mec(
    "Dep",
    "SystemAppMajor",
    ME_MI2,
    [`if NavApp.GetModuleInfo(${ME_SYSAPP}, MI2) then;`],
    "Format(MI2.AppVersion.Major)",
  ),
  // --- Perm: Read/WritePermission (TestPermissions = Disabled) ---
  mec("Perm", "OwnRead", ['Row: Record "ME Row";'], [], n9("Row.ReadPermission()")),
  mec("Perm", "OwnWrite", ['Row: Record "ME Row";'], [], n9("Row.WritePermission()")),
  mec(
    "Perm",
    "OwnNoParens",
    ['Row: Record "ME Row";'],
    [],
    `${n9("Row.ReadPermission")} + '|' + ${n9("Row.WritePermission")}`,
  ),
  mec("Perm", "TempWrite", ['TRow: Record "ME Row" temporary;'], [], n9("TRow.WritePermission()")),
  mec(
    "Perm",
    "RecRef",
    ["RR: RecordRef;"],
    ['RR.Open(Database::"ME Row");'],
    `${n9("RR.ReadPermission()")} + '|' + ${n9("RR.WritePermission()")}`,
  ),
  mec(
    "Perm",
    "UserTable",
    ["U: Record User;"],
    [],
    `${n9("U.ReadPermission()")} + '|' + ${n9("U.WritePermission()")}`,
  ),
  mec(
    "Perm",
    "CompanyTable",
    ["C: Record Company;"],
    [],
    `${n9("C.ReadPermission()")} + '|' + ${n9("C.WritePermission()")}`,
  ),
  // --- Env: the session ---
  mec("Env", "CanCreateTask", [], [], n9("TaskScheduler.CanCreateTask()")),
  mec("Env", "ClientType", [], [], n9("CurrentClientType()")),
  mec(
    "Env",
    "ClientTypeIn",
    [],
    [],
    `${n9("CurrentClientType() in [ClientType::Background, ClientType::Web]")} + '|' + ${n9("CurrentClientType in [ClientType::Tablet, ClientType::Phone]")}`,
  ),
];
/** Pre-committed (PR-655): cells answered by the server, the session or what is installed. Recorded on both BC routes, never filed unless the answer holds without that setting or the repro names it. */
export const ME_RUNNER_DEPENDENT = [
  "Dep.SystemApp",
  "Dep.SystemAppMajor",
  "Perm.OwnRead",
  "Perm.OwnWrite",
  "Perm.OwnNoParens",
  "Perm.TempWrite",
  "Perm.RecRef",
  "Perm.UserTable",
  "Perm.CompanyTable",
  "Env.CanCreateTask",
  "Env.ClientType",
  "Env.ClientTypeIn",
] as const;
/** Pre-committed (PR-655): server-assigned values, recorded and never compared. */
export const ME_RECORDED = ["Rec.DataVersion", "Rec.PackageIdNull"] as const;
export const MODULE_ENV: Family = {
  name: "module-env",
  issue: "",
  known: [],
  testPermissions: "Disabled",
  dependencies: [
    {
      id: "63ca2fa4-4f03-4f2b-a480-172fef340d3f",
      name: "System Application",
      publisher: "Microsoft",
      version: "28.0.0.0",
    },
  ],
  support: `table 51000 "ME Row"
{
    fields
    {
        field(1; K; Code[10]) { }
    }
    keys
    {
        key(PK; K) { Clustered = true; }
    }
}
`,
  handles: {},
  cells: ME_CELLS,
  // PR-655: on bc2, al-runner main-10dd50ecb, both routes. Route A (LethAL's own) 22 of 26 equal; route B 24 of 26. The
  // routes agree on every Mod cell. Not equal on both: Mod.CurDependencies (al-runner counts 3, BC 1; near #10062) and
  // Mod.UnknownIdFields (BC raises a NullReferenceException; filed as #10271). Env.ClientType and Env.ClientTypeIn follow
  // the session (route A's web-service session answers 13, the test runner and al-runner 3): runner-dependent, recorded
  bcMeasured: { ...BC2_LINUX, task: "PR-655" },
};

// --- PR-660: the al-runner assumptions upstream #9625 lists as waiting for a probe (invented, `AS`), ordered by DO's
// reach: translation files (Xl), TableFilter storage (Tf), a pageextension's separator anchor and enum control
// expressions (Px, pages: route B only), a pageextension event's subscription row (Ev). StartSession is not here (spec
// r2, review BLOCK 1): both BC routes run tests under a runner with Codeunit isolation, which refuses it, so a cell could
// only record a pair of refusals. ---
/** Every non-Xl cell starts in English: GlobalLanguage is session state, and route A runs every cell in one session. */
const asc = (type: string, method: string, vars: string[], setup: string[], answer: string): Cell =>
  dfc(type, method, "", vars, type === "Xl" ? setup : ["GlobalLanguage(1033);", ...setup], answer);
const AS_CU = ["AS Labels", "AS Mark", "AS Subscriber"] as const;
/** The support codeunits sit after the last cell (`extraIds`), as captions-languages' do. */
const asCuId = (name: (typeof AS_CU)[number]): number =>
  51000 + 1 + AS_CELL_COUNT + AS_CU.indexOf(name);
/** Labels: [procedure name, English source]. Each target differs from its source, so a returned target is visible. */
const AS_LABELS = [
  ["Both", "Both Src"],
  ["AtOnly", "AtOnly Src"],
  ["DeOnly", "DeOnly Src"],
  ["NlOnly", "NlOnly Src"],
  ["StTranslated", "St translated Src"],
  ["StNeedsTranslation", "St needs-translation Src"],
  ["StNeedsReview", "St needs-review-translation Src"],
  ["StFinal", "St final Src"],
  ["StSignedOff", "St signed-off Src"],
  ["StNew", "St new Src"],
  ["StNeedsAdaptation", "St needs-adaptation Src"],
  ["StNone", "St no state Src"],
  ["StEmpty", "St empty target Src"],
  ["StEmptyTranslated", "St empty translated Src"],
] as const;
type AsLabel = (typeof AS_LABELS)[number][0];
const xl = (method: string, lang: number, label: AsLabel): Cell =>
  asc("Xl", method, ['L: Codeunit "AS Labels";'], [`GlobalLanguage(${lang});`], `L.${label}()`);
/** A TableFilter condition, evaluated into the holder: Evaluate's return, then what Format gives back. */
const asTf = (method: string, condition: string): Cell =>
  asc(
    "Tf",
    method,
    ['H: Record "AS Holder";'],
    [],
    `${n9(`Evaluate(H.Flt, ${al(`AS Row: ${condition}`)})`)} + '|' + Format(H.Flt)`,
  );
/** Page cells: the list page with its extension, opened for edit (in view mode Editable() is false whatever it says). */
const px = (method: string, setup: string[], answer: string): Cell =>
  asc(
    "Px",
    method,
    ['TP: TestPage "AS List";', 'M: Codeunit "AS Mark";'],
    ["M.Reset();", "TP.OpenEdit();", ...setup],
    answer,
  );
const AS_CELLS: Cell[] = [
  // --- Xl: which translation file answers (xliff-exact-culture-over-sibling) ---
  xl("BothUnderNlBE", 2067, "Both"),
  xl("BothUnderNlNL", 1043, "Both"),
  xl("AtOnlyUnderDeDE", 1031, "AtOnly"),
  xl("AtOnlyUnderDeAT", 3079, "AtOnly"),
  xl("DeOnlyUnderDeAT", 3079, "DeOnly"),
  // de-CH has no file of its own
  xl("DeOnlyUnderDeCH", 2055, "DeOnly"),
  xl("NlOnlyUnderNlBE", 2067, "NlOnly"),
  xl("BothUnderEnglish", 1033, "Both"),
  // --- Xl: a target's state (xliff-unit-state), all in the nl-NL file ---
  xl("StateTranslated", 1043, "StTranslated"),
  xl("StateNeedsTranslation", 1043, "StNeedsTranslation"),
  xl("StateNeedsReview", 1043, "StNeedsReview"),
  xl("StateFinal", 1043, "StFinal"),
  xl("StateSignedOff", 1043, "StSignedOff"),
  xl("StateNew", 1043, "StNew"),
  xl("StateNeedsAdaptation", 1043, "StNeedsAdaptation"),
  xl("StateNone", 1043, "StNone"),
  xl("StateEmptyTarget", 1043, "StEmpty"),
  // an empty target with state translated: separates "empty" from "needs-translation" (review NOTE 4)
  xl("StateEmptyTranslated", 1043, "StEmptyTranslated"),
  // --- Tf: what a TableFilter field stores (the four tablefilter-* assumptions) ---
  asTf("BlankEnumWithBlank", "Choice=''"),
  asTf("BlankEnumNoBlank", "Kind=''"),
  asTf("BlankOption", "Status=''"),
  asTf("BlankCode", "Code=''"),
  asTf("NotBlankCode", "Code=<>''"),
  asTf("BlankText", "Text Field=''"),
  asTf("DecAtLeast", "Dec Field=>=40"),
  asTf("DecAtLeastFraction", "Dec Field=>=40.5"),
  asTf("DecRange", "Dec Field=40..50"),
  asTf("DecNotZero", "Dec Field=<>0"),
  asTf("DecQuoted", "Dec Field='40'"),
  asTf("TextQuotedComma", 'Text Field="A,B"'),
  asTf("TextQuoted", 'Text Field="A"'),
  asTf("CaptionClassByName", "Price Field=>=40"),
  asTf("CaptionClassByCaption", "Nominal Price=>=40"),
  asTf("CaptionClassByResolved", "Displayed Price=>=40"),
  asTf("CaptionClassTextArea", "Area Field=>=1"),
  // an unresolved numeric area (the probe asks for one)
  asTf("CaptionClassNumericUnresolved", "Num Area Field=>=1"),
  asc(
    "Tf",
    "CaptionClassFieldTable",
    ["F: Record Field;"],
    ['F.Get(Database::"AS Row", 7);'],
    "F.FieldName + '|' + F.\"Field Caption\"",
  ),
  // how each side resolves the areas, so a Tf difference above can be traced to the resolution (review NOTE 5)
  asc(
    "Tf",
    "CaptionClassFieldCaptions",
    ['R: Record "AS Row";'],
    [],
    'R.FieldCaption("Price Field") + \'|\' + R.FieldCaption("Area Field") + \'|\' + R.FieldCaption("Num Area Field")',
  ),
  // --- Px: pages, route B only ---
  px("ActionAfterSeparator", ["TP.XAfter.Invoke();"], "M.Get()"),
  px("ActionBeforeGroupSeparator", ["TP.XBefore.Invoke();"], "M.Get()"),
  px("ExtFieldVisible", [], n9("TP.ExtField.Visible()")),
  px("ExtFieldEditable", [], n9("TP.ExtField.Editable()")),
  px("ExtActionEnabled", [], n9("TP.XEnum.Enabled()")),
  // the control: `<>` reads true at open
  px("ExtFieldNotBetaVisible", [], n9("TP.ExtField2.Visible()")),
  px("ExtFieldVisibleAfterSet", ["TP.SetBeta.Invoke();"], n9("TP.ExtField.Visible()")),
  px("ExtFieldEditableAfterSet", ["TP.SetBeta.Invoke();"], n9("TP.ExtField.Editable()")),
  px("ExtActionEnabledAfterSet", ["TP.SetBeta.Invoke();"], n9("TP.XEnum.Enabled()")),
  // Invoke of a disabled action (r1: al-runner ran nothing and raised nothing)
  px("DisabledActionInvoke", ["TP.XEnum.Invoke();"], "M.Get()"),
  // --- Ev: the subscription row of a pageextension's own event ---
  asc(
    "Ev",
    "PageExtEventRow",
    ['S: Record "Event Subscription";'],
    [`S.SetRange("Subscriber Codeunit ID", Codeunit::"AS Subscriber");`, "S.FindFirst();"],
    `${n9("S.Active")} + '|' + S."Error Information" + '|' + Format(S.Count())`,
  ),
];
const AS_CELL_COUNT = AS_CELLS.length;
/** PR-660: the page cells, compared by route B only (route A's session refuses pages). */
export const AS_ROUTE_B_ONLY: readonly string[] = AS_CELLS.filter((c) => c.type === "Px").map(
  (c) => `${c.type}.${c.method}`,
);
/** Translation units: [label, file culture, target, state ('' for none)]. Filled from alc's `.g.xlf` ids (AS_XLF_IDS). */
const AS_UNITS: readonly (readonly [AsLabel, string, string, string])[] = [
  ["Both", "nl-NL", "Both NL", "translated"],
  ["Both", "nl-BE", "Both BE", "translated"],
  ["AtOnly", "de-AT", "AtOnly AT", "translated"],
  ["DeOnly", "de-DE", "DeOnly DE", "translated"],
  ["NlOnly", "nl-NL", "NlOnly NL", "translated"],
  ["StTranslated", "nl-NL", "St translated NL", "translated"],
  ["StNeedsTranslation", "nl-NL", "St needs-translation NL", "needs-translation"],
  ["StNeedsReview", "nl-NL", "St needs-review-translation NL", "needs-review-translation"],
  ["StFinal", "nl-NL", "St final NL", "final"],
  ["StSignedOff", "nl-NL", "St signed-off NL", "signed-off"],
  ["StNew", "nl-NL", "St new NL", "new"],
  ["StNeedsAdaptation", "nl-NL", "St needs-adaptation NL", "needs-adaptation"],
  ["StNone", "nl-NL", "St no state NL", ""],
  ["StEmpty", "nl-NL", "", "needs-translation"],
  ["StEmptyTranslated", "nl-NL", "", "translated"],
];
/**
 * alc's trans-unit id per label (`Codeunit <hash> - NamedType <hash>`), read from the generated `.g.xlf`. The hashes are of
 * the codeunit's and the label's names (not the app's), so both builds share them. Renaming `AS Labels` or a label
 * changes its id: read the `.g.xlf` again, or every Xl cell silently reads its source.
 */
const AS_XLF_IDS: Readonly<Record<AsLabel, string>> = {
  Both: "Codeunit 1265011609 - NamedType 3665281847",
  AtOnly: "Codeunit 1265011609 - NamedType 906899799",
  DeOnly: "Codeunit 1265011609 - NamedType 352008851",
  NlOnly: "Codeunit 1265011609 - NamedType 1257762942",
  StTranslated: "Codeunit 1265011609 - NamedType 2278512483",
  StNeedsTranslation: "Codeunit 1265011609 - NamedType 1493976523",
  StNeedsReview: "Codeunit 1265011609 - NamedType 3779919148",
  StFinal: "Codeunit 1265011609 - NamedType 2967891849",
  StSignedOff: "Codeunit 1265011609 - NamedType 102240682",
  StNew: "Codeunit 1265011609 - NamedType 1575456289",
  StNeedsAdaptation: "Codeunit 1265011609 - NamedType 3843314513",
  StNone: "Codeunit 1265011609 - NamedType 3651257771",
  StEmpty: "Codeunit 1265011609 - NamedType 1223740002",
  StEmptyTranslated: "Codeunit 1265011609 - NamedType 828084224",
};
const asXlf = (culture: string): string => `<?xml version="1.0" encoding="utf-8"?>
<xliff version="1.2" xmlns="urn:oasis:names:tc:xliff:document:1.2">
  <file datatype="xml" source-language="en-US" target-language="${culture}" original="AS">
    <body>
      <group id="body">
${AS_UNITS.filter(([, c]) => c === culture)
  .map(([label, , target, state]) => {
    const source = AS_LABELS.find(([n]) => n === label)?.[1] ?? label;
    const st = state === "" ? "" : ` state="${state}"`;
    return `        <trans-unit id="${AS_XLF_IDS[label]}" size-unit="char" translate="yes" xml:space="preserve">
          <source>${source}</source>
          <target${st}>${target}</target>
        </trans-unit>`;
  })
  .join("\n")}
      </group>
    </body>
  </file>
</xliff>
`;
export const ASSUMPTIONS_9625: Family = {
  name: "assumptions-9625",
  issue: "9625",
  known: [],
  testPermissions: "Disabled",
  extraIds: AS_CU.length,
  dependencies: [
    {
      id: "63ca2fa4-4f03-4f2b-a480-172fef340d3f",
      name: "System Application",
      publisher: "Microsoft",
      version: "28.0.0.0",
    },
  ],
  translations: Object.fromEntries(
    ["nl-NL", "nl-BE", "de-DE", "de-AT"].map((c) => [`Translations/AS.${c}.xlf`, asXlf(c)]),
  ),
  support: `enum 51000 "AS Choice"
{
    Extensible = false;
    value(0; " ") { }
    value(1; Marked) { }
}

enum 51001 "AS Kind"
{
    Extensible = false;
    value(0; First) { }
    value(1; Second) { }
}

enum 51002 "AS Mode"
{
    Extensible = false;
    value(0; Alpha) { }
    value(1; Beta) { }
}

table 51000 "AS Row"
{
    fields
    {
        field(1; Code; Code[10]) { }
        field(2; "Text Field"; Text[30]) { }
        field(3; Choice; Enum "AS Choice") { }
        field(4; Kind; Enum "AS Kind") { }
        field(5; Status; Option) { OptionMembers = " ",Open,Closed; }
        field(6; "Dec Field"; Decimal) { }
        field(7; "Price Field"; Decimal) { Caption = 'Nominal Price'; CaptionClass = '3,Displayed Price'; }
        field(8; "Area Field"; Decimal) { Caption = 'Area Cap'; CaptionClass = 'XYZ,Shown'; }
        field(9; Mode; Enum "AS Mode") { }
        field(10; "Num Area Field"; Decimal) { Caption = 'Num Cap'; CaptionClass = '99,Shown'; }
    }
    keys
    {
        key(PK; Code) { Clustered = true; }
    }
}

table 51001 "AS Holder"
{
    fields
    {
        field(1; Id; Integer) { }
        field(2; Flt; TableFilter) { }
    }
    keys
    {
        key(PK; Id) { Clustered = true; }
    }
}

page 51000 "AS List"
{
    PageType = List;
    SourceTable = "AS Row";
    ApplicationArea = All;
    UsageCategory = None;
    layout
    {
        area(Content)
        {
            repeater(Rows)
            {
                field(Code; Rec.Code) { ApplicationArea = All; }
            }
        }
    }
    actions
    {
        area(Processing)
        {
            action(A1) { ApplicationArea = All; trigger OnAction() begin end; }
            separator(Sep1) { }
            action(A2) { ApplicationArea = All; trigger OnAction() begin end; }
            group(G1)
            {
                action(G1A) { ApplicationArea = All; trigger OnAction() begin end; }
                separator(GSep) { }
                action(G1B) { ApplicationArea = All; trigger OnAction() begin end; }
            }
        }
    }
}

pageextension 51000 "AS List Ext" extends "AS List"
{
    layout
    {
        addlast(Rows)
        {
            field(ExtField; Rec."Text Field")
            {
                ApplicationArea = All;
                Visible = ExtDir = ExtE.Mode::Beta;
                Editable = ExtDir = ExtE.Mode::Beta;
            }
            field(ExtField2; Rec."Dec Field")
            {
                ApplicationArea = All;
                Visible = ExtDir <> ExtE.Mode::Beta;
            }
        }
    }
    actions
    {
        addafter(Sep1)
        {
            action(XAfter)
            {
                ApplicationArea = All;
                trigger OnAction()
                var
                    M: Codeunit "AS Mark";
                begin
                    M.SetMark('after');
                end;
            }
        }
        addbefore(GSep)
        {
            action(XBefore)
            {
                ApplicationArea = All;
                trigger OnAction()
                var
                    M: Codeunit "AS Mark";
                begin
                    M.SetMark('before');
                end;
            }
        }
        addlast(Processing)
        {
            // the enum control expression on an action, apart from the separator anchors (an action it disables never runs)
            action(XEnum)
            {
                ApplicationArea = All;
                Enabled = ExtDir = ExtE.Mode::Beta;
                trigger OnAction()
                var
                    M: Codeunit "AS Mark";
                begin
                    M.SetMark('enum');
                end;
            }
            action(SetBeta)
            {
                ApplicationArea = All;
                trigger OnAction()
                begin
                    ExtDir := ExtDir::Beta;
                    CurrPage.Update(false);
                end;
            }
        }
    }

    var
        ExtDir: Enum "AS Mode";
        ExtE: Record "AS Row";

    [IntegrationEvent(false, false)]
    procedure OnAsExtEvent()
    begin
    end;
}

codeunit ${asCuId("AS Labels")} "AS Labels"
{
    var
${AS_LABELS.map(([n, s]) => `        L${n}: Label '${s}';`).join("\n")}

${AS_LABELS.map(([n]) => `    procedure ${n}(): Text\n    begin\n        exit(L${n});\n    end;\n`).join("\n")}
}

codeunit ${asCuId("AS Mark")} "AS Mark"
{
    SingleInstance = true;
    var
        Mark: Text;

    procedure Reset()
    begin
        Mark := 'none';
    end;

    procedure SetMark(V: Text)
    begin
        Mark := V;
    end;

    procedure Get(): Text
    begin
        exit(Mark);
    end;
}

codeunit ${asCuId("AS Subscriber")} "AS Subscriber"
{
    [EventSubscriber(ObjectType::Page, Page::"AS List", 'OnAsExtEvent', '', false, false)]
    local procedure OnExt()
    begin
    end;
}
`,
  handles: {},
  cells: AS_CELLS,
  // PR-660: on bc2, al-runner edge-c15a53a36. Route B: 37 of 49 equal, 4 different, 8 refused by al-runner (BC answers
  // all 8). Route A equals route B on all 39 Xl, Tf and Ev cells and refuses the 10 Px cells (a TestPage), as
  // pre-committed. Different: Xl.DeOnlyUnderDeAT and Xl.NlOnlyUnderNlBE (BC reads the unit from the language's other
  // culture file; al-runner gives the source), Tf.BlankEnumWithBlank (BC stores `Choice=' '`), and
  // Px.ExtFieldVisibleAfterSet (BC re-evaluates Visible after the action; al-runner keeps false)
  bcMeasured: { ...BC2_LINUX, task: "PR-660" },
};

/**
 * PR-687: FlowFields as a partner project writes them, the next pick by its weight (Record.CalcFields: 331 c8 tests). record-filters (PR-83)
 * holds sum/count/exist/max/min over one key link and a Date FlowFilter; this family holds what that project uses and no family does:
 * lookup FlowFields (first of many, none, each value type, a name lookup by a non-key field), CONST() on an enum, an Option
 * and a Boolean, FILTER() on an enum, FIELD() on a non-key field and on two fields, a Text field linked to a Code field,
 * FIELD() on enum and Code FlowFilters and on UPPERLIMIT() of a Date FlowFilter, exist, stale and fresh reads,
 * SetAutoCalcFields, a filter on a FlowField, and temporary records on either side of the formula. Every name is invented
 * (`FF`). Every seeded cell starts with `S.Seed()`, which empties the three tables and seeds the same rows; every answer
 * leaves through Error(), which rolls the test's writes back (no Commit anywhere). The last cell seeds nothing and counts
 * the three tables, so a write that outlived its cell is seen.
 */
const FF_VARS = [
  'Head: Record "FF Head";',
  'Head2: Record "FF Head";',
  'TempHead: Record "FF Head" temporary;',
  'Line: Record "FF Line";',
  'TempLine: Record "FF Line" temporary;',
  'Mid: Record "FF Mid";',
  'S: Codeunit "FF Helper";',
  "RR: RecordRef;",
  "FR: FieldRef;",
  "T: Text;",
];
const FF_SEED = ["S.Seed();"];
const ff = (type: string, method: string, setup: string[], answer: string): Cell =>
  dfc(type, method, "", FF_VARS, [...FF_SEED, ...setup], answer);
/** Get one head, CalcFields one FlowField, answer it (an enum by its ordinal). */
const ffCalc = (type: string, field: string, head: string, isEnum = false): Cell =>
  ff(
    type,
    `${field} ${head === "" ? "blank" : head}`,
    [`Head.Get(${al(head)});`, `Head.CalcFields("${field}");`],
    n9(isEnum ? `Head."${field}".AsInteger()` : `Head."${field}"`),
  );
const FF_CELLS: Cell[] = [
  // --- lookup: first of many, one, none; every value type; a name lookup through a non-key field ---
  ffCalc("Lookup", "Lookup Desc", "H1"),
  ffCalc("Lookup", "Lookup Desc", "H2"),
  ffCalc("Lookup", "Lookup Desc", "H3"),
  ffCalc("Lookup", "Lookup Desc", ""),
  ffCalc("Lookup", "Lookup Closed Desc", "H1"),
  ffCalc("Lookup", "Lookup Amount", "H1"),
  ffCalc("Lookup", "Lookup Date", "H1"),
  ffCalc("Lookup", "Lookup Kind", "H1", true),
  ffCalc("Lookup", "Lookup Flag", "H1"),
  // the review (3): Held's Flag is true, so a lookup ignoring the CONST also reads true; Closed's is false
  ffCalc("Lookup", "Lookup Closed Flag", "H1"),
  ffCalc("Lookup", "Lookup Opt", "H1"),
  // the review (4): G2, not G1 (the first Mid row), so ignoring the link shows
  ffCalc("Lookup", "Group Name", "H2"),
  ffCalc("Lookup", "Group Name", "H4"),
  // the review: a child-to-parent lookup, and its blank key
  ff(
    "Lookup",
    "Line Head Grp H2",
    ["Line.Get('H2', 10);", 'Line.CalcFields("Head Grp");'],
    'Line."Head Grp"',
  ),
  ff(
    "Lookup",
    "Line Head Grp blank",
    ["Line.Get('', 10);", 'Line.CalcFields("Head Grp");'],
    'Line."Head Grp"',
  ),
  // the review: SetLoadFields leaving out the field the formula links on
  ff(
    "Lookup",
    "Group Name SetLoadFields",
    ["Head.SetLoadFields(Code);", "Head.Get('H2');", 'Head.CalcFields("Group Name");'],
    'Head."Group Name"',
  ),
  // --- count: CONST() on an enum, a Boolean and an Option; FIELD() on a non-key field, on two fields; FILTER() ---
  ffCalc("Count", "Count Open", "H1"),
  ffCalc("Count", "Count Open", "H2"),
  ffCalc("Count", "Count Flag", "H1"),
  ffCalc("Count", "Count Opt B", "H1"),
  ffCalc("Count", "Count Grp", "H1"),
  ffCalc("Count", "Count Grp", "H4"),
  ffCalc("Count", "Count Head Grp", "H1"),
  ffCalc("Count", "Count Open Held", "H1"),
  ffCalc("Count", "Count Not Closed", "H1"),
  // the review (5): a Text field against the Code key holding `h1` and `H1`: the collation may decide
  { ...ffCalc("Count", "Count Text", "H1"), depends: "locale" },
  // the review: FILTER(<>'') on a Code field
  ffCalc("Count", "Count Grp Set", "H1"),
  ffCalc("Count", "Count Lines", ""),
  ffCalc("Count", "Count Lines", "H3"),
  // --- FIELD() on a FlowFilter: an enum, UPPERLIMIT() of a Date, a Code ---
  ff(
    "FlowFilter",
    "Kind Filter Closed",
    [
      "Head.Get('H1');",
      'Head.SetRange("Kind Filter", Head."Kind Filter"::Closed);',
      'Head.CalcFields("Count Kind Filter");',
    ],
    n9('Head."Count Kind Filter"'),
  ),
  ff(
    "FlowFilter",
    "Kind Filter unset",
    ["Head.Get('H1');", 'Head.CalcFields("Count Kind Filter");'],
    n9('Head."Count Kind Filter"'),
  ),
  ff(
    "FlowFilter",
    "Kind Filter Open|Held",
    [
      "Head.Get('H1');",
      // the review (5): the values as arguments, not enum names parsed from text
      'Head.SetFilter("Kind Filter", \'%1|%2\', Head."Kind Filter"::Open, Head."Kind Filter"::Held);',
      'Head.CalcFields("Count Kind Filter");',
    ],
    n9('Head."Count Kind Filter"'),
  ),
  // the review: a FlowFilter filters no rows; every head is walked with its count
  ff(
    "FlowFilter",
    "Kind Filter walks all",
    [
      'Head.SetRange("Kind Filter", Head."Kind Filter"::Closed);',
      'Head.SetAutoCalcFields("Count Kind Filter");',
    ],
    "S.WalkKind(Head)",
  ),
  ff(
    "FlowFilter",
    "Up To range",
    [
      "Head.Get('H1');",
      // the review (1): 10..20 January, so UPPERLIMIT (..20) and a plain range (10..20) differ
      `Head.SetRange("Date Filter", ${dt(10, 1, 2025)}, ${dt(20, 1, 2025)});`,
      'Head.CalcFields("Count Up To");',
    ],
    n9('Head."Count Up To"'),
  ),
  ff(
    "FlowFilter",
    "Up To single",
    [
      "Head.Get('H1');",
      `Head.SetRange("Date Filter", ${dt(20, 1, 2025)});`,
      'Head.CalcFields("Count Up To");',
    ],
    n9('Head."Count Up To"'),
  ),
  ff(
    "FlowFilter",
    "Up To unset",
    ["Head.Get('H1');", 'Head.CalcFields("Count Up To");'],
    n9('Head."Count Up To"'),
  ),
  ff(
    "FlowFilter",
    "Up To open end",
    [
      "Head.Get('H1');",
      `Head.SetFilter("Date Filter", '%1..', ${dt(10, 1, 2025)});`,
      'Head.CalcFields("Count Up To");',
    ],
    n9('Head."Count Up To"'),
  ),
  ff(
    "FlowFilter",
    "Grp Filter G*",
    [
      "Head.Get('H1');",
      "Head.SetFilter(\"Grp Filter\", 'G*');",
      'Head.CalcFields("Count Grp Filter");',
    ],
    n9('Head."Count Grp Filter"'),
  ),
  // the review (5): lowercase text against Code values: the collation may decide
  {
    ...ff(
      "FlowFilter",
      "Grp Filter lowercase",
      [
        "Head.Get('H1');",
        "Head.SetFilter(\"Grp Filter\", 'g1');",
        'Head.CalcFields("Count Grp Filter");',
      ],
      n9('Head."Count Grp Filter"'),
    ),
    depends: "locale",
  },
  // --- exist ---
  ffCalc("Exist", "Exist Held", "H1"),
  ffCalc("Exist", "Exist Held", "H2"),
  // the review (2): H2's one line has Flag false (true); and a CONST(true) on it (false)
  ffCalc("Exist", "Exist Flag False", "H2"),
  ffCalc("Exist", "Exist Flag True", "H2"),
  // --- reads: stale and fresh values, several fields at once, auto-calculation, a filter on a FlowField ---
  ff(
    "Read",
    "CalcFields after line Modify",
    [
      "Head.Get('H1');",
      'Head.CalcFields("Count Open");',
      'T := Format(Head."Count Open", 0, 9);',
      "Line.Get('H1', 20);",
      "Line.Kind := Line.Kind::Open;",
      "Line.Modify();",
      'Head.CalcFields("Count Open");',
    ],
    `T + '|' + ${n9('Head."Count Open"')}`,
  ),
  ff(
    "Read",
    "stale without CalcFields",
    [
      "Head.Get('H1');",
      'Head.CalcFields("Count Open");',
      "Line.Get('H1', 20);",
      "Line.Kind := Line.Kind::Open;",
      "Line.Modify();",
    ],
    n9('Head."Count Open"'),
  ),
  ff(
    "Read",
    "lookup after line Modify",
    [
      "Head.Get('H1');",
      'Head.CalcFields("Lookup Desc");',
      "Line.Get('H1', 10);",
      "Line.Desc := 'changed';",
      "Line.Modify();",
      'Head.CalcFields("Lookup Desc");',
    ],
    'Head."Lookup Desc"',
  ),
  ff(
    "Read",
    "lookup after first line Delete",
    ["Line.Get('H1', 10);", "Line.Delete();", "Head.Get('H1');", 'Head.CalcFields("Lookup Desc");'],
    'Head."Lookup Desc"',
  ),
  ff(
    "Read",
    "Get without CalcFields",
    ["Head.Get('H1');"],
    `Head."Lookup Desc" + '|' + ${n9('Head."Count Open"')}`,
  ),
  ff(
    "Read",
    "CalcFields three at once",
    ["Head.Get('H1');", 'Head.CalcFields("Lookup Desc", "Count Flag", "Exist Held");'],
    `Head."Lookup Desc" + '|' + ${n9('Head."Count Flag"')} + '|' + ${n9('Head."Exist Held"')}`,
  ),
  ff(
    "Read",
    "SetAutoCalcFields FindSet",
    ['Head.SetAutoCalcFields("Count Open", "Lookup Desc");'],
    "S.WalkCalc(Head)",
  ),
  ff(
    "Read",
    "SetAutoCalcFields then Get",
    ['Head.SetAutoCalcFields("Count Flag");', "Head.Get('H1');"],
    n9('Head."Count Flag"'),
  ),
  ff("Read", "SetRange on count", ['Head.SetRange("Count Open", 1);'], "S.WalkKeys(Head)"),
  ff(
    "Read",
    "SetFilter on lookup",
    ["Head.SetFilter(\"Lookup Desc\", 'f*|o*');"],
    "S.WalkKeys(Head)",
  ),
  ff("Read", "SetRange on exist", ['Head.SetRange("Exist Held", false);'], "S.WalkKeys(Head)"),
  ff(
    "Read",
    "FieldRef CalcField",
    [
      "Head.Get('H1');",
      "RR.GetTable(Head);",
      'FR := RR.Field(Head.FieldNo("Lookup Desc"));',
      "FR.CalcField();",
    ],
    "Format(FR.Value, 0, 9)",
  ),
  ff(
    "Read",
    "TransferFields carries",
    ["Head.Get('H1');", 'Head.CalcFields("Count Open");', "Head2.TransferFields(Head);"],
    n9('Head2."Count Open"'),
  ),
  ff(
    "Read",
    "Copy carries",
    ["Head.Get('H1');", 'Head.CalcFields("Lookup Desc");', "Head2.Copy(Head);"],
    'Head2."Lookup Desc"',
  ),
  // --- temporary records on either side of the formula ---
  ff(
    "Temp",
    "temp head count",
    ["TempHead.Code := 'H1';", "TempHead.Insert();", 'TempHead.CalcFields("Count Open");'],
    n9('TempHead."Count Open"'),
  ),
  ff(
    "Temp",
    "temp head lookup",
    ["TempHead.Code := 'H1';", "TempHead.Insert();", 'TempHead.CalcFields("Lookup Desc");'],
    'TempHead."Lookup Desc"',
  ),
  ff(
    "Temp",
    "temp head not inserted",
    ["TempHead.Code := 'H1';", 'TempHead.CalcFields("Count Lines");'],
    n9('TempHead."Count Lines"'),
  ),
  ff(
    "Temp",
    "real head temp lines",
    [
      "TempLine.\"Head Code\" := 'H3';",
      'TempLine."Line No" := 10;',
      "TempLine.Kind := TempLine.Kind::Open;",
      "TempLine.Insert();",
      "Head.Get('H3');",
      'Head.CalcFields("Count Open");',
    ],
    `${n9('Head."Count Open"')} + '|' + ${n9("TempLine.Count()")}`,
  ),
  ff(
    "Temp",
    "temp head temp lines",
    [
      "TempLine.\"Head Code\" := 'H9';",
      'TempLine."Line No" := 10;',
      "TempLine.Kind := TempLine.Kind::Open;",
      "TempLine.Insert();",
      "TempHead.Code := 'H9';",
      "TempHead.Insert();",
      'TempHead.CalcFields("Count Open");',
    ],
    n9('TempHead."Count Open"'),
  ),
  ff(
    "Temp",
    "temp head SetAutoCalcFields",
    [
      "TempHead.Code := 'H2';",
      "TempHead.Insert();",
      "TempHead.Code := 'H1';",
      "TempHead.Insert();",
      'TempHead.SetAutoCalcFields("Count Open", "Lookup Desc");',
    ],
    "S.WalkCalcTemp(TempHead)",
  ),
  ff(
    "Temp",
    "temp head SetRange on count",
    [
      "TempHead.Code := 'H1';",
      "TempHead.Insert();",
      "TempHead.Code := 'H2';",
      "TempHead.Insert();",
      'TempHead.SetRange("Count Open", 1);',
    ],
    "S.WalkKeysTemp(TempHead)",
  ),
  ff(
    "Temp",
    "temp head assigned value",
    [
      "TempHead.Code := 'H1';",
      'TempHead."Count Open" := 5;',
      "TempHead.Insert();",
      "TempHead.Get('H1');",
      'T := Format(TempHead."Count Open", 0, 9);',
      'TempHead.CalcFields("Count Open");',
    ],
    `T + '|' + ${n9('TempHead."Count Open"')}`,
  ),
  ff(
    "Temp",
    "temp head TransferFields from real",
    [
      "Head.Get('H1');",
      'Head.CalcFields("Count Open");',
      "TempHead.TransferFields(Head);",
      "TempHead.Insert();",
      "TempHead.Get('H1');",
    ],
    n9('TempHead."Count Open"'),
  ),
  // --- last: no seed; what the cells before left behind ---
  dfc(
    "Leftover",
    "tables empty",
    "",
    FF_VARS,
    [],
    `${n9("Head.Count()")} + '|' + ${n9("Line.Count()")} + '|' + ${n9("Mid.Count()")}`,
  ),
];
const FF_CU = ["FF Helper"] as const;
const ffCu = (name: (typeof FF_CU)[number]): string =>
  `codeunit ${51000 + 1 + FF_CELLS.length + FF_CU.indexOf(name)} "${name}"`;
export const FLOWFIELDS: Family = {
  name: "flowfields",
  issue: "",
  known: [],
  testPermissions: "Disabled",
  extraIds: FF_CU.length,
  support: `enum 51000 "FF Kind"
{
    Extensible = false;
    value(0; Open) { }
    value(1; Closed) { }
    value(2; Held) { }
}

table 51000 "FF Head"
{
    fields
    {
        field(1; Code; Code[20]) { }
        field(2; Grp; Code[20]) { }
        field(3; "Date Filter"; Date) { FieldClass = FlowFilter; }
        field(4; "Kind Filter"; Enum "FF Kind") { FieldClass = FlowFilter; }
        field(5; "Grp Filter"; Code[20]) { FieldClass = FlowFilter; }
        field(20; "Lookup Desc"; Text[50])
        {
            FieldClass = FlowField;
            CalcFormula = lookup("FF Line".Desc where("Head Code" = field(Code)));
        }
        field(21; "Lookup Closed Desc"; Text[50])
        {
            FieldClass = FlowField;
            CalcFormula = lookup("FF Line".Desc where("Head Code" = field(Code), Kind = const(Closed)));
        }
        field(22; "Lookup Amount"; Decimal)
        {
            FieldClass = FlowField;
            CalcFormula = lookup("FF Line".Amount where("Head Code" = field(Code)));
        }
        field(23; "Lookup Date"; Date)
        {
            FieldClass = FlowField;
            CalcFormula = lookup("FF Line"."Line Date" where("Head Code" = field(Code), Kind = const(Held)));
        }
        field(24; "Lookup Kind"; Enum "FF Kind")
        {
            FieldClass = FlowField;
            CalcFormula = lookup("FF Line".Kind where("Head Code" = field(Code), Flag = const(false)));
        }
        field(25; "Lookup Flag"; Boolean)
        {
            FieldClass = FlowField;
            CalcFormula = lookup("FF Line".Flag where("Head Code" = field(Code), Kind = const(Held)));
        }
        field(28; "Lookup Closed Flag"; Boolean)
        {
            FieldClass = FlowField;
            CalcFormula = lookup("FF Line".Flag where("Head Code" = field(Code), Kind = const(Closed)));
        }
        field(39; "Count Grp Set"; Integer)
        {
            FieldClass = FlowField;
            CalcFormula = count("FF Line" where("Head Code" = field(Code), Grp = filter(<> '')));
        }
        field(52; "Exist Flag True"; Boolean)
        {
            FieldClass = FlowField;
            CalcFormula = exist("FF Line" where("Head Code" = field(Code), Flag = const(true)));
        }
        field(26; "Lookup Opt"; Option)
        {
            OptionMembers = A,B,C;
            FieldClass = FlowField;
            CalcFormula = lookup("FF Line".Opt where("Head Code" = field(Code), Kind = const(Closed)));
        }
        field(27; "Group Name"; Text[50])
        {
            FieldClass = FlowField;
            CalcFormula = lookup("FF Mid".Name where(Code = field(Grp)));
        }
        field(30; "Count Open"; Integer)
        {
            FieldClass = FlowField;
            CalcFormula = count("FF Line" where("Head Code" = field(Code), Kind = const(Open)));
        }
        field(31; "Count Flag"; Integer)
        {
            FieldClass = FlowField;
            CalcFormula = count("FF Line" where("Head Code" = field(Code), Flag = const(true)));
        }
        field(32; "Count Opt B"; Integer)
        {
            FieldClass = FlowField;
            CalcFormula = count("FF Line" where("Head Code" = field(Code), Opt = const(B)));
        }
        field(33; "Count Grp"; Integer)
        {
            FieldClass = FlowField;
            CalcFormula = count("FF Line" where(Grp = field(Grp)));
        }
        field(34; "Count Head Grp"; Integer)
        {
            FieldClass = FlowField;
            CalcFormula = count("FF Line" where("Head Code" = field(Code), Grp = field(Grp)));
        }
        field(35; "Count Open Held"; Integer)
        {
            FieldClass = FlowField;
            CalcFormula = count("FF Line" where("Head Code" = field(Code), Kind = filter(Open | Held)));
        }
        field(36; "Count Not Closed"; Integer)
        {
            FieldClass = FlowField;
            CalcFormula = count("FF Line" where("Head Code" = field(Code), Kind = filter(<> Closed)));
        }
        field(37; "Count Text"; Integer)
        {
            FieldClass = FlowField;
            CalcFormula = count("FF Line" where("Head Text" = field(Code)));
        }
        field(38; "Count Lines"; Integer)
        {
            FieldClass = FlowField;
            CalcFormula = count("FF Line" where("Head Code" = field(Code)));
        }
        field(40; "Count Kind Filter"; Integer)
        {
            FieldClass = FlowField;
            CalcFormula = count("FF Line" where("Head Code" = field(Code), Kind = field("Kind Filter")));
        }
        field(41; "Count Up To"; Integer)
        {
            FieldClass = FlowField;
            CalcFormula = count("FF Line" where("Head Code" = field(Code), "Line Date" = field(upperlimit("Date Filter"))));
        }
        field(42; "Count Grp Filter"; Integer)
        {
            FieldClass = FlowField;
            CalcFormula = count("FF Line" where(Grp = field("Grp Filter")));
        }
        field(50; "Exist Held"; Boolean)
        {
            FieldClass = FlowField;
            CalcFormula = exist("FF Line" where("Head Code" = field(Code), Kind = const(Held)));
        }
        field(51; "Exist Flag False"; Boolean)
        {
            FieldClass = FlowField;
            CalcFormula = exist("FF Line" where("Head Code" = field(Code), Flag = const(false)));
        }
    }
    keys
    {
        key(PK; Code) { Clustered = true; }
    }
}

table 51001 "FF Line"
{
    fields
    {
        field(1; "Head Code"; Code[20]) { }
        field(2; "Line No"; Integer) { }
        field(3; Grp; Code[20]) { }
        field(4; Kind; Enum "FF Kind") { }
        field(5; Opt; Option) { OptionMembers = A,B,C; }
        field(6; Flag; Boolean) { }
        field(7; Desc; Text[50]) { }
        field(8; Amount; Decimal) { }
        field(9; "Line Date"; Date) { }
        field(10; "Head Text"; Text[20]) { }
        field(20; "Head Grp"; Code[20])
        {
            FieldClass = FlowField;
            CalcFormula = lookup("FF Head".Grp where(Code = field("Head Code")));
        }
    }
    keys
    {
        key(PK; "Head Code", "Line No") { Clustered = true; }
    }
}

table 51002 "FF Mid"
{
    fields
    {
        field(1; Code; Code[20]) { }
        field(2; Name; Text[50]) { }
    }
    keys
    {
        key(PK; Code) { Clustered = true; }
    }
}

${ffCu("FF Helper")}
{
    // Heads H1 (G1), H2 (G2), H3 (G1, no lines), H4 (no group, no lines) and a blank code (G2). Lines: H1 has three
    // (Open, Closed, Held), H2 one (Closed), the blank head one (Open). Mid names G1 and G2.
    procedure Seed()
    var
        H: Record "FF Head";
        L: Record "FF Line";
        M: Record "FF Mid";
    begin
        H.DeleteAll();
        L.DeleteAll();
        M.DeleteAll();
        AddHead('H1', 'G1');
        AddHead('H2', 'G2');
        AddHead('H3', 'G1');
        AddHead('H4', '');
        AddHead('', 'G2');
        AddLine('H1', 10, 'G1', 0, 0, true, 'first', 1.5, DMY2Date(1, 1, 2025), 'h1');
        AddLine('H1', 20, 'G2', 1, 1, false, 'second', 2.25, DMY2Date(15, 1, 2025), 'H1');
        AddLine('H1', 30, '', 2, 1, true, 'third', -4, DMY2Date(31, 1, 2025), 'x');
        AddLine('H2', 10, 'G1', 1, 2, false, 'only', 7, DMY2Date(1, 2, 2025), 'h2');
        AddLine('', 10, 'G2', 0, 0, false, 'blank head', 3, DMY2Date(1, 1, 2025), '');
        M.Code := 'G1';
        M.Name := 'Group one';
        M.Insert();
        M.Code := 'G2';
        M.Name := 'Group two';
        M.Insert();
    end;

    local procedure AddHead(K: Code[20]; G: Code[20])
    var
        H: Record "FF Head";
    begin
        H.Init();
        H.Code := K;
        H.Grp := G;
        H.Insert();
    end;

    local procedure AddLine(K: Code[20]; N: Integer; G: Code[20]; KindNo: Integer; OptNo: Integer; F: Boolean; D: Text[50]; A: Decimal; LD: Date; HT: Text[20])
    var
        L: Record "FF Line";
    begin
        L.Init();
        L."Head Code" := K;
        L."Line No" := N;
        L.Grp := G;
        L.Kind := Enum::"FF Kind".FromInteger(KindNo);
        L.Opt := OptNo;
        L.Flag := F;
        L.Desc := D;
        L.Amount := A;
        L."Line Date" := LD;
        L."Head Text" := HT;
        L.Insert();
    end;

    procedure WalkKeys(var H: Record "FF Head"): Text
    var
        S: Text;
    begin
        if not H.FindSet() then
            exit('(none)');
        repeat
            S += '[' + H.Code + ']';
        until H.Next() = 0;
        exit(S);
    end;

    procedure WalkKeysTemp(var H: Record "FF Head" temporary): Text
    var
        S: Text;
    begin
        if not H.FindSet() then
            exit('(none)');
        repeat
            S += '[' + H.Code + ']';
        until H.Next() = 0;
        exit(S);
    end;

    procedure WalkCalc(var H: Record "FF Head"): Text
    var
        S: Text;
    begin
        if not H.FindSet() then
            exit('(none)');
        repeat
            S += '[' + H.Code + '=' + Format(H."Count Open", 0, 9) + ',' + H."Lookup Desc" + ']';
        until H.Next() = 0;
        exit(S);
    end;

    procedure WalkKind(var H: Record "FF Head"): Text
    var
        S: Text;
    begin
        if not H.FindSet() then
            exit('(none)');
        repeat
            S += '[' + H.Code + '=' + Format(H."Count Kind Filter", 0, 9) + ']';
        until H.Next() = 0;
        exit(S);
    end;

    procedure WalkCalcTemp(var H: Record "FF Head" temporary): Text
    var
        S: Text;
    begin
        if not H.FindSet() then
            exit('(none)');
        repeat
            S += '[' + H.Code + '=' + Format(H."Count Open", 0, 9) + ',' + H."Lookup Desc" + ']';
        until H.Next() = 0;
        exit(S);
    end;
}
`,
  handles: {},
  cells: FF_CELLS,
  // PR-687: 67 of 67 equal on bc1 (BC 28.4) and al-runner edge-2dc353892, the one error cell (an open-ended Date
  // FlowFilter under UPPERLIMIT) included. Two cells are `locale` (a collation may decide them): equal, not filed
  bcMeasured: { ...BC1_LINUX, task: "PR-687" },
};

/**
 * PR-690: field validation as a partner project writes it, PR-687's second pick by its weight (Record.Validate: 69 c8
 * tests, 160 calls; TestField: 73 and 115; its source: 288 Validate calls, 377 OnValidate triggers, 204 TableRelations). Validate against
 * a plain, a conditional (`where`), an `if`/`else` and an unchecked (`ValidateTableRelation = false`) TableRelation, with
 * the related row present, missing, blank, lowercase, deleted, or only in a temporary record; NotBlank and
 * MinValue/MaxValue on Validate against direct assignment and Insert/Modify; TestField on each value type; OnValidate
 * triggers (a chain, CurrFieldNo, the same value again, Validate with no value, an error inside the trigger); the same
 * through a FieldRef and on a temporary record. No xRec (#9498), no Evaluate, no formatted text but the one `locale`
 * cell. Every name is invented (`FV`). Each cell is a plain call whose error, if any, is its answer (no expected
 * outcome is written into a cell), except the one cell that reads a field after a failing Validate. Every seeded cell
 * starts with `S.Seed()` (it empties the three tables); every answer leaves through Error(), which rolls the writes back.
 * The last cell seeds nothing and counts the three tables.
 */
const FV_VARS = [
  'Row: Record "FV Row";',
  'TempRow: Record "FV Row" temporary;',
  'Ref: Record "FV Ref";',
  'TempRef: Record "FV Ref" temporary;',
  'Keyed: Record "FV Keyed";',
  'S: Codeunit "FV Helper";',
  "RR: RecordRef;",
  "FR: FieldRef;",
];
const fv = (
  type: string,
  method: string,
  setup: string[],
  answer: string,
  depends?: Cell["depends"],
): Cell => dfc(type, method, "", FV_VARS, ["S.Seed();", ...setup], answer, depends);
const FV_REF = `Row."Ref Code" + '|' + Row."Ref Name"`;
const fvRel = (method: string, field: string, value: string, pre: string[] = []): Cell =>
  fv("Relation", method, [...pre, `Row.Validate("${field}", ${al(value)});`], `Row."${field}"`);
const fvFr = (type: string, method: string, field: number, call: string): Cell =>
  fv(
    type,
    method,
    ['RR.Open(Database::"FV Row");', `FR := RR.Field(${field});`, call],
    "Format(FR.Value, 0, 9)",
  );
const FV_OK = "'ok'";
const FV_CELLS: Cell[] = [
  // --- TableRelation: plain, where, if/else, unchecked; present, missing, blank, lowercase, deleted, temporary ---
  fv("Relation", "present", ["Row.Validate(\"Ref Code\", 'R1');"], FV_REF),
  fv("Relation", "missing", ["Row.Validate(\"Ref Code\", 'ZZ');"], FV_REF),
  fv("Relation", "blank", ["Row.Validate(\"Ref Code\", '');"], FV_REF),
  // the review (5): a Code field upper-cases on assignment, so this measures that, not the lookup
  fv("Relation", "lowercase", ["Row.Validate(\"Ref Code\", 'r1');"], FV_REF),
  fv("Relation", "direct missing", ["Row.\"Ref Code\" := 'ZZ';"], FV_REF),
  fv("Relation", "overlong", ["Row.Validate(\"Ref Code\", 'ABCDEFGHIJKLMNOPQRSTUVWXYZ');"], FV_REF),
  fvRel("where match", "Ref Open", "R1"),
  fvRel("where other kind", "Ref Open", "R2"),
  fvRel("where missing", "Ref Open", "ZZ"),
  fvRel("unchecked missing", "Ref NoCheck", "ZZ"),
  fvRel("if Ref, in Ref", "Cond Code", "R1", ["Row.Mode := Row.Mode::Ref;"]),
  fvRel("if Ref, in Other", "Cond Code", "O1", ["Row.Mode := Row.Mode::Ref;"]),
  fvRel("else Other, in Other", "Cond Code", "O1", ["Row.Mode := Row.Mode::Other;"]),
  fvRel("else Other, in Ref", "Cond Code", "R1", ["Row.Mode := Row.Mode::Other;"]),
  fv(
    "Relation",
    "after related Delete",
    ["Ref.Get('R1');", "Ref.Delete();", "Row.Validate(\"Ref Code\", 'R1');"],
    FV_REF,
  ),
  fv(
    "Relation",
    "related only temporary",
    ["TempRef.Code := 'T9';", "TempRef.Insert();", "Row.Validate(\"Ref Code\", 'T9');"],
    FV_REF,
  ),
  fv(
    "Relation",
    "Insert(true) direct missing",
    ["Row.Id := 1;", "Row.\"Ref Code\" := 'ZZ';", "Row.Insert(true);"],
    `Row."Ref Code" + '|' + Row.Trace`,
  ),
  fv(
    "Relation",
    "temp row missing",
    ["TempRow.Validate(\"Ref Code\", 'ZZ');"],
    `TempRow."Ref Code" + '|' + TempRow."Ref Name"`,
  ),
  fv(
    "Relation",
    "temp row present",
    ["TempRow.Validate(\"Ref Code\", 'R2');"],
    `TempRow."Ref Code" + '|' + TempRow."Ref Name"`,
  ),
  // the review (2): also read Ref Name, which only the field's OnValidate fills
  ...(
    [
      ["FieldRef present", "R1"],
      ["FieldRef missing", "ZZ"],
    ] as const
  ).map(([method, v]) =>
    fv(
      "Relation",
      method,
      ['RR.Open(Database::"FV Row");', "FR := RR.Field(2);", `FR.Validate(${al(v)});`],
      "Format(FR.Value, 0, 9) + '|' + Format(RR.Field(17).Value, 0, 9)",
    ),
  ),
  // the review (9-11): a relation filtered by a field of the same record, a FILTER() relation, a non-key relation
  fvRel("same-record filter, no match", "Ref Same Kind", "R1", ["Row.Kind := Row.Kind::Closed;"]),
  fvRel("same-record filter, match", "Ref Same Kind", "R2", ["Row.Kind := Row.Kind::Closed;"]),
  fvRel("FILTER rel no match", "Ref Not Closed", "R2"),
  fvRel("FILTER rel match", "Ref Not Closed", "R1"),
  fvRel("non-key relation, match", "Ref By Name", "Ref one"),
  fvRel("non-key relation, no match", "Ref By Name", "Nope"),
  { ...fvRel("non-key relation, other case", "Ref By Name", "REF ONE"), depends: "locale" },
  // --- NotBlank ---
  fv("NotBlank", "Validate blank", ["Row.Validate(Name, '');"], "'[' + Row.Name + ']'"),
  fv("NotBlank", "Validate spaces", ["Row.Validate(Name, '  ');"], "'[' + Row.Name + ']'"),
  fv("NotBlank", "Validate value", ["Row.Validate(Name, 'x');"], "'[' + Row.Name + ']'"),
  fv("NotBlank", "Insert blank", ["Row.Id := 1;", "Row.Insert();"], n9("Row.Count()")),
  // the review (1): a NotBlank primary-key field, the path BC is known to enforce
  fv("NotBlank", "key Insert blank", ["Keyed.Code := '';", "Keyed.Insert();"], n9("Keyed.Count()")),
  fv(
    "NotBlank",
    "key Insert value",
    ["Keyed.Code := 'K1';", "Keyed.Insert();"],
    n9("Keyed.Count()"),
  ),
  fv(
    "NotBlank",
    "Modify to blank",
    ["Row.Id := 1;", "Row.Name := 'x';", "Row.Insert();", "Row.Name := '';", "Row.Modify();"],
    "'[' + Row.Name + ']'",
  ),
  fvFr("NotBlank", "FieldRef Validate blank", 7, "FR.Validate('');"),
  // --- MinValue and MaxValue ---
  fv("MinMax", "Validate -1", ["Row.Validate(Qty, -1);"], n9("Row.Qty")),
  fv("MinMax", "Validate 0", ["Row.Validate(Qty, 0);"], n9("Row.Qty")),
  fv("MinMax", "Validate 10", ["Row.Validate(Qty, 10);"], n9("Row.Qty")),
  fv("MinMax", "Validate 11", ["Row.Validate(Qty, 11);"], n9("Row.Qty")),
  fv("MinMax", "direct 11", ["Row.Qty := 11;"], n9("Row.Qty")),
  fv("MinMax", "Insert 11", ["Row.Id := 1;", "Row.Qty := 11;", "Row.Insert();"], n9("Row.Count()")),
  // the error text names the value in the session's number format
  fv("MinMax", "Decimal -0.5", ["Row.Validate(Amount, -0.5);"], n9("Row.Amount"), "locale"),
  fv("MinMax", "Decimal 0", ["Row.Validate(Amount, 0);"], n9("Row.Amount")),
  fvFr("MinMax", "FieldRef Validate 11", 8, "FR.Validate(11);"),
  // --- TestField on each value type ---
  fv("TestField", "Text blank", ["Row.TestField(Name);"], FV_OK),
  fv("TestField", "Text set", ["Row.Name := 'x';", "Row.TestField(Name);"], FV_OK),
  fv("TestField", "Text other case", ["Row.Name := 'x';", "Row.TestField(Name, 'X');"], FV_OK),
  fv("TestField", "Integer 0", ["Row.TestField(Qty);"], FV_OK),
  fv("TestField", "Integer 3 vs 5", ["Row.Qty := 3;", "Row.TestField(Qty, 5);"], FV_OK),
  fv("TestField", "Integer 5 vs 5", ["Row.Qty := 5;", "Row.TestField(Qty, 5);"], FV_OK),
  fv("TestField", "Decimal 0", ["Row.TestField(Amount);"], FV_OK),
  fv("TestField", "Boolean false", ["Row.TestField(Flag);"], FV_OK),
  // the review (3): the error text writes the values as Yes/No, words of the session's language
  fv("TestField", "Boolean false vs true", ["Row.TestField(Flag, true);"], FV_OK, "locale"),
  fv("TestField", "Boolean true", ["Row.Flag := true;", "Row.TestField(Flag);"], FV_OK),
  fv(
    "TestField",
    "enum first value",
    ["Row.Kind := Row.Kind::Open;", "Row.TestField(Kind);"],
    FV_OK,
  ),
  fv(
    "TestField",
    "enum second value",
    ["Row.Kind := Row.Kind::Closed;", "Row.TestField(Kind);"],
    FV_OK,
  ),
  fv(
    "TestField",
    "enum Open vs Closed",
    ["Row.Kind := Row.Kind::Open;", "Row.TestField(Kind, Row.Kind::Closed);"],
    FV_OK,
  ),
  // the review (6): the equal path
  fv(
    "TestField",
    "enum Closed vs Closed",
    ["Row.Kind := Row.Kind::Closed;", "Row.TestField(Kind, Row.Kind::Closed);"],
    FV_OK,
  ),
  fv("TestField", "Option first", ["Row.OptF := Row.OptF::A;", "Row.TestField(OptF);"], FV_OK),
  fv("TestField", "Option second", ["Row.OptF := Row.OptF::B;", "Row.TestField(OptF);"], FV_OK),
  fv("TestField", "Date 0D", ["Row.TestField(Day);"], FV_OK),
  fv("TestField", "Code blank", ['Row.TestField("Ref Code");'], FV_OK),
  fvFr("TestField", "FieldRef blank", 7, "FR.TestField();"),
  fvFr("TestField", "FieldRef value", 7, "FR.Value := 'x'; FR.TestField();"),
  fvFr("TestField", "FieldRef other value", 7, "FR.Value := 'x'; FR.TestField('y');"),
  // --- OnValidate triggers: a chain, CurrFieldNo, the same value, no value, an error inside ---
  fv("Trigger", "Validate A", ["Row.Validate(A, 3);"], `Row.Trace + '|' + ${n9("Row.B")}`),
  fv("Trigger", "direct A", ["Row.A := 3;"], `Row.Trace + '|' + ${n9("Row.B")}`),
  fv(
    "Trigger",
    "Validate A same value",
    ["Row.A := 3;", "Row.Validate(A, 3);"],
    `Row.Trace + '|' + ${n9("Row.B")}`,
  ),
  fv(
    "Trigger",
    "Validate A no value",
    ["Row.A := 4;", "Row.Validate(A);"],
    `Row.Trace + '|' + ${n9("Row.B")}`,
  ),
  fv(
    "Trigger",
    "FieldRef A",
    ['RR.Open(Database::"FV Row");', "FR := RR.Field(15);", "FR.Validate(3);", "RR.SetTable(Row);"],
    `Row.Trace + '|' + ${n9("Row.B")}`,
  ),
  fv(
    "Trigger",
    "error inside keeps value",
    ["Row.Guarded := 1;", "asserterror Row.Validate(Guarded, 9);"],
    `${n9("Row.Guarded")} + '|' + GetLastErrorText()`,
  ),
  fv("Trigger", "no error inside", ["Row.Validate(Guarded, 3);"], n9("Row.Guarded")),
  fv("Trigger", "Insert(true)", ["Row.Id := 1;", "Row.Insert(true);"], "'[' + Row.Trace + ']'"),
  fv("Trigger", "Insert(false)", ["Row.Id := 1;", "Row.Insert(false);"], "'[' + Row.Trace + ']'"),
  // the review (12): Validate then Modify(true), DO's everyday pattern
  fv(
    "Trigger",
    "Modify(true)",
    ["Row.Id := 1;", "Row.Insert();", "Row.Validate(Guarded, 2);", "Row.Modify(true);"],
    "'[' + Row.Trace + ']'",
  ),
  fv(
    "Trigger",
    "Modify(false)",
    ["Row.Id := 1;", "Row.Insert();", "Row.Validate(Guarded, 2);", "Row.Modify(false);"],
    "'[' + Row.Trace + ']'",
  ),
  fv(
    "Trigger",
    "temp row A",
    ["TempRow.Validate(A, 2);"],
    `TempRow.Trace + '|' + ${n9("TempRow.B")}`,
  ),
  // --- last: no seed; what the cells before left behind ---
  dfc(
    "Leftover",
    "tables empty",
    "",
    FV_VARS,
    [],
    `${n9("Row.Count()")} + '|' + ${n9("Ref.Count()")} + '|' + S.OtherCount() + '|' + ${n9("Keyed.Count()")}`,
  ),
];
const FV_CU = ["FV Helper"] as const;
const fvCu = (name: (typeof FV_CU)[number]): string =>
  `codeunit ${51000 + 1 + FV_CELLS.length + FV_CU.indexOf(name)} "${name}"`;
export const FIELD_VALIDATION: Family = {
  name: "field-validation",
  issue: "",
  known: [],
  testPermissions: "Disabled",
  extraIds: FV_CU.length,
  support: `enum 51000 "FV Kind"
{
    Extensible = false;
    value(0; Open) { }
    value(1; Closed) { }
    value(2; Held) { }
}

table 51000 "FV Ref"
{
    fields
    {
        field(1; Code; Code[20]) { }
        field(2; Kind; Enum "FV Kind") { }
        field(3; Name; Text[50]) { }
    }
    keys
    {
        key(PK; Code) { Clustered = true; }
    }
}

table 51002 "FV Other"
{
    fields
    {
        field(1; Code; Code[20]) { }
    }
    keys
    {
        key(PK; Code) { Clustered = true; }
    }
}

table 51003 "FV Keyed"
{
    fields
    {
        field(1; Code; Code[20]) { NotBlank = true; }
    }
    keys
    {
        key(PK; Code) { Clustered = true; }
    }
}

table 51001 "FV Row"
{
    fields
    {
        field(1; Id; Integer) { }
        field(2; "Ref Code"; Code[20])
        {
            TableRelation = "FV Ref";
            trigger OnValidate()
            var
                R: Record "FV Ref";
            begin
                if R.Get("Ref Code") then
                    "Ref Name" := R.Name
                else
                    "Ref Name" := '';
            end;
        }
        field(3; "Ref Open"; Code[20]) { TableRelation = "FV Ref" where(Kind = const(Open)); }
        field(4; "Ref NoCheck"; Code[20])
        {
            TableRelation = "FV Ref";
            ValidateTableRelation = false;
        }
        field(5; Mode; Option) { OptionMembers = Ref,Other; }
        field(6; "Cond Code"; Code[20])
        {
            TableRelation = if (Mode = const(Ref)) "FV Ref" else if (Mode = const(Other)) "FV Other";
        }
        field(7; Name; Text[30]) { NotBlank = true; }
        field(8; Qty; Integer)
        {
            MinValue = 0;
            MaxValue = 10;
        }
        field(9; Amount; Decimal) { MinValue = 0; }
        field(10; Flag; Boolean) { }
        field(11; Kind; Enum "FV Kind") { }
        field(12; OptF; Option) { OptionMembers = A,B,C; }
        field(13; Day; Date) { }
        field(14; Trace; Text[250]) { }
        field(15; A; Integer)
        {
            trigger OnValidate()
            begin
                Trace += 'A' + Format(CurrFieldNo) + ';';
                Validate(B, A * 2);
            end;
        }
        field(16; B; Integer)
        {
            trigger OnValidate()
            begin
                Trace += 'B' + Format(CurrFieldNo) + ';';
            end;
        }
        field(17; "Ref Name"; Text[50]) { }
        field(18; Guarded; Integer)
        {
            trigger OnValidate()
            begin
                if Guarded > 5 then
                    Error('FV guarded');
            end;
        }
        field(19; "Ref Same Kind"; Code[20]) { TableRelation = "FV Ref" where(Kind = field(Kind)); }
        field(20; "Ref Not Closed"; Code[20]) { TableRelation = "FV Ref" where(Kind = filter(<> Closed)); }
        field(21; "Ref By Name"; Text[50]) { TableRelation = "FV Ref".Name; }
    }
    keys
    {
        key(PK; Id) { Clustered = true; }
    }

    trigger OnInsert()
    begin
        Trace += 'INS;';
    end;

    trigger OnModify()
    begin
        Trace += 'MOD;';
    end;
}

${fvCu("FV Helper")}
{
    // Ref R1 (Open, "Ref one") and R2 (Closed, "Ref two"); Other O1; no Row.
    procedure Seed()
    var
        Row: Record "FV Row";
        Ref: Record "FV Ref";
        Other: Record "FV Other";
        Keyed: Record "FV Keyed";
    begin
        Row.DeleteAll();
        Ref.DeleteAll();
        Other.DeleteAll();
        Keyed.DeleteAll();
        Ref.Code := 'R1';
        Ref.Kind := Ref.Kind::Open;
        Ref.Name := 'Ref one';
        Ref.Insert();
        Ref.Code := 'R2';
        Ref.Kind := Ref.Kind::Closed;
        Ref.Name := 'Ref two';
        Ref.Insert();
        Other.Code := 'O1';
        Other.Insert();
    end;

    procedure OtherCount(): Text
    var
        Other: Record "FV Other";
    begin
        exit(Format(Other.Count(), 0, 9));
    end;
}
`,
  handles: {},
  cells: FV_CELLS,
  // PR-690: 79 of 79 equal on bc1 (BC 28.4) and al-runner edge-2dc353892. Three cells are `locale` (a Decimal, Yes/No
  // in a TestField text, a non-key relation's case): equal, recorded as Linux BC data, not filed
  bcMeasured: { ...BC1_LINUX, task: "PR-690" },
};

export const FAMILIES: Readonly<Record<string, Family>> = {
  [UNTOUCHED_HANDLE.name]: UNTOUCHED_HANDLE,
  [DOTNET_NO_OBJECT.name]: DOTNET_NO_OBJECT,
  [PLATFORM_TABLE_READ.name]: PLATFORM_TABLE_READ,
  [PERMISSION_DENIAL.name]: PERMISSION_DENIAL,
  [NO_CLIENT.name]: NO_CLIENT,
  // PR-26: appended (bcCheckApp's id is the place in this list)
  [GET_URL.name]: GET_URL,
  // PR-30: appended; its BC-check number is 8 (bcCheckApp skips 7), as 7 is PR-27's hand-written number-sequence app
  [TABLE_CONNECTION.name]: TABLE_CONNECTION,
  // PR-32: appended (BC-check number 9)
  [DOTNET_EXCEPTION.name]: DOTNET_EXCEPTION,
  // PR-33: appended (BC-check number 10): family 9's OpenSSL RSA form
  [DOTNET_EXCEPTION_RSA.name]: DOTNET_EXCEPTION_RSA,
  // PR-33: appended (BC-check number 11): family 10, #8038
  [PUBAPP_FLOWFIELD.name]: PUBAPP_FLOWFIELD,
  // PR-52: appended (BC-check number 12): Format, Evaluate and the text functions, for a per-cell BC differential
  [FORMAT_EVALUATE.name]: FORMAT_EVALUATE,
  // PR-74: appended (BC-check number 13): t9's refusal texts, for a keep census
  [T9_REFUSALS.name]: T9_REFUSALS,
  // PR-83: appended (BC-check number 14): record filters, keys, FlowFields, marks, for a per-cell BC differential
  [RECORD_FILTERS.name]: RECORD_FILTERS,
  // PR-86: appended (BC-check number 15): date formulas, date and time arithmetic, for a per-cell BC differential
  [DATES_FORMULAS.name]: DATES_FORMULAS,
  // PR-87: appended (BC-check number 16): JSON, TextBuilder, Danish-letter text functions and comparison, for a per-cell BC differential
  [JSON_TEXT.name]: JSON_TEXT,
  // PR-93: appended (BC-check number 17): the refusal texts t10 and t11 still closed on, for a keep census
  [T10_REFUSALS.name]: T10_REFUSALS,
  // PR-105: appended (BC-check number 18): the refusal texts t12 and t13 still closed on, for a keep census
  [T12_REFUSALS.name]: T12_REFUSALS,
  // PR-133: appended (BC-check number 19): the two refusal texts a partner project's x2 window closed on, for a keep census
  [X2_REFUSALS.name]: X2_REFUSALS,
  // PR-139: appended (BC-check number 20): the NUL-run Evaluate widths DO's x3 window closed on, for a keep census
  [X3_REFUSALS.name]: X3_REFUSALS,
  // PR-159: appended (BC-check number 21): the two sibling texts DO's y1 window closed on, for a keep census
  [Y1_REFUSALS.name]: Y1_REFUSALS,
  // PR-191: appended (BC-check number 22): the XML refusal texts DO's y2 window closed on, for a keep census
  [Y2_XML.name]: Y2_XML,
  // PR-195: appended (BC-check number 23): the collation refusal DO's y2 window closed on, for a keep census
  [Y2_COLLATION.name]: Y2_COLLATION,
  // PR-373: appended (BC-check number 24): #8094, Format under CurrReport.FormatRegion, for a per-cell BC differential
  [FORMAT_REGION.name]: FORMAT_REGION,
  // PR-374: appended (BC-check number 25): #8219, a FieldRef given a value of another type, for a per-cell BC differential
  [FIELDREF_CONVERT.name]: FIELDREF_CONVERT,
  // PR-374: appended (BC-check number 26): (language, region) pairs in a report not started by Run, for a per-cell BC differential
  [LANGUAGE_REGION.name]: LANGUAGE_REGION,
  // PR-375: appended (BC-check number 27): a zip kept in a Blob, through the System Application's Data Compression
  [ZIP_BLOB.name]: ZIP_BLOB,
  // PR-431: appended (BC-check number 28): edge's setrange-other-type-convert and restamped-row texts, for leg C's keep cases
  [EDGE_REFUSALS.name]: EDGE_REFUSALS,
  // PR-487: appended (BC-check number 29): errors, transactions and temporary records, for a per-cell BC differential
  [ERRORS_TEMP.name]: ERRORS_TEMP,
  // PR-488: appended (BC-check number 30): numbers and text builtins, for a per-cell BC differential
  [NUMBERS_TEXT.name]: NUMBERS_TEXT,
  // PR-489: appended (BC-check number 31): streams, encodings, Blob fields, Temp Blob, Base64 and XMLport over a stream
  [IO_STREAMS.name]: IO_STREAMS,
  // PR-500: appended (BC-check number 32): R1236's follow-up items 2-11, for a per-cell BC differential
  [ERRORS_TEMP_2.name]: ERRORS_TEMP_2,
  // PR-500: appended (BC-check number 33): R1238's follow-up cells and cheap gaps, for a per-cell BC differential
  [IO_STREAMS_2.name]: IO_STREAMS_2,
  // PR-523: appended (BC-check number 34): Query objects, for a per-cell BC differential
  [QUERIES.name]: QUERIES,
  // PR-523: appended (BC-check number 35): report data items, for a per-cell BC differential
  [REPORT_ITEMS.name]: REPORT_ITEMS,
  // PR-524: appended (BC-check number 36): events and their binding, for a per-cell BC differential
  [EVENTS_BINDING.name]: EVENTS_BINDING,
  // PR-524: appended (BC-check number 37): interfaces, List, Dictionary and Variant, for a per-cell BC differential
  [INTERFACES_COLLECTIONS.name]: INTERFACES_COLLECTIONS,
  // PR-526: appended (BC-check number 38): transactions and rollback, for a per-cell BC differential
  [TRANSACTIONS.name]: TRANSACTIONS,
  // PR-527: appended (BC-check number 39): record and RecordRef operations, for a per-cell BC differential
  [RECORD_OPS.name]: RECORD_OPS,
  // PR-529: appended (BC-check number 40): value and reference semantics, for a per-cell BC differential
  [VALUE_SEMANTICS.name]: VALUE_SEMANTICS,
  // PR-530: appended (BC-check number 41): how the test framework decides pass or fail, for a per-cell BC differential
  [TEST_FRAMEWORK.name]: TEST_FRAMEWORK,
  // PR-533: appended (BC-check number 42): c6's three mutant-phase keep families, for leg C's keep apps
  [C6_REFUSALS.name]: C6_REFUSALS,
  // PR-548: appended (BC-check number 43): the open Collect-scope, join and CountApprox follow-ups, for a per-cell BC differential
  [FOLLOWUPS_1130.name]: FOLLOWUPS_1130,
  // PR-607: appended (BC-check number 44): the XmlDocument DOM, XPath and namespaces, escaping, XmlPort shapes
  [XML_DOM.name]: XML_DOM,
  // PR-609: appended (BC-check number 45): hashing and HMAC, Guid, RecordId and Variant formatting
  [HASH_GUID_RECORDID.name]: HASH_GUID_RECORDID,
  // PR-610: appended (BC-check number 46): enums and options, read isolation and locking
  [ENUMS_OPTIONS.name]: ENUMS_OPTIONS,
  // PR-611: appended (BC-check number 47): captions, labels and languages, with a da-DK translation file
  [CAPTIONS_LANGUAGES.name]: CAPTIONS_LANGUAGES,
  // PR-612: appended (BC-check number 48): Code-type semantics and the sort order of Code keys
  [CODE_KEYS.name]: CODE_KEYS,
  // PR-616: appended (BC-check number 49): closing dates and 0D in Date keys and ranges, invalid days, ISO weeks
  [DATE_KEYS.name]: DATE_KEYS,
  // PR-637: appended (BC-check number 50): views, positions, marks and ranges of Record and RecordRef, picked by
  // `census-builtin-use.ts` as DO's most-reached built-ins no family covered
  [RECORD_VIEWS.name]: RECORD_VIEWS,
  // PR-638: appended (BC-check numbers 51 and 52), the next two picks of PR-637's ranking
  [ISOLATED_STORAGE.name]: ISOLATED_STORAGE,
  [ARRAY_LEN.name]: ARRAY_LEN,
  // PR-652: appended (BC-check number 53): notifications without Send, ErrorInfo actions and call stacks, and
  // IsInWriteTransaction, the top group of the typed census
  [NOTICES_WRITE_TX.name]: NOTICES_WRITE_TX,
  // PR-654: appended (BC-check number 54): Session.LogMessage, Page.SetTableView and XmlNode.AsXmlText, the typed census's
  // next groups
  [LOG_PAGE_XMLTEXT.name]: LOG_PAGE_XMLTEXT,
  // PR-655: appended (BC-check number 55): NavApp module info, Read/WritePermission, CanCreateTask and
  // CurrentClientType, the typed census's next groups
  [MODULE_ENV.name]: MODULE_ENV,
  [ASSUMPTIONS_9625.name]: ASSUMPTIONS_9625,
  // PR-687: appended (BC-check number 57): FlowFields as DO writes them (lookup, CONST/FILTER/FIELD links, FlowFilters,
  // temporary records), the next pick by DO weight
  [FLOWFIELDS.name]: FLOWFIELDS,
  // PR-690: appended (BC-check number 58): field validation (TableRelation, NotBlank, MinValue/MaxValue, TestField,
  // OnValidate triggers), PR-687's second pick by DO weight
  [FIELD_VALIDATION.name]: FIELD_VALIDATION,
};

/** The first codeunit id; cell i is `BASE + 1 + i`. */
export const BASE_ID = 51000;

/**
 * PR-377: the one BC build every family runs on, four numbers: the build LethAL's DO configs and serve runs name (R1194). A bare
 * major version (`28`) resolves to a build whose service-tier runtime al-runner then fetches from the artifact feed (PR-375).
 */
export const REFUSAL_FAMILY_BC_VERSION = "28.4.53241.56646";

/** PR-377: al-runner's arguments for one family's run of the app in `dir`. */
export function runArgs(f: Family, dir: string, extra: readonly string[] = []): string[] {
  // PR-531: `extra` (the CLI's `--no-client`) is added once, never doubled with the family's own `args`
  const own = f.args ?? [];
  return [
    "test",
    "--bc-version",
    REFUSAL_FAMILY_BC_VERSION,
    ...own,
    // only the exact `--no-client` token is deduped; every other token is passed on as given
    ...extra.filter((a, i) => a !== "--no-client" || (!own.includes(a) && extra.indexOf(a) === i)),
    "--output-json",
    dir,
  ];
}

/** PR-531: the note for a run WITHOUT `--no-client` of a family whose own `args` already pass it (that run is not "with a client"). */
export function noClientNote(f: Family, flagGiven: boolean): string | undefined {
  return !flagGiven && (f.args ?? []).includes("--no-client")
    ? `refusal-family: note: family ${f.name} runs without the --no-client flag, but its own args pass --no-client`
    : undefined;
}

/** A cell's test codeunit name (AL caps object names at 30). */
export function cellName(c: Cell, i: number): string {
  return `C${i} ${c.type} ${c.method} ${c.state === "untouched" ? "" : c.state}`
    .trim()
    .slice(0, 30);
}

/**
 * PR-17: platform tables BC 28's compiler rejects in an app (AL0433: removed; AL0161: internal to the System app), measured
 * with alc against the bc2 server's own System symbols. al-runner compiles them, so family 3 reads them, but no app on BC
 * can: a BC-check app leaves their cells out.
 */
export const BC_UNAVAILABLE_TABLES: ReadonlySet<string> = new Set([
  "Agent Access Control Data",
  "Agent Data",
  "Agent Task Data",
  "Agent Task File Data",
  "Agent Task Log Entry Data",
  "Agent Task Memory Entry Data",
  "Agent Task Message Data",
  "Agent Task Msg Attach Data",
  "Agent Task Timeline Step Data",
  "Agent Task User Int. Data",
  "Agent Troubleshoot Info Data",
  "Debugger Breakpoint",
  "Debugger Call Stack",
  "Debugger Variable",
  "Debugger Watch",
  "NAV App",
  "NAV App Dependencies",
  "NAV App Object Metadata",
  "NAV App Publish Reference",
  "NAV App Published App",
  "NAV App Resource",
  "NAV App Tenant App",
  "Profile",
  "Profile Metadata",
  "Profile Page Metadata",
  "User Metadata",
]);

/** PR-17: a family's cells that a BC app can hold (cells on a table BC 28 rejects are left out). */
export function bcCheckFamily(f: Family): Family {
  const gone = new Set([...BC_UNAVAILABLE_TABLES].map(tableType));
  return { ...f, cells: f.cells.filter((c) => !gone.has(c.type)) };
}

/** PR-531: a session or client call: GuiAllowed, a client type, GetUrl, or a user, session or company id. */
export const PATH_SESSION =
  /\b(?:GuiAllowed|CurrentClientType|DefaultClientType|ClientType|GetUrl|UserId|UserSecurityId|SessionId|ServiceInstanceId|CompanyName|CompanyProperty|WorkDate)\b/;
/** PR-531: a UI call (not a property read such as `Err.Message`): Message, Confirm, StrMenu or Hyperlink called as a procedure. */
export const PATH_UI_CALL = /(?<![.\w])(?:Message|Confirm|StrMenu|Hyperlink)\s*\(/;
/** PR-531: a UI object or request page: Notification, TestPage, RunRequestPage, or Page, Report or XmlPort `.Run` / `.RunModal`. */
export const PATH_UI_OBJECT =
  /\b(?:Notification|TestPage|RunRequestPage)\b|\b(?:Page|Report|XmlPort)\.Run(?:Modal)?\b/;
/** PR-531: a Commit or SelectLatestVersion call (transaction edges a per-method run may move). */
export const PATH_COMMIT = /\b(?:Commit|SelectLatestVersion)\s*\(/;
/** PR-531: a Dialog: `Dialog.Open`, a `Dialog` variable or the `Dialog` type. */
export const PATH_DIALOG = /\bDialog\b/;
/** PR-531: `Codeunit.Run` whose result is used (`R := Codeunit.Run(`, `if Codeunit.Run(`, `if not Codeunit.Run(`): a failure there is a result. */
export const PATH_RUN_RESULT = /(?::=\s*|\bif\s+(?:not\s+)?)Codeunit\.Run\s*\(/;
/**
 * PR-531: a write (also through a RecordRef). Only in a family WITHOUT `testPermissions: "Disabled"`: the TestPermissions default
 * differs by path (#8160), so a write may be refused on one path and not the other.
 */
export const PATH_WRITE = /\b(?:Insert|Modify|Delete|Rename|ModifyAll|DeleteAll)\s*\(/;
/** PR-531: Microsoft's Permissions Mock, or a ReadPermission / WritePermission check (same reason as PATH_WRITE; also only in a family without `testPermissions: "Disabled"`). */
export const PATH_PERMISSIONS = /\b(?:PermissionsMock|ReadPermission|WritePermission)\b/;

/** PR-531: quoted object names and string literals are names and values, not calls: `Record "Webhook Notification"` is no Notification. */
const stripQuoted = (s: string): string => s.replace(/"[^"]*"|'(?:[^']|'')*'/g, '""');

/** PR-531: the codeunits of a family's support code, by name, each with its whole text (header to the next object). */
function supportCodeunits(support: string): Map<string, string> {
  const heads = [...support.matchAll(/^(\w+) \d+ (?:"([^"]+)"|(\w+))/gm)];
  const out = new Map<string, string>();
  heads.forEach((h, k) => {
    if (h[1] !== "codeunit") return;
    const name = h[2] ?? h[3] ?? "";
    out.set(name, support.slice(h.index, heads[k + 1]?.index ?? support.length));
  });
  return out;
}

/** PR-531: one procedure's text in a codeunit's text: from its `procedure Name(` line to the next procedure or trigger. */
function procedureText(unit: string, proc: string): string {
  const start = unit.search(new RegExp(`^\\s*(?:local\\s+)?procedure\\s+${proc}\\s*\\(`, "m"));
  if (start < 0) return "";
  // the next procedure or trigger is searched from the line after this one's header
  const from = unit.indexOf("\n", start) + 1;
  const next = unit.slice(from).search(/^\s*(?:local\s+)?(?:procedure|trigger)\s/m);
  return unit.slice(start, next < 0 || from === 0 ? undefined : from + next);
}

/**
 * PR-531: the support code a cell CALLS, ONE level deep (what those procedures call in turn is not followed): for each
 * `<var>.<Proc>(` on a codeunit variable the cell declares, that procedure's text; for each `Codeunit::"<name>"` target, that
 * whole codeunit's text (its OnRun included).
 */
function calledSupport(
  units: ReadonlyMap<string, string>,
  body: readonly string[],
  decl: readonly string[],
): string[] {
  const types = new Map<string, string>();
  for (const d of decl)
    for (const m of d.matchAll(/(\w+)\s*:\s*Codeunit\s+(?:"([^"]+)"|(\w+))/g))
      types.set(m[1] ?? "", m[2] ?? m[3] ?? "");
  const text = body.join("\n");
  const out: string[] = [];
  for (const m of text.matchAll(/\b(\w+)\.(\w+)\s*\(/g)) {
    const unit = units.get(types.get(m[1] ?? "") ?? "");
    if (unit !== undefined) out.push(procedureText(unit, m[2] ?? ""));
  }
  for (const m of text.matchAll(/Codeunit::(?:"([^"]+)"|(\w+))/g)) {
    const unit = units.get(m[1] ?? m[2] ?? "");
    if (unit !== undefined) out.push(unit);
  }
  return out;
}

/** PR-531: a Page, Report or XmlPort VARIABLE the cell declares (vars or handle) and calls `.Run(` or `.RunModal(` on. */
function runsUiVariable(decl: readonly string[], body: readonly string[]): boolean {
  const names = decl.flatMap((d) =>
    [...d.matchAll(/([\w, ]+?)\s*:\s*(?:Page|Report|XmlPort)\b/g)].flatMap((m) =>
      (m[1] ?? "").split(",").map((n) => n.trim()),
    ),
  );
  const text = body.join("\n");
  return names.some((n) => n !== "" && new RegExp(`\\b${n}\\.(?:Run|RunModal)\\s*\\(`).test(text));
}

/**
 * PR-531: the cells whose answer can depend on how the test is run (LethAL's per-method, non-GUI path against a whole-codeunit
 * run), as indices into `bcCheckFamily(f).cells`. A cell qualifies by its shape (two tests, bound handlers, an OnRun, or test
 * attributes) or by its text: its call, setup and `vars`, the reader's, the family's handle declaration for the cell's type, and
 * the support code it calls (`calledSupport`, one level deep); never support code it does not call. In a family without
 * `testPermissions: "Disabled"`, a write or a Permissions Mock also qualifies.
 */
export function pathCells(f: Family): number[] {
  const units = supportCodeunits(f.support);
  const patterns = [
    PATH_SESSION,
    PATH_UI_CALL,
    PATH_UI_OBJECT,
    PATH_COMMIT,
    PATH_DIALOG,
    PATH_RUN_RESULT,
    ...(f.testPermissions === "Disabled" ? [] : [PATH_WRITE, PATH_PERMISSIONS]),
  ];
  return bcCheckFamily(f).cells.flatMap((c, i) => {
    const shape =
      c.reader !== undefined ||
      (c.handlers?.length ?? 0) > 0 ||
      (c.onRun?.length ?? 0) > 0 ||
      (c.attributes?.length ?? 0) > 0;
    if (shape) return [i];
    const decl = [...(c.vars ?? []), f.handles[c.type] ?? ""];
    const body = [...(c.setup ?? []), c.call];
    if (runsUiVariable(decl, body)) return [i];
    const text = [...body, ...decl, ...calledSupport(units, body, decl)];
    return text.map(stripQuoted).some((s) => patterns.some((p) => p.test(s))) ? [i] : [];
  });
}

/**
 * PR-531: the family `--path-cells` joins over: the BC-check cells that are path cells, with the contrast pairs whose two cells
 * are both kept (a pair with one side left out is not measured here).
 */
export function pathFamily(f: Family): Family {
  const b = bcCheckFamily(f);
  const keep = new Set(pathCells(f));
  const cells = b.cells.filter((_, i) => keep.has(i));
  const keys = new Set(cells.map(contrastKey));
  return {
    ...b,
    cells,
    ...(b.contrast !== undefined
      ? { contrast: b.contrast.filter(([x, y]) => keys.has(x) && keys.has(y)) }
      : {}),
  };
}

/**
 * PR-17: the id and name of a family's BC-check app (the same cells, run on BC to measure what al-runner's answer is only
 * inferred against). Each family gets its own app id, so publishing one never reads as an upgrade of another; they share the
 * object range, so a BC server holds one at a time. The id is the family's place in FAMILIES: append a family, never insert
 * one (the test pins the ids handed to lethal-bugs).
 */
export function bcCheckApp(f: Family): { id: string; name: string } {
  const place = Object.keys(FAMILIES).indexOf(f.name) + 1;
  if (place === 0) throw new Error(`refusal-family: ${f.name} is not a listed family`);
  // PR-30: 7 is PR-27's hand-written number-sequence app, which has no FAMILIES entry, so places from 7 on take the next number
  const n = place >= 7 ? place + 1 : place;
  return {
    id: `51000000-0000-4000-8000-0000000510${String(n).padStart(2, "0")}`,
    name: `LethAL BC Check ${f.name}`,
  };
}

/** The app's files: app.json and one .al file with the support objects and one test codeunit per cell. */
export function emitApp(
  f: Family,
  app: { id: string; name: string } = {
    id: "51000000-0000-4000-8000-000000051000",
    name: `Refusal Family ${f.name}`,
  },
  /**
   * PR-363: emit only these cell indices (into `f.cells`). Each keeps its own codeunit id (cell i is BASE_ID + 1 + i, no
   * renumbering), the support objects keep theirs, and `idRanges` stays the family's whole range (it covers what is emitted).
   * Absent: every cell, byte-identical to before.
   */
  only?: readonly number[],
): Record<string, string> {
  const keep = only === undefined ? undefined : new Set(only);
  const units = f.cells
    .flatMap((c, i) => (keep === undefined || keep.has(i) ? [[c, i] as const] : []))
    .map(([c, i]) => {
      const vars = [f.handles[c.type], ...(c.vars ?? [])].filter((v) => v !== undefined);
      const body = [...(c.setup ?? []), c.call].map((s) => `        ${s}`).join("\n");
      // PR-17: a cell that shows UI binds its handlers; each handler is a whole procedure, named by its `procedure` line
      const handlers = c.handlers ?? [];
      const t = c.reader;
      // PR-530: in a two-test cell the handlers bind to the first test only, unless the second names its own
      const readerHandlers = t?.handlers ?? [];
      const proc = (
        name: string,
        vs: readonly string[],
        b: string,
        hs: readonly string[],
        attrs: readonly string[],
      ) => {
        const names = hs.map((h) => /procedure (\w+)/.exec(h)?.[1]).filter((n) => n !== undefined);
        return `${names.length > 0 ? `    [HandlerFunctions('${names.join(",")}')]\n` : ""}${attrs.map((a) => `    ${a}\n`).join("")}    [Test]
    procedure ${name}()
${vs.length > 0 ? `    var\n${vs.map((v) => `        ${v}`).join("\n")}\n` : ""}    begin
${b}
    end;
`;
      };
      // PR-63: a two-test cell lists SetLanguage, then ReadLanguage (declaration order is the run order)
      const tests =
        t === undefined
          ? proc("Cell", vars, body, handlers, c.attributes ?? [])
          : `${proc(SET_TEST, vars, body, handlers, c.attributes ?? [])}\n${proc(
              READ_TEST,
              t.vars ?? [],
              [...(t.setup ?? []), t.call].map((s) => `        ${s}`).join("\n"),
              readerHandlers,
              t.attributes ?? [],
            )}`;
      // PR-530: the codeunit's globals and OnRun come before its tests; without them nothing is added
      const globals =
        c.globals !== undefined && c.globals.length > 0
          ? `    var\n${c.globals.map((g) => `        ${g}`).join("\n")}\n\n`
          : "";
      const onRun =
        c.onRun !== undefined && c.onRun.length > 0
          ? `    trigger OnRun()\n    begin\n${c.onRun.map((s) => `        ${s}`).join("\n")}\n    end;\n\n`
          : "";
      return `codeunit ${BASE_ID + 1 + i} "${cellName(c, i)}"
{
    Subtype = Test;${f.testPermissions !== undefined ? `\n    TestPermissions = ${f.testPermissions};` : ""}

${globals}${onRun}${tests}${[...handlers, ...readerHandlers, ...(c.procs ?? [])].map((h) => `\n${h}`).join("")}}
`;
    });
  return {
    "app.json": `${JSON.stringify(
      {
        id: app.id,
        name: app.name,
        publisher: "LethAL Repro",
        version: "1.0.0.0",
        platform: "28.0.0.0",
        runtime: "17.0",
        ...(f.target !== undefined ? { target: f.target } : {}),
        idRanges: [{ from: BASE_ID, to: BASE_ID + 1 + f.cells.length + (f.extraIds ?? 0) }],
        features:
          f.translations !== undefined ? ["NoImplicitWith", "TranslationFile"] : ["NoImplicitWith"],
        ...(f.dependencies !== undefined ? { dependencies: f.dependencies } : {}),
      },
      null,
      2,
    )}\n`,
    "src/Cells.al": `// Generated by scripts/refusal-family.ts (PR-01), family ${f.name}: invented, no corpus source text.\n${f.support}\n${units.join("\n")}`,
    ...(f.translations ?? {}),
  };
}

export type Outcome = "pass" | "fail" | "refused" | "timeout" | "missing";

export interface CellResult {
  readonly cell: Cell;
  readonly outcome: Outcome;
  readonly message?: string;
}

/** The refusal text of a row: what follows v3's marker (wherever it stands), without a trailing ` (not pinned)`. */
export function refusalText(message: string): string {
  const at = message.indexOf("NotRun: out-of-scope: ");
  return (at >= 0 ? message.slice(at + "NotRun: out-of-scope: ".length) : message)
    .replace(/ \(not pinned\)$/, "")
    .trim();
}

/** Each cell's outcome from the run's rows (`Codeunit<id>.Cell`). A cell with no row is `missing`, never a pass. */
export function classify(
  f: Family,
  rows: ReadonlyArray<{ name: string; status: string; message?: string; notRun?: boolean }>,
): CellResult[] {
  const byName = new Map(rows.map((r) => [r.name, r]));
  return f.cells.map((cell, i) => {
    const id = BASE_ID + 1 + i;
    const r = byName.get(`Codeunit${id}.${cell.reader !== undefined ? READ_TEST : "Cell"}`);
    if (r === undefined) return { cell, outcome: "missing" };
    // PR-63: the reader's answer means nothing if the setter did not pass; say so rather than score the reader
    if (cell.reader !== undefined) {
      const s = byName.get(`Codeunit${id}.${SET_TEST}`);
      if (s === undefined) return { cell, outcome: "missing" };
      if (s.status !== "pass" || s.notRun === true)
        return { cell, outcome: "fail", message: `${SET_TEST} did not pass: ${s.message ?? ""}` };
    }
    // A stopped test is neither a refusal nor a score.
    if (r.notRun === true && V3_TIMEOUT_MESSAGE.test(r.message ?? ""))
      return {
        cell,
        outcome: "timeout",
        ...(r.message !== undefined ? { message: r.message } : {}),
      };
    // Review: v3's refusal marker ANYWHERE in the message is a refusal, with or without `notRun` (R675).
    if (r.notRun === true || isV3RefusalText(r.message))
      return { cell, outcome: "refused", message: refusalText(r.message ?? "") };
    if (r.status === "pass") return { cell, outcome: "pass" };
    return { cell, outcome: "fail", ...(r.message !== undefined ? { message: r.message } : {}) };
  });
}

/**
 * A refusal's class: its text up to the first `: ` (the reason's explanation is dropped), with a leading `Type.Method` made
 * `Type.*`, since al-runner names the method in each text ("RecordRef.FindSet on a RecordRef that is not open" and
 * "RecordRef.FieldCount on a RecordRef that is not open" are one class).
 */
export function classOf(text: string): string {
  // PR-26: a GetUrl text names the client type and the argument count (and, for Default or Windows, the object type); the
  // reason after it is the class
  const getUrl = /^GetUrl\([^)]*\)(?:: | of object type \w+ with \d+ arguments )(.*)$/.exec(text);
  if (getUrl) return `GetUrl(*): ${getUrl[1]?.replace(/ \(not pinned\)$/, "")}`;
  // PR-02: a DotNet member's text names the member twice and the cause after it; the cause is the class.
  const dotnet = /^DotNet [\w.]+: '[\w.]+' (.*)$/.exec(text);
  if (dotnet) return `DotNet *: ${dotnet[1]}`;
  // PR-32: a .NET exception's text names the member, the exception and its message (some without the "; the text AL would see
  // is not pinned" tail); one class, #7924's
  if (/^DotNet (?:new )?[\w.+]+ raised the \.NET exception /.test(text))
    return "DotNet * raised the .NET exception *";
  // PR-13: a platform table's text names the table; the store's reason is the class.
  const platform = /^(?:store error )?platform table '[^']+' \(\d+\) (.*)$/.exec(text);
  if (platform) return `platform table *: ${platform[1]}`;
  // PR-13: the store words a read's refusal with `store error ` or without, and names the read (`IsEmpty on`,
  // `FindFirst on`): one class per cause.
  // PR-16: a permission denial names the object it denies; the permission and the reason are the class
  const denial = text.replace(/ on object type \d+ id \d+\)/, " on object type * id *)");
  if (denial !== text) return classOf(denial);
  // PR-16: `<table>: permission set '<set>': `<grant>` <reason>`: a set's rows read through a system table; the reason is
  // the class, whichever table and set
  const setRows = /^(?:store error )?[^:]+: permission set '[^']*': `[^`]*` (.*)$/.exec(text);
  if (setRows) return `*: permission set *: ${setRows[1]}`;
  const store = text
    .replace(/^store error /, "")
    .replace(/^(?:IsEmpty|FindFirst|FindSet|Count) on /, "* on ");
  if (store !== text) return classOf(store);
  const head = text.split(": ")[0] ?? text;
  return head.replace(/^([A-Za-z]+)\.[A-Za-z]+ on /, "$1.* on ").trim();
}

/** Refused cells grouped by their class; `known` marks a class the family's issue already names. */
export function refusalClasses(
  f: Family,
  results: readonly CellResult[],
): { text: string; known: boolean; cells: string[] }[] {
  const known = new Set(f.known.map(classOf));
  const groups = new Map<string, string[]>();
  for (const r of results) {
    if (r.outcome !== "refused") continue;
    const k = classOf(r.message ?? "");
    groups.set(k, [...(groups.get(k) ?? []), `${r.cell.type}.${r.cell.method} (${r.cell.state})`]);
  }
  return [...groups.entries()]
    .map(([text, cells]) => ({ text, known: known.has(text), cells }))
    .sort((a, b) => Number(a.known) - Number(b.known) || a.text.localeCompare(b.text));
}

/** PR-52: one BC answer per cell, as lethal-bugs returns it: `<codeunit id>\t<pass|fail>\t<message>` (PR-17's shape). */
export interface BcRow {
  readonly outcome: string;
  readonly message: string;
  /**
   * PR-63: how the id came: bare (`51001`), as the reader (`51539.B_ReadLanguage`) or as the setter only
   * (`51539.A_SetLanguage`). `joinCells` checks the form against the cell: a two-test cell needs `reader` plus `setter`.
   */
  readonly form?: "plain" | "reader" | "setter";
  readonly setter?: { readonly outcome: string; readonly message: string };
}

/** PR-531: a BC tsv row's outcome for a test LethAL's path did not run (refused, skipped, timed out, errored): never dropped, never a fail. */
export const NOT_RUN = "notrun";

export function parseBcTsv(text: string): Map<number, BcRow> {
  const answers = new Map<number, BcRow>();
  const setters = new Map<number, { outcome: string; message: string }>();
  const seen = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\r$/, "");
    if (line.trim() === "") continue;
    const [idText, outcome, ...rest] = line.split("\t");
    // PR-63: a two-test codeunit may come back as `<id>.SetLanguage` and `<id>.ReadLanguage`; the reader's row is the cell's
    // answer, the setter's row is dropped. A plain `<id>` is the cell's answer as before.
    const [id, test, extra] = (idText ?? "").split(".");
    const n = Number(id);
    if (
      !Number.isInteger(n) ||
      extra !== undefined ||
      (test !== undefined && test !== SET_TEST && test !== READ_TEST) ||
      (outcome !== "pass" && outcome !== "fail" && outcome !== NOT_RUN)
    )
      throw new Error(
        `refusal-family: bad BC row (want id[.${SET_TEST}|.${READ_TEST}], pass|fail|${NOT_RUN}, message): ${line.slice(0, 80)}`,
      );
    const key = `${n}.${test === SET_TEST ? SET_TEST : "answer"}`;
    if (seen.has(key)) throw new Error(`refusal-family: BC row ${idText} appears twice`);
    seen.add(key);
    const row = { outcome, message: rest.join("\t") };
    if (test === SET_TEST) setters.set(n, row);
    else answers.set(n, test === READ_TEST ? { ...row, form: "reader" } : row);
  }
  const rows = new Map<number, BcRow>();
  for (const [n, a] of answers) {
    const setter = setters.get(n);
    rows.set(n, setter !== undefined ? { ...a, setter } : a);
  }
  for (const [n, s] of setters) if (!rows.has(n)) rows.set(n, { ...s, form: "setter" });
  return rows;
}

/**
 * PR-527: a bcdev test-run result (`{results: [{codeunitId, method, status, failure?: {message}}]}`) as the BC tsv that
 * `parseBcTsv` reads. Rows are keyed by codeunit AND method: `<id>` for the one-test method `Cell`, `<id>.A_SetLanguage` /
 * `<id>.B_ReadLanguage` for a reader cell. A codeunit-level row (empty method) is a copy of a method's row and is skipped, with
 * one exception (PR-530): a FAILED codeunit-level row with no method rows, or only skipped/notExecuted ones, is a codeunit whose
 * OnRun failed. Its failure (`codeunit failed: <msg>`) is the answer of each of the cell's tests, and only a cell with an `onRun`
 * may have it: any other cell, and a call without the family, throws by name (nothing is invented). A duplicate key and an
 * unknown method or status throw (never last-wins, never dropped). Tabs and line breaks in a message become single spaces.
 */
export const CODEUNIT_FAILED = "codeunit failed: ";
/** PR-530: the method name BC's test run gives a test codeunit's OnRun trigger (measured on bc1). */
export const ON_RUN_ROW = "OnRun";
export function bcResultToTsv(json: string, family?: Family): string {
  const parsed = JSON.parse(json) as {
    results?: {
      codeunitId: number;
      method: string;
      status: string;
      failure?: { message?: string };
    }[];
  };
  if (!Array.isArray(parsed.results))
    throw new Error("refusal-family: the BC result has no results array");
  const rows: { n: number; m: string; line: string }[] = [];
  const seen = new Set<string>();
  const oneLine = (m: string | undefined): string => (m ?? "").replace(/[\t\r\n]+/g, " ").trim();
  const byUnit = new Map<number, NonNullable<typeof parsed.results>>();
  for (const r of parsed.results)
    byUnit.set(r.codeunitId, [...(byUnit.get(r.codeunitId) ?? []), r]);
  // codeunits whose OnRun failed: the failure is the answer of each of the cell's tests
  const codeunitFailed = new Map<number, string>();
  for (const [n, rs] of byUnit) {
    // BC emits one failed copy row per failed method, so the first failed row is the one kept (a second is not an error)
    const failed = rs.find((r) => r.method === "" && r.status === "failed");
    if (failed === undefined) continue;
    // a copy row beside real (passed or failed) method rows is skipped; only a codeunit with no method that ran is an OnRun failure.
    // Measured on bc1 (PR-530): BC reports the OnRun trigger as its own `OnRun` row, and a failed OnRun leaves no test rows.
    if (
      !rs.every(
        (r) =>
          r.method === "" ||
          r.method === ON_RUN_ROW ||
          r.status === "skipped" ||
          r.status === "notExecuted",
      )
    )
      continue;
    if (family === undefined)
      throw new Error(
        `refusal-family: codeunit ${n} failed with no test rows: give the family (--family) so its OnRun cell can be named`,
      );
    const cell = family.cells[n - BASE_ID - 1];
    if (cell === undefined)
      throw new Error(`refusal-family: codeunit ${n} failed and is not a cell of ${family.name}`);
    if (cell.onRun === undefined)
      throw new Error(
        `refusal-family: codeunit ${n} (${cell.type}.${cell.method}) failed with no test rows, and the cell has no OnRun`,
      );
    codeunitFailed.set(n, `${CODEUNIT_FAILED}${oneLine(failed.failure?.message)}`);
  }
  for (const [n, msg] of codeunitFailed) {
    const cell = family?.cells[n - BASE_ID - 1];
    const ids =
      cell?.reader !== undefined ? [`${n}.${SET_TEST}`, `${n}.${READ_TEST}`] : [String(n)];
    for (const id of ids) {
      seen.add(id);
      rows.push({
        n,
        m: id.endsWith(SET_TEST) ? SET_TEST : READ_TEST,
        line: `${id}\tfail\t${msg}`,
      });
    }
  }
  for (const r of parsed.results) {
    if (r.method === "" || codeunitFailed.has(r.codeunitId)) continue;
    if (r.method === ON_RUN_ROW) {
      const cell = family?.cells[r.codeunitId - BASE_ID - 1];
      if (family !== undefined && cell?.onRun === undefined)
        throw new Error(
          `refusal-family: codeunit ${r.codeunitId} has an OnRun row, and its cell has no OnRun`,
        );
      // a passed OnRun is not a test; a failed one beside test rows is a shape not yet seen
      if (r.status === "passed") continue;
      throw new Error(
        `refusal-family: codeunit ${r.codeunitId}'s OnRun ${r.status} beside test rows that ran`,
      );
    }
    if (r.method !== "Cell" && r.method !== SET_TEST && r.method !== READ_TEST)
      throw new Error(`refusal-family: unknown test method ${r.codeunitId}.${r.method}`);
    const id = r.method === "Cell" ? String(r.codeunitId) : `${r.codeunitId}.${r.method}`;
    if (seen.has(id)) throw new Error(`refusal-family: BC result has ${id} twice`);
    seen.add(id);
    if (r.status !== "passed" && r.status !== "failed")
      throw new Error(
        `refusal-family: BC result ${id} has status "${r.status}", not passed or failed`,
      );
    const msg = (r.failure?.message ?? "").replace(/[\t\r\n]+/g, " ").trim();
    rows.push({
      n: r.codeunitId,
      m: r.method,
      line: `${id}\t${r.status === "passed" ? "pass" : "fail"}\t${msg}`,
    });
  }
  // an empty result would join as "no answers": say so instead
  if (rows.length === 0) throw new Error("refusal-family: the BC result has no test rows");
  rows.sort((a, b) => a.n - b.n || (a.m < b.m ? -1 : a.m > b.m ? 1 : 0));
  return `${rows.map((x) => x.line).join("\n")}\n`;
}

const STACK_FRAME =
  /[^;\n]*?\((?:CodeUnit|Table|Page|Report|XmlPort|Query) \d+\)(?:\.[^;\n]*?)? line \d+ - [^;\n]*? version [^;\s]+;?/y;
/** PR-531: is `line` a call stack: one or more frames `<name>(<ObjectType> <n>)[.<member>] line <n> - <app> version <v>;`? */
export function isStackLine(line: string): boolean {
  let at = 0;
  let frames = 0;
  while (at < line.length) {
    STACK_FRAME.lastIndex = at;
    const m = STACK_FRAME.exec(line);
    if (m === null) return false;
    at = STACK_FRAME.lastIndex;
    frames += 1;
  }
  return frames > 0;
}
/** PR-531: LethAL's failure text is the error, then ONE line of stack frames; drop that last line only when it is one. */
export function dropStackLine(message: string): string {
  const lines = message.split(/\r?\n/);
  const last = lines[lines.length - 1];
  return last !== undefined && isStackLine(last.trim()) ? lines.slice(0, -1).join("\n") : message;
}
/** PR-531: classifications that mean the test body did not run on LethAL's path (the rest of BASELINE_CLASSIFICATIONS: an answer). */
const NOT_RUN_CLASSES: ReadonlySet<string> = new Set([
  "tests-permission-refused",
  "stale-test-app",
  "tests-testpage-refused",
  "baseline-test-stopped",
]);

/**
 * PR-531: LethAL's events file (`--progress-out`, NDJSON) as the BC tsv `parseBcTsv` reads. It reads the `baseline-batch-finished`
 * event of every batch and its `verdicts[]`: `{name: "<codeunit name>.<method>", outcome, classification, failureMessage?,
 * notRun?}`. A name is mapped to a cell by `cellName` over `bcCheckFamily(f)` (id BASE_ID + 1 + i); the method is
 * `Cell` (one test: `<id>`) or `A_SetLanguage` / `B_ReadLanguage` (a two-test cell: `<id>.<method>`).
 *
 * `pass` and `fail` map to themselves. A failure's text loses its call stack (`dropStackLine`) and has tabs and line breaks as one
 * space. Every other outcome (`skip`, `timeout`, `deadline-exceeded`, `error`), a pass or fail whose body never ran (`notRun`), and
 * a verdict classified `tests-permission-refused`, `stale-test-app`, `tests-testpage-refused` or `baseline-test-stopped`, is a
 * `notrun` row with the message `<outcome>: [<tags>] <failure text>`: never dropped, never a fail. A `tests-testpage-unsupported`
 * failure stays an answer (BC really refused), its message prefixed `[tests-testpage-unsupported]`. It throws by name on: a name
 * that is no cell, a duplicate, an unknown method (or one of the wrong shape for its cell), an unknown outcome or classification,
 * no verdicts at all, a verdict for a cell outside `emitted`, and a cell of `emitted` (indices into `bcCheckFamily(f).cells`;
 * default all) with no verdict (a two-test cell needs both).
 */
export function eventsToTsv(ndjson: string, f: Family, emitted?: readonly number[]): string {
  const cells = bcCheckFamily(f).cells;
  const byName = new Map(cells.map((c, i) => [cellName(c, i), i] as const));
  const keep = emitted === undefined ? undefined : new Set(emitted);
  const oneLine = (m: string | undefined): string =>
    dropStackLine(m ?? "")
      .replace(/[\t\r\n]+/g, " ")
      .trim();
  const rows = new Map<string, { n: number; m: string; line: string }>();
  let verdicts = 0;
  for (const raw of ndjson.split(/\r?\n/)) {
    if (raw.trim() === "") continue;
    const ev = JSON.parse(raw) as {
      type?: string;
      verdicts?: {
        name: string;
        outcome: string;
        classification?: string[];
        failureMessage?: string;
        notRun?: boolean;
      }[];
    };
    if (ev.type !== "baseline-batch-finished") continue;
    if (!Array.isArray(ev.verdicts))
      throw new Error("refusal-family: a baseline-batch-finished event has no verdicts array");
    for (const v of ev.verdicts) {
      verdicts += 1;
      const dot = v.name.lastIndexOf(".");
      const [unit, method] = [v.name.slice(0, dot), v.name.slice(dot + 1)];
      const i = dot < 0 ? undefined : byName.get(unit);
      const cell = i === undefined ? undefined : cells[i];
      if (i === undefined || cell === undefined)
        throw new Error(`refusal-family: verdict "${v.name}" is no cell of ${f.name}`);
      const wanted = cell.reader !== undefined ? [SET_TEST, READ_TEST] : ["Cell"];
      if (!wanted.includes(method))
        throw new Error(
          `refusal-family: verdict "${v.name}" has method ${method}; cell ${BASE_ID + 1 + i} wants ${wanted.join(" or ")}`,
        );
      if (keep !== undefined && !keep.has(i))
        throw new Error(
          `refusal-family: verdict "${v.name}" is for cell ${BASE_ID + 1 + i}, outside the emitted set`,
        );
      const id = BASE_ID + 1 + i;
      const key = method === "Cell" ? String(id) : `${id}.${method}`;
      if (rows.has(key))
        throw new Error(`refusal-family: verdict ${key} ("${v.name}") appears twice`);
      const tags = v.classification ?? [];
      for (const t of tags)
        if (!(BASELINE_CLASSIFICATIONS as readonly string[]).includes(t))
          throw new Error(`refusal-family: verdict "${v.name}" has unknown classification "${t}"`);
      const tagText = tags.length > 0 ? `[${tags.join(",")}] ` : "";
      const text = `${tagText}${oneLine(v.failureMessage)}`.trim();
      const notRun =
        (v.outcome !== "pass" && v.outcome !== "fail") ||
        v.notRun === true ||
        tags.some((t) => NOT_RUN_CLASSES.has(t));
      if (
        v.outcome !== "pass" &&
        v.outcome !== "fail" &&
        !["skip", "timeout", "deadline-exceeded", "error"].includes(v.outcome)
      )
        throw new Error(`refusal-family: verdict "${v.name}" has unknown outcome "${v.outcome}"`);
      const [outcome, msg] = notRun
        ? [NOT_RUN, `${v.outcome}${v.notRun === true ? " (notRun)" : ""}: ${text}`]
        : [v.outcome, text];
      rows.set(key, { n: id, m: method, line: `${key}\t${outcome}\t${msg}` });
    }
  }
  if (verdicts === 0) throw new Error("refusal-family: the events file has no batch verdicts");
  for (const i of emitted ?? cells.keys()) {
    const c = cells[i];
    if (c === undefined) throw new Error(`refusal-family: emitted cell index ${i} is no cell`);
    const id = BASE_ID + 1 + i;
    for (const key of c.reader !== undefined
      ? [`${id}.${SET_TEST}`, `${id}.${READ_TEST}`]
      : [String(id)])
      if (!rows.has(key))
        throw new Error(`refusal-family: no verdict for cell ${key} (${cellName(c, i)})`);
  }
  return `${[...rows.values()]
    .sort((a, b) => a.n - b.n || (a.m < b.m ? -1 : a.m > b.m ? 1 : 0))
    .map((x) => x.line)
    .join("\n")}\n`;
}

export type JoinClass =
  | "equal"
  | "v3 refused"
  | "pass vs fail"
  | "bc codeunit failed"
  | "different value"
  | "different error text"
  | "one errors, one returns"
  | "transport-trimmed"
  | "v3 not run"
  | "bc not run";

/** Both sides' messages go through this before they are compared: line breaks and tabs become one space. */
export const normalizeMessage = (m: string | undefined): string =>
  (m ?? "").replace(/\r\n|[\r\n\t]/g, " ");

/** A cell's value ends in `]`; a message that starts `V:` but does not end that way lost its tail on the way. */
const intactValue = (m: string) => /^V:\[[\s\S]*\]$/.test(m);

export interface JoinRow {
  readonly id: number;
  readonly cell: Cell;
  readonly cls: JoinClass;
  /** A differing cell that depends on locale or time zone: that difference may explain it. */
  readonly depends: Cell["depends"];
  readonly v3: string;
  readonly bc: string;
}

/** The raw answer, with every escape visible (JSON), never collapsed whitespace. */
const say = (outcome: string, message: string | undefined) =>
  outcome === "pass" ? "pass" : `${outcome}: ${JSON.stringify(message ?? "")}`;

/** The report's cells must be the family's cells, in order (PR-83: any family; format-evaluate by default, as PR-52 used it). */
export function checkReportCells(
  results: readonly CellResult[],
  family: Family = FORMAT_EVALUATE,
): void {
  if (results.length !== family.cells.length)
    throw new Error(
      `the report has ${results.length} cells, the family ${family.name} ${family.cells.length}`,
    );
  for (const [i, r] of results.entries()) {
    const c = family.cells[i];
    if (c?.type !== r.cell.type || c.method !== r.cell.method || c.state !== r.cell.state)
      throw new Error(`cell ${i} of the report is not the family's cell ${i}`);
  }
}

/**
 * Join v3's results (`--json`, cell i is codeunit BASE_ID+1+i) with BC's rows, per cell. A BC id outside the family's range
 * or a cell with no BC row is refused, never skipped.
 */
export function joinCells(
  results: readonly CellResult[],
  bc: ReadonlyMap<number, BcRow>,
  /** PR-531: join only these cell indices (`--path-cells`); a BC row for any other cell is refused, a listed cell with no row too. */
  only?: readonly number[],
): JoinRow[] {
  const keep = only === undefined ? undefined : new Set(only);
  for (const id of bc.keys()) {
    if (id <= BASE_ID || id > BASE_ID + results.length)
      throw new Error(
        `refusal-family: BC id ${id} is outside the family's ${BASE_ID + 1}..${BASE_ID + results.length}`,
      );
    if (keep !== undefined && !keep.has(id - BASE_ID - 1))
      throw new Error(`refusal-family: BC row ${id} is for a cell outside the path cells`);
  }
  return results.flatMap((r, i) => {
    if (keep !== undefined && !keep.has(i)) return [];
    return [joinOne(r, i, bc)];
  });
}

function joinOne(r: CellResult, i: number, bc: ReadonlyMap<number, BcRow>): JoinRow {
  const id = BASE_ID + 1 + i;
  const got = bc.get(id);
  if (got === undefined) throw new Error(`refusal-family: no BC row for cell ${id}`);
  // PR-63: the row's form must fit the cell. A two-test cell needs the reader's row AND the setter's; a one-test cell takes a bare id.
  const form = got.form ?? "plain";
  if (r.cell.reader !== undefined) {
    if (form === "plain")
      throw new Error(
        `refusal-family: cell ${id} has two tests: give ${id}.${READ_TEST}, not ${id}`,
      );
    if (form === "setter") throw new Error(`refusal-family: no ${READ_TEST} row for cell ${id}`);
    if (got.setter === undefined)
      throw new Error(`refusal-family: no ${SET_TEST} row for cell ${id}`);
  } else if (form !== "plain" || got.setter !== undefined)
    throw new Error(`refusal-family: cell ${id} has one test: give ${id}, not a test suffix`);
  // a setter that failed makes the reader's answer meaningless: the answer is the setter's failure
  // PR-531: a setter that was not run makes the reader's answer "bc not run" too
  const b =
    got.setter !== undefined && got.setter.outcome === NOT_RUN
      ? { outcome: NOT_RUN, message: `${SET_TEST} not run: ${got.setter.message}` }
      : got.setter !== undefined && got.setter.outcome !== "pass"
        ? { outcome: "fail", message: `${SET_TEST} did not pass: ${got.setter.message}` }
        : got;
  const v3 = say(r.outcome, r.message);
  const row = (cls: JoinClass): JoinRow => ({
    id,
    cell: r.cell,
    cls,
    depends: cls !== "equal" ? r.cell.depends : undefined,
    v3,
    bc: say(b.outcome, b.message),
  });
  if (r.outcome === "refused") return row("v3 refused");
  if (r.outcome !== "pass" && r.outcome !== "fail") return row("v3 not run");
  // PR-531: a test LethAL's path did not run is no answer to compare
  if (b.outcome === NOT_RUN) return row("bc not run");
  // PR-530: an OnRun cell whose BC codeunit failed is its own class: the answer is the codeunit's, not a test's
  if (
    r.cell.onRun !== undefined &&
    (got.message.startsWith(CODEUNIT_FAILED) ||
      (got.setter?.message.startsWith(CODEUNIT_FAILED) ?? false))
  )
    return row("bc codeunit failed");
  const [rm, bm] = [normalizeMessage(r.message), normalizeMessage(b.message)];
  if (r.outcome === b.outcome && rm === bm) return row("equal");
  // PR-530: pass on one side and fail on the other flips a verdict, whatever the failure's text is
  if (r.outcome !== b.outcome) return row("pass vs fail");
  const starts = (o: string, m: string) => o === "fail" && m.startsWith("V:");
  if ((starts(r.outcome, rm) && !intactValue(rm)) || (starts(b.outcome, bm) && !intactValue(bm)))
    return row("transport-trimmed");
  const rv = starts(r.outcome, rm);
  const bv = starts(b.outcome, bm);
  if (rv && bv) return row("different value");
  if (rv !== bv) return row("one errors, one returns");
  return row("different error text");
}

export function joinTsv(rows: readonly JoinRow[]): string {
  return `${rows
    .map((r) =>
      [
        r.id,
        `${r.cell.type} ${r.cell.method} ${r.cell.state}`.trim(),
        r.cls,
        r.depends !== undefined ? `${r.depends}?` : "",
        r.v3,
        r.bc,
      ].join("\t"),
    )
    .join("\n")}\n`;
}

export function joinCounts(rows: readonly JoinRow[]): Record<string, number> {
  const n: Record<string, number> = {};
  for (const r of rows) {
    const k = r.depends !== undefined ? `${r.cls} (${r.depends}?)` : r.cls;
    n[k] = (n[k] ?? 0) + 1;
  }
  return n;
}

/** PR-524: what `--join` prints on stderr for a family's contrast pairs: each side's lines and the join counts plus the pair counts. */
export function joinPairReport(
  family: Family,
  rows: readonly JoinRow[],
): { lines: string[]; counts: Record<string, number> } {
  const sides = {
    "al-runner": vacuousPairs(
      family,
      rows.map((r) => r.v3),
    ),
    bc: vacuousPairs(
      family,
      rows.map((r) => r.bc),
    ),
  };
  const counts: Record<string, number> = joinCounts(rows);
  if (family.contrast !== undefined)
    for (const [side, ls] of Object.entries(sides)) Object.assign(counts, pairCounts(side, ls));
  // PR-530: the cells that apply to one kind of run only, named and counted apart
  const scoped = scopeCells(family);
  const scopeLines = (Object.entries(scoped) as ["codeunit" | "dev-session", string[]][]).flatMap(
    ([kind, names]) => {
      if (names.length === 0) return [];
      counts[`scope ${kind}`] = names.length;
      return [
        `PR-530: ${names.length} cell(s) apply to ${kind === "codeunit" ? "whole-codeunit runs" : "the dev-endpoint session"} only (not LethAL's per-method ${kind === "codeunit" ? "run" : "control-app session"}): ${names.join(", ")}`,
      ];
    },
  );
  return {
    lines: [
      ...Object.entries(sides).flatMap(([side, ls]) => ls.map((l) => `${l} (${side})`)),
      ...scopeLines,
    ],
    counts,
  };
}

/** PR-530: the family `--bc-tsv --family` indexes cells through: the BC-check app's, as `--emit-bc-check` emits (no cell BC cannot hold). */
export function bcTsvFamily(name: string): Family {
  const f = FAMILIES[name];
  if (f === undefined) throw new Error(`refusal-family: --family ${name} is not a listed family`);
  return bcCheckFamily(f);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const opt = (k: string) => {
    const i = args.indexOf(k);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const tsvAt = args.indexOf("--bc-tsv");
  if (tsvAt >= 0) {
    // PR-527: bun scripts/refusal-family.ts --bc-tsv <bcdev_test_run result.json> <out.tsv>
    const [input, out] = [args[tsvAt + 1], args[tsvAt + 2]];
    if (input === undefined || out === undefined)
      throw new Error(
        "usage: refusal-family.ts --bc-tsv <bcdev_test_run result.json> <out.tsv> [--family <name>]",
      );
    const named = opt("--family");
    const fam = named === undefined ? undefined : bcTsvFamily(named);
    const tsv = bcResultToTsv(await Bun.file(input).text(), fam);
    writeFileSync(out, tsv);
    console.log(`${tsv.split("\n").length - 1} rows -> ${out}`);
    process.exit(0);
  }
  const pathOnly = args.includes("--path-cells");
  // PR-531: --path-cells indexes cells through bcCheckFamily; a family that drops cells there would shift --join's indices
  const pathIndices = (name: string): number[] => {
    const full = FAMILIES[name];
    if (full === undefined)
      throw new Error(`refusal-family: --family ${name} is not a listed family`);
    if (bcCheckFamily(full).cells.length !== full.cells.length)
      throw new Error(`refusal-family: --path-cells: ${name} has cells a BC app cannot hold`);
    return pathCells(full);
  };
  const eventsAt = args.indexOf("--events-tsv");
  if (eventsAt >= 0) {
    // PR-531: bun scripts/refusal-family.ts --events-tsv <events.ndjson> <out.tsv> --family <name> [--path-cells]
    const [input, out] = [args[eventsAt + 1], args[eventsAt + 2]];
    const named = opt("--family");
    if (input === undefined || out === undefined || named === undefined)
      throw new Error(
        "usage: refusal-family.ts --events-tsv <events.ndjson> <out.tsv> --family <name> [--path-cells]",
      );
    const tsv = eventsToTsv(
      await Bun.file(input).text(),
      bcTsvFamily(named),
      pathOnly ? pathIndices(named) : undefined,
    );
    writeFileSync(out, tsv);
    console.log(`${tsv.split("\n").length - 1} rows -> ${out}`);
    process.exit(0);
  }
  const joinAt = args.indexOf("--join");
  if (joinAt >= 0) {
    // PR-52: bun scripts/refusal-family.ts --join <v3 report.json> <bc.tsv> [--family <name>] [--out <joined.tsv>]
    const [reportPath, bcPath] = [args[joinAt + 1], args[joinAt + 2]];
    if (reportPath === undefined || bcPath === undefined)
      throw new Error(
        "usage: refusal-family.ts --join <v3 report.json> <bc.tsv> [--family <name>] [--out <joined.tsv>]",
      );
    const named = opt("--family");
    const family = named === undefined ? FORMAT_EVALUATE : FAMILIES[named];
    if (family === undefined)
      throw new Error(`refusal-family: --family ${named} is not a listed family`);
    const results = JSON.parse(await Bun.file(reportPath).text()) as CellResult[];
    checkReportCells(results, family);
    const rows = joinCells(
      results,
      parseBcTsv(await Bun.file(bcPath).text()),
      pathOnly ? pathIndices(family.name) : undefined,
    );
    const out = opt("--out");
    if (out !== undefined) writeFileSync(out, joinTsv(rows));
    else process.stdout.write(joinTsv(rows));
    // PR-524: each side's vacuous and refused contrast pairs, listed and counted
    const { lines, counts } = joinPairReport(pathOnly ? pathFamily(family) : family, rows);
    for (const l of lines) console.error(l);
    console.error(JSON.stringify(counts, null, 2));
    const culture = linuxBcCultureCells(family);
    if (culture.length > 0) console.error(linuxBcCultureNote(family, culture.length));
    process.exit(0);
  }
  const f = FAMILIES[opt("--family") ?? ""];
  if (f === undefined)
    throw new Error(
      `usage: refusal-family.ts --family ${Object.keys(FAMILIES).join("|")} [--bin <al-runner>] [--out <dir>] [--json <file>] | --emit-bc-check <dir>`,
    );
  const check = opt("--emit-bc-check");
  if (check !== undefined) {
    // PR-17: only the app, under its own BC-check id and name, for a BC run; al-runner is not run
    // PR-531: --path-cells emits only the path cells, each under its own id
    const only = pathOnly ? pathIndices(f.name) : undefined;
    if (only !== undefined && only.length === 0)
      throw new Error(`refusal-family: ${f.name} has no path cell`);
    for (const [file, text] of Object.entries(emitApp(bcCheckFamily(f), bcCheckApp(f), only))) {
      mkdirSync(join(check, file, ".."), { recursive: true });
      writeFileSync(join(check, file), text);
    }
    process.exit(0);
  }
  const bin = opt("--bin") ?? "/work/tools/al-runner-v3/current/al-runner";
  const dir = opt("--out") ?? mkdtempSync(join(tmpdir(), "refusal-family-"));
  for (const [file, text] of Object.entries(emitApp(f))) {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  // PR-531: --no-client runs al-runner without a client session, as LethAL's non-GUI path can
  const note = noClientNote(f, args.includes("--no-client"));
  if (note !== undefined) console.error(note);
  const p = Bun.spawnSync(
    [bin, ...runArgs(f, dir, args.includes("--no-client") ? ["--no-client"] : [])],
    {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ALRUNNER_SEED: "1" },
      timeout: 600_000,
    },
  );
  let j: {
    tests?: { name: string; status: string; message?: string; notRun?: boolean }[];
    compilationErrors?: unknown[];
  };
  try {
    j = JSON.parse(p.stdout.toString());
  } catch (err) {
    throw new Error(
      `al-runner gave no JSON (exit ${p.exitCode}${p.exitedDueToTimeout === true ? ", timed out after 600 s" : ""}): ${String(err)}; stderr: ${p.stderr.toString().slice(-500)}`,
    );
  }
  if ((j.compilationErrors ?? []).length > 0 || !Array.isArray(j.tests) || j.tests.length === 0)
    throw new Error(
      `the generated app did not run (exit ${p.exitCode}): ${JSON.stringify(j.compilationErrors ?? []).slice(0, 2000)}`,
    );
  const results = classify(f, j.tests);
  const n = (o: Outcome) => results.filter((r) => r.outcome === o).length;
  console.log(
    `family ${f.name} on ${bin}: ${results.length} cells: pass ${n("pass")}, fail ${n("fail")}, refused ${n("refused")}, missing ${n("missing")} (app in ${dir})`,
  );
  for (const c of refusalClasses(f, results))
    console.log(
      `${c.known ? "known" : "NEW  "} ${c.cells.length} cell(s): ${c.text}\n        ${c.cells.join(", ")}`,
    );
  // PR-524: a contrast pair whose two answers are equal measured nothing
  for (const l of vacuousPairs(
    f,
    results.map((r) => say(r.outcome, r.message)),
  ))
    console.log(l);
  for (const r of results.filter((x) => x.outcome === "missing" || x.outcome === "timeout"))
    console.log(`${r.outcome.toUpperCase()}: ${r.cell.type}.${r.cell.method} (${r.cell.state})`);
  for (const r of results.filter((x) => x.outcome === "fail"))
    console.log(
      `fail: ${r.cell.type}.${r.cell.method} (${r.cell.state}): ${(r.message ?? "").slice(0, 160)}`,
    );
  const json = opt("--json");
  if (json !== undefined) writeFileSync(json, `${JSON.stringify(results, null, 2)}\n`);
  // A cell with no row means the run did not cover the family: not a result to read.
  if (n("missing") > 0) process.exitCode = 2;
}
