# PR-666 (R1340): the serial watchdog stops its own child through the handle, with no PowerShell check

Pre-commitment, lethal-bugs, 2026-12-04, before any code.

## The cause (read from `scripts/verify.ts`, `execWatched`)
In a serial run, the heartbeat that is over the limit belongs to `proc`, the `bun test` process verify spawned and
holds a handle to.
- **The check before each signal.** The watchdog still calls `isChild(pid, ppid)` before it signals that process,
  and again before each SIGKILL follow-up.
- **On Windows that check blocks.** It is `parentTable`, a synchronous `Bun.spawnSync` of PowerShell, so the
  watchdog's timer waits for it to return.
- **A slow call loses the race.** The same CI run showed a single such call stalling past 60 s. When it stalls, the
  25 s SPIN fixture ends by itself and writes junit `spins` = pass before any signal is sent.
- **Both failures are the same slow PowerShell call.** R1340's serial failure comes from it, and its `parentTable`
  failure is that call measured directly.

## The change
1. **A serial child is signalled through its handle,** `proc.kill(sig)`, never through `process.kill(pid)` after an
   `isChild` check.
   - The handle cannot hit a reused pid, which is the only reason for the check. The backstop already signals the
     same way.
   - Whether it is still alive, for the SIGKILL follow-up, is read from the handle (`exitCode`, `signalCode`), not
     from the OS table.
   - Parallel workers keep the `isChild` check unchanged.
2. **The single real Windows `parentTable` read test** is skipped on GitHub Actions' Windows runner only. That runner
   has measured that call stalling past 60 s twice (R1129, R1340).
   - After change 1, nothing on that runner's path calls it: Windows CI runs serial.
   - It still runs on a Windows developer machine. The Linux table read and the fake-table tests are unchanged.
3. **The serial unit tests:**
   - The serial test injects a counting `isChild` and asserts it is called 0 times. It still checks the FAIL line,
     the stop line, and that junit has no `spins` row. No wall-clock bound is added.
   - The serial "unconfirmed worker" backstop test asserted that a serial child refused by `isChild` goes to the
     backstop. That path no longer exists in serial.
     - It becomes: in serial, a refusing `isChild` is never asked, and the child is still stopped (`sent SIGTERM ...
       (serial)`, no backstop line).
     - The unconfirmed-worker backstop stays covered by the `--parallel=2` test (`parallelOs`).

## Red checks
- **Signalling made a no-op** (the kill call removed for the serial branch): the serial test must go red. That is how
  it still catches a file that is not stopped.
- **The `isChild` call put back in the serial path:** the serial test's call counter goes red.
- **The skip condition dropped,** so the Windows real-read test would run on GitHub Windows: it cannot be red-checked
  on Linux. That is stated, not claimed.

## Stability
The Windows `check` job runs at least 3 times on the final head (the first run plus 2 re-runs), and all must be
green. Any red is a BLOCK, unless the failing test is unrelated and also red on master.
