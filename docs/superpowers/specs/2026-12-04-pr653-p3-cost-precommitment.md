# PR-653 P3-cost: pre-commitment (shadow, reuse on, two runs per area)

Status: revision 2, written before any run. The delta review's findings are taken too: the lent-key count K, the
store copy, the audit count, the audit records, the join, the lineage check and the tie order.
- Revision 1 was reviewed by the spec-adversary on 2026-12-04, and every finding is taken.
- The orchestrator ruled on 2026-12-04: the Queue subset plus E-Documents; criterion 6 per area; Email report-only,
  later; B1's fix exactly as proposed; a tier restart within 2 h before each run 1.

LethAL: lethal/pr-653 at ca6b0e082. The merged build is named before the first run. Spec:
`2026-12-04-r1289-bcdev-replay-reuse.md` r2 + amendment 1. P1/P2 rules carry over except where named:
`2026-12-02-pr605-p1-warm-precommitment.md`, `2026-12-03-pr646-p2-warm-precommitment.md`.

## 1. What and where

**The goal.** Measure the net saving the acting half would get: skipped test time against replay plus audit time. It
is measured with replay reuse, before any rule that skips tests. Nothing is skipped here: every run is in shadow mode.

**Two areas, two runs each, run in this order: Q1, Q2, D1, D2.**

| leg | area | scope | covered mutants | prior run |
|---|---|---|---|---|
| Q1, Q2 | Queue subset | `--only src/Features/Queue/CDOQueueManagement.Codeunit.al --lines src/Features/Queue/CDOQueueManagement.Codeunit.al:1-300` | 170 in PR-427 queue3 (92 killed, 78 survived); a different build, so ids differ | none with the prune |
| D1, D2 | E-Documents | A2's scope exactly: `--only` and `--lines` for `src/Features/EDocuments/CDOElectronicDocumentMgt.Codeunit.al:1-269` and `src/Features/EDocuments/CDOeDocumentsDispatcher.Codeunit.al:1-105` | 173 (A2) | PR-646 A2 (bc6, fresh tier) |

- **Shared by every leg:**
  - **Config:** `/coord/handoff/PR-605/bc6/lethal.config.bc6-do.json`, passed by path and never read by this lane.
  - **Apps:** `--project /coord/handoff/PR-427/do-app --tests /coord/handoff/PR-427/do-test --backend bcdev`.
  - **Environment:** `LETHAL_BC_REACH_PRUNE=shadow LETHAL_BC_REACH_PRUNE_DOUBLE_REPLAY=1 LETHAL_BC_REACH_PRUNE_REUSE=1`.
  - **Flags:** `--request-ceiling-ms 420000 --selector-id 6175468 --control-id 6175467 --table-id 6175466`, plus
    `--no-kill-ledger --allow-large-run --stop-hung-sessions`.
  - **Exclusion:** `--exclude-test "CDO Duplicate EDoc Send Tests.Send_WhenUnderlyingJobQueueEntryIsOnHold_StillSendsImmediately"`.
  - Each leg writes its own results store, `--db <leg dir>/store.sqlite`.
- **Queue's tests and warm-up:** the `--tests-only` set of PR-427 queue4:
  - `src/Features/Queue/**`;
  - `src/Features/EDocuments/CDODuplicateEDocSendGuardTests.Codeunit.al`;
  - `src/Features/Email/Sending/CDOCombineToOnePDFTests.Codeunit.al`;
  - `src/Features/Email/Sending/CDOEmailSendTests.Codeunit.al`;
  - `src/Features/Logging/CDOLogCleanupTests.Codeunit.al`.
  - **No warm-up**, as in PR-427.
- **E-Documents' tests and warm-up:**
  - `--tests-only "src/Features/EDocuments/**"`;
  - `--bcdev-warm-up "CDO Duplicate EDoc Send Tests.Send_WhenDeliverableEDocQueueEntryExists_SkipsImmediateSend"`, as in A2.
- **Seeding and lending.** Run 1 of an area seeds the evidence store, and every key is a miss. Run 2 lends from it.
  - Run 2 starts only after run 1 has ended and passed the seed check (criterion 5a).
  - Q's entries are already in the store when D1 starts. They cannot match D's sequences, because `batch_hash` differs.

