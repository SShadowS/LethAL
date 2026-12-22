# PR-671: acting on the bcdev reach prune, with replay reuse (spec)

Status: revision 10. Build in progress (branch lethal/pr-671). Author: lethal-preproc.

**Revision 2** answers the spec-adversary review of revision 1 (`/coord/handoff/PR-671/review-r1.md`). It found no
false-kill path, and its arithmetic check reproduced §1 and §2 exactly. Every finding is taken:
- S1, re-sending dropped calls is not the unpruned walk: §3 now stops the walker only at a clean point, and otherwise
  it keeps pulling as an unpruned walk does;
- S2, the batch-end minimum audit ran in another state: §4 now re-runs the full S, and §6 adds a leg that reaches it;
- S3, the re-run after a mismatch: §5 replays each mutant's stored order and plan, lists from the store at run end,
  and fixes the record, the exit code and the cost claim;
- S4, the gate's reference and populations: §6's reference leg is `plan`, XC's reference verdict comes from the probe,
  and each population has a pre-committed minimum;
- the MINOR items: §3 (the attempted-set guard, R1174's note), §4 (an unanswered reach, the withdrawn exception's
  cost), §5 (the count of checks), §2 (the layout point).

**Revision 3** answers the delta review of revision 2 (`/coord/handoff/PR-671/review-r2.md`). It found no false-kill
path. Every finding is taken:
- S1, "the end of c(r)" was undefined, and PR-538's alone re-run of an unstable kept test was missed: §3 step 4 now
  places the stop inside `coveringRuns`, fires it only after a complete c(r), and adds the queue, the stop flag and an
  every-step-passed catch-all;
- S2, the prune marker can fail to write while the mutant row is kept: §3 step 7 writes both in one transaction;
- S3, ON-AUDIT at N = 1 pruned nothing, so its re-run was vacuous: §6 picks N and the site keys so the hash audits XC
  and not the survivors before it;
- S4, the second attempt had no mechanism: §5 names an update in place with a replacing event;
- the MINOR items: §6 (the `od` of each leg, the qualified killer key, XC in its own file), §4 (a transport error is
  inconclusive, not a mismatch).

