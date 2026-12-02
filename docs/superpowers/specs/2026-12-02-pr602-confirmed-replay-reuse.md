# PR-602 (R1300 lever 2): reuse a CONFIRMED warm replay on bcdev — price, design, and the safety probe (no build)

Coord PR-602, lethal-bugs, 2026-12-02. Design only: nothing here is built. Revision 2 follows a spec-adversary review
(2 BLOCK, 4 SHOULD, all taken; listed at the end).
- **Figures:** from PR-427's bcdev stores, offline (`/coord/handoff/PR-602/`).
  - `price.py` writes `price.tsv`: the upper bounds.
  - `servable.py` writes `servable.tsv`: the ceiling under the serving rule, and the flip count.

## What the replay proves today (R206 §2.2)
- **The setting:** a fail kill at group position k > 1 was measured in a session that had already run methods 1..k-1
  of the same call.
- **The replay:** LethAL re-runs exactly that prefix 1..k **unmutated**, in a fresh session, as one `RunMutantMany`
  call.
  - **`confirmed`:** the replay answers `complete`, ran all k, and every entry passed. So the killer passes on
    unmutated code after the same prefix, and the batched failure is the mutant's.
  - **Any other ending** is an error, never a kill.
- **Then the reproduction:** a confirmed kill is still reproduced under the mutant over the same prefix (R577). That
  call is mutated, so it is never shared.
