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
