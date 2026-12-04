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
