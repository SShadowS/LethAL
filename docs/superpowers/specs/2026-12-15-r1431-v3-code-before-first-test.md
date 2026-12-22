# R1431: al-runner v3, code that runs before a codeunit's first test (PR-886)

Status: draft 6, built. Two Opus reviews of the design (2026-12-15: 11 findings, then 6), the code review, the review of the gate legs and PR-892's probes are taken in.
Draft 5 read a missing entry of the first test as an empty start. The probes refute that, so it is unknown again.

## The fault

al-runner logs in once per codeunit request, runs the test codeunit's `OnRun`, then its tests. The lines of the login and of `OnRun`
are reported under the FIRST test of the request. LethAL runs a mutant only against the tests whose baseline hit it, so it runs a
login or `OnRun` mutant against the first test alone. When a later test checks what that code did, the mutant reads `survived`, wrongly.

Measured (`/coord/handoff/PR-882/onrun/run-1`, `/coord/handoff/PR-886/run-2`, edge-c45721d7d): triggers placed by `line` and procedures placed by
`exact`, for `OnRun` and for login. With the checking test first, every mutant that only this code runs is killed; with it second, every one reads `survived`.

## The rule

**A mutant that a green test covers today is also run against every green test whose request started with a test that hit it.**

- **Request, not source order.** A test that ran alone logged in by itself, so its own coverage already has those lines. It gets
  nothing from another request, and gives nothing to one.
- **First** is the first row of the codeunit in the request, whatever its result: green, red, refused or timed out. Its lines are the codeunit's *start lines* below.
  Measured one-shot (`/coord/handoff/PR-886/raw/out-1.txt`): al-runner lists the login lines under the first test whether it passes, fails, fails with the
  refusal text or stops at the CPU limit, and no line of the whole run is without a test. LethAL drops the last two today.
- **The rule only adds tests, and only to a mutant that is covered today.** `all-green` keeps every green test.
- **A mutant that only a red, refused or timed-out first test hit stays as it is** (`no-coverage` or `error`, with today's note). See "Left out".
  A first test refused before it starts still has its own entry, with the login and `OnRun` lines in it, one-shot
  (`/coord/handoff/PR-886/raw2/out-2.txt`) and through the daemon (`/coord/handoff/PR-886/raw2/daemon.log`).
- **An entry that gives LethAL an empty map is a known, empty start:** the test ran lines, but none in the app under test.
- **No entry for the first row is an unknown start.** A missing one can be a lost answer, with the login's and `OnRun`'s lines in it. **Corrected 2026-12-15 (PR-892):** this point first said that al-runner gives the first
  test an entry in every measured case. It does not when nothing at all ran before the test or in it. Measured:
  - an empty body: an entry without a file in apps with `application` in app.json (`/coord/handoff/PR-892/rule.md`), NO entry in an app without it, without login code and without `OnRun` (`/coord/handoff/PR-892/probe8.out`);
  - a refused test, in a whole codeunit, in a batch and alone: an entry (`/coord/handoff/PR-892/probe5.out`);
  - a test refused before it starts: an entry too (`/coord/handoff/PR-886/raw2/out-2.txt`, `raw2/daemon.log`).
- **An unknown start is never silent.** When the first row has no entry, when two entries have its name, or when the answer's coverage is unavailable, a warning names the
  codeunit. No case of this is known for a first test that is not green. A green row with no entry stops the session, as before.
- **Only al-runner v3 has start lines.** The BC backends run one method per `RunTests`, with coverage on around it (read in the code, not run).

Over-running is the price. The lines of the first test's own body also go to the other tests, because al-runner does not say which
lines came before the test. On a partner project: 8,580 mutants get more tests, about 21 to 30 minutes on 6 lanes (`/coord/handoff/PR-886/NEXT.md`).

## Left out: a verdict for a mutant that only a first test that is not green hit

The orchestrator asked for it if it is small. It is not, and it wins nothing on a partner project (one codeunit has such a first test, and no green test).
- The later green tests may never run the mutated line: it can be in the first test's own body. `survived` would then be false, so the run would have to keep
  today's verdict when nothing kills, and an `error` when an added test errors.
- That needs a fallback verdict handed from `select` to the mutant loop, and new rules in the resume, the history lend and the drift check. Without those, a
  resume would carry an old `survived` where a fresh run says `no-coverage` (second review, N1).
- Today's answer is honest: `no-coverage` or `error`, naming the test. A false `survived` is what this change is for.

## The design

1. **Start lines are data of their own. A row's own `entries` are never changed**: an empty answer stays empty (PR-882 counts them).
   - Every other row of the codeunit in the request names its first row: `CoverageMap.startedBy`, a method name.
   - The first row's lines are its own coverage. Where `v3BaselineCoverage` drops that (a timeout, the refusal text), the backend keeps it beside the verdict as
     `startCoverage`, naming gaps included. A first row with no entry gets no `startCoverage`. Nothing else reads that field.
   - A first row that the session does not measure (al-runner ran a test that discovery does not list) gets no baseline row. Then each later row of the codeunit
     keeps a copy of its lines as its own `startCoverage`, and that copy is read first. Only such codeunits store copies.
   - So each other codeunit's start is stored once. A copy on every row would add about 85 MB to PR-780's 48 MB.
   - One helper in the backend sets both, for the baseline path and for the stored baseline's re-check, which compares maps as text.
   - One helper in `selection.ts` reads them. Names are compared without case. A `startedBy` with no copy, whose row is missing or has neither coverage, is an unknown start: the warning, not a stop.
2. **The snapshot** stores both. `SNAPSHOT_PAYLOAD_FORMAT` goes from 3 to 4, and `coverageDiff` compares `startedBy`. The cost, once: every resume across this change
   runs a fresh baseline, on BC too; a resume across a BC restart carries no survivor; the drift check reads older runs as unknown.
3. **One helper makes the split**, for all three callers: the main split, the history candidates' split (without it, `--skip-known-survivors` would
   lend an old false `survived`), and the drift check's split. Split 1 is today's split. Split 2 is the same on rows that also hold their start lines, and it warns nothing.
   For a mutant that split 1 covers, the tests that only split 2 has are the added ones. Everything else (attribution, uncovered, unplaceable, refused, all-green, the counts) is split 1's.
