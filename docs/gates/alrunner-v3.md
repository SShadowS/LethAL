# itest:alrunner-v3

`LETHAL_ITEST_ALRUNNER_V3=1 bun run itest:alrunner-v3` is the gate of the `al-runner-v3` backend (R586), which
drives the Rust al-runner v3. It needs neither BC nor a lease. Every figure is pre-committed in
`docs/superpowers/specs/2026-10-21-r586-alrunner-v3-precommitment.md` (dcdd1489), with leg X (d) replaced by
`docs/superpowers/specs/2026-10-21-r586-alrunner-v3-precommitment-r5-xd.md` (abe76fa6), and leg C's two clock facts
and X (d)'s baseline by `docs/superpowers/specs/2026-10-21-r586-alrunner-v3-precommitment-r6.md` (c7c505e6).
X (d)'s scratch setup is amended by `docs/superpowers/specs/2026-10-21-r586-alrunner-v3-precommitment-r5a-xd-setup.md`
(f32aa92a), and its Sleeper's Sleep by `docs/superpowers/specs/2026-10-22-r586-alrunner-v3-precommitment-r11-xd-sleep5000.md`
(338af789). The leg compiles that setup with alc before any session starts
(`al-runner-v3-itest-setup-does-not-compile`). A differing verdict, killing test, note set, refusal set or Sleep
index size in any leg is a BLOCK.

**A binary with a `dotnet-sidecar/` beside it is never measured as it is (PR-685, R1017).** al-runner loads that
folder whatever the config says, so the gate's sidecar-free legs and leg ED would run with a sidecar. `current` has one.

**The bare command works on `current` (R1369).** With `LETHAL_ALRUNNER_V3_PATH` unset, and the binary in a build folder
directly under `/work/tools/al-runner-v3` with a `.gated`, the itest makes a plain copy itself before any leg:
- It copies `al-runner` into a fresh temp folder and checks the bytes are equal.
- It sets both variables below in its own process (the processes it starts inherit them; nothing outside the run sees
  them), and prints one line naming the copy and the folder.
- It deletes the folder when the process exits, and on SIGINT or SIGTERM when nothing else handles the signal. During a
  session, LethAL's own graceful stop (R955) handles the signal, and the exit after it deletes the folder. A SIGKILL
  (an OOM kill, say) leaves the folder in the temp directory.

Anything else with a sidecar beside it is refused by name before any leg, and the refusal prints the exact command, with
the folder filled in. That covers a `LETHAL_ALRUNNER_V3_PATH` that names it (a path you set is never replaced), a folder
not directly under the root, and a folder with no `.gated`.

**The route underneath (R1360), for any other build:** gate it through `scripts/al-runner-v3-update.ts` (it runs a plain
copy), or point `LETHAL_ALRUNNER_V3_PATH` at a copy of the binary in a folder without `dotnet-sidecar/` AND set
`LETHAL_ALRUNNER_V3_GATED_FROM` to the build folder it was copied from. A copy has no `.gated` of its own, and copying one is not the route: the itest and every session read the source
folder's `.gated` in place, and only when that folder resolves to a build directly under `/work/tools/al-runner-v3`, the
copy's sha256 equals that folder's `al-runner`, and the `.gated` names it. A folder elsewhere, a different binary, a
`.gated` naming another sha256 or version, a missing folder, or one with no `al-runner` or no `.gated` is refused by name
(`al-runner-v3-ungated-build`), never passed to the gate manifest. The variable applies to every session in the process
(`lethal run` and `doctor` too), so unset it after the run. Two things this route does not change: a record run through
a copy made by hand is still refused (R849; the bare command's own copy of `current` may record), and a session warns that the pinned sidecar is missing (the copy has
none beside it, which is the point), as on the update script's plain copy. By hand, for `current` (what the itest
now does itself):

```bash
d=$(mktemp -d) && cp /work/tools/al-runner-v3/current/al-runner "$d/" &&
  LETHAL_ALRUNNER_V3_PATH="$d/al-runner" LETHAL_ALRUNNER_V3_GATED_FROM=$(readlink -f /work/tools/al-runner-v3/current) \
  LETHAL_ITEST_ALRUNNER_V3=1 bun run itest:alrunner-v3; rm -rf "$d"
```

**The full gate** also sets `LETHAL_ITEST_V3_TABLES=1` (leg T) and `LETHAL_ITEST_V3_CDO=<the partner checkout at 5f2a71d with its pinned
`Test/.alpackages`>` (legs D1, D1c). Without them those legs do not run, and since R913 the PASS line says so: `PASS (PARTIAL, not the full
gate: D1, D1c LETHAL_ITEST_V3_CDO unset; T LETHAL_ITEST_V3_TABLES unset)`. A receipt with that note is not the full gate.
The leg-by-leg tables live in those pre-commitments and are asserted by the itest, not restated here.

The legs:

- R1581, legs SC and EM name BC 28.4.53241.56646, and the other legs do not. Both call .NET. Since edge-aebcadde0,
  al-runner takes the .NET version of a run from `Microsoft.Dynamics.Nav.Server.runtimeconfig.json` of the very BC build the
  run names, and refuses every .NET call without it. Microsoft has withdrawn the sandbox legs' build (28.0.46665.47126, HTTP
  404), so its file cannot be had. Both legs put the file of 28.4.53241.56646 into caches of their own before a daemon starts,
  from our copy in `/coord/cache/bc-service-files/` (its README.md has url, size, sha256 and date), checked by sha256
  (`al-runner-v3-service-file.ts`). The file missing or with another sha256: both read `unmeasurable`, by name.
  - Limit: the Microsoft packages of both legs stay 28.0; only the named build and its service file are 28.4.
  - The update script runs both legs from the commit `current` was last gated on. Their files are in `V3_GATE_INPUT_FILES`
    since R1577, so after a change to them the script first gates `current` again by itself. `--regate <merge>` does the
    same at once.
  - A carried EM record (R1371) does not read the file again: its sha256 is part of EM's hashed code.
- R1577, `current` moves only when legs SC and EM matched too. Both run on the candidate, with its own sidecar, after the
  gate's legs and before anything of the build is written.
  - SC must read `matches`, and so must both EM keys. A reading that is missing, not run or `unmeasurable` makes the build
    `held`: no `.gated`, no row, `current` stays. `diverged` on SC passes only when `current`'s own record reads `diverged`.
  - The way out of such a hold is a change on master, then a rejudge. There is no switch. When a leg only could not run (no
    network for the sidecar build, a timeout), gate `current` at a newer master commit (`--regate`), then rejudge. The block then says `COULD NOT RUN`, with why.
  - A build that a leg or a known pair (R1484) holds still gets both readings. A `gate-fail` or `infra-fail` runs neither.
  - A re-gate of `current` is never held by them: there is no build to stay on. It says so loudly.
- R1577, the script's output ends with one block, `MUST READ`, in every mode that can move or re-gate `current`. Its first
  line says whether there is something to read, and `!!` marks each such line:
  - al-runner's own `warning:` lines that the last gate log of `current` does not have, in full. They are listed; they do
    not hold a build.
  - Legs SC and EM, key by key, beside what `current`'s record says. A key of EM that was carried and not measured in this run (R1371) says so, with the time of the record it came from. That record can itself
    have carried it.
  - Fields of `current`'s record that the new record lacks, and facts that read `matches` there and do not now.
  - How many other log lines differ, and where they are (`log-differences.txt`, beside the kept gate log). Times, durations,
    ids, folders, build names and the values drawn from a seed are masked; counts are not, but for those on the two timing
    lines of a leg.
  - R1602, the family sweep's loud lines: a cell equal to BC on `current` that differs on the candidate (`REGRESSION`), one
    that `current` refused and the candidate answers, not as BC does (`ANSWERED WRONGLY`), and a sweep that did not run. None
    of them holds a build. R1602 says how to tell a wrong answer from a difference of form.
  - No log of `current`'s own binary to compare with: the block says so by name.
  - A gate that did not end in a pass, a pass that did not move `current` because it is in use, a failed download, a track
    that threw. A run that was killed prints no block at all: a missing block is itself a fault.
- PR-680 (R1327 step 3 prerequisite), leg EM: run by the update script after leg SC (never on a refresh
  or a private gate; since R1577 it can hold a candidate, see above) as `timeout <ECHO_MODE_TIMEOUT_S> bun scripts/al-runner-v3-echo-mode-facts.ts
  --bin <binary> --out <file> --assembly-dir <dir> ... --probe-assembly <name> --probe-type <type>`, on the build WITH its
  .NET sidecar beside it. It measures the large partner project's shape only: a daemon started with `--dotnet-sidecar <the build's own sidecar
  dll>` and one `--dotnet-assembly-dir` per folder of the gate's echo-mode entry (`<gate root>/echo-mode.config.json`:
  `assemblyDirs` and `probeType`; the repo names no path). With no entry, or an empty one, both keys read `unmeasurable`,
  no daemon is started and nothing is recorded.
  - R1371: such a pass is not a full pass, and it says so. A leg EM that measured nothing (skipped, refused, failed, or
    no key matched) writes `echoModeStatus` into `.gated`, a line `<tag>: EM: <why>: not a full pass`, `; EM: <why>` on
    the pass line, and `; EM: <why> on <tag>` on the script's final line.
  - R1371 carry: a re-gate whose record already holds EM keys measured under the same inputs (binary sha256, sidecar
    sha256, config file sha256, the realpath'd folders' sha, the folders' contents as leg EM fingerprints them (hash and
    file count), and `echoDropCodeSha`, the sha of EM's own code) copies those keys and logs `leg EM carried from the
    record gated at ...`; no daemon starts. Any input that differs, or is missing, runs leg EM again (about 30 min).
    `echoDropCodeSha` hashes `EM_CODE_FILES` (in the update script) in both the gate worktree and the update script's
    own checkout, with the fact list from both. A test pins that every repo import of every listed file is listed too,
    or exempted by name with a reason. `al-runner-v3-backend.ts` is listed (its row decoder shapes what EM reads; a
    stale carry would be silent). Its cost: that file changes most days, so a regate after any change to it runs leg EM
    again, about 30 min. A new binary runs EM anyway.
  - Making the entry on a fresh gate root: write `<gate root>/echo-mode.config.json` as
    `{"assemblyDirs": ["<folder>"], "probeType": {"assembly": "Newtonsoft.Json", "type": "Newtonsoft.Json.Linq.JObject"}}`.
    `<folder>` is the absolute path of a folder holding the BC service tier's .NET assemblies (`Newtonsoft.Json.dll`
    among them). On server1 it is the folder the large partner project's run configs name in `assemblyProbingPaths`, and PR-680's smoke
    measured both keys `matches` with it (2026-12-06, edge-2dc353892). The type must be top-level, with a public no-arg
    constructor (`parseEchoModeConfig` refuses anything else).

  Its readers are PR-442's own AL, renamed mechanically (ids and the name
  prefix only, pinned by a test), plus one pinned addition: `A_Reader1` reads the selector, round-trips its own resource
  through `System.AppContext` and resolves the probe type from the folders, reporting `dn=` and `asm=`. It measures whether
  every entry's selector reads its own resource, and whether any of PR-442's other channels carries:
  `echo-drop:sidecar+timeout-stop` (no stop groups) and `echo-drop:sidecar+stop` (PR-256's stop groups). Since PR-865
  (R1413) the runs without stop groups send `stopAfterTimeout` on every request without echoes, as a session does, and end
  with one request that times out (`echoModeTimeoutBody`): the tests before the timeout must read their own resource with
  the right `resourcesHash`, and every later test must answer al-runner's exact skip text. That key replaced
  `echo-drop:sidecar`; a record that holds only the old key still drops the echoes, without `stopAfterTimeout`. There is no plain kind and no `echo-drop:stop`: al-runner
  starts an embedded .NET helper whenever .NET 8 is reachable (R1351), so a daemon with no sidecar cannot be had, and the
  sets `{}` and `{stop}` never lift. Invented ids 50810-50829; spec `docs/superpowers/specs/2026-12-05-pr680-echo-drop-modes.md`.
  First a warm step: one daemon of a COPY of the binary (in `<root>/warm-bin/`, sha256 checked equal to the real binary's,
  nothing beside it: al-runner loads a `dotnet-sidecar/` beside its binary with no flag, PR-685) with NO sidecar answers one
  `es` request in the probe's own fresh cache (`ALRUNNER_CACHE`), so al-runner builds its embedded helper there; it counts only when its `es` reads its own nonce, its
  `base` (`AppContext.BaseDirectory`) is not the passed sidecar's folder, and an `AlDotNetSidecar.dll` exists under
  `<cache>/dotnet-sidecar/`. Then 12 fresh daemons (replay x mode x run). Each answers the backend's real warm-up request
  (built by `encodeGroups`), then `ECHO_MODE_REQUESTS` (600) requests: N's plan (no echo, ECHOED, no echo) or P's plan (stop,
  stop ECHOED, stop, no stop, stop) first, then the plan repeated, every request with FRESH resource names and judged at
  full strength. One daemon per run, in the production-default cell (`LONG_NO_ECHO_CELL`: login replay off, T-flag),
  sends no echo after its first plan cycle, so the sample holds the long echo-free run production sends once the drop is
  on. The probe's echo codeunit lives in its target app next to the selector, as production's does; the first measured
  request and the first ECHOED request are judged at once (fail fast). Two `es` entries sit first and last of each request, the readers adjacent; each reports its own nonce, its
  `base` (must be the passed sidecar's folder, after realpath), so the PASSED sidecar is proved positively, request by
  request. There is no cwd read: al-runner's policy refuses every AL route to the cwd (Directory, File, Path, Environment,
  AppDomain, Process). Instead the warm cache is `<root>/warm` and each measured daemon k has its OWN cache `<root>/d<k>`,
  seeded before it starts with a copy of the warm build (sha256 checked), and after it closes that folder must hold a
  compile cache entry, `dotnet-sidecar/run/` and the copied build with the same sha256, which shows the cache setting
  reached THAT daemon (a miss or failed copy reads that daemon's key unmeasurable, with the folder's listing as evidence).
  Stated limit: production shares one cache across a session's daemons; the probe gives each its own; the echo question is
  asked inside one daemon (owner ruling 2026-12-05). A helper switch inside a request is not seen (stated limit). A key is written to `echoDropFacts` (`.gated` and the ledger row) only when its output entry has
  `measured: true` and `matches`, with `echoDropSidecarSha`, `echoDropAssemblyDirs` (realpaths in config order; `.gated`
  ONLY, since the committed ledger row keeps no machine path (R886) and carries `echoDropAssemblyDirsSha`, their
  newline-joined sha256, instead; a record with no folder list keeps its echoes), `echoDropAssemblyHash`
  (sha256 of the sorted `folder, relative path, size, mtime` lines; a same-size rewrite that keeps its mtime is not seen),
  `echoDropAssemblyFiles`, `echoDropRequests` and `echoDropPool` (the 12 measured daemons run 4 at a time, each in its own cache,
  because 12 in sequence take about 49 minutes; the pool size is provenance, the consumer does not read it). **Leg EM's
  time:** about 31 min on `current` (edge-2dc353892, 2026-12-05: warm step 12 s, then three pool rounds of 9-11 min), so
  the update gate's PASS takes that much longer; its child's limit, `ECHO_MODE_TIMEOUT_S`, is 5700 s (3x, a safety bound).
  A refresh strips all of them, a re-gate replaces them, and an output
  naming another binary sha256, another sidecar sha256 or another folder list than the gate config's is refused by name.
  `diverged` prints `al-runner-v3-echo-mode-carry: <key>`. The consumer (the backend) drops a request's echoes only for a
  PASSED sidecar whose sha256 (re-hashed at each daemon start) is the record's, with the same folder list and listing hash
  (both computed by the one function the output uses), on a daemon that has served no more than `echoDropRequests`
  requests (later ones keep their echoes, counted `echoKeptDepth`), and only on the key of its exact set; a stop session's
  no-stop request needs both keys. Leg C, the itest legs and every frozen figure do not move. The smoke run on `current`
  still has to record each key's reading, every `es` value, the cache listing and the run time, and set `ECHO_MODE_TIMEOUT_S`.
- R790/R798: the speculative baseline (the baseline's one-shot calls run while alc proves the batch) is OFF by default and opt-in (`LETHAL_V3_SPECULATE_BASELINE=1`). No leg sets it, so every figure below is the sequential path's; the measured wash is in `docs/roadmap/R790.md`.
- R762: a normal SESSION may replay a cached, fully passing probe (`.probe-cache-<digest>.json` beside `.gated`),
  keyed by the binary sha256, LethAL's probe code, bcVersion, the packages folder, alc, the cache dir and the `.gated`
  commit. This gate never does: it sets `LETHAL_V3_FRESH_PROBE=1` for every session it starts, and leg C calls
  `runV3ContractProbe` directly, so the figures below are always measured fresh. The update gate runs this gate.
- C: the contract probe, 63 facts (`runV3ContractProbe`, `V3_LEG_C_FACTS`; the last two are `stale-buffer-served`, R1201, and
  `dotnet-refusal-parses`, R1585, in the history entries of 2026-12-31): 9 defect, 18 contract,
  3 warn (`serve-keep-reasons`, since R1461 `refusal-cause-parses`, below, and `dotnet-refusal-parses`) and 8 capability (r9, below; capability since PR-114a), plus the carry fact `batch-sequential-carry`
  (PR-340), `stop-groups` (PR-342), since PR-442 the 14 `entry-no-cross-*` facts and, since PR-452,
  `stop-groups-earlier-killer` (PR-256 amendments 6-7, invented ids 50790-50792): one fresh daemon, `testIsolation`
  test, three requests over a codeunit whose GLOBAL `TestPage` its first test leaves open. It reads `matches` only when
  the second test fails "The TestPage is already open." in the plain request, is skipped with the stop text naming the
  first in a stop-grouped one, and passes alone. Gate-only and not a precondition of `alRunnerV3.stopGroups`: a
  `diverged` never fails the gate and prints `al-runner-v3-stop-groups-earlier-killer-moved`; `unmeasurable` is an
  `infra-fail`; the reading rides in `batchFacts`. Since R1390 also `tail-cut-keeps-rows` (spec
  `docs/superpowers/specs/2026-12-13-pr750-tail-cut-changes-no-earlier-row.md`, invented ids 50830-50831): LethAL leaves
  out the tests after the last covering one, and this fact checks that the kept rows stay as they were. It sends six
  requests, each to its own fresh daemon with a mutant daemon's environment: one uncut, four tail cuts, and one cut in the middle that is only reported. It
  reads `matches` only when every kept test's row equals its uncut row in status and full text, and no left-out test has
  a row. **A `diverged` FAILS the gate,** unlike the two facts above: LethAL could give wrong verdicts on such a build.
  Gate-only and not in `batchFacts`. **A `matches` can prove little:** when the uncut rows are not pass, pass, fail, refused,
  fail, or the refused test did not run its first statement, or the middle cut no longer moves the second and third test,
  the fixture cannot show a broken cut. Leg C then still passes and prints
  `al-runner-v3-tail-cut-fact-weak: tail-cut-keeps-rows: fixture no longer exercises the prefix rule`: file it before that
  build becomes `current`. The fact's own line also says whether a left-out test still ran. Since [[R1427]], [[R1431]] and [[R1434]]
  also the four coverage facts (`V3_COVERAGE_FACTS` in `al-runner-v3-coverage-facts.ts`, invented ids 50840-50934).
  LethAL picks a trigger mutant's covering tests by these lines ([[R975]]), so a build that loses one can hide a kill.
  Each trigger sits in its own table, and its test passes only when the trigger ran:
  - `coverage-trigger-routes`: 18 ways into a table trigger (record calls, RecordRef, a table extension, a page, an XMLport,
    an event subscriber, and five that swallow or may swallow an error: TryFunction, `if Codeunit.Run`, `asserterror`). The line must
    stand under that test and no other. Two tests that reach no trigger must each have an entry, with no line in a table;
  - `coverage-onrun-under-first-test`: lines that a test codeunit's own `OnRun` reaches stand under its FIRST test and under no
    later one, when that test is green, red, refused, or stopped at the CPU limit;
  - `coverage-login-under-first-test`: the same for a company-open subscriber, and for a fifth first test, with an empty body (R1434): with login
    code it has an entry, which holds the login's lines;
  - `coverage-empty-test-entry` (R1434): in an app where nothing runs before a test (no login code, no `OnRun`, no `application` in app.json), a green test
    with an empty body has NO entry, be it its codeunit's first or a later one, and a test whose body is only `exit;` has one. LethAL reads a later test's missing entry as "ran nothing" on these grounds.

  In all four the answer's totals must equal the sums of its entries, which is R1434's second proof.

  The red, refused and stopped first tests are pinned for R1431. (LethAL itself does not read a stopped test's coverage before
  that fix.) The facts ask in each way a baseline asks for whole codeunits: one-shot per test codeunit; through a serve daemon, one request per
  codeunit; and through another daemon in one batch that leaves a codeunit out (not for `OnRun`, which LethAL never batches). **A `diverged` FAILS the gate, so an
  al-runner update that loses or moves one of these lines is refused and does not become `current`.** A test
  that did not end as it must reads `unmeasurable` (`infra-fail`), also when a line is lost in the same answer: its trigger is
  then not shown to have run. So read an `infra-fail` of these facts before a re-run. Gate-only and not in `batchFacts`. Not covered: install code (it has no lines), a
  baseline that runs each test alone (`--isolate-tests`, and codeunits that need it), and codeunits that follow a CPU stop in the same batch: LethAL throws such a batch away and asks each of its codeunits again alone.
  Since [[R1537]] the two daemon ways ask for `"coverage": "hit"` (the totals list only the statements that ran), as a baseline
  does; the one-shot call still gives the full list, and both must show the same lines. A build that does not know the word reads `unmeasurable`.
  Since [[R1389]] also
  `serve-keep-clean` (spec `docs/superpowers/specs/2026-12-13-pr749-keep-refusals-measured-at-the-gate.md`, invented ids
  50450-50469): `serve-keep-reasons` compares only the text of a kept refusal, and this fact measures that the refused
  test leaves nothing behind. In a copy of each app, every listed test that was refused in this run first writes state on
  the 14 channels of the entry facts (two tests leave out the language, which changes their text; one whose body never runs
  writes nothing; the fact's line names them). A reader then runs in the next entry and in the next request of the same
  daemon, and must read what a fresh daemon reads. A control request shows that each test did write before its refusal. **An `unclean` FAILS the gate:** a later mutant could get a wrong verdict. If the build
  is already gated, its `.gated` stays and sessions go on using it, so tell the orchestrator at once. `unmeasurable` is an
  `infra-fail`. **It covers only keep rows with a refused test:** on edge-c45721d7d 60 tests, standing for 57 of 146 rows.
  The fact's line gives both numbers for the build it ran on, and lists each test that was not refused as not measured.
  When `serve-keep-reasons` reads `unkept`, the gate still fails, and this fact measures that test three times and prints
  `measured clean: add this wording to row ...` or `not measured clean: ...` with the reason. It is gate-only and not in
  `batchFacts`. When the reading is not a plain `matches`, the raw rows go to `serve-keep-clean.json`: the update script
  keeps it beside `gate.log`, and a run by hand writes it to the temp folder. The 14 entry facts
  (`V3_ENTRY_FACTS`, spec `docs/superpowers/specs/2026-11-25-pr442-entry-no-cross-facts.md`) measure that no state
  crosses the ENTRIES of one serve request, on two mutant-shaped daemons (login replay off and on) over invented ids
  50450-50469. They are gate-only like `stop-groups`: a `diverged` never fails the gate, and leg C prints
  `al-runner-v3-entry-carry: <fact>` (a state crossed) or `al-runner-v3-entry-probe-dead: <fact>` (the probe did not
  measure: wrong rows, or a positive control that reads the default); `unmeasurable` is an `infra-fail`. The readings
  ride in the build's record (`batchFacts`). Since PR-918 also `login-replay` (`LOGIN_REPLAY_FACT_ID`; spec
  `docs/superpowers/specs/2026-11-25-pr443-login-replay-fact.md`, section "PR-918"; code `al-runner-v3-login-replay-fact.ts`;
  invented ids 50830-50869 and a stand-in login `--dep`): twelve fresh daemons (two apps, both isolation modes, OFF, ON and
  ON+CHECK with `ALRUNNER_LOGIN_REPLAY_CHECK=1`), measured with test data OFF by design (a daemon with data, or no stderr,
  is `unmeasurable`). It reads `matches` only when every row equals the pinned row (OFF too, the IsolatedStorage case
  included: a test body's write never reaches a later login, so no OFF row may carry a value), ON's `login start:` and
  ON+CHECK's `login replay check:` counts equal the pins, every `N differ` is 0, and OFF prints no login line. The pins are
  measured on c45721d7d, where a login that writes IsolatedStorage IS imaged and replayed (upstream al-runner #10124,
  86112a1082). Cases: E (the login reads the body file: entry 2 never replays), C and D (the start file and the codeunit are
  in the key), F. A `diverged` never fails the gate: `al-runner-v3-login-replay-absent` (ON prints no `login start:` line:
  a build without the switch) or `al-runner-v3-login-replay-differs`; `unmeasurable` is an `infra-fail`. It rides in
  `batchFacts`, and `loginReplayFor` reads it. Since R1461 also the WARN fact `refusal-cause-parses` (`REFUSAL_CAUSE_FACT`,
  in `V3_WARN_FACTS`; no new daemon: it reads the answer of `tail-cut-keeps-rows`' mid cut): the refusals of B and C there
  must parse with `parseEarlierTestCause` (`al-runner-rows.ts`) to `{A_TakesNumber, number sequence, LETHALTAILCUT}`. That
  parser feeds the report's `notRunCauses` and its banner lines; a build that rewords the head makes those tests read "cause
  not recognised". A `diverged` never fails the gate and changes no outcome: it prints `al-runner-v3-refusal-cause-moved` in
  the log and the receipt `lines` (which `al-runner-v3-update.ts` prints on a pass, hold or fail) and rides in `warnFacts`
  of `.gated`; `unmeasurable` is an `infra-fail`, as for every warn fact. The 8 capability facts
  (`V3_CAPABILITY_FACTS`, spec `docs/superpowers/specs/2026-11-17-pr114a-batching-capability-facts.md`) are what
  baseline batching (PR-114b) will rest on, each one made of 1, 2 or 3 serve requests of LethAL's batch body over its own
  invented app (ids 50700-50779): `batch-no-cross-singleinstance`, `-library-global`, `-row` and `-subscriber` (no state
  crosses test codeunits in one plain request), `batch-onrun-excluded-no-carry` (an excluded OnRun writer carries
  nothing), `batch-onrun-included-duplicates` (an included one reaches later codeunits, which stream a second row),
  `batch-lane-hint-only` (the SingleInstance lane only hints without `strictOrder`) and `batch-lane-strict-reruns`
  (with it, the reader is re-run). Each must read `matches`: anything else is `gate-fail` in leg C
  (`unmeasurable`: `infra-fail`). **In a session a capability fact never refuses;** it only feeds
  `baselineBatchingFor`, which is false on every build (no pin carries `baselineBatching`) and is printed in the
  session details as `baseline batching: allowed | off (<reason>)`. Since r13
  (`docs/superpowers/specs/2026-10-23-r586-alrunner-v3-precommitment-r13-dependency-skip.md`, [[R590]]), the 18th
  contract fact is `dependency-skip-line`: a tests app that declares a dependency no package holds must make v3
  write a stderr line starting `dependency skipped:` that names it. The backend refuses a session on that line
  (`AlRunnerV3DependencySkippedError`), so a build that stops writing it, or writes it only with `--verbose`, reads
  `diverged`: `gate-fail` in leg C, a refused update gate, and a refusal in a session. Since R860 (upstream
  #7139, `docs/superpowers/specs/2026-11-07-r860-missing-dependency-precommitment.md`) the fact reads `matches` on
  EITHER form: the old line above (every pinned build), or, from edge a461e6310, exit 2 with stderr naming the app
  (`error: 1 dependency app(s) were not found and --no-download is set ...`; `serve` answers with the same text in an
  `error` line). On the new form the backend stops the session by name with `AlRunnerV3DependencyMissingError`, which
  says to put the app's `.app` WITH AL SOURCE in `packagesDir` (a symbols-only `.app` may stop the run again); it
  never sends `--allow-missing-dependencies`. The fact calls the backend's own `v3MissingDependencyStop` (exit 2 and
  the header `N dependency app(s) were not found and --no-download is set`, with a line naming the app), so it
  cannot match text a real run would not stop on. Exit 2 without that header or name, exit 1 with it, or exit 0 with
  no line, is `diverged`. Leg C measures the one-shot form only: `serve`'s `error` line is read by the backend and
  covered by unit tests, not by this fact. Since r12
  (`docs/superpowers/specs/2026-10-23-r586-alrunner-v3-precommitment-r12-message-prefix.md`, [[R667]]), the 17th
  contract fact is `message-has-no-type-prefix`: the `message` of a plain `Error()` (`Fails`, on the main call)
  and of an `Assert.AreEqual` failure (codeunit 50661, its own tests app, Microsoft's Library Assert passed as
  `--dep` from `fixtures/sandbox-data-tests/.alpackages`) must be plain fails whose messages start exactly with
  `boom 5` and `Assert.AreEqual failed.` (since [[R675]]; `startsWith`, so an appended call stack is fine). Any
  text before, or in place of, that start reads `diverged` (its `measured` says `prefix "<text>"` or `reworded`):
  `gate-fail` in leg C, and a refusal in a session, by name (`MESSAGE_PREFIX_REASON`): it would turn v3's timeouts
  into errors, close the serve daemon on every refusal and skew the R553 assertion screen. It no longer guards
  verdicts: since R675, K1(a) in `v3RowVerdict`, the v3 serve-keep rule and two defect facts read v3's refusal
  marker `NotRun: out-of-scope:` ANYWHERE in a `pass`/`fail` message (`isV3RefusalText` in `al-runner-rows.ts`),
  so no prefix shape can turn a refusal into a kill. The Assert half is gate-only, as `timeout-is-cpu` is: a session reads
  `Fails` alone (any text before `boom 5` still refuses it). Since r7
  (`docs/superpowers/specs/2026-10-22-r586-alrunner-v3-precommitment-r7-none-selected.md`, 16681485), 8 are
  defect facts (`V3_DEFECT_FACTS` in `al-runner-v3-gate.ts`, `none-selected-exit` included). Since r8
  (`docs/superpowers/specs/2026-10-22-r586-alrunner-v3-precommitment-r8-dependent-notrun.md`, 848371cb), 16 are
  contract facts, `dependent-fail-after-timeout-is-notrun` included. That fact pins v3's own guard against R637's
  false kill. A failure caused by a timed-out sibling's state must come back as v3's not-trusted `notRun` row,
  never as a plain `fail`.
  Since R612 (plan `docs/superpowers/plans/2026-10-22-r612-v3-serve-keep-rule.md`), 1 is a WARN fact
  (`V3_WARN_FACTS`): `serve-keep-reasons` runs one `alrunner serve` daemon over four codeunits (five tests) and checks each
  row against its entry of `V3_SERVE_SAFE_REFUSALS` (the fact pins four entries: http, commit, cascade, onrun-failed; the
  seven R945 entries are not in it, since it runs without the .NET helper, and a reworded text of theirs only closes), the reasons
  after which the v3 serve rule keeps the daemon. Since R705, http and cascade (cascade only for the message
  `later`) are also accepted as a plain trusted fail (a #5602-fixed build), and `measured` says which. Since [[R1000]]
  (coord R-989) the daemon also runs two codeunits for `cascade-existing-state`, one per kind (seven codeunits, ten
  tests in all; `company-findset` cannot be probed here, since the daemon has no package cache and `Record Company`
  is then "outside the workspace"), each also accepted as a plain pass, and a row
  REFUSED with a text no keep-list entry accepts reads `unkept`, which is gate-fail in leg C: at a serve warm-up such
  a row sends the whole run to one-shot (R786), as edge-847b1fa5a's reworded cascade did to R-984's partner-project run. Every
  row of the request is checked, with or without a message; a request with no row at all, or a daemon that does not
  start, reads `unmeasurable`, now infra-fail. Any other move still only warns. Since R998 and [[R1019]] (coord PR-14)
  the daemon runs sixteen codeunits (eighteen tests) and judges 14 entries, the last three families (R998's RecordRef,
  FieldRef and GetTable texts, and R1019's manual-binding cascade) each by its own case. Since coord PR-18 (lever 1) it
  runs seventeen codeunits and a report (nineteen tests) and judges 15 cases (16 keep-list entries; some entries have
  several cases): a partner project's FormatRegion family has its case;
  its ZipArchive family needs the .NET helper, so it is kept but not judged here. Since [[R1043]] it runs eighteen
  codeunits, a report and a page (twenty tests) and judges 16 cases (17 keep-list entries): the partner project's DataCaptionExpression caption family has its case
  (page 50688, codeunit 50689). no-callee
  left with R705: a fixed build runs nothing in a request that does not compile. In serve-entries, a warm-up whose
  every entry refuses with one identical no-callee text now throws `al-runner-v3-entries-batch-refused`: the safe
  direction, opt-in and rare.
  Since R808 the probe runs five codeunits (six tests): a public-host http test (`Codeunit50674.HttpGetPublic`) must
  match the `http` refusal (no plain-fail fallback), and `http` also takes today's wording (alpha.7, alpha.12). A build
  whose pin has `serveKeepMoved` (edge 8078bcf49, alpha.6, alpha.7, alpha.12) must give `commit` as a plain pass and NO
  row for the test method `Codeunit50673.Never` (alpha.7 gives a `Codeunit<n>.OnRun` fail row, alpha.12 no row at all;
  since #5859 a raising OnRun gives no row, as BC's Test Runner app does); any other reading of those two is `diverged`.
  A build with no such field is judged as before. A candidate with no pin reads `diverged` on this fact, which is expected.
  It must read `matches` on alpha.2 and alpha.5 and, since R808, on the builds with that pin field, but any other reading (`diverged`, `unmeasurable`) only prints
  `al-runner-v3-serve-keep-reason-moved` in the log and the receipt `lines`: it is never a `gate-fail` or a `held`,
  because a moved reason only makes the daemon close (slower, never wrong). It is gate-only, as `timeout-is-cpu`
  is: the receipt's `warnFacts` carries the reading, the update script copies it into `.gated`, and a session
  shows that reading (`unmeasurable` when `.gated` predates R612), never a `matches` it did not see.
  Since r9 (`docs/superpowers/specs/2026-10-22-r586-alrunner-v3-precommitment-r9-bc-readings.md`, 4995b8f6, R639),
  two texts measured on bc1 (`docs/measurements/r639/`) are pinned byte for byte, `BC_HTTP_INTERNAL_TEXT` and
  `BC_END_OF_TEST_TEXT`, and `r639-bc-readings.test.ts` binds them to that file. R705 adds `BC_HTTP_HUB_TEXT`:
  - `refusal-row-shape` (#5608) is a DEFECT fact (9 in all). `gone` is exactly the test runner HUB's reading
    (`BC_HTTP_HUB_TEXT`, "...the connecting endpoint violates security requirements...", code `HttpRequest:Security`;
    owner ruling 2026-10-24, R712, measured by R706 in `docs/measurements/r706/`). BC's web-service-path text
    (`BC_HTTP_INTERNAL_TEXT`, "...blocked by the runtime...") is not the oracle. A plain fail with
    any other text, that one included, reads `unlike-bc`: `gate-fail` in leg C ("#5700"), a refusal by name in a normal session, and
    only a warning (`al-runner-v3-defect-unlike-bc`) in the update gate's own candidate legs, printed in every
    leg's receipt lines that ran under it.
  - The refusal row shape is now probed by the contract fact `refusal-row-shape-public` (codeunit 50654,
    `http://example.com/x`, refused by host string with no network), and `refusal-cascade` reads that call.
  - `commit-under-test-isolation` is `gone` only for a row that is not a pass/fail row that holds v3's refusal
    marker (R675).
  - `duplicate-key-insert-raises` (50655, `TestPermissions = Disabled`) is `gone` only for bc1's end-of-test text.
    v3's #5623 refusal reads `refused`: `held` in leg C (on a contract or warn fact it is `gate-fail`), a warning
    in a session, and never counted as gone.
  - In every session, a row whose message holds `NotRun: out-of-scope:` anywhere (R675) but has no `notRun`
    scores `error` (`runner-test-error`), never a kill, survive or pass (K1(a)).
