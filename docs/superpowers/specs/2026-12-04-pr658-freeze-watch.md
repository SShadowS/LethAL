# PR-658 (R1336): a freeze watch that sees sub-second task freezes inside the run

Pre-commitment, lethal-code, 2026-12-04, before any code. The measurements came first, as the orchestrator ordered;
it accepted the numbers and the 150 ms threshold on 2026-12-04, about 21:35Z.

## The gap (R1336)
- PR-252's suspend check compares CLOCK_BOOTTIME with CLOCK_MONOTONIC. The two separate only across a real sleep.
- A failed suspend attempt freezes every task for up to about 1 s without sleeping, and both clocks advance
  together. So LethAL's own check saw 0 suspends from 06:44Z to 07:21Z on 2026-12-04, while `/coord/host/sleep.jsonl`
  logged one attempt every 30 s.
- That log exists only on server1's container. A run anywhere else has the clock check only.

## What was measured (all under `/coord/handoff/PR-658/`)
- **The probe** (`stall-probe.ts`): two timers due every 50 ms, one in a Worker (its own thread and event loop) and
  one on the main thread. Each records how late it fires.
- **No freeze, real load** (`day.ndjson`, 2026-12-04 10:05Z to 21:29Z):
  - 607 minutes and 726,701 ticks per timer. The two restart gaps (12:02-12:16Z and 13:00-14:04Z) hold no rows.
  - No suspend in `sleep.jsonl` overlaps the probe.
  - **Zero** firings of 100 ms or more, on either timer.
  - The worker timer's worst minute was 50 ms (load1 30-60). At load1 above 100 (39 minutes, peak 299, cpu PSI avg10
    up to 32) its worst was 29 ms.
- **A freeze** (`smoke.ndjson`; SIGSTOP then SIGCONT of the probe, the stand-in for the kernel freezing tasks):
  freezes of 0.2, 0.5 and 1 s showed as 168-180, 465-507 and 974 ms late on the worker timer.
- **A busy main thread** (`main-block.out`): blocking the main thread for 3 s moved the worker timer by 2-12 ms. A
  big parse or `JSON.parse` in `lethal run` therefore cannot pass for a freeze. This is why the watch lives in a
  worker.

## The threshold: 150 ms
- It is 3 times the worst lateness seen in 607 minutes of real load, peak load1 299.
- It catches a freeze of about 0.2 s and longer.
- **The limit, stated plainly:** a freeze shorter than about 0.15 s cannot be told apart from load. `sleep.jsonl`
  records whole seconds, so it is not known how many of the "0 s" attempts at 06:44-07:21Z were that short.
  **`/coord/host/sleep.jsonl` stays the authority** where it exists. The watch adds a check where it does not, and a
  second witness where it does.

## The change
1. **The watch** (`packages/runner/src/freeze-watch.ts`, new):
   - `startFreezeWatch()` starts one Worker that sets a 50 ms timer and records how late each firing is.
   - The worker writes its counts into a `SharedArrayBuffer`: ticks, firings 150 ms or more late, the largest
     lateness, and the wall-clock time of the first and last such firing. The main thread reads them synchronously,
     with no message round trip, so a busy main thread cannot delay or lose the reading.
   - `stop()` ends the worker and returns those figures. The worker is `unref`'d, so it never holds the process open.
2. **Wired in `runSession`**, beside PR-252's `createSuspendWatch()`:
   - It starts with the run and is stopped in the run's cleanups, so every exit path ends it, a throw included.
   - At the end of a run, just before `emitSuspendLog`, if the watch saw a freeze, the run emits **one** warning,
     code **`run-froze`**. Its message gives the count, the largest lateness, and the first and last times, for
     example `[lethal] the freeze watch saw 37 freeze(s) of 150 ms or more (largest 974 ms) between 06:44:49Z and
     07:20:09Z; durations include them (PR-658)`.
   - **A watch that never ticked cannot vouch.** If it recorded 0 ticks, the run emits `run-froze` saying so, and the
     void rule below counts it as a freeze. That case is never silent: an empty reading must not pass for "no freeze".
