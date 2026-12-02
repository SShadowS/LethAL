# PR-600 (R1301): a warm kill whose replay or reproduction stops at the headroom cap goes to the alone re-run

Coord PR-600, lethal-bugs, 2026-12-02. Written before any gate run.

## The problem (R1301)
- **The setting:** on bcdev, a kill at group position k > 1 is confirmed by an unmutated warm replay of methods 1..k
  (R206), then reproduced under the mutant over the same prefix (R577).
- **What goes wrong:** when either call stops at the server's headroom cap before reaching the killer, the mutant
  ends `error` / `warm-confirmation-incomplete`. PR-81 holds that error while the walk looks for another kill, but the
  killer itself is never decided.
- **Measured:** 7 of PR-551's 37 BC error / v3 survived rows, and 5 of edocs-b3's 9 errors on master.

## The choice: R1301's option (a)
A capped replay or reproduction sends the killer to PR-538's alone re-run, exactly as an `unstable` replay does
today. The position-1 path decides it:
- the killer runs alone under the mutant;
- on a fail, its alone unmutated confirm and its alone reproduction both run, and a kill is scored only if the
  unmutated run passes and the failure repeats (R577);
- on a pass, the walk goes on.

**The owner's two rules:**
- **Never a false kill.** A kill comes only from the alone path's own cold confirmation and reproduction. A capped
  call is never read as a confirmation.
- **Never a silently empty confirmation.** The capped ending is held like R577's `kill-not-reproduced`. If no test
  kills the mutant afterwards, the mutant is that error, with a note saying the killer was run alone and did not kill
  there (`CAPPED_ALONE_NOTE`). It is never `survived`: a capped replay proved nothing, and that differs from
  `unstable`, where the replay proved the failure is not the mutant's.

**Rejected:**
- **(b), retry with only the prefix:** the capped call already held only the prefix, so a retry fits no better under
  the same load.
- **(c), size the replay's ceiling from the covering call:** the cap is the server's headroom, which LethAL does not
  set per call (R1296).

## Scope
- **Fail kills only,** at k > 1: both the replay cap and the reproduction cap. PR-538's alone queue relies on the op
  having stopped at the failure. That holds for a `fail`; the timeout branch is not changed.
- **Not re-queued:** while a held timeout is being replayed (`replaying`), or when the test has already been re-run
  alone for this mutant (`aloneRechecked`). Both are PR-538's own conditions.
- **The row:** it gets PR-538's `aloneRecheck` mark and the `alone-recheck-verdicts` caveat. No schema change.
- **The replay cache (PR-552):** unchanged. A capped replay was already marked `undecided` (PR-565) and is still
  never recorded. The `capped` flag rides on the same `undecidedError` call, so the pin in
  `pr552-warm-replay-cache.test.ts` holds.

## Tests (`pr81-held-error.test.ts`)
New describe "PR-600 (R1301)":
- capped replay, the killer kills alone: killed;
- capped reproduction, the killer kills alone: killed;
- capped replay, the killer passes alone and nothing else kills: error with the note, never survived;
- capped replay, the killer passes alone and a later test kills: killed by that test;
- no cap: a warm kill as before, with no alone run and no mark.

E17 changes on purpose. Its capped T2 now goes to the alone re-run and kills there, so T2 is the killer and T4 is
not reached. This is PR-538's "earliest killer stands".

After the Opus build review, two more checks:
- capped reproduction, the killer passes alone: error with the note;
- the stub records each cut it makes, and every cap test asserts the cut it expects.

**Red checks**, each restored afterwards:
- never queue a capped ending: 6 red (all five cap tests and E17), so the later-kill test now proves the alone run
  happened;
- drop the held capped ending: 2 red (the row goes `survived`);
- drop the queue for a capped reproduction: 2 red;
- queue every warm error, not only a capped one: 3 red (E5b, E15, E16).

## Gate prediction
- **`itest:bcdev`:** every figure unchanged. Its fixture's warm replays never reach the server's headroom cap (a
  handful of millisecond-scale methods per call), so the new branch never runs there. Any moved verdict, killer, note
  or call counter is a BLOCK.
- **`itest:lend`:** not run. Resume and lending are untouched.
