/**
 * PR-676 (R1327 step 1): the sidecar-channel fact. Can state in a .NET type hosted by al-runner's .NET sidecar cross the
 * ENTRIES of one serve request? PR-442's 14 entry facts measured the AL-side channels, but leg C runs with no sidecar
 * (R1017), so no .NET channel was ever measured. Dropping the echo entries (R1327 step 2) is safe only if none carries.
 *
 * GATE-ONLY: the update gate runs it on a binary WITH its sidecar (a candidate's staged copy, or `current` on a re-gate),
 * never in leg C, records the verdict in the build's record (`sidecarFacts`), and never fails on it. Only `matches`
 * lets step 2 go on; anything else stops at the owner (orchestrator ruling, 2026-12-03).
 *
 * The probe is PR-442's, with its own apps: the same three request shapes and readers (`runEntryProbe`), and one channel,
 * `System.AppContext.SetData/GetData` (process-wide static state the sidecar policy allows). The writer writes the text of
 * the resource its entry was sent, so a value is traceable to the entry that wrote it.
 */
import {
  ENTRY_CARRY_PREFIX,
  ENTRY_DEAD_PREFIX,
  ENTRY_MODES,
  ENTRY_RESOURCE,
  ENTRY_SENT,
  type EntryRun,
  type V3Fact,
  type V3ProbeEnv,
  readEntryRun,
  runEntryProbe,
} from "./al-runner-v3-contract";

export const SIDECAR_FACT = "entry-no-cross-sidecar-static";
/** The channels, as the reader reports them (`key=value`). */
export const SIDECAR_CHANNELS = [
  "appcontext",
  "culture",
  "threadslot",
  "regexcache",
  "file",
  "isostore",
] as const;
/** The folder the isostore channel writes in the sidecar's isolated storage (the CLI deletes it before and after). */
export const SIDECAR_ISO_FOLDER = "LETHAL-PSC";
/** What a reader reports for a channel nothing has written. */
export const SIDECAR_NONE = "NONE";
/** What a reader reports when reading the channel throws (refused at run time). */
export const SIDECAR_REFUSED = "REFUSED";
const SIDECAR_CU = "Codeunit50805";