4. **A naming gap in the start lines** makes split 2 fall back to the object, as a gap in a row does today, so it adds more tests, never fewer.
5. **Reach says what is known.** For the mutant: reached if any covering test's own lines hold the site; else undecided if any covering test's start lines do, or the start has a
   gap in that object or is unknown; else not reached. A test with no line evidence makes the whole mutant undecided, as today. So `reachedBy` never lists an added test for its start, and the reach
   prune keeps its codeunit, because the prune needs a clear "not reached".
   - `ReachNullCause` gets its own cause for this. `baselineHitOf` answers null, not false, for such a test.
   - `carriedReachOf` keeps a stored reach while a test it names covers now. With none left, it drops it when a covering test's start lines may hold the site,
     the same question a fresh run asks.
6. **Order.** In `orderCoveringTests`, a test that hit the line itself comes before an added one. That is the first key, before the kill ledger.
7. **The report** names the added tests per mutant (`coveredByStart`). The guide says: "the code ran before this codeunit's first test, or in it;
   al-runner does not say which, so this test was run as well". `confirm-merge` leaves them out when it asks whether BC ran every covering test.

`verify`'s reach needs no change: its filter is off for al-runner. Keeping a dropped row's entry runs the same strict join checks on it, so a path that LethAL does
not know can now stop a session there too. That is loud, so it is accepted.

## What may move

| from | to | when |
|---|---|---|
| `survived` | `killed` | any |
| `survived` | `error`, `timeout-killed` | only when the test that decides it is in `coveredByStart` (refused or stopped under the mutant, or a test the cut made unstable) |

Anything else is a BLOCK.

### The v3 gate, predicted before any run on this branch (2026-12-15)

From a control run of every leg but C on master 18d9cb95a (edge-c45721d7d, all PASS), scanned per mutant: `/coord/handoff/PR-886/base-legs`, `scan.py`, `scan.out`.

**No verdict and no killing test moves, in any leg.** A killed mutant keeps its killer, because its own covering tests are tried first. Six different survivors get extra tests. None of those
tests runs the mutated code (it would cover the mutant already), and that code keeps nothing after the first test:

| legs | survivor | covered by | added |
|---|---|---|---|
| L1 | `LayoutAlpha` line 5, conditional-boundary | `AlphaIsBig` | 2 tests |
| MO, MOE | `MultiPair` line 13, conditional-boundary | `ReachedBothWays` | 1 test |
| WR, WRE | `WrappedTop` line 8 (condition-true, conditional-boundary) and line 10 (return-value) | `GrowTop` | the codeunit's other green tests |
| T | `DataMain` line 22, condition-true | `BlankNoValidateFails` | the codeunit's other green tests |

**Mutants that get `coveredByStart`** (killed + survived): S1, S1E, its two worker runs, ED, DB, K and X's S1 run 3 + 0; L1 2 + 1; MO, MOE 5 + 1; N1, N1E, N1S 4 + 0; WR, WRE 4 + 3;
T 5 + 1; D1c 12 + 0; TC-on and TC-off 2 + 0; SR-first 4 + 0.
None in: ISO, DBI, DBI's worker runs and TC-alone (each test is its own request); D1 (no line coverage); Y-A, Y-B and DBM (one test per codeunit); RC and X (d) (the first tests run no mutant's
code); SR (its new first test runs none either).
*Corrected after the red run on f0d64abdc and before the next one.* The first version said "none" for SR, because the scan read SR's report after the recheck, where the second test was already in the list.
It also said 2 + 0 for TC-alone, and left ISO and DBI open. These counts are exact: `check_legs.py` compares every session's report with them and with the control, and any difference is a stop.