**Server and tier.** bc6, under a lease, with the doctor run before and after each leg.
- **Before each leg, kraken restarts the tier within 2 h** (R1320: bc6 doubles within 3–4 h). The restart time is
  recorded.
- **Before each run 1 the restart is required** (orchestrator), so seeding happens on a fresh tier. The generation
  and database id are recorded after it; a restart does not change them (amendment 1).
- The restart before each run 2 keeps both runs at the same tier age. That keeps their ratios comparable.
- The owner's load rule and the calm windows apply.

**VOID, as in P1/P2:**
- **Timing VOIDs:** an overlap with any entry in `/coord/host/sleep.jsonl`, including the 0–1 s freeze entries (the
  orchestrator's ruling of 2026-12-04, R1336); an HTTP 408; or in-flight-unknown with "operation timed out".
- **Seeding VOIDs (B1):** a run 1 is void for seeding, and is re-run before its run 2, if either:
  - its tier-slowdown monitor summary says triggered, or
  - the run ends quarantined (exit 3 / `safety.isUnsafe`).
- A VOID leg is re-run. A VOID run 1's evidence rows are deleted from the evidence store before the re-run, by the
  orchestrator or kraken, since the config owner holds the store path.

**Preconditions, all before Q1:**
1. **The evidence store field.** The config gains `bcdev.replayEvidenceStore` =
   `/coord/handoff/PR-653/evidence/bc6-do.sqlite`. My lane never reads or edits that config, so someone allowed to adds
   it: the orchestrator or kraken. LethAL refuses the knob by name without it.
2. **Co-installed apps (amendment 1, the stated risk; the unaudited window's precondition).**
   - **The source.** kraken supplied bc6's full app list, `/coord/handoff/PR-653/bc6-apps.txt` (165 apps), on
     2026-12-04. Its sha256 is `e83241337159308cc05400495b3ae39bc4d2477dd18240862d72adcc0758d10f`.
   - **The closure.** DO's fingerprint closure was computed by the build's own `closureAppIds` over the DO apps'
     `.alpackages` (`/coord/handoff/PR-653/closure.ts`, whose output is `closure.out`). It holds 21 apps:
     - 7 Continia 30.0.0.0 apps;
     - 13 Microsoft apps at 29.0.54011.57673;
     - LethAL Control 1.0.0.34.
   - The target (`Continia Document Output`, installed as the instrumented 30.0.20790.41923) and the test app are
     excluded. No Continia app is installed outside the closure.
   - **Outside the closure and installed: 104 apps**, in
     `/coord/handoff/PR-653/bc6-outside-closure-installed.txt`. Its sha256 is
     `420d35af8c8428eef2ff84ae219836988cd78e7be8b5c40082e8c9fe56f16036`. They are:
     - 89 Microsoft first-party apps from the base image;
     - 14 LethAL fixture apps;
     - Test Runner Extension 3.2.0.0.
   - **These apps are not in the key, so the evidence cannot see a change to them.** That set must be identical
     before each run 1 and each run 2.
   - It is checked by a fresh full list from kraken, compared by sha256, before Q1 and after D2. My lane never lists
     apps unfiltered (R433).
   - A difference after D2 voids the series. A difference found before a run stops it.
3. **The build.** It is merged and gated: full v3 gate on the final head, with no suspend overlap.
4. **The evidence store** is empty or absent before Q1.

## 2. Criteria (every leg must pass all that apply; criteria 1–3 read only `pairs[].state`)

1. **0 false drops.**
2. **At least 80% of pairs decided,** per leg.
3. **0 kills by a dropped test.**
4. **0 disagreeing keys in the double replay.**
   - This covers the keys that leg replayed live: every key in run 1, and only missed keys in run 2.
   - A lent key has no double replay of its own in run 2. Its agreement is run 1's, which this criterion checked there.
5. **Reuse happened, and is safe.**
   - **a. The seed check (run 1, B1).** After run 1, the evidence store holds N rows with that run's `batch_hash`, read
     from `bc_replay_evidence`. N equals the number of run 1's keys whose double replay agreed, and N > 0. Neither run
     prints `replay-reuse-off`.
   - **b. Lending (run 2).**
     - K is the number of distinct keys with at least one row carrying `replay.reuse.lendingRun`, which only a lent row
       carries. A row's reuse `state` alone is not used, because every row of an audited key says `audit-ok` even when
       that key was refused and replayed live (delta review S1).
     - **K = N.** The build does not record why a lend is refused (`hitUsable`'s reason is dropped), so no refusal can
       be explained away. Any K < N fails 5b and goes to the orchestrator with the unlent keys. That includes refusals
       from the stored-layout check or from od growing through merges (R-c).
     - `ceil(N / 4)` keys reach an audit. Each ends `audit-ok` or `audit-none`. An `audit-none` (spec §2.4 step 5) is
       reported and allowed, and a later key is audited in its place.
     - 0 `audit-mismatch`. A mismatch stops the series and goes to the orchestrator with the key, the test and both
       answers.
     - The `reuse-audit` records equal the audited keys in number, and no `replay-reuse-audit-unrecorded` warning
       appears. Otherwise the scorer's `auditMs` would understate the cost.
   - **The store copy (delta review S2).** Run 2 changes the evidence store: it bumps lends, marks audits and, on a
     mismatch, stales the lineage.
     - When run 1 passes 5a, the evidence store file is copied to `<area>-after-run1.sqlite`, by whoever holds the
       store path.
     - Before any re-run of run 2, that copy is restored. Then each attempt starts from the same state.
   - **c. Lineage.** When K = N, run 2 writes no evidence rows, so there is no second set of rows to compare.
     - The check is carried by the hit itself: a hit's `seq_key` hashes every key part, including `server_generation`,
       `database_id` and `installed_apps`.
     - The result names run 1's stored values, and the generation and database id the doctor reads before run 2.
     - It never reports "agree" from two empty sides.
   - **d. Nothing moved.** Run 2's verdict and `killingTest` equal run 1's for every mutant, joined on the full site
     key (file, startLine, operator, start/end index).
     - What this does not show: in shadow mode a verdict never reads the evidence. Mostly, this checks that the lent
       layout is run 1's.
     - Criterion 1 is the independent check on lent evidence. It compares a lent "not reached" with run 2's own
       `reachedActive`.
6. **The net, per area. It decides whether the acting spec goes ahead on that area.** Run 2's `net` block must show
   both:
   - `netMs > 0`;
   - reuse doing the work: run 2's `replayMs + auditMs` is at most half of run 1's `replayMs`.

If a leg fails criteria 1–5, the series stops. Q2 failing criterion 6 does not stop the series: D1 and D2 still run,
and the result says acting does not pay on Queue even with reuse.

## 3. Predictions (reported; only §2 gates)

**The unaudited window (spec §2.5, §7).**
- Run 2 audits the oldest `ceil(N/4)` keys. Entries are stamped at run 1's batch end, in first-use order, so those are
  the first keys run 1 used. Ties within one millisecond go to `sha256(runId||seqKey)`.
- Every other key is lent unaudited in run 2. The result lists them, with the rows that rest on each.

**Queue (no prior prune data):**
- **Q-a:** about 7 keys. The 170 mutants had 7 distinct covering sets in queue3, of 5, 4, 46, 21, 6, 8 and 5 tests.
- **Q-b:** od is empty or very small (PR-427's Queue notes name at most 2 tests, once each).
- **Q-c:** N = 7. Run 2 hits 7 of 7 keys and audits 2.
- **Q-d:** criterion 6 is not predicted with confidence.
  - The skipped share, at PR-575's offline 12–14%, is about 600–750 s of roughly 5,200 s of test time (queue run 4:
    5,189 s over 170).
  - Run 1's replay cost is unknown. Whether net > 0 is what Q2 measures.
- **Q-e:** each run takes about 1.5 h, plus run 1's replays.

**E-Documents (A2's figures; the spec's §3, with the audit set made exact by S3):**
- **D-a:** run 1 repeats A2:
  - 9 keys, about 3,916 s of replay, and about 1,168 s skipped, a ratio of about 0.30;
  - netMs < 0 in run 1, which is expected and not a criterion;
  - N = 9, unless a key's replays disagree (A2: 0 disagreed).
- **D-b:** run 2 hits 9 of 9 keys and audits 3. Those are A2's first three in first-use order: 584, 278 and 538 s
  double, or **about 700 s** at the half-double estimate.
  - The spec's bound of 321–982 s stands if a millisecond tie reorders them.
    - The flush stamps the 9 entries back to back, so ties are likely.
    - The tie-break hash uses run 2's run id, which is 1 in a fresh `--db`.
    - So the exact audit set is computed from the store after D1, and added to the result before D2 starts.
  - The unaudited keys: six, covering 95 of 167 rows (6 + 14 + 11 + 8 + 46 + 10).
  - The audited keys cover 72 rows (42 + 2 + 28).
- **D-c:** run 2's net is about +468 s, a ratio of about 1.67x.
  - Within the spec's §3 range: +186 to +847 s, 1.19x to 3.64x.
  - Criterion 6's second part: 700 s ≤ half of 3,916 s = 1,958 s.
- **D-d:** each run takes about 5.5 h (A2: 111 s per covered mutant on a fresh tier).

**Both areas:**
- **R-a:** a lent row's layout equals run 1's layout for the same sequence.
  - Run 1's rows carry a replay key that includes the random artifact id, so they are not joined by `seq_key`.
  - The join goes from the store's `tests` column to each row's ordered list of covering tests. It is never by run
    id: every leg's own store numbers its run 1.
- **R-b:** od in run 2 equals run 1's, through the merge.
- **R-c (suspected by the review; reported, not gated):** a merge that adds a test to od can make another lent key's
  stored od lack it. That key then fails the od-superset check and is replayed live mid-run. It would show as K < N,
  which fails 5b. The result then says whether od grew in run 2.
- **R-d:** each audit's time is read once per key, from its `reuse-audit` record.

## 4. Cost

- **bc6 time:** about 1.5 + 1.5 + 5.5 + 5.5 h, roughly 14 h.
- **Restarts and leases:** 4 tier restarts and 4 leases.
- **Offline:** scoring and one result file.
- **Email:** report-only and later (orchestrator). Its ratio without reuse is already about 17.6x, so it cannot show
  what reuse adds.

## 5. Reporting

Per leg, the result reports:
- the P1 criteria and criteria 4–6 as above;
- the `net` block (skipped, replay, audit, net) and the reuse-state counts;
- the seed count N, read from the store;
- the audited keys, and the unaudited keys with their rows;
- od, re-plans and deviations;
- the per-test slope against the restart (R1320);
- the tier-slowdown monitor summary line;
- the VOID checks.

It also has one table per area that compares run 1 with run 2 row by row.

## Amendment 1 (2026-12-04, after the server1 reboot; written before any run)

The series is filed as PR-657. Q1 starts at 00:00Z on 2026-12-05 (owner: no earlier than 23:00Z; PR-644's A/B holds
22:00–00:00Z).

**bc6 was wiped by the reboot (tmpfs) and set up again** under a lease, by the kit's steps. The setup logs are in
`/coord/handoff/PR-653/bc6-setup/`.
- **Apps:** the control app 1.0.0.34 and the fixtures, then 7 Continia 30.0.0.0 apps, each read back by sha.
- **DO:** DO 03fe79a6 and its test app at 30.0.0.0.
- **The CDO Setup row:** the probe read 0 rows, the seed added the row, and the probe read 1. Both helper apps were
  removed and read back absent by id.
- **The doctor** passed on every check.

**The new lineage** (Q2 probe, `/coord/handoff/PR-657/q2-after-reboot.out`):
- generation `7e98ac706ebb485d9a4cbe3d162f6cf8`;
- database id `6d64a5f248a54465b1218fb088e6b4b4`;
- WorkDate 2026-11-01, unchanged.

The evidence store holds no rows, so nothing from before the reboot can be lent.

**The outside-closure set is unchanged.**
- **The source:** kraken's fresh full list, `/coord/handoff/PR-657/bc6-apps.txt`, sha256
  `16f0a429295092fa479c482e459684a3b55fd2b8a5f459b9a6112f9f8f8ad386`.
- **The closure:** recomputed by the same script (`/coord/handoff/PR-657/closure.out`), with the same 21 apps.
- **The outside set:** the same 104 installed apps, with the same sha256 `420d35af…16036`
  (`/coord/handoff/PR-657/bc6-outside-closure-installed.txt`).
- **The only difference between the two lists** is the target, now 30.0.0.0 instead of the instrumented
  30.0.20790.41923. It is excluded from the closure by design.

**The pinned sha256 stands.** It is checked again against kraken's list at 23:30Z before Q1, and once more after D2.

## Amendment 2 (2026-12-04, after a second server1 restart at about 12:05Z; written before any run)

bc6 was wiped again, and set up again by the same steps. The logs are in `/coord/handoff/PR-653/bc6-setup/`
(`run2.out`).
- The CDO Setup row: the probe read 0, then 1.
- The doctor passed on every check (`/coord/handoff/PR-657/doctor-after-setup2.log`).

**The lineage of record is now** (`/coord/handoff/PR-657/q2-after-reboot2.out`):
- generation `c96ee57071b248068591d7622567539e`;
- database id `68451b82e8504c7998a13518191f64b9`;
- WorkDate 2026-11-01.

This replaces amendment 1's values. The evidence store is still empty.

**The outside-closure set is unchanged.**
- kraken's list after the restart, `/coord/handoff/PR-657/bc6-apps-2.txt`, is byte-identical to amendment 1's
  (sha256 `16f0a429…f8ad386`).
- The recomputed closure (`closure-2.out`) and the outside set (`bc6-outside-closure-installed-2.txt`, sha256
  `420d35af…16036`) are equal to the pinned ones.

## Amendment 3 (2026-12-04, after a third server1 restart at about 13:01Z; written before any run)

bc6 was wiped again and set up again at 14:04Z by the same steps (`/coord/handoff/PR-653/bc6-setup/run3.out`).
- The CDO Setup row: the probe read 0, then 1.
- The doctor passed on every check (`/coord/handoff/PR-657/doctor-after-setup3.log`).

**The lineage of record for Q1** (`q2-after-reboot3.out`, re-read unchanged at 21:30Z in `q2-2130.out`):
- generation `81859279e1f8410c9d8a7f4d79b1b4bc`;
- database id `1a583eb42d934fe69118494f1af1be61`;
- WorkDate 2026-11-01.

This replaces amendment 2's values. Nothing restarted between 14:04Z and 21:30Z. The evidence store is still empty.

**The outside-closure set is unchanged.**
- kraken's list at 21:33Z, `/coord/handoff/PR-657/bc6-apps-3.txt`, is byte-identical to amendments 1 and 2's lists
  (sha256 `16f0a429…f8ad386`).
- The recomputed closure (`closure-3.out`: 21 apps) and the outside set (`bc6-outside-closure-installed-3.txt`,
  sha256 `420d35af…16036`) equal the pinned ones.
- The next sha check is against kraken's list at 23:30Z, before Q1.

## Amendment 4 (2026-12-05, after D1 was VOID for seeding; written before D1m)

**What happened.**
- Q1 and Q2 ran and passed. Their results are reported in the result, not here.
- D1 (01:18–05:12Z) ended with its tier-slowdown monitor TRIGGERED: 2.60× at about 03:43Z, 2.4 h after the restart.
  - So it is VOID for seeding (§1), and the evidence store kept 0 E-Documents rows, as designed.
  - It is kept as `/coord/handoff/PR-657/D1.void-seed-1/`.
- bc6 slows about 2–4 h after a restart in three runs (R1320). The orchestrator ruled to split E-Documents by file.

**Per-file figures, measured** from D1 (void) and A2, each store's shadow rows read with the scorer's own skipped and
replay rules (`/coord/handoff/PR-657/perfile.sh`):

| half | covered rows | rows with E0/SUFFIX | keys | skipped s | replay s (double) | mutant h |
|---|---|---|---|---|---|---|
| Mgt (`CDOElectronicDocumentMgt.Codeunit.al:1-269`) | 115 | 33 | 7 | 650 / 1,168 | 1,056 / 2,536 | 1.0 / 2.1 |
| Dispatcher (`CDOeDocumentsDispatcher.Codeunit.al:1-105`) | 58 | **0** | 2 | **0 / 0** | 948 / 1,380 | 1.7 / 1.8 |

(D1 / A2. No key is shared between the halves.)

**The Dispatcher half is not run** (orchestrator, 2026-12-05).
- Its net is at most 0 by measurement: 0 skippable pairs in two runs (D1 and A2), both in the joint layout.
- In every Dispatcher sequence the last test is reached, both warm and cold, and SUFFIX needs not-reached tests after
  the last other test.
- The batch's od test comes from a Mgt mutant (M0016), so leaving out the Mgt file would not add a drop either.
- Not verified: that the planner orders the covering tests the same way in a Dispatcher-only batch.
- So its criterion 6 cannot pass, with reuse or without.
- The result records it as a finding for acting: **the reach prune cannot pay on a file whose pairs are never
  skippable.**

**E-Documents is now the Mgt half only, as legs D1m and D2m.** They replace D1 and D2.
- **Scope:** `--only` and `--lines` for `src/Features/EDocuments/CDOElectronicDocumentMgt.Codeunit.al:1-269` only.
  Everything else is §1's E-Documents setting: `--tests-only "src/Features/EDocuments/**"`, A2's warm-up, the
  exclusion, the ids and the flags.
- **Restarts:** each leg gets its own kraken restart **within about 15 min before it** (delta review S2), not just
  within 2 h. That keeps the tier as fresh as possible across the 2–4 h window.
  - Q1, Q2 and D1 each started 1.5–4 min after their restarts. D1 triggered 2.44 h after its restart.
- §2's criteria apply unchanged, criterion 6 included, and so do the seeding VOID rules.
- **A seeding-VOID D1m** (triggered or quarantined) writes no evidence rows. That is the flush gate in code: a batch
  whose slowdown monitor triggered stores nothing.
- **A timing-VOID D1m** (a suspend or freeze overlap, an HTTP 408, or a client cut) is found only by `run-leg.sh`
  after the run. It DOES write its rows (delta review S1).
  - Before any re-run, §1's deletion applies: the rows with that run's `batch_hash` are deleted from the evidence store
    and the deletion is checked by count.
  - Otherwise the re-run's `record()` keeps the VOID run's rows, and its seed check would pass on them.
- **This overrides §1's automatic re-run for D1m:** a VOID D1m of either kind stops the series for the orchestrator's
  ruling. Its shadow data is still reported.
- **The store copy** after a passing D1m is `/coord/handoff/PR-657/Dm-after-run1.sqlite`, with its sha256 next to it.
  It is restored before any re-run of D2m.

**New predictions** (they replace D-a to D-d; reported, only §2 gates). Every figure is given at D1's speed and A2's.
- **D1m-a, keys:** 7 keys, so N = 7 if all agree (both runs: 0 disagreeing keys).
  - The scope narrows from two files to one, so the batch hash and the planned layouts differ from D1's and A2's. The
    count of 7 is a prediction, not a carry-over.
- **D1m-b, the run-1 net (not gated):** a ratio of about 0.62 (D1) to 0.46 (A2), so netMs < 0.
- **D1m-c, time:** about 1.5 h at D1's speed (1.0 h of mutants, about 0.3 h of replay, plus the baseline). At A2's
  speed, about 3 h.
  - That puts the trigger risk at A2's speed inside the 2–4 h window.
  - If D1m triggers, it is VOID for seeding again, and the series stops for a ruling.
- **D2m-a, audits:** 7 of 7 keys hit, and `ceil(7/4) = 2` are audited: the first two in D1m's first-use order.
  - In D1 and A2, those two cover 44 of the 111 eligible rows (42 + 2; 4 of the 115 covered rows are not eligible).
    The other five keys, covering 67 rows (28 + 6 + 14 + 11 + 8), are lent unaudited.
  - The order is reliable: in Q1 the 6 entries had 6 distinct `recorded_at` values, and Q2 audited exactly the first two.
  - The exact audit set is computed from the store after D1m (tie-break by `sha256(runId||seqKey)`, with run id 1),
    and is added to the result before D2m starts.
- **D2m-b, audit cost:** half of those two keys' double replays: about 130 s at D1's speed (175 + 86, halved) and
  about 431 s at A2's (584 + 278, halved).
  - If the audit set differs, the bound is about 64–263 s at D1's speed and 187–561 s at A2's.
  - Criterion 6 holds across the whole range: the net is at least +387 s, and replay plus audit is at most 561 s, under
    half of D1m's replay at either speed.
- **D2m-c, the run-2 net:** criterion 6 passes.
  - netMs is about +520 s at D1's speed (650 − 130, 5.0×) and about +737 s at A2's (1,168 − 431, 2.7×).
  - Its second part holds too: replay plus audit is about 130 to 431 s, at most half of D1m's replay (528 to 1,268 s).
- **D2m-d, time:** under D1m's time, because nothing is replayed live.

**Cost:** about 3–6 h of bc6 in total, against about 11 h for both E-Documents legs in revision 2.
