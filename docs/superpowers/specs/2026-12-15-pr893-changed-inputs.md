# PR-893: inputs that change during an al-runner v3 run (R1435)

Written 2026-12-15 by lethal-bugs, on lethal/pr-888 (de5f3c7d7). Rulings by the orchestrator, same day. Version 2, after one adversarial review (its nine findings are in). Nothing is built yet.

**The promise:** every verdict that a session measures comes from the same source, test project, packages and al-runner binary. A session that sees a change stops and says which verdicts stand.
Rows carried by `--resume` follow resume's own rules (below).

## Words
- **The bound check** (`assertBound`): compares the deployed batch, the test project, the configured package folder and the selector with the proof taken when the batch was deployed. It runs before every send.
- **The inputs digest:** one sha256 over names and contents, never times, of the files in "What is compared". One function makes it for every use below.
- **Doubtful:** the batch's verdicts are taken back (`batch-invalidated`); the next run measures them again. **Stand:** they are kept, and the report says so.

## Check A: right after a batch's last request
**Why:** the bound check runs before a send, and a daemon loads its packages again on every request. So it proves every request but the last one of each lane.

**Where:** in `runSession`, directly after `scoreBatch` returns, whatever it returns. By then every lane has settled, and confirm runs, tail stability runs, coverage windows and single re-asks are over: they all run inside
`scoreBatch`. The backend gets one new optional method, `proveBatchEnd()`, which runs the bound check for lane 0 and for every lane that sent a request in this batch. bcdev does not have it.
Speculative baseline calls are sent earlier, inside `deploy`. They are used only if the bytes before and after them equal the proof, so they need no A of their own.

**The other places that send requests:**
| Requests | Their check A |
|---|---|
| the baseline, and a batch where nothing is left to run | the same one: `scoreBatch` returns there too |
| the withheld-kill recheck and the shaped-survivor recheck | their own: each is a `runSession` of its own. They also need the rule in "Rechecks" |
| a stop by budget, memory or signal | the same one, after the lanes have settled |
| a batch that ends on an error | in `runSession`'s catch, before the trust is decided, and only if this batch's `scoreBatch` was entered and the batch is not proven yet. A failed check A makes the error doubtful, whatever it was |
| the contract probe and the batch probe before the baseline | none: they decide no verdict |

**Not in the catch after a failed deploy:** `deploy` clears the proof first, so a check there would always fail and call a plain compile error doubtful.

**A passes:** the batch is proven, and the session remembers it (`provenThrough`). **A fails:** `AlRunnerV3UnprovenBatchError`, doubtful.

**A change of PR-887's rule:** a doubtful error about FILES takes back no batch that is proven. Today a change found before batch 2's first verdict also takes back batch 1. For a left-out dependency the old rule stays: its line
on stderr can come after the answer. Check A also reads what the live daemons have written to stderr by then.

## What is compared
Only files that al-runner or the compile reads. An editor, or LethAL, may write other files into a test project while a run is on, and such a file must not end a good run.

Read in al-runner's source at c45721d7d (`al-testrun/src/runtime/mod.rs`, `load_manifest_reading` and `load_layout_files`; `al-deps/src/load.rs`):
| File | Why it is read |
|---|---|
| every file directly in the package folder | al-runner's `--package-cache` and alc's symbols. A folder in it is refused already (R608) |
| the test project's `*.al` | the source, for both |
| its `app.json` | identity, dependencies, resource folders, symbols, for both |
| `.app` and `.zip` files directly in its `.alpackages` | al-runner searches each app folder's `.alpackages` |
| everything under the `resourceFolders` of its `app.json`, also a folder outside the project | `NavApp.GetResource` |
| the `logo` of its `app.json`, also outside the project | the module's logo |
| `Translations/**/*.xlf`, but not `*.g.xlf` | translated texts. al-runner skips `*.g.xlf`, which a compile may rewrite |
| `*.navxdata`, and `WebServices.xml` at the root | package data and web services at install |
| any other file whose name stands in one of the `.al` files | report layouts (`LayoutFile`, `RDLCLayout`, `WordLayout`) and control add-in files. The name test is wider than al-runner's own rule, on purpose: it needs no AL parsing |

**Not compared, and must not stop a run:** `.vscode`, `.git`, `node_modules`, `rad.json`, `*.g.xlf`, snapshots, a built `.app` at the project's root, coverage files, and anything else that no row names.

**The bound check uses the same list.** Today it compares every other file of the test project except `.vscode`, `.git` and `node_modules` (R608). So an editor's `rad.json` already ends a run as doubtful in the middle of a batch, and with a narrower
list for B alone it still would. The batch's own folder (`active/`) keeps today's rule: nobody but LethAL writes there.

**To check before the build:** which files alc opens in a test project, by tracing one compile. A file that it reads and no row names gets a row.

## Check B: at every successful proof
Compare the inputs digest with the session's reference. A difference stops the run with a new error, `AlRunnerV3InputChangedError`, which names what changed. No request ran between A and this moment, so the earlier verdicts stand.
- **The reference** is taken at the session's start, BEFORE the dependency fingerprint that is stored with the run. So the first batch is compared too, and a change between fingerprint and first proof is found. Taken after it, that change would pass.
- It applies to every deploy, also a second one within a batch. There the batch has no verdict yet. B throws after the layout is complete.
- **To check before the build:** LethAL itself must write none of the compared files between the reference and the last proof. If it does, the reference moves behind that write, and the fingerprint with it.
- R495 sees only the test project's `.al` files on al-runner v3, so it does not replace B.

