# PR-479 (479b) pre-commitment: client-session coverage through page 130455, then B1's prefix and TestPage scoring

Coord PR-479 (lethal-preproc, 2026-11-28). Spec only: nothing is built until section 1's measurements are in and this file
is amended with them.
- **Builds on 479a:** `2026-11-28-pr479a-bcdev-client-driver.md`, amendments 1-4. bcdev-client is experimental, coverage
  off, every mutant runs every test codeunit's full declared run, and every report carries `client-no-coverage`.
- **Design:** `2026-11-22-pr325-client-session-harness.md`:
  - A4: coverage is measured in a client session before client mode scores anything, never assumed from headless;
  - B1: the declared prefix up to the last covering method;
  - B5: TestPage tests are scored once the page-part probe passes, which it did (R1170, PR-478).

## Why
- 479a's survivors include mutants no test reached, because coverage is off. 479b gives client mode its own coverage:
  - a mutant no test reaches becomes `no-coverage`, as on headless;
  - each mutant runs only the codeunits that cover it, and in each only the declared prefix up to its last covering method;
  - `client-no-coverage` is no longer needed on a run with coverage on.
- **Page 130455 has the controls** (BC 28.4, dumped on bcwin in PR-478): `CCTrackingType`, `CCMap`, `CCTrackAllSessions`,
  `CCExporterID`, `CCResultsCSVText`, `CCMapCSVText`, `CCInfo`, and the actions `GetCodeCoverage`, `GetCodeCoverageMap`,
  `ClearCodeCoverage`.

## 1. Measure first, on bcwin (each pre-committed; nothing is built on a guess)
Fixture: `sandbox-app` (instrumented and registered by a real LethAL run) and `sandbox-tests` (codeunit 79100, methods
OverBudgetDetected and ClampPercentRuns), driven by the repo client driver (479a).

- **M1. The settings that give PER-TEST coverage.** Try `CCTrackingType` values and `CCMap` values. Record:
  - which pair yields coverage rows attributable to ONE test method;
  - when the rows are available (after each `RunNextTest`, or only after the codeunit);
  - whether `ClearCodeCoverage` between methods is needed.
  - **Prediction:** a per-test setting exists, and its rows arrive per `RunNextTest`.
  - **If no setting gives per-test rows,** coverage is per CODEUNIT only, and section 2's prefix rule falls back to "every
    method of a codeunit that covers the mutant". That is still B1-safe: the whole declared run.
- **M2. The text format and its completeness.**
  - Record `CCResultsCSVText`'s columns, how a large result is split across several `GetCodeCoverage` calls, and what
    `CCInfo` says when the download is complete.
  - **Prediction:** each row carries an object type, object id, line number and hit count.
  - A result that cannot be shown complete (no end marker) is a refusal, never a partial index.
- **M3. The line frame.**
  - Confirm the rows' line numbers are in the INSTRUMENTED source's frame (the file LethAL emitted and published), as
    headless fenced coverage's are.
  - The check: map every row through the line map (as below), and assert that every row inside a target object lands in
    a known procedure. `namingGaps` must be empty for the fixture.
- **M4. Equality with headless, on the fixture.**
  - **Prediction:** for sandbox-app, each test's covering member set (object, procedure, overload) from client coverage
    EQUALS the same test's set from headless fenced coverage. The comparison is `scripts/probe-r58-differential.ts`
    `--mode fenced` on bc2, joined by test and member.
  - **Allowed differences, each named:** a branch reachable only with `GuiAllowed` true. The fixture has none, so on the
    fixture any difference is a BLOCK until explained.
- **M5. No interference.** With coverage on, the attestation rows and the page results for both methods equal 479a's
  coverage-off run, field for field except the ids and times.
- **M6. Cost.** Record per codeunit run: the time with coverage on against off, and the size of the result text. Measured,
  not claimed.

## 2. What is built after section 1 is amended with the measurements
1. **Collection.** In the baseline only, the client driver sets the M1 settings, then after each `RunNextTest` (or each
   codeunit, per M1) downloads the full result per M2, and returns it raw. The mutant runs collect nothing.
