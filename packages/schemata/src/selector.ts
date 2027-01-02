/**
 * R979: instrumented code calls the selector at every guard, and the selector is in no permission set the project declares. A
 * test that narrows the session to an exact set (`Permissions Mock.SetExactPermissionSet`) then cannot execute it, so the test
 * fails at baseline for LethAL's sake (35 of Microsoft's No. Series tests on v3). The property gives the codeunit Execute on
 * itself. All three selector emitters carry it, so swapping one for another keeps the shape.
 */
export const SELECTOR_INHERENT_PERMISSIONS = "InherentPermissions = X;";

export interface SelectorConfig {
  readonly selectorId: number;
  readonly controlId: number;
  readonly tableId: number;
}

// Since Layer 5C-A Task 4 the active-mutant state lives in the `LethAL Control` extension
// (extensions/lethal-control/): it owns the `LC Mutation Active` table, the SetActive/ClearActive
// control surface, and the OData web service. The instrumented target only emits the delegating
// `Mutation Selector` + the register-install/upgrade codeunits below. The former in-target
// `emitMutationActiveTable`/`emitMutationControl`/`emitWebServicesXml` emitters were removed as
// dead code (Layer 5C-A cleanup) — see git history for the historical shape.

/**
 * The instrumented target's `Mutation Selector` — since Layer 5C-A Task 4 a thin DELEGATE into
 * the `LethAL Control` extension. `Active(MutantId)` forwards the full identity tuple
 * `(targetAppId, artifactId, mutantId)` to `LC Control State.IsActive`, which owns the active
 * state (the target no longer holds a `Mutation Active` table or caches anything). The dispatch
 * seam is UNCHANGED — guards still emit `MutationSelector.Active('<id>')` and `compile.ts` still
 * injects `var MutationSelector: Codeunit "Mutation Selector";`; only what `Active` DOES changed.
 *
 * `LC Control State` resolves by unqualified name across the `LethAL Control` app dependency
 * (added to the target's `app.json` — see `project.ts` / orchestrator). No `using LethAL.Control;`
 * directive: the target declares no namespace, so a `using` would be ignored anyway (alc AL0789)
 * — verified live on Cronus281 that the bare reference resolves without it.
 *
 * al-runner never compiles this: `AlRunnerBackend.activate()` overwrites the whole selector file
 * with `emitStaticSelector` (self-contained, no control dependency) before its lazy `alc` run.
 * The procedure set here (`Active`, `Reached`, `ArtifactId`, `TargetAppId`) MUST stay identical to
 * `emitStaticSelector`'s (parity rule — see that emitter's doc comment for why).
 *
 * `TargetAppId()` (Layer 5C-A Task 8) makes this codeunit the SINGLE source of the baked
 * `(targetAppId, artifactId)` identity tuple: `emitRegisterInstall`/`emitRegisterUpgrade` now
 * read both values off this selector instead of taking them as separate string args, so
 * registration can never diverge from the id `Active` presents to the guard.
 */
export function emitMutationSelector(
  cfg: SelectorConfig & { artifactId: string; targetAppId: string },
): string {
  return `codeunit ${cfg.selectorId} "Mutation Selector"
{
    ${SELECTOR_INHERENT_PERMISSIONS}

    procedure Active(MutantId: Text): Boolean
    var
        ControlState: Codeunit "LC Control State";
    begin
        exit(ControlState.IsActive('${cfg.targetAppId}', '${cfg.artifactId}', MutantId));
    end;

    // GH-24: called from a statement-grain mutant's own branch, at its own statement.
    procedure Reached(MutantId: Text)
    var
        ControlState: Codeunit "LC Control State";
    begin
        ControlState.NoteReached('${cfg.targetAppId}', '${cfg.artifactId}', MutantId);
    end;

    procedure ArtifactId(): Text
    begin
        exit('${cfg.artifactId}');
    end;

    procedure TargetAppId(): Text
    begin
        exit('${cfg.targetAppId}');
    end;
}
`;
}

/**
 * The instrumented target's install codeunit — registers this target's identity into the
 * `LethAL Control` extension on a FRESH install (OnInstallAppPerCompany fires only then).
 * Identity is read from `Mutation Selector` so registration can NEVER diverge from the id
 * `Active` presents to the guard (design §A). Object id: the freed `controlId`.
 */