- S1: `fixtures/sandbox-app`, one-shot, per mutant equal to `bcdev.baseline.json` (`itest:bcdev`'s table).
- S1E (R761; pre-commitment `docs/superpowers/specs/2026-10-25-r761-serve-default-precommitment.md`, master a86927e1):
  - What it runs: S1's project and assertions under `transport: "serve-entries"`, per mutant equal to
    `bcdev.baseline.json` (3 / 17 / 6 over 26 since PR-209; 3 / 14 / 5 over 22 since R855; was 3 / 12 / 4 over 19).
  - Serve counters, equal to R-653 E1's: pairRequests 3, liveRequests 3, boundChecks 5, warmups 1, entriesSent 44,
    echo mismatches 0. Warning set `[]`.
  - It is in `V3_GATE_LEGS`, so `current` cannot move to a build whose serve path breaks the default.
  - On a build with no serve path (alpha.2) it reads "not applicable", as N1E does.
- ED (PR-679, R1327 step 2; pre-commitment `docs/superpowers/specs/2026-12-05-pr679-echo-drop.md`):
  - What it runs: S1E's session again with the per-group echo entries dropped. The backend's `echoDropRecord` seam
    forces condition 1 (the build's record), so every candidate measures the drop; every group is then judged by its
    entries' `resourcesHash`. It also sets `noEmbeddedHelper` (PR-688, R1351): sandbox-app makes no .NET call, so ED
    still measures the drop's own path, while no production session drops an echo (al-runner builds and starts its
    embedded .NET helper whenever .NET 8 is reachable, and no fact measured the drop with it).
  - Judged against S1E from the same run: per mutant equal (verdict, killingTest, text), 3 / 17 / 6 over 26; no group
    echo sent; `entriesSent` exactly S1E's less S1E's group echoes; `resourcesHashMismatches`, `hashlessNotRun`, the three
    fallbacks (cut, batch, kept), the four kept-on-an-unmeasured-path counters, `echoKeptExpected` and `discardedRequests`
    (PR-884, R1429), and `echoMismatches` all 0; pairs, live, bound checks, warm-ups and the pair-batch counters equal to S1E's. Warning set `[]`.
  - Every other leg runs `echoDrop: "off"`, so no frozen figure depends on the record of the build being gated.
    `entries-resources-hash-mismatch` is pre-committed at 0 on every leg. From PR-885 (R1430) on it also judges the groups
    that carry their echo, and `echoOnlyOldBuild` (groups judged by their echo alone, as a build without hashes) is 0 on every leg.
  - It is in `V3_GATE_LEGS`. Only a pass with ED `pass` and the receipt's `edMeasured: true` (set after ED's last
    check) writes `echoDropFacts: {"echo-drop-leg": "matches"}` into `.gated` and the ledger row; without it no
    session drops an echo. A refresh strips it, and a re-gate replaces it.
  - When S1E reads "not applicable", so does ED, and it writes no fact.
