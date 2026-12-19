# R703 Part B probe: can a second session read a committed test result after a stop?

Not yet run. Built for PR-789 (spec `docs/superpowers/specs/2026-12-19-pr788-789-installed-apps-and-committed-result.md` §2).
The owner publishes it and runs the driver on bc1, bc2 or bc3 under that server's coord lease. Nothing here talks to a server by
itself, and the control app is NOT a dependency (the probe copies its call shapes, not its objects).

## What it measures

After a stop lands late (the test's last statement ran, the `between` write did not), will `Test Method Line`, read from another session
with `ReadCommitted`, show that method's result as fresh? If it does, and never shows a stale or half-run result as fresh, Part B can
refuse the false `timeout`.

The probe reproduces the production shape (file:line in the AL comments):

| piece | production | probe |
|---|---|---|
| suite name | `ControlState.NextSuiteName` (:59-64) | `R703 Probe State` (a copy) |
| progress row | `ProgressBegin` (:938-975), `ProgressBetween` (:978-989), `LC Op Progress` | `R703 Progress` (+ `Suite Name`), same procedures |
| grouped call | `RunMany.RunAll` (:175-290) | `RunGrouped`: one suite per call, delete then create, every function line `Run=false`, two `Run` flips per method, `RunLine` filtered `header|function`, `Mgt.RunTests(RunLine, ALTestSuite)` |
| single call | `RunMethod` (ProgressBegin :47, `RunAllTests`, ProgressBetween :176) | `RunSingle`: ProgressBegin first, then the suite, `RunAllTests` |
| stop | `TryStopHungRunAt` (:1372-1442) | `StopAt`: lease `LockTable`+`Get`, progress `LockTable`+`Get`, refuse on index/token/state, `StopSession`, one `Commit` |

Arms (10 rounds each, `--k 1` is the single path, `--k 3` the grouped path with two instant passes before the target):

| arm | what | must read |
|---|---|---|
| A | `SlowPass`, pause (polling flag `resume`) after RunTests and before `between`; stopped in the pause | Success, fresh |
| A-lock | same, but the stopper holds both locks 3 s; the pause is released 600 ms in, so `between` runs into the held lock | Success after the 408; `between` not landed |
| B | `Hang` stopped mid-body; read right after the 408, and again once `SessionGone` is true | no fresh Success or Failure, at either reading |
| C | `Sleep20`, read mid-run, no stop | no fresh result |
| D | `FailAfterFlag`, paused and stopped | Failure, fresh |
| S1 | `SeedStale` leaves a committed Success on `Hang` under production's suite name; then a `Hang` call is stopped | no fresh Success |
| S2 | as S1 with a Failure | no fresh Failure |
| S3 | op N (`CpuThenPass`, 4 s of CPU) is stopped mid-CPU; op N+1 (same suite name, same method, now 90 s of CPU) starts at once, is stopped and read | no fresh result |
| latency | stop a `CpuHang` 10 times, time from the stop's answer to `SessionGone` | report only |
| spread | `SlowFixed` (fixed database work, scaled to about 1.5 s on its first trial), `--rounds 20`, durations | report only |
| suitename | `SuiteNameNow` twice per round: is production's name always `LC1`? | report only |

Run `suitename` first. S1, S2 and S3 call it themselves and use the name it returns.

## Pre-commitment

Committed before the first run, in commit `c36e62522` (the spec's §2). The decision rule, quoted:

- build Part B only if A, A-lock and D are 10/10, and B (both readings), C, S1, S2 and S3 are 0/10;
- a round that did not complete, or a failed read, REJECTS the arm and never counts as a pass;
- any fresh result in B, C, S1, S2 or S3 refuses Part B, and the finding is filed.
- If Part B is refused, R687 still ships alone in 1.0.0.36, and R703 records the refusal.

"Fresh" is the control app's own rule: exactly one function line resolves by (suite, codeunit, method), and its `Start Time` is at or
after the progress row's `Started At`. The driver's summary line says PASS, FAIL or REJECT per arm and k by that rule. Run both `--k 1` and
`--k 3` for every arm; the decision needs both.

Things the probe adds that the rule does not mention, so read them with the numbers:
- **`--keep-suite`** (S1, S2, S3, optional): production deletes and recreates the suite on every call, which wipes a stale line before the
  hang starts. With this flag the second call REUSES the suite, so a stale line really is there when the guard is tested. It is a harsher
  variant, not the production shape; report both.
- **Active Session may be blind** (the control app's comments say it was on bcwin). Arm B's second reading and `latency` need `SessionGone`.
  The driver checks, before the stop, that the census can see the target session; if not, the round is REJECTED. `--allow-blind-fallback`
  replaces the gone-check with a fixed 20 s wait and says so in the log (`goneBasis`).
- `StopAt` takes the session id from the progress row (the probe's lease has no `Op Session Id`), and takes a `holdMs` that production lacks
  (A-lock only).
- The progress row key is fixed (`R703`, op 1): each call overwrites the last call's row, as one op does in production.
- `ProgressBegin` at index 1 also resets `Last Completed Index` to 0 (production creates a fresh row at that point).
- The probe's suites are named by the caller (S1 to S3: production's name, probably `LC1`). It deletes and recreates that suite exactly as the
  control app does, so run it on a server nobody else is using under the lease; `ClearAll` deletes only the suites the probe logged.

### Watch amendment (2026-12-19, agreed with lethal-bugs before the arms it governs were run)

- **Why:** on bc1 the census is blind (a web-service session cannot see itself: R53; measured 10:56Z, total 1, self not visible). The
  first full run (probe 1.0.0.1) was VOID because of a probe bug (options formatted as ordinals); its files are kept apart.
- **Arms B, S1, S2 and S3 (both suite shapes) run under `drive-watch.ts`:**
  - after the stop's answer, the line Part B would read is polled every 200 ms until 60 s after the stop;
  - a fresh Success or Failure at ANY reading fails the round;
  - a held call with no answer at 60 s is VOID and rejects the arm;
  - each round logs the time of the last change to the line.
  The decision rule above is unchanged ("B (both readings)" is this watch).
- **Failed reads inside the watch** (agreed with lethal-bugs and the orchestrator; R1478: BC's license check can fail any fresh
  session with HTTP 500 before AL runs):
  - the FIRST reading after the stop's answer (production's timing) must succeed, or the round is rejected;
  - a later failed read is counted, and does not reject the round, only if there is no gap over 1,000 ms between good readings
    across the 60 s (which forces at least 60 good readings) and a good reading in the window's final second (59-60 s);
  - **there is no count floor.** The rule first said at least 250 good readings, then 200. Both changes came from smoke rounds
    before any counted round, each agreed with lethal-bugs:
    - B (k=1): 227 readings in 60 s, largest gap 353 ms, last good reading at 59,961 ms. Each read takes about 65 ms beyond the
      200 ms sleep, so 250 was unreachable.
    - S1 (k=1): 209 good readings, largest gap 393 ms, last at 60,010 ms; clean.
    - S3 (k=1): 172 good, 0 failed, largest gap 545 ms, last at 60,155 ms. Reads are slower while op N's session is still dying,
      so any fixed count rejects rounds whose coverage is fine.
  - a fresh Success or Failure at any good reading still fails the round;
  - an arm whose failed-read rate is above 5 % is reported INFRA-DEGRADED, and the orchestrator decides before it counts;
  - every arm reports its first-reading failure rate: the expected rate at which Part B's production read fails its first
    try (production then retries twice, and only then scores `error`/`completion-unread`: the spec);
  - every other arm (A, A-lock, D, C, latency, spread) and the A-k1 rerun keep the strict rule: any failed read rejects.
- **`latency`** reports the time from the stop SENT to the held call's answer, labelled so and not as "session gone". The time from
  the stop's ANSWER is logged beside it; a smoke round measured it at −22 ms (the held call answered before the stop's own reply), so
  it is no usable clock.
- **FROZEN (lethal-bugs' condition, 2026-12-19):** from the first counted round of run 3, no watch rule changes. A rule that then
  proves wrong rejects its arm, and the orchestrator rules.
- **Every arm counts its status reads and failed reads** and reports the rate. A failed read still rejects its round.
- **A-k1, first run** (`A-k1.jsonl`, run 2, 10:59Z): 9 of 10 ok; round 2 failed on HTTP 500 "Object reference not set to an instance of an
  object" on a Status read. The arm is REJECTED, and that stands as recorded. **One rerun only,** if the orchestrator confirms:
  - A-k1, 10 new rounds, under `drive-watch.ts`, reported beside the rejected arm;
  - any failed read or incomplete round in it STOPS Part B, with no second rerun;
  - every other arm keeps its first run, and no arm that fails on a measurement is rerun.

### Run 4 and the CPU pinning window (noted 2026-12-19, before the timing arms ran)

- **The window:** to protect another lane's timed run (alrunner's slot U), kraken pinned `bc1-bc-1` and `bc1-sql-1` to cores 8-19 (a
  live docker update, no restart, both healthy) from about **11:58Z until slot U ends**; kraken sets them back to all cores then. The
  probe's driver runs on cores 8-15, inside that range. Run 4's rounds in the window are the ones whose `ts` falls between 11:58Z and
  the end time kraken reports (written here when known).
- **Pass/fail arms** (A, A-lock, D, C, B, S1-S3): the decision does not depend on cores. One caveat: fewer cores can slow BC's reads, and
  the watch's 1,000 ms gap rule can then reject a round. That rejection is infrastructure; it is reported with its gap figures, and the
  orchestrator rules (the frozen rules stand).
- **Timing arms** (`latency`, `spread`): they DO depend on BC's cores and on the driver sharing them. If they run inside the window, their
  figures are reported as "pinned (cores 8-19)" and are NOT R703's readings. Both arms are taken again after slot U ends, on all cores,
  and those unpinned figures are R703's.
- **What happened (kraken, 2026-12-19):** the live pinning made `bc1-sql-1` abort (SIGABRT at 11:59:12Z). It restarted on its tmpfs and
  lost the logins, so every call from about 12:00:12Z answered HTTP 400 "Cannot establish a connection to the SQL Server/Database".
  kraken then un-pinned bc1 and restarted it (`scripts/bc-restart.sh`, SQL then BC; BC 28.4.53241.56590), which wiped every app on it.
- **Run 4's void** (the orchestrator's ruling, recorded like a heat stop; `run4/void-infra-1200Z/README.txt`): S1-k1 rounds 4-10 and the
  14 arms after it. S1-k1's clean rounds 1-3 stay on record but do not count. Run 4's counted results all ended before 11:58Z: A, A-lock
  and D at k=3 10/10; C at k=3 and B at k=1 0/10 fresh (B: 2,254 status reads, 0 failed).
