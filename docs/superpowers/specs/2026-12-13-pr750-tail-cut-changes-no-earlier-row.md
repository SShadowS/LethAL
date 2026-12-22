# PR-750 (R1390): a tail cut changes no earlier row: measure it, then guard it in the gate

Status: r3, lane code, 2026-12-13. r1 and r2 each had an adversarial review; all findings are taken (changes at the end).
No arm runs and no code is written before r3's changes read clean.

## Terms
- **Entry:** one mutant and one test codeunit in an al-runner-v3 `serve` request. **Uncut:** the codeunit's whole test list runs.
- **Tail cut:** the entry leaves out the codeunit's last tests (`excludeTests`), so the tests that run are a **prefix** of
  its order. **Mid cut:** a test is left out and a later one still runs.
- **Flagged:** the request carries `runSelectedOnly: true`.
- **Covering test:** a test whose coverage reaches the mutant. Only covering rows decide the verdict.
- **NONE:** a run with no mutant active. **Confirm:** the killing test's run under NONE; it must pass for the kill to count.

## The assumption, and what it can cost
A mutant entry is judged against the UNCUT baseline. When its last covering test is not the codeunit's last test, the entry is
sent with a tail cut. That is right only while the cut changes no row of the tests before it. If it changes a covering row under a mutant:

| Uncut row | Row with the cut | Result | Caught by |
|---|---|---|---|
| pass | refused | `error`, unless another test kills | the walk holds it; a verdict is lost, not wrong |
| fail | refused | `error` instead of a kill | the same; lost, not wrong |
| pass or refused | fail | **false kill** | a full kill pair, and only if the change also happens under NONE or goes away with the pair's shorter cut |
| fail or refused | pass | **false survivor** | **nothing** |

Why the third row is not safe. The rule: it is caught only when the confirm and the reproduction both ran with the same cut. A full kill pair
does that: both stop after the killer (`cutAfterKiller`). A change made by the longer cut alone then does not reproduce, and one that also happens
under NONE fails the confirm. Every live confirm breaks the rule: it runs without PR-20's cut, because `cutAfter` has no covering
set for NONE, while a live reproduction keeps the kill's cut. So does every live reproduction after a pair's confirm (a pair that gave a NONE answer but no
mutant answer). There the confirm can pass and the kill reproduce, and it is scored. Examples of live confirms: a pair whose cut was stripped (unflagged, or the
re-run after a kept-refusal drift), a timeout kill, a pair that was not sent or gave no NONE answer. T1 and the partner-project proof counted 0 half-answered pairs.

## What is known
- **Measured (PR-741, R1388):** one codeunit, no mutant, 2 builds (0419267d4 and a71594324). The mid cut changed 4 rows on 0419267d4. Two tail cuts
  changed none. The mid cut was sent unflagged and both tail cuts flagged, so that run does not separate position from flag.
  (Corrected 2026-12-14, before any arm ran: r3 said 3 builds. The third, 529ff818c, ran without demo data, so it is not evidence.)
- **From source, not measured by us (0419267d4):** under this isolation al-runner serves a number sequence changed by an earlier test only when the
  tests that run are a prefix of the declared tests and no data-driven case runs (`runs_from_the_first_test`). A gap turns that
  off for every test of the codeunit; a tail cut leaves a prefix. al-runner's own test pins the mid-cut refusal
  (`an_excluded_later_test_refuses_a_runner_function_sequence_read`). Arm (a) has to confirm that this explains our 4 rows.
- **From source, not measured by us:** since al-runner 10618714b (issue 9941) a test in `excludeTests` does not run, flagged or not.
  R1094 says it does. 0419267d4 has that commit, a71594324 does not.
- The rules read in source turn a pass into a refusal. No pass-to-fail or fail-to-pass case is known.
- These hold for the builds named. Nothing in al-runner's contract promises them for the next one.