**Revision 4** answers the third delta review (`/coord/handoff/PR-671/review-r3.md`, orchestrator's request). It found
a BLOCKER that came in with revision 2 and was missed by the second review: the run-end re-run could activate the
wrong mutant. Every finding is taken:
- BLOCKER: mutant codes restart in every batch and each batch deploys its own build, so a run-end re-run of an earlier
  batch's "M0007" runs the deployed batch's M0007, a different site, and can write a FALSE KILL over the earlier row.
  §5 now re-runs per batch, at that batch's own end, while its build is deployed;
- SERIOUS: the marker could exist without a mutant row: §3 step 7 moves the marker write into `commitRecord`;
- SERIOUS: `mutant-rechecked` is not a sound model: §5 names a new replacing event, and what happens to the re-run's
  test rows and cost feeds;
- MINOR: §3 step 4 (the single-method call's cursor, the predicate's placement), §4 (a "minimum not met" warning), §6
  (XC's file must qualify under each leg's N; one lane).

**Revision 5** answers the delta review of revision 4 (`/coord/handoff/PR-671/review-r4.md`) and the orchestrator's
condition that unchecked pruned survivors never count as survived. The review found a second BLOCKER in the same
place: a re-run row written in place escapes the degraded-window drop (`markDegradedWindow` keys on the row id, the
fold on the first `mutant-scored`'s seq), so a timeout-kill measured on a degraded tier would stand. It also found a
double re-run of the minimum audit and a verdict state the store does not have.
- **The root cause is shared** (mantra 3): every in-run re-run writes a second verdict into a committed row, and each
  review found another reader that does not expect that. Revision 5 removes the in-run re-run altogether. On a
  mismatch, every pruned survivor becomes `error` with cause `prune-unchecked`, through the existing invalidation path
  (an UPDATE plus a typed event the fold applies in a second pass), and the disqualified files get their unpruned
  verdicts from a fresh run. §5.
- §4's batch-end minimum audit becomes evidence only, never a verdict, and never runs on an unsafe or degraded tier.
- MINOR: one store method for the marker and the row, emitting after it (§3 step 7); a pruned first walk followed by
  an R1174 re-walk is marked "not a pruned survivor" (§3); the attempt-2 cost and monitor points no longer arise.

**Revision 5, after its own delta review** (`/coord/handoff/PR-671/review-r5.md`: no BLOCKER, no false-kill path;
accepted by the orchestrator before the review):
- SERIOUS: only the mismatched file was disqualified, so a "fresh run" of the bucket's other files would prune them
  again. Every file with a bucket row is now disqualified (§5 step 4), and §6 criterion 4 checks that the follow-up
  run prunes nothing in any of them.
- MINOR: store and fold agree on the cause (pass order by `seq`, each pass skips an `error`); the cause's plumbing is
  named (`[prune-unchecked]` note prefix, `ERROR_CAUSE_INTERPRETATIONS`, the explain contract bump,
  `CAVEAT_INTERPRETATIONS`); the exit-code order is quarantine > mismatch > all-errors > time budget; the batch-end
  audit is barred from the kill ledger, `testCosts` and timing sinks; §6's stale wording; criterion 5 covers XC
  landing in the bucket.

**Revision 10** (2026-12-06, orchestrator's ruling on step 5's fixture). §6: the fixture is a NEW pair,
`sandbox-prune` and `sandbox-prune-tests`, that copies `sandbox-reach`'s U, R and S shapes and adds SC, rather than an
extension of `sandbox-reach`: that fixture's tests project pins its target, 1.0.0.0, in the fixture-symbols tar (R670),
so new target objects would need a re-pinned tar. The new pair is in no tar yet, so `compile:fixtures` skips it. Four
conditions: the gate itself refuses a stale or broken test app (R56's guard, red-checked); the gate page records the
hand `alc` build (version and sha256); a roadmap item names the next tar rebuild as the moment the pair joins
`compile:fixtures`; and the pre-commitment states bc1's server proof (servers.md) before the figures count.

**Revision 9** (2026-12-06, orchestrator's ruling on step 6). §3 step 6: the E0 attestation is a rule, not a pick (it
replaces PR-577 r2 S5's "first mutant with a decided reaching test, else the first E0 one").

**Revision 8** (2026-12-05, orchestrator's rulings on `/coord/handoff/PR-671/3d-design.md`). §5: a degraded window
or a batch invalidation beats `prune-unchecked` by a fixed precedence, replacing r5's "first update wins" (that rule
needed the fold to model each store update's timing per row). §4: a dropped test's fail or timeout is a mismatch with
no confirmation; mismatches without a confirmed kill are counted as their own figure.

**Revision 7** (2026-12-05, orchestrator's ruling on `/coord/handoff/PR-671/review-r7.md`; r6 was step 0's edit). The
bc3 probes measured that a pre-existing number sequence's `Next` crosses sessions. The review of a sequence-based XC
fixture found two verified BLOCKERs: such a kill can never be confirmed (R577), and LethAL, not the fixture, sets the
covering order. Following the first: R577 means SUFFIX-C cannot drop a reproduced kill through the cross-session path
either. So: §1 states that premise with its guards (a refusal without `killsMustReproduce`, the R582 pin, a
planned-layout pin of the own-call reproduction) and the measured remainder (0 of 1,612); XC is dropped from §6, whose
audit legs pre-commit 0 mismatches; the bc3 sequence pattern (q-20261205T144403-b09f77b6) is not needed after r7; the
gate's first proof is on bc1. r7's own delta review (`review-r7.md`, part 2: no BLOCKER, no false-kill path) narrowed
"cannot" to exclude value-dependent tests (§1, §9), corrected §6's reason for dropping XC, and asked for the
planned-layout pin (built, red-checked).
Roadmap: [[R1289]] (the prune), [[R1346]] (E-Documents P3-cost, held), [[R1320]] (bc6's tier slowdown).
Builds on, and changes only what is named here:
- PR-577 r2 (`2026-12-01-pr577-bcdev-reach-prune.md`): the rules, the audit, the composition;
- PR-585 r4a (`2026-12-01-pr585-bcdev-prune-warm-evidence.md`): warm evidence, the planner, deviation detection;
- PR-646 (`2026-12-03-pr646-bcdev-prune-p2-order-dependent.md`): P2, order-dependent tests kept by force;
- PR-653 (`2026-12-04-r1289-bcdev-replay-reuse.md`): the evidence store, the reuse audit, staleness by lineage.

Evidence: `/coord/handoff/PR-671/` (`callrule.ts`, `callrule.out`), and the stores of PR-613, PR-646 and PR-657.
Counts, file paths and test names only; no DO source.

## 0. What is settled, and what this spec adds

**Settled by measurement (shadow, nothing dropped):**

| run | area | pairs decided | false drops | kills by a dropped test | disagreeing keys | verdict or killer moves |
|---|---|---|---|---|---|---|
| P1 (PR-613) | Subscribers, Email, E-Documents | 65.7% (fails criterion 2, one order-dependent test) | 0 | 0 | 0 | — |
| A2 (PR-646, P2) | E-Documents | 99.3% | 0 | 0 | 0 | 0 |
| Q1/Q2 (PR-657, P3 with reuse) | Queue | 100% | 0 | 0 | 0 of 6 | 0 of 184 |
| D1, D1m (PR-657, void seeds) | E-Documents | 98.9%, 97.6% | 0 | 0 | 0 | — |

- Reuse did the work on Queue (net 1.13× without, 3.95× with). Two slowed seeding runs stored 0 rows, so the guards
  held. **Corrected 2026-12-13 (R1401):** these ratios count every dropped test. By SUFFIX-C's whole calls, Q2's net is about
  +3.6 s, and Queue would not qualify after Q1.
- E-Documents' "loss into gain" with reuse is not yet measured (R1346).

**This spec adds the half that drops tests (`LETHAL_BC_REACH_PRUNE=on`, today refused by name):**
1. a narrower SUFFIX that drops only whole planned calls (§1), measured offline to keep almost all of the saving;
2. which files qualify for acting, by a measured net (§2);
3. the acting walk (§3);
4. the audit of pruned mutants, whose dropped tests still run (§4);
5. what happens on any disagreement (§5);
6. a fixture gate that must show 0 dropped kills, and must exercise the disagreement path (§6);
7. the slowdown and evidence rules, carried over unchanged (§7).

## 1. SUFFIX drops whole calls only (SUFFIX-C)

**The residual risk SUFFIX carries today (PR-577 r2 §3, "residual risk A").**
- A reaching test runs the mutated code and leaves state behind. A later test, which does not reach, reads that state
  and fails.
- That is a kill today, and SUFFIX would drop it, since the later test never reaches.
- The audit only samples this risk. 0 of 2,123 decided kills on a partner project had this shape (PR-575), but the shape is real
  (R206's 8 warm-only kills).

**The state that carries it**, and where:
- **Session state** (SingleInstance codeunits, other in-session state) lives only inside one call: every planned call
  starts a fresh session (PR-646 §3).
- **Cross-session state** lives longer. **MEASURED on BC 28.4 through LethAL's RunMany** (step 0 on bc1, the XC probe
  and P1/P2 on bc3, 2026-12-05; `/coord/handoff/PR-671/step0/result.md`, `/coord/handoff/PR-671/xcprobe/result.md`):
  the per-method test isolation rolls back rows, isolated storage and a sequence the test creates (bc1, nothing
  committed), and a test's own `Commit()` (bc3); rows, with and without a commit, are rolled back even under
  `RequiredTestIsolation = Disabled` (bc3, P2: LethAL's runner does not honour the opt-out; only rows were measured
  so). It does NOT roll back `NumberSequence.Next` on a sequence that existed before the test: that advance reaches a
  later session, another mutant's run and a run with nothing active (as al-runner issue #10315 recorded through the
  dev endpoint). So state DOES cross sessions, through number sequences (No. Series numbering in real suites, R1326).
- **Why that cannot cost a kill (the premise, r7).** On bcdev a failure is `killed` only if it passes R577
  (`killsMustReproduce`, set on bcdev since R582): the unmutated confirmation must PASS, and a re-run UNDER the mutant
  in the kill's own context (alone at position 1, or its own call's prefix replayed at k > 1) must FAIL again. A test
  SUFFIX-C drops sits in a call after c(r), so its own call holds no reaching test: in neither re-run does the mutated
  code execute. A failure it owes to state the mutation carried from an EARLIER call therefore either reproduces
  unmutated (`unstable`) or does not reproduce under the mutant (`kill-not-reproduced`). So SUFFIX-C cannot drop a
  reproduced kill, **except through a test whose outcome or path depends on the VALUE of cross-session state**
  (review r7b MINOR 1, from code, not measured). Two shapes: (a) the test's outcome flips with the value (say, a No.
  Series number's parity), so the mutant's extra step makes it fail, its own step makes the confirm pass, and the
  reproduction fails again: REF scores `killed`; (b) the test's PATH depends on the value, so "not reached", read from
  unmutated runs, no longer holds in REF, and its reproduction does run mutated code. Both under-report (a kill read as
  a survivor, never a false kill); the 1-in-N audit samples them, and §8's DO A/B would show them as verdict
  differences.
  - **Guarded by name:** the prune refuses a backend without `killsMustReproduce` before the baseline
    (`bc-reach-prune-kills-must-reproduce`); `bcdev-backend.test.ts` "R582: bcdev declares the kill-reproduction
    rule" pins bcdev's flag; `pr606-prune-walk.test.ts` "PR-671 §1 premise" pins, on the PLANNED layout the prune
    uses, that a kill at k = 2 of planned call 2 is confirmed and reproduced on call 2's prefix only (U7 pins the
    chunked path). A change to any fails by name and re-opens this premise.
  - **The state measurements re-open only the size of the remaining effect** (next bullet): a change to the control
    app's runner, or a BC build that honours the opt-out, means re-running the probes.
- **What a cross-session carry CAN still do:** besides the value-dependent shapes above, REF scores the mutant
  `unstable` or `kill-not-reproduced` (an `error`), and a pruned walk, having dropped the failing test, scores it
  `survived`. Not a lost kill, but one more survivor where REF had an error. **Measured: 0 of 1,612 eligible shadow rows** (1,745 rows in all) over the 7 shadow stores of
  `callrule.out` (below) had a REF cause `unstable` or `kill-not-reproduced`, and no mutant's failure note names either. The
  1-in-N audit (§4) samples it.

**The rule, SUFFIX-C.** Let r be the last test in S that is reaching or undecided, and c(r) its planned call. Drop only
the decided non-reaching tests in calls AFTER c(r). Tests after r in c(r) itself are kept.
- So no dropped test ever shares a session with a test that ran the mutated code. That closes the session path of
  residual risk A by construction, not by sampling.
- The cross-session path cannot cost a reproduced kill either (the premise above), except through a value-dependent
  test; that, and an error read as a survivor, is sampled by the audit (§4), at 1 in N. Not seen on measured partner-project areas: the shadow legs P1, A2 and P3
  found 0 dropped kills over that project's measured pairs (7,286 on E-Documents Mgt alone).
- E0 is unchanged: no test reaches, so no mutated state exists to carry.
- A note `[bc-reach-pruned: suffix N]` names the dropped count, as PR-577 r2 specified.

**What it costs, measured offline** (`callrule.out`, every eligible shadow row, the scorer's own skipped-time rule):

| store | E0 | SUFFIX today | SUFFIX-C | skipped today | skipped with SUFFIX-C |
|---|---|---|---|---|---|
| Email (PR-613) | 71 rows | 34 rows | 26 rows | 19,972 s | **19,596 s (98%)** |
| E-Documents (PR-646 A2) | 8 | 25 | 25 | 1,168 s | **1,168 s (100%)** |
| E-Documents (PR-657 D1) | 8 | 25 | 25 | 650 s | **650 s (100%)** |
| Subscribers (PR-613) | 68 | 116 | 6 (0 s) | 549 s | **481 s (88%)** |
| Queue (PR-657 Q1 / Q2) | 8 | 44 | 0 | 58.9 / 58.4 s | **13.1 / 18.4 s (22–32%)** |

- Every E-Documents dropped tail already sits in later calls: P2 isolates the order-dependent test in its own call, and
  the tail follows it.
- On Queue, every SUFFIX tail sat in the last kept test's own call (0 of 44 rows drop a later call), so SUFFIX-C keeps
  only E0's saving there. Queue's whole saving was small (about 59 s per run), and it was the most exposed to the
  session path.
- 0 kills in any store were by a test in c(r)'s own tail. That is expected, not proof: those tests ran only when the
  walk had not yet stopped at a kill.

**Why SUFFIX-C and not plain SUFFIX** (mantra 1, 2): it removes a class of lost kill outright, for about 2% of Email's
saving, none of E-Documents', and most of Queue's very small one. The field's name for this is test dependence in
regression test selection: tests that share state must be selected together (mantra 36). The planned call is our unit
of shared session state.

**Shadow rows record both decisions** (`decision` and a new `decisionC`), so later stores can re-price the choice.

## 2. Which files qualify for acting

**Qualification is a cost gate, never a safety gate.** Verdict safety comes from the rules (§1), P2's forced keep, the
audits (§4) and the disagreement path (§5). A wrongly qualified file costs time; it cannot move a verdict that the
audit would not catch, at the audit's stated share.
- **One exception, already accepted:** a non-acting file's mutants run in planned calls (below), not in today's
  chunking. A planned layout can move a verdict by itself, as P1, A1 and A2 measured against layout-only legs. That is
  the `plan` layout's own effect, ruled on with PR-606, not a prune effect. §6 and §8 therefore compare against `plan`
  and `shadow`, never against prune-off.

**The unit is a source file of the target** (the Dispatcher finding: one file of an area paid, the other never could).

**The record.** At the end of a shadow run with the double replay (the only kind that seeds, PR-653 §2.3), LethAL
writes one qualification row per file to the evidence store, in a new table `bc_prune_qualification`:
- the file path, and a sha256 of its source text;
- the key parts of PR-653 §2.1 that are not per-sequence (server, `server_generation`, `databaseId`, the test app's
  proven hash and dependency fingerprint, the installed-app fingerprint, `bcBuild`, `controlVersion`, session backend,
  coverage mode, `workDate`);
- eligible rows, rows with E0, rows with SUFFIX-C;
- `skippedMs` under SUFFIX-C;
- each sequence key the file's eligible mutants used, with that key's double-replay time;
- `recorded_run`, `recorded_at`.

**A shadow run that triggered the slowdown monitor, or was quarantined, writes no qualification**, as it writes no
evidence (§7).

**The decision, per file, before the batch's first mutant:**
1. **No record on this lineage with this file's sha256:** the file is NOT acted on. Unknown is not no (mantra 5); here
   the safe reading is "run as today". The report names the file and the reason ("no qualifying shadow run").
2. **Rows with E0 or SUFFIX-C = 0** (the Dispatcher rule): never acted on, at any cost. Its mutants pay no replay.
3. **Otherwise, the expected net:**
   `net = skippedMs × (1 − 1/N) − Σ over its keys of cost(key)`, where
   - N is the audit share of §4 (a tenth of the pruned mutants also run in full);
   - cost(key) is half its double-replay time if the key is a hit in the evidence store and among this run's reuse
     audits, 0 if it is a hit and not audited, and half its double-replay time (one live replay) if it is a miss;
   - a key shared by several files is charged in full to each. That can only disqualify, never qualify.
   - The file is acted on when net > 0.
4. **A record older than 7 days**, the PR-653 age cap: not acted on.
5. **A file disqualified by a prune-audit mismatch (§5)** is never acted on while its sha256 is unchanged.

**What a non-acting file's mutants do.** They run in planned calls with no replay and no decision, which is what
`plan` mode does today. So one batch keeps one layout rule, and no replay is paid where it cannot pay back.

**Expected, from measured stores** (not pre-committed; §8's acceptance pre-commits per area):

| file or area | skipped (SUFFIX-C) × 0.9 | replay cost with reuse hits | net | acted on |
|---|---|---|---|---|
| Email (f4-a scope) | about 17,640 s | about 190 s (3 of 9 keys audited) | about +17,450 s | yes |
| Subscribers | about 433 s | about 50 s (5 of 18) | about +380 s | yes |
| E-Documents Mgt | 585–1,051 s | 130–431 s (2 of 7) | about +455 to +620 s | yes, with reuse only |
| E-Documents Dispatcher | 0 | — | — | never (rule 2) |
| Queue | 12–17 s | about 15 s (2 of 6) | about −3 to +2 s | marginal: decided by the run's own figures |

- With every key a miss (no reuse), E-Documents Mgt nets +57 s at D1's speed and −217 s at A2's: not acted on. That is
  why reuse matters there (R1346).

## 3. The acting walk

Per mutant, in its batch (PR-646's loop and PR-653's lending are unchanged up to the decision):
1. **Evidence:** a lent entry (a reuse hit that passed §2.2's conditions of PR-653), or a live SINGLE replay through P2's
   loop. Acting never runs the double replay and never writes evidence (PR-653 §2.3).
2. **Decide** with `decideShadow`'s rules and SUFFIX-C (§1). `deviated` is not yet known, so it is not an input.
3. **The walker gets the FULL ordered S and its full plan,** exactly as an unpruned (`plan`-layout) walk does. Pruning
   is one extra stop condition, never a different send path (review S1).
4. **The stop, and where it sits (delta S1).** Inside `coveringRuns`, at the top of its loop, AFTER the plan cursor
   check (the check that sets `offPlan`), through a predicate the consumer passes in: the walk's state below lives in
   the consumer, which sets each part while it handles a step, before the next pull. It fires only when `plan.next` is
   the index of the call after c(r). A `complete` c(r) with every method run produces that; so does the `!fits`
   branch for a method sent alone, which advances `plan.next` before it yields whatever the outcome (review r3). That
   second case is safe only through the checks below (`notReproduced` and the every-step-passed catch-all), so a unit
   test pins it. The pull model places the stop after R206's warm confirmation and R577's reproduction of anything
   c(r) answered. It stops and drops the remaining calls only when ALL of these hold at that moment:
   - the walk is on its plan (no `offPlan`: no cap, no session partition change, no retry, no hung-session stop), and
     the cap-edge rule (PR-585 r4a §3.1) would not have stopped before the first dropped call;
   - nothing is held: no `held` timeout (PR-51) and no held error;
   - `notReproduced` (R577) and `refusedPending` (R639) are unset;
   - no codeunit was blanked or skipped (R688's `skip` is empty), and no PR-600 capped alone re-run is pending;
   - PR-538's `aloneQueue` is empty (an unstable kept test waits there to run alone; `feed` drains it before each
     pull, so the check is redundant today and kept as a guard against a reorder);
   - the run's shared prune stop flag (§5) is unset;
   - the walk is not closed (the PR-108 hang cap) and not killed;
   - **the catch-all:** every step yielded so far was a `pass`. Any other step means the unpruned walk may still act
     on it, so the walker keeps pulling.
   - E0 is the same stop with c(r) = "before the first call".
5. **Otherwise the walker keeps pulling,** with no stop and no re-send: a departure from the plan, a held end, a
   closed walk and a kill then behave exactly as in an unpruned walk, because they ARE the unpruned walk.
   - A kill in or before c(r) ends the walk as today; no call after it would be sent unpruned either.
   - A mutant that passed the stop's checks and stopped is a **pruned survivor**: every kept test passed or the
     mutant ran nothing (E0). Those are the only verdicts pruning can produce.
   - A stop that did not happen because a check failed gets the note `[bc-reach-prune: not stopped, <check>]`, and
     the report counts them by check.
6. **E0 attestation (PR-577 r2 §3, S5; r9):** an E0 stop sends no covered call, so it stands only once the batch's §G
   ledger is clean (some covered run of the batch attested the deployed binary). Until then an E0 mutant's walk runs
   unpruned, noted `[bc-reach-prune: not stopped, e0-unattested]`, and its covered calls earn the attestation. A
   SUFFIX-C walk sends its kept calls, which attest by themselves. No pick and no look-ahead.
   - **The bound (r9):** at most one unpruned E0 walk per batch whose unpruned walk attests. The case is an E0 mutant
     that comes before the batch's first SUFFIX-C walk (S5 would have waited for that walk). If the unpruned walk does
     not attest, the next E0 mutant runs unpruned too: safe (nothing is dropped), and §G judges the batch as without
     the prune. Pinned by the all-E0 test: of two E0 mutants before any SUFFIX walk, the second stops.
7. **The store** keeps, per pruned mutant: the decision, `prunedTests`, its ordered S and its plan (the calls), so §4's
   batch-end audit can replay exactly that walk, and §5 can find every pruned survivor.
   - **In `on` mode the prune marker and the mutant's row are written by ONE store method, in one transaction, called
     from `commitRecord`; `mutant-scored` is emitted only after that method returns** (delta S2; reviews r3, r4).
     Wrapping today's `record()` would not do: it emits `mutant-scored` inside itself, straight after `recordMutant`.
     - Today `recordPruneShadow` runs at the end of the covering loop, before the `signalled` break (which drops the
       mutant unrecorded) and before `sink.finish` (which can drop the commit when another lane stops). Kept there, a
       marker could exist with no mutant row, or the reverse.
     - So: no marker without its row, and no row of a pruned survivor without its marker. A failed write of either
       fails the run loudly, by name.
   - **The marker's key** is (batch index, mutant id) plus the full site key and the batch's artifact id, because
     mutant codes restart in every batch (`assignMutantIds`).
   - **The `mutant-scored` event carries the marker,** so the fold knows which rows are pruned survivors (§5).

**The attempted-set guard (MINOR).** The tests the guard wants are the full S minus `prunedTests`, and `prunedTests`
must equal the tests of the dropped planned calls, exactly. Any other difference is today's
`group-coverage-incomplete`.

**R1174 re-walk (MINOR).** The prune stop applies to the FIRST walk only. A re-walk is never pruned. If the first walk
was pruned and a re-walk kills, its `LEDGER_ORDER_SURVIVED` note says the first walk was PRUNED ("survived its kept
tests in the kill ledger's order"), not that it ran its full S. Whatever the re-walk ends with, the row was scored by
an unpruned walk, so its marker says "not a pruned survivor" (review r4), and §5 never moves it to the bucket.

**Carried over from PR-577 r2 §6 without change:** the full S for the attempted-set guard, R1174's crossing check and
its no-ledger order, `contributed`, and `coveringTests`; `prunedTests` as a separate field; the kill ledger (SUFFIX-C
keeps every kill's test); R206's warm confirmation of a kill replays the kept prefix; `hybrid-gate.ts` refuses a pruned
run.

**Refusals,** each by name before any call (existing ones kept):
- `on` without `bcdev.replayEvidenceStore` (`bc-reach-prune-reuse-no-store`): the qualification lives there;
- `on` with `LETHAL_BC_REACH_PRUNE_DOUBLE_REPLAY=1`: acting never seeds;
- control below N, a ceiling above 420 s, a hosted target, a backend other than bcdev (PR-585 r4a);
- `--resume` of a prune run, as today (PR-646 §6). Resume support is a follow-up, not this spec.

## 4. The audit of pruned mutants (dropped tests that still run)

There are now two audits. They check different things, and both stay:
- **The reuse audit** (PR-653 §2.4, unchanged): a quarter of the lent keys re-replayed UNMUTATED before the batch's
  first mutant. It checks the EVIDENCE.
- **The prune audit** (PR-577 r2 §5, changed below): some pruned mutants also run their dropped tests, MUTATED. It
  checks the RULE, including the cross-session part of residual risk A that SUFFIX-C leaves.

**Where the risk is.** By §3 steps 4–5, pruning produces only pruned SURVIVORS: walks that stopped at c(r) with every
kept test passed, E0 included. Every other end is the unpruned walk. So the audit samples pruned survivors only.

**Which mutants:**
- 1 in N pruned survivors, N = `LETHAL_BC_REACH_PRUNE_AUDIT` (1 to 100, default 10). The pick is a hash of the full
  site key. For a picked mutant the stop of §3 step 4 is simply not taken: the walker keeps pulling, so the audit IS
  the unpruned walk, in the same state, with no re-send.
- **At least one per acting file per batch:** at the batch's end, if the hash picked none of a file's pruned
  survivors, its first pruned SUFFIX-C survivor in run order (or else its first E0 one) is audited then, by re-running
  its FULL S, mutated, kept calls then dropped calls, from its stored order and plan (review S2).
  - That run is in a later state than the mutant's own walk: other mutants have run since. So it checks the rule in a
    nearby state, not the walk's own one. The report labels these audits "batch-end".
  - **It is EVIDENCE about the rule, never a verdict** (revision 5). Its result goes to the audit record (its own
    table, with its test rows), never to `mutants` or `test_results`, the slowdown monitor, the run-wide kill ledger
    (a ledger entry would reorder later mutants' tests), `testCosts`, or any per-test timing or ceiling sink (review
    r5). It is driven by its own consumer, not the walk's. The mutant's
    row is not touched: a match leaves the pruned survivor standing; a mismatch takes the mismatch path of §5, which
    moves that mutant, like every other pruned survivor, to `prune-unchecked`.
  - **It never runs on an unsafe or degraded tier:** not while `safety.isUnsafe` is set, a degraded window is open, or
    the batch's slowdown monitor has triggered. Such a minimum audit is inconclusive (below).

**Match** (every one must hold; the verdict recorded is the full S's):
- every dropped test passed, so the verdict is still `survived`;
- no dropped test reached the mutated line (its per-test reach). An unanswered or missing reach for a dropped test
  counts as a MISMATCH, never as "did not reach" (MINOR).

**Inconclusive (delta MINOR):** a dropped test that ends in a transport `error`, an infrastructure refusal or a stranded
session gives no answer either way. That audit is "inconclusive": the mutant's verdict is the full run's, as always;
it is not a mismatch and disqualifies nothing; it does not count toward the batch's minimum, so the file's next pruned
survivor is audited instead; and the report counts inconclusive audits by cause.
- **If no later pruned survivor exists** (a file with one, like ON-MIN's named file), the file is unaudited for that
  batch. That is never silent: the warning `bc-reach-prune-audit-minimum-not-met` names the file and the batch, and
  the report counts them.

**PR-577 r2's order-dependent exception is withdrawn.** P2 keeps every test of `od` by force, so a dropped test always
passed in the unmutated replay of this layout. A dropped test that fails under the mutation is exactly the lost kill the
audit exists to find, so it is a mismatch, never an exception.
- **Its cost (MINOR):** with lent evidence, `od` comes from an earlier run. A test that is order-dependent only in
  THIS run's state then shows as a mismatch, stops pruning, and disqualifies its file until the source changes. That
  is the safe direction; it costs time, and the report names the test so the owner can judge it.
- **No confirmation (r8, orchestrator's ruling on M4):** any `fail` or `timeout` of a dropped test under the mutation is
  a mismatch, in the walk audit and the batch-end audit alike, with no confirmation call. A mismatch whose failure
  was NOT a confirmed kill (unconfirmed fail or timeout, `unstable`, `kill-not-reproduced`, `timeout-unconfirmed`)
  is flagged `unconfirmed` in its audit record, and the audit counts those as their own figure, so a run whose
  flaky tests disqualify many files is revisited with data.

## 5. On any disagreement

**A reuse-audit mismatch** (PR-653 §2.4.6, unchanged): the lineage's entries are marked stale, reuse is off for the
run, and every sequence replays live. It happens before the batch's first mutant, so no decision has used a lent entry.
- Then §2's qualification is computed again, with every key a miss. A file that no longer pays runs as `plan`.

**A prune-audit mismatch** (the rule or the evidence was wrong for a mutant that was pruned):
1. **Pruning stops for the whole run,** every lane included (one shared flag, PR-577 r2 §5).
2. **Reuse is off, and the lineage is staled,** as for a reuse-audit mismatch. The evidence cannot be told apart from
   the rule as the cause.
3. **No mutant is re-run inside the run. Every pruned survivor of the run, in every batch, becomes `error` with the
   cause `prune-unchecked`** (revision 5, replacing revisions 2–4's in-run re-run).
   - **Why:** each in-run re-run design gave a new false-kill path or a silent gap under review: a re-run in a
     different deployed build (r3's BLOCKER), a re-run row that escaped the degraded-window drop (r4's BLOCKER), a
     double re-run of the minimum audit, a marker without a row, and a verdict state the store does not have. They share
     one cause: writing a second verdict into a row that is already committed. LethAL already has a correct way to
     give these mutants unpruned verdicts: a fresh run of their files, which are now disqualified and so run unpruned
     (§2 rule 5). The orchestrator's "full re-run" is therefore that fresh run, and this run says so (mantra 1, 3, 13).
   - **The mechanism is the existing invalidation path,** never an update of one row's verdict:
     - **A typed event, `prune-audit-mismatch`,** (run id, the mutant, the batch, the dropped test, the failed check) is
       written when the mismatch is found. It is not the warning.
     - **The store** turns every row of this run whose prune marker says "pruned survivor" into `error` with cause
       `prune-unchecked`, in ONE UPDATE in the style of `invalidateBatch`. It runs at the mismatch, and again at every
       batch's teardown and at the run's end, so a row committed after the flag (another lane) is caught too.
     - **The fold** applies the event in a second pass, as it does `batch-invalidated`, to every outcome whose
       `mutant-scored` carried a pruned-survivor marker. A report rebuilt from events gives the same rows.
     - **Store and fold agree on the CAUSE too, by a fixed precedence (r8, replacing r5's "first update wins"):** a
       degraded window or a batch invalidation beats `prune-unchecked`, whatever the order. The prune UPDATE turns only
       `survived` rows; `invalidateBatch` and `markDegradedWindow` skip a row already `error` EXCEPT one whose note
       begins `[prune-unchecked]`. The fold runs the prune pass first; the window and invalidation passes skip a
       caused error except `prune-unchecked`. Either label is a caused `error` outside the score; the stronger claim
       is kept.
     - **The cause in the store** is the `failure_note` prefix `[prune-unchecked]` (the store has no cause column). The
       report's cause is `prune-unchecked`, with an entry in `ERROR_CAUSE_INTERPRETATIONS`, a bump of the explain
       contract version (explain.ts requires one for every new cause value), and the caveat's entry in
       `CAVEAT_INTERPRETATIONS` with its counts.
     - A caused `error` is already outside the score and its denominator, and `applyBatchInvalidations` keeps a caused
       error, so no row is counted twice.
   - **This is the orchestrator's "own bucket" condition, met by an existing state** (review r4: the store has no
     `pruned-unchecked` verdict, so a new one would ripple through every store reader). The summary counts the bucket
     by its cause, by file, and names it in the caveat.
   - **No row from a lost or invalidated batch changes;** its `error` stays.
   - **The mismatched audited mutant itself** ran its full S in its own walk (§4: the audit IS the unpruned walk), so
     its verdict is an ordinary unpruned one and stays. A batch-end minimum audit's mutant is a pruned survivor, so it
     joins the bucket.
   - **The cost** is nothing extra in this run. The fresh run of the disqualified files costs their unpruned time.
4. **Every file with a row in the bucket, and the mismatched mutant's file, is disqualified** (§2 rule 5) while its
   source is unchanged (review r5). Disqualifying only the mismatched file would leave the bucket's other files
   qualified, and a "fresh run" of them would prune the same mutants again. The disqualification is written to
   `bc_prune_qualification` explicitly; it does not rely on the lineage being staled. Each such file is listed in the
   report with the scope a fresh run needs (`--only` per file), and that run is unpruned there because the file is
   disqualified.
5. **The warning `bc-reach-prune-audit-mismatch`** names the mutant, the dropped test, which of §4's two match checks
   failed, and how many rows went to the bucket, by file.
6. **The run ends with its own exit code,** which a driver must not read as a pass. It is chosen whenever the
   `prune-audit-mismatch` event exists, whether or not the bucket is empty. Its place in `exitCodeForReport`'s order
   is: quarantine (3) > prune mismatch > all-errors (4) > time budget (7) (review r5). So the bucket cannot hide the
   mismatch behind all-errors, and a budget-stopped mismatch run still exits with the mismatch code. The caveat names
   every one that applies.
7. **In a run with no mismatch,** a pruned survivor is an ordinary `survived` with its note, as §3 specifies.

**A run stopped by a budget or a signal after a mismatch** still exits with the mismatch code. The UPDATE runs at the
mismatch itself, so every pruned survivor committed by then is already in the bucket. One committed later is caught by
the next teardown or run-end UPDATE, and the fold's second pass catches it in any report rebuilt from events.

## 6. The fixture gate (`itest:bcdev-prune`)

**On a leased BC server like every BC gate**, with a scratch evidence store per gate run. A new gate is proven nowhere
until its frozen figures are recorded (R332) and reproduced on a named server: **its first proof is on `bc1`** (it
carries the `itest:bcdev` family this gate extends, and step 0 measured there; bc3 was re-provisioned on 2026-12-05
and needs its gates re-proved first). The landing adds `itest:bcdev-prune` to bc1's row of docs/gates/servers.md's
proof table, with its log; any other server needs its own proof before it runs there. Since r7 the fixture writes no company data: it plants no cross-session carry (below), so it needs
no scratch number sequence and no clean-up app. **The bc3 standing pattern, q-20261205T144403-b09f77b6** (kraken's yes
for a sequence-writing gate on bc3 only), **is not needed after r7**; the probes' approvals (q-20261205T142158-2f74b23c,
q-20261205T143902-f8117128) stay on record for step 0's evidence. If a later revision plants a sequence again, it needs
that pattern's steps (a start check for leftovers, clean-up on every exit path, an Exists proof) and a fresh look at
its scope.

**Step 0's measurement** (bc1, BC 28.4.53241.56590, 2026-12-05; `/coord/handoff/PR-671/step0/result.md`; RunMany with
nothing active, each kind alone, uncommitted only):

| state a test left | next method, same session | a new session |
|---|---|---|
| GlobalLanguage | carried | gone |
| SingleInstance codeunit value (target app and a dependency) | carried | gone |
| WorkDate | reset | gone |
| NumberSequence, IsolatedStorage (Module) | rolled back | gone |
| table rows (tests app and target app) | rolled back | gone |
| (bc3) a row the test COMMITS, with a mutant active | rolled back | gone |
| (bc3) rows, with and without a commit, under `RequiredTestIsolation = Disabled` | rolled back | gone |
| (bc3) `NumberSequence.Next` on a sequence that existed before the test | **carried** | **carried** (also into another mutant's run, and with nothing active) |

So SC is real (language, SingleInstance), and the cross-session carrier is a pre-existing number sequence (§1, which
explains why it cannot cost a kill). **Every NEW test codeunit of the fixture declares `TestPermissions = Disabled`** (as
`DataTests` does; r10: every codeunit of `sandbox-prune-tests` is new, and `sandbox-reach` is untouched): without it the test permission
mock refuses every write, so a fixture write measures nothing (step 0's run 2; a `Permissions` property gave only
`IndirectInsert`).

**The fixture** (r10) is a new pair, `sandbox-prune` and `sandbox-prune-tests`, with `sandbox-reach`'s shapes (PR-298:
unreached U, reached R and state-reached S sites, a SingleInstance flag) and one planted shape, in a new procedure:
- **SC, the session carry:** a reaching test leaves session state under the mutation, and a NON-reaching test after
  it, IN THE SAME planned call, fails on it. The mutant is killed by the non-reaching test when unpruned.
- The planner's call boundaries are fixed by the tests' budgets. The fixture's tests are sized so that SC's pair lands
  in one call, and the gate asserts the plan it got.

**No cross-session fixture (r7; review r7 B1/B2).** A planted carry would give an `error`-vs-`survived` difference the
audit could find, but it cannot be planted reliably: LethAL, not the fixture, sets the covering order, so a leftover
step reaches other mutants' walks and baselines (r7 B2), and a value-dependent planted test would need a company-level
sequence on the server. So the audit legs pre-commit 0 mismatches, and **live detection of a mismatch is pinned by
unit tests only** (4 and 5 below); no live gate shows the audit finding one on BC.

**The legs** (each fresh, the same LethAL commit, ONE lane):
- **REF:** `plan`, the planned layout with no replay and no drop. The reference (review S4): it has ON's layout, so
  criterion 1 compares the prune alone. Prune-off (today's chunking) is not a reference.
- **SEED:** `shadow` with the double replay, seeding the scratch store and the qualification.
- **ON:** `on`, default audit share.
- **ON-AUDIT:** `on`, with an audit share N and site keys chosen offline so that the hash picks at least the
  pre-committed number of pruned survivors (not all of them: at N = 1 nothing would be pruned). The fixture's files
  must still QUALIFY under that N (review r3): the pre-commitment states each file's expected net under each leg's N,
  and a leg in which a file does not qualify fails by name.
- **ON-MIN:** `on` with `LETHAL_BC_REACH_PRUNE_AUDIT=100`, with site keys chosen offline so the hash picks none of one
  named file's pruned survivors. It reaches §4's batch-end minimum audit for that file (review S2).
- **`od` in every leg** (delta MINOR): the fixture is built so that no test is order-dependent; each leg prints its
  batch `od`, and the pre-commitment requires it empty in every leg. Otherwise REF (no replay, so no `od`) and ON
  (which isolates `od` tests) would run different layouts.

**Pre-committed pass, per mutant on the full site key, with row counts printed and a non-zero population for every
check** (mantra 9; an empty-vs-empty match fails):
1. **ON equals REF** on verdict, `killingTest`, `cause` and `killPosition`, for every mutant in ON's scope.
2. **0 dropped kills:** no mutant's REF killer is in ON's `prunedTests`, compared on the qualified key
   (`killingTestRef`), never on the bare `killingTest` name, which would never match a key and pass empty.
   - The population must contain the risk: at least the pre-committed number of REF kills whose ON decision is
     SUFFIX-C with a non-empty dropped tail, and SC's mutant among them, KILLED in ON by its same-call reader.
3. **ON pruned what was predicted:** its E0 and SUFFIX-C counts and its pruned survivors equal the pre-committed
   figures, and each is above 0.
4. **ON-AUDIT audits and matches:** at least the pre-committed number of pruned survivors are audited, by name, and
   0 mismatch: no `prune-audit-mismatch` event, no cause `prune-unchecked`, no disqualified file; every verdict equals
   REF's. Any mismatch is a BLOCK.
5. **ON-MIN reaches the batch-end audit:** exactly one batch-end audit for the named file, by name, matching, and no
   `mutants` or `test_results` row and no kill-ledger entry written by it.
6. **SEED's qualification:** the fixture's files qualify as pre-committed, including one file with 0 skippable rows,
   which must be reported as never acted on.

**Not exercised live, pinned by unit tests:** §4's second match check (a dropped test that reached). The fixture cannot
plant wrong evidence without planting a defect in the evidence path itself.

The gate's figures are frozen by R332's procedure. A differing verdict is a BLOCK. (Mantra 4's "a new gate starts
advisory" is about gates that judge a user's project. This gate judges LethAL's own prune, like every frozen gate.)

**Unit tests pin what the gate cannot reach** (each red-checked, both directions where a guard has two):
1. SUFFIX-C against plain SUFFIX: a same-call tail is kept, a later-call tail is dropped; with plain SUFFIX the SC
   fixture's kill would be lost (the red check).
2. Qualification: each of §2's rules, one test each; a shared key charged to both files; a triggered shadow run
   writes no record.
3. The acting walk (a call counter on a stateful fake): a clean walk stops after c(r); each of §3 step 4's checks,
   failing alone, makes the walker keep pulling, with a call sequence equal to the unpruned walk's (a `cap` in a kept
   call; a held timeout; a held error; `notReproduced`; `refusedPending`; an R688 skip; a pending PR-600 re-run; the
   PR-108 closed walk, which sends nothing more in both); a kill before c(r) ends the walk as today; E0's attested
   run comes first; the attempted-set guard reads full S minus `prunedTests`; an unstable last test of c(r), queued
   for PR-538's alone re-run, means no stop; a c(r) that ended by `failure` or `cap` means no stop; a step that was not
   a `pass` means no stop; a failed prune-marker write in `on` mode fails the run; a single-method `!fits` call whose
   kill does not reproduce (`notReproduced` set, `plan.next` already advanced) means no stop.
4. The prune audit: the hash pick applies only to pruned survivors and makes the walker keep pulling; the batch-end
   minimum replays the full S from the stored order and plan, as audit evidence only; each of the two match checks
   failing alone; an
   unanswered reach is a mismatch.
5. The mismatch path: the shared stop flag across lanes; the `prune-audit-mismatch` event; the UPDATE turns exactly
   the run's pruned-survivor rows into `error` / `prune-unchecked`, in every batch, **including two batches with the
   same mutant code** (keyed on batch and mutant code, never on the code alone; r8: a `mutants` row has no site key, and the batch and
   the code identify one row of a run), and leaves non-pruned rows, a
   re-walked row and a lost or invalidated batch's rows unchanged; a pruned survivor committed after the flag by
   another lane is caught by the teardown or run-end UPDATE and by the fold's second pass; the fold of the events and
   the store give the same counts AND the same cause, with the prune, window and invalidation updates in either order
   (r8: a window or invalidation wins over `prune-unchecked`); the score and its denominator exclude the bucket; the only rewrite of a
   `mutants` row the prune makes is that UPDATE to `error`, and it never writes `test_results`; an inconclusive audit
   is neither a mismatch nor counted, and a missing minimum warns by name; the batch-end audit writes only its audit
   record (no `mutants`, `test_results`, kill-ledger, `testCosts` or timing write) and is skipped on an unsafe or
   degraded tier; the marker and the row are written by one store method before `mutant-scored` (a signalled mutant
   writes neither); staling; every bucket file disqualified, not only the mismatched one; the exit-code order
   quarantine > mismatch > all-errors > time budget, including a mismatch with an empty bucket, after a signal, and a
   run the bucket turns all-errors.
6. R1174: a pruned first walk followed by a re-walk kill carries the qualified note; the re-walk is never pruned.
7. The refusals of §3, and `bc-reach-prune-kills-must-reproduce` (§1) for `shadow` (built) and `on` (with step 3),
   checked again where the batch's prune is built (`pruneBatchOf`), beside its control-version check.
8. A source scan: no verdict path reads `bc_prune_qualification`.

## 7. Carried over unchanged

- **The slowdown trigger (PR-466) and the evidence rules (PR-653 §2.3):** no evidence and no qualification is written
  from a batch whose monitor triggered, or from a quarantined run; replay rows never feed the monitor; acting mode's
  minimum-sample rule (PR-577 r2 §6).
- **New for acting, the same rule's other side:** from the moment a batch's monitor triggers, that batch prunes no
  further mutant. Evidence measured on a slowing tier is not trusted for a decision, as it is not trusted for storage.
- P2's `od`, its loop, and its forced keep; PR-653's key, layout conditions, age cap, reuse audit and staleness.
- The 420 s ceiling, P = 30 s, the grace, `bcReachLine`, the union of warm and cold evidence, codeunit-only
  eligibility.

## 8. Acceptance after the build (pre-committed separately)

- The fixture gate of §6, on a leased server proven for it.
- **A live A/B on DO** per PR-577 r2 §8 (B = `on`, A = `shadow` on the same commit and baseline), on a DO server whose
  tier does not age within a run (R1346 checks bc4 first). Every key's verdict and `killingTest` equal; 0 audit
  mismatches; the pruned counts within the pre-committed band; B's wall time reported per area.
- The default stays off. The orchestrator decides any default.

## 9. Report

- Per mutant: `prunedTests`, the decision (E0 or SUFFIX-C), audited or not, and the audit's result.
- Per run: the qualification table (file, rule, expected net, acted on or why not); rule counts; skipped seconds;
  audits; any mismatch.
- A caveat that the cross-session remainder of residual risk A is SAMPLED at 1 in N: a test whose outcome or path
  depends on the value of cross-session state, and an `error` read as `survived` (§1).
- After a mismatch: the `prune-unchecked` rows of §5 step 3 (caused `error`, outside `survived` and the score's
  denominator), counted by file in the summary, with each file's scope for the fresh run.
- This is the full SessionReport ripple of CLAUDE.md (events, fold, report, schemas, snapshot, sample reports).

## 10. Build order (each step with red tests, review, then gates)

0. DONE 2026-12-05: the state kinds on bc1, and on bc3 the commit, opt-out and sequence probes (§6's table); r7's
   premise (§1) replaces a cross-session fixture, and the prune's refusal without `killsMustReproduce` is built
   (branch lethal/pr-671).
1. SUFFIX-C and `decisionC` on shadow rows (shadow only; no verdict changes). Re-score the stores of §1 with the
   built code and compare with `callrule.out`.
2. The qualification table, written by seeding shadow runs.
3. The acting walk, the prune audit and the mismatch path, behind `on`.
4. The report fields and caveat.
5. The fixture gate, then the orchestrator's ruling, then §8's A/B.

## 11. Not in scope

- Resume of a prune run.
- Tables, pages and reports (codeunit-only eligibility stays).
- Tuning N, the age cap or the reuse audit's quarter.
- A control-app hash of the installed apps (PR-653 §7's follow-up).