export function emitRegisterInstall(cfg: { objectId: number }): string {
  return `codeunit ${cfg.objectId} "Mutation Register"
{
    Subtype = Install;

    trigger OnInstallAppPerCompany()
    var
        State: Codeunit "LC Control State";
        Selector: Codeunit "Mutation Selector";
    begin
        State.RegisterArtifact(Selector.TargetAppId(), Selector.ArtifactId());
    end;
}
`;
}

/**
 * The instrumented target's upgrade codeunit — re-registers identity on every republish
 * (OnUpgradePerCompany fires on a ForceSync republish with an increased version; live-probed
 * 2026-07-22, mem:runmutant_odata). Same identity-from-selector rule as install. Object id:
 * the freed `tableId` (the in-target Mutation Active table is gone).
 */
export function emitRegisterUpgrade(cfg: { objectId: number }): string {
  return `codeunit ${cfg.objectId} "Mutation Upgrade"
{
    Subtype = Upgrade;

    trigger OnUpgradePerCompany()
    var
        State: Codeunit "LC Control State";
        Selector: Codeunit "Mutation Selector";
    begin
        State.RegisterArtifact(Selector.TargetAppId(), Selector.ArtifactId());
    end;
}
`;
}

/** The resource file `emitResourceSelector` reads, relative to the declared resource folder. */
export const SELECTOR_RESOURCE_NAME = "active-mutant.txt";

/** The folder added to the instrumented app's `resourceFolders` to hold that file. */
export const SELECTOR_RESOURCE_FOLDER = "LethALResources";

/** PR-918: the login-replay selector's two more resource files (same folder). */
export const SELECTOR_START_RESOURCE_NAME = "start-mutant.txt";
export const SELECTOR_LOGIN_IDS_RESOURCE_NAME = "login-ids.txt";
/** PR-918: `login-ids.txt` holding exactly this puts the selector in census mode. */
export const SELECTOR_CENSUS_MARKER = "CENSUS";

/** Written to the resource file for the BASELINE, where no mutant is active. */
export const SELECTOR_RESOURCE_NONE = "NONE";

/**
 * R222 — a selector that reads the active mutant from a RESOURCE FILE at runtime, so the bundle is
 * compiled ONCE and each further mutant costs a test run instead of a compile.
 *
 * ## Why this can work at all
 *
 * al-runner reads a source-backed resource with `File.ReadAllBytes` on EVERY AL read, memoising
 * only the folder list (`AlRunner/Patches/NavAppResourcePatches.cs`), and its output-cache key
 * enumerates `"*.al"` plus a manifest fragment and the dependency list, so resource CONTENTS never
 * enter it (`AlRunner/ProgramSupport/Dependencies.cs`). Rewriting the file therefore changes what
 * compiled AL sees while the compile stays a cache HIT.
 *
 * MEASURED end to end before this was written, on one warm server with every `.al` byte-identical
 * and only the text file changing:
 *
 * ```text
 *   resource M0001 -> pass, cached=false, 8.8 s   (the one compile)
 *   resource M0002 -> FAIL, cached=true,  0.1 s
 *   resource M0001 -> pass, cached=true,  0.1 s
 * ```
 *
 * Against `emitStaticSelector`, which bakes the id in as a constant and costs a recompile per
 * mutant: 12.5 s cold and 0.4 s warm-incremental on a two-file fixture, and 65 s per invocation on
 * a 553-file application.
 *
 * ## Why `SingleInstance` and the lazy load are not incidental
 *
 * `Active()` is called at EVERY mutated site, so a naive implementation does filesystem I/O per
 * guard. `SingleInstance` plus a `Loaded` flag makes it one read per instance lifetime; al-runner
 * clears SingleInstance state at its isolation resets, so the value is re-read after each reset and
 * cannot go stale WITHIN a request, while a request only ever scores one mutant anyway.
 *
 * ## No mutant during install or upgrade (R887)
 *
 * On BC the target is published once, before any mutant is set, so its install and upgrade code
 * always runs unmutated. al-runner runs that code inside each run, after the resource is in place,
 * so without this guard the run's mutant was live there too: it could make the install fail (an
 * `error` verdict) or change the rows the install writes (a kill BC would not see). So `Active()`
 * answers false outside a normal session, BEFORE it reads the resource, which also keeps install
 * code from reading a resource file at all. Measured on al-runner edge-05d692e5e: install triggers
 * see `ExecutionContext::Install`, tests see `Normal` (`/coord/handoff/R-884/probe/`).
 *
 * ## The parity rule
 *
 * `emitMutationSelector`, `emitStaticSelector` and this MUST expose an identical procedure set:
 * a caller swapping one for another must not lose a procedure the instrumented AL calls.
 */