- N1S (R763; pre-commitment `docs/superpowers/specs/2026-10-25-r763-n1s-precommitment.md`, master b965aa13):
  - What it runs: N1's names fixture with the `Dot.Step` test cut (a scratch copy; the leg fails closed unless exactly
    one test is cut), first one-shot, then serve-entries. The two are compared per mutant: 44 / 0 / 4 over 48 each (R855; was 33 / 0 / 3 over 36).
  - Serve counters: pairRequests 33, liveRequests 33, boundChecks 35, warmups 1, entriesSent 200, echo mismatches 0.
    Warning set `[]`.
  - It proves the method-name shape `V3_SERVE_PROVEN_NAME_SHAPES.method` allows: letters, digits, `_`, space, `-`,
    `(`, `)`, `/`, `&`, `å`, `æ`, in the positions N1S ran them: a letter or digit first, spaces single and inner.
    The dot stays out (#5798, N1E).
  - It is in `V3_GATE_LEGS`. On a build with no serve path (alpha.2) it reads "not applicable".
- ISO (R857): does `runSelectedOnly` really run a test alone? One daemon, and a codeunit with a writer and a reader, `ISO_PROBE_AL`, added to a scratch copy of `fixtures/sandbox-order-tests` (a fixture file would move R-307's golden list).
  - A whole-codeunit entry must show the writer's date reach the reader: that control proves the probe can see a leak. Then each test as its own entry, with `runSelectedOnly`: the reader must not see it.
  - A build that accepted the field and ignored it would still give one row per entry, so `--isolate-tests` would read clean: this leg is what catches that. Any other reading is `gate-fail`.
  - It is a default leg, and in `V3_GATE_LEGS` since R1577. On a build with no serve path it reads "not applicable".
- DBM (PR-114a; pre-commitment `docs/superpowers/specs/2026-11-17-pr114a-batching-capability-facts.md`):
  - What it runs: `fixtures/sandbox-optin` and `-tests` (4 test codeunits, no OnRun) twice under serve-entries, once
    with `daemonBaseline` and once with the one-shot baseline. No fixture file is edited (R-307's golden list).
  - Asserts: per mutant the two sessions agree (verdict, `killingTest`, note), a self-relative check with no new
    frozen baseline file; the daemon baseline is not dropped; `requests === codeunits` (4); the sample count equals
    `baselineSampleIds(4).length`; `judgeDaemonBaseline("DBM", ...)` names every skip.
  - PR-119: the daemon session's memory reader is fixed (1 GiB used of 32 GiB, as in DBI), and so is the sample size it
    admits on (`sampleRss`, 1 GiB). The session sets `concurrentSamples` to true itself. So the admission of a
    concurrent cross-check sample is the same on every host and every build, and the leg asserts `samplesOverlapped >= 1` (samples at
    index 1 and 3; codeunit 2 always needs a request of its own). `DBM_FIGURES` and `GATE_WARNINGS` do not change.
  - Batching is off, so these are today's counts. PR-114b turns batching on for this leg (batch size 2): requests 4 -> 2.
  - Warning sets (`GATE_WARNINGS`, keys `dbm-daemon` and `dbm-oneshot`, one per session), observed: daemon `al-runner-v3-memory-guard` and `al-runner-v3-serve-flagged-unknown`; one-shot `[]`.
    Selector ids 77249/77248/77247 lie inside the target's id range (outside it alc rejects the app and all mutants read `error`).
    First live reading: 15 killed / 3 survived / 104 no-coverage over 122, identical in both sessions; daemon baseline 4 requests for 4 codeunits, 2 sampled.
  - It is a default leg, and in `V3_GATE_LEGS` since R1577, as DB and DBI are.
  - **A third session, `dbm-fresh` (R1606), pre-committed 2027-01-01, before its first run:** the daemon session with
    `LETHAL_V3_FRESH_SERVE_SAMPLES` on. Per mutant equal to the daemon session, texts included. Of the 2 samples, 1 is compiled
    again and the other has a second run only; the daemon baseline is not dropped. Which of the two is compiled again follows from a hash
    of the input, so it is printed and not pinned. Warning set: that of `dbm-daemon` (predicted).
- DBI-W (PR-707, R1190; pre-commitment `docs/superpowers/specs/2026-11-25-pr434-per-test-baseline-spread.md` r3,
  outcome 3): two sessions inside leg DBI, run after DBI passes.
  - What it runs: `fixtures/sandbox-optin` and `-tests` (4 test codeunits of one test each, so 4 codeunit groups;
    DBI's `sandbox-tests` has one, which never reaches a second daemon) under `--isolate-tests` with the daemon
    baseline, at `workers` 1 and at `workers` 2. At workers 2 the per-test baseline fill is spread over lane 0's and
    lane 1's daemons, and every daemon reads lane 0's tree. The lane gates' memory is fixed (1 GiB used of 32 GiB, a
    64 GiB declared peak), so lane 1 is admitted on every host.
  - Asserts, self-relative as DBM: per mutant the two sessions agree. Neither drops its daemon baseline. The fill was
    answered by 1 daemon, then by 2 (`perTestDaemons` counts the daemons that answered). At workers 1: 4 per-test
    requests and at least one served answer.
  - Also asserted: `perTestRequests`, `sampledPerTest`, every skip list and `sampledSkipped` agree. `compared` less
    `laneSampleCompares` agrees, and so does `served` plus `laneSampleCompares` (a lane sample is answered by its
    fresh process).
  - Warning sets (`GATE_WARNINGS`, keys `dbiw-1` and `dbiw-2`): dbm-daemon's plus `al-runner-v3-isolate-tests`, and
    at workers 2 also `al-runner-v3-lanes-started`. Pre-committed, not yet observed live.
- O1 (R784; pre-commitment `docs/superpowers/specs/2026-10-25-r784-order-probe-leg-precommitment.md`, master 6aa7700c):
  - What it runs: ONE `al-runner serve` daemon takes five requests, each entry one codeunit of
    `fixtures/sandbox-order-tests` (Writer sets, Reader reports): `[R]`, `[W,R]`, `[R,W]`, `[W1,R1,W2,R2,R3]`, then a
    new `[R]`. Kinds (7): WorkDate, GlobalLanguage, uncommitted rows, a SingleInstance codeunit in the test app and
    one in the dependency app (`fixtures/sandbox-order`), NumberSequence, IsolatedStorage. Writer does not commit.
  - Commit kind (R804 part 2; pre-commitment `docs/superpowers/specs/2026-10-26-r804-o1-commit-kind-precommitment.md`,
    master 3185d706): four more requests go to the SAME daemon, after the five: `[C,R]`, `[R,C]`, `[C1,R1,C2,R2]`, then
    a new `[R]` (`C` = codeunit `Order Commit Writer`, 77054, separate from Writer because a refused Commit cascades
    to the rest of its codeunit). Its 6 tests each write one kind (local row, dependency-app row, local and
    dependency-app SingleInstance, NumberSequence, IsolatedStorage), call `Commit()`, and re-read their own value.
    The verdict keys off the build's pin: `commit-under-test-isolation` pinned `gone` in the leg-C facts (`o1CommitRuns`).
    - Flagged build: every CommitWriter test passes, and every Reader entry reads the defaults. A writer value is
      CARRY-OVER (`gate-fail`); a CommitWriter test that does not pass is `gate-fail`.
    - Any other build: every CommitWriter test is refused with text matching `V3_SERVE_SAFE_REFUSALS.commit`, and the
      Readers read the defaults. A CommitWriter test that passes is `held` (re-pre-commit: upstream may have fixed it);
      any other row is `gate-fail`.
    - Measured 2026-10-26 on `edge-a157b2d34` (unflagged): O1 passes on both package sets; all six CommitWriter tests
      are refused in each of the four requests; every Reader reads the defaults. The flagged reading
      (`edge-8078bcf49`) is predicted from the probe (`/coord/handoff/R-804/commit-probe/result.md`) and not yet run
      through the gate: its pin was not on master when this was built.
  - Package sets: the fixture's own (the Microsoft symbols of `sandbox-tests`), and, with `LETHAL_ITEST_V3_CDO`, the
    partner checkout's `Test/.alpackages` as a read-only package cache (skipped without it, as D1 is). For the partner
    set the leg copies the fixture into its scratch dir and adds to the tests app.json the dependencies the partner
    Test `app.json` declares (read at run time, the partner app itself left out), then runs the daemon with `--verbose`
    and requires exactly the number of distinct `dependency:` lines the pin lists (R807: the pin's `o1.cdoApps` when it
    has one; alpha.12 lists one more, `Application` with 0 files); any other count is `infra-fail`, so the set cannot pass without the full install.
  - Run seed sub-check (R807; pre-commitment `docs/superpowers/specs/2026-11-05-r807-alpha12-run-seed-precommitment.md`,
    master 94b3337d), own package set only (the seed does not depend on the package set; a second daemon pair on the partner
    set would cost minutes of cold start for no extra proof). A test in `fixtures/sandbox-order-tests` (`Order Seed
    Reader`, 77055) reads `Random`, `CreateGuid` and a new row's SystemId and reports them in its failure message.
    Two daemons, two separate requests each. Pinned (LethAL's spawn environment, `ALRUNNER_SEED=1`): identical values.
    Sensitivity (the variable removed): on a build that reports `seed` the two requests differ (else the check is hollow,
    `gate-fail`); on a build that reports none they are identical (alpha.7). Read-back: on a seed-reporting build the pinned
    answers read seed 1, `seedSource` `env`. Any failure is `gate-fail` (`judgeO1Seed`, `r807-run-seed.test.ts`).
    Read 2026-11-05 at b94f31a8: alpha.7 identical with and without the variable, no `seed` reported; alpha.12 (by path)
    pinned values identical with seed 1 / `env`, unpinned values differ (`fresh`).
  - What a constant seed costs (owner-ruled): under seed 1 a test that depends on `Random`, `CreateGuid` or a SystemId
    reads the same values every time, whichever way it goes. So v3 cannot report such a test as flaky, the way real BC may.
    The baseline decides it.
  - Figures: every Reader entry reads the defaults (WorkDate = the clock's date, language 1033, rows 0, both marks
    DEFAULT, number sequence ABSENT, isolated storage ABSENT); every Writer test passes. A writer value in a Reader
    entry, or a Writer test that does not pass, is `gate-fail`; a daemon that cannot run is `infra-fail`
    (`judgeOrderProbe`, `r784-order-probe.test.ts`). R778's kill-pair batching rests on this.
  - O1 does not probe the per-entry `resources` override (the active-mutant file); N1S's per-mutant comparison of batched kill pairs against one-shot covers it indirectly. The judge reads the ANSWER order (execution order is inferred from it) and fails when it differs from the sent order, or when a request does not match the plan.
  - It is in `V3_GATE_LEGS`. On a build with no serve path (alpha.2) it reads "not applicable".
- S3: runs no session. It checks that `selectorMode: "resource"` is refused by name
  (`al-runner-v3-resource-selector-refused`).
- N1: the names fixture (R557's tests are unselectable on v3, upstream #5572).
- X (a) to (f): the compile proof, the binding checks and the Sleep rule (§6) on `scripts/r586-probe`.
  - X (a′) (R790b; pre-commitment `docs/superpowers/specs/2026-10-25-r790b-x-a-prime-precommitment.md`, master
    bee9b026, amendment 1 f43c499e): X (a)'s alc-rejected batch with the speculative baseline opted in
    (`speculateBaseline: true`, serve-entries, the session's tests, a budget floor). v3 spawns exactly 1 time beside
    the failing alc, yet deploy() throws the `AlcCompileError` text of the same backend with `speculateBaseline:
    false` (which spawns 0 times; scratch paths and alc's start time masked), keeps nothing, and a baseline after it
    is refused.
- **Transport per leg (R788; pre-commitment `docs/superpowers/specs/2026-10-25-r788-serve-big-legs-precommitment.md`,
  master 1d6474bb).** Unflagged: D1, D1c and T run serve-entries (`V3_GATE_SERVE_LEGS`, `v3ItestLegTransport`); S1E,
  N1E, N1S and O1 run serve-entries by construction; K runs the CLI's own default (serve-entries for sandbox-app since
  R761); C, S1, S3, N1, X, L1, Y-A, Y-B, MO and WR run one-shot, so S1, N1, MO and WR keep the one-shot path gated.
  `LETHAL_ITEST_V3_TRANSPORT` still names one transport for the flag-following legs (`one-shot` reproduces the
  pre-R788 gate). On serve, D1 532 -> 32 s, D1c 462 -> 31 s, T 161 -> 30 s, with every count, per-mutant row, note and
  warning identical to one-shot. Each serve leg asserts `pairRequests` = killed and zero echo mismatches, fallbacks
  and refused batches (`assertServeCounters`). A T re-record now records from a serve session unless
  `LETHAL_ITEST_V3_TRANSPORT=one-shot` is set (the rows were measured identical on both transports).
- D1, D1c: the Continia Document Output slice under the default set, compared per mutant with the BC oracle extended by
  R1139 (PR-229: `docs/measurements/r594/bc3-A.default.report.json`, `bc3-B.default.report.json`; R594's mutants
  plus those of `condition-true` and `blank-argument`). Each leg's verdicts must equal the oracle's per mutant; the
  frozen figures are in the gate's baseline, not here. No source text is committed.
  - `LETHAL_ITEST_V3_CDO` names the checkout. It is `/work/lethal-wt/cdo-r396`, the read-only measurement checkout,
    which has the `Test/.alpackages` the legs compile against. `/work/src/do-lethal` has none.
  - The pre-commitment binds the corpus by content, not by path. Each D leg refuses to start
    (`al-runner-v3-cdo-checkout-refused`) unless the checkout is at 5f2a71d, clean, and has corpus fingerprint
    `aa47c61c1fcbb7e3` (`scripts/corpus-fingerprint.ts`). The fingerprint excludes `.dependencies`, so the
    slice's mutated file there and every `Test/.alpackages` app are also pinned by sha256 (`CDO_SLICE_SHA256`,
    `CDO_ALPACKAGES` in `al-runner-v3-gate.ts`).
  - The oracle reports are redacted, so the per-mutant comparison checks the source text on only some of the
    mutants. Verdicts and killing tests are compared on all of them.
- T: `fixtures/sandbox-data`, frozen in `al-runner-v3.tables.baseline.json`, with the 58 known differences
  from `itest:tables` asserted by key AND transition (`TABLES_KNOWN_DIFFERENCES` in
  `al-runner-v3-tables-known.ts`), in the record run and in every confirm run. r9 §7 adds one narrow `held`: a
  known row whose VERDICT disagreed with BC's, now `error` through a named refusal (`runner-refused`, no killing
  test). An `error` of any other class, or a known row that differs from BC only in its killing test, is
  `gate-fail`.
  - Since r10 (`docs/superpowers/specs/2026-10-22-r586-alrunner-v3-precommitment-r10-legt-order.md`, 7bc0a1a5,
    R647), the leg first classifies its rows and compares them with its own baseline (`compareMutants`), and prints
    every differing row as one receipt line, `T: <held|gate-fail>: <mutantCode> <key>: <old> -> <new> (<reason>)`.
    Only then does `judgeLegT` (`al-runner-v3-gate.ts`) judge, in order: Sleep index 0 + 0, 3 refused tests, the
    pinned known differences (52 then, 58 since R975), then the classification. `held` needs the compare's differing keys to equal the held keys, and has
    no count check. Since [[R650]], `held` also meets R556's bare-hash refusal (`bareHashRows`, the predicate
    `assertGateBaseline` uses): a run with a row missing its mutated-text hash, against an own baseline that has
    hashes, is `gate-fail`. `pass` needs 0 compare differences, then the pinned counts over 450 (318 / 64 / 68 since PR-209; 298 / 54 / 66 over 418 since R975, 298 / 60 / 60 before), then the baseline compare.
    The record branch still checks the counts first. A build that changes the 3 refused tests (the Commit tests)
    is `gate-fail` by design.
  - X (d), since r10: right after its session, the leg prints `SleeperDoubles`'s `baseline-batch-finished`
    verdict (or `absent`), `baselineGreen`, each mutant's `coveringTests`, and the 120 s stop (computed from
    `BASELINE_TIMEOUT_DEFAULT`). When a per-mutant check fails and that verdict is present and not `pass`, the
    failure ends "SleeperDoubles is not green at baseline …: the Sleep rule was not exercised; gate-fail". No
    verdict rule changes: a timed-out baseline is still `gate-fail`. X (b)'s held line goes into the receipt as
    soon as it is known.
  - X (d), since r11 ([[R649]]): `Probe Sleeper` sleeps 5 s, not 600 s. BC waits out a Sleep (bc2, R649 case 2: a
    5 s Sleep is green in 5095 ms), and a 600 s one never finishes under the 120 s baseline budget on BC or on a
    v3 build that counts Sleep. r5's table is the one pass on alpha.2 and on edge (edge: predicted by r11 (d3));
    on edge the leg reads `held` only through X (b). The three 600 s sibling tests stay; on edge they are
    baseline `timeout` rows, not refusals.
  - X (d), (e), (f), since R-762 B ([[R768]], pre-commitment `2026-10-25-r762-b-retire-sleep-rule-precommitment.md`):
    on a build whose pin and session probe both read `sleep-is-noop` gone (`alpha.5-07342060e`, `edge-dcdf9e821`) the
    Sleep rule is off. X (d) reads M0003 and M0004 `survived`, no note: 2 killed / 3 survived / 0 error, Sleep index
    1 + 5 since R827 (one `Sleep` is emitted, it was 4), and no raw-hit check (no mutant call writes a coverage document). X (e) and (f1)-(f3) print "not
    applicable on a pinned-gone build" and do not run. On an unpinned build (alpha.2 and others) r5's table and the
    fail-closed (e)/(f) legs are unchanged. `GATE_WARNINGS` for the `xd-*` keys is unchanged.

### Legs L1, Y-A, Y-B and K (R654 S2)

**`--profile slim` (PR-209, amendments 3, 4 and 7).** Legs L1, MO and MOE run with `--profile slim` (D1 and D1c did until PR-229 extended their BC oracle), which leaves out `condition-true` and `blank-argument` (default operators since PR-209), so their tables stay the ones pre-committed before. Because slim narrows the run, each of these legs' warning sets includes `operator-narrowed-run`.

These legs were ported from `itest:alrunner` before the .NET al-runner was retired (R654 S3, 2026-10-22). They are pre-committed in `docs/superpowers/specs/2026-10-22-r654-v3-gate-legs-precommitment.md` (43115c78). Each runs one-shot, with coverage `"al-runner"` and a packages folder that holds only the Microsoft apps of `fixtures/sandbox-tests/.alpackages`.

Each leg first checks its pre-committed table. A difference is `gate-fail`, and no baseline is written. Only then does it compare against its own baseline.

- **L1** (R353's table): multi-batch layout, with figures equal to v2's. `fixtures/sandbox-layout` runs at `maxGuardsPerBatch` 7, which gives two batches.
  - It checks `EXPECTED_LAYOUT` (`layout-fixture.ts`) per `<batch>/<code>`: verdict, killing test, covering tests and attribution.
  - **Tests added for their start lines (R1431)** are compared apart, exactly and per row (`EXPECTED_LAYOUT_STARTS`): `GrowAboveTen` and `TwiceOfThree` on the three `LayoutAlpha` rows, none on any other. `AlphaIsBig` is the codeunit's first test and hits those rows, so al-runner cannot say that the code did not run before it. A test listed twice in a row fails.
  - Predicted 8 / 3 / 0 over 11 since R855 (`Layout Beta` now has 8 guards against the budget of 7, so the leg expects the `oversized-batch` warning). Baseline: `al-runner-v3.layout.baseline.json`, identical per mutant to `al-runner.layout.baseline.json` (the .NET gate's, deleted in R654 S3).
  - It is the v3 gate's only multi-batch leg.
  - **It is R349's stale-layout check on v3** ([[R666]]). v3 labels a target file's coverage by the deployed flat path (`active/LayoutBeta.Codeunit.al`) in the EMITTED line numbers of that batch's text: in batch 1, TwiceOfThree hits lines 74, 75 and 78 of the instrumented file since R827 (it was 71, 73 and 79 of 83 lines, measured on alpha.2, `/coord/handoff/R-666/measure.md`). So batch 1's lines must be read through batch 1's coverage index.
  - **The guard L1 proves is both coverage-index guards together:** `resetLayoutState()` sets `coverageIndex` to `undefined`, AND `deploy()` then assigns the new index unconditionally (`this.coverageIndex = index`). Either one alone keeps the index fresh.
  - **Its live red check is L-R3**, which removes both: delete `this.coverageIndex = undefined;` from `resetLayoutState` and change the assignment to `this.coverageIndex ??= index`. L1 then goes red as R353 predicts: 5 / 5 / 0, with 1/M0006 and 1/M0007 survived and `Layout Tests.GrowAboveTen` as their covering test (`/coord/handoff/R-666/live-LR3.log`; pre-committed in `docs/superpowers/specs/2026-10-23-r666-l1-stale-layout-precommitment.md`, 51d76b74).
  - **Two single-guard reverts stay green, by design** (2026-10-22, R-654 S2): L-R1 deleted `resetLayoutState()` (`/coord/handoff/R-654/s2-live-LR1.log`), and `deploy()`'s assignment still replaced the index. L-R2 changed the assignment to `??=` (`s2-live-LR2.log`), and the reset had just cleared the field, so `??=` still assigned.
  - **Offline guards** of the same property and of the reset's other fields: "R666: batch 1's coverage is read through batch 1's layout (one-shot)" in `tests/al-runner-v3-backend.test.ts` (red only with both guards removed); "R654 S2: a batch's latched blind note does not cross into the next batch" (`batchBlind`) and "R666: serve-entries state does not cross a deploy" (`baselineRows`, `union`) in `tests/al-runner-v3-entries.test.ts`, red when the reset is deleted. L1 cannot see those three fields: it has no Sleep and runs one-shot.
- **Y-A and Y-B** (R321): `fixtures/sandbox-symbols` under `[LETHALA]` and `[LETHALB]`. The symbols go to the backend, which passes them to v3 as `--define`, and to the session.
  - Each checks `EXPECTED_BY_SET` (`symbol-fixture.ts`).
  - Predicted 7 / 4 / 0 over 11 each since R855 (the active `X + ForA` / `X + ForB` line gains two killed deletions). Baselines: `al-runner-v3.symbols-lethala.baseline.json` and `-lethalb`.
- **K** (R387, R394): the backend that `cli.ts`'s `buildBackend` builds from an `alRunnerV3` section with no `coverage` and no `transport` key.
  - It asserts:
    - coverage on by default;
    - since R761 (pre-commitment master a86927e1), the serve-entries default, because sandbox-app has plain test names,
      no MO/WR shapes and no resume: 1 serve daemon, 1 one-shot call (the baseline), `inRunStopIsBudget` false, and no
      `al-runner-v3-serve-default-fallback` warning (K's warning set stays `[]`);
    - the `AL_RUNNER_V3_NOT_AUTHORITATIVE` warning.

    Before R761 it asserted a one-shot transport (0 serve spawns).
  - Its result is 3 / 17 / 6 over 26 since PR-209 (3 / 14 / 5 over 22 since R855; was 3 / 12 / 4 over 19), equal per mutant to `bcdev.baseline.json`. It records no baseline of its own.
  - **K is outside `V3_GATE_LEGS`, by the orchestrator's ruling**, because the CLI's config cannot name a candidate build. Two conditions hold it, both pinned in `tests/r654-v3-legs.test.ts`:
    1. On a candidate (`LETHAL_ALRUNNER_V3_CANDIDATE=1`), K does not run. Its value in the itest's leg summary is `"K":"skipped (candidate build)"`, and its reason goes into the log and the receipt lines. It is never silent.
    2. On a gated build, a K that is anything but a pass FAILS the itest, a skip included (`v3ItestFailures`). So K can never become an always-skipped leg.
  - **R938: every leg states its environment.** The gate passes `--environment saas` on every leg (the value the pinned tables were measured under; K states it in its `alRunnerV3` section), and prints `al-runner-v3 itest: environment <value> (every leg; R938)` after the LethAL line. `LETHAL_ITEST_V3_ENVIRONMENT=saas|onprem` sets it for every leg (any other value is refused by name); an `onprem` run is a measurement, not a pass against the frozen figures.
  - **R586c: K can run on a candidate** with `LETHAL_ITEST_V3_K_ON_CANDIDATE=1` (any other value is refused by name). The itest then passes the test-only `alRunnerCandidate` seam to `buildBackend` (no CLI flag, no config key; `alRunnerV3.candidate` is rejected). With the variable set, a K skip on a candidate fails the itest. K is still outside `V3_GATE_LEGS`; the update script reads it from the receipt itself and asks K `pass` of every candidate.

  The update gate's receipt outcome reads only `V3_GATE_LEGS`. Since R1577 that is every default leg but K: before, nine legs could be red and `current` still moved.

### Legs MO and WR (R602)

Pre-committed on master (`docs/superpowers/specs/2026-10-24-r602-alrunner-v3-mo-wr-precommitment.md`, c2f67f0a) and recorded once under R332 on 2026-10-24 on the pin (alpha.2 91253f2d6), equal to the pre-commitment per mutant (MO 12/12 rows, WR 98/98). The gate REFUSES to start MO or WR without their baselines (R332). Both are default legs AND in `V3_GATE_LEGS` (orchestrator ruling 2026-10-24): they are the only measurement of v3's per-object frame, so a build that breaks it must not move `current`. Inside these two legs (and MOE and WRE, below) an `AlRunnerCoverageFrameError` is `gate-fail` (`legOutcomeOfError(err, leg)`); in every other leg it stays `infra-fail`. `scripts/al-runner-v3-update.ts` needs no change: it judges the receipt by `gateOutcome` over `V3_GATE_LEGS`, so an older receipt without MO and WR reads `infra-fail` ("missing legs MO,WR").

Both legs are one-shot (their measurement was one-shot): `LETHAL_ITEST_V3_TRANSPORT=serve-entries` makes them fail by name, `al-runner-v3-itest-leg-transport-refused`.

**Legs MOE and WRE (R918, pre-committed on master in `docs/superpowers/specs/2026-11-11-r918-moe-wre-precommitment.md`, e1ca5d11).** The same two sessions on `transport: "serve-entries"`, judged by MO's and WR's own checks (killers, counts, the WrappedArms refusal, clean-leg notes and warnings) and compared with MO's and WR's frozen ONE-SHOT baselines per mutant. They only compare (`compareOnlyEnv()`): a record request never reaches them, and they refuse at start without MO's and WR's baselines. Their serve counters are pinned (MOE entries 46, WRE 430 since R976, 436 since R975, was 448; one warm-up each). Both are default legs and in `V3_GATE_LEGS`. Since they measure the shapes equal to one-shot, a user project with a multi-object or `#if`-wrapped file now takes the serve-entries default; the `multi-object-or-wrapped` fallback reason R761 had is gone.

**WRE's sub-session WRE-CB (R1619), pre-committed here on 2027-01-02 before its first run.** WRE's session on 2 lanes, with WRE-O1's packs, window cap and order, and with `LETHAL_V3_CHECK_BESIDE_REQUEST=1` in the environment for the whole session. Expected: the
report equals WRE's per mutant (verdict, killing test, text) and its settings name the switch; the warning set is WRE's plus `al-runner-v3-lanes-started`; no process closes because a request or its check failed; the number of file checks is
the number of requests, more than 2; and every check still ran when its request had left, otherwise the leg fails, because it measured nothing. Two lanes share the requests by their timing, so the number itself is printed and not pinned.
**What it shows:** al-runner writes no file that the check reads while it works on this fixture's requests. A large project can differ.

**WRE's two sub-sessions WRE-O1 and WRE-O2 (R1447), pre-committed here before their first run.** WRE's session again on 2 lanes, with packs of at most 64 entries (at the usual 256 one lane would take the whole leg) and with the test-only window cap at 680 test methods a lane: O1 in manifest order, O2 with `LETHAL_V3_UNIT_ORDER=costliest-last-window`. Expected: 2 windows each, at least 3 blocks in the last one, both reports equal to WRE's per mutant (verdict, killing test, text), and WRE's warnings plus `al-runner-v3-lanes-started`. O2 must ask for the last window's blocks in another order than O1, and for the first window's in the same one; otherwise it fails, because it measured nothing. Added after the first run (2026-12-16), in which O2 reordered nothing: every test of this fixture measures 0 ms, so all blocks cost the same, and the rule for equal times was missing. Now such blocks go by their test methods, larger first, then in manifest order, and the leg asks for exactly that order. **What it does not show:** the order by milliseconds. The leg proves that another order keeps the verdicts on this fixture; the order by time rests on the unit tests.

**A third sub-session, WRE-O3 (R1447), pre-committed here on 2027-01-01 and changed on 2027-01-02, both before its first run:** O2 with `LETHAL_V3_EARLY_LAST_BLOCKS=1` in the environment. This switch sends a block that costs more than one
lane's share of the last window out one window earlier, from three windows on. So O3's window cap is 450 test methods a lane, which gives 3 windows. Every test here measures 0 ms, so no block costs that much. So the leg itself says that
one mutant of O2's last block hung for 600 s in an earlier run. Expected: the run says "1 of the N blocks of the last window", N 3 or more; that block is asked for neither first nor in the last window; the other blocks of the first two
windows come in manifest order, those of the last one largest first; the report equals WRE's per mutant; the warning set is O2's. O1 and O2 do not move, and neither says anything about early blocks.

**Manifest rows gated before MOE and WRE (orchestrator ruling 2026-11-11).** `current` (edge-42af5d384) passed MOE and WRE; alpha.14-ef00a6a8f is re-gated with `--refresh-rows` at the R918 head. The other rows take serve for these shapes by ruling, NOT by measurement: alpha.12-d4bc8d3a5, alpha.13-23e7631be, edge-05d692e5e, edge-3096bf68f, edge-3138effad, edge-6bb821b98, edge-897b441eb, edge-9597b4a01 and edge-a0825f1d9 (R918 gives the ground). The next daily update re-gates `current` once, as R777 does whenever `V3_GATE_LEGS` gains a leg.

Since R786, the serve-entries DEFAULT also falls back when the serve warm-up meets a row R612 refuses by name (a Company read, a missing DotNet sidecar). `lethal run` closes the serve attempt, builds a new one-shot backend, and re-runs the whole session with one `al-runner-v3-serve-default-fallback-warmup` warning that names the row. Nothing of the serve attempt is kept in the report; its run row stays in the store, marked (its config fingerprint gets an `|abandoned` suffix) so `--resume` skips it, and the warning names that run id. A fallback needs EVERY unkept warm-up row to be a named refusal. An explicit `serve-entries` still refuses (`al-runner-v3-entries-warmup-dirty`), and so does any other warm-up cause (a timeout, rows that differ from the baseline, a wrong echo). `--workers > 1` after a fallback is refused by name, before a second backend is built. The report carries the caveat `al-runner-v3-serve-default-fallback-warmup`.

Both run as the other legs do (`runSession`, the v3 backend, one-shot, coverage `"al-runner"`, a packages folder of the Microsoft apps), not through the CLI guard. Each makes a **durable killer check** before it compares with its baseline: every mutant that `--mode none` kills (a constant in `alrunner-v3-legs.ts`, `V3_MO_KILLERS` and `V3_WR_KILLERS`, built from the measured `none` runs) must be killed by the same test. The constants are code, so a re-record of a baseline cannot absorb a lost kill.

- **MO** (R383's fixture): `fixtures/sandbox-multiobject`. `MultiPair.Codeunit.al` holds two codeunits, so the index places the second object's lines by position.
  - 7 / 1 / 6 over 14, as pre-committed (`al-runner-v3.multiobject.baseline.json`): the 5 `no-coverage` are in procedures no test calls (`Never`, `Unreached`).
  - Killer constant: 6 kills.
- **WR** (R-300b's fixture): `fixtures/sandbox-wrapped` whole, config symbol `WRAPDEF`, so the two-arm control `WrappedArms` is in it.
  - 64 / 39 / 13 over 116 since PR-209 (62 / 28 / 12 over 102 before), as pre-committed (`al-runner-v3.wrapped.baseline.json`). 4 of the `no-coverage` are the `WrappedArms` rows (3 before PR-209), each with the refusal sentence (`ARMS_REFUSAL`); that by-name refusal costs two kills `none` finds (M0001, M0004; M0001, M0003 before PR-209's 14 added `condition-true` rows), named, not hidden. The other 9 (line attribution) are the unwrapped twins' `OnOpenPage` mutants (View, Xtra, Y Band), which no test runs: flip-boolean-literal and remove-assignment since R975, and the body's `empty-block` since R976; their `#if`-wrapped originals have no line to check and stay `survived`.
  - Killer constant: 58 kills (`none` kills 60, minus those two).
  - Three `[v3-codeunit-state-possible]` notes are pre-committed (`V3_WR_STATE_NOTES`: M0087, M0088, M0094 since PR-209, were M0075, M0076, M0082, the `#if`-wrapped original's, which carry no line; six until R975, whose line attribution no longer counts BandYDirectTwin as covering M0090 and M0096, and four until R976, which gave M0089, the same trigger's `empty-block`, M0090's line; BandYRun after BandYDirect in one codeunit call, #5611). They are kills that stay kills. The leg asserts that exact set; MO and every other leg assert none.
  - As a whole the project is OFF from the CLI (the two-arm file), with the warning naming `WrappedArms`' file; the leg measures the index, which the CLI guard does not reach.

**Legs ruled out:**
- **The server and resource variants.** v3 one-shot uses the static selector. Since R761, serve-entries (R635) is the default where proven, and one-shot otherwise; S1E and K cover it. S3 pins that the resource selector is refused on one-shot.
- **Names.** Quoted test names are unselectable on v3 (#5572), and N1 covers the fixture.

**Recording (R332).** Run `LETHAL_ITEST_ALRUNNER_V3=1 LETHAL_ITEST_V3_LEGS=L1,Y-A,Y-B LETHAL_ITEST_RECORD_BASELINE=al-runner-v3.layout.baseline.json,al-runner-v3.symbols-lethala.baseline.json,al-runner-v3.symbols-lethalb.baseline.json bun run itest:alrunner-v3`. It exits 3 by design. Then confirm with every leg.
- **MO and WR (R602)** are recorded the same way, once, after their pre-commitment is on master: `LETHAL_ITEST_ALRUNNER_V3=1 LETHAL_ITEST_V3_LEGS=MO,WR LETHAL_ITEST_RECORD_BASELINE=al-runner-v3.multiobject.baseline.json,al-runner-v3.wrapped.baseline.json bun run itest:alrunner-v3`. The killer check and the counts run before anything is written.
- **Recorded 2026-10-22** on alpha.2 (91253f2d6), once, by that command (`/coord/handoff/R-654/s2-record.log`, exit 3). The figures are 7 / 3 / 0, 5 / 4 / 0 and 5 / 4 / 0 as pre-committed. Each file is identical per mutant to its .NET al-runner twin (`al-runner.layout`, `-symbols-lethala`, `-symbols-lethalb`; 0 differences).
- **When a file is missing,** `preflightGateBaseline` refuses the WHOLE run, before any leg starts, and names the record command. This happens whenever the run selects the leg whose baseline is missing (L1, Y-A or Y-B; by default all three are selected). It does not skip just that leg.
- **A record run never exits 3 when a leg that it did not record failed.** It exits 1 and names the leg (`v3RecordRunFailures`). A table mismatch writes no file.

**agentflow.** `scripts/agentflow/gate-table.ts` selects the `alrunner-v3` leg wherever it selected the retired `alrunner` leg (R654). A challenged run (the four `LETHAL_GATE_*` variables) writes a receipt whose sublegs must equal the default legs, with no corpus and no tables leg (`V3_AGENTFLOW_LEGS`).

### Leg RC: the withheld-kill recheck (PR-144)

Pre-committed in `docs/superpowers/specs/2026-11-18-pr144-withheld-kill-recheck.md` §0f (amendment 6, PR-162) and §0g (amendment 7; §0b is the leg's design and §0c its warning set `[]`), before it was built or run. It is a default itest leg, after WRE, and in `V3_GATE_LEGS` since R1577. Its baseline, `al-runner-v3.recheck.baseline.json`, was recorded on 2026-11-18 on edge-4ebfe7913 by the R849 pinned-record route: its 8 rows were pre-committed in §0h (amendment 8) as an expected file, the record equalled it, and the confirm run passed (`/coord/handoff/PR-162/rc-record4.log`, `rc-confirm.log`). The 4 `Sevens` mutants are `killed` by `A1_OneSeven`; the 4 `SevensB` mutants are `error` (`runner-refused`).

- **Fixture:** `fixtures/sandbox-recheck` and `fixtures/sandbox-recheck-tests` (runtime 17, invented code, ids 76000-76099).
  - Codeunit "Recheck Logic": `Sevens(N)` and `SevensB(N)`, each a loop of `C := '7'; T += Format(C);`. Table "Recheck Row" (76001) is only the record handed to `Page.RunModal`.
  - "Recheck A Tests", in order: `A0_RefusedWithUnknownReach` (builds its own 10-NUL text from a `Char` 0 loop, `Evaluate`s it into a Decimal, which al-runner refuses, then `if D < 0 then Page.RunModal(0, R)`, which is after the refusal point and holds a construct al-runner cannot know; it never calls `Sevens`, so it covers no mutant), `A1_OneSeven` (asserts `Sevens(1) = '7'`; the only covering test of the `Sevens` mutant).
  - "Recheck B Tests", in order: `B0_RefusedWithUnknownReach` (as A0), `B1_OneSevenAndMarks` (sets the global Boolean `Marked`, then asserts `SevensB(1) = '7'`), `B2_SeesTheMark` (asserts `Marked`: passes after B1 in one codeunit run, fails alone).
- **Session:** al-runner v3 on the gate's pinned build, `"isolation": "test"` (explicit, so `auto` cannot move the codeunits), serve transport, `"recheckWithheldKills": true`, `--workers 1`. The recheck is built by `v3RecheckOf`, the CLI's own code.
- **Pre-committed figures, per mutant** (the `lethal.remove-assignment` mutant of `C := '7'` in each procedure):
  - `Sevens`: main pass `error` with `withheldKill` (afterTest `A0_RefusedWithUnknownReach`); after the recheck `killed` by `A1_OneSeven`, with `killReproduced` and `isolatedRecheck`.
  - `SevensB`: main pass `error` with `withheldKill` (afterTest `B0_RefusedWithUnknownReach`); after the recheck it stays `error`, its note naming rule (e) and `B2_SeesTheMark`, which passed in the main baseline and fails alone.
  - Other mutants of the two procedures are recorded in the leg's baseline and are not predicted.
  - Caveats: `isolated-recheck-kills` for the `Sevens` mutant, `withheld-kills` for the `SevensB` one.
- **The leg fails by name** (`judgeRecheckLeg`, checked BEFORE the own-baseline compare): when the main pass has 0 withheld kills, when the `Sevens` mutant is not recovered, or when the `SevensB` mutant is recovered. It also fails on a `SevensB` note that does not name rule (e) and `B2_SeesTheMark`, a wrong afterTest, or a missing caveat.
- **The baseline is 3 of 5 passing by design** (§0g, amendment 7): A0 and B0 are refused at every baseline, so the session carries the `baseline-red` caveat. The leg checks, by name (`judgeRecheckBaseline`), that exactly those two tests are refused and no other. A0 and B0 cover no mutant; that is why a covering test's failure after them is the mutant's first non-pass row, and so a withheld kill.
- **Warning set** `[]` (`GATE_WARNINGS["al-runner-v3/RC"]`, amendment 3).
- **Symbols:** the two projects are in the re-pinned fixture symbol tar (`165b17dd…`, which also adds R1128's six projects); until the tar swap reaches CI and its compile is green, RC is recorded but not counted as proven.
- Every other leg's frozen figures stay exactly as they are.

### Leg TC: the refused-cut tail, on by default (PR-347)

Pre-committed in `docs/superpowers/specs/2026-11-23-pr347-refused-cut-tail-default.md`. It is a default itest leg, after RC, and in `V3_GATE_LEGS` since R1577. Its baseline, `al-runner-v3.tailcut.baseline.json` (TC-on's table: 10 killed, 1 survived, 1 error since PR-393, which adds `Halve`; spec `docs/superpowers/specs/2026-11-23-pr393-tc-live-packing.md`), was re-recorded once on 2026-11-23 (main-bf3a3e863) by R332 and R849, equal per mutant to a pre-committed expected file built from `TC_TABLE` (the expected file is then deleted as stale). The leg refuses to start without the baseline. TC-on's first live packs: 2 sent, 0 failed (PR-344's packing, asserted by (a3)).

- **Why it exists:** since PR-347 `alRunnerV3.refusedCutTail` is on unless it is `false`. Step 1 of the flip measured 0 PR-250 cuts and 0 tail alone calls in every other leg, so no other leg proves the tail route. RC cannot cut (its refused tests are kept, so the daemon is reused) and pins the flag off, explicitly.
- **Fixture:** `fixtures/sandbox-tailcut` and `fixtures/sandbox-tailcut-tests` (runtime 17, ids 76100-76199). Codeunit "Tailcut Logic": `Triple`, `Double`, `IsBig(N) = N > 5`, `IsSmall(N) = N < 3`, `Halve(N) = N div 2` (PR-393). "Tailcut Tests", in order: `G0_TripleTwo`, `T0_Refused` (refused, unkept; `Format(8, 2, '<Integer,2>')` until edge-add508f78 served it, `IsolatedStorage.SetEncrypted` of 215 bytes since R1522), `T1_DoubleTwo`, `T2_IsBigTen`, `T3_SetsMark`, `T4_SeesTheMark` (unstable: red alone), `T5_IsSmallOne`, `T6_HalveZero`, `T7_HalveTen` (the last two are stable tail tests that cover `Halve`, so PR-344 packs them).
- **Three sessions** on the same build, serve-entries, `"isolation": "test"`, one worker, each in its own scratch (so three warning keys): `TC-off` (`refusedCutTail: false`), `TC-on` (the key absent) and `TC-alone` (`isolateTests`, where `refusedCut()` is undefined).
- **The 12 mutants, per session** (`TC_TABLE` in `itest/alrunner-v3-legs.ts`):
  - `Triple` (2): killed by `G0_TripleTwo` in all three.
  - `Double` (2), `IsBig` empty-block and return-value (2), `IsSmall` empty-block and return-value (2): `error` in TC-off (cut); killed by `T1_DoubleTwo`, `T2_IsBigTen`, `T5_IsSmallOne` in TC-on and TC-alone, TC-on's carrying the `[refused-cut tail ...]` note.
  - `Halve` empty-block and return-value (2, PR-393): `error` in TC-off (cut); killed by `T7_HalveTen` in TC-on (a tail kill, with the note) and TC-alone. Both return 0, so T6 passes and T7 fails whichever the walk reaches first.
  - `IsBig` `N >= 5`: `error` in TC-off and TC-on (T2 passes, T4 is unstable); `survived` in TC-alone.
  - `IsSmall` `N <= 3`: `error` in TC-off; `survived` in TC-on and TC-alone.
- **The "only alone" mark (PR-856, pre-committed 2026-12-14, before its first run):** `onlyAloneTests` is exactly 1 in TC-on (`IsSmall` `N <= 3`, which only `T5_IsSmallOne` covers) and absent in TC-off and TC-alone, judged by name. No verdict, no warning set and no other figure of this gate moves.
- **Survivors marked as possibly false (R1530, pre-committed 2026-12-29, before its first run):** over the whole gate but legs SA and CT exactly one survivor is marked, that same one in TC-on, and its mark names `T0_Refused`. No row of any other leg carries `[v3-refused-test-reached]` (SA and CT each pin their own marked rows): no refused test of a gate fixture (TC, TS, RC) runs code of a mutant's procedure, and leg T refuses none on builds pinned with `refusedTests: 0`. A build that refuses leg T's Commit tests again can mark rows there, which fails the leg by name. No verdict and no score moves.
- **A lost subject comes first (R1522):** when al-runner serves `T0_Refused` (in leg TS: `B4_Refused`), the session reads `held` with "this build serves ...: the leg has no subject" (`lostSubject`), before its warning set and the judge. The build did nothing wrong, so a person decides (R1577).
- **The leg fails by name** (`judgeTailcutLeg`, BEFORE the own-baseline compare), in order: `TC: no PR-250 cut` (TC-off or TC-on read 0 cut entries; it prints T0's evidence), `TC: the tail route did not run` (the stability notice does not name T1, T2, T3, T5, T6 and T7 stable and T4 unstable, or 0 tail alone calls under a mutant), `TC: packing did not run as pre-committed` (PR-393, (a3): TC-on's `packs` is not exactly 2, or `failedPacks` is not 0; `servedFromPack` is recorded only), then any row of the three tables, TC-on differing from TC-alone anywhere but `IsBig` `N >= 5`, and a tail kill without its note.
- **Warning sets** (PREDICTED, from RC's `[]` and ISO's, never observed): `al-runner-v3/TC-off` `[al-runner-v3-baseline-refused-cut]`; `TC-on` that, `al-runner-v3-refused-cut-tail` and `alone-confirm`; `TC-alone` `[al-runner-v3-isolate-tests]`. A first-run difference is pre-committed in an amendment before the record run.
- **The flip's side effects:** every default v3 run now carries ` refused-cut-tail` in its lending build and the key `v3RefusedCutTail` in its fingerprint, so rows lent by older builds no longer match and a `--resume` of an older run is refused by name (`refused-cut-tail-resume-refused`, naming `"refusedCutTail": false` as the way to resume it). Per-test, method-isolation and one-shot runs are tagged too, though no cut acts there.

### Leg SR: the shaped-survivor recheck under `auto` (PR-537)

Pre-committed in `docs/superpowers/specs/2026-11-29-pr537-shaped-survivor-recheck.md`, amendments 1 to 4. It is a default itest
leg, after TC, and in `V3_GATE_LEGS` since R1577. Its baseline, `al-runner-v3.shaped.baseline.json`, is recorded once by
R332 and R849, equal per mutant to a pre-committed expected file. It was recorded on 2026-11-29 (4 killed, all by
`B_ValueIsRight`), and the leg refuses to start without it.

- **Why it exists:** under `"isolation": "auto"` a test codeunit whose baseline passes both ways stays on `test`, where
  its once-per-codeunit setup runs only for its first test (R1269). The recheck re-runs such survivors under `method`.
  Every fixture that holds a shaped codeunit runs in a leg that sets `"test"` (RC, TC), so without SR no gate exercised it.
- **No fixture:** the leg WRITES the invented Initialize pair (`SR_FILES` in `itest/alrunner-v3-legs.ts`, PR-534's pair
  renamed; ids 76200-76299) into its scratch folder, so no `fixtures/` project and no symbol tar is involved. "Shaped Calc":
  `Compute` returns `Base * 7` with `Base := 6`. "Shaped Pair Tests": `Initialize()` guarded by `IsInitialized`, then
  `FirstTest_NoSetup` (does not call it), `A_SetupRuns` (calls it) and `B_ValueIsRight` (calls it and checks 42).
  - **`FirstTest_NoSetup` is there for R1431** (amendment 3): a mutant that the first test hits is run against the codeunit's other
    tests in the main pass, so with the setup in the first test nothing is left for the recheck.
  - The sources are pinned by sha256 (`SR_SOURCES_SHA256`); an edit fails the leg by name.
- **SR's own session:** serve-entries, `"isolation": "auto"`, one worker. The recheck is `v3ShapedRecheckOf`, the CLI's own
  code, with a nested backend under `method`.
- **The 4 mutants** of `Compute`: each `survived` in the main pass, then `killed` by `B_ValueIsRight` in the recheck,
  reproduced, each with `shapedRecheck` naming `Shaped Pair Tests`. `SessionReport.shapedRecheck`: targets 4, killed 4,
  the nested baseline 3 tests (every test of the codeunit), not skipped. The caveat `shaped-recheck-kills` is present.
- **The leg fails by name** (`judgeShapedLeg`, BEFORE the own-baseline compare) on the sources' sha256, the mutant count,
  any row not killed by `B_ValueIsRight` with its mark, any row with `coveredByStart` (R1431), the session figures, or the caveat.
- **Warning set** (amendment 2, observed on the first live run): `al-runner-v3/SR` `[al-runner-v3-test-data-off]`. The
  main session's one-shot baseline calls print al-runner's notice that the build's demo data is not cached, as legs T
  and the carry legs do; the pair reads no data.
- **A second session, `SR-first` (R1431, amendment 3; R1434, amendment 5):** the pair without `FirstTest_NoSetup` and with a test that runs nothing, `C_RunsNothing`, after it
  (`SR_FIRST_FILES`, with its own sha256), so the setup runs in the codeunit's first test. Its 4 mutants are killed by `B_ValueIsRight` in the main pass, reproduced, with no
  `shapedRecheck` mark and with `coveredByStart` exactly `[Shaped Pair Tests.B_ValueIsRight, Shaped Pair Tests.C_RunsNothing]`. Its main pass takes its baseline
  through a daemon, as the CLI does, where SR's is one-shot. `judgeEmptyTestAnswers` reads that daemon's raw answers: `C_RunsNothing` is green and has no coverage entry, or the session would show nothing about R1434. The recheck has 0 targets and 0 baseline tests, and there is no `shaped-recheck-kills`
  caveat. `judgeMainPassKills` fails the leg by name on any of it. The warning set is SR's. It has no baseline file: the judge pins every row,
  and which four mutants they are (file, line, operator; amendment 4). SR is judged before this session starts, so a throw here cannot hide SR's failures.
  It is the gate's check that R1431's rule works in the real al-runner: without the rule the recheck makes the 4 kills, and the session fails.
- **A third session, `SR-carry` (R1431, amendment 6):** the same target, with state that the first test leaves in a `SingleInstance` codeunit (`SR_CARRY_FILES`, with its own sha256). `A_FillsCache` runs the target's code and
  checks nothing; `C_ValueIsRight` only reads the kept value. Its 4 mutants are killed by `C_ValueIsRight` in the main pass, reproduced, with `coveredByStart` exactly `[Shaped Carry Tests.B_Unrelated, Shaped Carry Tests.C_ValueIsRight]`.
  No test codeunit has an Initialize guard, so the recheck does not start, and the report has no `shapedRecheck`: without R1431's rule all 4 survive. The baseline is one-shot, as SR's, and the warning set is SR's.
  Same judge, another table (`SR_CARRY_TABLE`). No baseline file. Live on 2026-12-15 (edge-c45721d7d) as pre-committed, and with the rule off all 4 `survived`.

#### The sessions that lend: a stop and a resume

Pre-committed here and in `itest/v3-lend-leg.ts` on 2026-12-29, before their first run. They run after SR-carry. Until then no leg of this gate
used `--resume`. No baseline file: the table pins every row. The sources are pinned by sha256.

**Five of the seven sessions are gone (R1565, pre-committed 2026-12-31 before the first run without them):** `SR-auto` and `SR-lend1` to `SR-lend4` tested only
`--skip-known-survivors`, which is removed. `SR-stop`, `SR-edit` and `SR-resume` keep every figure and warning set, on the same sources. The probes are now 1 fresh and 2 reads.

**The app** (invented, written into the scratch folder): SR's pair, and `Step Calc` with two procedures of the same shape, `Kept` and `Edited`.
Each has 7 mutants and one test, and no test takes the branch above 10.

| in each procedure | operator | verdict | why |
|---|---|---|---|
| body | empty-block | killed | returns 0, the test wants 2 |
| `if X > 10` | condition-true | killed | returns the branch's number |
| `if X > 10` | conditional-boundary | **survived** | X is 1 |
| `exit(100)`, `exit(200)` | return-value | **survived** | no test goes there, but an ordinary procedure is covered as a whole |
| `exit(X + 1)` | return-value, swap-additive, delete-additive-right | killed | not 2 |

**One store**, isolation `auto`, SR's pair and `Step Calc`, at most 14 guards a batch: batch 0 is `Shaped Calc` (4), batch 1 is `Step Calc` (14).

| session | what it does | expected |
|---|---|---|
| `SR-stop` | the session's own stop is called at the 4th scored mutant (a count, not a time) | 4 `survived`; 14 not run; the recheck skipped |
| `SR-resume` | `--resume`, with the shaped recheck | 14 killed, 4 survived; the recheck has 4 targets and kills 4; 0 carried (R1505) |

- **Every row must be measured:** not carried, and it names a covering test. A duration cannot show it, because v3 charges a packed mutant 0 ms.
- **Warning sets:** each has SR's `al-runner-v3-test-data-off`. `SR-resume` adds `resume-reusing-run`.
- **`SR-edit`** (R1565, pre-committed 2026-12-31 before its first run), between `SR-stop` and `SR-resume`: `exit(200)` becomes `exit(300)` in `Edited`, and `--resume` must be refused with a text that names
  `src/StepCalc.Codeunit.al`; the store gets no new run. `SR-resume` then runs with that edit undone, so its 4 taken-over rows also show that an undone edit keeps the stopped run's verdicts. No other figure or warning set of the leg changes.
- **`SR-old`** (R1523, pre-committed 2026-12-31 before its first run; PASS that day on edge-add508f78), after `SR-edit`, with the edit undone: the stopped run's `build_inputs` is emptied in the store, as in a run from before R1523. `--resume` must be
  refused with the text that the run did not record which LethAL made it, and the store gets no new run. The value is then put back, so `SR-resume` also shows that nothing else stood against the resume. No other figure, warning set or probe count changes.
  An old run with no recorded inputs is refused twice over, and `SR-old` guards the first refusal, by its exact text.
  Red check (2026-12-31), **not as predicted:** with the first refusal taken out the leg failed at `SR-old`, but the prediction was that the resume would go on and make run 2. It was still refused, by R1565's check: such a run does not name the app's files either.
  A second red check, with both refusals taken out: `--resume` went on and made run 2, and `SR-old` failed for it. That session did not end, though it was predicted to: a third check (`carriedVerdictFor`) threw before any old verdict was carried. So `SR-old` notices a resume that starts; one that runs to its end was not seen.
- **`SR-resume` must have taken over 4 rows** (`costlyTests.carriedMutants`; 0 in `SR-stop`). Without this a resume that took over nothing would pass: the 4 would survive again in its own main pass,
  and the recheck would kill them. Added on 2026-12-29 after the review; the 4 had been seen in the runs before.
- **The contract probe is shared by these sessions** (the orchestrator's ruling, 2026-12-29): `SR-stop` finds no cache file and probes fresh, and `SR-resume` reads its result, as a user's later sessions do (R762).
  The file stands only beside the plain copy of the binary that this gate run made, so it is new every time. The leg counts the probes and fails by name on another number. Every other session of the gate probes fresh,
  and so do these on a candidate build, or when the binary is not the run's own copy.
- **Time (with all seven sessions):** the bar is 60 s more for the leg, on a gated build. With every probe fresh the seven took 81.4 s (fe62b586f, PASS), of which about 23 s in the sessions themselves; about 80 s is accepted for a candidate build.
  With the shared probe they took 27.6 s and the whole leg 67 s (77365095e, PASS, 2026-12-29, edge-add508f78): 1 fresh probe and 7 reads (`SR-resume` has two, its own and the nested recheck's).
  The two that are left take 23.2 s and the whole leg 63 s (abe2b5f13, PASS, 2026-12-31, edge-aebcadde0): 1 fresh probe and 2 reads.
- **Red check** (2026-12-29, the rule taken out by hand; the leg failed by name): the recheck without the carried rows (R1505): `SR-resume` read 4 `survived (carried)`, 0 targets.

### Leg TS: the send in steps (PR-906, R1453)

Pre-committed here and in `itest/v3-two-steps-leg.ts` before its first run; the design is `docs/superpowers/specs/2026-12-16-pr906-two-step-send.md`. It is a default itest
leg, after SR, and in `V3_GATE_LEGS` since R1577. It has no baseline file: its table pins every row.

- **What it proves:** with `LETHAL_V3_PREFETCH_STEPS=2` a mutant's first two test codeunits go first, and the rest is sent only if they gave no confirmed kill. The result must
  equal today's. A verdict alone proves nothing here, because a wrongly left-out codeunit is asked for live. So the leg also pins what was left out, sent and asked for live.
  With `doubling` the steps hold 1, 1 and 2 codeunits, by the same rules.
- **No fixture:** the leg WRITES an invented app (`TS_FILES`, ids 76300-76399) into its scratch folder, as SR does. Four test codeunits, A to D, cover each procedure that can go in two steps.
  The walk takes the test that covers the fewest procedures first, then goes by name. So `B3_KilledByB`, `C4_CThenA`, `D3_KilledByD` and `D4_FormatLength` also call all seven procedures, and step 1 is A and B.
  The exception is `EndIt`: A, C, D and a fifth codeunit, E, cover it, and step 1 is D and E. B does not cover it, because a carry walk runs whole codeunits, and B's refused test would fail the walk.
- **Three sessions** on the same build, serve-entries, two workers, packs of at most 8 entries: `TS-off` (the switch unset), `TS-2` and `TS-doubling`. Only packed requests go in two steps, and one worker does not pack.
  No figure depends on whether the second lane starts in time: the first two procedures have one covering codeunit and are never split, so a prefetch has always come back before the first mutant that can be.
- **The 33 mutants, 25 killed and 8 survived, equal in the three sessions.** 20 can go in steps, with either value: the later steps are left out for 6 and sent for 14, and 2 codeunits run live.
- **What tells the two values apart** is the number of later codeunits in a mutant's step record. With `2` it is 2 for all 20. With `doubling` it is 3, or 2 for `KilledByB`, whose kill comes with the second step.
- **Pre-commitment of 2027-01-01 for the finer steps, written before any run of the changed leg** (R1453): the session `TS-doubling`, the procedure `KilledByB` and the test `B3_KilledByB` are new. So the table goes from 31 mutants
  (23 killed, 4 left out) to 33 (25 killed, 6 left out). Every older row keeps its verdict, its killing test and its record. `TS-doubling` has TS-2's warning set and TS-2's count of flagged tests, 1. The new test is not
  flagged. No other leg moves.
- **On a real project (the A/B of 2026-12-17, not part of this gate):** no verdict differed between the switch at `2` and at `count`. On 2,073 mutants 29.4 % fewer test entries were sent, and on 395 mutants that only lose, nothing was left out. The figures are in the spec's section 7a.

| Procedure | Mutants | Result | The later steps, with `2` and with `doubling` |
|---|---|---|---|
| `FillOne`, `FillTwo` | 8 | killed by `A3_Fillers` | never split |
| `KilledByA` | 2 | killed by `A4_KilledByA` | left out, 0 live |
| `KilledByB` | 2 | killed by `B3_KilledByB`, which comes with the second step of `doubling` | left out, 0 live |
| `KilledByD` | 2 | killed by `D3_KilledByD` | sent |
| `KilledByNone` | 2 | survived | sent |
| `FormatLength`, empty body and `exit(0)` | 2 | survived (the value is 0 anyway) | sent |
| `FormatLength`, the other two | 2 | al-runner refuses A's test under the mutant; killed by `D4_FormatLength` | sent |
| `CThenA`, empty body | 1 | killed by `C4_CThenA`, which only step 2 holds | sent |
| `CThenA`, the other two | 2 | A kills in step 1, but the kill counts start the walk at C: killed by `C4_CThenA` | left out, 1 live each |
| `KilledByTail` | 2 | killed by `B5_KilledByTail`, which runs alone after B's refused test | sent |
| `BeginIt` | 3 | survived | never split |
| `EndIt` | 3 | killed by `C3_ModeIsOff` in the carry walk (A leaves the flag set, C reads it) | sent |
| `IsSet`, empty body | 1 | survived | never split |
| `IsSet`, the negated return | 1 | killed by `C3_ModeIsOff` | never split |

- **The leg fails by name** (`judgeTwoStepsLeg`) on a missing or extra mutant, on any verdict or killing test, and on any step record that differs: whole, sent, left out, live, sent again, failed
  kill checks, later codeunits. `TS-off` must have no record at all. Then `TS-2` and `TS-doubling` are each compared with `TS-off` per mutant, texts included.
- **Warning set** (predicted, then observed for `TS-off` and `TS-2`), the same for all three: `[al-runner-v3-baseline-refused-cut, al-runner-v3-lanes-started, al-runner-v3-refused-cut-tail, alone-confirm]`.
- **Amendment of 2026-12-17, before any mutant of the leg was scored:** `al-runner-v3-test-data-off` is out of the warning sets of `TS-off` and `TS-2`. The first run (cd631d6f8, edge-c45721d7d) stopped `TS-off`
  after its baseline and scored no mutant. The app's manifests named a `platform`, taken over from leg SR. With it al-runner says that test data is off, because the gate never downloads demo data, and LethAL then
  stops if any baseline test did not pass (R904). `B4_RefusedFormat` (`B4_Refused` since R1522) is refused on purpose. Run directly in al-runner, the same app gives the note with `platform` and not without it, and the same result for each of
  its 22 tests. So `platform` is gone, and with it two more lines of SR's without a reason here: `features` and `TestPermissions`. The table and the other four warnings are as they were first written.
  The leg's setup changed once more the same day, with no expected figure: it also fixes the declared memory peak, as S1E-W2 does. A run of the leg alone had shown that the gate's 3 GiB slot held the second lane
  (`al-runner-v3-lane-memory-hold`). That run had scored `TS-off`'s 31 mutants, but it stopped at the warning check, before any was compared with the table. The runs of the leg alone, this one and the ones below, are no gate results.
- **First live result, 2026-12-17, leg TS alone** (edge-c45721d7d): as pre-committed.
- **Red checks on the live leg, the same day,** each with the send broken on purpose: step 2 always left out fails on the 14 `sent` mutants; a refused test taken for a kill fails on 4 (`FormatLength`'s other two,
  `KilledByTail`); step 2 never left out fails on the 4 `left out` mutants. **The breaks show only in the step records.**
  No verdict moved, because a left-out codeunit is asked for live. A gate that compared verdicts alone would have been blind to all three.
- **Not in the leg:** a hang (R164), and a kill that fails its check: a real al-runner with its fixed seed gives no flaky test. Both are in the fake-runner tests.

### Leg SA: a stopped test runs once alone (R1530)

The table and the counts were pre-committed in `itest/v3-stopped-alone-leg.ts` before the first run and have not changed. The test app has: in the first live run (2026-12-29) al-runner ran `S4`, so the leg had no stopped test and failed by name. A default itest leg, after TS, and in `V3_GATE_LEGS` since R1577. No baseline file: its table pins every row.

- **What it proves:** a test that al-runner refuses because of an EARLIER test runs once alone at baseline, and marks the survivors whose own statement it runs there. No other gate leg has such a test.
- **No fixture:** the leg WRITES an invented app (`SA_FILES`, ids 76400-76499) into its scratch folder. `S2_ChecksNothing` covers all of `Price` and checks nothing. `S3_TakesANumber` changes a number sequence that existed before the codeunit.
  `S4_StoppedAtTheRead` reads the sequence and is refused; alone it goes on, and calls `Price(2)`.
- **Why `S4` is stopped:** `S1_TakesAnotherNumber` takes a number of a second sequence under `AutoRollback`. al-runner's text says so: "no cell has a step under a TransactionModel other than AutoCommit, in an earlier test, S1_TakesAnotherNumber".
  Measured 2026-12-31 on edge-aebcadde0 and on edge 4b95b2943 (not gated then): the same text, word for word, and the leg passes on both. Until then `S1` wrote a row instead, which 4b95b2943 serves (R1589): the leg as it was reads `held` there.
- **The 8 mutants all survive.** Five are marked, by `S4` alone (lines 7, 8, 9 twice and 11). The three on line 10 are NOT: `S4` reaches their procedure but not their statement, so a mark by procedure fails the leg.
- **Counts:** 1 test refused, 0 of unknown reach, 0 not tried alone, 5 reached, 5 marked. The console line `reach of stopped tests (R1530)` comes once, with 1 refused, 1 run alone, 1 passed.
- **The baseline runs through a daemon,** as in a normal run with this transport: the step uses that daemon only. The second live run lacked the setting, so nothing was marked and the leg failed.
- **Warning set:** none (predicted).
- **When al-runner serves `S4`** (it has been asked to), the leg reads `held` with "SA: this build serves Stopped Tests.S4_StoppedAtTheRead ...: the leg has no subject", before anything else. Give it another test that is refused because of an earlier one.

### Leg KA: a kill is checked with its killing test alone first (R1453)

**Pre-committed 2027-01-01; its first live run (2027-01-02, edge-fae476988) gave exactly the table.** The table and the counts are in `itest/v3-kill-check-alone-leg.ts`, derived by hand from the sources there. A default itest leg, after SA, and in `V3_GATE_LEGS`. No baseline file: its table pins every row.

- **What it proves:** with `LETHAL_V3_KILL_CHECK_ALONE=1` a check of the killing test alone can settle a kill, and a kill it does not settle is not lost. A verdict alone does not show which check settled a kill, so the leg also pins the counts.
- **No fixture:** the leg WRITES an invented app (`KA_FILES`, ids 76800-76899) into its scratch folder. One test codeunit: `K1` sets a variable of the codeunit, which the later tests find set, and which a test that runs alone finds unset.
- **Two sessions** on the same build, serve-entries, one worker: `KA-off` and `KA-on`. Then `KA-on` is compared with `KA-off` per mutant, texts included.

| Procedure | Mutants | Killed in both sessions by | With the switch: the killing test alone | What settles the kill |
|---|---|---|---|---|
| `Confirmed` | 2 | `K2_Confirmed` | passes without the mutant, fails under it | the check alone |
| `PassesAlone` | 2 | `K3_PassesAlone` | passes under the mutant too | two whole pairs |
| `FailsAlone` | 2 | `K4_FailsAlone` | fails without the mutant too | one whole pair |
| `RefusedAlone` | 2 | `K5_RefusedAlone` | al-runner refuses it | one whole pair |

- **Counts of `KA-on`:** 8 checked alone, 2 confirmed, 2 passed under the mutant; for those 2 a second whole pair was sent, and it confirmed both. `KA-off`: all 0.
- **Warning sets:** none, in both sessions (predicted).
- **When al-runner serves `K5`'s call,** the count of kills that the check alone confirms rises to 4 and the leg fails by name. Give `K5` another refused call.
- **No other leg moves:** the switch is off in all of them.

### Leg CT: `--changed-tests` after an edit of the tests, then of the app

**Pre-committed; its first live run (2026-12-31, edge-add508f78) gave exactly the table, in 34 s.** The table is in `itest/v3-changed-tests-leg.ts`, derived by hand from the sources there and a second time by a reader who had not seen it. The sources are pinned by sha256 (`CT_SOURCES_SHA256`). Proven once (2026-12-31, edge-aebcadde0, 0cf9cfc43): a full run of each edited state gave the verdict predicted by hand for each of the 37 mutants. Killed / survived / no-coverage / error: 11 / 17 / 2 / 7 with the tests edited, 10 / 18 / 2 / 7 with the app edited too, where `Kept`'s `condition-true` survives. The script that compares them first reported 11 and 10 differences, because it wanted a killer's name with its codeunit; after that correction it reported none on the same two reports. The prediction was not changed. A default itest leg, after SA, and in `V3_GATE_LEGS`: `current` cannot move to a build that fails it. No baseline file: its table pins every row.

- **What it proves:** no other leg runs `--changed-tests` on a real al-runner. Each answer for an older kill occurs: held, lost, killed, in doubt, not known.
- **No fixture:** the leg WRITES an invented app (`CT_FILES`, ids 76500-76599) into its scratch folder. Five procedures of one shape, each with a test codeunit of its own, and codeunit R, whose one test calls `Doubt` and is then refused by al-runner.
- **`CT-full`,** the older run: 37 mutants, 25 killed, 10 survived, 2 that no test reaches. `Doubt`'s two survivors are marked by R's test.
- **`CT-tests`,** after an edit of the tests alone. Of the 25 older kills: 5 held (`Kept`), 5 lost (`Weaker`), 5 killed by the same test (`Stronger`), 5 in doubt (`Doubt`), 5 not known because the killer does not pass now (`Red`).
  Of the 6 older survivors that a changed test reaches: 1 killed by the new test, 3 not killed, 2 in doubt.
- **`CT-app`,** after an edit of `Far` too, compared with `CT-full` again: 0 held (R1565). `Kept`'s 5 are not known, because the app changed. One of them is really gone: `condition-true` now survives, although neither `Kept` nor its test changed. The other rows are as in `CT-tests`.
- **Survivors in doubt (R1583, `CT_UNJUDGED`):** each session has 10 survivors. `CT-full`: 2 reached by R's test, 8 not known. `CT-tests` and `CT-app`: 5 reached, 5 not known; their baseline also has the failed `E1_Red`.
- **Pre-committed 2026-12-31, before the run (R1579):** the reason in `Red`'s 5 rows of older kills, in `CT-tests` and in `CT-app`, reads "not judged: mutant covered by test(s) that did not pass at baseline (Changed E Tests.E1_Red), and by no passing test that this run uses for it". Before: "unsupported test type: mutant covered only by test(s) that did not pass at baseline (Changed E Tests.E1_Red)". No verdict, state, count or warning set moves, here or in another leg. No other leg pins a note of this kind, nor its new ending "and by no passing test that this run uses for it" (it was "and by no test that passed").
- **Pre-committed 2026-12-31, before the run (R1588):** in `CT-tests` and in `CT-app`, `E1_Red` is named in 8 rows each, because it is a changed test that does not pass.
  - The 3 "not killed" answers (2 of `Weaker`, 1 of `Stronger`) have the note "a test may reach it and did not pass, so what that test decides is not known: Changed E Tests.E1_Red".
  - `Weaker`'s 5 rows stay lost, with `E1_Red` beside them. Why they stay: `E1_Red` stands in another codeunit than their killer `B1_Weaker`, and nothing says that it reaches `Weaker`. The leg now reads the test beside a lost row; it did not before.
  - No verdict, state, count, exit code or warning set moves, and no other leg runs `--changed-tests`.
- **Warning sets:** `al-runner-v3-serve-flagged-unknown` alone in all three: the daemon serves the baseline of the codeunits that the cross-check does not sample.
- **When al-runner serves the refused statement,** the first session reads `held` with "the leg has no subject" (R1522, R1577). Give R's test another statement that al-runner refuses.
- **Not in the leg:** kills by time-out, kills that needed several codeunits, older errors, triggers, deleted tests, another LethAL, and a stop by the time budget. They have unit tests.

### Leg BT: a test that reaches the time limit at baseline (R1591)

**Pre-committed 2027-01-01, before the first run.** The table, the counts and the warning are in `itest/v3-baseline-timeout-leg.ts`. A default itest leg, after CT, and in `V3_GATE_LEGS` from its first day. No baseline file: its table pins every row.

- **What it proves:** LethAL leaves such a test out and goes on, and al-runner really does not run it again. No other leg has a baseline time-out with serve-entries. It is a leg of its own, because SA, TC, TS and CT read `held` once al-runner serves their refused test, and then judge nothing else.
- **No fixture:** the leg WRITES an invented app (`BT_FILES`, ids 76600-76699) into its scratch folder. One test codeunit: `A`, then `B`, which inserts a row and never ends, then `C`. The time limit is 5 s. On a cold al-runner `A` and `C` took 0 ms of their own (2026-12-31).
- **`BT-full`:** 17 mutants: 9 killed, 2 survived, 0 no-coverage, 6 error.
  - `A` kills 5 and `C` kills 4.
  - The 2 survivors are `unjudged`, reached by `B`.
  - The 6 errors are "not judged" and name `B`: 4 in a procedure that only `B` calls, 2 in the trigger of a table that only `B` touches.
- **`BT-resume`:** the same verdicts from the same store. The leg first deletes the 4 verdicts of `Other` and marks the run as unfinished. So 7 rows are carried, the 4 are measured again with the left-out list read from the store, and no baseline process runs.
- **A left-out test that still runs, with its row hidden** (R1094), gives the right verdicts and costs a whole limit in every request: 5 s in a baseline, 60 s or more with mutants. So the leg reads the time of each request. The first slow one stops the session and fails by name. Slow is 5 s or more at baseline, and 30 s or more in the warm-up and with mutants: half of that phase's own limit (`V3_MUTANT_STOP_MIN_MS`), so it moves with it. The text gives its time and the possible causes: that one, a list that LethAL did not send, or a busy machine. When LethAL itself stopped the run, its own words come first.
- **Warning sets:** `baseline-timeout-left-out`; in the resume also `resume-baseline-reused` and `resume-reusing-run`.
- **Time:** 31 and 33 s in two runs of the leg alone (2027-01-01). The baseline waits for the limit twice: once in the cross-check's process, once in the daemon.
- **R164 does not apply** (ruled 2027-01-01): it speaks of a hang-capable SITE, and here no mutant can hang, because the target has no loop. The endless loop is in a test. Two bounds: at baseline al-runner's limit stops the test after 5 s, and LethAL ends a call after 240 s (10 x 5 s x 3 tests + 90 s). `B` is sent with no mutant. No BC server is used.
- **An al-runner from before 2026-12-02 fails this leg by name:** it still runs left-out tests, so LethAL leaves none out there. There is no exception for it.
- **Not in the leg:** two workers, another time limit at the resume, and a test that needs what the left-out one left behind. They have unit tests.
- **Also not in the leg, and it looks as if it were:** a trigger whose table a passing test touches without hitting the mutated statement (R1433). Here only `B` touches the table, so the leg passes even without that rule (checked 2027-01-01). Its unit test in `orchestrator.test.ts` holds it.

### Leg KP: an answer's first entries stand after a kept refusal (R1429)

**Pre-committed 2027-01-01, before the first run** (`docs/superpowers/specs/2027-01-01-r1429-leg-kp.md`). The table and the figures are in `itest/v3-kept-part-leg.ts`. A default itest leg, after BT, and in `V3_GATE_LEGS` from its first day. No baseline file: its table pins every row.

- **What it proves:** in a prefetch answer without echoes, the entries before the first refusal that LethAL keeps its daemon after have the same verdicts as with echoes, and only the rest is sent again. No other leg takes that path: `keptParts` is 0 in each of them.
- **No fixture:** the leg WRITES an invented app (`KP_FILES`, ids 76700-76799) into its scratch folder. Four procedures; a changed condition in the third reaches `FindSet` on the Company table, which al-runner refuses.
- **`KP-echo`, then `KP-drop`:** the same session with echoes in every request, and with the echoes dropped by leg ED's two test hooks. Each has 31 mutants (19 killed, 8 survived, 3 no-coverage, 1 error) and 93 stored test rows, and the rows are equal one for one.
- **In `KP-drop`:** one answer of 40 entries has the refusal at entry 14 (the first is 0). So 14 entries stand (`keptParts` 1, `keptPartEntries` 14) and 26 go again, with their echoes. No event lists the ids of the entries that stood; the place of the refusal and the table show them.
- **The check after the refusal (R1604):** each answer that follows a kept refusal holds a row to compare with the baseline, so none is sent again on a fresh daemon: `armedRequests` 1 in `KP-echo` and 2 in `KP-drop`, every `unproven...` counter 0, `daemons` 2. The leg does not show a restart; unit tests do. No answer is thrown away with a refusal that closes the daemon (R1609): `discardedUnkept` and `warmupsDiscardedUnkept` are 0 in both.
- **The rows behind the refusal in its own answer (R1072),** pre-committed 2027-01-02 by reading the app: in each session 1 answer with such rows, 52 rows compared with the baseline, 0 of them different, 25 that cannot be compared (`behindAnswers`, `behindCompared`, `behindDiffer`, `behindOther`). In `KP-drop` it is the answer to the entries that go again.
- **When al-runner serves that `FindSet`,** the leg reads `held` with "the leg has no subject" (R1522, R1577), and `KP-drop` does not run. Give `ReadNothing` another statement whose refusal is in `V3_SERVE_SAFE_REFUSALS`, and pre-commit its text. It reads so only when that one mutant is killed by its own test and everything else is as pinned; a refusal with another text fails the leg.
- **Warning sets:** `al-runner-v3-test-data-off` in both. The app names a `platform`, because Company is a system table; no test needs demo data.
- **Not in the leg:** two workers, a passed .NET helper, and stop groups.
- **First run, 2027-01-01:** it passed on edge-fae476988 with every figure as pre-committed, in 23 s. It was also shown to fail on that build with the split switched off, with a wrong verdict in an entry that stood, and with the refused entry counted as standing, and to read `held` when the app's statement is one that al-runner serves.

## `--workers N` (R766 step b)

`lethal run --backend al-runner-v3 --workers N` (N 2 to 8) runs the mutants on N serve lanes of one backend. No gate
leg uses it: every figure on this page is N = 1 (no `--workers`). A run refuses `--workers > 1` by name when the
transport is not serve-entries, when the build's pin does not retire the §6 Sleep rule (R768's
`sleepRuleRetired`), or above 8; a new build needs its own pin before it is allowed. **Parallel pays on large
projects; each lane pays its own warm-up** (R781: four lanes' warm-ups cost about 62 s against 7 s for one, so a
small run is slower at N = 4; whole apps such as CDO and DC have very many procedure scopes and spread fully). Since R785 `--workers N` is an upper bound, and one `al-runner-v3-lanes-started` notice says how many of N started and why. **Since PR-99 (R1093) the prefetch is split across the lanes** (spec `docs/superpowers/specs/2026-11-16-pr96-split-prefetch.md`, r6). Each lane prefetches the procedure unit it takes, on its own daemon, and the owner prepares the batch once. A window holds N lanes' work (N x 600 s of estimated tests, N x 256 entries), so the time budget is still read about every 600 s of wall. No lane above 0 takes a unit before lane 0's session-first warm-up has passed and the lane gate has a reading; then a lane starts while any unit of its window is untaken (R785's pacing is off under the split). A unit's prefetch failure is blamed on the unit's first mutant. On the DO slice of R-984 run 13, N = 3 equalled N = 1 per mutant, with the mutant phase at 633 s against 1,025 s. Since PR-98 `--workers N` is allowed with `--resume`, and a lane beyond lane 0 starts only when the container's cgroup and the declared peak of the heavy-slot job (`LETHAL_HEAVY_CLASS_FILE`) have room for it, charged at the session's highest peak reading (no reading yet: no extra lane); with no cgroup limit, 10 GB of free host memory must stay free. The `al-runner-v3-lanes-started` notice names bytes per lane and the rule that limited the count. Under N > 1 the first latch
(`batchBlind`, `entriesRefused`) or session-stopping error ends the session with an error that names the cause and
the discarded mutants. Recorded: mutants that finished before the stop and come before the stopping one in manifest
order, and the stopping mutant only if N = 1 would have recorded it (a throw before its record discards it).
Earlier-index mutants still in flight at the stop are discarded too. Which stop comes first can depend on timing. The per-mutant table at
N > 1 must equal N = 1: R766's proof found D1 and the gift card identical at N = 4.

## Auto isolation and refused tests (R890, R896, R921, R927)

`"alRunnerV3.isolation": "auto"` (the default) decides per test codeunit from the baseline, as the owner's R890 ruling asks: a
codeunit moves to `method` only when its baseline shows it needs to. Until R921 that meant "`method` passes strictly more of its
tests". **R921 extends the rule, still decided by the baseline:** on a tie, a codeunit also moves to `method` when v3 refused one
of its tests by name at baseline and `method` loses none of its tests. Under `test` the refused test ran inside every mutant call
of its codeunit: it spoiled later tests that read its state (MasterDataManagement, R-914: 44 of 81 errors), and on the serve
default its row made the warm-up give up serve for the whole session (R916). Under `method` it is never sent, since it covers
nothing. Proof, on an invented app (coord R-922): serve then equals an all-one-shot run per mutant, verdict and killing test.

An explicit `"transport": "serve-entries"` run (only that; the default and the gate's own backends never do) sends one probe
request before the baseline: one NONE entry for the test codeunit with the fewest tests, on a daemon closed right after. It judges
only whether serve refuses every entry with one reason (`entries-batch-refused`), so such a run stops in seconds instead of
after the whole baseline (R927). No gate figure counts it, since no leg sets the transport source.

## A change to a run warning runs this gate before it is merged

Ruled 2026-12-22 (R1497): a change that adds, removes or moves a run warning (an event of type `warning`) runs the full v3 gate on its branch, and the gate
passes, before the merge. Each leg compares its warning codes with a committed set (`GATE_WARNINGS`), and whether a run gives a warning shows only in a run:
no unit test covers it. A set that has to change is pre-committed on this page first. R584 was merged without this, and the gate was red on master for every build.

## The pin and the update gate

- `/work/tools/al-runner-v3/current` points at the gated build; read `current/.gated` for which one. That file names
  the build, its sha256, the LethAL commit that gated it and, for a mechanical pin, `readingsFrom`. The backend refuses
  any build `.gated` does not name, and any build with no `.gated` that the gate manifest does not list
  (`AlRunnerV3UngatedBuildError`), unless `LETHAL_ALRUNNER_V3_CANDIDATE=1`.
- **Two tracks (the owner's rulings on [[R813]] and [[R814]]).** A plain `bun scripts/al-runner-v3-update.ts` is the
  daily run, under one lock:
  - **The way back (R1586).** `bun scripts/al-runner-v3-update.ts --back <build folder> --reason "<text>" --answer <question id>` is the
    only way `current` goes backwards. The id is that of kraken's or the owner's answer; the script checks its form only.
    - It takes the installed build as it is. It refuses by name when the binary, its version line or its .NET sidecar is not what the build's own `.gated` says, when upstream's order does not say `behind`
      (or cannot be asked: name the older build by its path meanwhile), when the gate lock is held, and when `current` is in use.
    - It marks the build that was left, in `<gate root>/left-builds.jsonl`. **While a mark is open, every candidate is gated and, when it passes, `held`.** A numbered
      release is not gated at all: the log and the MUST READ block name it, and the first daily run after the close looks at it. No gated-builds row is published either, also not one that was still waiting from before. The build that was left had passed its gate, so the gate does not see the fault, and a newer build would bring it back unseen. A re-gate of `current` is not held.
    - The marks are read by this script only, so a checkout from before R1586 does not see them. Run nothing but an up-to-date checkout after a `--back`.
    - A list of marks that cannot be read holds everything too. A person then repairs the line that the message names.
    - `--forward-again <left commit> --reason "<text>" --answer <question id>` closes that mark and moves nothing. A build held meanwhile then needs `--regate <newer master commit>` and `--edge-rejudge`,
      or `--main` again; a release that waited is gated by the next daily run. The build that was left comes back this way only when a copy of it is in `held/` or `failed/`. With several marks open, nothing moves
      before the last is closed.
    - A newer build is then judged by the older build's hand pin (`pinRootOf`). A reading accepted only for the build that was left shows as a difference and stops at a person.
  - **Edge moves `current`.** `current` follows edge, and only forward. The downloaded binary's commit must be `ahead`
    of `current`'s, or `identical` (GitHub's compare). `behind` or `diverged` is not gated and is logged for a person.
    A compare that fails is `infra-fail`, never "ahead". `--edge` runs this track alone.
  - **A release only joins the manifest.** A numbered release never moves `current`, whatever its outcome. Edge runs
    first, so a release is judged by the newest pin.
  - The version check accepts SemVer build metadata (`al-runner 3.0.0-alpha.4+edge.20261022 (57f1e4f98)`, R639 F1).
- **The mechanical pin ([[R814]]).** Every candidate is judged by `current`'s hand pin (`LETHAL_V3_PIN_FROM`), which is
  the prediction, committed before the run.
  - **It needs no masks.** The judges read only pin data, so this is exactly what a hand pin on shared readings gets.
  - **A pass needs no person.** `.gated` records `readingsFrom`, and one row goes into
    `packages/runner/src/al-runner-v3-gated-builds.json`.
  - **A build with its own hand pin is the next root.** Its `.gated` names its own pin, so the next candidate is judged by
    that one. Since edge-aebcadde0 (2026-12-31, [[R1580]]) that is main-10dd50ecb's readings with one field more:
    al-runner's #9914 puts `"flagged":true` on a failed, refused or skipped row too, and leg C's `refusal-cascade` compares
    such a row as text. Leg C's other pinned rows carry no such field.
  - **A row cannot move a verdict.** Its strict parse refuses any key but the fixed few, and `readingsFrom` must name a
    hand pin. `readingsDigest` binds the row to that pin: editing a hand pin fails `r814-gated-builds.test.ts` until
    a person deals with its rows (a release can be re-gated; an old edge row can only be removed, because that binary is gone).
  - **A pin that moved is caught twice.** R777's check re-gates `current` first when the pin file differs from `.gated`'s
    commit. And the receipt carries the digest the gate judged by: if that differs from this checkout's, the pass reads
    `infra-fail`, with no row and no move.
  - **What still stops it, unchanged:** a `held` row, a moved verdict, count or killing test, a new refusal or warning
    code, any `infra-fail`. A figure that moves still needs a pre-commitment first.
  - **The limit:** "new text" means text a pin holds. A contract fact's unpinned text is not compared, and no person now
    diffs the logs of a build that passes. The receipt and `gate.log` stay beside `.gated` (R805).
  - A pass records `pinApplied` in its receipt. A candidate that asked for a pin and applied none reads `infra-fail`.
- **The .NET sidecar (R886).** After a build PASSES, the script builds al-runner's `tools/dotnet-sidecar` for it. The
  sidecar is source only (no release or edge file holds it), so the script fetches the build's commit with
  `gh api repos/<repo>/tarball/<commit>`, unpacks only that folder into a new temp folder under the install root, and runs
  `dotnet publish <csproj> --configuration Release --output <build folder>/dotnet-sidecar` (SDK at `$DOTNET` or
  `/opt/dotnet/dotnet`; the working folder is a separate empty one, so the source's `global.json` pin to SDK 8 is not read).
  It takes about 6 s and needs no NuGet download. `.gated` records `dotnetSidecar: {file, sha256}` (the file relative to the
  build folder), the ledger row and the manifest row record `dotnetSidecarSha256`. **A sidecar that fails to build never
  changes the outcome:** the build still gates, and `.gated` and the row carry `dotnetSidecarNote` with the reason. A
  `--regate` keeps `current`'s sidecar, or tries again when it has none. The manifest parser reads both row fields and
  nothing else acts on them; `.gated`'s are read by the backend (the `--dotnet-sidecar` default) and by `doctor`. The gate
  itself PASSES no sidecar (its legs and K set `dotnetSidecar: false`) and runs a copy with none beside it. That does not make it
  free of .NET: for a .NET call al-runner would build and run the helper inside its own binary (R1351). No gate leg's AL makes a .NET
  call, so no leg, count or warning set moves. Legs SC and EM run with the sidecar on purpose: EM passes it, and SC's binary has it beside it. A re-gate of
  `current` keeps its sidecar only while the file has the recorded sha256; a changed or missing one is built again. Since PR-872 a session refuses a
  sidecar beside the binary whose sha256 is not the recorded one (`al-runner-v3-dotnet-sidecar-changed`), because al-runner would load it.
- **Every candidate runs K**, and a candidate's pass needs `K: pass`. A release never becomes `current`, so K is the
  closest it gets to a normal session. K's `gate-fail` or `held` is kept like any verdict. K runs in candidate mode, which
  relaxes only `unlike-bc`; a pin cannot hold that verdict, so such a build fails leg C and cannot pass.
- **The script's one commit.** `publishToMaster` adds ledger rows (`<root>/gated-builds.jsonl`) to the data file, from its
  own worktree (`/work/lethal-wt/al-runner-v3-pins`), `[skip ci]`, never forced. Each id goes once
  (`gated-builds.published`), so a row a person recalled is not put back. It checks each row against master's pins, by
  digest, as master's own script computes them (`--pin-digests`), and refuses a bad row alone. `current` does not wait for it, because `.gated` already carries the readings; that is also
  why a lane behind master still reads a new build.
- **A session resolves `current` once**, at its start (`resolveV3Binary`), so the move cannot swap the binary under it.
- **Users ([[R814]]).** The gate manifest is the `track: "release"` rows. A user installs the newest listed release, and
  `checkGated` accepts that exact binary (version line AND sha256) with no `.gated`. Anything else is refused, naming
  the install command. **That is a sibling build of the commit LethAL tracks:** its own binary, with its own gate run,
  usually at a different commit. Edge builds are not listed for users, because upstream replaces edge's assets in place
  and an old one cannot be fetched (`/coord/handoff/R-814/edge-fetch.md`). Only the linux x64 binary is gated.
- **First run after a change of the gate's reading of the pin:** R777's check re-gates `current` first when `.gated`'s
  commit does not read `LETHAL_V3_PIN_FROM`.
- **Candidate order (R586d): newest first.** The release track lists the releases above the newest listed one (the
  committed rows plus the ledger) and gates the NEWEST first, with a full gate. A `pass` ends the run: no older
  candidate is downloaded or gated. Anything else (`gate-fail`, `held`, `infra-fail`, or a skip because `failed/<tag>@<this
  commit>` exists) sends the run to the next older candidate. Each has its own record (`failed/`, `held/`, `infra/`).
  Versions compare by the alpha number as a number, so alpha.10 is newer than alpha.9. The heavy-job and memory limits
  are read before each gate. A `v3` tag the script cannot read is logged. `--edge` is one candidate, no fallback.
  Before R586d the order was oldest first, and a day with alpha.3 and alpha.4 both failing cost two gates before
  alpha.5 ran.
- **No longer measured (R586d).** Once a newer release passes, the older releases skipped that day get no daily
  verdict. Their last record stays in `failed/` (or `held/`), if it was ever gated, and is not refreshed. A release
  skipped that day is gated again only on a later day when every newer candidate fails to pass and it is still
  above `current`; once a newer release is `current` it is never a candidate again, so its record is final. When
  an older candidate passes after a newer one's `infra-fail`, the log says so (`<tag>: passed after <newer tag> was
  not judged (infra-fail) today`): the newer release has no verdict yet.
- **An edge is the build its name says ([[R1578]]).** `--edge` downloads right after it reads the release's name, before
  any re-gate of `current`. A binary whose `--version` does not name exactly that commit is refused
  (`al-runner-v3-edge-name-mismatch`): nothing gated, nothing kept, not marked seen. The next `--edge` tries again.
- `--edge-saved <dir>/edge-<commit>` ([[R1578]]) is `--edge` on a saved download: the folder holds the Linux tarball and
  SHA256SUMS, and its name is the caller's word for the build. What this page says of `--edge` holds for it too (the
  checks, the re-gate of `current`, the gate lock, the skip on load), except:
  - It refuses (`al-runner-v3-edge-saved-refused`) a build that is installed or in `held/` already.
  - Its mark in `edge.last-seen` is added to the live edge's, so the daily run gates neither again.
  - It exits 2 on anything but a `pass`.
- `--edge-rejudge <edge sha>` (R639) re-gates a KEPT edge binary at `.gated`'s current commit, never a new
  download, and never reads or writes `edge.last-seen`.
  - It refuses by name (`al-runner-v3-edge-rejudge-refused`) when `failed/edge-<sha>@<commit>` exists at all, or a
    `rejudge/` or `held/` receipt names this commit with an outcome other than `infra-fail`: `--regate` to a new
    commit first.
  - The binary comes from `failed/edge-<sha>@*/` or `held/edge-<sha>/`: each copy must be the bytes its receipt
    names, all copies one build, and its `--version` commit the argument. `gateOne` re-hashes it against that sha.
  - Outcomes are `--edge`'s at this commit, under new keys only: nothing that already exists under `failed/` or
    `held/` is moved or rewritten. The receipt and `gate.log` are also kept in `rejudge/edge-<sha>@<commit>/`. A
    pass writes `.gated` with `rejudgedFrom` and no `tarballSha256`.
- A new leg needs no manual regate ([[R777]]). Before the alpha path, `--edge` or `--edge-rejudge` gates a candidate,
  the script reads `V3_GATE_LEGS` at `.gated`'s commit (`git show`). If that commit lacks any of this script's legs,
  the log says `stale-gated` and names them, and `current` is first re-gated at the script's own commit, under the
  same lock. If that re-gate does not pass, `current` stays, and the candidate is judged at the script's commit (so
  on every leg). The script's commit must have the legs, be on `origin/master` (as the local ref knows it: the
  script does not fetch) and be newer than `.gated`'s; otherwise no candidate is gated and the run reads `skipped`:
  `--edge-rejudge` exits 2, and `--edge` does not mark the commit seen. `--edge-rejudge` runs its custody checks
  before any re-gate.
- Every gate path (the alpha path, `--regate`, `--edge`, `--edge-rejudge`) holds `<root>/.gate.lock`. A holder is
  live only when its `/proc/<pid>/cmdline` names `al-runner-v3-update`; a dead, reused, empty or unreadable lock is
  taken over unless a process still runs under the gate worktree. A skip is logged with the lock, its holder and
  the manual clear step.
- The script passes `LETHAL_ITEST_V3_CDO` to the gate itself: the caller's value, or `V3_CDO_DEFAULT`
  (`/work/lethal-wt/cdo-r396`). Without it the gate runs no D leg, and a receipt that lacks legs is `infra-fail`,
  with `why` naming the missing legs ([[R633]]).
- The D legs make every gate a corpus job, so the alpha path, `--regate` and `--edge` are all skipped for the day,
  with the reason logged, when 3 or more other heavy-job PROCESSES run container-wide (the guard counts matching
  processes, not jobs: one job can match more than once, which errs toward skipping; at most 3 heavy jobs, the
  gate included, since 2026-10-22) or `free -g` shows under 10 GB available. A
  skipped `--regate` or `--edge-rejudge` exits 2, so a `&&` chain after it stops.
- **`--refresh-rows <id>[,<id>...]` ([[R859]]): when a batch moves a hand pin's digest.** Run it in the BRANCH's clean
  checkout. For each named manifest row it finds the kept binary (`<root>/*-<commit>/al-runner`), runs that row's full
  gate at the branch's head by the row's own pin (`LETHAL_V3_PIN_FROM`), and only on that row's pass rewrites the row's
  `readingsDigest`, `lethalCommit`, `gatedAt` and `warnFacts` (all four from THIS gate's result) in the checkout's
  manifest. Before each write it checks that the checkout's head is still the head the gate ran at and that the id is
  still a row; if not it refuses by name and writes nothing, and the receipt says `refused: ...`. The receipt is
  written before the manifest, and a stale one for the same id and head is removed at the start. It refuses by name,
  before any gate, an id not in the
  manifest, a missing binary, a sha256 that differs from the row's, a row with no hand pin, a dirty checkout (tracked
  files) and a manifest not in the script's own format. A gate-fail, held, infra-fail or skip writes nothing. It holds
  `.gate.lock`, so it cannot overlap the daily run; it does not commit or push, and does not touch
  `gated-builds.published`, `current`, `.gated`, `failed/` or `held/`. It stops at the first row that does not pass.
  **A branch that changes the fixture symbols tar** (`FIXTURE_SYMBOLS_TAR`) is refused by the gate as an `infra-fail`
  (the worktree's `.alpackages` do not match the pinned tar): nothing is written. Land the tar change on master first,
  merge master into the branch, then run `--refresh-rows`; or split the batch so the tar and the digest move apart.
  Receipt per row: `<root>/refresh/refresh-<id>@<head>/refresh.json` (binary path and sha256, old and new digest, old
  and new commit), with the gate's `receipt.json` and `gate.log` beside it. Unlike `--regate`, the head need not be on
  master (`--regate` and the stale-gated path keep their origin/master refusal). Collision with the daily run: none
  while it runs (the lock); later, `publishToMaster` adds an id only when master lacks it, so it cannot undo or
  duplicate a refreshed row; the one remaining case is a text conflict if the daily run adds a row while the branch is
  open: merge master in and re-run.
- The evidence is kept. The gate's stdout and stderr go to `gate.log` beside the receipt, on every exit. Both are
  copied beside the outcome they gave: `failed/<tag>@<commit>/`, `held/<tag>/`, `infra/<tag>.receipt.json` and
  `infra/<tag>.gate.log`, `regate/<commit>.receipt.json` and `regate/<commit>.gate.log`, and on a candidate's pass
  beside `.gated` in the new build folder (R805; the latest candidate pass of that build: a later regate's evidence is in `regate/`, so read the receipt's `lethalCommit`), each file when it exists. A failed
  copy is logged and never blocks the verdict, `.gated` or the count. The log line carries the
  receipt's `lines`, and leg C's lines carry each non-passing fact's measured value. A `failed/` hit that skips the
  gate is logged too, with the `--regate` hint.
- In both, the checksum is checked before anything is extracted, and the gate runs at `.gated`'s commit, in a
  worktree it prepares first (`bun install --frozen-lockfile`, the native parser, the fixture `.alpackages` from
  the symbol tar pinned by sha256) or refuses by name (`al-runner-v3-gate-worktree-unprepared`,
  `al-runner-v3-gate-symbol-tar-mismatch`). Only a `pass` moves `current`.
- The fixture `.alpackages` are prepared by ONE function, `prepareFixtureSymbols`
  (`packages/runner/itest/fixture-symbols.ts`, R614). The gate calls it, and so does the itest itself at start,
  so a manual `itest:alrunner-v3` in a fresh worktree extracts them too. It extracts only the tar's members
  under `fixtures/sandbox-tests/.alpackages` and `fixtures/sandbox-data-tests/.alpackages` (no other fixture
  folder is written), then writes the tar's sha256 to `.fixture-symbols.sha256` at the worktree's root
  (gitignored). Folders already there are used when both exist and that marker equals the pinned sha
  (`FIXTURE_SYMBOLS_TAR_SHA256`). Both there with NO marker (extracted before R614): they are compared with the
  tar, file set and each file's sha256; equal, the marker is written and the run goes on. Anything else (a
  difference, a symlink, a wrong marker, one folder only) refuses by name, `al-runner-v3-gate-symbols-unverified`,
  naming the marker found, the sha expected and the one-time fix: delete both folders and the marker, and the
  next run extracts them from the pinned tar (with no tar there, the fix named is to supply the pinned tar, or
  to write the marker by hand after checking the folders). In the gate that is an infra-fail, retried next run.
  Nothing is deleted automatically, because the folders may have been put there by hand. The update log names
  the outcome on each gate run: `<time> <tag>: fixture .alpackages: extracted|verified|marked`.
- Every leg selection needs the two fixture folders or the tar, CDO-only legs (`D1`, `D1c`) included: the itest
  prepares them before any leg.
- **Other fixture `.alpackages` never reach v3 (PR-165).** al-runner v3 reads a test project's own `.alpackages`
  besides `packagesDir`. A full tar extraction (`compile:fixtures`, kraken's lane setup) leaves one in test projects
  such as `sandbox-names-tests`, and its Base Application 28.0 made v3 turn test data off for N1, N1E, N1S, WR and WRE.
  A fresh worktree passed (`/coord/handoff/PR-162/gate-n1-master-fresh.log`, `gate-n1-master-fulltar.log`,
  `gate-n1-no-namestests.log`). So:
  - **Backends built by `backendCfg`:** each gets its test dir through `v3GateTestDir`. A test dir under `fixtures/`
    with its own `.alpackages` is copied, once per run, to a temp folder without it. Used as they are:
    - the dirs of the gate's two prepared folders;
    - dirs without an `.alpackages`;
    - dirs outside `fixtures/`, such as a leg's scratch copy, which leg X (c2) edits after building its backend.
  - **The legs that copy a fixture test dir to scratch** (N1S, and the two order legs) copy it with
    `copyTestDirForV3`, without a stray `.alpackages`.
  - **The CLI leg** builds its backend through the CLI's own code from `sandbox-tests`, a gate dir, so it is not
    affected.
  - **A fresh worktree** has none of these folders, so its legs read the same inputs as before.
  - **With the whole tar extracted,** the full gate's default legs pass (`/coord/handoff/PR-165/gate-full-fulltar2.log`),
    so `compile:fixtures` and the gate can share a worktree.
- Re-pinning the symbol tar (a new `FIXTURE_SYMBOLS_TAR_SHA256`) refuses EVERY worktree whose two folders came
  from the old tar, not only the gate worktree: its marker names the old pin (`bdf460e2…` before R670), so the
  next `itest:alrunner-v3` or gate run there stops with `al-runner-v3-gate-symbols-unverified`. Nothing is
  deleted automatically (R614). The one-line fix, per worktree, by hand: `bun scripts/fixture-symbols-reset.ts
  <worktree>` (`--dry-run` first lists them), which deletes `fixtures/sandbox-tests/.alpackages`,
  `fixtures/sandbox-data-tests/.alpackages` and `.fixture-symbols.sha256` only when the marker names another
  pin; the next run extracts them from the new tar. Do it in `/work/lethal-wt/al-runner-v3-gate` before the
  `--regate`. A FRESH worktree extracts from `FIXTURE_SYMBOLS_TAR`, so it refuses
  (`al-runner-v3-gate-worktree-unprepared`) on any machine where that sha-named file is absent, until the owner's
  secret swap delivers the pinned tar and `scripts/kraken-setup.sh` keeps it under that name.
- Since R670 the tar is named by its pin, `/work/lethal/.kraken-local/fixture-symbols-<first 12 hex of the
  sha256>.tar`, so a rebuilt tar is written BESIDE the one older worktrees still pin and never replaces it. The
  pinned tar's file list is committed as `packages/runner/itest/fixture-symbols.manifest`, with the sha256 on its
  `# sha256` line. An ordinary unit test (`R670: symbolTarDrift`) checks that list against every fixture's
  `app.json`: each `LethAL_<name>_<version>.app` in a project's `.alpackages` must be a declared dependency at
  its fixture's current version, older or newer. So a fixture version bump without a tar rebuild fails CI, which
  has no tar. A second test, which runs only where the tar exists, checks the list against the tar itself.
- To rebuild the tar after a fixture bump, run `bash scripts/build-fixture-symbols-tar.sh <pinned tar> <repo>
  <scratch dir> <out.tar>` (it refuses an output that exists, and the path of kraken's `fixture-symbols.tar`).
  What it does: keep every non-LethAL member byte for byte; replace each LethAL copy
  with an `alc` build of the dependency's current source (`$LETHAL_ALC_DIR/alc /project:<target>
  /packagecachepath:<target>/.alpackages`), named `LethAL_<name>_<version>.app`, in each project that declares
  it; drop a project's copy of its OWN app (never a dependency, R148). Pack it reproducibly from the folder
  holding `examples`, `extensions` and `fixtures`: `tar --format=ustar --sort=name --mtime=@0 --owner=0 --group=0
  --numeric-owner --mode='a=rX,u+w' -cf <out> examples extensions fixtures`. The pack is reproducible from the
  same files, but `alc` is not byte-stable (two builds of one source differ), so the pin, not a rebuild, is the
  identity. Then write the tar as `fixture-symbols-<sha12>.tar`, update `FIXTURE_SYMBOLS_TAR`,
  `FIXTURE_SYMBOLS_TAR_SHA256` and the manifest (`tar -tf <tar> | grep -v '/$'`, under its two header lines),
  and `--regate` as above.
- After a re-pin merges and the gate worktree has re-extracted from the new tar, the old tar is no longer pinned
  by master. The lane that landed the re-pin deletes it, once no open worktree's `.fixture-symbols.sha256` names
  it. The original `/work/lethal/.kraken-local/fixture-symbols.tar` (`bdf460e2…`) is different: it is kraken's
  `secret_files` delivery, which `scripts/kraken-setup.sh` extracts into the main checkout, and kraken would put
  it back. Before R670, `scripts/kraken-secrets.ts` REBUILT that secret from the HOST repo's `.alpackages` on
  every run, which shipped stale copies from stale host folders and could never equal the pin (GNU tar's
  default format, host mtimes and owners). Since R670 the owner ships the pinned tar VERBATIM: `bun
  scripts/kraken-secrets.ts ... --symbol-tar <the pinned tar>` refuses a tar whose sha256 is not the pin, whose
  listing fails or is empty, or that drifts from `app.json` (`tarDrift`, the `symbolTarDrift` rule), then writes
  its bytes unchanged; without `--symbol-tar` it refuses by name. Alternatively the owner retires that
  `secret_files` entry. Since R670 `kraken-setup.sh`, in the main checkout only, also keeps each delivered tar as
  `fixture-symbols-<sha12>.tar`, the name the code reads. In a worktree with a `.fixture-symbols.sha256` marker
  it neither removes nor extracts the two gate folders, so another tar's files never sit under a stale marker
  that would read `verified`. The exact owner steps for R670 are in `/coord/handoff/R-670/owner-steps.md`.
- A leg's outcome comes from its error's TYPE, never its text:
  - `gate-fail`: a pre-committed figure differs, a contract fact or a defect fact reads `diverged`, or v3's
    coverage paths no longer join LethAL's (`AlRunnerV3CoverageJoinError`, a real behaviour change; in a user
    session the same error is a plain refusal);
  - `held`: every difference is a move toward BC or a named refusal; read the receipt's lines (a defect fact
    `defect-present` -> `gone` or `refused`; a leg-T known row to `error`/`runner-refused`; X (b) once v3 refuses
    the broken target with its parsed compile diagnostic, AL0118, while a crash, a signal or unparseable output
    stays `gate-fail`; a leg-T known row reaching its BC row). Kept under `held/` for re-pre-commitment, never
    blacklisted. A #5602 fix that refuses the broken target WITHOUT writing an `--output-json` document reads
    `gate-fail` (the safe direction: nothing is admitted); recover it with a LethAL change and `--regate`;
  - `infra-fail`: the environment (the CDO checkout guard, `al-runner-v3-itest-setup-does-not-compile`, an unset
    variable, an unmeasurable fact). Retried next run.
- A `gate-fail` goes to `failed/<tag>@<lethalCommit>`: final for that build at that LethAL commit only, so a
  LethAL fix and a re-pre-commitment can gate the same build again.
- The receipt must name the requested LethAL commit as the full, equal 40-character sha, record whether the gate
  worktree was dirty (a dirty `pass` is refused), and give its outcome from its legs over the exact leg set.
  Dirty means any tracked change, or any untracked file under `fixtures/` or `packages/` (it would compile into
  a leg); other untracked files are the gate's own outputs. `.gated`'s `lethalCommit` is also the full sha.
- `timeout-is-cpu` is GATE-ONLY: since r14b it runs one huge burn (2,000,000,000 steps) at the 2 s limit, pinned to
  the least busy core (R789): alone it must be stopped, and beside seven busy loops it must ALSO be stopped, with a durationMs over
  3000 ms AND over twice A's (a CPU-time stop is late in wall time; a wall-time limit with slack stops both calls
  together). A late A with under 75% of the CPU means the core was busy (R789): since R822 the fact picks the least
  busy core again and re-runs A, at most three runs of A in all, and a contended A reads `unmeasurable` only if all three
  were contended. No other reading retries, and B never does. It takes about 20 s (about a minute if A retries) and loads a core, so only leg C measures it, and a session trusts the gated build's record instead of re-burning (M1). That trust is per v3
  BUILD: a later LethAL change to how a call's timeout is sent (`v3CallArgv`, `stopSecondsOf`) is not covered by
  the old record and needs `bun scripts/al-runner-v3-update.ts --regate <commit>`.
- `.gated` names a commit on `lethal/r586`. The orchestrator merges with `--no-ff`, so that commit stays reachable
  from master.

## Per-build pins (R586c)

A build can have a PIN: the exact readings that differ from alpha.2's expectations and are known and accepted. Without a pin the gate runs as before.

- **Where.** `packages/runner/src/al-runner-v3-pins.ts` (`V3_BUILD_PINS`, `findV3Pin`; moved from `itest/` by [[R719]], because a session reads it too). A pin is code, so it is tied to a gated commit. The key is the pair (exact `--version` line, binary sha256): both must be equal. The itest prints `PIN <id> applies (version and sha256 equal)` as its second line, only when a pin applies.
- **Muting a session warning (R719).** A session mutes an `al-runner-v3-defect-gone` or `al-runner-v3-defect-refused` warning only when ALL four hold: the running binary's version line AND sha256 equal a pin (`findV3Pin`), that pin names the fact in leg C, the pin's outcome for it equals the outcome just read (`gone` for the six, `refused` for `duplicate-key-insert-raises`), and the fact's measured text matches the pin's pattern (and its extra check). The last three are one function, `pinnedFactMatches`, which the update gate's leg C uses too, so the mute is never wider than the gate's own pin match. Any other fact, another outcome, another measured text, another sha or no pin still warns. A pinned session prints one line instead, so it is never fully silent: `[lethal] al-runner-v3 pin alpha.5-07342060e covers 7 facts (#5700, #5788, R586c)` (or `pin edge-dcdf9e821` for the edge build; same facts, same issues). The rule is `pinnedDefectCoverage`; it only changes what is printed, never a verdict, and no gate figure moves. Tests: `r719-pin-warnings.test.ts`.
- **The rule (B1).** An entry passes only when the reading equals the pinned one. A pinned entry that does NOT match is never better than `held`: today's rule runs for it, and the result is forced to at least `held` (a `gate-fail` stays `gate-fail`). So alpha.2's old reading on a pinned build (the old defect, alpha.2's X (b) 7/1/1, all seven T rows `survived`) reads at least `held` (never `pass`), for a person to look at.
- **Patterns.** `measured` texts are built by `pinPattern` from the logged text: every regex character escaped, `{n}` a number, anchored, no flags. Facts are looked up with `Object.hasOwn`.
- **S5.** A pin for a build that is or was `current` is never removed: a later `--regate` of that build needs it.
- **Records (M5, R810).** A `LETHAL_ITEST_RECORD_BASELINE` request on a candidate build is refused by name, for every leg that records. On a pinned build a record may write only the rows already committed: it reads the file at `HEAD` with `git show` (the working copy is deleted first; no file at `HEAD` is refused), undoes the pin for leg T (a pinned key that does not read the pin, or is absent or repeated, is refused), and requires every row to equal the committed row, field by field, in order. Any difference is a failure that names the first differing row and field and the count, and writes nothing. Equal rows are written at the current identity scheme and the run exits 3 as every record does. An unpinned record is unchanged.
- **Record only on `current` (R849, R850).** Before any leg runs, a record request whose binary is not the resolved `current` (`LETHAL_ALRUNNER_V3_PATH` naming another build) is refused by name, `al-runner-v3-itest-record-not-current`. Seen live before the fix: a record on alpha.2 (a `.gated` build with no hand pin) wrote its baseline with nothing checking it. A candidate's own refusal stays as it was.
- **The route for a row to change on a pinned build (R849).** The run must equal something committed before it ran. Only the gate writes the baseline; never copy a run into a file (that is a mirror: it passes whatever the run said, a false kill included).
  1. Pre-commit each added or moved row's verdict, or show that it equals the BC row. Commit it as `packages/runner/itest/expected/<baseline basename>`, the same JSON form as a baseline, in its own commit BEFORE the run, to master from a scratch worktree like any pre-commitment. The code checks only that the file is at the run's HEAD, so going through master is the lane's job.
  2. In the same commit, edit `assertCounts` (legs L1, Y, MO, WR) to the new counts. Leg T's hand pins and `v3ReadingsDigest` move with a re-keyed pinned row or new counts, so that is a re-gate. New rows reach `tables.baseline.json` first.
  3. An added twin can shift a sibling's ordinal, so apply every re-key together.
  4. Delete the baseline, then record on `current` as in R332. A record with no build pin is refused (`al-runner-v3-itest-record-unpinned`): it would write unchecked and ignore the expected file. `main` captures HEAD's sha when it starts and reads everything from that sha, so a commit made during the run is not seen. When that commit holds an expected file, the record is checked against THAT; with none, against the baseline there, as before. `pinnedRowsDifference` is unchanged: every field, in order.
  5. An expected file that is not what HEAD holds (untracked, edited or deleted after its commit) refuses the record by name. So does a stale one, whose rows the baseline at HEAD already equals: delete it in the commit that lands the baseline. A unit test also fails verify for a stale or misnamed file under `itest/expected/`; with the folder empty it holds trivially, and the check itself is proved on an injected list.
  6. A refused record dumps the run's rows to a file in the system temp directory and names the path in the failure; `formatFailure` clips long text, so new keys cannot be read from the message. The dump is under a top-level key the baseline reader refuses, so it cannot be copied in as an expected file. Be honest about what it gives: it supplies keys and hashes, which can only come from a run. Verdicts and killing tests must come from the pre-commitment or the BC row, never from the dump.
  The hook `.claude/hooks/baseline-guard.ts` matches only `itest/<name>.baseline.json`, so a file under `itest/expected/` is not a frozen baseline and is left alone on purpose.
- **A one-off text re-key** can still use the owner relaunch: the owner restarts a session with `LETHAL_RERECORD_BASELINE=1`, a lane edits the file with Edit, and the gate confirms.
- **Two pins** (R756): `alpha.5-07342060e` and `edge-dcdf9e821` (`al-runner 3.0.0-alpha.5+edge.20261024 (dcdf9e821)`, sha256 `0e313935...03890`). They share ONE readings object in `al-runner-v3-pins.ts`, because the edge build was measured identical to alpha.5 on every pinned reading. A later difference for either build must split that object first, never edit it in place.
- **Unpinned builds** (alpha.2, alpha.3, alpha.4, and any other edge build) are judged as before; the judges get no pin argument.

**The pin table (both pins: alpha.5 `alpha.5-07342060e`, sha256 `fd4d6d40...51db2`; edge `edge-dcdf9e821`, sha256 `0e313935...03890`).**

| Entry | Pinned reading | As BC? | Cost |
|---|---|---|---|
| leg C `none-selected-exit` | gone: `exit 6, stdout 0 rows` | a CLI shape (#5613 fix) | none |
| leg C `quoted-name-unselectable` | gone: `exit 0` | a CLI selection fix (#5572); LethAL never selects by name | none |
| leg C `refusal-cascade` | gone: the plain `fail` row `later`, exit 1 | yes (#5610 fix) | none |
| leg C `sleep-is-noop` | gone: N=3 shape, no-flag wall under 1000 ms | verdict class only (r11 at 120 s); wall time is not BC's | none for verdicts, with the virtual-clock guard below |
| leg C `upstream-compile-errors` | gone: `exit 3 null` | yes (#5602 fix) | none |
| leg C `refusal-row-shape` | gone: BC's hub text, exit 1 | yes (R706, R712); #5700 stays open | none |
| leg C `duplicate-key-insert-raises` | refused (the deferred duplicate-key text), exit 7 | NO: BC fails the test; issue #5788 | lost kills, never a wrong verdict |
| leg T | seven rows (`Data Flag Ops` x3, `Data Key Probe` x4) `error` / `runner-refused`, counts 290 / 50 / 59 over 406 | NO: BC kills them; #5788 | 7 of 406 mutants read `error` where BC kills |
| X (b) | exit 3, `passed` 0 and `notRun` 0 present, no rows, non-empty `compilationErrors` | yes | none |

**Pre-commitment, R885 (2026-11-09): leg T's warning set gains `al-runner-v3-test-data-off`.** The gate opts out of downloads (`alRunnerV3.downloadDemoData: false`), and on `sandbox-data` al-runner then prints "test data is off: the demo data of build 28.0.46665.47126 is not cached and --no-download is set"; R885 surfaces that line as this warning, once per run. It is true and expected: the leg runs without demo data on purpose, and none of its tests needs it. Seen on the first gate run with R885, at 47f8b693 on edge-05d692e5e; every other leg's set is unchanged, and no verdict, count or killing test moved. Only `al-runner-v3/T` changes; the BC `tables/*` sets do not.

**Pre-commitment, PR-55 addendum 1 (2026-11-16, master 7d4f2688): leg X (d)'s warning set gains `alone-confirm`.**
- **Why:** X (d)'s sleep mutants are cut at their timeout, so `SleeperDoubles` runs alone for M0001 and M0005, and their
  kills are now confirmed alone (R1067). PR-55 emits one `alone-confirm` warning per such confirm.
- **Seen:** on the first gate run at 64100794 on edge-4ebfe7913, which failed on that mismatch before its verdict checks.
- **Predicted and confirmed:** every verdict, killing test and count of X (d) and of every other leg is unchanged, and only
  `al-runner-v3/xd-d` changes. The re-run at a1aae539 passed every leg, X (d)'s per-mutant checks included: M0001 and M0005
  are killed by `SleeperDoubles`, and M0002-M0004 survive.

**Pre-commitment, R1497 (2026-12-22, before any run with it): the warning sets of leg X (d), (e) and (f) gain `runtime-untested`.**
- **Why:** these runs mutate `scripts/r586-probe`, whose `app.json` names runtime 16.0. Since R584 (ead5aa7cd) a run on an app below 17.0
  says so once, at its start. The notice is true and does not depend on the al-runner build.
- **Exactly five sets change, by this one code each:** `al-runner-v3/xd-d`, `xd-e`, `xd-f1`, `xd-f2` and `xd-f3`. No other set, verdict, killing test or
  count moves. The probe's runtime stays 16.0.
- **Seen so far:** only in X (d), in a private gate of edge-53a5b8e20 at 61926c6ec, which failed on it and stopped the leg there. (e) and (f) are read
  from the code: the same target through the same function.
- **Confirmed for `xd-d`:** the full gate at a63a1a92d passed all 29 legs on edge-ea26b3cf3 and on edge-53a5b8e20. Nothing else moved.
- **`xd-e`, `xd-f1`, `xd-f2` and `xd-f3` are predicted, NOT run.** On both builds the Sleep rule is retired ("X (d): Sleep rule RETIRED"), and the leg ends
  after (d).
- **What would run them again:** a build on which the Sleep rule applies (`sleepRuleRetiredFor` is false). That is a build with no pin or readings that
  record `sleep-is-noop` as `gone`, or one whose own probe does not read it `gone`, so one that no longer does what BC does with `Sleep`. If that
  happens and one of the four fails on its warning codes alone, check this prediction first.

Leg T is judged against the committed alpha.2 baseline with the pinned keys overridden (`applyTPin`, S4).
- If a pinned key is absent, repeated, or its committed row is not the pin's `from`, the leg reads at least `held`.
  The default `from` is `survived`/`null`/`null`. Since R804 a row may name another `from`: edge-8078bcf49's
  Commit rows leave `no-coverage`. `coverageFiltered` follows the pinned verdict.
- On a pinned pass the alpha.2 baseline compare is skipped; the pinned compare has the same identity-scheme and R556
  checks.
- Rows equal to the pin but with other figures are a `gate-fail`. The figures are the counts and, since R804, the
  refused-test count: a pin may name `refusedTests`, default 3, and edge-8078bcf49's is 0.
- A pin miss names `T: pin-mismatch: <reason>` as its failure, with the unpinned judgement in brackets. On a build
  whose pin moves a figure, the unpinned judgement always fails on that figure.

**The virtual-clock guard (B2).** alpha.5 counts a Sleep toward `--test-timeout-secs` on a virtual clock, so a "3 s" stop can return after tens of ms. In the backend, when a MUTANT is active and a timeout row's `durationMs` is below its stop, the verdict is `error` / `runner-refused` ("stopped on v3's virtual clock", never scored). Baselines are unchanged. Upstream text: `/coord/handoff/R-586c/upstream-virtual-clock.md`.

**K and serve on alpha.5** (measured at LethAL `81e7f1b4`, alpha.5 as a candidate under the pin):
- L2, the full gate: 14 of 14 legs pass; K reads 3 / 12 / 4 over 19.
- L3, `serve-entries` (receipts `measure/L3r-*`): S1 3 / 12 / 4 with 0 differences; T 290 / 50 / 59 with 7 errors, the pinned 7 rows; D1 with 0 differences.
- L2b: alpha.3 and alpha.4 as candidates (no pin) both read `gate-fail` (D1 and D1c), as pre-committed in r18 table E.
- **Leg N1 under `serve-entries` fails on alpha.5**: for a dotted test name, v3 writes a serve row without `codeunit` and `method` (upstream [#5798](https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/5798)). alpha.2 has no serve-entries path. The serve path fails closed. It was opt-in until R761: since then it is the default where proven, an explicit serve-entries with a dotted test method name refuses by name before any test call (`AlRunnerV3ServeDottedTestNameError`), and the default falls back to one-shot for such names (re-measured on dcdf9e821, still unfixed). See [[R722]]. **Leg N1E (R722)** now runs exactly that case: the names fixture under `serve-entries`, whatever transport the run uses. Pre-committed reading on alpha.5: the session fails closed, and the error carries `the entries answer is invalid: a test line without v3's row shape: {...Codeunit<n>.Dot.Step...}` with no `codeunit` and no `method` in the line. That is `pass`. A session that completes, or a line that now has `codeunit` or `method`, is `held` ("re-pre-commit: upstream may have fixed #5798"). Any other error is `gate-fail`. N1E is a default itest leg (and so an agentflow sub-leg), and it is in `V3_GATE_LEGS` (alpha.2, with no serve-entries path, reads "not applicable"; S1E, R761, does the same). The itest still fails on anything but a pass, so `held` is never silent (`judgeN1Serve`, `r722-n1-serve.test.ts`). The virtual clock is upstream [#5793](https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/5793).

## Frozen figures

```json gate-figures
{
  "gate": "itest:alrunner-v3",
  "baselines": {
    "al-runner-v3.tables.baseline.json": { "killed": 318, "survived": 64, "no-coverage": 68 },
    "al-runner-v3.layout.baseline.json": { "killed": 8, "survived": 3 },
    "al-runner-v3.symbols-lethala.baseline.json": { "killed": 7, "survived": 4 },
    "al-runner-v3.symbols-lethalb.baseline.json": { "killed": 7, "survived": 4 },
    "al-runner-v3.multiobject.baseline.json": { "killed": 7, "survived": 1, "no-coverage": 6 },
    "al-runner-v3.wrapped.baseline.json": { "killed": 64, "survived": 39, "no-coverage": 13 },
    "al-runner-v3.recheck.baseline.json": { "killed": 4, "error": 4 },
    "al-runner-v3.tailcut.baseline.json": { "killed": 10, "survived": 1, "error": 1 },
    "al-runner-v3.shaped.baseline.json": { "killed": 4 }
  }
}
```

- Leg L1, `al-runner-v3.layout.baseline.json`: 8 / 3 / 0 over 11, as pre-committed (43115c78) (R855 added rows on 2026-11-07, recorded on a0825f1d9).
- Leg Y-A, `al-runner-v3.symbols-lethala.baseline.json`: 7 / 4 / 0 over 11, as pre-committed (R855 added rows on 2026-11-07, recorded on a0825f1d9).
- Leg Y-B, `al-runner-v3.symbols-lethalb.baseline.json`: 7 / 4 / 0 over 11, as pre-committed (R855 added rows on 2026-11-07, recorded on a0825f1d9). All three were recorded once under R332 on 2026-10-22, and each is identical per mutant to its .NET al-runner twin.

- Leg MO, `al-runner-v3.multiobject.baseline.json`: 7 / 1 / 6 over 14, as pre-committed (c2f67f0a), recorded once under R332 on 2026-10-24 (R855 added rows on 2026-11-07, recorded on a0825f1d9).
- Leg WR, `al-runner-v3.wrapped.baseline.json`: 64 / 39 / 13 over 116, as pre-committed (c2f67f0a), recorded once under R332 on 2026-10-24 (R855 added rows on 2026-11-07, recorded on a0825f1d9; R975 moved 6 rows to `no-coverage` on 2026-11-13, recorded on c8fe56e05; R976 moved 3 more on 2026-11-14, recorded on 736fc7677; PR-209 added 14 `condition-true` rows on 2026-11-19, recorded on 4ebfe7913 by R849's route, the BC twins' verdicts except WrappedArms' new row, refused like its siblings).

- Leg T, `al-runner-v3.tables.baseline.json`: 318 / 64 / 68 over 450, as pre-committed (R855 added rows on 2026-11-07, recorded on a0825f1d9; R975 moved 6 rows to `no-coverage` on 2026-11-13, recorded on c8fe56e05; PR-209 added 32 rows on 2026-11-19, recorded on 4ebfe7913 by R849's route, each at its BC twin's verdict). Its rows differ from
  `itest:tables`' baseline on exactly the 58 keys and transitions of the pre-commitment's list (41 Commit, 7
  duplicate key, 4 TestPage, and R975's 6 Data Main `OnValidate` rows that read `no-coverage` by line attribution).

## History
- 2027-01-02 (R1617: counts in the report, the warnings and the console corrected): **PASS, all 34 legs, at a32e04562 on edge-fae476988.** Every verdict table equals the next entry's. Apart from times, paths, random values and
  two reworded texts, one count differs: `TS-off` sent 7 warm-ups, before 6, which is timing (see the R1072 entry). Log: `/coord/handoff/PR-1083/gate-v3-a32e04562.log`.
- 2027-01-02 (R1606: baseline samples in fresh `serve` processes, opt-in): **PASS, all 34 legs, at fc90decd3 on edge-fae476988.** Leg DBM's third session, `dbm-fresh`, as pre-committed: 17 / 5 / 103 over 125, equal per mutant to the
  daemon session, one sample compiled again and one with a second run only, no fallback. Leg KP as in the next entry. Log: `/coord/handoff/PR-1054/gate-v3-fc90decd3.log`.
- 2027-01-02 (R1072: the rows behind a kept refusal in its own answer are counted): **PASS, all 34 legs, at 6d410164d on edge-fae476988.** Leg KP as pre-committed in both sessions: 1 answer, 0 of 52 compared rows differ, 25 cannot be
  compared. One session of leg RC has such an answer too, with no row that can be compared; all others have none. Against the next entry, apart from times, random values and the new counts, one thing differs: `TS-off` sent 6 warm-ups and 260
  entries, before 7 and 262. Its two workers shared the 12 blocks as 8 and 4, before 6 and 6, so one codeunit fewer was warmed up in a second process. That is timing: do not pin these two counts. Log: `/coord/handoff/PR-1076/gate-v3-6d410164d.log`.
- 2027-01-02 (R1453: finer prefetch steps, `doubling`, opt-in): **PASS, all 34 legs, at a2cebecb1 on edge-fae476988.** The first live run of `TS-doubling` gave exactly its table: 6 of 20 mutants left out, 14 sent, and 33 verdicts
  equal to `TS-off`'s, texts included. It left out 16 test codeunits and sent 25 prefetch requests; `TS-2` left out 12 and sent 19. This shows that the finer steps work, not that they save time. Outside leg TS the whole log equals
  that of the next entry, apart from times, paths, memory, random values and one test app that had been built before. Log: `/coord/handoff/PR-1070/gate-v3-a2cebecb1.log`.
- 2027-01-02 (R1453: a kill is checked with its killing test alone first, opt-in): **PASS, all 34 legs, at 9f9aac58e on edge-fae476988.** Leg KA's first live run gave exactly its table: 8 kills, equal with
  and without the switch, 2 settled by the killing test alone, 2 by two whole pairs, 4 by one. In the other legs the switch is off; the whole log equals that of a full gate at 3d5e5113c on the same build, apart from
  times, memory, random values, queue lines and the two legs which that one did not have (KP and KA). Log: `/coord/handoff/PR-1053/alone/gate-v3-9f9aac58e.log`.
- 2027-01-01 (R1609: a refusal in an answer that is thrown away closes its process): **PASS, all 32 legs, at a9ddb6ba3 on edge-fae476988,** as pre-committed: both new counts in the `serve-entries` line are 0 in all
  45 sessions, because no session throws an answer away. So this gate shows that nothing else moved; it does NOT show the new close on a real al-runner. The whole log equals that of the next entry, apart from
  times, memory, random values, a core number and the job's queue lines. Log: `/coord/handoff/PR-1060/gate-v3-a9ddb6ba3.log`.
- 2027-01-01 (R1604: an answer after a kept refusal that holds nothing to compare is not read): **PASS, all 32 legs, at 0cc202f3e on edge-fae476988,** as pre-committed: the new counts in the `serve-entries` line are 0 in
  all 45 sessions, because no session has a request after a kept refusal. So this gate shows that nothing else moved; it does NOT show the new restart on a real al-runner. The whole log equals that of the full gate
  before it on the same build, apart from times, memory, random seeds, folder names and headers. Log: `/coord/handoff/PR-1058/gate-v3-0cc202f3e.log`.
- 2027-01-01 (R1590: the report says when .NET calls ran with the nearest known .NET version): **PASS, all 31 legs, at 6867dd6f7, twice,** as pre-committed (the next entry).
  - On edge-aebcadde0: no session has the field `nearestDotnet`. All 45 reports equal those of the gate for R1588 (below) per mutant, and the warning sets are the old ones.
  - On edge 4b95b2943, run by path and not as `current`: all 45 reports have the field, none with an unknown list. The seven pinned counts are as written down, `dotnet-refusal-parses` reads `matches`, and
    `al-runner-v3-serve-flagged-unknown` appears nowhere. D1 and D1c, which were not pinned, have 21 flagged tests each. Every mutant row and count equals edge-aebcadde0's.
  - Logs: `/coord/handoff/PR-1031/gate-A-6867dd6f7.log` and `gate-B-6867dd6f7.log`.
- 2026-12-31 (R1590, the pre-commitment for the entry above): from edge 4b95b2943 al-runner takes the .NET version of the nearest BC build it knows and prints a line that
  says so; the gate runs offline, so every session of BC 28.0.46665.47126 has that line (measured for that build; D1 and D1c run another BC build, for which it is not measured, and they are not pinned). Expected on such a build: `dotnet-refusal-parses` reads `matches` (it now accepts the line together with a flagged
  pass); `al-runner-v3-serve-flagged-unknown` appears in no session; a session with a flagged baseline test has the new warning
  `al-runner-v3-nearest-dotnet`. No session's list of flagged tests is unknown. Seven sessions are pinned by the count of flagged tests that passed at baseline (`NEAREST_DOTNET_FLAGGED`): RC 3, TC-off 7, TC-on 7, TC-alone 0, TS-off 1, TS-2 1,
  xd-d 1. They were counted in the reports of the gate of 4b95b2943, written by a LethAL without this change. No fixture test calls .NET: the flags have other reasons.
  On edge-aebcadde0 no session has the field, and every warning set is the old one. No verdict, count or baseline moves on either build.
- 2027-01-01 (R1588: LOST and "not reached" in `--changed-tests` beside tests that do not pass): **PASS, all 31 legs, at e69598fee on edge-aebcadde0,** as pre-committed: in `CT-tests` and in `CT-app`, 8 rows
  each name `E1_Red` (`Weaker`'s 5 lost rows, and the notes of 3 "not killed" answers). Each session's report was kept: every mutant row and warning set equals that of the gate for R1579 (below).
  Leg SA's test source is new since that gate (R1589), and its result is the same. Log: `/coord/handoff/PR-1027/gate-v3-e69598fee.log`.
- 2026-12-31 (R1579: the note of a mutant whose only tests did not pass at baseline): **PASS, all 31 legs, at b2d7f56d8 on edge-aebcadde0,** as pre-committed: `Red`'s 5 rows in `CT-tests` and 5 in `CT-app` have the new
  text, and every count of leg CT is the old one. The whole log equals that of the gate for R1585 (below) apart from times, folder names, random seeds
  and the line on the fixtures' `.alpackages` (extracted in a new worktree, verified in the other). Log: `/coord/handoff/PR-1020/gate-v3-b2d7f56d8.log`.
- 2026-12-31 (R1585, the full gate): **PASS, all 31 legs, at f7aa336c7 on edge-aebcadde0,** as pre-committed; leg C has 63 facts and `dotnet-refusal-parses` reads `matches`. Each session's report was
  kept (`LETHAL_ITEST_V3_REPORT_DIR`): all 45 equal those of the gate for R1583 (f0575db34, same build) per mutant. New in the log is one plain line per session, "A test that calls .NET will be refused in
  this run": the gate runs offline, and al-runner's cache has no .NET version for its BC builds. The warning `al-runner-v3-dotnet-refused` appears nowhere, since no leg's AL calls .NET.
  Log: `/coord/handoff/PR-1022/v3-gate-1.log`.
- 2026-12-31 (R1585): leg C goes from 62 to 63 facts with `dotnet-refusal-parses` (kind warn, invented id 50940, one fresh daemon, one
  request). LethAL reads two texts of al-runner to say why a test that calls .NET was refused: the line at the start of an offline
  run, and the refusal itself. The daemon gets an empty cache and no downloads, so both texts must come and must be read as
  "offline" with the run's BC build. It needs no .NET helper: al-runner asks for the build's .NET version first. Anything else prints
  `al-runner-v3-dotnet-refusal-moved` with the texts and fails nothing: LethAL then quotes al-runner's reason. A build
  before aebcadde0 prints no start line, so it reads `diverged`. When the test does not get as far as .NET, for example because the app
  does not load, the fact reads `unmeasurable` with what came instead, an `infra-fail`. The text for a build that Microsoft's feed no longer has needs the
  network; only a unit test pins it. Measured with leg C alone, as predicted: edge-aebcadde0 `matches`; edge-add508f78 `diverged` with that
  line (no start line, and its refusal says "sidecar not built"), and the leg passes on both.
- 2026-12-31 (R1584: the report names the dependency packages a run used): **PASS, all 30 legs, at 57551b2ce on edge-aebcadde0,** as pre-committed. The whole log equals that of the gate for R1565 (below) apart from
  times, fresh seeds and the `timings` lines that a report folder brings: no verdict, count, warning set or baseline moved. The gate does not check the new field `dependencyPackages`, so each leg's report was kept
  (`LETHAL_ITEST_V3_REPORT_DIR`) and read: leg T lists Library Assert, D1 and D1c list the same packages as each other, and every other report has an empty list. Log: `/coord/handoff/PR-1016/gate-v3-57551b2ce.log`.
- 2026-12-31 (R1565: `--skip-known-survivors` is removed): **PASS, all 30 legs, at abe2b5f13 on edge-aebcadde0,** as pre-committed. The whole log was compared with the newest gate of the same build
  (661feb3a0, before the removal). Apart from times, paths, fresh seeds and the probe's cache, only leg SR differs: its five sessions for the flag are gone, and its lines no longer count `known-survivor`.
  No verdict, count or baseline moved. Log: `/coord/handoff/PR-1015/gate-v3-s2-abe2b5f13-aebcadde0.log`.
- 2026-12-31 (R1201; spec `docs/superpowers/specs/2026-12-31-r1201-stale-buffer-fact.md`): leg C goes from 61 to 62 facts with
  `stale-buffer-served` (kind capability, invented ids 50880-50882, one fresh daemon, one request). It asks whether al-runner saves a
  record that was copied twice through one variable, as BC does, or raises "not up-to-date". It is gate-only, and the reading rides in
  `batchFacts`, so each build's record says whether `staleBufferGuard` is still needed for it. **A raise on a build from before
  add508f78 is recorded** (`al-runner-v3-stale-buffer-raises`) and passes; **on add508f78 or a later build it FAILS the gate,** as
  does any other failure on any build; no answer is an `infra-fail`. Measured with leg C alone: edge-ea26b3cf3 `diverged` with
  that line, edge-add508f78 `matches`. On add508f78 the other 61 verdicts equal those of the full gate of the same morning.
- 2026-12-31 (R1532, R1533, R1534; spec `docs/superpowers/specs/2026-12-29-pr968-scheme-51-precommit.md`): the ten `al-runner-v3.*` baselines moved from identity scheme 50 to 51, by R332's procedure on `current`
  (edge-add508f78), through the pinned record rule. Each file changed by one line, the scheme: no key, verdict or text hash moved. Logs: `/coord/handoff/PR-968/`.
- 2026-12-22 (R1500, R1501; spec `docs/superpowers/specs/2026-12-22-pr963-scheme-50-precommit.md`): the ten `al-runner-v3.*` baselines moved from identity scheme 49 to 50, by R332's procedure on `current`
  (edge-ea26b3cf3), through the pinned record rule. Each file changed by one line, the scheme: no key, verdict or text hash moved. Logs: `/coord/handoff/PR-963/`.
- 2026-12-15 (PR-882, R1427; spec `docs/superpowers/specs/2026-12-14-r1427-v3-unreached-table-triggers.md`): a table trigger mutant in a table that no baseline test reached reads `no-coverage`. No figure moves, and none was
  expected to: no leg has such a table (0 mutants with attribution `all-green` in all 34 kept reports). **So a green gate shows only that nothing else moved, not that the rule works.** The rule's proof is its unit and session tests and
  leg C's facts about where coverage lines stand.

- 2026-11-21 (PR-301, GitHub #52, spec `docs/superpowers/specs/2026-11-21-pr301-step-amount-hang.md`): R1061's rule B also refuses `remove-assignment` of a step amount set before the loop (`Len := Step` before `while I < 10 do I += Len`). On `sandbox-optin` that removes the uncalled `SpinCopy` site, so DBM is 17 / 5 / 103 over 125 (was 104 over 126). No tuple or ordinal moved; no other fixture site moved.

- 2026-11-19 (PR-229, R1139; spec `docs/superpowers/specs/2026-11-19-pr229-r1139-cdo-slice-default-set.md`, amendment 1):
  D1 and D1c run the default set again, judged by the BC oracle extended on bc3 (`bc3-A.default`, `bc3-B.default`):
  - D1 and D1c equal to the oracle per mutant, with one state note and one kill pair per kill;
  - `operator-narrowed-run` left their warning set;
  - 6 old rows (3 per leg) name a different killing test than R594's. The verdicts are unchanged, and the cause is the
    kill ledger's promotion after a new mutant's kill, measured.
- 2026-11-19 (PR-209, spec `docs/superpowers/specs/2026-11-19-pr209-optin-default-on.md`, amendments 3, 4 and 7): `lethal.condition-true` and `lethal.blank-argument` became default operators, so every figure of a default run moved (S1 3 / 17 / 6 over 26, WR 64 / 39 / 13 over 116, T 318 / 64 / 68 over 450, DBM 17 / 5 / 104 over 126). Legs L1, MO, MOE, D1 and D1c run `--profile slim` (the default set from before PR-209), so their rows keep the old tables, and their warning sets now hold `operator-narrowed-run`.
  - Amendment 9: S1, S1E, DB, DBI, ISO and K count 3 / 17 / 6 over 26; S1E/DB `entriesSent` 54; K's no-coverage 6; WRE `entriesSent` 464, `pairRequests` 64.
  - Amendment 10 (owner ruling (b), q-20261119T154107-12f69ed1): leg T's moved counts move the shared readings digest (e8ce7f40 → df57baf0). The 7 manifest rows that passed a refresh (edge-4ebfe7913, 5a58a0f16, a184cfc79, 847b1fa5a, c8fe56e05, 736fc7677, 2bd87774f) read the new readings. The 11 older rows keep a FROZEN copy of the old readings under their own pin ids (`edge-d72d3197d-frozen-pre-pr209`, `alpha.12-d4bc8d3a5-frozen-pre-pr209`), labelled with the reason: edge-42af5d384 and alpha.12 fail leg C facts added after they were gated (R1000, PR-114a); the other 9 were not re-gated. A frozen pin is never chosen for a live run. Logs: `/coord/handoff/PR-209/regate/`.
- 2026-11-14 (R985, coord task R-971): `toggle-blank-temporal` 2.0.0, Date/DateTime stand-in `17540102D` (BC refuses every non-zero 1753 date in a table write, measured on `bc2`). `al-runner-v3.tables` recorded by R849's route on `current`, edge 847b1fa5a, byte-identical to its expected file (master 30c707d0): the 4 temporal rows re-keyed (operator major `|2`), IsDueDateSet's and IsTimestampSet's `mutatedTextSha256` moved to the new texts; no verdict or killing test moved; 298 / 54 / 66 unchanged. Pre-commitment `docs/superpowers/specs/2026-11-14-r985-temporal-standin-precommitment.md`, amendment 1. Logs: `/coord/handoff/R-971/`.
- 2026-11-14 (R976, coord task R-973): a block-grain trigger mutant (a body's `empty-block`) carries its first statement's `reachLine`, so R975's line rule decides it too. `al-runner-v3.wrapped` recorded by R849's route on `current`, edge 736fc7677, equal to its expected file (master ff096dd3): the 3 unwrapped twins' `OnOpenPage` `empty-block` rows moved `survived` → `no-coverage`; no kill moved; WR 62 / 28 / 12, its state notes three (M0089 dropped, amendment 1), WRE `entriesSent` 430. Leg T unchanged. Pre-commitment `docs/superpowers/specs/2026-11-14-r973-block-grain-line-precommitment.md`. Logs: `/coord/handoff/R-973/`.
- 2026-11-13 (R975, coord task R-965): v3 table, page and report trigger mutants are decided by per-test line coverage. `al-runner-v3.tables` and `.wrapped` recorded by R849's route on `current`, edge c8fe56e05, each byte-identical to its expected file (master e93d6aea): T's 6 Data Main `OnValidate` rows and WR's 6 unwrapped twin `OnOpenPage` rows moved `survived` → `no-coverage`; no kill moved. WR's counts 62 / 31 / 9, its state notes four (M0090 and M0096 dropped), WRE `entriesSent` 436, leg T's hand-pin counts 326 / 67 / 25; the manifest rows were re-gated with `--refresh-rows`. Pre-commitment `docs/superpowers/specs/2026-11-14-r965-line-attribution-precommitment.md`, amendments 1 to 4. Logs: `/coord/handoff/R-965/`.

- 2026-11-06 (R827, coord task R-836): `al-runner-v3.wrapped` and `.layout` recorded by R849's route on `current`, edge a0189c004. Five `Grow|lethal.empty-block` rows re-keyed because `Grow` gained a `#pragma` line; no verdict, killing test or other row moved. X (d)'s Sleep index is 1 + 5. Logs: `/coord/handoff/R-836/`.
- 2026-11-06 (R836, coord task R-848): the six `al-runner-v3.*` baselines moved from identity scheme 44 to 45, by R332's procedure on `current`
  (edge-d72d3197d), through the pinned record rule. Each file changed by one line, the scheme. The confirm run passed L1, Y-A, Y-B, MO, WR and T. Logs:
  `/coord/handoff/R-848/v3/`.
- 2026-11-06 (R810, coord task R-827): the six `al-runner-v3.*` baselines moved from identity scheme 42 to 44, by R332's
  procedure on `current` (edge-d72d3197d), through the rule that a record on a pinned build writes only the committed rows.
  Each file changed by one line, the scheme: no key, verdict or text hash moved. The confirm run passed L1, Y-A, Y-B, MO, WR and
  T. Logs: `/coord/handoff/R-827/v3/`.
- 2026-10-21: the gate head is 8a71e87d (master merged in, after three Opus build reviews and a merge review).
  All eight legs pass there (`/coord/handoff/R-586/gate/final/`), and `.gated` names alpha.2 (91253f2d6) at
  lethalCommit 8a71e87d. Earlier full passes are kept as history: 5eb544ef, 0c0d9f5b, d5bb7d2d and a6c189b6.
- 2026-10-21: leg C's first live run was BLOCKED. v3 alpha.2 runs a virtual AL clock, which made `sleep-is-noop`
  and the wall-clock `timeout-is-cpu` probe miss. The r6 delta restates both.
- r5 replaced leg X (d)'s target, because r4's control could produce no Sleep refusal at all.
- 2026-10-21: leg T's baseline was recorded on alpha.2 (91253f2d6), LethAL 0043dda1: record exit 3 at the
  pre-committed figures, with its 52 differences from BC's equal to the pre-committed list by key and by
  transition.
- 2026-10-21: D1's first attempt under r6 was an infra-fail before any mutant ran. It pointed at
  `/work/src/do-lethal`, which has no `Test/.alpackages`, so the contract probe's alc compile failed
  (`/coord/handoff/R-586/gate/r6/D1.infra-fail-no-alpackages.log`). It re-ran on `/work/lethal-wt/cdo-r396`, the
  same commit, and passed. The checkout guard above was then added, so that another checkout cannot slip in.
- 2026-10-22: the first daily update run gave two verdicts for the wrong reason, and it kept no receipt ([[R633]],
  `/coord/handoff/al-runner-v3-update/diagnosis-2026-10-22.md`).
  - alpha.3 was `infra-fail` because the script never passed `LETHAL_ITEST_V3_CDO`, so no D leg ran.
  - alpha.4 and edge-7739d8132 were `gate-fail`. The probe read upstream's fix of #5613 as a contract break.
  - r7 (16681485) made `none-selected-exit` a defect fact. The script now passes the CDO checkout, keeps receipts
    and `gate.log`, and guards the alpha path and `--regate`.
  - `edge.last-seen` was not cleared. edge-7739d8132 is the same upstream commit as alpha.4, so alpha.4's verdict
    stands for it.
- 2026-10-22: r8 (848371cb, R637) added the contract fact `dependent-fail-after-timeout-is-notrun`.
  - R612's warn fact merged first, so leg C has 25 facts: 8 defect, 16 contract and 1 warn. That is the count r8
    pre-commits for this order.
  - It costs about 3 s per leg C and per v3 session: one `--test-timeout-secs 3` call.
  - On alpha.2 it read `matches` in a standalone run of the same AL, ids moved (`/coord/handoff/R-637/r8-measure/`).
  - It then read `matches` inside leg C, on 53d06b01, before R612 merged (24 facts there; all eight legs PASS,
    `/coord/handoff/R-637/live/alrunner-v3-run2.log`). The 25-fact head is not yet run live.
  - R637 was closed by ruling: v3 already marks such a failure not trusted.
- 2026-10-22: edge-57f1e4f98 was gated by hand at de8f43e2 and gate-failed ([[R641]]): `refusal-row-shape` read
  `diverged` (#5608 fixed, with a text that is not BC's), `duplicate-key-insert-raises` read `unmeasurable` (#5623
  refuses a test that ends on a deferred duplicate key, which BC fails), and no session leg ran (the version
  pattern refused `+edge.20261022`). bc1 then measured BC's own texts (`docs/measurements/r639/`, two runs). r9
  (4995b8f6) restates the facts, and R639 adds `--edge-rejudge` and the gate lock. Leg C has 26 facts: 9 defect,
  16 contract and 1 warn. The 26-fact head is not yet run live.
- 2026-10-22: the edge rejudge of `57f1e4f98` at 711c94d9 gate-failed leg T on its counts (290 / 50 / 59, errors 7)
  before it classified any row, and X (d) read all five mutants `no-coverage` with no baseline verdict printed
  ([[R647]]). r10 (7bc0a1a5) moves leg T's judgement into `judgeLegT`, after the rows are printed, and makes X (d)
  print its baseline. No figure or baseline moves. The post-merge `--regate` and `--edge-rejudge` results are
  recorded in R647 after the merge.
- 2026-10-22: on edge, X (d)'s `SleeperDoubles` timed out at baseline, because edge counts its `Sleep(600000)`.
  bc2 measured BC's own Sleep under LethAL's baseline call ([[R649]], `docs/measurements/r649/`): 5 s passes,
  600 s gets no answer within the budget. r11 (338af789) changes that one literal to 5000. No figure, index size
  or baseline moves.
- 2026-10-23: r12 ([[R667]]) adds the contract fact `message-has-no-type-prefix`, so leg C has 27 facts: 9 defect,
  17 contract and 1 warn. Expected `matches` on alpha.2 (91253f2d6) and edge (57f1e4f98), INFERRED from R657's
  measurement (`/coord/handoff/R-657/measure.md`: no `<Type>: ` prefix on any of seven shapes, both builds). R657
  measured its own `PlainError`, not the probe's `Fails`, and the new Assert codeunit ran offline on alpha.2 only.
  It costs one extra one-shot call in leg C and none in a session. No other figure or baseline moves. The 27-fact
  head is not yet run live.
- 2026-10-23: [[R672]] (plan `docs/superpowers/plans/2026-10-23-r672-v3-refusal-prefix.md`) makes
  `message-has-no-type-prefix` read `V3_TYPE_PREFIX` instead of `AL_RUNNER_EXCEPTION_PREFIX` (deleted), the same
  prefix K1(a) and the v3 serve-keep rule read. Both probe texts have no `<word>: ` at the start, so the fact is
  predicted `matches` on alpha.2 and edge; still 27 facts. No figure or baseline moves.
- 2026-10-23: [[R675]] (plan `docs/superpowers/plans/2026-10-23-r675-v3-refusal-marker-anywhere.md`) deletes
  `V3_TYPE_PREFIX`. `message-has-no-type-prefix` now requires the exact starts `boom 5` and
  `Assert.AreEqual failed.`, which both builds write in all six logs (`/coord/handoff/R-675/measure.md` §3), so it
  is predicted `matches` on alpha.2 and edge; still 27 facts. K1(a), serve-keep and the two defect facts read the
  refusal marker anywhere: 0 of 13,773 stored kills and 0 stored v3 `pass`/`fail` rows hold it, so no verdict,
  fact reading or daemon count is predicted to move. No figure or baseline moves.
- 2026-10-23: [[R666]] restores L1's purpose as R349's stale-layout check on v3. R-654 S2's two red checks had each
  removed only one of the two coverage-index guards; L-R3 removes both and turns L1 red. No figure, baseline or leg
  code moves.
- 2026-10-23: r13 ([[R590]], coord task R-537) adds the contract fact `dependency-skip-line`, so leg C has 28 facts:
  9 defect, 18 contract and 1 warn. v3 leaves out a dependency it finds no source package for, and a call into it
  by id then fails with BC's missing-object text, which would score a kill BC never gives (measured on alpha.2 and
  edge, `/coord/handoff/R-537/plan.r1.md`). The backend now refuses the session on v3's skip line (one-shot calls,
  and the serve daemon's stderr after every request), and the fact pins that the gated build writes it. **The
  daily update gate (`al-runner-v3-update.ts`, `--edge`) now refuses a build that does not write that line.**
  Predicted `matches` on alpha.2 and edge; no other figure or baseline moves.
- 2026-10-23: r14b ([[R693]], coord task R-693) replaces `timeout-is-cpu`'s fixed burns. r6's counts stopped
  working that day: 55M steps now cost 1.6-3.8 s of CPU pinned to core 0 (r6 measured 1.5 s), so the short burn
  flipped between a pass and a stop with core-0 conditions, and every leg C and the daily update gate read
  gate-fail. A calibrated design (r14) also flipped in measured runs, because the burn's speed moved about 2x
  between the calibration and the burn. r14b needs no calibration: one huge burn (2,000,000,000 steps, never
  finishes), two calls pinned to core 0 at a 2 s limit. A (alone) must be a "Test exceeded 2s timeout." row. B
  (beside seven busy loops, killed in a `finally`) must be that row too, with durationMs over 3000 ms (1.5 times
  the limit; the burn gets about 1/8 of the core, so a CPU-time stop is late, a wall-time stop is at about 2000).
  Each call has a 60 s process timeout: a killed A reads `diverged` (no limit), a killed B `unmeasurable`. A
  missing row is `unmeasurable`; B not stopped, stopped at 3000 ms or less, or stopped at no more than twice A's
  durationMs (build review B1: a wall-time limit with slack, A and B both near 4000 ms), is `diverged`. Each busy
  loop is `taskset -c 0 timeout -s KILL 150 sh -c ...`, so a killed bun cannot orphan it. Measured offline on
  alpha.2 in five back-to-back leg C runs: A 2.0-2.05 s, B 16.0-16.1 s (about 8x A), all `matches`. Fact count unchanged (28).
  Predicted `matches` on alpha.2 and edge.
- 2026-10-25: the daily update gate HELD the edge build `3.0.0-alpha.5+edge.20261024 (dcdf9e821)` (sha256
  `0e313935...03890`) at 82a73bd1, as an unpinned candidate. Its readings are identical to alpha.5's pinned readings
  (leg C's seven facts, X (b), and leg T's seven rows with counts 290 / 50 / 59 over 406, errors 7); every other leg
  passed; K is skipped on a candidate by design. [[R756]] pins it as `edge-dcdf9e821` with those same readings
  (merged 6529c3cc). Re-gated as pre-committed (b8fcfeb7): `--regate 6529c3cc` of alpha.5 passed (every leg, K
  included); `--edge-rejudge dcdf9e821` at 6529c3cc passed (`PIN edge-dcdf9e821 applies`, the seven C facts and the
  seven T rows pinned, K skipped as a candidate), and `current` moved to `edge-dcdf9e821-dcdf9e821/`. Right after,
  `itest:alrunner-v3` on the new `current` passed every leg, K 3 / 12 / 4 over 19 with 0 differences from
  `bcdev.baseline.json`. Logs: `/coord/handoff/R-756/` (`regate.out`, `edge-rejudge.out`, `k-run.log`).
- 2026-11-14: [[R1000]] (coord R-989). edge-847b1fa5a reworded the `cascade-existing-state` refusal per kind; the keep
  list matched only the old text, so R-984's DO serve run fell back to one-shot at its warm-up. The entry now accepts
  the old text and both new ones (each re-measured clean on a kept daemon), and leg C's `serve-keep-reasons` runs
  the later families too, reading `unkept` (gate-fail) for a refused row no entry accepts, and `unmeasurable` (now
  infra-fail) for a request that returns no row. The new cases read as kept refusals on all 15 gated builds. Leg C
  keeps its 28 facts; no pinned figure moves (pre-commitment and addendum in
  `docs/superpowers/specs/2026-11-14-r1000-serve-keep-texts-precommitment.md`).
- 2026-11-17: PR-114a (coord PR-114, first half of [[R1106]]) adds the capability facts and leg DBM, with no
  behaviour change. Leg C goes from 28 to 36 facts: 9 defect, 18 contract, 1 warn and 8 capability, a new kind that
  fails the gate when it does not read `matches` and never refuses a session. `baselineBatchingFor` (pin flag, all 8
  `matches`, §6 Sleep rule retired) is false on every build because no pin carries the flag. Leg DBM is new (see its
  bullet). Predicted: all 8 facts `matches` on edge-4ebfe7913 (as probed in `/coord/handoff/PR-114/`); DBM passes with
  4 requests for 4 codeunits; every other leg and pin unchanged. Session contract probes take longer by the new
  facts' requests, and every cached probe is re-run once (the probe code hash changes). Pre-commitment:
  `docs/superpowers/specs/2026-11-17-pr114a-batching-capability-facts.md`.