2. **The join, reusing the headless pipeline unchanged:**
   - parse each row into `FencedCoverageRow {objectType, objectId, lineNo, hits}`, keeping rows with hits > 0 only;
   - per test method, call `BcDevMcpBackend.buildFencedCoverageMap(rows, ref)`. It maps lines through the line map of the
     emitted source, gives `CoverageEntry {objectType, objectId, procedure, line, overloadIndex}`, and reports
     `namingGaps`;
   - then `buildCoverageIndex(baseline)` and `coverageFilter(mutants, index, tests)`, exactly as the fenced mode does.
   - Nothing in the join is new code, except the parser. A naming gap or an unmappable row is the existing named
     refusal.
3. **Scoring with coverage on:**
   - a mutant with no covering test is `no-coverage`;
   - otherwise, per covering codeunit in the fixed order, run the declared prefix from the first method up to and including
     the LAST covering method (B1). A method inside the prefix that does not cover the mutant still runs. Nothing is
     switched off;
   - the no-mutant confirmation and the reproduction (479a, amendment 1 item 2) replay the SAME prefix in fresh sessions;
   - every row check, the reach rule and the killer rule are unchanged from 479a.
4. **The coverage mode recorded** is new: `client-fenced`. It is distinct from every headless mode, so the R354 checks and
   479a's never-mixed refusals keep client and headless coverage apart. A run with coverage on does NOT carry
   `client-no-coverage`; a run with `--coverage none` on this backend still does.
5. **The method filter for a prefix:**
   - the driver sets `TestProcedureRangeFilter` to the prefix's methods;
   - the read-back (479a, amendment 3) must equal the PREFIX in declared order, both ways, all Run = true;
   - that M7 ("a range filter selects exactly the prefix") is measured on bcwin first, with a negative control (a filter
     naming a method not in the codeunit must fail the read-back).
6. **TestPage tests (B5):**
   - scored in client mode, because R1170 (6)'s probe passed: `Data Tests.PageActionComputesNonZero` passes in a `/cs`
     session;
   - they can be killers, and `client-ran-testpage-unscored` is retired on a coverage-on run;
   - headless still refuses them.

## 3. The pre-committed bcwin tables (after section 1)
1. **sandbox-app plus sandbox-tests,** coverage on. The per-mutant verdict, killing test and covering set equal
   `itest:bcdev`'s frozen table, now INCLUDING the six `no-coverage` mutants as `no-coverage`. Any difference is a BLOCK.
2. **sandbox-data plus sandbox-data-tests,** coverage on. The verdicts equal `itest:tables`' frozen table, with ONE expected
   class of difference: mutants whose only killer in the client run is the TestPage test `PageActionComputesNonZero` (which
   headless refuses). For those, the client verdict may be `killed` where headless says `survived`. The receipt lists each
   by name.
   - **Pre-committed count:** measured first in a coverage-OFF 479a run on bcwin (how many mutants that test kills alone),
     then fixed here before the coverage-on run. Any other difference is a BLOCK.
