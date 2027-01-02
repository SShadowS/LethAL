# Driving LethAL from an agent

Everything a program needs to run LethAL and read the result: the argv, the exit codes, which file
answers which question, and the six rules that stop a caller reaching a confident wrong
conclusion. Written for an autonomous consumer (an agent, a CI job, a script). A human should read
[`../README.md`](../README.md) instead.

There is a copyable skill next to this document at
[`../skills/lethal-mutation-testing/SKILL.md`](../skills/lethal-mutation-testing/SKILL.md). It is
the short operational form of this page; this page is the reference.

## What LethAL answers (guidance)

It breaks your AL code on purpose, one small change at a time, and runs your tests against each
break. A change your tests catch is **killed**. One they miss is a **survivor**. One no test even
executes is **no-coverage**. The share killed is the **mutation score**.

The question it answers is not "did this line run" but "would anyone notice if this line were
wrong". That is why its output needs the interpretation rules below: a survivor is a lead, not a
proven test-suite gap.

## Before anything else: `doctor` (checked)

```bash
lethal doctor --config lethal.config.json --json
```

With `--json`, stdout is one bc-toolbox CLI envelope (R870, GitHub #27), and the doctor report is
its `data`:

```json
{
  "schemaVersion": "1",
  "status": "ok",
  "warnings": [],
  "data": {
    "doctorSchemaVersion": 1,
    "ok": false,
    "checks": [{ "name": "control-version", "ok": false, "detail": "…" }],
    "notChecked": ["publish-ceiling", "baseline-test-health"],
    "caveat": { "kind": "create-mode", "note": "…" }
  }
}
```

`data.notChecked` is always `publish-ceiling` and `baseline-test-health`. `data.caveat` is present
only for a config shape that has one, and `data.caveat.kind` is `create-mode`. A check that fails is
a result, so `status` stays `"ok"` and `data.ok` is `false`.

`--json` is accepted by `doctor` and `campaign` only. On any other subcommand it is refused rather than ignored, and `campaign` reads it only on `compare`.

### The `--json` envelope (checked)

Every `--json` output is `schemas/cli-envelope-v1.schema.json`, the bc-toolbox envelope
(`@sshadows/bc-toolbox-envelope` 0.1.0, vendored byte for byte). Logs stay on stderr, and `--json`
never changes an exit code. When the command cannot produce its result, stdout is instead:

```json
{
  "schemaVersion": "1",
  "status": "error",
  "warnings": [],
  "error": {
    "code": "CONFIGURATION_ERROR",
    "category": "configuration",
    "message": "cannot read config file at …",
    "retryable": false,
    "details": { "name": "Error" },
    "nextSteps": ["Check the file --config names: …"]
  }
}
```

Branch on `error.code`, never on `message`. The codes LethAL uses:

| code | when |
|---|---|
| `INVALID_ARGUMENT` | the arguments were refused (an unknown flag, a flag another subcommand owns) |
| `CONFIGURATION_ERROR` | the config file cannot be read, is not JSON, or cannot be used |
| `UNCOMMITTED_PRECOMMITMENT` | LethAL's own code: `campaign compare` found the stage's pre-commitment not committed |
| `NO_MUTABLE_LINES` | LethAL's own code, in no envelope today: `lethal run` stops for this reason with exit `8`, and it takes no `--json` |
| `INTERNAL_ERROR` | anything else; `nextSteps` says how to get the stack trace |

An argument refusal gets the envelope too, so `--json` on a subcommand that does not take it answers
with `INVALID_ARGUMENT` on stdout.

### Doctor notes (guidance)

Read-only, takes seconds, checks the config, the tools and the server in one pass instead of letting a real run
discover the problems one at a time. Run it first. It does not check the object ids, the size of the run, the guards per
method or the line filter: `lethal run --dry-run` with the same `--config` and `--backend` shows those. Exit `0` means no check failed, but one can have been
skipped; `1` means at least one failed.

- `data.checks[].name` is what to branch on. `detail` is prose for a human.
- `data.notChecked` is the part that matters when doctor PASSES: those two are not covered by a green
  report, so a run can still refuse for either reason.
- A skipped check has `skipped: true`, and its `detail` says why. `caveat` is there only for an `envTool` config that creates
  its environment.
- `server-dependencies` (R1087) reads, by app id, the installed version of each direct dependency of
  the target and the test app (give `--project` and `--tests`). It fails when one is missing or older
  than its `app.json` asks, and `data.checks[].dependencies` lists each with `status` `ok`, `missing`
  or `too-old`. It does not check the dependencies of those dependencies, or the implicit
  `application` and `platform` ones. It is skipped, with a reason, without `--project` or on an
  `envTool` config.
- `text-search-dependencies` (R1110) scans the dependency closure of the target (and of the test app,
  with `--tests`) in `packageCachePath` for table fields with `OptimizeForTextSearch`. Installing such
  an app needs SQL Server Full-Text Search, which doctor cannot read on the server. It fails when an
  app that declares one is not installed on the server at the cached version or newer (an older
  installed version fails too: the upgrade installs the fields). A pass says only that the install
  succeeded, never that the server has Full-Text Search. It lists packages it could not read. It is
  skipped, with a reason, without `--project` or on an `envTool` config.
- `credentials-env` (R1086) appears when the config has `bcdev.credentialsEnv`. It shows the variable
  names when both are set. If one is not set or empty, the check fails and names the config field, not the variable. It never
  shows a value.

## Running (checked)

```bash
lethal run --project <app-dir> \
           --tests   <test-app-dir> \
           --backend bcdev \
           --config  lethal.config.json \
           --only       "src/Posting/**" \
           --tests-only "src/Posting/**" \
           --out        report.json \
           --progress-out events.ndjson
```

A run keeps its state in `<project>/lethal.sqlite` unless `--db` names another file. **That file can hold your AL source:** the
app's, as built with its mutants, and the test app's (R1540). Treat it like the source itself. Do not commit it, nor the
`-wal` and `-shm` files that SQLite may leave beside it.

A run is refused by default above 1,000 mutation sites. The limit counts sites, not scope, so one
large file can exceed it even with `--only`; pass `--allow-large-run`, or narrow inside the file with
`--lines`, or `--operator` / `--exclude-operator`.

A narrowed run carries `narrowed`, `operator-narrowed`, `line-narrowed` or `tests-narrowed` in
`validity.caveats`.

### Running notes (guidance)

**Scope it.** `--only <glob>` is an allow-list and `--exclude <glob>` its complement, applied after
it, so `--only "src/**" --exclude "src/Upgrade/**"` reads the way it sounds. Both are repeatable,
both select mutants rather than sources (every file is still parsed, compiled and published), and
both refuse a pattern that matches no file. The report records either narrowing and flags the run
`narrowed`, so a scoped score can never be mistaken for a project score.

**The database.** `lethal verify` reads the run's database, so give it that file, not a new one.

Durable exclusions belong in the config rather than the command line: a top-level
`"exclude": ["src/Upgrade/**"]` in `lethal.config.json` is UNIONED with any `--exclude` flag, never
replaced by one, so narrowing a run cannot silently re-enable mutation of code the project said to
leave alone.

The large-run refusal exists because an unscoped run costs days and usually cannot publish at all. `--allow-large-run` overrides the refusal
and does not make the run cheaper. Find the size first with `--dry-run`, which lists what would be
mutated, executes nothing, and reports both the raw site count and the deployed count.

On bcdev, `--dry-run` and the run's `large-method` warning name any file whose emitted text holds a method of 512 KB or more,
measured on the real emitted text (R875). A 907-guard file stopped a BC service tier in GitHub #28, and such a method is the lead
suspect, not a proven cause. The 512 KB is not a measured limit: it is the size only the outliers reach (24 of 986 files of the partner projects),
and the warning refuses nothing. If a run is quarantined because a run's fate on the server is unknown, as when the tier stops, and
its batch holds such a method, the quarantine reason names that method as one suspect. To shrink the method, leave out the
operators the warning lists, with one `--exclude-operator` each, or narrow the run with `--only`.
- **What each would save (R1118):** the warning gives, per file, the largest method with each listed operator left out, and with all
  of them out together. The figure is the size that is left, so the smallest is the best. Each is a real emit, so pick from
  it rather than trying one dry run per operator.
- **`--lines` is not the lever here:** it narrows which mutants run, but a fold inside one procedure shrinks only guard by guard.
- **Measured once:** a 23.9 MB method's publish was refused on BC 29 for Linux (System.OutOfMemoryException), and the tier stayed up
  (R826).
- **What LethAL refuses is guards per method, not bytes (PR-461).** R826's ladder (BC 28.4 W1 Linux) passed one long chain up
  to 10 MB, but one call that ran 12,507 guards was cut at the 300 s request ceiling. So on bcdev a run whose largest method
  holds more than 4,800 guards is REFUSED by name before any publish, and `--allow-large-run` does not lift it. Unlike the byte
  warning above, for this refusal `--lines` IS a lever (fewer mutants in that method means fewer guards), as are `--operator`
  and `--exclude-operator`; `--only` helps only by leaving the whole file out. The figure is measured on BC 28.4 only, not on
  BC 29 or Windows. al-runner-v3 does not refuse.

**Know which flags can move a verdict.** `--only`, `--exclude`, `--operator`, `--exclude-operator`, `--lines` and
`--changed-since` select which
MUTANTS run and cannot change a verdict. `--tests-only` (whole test files) and `--exclude-test <Codeunit.Method>`
(single test methods; repeatable; bcdev only; a name that matches no test is refused) select which TESTS run
and CAN: leave out a killing test and its mutant is reported survived or no-coverage. `--only` and `--exclude` give the `narrowed`
caveat, `--operator`, `--exclude-operator` and `--profile slim` (the default set from before PR-209: it leaves out `condition-true` and `blank-argument`) give `operator-narrowed`, `--lines` and `--changed-since` give `line-narrowed`,
and `--tests-only` and `--exclude-test` give `tests-narrowed`. `--exclude-test` also lists each test it left out in
`excludedTests` (reason `exclude-test`) and prints a `TESTS EXCLUDED` banner line.

**After a small change, use `--changed-since <ref>`.** On one large project, with the whole test suite as baseline, such a
run took 2 to 4 minutes on a quiet machine with 2 lanes. A good result says nothing about changed TESTS: they are not
measured, and the summary says so (R1525). A deleted line adds no mutant; name the procedure's lines with `--lines`.

**After a change to tests, use `--changed-tests`** (al-runner-v3 only). It needs one finished full run in the same `--db`,
made with the same settings and with `"isolation": "test"` in the `alRunnerV3` section. The default, `auto`, is refused, so
set this before the full run you will compare with. The price: a test that passes only when it runs alone is not green
under `test`, and survivors in codeunits with a once-only setup are not rechecked (R1269). More than 100 changed, new and deleted tests are refused, unless
`--max-changed-tests` raises the limit. Read `changedTests` in the report, not a score: `mutationScore` is null.
- **Start with `changedTests.older.kills`.** It accounts for every kill of the older run, and `all` is the sum of the
  others:
  - `lost`: no covering test kills it any more. Strengthen the test. `older.settled` names each one. The kill is
    `notKnown` instead if a test of the killer's codeunit does not pass now, because those tests share variables and run in
    order, or if a test that does not pass may reach the mutant (R1588). An unchanged test of another codeunit whose coverage
    is not known counts there only if it covered the mutant in the older run, or in this run's first run of the changed
    codeunits. A deleted test does not stand in the way: if every test that is left passes and none kills, the kill is
    `lost`. `lost` can still be wrong in two cases, if a test of that codeunit fails now: the test that killed it was
    moved to another codeunit and renamed, or it was deleted and its codeunit got a new id and a new name in one go. `redTests` beside a lost kill names changed or new tests that stopped early in other code: whether
    they reach the mutant is not known, so repair them before you write a new test.
  - `inDoubt`: perhaps lost (R1570). No covering test that passes kills it any more, but a test that al-runner refused runs
    code of its procedure and may still kill it on a BC server. `older.inDoubt` names each one, with the refused tests in
    `why`. Look at them as at the lost ones.
  - `killed`: a test killed it in this run too.
  - `held`: not measured. An unchanged test had killed it, passes now and still enters its procedure, and the app did not
    change. After any edit of the app no kill is `held` or `heldApart`: what was not measured now is `notKnown` (R1565). The
    same holds when the run warns `build-inputs-changed-during-run`.
  - `heldApart`: not measured either, and `older.apart` says why it is no full proof here. After an update of LethAL it says that the other LethAL may have put another change in the same place (R1571).
    That holds for the lost kills too: such an older kill was of another mutant. If the update moved the numbering of the
    mutants, equal statements in one file cannot be told apart, and their kills are `notKnown`.
  - `notKnown`: everything else. `older.notKnown` names each one and says why. Never read it as "still killed".
- `older.errors` counts the older run's errors the same way. None of them is a lost kill: nobody knows whether a test had
  killed it.
- **A lost kill does not change the exit code**, as a survivor does not in any run. To fail a CI on one, read the report.
  This exits `1` if a kill was lost or is in doubt, or if the time budget ended the run before it had a plan. It does not
  fail on `notKnown`, so it also passes when a test that does not pass hides a lost kill. Repair that test and run again:

  ```bash
  jq -e '.changedTests.older.kills | .lost == 0 and .inDoubt == 0' report.json
  ```
- `changedTests.answers` holds the other mutants the changed tests reach, measured with those tests alone. `not-killed`
  is not a survivor, because the other tests were not asked. If a changed test does not pass, `note` names it
  beside `not-killed`, and instead of `not-reached` the answer is `not-known`, for that test stopped early (R1588).
- `changedTests.planned.changed[].kills` of 0 means the older run cannot say whether that test became weaker: it only
  recorded the first test that killed each mutant.
- `changedTests.planned.plan.left` and `changedTests.checked.left` name mutants it did not measure and why. Those no
  changed test that passes reaches are only counted (`notReached`), except in new or changed app code: these are named, with
  the reason `not-reached-changed`.
- With `checked.batches` 0 nothing was checked: there was nothing to measure, or the run ended first, or its batch was taken
  back. Every older kill is then not known, and the summary says it first. The exit code is `8` only when there was nothing
  to measure; it can also be `3`, `4` or `7`.
- `changedTests.planned.unseen` names edited code of the test app that no test is seen to reach. If a test does reach it,
  by a road LethAL does not follow, that test is missing from the changed ones. If another test is seen to reach that code,
  the list does not name it, and the missing test is not mentioned at all.
- A survivor that LethAL marks as possibly false (R1553) is `not-known`, with the mark as `why`, and never a lost kill. The
  mark `[v3-refused-test-nearby]` alone does not take the answer away: it stands beside it as `note`. The mark
  `[v3-refused-test-reached]` alone stands beside `not-killed` too, if every test of the changed codeunits passes (R1570):
  the changed tests did not kill the mutant, and only another codeunit's test was refused.
- An older kill by time-out is never held, and is not known if its mutant survives now, unless both runs had the same
  `--mutant-timeout-ms`: without it the time limit follows the slowest passing test, so it need not be the same in both
  runs (R1554). If it is known that no test reaches the mutant now, the kill is lost all the same.
- When the app changed too, the summary says so. Most older kills are then `notKnown`, and a lost one can come from that edit, not
  from a test. Run `--changed-since` for the changed lines; the two flags do not go together. Only a full run settles the rest.
- Known limit: coverage places triggers by object only, so a kill in a trigger is measured or not known, never held.

**Backends.** `bcdev` is authoritative. `al-runner-v3` (the Rust al-runner, configured by the
`alRunnerV3` section, Linux only, one worker unless `--workers` asks for 2 to 8) is offline and is NOT: its coverage is CONDITIONAL. A
project holding an `#if`-wrapped object file of a shape the index has no rule for (two-arm,
`#elif`, nested, or a multi-object file holding a wrapper) runs with coverage off, with a
warning naming the file (multi-object and single-wrapper files keep coverage on, R602), and without coverage an unreached mutant comes back survived rather than
no-coverage. Such a report carries the caveat `al-runner-v3-coverage-off` and names the files in
`coverageOffFiles` (R907). Do not quote a score from it. Its gate is `itest:alrunner-v3`
([docs/gates/alrunner-v3.md](gates/alrunner-v3.md)).

On `al-runner-v3` a `no-coverage` mutant whose `failureNote` holds `[v3-no-test-in-table]` (R1427) stands in a table trigger, and no
baseline test has a line in that table. It did not run. Propose a test that reaches the table; do not call it a weak assertion. The note
counts the baseline tests that did not pass: one of them may still go on to the table once it passes. To pick them:
`jq '.mutants[] | select((.failureNote // "") | contains("[v3-no-test-in-table]"))'`.

`--al-runner-measure <facts>` (PR-739, R1354) runs `al-runner-v3` on a build that may not have passed the update
gate, to measure that build. `<facts>` is `none` or `pin:<hand pin id>`, with no default. Such a report carries the
caveat `al-runner-v3-measure-mode` and the field `alRunnerMeasure`. It is never authoritative, and no gate,
baseline, freeze, campaign, hybrid or resume of a normal run accepts it. Compare two builds only under the same
`<facts>`, and first check that the reference build shows its normal-run result under that value (the spec's §4).

An `al-runner-v3` config needs ONLY the `alRunnerV3` section (`packagesDir`, `bcVersion` as four
numbers, and `environment`: `"onprem"` or `"saas"`, the server the target runs on; if you leave it out
LethAL reads `environmentType` from the target's `.vscode/launch.json`, and if neither names one the run
is refused before any compile, R938); no `bcdev` section, no server, no credentials. `path` defaults to `~/.local/bin/al-runner`
(where upstream's installer writes it), except on LethAL's own build machines, where the gated build
`/work/tools/al-runner-v3/current/al-runner` comes first when it exists. Microsoft's symbols
come from `bun scripts/fetch-ms-symbols.ts <bc-major> <out-dir>` (it prints the `bcVersion`), and `alc`
comes from the AL Language extension or, on a Linux box with .NET but no VS Code, from
`bun scripts/fetch-alc.ts <dir>` (it prints the `alRunnerV3.alcPath` line). `doctor` on any config that has the
section prints an `al-runner-v3` check (version, gated build, `bcVersion` against the symbols, and
that a configured `alcPath` is executable); when the al-runner is missing it prints the install command.
**Demo data (R885).** A Microsoft-style test app expects the CRONUS demo company. al-runner restores it from a
backup of the build (`bcVersion`) that it keeps in `alRunnerV3.cacheDir` (else its own default cache). LethAL no
longer passes al-runner's no-download switch by default: the first run downloads the backup once (about 549 MB) and prints
`[lethal] downloading BC <build> demo data (~549 MB, once) into <cacheDir>; ...`. Later runs reuse it. For an
offline run set `"downloadDemoData": false` in `alRunnerV3`: LethAL then passes that switch (which also stops
al-runner fetching dependency apps), and you fill the cache yourself, once, with `al-runner warm` or one run with
the key on. If the data is missing, a test that reads CRONUS rows fails or is refused, and al-runner prints `note: test data
is off ...`; LethAL shows that as the warning `al-runner-v3-test-data-off` (once per run), and adds a line to the
"no green baseline tests" note. If some baseline tests pass and some fail or are refused by al-runner while the data
is off, the run stops before any mutant and names the red tests (R904): they may only need that data, and scoring the
green ones alone would count the missing setup as survivors. A skipped test does not count. With the setting on, the feed's copy replaces an older Microsoft app in
`.alpackages`. Before the first call LethAL prints `al-runner may download BC <build> demo data ...` when
`cacheDir` holds no backup for `bcVersion`, and the download warning records the file's size and sha256 (a
re-published build shows as a changed hash). The project's own gates set `downloadDemoData: false`.
**The .NET sidecar (R886).** al-runner runs .NET types (`System.TimeZoneInfo`, `System.Uri`, `DateTimeOffset`, ...)
in a helper process, the sidecar. LethAL
passes al-runner's sidecar switch with that dll to every al-runner process, one-shot and serve, when `alRunnerV3.dotnetSidecar` names a
file. With the key absent, LethAL uses the sidecar the update script built beside the pinned
build (`<build folder>/dotnet-sidecar/AlDotNetSidecar.dll`, named in `.gated`).
**Passing no sidecar does not switch .NET off (R1351).** With the key set to `false`, or with no sidecar to pass, al-runner
picks its own: the file beside its binary, whatever its sha256, else the helper inside its own binary, which it builds once
into its cache with the installed .NET 8 SDK. Without that SDK, a test that reaches a .NET type is refused (`dotnet-unavailable`).
**al-runner must also know which .NET version the BC build uses (R1585).** It reads that from a file of the build in its cache, and
downloads the file at the first .NET call. If it cannot get the file, it refuses every test that calls .NET. Then LethAL prints the
warning `al-runner-v3-dotnet-refused` once per run, with the number of tests for each cause and what to do:
- `offline`: the file is not in the cache, and `downloadDemoData` is `false`. Run once with `true`, or copy the file to the path in the
  warning, from an installation of that BC build. An offline run also says this once after its first call to al-runner, even when no test calls .NET;
- `withdrawn`: Microsoft no longer publishes that build. Set `alRunnerV3.bcVersion` to one that it does publish, or copy the file there yourself;
- `not-determined`: another reason, in al-runner's own words.

After you copy the file, start a new run: a `--resume` can keep the old refusals. The file gives only the .NET version. A test that uses one
of BC's own assemblies also needs that assembly, from a folder in `assemblyProbingPaths`.

**From edge 4b95b2943 on, al-runner runs those tests with the nearest .NET version it knows (R1590).** It does not refuse them: it takes the .NET
version of the nearest BC build it knows, and flags the tests that use .NET. LethAL says it in one line, and the report's `nearestDotnet`
names both builds and the version. With `downloadDemoData: false` that comes at the start of every such run, also when no test calls .NET;
otherwise at the first .NET call, which can also be in setup code that runs before the tests.
- **When a baseline test is flagged:** the report has the caveat `nearest-dotnet-version`, and the run the warning
  `al-runner-v3-nearest-dotnet`. `nearestDotnet.flaggedTests` names the flagged tests, passed or not. It is an upper limit, because al-runner
  flags tests for other reasons too. A baseline test that is not in the list did not call .NET there.
- **When a flagged test failed at baseline:** the .NET version can be the reason. Such a test judges no mutant.
- **When `flaggedTests` is absent:** al-runner first said it after a baseline. So .NET was called under a mutant, or the baseline is of
  an earlier run. Then it is not known which tests it concerns.
- **What it does not say:** which test called .NET only under a mutant. If a baseline test called .NET too, the report does not say that it happened.
  And a .NET call in setup code flags no test: when no test is flagged, the printed report says that in one plain sentence.
- **To run with the real version:** give al-runner the missing file, as above, and start a new run.

For the sidecar this means:
- a sidecar beside the binary that no longer has the sha256 `.gated` recorded stops the run (`al-runner-v3-dotnet-sidecar-changed`),
  also with `false`: al-runner would load a file that no gate measured. Put the recorded file back, gate the build again, or name a sidecar;
- a missing one is the warning `al-runner-v3-dotnet-sidecar-unusable` (none with `false`): the run goes on with the helper inside the binary;
- one beside the binary that the build's record does not name is the warning `al-runner-v3-dotnet-sidecar-unrecorded`, with its path and
  sha256: the run goes on with that file, which no gate measured.

A path you name that does not exist is refused (`al-runner-v3-dotnet-sidecar-missing`). To build one
yourself: `dotnet publish` of `tools/dotnet-sidecar` (Release, with an output folder) in al-runner's source at the
same commit as your binary (the sidecar is not in the release files), run from a folder without the source's
`global.json` pin if your SDK is newer than 8. The sidecar needs a .NET 8 (or newer) runtime to run.
`doctor` prints the sidecar in the `al-runner-v3` check; a missing one is a `WARNING`, a changed one is a failure. A run records the
sidecar it used (the dll's sha256, or `none`) and `downloadDemoData`; `--resume` and `--resume-run` refuse a run
whose record differs, or is missing (a v3 run from before R886), and say which setting changed from what to what. The project's own gates set `dotnetSidecar: false`.
**Which build runs (PR-294).** If a session runs a gated al-runner build that is not the `current` one, LethAL warns once with `al-runner-v3-pinned-not-current`, naming both paths. It is not a refusal: older gated builds are allowed. If you meant `current`, check `alRunnerV3.path` in the config.

**The baseline daemon and the memory guard (R948).** On the serve transport the baseline runs through one serve daemon
(one request per test codeunit, with coverage), not one al-runner process per codeunit. A few codeunits (the second, the
last and every 10th, at most 16) are also run as fresh processes and compared test by test (status, fail text, exact
coverage set). Any difference drops the daemon baseline for the rest of the session with the warning
`al-runner-v3-baseline-daemon-dropped`; the baseline then runs one process per codeunit (per test where tests run
alone). Under isolation `auto`, or in a later batch, answers of the daemon can be in use by then. The warning counts them,
and the drop does not change them; only `auto` may still replace those of a codeunit it moves (R1613). A codeunit
slow enough that a warm daemon's shorter time could shrink a budget is re-run as a fresh process. Codeunits that
isolation `auto` moves to `method` run as one request per test on one codeunit-isolation daemon.
`"memoryHeadroomGb"` (default 4, `0` = off) sets the memory guard: it reads the container's cgroup (`memory.current` less
reclaimable cache, against `memory.max`) and starts no new test call while use is over `memory.max` less that headroom.
Its first line (`al-runner-v3-memory-guard`) names the bound and its source; with no readable cgroup it says
`al-runner-v3-memory-guard-off`. If the container stays over the bound for five minutes (about 15 seconds while a
baseline runs tests one by one: `--isolate-tests`, isolation `method`, or a codeunit that `auto` runs again), the run stops by name (`al-runner-v3-memory-bound`), the call it blocked is dropped like one a stop signal ended, a mutant group in progress
finishes, and the report carries `timeBudget.stoppedByMemory`; continue with `--resume`.
`"daemonMaxRssGb"` (default 6, `0` = off) and `"daemonMaxRequests"` (default `0` = off) bound one serve daemon (R948): before
a daemon is reused, one whose resident memory passed the size, or that served that many entries requests, is replaced by a
fresh daemon (close reason `recycle`, one warm-up each). Measured verdict-neutral with a recycle after every request. A
daemon already over the size right after its warm-up is the project's working set: the size bound is then turned off for
the session, said once as `al-runner-v3-daemon-recycle-off`.
`"daemonStderrDir"` (absent = off, PR-227) is for measurement runs: each serve daemon's FULL stderr is written to
`<folder>/<utc>-lane<N>-pid<P>.stderr`, one file per daemon (LethAL itself keeps only a 64 KB tail in memory). It changes
nothing else. Separately, the `serve-request-timed` events keep every `summary.timings` field LethAL does not name in
`timings.extra` (scalars, or one flat object of scalars, such as `setupParts` and `workspaceCache`), so a new al-runner field
is recorded without a LethAL change. `extra` is capped at 4 KB of JSON per event; fields past the cap are counted in
`extra.lethalTruncatedFields`.
`"serveTimings"` (default `false`, PR-237) turns on al-runner's own timings switch for every serve daemon. Its stderr then also carries the
compile-cache lines (with the workspace layer's miss reasons) and the slowest codeunits; with `daemonStderrDir` they are kept.
It is for measurement runs and changes no verdict (measured on and off over the same scope).
`"recheckWithheldKills"` (default `true` since PR-182; `false` opts out and saves about 10% of a run with many withheld
rows) and `"recheckBudgetSeconds"` (default 3600) control and bound the recheck of withheld-kill rows after the main
pass (PR-144; README, al-runner-v3 config list). Since PR-621 (R1299) the budget scales with the recheck's own baseline
time, up to twice the configured value; the `recheck` phase's `detail` prints the budget and its inputs. Kills it recovers are not measured against BC and may be false where an
earlier test that al-runner refused would have set state on BC. A row the recheck does not recover stays `error`:
unmeasured, never a kill. Evidence (PR-170): 42 of 58 recovered kills confirmed on BC, 0 false, 16 unmeasurable (9
TestPage-only killers, 7 killers red at BC's baseline). The recheck is its own phase, `recheck`, after `teardown`: a
`phase-left` event with `phase: "recheck"` carries the nested session's split in `detail`, and the TIMING line prints it
(PR-370).
`"refusedCutTail"` (default ON since PR-347; only `false` turns it off) runs the stable later tests of a test codeunit
alone under a mutant after a baseline refusal cut that codeunit's run (PR-250, PR-297). Without it those mutants read
`error`. A kill found this way carries a `[refused-cut tail ...]` note, and the run warns `al-runner-v3-refused-cut-tail`.
Several tail tests of one mutant may go in one request (PR-344's packing, inside the same switch). The flag is part of
the run's fingerprint and lending build, so a `--resume` across a change of it is refused by name. Both verdicts can be wrong
there: a check against BC found false survivors (marked since R1530), and an earlier one found a false kill, from an al-runner fault that
has since been fixed (R1406). No command sends kills to BC by itself; run the kill's line there with `--lines <file>:<line>`.
LethAL also sets `ALRUNNER_LOGIN_REPLAY=0` on every al-runner child and drops any ambient `ALRUNNER_LOGIN_REPLAY*`
variable (PR-360). The one exception is `"loginReplay": true` in `alRunnerV3` (default `false`, R1182): it turns al-runner's
login replay on for the daemons that run mutants, and is refused on a build whose gate record does not prove it.
A run on serve-entries and a one-shot run (`"transport": "one-shot"`, or the fallback) share no verdicts and no baseline, because
their baselines are made in different ways. `--resume` across the two is refused, and the message says how each baseline ran.
A run prints one line, `[lethal] al-runner: <path> (<version>)`, naming the binary it used. Full steps:
[README](../README.md#running-without-a-bc-server-the-al-runner-v3-backend).

**The .NET al-runner is retired (R654).** `--backend al-runner` is refused with
`al-runner-v2-retired`, and so is a stored run of it: its verdicts are lent to no session (history,
`--resume`, `--resume-run`, a baseline snapshot), and `explain` and `campaign` refuse a report of it.

**Cost.** On `bcdev` a mutant's covering tests run in ONE call to the server (one per mutant, not
one per test), stopping at the first failure, so a survivor with forty covering tests costs one
round trip instead of forty. This needs LethAL Control 1.0.0.29 or newer on the server; an older
one is refused before any test runs. `lethal verify` needs more: the control app that comes
with this LethAL, also for the run it reads (R687). The report's `groupedCalls` says how many such calls were
made. Three flags touch it and you should not need them: `--max-methods-per-call <n>` caps one
call, `--request-ceiling-ms <n>` bounds one call (keep it under the hosting gateway's idle
timeout; the default is 300 s), and `--no-group-runs` goes back to one call per test. A
`--mutant-timeout-ms` above the ceiling minus 30 s makes every test run alone again, and the run
warns (`group-runs-inert`) when that happens.

### Which subcommand reads which flag (checked)

Every subcommand refuses a flag it does not read; none but the one exception below accepts one
and ignores it. "Read" means the parse stores it: a stored flag can still be overridden by a
precedence rule (`clear-ceiling --config` and `clear-quarantine --config` under an explicit
`--server`/`--instance` pair, listed in `cli.test.ts`).

The table lists only the flags an agent is most likely to reach for. A listed flag is refused
outside its listed owners, with a message naming the subcommands that do read it. `lethal --help`
has the complete set.

| flag | read by |
|---|---|
| `--project` | `run`, `init`, `clear-ceiling`, `force-reset-lease`, `doctor`, `explain`, `export`, `campaign` |
| `--tests` | `run`, `doctor`, `verify` |
| `--config` | `run`, `clear-quarantine`, `clear-ceiling`, `force-reset-lease`, `doctor`, `verify` |
| `--db` | `run`, `clear-ceiling`, `verify` |
| `--out` | `run`, `init`, `export`, `confirm-merge`, `hybrid-merge` |
| `--credentials-env` | `init` |
| `--progress-out` | `run` |
| `--json` | `doctor`, `campaign` |
| `--top` | `explain` |
| `--suggest` | `explain` |
| `--report` | `campaign` |
| `--only` | `run` |
| `--exclude` | `run` |
| `--tests-only` | `run` |
| `--exclude-test` | `run` |
| `--operator` | `run` |
| `--exclude-operator` | `run` |
| `--profile` | `run` |
| `--artifact` | `verify` |
| `--survivors` | `verify` |
| `--max-new-tests` | `verify` |
| `--no-reach-filter` | `verify` |

`lethal run --dry-run` executes no tests, so it refuses every execution flag by name (`--workers`,
`--progress-out` and the rest: "has no effect with --dry-run"). Four of the real run's flags it
reads, so a real command previews with `--dry-run` added (R917): `--allow-large-run` changes its
large-scope note, `--tests` is checked and named, `--time-budget` is said back, and `--keep-company-tests` changes the lines
about tests that write a company. R1252:
`--selector-id`, `--control-id` and `--table-id` are read too, and checked against the target's `idRanges` (always
when given; otherwise the config's or default ids are checked when a config and `--backend` are given), so a project
whose ranges exclude the defaults `79197`-`79199` can be previewed with its own ids. `--backend` is
optional there. It does not change the sites listed (no backend predefines a symbol), only the checks and notes printed
with them. The other exception is `--out <file>`, which writes the dry-run listing as JSON:
`{files, sites, deployed, perFile[{file, sites, deployed}], batches[{index, sites[{file, line,
operator, deployed}]}], notInstrumented[{file, kinds, sites}]}`. `sites` counts raw mutation sites;
`deployed` counts what would ship.

#### Flag notes (guidance)

A stored flag can also go unused when the config makes it moot. `campaign` also refuses some of
its flags per verb: `--project` only on `anchors`, `--expect-mutants` only on `freeze`, `--json`
only on `compare`.

`lethal campaign compare --json` prints one envelope on stdout and its lines on stderr; its `data`
is `{campaignCompareSchemaVersion, stage, baselinePath, mutantCount, identical, differences[],
coverage, identity}`. A stage that differs is a result: `status` is `"ok"` and `data.identical` is
`false`, with exit `1` as before. Read `coverage` and `identity` before `identical` (R355, R556).
`identity.verified: true` means both sides record the same identity scheme and every paired mutant's
mutated text was checked by hash, so `identical` covers the text too; `identity.verified: false`
carries a `statement` (a stage frozen before R556 has no hashes, a scheme changed, or rows could not
be checked) and then `identical` means matching VERDICTS only. `coverage.verified: true` carries the one
`coverageMode` both sides share. `coverage.verified: false` means the stage was frozen before R355
(its baseline records no mode) or the report predates R252, and it always carries
`stageCoverageMode`, `reportCoverageMode` (`null` where unrecorded) and a `statement`: a matching
`no-coverage` or `survived` verdict then proves nothing across coverage modes. Two recorded modes
that differ never produce a document; compare refuses and exits 1 with both modes named.

### Traps (checked)

Commands that look right and are refused. Each one below is run by a test and must be refused.
The `instead` column is guidance.

| command | instead |
|---|---|
| `lethal run --project app --tests tests --backend bcdev --report r.json` | `run` writes its report with `--out`. |
| `lethal explain report.json --out e.json` | `explain` prints on stdout; redirect it: `lethal explain report.json > e.json`. |
| `lethal verify --db app/lethal.sqlite --artifact 0123456789abcdef0123456789abcdef --survivors 0/M0004 --tests tests --out v.json` | `verify` prints on stdout; redirect it. |

### Exit codes (checked)

| Code | Meaning |
|---|---|
| `0` | The run completed. This says nothing about whether mutants survived. |
| `1` | Error, including an argv the parse refuses. The message is on stderr. |
| `3` | **Quarantined.** The run refused to vouch for its own verdicts. On `al-runner-v3` also: an error ended the run after its first verdict. `quarantined.reason` names the error and says whether the verdicts so far stand; `--resume` goes on from them. When it says they were taken back and none is left, `--resume` finds nothing to continue: run from scratch (R1432). |
| `4` | **Nothing scored.** Every mutant errored; the run measured nothing. With `--changed-tests`: every answer is "not known", or nothing is decided and a changed test does not pass or coverage cannot tell which mutants the changed tests reach. |
| `7` | **Time budget reached.** `--time-budget` ran out; the report is partial, so run with `--resume` to continue (with a new `--progress-out` path: a resume refuses a file that already holds events, R1253). A `--changed-tests` run cannot be resumed: run it again. Also when something else stopped the run early, such as a stop signal or the memory guard: `timeBudget` in the report says what. Also when the rechecks after the main pass were stopped (`recheckUnfinished`, R1587). |
| `8` | **No mutable lines.** `--lines` or `--changed-since` kept no mutation site; nothing ran and no report is written (`--dry-run` exits `8` too). A CI can treat it as a pass, but only for the app code: changed tests are not measured. With `--changed-since` the message says how many test files changed, or that LethAL could not check. Lines whose sites LethAL refused (hang-capable, an undecided `#if`) exit `1`, not `8`. With `--operator` or `--exclude-operator` an earlier check can exit `1` first. `--changed-tests` exits `8` when no test changed (no report), and when the changed tests pass and decide nothing (with a report). |
| `9` | **Survivors on the changed lines.** Only with `--fail-on-survivors`, which is refused (exit `1`) without `--lines` or `--changed-since`. Survivors that al-runner-v3 caveats are listed apart and do not count. Advisory by default. |
| `10` | **Prune audit mismatch.** Only with the bcdev reach prune in mode `on`: an audit found a dropped test that failed under a mutation or reached its line, so every pruned survivor is an `error` (`prune-unchecked`) and the survivor list is not complete (`validity.caveats` carries `prune-audit-mismatch`). Quarantine (`3`) wins over it; it wins over `4`, `7` and `9`. |

`4` is returned when `validity.caveats` carries `all-errors`. When a run is both quarantined and
scored nothing, `3` wins. `7` is returned when `validity.caveats` carries `time-budget-reached`; the
mutants not reached are left out of the report and are not survivors. Quarantine (`3`) and nothing
scored (`4`) win over `7`; with `--changed-tests`, `7` wins over `4` and `8`. `9` is returned only when `--fail-on-survivors` is given and a survivor on the
changed lines is not listed apart; `3`, `4` and `7` win over it. Of the refusals only two return `8`: the line filter ("kept no deployable
mutation site") and `--changed-tests` when no test changed. Every other error stays `1`.

Since R955 the budget bounds the baseline too. When it runs out inside the baseline, no more baseline
calls are made, no mutant of that batch is scored, and the report's `timeBudget.baselineStopped` says how
many baseline tests ran (`testsRun`) of how many (`testsTotal`); the exit code is still `7`. A baseline
cut short is not stored, so `--resume` runs it again (raise `--time-budget` or narrow the run).

A SIGTERM, SIGINT or, on Linux, SIGHUP (a closed terminal; a run under `nohup` goes on, R1587) spends the same budget (R955), with or without `--time-budget`: the run stops at its next
check, writes its normal `--out` report with `timeBudget.stoppedBySignal: true` (`budgetSeconds` is 0 when no
budget was given), and exits `7`. A second signal while it stops gives the report 10 s more, and a
third ends the process at once. A signal less than 1 s after one that counted is ignored (R1426), so press Ctrl-C again after a moment. An alc ended
by a signal is never read as "does not compile" (it is a preparation error), and compile-failure
isolation stops with no verdict once the budget is spent. If the budget runs out while isolation `auto`
re-runs codeunits one test at a time, `timeBudget.baselineStopped.inAutoRebaseline` is `true`: no
isolation choice is made and no mutant of that batch is scored. `timeBudget.unscheduledCount` then
counts that batch's mutants.

**A license for al-runner (R956).** A test that needs a Business Central license is refused by al-runner
with "no license file loaded". Set `alRunnerV3.license` to a `.bclicense` file: LethAL passes it as
al-runner's license switch on every al-runner call that runs tests (one-shot and serve). The report names the file by path
and sha256 in `executionContexts[].license`, never its contents, and a different license is a different
run fingerprint, so `--resume` will not mix them. Use only a license you are allowed to use for testing.

**Companies for al-runner (PR-282).** A mutant that loops over the Company table is refused ("FindSet on the
Company table"), because al-runner does not know which companies the database holds. Set
`alRunnerV3.companies` to al-runner's own list: company names, comma separated, the session company first, or `all`
(which needs test data). LethAL passes it as al-runner's companies switch on every al-runner call that runs tests (one-shot and
serve). There is no default: absent, nothing is passed and the refusal stays, since a guessed list would give wrong
verdicts. The report names the value in `executionContexts[].companies`, and a different list is a different run
fingerprint, so `--resume` will not mix them.

**Isolation `auto` and a codeunit with no green test (R956).** A test codeunit whose whole-codeunit baseline
has no green test stays on `test` and is not re-baselined one test at a time, unless al-runner refused one of its tests only
because of an earlier test of the codeunit; the `isolation` caveat's
reason says "0 green under test: a tie at 0 decides nothing, kept on test (R956)".

#### Exit code notes (guidance)

An exit `1` from `lethal run` means an error: read stderr first. Mostly there is no report. There is one when the run
finished and only the accept list could not be applied.

`3` is the one to handle deliberately. It does not mean the tests failed, and the verdicts it
produced must not be reported as findings. It means LethAL could not prove the server was in a
state where its answers mean anything. `--resume` continues such a run once the cause is fixed.

On bcdev a resumed run scans the test app again before it sends anything. A test the scan refuses
(it has a reachable call that may open a TestPage) is reported in `testPageRefused` as refused and
is never sent, even if the saved run recorded it green or recorded BC's own TestPage refusal. A
saved mutant verdict that such a test took part in (it killed the mutant, or it was among the
tests the mutant ran against) is not carried: the resumed run scores that mutant again without the
test, and says so in a `resume-testpage-rescored` warning.

A file LethAL cannot instrument is refused whole and published unchanged (R307). The run goes on
with the other files, so the score does not cover the refused file's sites: `reliability` is
`narrowed` (or `narrowed-degraded`), `validity.caveats` carries `files-refused`,
`scoreDescribes` says "N file(s) refused, M site(s) not mutated", the
`instrumentation-refused-files` warning names each file, and `excludedSites` has one row per file
with reason `instrumentation-refused` and the cause in `detail`. When every file with mutation sites
is refused, nothing is left to measure and the run exits `1`, naming each file. When it was refused
because no object name could be read from it, a mutant elsewhere that matches one of its sites
apart from the object name could hold a key an earlier run gave that file. For that run such a
mutant is not carried by `--resume` or `--resume-run`, and
takes no equivalence mark (a mark on its key reads stale). The `identity-carry-disabled` warning
names the file and the count, and the refused file's row says "identity carry disabled for N
mutant(s)". The next run without the refusal measures these mutants once more, and only the run after that
carries them (R442). An equivalence mark applies again as soon as the refusal is gone.

Every such refusal is decided in PLAN, the first of the two steps LethAL uses to instrument a file
(PLAN decides what to change; EMIT writes the new text). So a `--dry-run` sees every refusal a real
run would, with one exception: the latch-owner and no-anchor refusals can first fire when the
writer re-instruments a smaller batch of a file's mutants (see R419). EMIT can fail in one named way only: a RangeError "Invalid string length", when a file's
instrumented text is too large for one string. That is a real-run crash a dry run does not see (it
is the one entry in `EMIT_CRASHES`).

`4` means the report exists but holds no verdict: every recorded mutant is an `error` and the score
is `null`. The cause is in the mutants' `failureNote` (the one measured case was an instrumented
build the compiler refused). Fix that and re-run; there is nothing to `--resume`.

A non-zero exit is never "the test suite is bad". Mutation results live in the report, not the exit
code.

## Reading the result (checked)

Each surface below is versioned separately and has a published JSON Schema in [`../schemas/`](../schemas/):

- the report: [../schemas/report-v3.schema.json](../schemas/report-v3.schema.json)
- `lethal explain`: [../schemas/explain-v39.schema.json](../schemas/explain-v39.schema.json)
- the event stream: [../schemas/stream-v1.schema.json](../schemas/stream-v1.schema.json)
- `lethal doctor --json`: [../schemas/doctor-v1.schema.json](../schemas/doctor-v1.schema.json),
  as the `data` of [../schemas/cli-envelope-v1.schema.json](../schemas/cli-envelope-v1.schema.json)

**A real report is committed, so you can try this with no server at all:**

```bash
lethal explain docs/campaign/2026-08-16-gift-card/rehearsal.report.json --top 15
```

It is the gift card demo's rehearsal run: 72 mutants, 43 killed, 17 survived, 12 no-coverage.

### Result notes (guidance)

Validate against the schemas rather than trusting a shape you inferred from one example. Two
caveats that [`../schemas/README.md`](../schemas/README.md) spells out: the stream schema describes
an EVENT line, not the header the sink writes first, and the report schema describes the shape the
current build writes, so an archived report of the same version can lack a now-required property.

The reports of our own demo apps (gift card and credit limit) are kept unredacted. Every other committed report has
its source stripped; see `scripts/redact-first-party-reports.json` for the list, the rule and how it is
enforced.

### `--out report.json`: the record (checked)

`schemaVersion: 3`. The top level carries `counts`, `mutationScore`, `validity` and `mutants`.
`validity` carries `reliability`, `scoreDescribes` and `caveats`. `coverageMode` names the coverage
mode the run used; a report written before it existed has none. `coverageOffFiles` is present only
when LethAL itself turned coverage off for the run.

`recheckUnfinished` (caveat `recheck-unfinished`, R1587) says that the report is not final. al-runner-v3 repeats some
rows after the main pass (the rechecks), and LethAL writes `--out` once before them, so a run that is ended there still
leaves a report. `withheld` and `shaped` count the rows that wait for an answer; `stoppedBy` names what stopped them and
is missing when the process simply ended.

#### Report notes (guidance)

**A report with `recheckUnfinished`:** a withheld kill in it still reads `error`, and a survivor may turn out to be
killed. Continue the run with `--resume`; it repeats only the rows without a final answer and the rechecks, and replaces
`--out`. Two runs cannot be resumed and must be run again: a `--changed-tests` run, and one whose rows are all `error`. The
first line of the console output says which it is. The exit code is `7` when something stopped the rechecks. `campaign`, `confirm-merge`, `--confirm-from` and the hybrid commands refuse such a report. The final report
replaces the first one whole: LethAL writes it under a new name in the same folder and renames it. For a pipe or a
device (`--out /dev/stdout`) only the final report is written.

The report is the full result: every mutant with its verdict, location, operator, covering tests
and coverage attribution. This is the artifact to archive.

`reliability` is `narrowed` also for a run that ended with mutants unmeasured (stopped, quarantined)
and for the BC half of a hybrid run; `scoreDescribes` gives the number of missing mutants. A report
written before R1423 can say `full` there, so read the caveats `time-budget-reached` and `narrowed`,
and `quarantined`, too. A resume that measures the rest carries no mark of the stop.

Mutant codes restart in every batch, so a code alone names a mutant only together with its
`batchIndex`. The run-level lists therefore name each mutant as `<batchIndex>/<mutantCode>`, the
same id `lethal verify --survivors` takes, and a reader-mark entry carries `batchIndex` beside its
code.

**Read `validity` before quoting `mutationScore`.** `validity.reliability`,
`validity.scoreDescribes` and `validity.caveats` say what the number covers. A score from a
narrowed run describes the slice, not the project. A run whose baseline was red could not score
some mutants at all. A mutant that only red tests cover reads `error` ("not judged"), or `no-coverage` when al-runner refused
those tests or nothing shows what they reach.

**Tests added for code that ran before the first test (al-runner v3, R1431).** al-runner runs the login and the test
codeunit's `OnRun` once, before the codeunit's first test, and reports that code under the first test.
- **The field:** a mutant can carry `coveredByStart`, the names in its `coveringTests` that did not hit the mutant themselves.
- **What it means for such a test:** the code ran before this codeunit's first test, or in it; al-runner does not say which, so this
  test was run as well. It may never run the mutated line, so for a survivor look at the other covering tests first.
- **What it can change:** a mutant that read `survived` before can read `killed`, and also `error` or `timeout-killed`, when an added
  test is refused, is stopped, or is not stable alone under the mutant.
- **What else shows it:** these tests run after the others, and `reachedBy` does not name one for this reason. `lethal explain`
  copies the field to the survivor, and marks a gap's covering test with `coveredByStart: true` when it hit none of the gap's survivors
  itself. A report from a BC backend never has it.
- **When it cannot be known:** if the first test's coverage is missing or cannot be read, the run warns `coverage-start-unknown`, names the
  codeunit and goes on.

**Survivors no test was run against (al-runner v3, R1520).** Only in a run with `LETHAL_V3_REACH_PRUNE=on`, which is off by default. A
`survived` row with `ranNothing: true` has tests that run its procedure, but without the mutant none of the passing ones gets to the changed
statement. LethAL then runs none of them. It is a survivor as any other: it is in the score, and `--fail-on-survivors` counts it. To kill it,
write a test that gets to the statement. `lethal explain` copies the field to the survivor. `--changed-tests` refuses the switch.

**A green test that runs nothing (al-runner v3, R1434).** al-runner reports no coverage for a test whose body holds no statement (an empty
placeholder), when no other code ran just before it. A lost answer looks the same.
- **The run goes on** when the test's source and al-runner's own totals both prove that nothing ran. The test then covers no line itself.
- **The run stops at baseline** when one of them does not, or when the test is its codeunit's first: its coverage would also hold the login's and `OnRun`'s lines. The error says `no per-test coverage for`, then names the test and the reason. If it also says that
  the body holds no statement, put one in the test (`exit;` is enough) or delete the test. If it does not say so, al-runner's answer or the test's
  source is the problem, and adding `exit;` does not help.

**Survivors beside tests that did not run at baseline (PR-381, PR-387).**
- **Where it shows:** an al-runner-v3 or bcdev report lists the tests that could not reach a verdict at baseline in
  `notRunAtBaseline`. These are tests the runner refused, that timed out or that LethAL stopped; on bcdev also TestPage and
  permission refusals and tests whose body never ran.
- **Why they did not run (al-runner-v3, R1461):** `notRunCauses` groups the same tests by cause. A group is the tests
  al-runner refused because one earlier test of their codeunit changed a number sequence or an isolated storage key
  that existed before it (`codeunit`, `earlierTest`, `changed`, `name`, `tests`). `dotnet` (R1585, only when there are such
  tests) holds the tests refused because al-runner could not run .NET, by `cause`: `offline`, `withdrawn` or
  `not-determined`. `notRecognised` holds every other test
  of the list: timeouts, other refusals, and any refusal text LethAL does not recognise. The three
  add up to `notRunAtBaseline` exactly. The banner prints the total, up to 5 groups of 2 or more tests, and the
  "cause not recognised" count. It is read from al-runner's message text, so a reworded text lands in `notRecognised`.
  It only regroups names already listed: no verdict and no count changes.
- **Tests that ran and did not pass (R1583):** `failedAtBaseline` lists them. They judge no mutant either. The list is there also when
  it is empty, so a report without it comes from an older LethAL.
- **When the caveat is added:** when the run has survivors beside a test of either list, `validity.caveats` carries
  `survivors-beside-unrun-tests`, and `survivorsBesideUnrunTests` holds the counts (`survivors`, `notRunTests`, `unjudged` and, on v3,
  `sharingACodeunit`, `onlyAloneTests` and the R1530 counts below). The score line prints one sentence about it as well.
- **Read each survivor's own field `unjudged` first (R1583).** `lethal explain` gives it too, and `lethal verify` on its `survived` rows. It
  has a `state`, and the tests behind it by reason: `notRun`, `failed` and, in verify only, `reasonNotKnown`.
  - `reached`: such a test had run code of the mutant's procedure or trigger, or runs its statement when alone. Do not write a test for this
    survivor before you have looked at the named ones. `alsoNearby` counts more such tests near it.
  - `nearby`: such a test is in the codeunit of a test that covers the mutant. It is a hint. The mutant may be out of that test's reach.
  - `not-known`: the row's batch had such a test, and nothing ties it to this mutant. Or LethAL has a bug here: then the report has the
    caveat `unjudged-mismatch`, and `unjudgedMismatch` says which batch and what did not fit. Please report it.
  - **No field on a `survived` row has two meanings.** In a report with `failedAtBaseline` it means no doubt: the run had no such test, or
    none in this row's batch, where every test passed (`survivorsBesideUnrunTests.unjudged.noDoubt` counts those). In a report without
    `failedAtBaseline`, `survived` without the field means "not known".
  - The field speaks only of the tests of this run. It knows nothing of a test that was left out (`--tests-only`, `--exclude-test`) or that
    passed although al-runner does something else than BC.
  - To get the rows that need a look first: `jq '.mutants[] | select(.unjudged.state == "reached")'`.
- **How to read `survivors`:** it counts every `survived` and `known-survivor` row, so it does not say how many are at risk. The counts in
  `unjudged` do, and with `noDoubt` they add up to it. No verdict and no score changes.
- **A test that reaches the time limit at baseline, on al-runner-v3 (R1433):** the run goes on without it. The other tests of its codeunit
  run once more, and that second result counts. The warning `baseline-timeout-left-out` names the test and the limit. The test may never
  end, or may only be slow: then `--baseline-timeout-ms` raises the limit.
  - It is in `notRunAtBaseline`, and a survivor that it reached has `unjudged.state` `reached` with its name.
  - A mutant that it had reached and that no passing test covers reads `error`. The note begins with "not judged" and names the test. When a
    test that al-runner refused reached the mutant too, the row is `no-coverage`, and its note names both.
  - What the test would have reached after the limit is not known. So a plain `no-coverage` in such a run does not prove that no test gets there.
  - A test that passed first and fails without the left-out one is red at baseline, and the warning names it: it may need what that test does first.
  - Nothing is left out, and there is no such warning, with `"alRunnerV3.transport": "one-shot"`, for a codeunit whose tests each run alone
    (`--isolate-tests`, or method isolation), and on an al-runner from before 2026-12-02 or one whose version line LethAL cannot read.
    The test is in `notRunAtBaseline` there too.
- **Survivors marked as possibly false (al-runner-v3, R1530).** A `survived` row can be marked for two reasons, and a row can have both:
  - `[v3-refused-test-reached]` in `failureNote`: a refused test, named there, had run code of the mutant's procedure or trigger before its
    refusal, or runs the mutant's statement when alone. `reachedByRefusedTest` counts these rows. LethAL runs a test alone, once and
    without a mutant, when al-runner refused it only because of an earlier test of its codeunit. Only a pass counts. That run needs
    the baseline daemon and coverage; without it, or when the test does not pass alone, only the first half of the rule applies.
    The time budget, a stop, the memory bound or an error ends this step for the tests that are left. `refusedTestsNotTriedAlone`
    counts them and the tests whose run alone gave no usable coverage, the console line `(R1530)` names every test without such a reach, and `--resume` tries the ones left. The step costs
    about one second per such test in each batch, and nothing when there is none. A `--changed-since` or `--lines` run pays for all of them too: it
    has fewer mutants, but its baseline runs the whole suite.
  - `[v3-only-alone-tests]`: only tests that ran alone cover it (next points). The note names the test whose refusal caused it. In our check
    none of the rows with only this reason was false. The invented case in [R1530](roadmap/R1530.md) shows that it can happen.
  - `markedSurvivors` counts each marked row once, and `markedForBoth` the rows with both reasons. `scoreIfMarkedWereKills` is the
    score if every marked row were a kill. `mutationScore` does not change; compare gates and trends on `mutationScore`.
  - **An unmarked survivor can be false too.** The marks see only tests that al-runner refused or stopped. They never see a test that ran
    and gave a wrong result because al-runner does something else than BC. Also, a refused test may reach code only after the point of its refusal, and nothing shows that.
    Code that runs at login, or in the codeunit's `OnRun`, is listed for a codeunit's first test only (R1431), mixed with that test's own
    lines. So it is not marked for a refused test, unless that test also ran alone. And a test alone lacks what the earlier tests left
    behind, so it can reach other code than on BC.
    `refusedTests` counts the refused tests; for `refusedTestsWithoutReach` of them it is not known what they run.
  - **When `reachedByRefusedTest` is absent, it is not known, and does not mean none:** a report from before R1530, a run with coverage off,
    or no refused test with stored coverage. A bcdev report never has it.
  - `--fail-on-survivors` counts the marked survivors and prints how many are marked. `--confirm-from` sends them to BC.
- **The v3 hint:** `sharingACodeunit` counts the survivors carrying the `[v3-refused-test-nearby]` note. It is a hint, not
  a bound.
- **Check these first (PR-856):** a survivor whose `failureNote` holds `[v3-only-alone-tests]` is covered only by tests that ran
  alone, because v3 refused another test of the same codeunit at baseline. It may be a false survivor; it is not known to be one.
  `onlyAloneTests` counts them. It is left out when there is none, and in a report from before the mark existed.
  - To pick them: `jq '.mutants[] | select((.failureNote // "") | contains("[v3-only-alone-tests]"))'` (only survivors
    carry the note).
  - `--confirm-from` runs the `survived` ones on BC together with the other noted survivors, and a sample. With
    `--confirm-noted only-alone` it leaves the other noted mutants out. It does not run a `known-survivor`.
  - BC may not be able to run the refused test either; then its `survived` settles nothing. In the merged file, a row with
    `notSettled` is one that BC did not settle, with the reason, and `totals.noted` counts them. "Settled" is only as good as BC's
    coverage, which may miss a test that does reach the mutant (R1328, not decided).
  - `--confirm-from` never re-checks a mutant that v3 killed. v3 runs tests as a client session and bcdev does not, so a kill that
    exists only in a client session stays in the merged result (R895).
  - After an edit of the app or the tests, a layout or a translation too, make the v3 report again: else the BC run and the merge refuse with
    `confirm-source-mismatch` (R1567). A v3 report from a LethAL before R1567 is refused as well.
  - Both runs must leave out the same tests. `--exclude-test` works on bcdev only, so a v3 report cannot match a BC run that uses
    it: narrow both runs with the same `--tests-only` instead.
  - **Its limit:** the mark rests on one partner codeunit, where it would have marked all 9 survivors that BC refuted (R1406). A refused
    test can also hide a kill on a mutant that other tests cover normally; this mark leaves such a mutant out, and
    `[v3-refused-test-reached]` finds it only when the refused test had reached it. A run with
    `isolateTests` or method isolation runs every test alone, has the same risk and marks none.
- **Before quoting a survivor as a test gap, check this caveat.**
- **`no-coverage` has the same risk (R1451):** a mutant that only such a test would reach reads `no-coverage`. When a run has both, a
  line beside the score says so, also when nothing survived. It has no caveat or field of its own.
  - Some of these mutants name the test in their `failureNote`; the line counts them. The others carry no mark, because a test
    that stopped early does not show what it would have reached.
  - **Before you write a test for a `no-coverage` mutant,** look in `notRunAtBaseline` for one that already covers that code.

### `lethal explain report.json`: what it MEANS (checked)

`explainSchemaVersion: 39`. The top level carries `contract`, `score`, `survivors`, `notMeasured`,
`survivorSelection` and `markIdentityScheme`. Each `survivors` row carries `executionProven`,
`reach` and `markKey`. The top level can also carry `markKeysStale`. Each `survivors` row can
also carry `mark`. Explain writes it when the report records its numbering facts and the survivor's `memberHash`.

A report whose schema version is anything other than 2 or 3, or that holds a value this build
cannot interpret, is REFUSED rather than explained with the unrecognised value dropped.

When the report says coverage was off (its coverage mode is "none"), no coverage was collected, so
a survivor has `attribution: "not-measured"`: coverage not measured, neither covered nor uncovered.
Its `executionProven` is false, and its `reach` is decided only by the mutant's own measured reach.
A report with a survivor that has no attribution under any other mode is refused. If that report was written before the
coverage mode was recorded, the refusal says so: re-run with this LethAL to explain it.

`--top <n>` caps the survivor list:

```bash
lethal explain report.json --top 15
```

The top level carries `survivorSelection` whether or not anything was capped:

```json
"survivorSelection": { "total": 125, "shown": 15, "omitted": 110, "rankedBy": "actionability" }
```

`rankedBy` is `report-order` when no cap was applied and `actionability` when one was. `--top 0` is
refused.

The top level can also carry `gaps` and `noCoverageBlocks`. Both are present exactly when the
report's rows have gap ids, and absent on an older report. A gap block is the innermost branch body
holding a mutant, and one `gaps` entry lists one block with at least one survivor. Each `gaps` row
carries `gapId`, `batchIndex`, `members`, `survived`, `killed`, `noCoverage` and `other`. `members`
lists the block's survivors only; the four counts cover every recorded mutant of the block. Each
`gaps` row can also carry `unobservedBlock`, `artifactId` and `artifactIdAbsent`.
`unobservedBlock` says whether every RECORDED mutant of the block survived. It speaks about the
mutants the run recorded, not ones it never generated, and it is absent where mutants of the block can
have been dropped: on a run narrowed with `--operator`, for a block that `--lines` or `--changed-since` covers only in part, and on a
quarantined run, which stops scheduling mutants mid-run. It is also absent for every gap in a file
the source report lists as hang-refused among its excluded sites (R447): there a loop's own step, or
a site in an open report data item's code or at a bounded item's only bound (R487, R501), was
refused and never generated, so "every recorded mutant survived" would overstate what was measured.
Each gap has
exactly one of `artifactId` (the artifact to verify it against) and `artifactIdAbsent` (why there
is none, with the same values as on a survivor row; a gap is `carried` when any of its members is).
`--top` never shortens `gaps`: every gap is listed, even one none of whose survivors is shown.

`--project <dir>` adds each gap's source (R274):

```
lethal explain report.json --project <dir>
```

Each `gaps` row can also carry `coveringTests` and `reachMeasuredMembers` (R272), on a report that
records testMethods. `coveringTests` lists every test covering one of the gap's survivors, each
with `name`, and where known `file`, `line` (the 1-based line of the method's name),
`reachedMembers` (how many of the gap's survivors that test reached) and `baselineDurationMs` (its
smallest baseline duration from this run's completed baseline batches, so a batch whose baseline
aborted adds nothing: al-runner's own per-test figure, or on bcdev the
per-test call's wall clock, which is mostly call overhead, and a session's first call also pays
the client's startup). `reachMeasuredMembers` is how many survivors had a
measured reach, the denominator of `reachedMembers`. A test discovered at two places (two #if
arms) has `lineAmbiguous` instead of a line. The order is a stated heuristic, not a measurement:
most survivors reached first, then by name. Duration is shown, never used to order (R489). Without
testMethods (an older report) the field is absent, which never means "no covering tests". On a run
whose coverage is object-level or not measured, a gap's list can be the whole suite.

Each `survivors` row can also carry `coveringTestLocations` (R873), given --project and a report that
records testMethods. It holds one entry per `coveringTests` name, in the same order, each with `name`,
and where known `file` and `line`; a test found at two places (one per #if arm) has `lineAmbiguous`
instead of a line. It is file and line only, no source text, and it is copied from the report's
testMethods, so it adds nothing to the report. Without --project the field is absent.

Each `gaps` row can also carry `source`. Given `--project`, it holds `startLine` (the gap's `blockStartLine`),
`lines` (the block's lines, split on LF, with one trailing CR dropped per line) and `marks`, one per
member in `members` order, each `{ mutantCode, startLine, startColumn, endLine, endColumn }`. Lines and
columns start at 1; a column counts UTF-16 code units (a tab is one), and the end is exclusive, so a
site can span lines. Explain first hashes `<dir>` the way the run hashed its source (every .al
file the target build compiles plus app.json without its version field, with the preprocessor symbols the report recorded)
and compares that with the report's sourceSha256. Any difference refuses by name (a
ProjectSourceRefusedError, reason source-mismatch) with nothing on stdout: a CRLF/LF checkout
difference, a changed id, dependency or preprocessor symbol in app.json, or an edit to a test project
nested inside the target all count. A symbol changed in LethAL's config file since the run is not noticed. A report from before R274 has no sourceSha256 and refuses with
reason no-source-hash. The output then holds TARGET SOURCE: do not publish it for a third party's
code.

`--suggest` adds a suggested fix kind per gap (R273), in its own section:

```
lethal explain report.json --suggest
```

The top level can also carry `suggestions`. It is a SUGGESTION, not a measurement, and it sits
outside the measured projection: everything else in the output is the same with or without the
flag. Each kind is derived only from a survivor's measured `reach` and coverage `attribution`.
The kinds:

| reach | attribution | kind |
|---|---|---|
| reached-unnoticed | any | check-the-result: the statement ran under a covering test and every covering test still passed |
| covered-but-unreached | exact, line | cover-the-branch: a test enters the procedure, but the statement did not run in this mutant's runs (or it is unreachable) |
| unreached-and-uncovered | object, all-green | cover-the-statement: it did not run in this mutant's runs, and entry to its procedure was not measured |
| not-decided | any | undecided: the report cannot tell |

A survivor a reader already marked is `reader-marked`. A gap takes its members' kind when they
agree, else `mixed`; it lists every member of the matching `gaps` entry, in the same order. The
section covers the recorded survivors only (on a narrowed run, not the whole block), and no-coverage
blocks are outside it. On a report without gap ids, `--suggest` refuses with nothing on stdout.

`noCoverageBlocks` lists the no-coverage mutants by block. It is a location list, not a verify
input: an entry has no gap id and no counts.

Each `survivors` row can also carry `gapId`, the gap it belongs to.

#### Explain notes (guidance)

`explain` reads that file, and what you name with `--project` and `--events`: no server, no database, no config. It prints JSON on
stdout. On stderr it prints each shown survivor's mark key under that survivor, for a human; the JSON has
the same keys.

Its own `contract` block states the split: **structure is contractual, prose is not.** Field names,
nesting and value domains are stable under `explainSchemaVersion`. Do not parse `meaning` text;
every machine-usable fact is already a field.

The field that decides what a survivor is worth is `executionProven`. It is `true` only for a
coverage match on the mutated procedure (`exact`) or on the mutant's own line (`line`), meaning a test is measured to have
executed it. `false` means coverage does not prove that a test ran the mutated procedure. Then read `reach`:
`reached-unnoticed` means the statement did run, so the survivor is a real lead; with any other value it may be no finding at all.
`reach` adds what the coverage signal and
the mutant run's own guard attestation say together: `covered-but-unreached` is a test that enters
the procedure and never reaches the statement. Where the report measured the mutant's own statement
(`reachGrain: "statement"`), `reach` is decided by that instead: `reached-unnoticed` means the
statement ran under the tests listed in `reachedBy` and every one still passed.

**Bound the output.** The projection of a 473-mutant report is 243 KB, 206 KB of it survivors. Read
`total` before treating `survivors` as the whole set. The `actionability` ranking keeps the rows
carrying the most evidence and is a total order, so the same report and the same cap give the same
rows every time. The cap bounds survivors only; `notMeasured` is never shortened.

### `--progress-out events.ndjson`: following a live run (checked)

`streamSchemaVersion: 1`. Line 1 is a header this sink writes itself, with `ndjsonHeader: true`.
Every later line is an event. Every event carries `seq` and `type`. The `stream-started` event
carries `runId`. The `type` values include `session-finished` and `batch-invalidated`.
Optional fields and new event types are added without a version bump (precedent: R1471's `purpose`,
`discarded` and `resend`): validate a stream against the schema of the same build. On an
al-runner-v3 `serve-request-timed` event, `tests` is an ESTIMATE (every method of each codeunit sent;
excluded tests are not subtracted), never a count of tests run; the optional `rowsAnswered` is the
number of rows the daemon returned (R1488). Beside `discarded`, `firstRefusedEntry` (from 0) and
`testMsBeforeRefusal` say where the answer's first refusal stood and how much test time lay before
it; both are absent when it held none that LethAL keeps its daemon after (R1429). `discarded`:
`after-refusal` means that only a part was thrown away: the entries before that refusal count (when an
earlier refusal made LethAL close the daemon, only the entries up to that one), and
the next request repeats the rest. `kept-refusal-unproven` means that LethAL could not check whether the
daemon was still clean after a refused test: it closed the daemon and asked again on a fresh one (R1604).
On a `baseline` request, `resend` is `hit-refused` or
`hit-no-proof`: it repeats the same lane's request before it, now for the full coverage list (R1537).
The `serve-rows-accounting` event, once per backend session, says where those rows went (`readMutant`, `readConfirm`, `readRepro`, and why the others
were not read); the read counts are reads, not what the store wrote. It comes AFTER `session-finished`
(a reader that stops there misses it), and a session that answered no rows has none. It is not a
complete count of every row al-runner answers: the rows of R937's one-shot echo proxy (about one per
mutant with a one-shot call) are not counted.

#### Stream notes (guidance)

One JSON object per line, flushed as each event arrives, so a killed process still leaves a
readable file. On `al-runner-v3`, a resume that ends before its run was recorded (a refused
`--resume`, for example) removes that file again, or empties it if it was there before, and says so
on stderr with the path: no run would know the file as its own, and inside the test project it would
make the next resume refuse (R1435).

**Every verdict line is PROVISIONAL until `session-finished` appears.** A `batch-invalidated` event
can supersede a verdict already written to the file: a lease loss, or a deploy that turns out
unsound, sends its batch round again. Acting on a `survived` line that a later event retracts means
acting on a fact the run itself no longer stands behind. Four more events can change an earlier verdict:
- `mutant-rechecked` (on by default, `alRunnerV3.recheckWithheldKills`): with a `recovery` field an `error` row (a withheld
  kill) becomes `killed`; without that field the row stays `error`.
- `mutant-shaped-rechecked`: a `survived` row becomes `killed`.
- `degraded-window`: every row whose `mutant-scored` has a `seq` above its `afterSeq` becomes `error`.
- `prune-audit-mismatch`: every row that is still `survived` after tests were pruned for it becomes `error`.

Unknown event types are ignored by design, so a future event type does not break a consumer.

## The hardening loop (guidance)

The loop that turns a survivor into a killed mutant: `lethal run`, `lethal explain`, write a test
that should kill a survivor, `lethal verify`, and repeat until verify exits `0`. Then a fresh
`lethal run` makes the record. LethAL never writes the test; you do.

**What `verify` counts as an edited test** (R1541, R1573): an edit of the test, of any test-app code that it reaches, or of the
`using`, `#define`, `#if` and `#pragma` lines around that code. Some edits make EVERY test new, because LethAL cannot tell which test
feels them. Then use `lethal run`, or raise `--max-new-tests`. They are an edit of:

- an event subscriber, or an install or upgrade codeunit;
- an extension object, an enum, an interface, a control add-in, a permission set or a `dotnet` type;
- any `.al` file, as long as the test app has an object whose header is split by `#if`, or a file that LethAL cannot parse in full;
- any file of the test app that is not `.al`, such as a report layout or a resource file, or app.json's `resourceFolders`;
- app.json's `runtime`, `target`, `features`, `preprocessorSymbols`, `application` or `platform`, or a dependency.

An app outside the dependencies that was installed on the server, updated or removed there does the same.

If you change such a file, publish the test app before you run. When the published test app holds a file that is not in the
folder, `verify` takes every test for new after that run.

**`verify` does not see a new ORDER of the tests in a codeunit** (R1541). It runs chosen tests, not whole codeunits, so it cannot
repeat what an earlier test leaves behind for a later one. If your tests build on each other, use `lethal run` after you move one.

### Writing a test whose failure says what it found (guidance)

When a test fails on BC, the failure message LethAL records (`killingTestFailure`, a baseline
failure) keeps only the FIRST line of the test's `Error()` text, followed by the call stack.
Anything after a line feed is lost. So a test that collects several findings, such as every field
that did not survive an export and an import, should join them on one line (`; ` between items),
not one per line. Otherwise the report says that the test failed but not what it found.
- **Measured on a BC 29 server** (coord PR-67), with an app's real export/import round-trip tests: the list after the first
  line feed was gone.
- **Joined with `; `,** the whole list came back on al-runner v3. The joined form was not re-run on BC.

### From an explain row to a verify command (checked)

The three values verify needs come from one `explain` survivor row: `artifactId`, `batchIndex` and
`mutantCode`. The command, with `<project>` the run's `--project`, `<config>` the run's `--config`
and `<tests-dir>` the test project you edited:

```bash
lethal verify --db <project>/lethal.sqlite --artifact <artifactId> --survivors <batchIndex>/<mutantCode> --tests <tests-dir> --config <config>
```

A filled-in example, for the run shown under Running with `<app-dir>` as `app` and
`<test-app-dir>` as `tests`:

```bash
lethal verify --db app/lethal.sqlite --artifact 0123456789abcdef0123456789abcdef --survivors 0/M0004 --tests tests --config lethal.config.json
```

`--db` is the database the run wrote: the run's own `--db`, or its default. `--config` is the
config the run used, as the run was given it. `--tests` is the run's test project. On Business Central, verify does not check that
the config still names the run's `company` (R1546): in another one a result can change because of the data, not because of your test.

A row with no `artifactId` has `artifactIdAbsent` instead. The values are checked; the meanings
are guidance.

| artifactIdAbsent | what it means for verify |
|---|---|
| `carried` | The verdict was carried from an earlier run, so nothing of it is installed. Run a fresh `lethal run`. |
| `not-recorded` | The report predates artifact ids. Run again. |
| `not-published` | The backend published nothing for that batch. Verify cannot help. |

### From an explain gap to a verify command (checked)

One verify call can prove a whole gap: name the gap id instead of the mutant ids. Take both
`<artifactId>` and `<gapId>` from the same `gaps[]` entry, never the artifact from a survivor row:

```bash
lethal verify --db <project>/lethal.sqlite --artifact <artifactId> --survivors <gapId> --tests <tests-dir> --config <config>
```

A filled-in example, for the same run:

```bash
lethal verify --db app/lethal.sqlite --artifact 0123456789abcdef0123456789abcdef --survivors G0123456789ab --tests tests --config lethal.config.json
```

Verify replaces the gap id by the block's survivors and runs each of them. A gap with no
`artifactId` has `artifactIdAbsent`, with the meanings in the table above.

#### Gap notes (guidance)

An edited or moved block gets a new gap id, so an id from an older `explain` is refused as
`unknown-gap`. Line endings (CRLF against LF) do not change a gap id.

#### Recipe notes (guidance)

Without `--config` verify reads `<project>/lethal.config.json`, which is a different file whenever
the run's config lived elsewhere. Only the LAST batch a run published stays installed on the
server, so a survivor from an earlier batch is refused as `batch-not-installed`.

### Running verify (guidance)

Verify works on `bcdev` only, and the server must have the control app that comes with this LethAL (with an older one a run
still scores but records no test digests, and verify refuses that run as `source-predates-verify`: publish the control app, then run again). It prints one JSON object on stdout and its progress on stderr. The
ids are checked when verify runs, not when the argv is parsed, so a wrong id is exit `6` with a
refusal (`malformed-request` when its form is wrong) rather than a usage error (exit `1`). Each call that runs at least one survivor
publishes the test app once. **The test project IS published, and it stays installed afterwards**:
verify does not put back the one that was there before. A refused or all-skipped call publishes
nothing, except a `too-many-new-tests` refusal whose detail says that the unmutated runs had already run. To put your own test app back, republish it the way you normally do (verify publishes it at its own `app.json` version, so a
normal republish is not refused; for the target app, see [Restoring your app after a run](../README.md#restoring-your-app-after-a-run)).

### Reading a verify result (checked)

`verifySchemaVersion: 10`. Schema: [../schemas/verify-v10.schema.json](../schemas/verify-v10.schema.json).

| field | values |
|---|---|
| `results[].verdict` | `killed`, `survived`, `error`, `skipped` |
| `results[].sourceVerdict` | `survived`, `no-coverage` |
| `newTests[].state` | `stable`, `flaky`, `red`, `flaky-unknown`, `infra-error`, `not-rerun` |
| `newTests[].runs[].outcome` | `pass`, `fail`, `skip`, `timeout`, `deadline-exceeded`, `error`, `not-run` |
| `results[].killedBy` | `assertion`, `runtime-error`, `other` |
| `excludedTests[].reason` | `tests-only`, `exclude-test`, `company-write` |
| `reachFilter.state` | `on`, `off` |
| `reachFilter.reason` | `no-reach-filter`, `coverage-mode-none`, `coverage-mode-procedure`, `coverage-mode-line`, `coverage-mode-al-runner` |

`killedBy` never changes the exit code. Each `results` row can also carry `killedByNewTest`,
`invalidBaseline`, `notRun`, `gapId` and `sameProcedure`.
Every result names its `gapId`, whether the survivor was named directly or through a gap; only a
run whose build predates gap ids leaves it out.

#### Verify result notes (guidance)

`excludedTests` (R759) lists the tests the source run left out of its own suite, from the
`--tests-only` globs and `--exclude-test` names that run recorded in its database, and the tests it left out because they
write the Company table (`company-write`). Verify does not
treat them as new: it does not run them, rerun them, or count them toward `--max-new-tests`. It
takes no `--tests-only` or `--exclude-test` itself. The field is absent when the run left nothing
out, and for a run made before R759 (such a run recorded no narrowing, so a test it left out still
reads as new: run `lethal run` again). It is present on a refusal too, such as `no-tests-to-run`.
A glob the run recorded that now matches no test file stops verify with an error (exit 1).

`survived` means that no test that verify ran killed the mutant. It does not say that a test reached it: read
`sourceVerdict`, the mutant's verdict in the source run. After `no-coverage`, a row can say `survived` because still no test
runs that code.

`testPageRefused.tests` lists the tests that verify did not send because they may open a TestPage. A row's `notRun` names
those that its mutant should have met. A survival beside a `notRun` is `error` (R1561), because such a test could have killed
the mutant; before R1561 it read `survived`. A kill beside one stands.
A new test of this kind counts for every survivor, because verify cannot tell which code it reaches. So while it is new, every
survival is `error`, also for mutants it has nothing to do with. An edit that makes all tests new, such as one of a shared setup
codeunit, does the same with every TestPage test of the suite. There are two ways out: test the code without a TestPage and take
the TestPage test out, or start a new `lethal run`, which records the TestPage test, so that it is no longer new.

`notGreenInSource` (R1560) lists the tests that were not green in the source run and that you did not edit. Verify does not
run them, and stderr names the first five. If such a test passes by now, for example because you repaired the app's data, only a new
`lethal run` can show what it kills. What such a test, or one of `testPageRefused.tests`, means for a `survived` row stands in the row's
`unjudged` (R1583), as in the run report. Without the field there was no such test for the row; in the output of an older
verify it means "not known" when one of the two lists names a test.

A `killed` row with `killedByNewTest: false` was killed by a test that verify takes for unchanged, though the mutant survived
that test in the source run. The kill stands, and the row's `failureNote` says that something else moved (R1562): the data, the
company, or an edit that verify does not see.

When another version of LethAL made the source run, or its version is not known, verify says so on stderr and goes on (R1563).
It takes the survivors, and the tests that cover each one, from that run.

A kill by a runtime error is still a kill, and says only that no assertion caught it.
`killedByNewTest` says whether the killing test is one your edit added. A row's `invalidBaseline`
lists the requested tests that had no fresh green unmutated run (schema v10, PR-650). Verify leaves
those tests out and runs the mutant against the rest; they stay listed in `testsRun` but did not run.
A kill by one of your NEW tests stands (it still has to be `stable`, below). A kill by an old test
is `error`: that test passed against the mutant in the source run, so the kill may come from a
different environment. A survival is `error` too, since a left-out test could have killed it. With
no valid test left, the row is `error` and the mutant never ran. Any row with an `invalidBaseline`
blocks exit `0`: it gives `5`, or `4` when every measured row is `error`. Fix those tests (they must pass unmutated, in a fresh session) and
run verify again. If the test's state is `infra-error`, read both runs before editing it (below).

The results database and the `--progress-out` events record what the run itself saw: for an old-test
kill or a survival that verify turned into `error` here, they still say `killed` or `survived`. The
JSON verify prints is the verdict.

A row is `killed` by a NEW test only when that test's `newTests[].state` is `stable` (R873). If the
test killed the mutant but is `flaky` (or any state but `stable`), the row is `error`: its
`failureNote` names the test and says the kill is not trusted, and `counts.error` counts it, not
`counts.killed`. The exit code stays `5`. Fix the test until it is `stable`, then run verify again.
The `--progress-out` events can still say `killed` for such a kill, because they are written before
the demotion. The JSON verify prints is the verdict.

`infra-error` means at least one of the new test's two unmutated runs failed for infrastructure
reasons (its `runs[].outcome` is `error` or `deadline-exceeded`: the call failed, not the test).
Read both runs' `outcome` and `fresh` before concluding anything about the test: the other run may
still be evidence, for example a fresh `fail`. Then run verify again, and run `lethal doctor` if it
repeats. It blocks exit `0` like every state other than `stable` and `not-rerun`.

`not-rerun` (schema v6, R-427) means the reach filter sent the new test to no survivor, so verify
ran it once, unmutated, and did not rerun it. That one run passed in a fresh session; `runs` holds
just it. Its stability is unknown: it is never `stable`, and a test that is flaky but reaches no
survivor is not caught in this verify. It is caught when a later verify sends it to a survivor,
because then it is rerun. It does not block exit `0`, because it gated no verdict: it is in no
row's `testsRun` and killed nothing.

`sameProcedure` (schema v8, R259) is on every row killed by a new test, and on no other row. It
says what is known about that test (`sameProcedure.test`) against each OTHER survived or no-coverage
mutant of the source run in the same procedure or trigger (the same line span in the manifest).
Verify runs the test once more against each one it has no answer for yet, after the named survivors
and inside the same lease. These extra runs count against `--max-new-tests` with the rest, two per
mutant (the run, and the unmutated rerun a kill needs).
`alsoKills`, the only claim about the test on its own: the test ran first, in a fresh session,
against that mutant, failed, and passed when rerun unmutated. `notKilled`: that mutant survived a
run that included the test, possibly with other tests. `unknown`: no answer
(an error, a timeout, a session that latched or lost its lease, a carried or reader-marked
equivalent mutant, a procedure written on one line, or over the cap; `overCap` counts the last
kind). Read `unknown` as unknown, never as not killed. A long `alsoKills` list suggests the test is
broad rather than aimed at the survivor you named. The field never changes `results` or `counts`.
It does not change the exit code either, with one exception, by design: a probe that latches (a
timeout, or an in-flight call whose outcome is unknown) quarantines the whole call, so verify
exits `3`.

### Verify exit codes (checked)

| code | meaning |
|---|---|
| `0` | Every named survivor was killed, no row has an `invalidBaseline`, and every new test is `stable` or `not-rerun`. Also returned when every survivor skipped, which measured nothing. Skipped rows are left out: some killed and the rest skipped is `0`. |
| `1` | An error, including an argv verify refuses (a missing flag, the `--out` trap). The message is on stderr and there is no JSON. |
| `3` | **Quarantined**, including the test-app outcomes `publish-indeterminate` and `publish-anomalous`. |
| `4` | Every non-skipped survivor is `error`: verify measured nothing that it can answer with. The mutants may have run, for example beside a TestPage test that was not sent (`notRun`). Exception: if the rows are all `error` only because a flaky new killer was demoted (R873), the exit is `5`. |
| `5` | Not every named survivor was killed, or a row has an `invalidBaseline`, or a new test is neither `stable` nor `not-rerun`. |
| `6` | Refused before measuring; `refused.reason` says why. |

When several apply, the first in this order wins. Precedence: `3`, `6`, `4`, `5`, `0`.

#### Verify exit code notes (guidance)

`publish-indeterminate` and `publish-anomalous` leave the container needing a recycle.

### Verify refusals (checked)

The set of reasons is checked; the advice is guidance.

| reason | what to do |
|---|---|
| `malformed-request` | Fix the argv: a 32-character lowercase hex `--artifact` and `<batchIndex>/<mutantCode>` or gap ids. |
| `unknown-artifact` | Pass the run's `--db` and the `artifactId` from explain. |
| `batch-not-installed` | Only the last batch is installed. Run the slice in one batch. |
| `wrong-batch` | Take the artifact and the id from the same explain row. |
| `unknown-mutant` | Re-copy the mutant code from explain. |
| `unknown-gap` | Copy the gap id and its `artifactId` from one explain gap of the run that published this artifact. An edited or moved block gets a new id, and only the run's last batch stays installed. |
| `gap-has-no-survivor` | Every recorded mutant in this block is killed, not measured or no-coverage; there is nothing to verify as a gap. |
| `not-a-survivor` | That mutant was not a survivor. Drop the id. If it is a `known-survivor`, an older LethAL did not measure it in that run: make a new `lethal run`. |
| `carried` | The verdict was carried, so nothing of it is installed. Run a fresh `lethal run`. |
| `source-predates-verify` | Run `lethal run` again: the run predates verify, stopped early, or its source changed while it ran. A gap id against an artifact whose manifest was written before gap ids existed refuses this way too; name its mutants as `<batchIndex>/<mutantCode>` ids instead, or run again. |
| `source-changed` | The target changed since it was instrumented: its AL, `app.json`, the config's `preprocessorSymbols`, or another file it is built with (a layout, translation or resource), or the run cannot say which of those it was built with. Run again. A `.json`, `.sqlite`, `.txt`, `.md` or log file counts only under one of app.json's `resourceFolders` or when the AL names it. Keep a file that changes during a run, such as a console log, outside the project. |
| `test-project-nested` | The `--tests` folder lies inside the target project, contains it, or cannot be resolved (R-260). The target build compiles every `.al` under its folder, so nested tests are part of the installed target app. Move the test project out of the target folder so it sits beside it, update the `--tests` you pass to both `lethal run` and `lethal verify` to that folder (no config field names the test folder), run `lethal run` again, then verify with its artifact id. Since R445 `lethal run` refuses the same layout by name (`test-project-nested`) before it builds anything; `lethal run --dry-run` without `--tests` cannot see it, and lists a nested project's test files as mutants. |
| `covering-test-unmatched` | A covering test was renamed, renumbered or removed. Restore it, or run again. |
| `no-tests-to-run` | Write a test first. |
| `unsupported-config` | Verify runs on `bcdev` only, with no `envTool`. |
| `project-unreadable` | The run's project path does not resolve from here. It is stored as `lethal run` was given it: run verify from the same directory, or run `lethal run` again. |
| `equivalence-marks-unreadable` | Fix `lethal.equivalent.json`. |
| `stale-artifact` | Another run published since. Run again and use the new artifact id. |
| `artifact-files-unusable` | The run's local build files are gone or changed. Run again. |
| `artifact-identity-unavailable` | The server could not say what is installed. Run `lethal doctor`. |
| `test-app-manifest-unreadable` | Fix the test project's `app.json`. |
| `test-app-symbols-unreadable` | Fix the test project's `.alpackages`, or the control app symbol file the config names. |
| `test-app-compile-failed` | Fix the test AL; the detail has the compiler errors. |
| `test-app-version-below-resident` | Raise the test app's version above the installed one. |
| `test-app-publish-failed` | Read the detail. |
| `test-app-resident-unreadable` | The detail names why the read failed (R630): HTTP 401 or 403 is the dev credentials (check them with `lethal doctor`); HTTP 404 is no such app on the server (never published) or a wrong dev-endpoint path; a 5xx is the server; a timeout or a refused connection is the network. |
| `coverage-mode-changed` | The source run was measured under another coverage mode, or before runs recorded one (R354), so its covering tests and verdicts do not apply. Run `lethal run` again under this configuration, then verify with its artifact id. |
| `too-many-new-tests` | The new or edited tests need more extra test runs than the budget, `--max-new-tests` (default 50) x (survivors + 2). With the reach filter off this is the old rule, more new tests than `--max-new-tests`. With it on, verify refuses before the lease when the one unmutated run per new test alone exceeds the budget, and otherwise after those unmutated runs, before any mutant, when the runs left after the filter still do (a second unmutated run per new test sent to a survivor, plus one run per survivor a new test joins); the detail then says the unmutated runs had already run. The detail names the count, the runs with and without the filter, the exact value to pass, what made the tests new (a subscriber, an object, the whole-source fallback, a procedure, a dependency) and up to five changed procedures. Pass `--max-new-tests <n>` to pay for them, or run `lethal run` again so this source is the recorded one. |
| `dependency-unreadable` | A dependency's package on the server could not be read, or did not check out (R385): a Microsoft package in the closure, `System`, or the `LethAL Control` package (which must be the version the running control app reports) was not served or was another app, or an app in the closure (any publisher since R496) has no installed version, two, or one that differs from the package served (an upgrade in progress). The detail names the app and its served and installed versions, and, for a package that was not served, why the read failed (R630): HTTP 401 or 403 is the dev credentials, HTTP 404 no such app on the server or a wrong dev-endpoint path, a 5xx the server. Check the dev credentials with `lethal doctor`, and that every dependency of the test app is installed. |

### Marking an equivalent survivor (checked)

Mark an equivalent survivor in `<project>/lethal.equivalent.json`:

```json
{
  "identityScheme": 51,
  "marks": [
    {
      "key": "...",
      "reason": "...",
      "file": "src/Foo.Codeunit.al",
      "numberingDigest": "3b4c1e0f9a8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d9c8b7a6f5e4d3c2b",
      "fileSingleton": true,
      "memberHash": "9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a0",
      "line": 42,
      "sourceSha256": "1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f"
    }
  ]
}
```

`reason` is required. To mark a survivor:

1. Run `lethal explain report.json` and find the survivor.
2. Copy its whole `mark` object into `marks`, and replace its `reason` with why no test can kill
   the mutant. LethAL refuses the placeholder reason explain prints.
3. Set `identityScheme` to explain's `markIdentityScheme`.
4. If explain printed `markKeysStale`, the report was keyed under another identity scheme than this
   build's, and a mark written from it would be stale on the next run. Re-run under this build
   first, then take the mark from the new report's explain.
5. Keep the mark's `"preprocessorSymbols"` as explain printed it: the report's `buildSymbols`, the
   build's effective set (for example `"preprocessorSymbols": ["CLEAN27"]`). A mark without the
   field means `[]`: it applies only to a build with no symbols. A key names a site within one
   build, so a mark made under other symbols is reported stale and never applied (R214). The
   retired .NET al-runner added `CLEANSCHEMA1` to `CLEANSCHEMA25` to every build, so a mark from
   one of its runs applies to no current build. `al-runner-v3` adds none: a session refuses a v3
   build that predefines one of the symbols LethAL looks for (`CLEAN`, `CLEANSCHEMA`, `CLEANSCHEMA1` to `CLEANSCHEMA40`,
   `BC1` to `BC40`; its `predefined-symbols` contract fact), so a bcdev run and a
   v3 run of the same project have the same effective set. LethAL warns by name
   (`equivalence-marks-build-symbols`) when a mark's set differs.

A mark proves which mutant it names (R443). A key holds no file, and twins (mutants with the same
key apart from the ordinal) are told apart by a run-wide number, so an edit elsewhere, `--only`,
`--lines` or a repaired file header can hand a key to another twin. A later run therefore applies a
mark only:
- by its key, when the run's `numberingDigest` equals the mark's (the same numbering); or
- by its `file`, when the mark says `fileSingleton: true` and this run has no twin of it in that
  file.

In both cases the mark's `memberHash` must also be equal to the mutant's (R1543). It is a hash of the
procedure or trigger around the mutant and of its place, for example the field a trigger belongs to.
So after an edit inside that procedure or trigger, or when the trigger moves to another field, the
mark is refused (`member-changed`): judge the survivor again and replace the old mark with its new
one. A mark without the field is refused too (`no-member-hash`): it was written before R1543. A
survivor in a trigger whose header `#if` splits has no such hash, so explain prints no `mark` for it, and says so on stderr.
CRLF and LF line endings give the same hash. A refusal names the file, the `line` the mark was written at and your old reason.

Any other mark is not applied. The report's `readerMarkedEquivalent` lists it: in `refused` with its reason, in `stale`
(another scheme or other symbols, or no such mutant in this run), in `contradicted` (the mutant was killed, or no test reached it)
or in `notJudged` (the mutant ended as an `error`: nothing was measured, so keep the mark; `why` has the reason). A mark with the key alone (written before R443) is refused
(`no-proof`): re-mark it from a fresh report's explain. Explain prints no `mark` for a report from
before R443, because such a report records no numbering facts.

A marks file without `identityScheme` was written before the field existed and reads as scheme 1,
and a mark made under a scheme other than the one the run keys under is reported stale and never
applied, because a key can name a different mutant after an engine change renumbers its twins
(R325). The current scheme is 51 (R1532). Since R565 (scheme 40) the hang-refused set depends on the source of the
dependency reports the project calls, read from its dependency packages. So `--resume`
carries a verdict, by its key, only when both the source hash and the report's
`dependencySourceSha256` equal the recorded run's, and the app's other files are the same (R1523, R1565).
`markKey` (and a mark's `key`) is this key, built from the survivor's row in `report.json`:

```text
key = <astHash>|<codeunitName>|<procedureName>|<operatorName>|<operatorMajor>
```

Use `triggerName` when `procedureName` is empty. For a row with `identityOrdinal` (a twin after
the first), append `|<identityOrdinal>` as a sixth field; a row without it takes no sixth field.

#### Judgements made on another version of the app (checked)

A mark in `lethal.equivalent.json`, and an accepted survivor in `lethal.accepted.json` (the entry that `lethal run` prints
under a survivor on the changed lines), keep applying after an edit elsewhere in the app. Such an edit can make one wrong,
and LethAL does not check that. The report counts them for each file (R1568), in
`readerMarkedEquivalent.judgedOn` and `acceptList.judgedOn`:

- `entries`: every entry of the file, also those that match nothing in this run;
- `otherVersion`: made on another version of the app than the one this run measured;
- `notKnown`: the entry has no `sourceSha256` (it was written before R1568), or the report has none.

The count changes no verdict, score or exit code, and it does not say that an entry is wrong. The console prints one line
for a file when `otherVersion` or `notKnown` is above 0. `lethal.accepted.json` is read, and so counted, only with `--lines`
or `--changed-since`.

An entry's `sourceSha256` is copied from the ready entry, and you update it only after you have looked at the survivor
again: never change it in bulk to silence the line. It is the report's own `sourceSha256`: a hash over the bytes of every
`.al` file, `app.json` without its version, and the configured preprocessor symbols. So a changed comment, or CRLF on one
machine and LF on another, counts as another version too. So does an entry made under other configured preprocessor symbols:
a project that is measured under two sets always counts the entries of the other set. An edit in a dependency is not seen,
and neither is one in the app's own layouts, translations or resources.

#### Marking notes (guidance)

Some survivors cannot be killed by any test, because the change does not change behaviour. Copy
the mark from `explain` rather than building it by hand. A marked survivor is `skipped`: verify never runs it, and it
is not a measured kill or survival. `equivalenceRisk` alone never skips a survivor. A mark never
changes the score.

`equivalenceRisk` names a kind of place where a survivor is harmless more often than elsewhere. It is
a reason to look, never a proof:

| `equivalenceRisk` | The mutant | Survivors judged harmless | A test can still show it when |
|---|---|---|---|
| `load-fields` | deletes `SetLoadFields` or `AddLoadFields` | all of a small sample | the row is deleted or changed before the missing field is read: with the call that read fails or can fail, so the test must expect the error |
| `lock-table` | deletes `LockTable` | about 80 % | a later `if Codeunit.Run(...)` is in the same transaction: with the lock it stops with an error, so the test must expect the error (measured in a test's own code only) |
| `sort-key` | deletes `SetCurrentKey` | about 85 % | the order decides something (`FindFirst`, `FindLast`, a shown list) and the rows sort differently by the two keys |
| `compared-value` | changes a literal in a comparison | about 35 % | the other side takes one of the values the change is about |

Survivors without an `equivalenceRisk` were judged harmless in about 20 % of cases. The shares come
from one large project, judged by agents that read the code; the first three samples are small (16
to 36 survivors). A deleted `LockTable` can still do harm in production, where two users work at once.
A report from an older LethAL can also say `value-rewrite` or `loop-truncation`: ignore those two, they
were harmless no more often than other survivors.

### Writing the killing test (guidance)

Start from the row's `coveringTests` and the mutated span. Prefer a row with
`executionProven: true` or `reach: "reached-unnoticed"`; any other may be no finding at all. `reach: "covered-but-unreached"`
means a test enters the procedure and never reaches the statement, so it needs a new case rather
than a stronger assertion. The test must pass twice on the unmutated build, or verify reports it
`flaky` or `red` (for `infra-error`, read both runs first: at least one call failed). Verify runs the covering tests the run recorded plus every NEW test: one your edit added, or
an existing test whose own source (its attributes and its procedure) changed since the run
(R-278, R258). A test is also new when anything it runs changed (R371): a test-app procedure or
handler it reaches, the header, globals or triggers of an object it reaches, ANY event-subscriber
codeunit in the test app (every test is then new; [the hardening loop](#the-hardening-loop-guidance) lists the other edits that do that), or a dependency, by the bytes of the package the
server holds (R385: Microsoft ones too, so a rebuild or an upgrade at an unchanged declared version is
seen). Every test also covers `System`, `Application` when the test app declares one, and Test
Runner, which the `LethAL Control` app runs every test through, so a platform or Base App update
makes every test new. Every app in the walk, Microsoft's and partner ones alike (R496: before, only
Microsoft's were checked), must have exactly one installed version, the one the server serves, or
verify refuses `dependency-unreadable` naming it. That includes a partner dependency that is
published but not installed (a staged upgrade): this refusal is intended, since a digest over it
would describe a package no test runs against. This adds about 4.3 s per run and per
verify (14 packages, 68.9 MB, on BC 28.4). A test with a call the walk cannot follow (an interface,
a call on a `Variant`, a run by id) is new after ANY test-app edit. A `RecordRef` insert counts the triggers of every table of the test app. So one shared-helper edit can make
many tests new.

What verify still does NOT see, so it reports the affected tests as OLD (not re-run, no cause) with
no warning:
- an installed app outside the test app's dependencies that was published again at the SAME version with other content, or
  a change of the installed apps that was undone before the run ended. Any other change to such an app (installed, removed,
  another version) makes every test new (R687);
- a dependency without `.al` source that was changed by hand and keeps its build time and package id. One that was built again
  counts as changed (R1582);
- a service-tier binary update with no new `System` package (unmeasured);
- the control app's own changes: its bytes are not hashed, or every control-app upgrade would make
  every test new.

Under `fenced` coverage (bcdev's default) a new test is sent only to the survivors its own
coverage reaches (R-384), read from the unmutated run verify already makes of it, so the filter
costs no extra call. It reaches a survivor when it ran at least one line of the survivor's
procedure, or, for a trigger, of its object. A new test whose coverage cannot be used (its run did
not pass in a fresh session, or reported no coverage) runs against every survivor, and so does a
survivor coverage cannot place (some objects inside `#if`, an unplaceable line, no member name). A survivor in a table's
trigger that no new test reached gets every new test too. A
survivor's own covering tests are never dropped. Any other survivor that no new test reaches and that has
no covering test is sent nothing and stays `survived` (or `error`, when a test was not run because it may open a TestPage), with `testsRun: []` and a `failureNote`
that says so; it still counts toward exit `5`. Every new test still runs once unmutated, and
again after the mutants when it was sent to at least one survivor; one sent to none is not rerun
and reads `not-rerun` (verify schema v6, R-427). The
filter is off under the hub modes (`procedure`, `line`), whose coverage comes from another
session, and under `none`. One stderr line says which:
`[lethal] verify: reach filter on (fenced coverage): ...` with the runs it saved, or
`[lethal] verify: reach filter off (<why>): every new test runs against every survivor.`; a
`verify-reach-fail-closed` warning names each test and survivor that took every new test. Since
schema v5 (R-425) the JSON records it too: `reachFilter` is `{"state": "on"}` or
`{"state": "off", "reason": ...}`, and each planned row carries `reachNarrowed`, true when the filter
left at least one new test out of that survivor's request. The tests left out are
`newTests[].test` minus that row's `testsRun`. A MISSING field is unknown, never off: in a v5
document, a missing `reachFilter` means verify stopped before deciding it (an early refusal), and a
row without `reachNarrowed` is one the filter never decided for (skipped, every test
TestPage-refused, or the session stopped first). A document below v5 cannot say whether the filter
ran, so do not infer it from `testsRun`.

The filter sees only code a new test runs itself, in its own session. A test that fails only
because an EARLIER test in the same call left state behind (SingleInstance globals, committed
data), or because of code run in another session (StartSession, a scheduled task, the job queue),
is not sent to that survivor. A fresh `lethal run` has the same blind spot. Pass
`--no-reach-filter` to send every new test to every survivor, as before R-384. On apps that use
background sessions, the job queue or SingleInstance state (most real apps), prefer
`--no-reach-filter` when a missed kill would matter (R426).

The cap counts extra test runs: two unmutated runs per new test, plus one per survivor a new test
joins, against `--max-new-tests` (default 50) x (survivors + 2). With the reach filter on, a new
test sent to no survivor is not rerun, so it counts one unmutated run, not two (R-427); before the
lease only the one run per new test is checked. Above it verify refuses
`too-many-new-tests` and names the value that would run them. A run recorded by a LethAL with an older
digest scheme is refused once as `source-predates-verify`, and the detail names both schemes
(`scheme v4, this build v5`). An edited test
gets the same unmutated runs as an added one. On bcdev the run records each test's source from the
PUBLISHED test app, the body the server ran (R372), so a test you edited without republishing reads
as new to verify. An env-tool session publishes its own test apps after it takes the lease, so it
reads the test app back after that publish and records the digests from that read (R373). It
records them only when the read-back is installed (exactly one installed version, the one served),
every app it published is installed at the version the server serves, and, when a `publishApps`
file is the test app, the read-back has that file's name, publisher, version and `.al` sources.
Where the run could not read that source or prove it (no dev endpoint, a failed or unproven
read-back, a package without source) it records none and warns `test-digests-unavailable` once,
naming why, and verify refuses that run as `source-predates-verify`. On al-runner-v3 the source on
disk is what runs, and that is what the run records.

**On a BC server, keep the test app package that you published until the run is finished.** `--resume` carries verdicts only
while the same build of the test app is on the server. A new build can count as another test app even when no source changed:
the compiler writes the objects in the order in which the folder lists the files, and saving a file again can change that
order (R1445). The refusal names this; publish the kept package again, or start a fresh run.

An env-tool session's `--resume` finds the run to resume before the lease, against the test app the
server held then. If the test app read back after the publish differs from it or cannot be read,
the session refuses with `TestAppRepublishedError` (code `test-app-republished`) before the first
baseline (R486). The run records the read-back's identity, or none when it could not be read.

**A resume across a server restart carries survivors only, or is refused (R680, PR-456).** On bcdev, each run records the server's
generation (LethAL Control's `serverGeneration`), read once at the start of the session. The server
mints a new generation when its lease row is created, as after a restart that lost an in-memory
database, and on `ForceResetLease`.
- **`--resume` and `--resume-run`** refuse with `ServerGenerationChangedError` (code
  `server-generation-changed`) when the run they would resume recorded another generation, or none.
  A run recorded before R680 has none, so it refuses too. The error names both values; drop the
  flag to run from scratch. Two exceptions. (R969) Each run also records the server's database id,
  which a `force-reset-lease` does not change. When the generation changed but both runs recorded
  the same database id, the database survived, so the resume carries, with the warning
  `resume-across-lease-reset`, and every other resume check still applies.
- **(PR-456) A restart that lost the database.** When the generation AND the database id both changed,
  both runs recorded an id, and both ran on the SAME server (the same resource key), the resume goes on
  in restart mode. Every app check still applies (the test app, its dependencies, the source). Then:
  - Only `survived` rows carry, and only for a batch whose FRESH baseline equals, exactly, the baseline
    the earlier run measured for the same instrumented source: the same tests, outcomes, start WorkDate
    and stored coverage. Any difference re-runs that batch (the warning `resume-across-restart` names
    it, once per batch, with both generations and ids). No saved baseline is reused in this mode.
  - Kills and timeout kills are never carried: they are re-run (with `--kill-ledger`, the earlier killer
    is tried first). `known-survivor`, no-coverage, error, degraded-window and
    lost-batch rows never carry. A mutant a prior run stranded the tier on stays skipped (pass
    `--retry-stranded` to try it).
  - The report then carries the caveat `resumed-across-restart` (and a run that resumes that run keeps
    it): the carried survivors were measured on the earlier database, and equality was checked on the
    unmutated baseline only. A missing database id on either side, or another server, refuses as above.
- **A saved baseline** is reused only from a run on the same generation.
- **The lease** is asked at the generation the session recorded. A server that restarted since
  refuses it (`generation-changed`) before anything is deployed.
- al-runner-v3 has no server and records no generation.

**A run lends its test-app identity to a later session only when it PROVED it (R495).** `--resume`,
`--resume-run` and the reuse of a saved baseline all require the earlier
run to have proven that the test app it recorded is the one it ran. The proof, by backend:
- bcdev with an env-tool hook: the read-back after the hook, as above;
- bcdev without a hook: the served package's own id and version (from the package, never from the
  local `app.json`) has exactly one installed row on the server. A served package that is published
  but not installed, a backend that cannot read installed versions, or no package read at all (no
  dev-endpoint credentials: the source on disk is not what BC runs) proves nothing;
- al-runner-v3: it compiles the test source it hashed, so its identity is proven by construction.

An unproven run records no identity. It still runs and reports normally, and it lends nothing: a
later `--resume` of it is refused by name ("not proven installed"). A session that proved its test app
and then reads a different one at a later batch, or cannot read it at all, stops there with
`TestAppDriftedError` (code `test-app-drifted`), before that batch records anything (no carried
verdict, no error row, no baseline), and its run keeps no identity. On al-runner-v3, once a
test has decided a mutant, the run then ends as `quarantined` with its report (R1432); the batches that passed the check at their end stand (R1435). The same
happens to the run's proof when a stale-test-app refusal's re-read finds another test app. The read
runs at the top of each batch and again before its baseline, so a republish during a batch is
caught at the next one; a change to what is installed that leaves the served package unchanged is
not caught.

**The identity includes the test app's dependencies (R496).** A run's identity is its test-app hash
AND its dependency fingerprint: every app the test app depends on, transitive ones too, hashed by
the package the server holds, each with exactly one installed row at that version. A session lends
to another only when both are equal, so a library the tests depend on that was rebuilt between two
runs (same id and version, other bytes) carries nothing across. On a BC server a dependency without `.al` source is not compared by its
bytes, because BC writes it anew at each download, but by its contents, its build time and the installed app's package id (R1582):
built again counts as changed. If the build time or the id is missing it counts as changed every time; the refusal of `--resume` names it, and so
does the warning when the run itself saw it change (a session with a hook reads it once, so it warns of nothing).
Where the fingerprint is taken:
- bcdev without a hook: under the lease, from the served test-app package's manifest (a package
  without `.al` source is not proven at all since R932, so it gets no fingerprint). If a dependency changed while the session waited for
  the lease, so that its pre-lease digests no longer match, the run keeps neither its identity nor
  its digests and warns `test-digests-unavailable` once; a fresh run then runs unproven, and a
  requested resume refuses with `TestAppRepublishedError`;
- bcdev with a hook: from the read-back after the hook;
- al-runner-v3: from the test project's `app.json` and the `.app` files in its package folder
  (`alRunnerV3.packagesDir`); a Microsoft app that is not there, from al-runner's own cache.

A fingerprint that cannot be taken (a dependency not served, or not installed at the served
version) leaves the run unproven, with a `test-app-dependencies-unproven` or
`test-digests-unavailable` warning naming the app. A resume refused for this reason says "the test
app's dependencies changed (A, now B)" or "it recorded no dependency fingerprint". Not covered: an
installed app outside the dependency closure, a dependency changed during the batches, and the
control app's own bytes (only its version and its dependencies count).

**A served test app with no `.al` source proves nothing about the test bodies the server runs
(R498, R932).** A hook session whose test app has no `.al` source is proven only when the package
read back after the hook is byte for byte the `publishApps` test-app file (same SHA-256), on top of
the usual installed checks. If no `publishApps` file is the test app, there is nothing to compare
with, so the run is unproven. A session without a hook is unproven whenever the served package has
no `.al` source. An unproven run records no identity, so there is no drift check, no snapshot or
verdict reuse, and `--resume` refuses it; it warns `test-app-identity-unproven` (R932). A proven
source-less hook run records its identity and dependency fingerprint, but no test digests (one
`test-digests-unavailable` warning: "carries no AL source"). Byte equality was measured on the
dev-endpoint (`altool`) publish route only. The hook publishes through the env tool's own publish
command; if that command repackages the file, the bytes differ and the run stays unproven. A Windows
BC server serves a rebuilt symbol-only package (no source, fresh entry times, a NUL-padded
`SymbolReference.json`) that never equals the compiled file, so on Windows such a run is always
unproven: build the test app so its `.app` includes its source.

**`--skip-known-survivors` was removed (R1565).** It skipped mutants that an earlier finished run had recorded as survivors. Such a
survivor can be wrong after ANY edit of the app: the mutant itself can send its test into the changed code, also when that test does not
run this code without the mutant. LethAL now refuses the flag by name. What to use instead:
- After an edit of the app: `--changed-since <ref>` measures only the changed lines. It does not look for survivors on other lines, so
  for a new score of the whole app make a full run.
- After an edit of the tests, on al-runner v3: `--changed-tests`.
- To finish a run that stopped: `--resume`. **It refuses after an edit of the app.**

**What a resumed run must match (R1523).** Each run records what it was built and measured with. What `--resume` and `--resume-run` do
when it differs, or is not known:

| Changed since the old run | `--resume`, `--resume-run` |
|---|---|
| The app: AL, `app.json`, a dependency's source, or another file it is built with (a layout, translation, resource, permission file) | Refused, with up to ten of the files that changed (R1565). Undo the edit to keep the verdicts, or start without the flag |
| LethAL's own files, or the client driver | Refused |
| On Business Central: the server or its instance (R1555) | Refused, by the server's generation and database id (R680, R969). When both differ, the server's and the instance's name tell another server from a restart (see above) |
| On Business Central: the BC build, or the version of the LethAL Control app (R1280) | Refused |
| On Business Central: the `company` (R1546; compared letter by letter, upper and lower case too) | Refused |
| The AL compiler (the version it prints), or a file in an assembly probing folder such as `.netpackages` (R1526) | Goes on from scratch, warning `resume-other-build` |
| On al-runner v3: a file in the folder of its .NET helper | Refused |
| `--mutant-timeout-ms` | Only a `timeout-killed` is measured again |

- **A run from before R1523 recorded none of this,** so it cannot be resumed. Finish such a run with the
  LethAL that made it, or start again.
- **Resume a long run from the same LethAL folder, and leave that folder and the app alone until the run ends.** When LethAL finds,
  at the build of a batch, that the AL compiler, the client driver, LethAL itself or a file of the app other than its AL and `app.json` has changed, it warns
  `build-inputs-changed-during-run`. From then on that run takes over nothing from another run, it cannot be resumed (after a change of the
  compiler alone, a resume goes on from scratch), and later runs take over none of its kills, or nothing at all. An edit of the AL or of `app.json` is not built into that run. Made before the last batch is built, it warns
  `source-changed-during-run`; a later one gives no warning.
- **The assembly probing folders are compared by content (R1526),** every file in them and in their subfolders, never by date: the same
  DLL copied again is no change. Files ending in `.log`, `.txt`, `.md`, `.pdb` or `.tmp` and LethAL's own output do not count. If a folder
  cannot be read whole, for example because it holds a link to another folder, the run warns `assembly-folders-not-known`, takes nothing over and lends nothing.
  Name a folder that holds DLLs, not the project folder or a parent of it: there every edit would count as a changed file.
- **Leave those folders, and on al-runner v3 the folder of its .NET helper, alone during a run too.** On al-runner v3 a replaced, new or removed
  file stops the run (`al-runner-v3-input-changed`): the current batch is taken back, and `--resume` goes on once the folder is as it was. On the
  bcdev backend the run goes on and warns `build-inputs-changed-during-run`.
- **Not seen in those folders:** a file replaced and put back within one batch, a change while a run that was killed was in its last batch, and a
  DLL that reads its data from one of the five file types above. On bcdev the tests use the server's own copy of a DLL, which LethAL does not compare.
- **On al-runner v3 the BC builds that BcContainerHelper extracted on this machine count too** (R1536), because .NET calls load DLLs from
  them. LethAL gives al-runner the service folder of the build in `alRunnerV3.bcVersion`, after your own assembly folders. If another build of the same BC major
  is extracted, and yours is not, or lacks a DLL that the other has, or runs on another .NET version, the run warns
  `al-runner-v3-other-bc-build`: a test can then be answered from the wrong build, or run on the wrong .NET. The warning names the ways out. A change of these builds during a run stops it, and after one a resume goes on from scratch.
- **Not compared: the installed .NET, and what al-runner downloaded itself** (R1536). After an update of the installed .NET, do not use
  `--resume`.
- **`--confirm-from`, `confirm-merge` and `--hybrid-from` (experimental) compare less between runs** (R1567, R1528). They refuse after an
  edit of the app, of the tests, or of a layout, translation, resource or permission file. They do not refuse after a replaced .NET DLL, a
  replaced dependency package or another AL compiler: make the al-runner report again first. When a file of the test project
  other than its AL and `app.json` changes during a run, the run warns `test-files-changed-during-run`, and all of them refuse that run.
- **The merged report names the dependency packages that differ** (R1584). A run's report lists the packages that the app and its tests
  need, with their versions (`dependencyPackages`). `confirm-merge` and `hybrid-merge` compare the two lists and print a line for each
  difference; the file holds them in `dependencyPackages.differences`. Nothing is refused, and no verdict changes. Read a verdict that
  depends on such a package with care: it was made with one version and not checked with the other.
  - Microsoft's packages are compared by version only, in one line.
  - For another package at the same version, the AL source is compared, when both packages hold it. A change in a layout, a permission file or
    the manifest alone is not seen. Without source, or when al-runner had several packages of that version with other source, the line
    says that the content could not be compared.
  - "Not known" is not "the same": an older report has no list, and neither has a run that could not prove its test app, or that warned
    `installed-apps-changed-during-run` at its end. The packages are read once, at the start: do not publish a package during a run.
- **Use one LethAL for the al-runner run and the BC run** (R1574). `--confirm-from`, `confirm-merge`, `--hybrid-from` and `hybrid-merge`
  refuse another build (`confirm-lethal-mismatch`), a report from before R1574, and a run during which LethAL's own files changed. The
  message names both builds. Do not update LethAL while a run goes on: at the next build of a batch, `build-inputs-changed-during-run` then
  tells you to stop and start again. Go back to the LethAL that made the al-runner report, or make that report again. The report's `lethal` field
  holds the version, the commit and `sourceSha256`; only `sourceSha256` is compared.
- **A log, a note or a report in the app folder does not count** (R1565): a `.json`, `.jsonl`, `.ndjson`, `.html`, `.sqlite`, `.db`, `.log`, `.txt` or `.md` file, or one without an extension,
  counts only where it can be in the app, that is in a folder of `resourceFolders`, or when the AL or `app.json` names it. `lethal.equivalent.json` and
  the translation file that the compiler writes never count. Nearly every other file that LethAL copies into its build does.
- **A checkout with other line ends is an edit too.** The refusal then says that only the line ends differ.
- **`resume-kills-measured-again`** says at the end how many old kills a resume measured again, and how many were killed again. That
  happens after a change of `--mutant-timeout-ms`, and when a file of the build changed while the resume went on.

**The order of a mutant's tests on BC (R1412).** Every mutant's tests run in one fixed order: the test that covers the least code first, then by
name. Before R1412 the tests that had already killed a mutant in the same procedure ran first (the kill ledger). That order could hide a kill: in one test
codeunit, test A leaves state behind (a value in a single-instance codeunit, for example) and test B fails only on that state. Once B had killed one mutant it
ran before A, passed, and the next mutant was reported `survived`. Measured on BC on a fixture built for it: four of 52 survivors. Nobody has measured how often it
happens in a real app. `--kill-ledger` brings the old order back, with the caveat `kill-ledger-on`. Three things to know:
- **The fixed order is not your CI's order.** CI runs a codeunit's tests as they are declared, so a kill that needs that order can still be missed (R1235).
- **A few mutants can move from killed to survived:** those whose killing test failed only because the old order ran another test before it.
- **The two orders never share verdicts.** A run resumes only with the setting it was started with. `lethal verify` always uses the fixed order on BC.

**`--resume` deploys every batch (R-646c).** No batch is recorded from the resumed run without a
deploy any more: `resume-batch-carried` is no longer emitted. Each batch is deployed, and its
baseline is reused from a saved snapshot when one matches (`resume-baseline-reused`), or run again
when none does. That costs one deploy per fully scored batch per resume (about 40 s on a hosted
server), plus a baseline when no snapshot matches (R643 tracks the cost). The one exception: a batch
whose every mutant stranded the tier in a prior run (R53) has nothing to run and is not deployed.
A stranded mutant is skipped before coverage, so it keeps its skip note even when nothing covers it
now.

**`--resume` re-derives no-coverage (R621).** A stored `no-coverage` is never carried. A mutant this
session's coverage leaves uncovered reads `no-coverage` again; one it covers is run.

**`--resume` checks each survivor's tests (R646).** A survivor ran only against the tests that passed at its
run's baseline, and its row records them. It is carried only when every test covering it in this session is
one it ran against in the resumed run. Otherwise it is run, and the batch warns `resume-tests-not-faced`. A survivor with no
record is run with `resume-survivor-no-record`. A kill is carried when a test covers it now: a test
failed under it, whatever else covers it now. What a reused snapshot does not re-check is the
environment's data (R192): a test that changed colour since that snapshot, with nothing newer on
record, is not detected.

**A resume refuses when a baseline test turned red under verdicts it carries (R1298).** A test that was green in an earlier run and
is red now counted for some verdicts and not for others, so the report would mix two baselines. When a mutant depends on such a
test, the run stops with `resume-baseline-drift-refused` and exit `1`, before it scores anything in that batch. The message names
the tests, the run where each was green, and the number of mutants. Two ways on:
- **Run without the resume flag.** Everything is scored on today's baseline.
- **`--resume-run <id> --accept-baseline-drift`.** The run goes on, and the report has the caveat `resume-baseline-drift` and lists
  the mutants in `resumeBaselineDrift.mutants`. A test in `resumeBaselineDrift.coverageUnknown` has mutants it cannot list. The
  flag needs a resume flag, and the next resume needs it again.

**If no test of a batch is green,** the resume stops with `resume-no-green-baseline-refused` when an earlier run has a kill or a
survivor there, with the flag too: going on would record errors that keep those verdicts from being carried later. The verdicts are
kept. Fix the cause, then resume the run that the message names.

A test that was red and is green now does
not refuse: the survivors it covers run again (R646, above).
- **The cost:** in a run with several batches (`--max-guards-per-batch`), the refusal can come in a late batch. The refused run is never
  resumed, so what it scored itself in earlier batches is scored again. The message gives that number. An `error` it recorded there is not in
  the number: the next resume runs that mutant again too, also when the earlier run had a verdict for it (R1409). That costs time, not a verdict.
- **A reused baseline is not a new grade.** On bcdev a resume can reuse the stored baseline without running the tests, so it does not
  see a test that turned red since. To have the tests checked again, start without the resume flag.

**A resume reuses an old verdict only if no newer run measured a different one (R1409).** "Newer" is any later run in the same results store, finished or not, and also an older run that was still going, for what it
recorded after the run that lends had started (R1557). If one recorded another verdict (a kill, a
survival, a timeout or an error) for the mutant or for a twin of it, the old verdict is not reused. The warning names that run:
the `newer-verdict` reason in `resume-recorded-not-carried`. Two limits:
- **A store with a run resumed before this fix can still hold a stale survivor.** One finished run without the flag settles it.
- **A kill in another results store is not seen.**

**Which run measured a reused row (R1550).** A reused row (`carried: true`, or an older LethAL's `known-survivor`) has `measuredIn`, an object: `runId` is the run that
measured it, and `startedAt` is when that run started. After several reuses it still names the first run. It is absent when that is not known.
`--fail-on-survivors` counts reused survivors, and the section it prints says how many there are and from which runs.
A survivor carried by `--resume` keeps the mark that the old run gave it, and is then in both counts. The resume
does not check it again against its own refused tests.

### After verify (guidance)

A verify `killed` proves the test kills that mutant in the installed build. Make it the record
with a fresh `lethal run`, never with `--resume`, which refuses once the test app has changed (R247).

## The six rules (guidance)

1. **Read `validity` before quoting `mutationScore`.** The number without its caveats is not a
   result.
2. **A survivor is a lead, not a proven test-suite gap.** Some survivors cannot be killed by any
   test. Check `executionProven` before treating one as work.
3. **Verdict lines in the NDJSON stream are provisional until `session-finished`.**
4. **Exit `3` means the run does not vouch for its own verdicts.** Do not report them.
5. **Exit `4` means the run measured nothing.** There is no score and no survivor; read the
   failure notes.
6. **A verify `killed` is proof for the installed build; the record is a fresh `lethal run`,
   never with `--resume`.** `skipped` is not a measured kill or survival: it is a reader's mark,
   listed in `results[].verdict` so the output accounts for every named id.

## What LethAL cannot measure (guidance)

Stated so a consumer does not read an absence as a finding.

- On bcdev, every verdict describes the NON-GUI branch. Tests run with `GuiAllowed=No` and
  `ClientType=ODataV4`, so a handler-less `Confirm` returns its default silently and GUI-guarded
  code takes the non-interactive path. Measured on a real app: 62 of 19,850 mutation sites (0.3%)
  sit lexically inside such a branch.
- On al-runner v3 it is the opposite by default (R895, measured): a test answers `GuiAllowed()` Yes
  and a `Confirm` is raised to its handler. So a mutant behind `GuiAllowed` or a confirm wrapper can
  reach a different verdict on v3 than on bcdev. The console says so in its `GUI EXECUTION (al-runner
  v3)` line.
- **A `killed` on al-runner v3 can be wrong when the killing test uses a page control that BC hides** (R1126, upstream #8333,
  open). BC removes a control whose `ApplicationArea` the company's experience level (Essential, Premium) does not show, and
  a `TestPage` then fails with `The field with ID = ... is not found on the page.` al-runner finds the control, so a test that
  fails on BC is green on v3 and scores mutants. LethAL prints no warning for it.
  - **Who is hit:** tests that open a page with controls in a Premium-only area, for example `Manufacturing`, or in your app's
    own area that only Premium enables, while your company is Essential. In 86 projects these were 87 green tests and 5 kills,
    nearly all in one Microsoft app. A test that sets the areas itself, through `Library - Application Area`, is not hit.
  - **A product can also have an area of its own that stays off until the product is set up** (R1610, measured on BC 28.4). Then BC hides whole page
    parts too, and a `TestPage` fails with `The part with ID = ... was not found on the page.` On such a server the test is red because of the
    setup, not because of the test, the product's code or LethAL. The way out is the product's own setup in the company where the tests run.
  - **How to check a kill:** open its killing test. If it uses a `TestPage`, compare the control's `ApplicationArea` (its own,
    else its group's or page's) with what your company shows.
  - **The way out:** run that test on BC, without a mutant, outside LethAL (your CI or the AL Test Tool), in a company with the
    experience level you support. If it fails with the text above, do not count its kills. Set the areas in the test, then
    run LethAL again.
  - **What does not help:** `--confirm-from` never re-checks a kill, and bcdev refuses a test that may open a `TestPage`.
- `"alRunnerV3": { "noClient": true }` runs v3 without a client, as bcdev's path does (R-907). The
  report then records `executionContexts[].noClient: true` and prints the `NON-GUI EXECUTION` line, and
  `testMethods[].baselineFlagged` marks baseline passes al-runner flagged as resting on an unprobed
  assumption (any assumption, not only this one). Fewer tests run: al-runner refuses calls it has not
  measured without a client (CurrentClientType, `Page.Run` with a record, a request page with a
  handler). On PaymentPractices' header table it then agreed with BC on every kill and every survivor.
  - **It can refuse every test.** The refusal starts "the login: which login events BC raises in a session without a client"
    and says that this is not pinned (upstream #10683, open). On Document
    Output (al-runner edge-c45721d7d, 2026-12-14) the first 10 test codeunits were refused whole, and the run stopped with
    `al-runner-v3-baseline-uniformly-refused`. Then `noClient` cannot be used to compare with bcdev: take it out, and read a
    v3 kill that BC does not give against the `GuiAllowed` branches.
- `"ciSessionKind": "client" | "headless"` (top level, no default; R1168, PR-307) names the session kind your own CI runs
  tests in. `--ci-session-kind client|headless` overrides it (flag, then config, then unset), for a config file you may
  not edit (PR-311).
  - **When it is required:** a run whose final test list holds a session-kind-sensitive test refuses without it, by name
    (`SessionKindUnsetError`). A test is sensitive when it binds `HandlerFunctions`, or, on al-runner-v3, when it may
    open a TestPage or the scan cannot read it.
  - **What the report shows:** it lists those tests in `sessionKindSensitiveTests`, and adds the `session-kind-mismatch`
    caveat when the backend's kind differs from yours. bcdev is headless; v3 is client unless `noClient`.
  - **The limit:** a test that changes only through APP code (an unhandled Confirm) is not seen (R1169).
- **BC on Linux says that it runs on SaaS infrastructure** (the public image `MsDyn365Bc.On.Linux`, measured on BC 28.4,
  2026-12-15; R1444): `Environment Information.IsSaaSInfrastructure()` answers Yes. An app that asks it takes its cloud path
  there, so a test can fail at bcdev's baseline although nothing is wrong with it. al-runner v3 answers No.
- One-shot calls ask al-runner to skip after a timeout when the build supports it (R897): after a test
  is stopped at the limit, the rest of its codeunit is not run, so a hung mutant costs one limit.
- On bcdev, a test that may open a `TestPage` is not run and not scored: LethAL reads the tests first and never sends such a
  one. The report names it.
- On bcdev, a mutant that never terminates is recorded as an unmeasured error, not scored. AL cannot preempt
  a running loop, so on the default path (`--stop-hung-sessions` off) it strands its tier and every
  mutant queued behind it is left unmeasured too. **This is the one limit that costs you a whole
  run rather than one verdict**, so the shapes that can cause it are named below.
- On bcdev, coverage is per procedure, in extension objects too. A trigger has no name in it, so it is placed by its object.
  On al-runner v3 a trigger is placed by the mutant's own line, where coverage has it.


### Which mutants can fail to terminate (guidance)

Six shapes were listed. Four were fixed, by a form that cannot hang or by a refusal, and
one turned out never to be produced (below).
What remains is small and named, so a stranded run is diagnosable rather than mysterious.

**Fixed, and listed so an older report reads correctly:**

- `negate-conditional` at a `repeat` exit condition. `until Rec.Next() <> 0` never ends once the
  recordset is exhausted, which is the ordinary one-row fixture. Ceded to `loop-truncate`
  (`until true`), which runs the body once and cannot hang (R164).
- `empty-block` on a `while` loop's body. A `while` loop's body is what advances its condition, so
  emptying it freezes the loop forever. Ceded to `loop-skip` (`while false`), which runs the body
  zero times (R179).
- `empty-block` on a `repeat` body was listed here as a remaining hazard. It never occurred:
  `empty-block` has never claimed a `repeat` body on this grammar, so no such mutant exists (R244).
  Whether to add one for cursor loops only is R467.
- `flip-boolean-literal` at a loop's whole-condition literal. `until true` and `while false` flipped
  to loops whose condition never ends; both are refused (issue #7 and its follow-up). `until false`
  and `while true` are ceded to `loop-truncate` and `loop-skip`, which emit the same text.
- `flip-boolean-literal` at a literal nested in a loop's condition, under a unary `not`, or in the condition of an `if` inside a
  loop: refused (R239). A literal that is an argument of a call there is still flipped.

**Remaining, accepted and documented rather than fixed:**

- `conditional-boundary` at a `while` condition of the form `<position> > 0`. Mutated to `>= 0` it
  never ends where the value cannot go below zero, which is the `StrPos(S, Find) > 0` scanning
  idiom. **Seven such sites on one real 554-file app.** It is NOT refused, because the identical
  syntax on a decrementing counter terminates and is a good mutant, and telling them apart requires
  reasoning about values rather than syntax (R173).
- `delete-logical-*` and `delete-additive-*` refuse a site in a loop's exit parts, a site that guards
  a call the loop's progress needs, and a deleted operand holding such a call (R855). They do not
  follow a callee: a condition inside `Done()`, read by `until Done()`, is claimed. That is the shape
  of R837, and `negate-conditional` has the same exposure.
- `condition-true` (a default operator since PR-209; `--profile slim` leaves it out) (`if C then T` to `if true then T`, an `if` without `else` only) refuses a site
  whose then-arm holds a `while` or `repeat` that does not step a cursor, writes a name an enclosing loop's exit
  reads (`I -= 1`, `A := 0`, a requeue, a helper reset), restarts or steps back the exit's cursor
  (`R.FindFirst()`, `R.Next(-1)`), or calls back into its own procedure (recursion, also through a chain of
  procedures in the same object, also through a codeunit variable of the object's own type, `Me.Rec(L + 1)`);
  `Codeunit.Run(Codeunit::"Own")` or `Me.Run()` on the object itself; and a cursor step in the condition, inside a
  loop. A condition that is an `and`/`or` with a bare `true` operand (`A and true`) gets no mutant, because
  `delete-logical-*` writes the same bytes. For a then-arm with a `break` or `exit` the older, wider refusal still holds. Not seen: a key field
  written on a cursor record, a loop inside a callee the then-arm calls, an event subscriber in the same object
  that calls back, `Codeunit.Run` of its own codeunit from `OnRun` through another object, and a write that a
  LATER loop reads (`Step := 1; if Backwards then Step := -1; while I < N do I += Step;`), the same exposure the
  default operators have.
- `blank-argument` (a default operator since PR-209; `--profile slim` leaves it out) (a variable argument to its blank) refuses a callee parameter that a `for`, a `while`
  or a `repeat` reads. The one loop it skips is a `for` with a local control variable (a `var` of the procedure
  that holds the loop: not a parameter, not a global, since a helper can write a global) that is neither assigned
  (`I := ...`, `I -= 1`) nor passed to a call (it could be a `var` parameter): its bound is read once. Every `while` and
  `repeat` that reads the value is refused, whatever its exit, a record cursor exit (`until R.Next() = 0`)
  included: such a loop is not a bound, because its body or a helper can restart, reverse or reposition the
  cursor. A read directly, through a copy (`L := Step; while I < N do I += L`), through a global it is stored in that any loop of
  the object reads, through a receiver it is handed to, or through another procedure of the object it is passed
  to (four calls deep); caller progress (`Remaining := Consume(Remaining)`); and a call that leads back to the
  caller (recursion). Name matching cannot see another object, a record field, a setup table, a `var` parameter,
  a text or JSON round trip, a subscriber, or a recursion that leaves the object. What unbounded recursion does
  on BC is not measured (R865): the recursion refusal is one switch, `recursionRule` in `optin-hang.ts`, for
  these two operators only.

**What to do about it.** Nothing, on a first run: the shapes are rare and the report names a
stranded tier rather than reporting a plausible score. If a run does strand, `--resume` continues it
and skips the stranded mutant by default. `--stop-hung-sessions` scores these properly as
`timeout-killed` instead, and it is off by default because it ENDS a session on your server, so do
not turn it on unless you have been asked to.

Full evidence for each is in its record under [`roadmap/`](roadmap/).

## Config (guidance)

`lethal.config.json` sits next to the app by default; `--config` points elsewhere. Every required
field is checked at startup and a missing one is named rather than defaulted. The shape is in the
README's [Quick start](../README.md#quick-start), and for al-runner-v3 in
[Running without a BC server](../README.md#running-without-a-bc-server-the-al-runner-v3-backend). Credentials live in it, so treat it as a secret: do not read it
into a transcript and do not copy it into an issue. To keep the login out of the file, write
`"credentialsEnv": {"username": "<VAR>", "password": "<VAR>"}` in the `bcdev` section (or run
`lethal init --credentials-env <USER_VAR>,<PASS_VAR>`): LethAL reads the two environment variables
when it loads the config. Set them in the shell, not in the file. It is refused beside `username`,
`password`, `env.BC_DEV_USER`, `env.BC_DEV_PASSWORD` or an `envTool` section.

A project that uses `DotNet` types fails every compile with AL0451 and AL0185 unless alc can find
the assemblies. LethAL takes the folders from the config's top-level `assemblyProbingPaths`, else
the project's `.vscode/settings.json` `al.assemblyProbingPaths`, else `./.netpackages` when it
exists, else none. A missing folder, or a path holding `,` or `;`, is refused by name before any
compile. The doctor check `assembly-probing-paths` (with `--project`) prints the list and its
source. On an AL0451 failure the error text names the paths LethAL passed, and, when the missing
assembly is an ASP.NET Core one (Base Application's `Microsoft.AspNetCore.StaticFiles`), the shared
framework folder to add after the BC service folder (R951). On al-runner-v3 the same
folders also reach al-runner's .NET sidecar (al-runner's own assembly-folder option, once per folder).

## Safety (guidance)

- Point LethAL at a **sandbox or dev container only, never a production tenant.** The changed build
  stays published until you republish your own app, and a plain republish is refused as a
  downgrade: the user's build needs a version above the one LethAL prints at the end of the run
  (README, "Restoring your app after a run").
- Your AL is never modified. LethAL copies the project to a scratch directory and mutates
  the copy. It does write its database, `lethal.sqlite`, into the project folder unless `--db` names another file.
- `--stop-hung-sessions` lets LethAL END a BC session on your server. It is off by default and needs
  the user's yes; ask once, up front, and recommend it on a sandbox. The yes can be recorded once
  per server as `"stopHungSessions": true` in the config's `bcdev` section, which turns the stop on
  for every `run` and `verify` with that config (not with an `envTool` section). A mutant that makes a loop
  infinite is ordinary on real code, and without the flag each one costs the mutant budget, a
  quarantine, and a full redeploy-and-baseline on `--resume` (measured 2026-09-02: about ten
  minutes per hang on a hosted sandbox). With it the mutant is stopped and scored `timeout-killed`.
  The flag covers MUTANT runs only. A run with no mutant active (a baseline test, a kill confirm, a
  warm replay) that runs past its budget is stopped either way, with no consent asked, because an
  abandoned one keeps running on the server and blocks its lease until an NST restart (R658). Tell
  the user this once. A stopped baseline test is named in `baselineStopped`; a stopped kill confirm
  is `error` with cause `confirm-stopped`.
- On bcdev a mutant can make BC's suite discovery list no methods for a test codeunit (BC runs the
  codeunit's OnRun while it builds the suite). LethAL then runs that test once with no mutant
  active. If it passes, the codeunit is skipped for this mutant only, the other covering tests still
  run, and a mutant none of them kill is `error` with cause `test-discovery-failed` (R688). If that
  unmutated run does not pass, or BC's answer also carries an identity mismatch, the session stops,
  because then the server or the test app changed, not the mutant.
- A report from a real project carries that project's source code in every mutant's `originalText`
  and `mutatedText`. Do not publish one, and run `bun scripts/redact-campaign-report.ts <report>`
  before committing one anywhere public.

### Recovering a stripped server (guidance)

LethAL refuses a run before it publishes anything when it can see that the target and an installed
app declare the same object, the same field id or name on one table, or the same value ordinal or
name on one enum. For an installed app that does not depend on the target it checks only the new objects and new fields, not
new enum values (R847). The warning `object-clash-unchecked` names what it could not check. If the target is not installed yet, it
checks only LethAL's own ids there, and does not warn about the rest. When BC meets a
clash during the upgrade it can leave the target uninstalled and remove every app that depends on
it. LethAL then stops with `UpgradeNotRestoredError`, or with `UpgradeClashRefusedError` when BC made
no restore attempt. Both point here. This was measured on a BC server with no restart (see
[R845](roadmap/R845.md) and [R709](roadmap/R709.md)):

1. Read the error. After `UpgradeNotRestoredError` BC's text names the clash and lists the apps that
   could not be reinstalled. After `UpgradeClashRefusedError` (a clash with an app that is not a
   dependent) BC's text has NO such list; the error names the dependents LethAL listed before the
   publish instead, and the other app is untouched. After `UpgradeNotRestoredError` the other app depends on the target,
   so BC removed it with the rest.
2. Fix the clash in the target: change or remove the field, value or object. Give the target a
   version above every version BC has seen. The failed build counts, so a plain republish of the
   old number is refused.
3. Publish the target over the dev endpoint, with nothing uninstalled first. BC replaces the
   stranded rows, and the app's data stays.
4. Publish each listed dependent in dependency order (an app before the apps that depend on it), each
   at a version above its stranded row. The same build is refused with "A duplicate package ID is
   detected": rebuild it with a higher version. Measured after a clash with an app that is not a
   dependent: the fixed target at a version above the stranded one, then the dependent at a
   higher version: two publishes, nothing uninstalled. For a chain A, B (depends on A), C (depends
   on B), all stripped: publish A, then B, then C, each at a higher version. Out of order a
   step fails ("Cannot upgrade the extension ... because one or more dependencies could not be
   satisfied") and USES UP its version: C at the second version before B left C's row at that version, so
   the same build was then a duplicate and C needed the third. Go in dependency order, or a failed step costs a
   version. The clean three-publish order was not run as one sequence; it follows from the two measurements above it.
5. Do not fall back to the old build of the target when dependents were involved: BC says "a newer
   version ... was already installed". After a clash with an app that is not a dependent the old
   target does publish, but that restores only the target, and the dependent's same build is then
   refused as a duplicate package id. With no dependents at all the old build publishes and both
   apps stay installed. Either way that is a rollback, not a fix: your change is still not on the
   server.
6. If you unpublished everything first, a dependent's same build publishes again, and the target
   must still be the higher version.

Your own build also needs the version step from [Restoring your app after a
run](../README.md#restoring-your-app-after-a-run). On the LethAL gate servers `bc1`-`bc3` the setup
script does this version step for you, but it does not recover a stripped server ([docs/gates/servers.md](gates/servers.md)).