- **Before run 5:**
  - `bc-linux-setup.ts --server bc1 --held-lease` republished control 1.0.0.35 (read-back sha256 = the pin) and every fixture, and
    doctor was ok on all four (`/coord/handoff/PR-789/bc1-setup-after-restart.log`);
  - probe 1.0.0.3 was republished;
  - the app list by id read the probe 1.0.0.3 and the control 1.0.0.35, both installed;
  - the health check passed: a status read, then one uncounted round of arm A at k=1, PASS 1/1 with 0 failed reads, which writes and
    commits a flag row, reads it in the test, and reads back the progress row and the committed result line.
- **Run 5** redoes S1-k1 as a whole arm and runs every pass/fail arm still owed, under the frozen rules, with bc1 on all cores. kraken
  allows it during slot U and will not pin again. The timing arms (`latency`, `spread`) wait until slot U is over, because that slot's
  load on server1 would be in their figures.

## Build

```bash
# from the repo root. The control app's .alpackages is the symbol path (the probe needs only Test Runner + base symbols).
# extensions/lethal-control/.alpackages is gitignored and absent in a fresh worktree; /work/lethal-wt/lane-code has one.
ALC="$LETHAL_ALC_DIR/alc"
"$ALC" /project:scripts/r703-partb-probe \
  /packagecachepath:extensions/lethal-control/.alpackages \
  /out:scripts/r703-partb-probe/out/R703_PartB_Probe_1.0.0.1.app
```