**Out of scope: tests that run alone.** A stable covering test after a baseline-refused test does not run in the cut entry; it runs alone
(PR-297, PR-344). T1 made 20,226 such calls under a mutant. Their question is another one: does a test alone give the row it gives after
the tests before it? The uncut row is no reference for it, because it follows a refused test. Part 1 counts these tests apart.

## Amendment, 2026-12-13, before any arm ran: which build
`current` moved from 0419267d4 to c45721d7d, 201 commits later. From here on this spec names builds, and where part 1 said `current` it meant 0419267d4.

| Arm | Build | Why |
|---|---|---|
| d1, d1k, (b) | 0419267d4 | it made the stored rows, so a difference can only come from the cut |
| (a) | both | the prefix rule and "an excluded test does not run" must also hold on the build sessions now use |
| d2 | named with its go | its stored rows come from a third build, a71594324 |

- 0419267d4: `/work/tools/al-runner-v3/edge-0419267d4-0419267d4/al-runner`, SHA-256 `1cce39e519733565233c4f223b2eaee1e09c1c534429c3aecf8c58134f254025`
- c45721d7d: `/work/tools/al-runner-v3/edge-c45721d7d-c45721d7d/al-runner`, SHA-256 `5d7c3a47d1dc225e6ff29a4eacbed89ef9fd13a5ccd18d98d75712ca19a2056c`

Each harness checks the hash before it starts. (a)'s prediction is the same for both builds. If the builds give different rows, the work stops, also when
each one fits the prediction. (a) is now 36 requests, about 10 minutes.

If (a) holds on both, d1, d1k and (b) still speak for 0419267d4 only. For later builds the guard is part 2's gate fact, and its
pre-commitment is recorded on the build that is `current` then.

## Results of (b) and d2 (2026-12-14): no row moved in any arm
- **(b), 0419267d4, no mutant:** 108 of 110 test codeunits compared (the other 2 have one test). The kept half: 919 passes, 8 fails, 86 refusals; 0 moved.
  All 1,776 stored passes passed again.
- **d2, c45721d7d:** 600 survivors (400 risk, 200 other), 3,270 pairs, 107 codeunits; 0 findings, 0 other rows moved, none replaced. A second count
  with separate code: 20,029 kept rows, 0 moved. All 1,742 passes of T1's stored baseline that could be compared passed again. Exact counts with both cut rules: 7,388
  of T1's 9,747 survivors have a cut (4,991 risk, 2,397 other), 2,214 have none, 145 are measured alone.
- d2 used 5 daemons, not 8 (one took up to 3.5 GiB), and ran 52 minutes. Planted runs of (b), d1 and d2 each reported exactly their planted row.
- **What this excludes** (95%): 3 / 400 = 0.75% of the risk group (about 37 survivors) and 3 / 200 = 1.5% of the other (about 36). One partner project only, two builds.

## Earlier results, and the rulings of 2026-12-14 (written before d2 and (b) ran)
- **(a): as predicted on both builds,** identical rows, 3 rounds. Both mid cuts moved the same 4 rows; no tail cut moved one.
- **d1 and d1k: zero findings.** 372 pairs (112 survivors, 97 kills), no row moved. 15 survivors and 65 kills were measured alone and not compared.
- **Option 2 (uncut confirm and reproduction): not built.** Measured over the 97 kills: one uncut run adds 0.24 s of test time and 1.0 to 2.7 s of
  daemon starts per kill, so 2.5 to 6 s for the two runs, and with exception 1 there is no guard on the 44 (45%) whose uncut run ends the daemon. **Option 1:
  not now;** it stays below as the cheap extra.
- **d2 runs once, on c45721d7d,** the build sessions now use, not on 0419267d4. Its stored rows come from a71594324, so a survivor that does not pass with the cut on
  c45721d7d is listed and replaced, as below. The draw: SHA-256 of `PR-750 d2` and the mutant id, ascending, within each group. The exact counts go to the
  orchestrator first; the go holds if it needs 2 hours or less. It stops at the first batch with a moved row, and can be stopped and continued between batches.

