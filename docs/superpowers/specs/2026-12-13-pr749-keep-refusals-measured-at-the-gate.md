# PR-749 (R1389): the gate measures kept refusals, instead of matching them more loosely

Status: r5, lane bugs, 2026-12-13. The orchestrator accepted r4's design. r1 to r4 each had a spec-adversary review; the changes are
listed at the end. r5's changes had a clean review, so step 0 may start once PR-846 has landed.

## Terms
- **Daemon:** one `al-runner serve` process that answers many requests. A request holds one or more **entries**; in a live run each
  entry is one mutant's test.
- **Kept refusal:** a refusal text after which LethAL goes on using the same daemon, because it was measured that the refused
  test leaves nothing behind. The list is `V3_SERVE_SAFE_REFUSALS` (`al-runner-server.ts`), one anchored regex per named row.
  Any other refusal closes the daemon.
- **Cell:** one invented test in leg C (of the al-runner gate) that should be refused under its named row.
- **Leak:** state a refused test leaves behind that a later entry or request can see. A leak can give a wrong verdict.

## The problem
1. **A rewording blocks an edge.** Leg C's fact `serve-keep-reasons` reads `unkept` when a refusal matches no row, and that fails
   the gate (R1000). On 2026-12-10 one added clause blocked edge 529ff818c with no change in behaviour (PR-737). Most of the work
   was a by-hand measurement.
2. **A changed behaviour under the SAME text is not caught by the gate.** `serve-keep-reasons` compares texts only. The measurement
   behind each row ran once, on the build of that day. At run time PR-56's drift guard checks the NEXT REQUEST only, not
   the later entries of the same request, and a warm-up does not arm it.

Problem 2 can cost a wrong verdict, so it comes first. Problem 1 costs time.

## Rejected
- **A looser key** (family plus event). It accepts texts nobody measured. PR-737's new clause carried two flags, and two of the four
  pairs are unmeasured. No rule on the text can tell a harmless word from one that names a new behaviour.
