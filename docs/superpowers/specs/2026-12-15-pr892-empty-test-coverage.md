# PR-892: a green test that ran no statement must not stop the run (R1434)

Written 2026-12-15 by lethal-preproc, version 2 (after an adversarial review), built on PR-886 (R1431). Rulings by the orchestrator, same day.
Evidence: `probe.out` to `probe7.out` and `nodes.ts` in `/coord/handoff/PR-892/`, `/coord/handoff/PR-886/raw2/`, all on al-runner edge-c45721d7d.

## The problem
al-runner's per-test coverage (`perTestCoverage`) has one entry per test. It leaves the entry out when no statement at all ran in the test's window, which goes from the end of the test before it to its own end. Statements of dependency
apps count for that, though they are not listed. LethAL stops the whole session when a green test has no entry, because a lost answer must not read as "covered nothing". So one green test with an empty body, not first in its codeunit,
ends every run of a project whose test app does not depend on Permissions Mock or Tests-TestLibraries (their code runs before each test).

## What is measured
0. **Corrected 2026-12-15, before the first push:** point 1 said "always". It holds where some code runs before the test or in it. In an app without `application` in app.json, without login code and without `OnRun`, an empty FIRST
   test has no entry either (`probe8.out`, leg C's own apps, run live). All apps of the probes below had `application`, and that line alone makes the difference: the same app has the entry with it and none without it
   (`probe9.out`). That Microsoft's login code is what runs there is likely, not shown. Point 5 was measured with `application` too.
1. The first row of a codeunit in a request has an entry, whatever the test is: green with a body, empty, refused while it ran, refused before it started. The login's and the `OnRun`'s lines stand in it. Whole codeunits, a batch, one test
   alone (fresh daemon, after whole codeunits, one-shot).
2. A later row has no entry when its body holds no statement: nothing, comments, a nested `begin end`, a lone `;`, an `#if` that is off. `exit;` gives an entry.
3. The answer's `coverage` list holds each statement's hits over all reported tests, as real counts. They equalled the sums over the entries in every answer, also with failed, refused and CPU-stopped tests beside empty ones.
4. **Hidden tests.** With a filter that picks several tests and without `runSelectedOnly`, al-runner also runs the codeunit's other tests and reports no row for them. Their lines, the login's too, stand in no entry and not in the totals.
5. Codeunit isolation (what method isolation sends), `probe6.out` and `probe7.out`: EVERY row has an entry, an empty test's too, first or later, after a passing or a refused one, alone or in a whole codeunit; the sums agree. So nothing is
   missing there. LethAL sends this isolation only for one test alone, which is a first row: a missing entry stays a refusal in that mode.

## The rule
A green row without an entry reads as "ran nothing" only when ALL of these hold. Anything else stays the refusal.
- **The answer is readable and whole.** Exactly ZERO entries have the row's name (two are a doubled answer, not a missing one). Every entry names exactly one row of the answer, and no name stands twice. Else the lost lines may stand in an
  entry that no row reads, and the sums still agree.
- **Not the first row** of its codeunit in the answer. Its entry would also hold the login's and `OnRun`'s lines, and only al-runner's own sums would say that there were none. So an empty first test still stops the run
  when it has no entry (point 0). Left so by a ruling of the orchestrator: such a project is rare, the error names the test, and `exit;` in it works. To do when a real project meets it.
- **Proof 1, the source.** The test's body holds no statement, see below.
- **Proof 2, the answer's own sums.** For every file and line, by the exact strings of the answer, the hits in `coverage` equal the sum of the hits in all entries. One line that differs, in either direction, refuses every missing entry of
  that answer. The list must hold at least one statement: al-runner lists unhit ones too, so an empty list is no proof (0 = 0).

Then the missing entry is read as an EMPTY entry, and everything after that is as for any row (`startedBy`, the copied start lines when discovery does not list the first test). The row gets a real `coverage` with no lines, never an absent
one: PR-882 reads an absent one as "not known". Several missing entries: each needs proof 1.

### Proof 1
The ref comes from `suitePerCodeunit`; a row without a ref, `file` or `line`, or with two refs (two files declare the test), is not proven. `bodyUnproven` (`al-runner-v3-empty-test.ts`) parses the text of `<test dir>/<ref.file>` and gives no reason only when:
- the file parses without an error;
- over every declaration of that codeunit id in the file (one per `#if` arm is possible), exactly one procedure has the name (unquoted, case-insensitive; split headers count as procedures), and its name stands on `line`;
- the node is a plain `procedure` with exactly one `code_block` as its body. No body found is NOT an empty body;
- that body holds only these nodes, at any depth: `begin_keyword`, `end_keyword`, `code_block`, `statement_block`, `empty_statement`, `;`, `comment`, `multiline_comment`, `pragma`, `preproc_region`, `preproc_endregion`. An allowlist, so a
  node nobody thought of is not proven. `#if` is not in it.

After the read, `checkBound(lane)` runs before the result is used: the bytes on disk must still be the bytes al-runner ran. This happens only for a missing entry.

### The refusal's text
The test's name; which condition failed, each with its own words (coverage unreadable; two entries; an entry that fits no row; the codeunit's first test, for which LethAL has no proof; the body holds a statement; the body could not be read,
and why; the sums, with the first line that differs); that LethAL cannot tell a lost answer from a test that ran nothing. Only when the body holds no statement AND the reason is the sums or the first-row rule does it name the way
out: put one statement in it, `exit;` is enough. With any other reason the answer itself is at fault, and a statement would not help. It never names `--exclude-test`, which v3 refuses (R745).