- **What PR-552 already does:** a per-batch cache keyed by the exact prefix (the ordered `(codeunit id, method,
  budget ms)` list, plus the call's ceiling and grace). It serves only `unstable`, after two live replays of the prefix
  agreed, and turns itself off for the batch if two live replays of one key ever differ. **A `confirmed` ending is
  never served.**

## The asymmetry this design must answer
- **Serving a stale `unstable`** can at worst turn a real kill into an error. That is a lost kill.
- **Serving a stale `confirmed`** can turn into a kill something a live replay would have refused, when state that
  no rollback undoes has changed since the cached replay. The R577 reproduction runs under the same drifted state, so
  it fails the same way. The result is a **false kill**, and the existing guard (two live replays of the same key
  disagreeing) never sees it, because a served key no longer runs live.
- **So lever 2 reuses the dangerous direction.** The guards below are what make it safe. The review showed that a
  sampling guard alone is not enough.

## Price (offline; test seconds, not wall)

| store run (`price.tsv` label, run) | all-pass replays | exact repeats, upper bound (s) | servable under the rule (n / s) | after the audit (s) |
|---|---|---|---|---|
| edocs-b3, run 3 (master) | 98 | 1,603 | 52 / 1,236 | 988 |
| edocs-a, run 1 | 21 | 94 | 0 / 0 | 0 |
| f4b, run 1 (Email) | 180 | 2,786 | 91 / 1,919 | 1,535 |
| queue3, runs 1–4 | 990 | 2,831 | 467 / 1,731 | 1,386 |
| subs, run 1 | 80 | 364 | 28 / 204 | 163 |
| **all 14 delivery stores** | **2,312** | **11,693 (2.8%)** | **898 / 8,145 (2.0%)** | **6,516 (1.6%)** |

- **What the columns mean:**
  - *Upper bound:* every repeat after a key's first live replay is served.
  - *Servable under the rule:* PR-552's rule, two live replays first, so a key serves only from its third replay.
    Counted as the sum over keys of max(0, count − 2).
  - *After the audit:* 1 hit in 5 still replays live.
  - The closing replay (G1 below) adds one more live call per served key.
  - Shares are of the 412,570 test seconds of all delivery-store runs.
- **Prefix-closed (candidate 2), upper bound:** 16,715 s (4.1%). It is inflated, for two reasons:
  - a capped replay keeps only its passing rows, so it reads as an all-pass replay of a shorter key;
  - timeout-grain confirmations are in the all-pass population.
- **Call overhead:** about 6 s per call on edocs-b3 run 3. Replay calls took about 5,080 s of wall there (R1300's
  role split) against 4,265 test seconds.
- **Honest size:**
  - On edocs-b3 run 3, about 988 s plus about 250 s of call overhead, minus the closing replays: about **0.3 h of
    6.4 h (5%)**.
  - Across the deliveries, **1.6%** of test time.
  - Most replay time is unique prefixes. R1300's 22% "replay" share is mostly not reusable.

## Is a repeated unmutated prefix deterministic? (measured)
- **Result:** within each store run, the prefixes replayed live more than once never ended differently:
  - all-pass: 0 mixed-ending keys (`servable.tsv`, every run);
  - all endings: 0 of 451 repeated keys (`flips.txt`; the same logic is in `servable.py`).
- **The limit:** the stores hold only live replays, so this supports safety but does not prove it.

## The design (candidate 1; candidate 2 only after the probe)
1. **Candidate 1: serve `confirmed` from PR-552's cache, for fail kills only.**
   - The key and the two-live-first rule are unchanged.
   - Timeout kills never use it.
2. **Candidate 2: prefix-closed lookup.** A `confirmed` entry for 1..K answers 1..k (k < K) only when the budgets of
   1..k, the ceiling and the grace are equal. Sound for fail kills, because each method is its own run and later
   methods cannot change earlier ones' rows. Measured after candidate 1.
3. **Rejected: reordering** so that one replay covers the longest prefix. It changes the walk's order, and the order
   is verdict-bearing on bcdev (R206, R1174).

### The guards (pre-committed; a build must have all of them)
- **G1. Closing replay** (review BLOCK 1).
  - At the batch's end, every key that served at least once is replayed live once more.
  - If its answer differs from the cached one, every mutant whose kill was served from that key is walked again from
    the start with the cache off. Its final verdict is the live one.
  - Every served answer is then bracketed between two live agreements before it (the two-live rule) and one after
    (G1). That catches drift that grows over the batch, such as sequences or piling-up rows.
  - Cost: one call per served key.
- **G2. A served confirmation is provisional** (review BLOCK 2).
  - The row carries a marker (`servedConfirmation: <key id>`) from the moment it is recorded.
  - A batch that does not reach G1 (time budget, SIGTERM, crash, a strand quarantine) leaves its marked rows
    unconfirmed. `--resume` must re-run every marked row whose batch has no G1 pass recorded; it is never carried as
    final.
  - When G1 re-walks a mutant, its row and event are replaced in the same way a resume replaces a re-run error, and
    the kill ledger entry it fed is removed.
- **G3. Audit:** 1 served hit in 5 also replays live. A disagreement turns the cache off at once, and G1's re-walk
  then covers every served key. This is an early warning, not the guarantee; G1 is the guarantee.
- **G4. Not cached at all** (review SHOULD 3): a prefix whose tests, or code they reach, use state the rollback does
  not undo.
  - The sources: `NumberSequence`; `StartSession` or task-scheduler work; isolated storage; external calls; and
    `[TransactionModel(AutoCommit)]` methods. They can sit in the app under test and its dependencies, not only in the
    test app.
  - A static scan of the reached code is advisory: it lowers how much G1 has to catch. G1 and G2 remain the guard.
  - (The first draft cited TestIsolation and R1168's label here. That was wrong: TestIsolation is a property of the
    test runner, which the control app fixes, and R1168 reads GuiAllowed.)
- **G5. Unchanged from today:** a capped replay is undecided, never recorded and never served (PR-565). Since PR-600 it
  goes to the alone re-run. Per batch only: no reuse across `--resume` (R1284) or across deployed builds.

## Pre-committed: the live probe's pass conditions
- **Arms:**
  - A = today's master;
  - B = candidate 1 with G1–G5;
  - S = B plus a shadow: every served hit is also replayed live, and the shadow's answer is compared and logged,
    **never passed to the cache's `record()`**;
  - A′ = a second A run, as the control.
- **S is not B:** its shadow calls change server state and timing, so its verdict table never stands in for B's.
- **Shadow (S):**
  - **0 disagreements** over at least 300 served hits, of which at least 50 are on prefixes G4's scan tags as
    rollback-escaping. If the scan tags fewer than 50, the probe chooses a scope that has them.
  - Zero in 300 bounds the disagreement rate below about 1% (95%). Every served hit is a kill, so this bounds false
    kills; it does not rule them out. G1 is what rules them out within a batch.
  - One disagreement stops the feature.
- **B against A, per mutant on the full site key:** verdict, `killingTest`, `killPosition`, `cause`, and the
  `aloneRecheck` mark.
  - **A BLOCK** is a difference on a mutant whose path in B served a hit.
  - Any other difference is checked against the A-vs-A′ control. A load-dependent timeout or slow test can move
    between two runs at different times without any cache involved.
  - G1's closing replays must all agree.
- **Allowed to differ:** replay call counts and seconds (B lower), and B's cache warnings.

## The live safety probe: the plan (it runs after edocs-b3 lands; not run in this task)
- **Server:** bc5, after edocs-b3's delivery, under a lease, on Control 1.0.0.29. The CDO Setup row is seeded per
  R1283, with a doctor before and after. Fallback: bc4, after its queued after-run and with its DO reinstalled.
- **Scope:** Queue (the most servable hits: 467 over queue3's 4 runs) and E-Docs half B dispatcher lines 106–400
  (edocs-b3's 52). About 3 h per arm at today's pace.
- **Order:**
  1. S on Queue, for the hits and the disagreement count;
  2. A, B, A′ on the E-Docs slice;
  3. A and B on Queue only if (1) and (2) pass.
- **Its question to answer first:** whether the saving (about 5% of an E-Docs mutant phase, 1.6% across the
  deliveries, after the closing replays) is worth G1 and G2's complexity. The orchestrator may stop here on the price
  alone. The probe is worth running only if the answer is yes.

## Review (spec-adversary, 2026-12-02) and what changed
- **BLOCK 1, a stale served `confirmed` is not seen by the sampling guard:** added G1 (closing replay and re-walk); G3
  is now an early warning only.
- **BLOCK 2, a recorded served kill cannot be undone after a cut batch or a resume:** added G2 (provisional marker,
  resume re-runs it, and how a re-walk rewrites the row).
- **SHOULD 3, U2 named the wrong property and code:** G4 names the real sources of state that escape the rollback; the
  TestIsolation and R1168 claims are withdrawn.
- **SHOULD 4, the shadow threshold:** raised to 300 hits with 50 on tagged prefixes; the shadow never feeds
  `record()`; S is a separate arm.
- **SHOULD 5, load noise:** an A-vs-A′ control; a BLOCK only on mutants whose path served a hit.
- **SHOULD 6, pricing:**
  - all-pass is 2,312, not 2,407 (95 replays end in a failure, all in the E-Docs stores);
  - the serving rule's ceiling is priced (898 hits, 8,145 s) and the audit's (6,516 s);
  - candidate 2's inflation (capped and timeout-grain rows) is stated;
  - the flip logic is saved in `servable.py`.
- **NIT:** the table uses `price.tsv`'s labels.
