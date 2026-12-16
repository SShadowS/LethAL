# PR-847 (R1400): replay evidence is stored only when the batch passed a slowdown check

lethal-preproc, 2026-12-13, r3. Written before any code. Reviewed three times by the spec-adversary: r1 (3 BLOCK, 6 SHOULD-FIX), r2 (no BLOCK,
3 SHOULD-FIX) and the side file (no BLOCK, 2 SHOULD-FIX). r3 takes all of them.

## The defect
`batchClean` (`orchestrator.ts`, `scoreBatch`) reads `scope.slowdown?.triggered === undefined` as "the tier did not slow". That is also
true when the monitor read nothing, when a guard held a hot window back, and when there is no monitor. `reuseFlush` and `seedBatch` then
store replay evidence and the file qualification.

## The rule
Each batch is judged on **its own** readings, at its end. The monitor gets `beginBatch()` and `judgeBatch()`. First match wins:

| # | Condition | Answer |
|---|---|---|
| 1 | the monitor triggered, in this batch or before | slowed |
| 2 | an error was caught in the monitor during this batch | unknown: monitor error |
| 3 | the suspend log dropped more than 5% of this batch's (kept + dropped) readings, or it was there earlier in the run and is gone | unknown: suspend log |
| 4 | hot, in this batch or before: a block of 50 readings, or the batch's last 50, has a median of 2.5 (`TIER_SLOWDOWN_STOP`) or more; or a guard held a hot window back | unknown: hot, not confirmed |
| 5 | fewer than 50 readings were kept in this batch (`TIER_SLOWDOWN_MIN_ROWS`) | unknown: too few readings |
| 6 | otherwise | not slowed |

- **One effect.** Only `not-slowed` stores. Every other answer stores no new evidence for this batch, and leaves this batch's files out of the
  qualification. Earlier batches keep what they earned on their own readings.
- **No monitor is `unknown`.**
- **Per batch, because a session count hides a blind batch:** after 6,000 good readings, 300 dropped ones are under 5%.
- **Rows 1 and 4 stay for the rest of the run,** so every later batch is refused too.
- **Blocks are taken when the batch is judged,** from its own list: each 50 in order, and the last 50. So a slow tail is seen when the batch
  does not end on a multiple of 50. Fewer than 50 readings are never hot; they fall to row 5.
- **A reading counts when its ratio is in the batch's list,** never by `fed`, which also counts a reading whose store read threw.
- **The batch's counters and its list are new fields. No existing field is reset:** `fed` times the trigger's checks, and the skip counts feed
  `sleepDropWarning()` and `armingLine()`.
- **The trigger does not change.** The prune audit's own check of `triggered` also stays: an unknown state is no reason to skip an audit.

**Leaving files out needs new code.** The end of `runSession` qualifies every file of the run's shadow rows, and those rows carry no batch. So
`SeedingRun` gets a set of left-out files, filled from the refused batch's mutants, and the rows are filtered by it before `qualificationsOf`.
Paths are compared in the `/` spelling. A file never lies in two batches (`planArtifacts` splits only between files), so this is exact.
`seedBatch`'s run-wide flag stays for the other terms of `batchClean` and for a lineage that moved.

**Audit marks are not covered.** A passing audit of an existing entry renews its life (`markAudited`), also on a slow tier. It happens before the
batch's first mutant, so there is nothing to judge by yet. That is accepted: an audit compares outcomes and lines, not times, and the entry's
content came from a batch that passed this rule.

## What "not slowed" means, and what it does not
It means: no block of 50 readings, and not the last 50, had a median of 2.5 times its baseline or more.
- **Up to about 48 slow readings in a row can pass,** when they lie across two blocks.
- Healthy ratios are often 0.3 to 0.9, so a run at 0.56 can slow about 4 times before it reaches 2.5. It is stored.
- A tier that was already slow during the baseline reads about 1. It is stored.
- A baseline measured on a loaded host hides a slowdown in the same way. Refusing at 20% CPU pressure was tried and taken out: 33% of 2,058
  samples of server1's pressure log were at 20% or more.
- **A batch can be mostly unseen inside.** Tests with a baseline under 50 ms, or with none, give no reading. Sixty good readings early and
  hours without any would pass. On the five stored runs below, 93 to 97% of the passing rows gave a reading. The warning line prints the kept
  and the skipped counts, so this can be seen. No limit is set, because none is measured.
- A test against the run's own early speed was tried and does not separate: the healthy Subscribers run reaches 2.4 times its early speed,
  and the slowed E-Documents run (PR-646) 3.1.
- **Measured 2026-12-16 (R1450):** of 24 old sessions that were slow or started slow, 10 would pass this rule, 7 of them because they started
  slow (an approximation). So `not-slowed` does not show that a tier was fast. On bcdev, replay evidence is not turned on in our runs and not
  recommended to users until that can be shown.

## What it costs: healthy runs refused
Block medians of 28 healthy controls of PR-466 (`/coord/handoff/PR-466/slow.jsonl`), by the run's length:

