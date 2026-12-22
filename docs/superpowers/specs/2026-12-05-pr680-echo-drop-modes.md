# PR-680 design note and pre-commitment: the echo drop with a passed sidecar, with and without stop groups

_2026-12-22: partner names reworded in this file; names and object ids only, no figure or rule changed._

Status: r5b (coord PR-680, lethal-code, claimed 2026-12-05), before the rebuild. r5b answers the spec-adversary pass on
r5 (B1 the assembly dirs, B2 a positive helper identity and a warm cache, S1 a .NET call inside a reader, S2 warm-up
and an echoed request; orchestrator rulings 2026-12-05). r5 follows the smoke run of the r4 build
on `current` and R1351 (al-runner builds and starts an embedded .NET helper whenever .NET 8 is reachable; PR-688 made
every session keep its echoes). Orchestrator rulings, 2026-12-05: measure the shape production really has; scope r5 to
the PASSED sidecar (DO's shape), keep the stop keys; a passed-sidecar daemon must not also build or run the embedded
helper, as a precondition. r4 and its reviews are summarised at the end. Related: R1327, R1351, PR-679
(`2026-12-05-pr679-echo-drop.md`), PR-688, PR-442 (`2026-11-25-pr442-entry-no-cross-facts.md`), PR-676
(`2026-12-05-pr676-sidecar-channel-fact.md`), PR-342 (`2026-11-22-pr342-stop-groups-fact.md`), PR-56.

## Why
Since PR-688 no v3 session drops its group echoes: every daemon may run al-runner's embedded .NET helper, and no fact
measured the selector with it. R1327 step 3 (the saving on DO) needs DO's sessions to drop them. DO passes its sidecar
with `--dotnet-sidecar`. So r5 measures exactly that shape.

## What r4's smoke run and R1351 showed (the premise)
- r4's "plain" kind (a binary copy with no sidecar flag and no `dotnet-sidecar/` beside it) answered the `es` .NET call:
  al-runner built its embedded helper into the cache (`dotnet publish`) and ran it, even with `DOTNET_ROOT` unset and no
  dotnet on PATH. A helper-free daemon cannot be had in this container, so the plain kind and its `REFUSED` check go.
- The embedded helper's local build is not deterministic (three builds of one binary, three sha256s, one size), and a
  cache may hold a helper built by an older binary under the same folder key (R1351, a lead for lethal-bugs). So the
  embedded helper cannot be keyed by a sha recorded elsewhere. It stays a never-lifting state, like "no helper".
- A passed sidecar is a fixed file with a stable sha256. It can be keyed.

## Scope (r5)
- **Two keys:** `echo-drop:sidecar` and `echo-drop:sidecar+stop`. A request drops its echoes only when its EXACT set has
  its key `matches`. The sets `{}` and `{stop}` never lift (PR-688: the embedded helper); `echo-drop:stop` is gone.
- **Kept refusals stay out of scope** (r3, second review B1): a daemon holding one keeps its next request's echoes,
  PR-679's `kept` fallback unchanged. On do1 that is 12.6% of a partner project's mutant-phase requests (417 of 3,306; PR-658's do1
  run, `/coord/handoff/PR-658/do1/stderr.txt`); about 87% may drop with both keys `matches`.
- **Only the first requests of a daemon are covered, and the consumer enforces it** (r5 adversary S2; second pass S-a):
  The partner project's daemons serve about 33 requests each ON AVERAGE (do1: 105 daemons, 139 warm-ups, 727 prefetch and 2,579 live
  requests), but the mean hides many short-lived restarts: per request, its position on its own daemon
  (`serve-request-sized.daemonRequest`, do1's events, 3,198 mutant-phase requests) has p50 171, p90 428, p95 472, p99
  516, max 534, and 83.6% of requests come after position 40. do1 was a stopped, partial run, so a full run's
  long-lived daemons may go deeper: the probe depth is 600 (orchestrator, 2026-12-05), and the consumer's cap keeps
  anything past it safe. If the smoke run puts leg EM over about 20 minutes, the timing goes to the orchestrator before
  any cheaper shape. Each probe daemon serves one warm-up and then `ECHO_MODE_REQUESTS` = 600 requests (the planned shapes
  first, then the plan repeated with fresh resources to 600). The record holds that count (`echoDropRequests`), and the
  consumer drops a request's echoes only while its daemon has served no more than that many requests (warm-up
  excluded); a later request on the same daemon keeps its echoes, counted as `echoKeptDepth`. A carry that needs more
  requests than the record's count therefore cannot reach a dropped request.