## Rechecks
A recheck starts later and takes its own first proof. Packages changed after the main run's last check A would give it a consistent session on other inputs, and its kill would change a row of the main report.
So the reference digest joins `RecheckIdentity`, and `ruleDSameBuild` compares it for both rechecks. A difference, or a missing digest on either side, refuses the recheck's answers: no row moves, and the report says that the recheck was dropped, and why.

## `--resume`
It keeps its rule: a changed dependency refuses (`TestAppRepublishedError`). So after a stop by B:
- the old packages are back: batch 1 is carried;
- the new packages stay: resume refuses, and a fresh run is needed. The error says so.

A package outside the dependency fingerprint changes nothing for resume today. That is a limit of resume, named here.

## The binary and the files passed to it
The al-runner binary, the file passed as `--dotnet-sidecar` and the `--license` file are read again by every new process.
- At the session's start: remember each file's size, mtime, ctime and inode, THEN its sha256 (for the binary, the stat comes before the gate check's hash).
- **A daemon:** compare after its ready line, before its first request. On a difference: close the daemon, then throw, because it is not registered yet and nobody else would close it.
- **A one-shot call** (`spawnCodeunit`): compare after the process has ended, before its answer is read, also when the spawn itself failed.
- Same stat: pass. Another stat: hash the file; the same sha256 passes, and the new stat is remembered.
- A difference, or a file that cannot be read: `AlRunnerV3InputChangedError`. **The earlier verdicts stand:** this process gave no answer that was used, every earlier one passed its own comparison, and a running daemon keeps the binary it was started from.
- **The licence file:** its hash stays in memory. Neither the hash nor any content goes into the report, the events, the store or the log; the error says "the licence file changed".
- **Why after the start:** with a comparison before it, a file replaced between the two would run unseen.

## The new error must not be lost
It is judged "stand" in `late-error.ts`, with that reason beside it. A live call turns most errors into text, and then two failed calls end the run as "cannot say". So it joins the list in `sendKillPairOn` that lets
`AlRunnerV3UnprovenBatchError` through by name. In `spawnCodeunit` it is thrown outside the block that turns a failed spawn into `spawnError`.

## A file that is only touched
Same bytes with a new time pass A, B and the binary's comparison: B compares contents, the other two hash when the stat differs.

## Demo data and folders outside the project
al-runner reads them (its help text and source at c45721d7d): `cacheDir` holds Microsoft's apps and the demo database, and `~/.bcartifacts.cache/sandbox` can serve an exact build. For the demo database it asks only whether the
file is there. **First the probe:** does a changed demo database, or a changed app in the cache, reach a running daemon, and a new one? Then a check or a written limit; the orchestrator decides on the result.

## Pre-commitment
No verdict, count or warning of a run without such a change moves, and no figure of any gate. `boundChecks` in the statistics line does not move: check A is not counted there. New figures only if the cost needs one.

## Tests, and what makes each red
1. A file changed during the last request: one lane; and two lanes with the change in `active.1` only. The batch is taken back. Red: no check A; check lane 0 only.
2. The same in the last batch of a run. Red: check A only before a deploy.
3. A package changed after A, before the next proof: the run stops and batch 1 stands. Then `--resume` with the old package back carries batch 1, and with the new one refuses. Red: no check B; or let the old rule take batch 1 back.
4. The same with a file in the test project's `.alpackages`, and with its `app.json`. Red: compare the package folder only.
5. A package changed between the fingerprint and the first proof: the run stops before any verdict. Red: take the reference at the first proof.
6. A change in batch 2 before its first verdict: batch 1 stands. Red: drop `provenThrough`.
7. A batch that ends on "cannot say" while a file changed: doubtful. Red: no check A in the catch.
8. Batch 2's deploy fails with a compile error: the report's answer is the one it gives today. Red: run the catch's check A always.
9. The binary, the sidecar and the licence file, each replaced before a daemon's start: no request is sent, and the process is closed. Before a one-shot call: its answer is not used. Red: each comparison taken out alone; drop the close.
10. The binary replaced while a daemon runs, and no new process starts: nothing stops. Red: compare on every request.
11. Touched, same bytes, for A, B and the binary: nothing stops. Red: compare the stat only.
12. A package changed between the main run's end and each recheck: no row moves, and the report names the dropped recheck and the reason. Red: take the digest out of `ruleDSameBuild`.
13. The new error through a live call says "stand". Red: take it out of the list that is let through.
14. A stop in the middle of a coverage window, then check A: it runs and passes on the restored selector file. Red: run check A before the window's `finally`.
15. `rad.json`, a `*.g.xlf` and a built `.app` at the project's root, each written in the middle of a batch and between two batches: nothing stops, and the verdicts are kept. Red: today's rule for the test project.
16. One file of each row of the table changed: the run stops. Red: take that row out, one at a time.
17. The licence file changed: the word "licence" is in the error, and its hash is in none of report, events, store and log. Red: put the hash into the message.

## Cost
A: one more bound check per lane and batch. B: one digest at the start and one per deploy (about 0.1 s for 70 MB of packages). The binary and the two files: three stats per daemon start and per one-shot call. Measured on a Document Output run.

## Not covered
- A file changed and changed back between two checks.
- A "dependency left out" line that a daemon writes after check A has read its stderr.
- The sidecar's assembly folders, a sidecar that al-runner finds beside the binary, and the .NET helper that it builds into its cache.
- A resource folder or logo of the TARGET project that lies outside it: to be read in the code before the build, then a row or a limit.
- Windows: the binary's comparison was not checked there.
- bcdev and the envtool backend.

Then the build, an Opus review, VERIFY, the v3 gate and CI.
