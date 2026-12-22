# PR-884: stop the echo drop from throwing whole requests away (R1429)

Status: choice and pre-commitment (lethal-preproc, 2026-12-14), before the build. Builds on PR-679 and PR-680. Evidence: `/coord/handoff/PR-780/requests-sent-twice.md`
(the finding), `/coord/handoff/PR-884/price.ts` and `price.out` (the prices).

## The problem
- An *echo* is an extra one-test entry per mutant group. It proves that the group read its own mutant.
- The echo drop sends mutant requests without echoes, where a measured fact allows it.
- A *kept refusal* is a test al-runner refuses to run, after which LethAL keeps the daemon. No fact measured an entry that runs after one in the same request.
- So an answer with a kept refusal before its last entry is thrown away, and the same groups are sent again with echoes (the `kept` fallback).
- On the full partner-project run of 2026-12-14 that was 270 requests by the stored events (the log counts 269: 259 kept, 9 batch, 1 cut), 35,095 entries and 16,019 s, 20 % of live and prefetch time. The drop saved 19,923 entries.

## The options, priced on that run

| | Throw-aways avoided | Echoes still saved | New trust |
|---|---|---|---|
| **a. Echoes from the start where a kept refusal is expected** | up to 223 of 270; 32,385 entries, 15,133 s | nearly all 19,923 (see below) | none |
| b. Keep the answer up to the kept refusal, send the rest again | part of each; the share is not in the events | all | that a cut answer's first part stands without its echoes |
| c. Measure an entry after a kept refusal, then never send twice | all | all | a new fact, for every kind of kept refusal |
| d. The drop off by default | all | none | none |

**Choice: a.** It only asks for more echoes, so it trusts nothing new. b and c can follow if what is left is worth it: at least 47 requests and 886 s on this run (a lower bound, because the
223 avoided is an upper one). The next full run gives the real figure.

**Why a keeps nearly all of the saving.** A request that went out without echoes and stood had no kept refusal before its last entry. If the rule had expected one, the baseline-refused test
would have run there, and it would have been refused again, unless the mutant changed that. Such a request is in the thrown-away group already.

**What the price does not show.**
- The events name a request's codeunits, not its mutants. So 223 is an upper bound: some of these requests may hold a codeunit whose refused test was cut off, and met their refusal only under
  the mutant. The rule below is sharper than the count: it asks whether the refused test really runs. Over all mutants that is so for 12,666 of 122,240 entries (10.4 %).
- The code did not try this before. It keeps echoes on a daemon that already holds a kept refusal (`echoKeptKeptRefusal`), which is known only after the first answer.

## The rule
In `sendInFlight`, where a mutant request may drop its echoes, one more reason to keep them. Some entry **before the last one**:
- is an ordinary codeunit entry (not an echo, not a one-test call), and
- would run a test whose BASELINE row is a kept refusal: the row is in the codeunit's baseline rows, `isKeptRefusalRow` accepts it, and the entry's own `excludeTests` does not leave it out
  (`effectiveExclusion`, the same prefix rule al-runner uses).

Then the request keeps its echoes and is counted as `echoKeptExpected`. The entries are read as they would be sent without echoes, so "before the last one" means the same as in the fallback. The check
comes after the existing reasons, so their counts do not move. The fallback itself stays as it is, for refusals that appear only under a mutant.

## The figures (step 1 of the task)
A request `uncount` takes back gets its own counters: `discardedRequests`, `discardedEntries`, `discardedMs`. They cover every discard: the echo fallbacks, the scan gap and the drift re-run.
The end line prints them directly after "entries sent".

## Pre-commitment
- **Verdicts, killing tests, covering tests and killer texts: no change anywhere.** Any difference is a BLOCK.
- **v3 gate:** entry counts may move only in a leg that drops echoes and has a kept baseline refusal before a request's last entry. There `echoFallbacksKept` falls and `echoKeptExpected` rises by
  at least as much. (Corrected in review, before the gate: not "by as much". A request whose mutant stops the refusal, or that times out before it, also counts as `echoKeptExpected`.) The pinned counter shapes (the lane trace and the gate's list of counters) gain the four new names.
- **The next full partner-project run with the drop on:** `kept` re-sends fall from 259 to below 60, and the discarded entries from about 34,000 to below 6,000. If not, the rule missed its cause, and R1429 stays open.

## Tests, each with its red check
1. A request with a kept baseline refusal in a non-last entry goes out once, with echoes, and counts `echoKeptExpected`. Red: remove the new reason.
2. The refused test is cut off by the entry's `excludeTests`: the echoes are dropped. Red: ignore `excludeTests`.
3. The refusal is in the last entry only: the echoes are dropped. Red: look at all entries.
4. A test that plainly failed at baseline: the new reason does not fire. Red: accept any row that is not a pass. (First written for a refusal that is not kept. The baseline cut, PR-250, normally leaves
   such a test out of mutant entries already, so the rule does not meet it.)
5. A refusal only under the mutant still takes the fallback, and the three discard counters hold that send. Red: leave the counters out of `uncount`.
6. A request that kept its echoes and is sent again for another reason (a scan gap) counts `echoKeptExpected` once. Red: leave it out of `uncount`'s list.

## Review
No spec-adversary: the choice asks for more echoes and trusts nothing new (the orchestrator's rule in the task). An Opus review of the code before the gates.