- **The question:** on a daemon started with a passed sidecar and DO's assembly folders, with and without stop groups,
  does every entry's selector read its own resource, request after request, also after an entry that called .NET? The hash proves al-runner RECEIVED the resources; only a fact proves
  the selector READ them.

## The probe
PR-442's readers in this PR's own copy (ids 50810-50829, names `P680`, a mechanical rename pinned by a test; PR-442's
shared AL, `entryRequestBody` and `ENTRY_EXPECTED_ROWS` are not edited, so leg C does not move): e1 whole codeunit with
resource `MUT-A`, e2 cut through `A_Reader1` with `MUT-B`, in the three modes T-flag, T-plain, C-method.
- **One added call in the readers** (r5 adversary S1): DO's mutant entries load the selector AND call .NET, then the next
  entry reads the selector. In this PR's copy, `A_Reader1` does one `System.AppContext` SetData/GetData round trip AFTER
  it reads the selector, and then one call into the gate config's probe type, a type that resolves from the configured
  assembly folders (second pass S-b: DO's entries load types from that folder, so the probe must too). It reports both
  in its message: `dn=<the round-tripped value>` (it must equal its own entry's resource, second pass minor 1) and
  `asm=<the probe type's Assembly.Location>` (it must lie under one of the configured folders). It touches no selector
  state. So e2's read follows an entry that called .NET and loaded from the folders, in all three modes, with and
  without the stop. Pinned by its own test, beside the rename pin.
- **One kind: `passed`, started as DO starts it** (r5 adversary B1): `--dotnet-sidecar <the gated build's own sidecar
  dll>` and one `--dotnet-assembly-dir <dir>` per entry of the gate config's echo-mode assembly folders (a new gate
  config entry; on this machine it names DO's folder, `/coord/cache/bc28-service-windows`; the repo names no path). The
  same entry names the PROBE TYPE (assembly name and type name) that `A_Reader1` loads from those folders; the probe
  compiles with the folders as its assembly probing paths. A missing probe type is the same as a missing entry. The
  binary is the gated build itself (its own `dotnet-sidecar/` stays beside it, so this is the "passed AND beside"
  shape; see the consumer). **If the entry is missing or empty, the probe does not run and both keys read
  `unmeasurable`; it never falls back to zero folders.**
- **The folders' fingerprint:** the exact list of folder paths IN THE GATE CONFIG'S ORDER (each after `realpath`; code
  review m2: a type present in two folders loads from the first, and production passes them in config order), plus a
  listing hash: the
  sha256 of the sorted lines `<folder path>\t<relative path>\t<size>\t<mtime in ms>` of every file under each folder,
  recursive. It sees a file added, removed, resized or rewritten (mtime); a same-size replacement that keeps its mtime
  is not seen (second pass minor 2; stating it, as it is the hash's limit). The shared .NET framework under the dotnet
  root is not keyed. The output records the path list, the hash and the file count.
- **Daemons:** one fresh daemon per (replay off/on, mode, run N/P): 2 x 3 x 2 = **12 daemons**, plus the warm
  step's one daemon (below): 13 in all.
- **Each daemon first answers the backend's real warm-up request** (r5 adversary S2), built by the same code the
  backend uses, judged only for an answer (it carries its own echoes as in production).
- **Runs**, each on its own daemon, with FRESH resources per request, never used before on that daemon:
  - **N (no stop):** three requests: `MUT-Z`/`MUT-A`/`MUT-B` without echoes; then the same layout WITH its group echo
    entries, as the backend encodes them (`MUT-V`/`MUT-I`/`MUT-J`), judged by its own expected rows; then
    `MUT-Y`/`MUT-C`/`MUT-D` without echoes. Measures `echo-drop:sidecar`.
  - **P (stop):** PR-256's flags (`stopAfterFirstFailure`, one `stopGroup` an entry). Five requests: stop; stop WITH its
    group echoes (`MUT-U`/`MUT-K`/`MUT-L`); stop; one WITHOUT the stop in N's shape (`MUT-X`/`MUT-E`/`MUT-F`, code
    review S4); one WITH the stop (`MUT-W`/`MUT-G`/`MUT-H`, delta review). Measures `echo-drop:sidecar+stop`; the
    no-stop request is judged by N's table and is part of what the stop-session rule below needs.
  - The echoed request's expected rows (its echo entries' rows included) are written in this PR's contract code before
    the smoke run; the smoke run may only confirm their shape.
  - **The warm-up and the echoed request are built by the backend's own encoder** (second pass minor 4): `encodeGroups`
    in `al-runner-v3-entries.ts` (the `<key>|echo` entry before each group, calling the probe's selector codeunit as the
    backend's echo calls the session's), pinned by a test that compares the probe's body with the backend's encoding of
    the same groups.
  - Every request is judged at full strength: the rows, the selector on every reader that ran (the stopping one
    included), the 13 channels, the clean default on its first reader, the control, the hashes (code review S3).
- **The sidecar is live in the daemon at both ends of every request.** Two `es` entries per request: `s1` before the
  first reader entry and `s3` after the last (C-method: `s1`, e0, e1, e2, `s3`); the readers stay adjacent (code review
  B1). "Between" requests is request N's `s3` then request N+1's `s1` on the same daemon. Each `es` has its own codeunit
  (id 50829, the proof in 50818), its own resource holding a FRESH NONCE (never reused across entries, requests or
  daemons), reads it with `NavApp.GetResourceAsText`, round-trips it through `System.AppContext` SetData/GetData, reads
  `System.AppContext.BaseDirectory` (the helper process's own folder), and FAILS with
  `MEASURED sidecar=SC:<its own nonce> base=<BaseDirectory>`. It is judged by its own row only. In P runs each `es` is
  its own `stopGroup`. (No `cwd`: al-runner's .NET policy refuses every AL route to the working folder or the
  environment: `System.Environment` and `System.IO.Directory` were refused by the smoke runs of 2026-12-05, and
  `Path.GetFullPath`, `System.AppDomain` and `Diagnostics.Process` are denied in its `policy.txt` too. The per-daemon
  cache below replaces it.)
- **Precondition: the PASSED sidecar answered, positively** (r5 adversary B2; orchestrator 2026-12-05: if the embedded
  helper answers, no key may read `matches`):
  - every `es` row's `base` must equal the passed sidecar's folder (both sides after `realpath`, trailing separator
    ignored; second pass minor 3). The embedded helper runs from its build under `<cache>/dotnet-sidecar/<key>/`, so it
    cannot pass this;
  - **a cache per daemon, proved positively** (second pass S-c; orchestrator ruling 2026-12-05, after the smoke showed
    no AL can read the cwd): the warm step runs on `<root>/warm/`, and each of the 12 daemons on its OWN
    `<root>/d<k>/`. After each daemon closes, its own folder must hold a compile cache, `dotnet-sidecar/run/` (the helper's
    run folder) and the copied embedded build (below, same sha256); a daemon whose folder lacks any of them reads its key
    `unmeasurable`, with that folder's listing as evidence. A daemon that ignored `ALRUNNER_CACHE` leaves its folder empty.
    **Named limit:** production shares ONE cache across a session's daemons; the probe gives each daemon its own. The echo
    question is about state inside one daemon across its requests, so the answer is judged unaffected (ruling 2026-12-05),
    but a leak between daemons through a shared cache is not measured;
  - **a warm cache:** the probe creates fresh cache directories of its own (`ALRUNNER_CACHE`). Before the 12 daemons, one
    daemon of the same binary, started WITHOUT `--dotnet-sidecar` from a COPY of the binary in a folder of its own
    (`<root>/warm-bin/`, the copy's sha256 equal to the binary's, nothing beside it; else both keys read
    `unmeasurable`), answers one request with one `es` entry, so al-runner builds its embedded helper INTO
    `<root>/warm/`. (The smoke of 2026-12-05 showed why the copy: the real binary, started with no flag, loads the
    `dotnet-sidecar/` beside it (PR-685), so nothing is built; R1351's diagnostics used the same copy shape. Ruling
    2026-12-05: the 12 measured daemons keep production's shape, the real binary with its beside folder and
    `--dotnet-sidecar`.)
  - **A pool of 4** (`ECHO_MODE_POOL`, ruling 2026-12-05): the 12 measured daemons run at most 4 at a time, after the
    warm step. In sequence they took about 49 min (3:39-5:22 per daemon of 600 requests on `current`); each has its own
    cache, so parallel daemons share nothing a verdict depends on. The pool size is recorded (`pool` in the output,
    `echoDropPool` in `.gated` and the ledger row) as provenance; the consumer does not read it. A probe type naming a
    nested type (`+`) is refused at config parse (review M5).
  - **Time** (measured 2026-12-05 on `current`, edge-2dc353892): about 31 min (warm step 12 s, three pool rounds of
    9-11 min). `ECHO_MODE_TIMEOUT_S` = 5700 s, 3x, a safety bound (ruling 2026-12-05: the pool stays 4, heat is the
    binding limit).
  - **The long echo-free run** (review M4, ruling 2026-12-06: the sample must contain production's shape). One daemon per
    key, the production-default cell `LONG_NO_ECHO_CELL` = login replay OFF (`loginReplay` is off by default) and mode
    T-flag (`testIsolation: "test"` with `runSelectedOnly`, as LethAL's serve requests), keeps its first plan cycle (so
    request 2 is ECHOED) and then sends NO echo for the rest of its 600 requests; P's daemon keeps its stop / no-stop
    cycle. Every other daemon keeps its plan. The judge checks each daemon against its own plan
    (`echoModePlanFor`). What this costs: in that one cell, no echoed request after request 2; the other five cells keep
    them, and deep echoed requests are what a drop removes.
  - **Depth** (review M1, M2): a warm-up counts only once it reaches `runEntries`, and only a daemon's first warm-up is
    left out of its depth. The passed sidecar is hashed before its daemon is spawned (M3).
  - **The echo codeunit lives in the probe's TARGET app**, next to its selector, as production's `emitSelectorEcho` is
    written into the instrumented target (ruling 2026-12-06: the 31-min smoke of 2026-12-05 found that a tests-app copy
    cannot read `active-mutant.txt`, so every echoed request's echo row failed).
  - **Fail fast** (ruling 2026-12-05, after a 24-min run whose every request held the same refused reader; widened
    2026-12-06): the first measured request to complete (or the first daemon's warm-up), and the first ECHOED request
    to complete, are judged at once; a refused or misshapen reader row, or an echo row that is not `MEASURED echo=`,
    stops the whole run, closes every live daemon and reads both keys `unmeasurable` ("dead probe (fail fast)"), with
    that request's raw rows as evidence. Before each of the 12 daemons starts, that build
    (`dotnet-sidecar/<key>/`) is copied into the daemon's own folder at the same path, and the copied dll's sha256 must
    equal the warm build's, else both keys read `unmeasurable` (B2, orchestrator 2026-12-05: every passed daemon starts on
    a cache that already holds a built embedded helper). The warm step counts only when its `es` reads
    `SC:<its own nonce>` with a `base` that is NOT the passed sidecar's folder, and an `AlDotNetSidecar.dll` exists under
    `<cache>/dotnet-sidecar/` afterwards; else both keys read `unmeasurable` (the warm step did not happen, or the two
    helpers cannot be told apart by `base`). Where exactly the embedded helper's `base` points is recorded, not
    predicted. The 12 daemons then run on a cache that holds an embedded build, the shape a DO cache can have;
  - the listings are recorded in the output's evidence when a check fails.
  - **A helper switch inside a request is not seen** (second pass minor 5): `base` is read at both ends of
    every request and `A_Reader1`'s `dn` in the middle, so a switch between requests, or before the middle, reads
    `unmeasurable`; a switch after `A_Reader1` and back before `s3` would not. Stated as a limit.
  Any `es` failing these reads `unmeasurable` for BOTH keys.
- **Per-mode expected rows for the stop shape** (first review S4), in this PR's contract code: in T-flag and T-plain,
  `A_Reader1` fails (the stop), `B_Writer` and `C_Reader2` are skipped with the stop text, then e2 runs; in C-method
  the stop fires in e0's first reader and e1 (`B_Writer` alone) passes. Plus the `es` rows.

## The judge, per key
`matches` only when the precondition holds, and in every run the key covers (both replay settings, all three modes,
every request of each daemon, in the planned order: index and stop):
- the rows are exactly the expected ones (count, `entry`, names, order, the stop text on skipped rows);
- every reader that ran, the stopping one included, reads `selector = fresh =` its own entry's resource;
- every entry's `resourcesHash` equals LethAL's digest of what was sent;
- both `es` rows read exactly `SC:<their own nonce>` and `base=<the passed sidecar's folder>`, each judged by its own
  row only;
- the warm-up of each daemon answered; the echoed request's rows (echo entries included) are exactly its expected rows;
- the clean default on each request's first reader, and PR-442's positive control.
`diverged` prints `al-runner-v3-echo-mode-carry: <key>`; `unmeasurable` on no answer, wrong rows, an `es` row missing
or wrong, the precondition failing, a request out of plan, or a failed control. The output must hold exactly the two
facts, once each, each with `measured: true` only after its last check.
- There is no sidecar-free control run any more (none can exist here, R1351). The control is PR-442's in-entry positive
  control in every request, plus the clean default.

## Where it runs: leg EM in the update gate (decided, orchestrator 2026-12-05)
Only on a pass, after leg SC; never on a refresh or a private gate; it never changes the outcome.
- `timeout <T> bun <gate worktree>/scripts/al-runner-v3-echo-mode-facts.ts --bin <binary> --out <file>
  --assembly-dir <dir> ...` (one per gate config entry): the warm step, then 12 daemons, each a warm-up and then
  `ECHO_MODE_REQUESTS` (600) requests. `<T>` (`ECHO_MODE_TIMEOUT_S`) is set from the smoke run's measured time, at least 3x it. With no
  `--assembly-dir` the script writes both keys `unmeasurable` ("no assembly folders configured") and starts no daemon.
- The update script deletes `<file>` before the run. The output names the binary's sha256, the passed sidecar's
  sha256, the assembly folders' ordered path list, listing hash and file count, and the cache listing; the script
  refuses an output whose binary sha is not the build's, and refuses by name (a log line, no keys written) when the
  sidecar sha is not the sidecar the pass records, or when the folders' path list is not the gate config's.
- **The record:** each key is written into `echoDropFacts` (`.gated` and the ledger row) only when its output entry has
  `measured: true` and `matches`; with them `echoDropSidecarSha`, `echoDropAssemblyDirs` (the ordered realpath list),
  `echoDropAssemblyHash`, `echoDropAssemblyFiles` (the file count) and `echoDropRequests` (the requests per daemon
  measured, the consumer's cap). **Machine paths stay in `.gated`** (review S1, ruling 2026-12-06; R886: the
  committed ledger keeps no local path): `echoDropAssemblyDirs` and `echoDropConfigPath` are written to `.gated` only;
  the ledger row carries `echoDropAssemblyDirsSha` (sha256 of the ordered list joined with "\n") and the config's sha
  instead, and a ledger entry carrying either path is refused by name. A record with keys but no folder list keeps its
  echoes. A failed leg EM writes nothing. Never inherited:
  a refresh strips them all; a re-gate replaces them. `receiptEchoDropFacts` merges ED's key and leg EM's keys.
- Leg C, the itest legs and their frozen figures do not move; `v3ReadingsDigest` unchanged.

## The consumer (the backend)
In `sendInFlight`, after PR-679's condition 1 (the record) holds:
- **The request's set is read from the body as sent** (third review S3): encode WITH echoes and decide the stop exactly
  as today; read `stop` from that body's `stopAfterFirstFailure`; when the set's key allows, re-encode the same groups
  WITHOUT echoes, never re-deciding the stop; throw `AlRunnerV3EchoDropError` if the final body's stop differs.
- **`sidecar` is in the set only for a session that PASSES a sidecar** (`dotnetSidecar` set) whose sha256 equals
  `echoDropSidecarSha`, AND, when a `dotnet-sidecar/` is beside the binary, whose beside file (the one `.gated` names)
  hashes to it too (delta review m2). Any other session (no sidecar passed: the embedded helper; or another sha) has no
  liftable set and keeps its echoes, under PR-688's reason or the sidecar reason, counted in `echoKeptSidecar`.
- **The assembly folders must be the measured ones** (r5 adversary B1): the session's `dotnetAssemblyDirs()`, each after `realpath`, in its own order,
  must equal `echoDropAssemblyDirs` exactly, and their listing hash, computed by the same function once at session
  start, must equal `echoDropAssemblyHash`. Any difference (another folder, none, a changed file) means no lift, counted
  under the sidecar reason, and the status line names which of the two differed.
- **The passed sidecar is re-hashed at each daemon start** (r5 adversary, minor), not once per session; a daemon whose
  sidecar no longer hashes to the record keeps its echoes.
- The request drops its echoes only when `echoDropFacts["echo-drop:<set>"] === "matches"`. **In a stop session, a
  request sent WITHOUT the stop** needs `echo-drop:sidecar` AND `echo-drop:sidecar+stop` (it runs on a daemon that served
  stopped requests: P's third request), code review S4.
- A daemon holding a kept refusal keeps the echoes (`echoKeptKeptRefusal`). Condition 2 and PR-679's three fallbacks
  (cut, batch, kept) hold on every path.
- PR-688's embedded-helper reason stays for every session that passes no sidecar; `seams.noEmbeddedHelper` stays
  test- and leg-ED-only.

## Pre-commitment
- **On `current` after this lands:** both keys `matches`; the gate's outcome, legs, frozen figures, warning sets and
  receipt fields unchanged. Before this is final, the probe is smoke-run once by hand on `current` (in a slot from the
  orchestrator): each key's reading, every `es` value, the cache listing and the run time are recorded here. A reading
  other than `matches` stops at the orchestrator. **What the smoke run may set** (orchestrator, 2026-12-05): the
  timeout and the row SHAPE only (names, counts, which rows exist); never what counts as `matches`. Rows that disagree
  with this design are a finding for the orchestrator, never a table to update.
- **The smoke reading** (2026-12-06, `current` = edge-2dc353892, PR-680 at b426d06e7, pool 4;
  `/coord/handoff/PR-680/smoke-r5b9/`): `echo-drop:sidecar` **matches** and `echo-drop:sidecar+stop` **matches**,
  3600 requests judged each. Every `es` read its own nonce with `base` = the passed `<bin>/dotnet-sidecar/`; the warm
  step's embedded `base` was its own cache folder (`warm/dotnet-sidecar/a8916e04c73e268a/`); `A_Reader1` read its own
  mutant (`dn`) and loaded the probe type from the configured folder; every daemon's cache passed its after-check.
  29:09 wall, no fail fast, peak 0.95 GiB, acpitz >= 100 C in 15% of readings (max 101). The run before it (r5b8, 31:02)
  read both keys `unmeasurable` from the echo-codeunit placement above. After the review fixes (the long no-echo cell
  among them), the re-smoke (2026-12-06, PR-680 at 6a889a7f2, `/coord/handoff/PR-680/smoke-r5b10/`) read both keys
  **matches** again, 3600 requests each, 25:47 wall, no fail fast, peak 1.03 GiB, acpitz >= 100 C in 15% of readings
  (max 101).
- **`itest:alrunner-v3`:** no figure moves.
- **Red checks, each direction:** an echo codeunit outside the target app, and a broken echo row in the first echoed
  request that does not stop the run, each go red; a carry (the probe's selector made to cache across entries) reads `diverged` per key;
  a carry only in a P daemon's last request reads `diverged` for `sidecar+stop` only; a carry only across the reader
  that called .NET (e2 after `A_Reader1`'s round trip) reads `diverged`; a carry only after the echoed request reads
  `diverged`; an `es` row missing, an `es` value that is another `es`'s nonce, or an `es` whose `base` is not the passed
  sidecar's folder reads `unmeasurable` for BOTH keys; a warm step that built nothing, or whose `base` equals the passed
  folder, reads `unmeasurable`; a cache listing without the compile cache or `dotnet-sidecar/run/` reads
  `unmeasurable`; no assembly folder configured reads `unmeasurable` and starts no daemon; a broken control, a missing
  warm-up answer or a request out of plan reads `unmeasurable`; the consumer drops only on the exact set's key; a session
  with no passed sidecar never lifts; other assembly folders, none, or a changed file in them keep the echoes; a daemon
  whose passed sidecar no longer hashes to the record keeps its echoes; a stop session's request sent without the stop
  uses its real set and needs both keys; another sidecar sha (passed or beside) keeps its echoes; a kept-refusal daemon
  keeps its echoes; a stale output file, another binary's output, another sidecar's output or another folder list's
  output is refused.

## Answers to the reviews (r1 to r5, kept short)
- r5 spec-adversary (2026-12-05; orchestrator rulings): **B1**, DO passes `--dotnet-assembly-dir
  /coord/cache/bc28-service-windows` (do1's stderr) and the probe passed none: a gate config entry names the folders,
  the record keys their ordered realpaths (code review m2, orchestrator: order decides which assembly loads) and a listing hash (and file count), the consumer matches both, no entry means
  `unmeasurable`. **B2**, "nothing built" proved an absence in a cold cache: each `es` reports the helper's
  `BaseDirectory`, which must be the passed sidecar's folder; a warm step builds the embedded helper into the probe's
  cache first; the cache is judged positively. **S1**, no reader called .NET: `A_Reader1` round-trips AppContext after
  its read, pinned by its own test. **S2**, daemons serve about 33 requests in the partner project: a real warm-up first, one echoed
  request in each run, and the coverage limit stated in the scope. Minors: `--no-download` was already passed; the
  passed sidecar is re-hashed at each daemon start.
- r5b second pass (2026-12-05), no blocker: **S-a**, the consumer dropped echoes past the measured depth: 600 requests
  per daemon (first 40, raised after do1's depth figures), recorded, and a consumer cap (`echoKeptDepth`). **S-b**, the folders were keyed but never loaded from:
  `A_Reader1` loads the gate config's probe type from them and reports its `Assembly.Location`. **S-c**, the cache
  listing passed on the warm step alone: each daemon runs on its own cache folder, which must hold its compile cache,
  `dotnet-sidecar/run/` and the copied warm build after it closes (the AL `cwd` read of r5b was refused by al-runner's
  policy; ruling 2026-12-05). Minors:
  `A_Reader1` reports `dn`; the listing hash adds mtime and states its limit; `realpath` on both sides of `base`; the
  warm-up and echoed bodies come from `encodeGroups`, pinned; a helper switch inside a request is a stated limit.
- r4 smoke run (2026-12-05): all three keys `unmeasurable`, because the plain daemon answered the `es` call. The
  diagnostic found R1351. r5 drops the plain kind, the `es`-alone `REFUSED` check and `echo-drop:stop`.
- Delta review (r4 build): a fourth stopped P request; zero assembly dirs; a beside sidecar must also match; the
  beside-only status reason; the auto-load-only session never lifts (red check 5b). All carried into r5.
- Code review (r4 build): B1 the middle `es` hid the echo shape (removed, readers adjacent); S1 production argv; S2
  fresh resources; S3 full strength per request; S4 P's no-stop request and the stop-session rule; minors: plan order,
  exact fact count, kept reason.
- Earlier passes (r1 to r3): kept refusals out of scope (B1); one daemon per run (S3); several requests a daemon (S2);
  the echo decided from the body as sent (S3); the stop judge's per-mode table (S4); the sidecar sha (S5).