// The channels (the full inventory, with the reason each other family cannot carry, is in the PR-676 spec):
// - appcontext: System.AppContext.SetData/GetData, process-wide static state in CoreLib, inside the sidecar process.
// - culture: CultureInfo.DefaultThreadCurrentCulture, a second process-wide CoreLib static. The value is a culture name
//   (fr-FR, de-DE, it-IT); any other culture reads NONE, since no writer wrote it (current's sidecar starts at en-US).
//   Its read first builds de-DE, as the write does, so a sidecar that cannot build cultures (ICU) reads REFUSED, by name.
// - threadslot: Thread named data slots (GetNamedDataSlot, SetData, GetData): per-THREAD state in CoreLib, which carries
//   only if the sidecar runs two entries on one thread.
// - regexcache: Regex.CacheSize, a static setting in a second assembly, inside the sidecar process. Default 15.
// - file: System.IO.Directory, which al-runner answers ITSELF from the session's in-memory file system (ADR-056, the store
//   AL's own File type uses) before the policy, so it is state in al-runner's own process, not the sidecar's.
// - isostore: System.IO.IsolatedStorage (allowed): the sidecar's REAL disk, under $HOME. The writer creates
//   LETHAL-PSC/<value>; the reader checks the three names. The disk outlives the run, so the CLI deletes every LETHAL-PSC
//   folder of the isolated store before the probe and in a finally (scripts/al-runner-v3-sidecar-fact.ts).
// Each write and read is a TryFunction, so a channel whose .NET call throws reads REFUSED, by name, instead of erroring the
// row. Any REFUSED read makes the fact `unmeasurable` (a refused channel is never counted as "cannot carry").
// The writer writes the text of its entry's resource (regexcache: a number that maps back to it).
const SIDECAR_TARGET_AL = `dotnet
{
    assembly("mscorlib")
    {
        type("System.AppContext"; "PSC AppContext") { }
        type("System.Object"; "PSC Object") { }
        type("System.IO.Directory"; "PSC Directory") { }
        type("System.Globalization.CultureInfo"; "PSC Culture") { }
        type("System.Threading.Thread"; "PSC Thread") { }
        type("System.LocalDataStoreSlot"; "PSC Slot") { }
        type("System.IO.IsolatedStorage.IsolatedStorageFile"; "PSC IsoStore") { }
        type("System.IO.IsolatedStorage.IsolatedStorageFileStream"; "PSC IsoStream") { }
    }
    assembly("System")
    {
        type("System.Text.RegularExpressions.Regex"; "PSC Regex") { }
    }
}

codeunit 50800 "PSC Store"
{
    procedure Write()
    var
        Value: Text;
    begin
        Value := NavApp.GetResourceAsText('${ENTRY_RESOURCE}', TextEncoding::UTF8);
        if TryWriteContext(Value) then;
        if TryWriteCulture(Value) then;
        if TryWriteSlot(Value) then;
        if TryWriteRegex(Value) then;
        if TryWriteFile(Value) then;
        if TryWriteIso(Value) then;
    end;

    procedure Report(): Text
    begin
        exit(StrSubstNo('appcontext=%1 culture=%2 threadslot=%3 regexcache=%4 file=%5 isostore=%6',
            ReadContext(), ReadCulture(), ReadSlot(), ReadRegex(), ReadFile(), ReadIso()));
    end;

    local procedure ReadIso(): Text
    var
        V: Text;
    begin
        if TryReadIso(V) then
            exit(V);
        exit('${SIDECAR_REFUSED}');
    end;

    [TryFunction]
    local procedure TryWriteIso(Value: Text)
    var
        Iso: DotNet "PSC IsoStore";
        Store: DotNet "PSC IsoStore";
        S: DotNet "PSC IsoStream";
    begin
        Store := Iso.GetUserStoreForAssembly();
        Store.CreateDirectory('${SIDECAR_ISO_FOLDER}');
        S := Store.CreateFile('${SIDECAR_ISO_FOLDER}/' + Value);
        S.Close();
        Store.Close();
    end;

    [TryFunction]
    local procedure TryReadIso(var V: Text)
    var
        Iso: DotNet "PSC IsoStore";
        Store: DotNet "PSC IsoStore";
    begin
        Store := Iso.GetUserStoreForAssembly();
        V := '${SIDECAR_NONE}';
        if Store.FileExists('${SIDECAR_ISO_FOLDER}/MUT-Z') then
            V := 'MUT-Z';
        if Store.FileExists('${SIDECAR_ISO_FOLDER}/MUT-A') then
            V := 'MUT-A';
        if Store.FileExists('${SIDECAR_ISO_FOLDER}/MUT-B') then
            V := 'MUT-B';
        Store.Close();
    end;

    local procedure ReadCulture(): Text
    var
        V: Text;
    begin
        if TryReadCulture(V) then
            exit(V);
        exit('${SIDECAR_REFUSED}');
    end;

    local procedure ReadSlot(): Text
    var
        V: Text;
    begin
        if TryReadSlot(V) then
            exit(V);
        exit('${SIDECAR_REFUSED}');
    end;

    [TryFunction]
    local procedure TryWriteCulture(Value: Text)
    var
        Ci: DotNet "PSC Culture";
    begin
        Ci.DefaultThreadCurrentCulture := Ci.GetCultureInfo(CultureOf(Value));
    end;

    [TryFunction]
    local procedure TryReadCulture(var V: Text)
    var
        Ci: DotNet "PSC Culture";
        Probe: DotNet "PSC Culture";
        Current: DotNet "PSC Culture";
    begin
        Probe := Ci.GetCultureInfo('de-DE');
        Current := Ci.DefaultThreadCurrentCulture;
        V := '${SIDECAR_NONE}';
        if IsNull(Current) then
            exit;
        case Current.Name of
            'fr-FR':
                V := 'MUT-Z';
            'de-DE':
                V := 'MUT-A';
            'it-IT':
                V := 'MUT-B';
        end;
        // Any other culture (current's sidecar starts at en-US, measured 2026-12-05) is no writer's value: NONE.
    end;

    local procedure CultureOf(Value: Text): Text
    begin
        case Value of
            'MUT-Z':
                exit('fr-FR');
            'MUT-A':
                exit('de-DE');
            'MUT-B':
                exit('it-IT');
        end;
        exit('es-ES');
    end;

    [TryFunction]
    local procedure TryWriteSlot(Value: Text)
    var
        T: DotNet "PSC Thread";
    begin
        T.SetData(T.GetNamedDataSlot('LETHAL_PSC'), Value);
    end;

    [TryFunction]
    local procedure TryReadSlot(var V: Text)
    var
        T: DotNet "PSC Thread";
        Data: DotNet "PSC Object";
    begin
        Data := T.GetData(T.GetNamedDataSlot('LETHAL_PSC'));
        if IsNull(Data) then
            V := '${SIDECAR_NONE}'
        else
            V := Data.ToString();
    end;

    local procedure ReadContext(): Text
    var
        V: Text;
    begin
        if TryReadContext(V) then
            exit(V);
        exit('${SIDECAR_REFUSED}');
    end;

    local procedure ReadRegex(): Text
    var
        V: Text;
    begin
        if TryReadRegex(V) then
            exit(V);
        exit('${SIDECAR_REFUSED}');
    end;

    local procedure ReadFile(): Text
    var
        V: Text;
    begin
        if TryReadFile(V) then
            exit(V);
        exit('${SIDECAR_REFUSED}');
    end;

    [TryFunction]
    local procedure TryWriteContext(Value: Text)
    var
        Context: DotNet "PSC AppContext";
    begin
        Context.SetData('LETHAL_PSC', Value);
    end;

    [TryFunction]
    local procedure TryReadContext(var V: Text)
    var
        Context: DotNet "PSC AppContext";
        Data: DotNet "PSC Object";
    begin
        Data := Context.GetData('LETHAL_PSC');
        if IsNull(Data) then
            V := '${SIDECAR_NONE}'
        else
            V := Data.ToString();
    end;

    [TryFunction]
    local procedure TryWriteRegex(Value: Text)
    var
        Rgx: DotNet "PSC Regex";
    begin
        Rgx.CacheSize := CodeOf(Value);
    end;

    [TryFunction]
    local procedure TryReadRegex(var V: Text)
    var
        Rgx: DotNet "PSC Regex";
        N: Integer;
    begin
        N := Rgx.CacheSize;
        case N of
            15:
                V := '${SIDECAR_NONE}';
            71:
                V := 'MUT-Z';
            72:
                V := 'MUT-A';
            73:
                V := 'MUT-B';
            else
                V := Format(N);
        end;
    end;

    [TryFunction]
    local procedure TryWriteFile(Value: Text)
    var
        D: DotNet "PSC Directory";
    begin
        D.CreateDirectory(FolderOf(Value));
    end;

    [TryFunction]
    local procedure TryReadFile(var V: Text)
    var
        D: DotNet "PSC Directory";
    begin
        V := '${SIDECAR_NONE}';
        if D.Exists(FolderOf('MUT-Z')) then
            V := 'MUT-Z';
        if D.Exists(FolderOf('MUT-A')) then
            V := 'MUT-A';
        if D.Exists(FolderOf('MUT-B')) then
            V := 'MUT-B';
    end;

    // ADR-056 serves Directory.CreateDirectory and Directory.Exists from the session's in-memory store (not WriteAllText),
    // so the value is the NAME of a folder under the run's temporary folder.
    local procedure FolderOf(Value: Text): Text
    begin
        exit(TemporaryPath() + 'lethal-psc-' + Value);
    end;

    local procedure CodeOf(Value: Text): Integer
    begin
        case Value of
            'MUT-Z':
                exit(71);
            'MUT-A':
                exit(72);
            'MUT-B':
                exit(73);
        end;
        exit(70);
    end;
}
`;

