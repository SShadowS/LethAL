# R1289: reuse the reach prune's replay evidence across runs (spec)

Status: revision 2, approved by the orchestrator (2026-12-04) as **PR-653**, with amendment 1 (Q2, §7). Author:
lethal-preproc.
Builds on: PR-577 r2 (`2026-12-01-pr577-bcdev-reach-prune.md`), PR-606 (the decision half), PR-646
(`2026-12-03-pr646-bcdev-prune-p2-order-dependent.md`, P2).
Evidence: `/coord/handoff/PR-646/result.md` and `next-step-proposal.md`; R1289's section "The net saving".

**Revision 2** answers the spec-adversary review of revision 1. It was not safe as written; every finding is taken.
- B1, a mismatch staled one key only: §2.4 now audits before the walk and stales by lineage.
- B2, the audit sample could not be computed online: §2.4 now lists the sequences first, audits the oldest-audited
  keys, and caps an entry's age.
- S1, the stored layout could undo P2's isolation: §2.2 adds an `od` superset rule.
- S2, the key dropped two of its precedent's conditions: §2.1 adds the session backend and the coverage mode.
- S3, the precedent works inside a resume only: §1 is corrected, and §2.5 treats cross-day reuse as new.
- S4, `databaseId` is a lineage token: §2.1 keeps R680's generation and adds the tenant's app fingerprint, §5 Q2.
- S5, an empty audit could count as a pass: §2.4 now counts it as "not audited", and defines the comparison.
- S6, the replays agree only at the checked lines: §2.3 stores the checked line set.
- S7, §3 contradicted §2.3: §2.3 names the store, and only a shadow double-replay run seeds it.
- M1, byte identity: the sequence key gets its own format constant.
- M2, `hashAlTree` misses `app.json`: §2.1 adds it.
- M3, "9 of 9 hits" was an assumption: the key parts are now measured from both stores (§1).
- M4, the half-double estimate: §3 states both directions.
- M5, the layout check is stricter than `planCalls`: noted in §2.2.

## 0. Why

Acting on the prune skips the tests a mutant cannot reach. It still has to replay each sequence unmutated to get its
evidence, so the yardstick is the skipped test time against the replay time (R1289, offline):

| area | skipped | replay (double, shadow) | ratio |
|---|---|---|---|
| E-Documents (PR-646 A2) | 1,168 s | 3,916 s, 9 keys | 0.30x |
| Subscribers (PR-613) | 549 s | 358 s, 18 keys | 1.5x |
| Email (PR-613) | 19,972 s | 1,136 s, 9 keys | 17.6x |

A replay is paid per key in every run. On E-Documents that cost is larger than the saving, so acting there loses time
unless the evidence is reused across runs.

## 1. What exists today (verified in the code at 5d5ecdc93)

- **Storage:** `bc_warm_replays` stores one outcome per `replayKey`. The key is a sha256 over
  `[REPLAY_EVIDENCE_FORMAT, tests, calls, buildHash, controlVersion, server, workDate]`.
  - The production path never reads it: `pruneReplay` passes `findWarmReplay: () => undefined`.
  - Reuse happens only inside one batch, through the in-memory caches `prune.first` and `prune.second`.
- **`buildHash` cannot match across runs:** it is the batch's `artifactId`, which is random per artifact.
- **`calls` almost never match across runs:** `planCalls` packs by each run's own baseline durations.
  - P1 and A2 used the same 9 E-Documents test sequences, but 0 of 173 rows had the same layout.
  - Each run's layout reproduces exactly from its own baselines (`/coord/handoff/PR-646/reuse-check.ts`): 173 of 173
    in A2, 157 of 157 in P1.