## Part 1: the measurements
Comparison: status, and a refusal's reason (`rowsClass`), per test. Evidence stays in `/coord/handoff/PR-750/`; it is private partner data.

**Rules for every arm**
- The two versions of one pair never share a daemon: all cut entries go to one series of daemons, all uncut entries to another.
- Each answer must hold exactly the tests asked for, in order, the uncut one too. Every mutant ends in one named class, and an arm that compared nothing fails.
- A harness stops when al-runner's stderr says the demo data is off, or when there is no stderr to read (added 2026-12-14, before any arm ran).
- A daemon is closed at an unkept refusal or a timeout, and the rest is re-sent on a fresh one, as LethAL does. The uncut version runs the very tests
  LethAL cuts for that reason.
- A covering test with no row in the cut version is counted as "runs alone" if LethAL routes it so. Otherwise it is a loud error, never skipped.
- A difference is re-run three times, each version on a fresh daemon. One that repeats is a finding. One that does not is
  listed as its own class and replayed by hand from the recorded request order; it is never dropped.

**(a) The probe with both variables separated.** PR-741's codeunit, fresh daemon per version, 3 rounds, six versions: uncut; mid cut
unflagged and flagged; tail cut from the 5th test unflagged and flagged; tail cut after the 2nd test flagged.
Prediction: both mid cuts flip the same 4 rows; no tail cut flips any. Any other result refutes the source reading, and
the work stops for a new reading.

**(b) Breadth, NONE.** Every partner test codeunit with at least 2 tests, uncut against a flagged tail cut after the middle test.
Prediction: 0 rows differ.

**(d) Mutant active.** The only arm that can show a wrong verdict. Counted from the stores by `count-survivors.ts` (beside the evidence):

| Run | Survivors | Had a tail cut | Of those, in a risk codeunit | (mutant, codeunit) pairs cut |
|---|---|---|---|---|
| PR-741's proof on a partner project (0419267d4, 4 files) | 288 | 123 | 73 | 292 |
| PR-717 T1 (a71594324, all of a partner project) | 9,747 | 7,336 | 4,998 | 39,899 |

No covering test was missing from the baseline order in either run. The counts are estimates by PR-20's rule alone: cuts made only by R998 or PR-250
are missed, and a tail that has to stay in because of a name clash (#8059) is counted. The harness applies both rules (after the last covering
test, or before the first refusal the daemon does not keep) to its own baseline on `current`, leaves name clashes aside, and prints the exact numbers. "Risk codeunit": the test codeunit's own source names a number sequence, a single-instance codeunit, a bound subscriber,
isolated storage or `Random`. State reached through other code is missed.
- **d1, survivors: all 123** of the partner-project proof, every cut pair, uncut against cut. A finding is a covering row that passes with the cut and
  fails or is refused uncut.
- **d1k, kills:** the kills of the same run (217 in all) whose killing test ran inside a cut entry. Kills measured alone are left out and counted. The cut version must
  first show the stored fail; if not, the kill is listed apart. A finding is a kill whose killing test fails with the cut and gives anything but a fail uncut.
  The time of every uncut run is recorded.
- **d2, survivors: 600 of T1's 7,336**, a seeded random draw: 400 of the 4,998 in a risk codeunit, 200 of the other 2,338. It needs an
  instrumented app of all of that project. T1's verdicts come from another build, so a survivor whose cut version does not pass on
  `current` is listed apart and replaced by the next one drawn.
- **The instrumented app for d1:** a captured run of the same four files left one, built by another LethAL head. d1 first checks that every
  mutant id names the same site, and that the cut version reproduces the stored row. If not, it is built again.
