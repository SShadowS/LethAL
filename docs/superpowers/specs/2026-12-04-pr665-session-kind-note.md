# PR-665 (R1168): name the session kind in the note of a mutant covered only by baseline-failing tests

Pre-commitment, lethal-bugs, 2026-12-04, before any code.

## The gap
On a partner project's E-Docs half B (R1168, PR-601), 4 mutants were covered only by tests that failed at the bcdev baseline with "UI
handlers were not executed". Each ended `error` with the generic note:

> unsupported test type: mutant covered only by test(s) that did not pass at baseline (...)

Those tests carry the session-kind label (`handlers`), and the run's backend session kind (headless) differs from the
CI's (`ciSessionKind` "client"). The note does not say so. The reader is sent to debug tests that the CI passes.

## The change (a note only)
`unsupportedCoverageNote` (orchestrator.ts) gets one more named cause. It is placed after the v3-refusal cause and
before the generic text, so every cause that already has a note keeps it.
- **When it applies:** all of these must hold.
  - `ciSessionKind` is set.
  - The backend's session kind (`backendSessionKind`) differs from `ciSessionKind`.
  - At least one covering test that did not pass at baseline carries the session-kind label with the reason
    `handlers`.
- **Why `handlers` only:** the reasons `testpage` and `unreadable` already have their own causes (R69/R1135, R609).
  `handlers` is the case R1168 measured.
- **The text,** built through the existing `describe` helper, so the "only" and "alongside" wording stays the same:

> session kind differs from your CI: mutant covered by test(s) that bind UI handlers (`<names>`), and by no test that
> passed — this backend runs tests in a `<backend>` session and your CI runs a `<ci>` session (ciSessionKind); a test
> that binds UI handlers can change outcome with the session kind, so these tests may pass in your CI: the mutant is
> not measured here, and this is not evidence of a gap in your suite

When other baseline-failing tests also cover the mutant, the middle reads ", and by test(s) that did not pass for
another reason (...)", as for every other named cause.

## What does not move
- **No verdict, count, or report field.** No `Caveat` and no `SessionReport` field, so the ripple list does not apply.
  The note is the existing per-mutant note string.
- **No committed gate baseline, page, or sample report:**
  - no file under `fixtures/` binds `HandlerFunctions`, so no gate test carries the `handlers` reason;
  - the only itest that sets `ciSessionKind` is the v3 gate's leg T ("headless", on a client backend). Its one
    sensitive test has the reason `testpage`, not `handlers`.
  - So no gate runs, and none is needed.
- **No snapshot moves:** every existing caller of `unsupportedCoverageNote` leaves the new parameter unset. A
  snapshot that changes is a BLOCK.
- **Committed DO/DC campaign reports are not regenerated.** They were made before this change. The next DO run with
  `ciSessionKind` "client" on bcdev would show the new note on R1168's 4 mutants.

## Red checks (both directions)
1. **The note fires:** a handler-labelled test, a headless backend and CI "client" give the new lead. Red if the
   branch is removed.
2. **It stays silent when the kinds agree** (headless and headless): the generic text. Red if the kind comparison is
   dropped.
3. **It stays silent for a test with no `handlers` label:** the generic text. Red if the branch ignores the label.
4. **Mixed:** one labelled test and one other failing test give the "alongside" wording.
5. **Wiring, end to end** (`runSession` with a bcdev stub whose handler-bound test fails at baseline):
   - with `ciSessionKind` "client", the mutant's note carries the new lead;
   - with "headless", it carries the generic text.
   - Red if the orchestrator does not pass the label through.

## Amendment 1 (after the build and the Opus review, before any gate)
1. **The text keeps "did not pass at baseline".** `scripts/bc-v3-join.ts` decides that an error came from the
   baseline by finding that phrase in the note. Without it, R1168's mutants would leave the join's `baseline` class.
   So the subject reads "that bind UI handlers and did not pass at baseline". The rest of the text is as above.
   - The older named causes (permissions, TestPage, HTTP text) also lack the phrase. That gap predates this change,
     and this change does not touch it.
2. **Only one call site passes the label:** the `error` site, for a mutant covered only by baseline-failing tests.
   - The `no-coverage` site runs only when every covering test is one v3 refused. There the v3 cause always comes
     first, so the new cause could never be reached from it.
3. **Leg T of the v3 gate runs alone on the final head** (the orchestrator's request). It checks the
   by-construction claim that no note moves.
   - The prediction: leg T passes, with the notes and figures it has now.
