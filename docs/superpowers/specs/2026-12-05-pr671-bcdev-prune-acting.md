# PR-671: acting on the bcdev reach prune, with replay reuse (spec)

Status: revision 3, design only. No build and no BC run before the orchestrator's ruling. Author: lethal-preproc.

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
  held.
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
- The audit only samples this risk. 0 of 2,123 decided kills on DO had this shape (PR-575), but the shape is real
  (R206's 8 warm-only kills).

**The state that carries it**, and where:
- **Session state** (SingleInstance codeunits, other in-session state) lives only inside one call: every planned call
  starts a fresh session (PR-646 §3).
- **Cross-session state** (data a test commits, number sequences, isolated storage, server files) lives longer.

**The rule, SUFFIX-C.** Let r be the last test in S that is reaching or undecided, and c(r) its planned call. Drop only
the decided non-reaching tests in calls AFTER c(r). Tests after r in c(r) itself are kept.
- So no dropped test ever shares a session with a test that ran the mutated code. That closes the session path of
  residual risk A by construction, not by sampling.
- Only the cross-session path stays. It is sampled by the audit (§4), as before.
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
   check (the check that sets `offPlan`). It fires only when `plan.next` is the index of the call after c(r), which
   only a `complete` c(r) with every method run (`ranCount` equal to the call's methods) produces. The pull model then
   already places it after R206's warm confirmation and R577's reproduction of anything c(r) answered. It stops and
   drops the remaining calls only when ALL of these hold at that moment:
   - the walk is on its plan (no `offPlan`: no cap, no session partition change, no retry, no hung-session stop), and
     the cap-edge rule (PR-585 r4a §3.1) would not have stopped before the first dropped call;
   - nothing is held: no `held` timeout (PR-51) and no held error;
   - `notReproduced` (R577) and `refusedPending` (R639) are unset;
   - no codeunit was blanked or skipped (R688's `skip` is empty), and no PR-600 capped alone re-run is pending;
   - PR-538's `aloneQueue` is empty (an unstable kept test waits there to run alone);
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
6. **E0 attestation (PR-577 r2 §3, S5):** each batch with any E0 mutant first earns one attested covered run, by
   running one mutant unpruned. Its E0 verdicts stand only after that.
7. **The store** keeps, per pruned mutant: the decision, `prunedTests`, its ordered S and its plan (the calls), so the
   re-run of §5 can replay exactly that walk.
   - **In `on` mode this prune marker is written in the SAME transaction as the mutant's row (delta S2).** Today a
     failed shadow-row write is only warned (`bc-reach-prune-record-failed`) and the mutant row is kept. In `on` mode a
     failed marker write fails the run loudly, by name: a pruned survivor without its marker would be missing from
     §5's re-run list.

**The attempted-set guard (MINOR).** The tests the guard wants are the full S minus `prunedTests`, and `prunedTests`
must equal the tests of the dropped planned calls, exactly. Any other difference is today's
`group-coverage-incomplete`.

**R1174 re-walk (MINOR).** The prune stop applies to the FIRST walk only. A re-walk is never pruned. If the first walk
was pruned and a re-walk kills, its `LEDGER_ORDER_SURVIVED` note says the first walk was PRUNED ("survived its kept
tests in the kill ledger's order"), not that it ran its full S.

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
  - Its verdict is recorded as a second attempt (§5's record rule). A mismatch from it is a mismatch.

**Match** (every one must hold; the verdict recorded is the full S's):
- every dropped test passed, so the verdict is still `survived`;
- no dropped test reached the mutated line (its per-test reach). An unanswered or missing reach for a dropped test
  counts as a MISMATCH, never as "did not reach" (MINOR).

**Inconclusive (delta MINOR):** a dropped test that ends in a transport `error`, an infrastructure refusal or a stranded
session gives no answer either way. That audit is "inconclusive": the mutant's verdict is the full run's, as always;
it is not a mismatch and disqualifies nothing; it does not count toward the batch's minimum, so the file's next pruned
survivor is audited instead; and the report counts inconclusive audits by cause.

**PR-577 r2's order-dependent exception is withdrawn.** P2 keeps every test of `od` by force, so a dropped test always
passed in the unmutated replay of this layout. A dropped test that fails under the mutation is exactly the lost kill the
audit exists to find, so it is a mismatch, never an exception.
- **Its cost (MINOR):** with lent evidence, `od` comes from an earlier run. A test that is order-dependent only in
  THIS run's state then shows as a mismatch, stops pruning, and disqualifies its file until the source changes. That
  is the safe direction; it costs time, and the report names the test so the owner can judge it.

## 5. On any disagreement

**A reuse-audit mismatch** (PR-653 §2.4.6, unchanged): the lineage's entries are marked stale, reuse is off for the
run, and every sequence replays live. It happens before the batch's first mutant, so no decision has used a lent entry.
- Then §2's qualification is computed again, with every key a miss. A file that no longer pays runs as `plan`.

**A prune-audit mismatch** (the rule or the evidence was wrong for a mutant that was pruned):
1. **Pruning stops for the whole run,** every lane included (one shared flag, PR-577 r2 §5).
2. **Reuse is off, and the lineage is staled,** as for a reuse-audit mismatch. The evidence cannot be told apart from
   the rule as the cause.
3. **Every pruned survivor of this run, in every file, is run again unpruned** before the run ends (review S3):
   - **The list is built at the run's end from the store's prune markers,** after every lane has finished, never at
     the moment of the mismatch. A mutant decided before the stop flag and committed after it is therefore included.
   - **Each re-run replays the mutant's STORED ordered S and plan** (§3 step 7), all of its calls, mutated. It never
     re-orders by the kill ledger as it stands at the run's end, because warm-only kills and `killingTest` depend on
     the order.
   - **It runs through the full covering loop:** cold and warm confirmation, R577's reproduction and PR-538's alone
     re-run, as any walk does. So does §4's batch-end audit.
   - **The record (delta S4):** the `mutants` table is insert-only today, and a second `mutant-scored` event would make
     `foldEvents` count the mutant twice. So the re-run's result is written by an update in place of the mutant's row
     plus a REPLACING event, modelled on `mutant-rechecked`. The pruned attempt is kept on the prune marker. The report
     shows the final verdict once, and the pruned attempt beside it.
   - **A re-run cut by the time budget or a signal** leaves the pruned attempt in place, still marked pruned and
     unchecked.
   - It still runs in a later state than the mutant's own walk (other mutants have run since). The report says so.
   - The orchestrator's brief named a full re-run "for the area". This spec widens it to the run: a cross-session cause
     (data a test committed, a co-installed app) is not known to stay inside one file (mantra 1).
   - **The cost** is the full S of every pruned survivor: their kept tests again plus every dropped test. That is
     more than the time pruning saved.
4. **The file is disqualified** (§2 rule 5) while its source is unchanged.
5. **The warning `bc-reach-prune-audit-mismatch`** names the mutant, the dropped test, which of §4's two match checks
   failed, and how many mutants were re-run.
6. **The run ends with its own exit code,** which a driver must not read as a pass, after the re-run. Every verdict in
   the report is then an unpruned one, and the report's caveat says the prune disagreed.

**A run stopped before the re-run ends** (a budget, a signal) still exits with the mismatch code. Its pruned rows that
were not re-run keep their prune marker in the store and the report, and the caveat names how many. With resume
refused (§3), no later run carries them.

## 6. The fixture gate (`itest:bcdev-prune`)

On `bc1`–`bc3`, one gate per server under a lease, with a scratch evidence store per gate run.

**The fixture** extends `sandbox-reach` (PR-298: unreached U, reached R and state-reached S sites, a SingleInstance
flag) with two planted shapes, in a new procedure each:
- **SC, the session carry:** a reaching test leaves session state under the mutation, and a NON-reaching test after
  it, IN THE SAME planned call, fails on it. The mutant is killed by the non-reaching test when unpruned.
- **XC, the cross-session carry:** the same, but the reader is in a LATER planned call, and the state is a kind that
  survives a session boundary and a test's rollback on BC 28.4.
  - Which kind does is MEASURED first (build step 0, an `al-probe` on a bc server): number sequences, isolated storage
    and a server temp file, each written in one session's test and read in a later session.
  - If only a COMMIT survives, the fixture needs the owner first (data committed in a company on a gate server).
- The planner's call boundaries are fixed by the tests' budgets. The fixture's tests are sized so that SC's pair lands
  in one call and XC's in two, and the gate asserts the plan it got.

**XC's reference verdict is MEASURED, not assumed (review S4).** The cold confirmation (the reader alone, unmutated)
and R206's replay of the reader's own call prefix may both read the state the mutated writer left behind, and fail
too. Then the reference verdict is an `error` (unstable), not `killed`. Step 0's probe runs XC's shape through a `plan`
walk and the pre-commitment takes its verdict from there. The gate needs only that XC's verdict is NOT `survived` in
REF: a pruned `survived` is then a difference the audit must find.

**The legs** (each fresh, the same LethAL commit):
- **REF:** `plan`, the planned layout with no replay and no drop. The reference (review S4): it has ON's layout, so
  criterion 1 compares the prune alone. Prune-off (today's chunking) is not a reference.
- **SEED:** `shadow` with the double replay, seeding the scratch store and the qualification.
- **ON:** `on`, default audit share, scope WITHOUT the XC procedure.
- **ON-AUDIT:** `on`, scope WITH XC, with an audit share N and site keys chosen so that the hash picks XC's
  mutant(s) and NONE of the pre-committed pruned survivors before XC in run order (delta S3). At N = 1 every survivor
  would be audited, nothing would be pruned, and the re-run would test nothing. The picks are computed offline from
  the site keys before the pre-commitment.
- **ON-MIN:** `on` with `LETHAL_BC_REACH_PRUNE_AUDIT=100`, scope WITH XC, with site keys chosen so the hash picks none
  of XC's file's pruned survivors. It reaches §4's batch-end minimum audit (review S2). Also checked offline.
- **XC sits alone in its own target file** (delta MINOR), so it is that file's first and only pruned survivor
  (ON-MIN's minimum pick) while coming late in the run's order (ON-AUDIT's re-run population).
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
4. **ON-AUDIT finds XC:** exactly XC's mutant(s) mismatch, by name.
   - At least the pre-committed number of pruned survivors come BEFORE XC in run order (the fixture places XC late),
     so the re-run list is not empty.
   - Then pruning stops; every pruned survivor is re-run from its stored order and plan; every final verdict equals
     REF's; the file is disqualified; the warning is named; the run exits with the mismatch code.
   - Any other mismatch is a BLOCK.
5. **ON-MIN reaches the batch-end audit:** exactly one batch-end audit for XC's file, by name, and its result as
   pre-committed from step 0's measurement.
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
   a `pass` means no stop; a failed prune-marker write in `on` mode fails the run.
4. The prune audit: the hash pick applies only to pruned survivors and makes the walker keep pulling; the batch-end
   minimum re-runs the full S from the stored order and plan; each of the two match checks failing alone; an
   unanswered reach is a mismatch.
5. The mismatch path: the shared stop flag across lanes; the re-run list built from the store at run end, including a
   mutant committed after the flag; the re-run uses the stored order, not the current ledger; the update in place and
   the replacing event (the fold counts the mutant once); a budget-cut re-run keeps the pruned attempt; an
   inconclusive audit is neither a mismatch nor counted; staling; the disqualification; the mismatch exit code after
   the re-run and after an interrupted one.
6. R1174: a pruned first walk followed by a re-walk kill carries the qualified note; the re-walk is never pruned.
7. The refusals of §3.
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

- The fixture gate of §6 on `bc1`–`bc3`.
- **A live A/B on DO** per PR-577 r2 §8 (B = `on`, A = `shadow` on the same commit and baseline), on a DO server whose
  tier does not age within a run (R1346 checks bc4 first). Every key's verdict and `killingTest` equal; 0 audit
  mismatches; the pruned counts within the pre-committed band; B's wall time reported per area.
- The default stays off. The orchestrator decides any default.

## 9. Report

- Per mutant: `prunedTests`, the decision (E0 or SUFFIX-C), audited or not, and the audit's result.
- Per run: the qualification table (file, rule, expected net, acted on or why not); rule counts; skipped seconds;
  audits; any mismatch and the re-run count.
- A caveat that the cross-session part of residual risk A is SAMPLED at 1 in N.
- This is the full SessionReport ripple of CLAUDE.md (events, fold, report, schemas, snapshot, sample reports).

## 10. Build order (each step with red tests, review, then gates)

0. Measure the cross-session state kinds on BC 28.4 (`al-probe`, a leased bc server). Write the fixture (§6), compile
   it, and record its OFF figures.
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