- **What zero findings excludes** (95%, rule of three: 3 / n): d1 and d1k speak for their own run only. d2: at most 0.75% of the risk
  group (about 37 survivors) and 1.5% of the rest (about 35), among survivors that still pass on `current`. With the replacement rate
  reported, those two counts are scaled by it. It does not prove zero.

**If there is a finding,** it goes to the orchestrator at once, with the test and the rows. The fix is decided apart.

## Part 2: the leg C fact `tail-cut-keeps-rows`
It is measured on every new build, and a build that breaks the assumption **fails the gate**.

**The app:** its own scratch folder and a free id range. An install codeunit inserts the number sequence and takes one number, so the sequence exists before
the test codeunit starts; inserted in its OnRun, al-runner's rule would not apply. The test codeunit has two globals: a counter `N`, and `DRan`, which only `D` sets.
1. `A_TakesNumber`: reads the sequence into a global, takes a number, raises `N`; passes. **No commit:** with one, al-runner serves the
   sequence to the next test only, and `C` would be refused.
2. `B_ReadsNumber`: reads the sequence, checks it moved by one, raises `N`; passes.
3. `C_FailsWithState`: only READS the sequence, and fails with that value and `N` in its text.
4. `D_Refused`: sets `DRan`, then does something al-runner refuses by name. It never touches the sequence.
5. `E_ShowsCount`: fails with `N` and `DRan` in its text. It never touches the sequence, or a mid cut would refuse it before it could show them.

`C` covers both wrong directions: a cut that hides a failure turns its row green, and a changed state changes its text.

**Six requests,** each on a fresh daemon, `testIsolation: "test"`, with the session's BC version passed (the sequence rules depend on it):
uncut; tail cut of `E` alone, flagged (it keeps the refused `D`); tail cut from `D`, flagged; the same, unflagged; tail cut after
`B`, flagged; mid cut of `D` alone, unflagged.

| Reading | When | Gate |
|---|---|---|
| `matches` | in all four tail cuts: every kept test has one row equal to its uncut row (status and full text), and every excluded test has NO row | pass |
| `diverged` | any of that is false; the line names the request, the test and both rows | **gate-fail** |
| `unmeasurable` | the uncut request or a tail cut gave no answer (the mid cut never decides), or the uncut answer does not have five rows, or uncut `A` does not pass, or uncut `E`'s text does not hold its own text (`E: N <n>, D ran <Yes or No>`) | infra-fail |

- **`A` must pass and `E` must have run,** or a codeunit refused as a whole would equal itself in every request and read `matches`. Neither reads a
  sequence an earlier test changed. `E` need not be a plain fail (corrected 2026-12-14, before the code): on a71594324 `B` is refused, so al-runner
  refuses `E` too, after running it, because it reads `N`. Its own text still stands at the end of that refusal, and that proves it ran.
- **`B`, `C` and `D` have no required status.** A build like a71594324, which refuses such reads with or without a cut, keeps the assumption and must pass.
- When the uncut rows are not pass, pass, fail, refused, fail, or uncut `E` says `D ran No`, or the mid cut does not move both `B` and `C`, the line adds
  `fixture no longer exercises the prefix rule`. It does not fail the gate, but the fact is weaker there. Leg C prints
  `al-runner-v3-tail-cut-fact-weak`, so whoever moves `current` sees it and files it (added after the code review, 2026-12-14).
- The daemons get a mutant daemon's environment (`AL_STRICT_SEQUENTIAL=1`), as LethAL's own cuts do, and the gate's BC version (also after the review).
- The mid cut never decides the reading. The line prints whether rows before it moved, and from `E`'s `DRan` whether an excluded test still ran. That
  would have shown R1094 going stale.
- The fact is gate-only: a session does not measure it and does not read it.
- **What it cannot see:** other shapes that al-runner judges over the whole set of tests. Read in source: the BC 29 test-handler
  callback after the last test can turn every earlier pass into a refusal, and a data-driven test changes the runner. A search of the partner project's source found
  neither, so part 1 cannot measure them either. They are filed as a known limit.