| Length | Runs | Refused |
|---|---|---|
| under 50 blocks (2,500 readings) | 21 | 1 (PR-300) |
| 50 to 150 blocks | 4 | 0 |
| 150 blocks or more | 3 | **3** (PR-67 before and after, PR-68 full) |

- **A very long run is likely to be refused,** also on a healthy tier: one hot block is enough, and it has many more chances.
- PR-67 was refused in both its runs, so a refusal may follow the project. Whether a second run passes is not measured.
- The planned bc4 runs are about 122 blocks by bc6's figures (PR-613 Subscribers 123, PR-657 D1m 122).
- The five recent runs: Q1 0.56 and Subscribers 1.33 are stored. PR-646 2.82, D1 6.26 and D1m 11.03 are refused, as wanted.
- The limit is the trigger's own, not fitted here. If projects are refused again and again, the next step is smaller batches with row 4 judged per
  batch, with its own review (R1404, closed 2026-12-14: nobody will run such a seed). The 2.5 is not raised to fit these runs.

## Withheld evidence is kept, in a file that nothing lends from (orchestrator, 2026-12-13)
- When the answer is `unknown`, and every other term of `batchClean` holds, the queued entries go to a side file:
  `<evidence store>.withheld.run-<run id>-<time>.ndjson`. One file per run, so old ones can be deleted by hand and no two runs share one.
  `slowed`, and a batch that is unclean for another reason, write nothing.
- Each line holds a format number, the key parts, the payload, the run id, the batch, the reason, the counts and the block medians. A batch is
  written in one append. PR-657's entries were 27 to 206 KB each.
- **Why a side file and not a mark in the store:** a mark would need a new column, and each query that lends would have to honour it. No code
  opens the side file, and a copy of the store does not carry it (the gate's `copyEvidence` is a `VACUUM INTO` of the one database).
- **Why it is needed:** the run's results store keeps the timings, the test lists and the prune rows. It does not keep the reach lines of each
  replay, which are the evidence itself.
- **What it does not do:** no command takes such evidence back in. That would be its own task and review. An entry is also only worth something
  while the server keeps its generation, database and apps.
- **It cannot fail the run.** One catch surrounds building the lines and writing them, and the queue is cleared in any case. The normal
  `record()` path stays outside that catch, so its errors behave as today. With a `:memory:` store there is no side file.

## What the user sees
- The warning `replay-evidence-not-stored`, when evidence **or** a qualification is withheld by this rule, with the batch, its counts and the
  files left out. It is built after the side file is written, and says either "kept in <path>, N entries" or "NOT kept: <error>". It comes
  once per reason and outcome, so the side file's first use and a failed write are always said (code review, 2026-12-13). It does not
  blame the tier when another term of `batchClean` failed, or when reuse was already off.
- `armingLine()` ends with `could not judge: <reason>` in place of `not triggered` when any batch was unknown. Batches are judged only in a run
  with the reuse setting on, so other runs' lines do not change.

## The live gate `itest:bcdev-prune`
Its saved logs on `bc1` (`/coord/handoff/PR-671/prove/bc1/`) show one batch per leg, 100 readings in each SEED leg, 60 or more in every
leg, none under 50 ms, and a highest median of 0.96. So it still seeds. The minimum is not lowered for it. If it ever falls short, the gate
gets a longer seed. The new warning is not added to the gate's list of accepted ones.

## Tests
**The seam.** The fakes have far fewer than 50 readings. `tierSlowdownHost` (the existing test-only host) gets `minReadings`. It lowers row 5, and
row 4 then judges the last `minReadings`. The fakes also send real own times. At least one `runSession` test runs at the real 50.

**Existing tests that change:** the seeding helper in `pr671-acting-walk.test.ts` and the storing tests in `pr653-reuse-walk.test.ts` take the
seam. **No expectation is changed to 0 rows.** Every test that expects nothing stored gets a paired control that does store.

**New tests,** each red-checked by taking its rule out:
- row 1 asserts the answer `slowed` itself, because row 4 would also store nothing;
- row 2: a `snapshotId` that throws on every reading;
- row 3: 50 or more kept and over 5% dropped; a log that vanishes mid-run; a fully unreadable log names the suspend log, not "too few";
- row 4: 100 good readings then 49 at 6 times; a hot batch followed by a good one; a held-back window;
- row 5: 49 readings; a small batch beside a good one leaves out only its own files;
- a long good batch, then a short batch whose readings are all dropped, and one that has none;
- a run of two batches has the same trigger and the same drop warning as before this change;
- no monitor, on the small helper, since `runSession` cannot reach it with the prune on;
- the side file: written once on `unknown`, not on `slowed`; an unwritable path leaves the run and its verdicts as they were, with one warning
  that says NOT kept;
- withheld keys are a miss in a later run, paired with the same run on a clean log, where they are lent;
- through `runSession`: an unreadable log stores 0 evidence rows and 0 qualification rows and names the reason; the same run with a clean log
  stores both.

## First choices, not measured
The 5% in row 3.

## Not in scope
The trigger's own rule for runs under an hour (R1228), and PR-845's log reader.
