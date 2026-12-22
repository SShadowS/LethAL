# PR-893: inputs that change during an al-runner v3 run (R1435)

Written 2026-12-15 by lethal-bugs, on lethal/pr-888 (de5f3c7d7). Rulings by the orchestrator, same day. Version 6 (approved by the orchestrator as version 5, with two additions), after three adversarial reviews (nine, eight and six findings, all in). The last one: safe to build with its six points in, once the alc trace is done. Version 7: stage 1 is built, and its code review corrected the part on the sidecar and the licence.
**Version 9 (coord PR-898, stage 2), after a fourth adversarial review (eleven findings, all in):** stage 1 is on master (03f1f3e24). New: the exceptions are named, the translation file's rule is measured and built, and "Files outside the project that al-runner finds by itself". Check B, the rechecks, resume and the lent baseline are built on the branch, not merged. Version 8: stage 2 is built with today's exceptions only; the trace's come as data, with their tests.

**The promise:** every verdict that a session measures comes from the same source, test project, packages and al-runner binary. A session that sees a change stops and says which verdicts stand.
Rows carried by `--resume` follow resume's own rules (below).

## Two stages, each with its own review
1. Check A, `provenThrough`, the binary, the sidecar and the licence file. Needs no trace.
2. The exceptions, check B, the rechecks, resume and the lent baseline. Needs the trace.

If stage 2 drags, stage 1 is merged by itself; otherwise one VERIFY and one gate cover both. One digest function, one exception list, no options.

## Words
- **The bound check** (`assertBound`): compares the deployed batch, the test project, the configured package folder and the selector with the proof taken when the batch was deployed. It runs before every send.
- **The inputs digest:** one sha256 over names and contents, never times, of the files in "What is compared". One function makes it for every use below.
- **Doubtful:** the batch's verdicts are taken back (`batch-invalidated`); the next run measures them again. **Stand:** they are kept, and the report says so.

## Check A: right after a batch's last request
**Why:** the bound check runs before a send, and a daemon loads its packages again on every request. So it proves every request but the last one of each lane.

**Where:** in `runSession`, directly after `scoreBatch` returns, whatever it returns. By then every lane has settled, and confirm runs, tail stability runs, coverage windows and single re-asks are over: they all run inside
`scoreBatch`. The backend gets one new optional method, `proveBatchEnd()`, which runs the bound check for every lane. bcdev does not have it.
**With [[R1434]] (an empty test's coverage):** the baseline can read a test's source after its answer. It reads the file first and runs the bound check after it, so a file that changed stops the run as a changed file.

**Pre-commitment for stage 1's v3 gate** (written before the run; control: the saved rows of PR-888's gate, at 1450ff1c0): every row of every leg is equal, but for timings and numbers inside failure texts. One exception, from R1434's new empty test: in `SR-first` the lists of
tests (`coveringTests`, `coveredByStart`) may also hold `C_RunsNothing`. Its 4 mutants stay killed, by the same test.

Speculative baseline calls are sent earlier, inside `deploy`. They are used only if the bytes before and after them equal the proof, so they need no A of their own.

**The other places that send requests:**
| Requests | Their check A |
|---|---|
| the baseline, and a batch where nothing is left to run | the same one: `scoreBatch` returns there too |
| the withheld-kill recheck and the shaped-survivor recheck | their own: each is a `runSession` of its own. They also need the rule in "Rechecks" |
| a stop by budget, memory or signal | the same one, after the lanes have settled |
| a batch that ends on an error | in `runSession`'s catch, before the trust is decided, and only if this batch's `scoreBatch` was entered and the batch is not proven yet. A failed check A makes the error doubtful, whatever it was, also a `SessionUnsafeError`, which skips the trust decision today |
| the contract probe and the batch probe before the baseline | none: they decide no verdict |

**Not in the catch after a failed deploy:** `deploy` clears the proof first, so a check there would always fail and call a plain compile error doubtful.

