# PR-537 pre-commitment (R1269 (b)): a shaped-survivor recheck under isolation `method` for al-runner-v3 `auto`

_2026-12-22: partner names reworded in this file; names and object ids only, no figure or rule changed._

Coord PR-537 (lethal-code, 2026-11-29). The shape is the orchestrator's ruling of 2026-11-29 on lethal-preproc's PR-534
interim (`/coord/handoff/PR-534/`). Written before any code.

## The defect (R1269, measured by PR-534)
- v3 `auto` (R896) chooses `method` only for a codeunit with a RED baseline row that `method` passes strictly more of. A
  codeunit whose baseline passes under both modes stays on `test`: one codeunit run per call, globals kept.
- In a codeunit with once-per-codeunit setup, the setup runs only in the first test. A later test that would kill a
  mutant in the setup never re-runs it under the mutant, so the mutant SURVIVES on v3.
- BC's path (each method alone, everything rolled back) re-runs the setup per test and KILLS it.
- **Measured** on the invented Initialize pair (`/coord/handoff/PR-534/pair/`, 4 mutants):
  - v3 `test`: 4 survived. v3 `auto`: 4 survived.
  - v3 `method`: 4 killed. BC: 4 killed.
- **Exposure** (PR-534's census by parse): Microsoft 1,371 of 1,955 test codeunits; one partner project 24 of 122; another 53 of 120.

## The change
1. **Shape, at generate time.** Parse the test app and mark each test codeunit of the R1269 shape. The rules are
   PR-534's `census.ts`, ported unchanged into a runner module, with its self-check cases as unit tests:
   - **Class A (an Initialize guard):** a Boolean global G, with one procedure holding both a guard test (`if G then
     exit`, directly or first in a `begin..end`; or `if not G`) and `G := true`.
   - **Class B:** a global that is neither a Label nor a Codeunit, written in one procedure and read in another.
     Triggers count as procedures. A procedure whose parameters or locals shadow the name is skipped for it. A write is
     an assignment, a receiver of a write method, an argument to `Clear` or `Evaluate`, or a `var` argument to a
     same-codeunit procedure.
   - **Shaped = A or B.** A file that does not parse cleanly is not shaped (it is listed in the report by name, never
     guessed).
2. **The recheck's own baseline, under `method`.** After the main pass, the targets' shaped codeunits run under
   `method`, every test of each (not only the covering ones: under `method` a later test that covered nothing under
   `test` can cover the setup). That baseline's per-test coverage is the recheck's covering map.
   - This reuses PR-144's nested-session runner (`RecheckRunner`: a nested session on a `method`-isolation backend,
     fresh daemons, the pinned config, its own baseline and mutant phase), with its own budget.
3. **Survivor-only recheck.**
   - **Targets:** every `survived` row whose main-pass covering tests include a test of a shaped codeunit.
   - Each is re-run in the nested session against that coverage.
   - A nested `killed` replaces `survived`, marked as from this recheck. Any other nested outcome leaves `survived`
     unchanged: a pass, an error or a refusal never makes a kill, and never turns a survivor into an error.
   - **The "either mode" case:** a survivor covered by a shaped codeunit only under `method`, not under `test`, cannot
     occur. The first test under `test` runs the setup, so the codeunit covers it. This is stated, not built for.
   - **Marked:** a new optional `SessionReport` field, following CLAUDE.md's ripple list. Per rechecked mutant: the
     verdict before and after, the killer. Per run: shaped codeunits, targets, kills, the nested baseline tests and
     the wall time. The banner names the kills.
   - Like PR-144, the recovered row is a report row, never a stored verdict, so `--resume` re-derives it.
4. **When it runs.**
   - **On by default for v3 `auto`:** a false survivor is a wrong result.
   - An explicit `"isolation": "test"` or `"method"` in the config skips it, and the report says so. `method` has no
     such gap.
   - Never on bcdev: its path is per-method already.
   - Never on a quarantined or stopped session, as PR-144.

## Predictions (each pre-committed)
- **The Initialize pair** (`/coord/handoff/PR-534/pair/`, v3 `auto`): the main pass gives 4 survived. The recheck targets
  the 4, and all 4 become killed, marked. The 4 killers equal the `method` run's.
