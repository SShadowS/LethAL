# PR-650 (R1331 step 2): `lethal verify` leaves out tests without a valid green baseline, and keeps only kills

Status: pre-commitment (lethal-code, 2026-12-04), written before any code. The orchestrator ruled "build it" on
step 1's measurement and review (`/coord/handoff/PR-650/safety.md`: count, red-at-baseline census, and the Opus
spec-adversary's verdict SAFE WITH CHANGES, whose 6 changes are all in here).

## 1. The problem (R1331)

- Verify runs `runNamedMutants` with `requireEveryMethodGreen: true` (C02-06 decision 13). A survivor with ANY
  requested method lacking a valid green unmutated run becomes `error` and is never activated.
- R384's reach filter sends every new test without a valid green baseline to EVERY survivor (fail-closed). So one
  red new test voids the whole verify.
- 457 of 482 stored real-project runs carry red baseline tests, and a test-app edit re-digests them into "new", so
  on a partner project a void after a test-app edit is near certain. PR-643's verify run 7 lost all 7 survivors this way.
  Its survivors were all killable: 14 of 14 were killed by the survivor codeunit's green tests in scoped runs.

## 2. The rule

In verify only (a new `runNamedMutants` option; `lethal run` and every other caller are unchanged):

1. **Leave out.** A requested method that `invalidBaselineReason` rejects is left out of that survivor's run:
   not green, not fresh (a pass in a reused session included), infra-error or skip. The methods that run are exactly
   those `invalidBaselineReason` accepts. This is NOT non-strict mode's `green` set, which keeps non-fresh passes.
   - If none remains, the survivor is `error` and is never activated, as today, with today's note.
   - The left-out methods are named in `invalidBaseline`, as today.
2. **One pure post-pass in verify over the FINAL rows**, after `runNamedMutants` returns (so after
   `applyBatchInvalidations` and every demotion inside it), and only for rows with a non-empty `invalidBaseline`:
   - `killed` by a NEW test (`killedByNewTest`) stays `killed`, with its list. R873's existing pass still demotes it
     to `error` unless that new test is `stable`.
   - `killed` by an OLD (unchanged) test becomes `error`. Note: the killer is unchanged and the mutant survived it in
     the source run, while tests were left out here, so the environment may differ. The kill is not trusted.
   - `survived` becomes `error`. Note: "ran against the N valid green tests and survived; left out (no valid green
     unmutated run): ...".
   - Every other verdict keeps its verdict and its own note (stranded, lease-lost, warm-*, unattested, timeout),
     with the list attached.
   - A verdict is never read from an event or a store row.
   - **Fail loudly:** a `killed` row whose killer is in its own `invalidBaseline` throws a plain `Error` (a bug).
3. **Exit code.** `verifyExitCode`: a measured row with a non-empty `invalidBaseline` blocks exit 0 (it gives 5,
   not-all-killed). This closes decision 13's worry at the exit code: a red OLD covering test can never let a run
   exit 0. "All measured rows are `error`" (4) keeps its precedence over 5, as today.
4. **Schema v10.** `killed` now may carry `invalidBaseline`, which widens v9's meaning ("invalidBaseline means
   error, not run"). So `VERIFY_SCHEMA_VERSION` becomes 10, with `schemas/verify-v10.schema.json` generated,
   `schemas/README.md`, `schemas.test.ts` and CHANGELOG. `testsRun` keeps listing the asked methods; the docs say
   that the `invalidBaseline` ones among them did not run.
5. **Documented divergence**, as R873 documents its own: a rule-2 row (`survived` or an old-test kill made `error`)
   is stored and emitted as `survived` or `killed` by `runNamedMutants`, while the verify JSON says `error`. The
   agent doc's invalid-baseline paragraph is rewritten to match: the mutant IS run against the valid tests.
   `--resume-run` must refuse a verify run's id; this is checked, and filed if it does not.

**Why it is sound** (step 1, §3 and §4b). A kill needs a test that is green unmutated and red under the mutant,
confirmed cold, reproduced, and with its prefix replayed warm (R206). Kills by new tests are also checked `stable`
(R873). None of that reads a left-out test. Each valid baseline was a fresh solo run, so leaving a test out changes no
state the others run in. No `survived` is ever reported with a test left out.

## 3. Pre-commitment