`out/` is ignored (`*.app`). Compiled clean with alc 18.1.43 (0 diagnostics).

## Publish (the owner)

Ids 91500-91549 (the scratch range; the control app owns 91000-91099). Under the server's lease, over the dev endpoint (`altool publishapp`
or `bcdev_app_publish`). The install codeunit registers web service `R703Probe` on install. When done: `bcdev_app_uninstall` with
`deleteData: true`, then `bcdev_app_unpublish`, by app id `ac29ef82-2db5-465e-8e81-e94de1cf1182` (a probe app, so `deleteData` is right).

## Run

```bash
bun scripts/r703-partb-probe/drive.ts --config <fixtures/<fixture>/lethal.config.bcN.json> --arm suitename --rounds 5 --out <dir>/suitename.jsonl
bun scripts/r703-partb-probe/drive.ts --config <cfg> --arm A --rounds 10 --k 1 --out <dir>/A-k1.jsonl     # and --k 3
# arms: A A-lock B C D S1 S2 S3 latency spread (spread: --rounds 20)
```

The driver reads the config the way `lethal run` does (`validateBcDevConfig`, `configuredOdataBaseUrl`, so `credentialsEnv` works) and never
prints the login. One JSONL line per round (the stop's HTTP status and first 400 characters of its body, the held call's status and body,
timings in ms, every Status reading) and one summary line per run. Arm C takes about 25 s a round, B and S1 to S3 about 10 to 15 s,
`latency` up to 90 s.

## Results (bc1, 2026-12-19; probe 1.0.0.3 for every counted arm, read from the server by app id)

**Part B is REFUSED** by the decision rule. The full verdict: `/coord/handoff/PR-789/probe/verdict-run5.md`; the
raw files: `/coord/handoff/PR-789/probe/run2` (drive.ts), `run3`, `run4`, `run5` (drive-watch.ts).

- **The failing round:** S3 at k=3 (production suite shape), round 10. The stopped op N+1's line read `Skipped` at production's
  timing, then a FRESH Success 19,069 ms after the stop; the row moved to `between`. Which session wrote it is not proven.
  That is filed as R1479 (coord PR-928).
- **Every other counted arm passed:**
  - A, A-lock and D: 10/10 at k=1 and k=3 (A-k1's first run was rejected on one R1478 500, and its one pre-committed rerun
    passed);
  - B, C and S1-S3: 0/10 fresh at k=1 and k=3, in both suite shapes. S3-k3 also had one probe read race (Count then
    FindFirst while the suite was recreated).
- **Void, kept apart:** run 1 (probe 1.0.0.1, options formatted as ordinals), A-k3's first 5 rounds (the grouped path paused
  after every method, fixed in 1.0.0.3), and run 4's arms after bc1's SQL abort (~12:00Z, caused by a live CPU pinning).
- **R703's readings:**
  - cancel latency (stop sent → the stopped call's HTTP answer): median 76 ms, 64-142, n=10;
  - spread (one fixed-work method, 20 runs): bimodal, 1,300-1,480 ms for 9 runs and 2,927-3,057 ms for 11 runs in a row.
