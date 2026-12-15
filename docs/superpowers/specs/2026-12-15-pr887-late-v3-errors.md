# PR-887: a late al-runner v3 error must end with a report (R1432)

Written 2026-12-15 by lethal-preproc, on master 40cdbe34e. Rulings by the orchestrator, same day.

## The rule
One place: the catch in `runSession`. It applies when all of these hold:
- the backend is al-runner v3;
- a test run of THIS session decided a mutant (`killed`, `timeout-killed` or `survived`; not an error, a `no-coverage` or a carried verdict);
- the error is not a resume refusal (`ResumeBaselineDriftError`, `ResumeNoGreenBaselineError`), which keep their own handling.

Then the session latches unsafe with the error as the reason. The report is `quarantined`, the exit code is 3, and the run stays unfinished, so `--resume` can go on. In every other case the error leaves as before:
no report, exit code 1.

## Can the verdicts so far be trusted?
**Corrected the same day by PR-888 (R1433):** the first table asked only whether earlier answers had passed the same check. The question is now: may this error be the first sign that something changed since an earlier
batch, with nothing else comparing the two? If so, or if we are not sure, the answer is "unknown". Twelve errors moved from "stand" to "unknown". What the table says now:

| Answer | Errors | What the report says |
|---|---|---|
| **stand** | only errors about LethAL's own request or state: no baseline rows recorded for a codeunit, the request shape guards (echoes, stop groups), a setting without its build fact, a missing stop limit, a cached call made without coverage | the verdicts recorded before it stand |
| **doubtful** | files changed after the compile check, a test app that changed between two batches (`TestAppDriftedError`, R495), a dependency that was left out | the batch is invalidated (`batch-invalidated`, report and store, its baseline snapshot dropped), with the number of rows |
| **unknown** | a refused batch, a warm-up that disagrees with the baseline or is dirty, mixed hashes, two failed `run()` calls, a daemon that did not start, wrong seed, a test named twice, coverage join, a later batch's compile refusal or refused baseline, the one-shot fallback, a missing dependency, a test app error (each may be the first sign of a change on the machine that no file check covers), and everything else, so also a new error type or a new refusal code | they are kept, but LethAL cannot say whether the last ones are sound |

**Which batches a doubtful error takes back:** the current one. While that has no verdict of its own yet, also every batch back to the last one that has: the last requests before the error were that batch's.

**A refusal met by a live call** reaches the session as text, in "two failed `run()` calls". The backend keeps every such error itself (`sessionRefusals`; two lanes can each meet one), and all are judged.

**Two places that hid a doubtful error** now stop the session by name: a "dependency left out" line beside a failed request, and changed files found when a kill pair is sent (it was an `al-runner-v3-pair-skipped` warning).

**Nested sessions** (the withheld-kill and the shaped-survivor recheck) use the same `runSession`. One that ends `quarantined` is a failed recheck, as before: its rows never reach the main report.

A doubtful batch is also taken back when the run rejects, because `--resume` reads the same store.

**Several lanes:** the worst answer of all lanes' errors decides. `ParallelStopError` now carries the other lanes' errors, not only their text. After a planned stop, where the queue threw only the first lane's error,
several errors are thrown together.

**PR-885's `stopUntrusted` is removed.** The catch covers mixed hashes, with the sentence on trust in the reason. One change follows: mixed hashes BEFORE the first verdict reject with exit code 1, where PR-885 gave a
`quarantined` report without verdicts. That is the ruling on errors before a verdict.

**The reader's side:** the reason begins with `al-runner-v3-late-error:`, and `lethal explain` gives it a meaning of its own, not the recovery steps for a BC server.

**The log:** the error with its type, message, stack and causes goes to stderr as `al-runner-v3-late-error`, before the store is written.

## Pre-commitment
No verdict, count or warning of a run without such an error changes. No gate figure moves: no gate leg ends on one. No event type, report field or schema changes.

## Tests, and what makes each red
1. Each judged error gives its answer; a new type and a new code are `unknown`. Red: let the default be `stand`.
2. Several lanes: the worst decides, whichever came first. Red: read only the stop's own cause.
3. After a planned stop no lane's error is dropped. Red: throw the first one only.
4. Through a session, one lane and two, an error nobody judged: report, reason, sentence, exit code 3, verdicts in report and store, the run unfinished, the stack in the log. Red: let it reject.
5. Through a session, one lane and two, changed files: every row of the batch is an error, in report and store. Red: drop the store write, or the event.
6. The one-shot fallback after a verdict: a report, and the run is not abandoned. Red: abandon it.
7. Before any verdict each of them rejects, and the fallback still abandons the run. Red: drop the verdict condition.
8. A nested session that ended `quarantined` is a failed recheck. Red: drop the check in `v3NestedMethodRunner`.
9. Files changed in batch 1, before and after its first verdict: batch 0 is taken back, or stands and is carried by `--resume`. Red: take back the current batch only; never move the current batch.
10. `--resume` carries kept verdicts. With the only batch taken back it finds no run to continue, and no baseline snapshot is left. Red: keep the snapshot; drop the store write.
11. A live call's refusal is judged itself: one that is doubtful takes the batch back (since PR-888; two failed calls alone are "cannot say"). It is a guard only: the real backend stores refusals of an answer there, and none of those is doubtful today. Red: judge the caught error alone.
12. A dependency line beside a failed request, and changed files before a kill pair, stop the session by name. Red: skip the stderr read; drop the rethrow.

Then an Opus review, VERIFY, the v3 gate and CI.

## Not covered
BC servers; the narrow form of the invalidation; a second try after a failed daemon start. See R1432.