3. **Forced legs:**
   - a coverage download cut short is a refusal, never a partial index;
     **(Correction 2026-12-16, R1256: not true in general. A cut between two rows, or inside a row's last field, is not seen.)**
   - a prefix filter that selects an extra or a missing method fails the read-back (M7's negative control);
   - a row outside every known procedure is the existing naming-gap refusal.

## 4. Proof before submit
- VERIFY.
- **Red tests, both directions,** for:
  - the parser (complete, cut short, malformed);
  - the prefix computation;
  - the coverage-mode separation (`client-fenced` never lends to or compares with a headless mode);
  - the caveat's presence on coverage-off runs and absence on coverage-on runs;
  - TestPage scoring (only on this backend).
- A spec-adversary on this file after section 1 is amended. An Opus build review.
- Headless gates 0 moves on the final head, the v3 gate, CI, and the bcwin tables above.
- bcdev-client stays experimental through 479b. Lifting the flag is its own ruling.

## Amendment 1 (2026-11-28, the spec-adversary's r1 review and the orchestrator's F1 ruling, before any measurement)
Evidence: `/coord/handoff/PR-479/adversary-479b-r1.md` and `/coord/handoff/PR-479/m4/result.md`. Amendment 1 overrides the
text above where they differ.

1. **No truncation inside a codeunit (F1; ruling, overturning B1's prefix for client mode).**
   - Coverage chooses the covering CODEUNITS and the `no-coverage` mutants. Each covering codeunit then runs its FULL
     declared run, in its own fresh session (479a's run).
   - **The reason:** a test codeunit's methods share one instance and one isolation. With the common `Initialize()`
     pattern, only method 1 runs the setup, so per-test coverage credits the setup to method 1 alone, while later methods
     observe its data. Truncating to "the last covering method" would switch off the methods that see a mutant in the setup:
     a false survivor.
   - Section 2 items 3 and 5 (the prefix filter) and M7 are WITHDRAWN.
   - Truncation returns only with a pre-committed probe shown both ways on an Initialize-style fixture.
2. **A measured Initialize case** (ruling), outside the repo, with invented identifiers: `/coord/handoff/PR-479/initfix/`.
   - **The target app:** one setup procedure (it writes a setup record with a computed value) and one checking procedure
     (it reads the value).
   - **The test codeunit:** method 1 calls `Initialize()` (`if IsInitialized then exit; <setup through the target>;
     IsInitialized := true`) and asserts only that the record exists. Method 2 calls `Initialize()` too (a no-op by then)
     and asserts the computed value through the checking procedure.
   - **The mutant:** one, in the setup's computation.
   - **Pre-committed:**
     - per-test coverage credits the setup procedure to method 1 ONLY;
     - the mutant is `killed` by method 2 on bcdev-client with coverage on;
     - the no-mutant confirmation passes;
     - the reproduction fails method 2 again.
   - **Negative control:** a scratch run that DOES truncate to method 1 scores it `survived`, which shows the case can
     fail. That run is a measurement only, never a code path.
3. **Per-codeunit coverage, if M1 finds no per-test setting (F2):**
   - the merged coverage chooses codeunits;
   - the attribution is a new `codeunit` value (with its `ATTRIBUTION_INTERPRETATIONS` entry), never `exact`;
   - a mutant whose covering codeunit holds a baseline-red or unscored method is declined to `error` with R140's note, never
     scored `survived`;
   - `no-coverage` is taken across ALL methods (red ones included), and only on a download shown complete (item 5).
     **(Correction 2026-12-16, R1256: the checks that were built cannot show a download complete.)**
   - The per-test index is not fed merged rows.
4. **Coverage outside any per-test window (F3):**
   - a scratch test app plants target code reached only from the test codeunit's `OnRun`, and code reached only from an
     `OnBeforeTestMethodRun` subscriber in the test app;
   - pre-committed: each appears in the coverage, and where;
   - if one appears nowhere, coverage on this backend is refused.
5. **No silent emptiness (F4, F5).**
   - **What the mapping really does:** in `buildFencedCoverageMap` a naming gap is a warning plus `unplaceable`, and rows
     whose object type does not map are skipped. So `client-fenced` adds real refusals:
     - (a) a per-test WITNESS: each baseline-green test's rows must include lines inside that test method's own body in
       the test codeunit, else `client-coverage-no-witness`;
     - (b) zero declared rows while some test is green is `client-coverage-empty`.
   - **Completeness:** every chunk ends in a line terminator, and every row has the exact column count. Completeness is a
     COUNT: `CCInfo`'s count if it has one, otherwise two downloads that must be equal. A forced leg cuts the text mid-row
     and expects a refusal.
6. **M4, sharpened (F6).**
   - **The probe:** `probe-r58-differential.ts`'s per-test layer is fixed to read per-test sets from the same baseline
     verdicts `buildCoverageIndex` reads. Today it records them from `run()` only, so OverBudgetDetected's set reads empty.
   - **Compared per mutant:**
     - the covering-test SET;
     - `coverageAttribution`;
     - `unplaceable`.
   - **Compared per test:**
     - the member set, where the reference is non-empty (an empty reference is "not measured", never "equal"; an empty
       CLIENT set for a green test is a refusal, through item 5's witness);
     - the RAW hit rows `(objectType, objectId, lineNo)` in declared objects. Headless from `dumpFencedCoverage`, client from
       the parser; they must be equal, since both come from the same instrumented artifact. This replaces M3's naming-gap
       check.
   - **Fixtures:** sandbox-app, sandbox-data, and initfix (item 2).
   - **The sandbox-data difference allowed:** PageActionComputesNonZero's own coverage only (headless refuses that test).
7. **The sandbox-data table (F7), replacing section 3 item 2's expected-difference rule.**
   - The GetValue mutants (the `Data Value Source` GetValue sites, which are `no-coverage` headless, R78) are pre-committed
     BY KEY: under the client they are `killed` by `PageActionComputesNonZero`.
   - Any OTHER mutant whose client killer is `PageActionComputesNonZero` is a BLOCK.
   - Every other mutant's verdict and killer must be equal.
   - The circular count from a coverage-off run is withdrawn.
8. **Two caveats, not one (F8):**
   - `client-no-coverage` now means coverage only, on a coverage-off run;
   - a new, always-on `client-mode-risks` carries 479a's open-risks list on EVERY bcdev-client report (with the CLAUDE.md
     caveat ripple).
9. **Coverage must not change the baseline (F9):**
   - set `CCTrackAllSessions` = false, and read it back;
   - `ClearCodeCoverage` before each baseline codeunit, then a download that must be empty and complete (a stale-row
     control);
   - M5 also runs on sandbox-data (which writes data);
   - M6 also times one mutant session after a coverage-on baseline against one after a coverage-off baseline.
10. **What "per test" means (F10):**
    - per-test rows must CARRY their codeunit and method (or come from `CCMapCSVText` per test), never "the download that
      followed a call", because one RunNextTest runs a whole codeunit;
    - positive control: sandbox-tests' two methods have disjoint, non-empty sets;
    - if attribution comes from the map CSV, the parser of section 2 item 2 is amended before the build.
11. **The stored mode (F11).**
    - **Kept:** `client-fenced`.
    - **The cost, named:** an OLDER client reading such a store row throws "corrupt coverage mode" (`parseCoverageMode`)
      through its unfiltered queries. That is loud, never wrong.
    - **To update:** explain's `KNOWN_COVERAGE_MODES`, and the store's parser.
12. **Wiring (F12):**
    - the line map and object filter are built for `client-fenced` as for `fenced`;
    - the coverage download happens before page 130455 closes, within the 540 s op deadline;
    - the `declared` list passed to `checkClientRun` is always the TypeScript side's list from the manifest, never the
      page's read-back (with a red test).

## Amendment 2 (2026-11-29, PR-511's first measurements on bcwin; orchestrator rulings)
Evidence: `/coord/handoff/PR-511/measurements.md` (probe `ccprobe/`, comparison `m4/`). bcwin is BC 28.4.53241.56646 with
LethAL Control 1.0.0.32. Every measurement records the instrumented build it ran on.

1. **The settings (M1), measured:**
   - `CCTrackingType` and `CCMap` are Int32 ordinals (table 130451 "AL Test Suite"): field 10 is 0 Disabled, 1 Per Run,
     2 Per Codeunit, 3 Per Test; field 13 is 0 Disabled, 1 Per Codeunit, 2 Per Test.
   - Client mode sets tracking type 3 and map 2, and `CCTrackAllSessions` No, each read back.
2. **The download (M2), measured:**
   - One `RunNextTest` runs a whole codeunit. After it, each `GetCodeCoverage` returns ONE test's rows, with `CCInfo`
     naming it (`<codeunit id>,<method>`), and a final call answers an empty text with `CCInfo` = `Done.`, the end marker.
   - Rows are `<object type name>,<object id>,<line>,<?>,<hits>`. The type names map to headless's numbers as measured:
     Table 1, Codeunit 5, TableExtension 15, ReportExtension 22 (others refused by name until measured).
   - `ClearCodeCoverage`, then one download, gives an empty text and `Done.`: the stale-row control (item 9).
3. **Item 10 (ruling):** a server-named chunk per test meets item 10. The parser refuses BY NAME, each with a red test,
   when:
   - (a) a chunk's `CCInfo` names a codeunit or method not in the declared list, or is missing;
   - (b) a declared method that ran gets no chunk, or two;
   - (c) the number of chunks plus the `Done.` marker does not match the methods run.
4. **M3 and M4, measured:** the rows are in the instrumented, object-relative frame. Client and headless raw rows were
   compared per test on the same source:
   - sandbox-app (full build, 26 guards): both tests EQUAL (24 = 24, 8 = 8). A negative control, the same compare against
     a narrowed build, reports the difference.
   - sandbox-data (full build, 450 guards): 68 of 70 comparable tests EQUAL over objects 79300-79399. The third,
     `PageActionComputesNonZero`, has no headless record (item 6's allowance).
5. **The measured rule: target objects only (ruling).**
   - The per-test comparison and the coverage index count rows in TARGET objects only. Rows in the test codeunit are
     used only as item 5a's witness.
   - **The evidence that the two isolation modes differ there and only there:** on sandbox-data, two tests each had ONE
     extra client row, both in the test codeunit 79310 and none in a target object:
     - `NegationFlipChangesTheCount` fails at the client baseline (earlier methods' rows persist), so its `Error` line
       runs only in the client;
     - an earlier method's committed `Data Main` row makes `DeleteMain`'s `Delete` run only in the client
       (`CommitBeforeValueFormCodeunitRunSucceeds`).
   - Test codeunits are never mutated, so their rows cannot place a mutant.
6. **A measurement slip, kept as a rule:** a first M4 attempt measured a forced leg's NARROWED build (3 guards), and a
   selector row looked "missing". On the full build it is there. A coverage measurement states its build and guard count,
   and is taken on a full build.
7. **initfix (item 2), measured** (`/coord/handoff/PR-479/initfix/result.md`):
   - per-test coverage credits `CreateSetup` to method 1 ONLY; method 2 gets only `GetValue` and `Initialize`'s early exit;
   - 479a (coverage off) kills the setup mutant through method 2; a scratch run truncated to method 1 scores it
     `survived` (the negative control). The coverage-ON kill is re-run after the build.
   - **On initfix, client and headless coverage SHOULD differ, by design. Do not "fix" it:** headless runs each method in
     its own `Codeunit.Run`, so `Initialize`'s setup runs for every method, while a client codeunit runs once and credits
     the setup to method 1 alone. An equality compare is the wrong test there. The per-test split, the kill and its
     negative control are the evidence F1 (no truncation) rests on.
8. **Item 4 (F3), measured** (`/coord/handoff/PR-479/initfix/result.md` §Item 4; "Planted Target" and "Planted Tests"):
   - **The subscriber route is seen:** target code reached only from an `OnBeforeTestMethodRun` subscriber in the test
     app appears in EVERY per-test chunk (the event fires before each method), credited to each test.
   - **The OnRun route is UNSEEN:** target code reached only from the test codeunit's `OnRun` trigger appears in NO
     chunk. `OnRun` does run on this path, before the methods: with `Error` added to it, the page reports the codeunit
     with `result: 3` and no test results.
   - **The ruling, replacing item 4's "refused on this backend":** client coverage is refused by name,
     `client-coverage-onrun-unseen`, only when a selected test codeunit's `OnRun` trigger holds at least ONE executable
     statement, as the parsed source shows: anything beyond comments and an empty `begin ... end`. Many test codeunits
     (most of Microsoft's) declare an `OnRun` holding only a comment; those keep coverage. The refusal names the
     codeunits, comes before any server call, and suggests the coverage-off client run.
   - **Red tests:** an `OnRun` with a statement refuses; a comment-only `OnRun` and an empty `OnRun` do not; a codeunit
     with no `OnRun` does not.
9. **Completeness, measured, replacing item 5's terminator test** (`/coord/handoff/PR-511/measurements.md`):
   - chunks do NOT end in a line terminator (rows are `\r\n`-separated, the last has none), so that test cannot be used;
   - every row has exactly 5 columns (5,082 rows on sandbox-data);
   - a 74,347-byte chunk (a generated procedure of 3,000 statements) arrived with exactly the 3,002 expected rows, and
     the next test's chunk held none of them.
   - **The rule:** every row has exactly 5 columns and a known object type; every chunk is named per item 3; the sequence
     ends in `Done.` with item 3's counts. Anything else is a refusal by name, never a partial index.
   - A cut inside a row's LAST field cannot be seen by these checks. None was observed up to 74 KB; the forced leg (a
     chunk cut mid-row, expecting a refusal) stays.
   - **(Correction 2026-12-16, R1256: a cut exactly BETWEEN two rows cannot be seen either, and the rows after it are lost without a
     refusal. So "never a partial index" above is not true in general.)**

## Amendment 3 (2026-11-29, the spec-adversary's review of amendment 2 and the round-2 plan; orchestrator rulings)
Evidence: the review is in PR-511's session record (four BLOCKING, six advisory). Overrides the text above where they
differ. Round 1 (`packages/runner/src/client-coverage.ts`, cd6d29816) is amended to match.

1. **Coverage is collected ONLY when asked, by an explicit flag (BLOCKING).**
   - The no-mutant confirmation makes the same call as a baseline (an empty mutant id). So collection is a
     `collectCoverage` flag on the op request, never inferred from the mutant id.
   - The confirmation and the reproduction never collect. Red test: the confirmation's request carries the flag off.
2. **Coverage comes from its OWN baseline op (BLOCKING; ruling, option B).**
   - Verdicts stay against 479a's coverage-OFF baseline, which every later op matches in conditions.
   - Per covering codeunit, ONE more baseline op runs with coverage on. Its per-method page outcomes must equal the off
     baseline's in every way: the same methods, the same order, the same pass or fail per method. Any difference refuses by
     name, `client-coverage-interference`, so M5 is a check on every run, not a one-time measurement.
   - M6 measures and reports the extra op's cost; it is not a gate.
   - Red tests: matching outcomes pass; one flipped method refuses; one missing method refuses.
3. **Routes outside a test's window, fail-closed until measured (BLOCKING).**
   - The test runner's published events (codeunit 130454 "Test Runner - Mgt", read from BC 28's symbols):
     `OnRunTestSuite`, `OnAfterRunTestSuite`, `OnBeforeCodeunitRun`, `OnAfterCodeunitRun`, `OnBeforeTestMethodRun`,
     `OnAfterTestMethodRun`; codeunit 130452 publishes `OnGetTestMethods`.
   - Only `OnBeforeTestMethodRun` is measured as seen (amendment 2 item 8). Until each other event is planted and measured,
     a test-app subscriber to any of them refuses client coverage by name, `client-coverage-route-unmeasured`, naming the
     subscriber and the event, before any server call.
   - Child sessions (`StartSession`, `TaskScheduler`, page background tasks) under `CCTrackAllSessions` = No are named in
     `client-mode-risks`.
   - Each route is planted and measured as item 4 was; a route measured as seen lifts its refusal in a later amendment.
4. **Page objects are line-less until measured (BLOCKING).** Client page rows have no headless reference for their line
   frame, and R975 decides trigger mutants by line. So Page objects take fallback 1 (no line evidence) until a planted
   page trigger is measured. Every object type not yet measured on both sides refuses (amendment 2 item 2), so round 1's
   map is narrowed to the measured four: Table, Codeunit, TableExtension, ReportExtension.
5. **Covering tests are every declared method of a covering codeunit** (they all run), so a kill is credited and a
   survivor's note names all of them.
6. **Baseline-red methods carry their coverage maps** (R140's index sees them), and table 2 is re-committed BY KEY,
   including 479a amendment 7's 12 overrides, before the coverage-on run.
7. **A download never blocks End.**
   - The coverage op downloads after "All tests executed.", still on page 130455. A failed or over-cap download is
     reported as its own named refusal AFTER End and the final Deactivate, never as an op in flight.
   - The cap is the declared methods + 1.
   - The stale-row check (clear, then one empty download) runs before Activate (479a amendment 3).
8. **The witness (amendment 1 item 5a), refined:**
   - a test method whose body holds no executable statement (in the parsed source) is exempt;
   - body ranges are object-relative, as rows are, never raw file lines (a multi-object file differs);
   - `client-coverage-empty` is checked per RUN, never per op.
9. **Types outside the project:** a row of an unmeasured type refuses only when its object id is inside the target's or
   the test app's id ranges. Rows of other apps' objects are dropped. The OnRun check throws on a selected codeunit it
   cannot find in the parsed files.
10. **Wiring, named:** `client-fenced` joins the checks that name `fenced` today: `indexArtifact`, `indexInstalled`, the
    `opts.coverage === "fenced"` checks in `bcdev-backend.ts`, the `CoverageMode` type, the CLI's modes list, the store's
    `parseCoverageMode`, and explain's `KNOWN_COVERAGE_MODES`.
11. **How coverage is turned on: opt-in (decision, confirmed by the orchestrator).**
    - The config value `bcdev.coverageMode: "client-fenced"` turns client coverage on. Absent or `"none"` on
      `--backend bcdev-client` is 479a's coverage-off run, unchanged, so no default moves under the experimental backend
      and 479a's bcwin tables keep their meaning.
    - `"client-fenced"` is accepted ONLY with `--backend bcdev-client` (which itself needs `--experimental-client-mode`),
      and refused by name with any other backend; any other mode on bcdev-client is refused by name.
    - **479a's experimental pin is WIDENED on purpose, never left quiet:** `bcdev-client-audit.test.ts`'s "no default or
      caller names bcdev-client" pins gain the quoted token `"client-fenced"`, allowed only in the files that must hold
      it (the mode type, the config parse and refusal, the store and explain mode lists, the backend's mode checks). No
      default, gate leg, itest or script may name it. Red-checked: the token in a file outside its list fails the pin.

## Amendment 4 (2026-11-29, the Opus build review of rounds 1-2b, a measurement, and orchestrator rulings)
Evidence: `/coord/handoff/PR-511/measurements.md` §"The coverage settings PERSIST". Overrides the text above where it differs.

1. **The coverage settings persist across sessions (BLOCKING, measured).**
   - `CCTrackingType` and `CCMap` are saved on the suite record (table 130451, fields 10 and 13). A fresh session read
     3 and 2 after earlier runs set them.
   - So **every op sets and reads back the settings it needs before `ready`**: 3/2/No when collecting, 0/0/No otherwise.
     A mismatch refuses by name before any op exists. No op inherits another op's, or another tool's, settings.
   - **This covers 479a's coverage-off path too, in this PR (ruling):** a user's own suite, or an earlier run, can leave
     tracking on, and a coverage-off client run must not run with it. Red tests: a fake page that keeps state between ops
     shows the off path setting and reading back 0/0; the coverage-on path 3/2.
2. **The user's settings are restored (ruling).**
   - Before LethAL's first client op, the run reads the suite's starting coverage values.
   - After the last op, they are set back, in a finally-style path that also runs on a refused or failed run.
   - A failed restore is reported in the run's output by name, never silent: LethAL does not leave a user's BC with
     settings they did not set.
   - Red tests: restore after a normal run; after a refused run; and a failed restore reported.
3. **The route check reads the attribute from the AST (BLOCKING).** The event subscriber's publisher may be written
   `Codeunit::"Test Runner - Mgt"`, `Codeunit::TestRunnerMgt`-style, or as the number `130454` (or `130452`), and the
   event name quoted or not (if alc accepts it). The check reads the arguments from the parsed attribute, never a
   regex over its text. Red test per form.
4. **Pages, the outcome stated:** with Page objects line-less (amendment 3 item 4), every PROCEDURE (not trigger) mutant
   in a page a test reached is scored `no-coverage` and flagged `unplaceable` (the flag reaches the report). Triggers take
   fallback 1. A measured page trigger may lift this later. End-to-end tests: a page procedure mutant unplaceable; a page
   trigger on fallback 1. Page rows count in `checkRunCoverageNotEmpty`.
5. **Preflight order (ruling):** the route check (it needs only the test files) runs before `status()`. The OnRun check
   needs the selected set, so its rule is "before any lease, publish or op", replacing amendment 2 item 8's "before any
   server call".
6. **Small ones:** the `nondebuggable-no-coverage` caveat is gated on a BC server with coverage on, not on headless
   bcdev only; `client-mode-risks` also names that a dependency library's event subscribers are not scanned.

## Amendment 5 (2026-11-29, the Opus delta review of round 3; orchestrator rulings)
Overrides the text above where it differs.

1. **What the restore covers.** Only the three coverage values (`CCTrackingType`, `CCMap`, `CCTrackAllSessions`), set
   back to what the run's FIRST client op found. The suite's method lines, codeunit range and runner are not restored:
   every op rebuilds them, and amendment 2's `client-default-suite-has-disabled-tests` refusal guards the user's Run flags.
2. **No restore without the lease.** When the run is unsafe (a lost lease, or a quarantine), the restore makes no server
   call. If the run had changed the values, the warning `client-suite-restore-failed` says the lease was lost or the run
   was quarantined and the values were not restored. A run that never reached page 130455 says nothing.
3. **The starting values survive a timeout.** The driver sends the found values in their own `settings-found` line
   before it sets anything, and the TypeScript side records them the moment that line arrives. A later timeout or kill
   still leaves them to restore.
4. **The DEFAULT safeguard fails closed.** When page 130455 shows no repeater of method lines on the first op, the run
   refuses `control-missing`; it never skips the check. A method line with no Run cell is `control-missing` too.
5. **The route check fails closed.** An `EventSubscriber` attribute whose object type, publisher or event cannot be read
   (an unexpected form, or a parse error) refuses `client-coverage-route-unmeasured`, naming the subscriber.
6. **Emptiness counts target pages only.** A Page row counts toward `checkRunCoverageNotEmpty` only when its object is in
   the target's id ranges. A run that reached only a test-app page is `client-coverage-empty`.
7. **Still to measure live:** whether page 130455's repeater is filled with the suite's lines before the codeunit range
   is set. If it is empty then, item 4 refuses every first op, and the safeguard must be re-designed before submit.
   **Measured 2026-11-29: filled** (the initfix coverage-on run's first op passed the safeguard; PR-511
   `measurements.md` §"Live legs").
8. **Table 2's pre-commitment (section 3 item 2), fixed before the coverage-on run.** Against `itest/tables.baseline.json`,
   per key: verdict, killing test and `coverageFiltered` equal, the headless `no-coverage` mutants INCLUDED (held to
   `no-coverage`), except 16 per-key client answers in `/coord/handoff/PR-511/live/table2/client-overrides.precommit.json`
   (sha256 `bcda8471ed40ea39e08f334f853e7fe6b7601fc78feaf9c81030ed2845250796`):
   - 479a's 12 (amendment 7 of the 479a spec, sha256 `7b898b1b…`), unchanged: a coverage-on mutant runs the same whole
     codeunit as a coverage-off one;
   - 4 new: `Data Value Source.GetValue` (2) and `Data Value Card.OnAction` (2), headless `no-coverage`, client
     `survived`. They are reached only by the TestPage test `PageActionComputesNonZero`, which headless refuses (measured
     client rows: codeunit 79308 lines 26-30, page 79323 lines 46-50), and they survived in 479a's coverage-off proof.
   - So the TestPage-only KILL count of section 3 item 2 is 0 (479a's coverage-off proof met every key). The other 21
     headless `no-coverage` mutants stay `no-coverage`. Any other difference is a BLOCK. Join: PR-511 `live/join511.ts`.
9. **Table 2's first coverage-on run: 8 BLOCKs, all from item 8's pre-commitment, re-pre-committed (as 479a's amendment
   7).** Run on 8a092fc0a (`/coord/handoff/PR-511/live/table2/first-run/`, 3,171 s): 434 equal (the 21 other headless
   `no-coverage` held), 8 of the 16 per-key answers met, 8 BLOCK. No `client-coverage-interference`, so M5 held on
   sandbox-data.
   - **4 TestPage kills, not survivors.** `Data Value Source.GetValue` (empty-block, return-value) and `Data Value
     Card.OnAction` (empty-block, remove-assignment) are killed by `PageActionComputesNonZero`, on its assertion (expected 42,
     got 0). Item 8 copied 479a's `survived`, but 479a did not score TestPage tests; 479b does (section 2 item 6). This is
     section 3 item 2's allowed class, so the TestPage-only kill count is **4**, not 0.
   - **4 `error`, not survived.** `Data Filter Ops.CountExcluding` (empty-block, flip-filter-literal, void-method-call,
     return-value): per-test coverage credits them ONLY to `NegationFlipChangesTheCount`, which is red at the client
     baseline (479a amendment 7, B). The reused pipeline's R35 rule makes a mutant covered only by baseline-red tests
     `error`, with the R35 note. Item 8 copied 479a's coverage-off `survived`, which coverage-off gives because it runs
     every mutant against the whole codeunit. Under coverage on, `error` is the pipeline's existing answer, and it is
     more honest than a survivor whose only reaching test never passed.
   - **Re-pre-committed:** `/coord/handoff/PR-511/live/table2/client-overrides.precommit2.json` (sha256
     `85dce667c4798ab614f42f006191265bf096894bde03164c1479e0dead1a3ded`): item 8's 16 keys, those 8 with the answers above.
     A FRESH run on the same build must meet it with 0 BLOCK; the first run is not the proof.
