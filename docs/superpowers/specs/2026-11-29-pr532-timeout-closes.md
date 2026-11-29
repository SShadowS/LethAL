# PR-532 pre-commitment: classify DO c5's and c6's timeout daemon closes (offline)

Coord PR-532 (lethal-code, 2026-11-29), on the orchestrator's word. Written and committed BEFORE any timeout row is
classified. Inputs, all read-only:
- c5: `/coord/handoff/PR-422/c5/`, 20 timeout closes.
- c6: `/coord/handoff/PR-520/c6/`, 14 timeout closes.
- In each: `store.sqlite`, `events.ndjson`, `box.tsv`.

## What is already known (not a finding of this task)
- **The budget is CPU time.** `--test-timeout-secs 60` stops a test after 60 s of CPU time, and machine load does
  not count (`docs/measurements/README.md`, "Time limit"). Only a test that waits without computing is stopped on
  wall time, at 10 x N. So outside load can stretch a test past the budget only through CPU-time inflation (shared
  cores and caches), which is small, never tens of times.
- **Counted so far.**
  - The stores hold 15 (c5) and 9 (c6) rows whose message is `Test exceeded 60s timeout.`.
  - That is fewer than the closes. A close whose request left no timeout row is classed **unclear (no row)**.
  - Both runs' timeout closes bunch in the last hour or so of the mutant phase. c5 ran loaded throughout; c6 was
    loaded only after about 16:30Z.

## The rule (per timeout row: mutant M, test T)
- `base`: T's own duration in the same run's baseline (the row with no mutant). Missing means unclear.
- `psi`: `cpu_some_avg10` in `box.tsv` at the minute M was scored (from M's `mutant-scored` event).
- `elsewhere`: the same pair in the other run, joined on the mutant's file, operator, AST hash and line, and the same
  test. It is one of: finished (pass or fail), timed out, or absent.
- **Real hang (mutant-made):** `base` <= 6 s (a tenth of the budget). The mutant made T burn at least 10 times its
  baseline CPU, which load cannot do.
- **Load-stretched:** `base` >= 30 s (half the budget) AND `psi` >= 20% AND `elsewhere` = finished. All three
  must hold.
- **Unclear:** every other row, and every close with no row.

## Decision
- If load-stretched rows are MORE than half of all 34 closes, file a design item for the orchestrator to rule on, and
  build nothing.
- Otherwise candidate B (stop paying a daemon close for load-induced timeouts) is closed as measured-no. The result
  names the real-hang count and what the unclear ones are.
- **Predicted:** 0 load-stretched (the budget is CPU time). Most rows real hangs. The gap between closes and rows is
  unclear (no row).

## Reported
- Per run: closes, rows, and each row's class with `base`, `psi`, `elsewhere`, operator and verdict (site key and
  test name; no source text).
- Where the timeouts sit in the mutant order, which is a cost question for the end-of-run tail.