export function emitResourceSelector(cfg: {
  objectId: number;
  artifactId: string;
  targetAppId: string;
  /** PR-918: the login-replay variant (al-runner v3 only). Absent or false: today's bytes. */
  loginReplay?: boolean;
}): string {
  if (cfg.loginReplay === true) return emitLoginReplaySelector(cfg);
  return `codeunit ${cfg.objectId} "Mutation Selector"
{
    SingleInstance = true;
    ${SELECTOR_INHERENT_PERMISSIONS}

    var
        Loaded: Boolean;
        ActiveId: Text;

    procedure Active(MutantId: Text): Boolean
    begin
        if GetExecutionContext() <> ExecutionContext::Normal then
            exit(false);
        if not Loaded then begin
            ActiveId := NavApp.GetResourceAsText('${SELECTOR_RESOURCE_NAME}', TextEncoding::UTF8);
            Loaded := true;
        end;
        exit(MutantId = ActiveId);
    end;

    procedure Reached(MutantId: Text)
    begin
        // ponytail: al-runner has no channel back to LethAL, so reach is not measured there (GH-24).
    end;

    procedure ArtifactId(): Text
    begin
        exit('${cfg.artifactId}');
    end;

    procedure TargetAppId(): Text
    begin
        exit('${cfg.targetAppId}');
    end;
}
`;
}

/**
 * PR-918 (design draft 4): the login-replay variant of the resource selector. Three resource files:
 * `active-mutant.txt` (the body id), `start-mutant.txt` (the id when it belongs to the login set) and
 * `login-ids.txt` (the set, one id per line; `CENSUS` turns the census on). An id in the set is compared with
 * the start file, every other id with the body file, each read lazily, so a login that asks only set ids never
 * reads the body file and its recording is the same for every body mutant. Lines of `login-ids.txt` that are
 * no id (the confirm nonce, later) never match an id, so they are ignored. In CENSUS mode `Active()` is false for
 * every id and the ids asked are recorded; `CensusIds()` returns them (this variant only).
 *
 * R1622: what one guard costs. A guard runs at every mutated site, so a look-up in the set on each call took back much of
 * what the replayed logins saved. Once both files are read, a guard is two flags and two comparisons. Two things keep the
 * answers as they were:
 * - A text standing in the wrong file (the start file with a text outside the set, or the body file with an id of the set)
 *   is dropped when the file is loaded, as the look-up ignored it. So the comparisons need no set.
 * - Only a guard with a body id reads the body file. So a login that asks only set ids leaves `BodyLoaded` off, and the next
 *   entry that replays that login still reads its own body file.
 *
 * The login-path subscriber reads `login-ids.txt` unconditionally (condition 4): a login that asks no id would
 * otherwise have no resource text in its key. It subscribes to the event the premise login stand-in
 * (`/coord/handoff/PR-918/probe-b2`) subscribes to, the one al-runner images: `OnRegisterManualSetup` of
 * `Codeunit "Guided Experience"`.
 */