**Pre-commitment:** before the code, the six answers of the app on `current` are recorded here, with the exact texts. Uncut `E` must show `DRan` set: if
`D` is refused before its first statement, the line about excluded tests could never appear, and `D` needs another refusal. "Its own text" for `E` means the
fixed part; `N` may be lower on a build that refuses `B`. The gate page
and the fact counts (53 today, 54 with this fact) move in the same commit.

**The answers, measured 2026-12-14 before the code** (codeunits 50830 and 50831; private log `/coord/handoff/PR-750/part2-fixture.log`). c45721d7d
(`current`) and 0419267d4 give the same answers to all six requests:

| Request | A | B | C | D | E |
|---|---|---|---|---|---|
| uncut | pass | pass | fail `C: current 101, N 2` | refused (1) | fail `E: N 2, D ran Yes` (2) |
| tail cut of `E`, flagged | pass | pass | the same | the same | no row |
| tail cut from `D`, flagged | pass | pass | the same | no row | no row |
| tail cut from `D`, unflagged | pass | pass | the same | no row | no row |
| tail cut after `B`, flagged | pass | pass | no row | no row | no row |
| mid cut of `D`, unflagged | pass | **refused** (3) | **refused** (3) | no row | fail `E: N 1, D ran No` (2) |

1. `NotRun: out-of-scope: an outbound HTTP request that a test handler does not answer: the runtime never opens a connection (ADR-027). To run the test, bind
   an [HttpClientHandler] that answers the request, or set TestHttpRequestPolicy = BlockOutboundRequests on the test codeunit to get BC's error for it`
2. Then a second line, `ran after refused test ...; the missing state may cause this`. No cut keeps `E`, so it is never compared.
3. `NotRun: out-of-scope: an earlier test of this codeunit, A_TakesNumber, changed number sequence 'LETHALTAILCUT' that existed before it: what the rollback of
   TestIsolation = Function leaves of it is not measured (only a new NumberSequence.Insert and the shapes of assumption runner-function-storage are)`

So the reading on `current` must be `matches`, with no `fixture no longer exercises` note, the mid cut moving `B` and `C`, and no excluded test run.

a71594324: `A` passes, and `B`, `C` (text 3), `D` and `E` are refused, uncut; every tail cut keeps its rows. Its mid cut's `E` ends in `D ran Yes`: there the
excluded test still ran, as R1094 says. It must read `matches`, with the `fixture no longer exercises` note.

**The fact itself with leg C's settings** (BC 28.0.46665.47126, a mutant daemon's environment; 2026-12-14, before VERIFY; private log
`part2-legc.log`). c45721d7d and 0419267d4: `matches`, `mid cut moved Codeunit50831.B_ReadsNumber, Codeunit50831.C_FailsWithState; unflagged, an excluded
test did not run`, the same rows as in the table, and leg C prints nothing. a71594324: `matches`, `fixture no longer exercises the prefix rule; mid cut moved no
earlier row; unflagged, an excluded test still RAN (R1094)`, and leg C prints the weak line.

**Tests and red checks:** the judge is a pure function over the six answers. Cases: each reading; a row that moves pass to refused, fail to pass,
refused to pass; a changed text; a kept row missing; an excluded test that comes back; five refused rows, which must be `unmeasurable`; and the a71594324 shape, which must pass. Each
check is removed once to see its test go red.

## Also in this task
Three comments in LethAL's code rest on R1094 and are corrected: the `through` cut, `runsBaselineRed`, and `selectedOnlyDecision`.
- `runsBaselineRed` is now only more careful than needed.
- Stripping the `through` cut from an unflagged pair makes the uncut confirm described above. Whether an unflagged pair may now keep its cut is a
  verdict change: filed apart, not done here.