const SIDECAR_TESTS_AL = `codeunit 50805 "PSC Entry Tests"
{
    Subtype = Test;

    [Test]
    procedure A_Reader1()
    begin
        Report();
    end;

    [Test]
    procedure B_Writer()
    var
        Store: Codeunit "PSC Store";
    begin
        Store.Write();
    end;

    [Test]
    procedure C_Reader2()
    begin
        Report();
    end;

    local procedure Report()
    var
        Store: Codeunit "PSC Store";
    begin
        Error('MEASURED %1', Store.Report());
    end;
}
`;

const SIDECAR_TARGET_ID = "5b6a2c1e-4f3d-4e8a-9c21-676000000011";
const SIDECAR_TARGET_APP_JSON = JSON.stringify({
  id: SIDECAR_TARGET_ID,
  name: "PR676 Sidecar Probe Target",
  publisher: "LethAL",
  version: "1.0.0.0",
  idRanges: [{ from: 50800, to: 50804 }],
  resourceFolders: ["Res"],
  target: "OnPrem",
  runtime: "17.0",
  platform: "28.0.0.0",
  application: null,
});
const SIDECAR_TESTS_APP_JSON = JSON.stringify({
  id: "5b6a2c1e-4f3d-4e8a-9c21-676000000012",
  name: "PR676 Sidecar Probe Tests",
  publisher: "LethAL",
  version: "1.0.0.0",
  dependencies: [
    {
      id: SIDECAR_TARGET_ID,
      name: "PR676 Sidecar Probe Target",
      publisher: "LethAL",
      version: "1.0.0.0",
    },
  ],
  idRanges: [{ from: 50805, to: 50809 }],
  target: "OnPrem",
  runtime: "17.0",
  platform: "28.0.0.0",
  application: null,
});