**A passes:** the batch is proven, and the session remembers it (`provenThrough`). **A fails:** always doubtful. `AlRunnerV3UnprovenBatchError` for the compared files, `AlRunnerV3InputChangedError` for the sidecar or the licence, `AlRunnerV3DependencySkippedError` for a left-out dependency. Anything else that the bound check throws becomes the first one: a deleted `app.json` gives a plain "no such file" today, which would keep the verdicts.

**A change of PR-887's rule:** a doubtful error about FILES takes back no batch that is proven. Today a change found before batch 2's first verdict also takes back batch 1. For a left-out dependency the old rule stays: its line
on stderr can come after the answer. Check A also reads what the live daemons have written to stderr by then.

## What is compared
**Every file of the package folder and of the test project, except a short list of exceptions.** A forgotten exception is a stop with the file's name in it; a forgotten entry in a list of "files that are read" would be a silent wrong result.
One exception list, in one place in the code, for all of them: the bound check (before every send), check A, check B, resume, and `deploy`'s own comparison when alc compiles a copy (`sameTestDirRead`, R811). It is R608's rule with a longer list of exceptions.

**Exceptions since stage 1:** anything under `.vscode`, `.git` or `node_modules`.

**A file joins them only with proof** that neither al-runner nor alc opens it: al-runner's source AND a trace of one compile. Matched narrowly, by place and name, never a whole file type that a project could also use as a resource.

**The exceptions of stage 2.** The first two rows are ONE list of names, as data, and they hold only at the project's root:
| Exception | Why it matters | Proof |
|---|---|---|
| `README.md`, `CHANGELOG.md`, `LICENSE`, `.gitignore`, `.gitattributes`, `.editorconfig` | edited between a run and its resume, days later | al-runner's source reads none of them (below); the trace of alc opened none |
| `rad.json`, and `<Publisher>_<Name>_<Version>.app` with the three values of `app.json` | written by the AL extension when the user builds the test app during a run | the same; al-runner searches packages in `.alpackages` only |
| `Translations/<App>.g.xlf` and `Translations/<App>.g.lcg` | alc writes them in every run, each with its own feature | "The file that alc writes" and "The other files that alc writes", below |

**Left out on purpose:** snapshot and profile files (their names are not known well enough), `package.json`, and `AppSourceCop.json` and `ruleset.json` (the trace had no analyzer and no rule set). They stay compared: the run stops and names the file.

