# PR-937 (R1486): on al-runner, a test that reads a page part after a host field edit is not scored

lethal-code, 2026-12-21. For lethal-bugs' read before any code. Ruling: the owner via the orchestrator, 2026-12-20 and
2026-12-21: a false kill is a wrong verdict, so the shape is refused on al-runner until upstream #11038 is fixed, scoped to
the one stale shape. Source read: master at b2d951be1, `orchestrator.ts` (`testPageRefusedVerdict`,
`dispatchUnmutated`, the session's scan at the R-236c and PR-36 call sites), `testpage-scan.ts` (`TestAppModel`),
`restrictive-default.ts` (a static scan over the same model), `report.ts` (`testPageRefused`), `not-run-survivors.ts`.

## The problem (R1486)
al-runner (edge-ea26b3cf3) does not refresh a page part's rows after a HOST field's validate writes them; BC does
(upstream #11038, measured on both runners with an invented repro, coord task PR-936).
- **A false kill:** take a test that edits the host field and then reads the part, and passes on both runners (the
  validate writes the value the part already showed). A mutant earlier in the code leaves the part's row at another value,
  which the validate overwrites. BC shows the overwritten value: the test passes and the mutant survives. al-runner shows
  the stale value: the test fails and the mutant is "killed".
- **Not affected** (measured on both runners, PR-937, invented repro 1.0.0.4, each test alone and in the whole
  codeunit): the part refreshes on al-runner as on BC after
  - E: a part's own action that rewrites the part's rows;
  - F: a part field edit whose validate writes sibling rows;
  - G: a HOST action that rewrites the part's rows;
  - H: host navigation (`Next`) that moves the part's link to another record.
  Only a host FIELD edit's validate leaves the part stale. The refusal does not cover E to H.
- **Same on both runners, so not affected either** (lethal-preproc's read; repro 1.0.0.5, bc3, 2026-12-21): I, a host
  `Lookup()` through an `OnLookup` that returns a value, and J, a host `AssistEdit()` through an `OnAssistEdit` that
  validates, each then a part read. The host field updates, and the part shows the old row on al-runner AND on BC. The
  runners agree, so no false kill; not refused.
- **Reach** (PR-937 census, parsed): none in one partner project, none in the gate fixtures, 2 tests in a second partner
  project, 2 in Microsoft's Tests-Fixed Asset 28.6. No reported result rests on the shape: the first project has no such
  test, and the second has no run with verdicts. Per-project detail stays in `/coord/handoff/PR-937/`.

## The rule
1. **The scan, `staleSessionPartRefused(model, tests)`** in a new `stale-part-scan.ts`, over the session's one parse
   (`TestAppModel`, as `restrictiveDefaultAtRisk` uses it). It returns `Map<testKey, reason>`, like `scanTestPageModel`.
2. **A test is refused** when, on one TestPage variable, in statement order:
   - a **host field edit**, in any of four forms on a control of the page itself (on a TestPage, a three-segment chain
     is a control of the page): `<tp>.<control>.SetValue(...)`, `<tp>.<control>.Validate(...)`,
     `<tp>.<control>.Value := x` (an assignment whose left side is that chain), and `<tp>.<control>.Value(x)` (a call
     with an argument). `<tp>.<control>.Value` with no argument and not assigned is a read, not an edit. (The two
     `Value` forms were added on lethal-bugs' read; both compile, checked with alc, 2026-12-21. `Validate` on a TestPage
     field does NOT compile, "'TestField' does not contain a definition for 'Validate'", AL0132; it stays in the set and
     costs nothing.) And then:
   - **later, a part field read**: `<tp>.<part>.<field>.Value` / `.AssertEquals` / `.AsInteger` / `.AsDecimal` /
     `.AsDate` / `.AsBoolean` / `.AsTime` / `.AsDateTime` (four segments: a control of a part).
   - `<tp>` is a variable or parameter whose type is `TestPage`.
   - **Same-codeunit procedures are followed**, depth 5, as `restrictive-default.ts` does. A TestPage passed as an
     argument maps to the callee's parameter. Plain calls, calls inside `with`, and `this.X(..)` are followed. The edit
     and the read may be in different procedures; their order is the walk's statement order.
   - **Each `[HandlerFunctions]` handler of the test is walked as its own root** (added on review): a page handler
     receives the TestPage as a parameter and can edit and read it there.
   - **A part is reached only through a TestPage.** AL has no `TestPart` type to pass a part around
     (`'TestPart' is not recognized as a valid type`, AL0134), and a procedure cannot return a TestPage (AL0159). Both
     were checked with alc, 2026-12-21. So every part read is a four-segment chain on a TestPage variable or parameter.
   - **Known misses** (each would leave a possible false kill; each has a census count of 0 or is not countable by this
     scanner): another codeunit's helper (a library) that makes the host edit; a loop whose body reads the part and
     then edits the host (source order, so the next pass's read is missed); a part inside a part (five segments); an
     old-style `with <tp> do <control>.SetValue(..)` (two segments).
   - **The walk is flat** over every branch and every `#if` arm (as PR-36's): an edit in an untaken branch counts.
   - The chain is split on dots outside double quotes; names compare by `normalizeAlName`.
   - **The census of this rule** (helpers followed, all four edit forms; 2026-12-21): the same 4 tests as before. The
     `Value` forms add none, and no test reaches the shape through a helper. With page handlers as roots too (after
     review): still the same 4; no handler has the shape.
3. **The rule is wider than the shape, on purpose.** It does not resolve whether the host field's validate writes the
   part's source table, which needs the app's page and table sources and often BaseApp's. The cost is measured: of the 4
   tests it takes in the census, 3 have the confirmed shape. The fourth (`ERM Fixed Asset Card.TestFACardSaveSimpleBookOnChangetoMultibook`)
   fails its baseline on both runners, so refusing it changes nothing. A refusal only withholds a test (a possible lost
   kill), never a wrong verdict.
4. **al-runner only.** The scan runs when `!isBcServer(caps.kind)`, beside PR-36's. On a BC server the map is empty: BC
   refreshes the part.
5. **Not scored, resume-safe: R-236c's path, under its own name.**
   - **Not scored, not "never sent"** (lethal-preproc's read): on the serve-entries transport an entry runs a whole
     codeunit, so a refused test may still execute inside it; its row is never read. It stays in on purpose: the backend
     cuts only a codeunit's trailing run (R998), because a cut in the middle changes the state carried to later tests
     against the baseline, and on BC the test runs too.
   - **`alRunnerV3.stopGroups` is refused by name** (`StalePartStopGroupsError`) while any test is refused here: under
     stop groups the refused test's false failure would stop the tests after it and decide their verdicts. A run with no
     test refused this way is not affected. R1466's later-codeunit stop needs the same guard when it is built.
   - `BatchScope` gains `stalePartRefused?: ReadonlyMap<string, string>`.
   - A `stalePartRefusedVerdict(scope, ref)` gives the synthetic `skip` with `failureMessage`
     `STALE_PART_NOT_RUN_PREFIX + reason`. It is consulted at every call site of `testPageRefusedVerdict` (today:
     `dispatchUnmutated` for a fresh baseline, the reused-baseline paths, and the baseline classification that pushes
     `tests-testpage-refused`). A `--resume` cannot bring the test back.
   - **A carried verdict is re-scored too** (added in the build): `resolveResume` drops every prior verdict a refused
     test took part in, by R-236c's `withoutRefusedTests`, with its own warning `resume-stale-part-rescored`. A store
     written before this rule can hold the very false kills it exists for.
   - **The baseline is not green** while a test is refused (`baselineGreenOverall`, the fold's `baselineGreen`), as
     for R-236c.
   - Order: the R-236c check first, then this one. A test both would refuse is named by R-236c only. Both withhold the
     test, so the order decides only which name the report gives.
6. **No lift by itself.** The refusal stays until a later task, triggered by #11038's fix in a gated `current`, measures
   the fixed build and removes it (`/coord/handoff/PR-937/recheck-11038.md`; a row in PR-871's trigger table).

## The report (the SessionReport ripple, in CLAUDE.md's order)
- `events.ts`: a `tests-stale-part-refused` event `{ tests: string[] }` (qualified names), emitted once at session start,
  as `tests-testpage-refused` is.
- `report-fold.ts`: `stalePartRefusedTests`, from the event and from baseline verdicts classified
  `tests-stale-part-refused`.
- `report.ts`:
  - **the field** `stalePartRefused?: { tests: readonly string[]; issue: "#11038"; diagnosis: string }`, absent when no
    test was refused. It is not part of `unsupportedTests` or `validity.baselineTests.failing`;
  - **the caveat** `tests-stale-part-refused`, with its `CAVEAT_INTERPRETATIONS` line: "N test(s) were not scored on al-runner:
    each reads a page part after editing a field of the host page, and al-runner may show the part's old rows (#11038),
    which can kill a mutant BC would not. Mutants they alone cover are reported without them.";
  - **the banner:** one line with the count.
- `not-run-survivors.ts`: the new classification joins `tests-testpage-refused` in the bcdev list, for symmetry only.
  On al-runner both refusals' skips are left out of the not-run survivor rule, as that rule intends, so no survivor
  is labelled by it there (found on review; consistent with R-236c).
- `bun scripts/generate-schemas.ts`; `tests/schemas.test.ts` (root list and older-reports expectation);
  `--update-snapshots` for report-equality; the caveat counts in `interpretation.test.ts` and `report.test.ts`.
- **Committed sample reports:** the new field is optional and absent when nothing is refused, so samples from runs that
  refused nothing stay valid. Which samples need a live regeneration is decided by the schema test, not assumed; any that
  does is regenerated live, not edited.

## Tests (each red-checked by reverting the one line that holds it)
1. **The scan, on the invented repro's shapes** (source inline in the test, invented names):
   - host edit, then part read, with and without a first read (repro A-D): refused;
   - the host edit as `<tp>.<control>.Value := x`, and as `<tp>.<control>.Value(x)`: refused (one test each);
   - a host read `<tp>.<control>.Value` (no argument, not assigned) before a part read: not refused;
   - a host action `<tp>.<action>.Invoke()` before a part read (G), and host navigation (H): not refused;
   - part action, then part read (E): not refused;
   - part field edit, then part read (F): not refused;
   - edit and read on two different TestPage variables: not refused;
   - edit in a helper that takes the TestPage as `var` parameter, read in the test: refused (helper following);
   - a part read with no host edit before it: not refused;
   - quoted names with dots inside quotes (`<tp>."A.B".SetValue`): read as three segments.
2. **The orchestrator, al-runner fake:** a refused test is never asked of the backend (the fake's run counter stays 0 for
   it), gets the synthetic skip, and the report has `stalePartRefused` and the caveat. With `stopGroups` on: refused by
   name while a test is refused, and the run goes ahead when none is.
3. **The orchestrator, BC fake:** the same test IS sent; no field, no caveat.
4. **Resume:** a reused baseline that has the test green still yields the skip (the `testPageRefusedVerdict` pattern).
5. **Both refusals:** a test R-236c refuses is named by R-236c only.
6. **The report ripple:** schema, caveat counts, report-equality snapshot.

## Not in scope
- Resolving the host validate's writes (rule 3).
- Lifting the refusal on #11038's fix (rule 6).
- The partner project's two tests are named only in `/coord/handoff/PR-937/` (public repo).

## Gate impact
The gate fixtures have no test with the shape (census: 0), so no gate verdict moves. The v3 gate runs once on the final
head to show it.
