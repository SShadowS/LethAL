# PR-592 pre-commitment: a scoped DO A/B, look-ahead bound 1 against no bound

Coord PR-592 (lethal-code, 2026-12-02), on the orchestrator's word; roadmap R1294. Written and committed before any
arm runs. Kit in `/coord/handoff/PR-592/`. The finding it tests is PR-591's (`/coord/handoff/PR-591/design.md`):
on c7, v3 lanes sat idle for 23.4% of the mutants phase's lane time. They were parked on PR-151's one-window look-ahead
bound behind table field-trigger units, which `procedureScopeOf` merges into one unit per table.

## What is compared
- **A:** `LETHAL_V3_LOOKAHEAD` unset (the bound of 1, today's default).
- **B:** `LETHAL_V3_LOOKAHEAD=off` (no bound).
- Nothing else differs. The code is PR-592's accepted head, and both arms run from the same worktree.

## The scope
- `--only "src/Features/MergeFields/**"` alone (the orchestrator's choice: about 5 h for the four arms, beside
  lethal-bugs' jobs and alsem's windows). On c7: 2,369 mutants, 6,554 s of mutant time.
- It holds c7's top stragglers: `CDO Merge Table Field`, `Merge Table Top/Bottom`, `Merge Table Link` and
  `Email Template Merge Table`. Files run in path order, so the heavy `CDOMergeTableField.Table.al` comes first, and
  cheaper pages and codeunits (for example `CDOTableFieldArrayMgt.Codeunit.al`, 329 mutants, 82 s) come after it.
- Whether this small scope still parks lanes is what prediction 2 checks.

## The run (c8's `arm.sh`, copied, with only these changes)
- The `--only` globs above. `--workers 4`. Heavy-slot `--peak 14` (the two-DO-runs figure for 4 lanes). CPUs 0-11.
- `LETHAL_V3_PACK_ENTRIES=256`, as c7 and c8. `LETHAL_V3_LOOKAHEAD` as the arm says. Every other `LETHAL_*` unset.
  No `--time-budget`. Unit order is manifest.
- c8's binary pin (`current` edge-a71594324), checked before and after, and in every serve daemon's exe.
- A fresh store and a fresh `cacheDir` per arm. The triage baseline first, as c8.
- **Order: A1, B1, A2, B2, one at a time,** each started only through `heavy-slot.sh`, beside whatever lethal-bugs
  runs. `box.tsv` every 30 s, so outside load is named. No speed figure is read as an absolute.
- **Suspends:** each arm's window is judged against `/coord/host/sleep.jsonl` (the run's own `suspendLog`). An arm
  that overlaps a suspend is VOID and runs again in its place; it is never compared.
- Each arm's status details line must name the knob ("split look-ahead unbounded by LETHAL_V3_LOOKAHEAD") in B, and
  must not name it in A. If it does not, the arm is void.

## Predictions
1. **Verdicts: identical.** Every per-mutant verdict and `killingTest` (joined on the full site key, resolved through
   `coveringTests`) is equal across all four arms. A1 against A2 is the control for run-to-run noise.
   - A B move on a key where A1 and A2 agree is a **BLOCK**.
   - A key where A1 and A2 differ is noise. It is reported and left out of the B comparison.
2. **The scope exercises the bound.** In each A arm the boundary idle (`lanes.ts`, waits over 60 s) is at least 10% of
   the mutants phase's lane time. If it is not, the A/B is INCONCLUSIVE: it makes no claim about B, and the scope is
   re-chosen with the orchestrator.
3. **B halves the idle.** In each round (A1/B1 and A2/B2), B's boundary idle in lane-s is at most half of A's. TIMING's
   "waiting at window boundaries" line is reported beside it.
4. **B is faster.** In each round, B's mutants-phase wall is below A's. Size is reported but not predicted.
5. **Memory holds.** B's peak RSS (`time.txt`) is at most 10% above A's in each round. More held results in
   `OrderedCommit` are the known cost of a wider bound.