1. **Unit tests (orchestrator.test.ts verify block, plus `verifyExitCode` and the post-pass directly), each
   red-checked in BOTH directions** (remove the change and the test goes red; and the test is not green by accident):
   - (a) A stable NEW test kills while a red test is left out: `killed`, killer = the new test, `invalidBaseline` =
     [red], exit 5.
   - (b) **A left-out test is never sent against a mutant:** the stub backend's calls under an active mutant never
     include it, in any position, the confirmation included. Red check: let it through, and the call log shows it.
   - (c) A left-out test can never be a killer: the post-pass throws on a `killed` row whose killer is in
     `invalidBaseline`.
   - (d) Only an OLD test kills while a test is left out: `error`, with the unchanged-killer note.
   - (e) Nothing kills while a test is left out: `error`, the new note naming N and the list. The mutant was activated.
   - (f) A pass in a reused session (`testRunsBefore > 0`) is left out AND not run (the filter trap).
   - (g) No valid method remains: `error` with today's note, never activated.
   - (h) A non-stable new killer with a test left out: R873's `error`, unchanged.
   - (i) Exit: killed rows with left-out tests give 5, never 0. All-error still gives 4.
   - (j) **Unchanged when nothing is left out:** a green kill is `killed` with no `invalidBaseline`, the same call
     sequence, and exit 0. This is the other direction of the red check.
   - (k) `lethal run` (non-strict) is unchanged: C02-04b's pinned red-baseline test still passes untouched.
2. **Existing tests that move, named before the build.** Both keep their verdicts; only the note text and the
   activation change:
   - "a mutant whose old covering test is red at baseline is error naming that test ..." stays `error`: M0001 has no
     killer, so rule 2 applies. The note becomes the new one, and exit stays 5.
   - "a mutant whose new test is red at baseline is error ...": the same, and exit stays 4.
   - The "testRunsBefore above 0", "infra-error (R262)" and "skipped new test" tests keep `error`. Their notes are
     checked for the new text.
   - The test that pins verify's config ("always requireEveryMethodGreen") changes to pin the new option.
   - Any other test that moves is a finding: stop, and add it here before going on.
3. **Schema:** `generate-schemas.ts` writes v10, and v1-v9 stay byte-identical. `schemas.test.ts` pins v10's
   required lists.
4. **VERIFY**, then CI, then an Opus review of the build.
5. **Gates (after the orchestrator's window, on a proven server):** `itest:verify`, `itest:verify-scale` and
   `itest:agreement`. Each asserts `invalidBaseline` is absent, so no fixture has a test left out.
   - **Predicted: every figure unchanged**, apart from the schema version in their output.
   - A gate that pins `verifySchemaVersion: 9` is a predicted move to 10, and nothing else may move.
   - The full v3 gate is not run: no al-runner path changes, and verify runs on bcdev only.

## 4. Not in scope

- No `--exclude-test` flag.
- No `survived` with tests left out.
- No change to R384's fail-closed join: a red new test still joins every survivor; it is now left out of each run.

## 5. Amendment 1 (2026-12-04, after the build's review; before VERIFY and the gates)

Three places where §3 did not match the build, all found by the Opus review of the build. No verdict, exit code or
gate prediction changes.

1. **§3 item 2, the note in four existing tests.** In "a mutant whose new test is red at baseline ...", and in the
   "testRunsBefore above 0", "infra-error (R262)" and "skipped new test" tests, M0001 is NOT unkilled: once the
   invalid new test is left out, the fixture's OLD `OverBudgetDetected` kills it. So the row is `error` by the
   old-test-kill rule (§2, the "is not trusted" note), not by rule 2's survival note as §3 said ("the same").
   Verdict `error` and exit 4 stand as predicted. Each of the four now checks the "is not trusted" note, and the
   skipped test also checks its verdict and `invalidBaseline`. The survival rule is exercised by "a mutant whose old
   covering test is red at baseline ..." and by (e) and (f).
2. **§3 item 3, "generated".** The verify schemas are hand-written (`schemas/README.md`), and `generate-schemas.ts`
   has no verify entry. `verify-v10.schema.json` is a hand-written copy of v9 with the new `$id`, `const` 10, the
   version history line and the changed `invalidBaseline`/`testsRun` text; v1-v9 are byte-identical.
3. **(j)'s call sequence** is now a test: verify with the option on and off over the same green fixture gives the
   same backend calls (the random artifact id aside), the same rows and the same exit code. Red check: letting a
   mutant with nothing invalid take the left-out branch turns it red.
