# R1362: does an R1174 re-walk eat the reach prune's saving on DO? An `on` A/B, ledger on against ledger off (pre-commitment)

_2026-12-22: partner names reworded in this file; names and object ids only, no figure or rule changed._

**Dropped 2026-12-13, before any leg ran:** R1362 was closed by the orchestrator's ruling, from a replay of stored runs. See R1362.

Lane code, 2026-12-10. Written and committed BEFORE the first run it governs.
- Background: R1362 (docs/roadmap/R1362.md) and its offline sizing.
- **Every DO shadow run so far ran with `--no-kill-ledger`** (PR-613, PR-646, PR-657). So the re-walk rate was never measured, and the prune was qualified only where R1362 cannot arise.
- Options in play: (c) accept the re-walk's cost; (e) `on` only with `--no-kill-ledger`; (b) a re-walk that keeps the stop, recomputed on the no-ledger sequence (a soundness case drafted and adversarially reviewed; four gaps to close before building).

## 1. Where, with what
- **Server:** `bc4` **if the owner says yes**, under a coord lease. Otherwise the A/B does not run today, and only this plan stands.
  - **Why the owner is asked:** the scoped tests create customers and post sales documents through the Base App's sales library, which draws No. Series numbers. On BC 28/29 a gap-allowing series draws through `NumberSequence`, which the runner does not roll back, and the owner's rule puts number-sequence writes on `bc3` only. The partner project's own code has no `NumberSequence` and no No. Series use.
  - **The BC 28 alternative on `bc3` is not used:** it is a new, unproven DO pairing, needing setup.
  - **If there is no answer by 12:00Z, the A/B is dropped for today.**
- `bc4` is **BC 29**. The earlier DO prune evidence (PR-657's Queue legs) is from `bc6`, also BC 29. Different server, same major version.
  - No proof table covers DO areas (they list gates only). This A/B compares its own arms, on one server, in one window.
- **LethAL:** master 668f662a3 (PR-671's `on` mode and its `rewalked` count are in it), in a clean worktree.
- **Target and tests:** the DO build PR-657 used. **Area: Queue** (its file's lines 1-300, the five test scopes of PR-657's Q legs, and the same excluded test). Same selector, control and table ids.
- **Common to every run:**
  - the bc4 DO config: bc-linux-setup's bc4 config, with exactly three fields changed by a script that prints nothing: DO's package cache, `ciSessionKind: "client"`, and a fresh `bcdev.replayEvidenceStore` for this A/B;
  - `--request-ceiling-ms 420000`, `--stop-hung-sessions`, `--allow-large-run`;
  - a fresh `--db` per run;
  - `LETHAL_BC_REACH_PRUNE_REUSE=1`.

## 2. The runs, in this order
1. **S0, the seed:** `shadow` with the double replay, `--no-kill-ledger` (PR-657's Q command on this server).
   - It writes this lineage's `bc_prune_qualification` row for the Queue file, and the replay evidence.
   - It is also the per-mutant verdict reference for N on THIS server.
2. **Branch on S0's qualification.** Read the row and the decision of the next `on` run's banner.
   - **If Queue qualifies** (net > 0, acting spec §2): run **L, N, N, L**.
     - **L:** `on`, the kill ledger ON (default).
     - **N:** `on`, `--no-kill-ledger`.
   - **If Queue does NOT qualify:** stop the Queue arms. Report "Queue does not qualify on bc4" with its net, as a finding.
     - Then **only if a Subscribers seed can start by 13:00Z**: the same S0 for the Subscribers area (PR-613's subs scope), then **L, N** once each. Expected about 93 min a run, all ending by 19:00Z.
     - Otherwise stop there.
3. **Everything ends, doctor runs, and the lease is released (only if doctor is clean) by 19:30Z.** On any failure the lease is KEPT and the orchestrator is told.

## 3. What is read, per arm (from each run's report, `bcReachPrune` and `mutants`)
- `counts.stopped`, `counts.rewalked`, `counts.e0`, `counts.suffixC`, `prunedMs`, the audits (match, mismatch, inconclusive), and `e0UnattestedByBatch`;
- the run's wall time (first to last event), and the reuse hits and misses (stderr banner);
- per mutant: the verdict and `killingTest`, joined on the full site key (file, line, operator, start, end).

## 4. Pass, block and the decision
**Correctness (each a BLOCK if it fails, reported before any reading):**
- **N1.** N's verdicts equal S0's, per mutant: the same order, so no ledger effect.
  - Any move is a prune effect, or a layout effect from `plan` (acting spec §2's exception, ruled on with PR-606).
  - Each move is named and classified. An unexplained move is a BLOCK.
- **N2.** No prune-audit mismatch in any arm, and no `prune-unchecked` row.
- **L1.** L's verdicts are compared with N's per mutant, and every difference is listed with its cause. The ledger CAN move a verdict in either direction (the flag's own notice), so a difference is not by itself a BLOCK, but each must be named. A kill present in N and absent in L, with no R1174 re-walk on that mutant, is a BLOCK. (R1174 exists to re-walk such a survivor.)

**The measurement:** r = L's `counts.rewalked` / (L's `counts.stopped` + L's `counts.rewalked`), the share of decided stops a re-walk took back. Mean over the two L runs; each reported.

**The decision rule (from R1362's sizing, agreed 2026-12-09):**
- **r ≤ 10%:** option **(c)**, accept the cost; `on` with the ledger as today.
- **Otherwise, if N's mean wall time ≤ L's:** option **(e)**, `on` only with `--no-kill-ledger`.
- **Otherwise:** option **(b)**, filed as its own build task with the reviewed spec's four fixes.
- If L and N's wall times differ by less than the spread between the two runs of the same arm, the timing half is INDETERMINATE. Report r alone, and the orchestrator decides.

## 5. Void and stop rules
- **VOID** a run that overlaps a suspend or freeze in /coord/host/sleep.jsonl, or that shows HTTP 408, or "in-flight-unknown" with "operation timed out" (PR-657's checks).
- A VOID run is re-run once if time allows; otherwise its pair is reported as missing.
- Stop and tell the orchestrator on a quarantine, a tier-slowdown trigger, a doctor failure, or any test or step that commits a company-level object.
- The scoped tests commit company data (per-company DO tables), as on bc6. They touch no Company record.

## 6. Limits stated now
- **One area** (or two, with the fallback). The partner-project-wide exposure (sizing: up to 96% of the survivor saving) is an upper bound from shadow data, and this measures the rate on one area only.
- **Reuse is uneven between the arms:**
  - N's sequences equal S0's, so N can borrow S0's evidence;
  - L's ledger orders are listed at batch start and differ from S0's, so L borrows less.
  - That is the product's real behaviour, so it is kept. Each arm's hits are reported.