function emitLoginReplaySelector(cfg: {
  objectId: number;
  artifactId: string;
  targetAppId: string;
}): string {
  return `codeunit ${cfg.objectId} "Mutation Selector"
{
    SingleInstance = true;
    ${SELECTOR_INHERENT_PERMISSIONS}

    var
        SetLoaded: Boolean;
        StartLoaded: Boolean;
        BodyLoaded: Boolean;
        CensusOn: Boolean;
        LoginSet: Dictionary of [Text, Boolean];
        Asked: List of [Text];
        StartId: Text;
        BodyId: Text;
        LoginEventRead: Boolean;

    procedure Active(MutantId: Text): Boolean
    begin
        if GetExecutionContext() <> ExecutionContext::Normal then
            exit(false);
        if BodyLoaded and StartLoaded then
            exit((MutantId = BodyId) or (MutantId = StartId));
        LoadLoginIds();
        if CensusOn then begin
            if not Asked.Contains(MutantId) then
                Asked.Add(MutantId);
            exit(false);
        end;
        LoadStartId();
        if LoginSet.ContainsKey(MutantId) then
            exit(MutantId = StartId);
        BodyId := NavApp.GetResourceAsText('${SELECTOR_RESOURCE_NAME}', TextEncoding::UTF8);
        if LoginSet.ContainsKey(BodyId) then
            BodyId := '';
        BodyLoaded := true;
        exit(MutantId = BodyId);
    end;

    local procedure LoadStartId()
    begin
        if StartLoaded then
            exit;
        StartId := NavApp.GetResourceAsText('${SELECTOR_START_RESOURCE_NAME}', TextEncoding::UTF8);
        if not LoginSet.ContainsKey(StartId) then
            StartId := '';
        StartLoaded := true;
    end;

    procedure Reached(MutantId: Text)
    begin
        // ponytail: al-runner has no channel back to LethAL, so reach is not measured there (GH-24).
    end;

    procedure ArtifactId(): Text
    begin
        exit('${cfg.artifactId}');
    end;

    procedure TargetAppId(): Text
    begin
        exit('${cfg.targetAppId}');
    end;

    procedure CensusIds(): Text
    var
        Id: Text;
        Result: Text;
    begin
        foreach Id in Asked do begin
            if Result <> '' then
                Result += ',';
            Result += Id;
        end;
        exit(Result);
    end;

    // True once the login-path subscriber below ran in this session: the census reports it (the read is proved per project).
    procedure LoginRead(): Boolean
    begin
        exit(LoginEventRead);
    end;

    [EventSubscriber(ObjectType::Codeunit, Codeunit::"Guided Experience", 'OnRegisterManualSetup', '', false, false)]
    local procedure ReadLoginIdsOnLogin()
    begin
        LoginEventRead := true;
        LoadLoginIds();
    end;

    local procedure LoadLoginIds()
    var
        Content: Text;
        Line: Text;
        Lines: List of [Text];
        CR: Text[1];
        LF: Text[1];
    begin
        if SetLoaded then
            exit;
        Content := NavApp.GetResourceAsText('${SELECTOR_LOGIN_IDS_RESOURCE_NAME}', TextEncoding::UTF8);
        SetLoaded := true;
        if Content.Trim() = '${SELECTOR_CENSUS_MARKER}' then begin
            CensusOn := true;
            exit;
        end;
        CR[1] := 13;
        LF[1] := 10;
        Lines := Content.Replace(CR, '').Split(LF);
        foreach Line in Lines do
            if (Line.Trim() <> '') and not LoginSet.ContainsKey(Line.Trim()) then
                LoginSet.Add(Line.Trim(), true);
    end;
}
`;
}

export function emitStaticSelector(cfg: {
  objectId: number;
  activeId: string;
  artifactId: string;
  targetAppId: string;
}): string {
  // R887: as `emitResourceSelector`: no mutant while the session runs install or upgrade code, which
  // on BC always runs before any mutant is set. One-shot v3 bakes the id in here, so it needs the
  // same guard.
  const body =
    cfg.activeId === ""
      ? "        exit(false);"
      : `        if GetExecutionContext() <> ExecutionContext::Normal then
            exit(false);
        exit(MutantId = '${cfg.activeId}');`;
  // ArtifactId and TargetAppId must be present here too: AlRunnerBackend.activate() replaces
  // the entire generated selector with this output on every activation, so an emitter missing a
  // procedure a caller relies on would break the NEXT compile. This is the parity rule —
  // emitMutationSelector and emitStaticSelector MUST expose the identical procedure set.
  return `codeunit ${cfg.objectId} "Mutation Selector"
{
    ${SELECTOR_INHERENT_PERMISSIONS}

    procedure Active(MutantId: Text): Boolean
    begin
${body}
    end;

    procedure Reached(MutantId: Text)
    begin
        // ponytail: al-runner has no channel back to LethAL, so reach is not measured there (GH-24).
    end;

    procedure ArtifactId(): Text
    begin
        exit('${cfg.artifactId}');
    end;

    procedure TargetAppId(): Text
    begin
        exit('${cfg.targetAppId}');
    end;
}
`;
}