- **The test app is not in the key.**
- **The precedent, `findBaselineSnapshot`, is narrower than a cross-run cache.**
  - It is used only inside a resume (`allowReuse` with a `resumedRunId`). With a lease, it also requires the same
    `server_generation` (R680).
  - Its other conditions: content `batch_hash`, a proven test app hash (R492, R495), the dependency fingerprint
    (R496), the identity scheme (R318), the coverage mode (R354), the session backend (PR-479), the BC build and
    control version (PR-559), and no suspect, lost or degraded batch (R512, R513, R1227).
  - **Nothing today lends evidence to an independent run days later.** That exposure is new here (§2.5).
- **Measured offline from the two stores (M3):** P1 run 1 (2026-12-02) and A2 (2026-12-04) share every key part.
  - The same `batch_hash` (60b9be68…), test app hash (`package:c2:1172d05e…`), `test_app_deps` (2b68a427…), BC
    build (29.0.54011.57673), control version (1.0.0.34) and WorkDate (2026-11-01).
  - The same `server_generation` (3a7cf10c…), **although bc6's tier was restarted in place at 2026-12-03 23:16Z
    between them.** An in-place restart that keeps the database keeps the generation.
  - P1's top-up run had another `batch_hash` (935367cd…), because its `--lines` differed. A scope change is a miss,
    which is the safe direction.

## 2. Design

### 2.1 The sequence key

It is a sha256 over the parts below, with its own constant `SEQ_EVIDENCE_FORMAT = 1`. `REPLAY_EVIDENCE_FORMAT` stays
at 3 (M1).
1. `SEQ_EVIDENCE_FORMAT` and `IDENTITY_SCHEME`.
2. The ordered test keys of the sequence.
3. **The instrumented target:**
   - `batchHash` (`hashAlTree`: the `.al` files, without the selector, register and upgrade control files);
   - a sha256 of the batch's `app.json` with the version field removed. That covers `preprocessorSymbols` and the
     id ranges (M2).
4. **The test app:** the proven test app hash and the dependency fingerprint (R495, R496). With no proof, the store
   is neither read nor written.
5. **The runtime:** the session backend, client or fenced (PR-479); the coverage mode (R354); `bcBuild`; and
   `controlVersion`.
6. **The server:** its name, its `server_generation` (R680) and its `databaseId`.
   - The generation stays in the key, as in the precedent. It survives an in-place restart (§1), so reuse still pays
     on DO.
   - `databaseId` is kept as well: it is cheap, and it changes when the lease row is created again.
7. **The installed-app fingerprint,** narrowed by amendment 1 (§7): a sha256 of the sorted (app id, installed
   versions) pairs of the closure's apps, read by id.
   - The closure is the dependencies of the target and the test app, taken from their `.alpackages` manifests, plus
     the control app.
   - It leaves out the target, whose installed version is minted for each publish and which `batchHash` covers, and
     the test app, which its proven hash covers.
   - Apps outside the closure are not in the key. That is a stated risk (§7).
8. `workDate`.

`calls`, `od` and the checked line set are stored as data, not as parts of the key.

### 2.2 The pinned layout