- A gapped entry (a name clash, #8059) goes out unflagged. With the new rule its middle test is really skipped, and rows can turn to
  refused: a lost verdict, not a wrong one. T1, T2, U1, U2 and the partner-project proof counted 0 such requests.

R1094 and R1388 are corrected in the docs push after PR-844.

## What it would cost to close the false-kill direction in LethAL (not built here)
Read from the code, nothing measured.

**Option 1: every confirm carries the kill's cut.** A live confirm (`liveCall` under NONE) gets the `excludeTests` of the kill's own call. That call records
them (`CallRows.excluded`), but the record is dropped when the mutant is switched off, before the confirm goes out. So it must be saved first; built without that, the
confirm would go out uncut and say nothing. A live reproduction after a pair's confirm must take the pair's cut too. `sendInFlight` must also stop dropping the cut from an unflagged confirm, and so must the
re-run after a kept-refusal drift.
- Cost in a run: no extra request, and fewer tests run. Cost to build: small, in the backend only, plus tests for each confirm path.
- Condition: on a build without al-runner 10618714b an unflagged cut only hides the rows of tests that still run, so a hidden refusal or hang would
  go unseen (why PR-102 drops it). It may go out unflagged only where the gate recorded that excluded tests do not run. The new fact
  prints that; it would have to be a recorded reading.
- **It does not close the direction for good.** It catches a cut that breaks the test with no mutant active. A change that appears only under the mutant still
  passes the confirm and reproduces.

**Option 2: the kill's confirm and reproduction both run UNCUT.** The kill counts only if the killing test passes uncut under NONE and fails uncut under the
mutant. That is the baseline's own condition, so it closes the direction whatever al-runner does, with the two exceptions below.
- Cost in a run: the codeunit's tail runs twice more per kill (T1 had 6,329 reproduced kills), because a pair cuts both entries today. PR-102's saving is lost on both.
- Exception 1: a codeunit with a baseline refusal the daemon does not keep. An uncut run would close the daemon each time, so those kills keep the cut.
- Exception 2: a kill measured alone. It is confirmed and reproduced alone.
- d1k measures the mutant half per kill. The NONE half is the uncut baseline of the same codeunit, which the harness also times.

Recommendation: decide after d1k. With zero findings and the gate fact in place, option 1 is the cheap extra guard. Option 2 is worth its price only if
d1k or d1 finds something. Neither option touches the false-survivor direction.

## Slot time (estimates, not measured)
| Arm | Basis | Estimate |
|---|---|---|
| (a) | 18 requests; PR-741's took 3 to 9 s each | 5 min |
| d1 and d1k | about 510 pairs, two versions; T1 averaged 0.74 lane-seconds per mutant entry, plus daemon restarts | 20 to 30 min |
| (b) | about 2 baseline passes of the partner project's tests | 15 min |
| d2 | about 3,300 pairs, two versions, 8 lanes, plus building the instrumented app | 60 to 90 min |

Order: (a), d1 with d1k, (b), d2. Each stops the next if it finds something.

## Changes from r1
F1: the pass-to-fail row is a false kill, not "caught"; kills are sampled (d1k); the fail-to-refused row added. F2: tests that run alone are named out of scope
and counted. F3: the daemon rules, and differences that do not repeat are kept. F4: an excluded test must have no row, and one tail cut keeps the
refused test. F5: the install codeunit, read-only `C`, counters in a global, the BC version. F6: no required status. F7: the third comment, and the `through`
strip. F8: the wording of the counts and rates.

## Changes from the review of r2 (r3)
R1: `A` and `E` have a required status, so a dead fixture cannot read `matches`. R2: no commit in `A`. R3: the confirm paths are stated as a rule. R4: kills measured
alone are out of d1k, the cut version must show the stored fail, and any uncut row but a fail is a finding; refused-to-fail added to the table. R5: `DRan`. R6: option 1
must save the kill's cut. R7: option 2 costs two uncut runs, and alone kills are an exception.
