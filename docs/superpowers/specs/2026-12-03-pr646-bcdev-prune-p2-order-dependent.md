# PR-646: the bcdev reach prune's P2 rule for order-dependent tests (amendment 2 to PR-577's spec, on PR-585 r4a)

Status: spec only, revision 2. No build and no BC run before the orchestrator's ruling. This amends
`2026-12-01-pr585-bcdev-prune-warm-evidence.md` (revision 4a). Everything not named here stands.
Roadmap: [[R1332]] (this rule), [[R1289]] (the prune), [[R1309]] (a short replay names its cause).
Evidence: `/coord/handoff/PR-613/` (P1-warm leg A: `result.md`, the three stores) and `/coord/handoff/PR-646/`
(`offline-c2.md`, `place-pairs.sh`, `review-r1.md`). Counts and names only; no DO source.

**Revision 2** answers the spec-adversary review of revision 1 (`/coord/handoff/PR-646/review-r1.md`). The review found
no false-drop door and no false-kill door. Its findings, by where they land:
- 2 (the pessimistic floor): §0;
- 6 (the definition over-claims): §1;
- 7a–c (the cache, walks without a replay, which set the keep reads): §2;
- 8 (what criterion 1 sees): §3;
- 4 (exact scoring must not feed the criteria): §4;
- 5b–d (unit tests): §7.
Findings 1, 3, 4 and 5a land in the pre-commitment.

## 0. Why