## What follows from the result
- 1, 3 and 4 hold: propose flipping the default to `off`, or to a K that keeps most of the gain. That change gets its
  own pre-commitment: every gate's figures are predicted unchanged, and the cost at a stop is restated.
- 3 holds but 4 does not, or the idle stays high in B: the heavy unit itself is the long pole. The next lever is a
  unit per field for table field triggers (the kill-ledger key changed to match; `killingTest` moves pre-committed).
- 1 fails: a BLOCK. The bound would be carrying an ordering dependency PR-591 did not find. It is reported with the
  keys, and nothing is flipped.

## Amendment 1 (2026-12-02, after A1 was stopped VOID; orchestrator's ruling)

**Why.** A1 (MergeFields, 4 lanes) was stopped at 11:40:49Z for the alsem window and is VOID
(`/coord/handoff/PR-592/A1/VOID.md`). Its figures, checked against each other:
- 445 of 866 covered mutants in 6,293 s of mutants phase.
- The heavy ones cost about 255 lane-s each (73 heavy in about 18,600 lane-s).
- So one arm of the old scope needs about 4.5 h, against this note's about 1.25 h: 3.5x off. Four arms do not fit
  between alsem windows.

A1 also showed the old idle metric was wrong:
- Lane 0 did nothing from 2,451 s to the stop and lane 1 from 5,842 s, with 421 covered mutants still unscored.
  That is about 5,500 lane-s, 22%.
- lanes.ts (waits over 60 s between requests) read 0, because a parked lane sends no further request.

**The scope, replaced.** `--only` for these three files, in this path order (heavy, heavy, then cheap):
- `src/Features/MergeFields/CDOMergeTableField.Table.al`: 47 covered in c7;
- `src/Features/MergeFields/CDOMergeTableTopBottom.Table.al`: 34 covered;
- `src/Features/MergeFields/CDOTableFieldArrayMgt.Codeunit.al`: 329 covered, cheap (82 s of mutant time in c7).

**Expected time per arm, checked against A1.**
- Busy lane-s: 81 heavy x about 255 lane-s plus 329 cheap x about 10 lane-s, about 24,000 lane-s. That is about
  6,100 s on 4 fully busy lanes.
- At A1's measured 74% busy share, about 8,200 s (2.3 h) for an A arm; less for B.
- Plus triage and baseline: about 10 min of run start, and the triage when admitted at once.
- The longest single unit (TopBottom's `OnValidate` at line 51, about 20 heavy mutants) is about 1.4 h on one lane.
  Under either setting the wall cannot be shorter than that.

**Lanes and order.** 4 lanes per arm, as before; the idle share depends on the lane count.
- Each round's A and B run at the same time, on disjoint cores (0-10 and 11-21), when heavy-slot admits both peaks
  (14 GiB each).
- Otherwise they run in series: A1', B1, A2, B2.
- Which way ran is recorded in run.log.

**Idle, re-defined.** Per lane, the mutants phase minus that lane's busy time: TIMING's per-lane line, which counts the
time after a lane's last request.
- The held-lane case is pinned by `timing-summary.test.ts`, "a held lane: idle after its last request". It went red
  when the trailing count was removed (red-checked, lethal-code).
- lanes.ts is not used for the verdict.

**The window count.** PR-592's lanes-started notice now states "N window(s) in this call's split" (commit acd5c9d8a,
red-checked). An arm whose notice says fewer than 3 windows makes the A/B INCONCLUSIVE: the bound can bind only with
3+ windows.