## Where
- **Proof 2 is taken on the RAW answer,** in `decodeV3Coverage`, before a batch is split: `decodeBatchAnswer` rebuilds each codeunit's `coverage` from its entries, so afterwards the sums always agree. The `doc` of `V3CoverageRead` gets a
  REQUIRED field `sums: "agree" | { readonly differs: string }`. Required, so the compiler finds every place that builds one (`decodeV3Coverage`, `keptCoverage`, `decodeBatchAnswer`, the tests' own), and none can forget it.
- **The conditions sit in `baselineCoverageOf`,** the one reader for a live baseline and for a stored one's re-check. It becomes async; it waits only when an entry is missing.
- **Cost, measured:** one sum per decoded answer that asked for coverage: 3 to 6 ms on a stored 40 MB answer with 1,261 entries, beside 42 to 50 ms for reading its JSON (`sum-time.ts`). So it is done for every answer.
- That a first row without an entry leaves the codeunit's start unknown, with the warning, came with PR-886 and stays.

## Every request whose coverage the baseline reads
| Request | What it sends | Why no test is hidden |
|---|---|---|
| one codeunit, daemon (also the re-check's sampled codeunits) | `test: "Codeunit<id>."` | the whole codeunit is picked |
| a batch of codeunits, daemon | `excludeTests` with whole codeunits only (`Codeunit<id>.`) | the others are left out whole |
| one test, daemon (`--isolate-tests`, method isolation) | `test: "Codeunit<id>.<method>"` with `runSelectedOnly`; tests whose name begins with this name go in `excludeTests` | al-runner runs the picked tests only |
| one codeunit, one-shot (also the speculative baseline, the cross-check and the too-slow answers that replace the daemon's) | `--codeunit <id>` | the whole codeunit is picked |
| one test, one-shot (`fillIsolatedRun`) | `--test-exact` with `--run-selected-only` | al-runner runs the picked test only |

In the one-test daemon request, a longer name that discovery does not list also runs, and it has a row, perhaps the first. The rule covers that. The mutant phase's coverage window (a plain codeunit with left-out tests, no `runSelectedOnly`)
CAN hide tests. It is compared with an entry and never goes through `baselineCoverageOf`. A test that runs alone after a stop is a mutant-phase call too.

## Every place that compares coverage answers
**The empty entry is never written into an answer.** It exists only inside `baselineCoverageOf`, while a row is read. Each kept answer stays as al-runner sent it, so "none" meets "none" wherever two answers are compared:
| Place | What it compares | An accepted row there |
|---|---|---|
| cross-check of the daemon by a one-shot, and the re-check's sampled codeunits (`compareBaselineAnswers`) | two raw answers, entry by entry | no entry in both: equal. An entry on one side only is a difference, as today |
| stored baseline against a fresh answer (`baselineCoverageText`) | two READ rows | both read by the same rule: an empty map in both. If the fresh entry is missing without the proofs, it reads "unavailable", a difference |
| mutant phase, the coverage window | rows only (`rowsClass`), never entries | nothing to compare |
| mutant phase, the Sleep rule after a window or a one-shot (`sleepPassRefusal`) | nothing, but a pass without an entry is refused | the mutant gets an `error` that names it, never `survived`. Left so: it is the safe side. The rule is off on every build whose pin and probe read `sleep-is-noop` gone, and several lanes refuse any other build |

## What this does not close
- **Proof 2 trusts al-runner's counting.** At c45721d7d, and read only there, the totals and the entries are made from the same per-test counts (`totals` and `json` in `crates/alrunner-cli/src/coverage.rs`). So a case where the totals hold a
  hit that no entry shows cannot be made, and none is pinned in leg C. Proof 2 catches an entry lost after that point, in al-runner's output or in LethAL's reading. If an update computes the totals from the listed entries, the sums always
  agree, and proof 1 and the first-row rule are what is left.
- A statement al-runner never counted, or of a hidden test, is in neither list.

## Pre-commitment
No verdict, count, covering set or warning of a run that finishes today changes: every green row without an entry stops the run today. No schema, event, report field or snapshot format changes.
One exception, on a resume only: the stored baseline's re-check no longer reads the coverage of a row that the session does not measure, so a scope warning or a join error that only such a row gave is gone there.

The full v3 gate, written before its run:
- **Leg C:** 59 facts, not 58. The new one, `coverage-empty-test-entry` (invented ids 50930-50934), reads `matches`. The three older coverage facts now also check the sums, and still read `matches`.
  **Changed after `probe8.out`, before any gate run:** the new fact first wanted an entry for the empty first test and read `diverged`; the three older ones read `matches`. Now the new fact wants none there, as measured. The login
  fact gets a fifth first test, with an empty body (codeunit 50915; the others move up by one, the left-out one is 50920). Predicted: it has an entry with the login's line, as `probe2.out` measured in an app with `application`.
- **Leg SR, session `SR-first`:** its test codeunit gets a third test, `C_RunsNothing`, with an empty body (amendment 5 of `2026-11-29-pr537-shaped-survivor-recheck.md`). The same 4 mutants, killed by the same test in the main pass.
  `coveredByStart`, and so `coveringTests`, of each gains `Shaped Pair Tests.C_RunsNothing`, because an empty test is a later test too. Its baseline now goes through a daemon; what that can move is in amendment 5. No warning more. With the rule reverted the session stops at baseline.
- **Every other leg:** nothing moves, `coveringTests` included. No fixture of theirs changes, and none has a green row without an entry, or it would stop today.

## Tests, and what makes each red
Every refusal test matches its own reason's words, so "always throw" cannot pass it.
1. Empty body, later row, sums agree: a verdict with an empty, present `coverage` and `startedBy`. Also where discovery does not list the first test: the copied start lines are there and no warning comes. Red: throw always; hand-build the result.
2. A body with a statement: refused. Red: drop proof 1.
3. One line over in the totals, and one under: refused, every missing entry of the answer. An answer with an empty `coverage` list: refused. Red: drop proof 2; compare in one direction; accept 0 = 0.
4. On the one-codeunit path: two entries with the name; an entry that fits no row (another case). Both refused. Red: treat "not exactly one" as missing; drop the row check.
5. The first row of a codeunit, empty body, sums agree: refused, also for the second codeunit of a batch. Red: drop the first-row rule; take the request's first row instead of the codeunit's.
6. `bodyUnproven`: each body of `nodes.ts`; no body; a split header; two procedures with the name; the codeunit id in two arms, one empty and one not; another line; a parse error; a missing file. Red: accept an unknown node; take the
   first codeunit with the id; accept "no body".
7. A batch where another codeunit's total is one over: refused. The same through `keptCoverage`. Red: take the sums after the split.
8. The test file changed after the baseline's answer: the session stops as for changed files. Red: drop `checkBound`.
9. Every baseline request of the table, from the recorded requests of the fake daemon and the one-shot: it has the form in the table. Red: drop `runSelectedOnly` for a lone test; put one test's name in a batch's `excludeTests`.
10. An accepted row through a stored baseline's re-check, and through the cross-check with a one-shot: no difference. The same with the fresh entry missing and one line over: a difference. An entry on one side only: a difference.
    Red: accept only on the live path; write the empty entry into the kept answer.
    With the Sleep rule on, a mutant's pass without an entry stays an `error`: this task does not touch `sleepPassRefusal`, and the test "T32 case 1" already holds it.
11. Leg C pins the facts the rule rests on: an empty later row has no entry; an empty first row has one with login code and none where nothing runs before it; the sums agree. An al-runner update that moves one fails the gate.
12. Live: SR-first's app has neither Permissions Mock nor Tests-TestLibraries, and the leg reads the daemon's raw answers (`judgeEmptyTestAnswers`): the entry must be absent, else the case proves nothing. That a body with only `exit;`
    has an entry is in leg C's fact.

Then red checks, VERIFY, the full v3 gate and CI. The guide, R1434 and the changelog change with it.