**Pinned serve counts do not move:** a mutant's tests of one codeunit go in one entry. Not pinned, may move: the tests left out of an entry, TC-on's cut entries (10, at most 12), durations.
**No new warning:** every first test in the fixtures has a coverage entry.

### Amendment 1 (2026-12-15): legs L1 and SR, before any live run of the changed legs

The full gate on f0d64abdc failed in L1 and SR (`/coord/handoff/PR-886/v3-gate.f0d64abdc-red.log`). No verdict and no killing test moved. Two pins were behind the fix:

- **L1** compares each row's full `coveringTests` with a table that was written before `coveredByStart`. The table stays as it is. The v3 leg now compares it without the tests that the row's own
  `coveredByStart` marks, and compares the marks with a list of their own, per row and exactly. Expected: 0/M0001, 0/M0002 and 0/M0003 (the three `LayoutAlpha` rows) have
  `Layout Tests.GrowAboveTen` and `Layout Tests.TwiceOfThree`; the other 8 rows have none. A marked test that the row does not list as covering fails too.
- **SR** expects its 4 mutants to survive the main pass, so that the recheck kills them. Its pair runs the setup in the codeunit's first test, so the fix kills them in the main pass. SR's app gets a
  first test that does not run the setup. The pair as it was becomes a second session of the leg, `SR-first`: its 4 mutants are killed by `B_ValueIsRight` in the main pass, with
  `coveredByStart` exactly `[Shaped Pair Tests.B_ValueIsRight]`, and the recheck has 0 targets. It holds this fix in the real al-runner.
  All figures and both sha256: `docs/superpowers/specs/2026-11-29-pr537-shaped-survivor-recheck.md`, amendment 3.

No frozen baseline file changes: they hold verdicts and killing tests, and none of those moves.

**Result** (2026-12-15, edge-c45721d7d, legs L1 and SR only, commit 8260f2c73): as predicted. Two red runs on a changed working tree: with `coveredByStart` switched off, L1 fails on the
three missing marks and SR-first on all 4 rows, while SR's first session still passes; with the recheck switched off, SR fails because its 4 mutants survive.

### Amendment 2 (2026-12-15): more pins for L1 and SR, before the next live run

From an independent review. No figure above moves.

- **L1:** a test that stands twice in a row's `coveringTests` fails.
- **SR and SR-first:** amendment 4 of `docs/superpowers/specs/2026-11-29-pr537-shaped-survivor-recheck.md`. SR's rows have no `coveredByStart`; SR-first's four mutants are pinned by place and
  operator, and its recheck by `baselineTests` 0; SR is judged before SR-first starts.

**Result** (2026-12-15, edge-c45721d7d, legs L1 and SR only, commit 12d56b5f9): as predicted.

## Proof

- Unit tests, each with a red check:
  - same request; run alone; `exact`, `line`, `object`; `all-green` kept;
  - first test red, refused and timed out, for a mutant that another green test covers, and for one that no green test covers (unchanged);
  - a first test with a naming gap; an unknown start warns;
  - a history candidate not lent; a resume where the first test turned red carries no more than today;
  - reach undecided for an added test, and still reached when the added test comes before the one that hit the line; the order against the ledger;
  - a format 3 snapshot not reused; a stored baseline that passes its re-check.
- Live on v3: the probe's login, `OnRun` and trigger variants. Every mutant that the checking test can see is `killed` in both orders.
  Done on e00abc607 with edge-c45721d7d (`/coord/handoff/PR-886/run-3.log`, `trigger-3.log`). With the checking test second, wrong survivors before and after: login 8 and 0, `OnRun` 6 and 0,
  trigger 5 and 0; with a refused first test 2 and 0. When no test checks the result, all 7 still read `survived`.
- **Leg C pins what this rests on:** `OnRun` lines and login lines are under the codeunit's first test and no other, for a first test that is green, red, refused or
  stopped at the CPU limit, one-shot and through the daemon. lethal-code adds it (shared with PR-882).
- A partner project: the next full run. 176 login mutants read `survived` in PR-780's run; that run says how many were wrong. In PR-780 no tail test was unstable, so no
  `survived` to `error` is expected from the cut.

## Limits

- A later test can depend on what an earlier test of its codeunit did. That is not this rule (R1412 is the same question on BC), but the rule can now
  show such a kill. BC runs one method at a time and may not repeat it.