**The trace ran on 2026-12-15** (`/coord/handoff/PR-893/trace-1`): one compile of a small test app with no analyzer and no rule set on the command line. "Not opened" means that alc named the file in none of its calls.
alc DID open a stray `notes.txt` at the project's root, which shows why a file type can never be an exception.
**`*.g.xlf` and check B land together.** With `TranslationFile`, the test app's compile writes `Translations/<App>.g.xlf` into the real test project, after the reference was taken. Without the exception, B would stop such a run at its first deploy. So B waits for the trace.
**The same holds for everything that compares with the reference:** a recheck would be dropped, a resume refused and a baseline not lent, after a run that changed nothing but this file. So all of stage 2 waits, except the list itself (outside resources in, LethAL's own files and the licence out).

**The file that alc writes** (measured 2026-12-15 with `gxlf.sh`; `/coord/handoff/PR-893/gxlf-1` and `gxlf-off`): three compiles each, with no old file, an old text unit, and no XML at all in it.
- **`TranslationFile` on:** alc writes the same new file each time, and the packages differ only in the build time. The old content reaches nothing.
- **`TranslationFile` off:** alc does not write the file and packs the old one as it is, even when it is no XML.

**The exception (stage 2; ruled by the orchestrator):** only the file that alc itself writes, `Translations/<App>.g.xlf`, and only when the project's `app.json` has the feature `TranslationFile`. Every other `*.g.xlf` stays compared.
`app.json` is compared itself, so switching the feature during a run stops the run; one test pins that.
**Measured for it** (`gxlf2.sh`, `/coord/handoff/PR-893/gxlf2.log`; alc 18.1.43 on Linux, the feature on):
- **A second `*.g.xlf` is packed as it is,** even when it is no XML. So it stays compared.
- **The file's name** is the app's name, letter for letter, with `/` left out. That holds for dots, `&`, `%`, brackets, quotes, Danish letters and `\ : * ? < > |`. With a space at both ends alc refuses the project (AL1053).
- **The feature** counts in any letter case, also beside others. With spaces around it alc does not write the file. A text in place of the list is an error (AL1044).

**On Windows** a file name cannot have `\ : * ? " < > |`, and what alc writes then is not measured. For an app with such a name every `*.g.xlf` directly in `Translations/` is left out, and the session warns (`al-runner-v3-translation-files-not-compared`).
Stopping would be worse (ruled by the orchestrator): a run stops wherever the file is missing or old at the start, so in CI, with its fresh checkout, every time.

**The other files that alc writes** (measured 2026-12-15 with `layout.sh` and `layout2.sh` in `/coord/handoff/PR-898`; alc 18.1.43 on Linux):
- **`Translations/<App>.g.lcg`,** with the feature `LcgTranslationFile`. The same name rule; the file is the same whatever was there before, and no `*.g.lcg` reaches the package. al-runner's source reads none. So it joins the exception: one rule, two pairs of feature and ending.
- **Report layouts.** By default alc creates an RDLC or Word layout that is missing, and rewrites one that does not fit the report's dataset. One that fits is left alone. So B would stop a run whose layouts are missing or old, in CI every time.
  **The rule:** LethAL compiles the test app with `/generatereportlayout-`. alc then writes no layout, the package is the same but for its build time when the layouts fit, and an old layout compiles. al-runner reads the layouts as the user has them, and LethAL no longer changes the user's files.
  **What gets worse:** a layout that is missing is then a compile error (AL1081, which names the report and the file), where alc creates it today. The user builds the test app once, or commits the file. LethAL puts its own sentence before alc's: which file, that alc no longer creates it here, and what to do. It comes at the deploy, before any test runs. The flag is for the test app's compile on al-runner v3 only, not for the batch's.
  **An old layout:** the tests then run with the user's old layout, where alc refreshed it before. In principle a verdict can move there.
  **How common a missing layout is** (`layouts-count.py`, 2026-12-15): in one partner's apps 0 of 7 projects, in another's 0 of 14, in Microsoft's apps 0 of 519, in al-runner's own repository 1 of 309.
  **An older compiler:** 17.0.34 (AL Language 17.0.2273547, the oldest stable one for runtime 17) did the same in every case, also for the `.g.lcg` file (`layout17.log`). LethAL names no oldest supported compiler; all its fixtures have runtime 17.0.
- On Windows the rule with the warning holds for `*.g.lcg` too, with its own feature.

**LethAL's own files are an exception too, by their exact path:** the report, the progress file, the results database with its side files, and the run's config file. A resource folder such as `"../"` can hold them, and today's rule already stops on them inside the project.

**Which rule wins, in this order:**
1. Never compared: LethAL's own files (above), and the `--license` file, which has its own check. Its hash must not enter the list that resume stores.
2. Never compared: the test app's `Translations/<App>.g.xlf` and `.g.lcg`, each with its feature, because its compile writes them; and everything under a `.git` folder.
3. Compared, although an exception matches: the `logo` in `app.json`, and every file under one of its `resourceFolders`. A folder that covers the project's root (`"."`, `"../"`, and `""`, which al-runner also reads as the root) so switches the list of names off. `.vscode` and `node_modules` stay ignored, unless an entry of `resourceFolders` itself points into them.
4. Not compared: the other exceptions.
5. Compared: everything else.

**Changed from version 7, to keep the code small:** version 7 also compared an excepted file whose path stands as a quoted text in an `.al` file, because al-runner reads a layout file that the source names. A report layout under one of the list's names is not expected, so that rule would do nothing in practice. The names match in exact letter case, because only those spellings were traced.

**The stop names the file that changed,** so a user can see that it was their editor. Only the licence file is different (below).

**What al-runner reads in a project,** as the reason for the rule (`load_manifest_reading` and `load_layout_files` in `al-testrun/src/runtime/mod.rs`; `al-deps/src/load.rs`): `.al`, `app.json`, packages in `.alpackages`, everything under `resourceFolders`, the logo,
`Translations/**/*.xlf` except `*.g.xlf`, `*.navxdata`, `WebServices.xml` at the root, and layout files that the source names.
**Resource folders and the logo may lie OUTSIDE the project** (`"../shared"`), and al-runner reads them there. R608 does not see those. They are compared too. A folder that is missing is a state like any other (al-runner skips it), not an error. A link in it is refused, as inside the project.
**A test project that is itself a link** is allowed, and al-runner gets its real folder. So these paths are resolved from the real folder, and LethAL's own files are matched by their real paths.

The batch's own folder (`active/`) stays strict, as today: nobody but LethAL writes there.

## Check B: at every successful proof
Compare the inputs digest with the session's reference. A difference stops the run with a new error, `AlRunnerV3InputChangedError`, which names what changed. No request ran between A and this moment, so the earlier verdicts stand.
- **The reference** is taken at the session's start, BEFORE the dependency fingerprint that is stored with the run. So the first batch is compared too, and a change between fingerprint and first proof is found. Taken after it, that change would pass.
- It applies to every deploy, also a second one within a batch. There the batch has no verdict yet. B throws after the layout is complete.
- **When one of the deploy's two compiles fails,** the files are read and compared too. A difference gives the new error in place of the compile's: the cause is known, and the batch's mutants do not become `error` rows. If the files cannot be read, the compile's own error stays.
- **To check before the build:** LethAL itself must write none of the compared files between the reference and the last proof. If it does, the reference moves behind that write, and the fingerprint with it.
- R495 sees only the test project's `.al` files on al-runner v3, so it does not replace B.

## Rechecks
A recheck starts later and takes its own first proof. Packages changed after the main run's last check A would give it a consistent session on other inputs, and its kill would change a row of the main report.
So the reference digest joins `RecheckIdentity`, and `ruleDSameBuild` compares it for both rechecks. The digest comes from the backend, not from the report. The sidecar and the licence file are compared the same way, in memory. A difference, or a missing digest on either side, refuses the recheck's answers: no row moves, and the report says that the recheck was dropped, and why.

## `--resume`
**The gap:** resume compares the package folder (the dependency fingerprint) and the test project's `.al` files. After a stop for a changed resource, `app.json` or `.alpackages`, it would carry batch 1 and measure the rest on the new files.

**The rule (ruled 2026-12-15), for al-runner v3 only:** the run row stores the test project's other compared files as a list of path and sha256, by the same rule and the same exceptions as check B, taken with the reference. Resume takes the list again and compares.
- A difference refuses in `resolveResume`, for `--resume` and `--resume-run` alike: before the run row and the first deploy. (The contract probe in `backend.status()` can run before it; it decides no verdict.) The error names each file that was changed, added or removed, and the two ways out: put the old files back, or start a fresh run.
- It is a list and not one hash, because a hash cannot name a file. No new column: it joins the JSON of `runs.resume_inputs` (R886), which resume already compares and only al-runner v3 writes.
- The paths of LethAL's own files are stored beside the list, and both runs' paths are left out: a resume must use a new `--progress-out`, and the first run's file would count as "added".
- **A resume that ends before its run row puts its own `--progress-out` file back as it was, on al-runner v3 only:** absent before, it is removed; empty before, it is emptied (R1253 lets no other file through). One line on stderr says so, with the path. Events are written before the inputs are compared, and no run row would know the file as LethAL's own, so the next resume would refuse because of it. A device or a pipe is never touched. bcdev compares no such files and keeps its early events.
- A LethAL version with a longer list of exceptions refuses to resume an older run that stored such a file: it counts as "removed". The list lands in the same merge as the stored one, so no such run exists today.
- An al-runner v3 run without the list (recorded before this) cannot be resumed; the refusal says so. No old format is kept.
- Changed `.al` tests and changed packages are handled as today.
- **Between a run and its resume lie days,** so a README or a licence text of the repo changes far more often there than during a run. That is what the first row of the exceptions is for.
- **A lent baseline:** `findBaselineSnapshot` lends only from a run whose stored list equals this session's: one more condition in its query. A missing list never matches, so it lends none. A refusal costs one baseline run.
- Whether a run may borrow verdicts from history (`--skip-known-survivors`) does not change in this task.

After a stop by B: the old files are back, batch 1 is carried; the new files stay, resume refuses.

## The binary and the files passed to it
Every new process reads the al-runner binary, the file passed as `--dotnet-sidecar` and the `--license` file. **The last two are also read by a daemon that already runs** (corrected after stage 1's review; versions 1 to 6 said "by every new process" only):
- **The sidecar:** a daemon starts a new one when the last one's session left it dirty. Measured: 20 sessions with Newtonsoft, 20 starts (R1357).
- **The licence:** `run_license` (`alrunner-cli/src/run.rs`, c45721d7d) reads the `--license` file on every request. Traced in one small run (2026-12-15, `/coord/handoff/PR-898/reads.log`): opened 8 times by al-runner.

- At the session's start: remember each file's size, mtime, ctime and inode, THEN its sha256 (for the binary, the stat comes before the gate check's hash).
- **A daemon:** compare after its ready line, before its first request. On a difference: close the daemon, then throw, because it is not registered yet and nobody else would close it.
- **A one-shot call** (`spawnCodeunit`): compare after the process has ended, before its answer is read, also when the spawn itself failed.
- Same stat: pass. Another stat: hash the file; the same sha256 passes, and the new stat is remembered.
- A difference, or a file that cannot be read: `AlRunnerV3InputChangedError`.
  - **The binary: the earlier verdicts stand.** This process gave no answer that was used, every earlier one passed its own comparison, and a running daemon keeps the binary it was started from.
  - **The sidecar or the licence: doubtful.** The batch is taken back, because one of its daemons may have read the new file. Batches proven before it stand.
- **Check A compares the sidecar and the licence too,** after a batch's last request. It does not compare the binary: a run whose last daemon still had the old one is sound.
- **The licence file:** the new comparison's hash stays in memory, and the error says only "the licence file changed". R956 stays (ruled): the report and the run row carry the licence's path and sha256, and the build name its first 8 digits. This task adds no new place.
  The session's first hash is compared with the one that the preflight took, so a change between the two is found.
- **Why after the start:** with a comparison before it, a file replaced between the two would run unseen.

## Files outside the project that al-runner finds by itself (stage 2)
Read from the source (c45721d7d) and seen in the trace of one whole LethAL run (`/coord/handoff/PR-898/reads.sh`, `reads.log`):
| What | When it is read | Today | Stage 2 |
|---|---|---|---|
| **The demo backup.** al-runner takes the first of: the exact build in BcContainerHelper's folder; `<cacheDir>/artifacts/<build>/demo/w1/*.bak`; a download; another build of the same version in BcContainerHelper's folder (`testdata.rs::locate`) | once per process, at its first request that needs data, and then kept by path. While there is none, it looks again on EVERY request | not compared | **one check: data that arrives during the run (below).** A replaced backup is a written limit |
| Microsoft apps that no package folder has, `<cacheDir>/artifacts/<build>/apps` | when a dependency is missing | al-runner checks size and CRC-32 against its own record, and fetches a damaged file again | a written limit |
| The same from BcContainerHelper's folder, `~/.bcartifacts.cache/sandbox` | the same, when the folder exists | not checked by anyone | a written limit |
| al-runner's compile cache, `<cacheDir>/compile` | every request | its keys hold the content | nothing |

**Data that arrives during the run.** With `downloadDemoData` on and the network down, al-runner says "test data is off" and tries the download again on every request. When the network comes back, a warm daemon gets the data in the middle of a batch, and no warm-up follows. Its verdicts then have CRONUS data that the baseline did not have.
- **The check:** LethAL already reads al-runner's lines (R885, `watchTestDataOff`). A session that has seen a process without its own build's data AND a finished download, in any order and from any process, stops with `AlRunnerV3InputChangedError`. It is doubtful: the batch is taken back, batches proven before it stand.
- **"Without its own build's data"** is "test data is off", or "test data is from build ...": with no download, al-runner can take another build's backup from BcContainerHelper's folder, and a later process downloads the right one (the review of the build).
- **"A finished download"** is `test data: 100%` with none of those two notes after it in the same process's text. al-runner prints `100%` at the last byte, before it checks, renames and opens the file. Each of those can fail, and then no data came (the review of the build).
- A request that fails is read for these lines too. Its daemon is closed, and the next one finds the downloaded file and says nothing.
- A download that works at the first try gives none of the notes, so a normal first run is not touched.
- The text says: demo data arrived during the run; start a fresh run. A resume would carry verdicts without data.
- **LethAL's own probes cannot set it off** (read in the code): the contract probe, the echo probe and the version probe always pass `--no-download`, but run al-runner on their own and their output is never read for these lines. The two places that read them see only calls on the batch, and those all use the session's one download setting.
- The check is made at each process start and at a batch's end, like that of the sidecar.

**A replaced backup is a written limit** (version 8 wanted to compare the file). To be right, the comparison would have to copy al-runner's search order over three places, take its reference only after the baseline, and join resume and the rechecks. Nobody edits a 549 MB file in a cache by hand, and al-runner names its folder by the exact build.

## The new error must not be lost
It is judged in `late-error.ts`: "stand" for the binary, "doubtful" for the other two. A live call turns most errors into text, and then two failed calls end the run as "cannot say". So it joins the list in `sendKillPairOn` that lets
`AlRunnerV3UnprovenBatchError` through by name. In `spawnCodeunit` it is thrown outside the block that turns a failed spawn into `spawnError`.

**A left-out dependency must not be lost either** (stage 1's review). It closes its daemon, and a planned stop of the lanes can drop the error. So the backend remembers the batch's first one, and check A throws it again, also one that a failed request found. A deploy clears it, and so does the end of the baseline: the deploy's probe, the tail stability pass and a baseline that falls back to one-shot drop such an error on purpose.

## When check A itself finds the change
The rule of PR-887 keeps one meaning: an error before the first verdict rejects, with no report (the orchestrator's ruling).
- **The batch had already ended in a way that gives a report of its own** (a hang, a stop by budget, memory or signal): that ending and its reason stay, also without a verdict, and the change is named beside it.
- **Otherwise, with no verdict yet:** the run rejects with check A's error.
- A session that was latched before keeps its first reason; the change is added to its end. The change is always in the log too.
- The catch does not run check A a second time when check A itself threw.

## A file that is only touched
Same bytes with a new time pass A, B and the binary's comparison: B compares contents, the other two hash when the stat differs.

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
9. The binary, the sidecar and the licence file, each replaced before a daemon's start: no request is sent, and the process is closed. Before a one-shot call: its answer is not used. The binary says "stand", the other two "doubtful". Red: each comparison taken out alone; drop the close; judge all three alike.
10. The binary replaced while a daemon runs, and no new process starts: nothing stops, and check A passes. The sidecar or the licence replaced then: check A refuses, doubtful. Red: compare on every request; compare the binary in check A too; compare none there.
11. Touched, same bytes, for A, B and the binary: nothing stops. Red: compare the stat only.
12. A package changed between the main run's end and each recheck: no row moves, and the report names the dropped recheck and the reason. Red: take the digest out of `ruleDSameBuild`.
13. The new error through a live call stops the run by name; for the binary it says "stand". Red: take it out of the list that is let through.
14. A stop in the middle of a coverage window, then check A: it runs and passes on the restored selector file. Red: run check A before the window's `finally`.
15. Each exception that the trace proved, written in the middle of a batch between two batches, and while alc compiles the test app's copy: nothing stops, and the verdicts are kept. Red: take that exception out, one at a time.
16. An unknown new file, in the middle of a batch and between two batches: the run stops, and the text names the file. Red: ignore files that no rule knows.
17. An exception that `app.json` names (test 36), and a file in a resource folder outside the project: the run stops. Red: drop the "compared after all" rule; compare inside the project only.
18. The licence file changed: the error names the licence file and holds no hash, old or new. Red: put the hash into the message.
19. `app.json` deleted during the last request: doubtful. Red: let the plain error through.
20. `.git/index` written during a run whose AL holds the word `index`: nothing stops. Red: match by bare name.
21. The database and the report written into a resource folder `"../"`: nothing stops. Red: drop the exception for LethAL's own output.
22. Resume after a changed resource file, an added one, a removed one, and a changed `app.json`: refused before the run row and the first deploy, with `--resume` and with `--resume-run`, and the text names each file. With the old files back: batch 1 is carried. Red: compare the package folder only; name the first file only.
23. Resume after a change to a proven exception only, and after a file that was only touched: not refused. Red: take the exceptions out of resume's list; compare times.
24. A run row without the list: refused, and the text says why. Red: read a missing list as an empty one. A bcdev run without the list still resumes. Red: drop the limit to al-runner v3.
25. Resume with the first run's progress file and report inside the test project: not refused. Red: leave out the second run's paths only.
26. A licence file inside the test project: its hash is not in the stored list. Red: drop rule 1 for it.
27. A baseline stored with another resource file, or by a run without the list: not lent, the baseline runs again. Red: take the condition out of the query.
28. A `SessionUnsafeError` out of a batch while a file changed: the batch is taken back. Red: run the catch's check A for other errors only.
29. The sidecar and the licence file replaced between the main run's end and a recheck: the recheck is dropped. Red: compare the packages only.
30. Check A finds a change before the first verdict: after a memory stop the report stays and names the change; without a stop the run rejects. A latched session keeps its first reason and names the change after it. Red: only a run with a verdict keeps its report; every failed check keeps one; do not add to the reason.
31. A left-out dependency, then check A twice: both refuse; after a deploy it passes. The same for one found beside a failed request. One that the deploy's probe met and dropped: check A passes after the baseline. Red: do not remember it; do not clear it at a deploy, or at the baseline's end.
32. A test project reached through a link, with an outside resource folder and an own file in it: the real ones are found. Red: resolve from the path as it was given.
33. A changed package makes the target's or the test app's compile fail: the change is named. On unchanged files the compile's own error stays. Red: compare only after a successful compile.
34. A resume that ends before its run row leaves no progress file, says so with the path, and a second resume at the same path runs. An empty file of the user's stays, empty. One with a row, a fresh run and bcdev keep theirs. Red: keep it always; remove it after every error; delete the user's empty file; drop the limit to al-runner v3.
35. "Test data is off", then a finished download: from the same daemon, from another one, and from a one-shot call. The run stops as doubtful and the text says to start afresh. The same after another build's data, and for a download that a failed request made. A download that works at once, one that fails every time, also after `100%`, and another build's data all the time: nothing stops. Red: drop the check; need only one of the two; count every `100%`; know only "off"; do not read a failed request's text.
36. A name of the exception list in a subfolder, in another letter case, and with a resource folder `"."` or `""` or as the logo: compared. Red: match the name anywhere; keep the exception under a resource folder; drop `""`.
37. `Translations/<App>.g.lcg` with its feature: left out; without it, with the other feature only, and under another name: compared. Red: one feature for both endings.
38. The test app's compile gets `/generatereportlayout-`, the batch's does not. Red: drop the flag; pass it to both.

## Cost
A: one more bound check per lane and batch. B: one digest at the start and one per deploy (about 0.1 s for 70 MB of packages). The binary and the two files: three stats per daemon start and per one-shot call.

No partner-project run was made for it (the orchestrator's ruling, 2026-12-15): a full run varies by more than the cost. Estimated from a stored full run (1 batch, 6 lanes, 7,449 bound checks at 0.23 s, 245 minutes):
A about 3 s, B under 1 s, the stats well under 1 s. Measured: `listTestInputs` on that run's test project takes 0.531 ms, the plain list 0.509 ms (1,000 calls each, in turns, one core), so about 0.2 s in all. Together under 5 s, less than 0.1 %.

## Not covered
- An output that an earlier LethAL run left in the test project at another path (a fresh run's report, a resume killed before its run row): the next resume names it as added.
- A file changed and changed back between two checks.
- A "dependency left out" line that a daemon writes after check A has read its stderr, or that a daemon closed normally during the batch writes after its last answer was read.
- The sidecar's assembly folders, a sidecar that al-runner finds beside the binary, and the .NET helper that it builds into its cache.
- A resource folder or logo of the TARGET project that lies outside it. From the code, not measured: the batch is a copy of the files inside the project, and its `app.json` is read from the batch's own folder. So `"../shared"` names a folder beside the batch there, never the user's. Nothing to compare.
- A resource folder that covers the test app's `*.g.xlf`, or a `.git` folder: al-runner can read those as resources, and a change there is not seen.
- A results database given through a link whose real file lies in a compared folder: SQLite should put its side files beside the real file, and only the names beside the link are left out. Such a run would stop and name the file (read, not seen).
- Windows: the binary's comparison was not checked there.
- Windows, an app name with a `:`: what alc writes there is not measured. Our own tests showed on Windows (CI) that writing `Translations/A: B.g.xlf` leaves a file `Translations/A`, whose hidden stream holds the text. If alc does the same, that file ends in neither `.g.xlf` nor `.g.lcg`, so the exception does not cover it, and such a run would stop every time. No rule for it.
- A recheck whose own al-runner is the first to get demo data, after a main run without it.
- Demo data that is LOST during a run (the backup removed, or not to be opened by a later process, with no download after it): the warning `al-runner-v3-test-data-off` appears, and nothing stops. A new daemon's warm-up should refuse most such cases, because its baseline tests answer otherwise (read, not tried).
- A run measured without demo data, and then a resume or a lent baseline that has it, also when the resumed run downloads it itself at its first request: whether a run had data is not stored. Older than this change.
- A report layout outside the test project (`LayoutFile = '../shared/One.rdlc'`): alc takes it (measured, `/coord/handoff/PR-898/layout3.sh`) and al-runner reads it, but a change there is not seen. And when LethAL compiles a corrected copy of the project (R811), such a layout is not beside the copy, so the compile should stop with AL1081 (read, not tried).
- A demo backup that is replaced, or put there by another process, during a run, or between a run and its resume or a lent baseline. The same for Microsoft apps in al-runner's cache and in BcContainerHelper's folder.
- `Directory.App.Props.json`: alc looks for it in the project and in every folder above. Those above are not compared, and an app whose name stands only there does not get the translation file's exception (read from the trace, not tried).
- `publicResourceFolders` (new in alc 18.0): LethAL does not read it, and al-runner at c45721d7d neither. Those folders are compared only where they lie inside the project.
- A resource folder that covers the root: al-runner then also reads `.vscode`, `node_modules` and LethAL's own files as resources, and a change there is not seen.
- bcdev and the envtool backend.

Then the build, an Opus review, VERIFY, the v3 gate and CI.