- **Partner file 5** (a partner codeunit, 135 mutants; PR-534's `f5-test` against `f5-method`, sized by `size.ts`):
  - 0 survivors with a shaped covering codeunit, so 0 targets and 0 change.
  - The recheck does not start (no nested session), so it adds no time.
- **Partner file 1** (a partner codeunit, 1,703 mutants): the predicted kill count follows from PR-534's final
  figures by amendment, before any DO run of this build.
- **Cost per run:**
  - the nested session's start (generate, deploy) once, only when there are targets;
  - plus the shaped codeunits' tests under `method` (a partner project: about 1.77 s per test, from file 5's `method` baseline of
    1,180.9 s for 667 tests);
  - plus about 3 s per target (PR-534's estimate).
  - Measured and reported per run, never pre-claimed as a total.
- **Gates:**
  - **itest:alrunner-v3:** 0 verdict moves. The repo's fixtures hold 2 shaped test codeunits (both class B: `Recheck B
    Tests` in sandbox-recheck-tests, `Tailcut Tests` in sandbox-tailcut-tests, by PR-534's rules;
    `/coord/handoff/PR-537/census/`). Their legs, RC and TC, set `"isolation": "test"` explicitly, so the recheck is
    skipped and reported as skipped. Every other leg's fixtures hold none, so the recheck has no targets.
  - **No BC gate moves:** the change is v3-only, and bcdev already runs each method alone. A BC gate that could move is
    named here if the build finds one: none is expected.

## Red tests (one per direction)
- A shaped survivor that the nested `method` run kills becomes `killed`, marked.
- An unshaped survivor is never a target.
- A nested pass (or error, or refusal) leaves `survived`.
- An explicit `test` or `method` skips the recheck and says so.
- Each of the parser's self-check cases (A, A via `if not`, B only, neither, the OnRun case, a var-argument write with a
  shadowing local).

## Checks
VERIFY, the v3 gate (itest:alrunner-v3), CI on the final head. selectLegs names any others.

## Amendment 1 (2026-11-29, orchestrator ruling): leg SR, a frozen v3 leg that exercises the recheck

**Why.** Both shaped fixture codeunits sit in legs that set `"isolation": "test"` (RC, TC), so without a new leg no gate
exercises the recheck, and a later change could break it silently.

**The leg.**
- A default leg of `itest:alrunner-v3`, after TC, NOT in `V3_GATE_LEGS` (as RC and TC are not).
- **The pair:** PR-534's invented pair, renamed ("Shaped Calc" 76200; "Shaped Pair Tests" 76250, with `A_SetupRuns`
  and `B_ValueIsRight`).
  - The leg WRITES it into its own scratch folder (`SR_FILES`), the way leg C's keep apps are generated. It is not a
    `fixtures/` project, so no symbol tar is rebuilt (the orchestrator's choice over a 2.16 GB re-pin).
  - **The generated sources are pinned by sha256:** `00ae3820a16d5c270badda46409c8d0912835bc7c002df19912b960fe3176f2d`
    (`SR_SOURCES_SHA256`). Any edit fails the leg by name.
  - Kept in code rather than in the baseline file. That file's shape allows only `identityScheme`, `coverageMode`,
    `backend` and `entries`, and its rows already pin the target's AST hashes and mutated texts.
- **One session:** serve-entries, `"isolation": "auto"`, one worker. The recheck is `v3ShapedRecheckOf`, the CLI's own
  code, with a nested backend under `method`.

**Predicted, per mutant** (the 4 mutants of `Compute`, as the CLI run on PR-534's pair measured):
- Each: `killed` by `B_ValueIsRight`, `killReproduced`, `shapedRecheck` naming exactly `Shaped Pair Tests` (so each was
  `survived` in the main pass).
- `SessionReport.shapedRecheck`: targets 4, killed 4, the nested baseline 2 tests, not skipped. The caveat
  `shaped-recheck-kills` is present.
- `judgeShapedLeg` checks all of it, and the sha256, BEFORE the own-baseline compare.
- **Frozen figures:** `al-runner-v3.shaped.baseline.json` = killed 4.
- **Warning set:** `al-runner-v3/SR` `[]`. PREDICTED from RC's (a plain serve session built the same way); a first live
  run that differs is pre-committed here by a further amendment before the record run.

**Recording (R332, R849).** The file waits in `PENDING_FIRST_RECORD`. It is recorded once on `current`:
- If the build is pinned (R810), through an expected file under `itest/expected/` that is committed before the run. It
  holds the rows above, with the keys read from a refused run's dump. Then the expected file is deleted as stale.
- Then a confirming run without the record variable must pass. The gate page (`docs/gates/alrunner-v3.md`) carries the
  leg's section and its figure.

**Unchanged from v1:** the pair's 4 kills, file 5's 0 change, and the cost. File 1's prediction becomes a check after the
merge, recorded as an R1269 note against PR-534's final figures, not a gate (orchestrator ruling).

## Amendment 2 (2026-11-29, before SR's record run): SR's warning set

- **Observed:** SR's first live run (record mode, branch head 15f3c8c8b; `/coord/handoff/PR-537/gates/sr-record.log`)
  stopped at its warning check before writing anything. It observed `["al-runner-v3-test-data-off"]` against amendment
  1's predicted `[]`.
- **The cause:** al-runner says the build's demo data is not in its cache, which the gates never download. SR's main
  session makes 2 one-shot baseline calls under `auto`, and al-runner prints the notice there. Legs T and both carry
  legs record the same code for the same reason. The pair reads no data, so no verdict depends on it.
- **The set from now on:** `al-runner-v3/SR` `["al-runner-v3-test-data-off"]`. Nothing else in amendment 1 changes;
  the record run follows this commit.

## Amendment 3 (2026-12-15, before any live run of the changed leg): SR after R1431

**Why.** R1431 runs a mutant that the codeunit's first test hit against the codeunit's other green tests too. SR's pair runs its setup in its
first test, so `B_ValueIsRight` now kills all 4 mutants in the main pass, and the recheck has no target. The v3 gate on f0d64abdc showed it
(`/coord/handoff/PR-886/v3-gate.log`, leg SR): the verdicts and killers did not move, the marks and the recheck's figures did. The recheck is still
needed for a setup that runs in a later test, which no mutant's start lines show. So the leg gets an app of that shape, and the old app becomes R1431's own case.

**1. SR's app** (`SR_FILES`) gets a test before `A_SetupRuns`: `FirstTest_NoSetup`. It computes `1 + 2` in a local variable and checks it. It is green, and
it reaches neither `Initialize` nor `Shaped Calc`. Nothing else of the code changes; the header comment says why the test is there.
- **Predicted, all as in amendment 1:** the 4 mutants survive the main pass, then are killed by `B_ValueIsRight` in the recheck, reproduced, with the mark; targets 4, killed 4,
  not skipped; the caveat; the warning set of amendment 2.
- **`baselineTests` goes from 2 to 3.** Read in the code, before any run: the nested session runs every main-baseline test of the targets' shaped codeunits (`shapedTestsOf`), and
  the figure is the number of rows of its baseline. The codeunit now has three tests.
- **The sources' sha256:** `487617e7917b65e8eaf0d2d4a66fcdd5d3097b7441598eb70e7a19f705b7939c`.
- **`al-runner-v3.shaped.baseline.json` does not change.** It holds the 4 mutants of `Compute` with verdict and killer. The target's source is the same, and so are both.

**2. A second session, `SR-first`,** on the pair as it was (`SR_FIRST_FILES`, sha256 `00ae3820a16d5c270badda46409c8d0912835bc7c002df19912b960fe3176f2d`, unchanged). It runs in the same leg
with the same settings, in its own folder, after SR's session. Both are judged before either fails the leg. Predicted (`judgeShapedFirst`):
- each of the 4 mutants `killed` by `B_ValueIsRight`, reproduced, with no `shapedRecheck` mark, and `coveredByStart` exactly `[Shaped Pair Tests.B_ValueIsRight]`;
- `SessionReport.shapedRecheck`: targets 0, killed 0, not skipped; no caveat `shaped-recheck-kills`;
- warning set `al-runner-v3/SR-first` `["al-runner-v3-test-data-off"]`, for amendment 2's reason.

It has no baseline file of its own: its judge pins every row. With R1431's fix reverted it must fail, because the recheck would do the killing again.

## Amendment 4 (2026-12-15, before the next live run of the leg): more pins

From an independent review. No figure of amendment 3 moves; both sources and both sha256 stay.

- **SR:** no row has `coveredByStart`. Its first test runs none of the mutants' code.
- **SR-first, which mutants:** it has no baseline file, so `judgeShapedFirst` pins the four by place and operator (`SR_MUTANT_SITES`), each with its own `mutantCode`:
  `src/ShapedCalc.Codeunit.al` line 8 `lethal.empty-block`, line 9 `lethal.remove-assignment`, line 9 `lethal.shift-integer`, line 10 `lethal.return-value`. They are the four operators of SR's baseline
  file, at their lines in `SR_FILES`; the target's source is the same in both sessions.
- **SR-first, the recheck's `baselineTests` is 0.** Read in the code: with no target, `shaped-recheck.ts` returns before it starts a nested session.
- **The order:** SR is judged, and its failures printed, before SR-first starts (`judgeShapedSessions`). When SR failed and SR-first throws, the leg is a gate failure that names SR's. When SR
  passed, SR-first's error keeps its own class. This replaces "Both are judged before either fails the leg" for a second session that throws.

## Amendment 5 (2026-12-15, before the next live run of the leg): an empty test in SR-first (PR-892, R1434)

SR does not change. SR-first's test codeunit gets a third test, `C_RunsNothing`, with an empty body. al-runner gives such a test no coverage entry when it is not its codeunit's first, and
until R1434's fix that stopped the session at baseline. One comment line in the source says so.
- **Predicted:** all of amendments 3 and 4, but `coveredByStart` of each mutant is `[Shaped Pair Tests.B_ValueIsRight, Shaped Pair Tests.C_RunsNothing]`.
- **The sources' sha256:** `ada7bf53a2fbdbb6937fca8d02d7a970576d64eb7c8029307e1302ad981457c2`.
- **The raw answer** (`judgeEmptyTestAnswers`): at least one daemon answer with per-test coverage has a row of `A_SetupRuns` and a green one of `C_RunsNothing`, and each such answer has no entry for
  `C_RunsNothing` and one for `A_SetupRuns`. Without that the session would pass on a build that gives the test an entry, and show nothing.
- **SR-first's main pass takes its baseline through a daemon** (`daemonBaseline`), as the CLI does. Until now it ran one-shot, and no daemon answer had coverage to read. SR stays one-shot. Predicted from the code, nothing
  measured yet:
  - The warning set stays `["al-runner-v3-test-data-off"]`. The session has one test codeunit, so that one is its own cross-check sample. The one-shot answer is kept and no daemon answer is served, so there is no
    `al-runner-v3-serve-flagged-unknown` and no `baselineFlaggedUnknown`. The leg sets no memory headroom, so no guard line.
  - A difference between the two answers would add `al-runner-v3-baseline-daemon-dropped`, and the leg fails on that.
  - The recheck's `baselineTests` stays 0: without a target no nested session starts. The echo drop stays off, as the gate's config sets it. Verdicts, killer and reproduction do not move.

## Amendment 6 (2026-12-15, before the first live run of the session): a third session, `SR-carry` (PR-898, R1431)

SR and SR-first do not change. R1431's rule also covers state that the first test's OWN body leaves behind, and no session would show the loss of that: in SR-first the checking test runs the setup itself.

- **The app** (`SR_CARRY_FILES`, sha256 `84dbcc8b2818c7b4337ba387e36b9e909133e47f4021c4a9c26cb1e936168859`): the same target. A `SingleInstance` codeunit, `Shaped Cache`, calls `Compute` once and keeps the result. In `Shaped Carry Tests`,
  `A_FillsCache` fills it and checks nothing, `B_Unrelated` runs one statement and no code of the target, and `C_ValueIsRight` fails unless the cache gives 42. `Shaped Other Tests` has one test that runs no code of the target.
- **Predicted** (`SR_CARRY_TABLE`, `judgeMainPassKills`): exactly the 4 mutants of `SR_MUTANT_SITES`, each `killed` by `C_ValueIsRight` in the main pass, reproduced, with no `shapedRecheck` mark and with `coveredByStart` exactly
  `[Shaped Carry Tests.B_Unrelated, Shaped Carry Tests.C_ValueIsRight]`. No caveat `shaped-recheck-kills`. Warning set `al-runner-v3/SR-carry` `["al-runner-v3-test-data-off"]`. No other session's figure moves.
- **Red check, live:** with the added tests off, all 4 read `survived`.
- **Read, not run:** that `SingleInstance` state lives from the first test to the third under this isolation.
- **Two corrections to the table as first approved, both read from the code before any run:**
  - The report has NO `shapedRecheck`, where the first text had one with zeros. Reason: no test codeunit has an Initialize guard, and `runShapedRecheck` returns without a report then. The leg checks the number of shaped codeunits: SR 1, SR-first 1, SR-carry 0.
  - The baseline is one-shot, as SR's, where the first text had SR-first's daemon. Reason: of two test codeunits only the second is cross-checked, so a daemon would answer for the first, and that adds the warning `al-runner-v3-serve-flagged-unknown`.
- **The daemon's baseline path is covered by SR-first, not by SR-carry.**
- **The order:** amendment 4's rule, for three sessions: each is judged, and its failures printed, before the next starts.
- **Not covered by any session:** a later green test that runs alone behind a refused one and does its own setup. It needs a refused test and a session of its own.
- **From the first live run on this table is frozen:** a difference is a finding.

**Result (2026-12-15, 5563e6153, al-runner edge-c45721d7d, leg SR alone):** as predicted, all three sessions. So `SingleInstance` state does live from the first test to the third. With the rule off SR-first throws and ends the leg, so SR-carry
was also run with the rule off and SR-first left out: all 4 `survived`, with no `coveredByStart` and no recheck.
