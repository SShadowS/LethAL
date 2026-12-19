# Spec: the installed-app list in every BC test digest (R687), and the committed test result after a stop (R703 Part B)

Coord PR-788 and PR-789, built together (the orchestrator's ruling, 2026-12-19): one LethAL Control version (1.0.0.36),
one re-proof on bc1-bc3, one v3 gate. lethal-code, against master 539ee9d19. lethal-bugs reads this before any code.

Both are BC (`bcdev`) correctness only. Neither touches al-runner v3, which has no server and no control app, so a full
run of the large project (v3) cannot move.

## 1. R687: the installed-app list folds into every BC test digest

**The gap (R434, still open):** `lethal verify` cannot see an app installed outside the test app's dependency closure. A
global subscriber, a setup change or a test-runner extension can be installed or upgraded, and every test still reads as
old. The digest's `D` line covers only the closure (`digest-inputs.ts`, its limit L0).

**The design:**
1. **A new control procedure `InstalledApps`** (codeunit 91003, a new OData action; BC validates a request's shape, so a
   new action, never a new parameter on an old one).
   - It reads `NAV App Installed App`, which the API already has read permission on (R733), and returns `[{id, version}]`:
     `id` lowercase without braces, `version` as `major.minor.build.revision`, sorted by id.
   - **It leaves out what LethAL itself changes:**
     - every app id in `LC Target Artifact Registry` (table 91001: LethAL's instrumented targets; a republish keeps the
       id while the minted version changes);
     - the control app's own id.
   - R433 does not apply: this is an AL read of the table, not the automation `extensions` list.
2. **The client leaves out the run's test app by id.** It is not in the registry, and every gate republishes it.
3. **A new digest line, `I <sha256 of the sorted "id version" lines>`, and a new optional `DigestInputs.installed`.**
   - It is NOT folded into `dependencyFingerprint` (the `D` line). That fingerprint is also the test-app identity
     (`test_app_deps`) that `--resume`, `--skip-known-survivors`, baseline reuse and replay compare. Folding it there
     would stop every resume on a shared server whenever another gate published.
   - A separate line moves the verify digest only.
4. **Both sides compute it, the same way:**
   - the run side, where digests are recorded (orchestrator `digestsOf`, including the deferred env-tool digests (R373)
     and the closed-world pass);
   - the verify side (`planVerify`'s inputs).
   On al-runner v3 the field is absent, and so is the line (no server).
5. **Explaining a refusal:**
   - a new recorded part `installed` (16 hex), as the other parts are;
   - a new `NewTestCause` `"installed-apps"`, so `explainNewTests` names it;
   - verify's cause text: "an app installed on the server, outside the test app's dependencies, changed".
6. **Scheme:** every BC digest changes, so `TEST_DIGEST_SCHEME` goes v3 → v4. A source run recorded before this version is
   refused by verify once, with today's `source-predates-verify` message (run the source session again). The CHANGELOG
   says so.
7. **Version gate:** the run side and verify cannot do without the procedure (no fallback; a missing list must never read
   as "no apps"). So `MIN_CONTROL_VERSION` rises to 1.0.0.36, which Part B needs too. Setup already publishes the current
   control app on every gate server.

**Measure, pre-committed, during the re-proof (no extra run):** the re-proof's driver reads `InstalledApps` before and
after each gate on each server.
- **Prediction:** within one gate, the list read at its start equals the list at its end on every server. Every app a
  gate publishes is a registered target, the control app, or that gate's own test app (left out by the client, so not
  read here).
- **Between gates,** the list may change by other fixture test apps, which are left out only for their own run. That is
  reported as the expected coarse churn, the safe direction.
- **Any within-gate difference is a finding,** filed before the change merges. The figures are counts and app ids only.

**Red tests, one per direction:**
- an installed app's version changes, or one is added or removed → every digest moves, and the cause is `installed-apps`;
- a registered target is republished under a new version → no digest moves;
- the run's test app is republished → no digest moves;
- al-runner v3 → no `I` line;
- a control app below 1.0.0.36 → refused at session start by name;
- the `D` line, and so `test_app_deps`, does not move when only the installed list moves (resume identity unchanged).

## 2. R703 Part B: a committed result after a stop refuses the `timeout`

**The residual (R204, narrowed):** a stop can land after a test's last statement. Part A (built) refuses the `timeout` when
the progress row shows the method completed (`lastCompletedIndex >= index`). It cannot see:
- **W1:** the `between` write rolled back under the stop (the grouped path holds the progress lock while it stops; the
  single path can lose it too);
- **W2:** inside the platform, before the result commits. W2 stays the R53 residue; Part B cannot see it.

**What today's code changes from the October plan** (`docs/superpowers/plans/2026-10-06-R-204b-stop-path-outcomes.md`):
- **The single path already has a token.** `RunMutant` fences index 1, and `ProgressBegin` writes the row and its token.
  Only the client lacks the token, so it reads it from `GetOperationStatus`; no AL change is needed for that.
- **The suite is per call:** `NextSuiteName()` is a per-session counter, and a call deletes and recreates its suite. A
  stale line can still meet the same name from ANOTHER session's call, and inside one call earlier methods' lines persist.
  The Start-Time guard stays.
- **The stop hook also runs for unmutated baseline runs** (bcdev-backend's hook for `pendingMutantId === ""` and
  `stopHungSessions`). So Part B's single-path change reaches baselines too, and the baseline legs are pre-committed as
  unchanged.
- **The version** is 1.0.0.36, not 1.0.0.21/22. Cronus28 is parked, so the probe runs on bc1-bc3 under leases.

**The design (after the probe passes, below):**
1. **`LC Op Progress` gets a `Suite Name` field** (additive; extension upgrade). `ProgressBegin` stores the call's suite name.
2. **`GetOperationStatus` adds `opProgress.methodResult`** (`Success` | `Failure`, or absent) and `methodResultStart`.
   - The read uses `Test Method Line` with `ReadIsolation::ReadCommitted`, resolved by (suite, codeunit, method).
   - It must resolve to **exactly one** function line, whose `Start Time >= Progress."Started At"`. Otherwise the field
     is absent. An additive field: older readers ignore it.
3. **Client:**
   - `parseOperationStatus` reads `methodResult` (optional);
   - the shared after-stop helper `completedBeforeStop` refuses the `timeout` (`error`, `stopped-after-completion`)
     when EITHER:
     - Part A's rule holds (unchanged), OR
     - the row is ours, its index AND token equal the stop decision's, and `methodResult` is a fresh Success or Failure;
   - an absent field, a read that fails, or a mismatch keeps `timeout`: today's rule, never a guess.
4. **Single path:** the stop hook first reads row 1's token (one bounded `getOperationStatus`), then calls
   `stopHungRunAt(1, token)`. If the token read fails, it falls back to today's `stopHungRun`; then Part B cannot apply,
   and the result is Part A's or `timeout`.

**Probe first, pre-committed** (an al-probe app, ids 91500+, on bc1 under its lease; the R-204b plan's arms, in the
production shape):
- Each call builds one suite with `Run = false` on every function line, flips the two Run flags per method, and calls
  `Test Suite Mgt.RunTests` on the filtered record, with k = 1 and k = 3.
- Cross-session reads use `ReadCommitted` and require exactly one line.
- 10 rounds an arm. Every round logs the stop's HTTP status and the first 400 characters of its body.

| arm | what | must read |
|---|---|---|
| A | a slow-pass method, with a database-polling pause after `RunTests` and before the `between` write; stopped in the pause | Success, fresh |
| A-lock | the real ordering: the stopper takes the lease lock, then the progress lock, then `StopSession` and Commit, while `ProgressBetween` blocks | Success after the 408; `between` rolled back |
| B | a hang, stopped mid-body | not Success or Failure |
| C | a sleep, read mid-run without a stop | not Success or Failure |
| D | a failing method, paused and stopped | Failure, fresh |
| S1 | a stale Success: the same suite name and line ran and passed earlier, from another session; then a hang is stopped mid-body | not a fresh Success |
| S2 | as S1, with a stale Failure | not a fresh Failure |

- **Decision rule:**
  - build Part B only if A, A-lock and D are 10/10, and B, C, S1 and S2 are 0/10;
  - a round that did not complete, or a failed read, REJECTS the arm and never counts as a pass;
  - any fresh result in B, C, S1 or S2 refuses Part B, and the finding is filed.
- **If Part B is refused,** R687 still ships alone in 1.0.0.36, and R703 records the refusal.
- **R703's measurement,** in the same probe session, reported with no decision rule:
  - BC's cancel latency for CPU-only AL after `StopSession` (the time from the stop to the session gone, 10 rounds);
  - the run-to-run spread of a slow test near a budget (the same method 20 times, its durations).

**Red tests, one per direction (grouped and single):**
- a fresh Success → refused (`stopped-after-completion`);
- a fresh Failure → refused;
- a stale result (Start Time before the row's Started At) → `timeout`;
- an index or token mismatch → `timeout`;
- no line, or more than one → `timeout` (the field is absent);
- the field absent → `timeout`;
- single path: the hook reads the token and calls `stopHungRunAt(1, token)`; a failed token read falls back to
  `stopHungRun`, and the same rules apply;
- a source pin for the AL read's `ReadCommitted` and exactly-one rule (a supplement only).

## 3. One control version, one proof

- **The control app** 1.0.0.36 carries both: the `InstalledApps` action, and `Suite Name` plus `methodResult`. It is
  compiled with alc, pinned under `/coord/handoff/PR-789/control/pinned/` with its sha256, and `CONTROL_APP` and
  `CONTROL_SHA256` are updated. `MIN_CONTROL_VERSION` goes to 1.0.0.36, and docs/gates/README.md's feature-by-version list
  gets the line.
- **Re-proof** (the orchestrator is told before it starts):
  - bc1-bc3, each under its own lease, setup publishing 1.0.0.36;
  - all 13 gates on each, plus `itest:hang` on bc2 and bc3 and bcdev-prune on bc1, each per mutant equal to its
    committed baseline;
  - plus the full v3 gate;
  - the proof row goes into docs/gates/servers.md;
  - R687's measurement is read around each gate.
- **Pre-committed:**
  - every gate's per-mutant figures are unchanged;
  - itest:hang's ON, SINGLE and BASELINE legs are unchanged (Part B only refuses a false `timeout`, and the legs record
    none today);
  - any difference is a BLOCK.
- **CHANGELOG** (unreleased):
  - a stop that lands after a test's last statement no longer scores a passed or failed test `timeout-killed`, when BC
    committed the result;
  - `lethal verify` treats a change to an installed app outside the test app's dependencies as making every test new;
  - verify refuses source runs from before this version once;
  - control 1.0.0.36 is required.