- **A per-build grant that the running session honours** (r1's Part B). The keep list is read in several places, not only where the
  daemon is closed; a grant known to one of them keeps the daemon with its guards off. And it would not have helped: PR-737's cell
  reads `false, false`, DO reads `true, true`.

## The design

### Part A: a new gate-only fact, `serve-keep-clean` (problem 2)
**It extends a check leg C already has.** PR-442's `entry-no-cross-*` facts run a writer in one entry and a reader in the next, and
compare 14 channels (selector cache, single-instance and global variables, work date, language, temp table, manual and static
subscribers, rows, isolated storage, number sequence, last error). That writer PASSES. Part A is the same check with a writer that
ends in a kept refusal. It reuses PR-442's writer, reader, channel table, control and "clean default" rule.

It uses its OWN copies of leg C's serve apps. The apps and requests of `serve-keep-reasons` are not touched.
- Each copy gets PR-442's writer and reader code, in an id range of its own, and the resource folder with a default
  `active-mutant.txt`.
- **The writer is PR-846's corrected one** (R1399), so PR-749 waits for PR-846: its `asserterror Error(...)` comes FIRST, then every other
  write, then a self-check that fails when a write is gone. PR-442's old writer ended with the `asserterror`, which rolls back the row
  and the isolated storage written before it, so its cell would refuse with neither in place.
- **Each cell's codeunit gets its own reader method, declared LAST.** Two channels (`global`, `lib`) are variables of the test codeunit, so a reader in
  another codeunit always reads 0. `Codeunit50673` takes a separate reader, because its OnRun raises; there the two are listed as
  not measured.
- Where a cell's body runs, it first calls the writer, once per codeunit (a second call fails on the binding and the temp row). If only
  the language write (1030) changes a refusal text, that write alone is dropped. A cell whose body never runs (`Codeunit50673.Never`), or whose refusal text
  changes with the writes, goes without them, and the fact lists it as "clean, no state written": weaker proof.

**The daemons** start as a live mutant daemon does: `v3MutantDaemonEnv`, through `AlRunnerServer.runEntries` (it returns the entry
rows and the raw summary, with `timings.engineKept`). Their arguments and package folder are those of `serve-keep-reasons`, not
PR-442's, or a refusal text may differ from the original cell's.

**The requests.** "Cell n" selects the whole codeunit (`Codeunit<id>.`) with its reader in `excludeTests`: a cell that refuses because of an
earlier test needs that test. "Reader n" selects `Codeunit<id>.<reader>` of the same codeunit. Every request carries
`runSelectedOnly: true`: without it an excluded test still RUNS and only its row is hidden (R1094), so the reader would run between the
refusal and the reading, and could clear the leak. The reader is last, so the cut is a tail cut: R1388 measured that one changes no row.
1. Kept daemon, request 1: `[cell 1, reader 1, cell 2, reader 2, ...]`.
2. Kept daemon, request 2: `[reader 1, reader 2, ...]`.
3. Fresh daemon: the same as request 2. The reference.
4. Fresh daemon, last: each cell WITH its reader in one entry. The reader must see the cell's single-instance write (`appSI`), or the cell
   was refused before it wrote and a clean reading proves nothing: `unmeasurable`.

Each cell's entry carries its OWN `active-mutant.txt` value, and the readers another one. With `NONE` everywhere, a resource that leaks
from a cell into the next entry would read as clean; in a live run that leak scores the wrong mutant.

**Clean** means ALL of: every reader reported every channel; each equals the reference and the clean default; the reader's `selector` and
`fresh` are both the value sent to it; `engineKept` was true on request 2; the daemon was alive at the end (the spawn function's process handle);
no panic text in the answer lines (stderr is not read, as in the census). The work date counts as carried only when it equals the
WRITTEN date, PR-442's rule, so midnight gives no false alarm.

| Reading | Verdict | Gate |
|---|---|---|
| every refusing cell clean | `matches` | pass |
| a reader differs, a panic, or the daemon died | `unclean`, naming the cell before the reader and the channel | gate-fail |
| a channel not reported, `engineKept` not true, a dead control, no app with a refusing cell, a refusal text that differs from the original cell's in this gate run, or a cell that `serve-keep-reasons` read as a refusal and is none here | `unmeasurable` | infra-fail |

- `unclean` wins over `unmeasurable`: a leaked row can also make the next cell's writer fail, and the leak is the news.
- A cell that does not refuse on this build is not a failure: it is listed as "not measured: did not refuse". On `current` 0419267d4
  that is 4 of the 6 MOVED cells (3 pass, 1 plain fail), and some cells of the main app by design. An app whose only cell stopped
  refusing is listed the same way; otherwise one upstream fix would block every later edge.
- `serve-keep-clean` is NOT in `V3_WARN_FACTS`: there any unknown reading passes. Outside it, `classifyLegC` already fails the gate on
  an unknown reading.
- The judge is a new function beside `judgeEntryFacts`. keep-census's `judge` cannot be used: `packages/` does not import `scripts/`,
  and it names no cell.
- The fact is gate-only: a session skips it (`gateOnlyTrusted`), as it skips `stop-groups`.

**What proves the reader works.** No AL shape is known today that leaks across entries (PR-635's readings; PR-442 on `current`: all 14
`matches`), so the gate cannot plant a live leak. Instead:
- PR-442's live control, the reader inside the writer's own codeunit, for its 10 `live` channels. The other 4 (rows, isolated storage,
  number sequence, last error) do not survive to the next test, so for them the control is the writer's own self-check, in the same
  test procedure. If it fails inside a cell, that cell is a plain fail, not a refusal: the fact is then `unmeasurable` and shows the
  `WRITER-DEAD` message, or it would look as if the refusal had gone;
- the comparison across entries and requests is proven with a fake daemon (red checks 1, 2 and 13).

### Part B: an unkept cell is measured, and the gate says what to add (problem 1)
The gate still FAILS on `unkept`. R1000's ruling stands. But for each unkept cell it now also prints one line:
- `measured clean: add this wording to row E`, with the full text and the evidence path, if
  1. `keepNearMiss` (PR-244) names the cell's OWN row,
  2. the text has no second refusal marker and none of `V3_TAIL_UNSAFE_WORDS` (panic, timeout, time limit, ...), and
  3. Part A's measurement of this cell is clean, three rounds, and
  4. the measured copy gave exactly the text the original cell gave in this gate run (else it measured another refusal);
- otherwise `not measured clean`, with the condition that failed.

Nothing reads this line at run time. A person adds the wording to the row, with the normal tests, and the edge is gated again.
The line also names what it does not cover: the cell's exact text only. Another variant a project meets needs its own cell.

**What this does to R1389.** A rewording still needs a small code change and a second gate run. The measurement, the slow part, is
automatic. R1389 asked for less blocking; this gives a shorter block, not none.

## Limits, stated
- The reader sees only the states it reads. A leak elsewhere is not seen.
- Leg C's daemons have no .NET helper, so every `dotnet-*` row is outside Part A.
- Rows with no cell are outside both parts. The fact's text gives their number.
- Rows under 7 words have no near-miss (`keepNearMiss`), so Part B never calls them clean.
- If a re-gate finds `current` unclean, its `.gated` stays in place and sessions go on using it. The gate prints this, and the lane
  tells the orchestrator at once.

## Step 0, before code
1. Count and list the rows with no cell.
2. On `current`, show that the control is live for all 14 channels. A dead channel stops the work.
   Then run Part A's requests by hand on every app copy. Any unclean cell is a finding, and work stops there.
3. Every app copy compiles and gives rows: one object that does not compile blinds the whole request (R705).
4. The added gate time. Budget: 2 minutes.

## Red checks (undo the one line, see the named test go red, restore)
| # | Planted case | Must give | Undo |
|---|---|---|---|
| 1 | **Same text, changed behaviour:** a fake daemon answers the kept text, and request 2's reader shows one more row | `unclean`, gate-fail | the comparison for request 2 |
| 2 | The same, but only the reader right after the cell differs, and request 2 is clean | `unclean`, naming that cell | the comparison inside request 1 |
| 3 | **Reworded text, changed behaviour:** a near-miss text whose reader differs | no `measured clean` line (assert the line alone: Part A fails the gate too) | condition B3 |
| 4 | Both readers give no line | `unmeasurable`, never clean | the every-channel-reported check |
| 5 | `engineKept` absent on request 2 | `unmeasurable` | the `engineKept` check |
| 6 | The daemon dies after request 2; and, apart, a panic text | `unclean` | each check |
| 7 | A control reads the default: once for a `live` channel, once for a one-procedure channel | `unmeasurable` | each control check |
| 8 | A near-miss of ANOTHER row | no `measured clean` line | condition B1 |
| 9 | A clean near-miss with "after the time limit was reached" added | no `measured clean` line | condition B2 |
| 10 | `unclean` through `classifyLegC` | gate-fail | keep it out of `V3_WARN_FACTS` (add it there: red) |
| 11 | Reworded and clean | the line is printed AND the gate still fails | the line; then the `unkept` branch |
| 12 | A cell that passes instead of refusing | listed, and the fact still `matches` (without the filter: `unmeasurable`) | the refusing-cells filter |
| 13 | **The cell's mutant resource leaks:** the fake reader prints the cell's value, not its own | `unclean` on the selector | the sent-value comparison |
| 14 | The copy refuses with another text than the original cell, and is clean | no `measured clean` line | condition B4 |
| 15 | A cell `serve-keep-reasons` read as a refusal does not refuse in the copy | `unmeasurable` | the cross-check |
| 16 | A session's contract probe (`gateOnlyTrusted` set) | the fact is not run | the skip |
| 17 | A fake reader with `global=9` after a cell | `unclean` on `global` | that channel's comparison |
| 18 | The request builder | each reader entry selects `Codeunit<its cell's id>.<reader>` | the selection |
| 19 | The request builder | every request carries `runSelectedOnly: true`, and the reader is its codeunit's last test | each |
| 20 | The control's writer row fails with `WRITER-DEAD` (the one-procedure half of 7) | `unmeasurable`, showing that message | the check of the writer's row |

Live proof: on 529ff818c's kept binary with PR-737's change removed, the gate fails with `measured clean` for that one cell.

## Expected effect
- No run-time BEHAVIOUR changes: no verdict, snapshot or baseline moves. Files a session loads do change (the new fact in
  `al-runner-v3-contract.ts`, an `export` of `V3_TAIL_UNSAFE_WORDS` in `al-runner-server.ts`). Both are in `PROBE_CODE_FILES`, so every
  cached contract probe runs again once.
- Leg C's fact count goes from 53 to 54 (`V3_LEG_C_FACTS`).
- `serve-keep-reasons` on `current` is unchanged: `diverged`, the same 6 MOVED cells. Any other difference is a BLOCK.

## Changes from r1, by review finding
- Dropped the run-time grant: findings 1, 3, 11, 12 and 13, and the decision it needed from the orchestrator.
- Reader after every cell in the same request, sent as `entries`: 2. Unsafe words refused: 4.
- The positive control claimed too much; the live `unclean` proof was impossible and is gone: 5.
- `engineKept`, daemon alive, no panic: 6. New verdict named in `classifyLegC`, not a warn fact: 7.
- Cells that do not refuse are listed, not failed (r1 would have failed `current`): 8. Own app copies: 9. No date of today: 10.
- What happens when `current` is found unclean: 14.

## Changes from r2
- PR-442's writer, reader, channels and control instead of keep-census's kit: the r2 control could never pass (test isolation resets
  rows, isolated storage and number sequences between tests), and midnight was still open.
- A resource value per cell, and a red check for its leak. Part B prints only when the copy's text equals the original's.
- The judge is a new function. An app with no refusing cell is listed, not failed. Live daemon environment, whole-codeunit entries.
- Red checks 10 and 12 reworded, 13 to 16 added.

## Changes from r3 (its review: two blocking items, safe to implement once they are closed)
- The writer's `asserterror` goes first: at the end it rolled back its own row and isolated storage (`current`'s gate log reads
  `control 0` for rows in every mode, also with `testIsolation` "codeunit").
- The reader sits in the cell's own codeunit, or `global` and `lib` compare nothing. Red check 17.
- `serve-keep-reasons`' daemon arguments; `fresh` compared too; the language write dropped alone. A refusal text that differs from the
  original's is `unmeasurable` (infra-fail, so it repeats on each run), and the gate's line says a person must mark that cell.

## Changes from r4 (its review: two blocking items)
- `runSelectedOnly` on every request, and the reader last in its codeunit. Red check 17 split into 17 and 18; 19 and 20 added.
- The writer and its self-check come from PR-846. `unclean` wins over `unmeasurable`.

r5's review: clean, "safe to implement". It asked for red check 20 to be replaced and the `WRITER-DEAD` line added; both are in.

## Changes from r5 (the review of the code, 2026-12-14)
- Request 4 above: r5 could read `matches` for a cell that a build refuses before its body runs.
- A reader's row must be exactly one plain `fail`. One marked `ranAfterRefused` is `unclean`; on the fresh daemon it is `unmeasurable`, and so
  is a fresh daemon that reads no clean default.
- An app `serve-keep-reasons` read no row of is `unmeasurable`. One cell without a row is listed as "gave no row", apart from "did not refuse".
- The cells of an app share one daemon, so anything wrong in the app, but for another cell's other text, blocks the `measured clean` line
  for all its cells.
- A bad reader row, a bad reference or a later request that fails does not hide a leak that a row shows: it stays `unclean`.
- An app whose copy cannot be made no longer hides another app's leak. The update script keeps the raw rows beside `gate.log`.
- Each of these has its red check (25 to 40 in the handoff's `red.py`).
