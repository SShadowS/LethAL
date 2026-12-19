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
   - It reads `NAV App Installed App`, which the API already has read permission on (R733), and returns EVERY row as
     `[{id, version}]`: `id` lowercase without braces, `version` as `major.minor.build.revision`, sorted by id. It
     leaves nothing out.
   - R433 does not apply: this is an AL read of the table, not the automation `extensions` list.
2. **The client leaves out, by id, only what THIS run publishes, plus the control app:** its instrumented targets, its
   test app, and every other app its config publishes (companion or library apps). Nothing else.
   - Not the registry (lethal-bugs' read, MUST 1): `LC Target Artifact Registry` rows are never deleted and are keyed by
     id only, so an app LethAL once instrumented would leave the list for good, its later plain versions too. That is
     the unsafe direction (tests read as old).
   - Other projects' targets and other gates' test apps then move `I` between runs: coarse, the safe direction.
2a. **When it is read (MUST 2):**
   - under the lease, at the same moment as the digests it goes into;
   - in an env-tool session, AFTER the hook's publish, in the deferred read-back (R373), never from a pre-lease read;
   - again after execution, as R389's closed-world check does. If the two reads differ, no digests are recorded and the
     report carries a new warning, `installed-apps-changed-during-run`, naming the ids that changed. Verify of that run
     then refuses through today's "no digests" path, and the warning says why. (A new warning code: pre-committed in the
     gates' warning sets as absent.)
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
7. **Version gate (corrected; the orchestrator's ruling, 2026-12-19):** `MIN_CONTROL_VERSION` STAYS 1.0.0.29.
   - `bc-demo` (the owner's laptop mode) and lethal-bugs' DOTests series (`--control-pin pr309`) run 1.0.0.29 on purpose,
     and raising the minimum would refuse every BC run there.
   - On a control app without `InstalledApps` (BC answers 404), the read fails by name, with the control's version. The
     run executes and scores as before, but records no test digests, and the warning names the version. `lethal verify`
     against such a server refuses `dependency-unreadable`, naming it. Never an empty list.
   - This is the S1 rule: an unreadable list is any failed digest read.
   - Red tests: an older control (the run scores, no digests, the version named); verify refused (the version named); and
     1.0.0.36 records digests.

**Measure, pre-committed, during the re-proof (no extra run):** the re-proof's driver reads `InstalledApps` before and
after each gate on each server.
- **Prediction:** within one gate, the list read at its start equals the list at its end on every server, once that
  gate's own published apps (its targets, test app and config apps) and the control app are left out. Every app a gate
  publishes is one of those.
- **Between gates,** the list changes by the other gates' targets and test apps (each left out only in its own run).
  That is reported as the expected coarse churn, the safe direction, with a count of the ids that moved per server.
- **Any within-gate difference is a finding,** filed before the change merges. The figures are counts and app ids only.

**Red tests, one per direction:**
- an installed app's version changes, or one is added or removed → every digest moves, and the cause is `installed-apps`;
- one of this run's targets is republished under a new version → no digest moves;
- the run's test app, or a second app its config publishes, is republished → no digest moves;
- an app registered on the server by an EARLIER run, not published by this one, changes → every digest moves;
- the list differs between the read under the lease and the read after execution → no digests recorded, and the warning
  names the changed ids;
- an env-tool session reads the list after the hook's publish, not before (a call-order counter);
- al-runner v3 → no `I` line;
- a control app below 1.0.0.36 → refused at session start by name;
- the `D` line, and so `test_app_deps`, does not move when only the installed list moves (resume identity unchanged).

**A stated limit (SHOULD 3):** `I` hashes `id version` only. An outside app republished in place, at the same version
with other content (setup does this, R623), is not seen. It goes into `digest-inputs.ts`'s limits as the remainder of
L0. L0 is narrowed, not closed.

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
   - **A failed after-stop read is retried, then `error`, never `timeout`** (R1478; lethal-bugs' ruling, accepted by the
     orchestrator 2026-12-19: `/coord/handoff/PR-789/ruling-unread-stop-bugs.md`).
     - BC's license check can fail any fresh session with HTTP 500 before AL runs (R1478). So `completedBeforeStop`'s read is
       retried up to twice on a 500, inside the same `KEPT_ANSWER_READ_MS` bound.
     - If it still fails, a MUTATED run scores `error` with the new stop cause `completion-unread`, and the message names the
       read's last error. Never `timeout`, so never `timeout-killed`: a kill without its evidence step is R204's false kill.
     - An UNMUTATED run (baseline, confirm) is unchanged: `ownStopAsTimeout` maps `completion-unread` to `timeout`, as it does
       `stopped-after-completion`.
     - R577's reproduction needs BOTH runs' after-stop reads to succeed and show no completion; a failed read in either is
       `error`.
     - A read that succeeds but cannot show completion (W1, W2, Part B's field absent) stays `timeout`: R204's accepted
       residual.
     - If the cause reaches `SessionReport`, the full CLAUDE.md ripple applies.
     - Red tests, grouped and single:
       - three 500s → `error`/`completion-unread`;
       - a 500, then a read showing completion → `stopped-after-completion`;
       - a 500, then a read with no completion → `timeout`;
       - unmutated with three 500s → `timeout`;
       - R577's second read fails → `error`.
     - Gates: 0 `completion-unread`, pre-committed; any one is a BLOCK, and the orchestrator rules on it.
4. **Single path:** the stop hook first reads row 1's token (one bounded `getOperationStatus`), then calls
   `stopHungRunAt(1, token)`. If the token read fails, it falls back to today's `stopHungRun`; then Part B cannot apply,
   and the result is Part A's or `timeout`.
   - **The token read (SHOULD 1):** the progress row is read with `ReadIsolation::ReadCommitted`, so it never waits on a
     lock the hung session holds. Its bound is `KEPT_ANSWER_READ_MS`, the bound `completedBeforeStop` already uses,
     inside R503's clamp. The probe reports its latency during a hang (arm B).
5. **Baselines (SHOULD 2):** an unmutated run's `stopped-after-completion` with a `stopState` is read back as `timeout`
   by `ownStopAsTimeout` (orchestrator, R658). So Part B cannot change a baseline's verdict, and a red test pins it.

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
| S3 | the still-dying session (lethal-bugs' MUST 3): op N's method is stopped while CPU-bound but would record soon after (inside the measured cancel latency); op N+1 starts at once on the same suite name with the same method, and hangs; op N+1 is stopped and read | not a fresh Success or Failure |

- **The suite name:** the probe first records the name production uses for each call (`NextSuiteName()`, a per-session
  counter; is it always `LC1`?), and S1, S2 and S3 use exactly that name.
- **Arm B is read twice:** right after the 408 (production timing), and again once the session is confirmed gone. A
  fresh result at either reading rejects the arm.

- **Decision rule:**
  - build Part B only if A, A-lock and D are 10/10, and B (both readings), C, S1, S2 and S3 are 0/10;
  - a round that did not complete, or a failed read, REJECTS the arm and never counts as a pass;
  - any fresh result in B, C, S1, S2 or S3 refuses Part B, and the finding is filed.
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
- a baseline (unmutated) run with a fresh Success after its stop still scores `timeout` (`ownStopAsTimeout`);
- a source pin for the AL read's `ReadCommitted` and exactly-one rule (a supplement only).

## 3. One control version, one proof

- **Outcome (2026-12-19): the probe REFUSED Part B** (`/coord/handoff/PR-789/probe/verdict-run5.md`; its finding is
  R1479). So 1.0.0.36 carries only the `InstalledApps` action; Part B's commits were dropped.
- **The control app** 1.0.0.36 is compiled with alc, pinned under `/coord/handoff/PR-789/control/pinned/` with its sha256
  (a31c3ddf…f65f), and `CONTROL_APP` and `CONTROL_SHA256` are updated. `MIN_CONTROL_VERSION` stays 1.0.0.29 (§1 item 7),
  and docs/gates/README.md's feature-by-version list gets the line.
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
  - control 1.0.0.36 is needed to record test digests and to verify; an older control still runs, with no digests.