3. **The void rule** (`suspendLogWarning` in `sleep-log.ts`) takes the freeze count as a third input:
   - Where server1's log exists, the timings are VOID (`run-timings-void`) when the log shows a suspend, cannot vouch,
     LethAL's clock saw a suspend, **or the freeze watch saw a freeze**. `run-suspend-log` (clean) needs all of them
     clean. The message adds the watch's count.
   - The "they DISAGREE" text then names the watch too. A log showing a suspend that neither the clock nor the watch
     saw still says DISAGREE. A suspend the watch saw and the clock did not is not a disagreement: that is the 06:44Z
     case.
   - **Where no log exists**, nothing changes: no `run-suspend-log` and no `run-timings-void`, as today. The
     `run-froze` warning alone tells the reader, as `run-suspended` does today.
4. **The gates:** `run-froze` joins `LOGGED_ONLY` in `itest/gate-warnings.ts`, beside `run-suspended`, for the same
   reason: it follows the host, not the build.

## Warning sets, per gate
- **Every `GATE_WARNINGS` entry in `gate-expected.ts` stays as committed.** No gate's set gains or loses a code.
  - `run-froze` is logged-only.
  - The one code a freeze can move, `run-suspend-log` to `run-timings-void`, is logged-only in every gate already
    (PR-584).
  - A gate on a host that froze prints a `[gate-warnings] <gate>/<leg>: run-froze: ...` line and still passes on its
    figures. Its timings are void by CLAUDE.md's suspend rule, as today.
- **Predicted for the post-build gates:** on a host with no suspend in `sleep.jsonl`, no gate leg prints `run-froze`,
  and every leg's warning set equals its committed one.

## Not changed
- No `SessionReport` field, no new caveat, no schema change. The existing `run-timings-void` caveat carries the
  consequence, and the TIMING fold is unchanged.
- PR-252's clock check, its threshold, and the `run-suspended` warning.
- Verdicts: deadlines are monotonic (PR-264). A freeze lengthens durations and can push a slow test past its timeout,
  which is why timings are voided, but this change never touches a verdict.

## Tests (each red-checked in both directions)
- **Real path, no fake:** blocking the main thread for 400 ms while the watch runs gives 0 freezes and more than 0
  ticks.
- **Detection:** a test-only message makes the worker busy-wait 300 ms inside its own thread, the in-process stand-in
  for a freeze. The watch then reports at least 1 freeze with a largest lateness of at least 250 ms.
  - Red: raise the comparison to 1,000 ms, and this test fails.
- **The boundary:** the pure "is this firing a freeze" check counts 150 ms and does not count 149 ms.
- **0 ticks:** a watch whose worker never ran reports "cannot vouch", and the void rule treats it as a freeze.
- **The void rule:** each input in each direction.
  - A clean log, 0 clock suspends and 0 freezes gives `run-suspend-log`.
  - The same with 1 freeze gives `run-timings-void` (red: drop the freeze input).
  - A suspended log with 1 freeze and 0 clock suspends gives no DISAGREE text (red: compare only the clock).
  - No log and 1 freeze gives no `suspendLogWarning`, only `run-froze`.
- **Cleanup:** the worker ends when `runSession` throws (a counting fake around `startFreezeWatch`).
- **Gates:** `LOGGED_ONLY` holds `run-froze`, and `assertGateWarnings` passes a leg whose only extra code is
  `run-froze`.

