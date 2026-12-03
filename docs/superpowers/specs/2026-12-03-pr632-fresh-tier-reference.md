# PR-632 (R1228): a fresh-tier reference for the aged-tier monitor, SHADOW only

Status: **r1 WITHDRAWN 2026-12-03, never built.**
- The spec-adversary review and PR-632 step 0 refuted its premise (`/coord/handoff/PR-632/premise.md`, `step0.md`):
  - a tier was cured with no new `databaseId`;
  - mutant rows carry the population mix;
  - most slow hours are host-wide (shared by two servers, r = 0.67), so a per-tier detector would ask for useless
    restarts.
- Follow-ups: R1319, R1320.
- r1 was: pre-commitment, lethal-bugs, 2026-12-03. Evidence: `/coord/handoff/PR-631/proposal.md` (`score.py`).

## 1. Why
The tier-slowdown monitor (PR-466, r5; `tier-slowdown.ts`) divides each passing mutant row's own duration by the same
test's BASELINE own duration. PR-631 measured that this reference is the wrong yardstick:
- On a healthy tier, a passing mutant row runs at 0.3-0.8x its baseline. Every live monitor line since 4804628d0
  peaks at 0.30-0.90, and the ratio varies by run (0.27 to 0.91). A baseline row also collects coverage.
- It is blind to a run that STARTS on an aged tier: PR-427 Subscribers on 11-25 ran 4.27x slow and read 0.91.
- It is blind to a resume that reuses an aged baseline (edocs-b3 segments 2-3 reused segment 1's).
- It missed edocs-b3 segment 4, which aged to 1.6-3.0x inside the run and read at most 2.13-2.32.

## 2. The reference
**Fresh tier.** A BC tier slows with hours of WORK since its restart, not with idle time (R1228: PR-513, f4-a). So
"fresh" means the first 60 min of LethAL mutant work on a database.
- **The restart key is the lease row's `databaseId`** (R969, control 1.0.0.26). On bc1-bc6 the database is in memory,
  so a restart mints a new one. `serverGeneration` is NOT the key: ForceResetLease also changes it, with no restart.
- **The per-server file.** Each run has its own results store, so the reference cannot live in one. It lives in a
  JSON file per server, under a new optional config field `tierReferenceDir`. The file name is the server's
  resource key, hashed. One file holds one record per (`databaseId`, `testAppHash`):
  - `workMs`: the LethAL mutant-phase time spent on this `databaseId` so far, over every run that wrote the file;
  - `tests`: test → the median own duration of its passing mutant rows recorded while `workMs` < 60 min;
  - `rows`: the count behind each median;
  - `sealed`: set once `workMs` reaches 60 min.
- **Writing.** A run adds its mutant-phase time to `workMs`, and while `workMs` < 60 min it adds its passing mutant
  rows to `tests`. It writes at each batch end and at session end, by write-temp-then-rename. One run per server
  holds the lease, so the writes are serialized. A failed read or write is a shadow warning and never fails the run.
- **Reading.** A row's reference is the sealed record's median for that test, under the current `databaseId` and
  `testAppHash`. When there is none, the run's OWN first 60 min of passing mutant rows on this `databaseId` is used
  (**the fallback**). That fallback is carried across a `--resume` on the same `databaseId` from the store's earlier
  runs. The arming line names which reference each row used, as counts.
- **Threshold and windowing.** The same sliding 60-min median, checked every 50 rows, with at least 50 rows, the
  same PSI guard (under 20%) and the same suspend-log rule (R1293). The threshold is **2.0**: healthy mutant-row
  ratios against a mutant-row reference sit near 1.0 (segment 4's first 6 h: 0.53-1.05 by tenth).
- **Shadow only.** It emits `tier-aged-would-stop` (its figures plus `reference: "fresh" | "own-first-hour"` and
  `databaseId`) and prints one console line. It never stops a run, never drops a row, and never feeds the existing
  opt-in `--tier-slowdown-stop`. The existing monitor runs unchanged beside it, so no existing figure, event or
  warning set moves.
- **The eventual action, not built here:** on bc1-bc6 a restart is kraken's or the owner's. So when the shadow is
  ruled good, the action is "stop the run and ask for a restart" (a `kraken coord ask --kind bc-restart` by the
  driver), never a self-restart. Stopping waits for a shadow DOTests run read against §4, and for the
  orchestrator's ruling.

## 3. What changes the reference (pre-committed)
- **A new `databaseId`** (a restart): a new record. The old records are never read again and are kept for audit.
- **The same `databaseId` with a new `serverGeneration`** (ForceResetLease): no change.
- **The same `databaseId` with a new `testAppHash`:** no record exists for the new hash. If `workMs` is still under
  60 min, the new hash's record is filled. Otherwise the run uses the fallback, and the arming line says the fresh
  reference is missing because the test app changed after the tier was 60 min old.
  - `workMs` is per `databaseId`, not per hash: the tier's age does not reset with a new test app.
- **No `databaseId`** (no lease, or a control app below 1.0.0.26): fallback only, and the line says so.
- **No `tierReferenceDir`:** fallback only.
- **Work by anything not writing the file** (another tool, or a gate whose config has no `tierReferenceDir`) is not
  counted. This is a stated limit: such a tier can be sealed as "fresh" while it is older. The arming line prints
  `workMs`, so a reader can check it.

## 4. Predictions (pre-committed before any replay is run)
Replayed offline from store copies through the real monitor code (a replay harness feeds stored rows in id order with
synthetic times at the segment's measured row rate, PSI 0, and no suspends). Threshold 2.0.

| case | reference in the replay | prediction |
|---|---|---|
| A. PR-427 Subscribers, 11-25 (bc4, started aged) | SUBSTITUTE: PR-613 leg A Subscribers' first 60 min of passing mutant rows (bc6, 12-03), as if sealed for the same test app. No bc4 record existed that day. | fires at the first full window, 60-75 min in |
| B. edocs-b3 segment 4 (aged in run) | fallback: its own first 60 min | fires between 6.4 and 8.3 h in; silent before 6.0 h |
| C. edocs-b3 segments 1-3 | (i) fallback: segment 1's first 60 min, carried across both resumes; (ii) substitute: segment 4's first 60 min | silent in all three, under both |
| D. edocs-b3 segment 5 | segment 4's record (same `databaseId`) | silent |

- **Case A's substitute is a stated assumption:** bc4 and bc6 are the same build on one host. The live claim it
  supports is only "a fresh record from the same server would have fired".
- **Pass rule:** every row of the table holds. A miss is reported as a miss; the threshold is not re-tuned to pass
  it.

## 5. Tests (each red-checked in its direction)
- A fresh record seals at 60 min of work, and later rows never enter it.
- Aged rows fire against a fresh record; healthy rows stay silent.
- No record → the fallback is used and said; no `databaseId` → the fallback.
- A new `databaseId` gives a new record; a new `serverGeneration` alone does not.
- A new `testAppHash` after sealing → the fallback; before sealing → filled.
- Shadow never stops: there is no stop call and no dropped row with `--tier-slowdown-stop` absent AND present.
- A file read or write error → a warning, and the run goes on.
- Tests never touch `/coord`: the directory is a temp dir.

## 6. Out of scope
The stop itself; the restart ask; changing the existing monitor; v3 (the monitor is bcdev-only).
