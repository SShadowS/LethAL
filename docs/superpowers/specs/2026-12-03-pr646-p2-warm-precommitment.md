# PR-646: P2-warm pre-commitment (the order-dependent rule, live on DO's E-Documents)

Status: revision 2, written before any build or run. Spec: `2026-12-03-pr646-bcdev-prune-p2-order-dependent.md`.
P1's pre-commitment, whose rules carry over except where named: `2026-12-02-pr605-p1-warm-precommitment.md` (r1–r5).
No BC run starts before the orchestrator rules on the spec, its review and this file, and before the build is merged
and gated.

**Revision 2** answers the spec-adversary review of revision 1 (`/coord/handoff/PR-646/review-r1.md`):
- finding 1: the reuse of P1's figures (§1);
- finding 3: P2-b and the replay cost (§3, §4);
- finding 4: what the criteria read (§2);
- finding 5a: P2-d (§3);
- finding 2: the stated floor (P2-c);
- finding 8: the confirmation-route moves (P2-e).

## 1. Where and what

- **One leg, A2:** E-Documents only, on DO 03fe79a6.
  - The same scope, flags, selector ids, warm-up and exclusion as P1 leg A's E-Documents area (P1 r3–r5): `--only` M and
    D, `--lines M:1-269 D:1-105`, `--tests-only src/Features/EDocuments/**`, the one exclusion, and `--no-kill-ledger
    --allow-large-run --stop-hung-sessions`.
  - Knobs: `LETHAL_BC_REACH_PRUNE=shadow LETHAL_BC_REACH_PRUNE_DOUBLE_REPLAY=1 --request-ceiling-ms 420000`.
- **LethAL:** the merged build of the spec (one commit, named in the result before the run starts).
- **Server:** bc6, if the owner still lends it; else another DO-ready BC 29 server, with its doctor run first.
  - **The tier is restarted (kraken) within 2 h before the start.** P1's Email area ran on a tier that slowed about 19×
    and then failed (R1320). The restart time is recorded.
- **Why E-Documents only, and why P1's Subscribers and Email figures stand (review 1).**
  - P2 changes a sequence's LAYOUT only when one of its tests did not pass in an unmutated replay (spec §2). Under the
    new evidence format every key changes, but a key with no such test keeps its layout.
  - P1's stores show that Subscribers and Email had no such test: their `bc_warm_replays` hold evidence for 18 of 18
    and 9 of 9 keys, with no "none" row, and no shadow row records a double-replay disagreement.
  - So their P1 figures stand for criterion 2: 20,337 of 20,446 pairs decided.
  - Email's 3 covered mutants that P1 never ran (the run was quarantined) are outside that denominator, as they were in
    P1's score.
  - **The reuse is void** if a sequence with no test in `od` is planned differently from today. This is checked two
    ways, and both must hold before scoring:
    - by spec §7 test 1;
    - on A2's own E-Documents rows whose sequence holds no test in their recorded `od` (P1 had 35 such mutants): their
      planned calls must equal `planCalls` with `od` empty.
    - If either fails, the orchestrator rules before anything is scored.
- **The run:** under a lease, through `heavy-slot.sh`, with sleep.jsonl checked. The owner's load rule applies (no
  start while the 1-minute load is over 100).
  - VOID as in P1: a suspend overlap, a 408, or an in-flight-unknown with "operation timed out". A VOID run is rerun.
  - The cost is logged in blocks of 20 covered mutants, with UTC times (P1's `cost-blocks.sh`).
  - If a block's own time per mutant averages over 2× the mean of blocks 3–5, I re-ask the orchestrator.

## 2. P2-warm passes only if all of these hold

The denominator is as in P1 §3: all warm pairs of all eligible codeunit mutants, here A2's E-Documents plus P1's
Subscribers and Email. **Criteria 1–3 read only `pairs[].state` on A2's shadow rows** (the decision path; spec §4).
Re-scoring from stored replay calls is report-only and never enters a criterion (review 4).
1. **0 false drops** in A2.
2. **At least 80% decided:** (A2's E-Documents decided + 20,337) / (A2's E-Documents pairs + 20,446).
3. **0 shadow kills by a dropped test** in A2.
4. **The double run:** the number of disagreeing keys is reported. P-a predicts 0.

If P2-warm fails, the series stops, and the failure goes to the orchestrator with its pairs listed.

## 3. Pre-committed predictions (reported; only §2 gates)

- **P2-a. The set:** A2's batch ends with `od` exactly
  {`68961.Modern_ModifyCDOFileName_WhenMergeResolvesToNonEmpty_UsesConfiguredFilename`}.
- **P2-b. Re-plans (review 3):**
  - Exactly one mutant re-plans, once: the first whose replay holds that test. Every later mutant whose sequence holds
    it is planned with it already in `od`, and needs 0 re-plans.
  - No mutant gives up after 3, and no key gives "already in od, still not passing".
- **P2-c. Decided (review 2):**
  - **The premise:** the test passes when run alone after the calls before it. It is not measured unmutated (spec §0),
    and P2-c stands or falls with it.
  - If the premise holds: E-Documents decides at least 11,800 of its 12,553 pairs (94%), against 1,347 in P1. The
    ceiling is 12,421: every pair except the test's own 132, which are kept by rule. Criterion 2 then reads at least
    97%.
  - If it fails (the isolated test still does not pass): every key holding it gives no evidence. E-Documents is then
    about P1's 1,347, and criterion 2 about P1's 65.7%. There is NO floor in between: `offline-c2.md`'s 91.2% assumed a
    different rule, and is withdrawn as a floor.
  - Counts are exact, from the shadow rows (§2).
- **P2-d. No deviation at that test:** 0 E-Documents rows deviate at it (54 in P1).
  - Its own PR-538 alone re-runs cannot occur once it runs alone, so they are not predicted (review 5a).
- **P2-e. Moves against P1 leg A (E-Documents, the joined score):** per mutant, verdict, `killingTest` and `cause`.
  - Predicted: 0 verdict moves.
  - Expected sources of `killingTest` and `cause` moves (spec §3):
    - kills by that test now confirmed at position 1, by the cold confirmation, instead of `confirmWarm` and PR-538;
    - mutants whose P1 kill came after the deviation, when P1 sent tests off-plan;
    - mutants with no replay, whose layout depends on when they ran in the batch (spec §2).
  - Every move is listed, with its source where known, for a ruling. None counts as a prune difference.
- **P2-f. Corroboration** (report only): deviated rows and alone re-runs in A2, each with the test it names and
  whether that test is in `od`. A test outside `od` is listed.

## 4. Cost (reported; does not gate)

- **Wall time:** about P1's E-Documents figure, 126 s per covered mutant over 173 mutants (about 6 h), on a fresh tier.
- **Replays:** one extra round for one mutant (P2-b). Every other key holding the test replays once in its new layout,
  in place of P1's short replay. P1's E-Documents replay rows record 1,935 s in total.
- Every figure is cross-checked: rate × seconds per item ≈ elapsed, or a measured explanation.