## Order of work
This pre-commitment, then a spec-adversary review, then the build, red checks, VERIFY, an Opus review, CI, and the
gates: the full v3 gate, plus `itest:bcdev` on one bc server for a run under real BC load. Live and heavy steps wait
until the orchestrator clears the heavy slot (server1's heat rule, 2026-12-04). Writing only before then.

## Amendment 1 (2026-12-04, about 22:00Z): the spec-adversary's findings; written before any code
The review found the measurements, the worker plus shared-memory design and the 150 ms threshold sound. It also
confirmed that every `GATE_WARNINGS` entry stays as committed. Each point below replaces the text above where they
differ.

1. **A new caveat, `run-froze`** (review finding 1, which also closes finding 5).
   - The old text said "no new caveat". That was wrong. The `run-timings-void` caveat says "does not mean any verdict
     is wrong", because a sleep stops the monotonic clock. A freeze does not stop it, so a freeze CAN push a test past
     its deadline and give a `timeout-killed` verdict the host caused.
   - The report raises `run-froze` from the `run-froze` warning on **every** host, with or without the server1 log.
   - Its interpretation says:
     - the run's timings include freezes of 150 ms or more;
     - a `timeout-killed` verdict may have been caused by the host, so re-run such a mutant before trusting it;
     - other verdicts are unaffected.
   - It never moves a verdict.
   - The ripple, per CLAUDE.md: `CAVEAT_INTERPRETATIONS`, the caveat counts in `interpretation.test.ts` and
     `report.test.ts`, the explain caveat list, `bun scripts/generate-schemas.ts` and `schemas.test.ts`.
   - It adds no `SessionReport` field.
   - `run-timings-void` keeps its meaning and stays the log rule's caveat.
2. **"It ran" means it watched the whole run, not "ticks > 0"** (review finding 2).
   - The worker writes the wall time of its last tick (`Date.now()`) into the shared memory. The main thread sets it to
     the watch's start time first.
   - At the end-of-run read, `stale = now - lastTick - 50`.
   - If the worker has ticked at least once and `stale` is from 150 to 1,000 ms, that counts as one more freeze. This
     covers a freeze that ends just before the read.
   - The watch is **blind** (cannot vouch) if any of these holds:
     - `stale` is over 1,000 ms;
     - the worker raised an `error` or `close` event at any time;
     - the `Worker` constructor threw. It is caught, and never fails the run.
   - Lateness itself is measured with the worker's own `performance.now()`, never `Date.now()`, so a wall-clock step is
     not a freeze.
3. **Blind is not a freeze, and short runs are not blind** (review finding 3).
   - Blind gets its own warning code, **`run-freeze-watch-blind`**, never `run-froze`.
   - Where the log exists, blind voids timings as "cannot vouch", as an unreadable log does today. It raises no
     `run-froze` caveat.
   - A watch whose worker has not ticked yet is blind only if `stale` is over 1,000 ms. A short run therefore is not
     blind.
   - `suspendLogWarning` takes a typed input `{ freezes: number; blind: boolean; times: readonly number[] }`, not a bare
     count.
   - `runSession` gets a seam for the watch. The PR-584 session tests (`pr584-suspend-log-session.test.ts`) inject a
     fixed reading, so worker start-up time can never make them flaky. These tests change.
   - `run-freeze-watch-blind` joins `LOGGED_ONLY` too.
4. **Pinned build details** (review finding 4):
   - The first deadline is set inside the worker when it arms its timer, so start-up time never counts as lateness.
   - Every shared field is a `BigInt64Array` read and written with `Atomics`. The worker writes the times and the
     largest lateness BEFORE it raises the count. The main thread reads the count first.
   - The worker is a Blob URL, as in the probe, so `COMPILE_ENTRIES` in `scripts/build-binary.ts` does not change.
   - `stop()` is pushed into the run's cleanups on the line right after the watch starts.
5. **DISAGREE is decided by time, not by counts** (review finding 6).
   - The watch keeps the wall times of its first 64 freezes.
   - The log's suspend counts as SEEN by the watch only if a recorded freeze lies within 2 s of it, because the log
     records whole seconds.
   - A log suspend that neither the clock nor the watch saw at its time still says DISAGREE.
   - A clean log with a watch freeze says so plainly: "the freeze watch saw N freeze(s) the log does not show". That
     case is void, as before.
6. **Scale, stated plainly** (review finding 7). The threshold was measured in a small probe process. A watch inside a
   DO-scale run (a multi-GB heap, the parser, sqlite, worker pools) is **unmeasured**.
   - The post-build gates are fixture size, so they test only that scale.
   - A false freeze there only voids timings, which is the safe direction for verdicts. But it could void A/B windows
     and bench comparisons.
   - So, before PR-658 is submitted, one DO-scale run with the built watch must show 0 `run-froze` while its log is
     clean. The orchestrator picks the window. If no window comes, the result says "DO scale unmeasured", and the
     orchestrator decides.
7. **Minor points:**
   - **A real suspend gives `run-suspended` AND `run-froze`.** The kernel's freeze and resume phases advance the
     monotonic clock. Both codes are logged-only and both void, so this is expected, not a fault. The `run-froze`
     message says so when the clock also saw a suspend.
   - **Leaks:** before the build is reviewed, run a 500-cycle start/stop loop and read RSS once. Also check that the
     test preload does not break inside the worker.
   - **The v3 update gate** (`al-runner-v3-update.ts`) keeps voiding from the log alone. Out of scope here; noted for
     R1336.
   - **Added tests, each with its red check:**
     - The main-thread-block test. Red: run the watch on the main thread.
     - A worker terminated mid-run is blind. Red: drop the `error`/`close` and staleness checks.
     - A last tick 300 ms old at read time counts one freeze. Red: drop the end-of-run staleness check.
     - Session wiring: a fake watch reports 2 freezes and the log is clean, giving `run-froze` and `run-timings-void`.
       Red: pass a clean reading to `emitSuspendLog`.
     - Blind with a clean log gives `run-freeze-watch-blind` and `run-timings-void`, never `run-froze`.
     - DISAGREE by time: a freeze 30 s away from the logged suspend still says DISAGREE. Red: compare counts.

## Amendment 2 (2026-12-05, about 01:00Z): the DO-scale check; written before it runs
The build is 77b37afaa (branch `lethal/pr-658`).
- **Gates so far:**
  - The full v3 gate passed 27 of 27 legs (2026-12-05, 00:04-00:14Z, CPU up to 102 C).
  - `itest:bcdev` on bc1 passed (00:43Z).
  - In both, every run's freeze watch saw 0 freezes on a clean suspend log.
  - Those runs are fixture size. This check covers what they cannot (Amendment 1 point 6): a watch inside a run over
    the whole DO project, with its heap, the parser, sqlite, 12 al-runner daemons, and hours of exposure.

- **Scope: one full DO run** on the al-runner-v3 backend at 77b37afaa, in a window the orchestrator books.
  - It uses the command of PR-644's `arm.sh` (`/coord/handoff/PR-644/`): the same project, tests, config, store
    layout and `--ci-session-kind client`.
  - The three `--only` lines and `--profile slim` are dropped, so every mutant of DO runs.
  - Lanes and `--peak` follow the current full-DO practice (3 lanes, `--peak 18`), or what the orchestrator sets for
    the window under server1's heat rule.
  - The run is capped by an outer `timeout`, never `--time-budget`. A run its cap stops still writes its report, and
    the freeze reading is taken on every path that builds a report.
  - The PR-644 thermal logger (`thermal.sh`) runs beside it and writes `/coord/handoff/PR-658/do-thermal.tsv`.
  - If the window cannot hold a full run, the orchestrator may choose **one PR-644 arm instead**: the same three
    files, about 35 min, which parses, instruments and compiles the whole DO project with 12 daemons. Its result must
    then say "full-DO length and heap not measured".

- **What is read:**
  - From the run's `--progress-out` events and its report:
    - the `run-froze` and `run-freeze-watch-blind` warnings;
    - the `run-suspend-log` / `run-timings-void` message, which states the watch's freeze count, and so proves the
      watch ran;
    - the `run-froze` caveat.
  - The suspend log's own verdict for the run's window.

- **Verdicts:**
  - **PASS:** the suspend log is clean for the whole run, the message says the watch saw 0 freezes, and there is no
    `run-froze` and no `run-freeze-watch-blind`.
  - **FAIL (a false freeze):** the suspend log is clean, but `run-froze` appears.
    - The result reports, for each freeze time, the load1, cpu PSI and temperature at that moment (`box.tsv`-style
      sampling and `do-thermal.tsv`).
    - PR-658 is not submitted as built. The threshold is not changed after seeing the readings without a new
      pre-commitment; the orchestrator decides what next.
  - **FAIL (blind):** `run-freeze-watch-blind` on a run that ended normally. That is a bug in the watch: find the
    cause before submitting.
  - **VOID:** the suspend log shows a suspend in the window, or cannot vouch for it (CLAUDE.md's rule). Re-run in a
    later window.
    - If `run-froze` matches the logged suspends in time, report it as a true positive seen in the wild. It still does
      not count as the false-positive check.
  - **NOT MEASURED:** the message has no freeze-watch clause (the watch did not run, for example under
    `LETHAL_FREEZE_WATCH=off`). Re-run.

- **Reported, not ruled on:**
  - the run's wall time and the lethal process's peak RSS (`/usr/bin/time -v`);
  - the mutant counts;
  - the hottest temperature and the fastest-core clock speed.
  - Per-mutant verdicts are not part of this check. PR-658 changes no verdict path, and the gates already showed
    unchanged figures.

- **Submit:** only on PASS, or on a decision by the orchestrator after a FAIL. Until then the submit waits.
