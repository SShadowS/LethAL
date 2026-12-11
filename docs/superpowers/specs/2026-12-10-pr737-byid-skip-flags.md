# PR-737 pre-commitment: keep the by-id refusal in edge 529ff818c's new wording (Skip flags), two measured pairs only

Coord PR-737 (lane bugs, 2026-12-10), on the orchestrator's word. Written after the measurement and before any code.
Evidence: `/coord/handoff/PR-737/result-proof.md` (kit outputs in `keepcheck/` and `byid-ff/`).

## Why
The daily update of 2026-12-10 gated edge 529ff818c (`failed/edge-22a29df31@530d69ba1…`). Leg C failed on one fact
only: `serve-keep-reasons` = `unkept`, on one cell, `c6-refusals event-bound-by-id-getprintername`. The refusal is not
new (PR-533 keeps it). Upstream added a clause to its text: "…subscribes to its publisher by the id 2000000005
**with the Skip flags false, false**; that BC binds it…" (`events.rs`, refs upstream #10531). The anchored row no longer
matches. That the full-text keying makes every rewording fail the gate is R1389; this change does not address it.

## Measured (edge 529ff818c, both kept daemon = fresh daemons)
- `true, true` (DO): PR-533's BYID kit: 14 requests, 20 family lines, 0 differences, self-test caught.
- `false, false` (leg C's attribute): an invented-AL probe after PR-635's kit: 9 requests, 20 rows equal, the
  detector after each refusal sees no binding and no row, the positive control sees its binding, self-test caught.
- The refusal is raised at the event's raise (`dispatch.rs` `event_targets`), so the test's code before the raise runs;
  as in PR-533, the criterion is kept = fresh, not "nothing ran".

## The change (one row, by its existing name)
In `PR56_KEPT`, the row `event-bound-by-id-getprintername` gains an optional clause after the id:
` with the Skip flags (true, true|false, false)`, through a new `PR56_SLOTS` slot listing exactly those two pairs.
- One row, not a second one: leg C judges a cell by its own entry name (`V3_SERVE_SAFE_REFUSALS[c.entry]`), so a
  second name would leave the cell MOVED.
- The old text (no clause) stays kept, for `current` 0419267d4 and older builds.
- `true, false`, `false, true`, any other spelling, and the clause on another event or id: still unkept.

## Tests (each red-checked in each direction)
- Kept, by this one entry (one home per text): the clause with `true, true`; with `false, false`; no clause (PR-533's).
- Unkept: `true, false`; `false, true`; `TRUE, TRUE`; the clause with no comma; the clause twice; the clause on
  publisher id 2000000004.

## Expected
- VERIFY: no other test moves; no snapshot changes.
- Re-gate of edge 529ff818c, only through `bun scripts/al-runner-v3-update.ts`: leg C `serve-keep-reasons` =
  `diverged` (warn), the same reading as `current` 0419267d4. Its MOVED cells equal current's six
  (setfilter-boolean-language-words, t10 ×2, t12, y2-xml ×2); no UNKEPT. Every other leg as on 12-10's run (pass).
  Any other difference is a BLOCK.
