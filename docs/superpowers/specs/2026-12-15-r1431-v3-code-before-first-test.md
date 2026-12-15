# R1431: al-runner v3, code that runs before a codeunit's first test (PR-886)

Status: draft 3, after the first review (Opus, 2026-12-15: 11 findings, all taken in) and two probes.

## The fault

al-runner logs in once per codeunit request, runs the test codeunit's `OnRun`, then its tests. The lines of the login and of `OnRun`
are reported under the FIRST test of the request. LethAL runs a mutant only against the tests whose baseline hit it, so it runs a
login or `OnRun` mutant against the first test alone. When a later test checks what that code did, the mutant reads `survived`, wrongly.

Measured (`/coord/handoff/PR-882/onrun/run-1`, `/coord/handoff/PR-886/run-2`, edge-c45721d7d): triggers placed by `line` and procedures placed by
`exact`, for `OnRun` and for login. With the checking test first, every mutant is killed; with it second, every one reads `survived`.

## The rule

**When the first test of a baseline request hit a line, every green test of the same codeunit in the same request covers it.**

- **Request, not source order.** A test that ran alone logged in by itself, so its own coverage already has those lines. It gets
  nothing from another request, and gives nothing to one.
- **First** is the first row of the codeunit in the request, whatever its result. Its lines are called the codeunit's *start lines* below.
- **A refused or failed first test gives its lines too** (the orchestrator's addition, 2026-12-15).
- **A timed-out first test gives its lines too.** Measured one-shot (`/coord/handoff/PR-886/raw/out-1.txt`): al-runner lists the login lines under the first test
  whether it passes, fails, fails with the refusal text or stops at the CPU limit, and no line of the whole run is without a test. LethAL drops the last two.
- **An unknown start is never silent.** When the first row has no coverage entry at all, the codeunit's start is unknown. A warning names the codeunit. A survivor
  whose site is a start line of another codeunit carries a note that this codeunit may check it too. No case of this is known; a first test refused before
  it starts, and a timed-out first test in a daemon's answer, are not measured.
- **The rule only adds tests.** A mutant's covering tests are the union of today's and the added ones. `all-green` keeps every green test.
- **Only al-runner v3 has start lines.** The BC backends run one method per `RunTests`, with coverage on around it (read in the code, not run).

Over-running is the price. The lines of the first test's own body also go to the other tests, because al-runner does not say which
lines came before the test. On DO: 8,580 mutants get more tests, about 21 to 30 minutes on 6 lanes (`/coord/handoff/PR-886/NEXT.md`).

## The design

1. **Start lines are data of their own.** The backend reads them from the raw answer, also where `v3BaselineCoverage` drops the first
   row's coverage, and puts them on the codeunit's other rows as `CoverageMap.start`: the first test's name and its entries. **A row's own
   `entries` are never changed**: an empty answer stays empty (PR-882 counts them). One helper sets it, with a fixed key order, for both
   callers: the baseline path and the stored baseline's re-check, which compares maps as text.
2. **The snapshot** stores it. `SNAPSHOT_PAYLOAD_FORMAT` goes from 3 to 4, and `coverageDiff` compares it. The cost, once: every resume across this change
   runs a fresh baseline, on BC too; a resume across a BC restart carries no survivor; the drift check reads older runs as unknown.
3. **One helper makes the split**, for all three callers: the main split, the history candidates' split (without it, `--skip-known-survivors` would
   lend an old false `survived`), and the drift check's split. It splits on the own lines first (split 1), then on own and start lines (split 2).
   Split 2 gives only ADDED covering tests. Uncovered, line-uncovered, unplaceable, refused, the all-green count and every warning come from split 1, less what
   split 2 covers. `coverage-split` counts the merged result.
4. **Covered only through a first test that is not green.** The added tests run, and a kill counts. If none kills, the mutant reads what it
   reads today (`no-coverage` or `error`, with today's note), never `survived`: perhaps no test that passed ever ran its line.
5. **Reach says what is known.** For one test: its own lines hold the site, reached; only the start lines hold it, undecided; neither, not reached. So an added
   test is never listed in `reachedBy`, and the reach prune keeps its codeunit, because the prune needs a clear "not reached".
   A mutant covered by start lines only is not called proven to run (`executionProven`).
6. **Order.** In `orderCoveringTests`, a test that hit the line itself comes before an added one. That is the first key, before the kill ledger.
7. **The report** names the added tests per mutant (`coveredByStart`). The guide says: "the code ran before this codeunit's first test, or in it;
   al-runner does not say which, so this test was run as well". `confirm-merge` leaves them out when it asks whether BC ran every covering test.

`verify`'s reach needs no change: its filter is off for al-runner.

## What may move

| from | to | when |
|---|---|---|
| `survived` | `killed` | any |
| `no-coverage`, coverage `error` | `killed` | only through a first test that is red or refused |
| `survived` | `error`, `timeout-killed` | only when the test that decides it is in `coveredByStart` (refused or stopped under the mutant, or a test the cut made unstable) |

Anything else is a BLOCK. The number of test runs and requests moves in every v3 leg where a codeunit has two green tests or more.
Before the gate runs, each leg is scanned per mutant from its stored report, and the expected figures are written here.

No gate fixture has code in a test codeunit's `OnRun`, or app code at login. That alone does not prove that no gate verdict moves: the first test's body lines spread too,
and a later test can fail on what the first test left behind under the mutant. The scan names each mutant that can move.

## Proof

- Unit tests, each with a red check: same request; run alone; first test red, refused, timed out; `exact`, `line`, `object`; `all-green` kept; a history candidate not lent;
  design 4 with a kill and without; reach undecided; the order against the ledger; a format 3 snapshot not reused; a stored baseline that passes its re-check.
- Live on v3: the probe's login, `OnRun` and trigger variants. Every mutant that the checking test can see is `killed` in both orders.
- **Leg C pins what this rests on:** `OnRun` lines and login lines are under the codeunit's first test and no other, also when that test stops at the CPU limit,
  one-shot and through the daemon. lethal-code adds the app (shared with PR-882).
- DO: the next full run. 176 login mutants read `survived` in PR-780's run; that run says how many were wrong. In PR-780 no tail test was unstable, so no
  `survived` to `error` is expected from the cut.

## Limits

- A later test can depend on what an earlier test of its codeunit did. That is not this rule (R1412 is the same question on BC), but the rule can now
  show such a kill. BC runs one method at a time and may not repeat it.