**Predictions, re-derived.** 1 (identical verdicts and killingTest) and 5 (memory) stand. 2, 3 and 4 become:
- **2':** each A arm's idle is at least 15% of its mutants phase's lane-s. Otherwise INCONCLUSIVE.
  - A1's 22% was on a larger scope.
  - This scope's long pole adds unavoidable tail idle to both arms, so the floor sits above that tail's expected share
    (3 lanes idle for the last unit's remaining time).
  - 15% is my estimate, not a measurement.
- **3':** in each round, B's idle lane-s is below A's. Its size is reported.
  - Halving is no longer predicted: the long pole (about 1.4 h on one lane) is idle the bound cannot remove.
  - If B's idle is within 10% of A's, the next lever is a unit per field (the PR-591 design note), not the bound.
- **4':** in each round, B's mutants-phase wall is below A's.

## Amendment 2 (2026-12-02, about 19:20Z): outside load; written before any B1 figure was read

**Why.** server1 crashed twice today under full load, and tonight's priority is alsem's work. B1 ran from 18:26Z with
the 1-minute load over 100 in 26% of its box.tsv samples (mean 80), against 9% (mean 44) for A1r. The owner's rule
still holds: interleaved arms, outside load named, no absolute comparisons. This amendment adds a floor under that
rule. No B1 verdict, idle or wall figure was read before it was written; only box.tsv's load columns were.

**The rule.**
- **Start check.** No arm starts while the 1-minute load is 100 or more. A held start is logged in run.log.
- **Not compared.** An arm is not compared when either holds over its mutants phase (from its own `box.tsv`):
  - its mean load1 is more than 1.5 times its round partner's;
  - load1 is over 100 in more than 20% of its samples.
- An arm that is not compared runs again under the same knob, after the start check. Its files move to
  `<arm>-load-void/`, so the rerun starts on a fresh cacheDir.
- **B1 is not compared (outside load).** It was stopped at about 19:20Z on the orchestrator's word. Its samples
  already tripped the 20% rule, and its lanes were CPU taken from alsem's work. It reruns under the start check, then
  A2 and B2.

## Amendment 3 (2026-12-02, about 22:25Z): consecutive pairs; written before any A2 figure was read

**Why.** B1's rerun (19:28-21:47Z) also failed Amendment 2 (mean load1 over its mutants phase 67.9 against A1r's 27.4,
2.5x). A1r's phase was unusually quiet, so rerunning B1 alone chases it. Only load columns and phase lengths were
read from B1's two runs. A2 started at 22:07Z; none of its figures were read before this was written.

**The rule (replaces Amendment 2's pairing; its start check and its two load tests stay).**
- **Round 1 is dropped as unpaired.** A1r, B1-load-void and B1-load-void-2 are kept in the kit and reported, never
  compared.
- **Pairs are consecutive.** A round is an A arm then its B arm, back to back. Each pair is checked by Amendment 2's
  two load tests against its own partner: mean load1 over the mutants phase no more than 1.5 times the partner's, and
  load1 over 100 in no more than 20% of samples.
- **The verdict needs 2 clean pairs:** round 2 (A2, B2) and round 3 (A3, B3), run after B2 under the same start
  check. A pair that fails a load test is rerun as a whole pair (A then B), never one arm. Its files move to
  `<arm>-load-void*/`.
- **Cap.** If 3 consecutive pairs fail the load rule, stop and report INCONCLUSIVE (load).
- Predictions 1, 2', 3', 4' and 5 are read per clean pair; "in each round" means each clean pair.

## Amendment 4 (2026-12-03, about 00:40Z): a pinned window cap; written before any further arm runs

**Why.** A2 split into 2 windows, so by Amendment 1 the A/B was INCONCLUSIVE. B2 was stopped unread. The cause is
R1315: `cutWindows` cuts windows by the baseline's measured time, so a quiet host (which Amendment 2 asks for) gets
fewer windows. The same 410 covered mutants gave 4, 3 and 2 windows at estimates of 2.1, 1.7 and 1.3 h.

**Reported, never compared (unpaired):** round 1 (A1r; B1-load-void; B1-load-void-2) and A2. B2-stopped is not read.
A1r's figures (A1r/figures.md) are reported as a single measurement of PR-591's idle: 40.4% of lane time, 7,088 s
of it waiting at window boundaries.

**The knob (a new head on lethal/pr-592; arms run only after VERIFY, CI and the v3 gate on it).**
- `LETHAL_V3_TEST_WINDOW_CAP_S=<60-600>`: the split's window time cap per lane, in seconds, in place of
  `WINDOW_TIME_CAP_MS`'s 600. The name says it is test-only, and so do the help text and a warning every run that
  sets it prints ("not for production: PR-592 measurement only"). A value outside 60-600, or not a whole number, is
  refused by name.
- **Unset, behaviour is byte-identical:** the same windows and the same notices. A test pins the unset path's
  windows equal to today's, and it is red-checked (making the unset path use another cap turns it red).
- The lanes-started notice names it when set (`window cap 300 s a lane (LETHAL_V3_TEST_WINDOW_CAP_S, PR-592)`).
  arm.sh refuses an arm whose events do not name it.

**Fixed up front.** Every arm sets `LETHAL_V3_TEST_WINDOW_CAP_S=300`: a window holds 300 s x 4 lanes = 1,200 s of
the cost model. Both arms of a pair set it; only `LETHAL_V3_LOOKAHEAD` differs (A unset, B `off`).

**Predicted window count, per arm,** from that arm's own baseline estimate E (the mutants phase's "about X h"):
between ceil(E / 1,200 s) and ceil(E / 1,200 s) + 2 (packing leaves part-filled windows). At this scope's
estimates so far (1.3-2.1 h) that is 4 to 9. An arm under 3 windows is still INCONCLUSIVE (Amendment 1); outside the
predicted range is reported as a miss of this prediction.