const EXPECTED = `sidecar .NET state (${SIDECAR_CHANNELS.join(", ")}) does not cross entries of one serve request, nor requests on one daemon: every first reader and e2's reader read ${SIDECAR_NONE}, in all six runs (T-flag, T-plain, C-method; login replay off and on); the positive control reads the value its own entry wrote`;

/** The al-runner policy a reading was taken under: `crates/al-vm/src/dotnet/policy.txt`'s git blob sha at the build's commit. */
export type SidecarPolicy =
  | { readonly commit: string; readonly blobSha: string }
  | { readonly error: string };

/**
 * The verdict from the six runs. Per run and channel:
 * - dead: the rows are not the expected ones, a reader does not report the channel, or the positive control (the writer's
 *   entry's last reader) does not read the resource its entry was sent. A dead probe is `unmeasurable` (PR-676 plan: a
 *   reading that cannot be trusted, never a carry and never clean).
 * - carry: e2's reader reads anything but NONE (a value written by an earlier entry), or the first reader of a request
 *   does (a value left by an earlier REQUEST on the same daemon: process-wide state crosses entries too).
 * Any carry is `diverged`; else any dead run, or a missing run, is `unmeasurable`; else `matches`.
 */
export function judgeSidecarFact(
  runs: readonly EntryRun[],
  policy: SidecarPolicy,
  hashes?: string,
): V3Fact {
  // The orchestrator's rule (2026-12-05): the reading names the policy it was taken under, so a policy change re-opens it.
  const policyText =
    "error" in policy
      ? `policy.txt unreadable: ${policy.error.slice(0, 200)}`
      : `policy.txt blob ${policy.blobSha} at al-runner ${policy.commit}`;
  const out = (verdict: V3Fact["verdict"], measured: string): V3Fact => ({
    fact: SIDECAR_FACT,
    kind: "capability",
    verdict,
    expected: EXPECTED,
    measured: `${measured}; ${policyText}${hashes !== undefined ? `; ${hashes}` : ""}`,
  });
  // No policy, no verdict: a reading that cannot name its policy cannot be re-opened by a policy change.
  if ("error" in policy) return out("unmeasurable", "the sidecar policy's sha could not be read");
  const missing: string[] = [];
  const carry: string[] = [];
  const dead: string[] = [];
  const seen: string[] = [];
  for (const replay of [false, true])
    for (const mode of ENTRY_MODES) {
      const label = `replay=${replay ? 1 : 0} ${mode}`;
      const run = runs.find((x) => x.replay === replay && x.mode === mode);
      if (run === undefined) {
        missing.push(`${label}: no run`);
        continue;
      }
      if ("failed" in run.answer) {
        missing.push(`${label}: ${run.answer.failed.slice(0, 200)}`);
        continue;
      }
      const r = readEntryRun(mode, run.answer.rows, SIDECAR_CU);
      if (r.problem !== undefined) {
        // The first errored row's message (else the first row's) says why: a compile error, a refused .NET type.
        const rows = run.answer.rows;
        const why = (rows.find((x) => x.status === "error") ?? rows[0])?.message;
        dead.push(
          `${label}: ${r.problem}${why !== undefined ? `; first message: ${why.slice(0, 300)}` : ""}`,
        );
        continue;
      }
      const wrote = ENTRY_SENT[r.ctrlEntry] ?? "";
      for (const key of SIDECAR_CHANNELS) {
        const [d, e, c] = [r.def[key], r.e2[key], r.ctrl[key]];
        seen.push(`${label}: ${key} first=${d} e2=${e} control=${c}`);
        if (d === undefined || e === undefined || c === undefined) {
          dead.push(`${label}: the readers do not report ${key}`);
          continue;
        }
        // Review (PR-676) blocker: a refused read is never "cannot carry". A sidecar that does not start refuses every
        // sidecar channel while `file` (served by al-runner itself) still reads clean, so allowing refused channels let
        // a build with no working sidecar read `matches`. Any REFUSED read makes the probe dead.
        if ([d, e, c].includes(SIDECAR_REFUSED)) {
          dead.push(`${label}: ${key} is refused`);
          continue;
        }
        if (c !== wrote)
          dead.push(
            `${label}: the ${key} control reads ${c}, not ${wrote} (its own entry's write)`,
          );
        if (e !== SIDECAR_NONE) carry.push(`${label} ${key} e2=${e}`);
        if (d !== SIDECAR_NONE) carry.push(`${label} ${key} first=${d} (from an earlier request)`);
      }
    }
  const text = seen.join("; ");
  if (carry.length > 0)
    return out("diverged", `${ENTRY_CARRY_PREFIX} ${carry.join(", ")}: ${text}`);
  if (missing.length > 0) return out("unmeasurable", `no answer: ${missing.join("; ")}`);
  if (dead.length > 0)
    return out("unmeasurable", `${ENTRY_DEAD_PREFIX} ${dead.join("; ")}; ${text}`);
  return out("matches", text);
}

