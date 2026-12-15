# PR-893: inputs that change during an al-runner v3 run (R1435)

Written 2026-12-15 by lethal-bugs, on lethal/pr-888 (de5f3c7d7). Rulings by the orchestrator, same day. Nothing is built yet.

**The promise:** every verdict in one report comes from the same source, test app, packages and al-runner binary. A run that cannot show this stops and says so.

## Words
- **The bound check** (`assertBound`): compares the deployed batch, the test project, the configured package folder and the selector with the proof taken when the batch was deployed. It runs before every send.
- **Doubtful:** the batch's verdicts are taken back (`batch-invalidated`); the next run measures them again. **Stand:** they are kept, and the report says so.

## Check A: right after a batch's last request
**Why:** the bound check runs before a send, and a daemon loads its packages again on every request. So it proves every request but the last one of each lane.

**Where:** in `runSession`, directly after `scoreBatch` returns, whatever it returns. By then every lane has settled, and confirm runs, tail stability runs, coverage windows and single re-asks are over: they all run inside
`scoreBatch`. The backend gets one new optional method, `proveBatchEnd()`, which runs the bound check for lane 0 and for every lane that sent a request in this batch. bcdev does not have it.

**The other places that send requests:**
| Requests | Their check A |
|---|---|
| the baseline, and a batch where nothing is left to run | the same one: `scoreBatch` returns there too |
| the withheld-kill recheck and the shaped-survivor recheck | their own: each is a `runSession` of its own, with its own backend and batches. A failure ends it `quarantined`, which is a failed recheck: it changes no row of the main report |
| a stop by budget, memory or signal | the same one, after the lanes have settled |
| a batch that ends on an error | in `runSession`'s catch, before the trust is decided: a failed check A makes the whole "doubtful", whatever the first error was |
| the contract probe and the batch probe before the baseline | none: they decide no verdict |

**A passes:** the batch is proven, and the session remembers it (`provenThrough`). **A fails:** `AlRunnerV3UnprovenBatchError`, doubtful.

**A change of PR-887's rule:** a doubtful error about FILES takes back no batch that is proven. Today a change found before batch 2's first verdict also takes back batch 1. For a left-out dependency the old rule stays: its line
on stderr can come after the answer, and check A does not read it.

## Check B: at the next deploy
After a successful proof, compare its package list (name and sha256) with the one of the session's first proof. A difference stops the run with a new error, `AlRunnerV3InputChangedError`, which names the package. No request ran
between A and this moment, so the earlier verdicts stand. It applies to every deploy, also a second one within a batch.
A changed test app between two batches is found by R495's check already; with batch 1 proven, its earlier verdicts now stand too.

## The binary
- At the session's start, with the gate check's sha256: remember the resolved file's size, time and inode.
- **A daemon:** compare after its ready line, before its first request. **A one-shot call:** compare after the process has ended, before its answer is read.
- Same stat: pass. Another stat: hash the file; the same sha256 passes, and the new stat is remembered.
- A difference, or a file that cannot be read: `AlRunnerV3InputChangedError`. **The earlier verdicts stand:** this process gave no answer that was used, every earlier one passed its own comparison, and a running daemon keeps the file it was started from.
- **Why after the start:** with a comparison before it, a file replaced between the two would run unseen.

## The new error must not be lost
It is judged "stand" in `late-error.ts`, with that reason beside it. A live call turns most errors into text, and then two failed calls end the run as "cannot say". So wherever `AlRunnerV3UnprovenBatchError` is let
through by name today, this one is too. In `runCall` (the one-shot spawn) it is thrown outside the block that turns a failed spawn into `spawnError`.

## A file that is only touched
Same bytes with a new time pass A, B and the binary's comparison, because each hashes when the stat differs.

## Demo data and folders outside the project
al-runner reads them (its help text and source at c45721d7d): `cacheDir` holds Microsoft's apps and the demo database, and `~/.bcartifacts.cache/sandbox` can serve an exact build. For the demo database it asks only whether the
file is there. **First the probe:** does a changed demo database, or a changed app in the cache, reach a running daemon, and a new one? Then a check or a written limit; the orchestrator decides on the result.

## Pre-commitment
No verdict, count or warning of a run without such a change moves, and no figure of any gate. `boundChecks` in the statistics line does not move: check A is not counted there. New figures only if the cost needs one.

## Tests, and what makes each red
1. A file changed during the last request, one lane and two: the batch is taken back. Red: no check A.
2. The same in the last batch of a run. Red: check A only before a deploy.
3. A package changed after A, before the next proof: the run stops, batch 1 stands and is carried by `--resume`. Red: no check B; or let the old rule take batch 1 back.
4. A change in batch 2 before its first verdict: batch 1 stands. Red: drop `provenThrough`.
5. A batch that ends on "cannot say" while a file changed: doubtful. Red: no check A in the catch.
6. The binary replaced before a daemon's start: the first request is never sent. Before a one-shot call: its answer is not used. Red: each comparison taken out alone.
7. The binary replaced while a daemon runs, and no new process starts: nothing stops. Red: compare on every request.
8. Touched, same bytes, for A, B and the binary: nothing stops. Red: compare the stat only.
9. A recheck whose files change: a failed recheck, no row moves. Red: treat its end as a result.
10. The new error through a live call says "stand". Red: take it out of the list that is let through.
11. A stop by signal or budget in the middle of a coverage window: check A does not fail on LethAL's own selector file.

## Cost
A: one more bound check per lane and batch. B: two lists in memory. The binary: one stat per daemon start and per one-shot call. Measured on a Document Output run.

## Not covered
- A file changed and changed back between two checks.
- The .NET helper that al-runner builds into its cache, and a sidecar it finds beside the binary.
- bcdev and the envtool backend.

Then one adversarial review of this text, the build, an Opus review, VERIFY, the v3 gate and CI.