P1-warm (PR-613) failed criterion 2: 65.7% of pairs were decided, against 80%. The safety criteria all held: 0 false
drops, 0 kills by a dropped test, 0 disagreeing keys.
- **One test caused it.** `68961.Modern_ModifyCDOFileName_WhenMergeResolvesToNonEmpty_UsesConfiguredFilename` does not
  pass, with NO mutation, when it runs after its neighbours in one session. Today any non-pass test in an unmutated
  replay ends the replay, and the key gives no evidence (r4a §3 "Which replays count").
  - Each of E-Documents' 7 short replays stopped at the call that holds it: call 2, 8, 9, 10 or 14, depending on the
    key. (P1's result said "call 14" for all; that was the first key only.)
  - The mutant's own walk fails at the same place, leaves its plan, and every pair becomes undecided.
- That test sits in 132 of E-Documents' 167 eligible mutants' sequences: 11,206 of 12,553 pairs (89%).
- **Offline (PR-646, `offline-c2.md`):** if that test is isolated AND then passes, and the rest replays as
  Subscribers' did, criterion 2 reads 99.3%. That is the ceiling: only the test's own 132 pairs stay undecided.
- **P2 has no floor above P1.** `offline-c2.md`'s 91.2% "pessimistic" case assumed a different rule: a failing call
  leaves only its own pairs undecided and the replay goes on. P2 does NOT do that (§2 step 2): if the isolated test
  still does not pass, the whole key gives no evidence, as in P1. So P2's worst case is P1's 65.7%.
- **The premise everything rests on:** the test passes when run alone in a fresh session after the calls before it.
  The evidence, which is indirect:
  - it passed at baseline, alone in a fresh session (every covering test did);
  - PR-538's 54 alone re-runs of it, all of which passed. These ran with a mutant active, after an unmutated warm
    confirmation of the methods before it failed.
  - Not measured: an unmutated isolated run after the preceding calls. A2 measures it.

## 1. Tests that failed unmutated in the replay

**Definition.** A test is in a batch's set `od` when it did not pass in an UNMUTATED warm replay of that batch
(`activate(null)`, r4a §3).
- The name is a label, not a diagnosis. Every covering test passed at baseline, alone in a fresh session, so an
  unmutated non-pass in a planned call has causes outside the test. Possible causes:
  - session state from the tests before it (SingleInstance codeunits; the P1 case);
  - database residue from earlier calls, earlier mutants' walks, or earlier replay rounds;
  - the clock or the WorkDate;
  - a slowing server, where a timeout counts as non-pass (P1's Email area ran on a tier that slowed about 19×).
- Every cause is handled the same way, and safely (below).

**Where the set comes from: measured in this run, never typed.**
- It starts EMPTY for each batch, and grows only from the batch's own unmutated replays, by the loop in §2.
- **The invariant,** amended by PR-653 (orchestrator, 2026-12-04): no flag, config or file can change `od`, except the
  reuse knob's merge of an audited lineage's stored `od`, which can only add.
  - The merge is `LETHAL_BC_REACH_PRUNE_REUSE`'s, in `2026-12-04-r1289-bcdev-replay-reuse.md` §2.2, condition 3.
  - It never removes a test. A stored `od` that lacks one of the batch's tests leaves the batch's `od` unchanged, and
    that sequence is a miss.
  - A lineage that is stale, or that failed its audit, never reaches the merge.
  - Adding a test only keeps that test and runs it alone, which is the safe direction (below).
  - With the knob off, nothing but the §2 loop writes the set. Both pins are tested.

**This departs from the orchestrator's brief, and why.** The brief named a prior run's alone-rechecks or deviated rows
as the source.
- A prior run's rows were measured in a different layout, and they go stale with the build and the test app. An in-run
  measurement has neither problem: the batch is the build.
- PR-538's alone re-run is queued only after an UNMUTATED warm confirmation of the methods before a kill failed, and
  only for a killer at position 2 or later. Deviated rows come from mutated walks.
- Both stay in the report as corroboration (§5). For P1's data they agree with the set this rule would find: all 54
  alone re-runs and all 54 deviated E-Documents rows name the one test above.

**Why the set's accuracy is not a safety question.** The replay that gives evidence and the walk it is used for run the
SAME layout under the SAME rules (§2: the walk is planned with the set the loop ended with). So whatever the set holds,
the evidence describes the layout the mutant actually runs in. Then:
- a test wrongly in the set is only kept (§3) and run alone. That costs some saving and drops nothing;
- a test missing from the set makes its replay not pass, and the key gives no evidence, as today.

## 2. Isolation, and the replay loop

**Isolation in `planCalls`.** `planCalls(methods, settings, od)` takes the batch's set.
- A method whose key is in `od` goes ALONE: the current call closes before it, and it closes its own call.
- The methods after it are packed from a fresh call, as `planCalls` would pack that suffix on its own.
- When no method of S is in `od`, the output equals today's, call for call. A unit test pins this (§7 test 1).

**The key.** The planned calls are already part of the key (r4a §3, S3), so an isolated layout is a different key.
- `REPLAY_EVIDENCE_FORMAT` becomes 3, because the rules (§2, §3) and the stored outcome (§4) change.
- So no row recorded under format 2 is ever reused. This changes every key, including those of sequences with no
  test in `od`; their LAYOUT is unchanged.

**The loop (per mutant, before its walk; shadow only).**
1. Plan S with the batch's current `od`, and replay it unmutated, as today.
2. If the replay ended at a call that holds non-pass tests:
   - and **every one of them is outside `od`**: add them all to the batch's `od`, re-plan S, and go back to step 1;
   - and **any of them is already in `od`** (run alone in a fresh session, and still not passing): the key gives NO
     evidence. Isolation cannot fix that cause.
3. **At most 3 re-plans per mutant.** A fourth needed re-plan gives no evidence. This bounds the cost and ends any loop.
4. If the replay ended for any other reason (not a verdict set, a cap, a readback, a session mismatch, a missing
   coverage block), the key gives no evidence, as today. Only a non-pass TEST extends `od`, and only from a round in
   which every call started in a fresh session and no answer was recovered by readback (build review r2, finding 3).

**The cache must keep the answers (review 7a).**
- This process's caches (`PruneBatch.first`, `.second`) and the store today hold only the verdict.
- Under P2, the cached value carries the answered calls (§4), so a cache hit can name its non-pass tests to step 2.
- A cache hit whose answers name no non-pass test (any other cause) gives no evidence, by step 4.

**The walk.** The mutant's walk is planned with the `od` the loop ended with. So the walk and its evidence share one
layout.
- Today the walk is planned before the replay. Under P2 it is planned after it.

**A mutant with no replay (review 7b).** This is an ineligible mutant, or one with a null `bcReachLine`. In shadow its
walk is planned with the batch's `od` at the moment it is planned, and that set is recorded on its row.
- So its layout, too, depends on when it ran in the batch. P2-e's moves are read with that in mind (pre-commitment).

**The double replay (S7).** The second replay runs the FIRST replay's final layout, with no loop.
- Any non-pass test in it, in `od` or not, makes the two replays disagree, and the key gives no evidence (PR-552's
  rule, committed with P1).
- `od` never grows from a second replay.

**Order within the batch.** `od` only grows, so two mutants with the same S may run in different layouts if a test
joined `od` between them.
- Each mutant's evidence comes from its own layout's key. So this changes which key a mutant uses, never whether its
  evidence matches its walk.
- The report lists, per test in `od`, the mutant whose replay found it.

## 3. What isolation can and cannot do

**A test in `od` is never dropped.** The forced keep reads the set RECORDED on the mutant's row: the one its walk was
planned with (review 7c). Every pair whose test is in it is UNDECIDED, with the reason `order-dependent: kept`.
- So E0, which needs every pair "not reached", is impossible for such a sequence.
- SUFFIX drops only the tests after the last pair that is not "not reached" (`decideShadow`'s `lastOther`). So it can
  never drop such a test, or any test before it.
- Such a test therefore still runs against every mutant it covers. Isolation cannot lose a kill by dropping it.

**What the tests after it see.** The boundary cuts SESSION state (SingleInstance codeunits and other in-session state)
at that test.
- The test after it starts a fresh session, as the first test of any planned call does.
- What ran before it, and in what order, is unchanged. Database writes that survive a test's own rollback are still
  made in the same order.
- The replay and the mutant's walk run the SAME isolated layout. So if cutting the session changes whether a later
  test reaches the mutant's line, the unmutated replay sees the same change.

**What criterion 1 can and cannot catch (review 8).** Criterion 1 compares, per pair, the mutant's own walk (in the
isolated layout) with the union decision from the replay of that same layout.
- For every pair the walk OBSERVED, a reach that the union calls "not reached" is a false drop, and P2 fails on it.
- It sees only tests the walk ran. Tests after a kill, or after the walk ended, are `not-run` or `unanswered`. That is
  most of a SUFFIX's dropped tail, which keeps residual risk A (r4a §1; the audit samples it).
- Isolation adds no new route around the check: both sides run in one layout.

**What isolation CAN change: a verdict, through the layout.**
- Today a mutant's effect can travel in session state from a test before the isolated test into a test after it,
  within one call. Isolation cuts that path. This is the same kind of effect as every planned call boundary that P
  (r4a §3.1) already adds, and it does not come from pruning.
- **The confirmation route changes.** A kill by the isolated test happens at position 1 of its call. So the cold,
  unmutated confirmation handles it, not `confirmWarm` with PR-538's alone re-run at position 2 or later. If the test
  fails alone through database state, the cold confirmation fails too, and no kill is scored.
- This is the expected source of `cause` and `killingTest` moves against P1. The pre-commitment reports every move for a
  ruling, and never counts one as a prune difference.

## 4. Store the answers, so the next scoring is exact

**The stored outcome** (`bc_warm_replays.outcome`), and the cached value (§2), keep every answered call, not only the
verdict:
`{ "verdict": {evidence} | {none}, "calls": [ { "n", "kind", "endedBy"?, "why"?, "testRunsBefore"?, "tests"?: [ {
"key", "outcome", "sessionId"?, "replyRecovered"?, "lines"? } ] } ] }` (`serializeRound`/`parseRound`).
- The stored outcome holds only what the server answered. What the loop did with it is on the shadow row (build
  review r2, finding 5); nothing that decides reads the store (`pruneReplay` never does).
- A row with a malformed `calls` throws, as a malformed `evidence` does today (review M5). It never reads as evidence.

**The shadow row** gains (as built):
- `od`: the set its walk was planned with, and `odFoundBy`: for each test in it, the mutant whose replay added it
  (kept on the batch, so an R1174 re-walk cannot lose it);
- `replay.replans`, `replay.keys` (every round's key, so a scorer can join a row to all its replays) and
  `replay.odAdded` (what this mutant's replay added to `od`).

**What the criteria read (review 4).**
- Criteria 1–3 read ONLY the decision path's pair states: `pairs[].state` on the shadow rows, which come from the
  final layout's replay.
- The stored calls make scoring exact: every count comes from recorded hits, not from a bound. Any re-scoring of
  undecided pairs under another rule, for example from round 1's calls, is REPORT-ONLY. It never enters a criterion,
  because criterion 1 never checked it.

**Size.** A full E-Documents replay is about 180 KB today (`bc_warm_replays`, PR-613). The loop adds at most a few
rounds per batch (§2), so storage needs no limit.

## 5. Reporting (shadow and plan)

- The set `od` per batch, each test with the mutant whose replay found it, and the round.
- The number of mutants that needed 0, 1, 2 or 3 re-plans, or gave up after 3.
- Corroboration (report only; changes nothing): PR-538 alone re-runs and deviated rows, each with the test it names,
  and whether that test is in `od`.
  - Alone re-runs name the codeunit by NAME; the set uses the codeunit ID. They are joined through the batch's
    test-codeunit map, and an unjoinable name is listed, never dropped.
  - A test in `od` runs alone, so it can never have an alone re-run of its own (review 5a). Corroboration can show
    tests outside the set; it cannot confirm one inside it.
- The extra replay time spent on re-plans.

## 6. Unchanged

- The union rule; eligibility; `bcReachLine`.
- The 420 s ceiling, the grace and P.
- Deviation detection (S2).
- `--resume` is refused for prune runs, and `on` (the acting half) is still refused by name.
- `plan` mode (legs A1, A1′): `plan` runs no replay, so its `od` stays empty, and it plans exactly as today. Plan mode
  measures no isolation effect. Isolation's layout effect is measured from shadow (§3).

## 7. Unit tests (a red-going test for each direction)

1. `planCalls` with `od` empty equals today's output for every case in the existing suite. With `od` = {m}: the calls
   before m are today's calls for the prefix before m; m is alone; the calls after it equal `planCalls` of the suffix
   after m on its own (review 5d).
2. The key differs when `od` changes S's layout. Under format 3 it does not depend on `od` when `od` holds no method of
   S.
3. The loop: a non-pass test outside `od` adds it and re-plans. A non-pass test already in `od` gives no evidence.
   A fourth re-plan gives no evidence. A cap, a non-verdict answer, or a readback gives no evidence and adds nothing.
   A cache hit that names a non-pass test drives the loop as a fresh answer does.
4. Forced keep: a sequence whose every pair is "not reached" except one test in the recorded `od` gives neither E0 nor a
   SUFFIX that drops that test. Its state is `order-dependent: kept`.
5. The second replay: a non-pass test in it makes the replays disagree and adds nothing to `od`.
6. The walk is planned with the loop's final `od`. In the fake, the test in `od` sits at position 2 of a call that
   would otherwise hold 3 methods (review 5b). A call counter on the stateful fake backend shows the walk's first call
   holds only method 1, then method 2 alone.
7. Storage, at `replaySequence`'s level with a real store fake (review 5c; `pruneReplay` never reads the store): a
   round-trip keeps every answered call's lines; a malformed `calls` throws; a format-2 row with the same tests is not
   found under the format-3 key.