An entry holds the layout its evidence was measured in: `calls`, `od`, and every round's `answers`. On a hit, the walk
and the evidence use the stored layout. **That changes the real calls a mutant is walked in (S1),** so a hit must
pass these conditions, in this order:
1. **`od` superset:** the stored `od` contains every test in (the batch's current `od` ∩ the sequence). If not, the
   result is a miss, the sequence replays live, and P2 isolates as today. This keeps P2's isolation.
2. **The ceiling:** every call fits under THIS run's budgets. For each method, its planned elapsed time in its call,
   plus its budget and the grace, must fit the request ceiling (`planCalls`' `startsHere`).
   - This is stricter than `planCalls`, which sends a method alone when it fits no call with others (M5). Such a
     sequence is a miss. That is safe, and only costs hits.
3. **The stored `od` is merged into the batch's `od`,** so later sequences in the run plan those tests alone too.

A test in the stored `od` is kept by force, as in P2. An entry is never extended in place: a miss's live replay stores
a new entry.

### 2.3 What is stored, where, and by which runs

- **The store:** one SQLite file per project and server, at the path named by a new config field
  `bcdev.replayEvidenceStore` (S7).
  - It is separate from a run's `--db`, so a fresh results store does not lose it.
  - Unit tests stub it, and with the field unset the knob is refused by name.
  - Its single table, `bc_replay_evidence`, holds: `seq_key` (primary key), each key part as a column,
    `recorded_run`, `recorded_at`, `last_audit_at`, `last_audit_run`, `stale` (0 or 1), and `payload`. The payload
    holds `calls`, `od`, the rounds' answers, and `checkedLines`.
- **Only a shadow run with the double replay seeds the store (S7).** An entry is written only when both replays gave
  evidence and agree (`replaysDisagree` false).
  - A "none" outcome, a disagreeing pair or a single replay stores nothing.
  - An acting run, a later spec, would only read and audit.
- **`checkedLines` (S6):** the reach lines the two replays were compared on. A later run uses stored evidence only at
  lines inside that set. A line outside it is "no evidence" for that pair, so the pair is undecided.
- **No entry is written from** a suspect, lost or degraded batch, or from a run stopped for tier slowdown. Later rows
  of such a batch are never lent.

### 2.4 The audit, before the walk

The ordered covering set of every mutant in a batch is known before the first mutant runs. So:
1. **List** the batch's distinct sequences, and look each one up (§2.1, §2.2).
2. **Age cap:** an entry whose `last_audit_at` is older than 7 days, or that has been lent by 3 runs since its last
   audit, is not lent. It counts as a miss and is replayed live.
3. **Audit `ceil(h / 4)` of the h hits,** with a minimum of 1 when h > 0. The oldest `last_audit_at` goes first; ties
   are broken by the lowest `sha256(runId || seqKey)`. Each audit is a single live replay in the stored layout, run
   **before the first mutant of the batch**.
4. **The comparison, per test:** the outcome, plus the hits at the entry's `checkedLines`. Session ids, timings and
   anything else are excluded (S5).
5. **An audit that gives no evidence** (a cap, a readback, a transport failure) is "not audited" (S5). It does not
   count toward the sample, the next-oldest hit is audited instead, and that key is replayed live as a miss.
6. **On any mismatch (B1):**
   - every entry with the same (server, `server_generation`, `databaseId`) is marked `stale`, and never lent again;
   - reuse is off for this run;
   - every sequence replays live;
   - a warning `replay-reuse-mismatch` names the key, the test and both answers. A mismatched test that is not in
     `od` is the R1332 signature, and the warning says so.
   - No hit has been used yet at this point, because the audit runs before the walk, so no decision needs to be
     marked after the fact.
7. **A matching audit** updates `last_audit_at` and `last_audit_run`.

### 2.5 Exposure that is new (S3)

Lending to an independent, later run is new. What a long gap can change that the key does not see:
- **Data that tests commit:** the R1173 / PR-200 class. Neither the generation nor `databaseId` moves with it.
- **A database restored with its lease row,** which keeps `databaseId`. Whether it keeps the generation is §5 Q2.
- **Co-installed extensions outside the fingerprint** (§2.1, part 7).

The checks against these are the audit, which runs every run before any use; the age cap; and staleness by lineage. A
mismatch from any of them turns reuse off before a decision is made. What the audit cannot see is a change that
affects only unaudited keys in a run, from then until their next audit. The age cap bounds that window, and the
P3-cost pre-commitment must count it.

### 2.6 Modes and switches

- A new environment knob, `LETHAL_BC_REACH_PRUNE_REUSE=1`, valid only with `LETHAL_BC_REACH_PRUNE=shadow` or `plan`
  and with `bcdev.replayEvidenceStore` set. It is refused by name otherwise.
- **With the knob off, behaviour is byte-identical,** pinned by a test: `REPLAY_EVIDENCE_FORMAT` and `replayKey` are
  unchanged (M1), and the new store is never opened.
- **Shadow stays shadow:** no test is skipped. But a hit changes the layout a mutant is walked in (S1). The
  conditions in §2.2 keep that within what P2 itself would send. P3-cost compares verdicts and `killingTest` per
  mutant against a knob-off run, as A2 did against P1.
- **The shadow row gains `replay.reuse`:** "hit", "miss", "audit-ok", "audit-none" or "audit-mismatch", plus the
  lending run on a hit.
- **The scorer gains** the net column (skipped test time against replay and audit time) and a count of `reuse`
  states.

## 3. Pre-committed figures (E-Documents; to be measured by P3-cost, not here)

All figures use A2's per-key double-replay seconds, in first-use order: 584, 278, 538, 306, 96, 268, 466, 586 and 794,
for 3,916 s in total.

**The half-double estimate (M4):** a single replay is taken as half its key's double replay.
- For a cold, single acting replay it UNDERSTATES the cost, because P2's re-plan round (key 1's) is paid again.
- For an audit it OVERSTATES the cost, because an audit runs in the stored layout with no re-plan loop.
- P3-cost measures both.

**Seeding run (shadow, double replay):** 3,916 s of replay, a ratio of 0.30, as in A2. This is the only cold run that
stores anything.

**Each later run with the same key parts:**
- 9 of 9 sequences hit.
  - The key parts are measured equal between P1 run 1 and A2 (§1), and the sequences are the same.
  - The layout check (§2.2, condition 2) is a prediction: the stored layouts are A2's, and the budgets are the next
    run's.
- 3 keys are audited, `ceil(9 / 4)`, at single-replay cost:
  - between 321 s (the 3 cheapest: 96 + 268 + 278, halved) and 982 s (the 3 dearest: 794 + 586 + 584, halved);
  - 653 s expected (3/9 of 1,958 s).
- **Net:** +186 s to +847 s per run, about +515 s expected. **The ratio is 1.19x to 3.64x, about 1.79x expected.**
- **The age cap:** no entry is lent by more than 3 runs, or for more than 7 days, without a matching audit. Oldest-first
  audits of 3 keys per run reach all 9 in 3 runs, so on a steady cadence the cap never fires on E-Documents. Where it
  does fire, the key is replayed live, and that run's figures move toward the seeding run's.

**A run that finds a mismatch** pays a full live single replay (about 1,958 s) plus its audits, and stores nothing new
unless it is a double-replay shadow run.

## 4. Tests (each one red-checked, both directions where a guard has two)

1. **Knob off is byte-identical:** the same calls, rows, `bc_warm_replays` keys and store writes as at 5d5ecdc93, on
   the PR-606 and PR-646 walk tests. The evidence store is never opened.
2. **The key:** changing any one part gives a miss, one test per part, including `app.json` without its version and
   the backend kind. A missing proof is never read or written.
3. **`od` superset (S1):** a hit whose stored `od` misses a test in the batch's `od` ∩ S is a miss. The stored `od` is
   merged into the batch's `od`.
4. **The ceiling:** a stored layout that no longer fits this run's budgets is a miss.
5. **Seeding:** only an agreed double replay is stored. Each of these stores nothing: a "none" outcome, a disagreeing
   pair, a single replay, an acting run, a degraded batch.
6. **`checkedLines` (S6):** a pair at a line outside the stored set is undecided.
7. **The audit:**
   - it runs before the first mutant;
   - it picks the oldest-audited keys, ties broken by hash;
   - the age cap gives a miss;
   - an audit with no evidence is not counted and that key replays live;
   - a mismatch stales the whole lineage, turns reuse off and warns;
   - a match updates the audit fields.
8. **The scorer:** the net column and the `reuse` counts.
9. **Source scans:**
   - no verdict path reads the evidence store;
   - `artifactId` is not part of the sequence key;
   - the tenant fingerprint never lists all apps (R433).

## 5. Open questions (to measure or settle before P3-cost is pre-committed)

- **Q1, answered (M2):** `hashAlTree` covers the `.al` files only. `app.json` without its version is added. A
  `--lines` or `--only` change is a miss, which is safe.
- **Q2, answered by amendment 1 (§7).**
- **Q3, answered:** DO's WorkDate is fixed (2026-11-01 in runs on 12-02 and 12-04).
- **Q4:** a test that depends on time of day, or on another test app's commits, is seen only through the audit. The
  P3-cost pre-commitment states the window that leaves (§2.5).

## 6. Not in scope

- Acting mode.
- Reusing across BC builds, control versions, test apps, servers or generations.
- Tuning the audit share (a quarter) or the age cap (7 days, 3 runs).
- P3-cost itself, which is pre-committed separately after the ruling.

## 7. Amendment 1 (2026-12-04): Q2, answered

**From the control app's AL (`extensions/lethal-control/src`, read at 5d5ecdc93):**
- **`Server Generation`** is minted in exactly two places:
  - by `EnsureLeaseSeeded`, when the single `LC Lease` row is created. `DataPerCompany = false`, so this happens on a
    database's first control install;
  - again only by `TryForceResetLease`.
  - The upgrade trigger calls `EnsureLeaseSeeded`, which exits when the row exists.
- **`Database Id`** is minted with the row, or once on an install or upgrade when it is blank (R969). Nothing else
  writes it.
- So **neither value changes** on any of these:
  - a tier restart;
  - a control-app upgrade;
  - a target or test-app publish, or any other app's publish;
  - data that tests commit;
  - a database restored together with its lease row.
- They are **lineage tokens, not data or app identities.**
  - A forced lease reset changes the generation, which gives a miss (safe).
  - A fresh database setup creates a new row, which gives a miss (safe).
  - Nothing in them tracks apps or data.

**Measured.**
- Every stored run on bc6 from 2026-12-02 to 2026-12-04 carries the same values: PR-613's E-Documents, Subscribers and
  Email runs, and PR-646 A2. The generation is 3a7cf10c…, the database id eb62cc4a….
- The live read on 2026-12-04 at 05:33Z (PR-653, under a lease, doctor healthy before and after) gives the same
  generation, database id and WorkDate (2026-11-01). Evidence: `/coord/handoff/PR-653/q2-probe.out`.
- **Reading 15 app ids one at a time** (`fetchInstalledVersions`) took 60 to 149 ms each, about 1.3 s in all. It is
  safe under R433 and cheap enough to run once per batch.
- **The target is installed as 30.0.20790.41923,** the instrumented build A2 left behind. LethAL mints a version for
  each publish, so the target's version must not be part of the fingerprint. It is left out, and `batchHash` covers
  it. The test app is covered by its proven hash.

**The decision: the fingerprint is narrowed** to the closure (§2.1, part 7).
- **Co-installed apps outside the closure** cannot be found by id, because we would need to know their ids first.
  Listing every app to find them is what hung BC (R433).
  - An app outside the closure can still change what a test reaches, through an event subscriber.
  - Neither the generation nor the database id moves when such an app is installed or upgraded.
- **Stated risk:** such a change is invisible to the key. Three things check against it:
  - **the audit:** a quarter of the hits, before the walk, every run;
  - **the age cap:** 7 days or 3 runs without a matching audit;
  - **staleness by lineage:** any mismatch stales every entry from that server and database.
- An install between two runs that changes reached lines in an unaudited key is reused until that key's next audit, at
  most 3 runs later.
- **The P3-cost pre-commitment** must state this window, and must name the servers' co-installed apps as an
  out-of-band precondition, checked with the owner, as for the single-tenant gate the harness cannot enforce. The
  harness warns about that gate on every connection (`tenantCountReachable: false`).
- **Not taken:** a control-app procedure that hashes the installed-app table from AL, server-side. It would close the
  gap without listing apps over OData. But it is new control-app capability (a version bump, a hang-gate re-run), and
  it is out of scope here. It is filed as a follow-up if P3-cost shows the window matters.
