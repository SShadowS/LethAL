# al-runner v3: code that runs before a codeunit's first test (PR-886)

Status: draft for review. The R id is the one lethal-code files for this finding (R1431 if still free); check it before the merge.

## The fault

al-runner logs in once per codeunit request, runs the test codeunit's `OnRun`, then its tests. The lines of the login and of `OnRun`
are reported under the FIRST test of the request. LethAL runs a mutant only against the tests whose baseline hit it, so it runs a
login or `OnRun` mutant against the first test alone. When a later test checks what that code did, the mutant reads `survived`, wrongly.

Measured (`/coord/handoff/PR-882/onrun/run-1`, `/coord/handoff/PR-886/run-1`): triggers placed by `line` and procedures placed by
`exact`, for `OnRun` and for login. With the checking test first, the same `OnRun` mutants are killed.

## The rule

**When the first test of a baseline request hit a line, every green test of the same codeunit in the same request covers it.**

- **Request, not source order.** A test that ran alone logged in by itself, so its own coverage already has those lines. It gets
  nothing from another request, and gives nothing to one.
- **First** is the first row of the codeunit in the request that has a per-test coverage entry.
- **The first test's result does not matter** (the orchestrator's addition, 2026-12-15). A refused or failed first test that kept its
  coverage (R609, R1428) gives its lines to the codeunit's green tests too.
- **The rule only adds tests.** A mutant's covering tests are the union of what it has today and what the rule adds. A mutant that
  runs every green test today (`all-green`) keeps them all.
- **Only al-runner v3 sets the mark.** The BC backends run one method per `RunTests`, with coverage on around it (read in the code, not run).

Over-running is the price. The lines of the first test's own body also go to the other tests, because al-runner does not say which
lines came before the test. On DO: 8,580 mutants get more tests, about 21 to 30 minutes on 6 lanes
(`/coord/handoff/PR-886/NEXT.md`). On DO the addition for a first test that is not green adds nothing: one codeunit has such a first
test, and that codeunit has no green test.

## The design

1. **The mark.** `CoverageMap.startedWith?: string`: the method name of the first row of the request, set by the v3 backend on every
   other row of that codeunit in that request. The first row has none. It is stored with the baseline snapshot, so a resumed run has it.
   `SNAPSHOT_PAYLOAD_FORMAT` goes from 3 to 4: an older snapshot lacks the mark and would hide the fault, so it is not reused
   (one fresh baseline per batch on the first resume).
2. **One function** gives a row's coverage with its start: its own entries and naming gaps plus those of the row it names. A mark that
   names a row that is missing or has no coverage is an error, never "nothing was added".
3. **Selection.** `select` splits twice: on the rows as they are, then on the rows with their start. Covered is the union. A mutant the first
   split covers keeps its attribution; one that only the second split covers takes the second's.
4. **The other index builders** get the same: the resume drift check's split of the earlier baseline, and `verify`'s reach.
5. **Reach.** `baselineReachOf` adds the first row's line hits to the other rows of its request. Without it, an added test reads
   "never reached the mutant", and the reach prune could skip it.
6. **Order.** Added tests run after the tests that hit the line themselves, so an existing kill keeps its killing test where the
   backend follows that order. `memberCountsByTest` stays on the rows as they are.
7. **The report.** Each mutant that got tests by this rule names them (`coveredByStart`), and the guide says: "the code ran before this
   codeunit's first test, or in it; al-runner does not say which, so this test was run as well".

## What is carried

A `survived` from an earlier run is carried only when that run's tests hold every covering test of this session (R646, R644), so a mutant
with added tests is run again. A `killed` stays right.

## What may move

- From `survived` to `killed`; from `no-coverage` or a coverage `error` to a tested verdict. Anything else is a BLOCK.
- The number of test runs and requests, in every v3 gate leg where a codeunit has two green tests or more. Each figure is written down here before the gate runs.
- No gate fixture has a test codeunit with code in `OnRun`, or app code at login. So no gate verdict should move, and the gates do not prove the fix.

## Proof

- Unit tests, each with a red check: same request; run alone; red first; refused first; `exact`, `line`, `object`; `all-green` kept; the reach; the
  order; a snapshot of format 3 not reused; a mark that names a missing row.
- Live on v3: the probe's `login-*`, `onrun-*` and `reads-second` variants. Every mutant that the checking test can see must be `killed`
  in both orders.
- `LETHAL` on DO: not before the next full run. 176 login mutants read `survived` in PR-780's run; that run says how many were wrong.

## Limits

- A first test stopped at the CPU limit has no coverage. If al-runner then reports the login lines under no other test, they stay unseen.
- A later test can also depend on what an earlier test of its codeunit did. That is not this rule (R1412 is the same question on BC).