**What is reported (the owner's figure is the last one).** Shorter windows mean more boundaries, so the idle share
here will read larger than on DO. So:
- **Per boundary:** for each clean pair, (A's window-boundary wait lane-s minus B's) / A's boundary count (windows
  minus 1). Report each pair's value and the spread across the clean pairs (both values, and their difference).
- **Equality:** per mutant, verdict and killingTest equal between A and B in each clean pair (prediction 1). Any
  difference is a BLOCK on the knob, not a speed figure.
- **Scaled to DO:** the mean per-boundary saving times DO's own boundary count, **8** (9 windows in c8, PR-591's
  per-window table), as lane-s and as a share of c8's 149,454 busy lane-s. That is the figure the owner reads; it is
  labelled an extrapolation from a 3-file scope, not a DO measurement.
- Predictions 2', 3' and 4' are still read per clean pair; 2''s 15% floor now applies at the 300 s cap.

**Kept:** Amendment 2's start check (load1 under 100 for 10 minutes) and its two load tests, and Amendment 3's
consecutive pairs, 2 clean pairs, a failed pair rerun whole, and INCONCLUSIVE (load) after 3 failed pairs in a row.
The pairs are rounds 4 and 5 (A4/B4, A5/B5), each arm on a fresh cacheDir.

## Amendment 5 (2026-12-03, about 05:25Z): a stricter start check; written before round 5 started

**Why.** Pair 4 failed the 1.5x rule: mean load1 over the mutants phase was 35.3 for A4 and 59.8 for B4 (1.69x). Over
100: 10.0% and 13.8%. Both arms were otherwise valid: windows A4 4 (predicted 4-6), B4 5 (predicted 5-7), the cap
named in both. Pair 4 stays failed (1 of 3 in a row), and none of its figures were read. Tonight's load swings
between about 35 and 60, so a start below 100 does not keep a pair's loads alike.

**The rule.**
- From round 5 on, an arm starts only after load1 has stayed **under 60 for 10 minutes** (was 100), for both arms of
  every pair. A held start is logged in run.log.
- Unchanged: the 1.5x mean ratio and the 20% over-100 test, consecutive pairs, 2 clean pairs, a failed pair rerun
  whole, and INCONCLUSIVE (load) after 3 failed pairs in a row.
- Order: round 5 (A5/B5), then pair 4's rerun (A6/B6) if still needed. Long waits are accepted (alsem has priority);
  INCONCLUSIVE (load) is an honest outcome, to rerun in a calmer window.