/**
 * R1327: how many of the runs' entry summaries carry a non-empty `resourcesHash` (al-runner PR #10164). Reported, never a
 * verdict: step 2's own check reads the field against LethAL's own hash.
 */
export function resourcesHashCount(
  summaries: readonly (readonly Record<string, unknown>[])[],
): string {
  const all = summaries.flat();
  const withHash = all.filter((s) => typeof s.resourcesHash === "string" && s.resourcesHash !== "");
  return `resourcesHash on ${withHash.length} of ${all.length} entry summaries`;
}

/**
 * The fact, on a binary that has its sidecar beside it. Never throws: a run it could not read is `unmeasurable`.
 * R1581: `putServiceFile` puts the BC build's service file into the probe's own cache first (`cacheDir`); with a fault no
 * daemon starts and the fact is `unmeasurable`, by name.
 */
export async function runSidecarFact(
  env: V3ProbeEnv & { readonly cacheDir: string },
  root: string,
  policy: SidecarPolicy,
  putServiceFile: (cache: string) => Promise<string | undefined>,
): Promise<V3Fact> {
  const fault = await putServiceFile(env.cacheDir);
  if (fault !== undefined)
    return { ...judgeSidecarFact([], policy), verdict: "unmeasurable", measured: fault };
  const { runs, summaries } = await runEntryProbe(
    { ...env, environment: "onprem" },
    root,
    "sidecar-channel",
    SIDECAR_CU,
    {
      targetAppJson: SIDECAR_TARGET_APP_JSON,
      targetAl: SIDECAR_TARGET_AL,
      testsAppJson: SIDECAR_TESTS_APP_JSON,
      testsAl: SIDECAR_TESTS_AL,
    },
  );
  return judgeSidecarFact(runs, policy, resourcesHashCount(summaries));
}
