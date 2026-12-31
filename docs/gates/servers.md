# BC gate servers

The BC gates run on the three BC on Linux servers, `bc1`, `bc2` and `bc3` (R589). CLAUDE.md
§"Integration tests" holds the rules for using them. This page holds the details. A fourth server, `bc4`, runs BC 29
and has its own proof table: see [bc4](#bc4-bc-29) below.

## The servers

`bc1`, `bc2` and `bc3` are BC 28.4 on server1 (`192.168.2.157`). Localization is W1, so the company is
`CRONUS International Ltd.` (not the DK `CRONUS Danmark A/S` that Cronus28 had). Tenant `default`, instance `BC`,
Basic authentication.

**`bc3` has another SQL image since 2026-12-15:** `bclan/mssql-fts:16.0.4305.5`, with Full-Text Search, the image that `bc4` has (kraken, q-20261215T203854-e6aa46c4; coord PR-894). BC stays 28.4.53241.56646.
- **Why:** an app with a text-optimized index (Continia Customer Onboarding 30.0.0.0) was refused there with HTTP 422. With the new image it installs.
- **Proof on it:** `itest:bcdev` reproduced its frozen figures on 2026-12-15, LethAL 40145eae6, after a full restart and setup (`/coord/handoff/PR-894/bc/prove-bcdev.log`). The other gates have not run on this image.
- **What changes:** a test that inserts a company no longer fails at once there. Such a test broke `bc4`'s tier (R1113). LethAL leaves these tests out of a BC run by default (`--keep-company-tests` runs them).

**`bc3` and `bc4` refuse new connections to the internet since 2026-12-15 21:03Z** (kraken, q-20261215T205838-51c398ac). Local networks, SQL, OData and the dev endpoint work.
- **Why:** tests of a real app asked an outside service for a login.
- **Every restart of `bc3` or `bc4` removes the block, and kraken puts it back.** After a restart, start no run with a real app (Document Output, Continia) there before kraken has confirmed it. The fixture gates do not need it.
- **`bc1` and `bc2` are not blocked:** no run with a real app there without asking first.
- **Comparing with an older run:** a test that fetched something now sees a refused connection, where it saw an answer or a login error.

**The default host moved back to server1** on 2026-11-05, after the owner's restart pointed the new configs at `bc1`
there (R806). All three are allocated to lethal, and every gate is proven on them under today's fixtures (R-813, see
the proof tables below). The allocation in `/coord/machine/allocation.json` was set by hand, on the owner's word: a
tentacle restart can empty it, and then every lease refuses with "not allocated to any project".

From 2026-10-26 at 03:00 UTC to then, the host was docker1 (`192.168.2.77`; owner ruling, R783), while server1 was
off. docker1 ran the same compose, image digests, ports, logins and BC builds (bc1 28.4.53241.56590, bc2 and bc3
.56646). It had 4 vCPU against server1's 22 cores, so gates that run many mutants took about 1.5 to 2.2 times as
long there; gates bound by fixed waits (hang, lease, verify) took about the same.

The host comes from one place, `packages/runner/src/bc-host.ts` (`DEFAULT_BC_HOST`, or
`LETHAL_BC_HOST=http://<host>` for every process). The setup script's configs, the out-of-use marker check and
`scripts/r658-hang-gate.sh` all read it. A gate refuses a config that still names the other known host
(`BcHostMismatchError`); rerun the setup script in that worktree. R783 holds the switch runbook.

| server | OData | dev endpoint | API |
|---|---|---|---|
| `bc1` | 7048 | 7049 | 7052 |
| `bc2` | 7148 | 7149 | 7152 |
| `bc3` | 7248 | 7249 | 7252 |
| `bc4` (BC 29) | 7448 | 7449 | 7452 |
| `bc5` (BC 29) | 7548 | 7549 | 7552 |
| `bc6` (BC 29) | 7648 | 7649 | 7652 |

`bc5` carries DOTests' second half beside `bc4`, with the same per-server control pin. `bc6` was lent on 2026-12-02 for
PR-605's P1-warm (the PR-585 prune spec) and has no pin, so it takes the control build the setup script pins for
bc1-bc3. Both are BC 29, so `all` never reaches them, and neither runs any gate in the proof tables below.

There is no BcContainerHelper and no Windows Docker context there: everything goes over the dev
endpoint.

## Setting a server up

`bun scripts/bc-linux-setup.ts --server bc1|bc2|bc3|bc4|all` (add `--dry-run` to see the plan). `all` is bc1, bc2
and bc3 only: bc4 (BC 29) is always named on its own, so a routine `all` never touches it. It takes the lease in
your lane: `--lane <lane>` if given, else your kraken agent identity (`KRAKEN_AGENT`); with neither it refuses
(R598).

**An out-of-use marker stops it (R669).** If `<coord>/machine/out-of-use/<server>.md` exists for any server
the run names, setup refuses the WHOLE run by name, in every mode, before it reads the login, takes a lease or
calls a server, and prints the marker. `scripts/bc-republish.ts` refuses the same way before its lease. The
clearing run sets `LETHAL_OUT_OF_USE_CLEARING=<server>` (that exact server only).

- **Set it on the one clearing command only, never `export` it.** Left set in a shell, it lets every later
  marker for that server through, and only the loud `!!!` line shows that it did.

Every BC itest refuses a marked bc1-bc3 the same way, in `printItestTarget`, BEFORE it prints its
`[itest target]` line, so a script that greps for that line finds nothing and fails closed. Only a gate
wrapper's own "in use" marker lets a gate through:
- the marker carries exactly one line `owner: <token>`, and the gate gets the same token in
  `LETHAL_OUT_OF_USE_OWNER`;
- the token is 32 lowercase hex, made fresh for each run (`openssl rand -hex 16`), and passed ONLY on the gate's
  command line (`LETHAL_OUT_OF_USE_OWNER=$T bun run itest:...`), never exported for the whole wrapper. A
  constant token is refused;
- a STOP marker must not carry the owner line, so the run's token cannot pass it.

A server other than bc1-bc3 has no marker and is never checked. A coord root whose `machine` directory does not
exist is an error, never "no marker": set `LETHAL_COORD_ROOT`.

**A refused upgrade can strip a server of a fixture tests app (R709).** BC recompiles an INSTALLED dependent from
the source inside its resident package. If a target change breaks that source, BC refuses the upgrade and may
fail to restore: the target is left uninstalled and the tests app is gone. Setup and `bc-republish.ts` now read
each installed dependent's resident source and compile it against the new target build BEFORE anything is sent;
a break refuses the whole run (`resident-dependent-breaks`, R-707), also when the new tests app is published
together with the target. A new tests app that publishes while its target is KEPT (a gate-deployed target) is
checked against the resident target (`dependent-vs-kept-target`). The safe manual sequence: (1) uninstall and
unpublish the dependent; (2) publish the target (after a gate run, with `--mint`, R605); (3) publish the new dependent build (R605: a same-version test-app republish is accepted after an
unpublish). To recover a stripped gate server: first the route without a restart (below, R1448), measured on scratch apps
only, not on fixture targets; if it fails, the owner restarts the server. Then re-run setup.

For each server it:

1. reads the login from `/coord/secrets/bc-linux.env`, which only the owner writes;
2. takes the coord lease for the server, and releases it at the end;
3. fills, or reuses when it is already complete, the shared symbol cache for the server's BC build
   (below), then writes one gitignored `fixtures/<fixture>/lethal.config.<server>.json` per gate
   fixture, whose `packageCachePath` names that cache, and the paired
   `fixtures/<fixture>/.vscode/launch.<server>.json`;
4. decides every app by its CONTENT, then acts (R599). It compiles every app a BC gate needs
   (`PUBLISH_PLAN`: `sandbox-probes`, each gate's fixture pair, and `sandbox-harden-answers`; a test
   app against the LOCAL build of its target), reads what the server holds for each (the
   `dev/packages` download and the automation API's extension rows) and prints one decision per app,
   with the rows it saw. Only if NOTHING was refused does it publish, in Dev scope over the dev
   endpoint: its pinned LethAL Control build first (`CONTROL_APP`, checked against
   `CONTROL_SHA256`; after a control-app bump, update both first), then the Continia apps with
   `--with-continia`, then each target before its dependents. Each published app is read back by
   version, raw sha256 and content digest, with exactly one installed row. One refusal anywhere
   means nothing is published. An app that was skipped or kept is NOT read again after the act
   pass (for example a test app whose target was just upgraded): `lethal doctor` is the only later
   check on it;
5. runs `lethal doctor` on every config it wrote.

`--predict` runs the decide half only: it takes the lease, fills the shared symbol cache if it is
empty (a read from the server into the write-once cache), compiles and prints every decision, and
writes no config or launch file, publishes nothing and runs no doctor. `--with-continia` splits the
same way: its reads (P1 and each Continia app's resident version) are in the decide half, its
publishes in the act half.

**How an app is compared.** alc builds are NOT byte-reproducible: two compiles of one source differ
in a random per-compile id in the package header (it is the automation API's `packageId`) and in the
build timestamp in `NavxManifest.xml` (`/coord/handoff/R-599/measure.md`, F2). So the raw sha256 of a
fresh build never equals the server's, and the setup compares a NORMALISED content digest instead:
sha256 over every zip entry, sorted by name, with that timestamp removed (`contentDigest` in
`scripts/bc-app-content.ts`). An app with navigation (a page with `UsageCategory`, a report or page
extension's action changes) varies in one more entry, `navigation.xml`: alc writes a random
`ControlGUID` per action, and lists a parent's self-closing `<ActionChange/>` children and its
self-closing `<Actions xsi:type="ActionDefinition"/>` children in no fixed order (measured over 5
compiles of all 26 fixture, example and control apps, `/coord/handoff/R-599/nondeterminism-5x-all.log`).
So inside `navigation.xml` ONLY, every `ControlGUID` value is blanked and each run of those two sibling
kinds is put in a canonical order (every element kept, duplicates included); nothing else in it, and
nothing in any other entry, is touched. With that, every one of the 26 apps compiles to one digest. It
refuses, rather than guesses, a package with no or two timestamps, no manifest, no entries or a
duplicate entry. The decision, in order:

| what the server holds | decision |
|---|---|
| nothing, and no extension row | `publish new` |
| anything but exactly one installed row at the downloaded package's version, or a package that cannot be digested | `refuse content-unknown` (the owner) |
| the same digest | `skip` |
| a lower version | `publish upgrade` (nothing removed) |
| the same version, other content (a target under an installed fixture dependent too; measured on bc2, R623) | `publish in place` |
| a higher version, a target a gate deploys itself (`gateDeploys`) whose resident build is instrumented | `kept` (setup only; R605 ruling (a)) |
| a higher version, anything else | `refuse above-build` |

"Nothing" means the dev endpoint answered 404: `residentPackage` in `scripts/bc-app-content.ts` reads only a
404 as absent, and any other failed answer stops the run (R624; bc3 measured 404 for an app it cannot hold,
`/coord/handoff/R-624/live/0-absent-status.log`).

A `publish in place` line names the zip entries that differ and both compiler versions, so a stale
SOURCE (`src/...` differs) is told apart from another compiler (only `NavxManifest.xml`,
`SymbolReference.json` or `DocComments.xml` differ). LethAL Control goes through the row check and
then `controlAction` on raw sha256: a higher or a same-version other-bytes control is now refused by
name (setup used to skip it). Two act-half failures print their remedy: BC's 422 "newer version ...
was already installed" (R605's installed-version record: `bc-republish.ts republish --mint
<fixture>`), and a test app refused after its target was kept as a minted build (run the target's
gate or `--mint` it, then re-run setup).

**A fresh gate worktree (R-936)** runs one command before any lease: `bun scripts/gate-worktree-setup.ts --server
bc1|bc2|bc3 --alpackages-from <checkout>` (or `--v3-only` for the v3 gate). It does the config step below, copies the
`.alpackages` `*.app` files of `sandbox-tests`, `sandbox-data-tests` and `sandbox-harden-tests` and the symbols marker
from the named checkout (server mode only: `--v3-only` copies none, because extra folders put the v3 gate in "marked"
mode and change legs N1, N1E, N1S, WR and WRE), builds the native parser when it is
missing or stale, and runs a pre-flight that exits 1 naming the first missing item. It never leases or publishes.

**A worktree that only needs the configs** runs `bun scripts/bc-linux-setup.ts --write-config-only --server
bc1|bc2|bc3|all`. It reads the secret file and writes the same configs and launch files, with NO server
call and NO lease. It refuses by name when the secret file or one of its two keys is missing, and never
prints the login. It reads the symbol cache's own marker to say, by name, whether the cache is filled for
that server: `symbol cache for bcN: <dir> (build <b>, <n> files ...; verified ...); server build not
checked (config-only)`, or `symbol cache empty for bcN: run setup --server bcN once`, in which case the
run fails and never claims gate-ready. It never asks the server which build it runs: with more than one
verified dir it takes the newest by its marker's `writtenAt`, and every line it prints says so.

### The hung-session stop is ON for mutant runs on bc1-bc4 (owner, 2026-11-15; PR-42)
The owner's yes for `--stop-hung-sessions` on our own servers is given (q-20261115T202541-baaa349b), while
LethAL's product default stays off. So every `bcdev` section the setup scripts build for `bc1`-`bc4`
(`bcdevSection`, also used by r560c's credit-limit config) carries `"stopHungSessions": true`, and every
`lethal run --backend bcdev` or `lethal verify` with such a config, or a copy of its `bcdev` section (how lanes
build per-task configs), has the stop. bc-demo's config does not, and a config with an `envTool` section ignores
the field (the environment it provisions is not our server).
- **No gate moves.** The gates build their backend from named config fields and set the stop per leg
  (`itest:hang` keeps its OFF leg); none reads this field, and none starts a run through `lethal run`.
- **After this lands, rewrite your configs**: `bun scripts/bc-linux-setup.ts --write-config-only --server <bcN>`
  in each worktree (`--server all` covers bc1-bc3 only; bc4 needs its own run), and copy the new `bcdev` section
  into any per-task config. An older config without the field still needs `--stop-hung-sessions` on the command
  line. To check a run: its `--progress-out` events' `run-configured` line says `"stopHungSessions":true` (the
  report names the stop only in a caveat, when a mutant was `timeout-killed`).
- **Results can differ from a run without the stop.** A hung mutant is now scored `timeout-killed` instead of
  stranding its tier, and `--resume` with the stop on re-runs stored `timeout-killed` rows. A campaign stage frozen
  on bc1-bc4 without the stop may therefore differ under `campaign compare` where it had a stranded mutant.

### The shared symbol cache

A gate's instrumented compile reads `bcdev.packageCachePath`, and nothing on the bcdev path downloads
into it: `BcDevMcpBackend` compiles against R552's private copy of it plus `CONTROL_APP`, and its
plain-check compile reads it directly. So the configs must name a FILLED cache. It is
`/coord/cache/bc-symbols/<server>/<build>-<hash8>/`, shared by every worktree, where `<build>` is the
version of the `Microsoft System` package the server serves and `<hash8>` is a short hash of the set of
package names the dir holds, so a new Microsoft dependency on the same build gets a new dir. Measured: alc compiles a fixture against a read-only
cache (dir 0555, files 0444) with no error (`/coord/handoff/R-599/symcache/alc-readonly-cache.log`).

- **Microsoft packages only.** The dir is keyed by the BC build alone, so anything else in it would be
  served stale for good after it changed: R-553 found a leftover `lethal-control.app` in bc1's old
  per-worktree cache. A package enters only when its NavxManifest (not its file name) says publisher
  `Microsoft`, and the verifier refuses a dir that holds anything else. LethAL Control comes from
  `CONTROL_APP` and its pinned sha256 (R552's copy adds it), a test app's target symbol from that
  compile's own private cache, Continia from cdo's own package dir.
- **Write-once.** A fill downloads into a temp dir beside the build dirs, writes `cache-complete.json`
  (server, build, time, file count, and per package its id, name, publisher, version and sha256),
  makes it read-only, and only then renames it into place, so a crash can never leave a writable
  complete dir. The completed dir is never modified or deleted. A fill that finds the dir complete uses
  it (it downloads `System` only, to learn the build); one that finds it incomplete refuses by name and
  leaves it alone. Two fills racing: the second rename fails, and the loser verifies the winner's dir.
  The verifier also checks that `System`'s own version is the marker's build, accepts regular files
  only (a symlink is refused), and never throws: an unreadable dir is listed as unverified.
- **A new BC build gets a new dir.** Old dirs stay; nothing prunes them yet. A leftover
  `/coord/cache/bc-symbols/<server>/.tmp-*` dir is a fill that died part-way; it is never used, and it
  is safe to delete when no setup is running.
- What it holds: `System` plus every Microsoft dependency of a `PUBLISH_PLAN` target (today `System`
  alone). A dependent's own symbols are not put there.

The databases are in memory. Restarting sql and BC together, or a server1 reboot, resets a server to a fresh CRONUS with no LethAL app
on it. An NST-only restart KEEPS the database (2026-11-06, `bc1`): apps, schema and records stay, and setup still refuses a stranded row. The
script is idempotent, so after a full reset re-running it is the fix. A local quarantine record outlives either, so clear it after the recycle
with `lethal clear-quarantine --config <path>`.
- **bc3's Continia stack is lost too.** Republish it with `--with-continia --accept-build 28.4.53241.56646` (R594's
  accepted build). The 22-23 Oct restart needed this; R679's stop message now names the flag.
- **A server with an out-of-use marker** needs `LETHAL_OUT_OF_USE_CLEARING=<server>` on that one setup command
  (R669).
- **Before runs of several hours,** ask kraken for 4 GB for the server's SQL. Restart BC between long runs, and read SQL's connection memory
  after it: an old connection can stay. Why: R1319. Gates of minutes do not need this.

`scripts/bc-republish.ts` publishes named fixtures on their own. Every one of its modes works only
under a coord lease in your own lane (`--lane <lane> --token-dir <dir>`, both required):
- `republish --server bcN [--predict] [--mint <target>]... <fixture>...` compiles the named apps,
  then decides each by the same table as the setup (in `republish` mode, so nothing is ever
  `kept`: a target above its build is refused with the remedy `--mint <fixture>`), and publishes
  only if nothing was refused, reading each back by version, raw sha256 and digest. Installed
  dependents are looked up over EVERY fixture, named or not, so a same-version target under an
  installed test app is refused here too. It prints each app's rows before and after. `--predict`
  stops after the decisions. Three changes from before R599: (1) an app with unchanged content is
  SKIPPED (it was always removed and published again); (2) `--mint` is an upgrade with nothing
  removed (it removed first, and a dependent was added and cycled); (3) the refusal before
  publishing is the decision table, not a version check over a removal plan. Nothing is ever
  uninstalled or unpublished; R-604's logs stay the evidence for the old removal path.
- `control --server bcN` moves LethAL Control up to the pinned build (`CONTROL_APP`,
  `CONTROL_SHA256`) as an upgrade over the dev endpoint, never removing it, and reads it back.
- `alpackages --server bcN <tests fixture>...` fills a tests fixture's gitignored `.alpackages`
  from that server, which `itest:testapp`, `:verify`, `:verify-scale` and `:agreement` need.

### Recovering from a refused upgrade that BC could not restore (R709)

**How it happens.** A target publish is an upgrade. If an installed dependent (most often the tests app) no longer
compiles against the new build, BC refuses the upgrade with 422 "... The original extensions could not be restored
...". It leaves the target UNINSTALLED and REMOVES every installed dependent (measured on bc2 by R-707). This happens
when a fixture's target changes a procedure its tests call and a run, or a hand publish, goes out before the tests app
is republished. `lethal run` refuses at that point with `UpgradeNotRestoredError` and BC's text, and does not retry.
`bc-linux-setup.ts` and `bc-republish.ts` refuse BEFORE publishing (`resident-dependent-breaks`).

**To recover.** The scripts cannot do it on their own. The stripped target is one row that is NOT installed, and
`decideApp` (`scripts/bc-app-content.ts`) refuses that as `content-unknown`. So both `bc-linux-setup.ts` and
`bc-republish.ts` stop with "NOTHING was published". They refuse by name and damage nothing.

**First, without a restart (R1448).**

**OWN APPS ONLY: THE APP'S DATA IS GONE AFTERWARDS.** Never for an app of a project or a vendor.

Measured 2026-12-15 on bc2 with two empty scratch apps, a target and its dependent; NOT on the fixture apps. Under the server's lease, with the bc-dev tools, by app id:
1. Unpublish the stranded target row. Read back: no row.
2. Publish a build of the target at a version above every version BC has seen, the failed one included. For a fixture: `bc-republish.ts republish ... --mint <fixture> <fixture>`, which takes its own lease, so release yours first.
3. `bcdev_app_uninstall` with `deleteData: true`, then `bcdev_app_unpublish`. `deleteData` does nothing on an app that is not installed, so step 2 cannot be left out.
4. `bun scripts/bc-linux-setup.ts --server bcN`: it should publish the target and then the tests app as new (read in `decideApp`, not measured). Then the server's proof.

Any other answer than these: stop, keep the lease, and take the restart.

**If that fails:**
1. On `bc1`-`bc3`: ask the owner to restart sql and BC together, not the NST alone, which keeps the database. That reset also clears the
   installed-version record ([R605](../roadmap/R605.md)). Then run `bun scripts/bc-linux-setup.ts --server bcN` under
   the server's lease. It publishes the targets and then the tests apps from the current source.
   A gate server always gets setup and its proof afterwards, whichever way it came back.
2. Elsewhere: no restart is needed. Measured on `bc1` on 2026-11-06 with scratch apps only (R845, `/coord/handoff/R-845/recovery.log`);
   fixture targets were not measured, and setup still refuses them as above. Publish the fixed target at a version above every version
   BC has seen, the failed one included, with nothing uninstalled first. Then publish each dependent BC's 422 text names at a version
   above its stranded row. Everything ends installed, and a table's data stayed (one row, read back over OData). Two things are refused:
   the old target build, after a strip with dependents ("a newer version ... was already installed"), and the same dependent build
   ("A duplicate package ID is detected") unless it was unpublished first.

### BC for Linux cannot render RDLC reports (R908, R1121, R1359)
Every server here runs BC for Linux. Its startup hook stubs out the Windows Reporting Service, so any test that renders an RDLC
report fails with "RDLC report rendering is not implemented on Linux BC".
- **At baseline**, such a test is red and is left out (R908).
- **Under a mutant**, a test that newly reaches a render fails on the stub, not on an assertion. LethAL keeps the kill and lists it
  under `platformArtifactKills`, mechanism `linux-rdlc-stub` (R1121), so a reader can discount it.
- **A save whose result is used fails silently (R1359).** Measured on `bc1` (BC 28.4, 2026-12-06), for a report with an RDLC
  layout:
  - `Ok := Report.SaveAs(...)` returns false and writes 0 bytes. It raises nothing. `GetLastErrorText` then holds the stub text,
    and `GetLastErrorCode` is `Report`.
  - The statement form, `Report.SaveAs(...);`, raises the stub text.
  - Word layouts (saved as Word or PDF) and Excel layouts render in both forms.

  So code that tests the result sees "the save failed", and the test's failure text need not say why. LethAL keeps such a kill and
  lists it under mechanism `linux-report-save` when the mutant sits in the procedure or trigger that holds the save (a
  statement-form save counts too inside a `[TryFunction]`, which catches its error). The tag is
  dropped only when the saved report is in the project and has no RDLC layout. It cannot see a mutant in a caller of that
  procedure, or a layout chosen at run time. Survivors on such a path are not listed (R1363).
- **To score these mutants honestly**, use BC for Windows, or tests that do not render the report.

## How a gate reads a server

- `LETHAL_ITEST_CONFIG=lethal.config.<x>.json` selects the config file in one of the four fixture
  directories the setup script writes (`sandbox-app`, `sandbox-data`, `sandbox-hang`,
  `sandbox-harden`). Each gate reads one of them; its page says which. `itest:bcdev-names` and
  `itest:bcdev-wrapped` read `sandbox-app`'s (`CONNECTION_DIR` in each itest). Without the variable,
  a gate reads `lethal.config.local.json`, which names the parked Cronus28, so always set it.
- `lethal.config.<x>.json` requires `.vscode/launch.<x>.json` naming the same server. The itest
  refuses otherwise.
- The itests take the ports from the config: OData from `bcdev.baseUrl`, API from
  `bcdev.apiBaseUrl`, dev from `bcdev.port` (R591, folded into R589). A config with none keeps
  7048 and 7049.
- Every gate prints its target as its first line:
  `[itest target] config=<file> server=<host>:<dev port> odata=<url> api=<url>`.

## Concurrent requests per BC user (R317)

Measured on `bc2` on 2026-10-24 with one BC user (pre-commitment
`docs/superpowers/specs/2026-10-24-r317-odata-concurrency-precommitment.md`; results
`/coord/handoff/R-317/results.md`): up to **16 requests in flight**, OData V4 (the control app's `HarnessInfo`)
and the dev endpoint (`dev/packages`) both answered every request, with no 429, 5xx, timeout or truncated
body, and latency rose smoothly (OData median 57 ms at 1, 201 ms at 16; dev 115 ms at 1, 238 ms at 16). OData
agreed over two runs. The dev endpoint was measured on ONE run only: run 1's phase B was lost to a probe bug
(fixed before run 2), so the pre-commitment's second-run agreement holds for OData, not for the dev endpoint.
`bc3`'s median moved 62 ms to 69 ms while `bc2` carried load (within the pre-committed 2x). LethAL's own peak per
server is 3 calls in flight for a run session, 4 for two sessions before the lease, and 5 for `lethal doctor`
alone, or 8 for `lethal doctor` beside a run on the same user (counted from the code, not measured live). All are
under 16, so no client-side limit is needed at what was measured. Not measured: long-held calls (`RunMutant`)
holding request slots, more than 16, `bc1` and `bc3` under ramp (phases A and B ran on `bc2` only), and the
server's event log. Keep probes and gates
on separate BC users anyway (R289's rule, `scripts/r289-probe/`).

## Proof that the gates reproduce here

**Proof is per server** (orchestrator ruling, 2026-10-21). A gate runs on a server only after its
frozen figures have reproduced per mutant on THAT server, under the current fixture builds; any
difference is a BLOCK. A proof on `bc1` does not admit `bc2`: the servers can differ in app builds
and in what else is installed (`bc3` carries the Continia stack). Admitting a new (gate, server)
pair is one ordinary run of the gate there; add the pair to this table when it passes.

### server1 (192.168.2.157), the default host since 2026-11-05

**The current proof for `bc1`-`bc3` is coord PR-789's, on 2026-12-19, under LethAL Control 1.0.0.36 (R687: the
`InstalledApps` action, the only AL change)** (the table right below).
- **Driver:** `/coord/handoff/PR-789/prove.sh` (PR-926's, with lane code, 1.0.0.36 and the PR-789 paths, plus R687's
  measurement: the count of `installed-apps-changed-during-run` in every gate log), head 96237cc18 (branch
  lethal/pr-788-789), each server under its own coord lease and in its OWN worktree (`pr789-bc1`, `pr789-bc2`,
  `pr789-bc3`).
- **Run 1** (5cded6850, from 14:53:38Z) stopped on `lend/R1` on all three: a warning outside its set, no verdict changed.
  The orchestrator ruled that a resume of a run with no digests warns `test-digests-unavailable`, and pre-committed lend's
  five resume legs gaining it (`docs/superpowers/specs/2026-12-19-pr789-lend-warning-sets-precommitment.md`). Run 1's
  logs are kept in `prove/<server>/run1-lend-block/`.
- **Run 2** (96237cc18, from 15:31:58Z, the same leases held):
  - setup published the pinned 1.0.0.36 build (sha256 a31c3ddf…) as an upgrade from 1.0.0.35, read back as
    `already-pinned` before the first gate and after the last, with doctor clean;
  - every gate passed its own comparison with its baseline, at the same scope as PR-926's (`bcdev` 3/17/6, `tables`
    342/83/25, `verify-scale` step 3 equal to `tables.baseline.json` on a fresh artifact);
  - lend's resume legs showed exactly the pre-committed sets;
  - R687's measurement was 0 in all 29 gate logs;
  - no suspend overlapped (server1's alive marks run unbroken from 14:50 to 16:55Z);
  - leases were released healthy: bc3 16:30:28Z, bc2 16:30:34Z.
- **`itest:bcdev-prune` on bc1:** it refused at start (StaleTestAppError), because kraken's restart of bc1 at about 12:00Z had
  removed the Sandbox Prune pair.
  - bc1 was released healthy at 16:13Z, and `bc-republish.ts republish --mint sandbox-prune sandbox-prune
    sandbox-prune-tests`, under its own lease, published the target at the minted 1.0.20806.29233 and the tests app at
    1.0.0.0, both read back.
  - Then, under a new lease, the gate was confirmed against its frozen baseline (no re-record), 16:15:06 to 16:57:08Z,
    with R687's measurement 0. Released healthy at 16:57:22Z.
- **The full al-runner v3 gate** passed at 96237cc18 (D1, D1c and T included), `/coord/handoff/PR-789/v3-gate-full.log`.

**On 2026-12-29, comment lines of `sandbox-hang` and `sandbox-data` changed (R1477: equal length, no code, versions kept), and
the gates that read them passed again** against their committed baselines, no re-record, each server under its own lease and worktree:
- **The builds:** the version cannot show the change, so setup's content digests do: `LethAL Sandbox Hang` 1.0.0.4 is now `707d598ab75b`
  on bc2 and bc3 (bc3 had `6ca8068f4d9c`), and `LethAL Sandbox Data` 1.0.0.13 is `dd06a7cd77f0`
  on bc1 and `0d88156fbacb` on bc2 and bc3 (all had `2e15a38abbb7`). Those two hold the same objects in another order: alc lists them
  in the folder's own file order, which `git switch` changes for a file it rewrites (measured: the same files put in bc1's order
  compile to bc1's symbols).
- **`itest:hang`** on bc2 and bc3 at d1f6a77b1, leg marker `passed`: `/coord/handoff/R-658/hang-bc2-20261229T140901Z-2391621/`,
  `/coord/handoff/R-658/hang-bc3-20261229T140848Z-2391021/`.
- **`itest:tables`, `chunked` and `verify-scale`** on bc1, bc2 and bc3, and **`itest:bcdev`** on bc1, at 425099a3e:
  `/coord/handoff/PR-950/data-<server>/<gate>.log`. A first `tables` run on bc1 was red on its warning set only, a fault of the gate
  itself (R1551): `/coord/handoff/PR-950/data-bc1-red-tables/`.
- **The full al-runner v3 gate** at 425099a3e: `/coord/handoff/PR-950/gate-425099a3e.log`.

**PR-926's proof, on 2026-12-18, under LethAL Control 1.0.0.35 (R1477: 1.0.0.34's code with comments only changed) and
the fixtures whose comments R1477 rewrote, is the one before it.**
- **Driver:** `/coord/handoff/PR-926/prove.sh` (PR-590's `prove-nt.sh` with lane bugs, 1.0.0.35, the PR-926 paths
  and cores 8-15), head 71e0c99cd (branch lethal/pr-926), each server under its own coord lease and in its OWN
  worktree (`pr926-bc1`, `pr926-bc2`, `pr926-bc3`), all three from 15:27:16Z.
- **Setup:** published the pinned 1.0.0.35 build (sha256 9a223b2f…) as an upgrade from 1.0.0.34, read back as
  `already-pinned` before the first gate and after the last, with doctor clean. `LethAL Sandbox Probes` 1.0.12.1 and
  `LethAL Sandbox Data Tests` 1.0.0.21 were published in place (same version, other content); the minted targets
  are republished by the gates.
- **Gates:** each passed its own comparison with its baseline, with the same scope as PR-590's (`bcdev` 3/17/6,
  `tables` 342/83/25, `verify-scale` step 3 equal to `tables.baseline.json` on a fresh artifact). No suspend overlapped.
  Each lease was released healthy (bc1 16:13:29Z, bc3 16:29:39Z, bc2 16:29:53Z). `itest:bcdev-prune` was confirmed
  on bc1 against its frozen baseline (no re-record), 16:30:41 to 17:13:21Z.
- **Times:** each gate ran 3-8× faster than under PR-590 at the same scope (no prune, reuse or replay path); PR-590's
  run saw a mean load of 71 (max 162) in the container, this one 10 (max 26).

**PR-590's proof, on 2026-12-02, under LethAL Control 1.0.0.34 (PR-590's
`RunMutantManyWithCoverage` with per-method coverage, `elapsedMs` on every RunMany answer, the lease runway
`MaxRunBoundMs` 960000; `RunMutantMany` unchanged), is the one before it.**
- **Driver:** `/coord/handoff/PR-590/prove-nt.sh`, lane preproc, head f4a95fac6 (branch lethal/pr-590, merged), each
  server under its own coord lease and in its OWN worktree (`pr590-bc1`, `pr590-bc2`, `pr590-bc3`).
- **Setup:** `bc-linux-setup.ts --held-lease` published the pinned build (sha256 72ae681b…, `CARRIES-1.0.0.34` beside
  the logs) and read it back as `already-pinned` at that build (`readback-before.log`, `readback-after.log`) before the
  first gate and again after the last, along with doctor (clean; its three `--project` checks skipped, as in PR-479's proof).
- **Gates:** each passed its own comparison with its baseline. A server1 suspend (06:43:48-07:18:59Z) voided `tables` on
  all three servers, so `tables` was rerun clean on each; the void logs are kept as
  `tables-VOID-suspend-0643-0718.log`. No other leg overlapped the suspend. Each lease was released healthy (bc1
  11:09:42Z, bc2 11:39:54Z, bc3 11:41:02Z).
- **`itest:hang` on `bc1`** still refuses, as on master: it is not in `bc1`'s row.
- **Later run, same build:** `itest:bcdev-names` on `bc2` passed again on 2026-12-03 (coord PR-623, lane bugs, head
  a1c599a6a, 48 killed, `/coord/handoff/PR-623/bcdev-names.log`); setup then kept its minted build, doctor clean
  (`bc2-setup3.log`).
- **`bc4` and `bc5` stayed on 1.0.0.29** (the setup script's per-server pin, until PR-738): their proof rows are
  unchanged. Since PR-738 setup publishes the current control there (1.0.0.36 since PR-789) unless a run names
  `--control-pin pr309`.

| server | gate | LethAL Control | proof (log) |
|---|---|---|---|
| `bc1` | setup; `itest:bcdev`, `bcdev-names`, `bcdev-wrapped`, `tables`, `chunked`, `harden`, `lend`, `lease`, `verify`, `testapp`, `agreement`, `verify-scale`, `stale-publish` | 1.0.0.36 | `/coord/handoff/PR-789/prove/bc1/<gate>.log`, `run.log`, `setup.log`, `readback-*.log`, `doctor-*.log` beside them (PR-926's under 1.0.0.35: `/coord/handoff/PR-926/prove/bc1/`) |
| `bc2` | setup; the same 13, and `itest:hang` | 1.0.0.36 | `/coord/handoff/PR-789/prove/bc2/<gate>.log`, `run.log`, `setup.log`, `readback-*.log`, `doctor-*.log` beside them (PR-926's: `/coord/handoff/PR-926/prove/bc2/`) |
| `bc3` | setup; the same 13, and `itest:hang` | 1.0.0.36 | `/coord/handoff/PR-789/prove/bc3/<gate>.log`, `run.log`, `setup.log`, `readback-*.log`, `doctor-*.log` beside them (PR-926's: `/coord/handoff/PR-926/prove/bc3/`) |
| `bc1` | `itest:bcdev-prune` (PR-671 step 5): proven on bc1 only, 2026-12-06: recorded 06:10:10 to 07:08:43Z, confirmed (PASS) 07:09:57 to 08:09:33Z on fc1d03d7f; its fixture pair is published by hand (R1364) and is not on bc1 now, see below; prove it on bc2 or bc3 before running it there. Passed again 2026-12-15, 22:07:13 to 22:59:18Z on 4dbab3292 (PR-847). **Recorded again 2026-12-16 for the fixed test order (R1412)**, 12:18:49 to 13:00:59Z, confirmed (PASS) 13:00:59 to 13:43:53Z on baeee4572. **Confirmed under 1.0.0.35 on 2026-12-18 (PR-926)**, 16:30:41 to 17:13:21Z on 71e0c99cd, against that baseline, no re-record. **Confirmed under 1.0.0.36 on 2026-12-19 (PR-789)**, 16:15:06 to 16:57:08Z on 96237cc18, against that baseline, no re-record, after the pair was republished (kraken's restart had removed it). **Confirmed again on 2026-12-29 (R1527)**, 12:36:11 to 13:17:39Z on c476e45b1, against that baseline, no re-record | 1.0.0.36 | `/coord/handoff/PR-994/prune-c476e45b1.log`, `setup.log`, `republish.log`; `/coord/handoff/PR-789/prove/bc1/bcdev-prune.log`, `prune-republish2.log`; `/coord/handoff/PR-671/prove/bc1/bcdev-prune.record.log`, `bcdev-prune.confirm.log`, and the four stopped attempts beside them; `/coord/handoff/PR-847/bcdev-prune.log`; `/coord/handoff/PR-863/gates2/prune-record.log`, `prune-confirm.log`; `/coord/handoff/PR-926/prove/bc1/bcdev-prune.log`, `run-prune.log` |

**The Sandbox Prune pair is not on `bc1` now:** it was taken away after the gate on 2026-12-29, on kraken's condition for that use of bc1 (LethAL Control stayed). From 2026-12-15 until then the orchestrator's ruling was that it stays there.
The pair is `LethAL Sandbox Prune`, which a gate run leaves at the version of LethAL's last build of it, and `LethAL Sandbox Prune Tests` 1.0.0.0.
- **How it was taken away:** the tests app first, then the target, each uninstalled with its data and then unpublished (`bcdev_app_uninstall` with `deleteData: true`, `bcdev_app_unpublish`). Both read back as gone.
- **Next time:** publish the pair at 1.0.0.0, target first: `bun scripts/bc-republish.ts republish --server bc1 --lane <lane> --token-dir <dir> sandbox-prune sandbox-prune-tests`. After this kind of removal BC should accept the
  plain version (R1382, R1448); it has not been tried on this pair. If BC refuses it, use `--mint` as below.
- **It does not disturb the other gates measured:** `itest:lend` and `itest:tables` passed on bc1 with the pair installed (`/coord/handoff/PR-847/with-pair-lend.log`, `with-pair-tables.log`).
- **An uninstall that keeps the data has a price.** BC remembers the highest version that was installed, so afterwards it refuses the plain target 1.0.0.0 ("a newer version ... was already installed"). Then, with no lease of your own held,
  publish the target at a fresh version, and after it the tests app under your lease:
  `bun scripts/bc-republish.ts republish --server bc1 --lane <lane> --token-dir <dir> --mint sandbox-prune sandbox-prune`
- **An uninstall WITH its data also clears that record** (the bc-dev tool `bcdev_app_uninstall` with `deleteData: true`, then `bcdev_app_unpublish`; `deleteData` deletes the app's table data). Measured 2026-12-15 on bc2, BC 28.4 on Linux, over the dev endpoint, with an empty probe app that nothing depends on (R1382):
  after an uninstall that kept the data, version 1.0.0.1 was refused because of 1.0.0.2; after one with `deleteData` it was accepted. With two scratch apps, a target and its dependent, it worked too (R1448): the uninstall of the target takes the dependent along; unpublish the dependent first, then the target, then publish both again, target first.
  This pair was taken away in that way on 2026-12-29; publishing it again at 1.0.0.0 has not been tried since.
- **A reset of the databases removes the pair and that record too.** Then publish both by hand at 1.0.0.0, target first ([bcdev-prune](bcdev-prune.md)).

**The proof before it, coord PR-479's, on 2026-11-28, under LethAL Control 1.0.0.32 (R1244: the paged
`ReadClientAttestation`; headless unchanged)**, is history (the table right below).
- **Driver:** `/coord/handoff/PR-479/prove-nt.sh` (PR-478's, with no outer timeout on a gate), lane preproc, head
  799ba73bf (branch lethal/pr-479), each server under its own coord lease and in its OWN worktree (`pr479-bc1`,
  `pr479-bc2`, `pr479-bc3`).
- **Setup:** `bc-linux-setup.ts --held-lease` upgraded each server from 1.0.0.31 and read the pinned build back by sha256
  (82750155… = local), before the first gate and again after the last, along with doctor's `control-version`.
- **Gates:** each passed its own comparison with its baseline on the first attempt; doctor was clean (its three
  `--project` checks skipped, as in PR-478's proof) and each lease was released healthy.
- **After the proofs** the branch merged master and added only docs and tests (no source change on our side), so the
  proof stands for the merged head.
- **No `client-run` op was opened on bc1-bc3.** The client legs ran on `bcwin` (`/coord/handoff/PR-479/table/`,
  `/coord/handoff/PR-479/forced/`).
- **`bc4` and `bc5` stay on 1.0.0.29** (the setup script's per-server pin): their proof rows are unchanged.

| server | gate | LethAL Control | proof (log) |
|---|---|---|---|
| `bc1` | setup; `itest:bcdev`, `bcdev-names`, `bcdev-wrapped`, `tables`, `chunked`, `harden`, `lend`, `lease`, `verify`, `testapp`, `agreement`, `verify-scale`, `stale-publish` | 1.0.0.32 | `/coord/handoff/PR-479/prove/bc1/<gate>.log`, `run.log`, `setup.log`, `readback-*.log` beside them |
| `bc2` | setup; the same 13, and `itest:hang` | 1.0.0.32 | `/coord/handoff/PR-479/prove/bc2/<gate>.log`, `run.log`, `setup.log`, `readback-*.log` beside them |
| `bc3` | setup; the same 13, and `itest:hang` | 1.0.0.32 | `/coord/handoff/PR-479/prove/bc3/<gate>.log`, `run.log`, `setup.log`, `readback-*.log` beside them |

**The proof before it, coord PR-478's, on 2026-11-27/28, under LethAL Control 1.0.0.31 (R1170's client-session control
half; headless unchanged)**, is history (the table right below).
- **Driver:** `/coord/handoff/PR-478/prove.sh`, then `prove-nt.sh` (the same without an outer timeout), lane preproc, head
  d7cb14959 (branch lethal/pr-478), each server under its own coord lease and, after R1241, in its OWN worktree
  (`pr-478` for bc3, `pr478-bc2`, `pr478-bc1`).
- **Setup:** `bc-linux-setup.ts --held-lease` upgraded each server from 1.0.0.30 and read the pinned build back by sha256
  (cf0c059f… = local). After the last gate, the build was read back again, along with doctor's `control-version`.
- **Gates:** each passed its own comparison with its baseline, then doctor was clean and each lease released healthy. Five
  first attempts did not count, and each has its log kept beside the passing run:
  - bc3 `itest:bcdev` and bc2 `itest:tables` failed R206's liveness check by reading the OTHER server's run in a shared store
    (R1241, measured from the stores);
  - bc3's and bc2's `itest:verify-scale` were killed mid-run, bc3's by the driver's outer timeout and bc2's by its stop. Both
    servers were restarted and set up again, and both re-ran clean;
  - bc1's verify-scale ran to its own PASS while the driver's timeout was held.
- **R1241 evidence:** every passing run cited here was the newest run in its store when its gate checked it
  (`/coord/handoff/PR-478/r1241-newest.ts`; the two failures are the only overlaps). Detail is in the PR-478 result.
- **An older client against 1.0.0.31 (bc2):** lethal-bugs' DOTests pin `7c6364192` ran its own `itest:bcdev` and
  `itest:lease` against its own baselines. Both PASS, and its doctor read 1.0.0.31 (`/coord/handoff/PR-478/older/`).
- **No `client-run` op was opened on bc1-bc3** (amendment 6). The client legs ran on a throwaway Windows BC (`bcwin`,
  `/coord/handoff/PR-478/bcwin/legs-*.json`).
- **`bc4` and `bc5` stay on 1.0.0.29** while lethal-bugs' DOTests series runs there (the setup script's per-server pin): their
  proof rows are unchanged.

| server | gate | LethAL Control | proof (log) |
|---|---|---|---|
| `bc1` | setup; `itest:bcdev`, `bcdev-names`, `bcdev-wrapped`, `tables`, `chunked`, `harden`, `lend`, `lease`, `verify`, `testapp`, `agreement`, `verify-scale`, `stale-publish` | 1.0.0.31 | `/coord/handoff/PR-478/prove/bc1/<gate>.log`, `run.log`, `setup.log`, `readback-*.log` beside them |
| `bc2` | setup; the same 13, and `itest:hang` | 1.0.0.31 | `/coord/handoff/PR-478/prove/bc2/<gate>.log`, `run.log`, `run-part1.log`, `setup.log`, `readback-*.log` beside them |
| `bc3` | setup; the same 13, and `itest:hang` | 1.0.0.31 | `/coord/handoff/PR-478/prove/bc3/<gate>.log` (`bcdev-rerun1.log` for bcdev), `run.log`, `setup*.log`, `readback-*.log` beside them |

**The proof before it, coord PR-462's, on 2026-11-26/27, under LethAL Control 1.0.0.30 (R1170's Generation counter;
headless unchanged)**, is history (the table right below).
- **Driver:** `/coord/handoff/PR-462/prove.sh` (PR-309's, lane preproc), one server at a time in one worktree (bc2, then bc3,
  then bc1), each under its own coord lease. Head f605cbb2 (branch lethal/pr-462).
- **Setup:** `bc-linux-setup.ts --held-lease` upgraded each server from 1.0.0.29 and read the build back by sha256 (eb830ade…
  = local). The build was read back AGAIN after the last gate (`--predict`'s `already-pinned` line for the pinned build, and
  doctor's `control-version`), so the figures are tied to that build at both ends.
- **Gates:** every gate's first line named its server, and each passed its own comparison with its baseline. `lethal doctor`
  was clean, and each lease was released healthy.
- **An older client against 1.0.0.30 (bc2):** lethal-bugs' pinned DOTests client `ac413797d` ran its own `itest:bcdev` and
  `itest:lease` against its own baselines: both PASS, its doctor read 1.0.0.30 (`/coord/handoff/PR-462/older/`).
- **`bc4` stays on 1.0.0.29** while lethal-bugs' DOTests series runs there (the setup script's per-server pin, R1170): its
  proof row is unchanged.

| server | gate | LethAL Control | proof (log) |
|---|---|---|---|
| `bc1` | setup; `itest:bcdev`, `bcdev-names`, `bcdev-wrapped`, `tables`, `chunked`, `harden`, `lend`, `lease`, `verify`, `testapp`, `agreement`, `verify-scale`, `stale-publish` | 1.0.0.30 | `/coord/handoff/PR-462/prove/bc1/<gate>.log`, `run.log`, `setup.log`, `readback-*.log` beside them |
| `bc2` | setup; the same 13, and `itest:hang` | 1.0.0.30 | `/coord/handoff/PR-462/prove/bc2/<gate>.log`, `run.log`, `setup.log`, `readback-*.log` beside them |
| `bc3` | setup; the same 13, and `itest:hang` | 1.0.0.30 | `/coord/handoff/PR-462/prove/bc3/<gate>.log`, `run.log`, `setup.log`, `readback-*.log` beside them |

**The proof before it, coord PR-309's, on 2026-11-22, under LethAL Control 1.0.0.29 (R1138's renew without a lock during a
run)**, is history (the table right below).
- **Driver:** `/coord/handoff/PR-309/prove.sh` (PR-198's, lane bugs), one server at a time in one worktree (bc3, then bc2, then
  bc1), each under its own coord lease. Head 49a635ec (branch lethal/pr309, master merged).
- **Setup:** `bc-linux-setup.ts --held-lease` upgraded each server from 1.0.0.28 and read the build back by sha256 (545efbea…
  = local). The tests fixtures' `.alpackages` were filled from each server first.
- **Gates:** every gate's first line named its server, and each passed its own comparison with its baseline. `lethal doctor`
  was clean, and each lease was released healthy.

| server | gate | LethAL Control | proof (log) |
|---|---|---|---|
| `bc1` | setup; `itest:bcdev`, `bcdev-names`, `bcdev-wrapped`, `tables`, `chunked`, `harden`, `lend`, `lease`, `verify`, `testapp`, `agreement`, `verify-scale`, `stale-publish` | 1.0.0.29 | `/coord/handoff/PR-309/prove/bc1/<gate>.log`, `run.log`, `setup.log` beside them |
| `bc2` | setup; the same 13, and `itest:hang` | 1.0.0.29 | `/coord/handoff/PR-309/prove/bc2/<gate>.log`, `run.log`, `setup.log` beside them |
| `bc3` | setup; the same 13, and `itest:hang` | 1.0.0.29 | `/coord/handoff/PR-309/prove/bc3/<gate>.log`, `run.log`, `setup.log` beside them |

**The proof before it, coord PR-198's (2026-11-19), under the control build of coord PR-196 (R1131)**, is history (the table
right below). Driver: `/coord/handoff/PR-198/prove.sh`, one server at a time per worktree, each under its own coord lease.
- **Setup:** `bc-linux-setup.ts --held-lease` upgraded each server and read the build back by sha256: bc2 and bc3 from 1.0.0.27,
  bc1 from 1.0.0.26. The tests fixtures' `.alpackages` were filled from each server first.
- **Gates:** every gate's first line named its server, and each passed its own comparison with its baseline. `lethal doctor`
  was clean, and each lease was released healthy.
- **bc3 ran in three parts:**
  1. `itest:hang`, `itest:bcdev` and `itest:lend` passed in PR-196's own live check, at its head 1d438f3d
     (`/coord/handoff/PR-196-gate/`).
  2. `bcdev-names` passed at master 3cc7997e.
  3. `bcdev-wrapped` first failed at 3cc7997e on its pinned warning set: PR-196's new `workdate-not-compared` code, pinned by
     PR-203. With the pin in place, it and the other nine passed at c73eb7ac.

  The merges between these heads changed no runner code beyond PR-203's pin (the owner's no-re-gate rule).
- **bc1, before setup:** PR-176's three scratch app ids were read on it by id, and none was there
  (`/coord/handoff/PR-198/bc1-pr176-read.txt`).

| server | gate | LethAL Control | proof (log) |
|---|---|---|---|
| `bc1` | setup; `itest:bcdev`, `bcdev-names`, `bcdev-wrapped`, `tables`, `chunked`, `harden`, `lend`, `lease`, `verify`, `testapp`, `agreement`, `verify-scale`, `stale-publish` | 1.0.0.28 | `/coord/handoff/PR-198/bc1/<gate>.log`, `run.log`, `setup.log` beside them |
| `bc2` | setup; the same 13, and `itest:hang` | 1.0.0.28 | `/coord/handoff/PR-198/bc2/<gate>.log`, `run.log`, `setup.log` beside them |
| `bc3` | setup; the same 13, and `itest:hang` | 1.0.0.28 | `/coord/handoff/PR-198/bc3/<gate>.log` (`bcdev-names`, then `bcdev-wrapped` onward), `/coord/handoff/PR-196-gate/` (`hang`, `bcdev`, `lend`); `run.log` and `setup.log` beside them |

**The proof before it, coord PR-189's (2026-11-19, 1.0.0.27, `bc2` and `bc3` only; `/coord/handoff/PR-189/`),** is history.

**The previous proof, R-990's, on 2026-11-14, under LethAL Control 1.0.0.26 (the table right below)** is kept as history. Head c13e4d0d (branch
lethal/r-990, whose client requires 1.0.0.26), one server at a time under one coord lease each (`bc-linux-setup.ts --held-lease`),
released after a clean `lethal doctor`. Setup upgraded each server from 1.0.0.25. Every gate's first line named its server, and each
passed its own comparison with its baseline; `verify-scale` is measurement mode. The tests fixtures' `.alpackages` were filled from
each server first (`bc-republish.ts alpackages`). Driver: `/coord/handoff/R-990/prove.sh`.

| server | gate | LethAL Control | proof (log) |
|---|---|---|---|
| `bc1` | setup; `itest:bcdev`, `bcdev-names`, `bcdev-wrapped`, `tables`, `chunked`, `harden`, `lend`, `lease`, `verify`, `testapp`, `agreement`, `verify-scale`, `stale-publish` | 1.0.0.26 | `/coord/handoff/R-990/bc1/<gate>.log`, `run.log`, `setup.log` beside them (the run resumed at `verify` and `verify-scale` after two infra fixes, see `run.log`) |
| `bc2` | setup; the same 13, and `itest:hang` | 1.0.0.26 | `/coord/handoff/R-990/bc2/<gate>.log`, `run.log`, `setup.log` beside them |
| `bc3` | setup; the same 13, and `itest:hang` | 1.0.0.26 | `/coord/handoff/R-990/bc3/<gate>.log`, `run.log`, `setup.log` beside them |

R-847's proof, under 1.0.0.25, follows as history.

**R-847's proof, on 2026-11-06, under LethAL Control 1.0.0.25 (the table right below).** `bc1` was reset to a fresh CRONUS at 07:49Z that day, so R-813's
`bc1` row further down does not stand. Its build differs from the others: Base Application, System Application, Library Assert and Test Runner are 28.4.53241.56590 on `bc1`, against
.56646 on `bc2` and `bc3`; System is 28.0.54946.56477. All 13 gates reproduced at that build; a figure difference there is still a BLOCK, not explained by the build.

Head 09370455, one coord lease per gate, each released; every gate's first line named its server, and each passed its own comparison with its baseline. `verify-scale` is measurement mode.

| server | gate | LethAL Control | proof (log) |
|---|---|---|---|
| `bc1` | setup; `itest:bcdev`, `bcdev-names`, `bcdev-wrapped`, `tables`, `chunked`, `harden`, `lend`, `lease`, `verify`, `testapp`, `agreement`, `verify-scale`, `stale-publish` | 1.0.0.25 | `/coord/handoff/R-847/bc1/<gate>.log`, `/coord/handoff/R-847/bc1/setup.log` |
| `bc2` | setup; the same 13, and `itest:hang` | 1.0.0.25 | `/coord/handoff/R-847/preproc-bc2/<gate>.log`, `setup-bc2.log` beside them, `/coord/handoff/R-658/hang-bc2-20261106T123727Z-1011245/` |
| `bc3` | setup; the same 13, and `itest:hang` | 1.0.0.25 | `/coord/handoff/R-847/bc3/<gate>.log`, `setup.log` beside them, `/coord/handoff/R-658/hang-bc3-20261106T123815Z-1012222/` |

R-813's proof, under 1.0.0.24, follows as history.

Proven on 2026-11-05 by R-813, master 0602b3b8, LethAL Control 1.0.0.24, one coord lease per gate, each released. Every
gate equalled its baseline or its own checks, and its first line named `192.168.2.157` and the server's port. Each
server first had a read-only `--predict` (none of LethAL's apps were on it, and apps are read by id only, R433), then a
full setup and doctor. The gates ran at load 12 to 890, because server1 is shared with other projects, and none timed
out. `verify-scale` is measurement mode: its 0.20 line is recorded, not gated. The 12 baselines at identity scheme 42
(R810) passed as they stand.

`bc3`'s Microsoft apps read 28.4.53241.56646, the accepted build, and its Continia stack is published. `itest:hang`
ran directly, under the lane's own lease (R823), and its leg marker read `passed` on both servers. It refuses `bc1`.

The tables below are per host and per fixture state, so they are history here: prove any new pair on this table first
(one ordinary run of the gate, under the server's coord lease, after a full setup run).

| server | gate | LethAL Control | proof (log) |
|---|---|---|---|
| `bc1` | setup; `itest:bcdev`, `bcdev-names`, `bcdev-wrapped`, `tables`, `chunked`, `harden`, `lend`, `lease`, `verify`, `testapp`, `agreement`, `verify-scale`, `stale-publish` | 1.0.0.24 | `/coord/handoff/R-813/bc1/<gate>.log`, `/coord/handoff/R-813/setup-bc1.log` |
| `bc2` | setup; the same 13, and `itest:hang` | 1.0.0.24 | `/coord/handoff/R-813/bc2/<gate>.log`, `/coord/handoff/R-813/setup-bc2.log` |
| `bc3` | setup (`--with-continia --accept-build 28.4.53241.56646`); the same 13, and `itest:hang` | 1.0.0.24 | `/coord/handoff/R-813/bc3/<gate>.log`, `/coord/handoff/R-813/setup-bc3.log` |

**`itest:hang` after R830 changed `sandbox-hang`'s text (R-833, 2026-11-06):** proved again on `bc2` and `bc3` at the same head, leg marker
`passed`. Logs: `/coord/handoff/R-658/hang-bc2-20261106T050926Z-3376496/`, `/coord/handoff/R-658/hang-bc3-20261106T052756Z-3500149/`.

### docker1 (192.168.2.77), history: the servers from 2026-10-26 to 2026-11-05

Proven on 2026-10-25 by R-783, under LethAL Control 1.0.0.24, under each server's coord lease. Each log was
compared with server1's pass of the same gate from that day (R-689b), with times, the host and random ids
masked: no verdict, count, note or check differed. Only times, run counters, scratch names and BC session ids
did. Logs are under `/coord/handoff/R-783/`. **Only these pairs run on docker1.** Prove any other pair there
first.

| server | gate | LethAL Control | proof (log) |
|---|---|---|---|
| `bc3` | setup (`--with-continia --accept-build 28.4.53241.56646`) | 1.0.0.24 | `/coord/handoff/R-783/setup-bc3.log` |
| `bc3` | `itest:bcdev` | 1.0.0.24 | `/coord/handoff/R-783/bcdev-bc3.log` |
| `bc3` | `itest:hang` | 1.0.0.24 | `/coord/handoff/R-783/hang-bc3.log` (identical to R-759b's server1 log once masked) |
| `bc3` | `itest:bcdev-names` | 1.0.0.24 | `/coord/handoff/R-783/bc3/bcdev-names.log` |
| `bc3` | `itest:bcdev-wrapped` | 1.0.0.24 | `/coord/handoff/R-783/bc3/bcdev-wrapped.log` |
| `bc3` | `itest:tables` | 1.0.0.24 | `/coord/handoff/R-783/bc3/tables.log` |
| `bc3` | `itest:chunked` | 1.0.0.24 | `/coord/handoff/R-783/bc3/chunked.log` |
| `bc3` | `itest:harden` | 1.0.0.24 | `/coord/handoff/R-783/bc3/harden.log` |
| `bc3` | `itest:lend` | 1.0.0.24 | `/coord/handoff/R-783/bc3/lend.log` |
| `bc3` | `itest:lease` | 1.0.0.24 | `/coord/handoff/R-783/bc3/lease.log` |
| `bc3` | `itest:verify` | 1.0.0.24 | `/coord/handoff/R-783/bc3/verify.log` |
| `bc3` | `itest:testapp` | 1.0.0.24 | `/coord/handoff/R-783/bc3/testapp.log` |
| `bc3` | `itest:agreement` | 1.0.0.24 | `/coord/handoff/R-783/bc3/agreement.log` |
| `bc3` | `itest:verify-scale` | 1.0.0.24 | `/coord/handoff/R-783/bc3/verify-scale.log` |
| `bc1` | setup | 1.0.0.24 | `/coord/handoff/R-783/bc1/setup.log` |
| `bc1` | `itest:bcdev` | 1.0.0.24 | `/coord/handoff/R-783/bc1/bcdev.log` |
| `bc2` | setup | 1.0.0.24 | `/coord/handoff/R-783/bc2/setup.log` |
| `bc2` | `itest:bcdev` | 1.0.0.24 | `/coord/handoff/R-783/bc2/bcdev.log` |
| `bc1` | `itest:bcdev-names` | 1.0.0.24 | R-783b, `/coord/handoff/R-783b/bc1/bcdev-names.log` |
| `bc1` | `itest:bcdev-wrapped` | 1.0.0.24 | R-783b, `/coord/handoff/R-783b/bc1/bcdev-wrapped.log` |
| `bc1` | `itest:tables` | 1.0.0.24 | R-783b, `/coord/handoff/R-783b/bc1/tables.log` |
| `bc1` | `itest:chunked` | 1.0.0.24 | R-783b, `/coord/handoff/R-783b/bc1/chunked.log` |
| `bc1` | `itest:harden` | 1.0.0.24 | R-783b, `/coord/handoff/R-783b/bc1/harden.log` |
| `bc1` | `itest:lend` | 1.0.0.24 | R-783b, `/coord/handoff/R-783b/bc1/lend.log` |
| `bc1` | `itest:lease` | 1.0.0.24 | R-783b, `/coord/handoff/R-783b/bc1/lease.log` |
| `bc1` | `itest:verify` | 1.0.0.24 | R-783b, `/coord/handoff/R-783b/bc1/verify.log` |
| `bc1` | `itest:testapp` | 1.0.0.24 | R-783b, `/coord/handoff/R-783b/bc1/testapp.log` |
| `bc1` | `itest:agreement` | 1.0.0.24 | R-783b, `/coord/handoff/R-783b/bc1/agreement.log` |
| `bc1` | `itest:verify-scale` | 1.0.0.24 | R-783b, `/coord/handoff/R-783b/bc1/verify-scale.log` (+ `verify-scale.json`) |
| `bc2` | `itest:bcdev-names` | 1.0.0.24 | R-783c, `/coord/handoff/R-783c/bc2/bcdev-names.log` |
| `bc2` | `itest:bcdev-wrapped` | 1.0.0.24 | R-783c, `/coord/handoff/R-783c/bc2/bcdev-wrapped.log` |
| `bc2` | `itest:tables` | 1.0.0.24 | R-783c, `/coord/handoff/R-783c/bc2/tables.log` |
| `bc2` | `itest:chunked` | 1.0.0.24 | R-783c, `/coord/handoff/R-783c/bc2/chunked.log` |
| `bc2` | `itest:harden` | 1.0.0.24 | R-783c, `/coord/handoff/R-783c/bc2/harden.log` |
| `bc2` | `itest:lend` | 1.0.0.24 | R-783c, `/coord/handoff/R-783c/bc2/lend.log` |
| `bc2` | `itest:lease` | 1.0.0.24 | R-783c, `/coord/handoff/R-783c/bc2/lease.log` |
| `bc2` | `itest:verify` | 1.0.0.24 | R-783c, `/coord/handoff/R-783c/bc2/verify.log` |
| `bc2` | `itest:testapp` | 1.0.0.24 | R-783c, `/coord/handoff/R-783c/bc2/testapp.log` |
| `bc2` | `itest:agreement` | 1.0.0.24 | R-783c, `/coord/handoff/R-783c/bc2/agreement.log` |
| `bc2` | `itest:verify-scale` | 1.0.0.24 | R-783c, `/coord/handoff/R-783c/bc2/verify-scale.log` (+ `verify-scale.json`) |
| `bc3` | `itest:stale-publish` | 1.0.0.24 | R-783d, `/coord/handoff/R-783d/stale-publish-bc3.log` |
| `bc3` | R-759b's proof leg (the R740 probe, id set 1; V1 and V0) | 1.0.0.24 | R-783d, `/coord/handoff/R-783d/proof/` (driver `run-proof.sh`; exits are in `v1.json` and `v0.json`, both 6, not in `driver.log`) |
| `bc3` | Continia stack, `--predict --with-continia --accept-build 28.4.53241.56646` (read-only) | 1.0.0.24 | R-783d, `/coord/handoff/R-783d/continia-predict-bc3.log` (all the apps resident and equal) |

**Added 2026-10-26 (R-783b, R-783c, R-783d).**
- **One lease per gate.** Every row above was run under its own coord lease, released at once.
- **The right server.** Every itest's first line names 192.168.2.77 and the server's port (bc1 7049, bc2 7149,
  bc3 7249).
- **Compared with server1.** The bc1, bc2 and bc3 rows were compared with server1's R-689b pass of the same gate.
  Times, hosts, ids and scratch names were masked. No verdict, count, note or check differed, with one exception:
  `verify-scale` on today's build prints extra `mutants: N, median` progress lines. It is measurement mode, so it
  is never gated.
- **Masked diffs** are beside each bc1 log as `<gate>.diff`.
- **Two bc1 gates first stopped before any server call** in a fresh worktree:
  - `verify` lacked the `sandbox-tests` `.alpackages`;
  - `verify-scale` lacked `LETHAL_VERIFY_SCALE_OUT`.

  Before the rest ran, `bc-republish.ts alpackages --server bc1` filled `sandbox-tests`, `sandbox-harden-tests`
  and `sandbox-data-tests` (`alpackages*.log`). Each gate then ran under its own lease.
- **The bc3 proof leg** is a probe plus the CLI, not an itest, so it has no first line. Its config was written by
  `--write-config-only`, so it names docker1.

**Unproven on docker1:** `itest:stale-publish` and R-759b's proof leg on `bc1` and `bc2`; `itest:hang` runs on
`bc3` only (R-658). A docker1 restart starts each server from a fresh CRONUS: rerun the setup script before a gate.

### server1 (192.168.2.157), history: the servers before 2026-10-26

The table below is the record of what was proven on server1 before it went off, kept as history. It is not proof
for server1 today.

This table is the record. It lists the pairs exactly as the autonomy runbook
(`docs/superpowers/runbooks/autonomy/README.md`, "Proof is PER SERVER") does. Each pair below
PASSED on 2026-10-21 under the runtime-17 fixtures, per mutant equal to its baseline or frozen table
where the gate has mutants, with no baseline re-recorded. The control column is the LethAL Control
version the server held during that proof, read by `lethal doctor`'s `control-version` check before
each server's queue. A proof holds only for the control version it ran under, because control
builds take different paths in some gates.

**As of 2026-10-25, every BC gate is proven on bc1, bc2 and bc3 under LethAL Control 1.0.0.24** (R-689b;
the build `extensions/lethal-control/app.json` and `CONTROL_SHA256` in `scripts/bc-linux-setup.ts` pin; logs
under `/coord/handoff/R-689b/`). The rows that read 1.0.0.24 below passed there, the exceptions being the two
hang rows (bc1 and bc2), which stay as they read (hang runs on bc3 only, R-658). On bc1 the first
`itest:verify-scale` hit a BC `System.OutOfMemoryException` and left a lease orphaned; the owner restarted
the NST, setup was re-run, and `verify-scale`, `testapp` and `agreement` passed after it (`bc1b/`). The
sha256 of the control app and the content digests of all 14 fixture apps were identical before and after
the restart (`bc1/setup-bc1.log`, `bc1-restart/setup-bc1.log`), so bc1's earlier 11 passes stand
(orchestrator ruling). On bc3, `verify`, `verify-scale`, `testapp` and `agreement` were re-run
(`bc3b/`) after a missing-symbols setup slip.

R-604's history (2026-10-22: 14 gates on each server, 42 pairs, under 1.0.0.23): R618's `itest:lend`
was added on 2026-10-22 and passed on all three. bc2 was moved to
that build first, measured 2026-10-21 by `bc-republish.ts control` as an upgrade with nothing removed,
read back with the pinned sha256 (`/coord/handoff/R-604/control-bc2.log`), and its 13 gates were
re-proven after it. bc1's 9 gates proven earlier under the older build were re-proven too. On bc1
and bc3 the same tool, run after the proofs, read the resident control package back by sha256 and
found it equal to `CONTROL_SHA256`, so it published nothing (`/coord/handoff/R-604/control-bc1.log`,
`/coord/handoff/R-604/control-bc3.log`): all three servers hold the pinned bytes, not only the
pinned version that `lethal doctor` reports. Re-prove a server's gates whenever its control build or
fixture apps change.

| server | gate | LethAL Control | proof (log) |
|---|---|---|---|
| `bc1` | `itest:bcdev` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc1/bcdev-bc1.log` |
| `bc1` | `itest:bcdev-wrapped` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc1/bcdev-wrapped-bc1.log` |
| `bc1` | `itest:bcdev-names` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc1/bcdev-names-bc1.log` |
| `bc1` | `itest:tables` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc1/tables-bc1.log` |
| `bc1` | `itest:verify` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc1/verify-bc1.log` |
| `bc1` | `itest:verify-scale` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc1b/verify-scale-bc1.log` (after the NST restart; see the paragraph above) |
| `bc1` | `itest:stale-publish` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc1/stale-publish-bc1.log` |
| `bc1` | `itest:testapp` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc1b/testapp-bc1.log` |
| `bc1` | `itest:lease` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc1/lease-bc1.log` |
| `bc1` | `itest:chunked` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc1/chunked-bc1.log` |
| `bc1` | `itest:hang` | 1.0.0.23 | not re-proven at 1.0.0.4; hang does not run on bc1 (R-658). Was R-604, `/coord/handoff/R-604/bc1-hang.log` |
| `bc1` | `itest:harden` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc1/harden-bc1.log` |
| `bc1` | `itest:agreement` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc1b/agreement-bc1.log` |
| `bc2` | `itest:bcdev` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc2/bcdev-bc2.log` |
| `bc2` | `itest:bcdev-wrapped` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc2/bcdev-wrapped-bc2.log` |
| `bc2` | `itest:bcdev-names` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc2/bcdev-names-bc2.log` |
| `bc2` | `itest:tables` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc2/tables-bc2.log` |
| `bc2` | `itest:verify` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc2/verify-bc2.log` |
| `bc2` | `itest:verify-scale` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc2/verify-scale-bc2.log` |
| `bc2` | `itest:stale-publish` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc2/stale-publish-bc2.log` |
| `bc2` | `itest:testapp` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc2/testapp-bc2.log` |
| `bc2` | `itest:lease` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc2/lease-bc2.log` |
| `bc2` | `itest:chunked` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc2/chunked-bc2.log` |
| `bc2` | `itest:hang` | 1.0.0.23 | unproven (tests app 1.0.0.4, R-658). Was R-604, `/coord/handoff/R-604/bc2-hang.c23.log` |
| `bc2` | `itest:harden` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc2/harden-bc2.log` |
| `bc2` | `itest:agreement` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc2/agreement-bc2.log` |
| `bc3` | `itest:hang` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc3/hang-bc3.log` (supersedes R-658's run at 1.0.0.23, `/coord/handoff/R-658/hang-bc3/hang.log`) |
| `bc3` | `itest:bcdev` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc3/bcdev-bc3.log` |
| `bc3` | `itest:bcdev-wrapped` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc3/bcdev-wrapped-bc3.log` |
| `bc3` | `itest:bcdev-names` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc3/bcdev-names-bc3.log` |
| `bc3` | `itest:tables` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc3/tables-bc3.log` |
| `bc3` | `itest:verify` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc3b/verify-bc3.log` |
| `bc3` | `itest:verify-scale` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc3b/verify-scale-bc3.log` |
| `bc3` | `itest:stale-publish` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc3/stale-publish-bc3.log` |
| `bc3` | `itest:testapp` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc3b/testapp-bc3.log` |
| `bc3` | `itest:lease` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc3/lease-bc3.log` |
| `bc3` | `itest:chunked` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc3/chunked-bc3.log` |
| `bc3` | `itest:harden` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc3/harden-bc3.log` |
| `bc3` | `itest:agreement` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc3b/agreement-bc3.log` |
| `bc1` | `itest:lend` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc1/lend-bc1.log` |
| `bc2` | `itest:lend` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc2/lend-bc2.log` |
| `bc3` | `itest:lend` | 1.0.0.24 | R-689b, `/coord/handoff/R-689b/bc3/lend-bc3.log` |

**R582's run (2026-10-22, build 7a8ff82c, LethAL Control 1.0.0.23).** R582 switched R577's "a kill
must reproduce" rule on for bcdev, which moved some counters. Each of the 13 BC gates ran ONCE, on
the one server below, and passed per mutant with every kill re-run and reproduced
(`docs/superpowers/specs/2026-10-22-r582-bcdev-kill-reproduction-precommitment.md`, r3a 8cbae6d1).
Only these 13 pairs are proven under the new counters; the other 26 pairs in the table were not
re-run. Each moved figure was measured on its gate's server only: tables `groupedCalls` 414 and
chunked 42 / 62 on bc3, hang 46 / 40 / 6 on bc2. Logs are `/coord/handoff/R-582/gate/<server>/<gate>.log`.

| server | gates under R582 |
|---|---|
| `bc1` | `itest:verify-scale`, `itest:bcdev`, `itest:bcdev-names`, `itest:verify`, `itest:testapp` |
| `bc2` | `itest:hang`, `itest:harden` (second run; the first was BLOCKED on a pre-commitment counting error, r3a), `itest:agreement`, `itest:bcdev-wrapped`, `itest:stale-publish`, `itest:lease` |
| `bc3` | `itest:tables`, `itest:chunked`, `itest:bcdev-names` (R-599's live check, after the in-place publish of Sandbox Names Tests and back: run 1 on build 42c7dc7b and run 2 on d89d6eb4, each 36 / 0 / 0 with every kill reproduced by 2 killer rows; `/coord/handoff/R-599/live/6-gate.log`, `live/run2/6-gate.log`) |

`itest:stale-publish` and `itest:lease` have no per-mutant figures; they passed their own checks.
`itest:envtool` is host-only and not proven on any bc server. `itest:alrunner-v3` and
`itest:growth` need no BC server. (`itest:alrunner`, the .NET al-runner's gate, was retired by R654.)

**bc3's fixture apps (R599, R605).** R-604's pre-commitment predicted that bc3's four stale apps
(`Sandbox App`, `Sandbox Hang`, `Sandbox Names`, `Sandbox Names Tests`) would end up resident at
their app.json versions after uninstall, the bound `Microsoft.NAV.unpublish` action, and a publish.
**That prediction FAILED.** The removal worked (`Sandbox Tests` and `Sandbox Hang Tests` had to come
off too, as dependents), but the dev endpoint then refused `Sandbox App` 1.0.0.2 with HTTP 422,
because a gate had left it at the minted 1.0.20747.27757 (R605; `/coord/handoff/R-604/republish-bc3.log`).
R-604 stopped on bc3 and reported it. The restore that followed was NOT the plan: it was done under
the orchestrator's ruling (a) of 2026-10-21 (`/coord/handoff/R-604/rulings.md`). Under that ruling,
the three targets went back at versions minted by `reserveAppVersion` (`--mint`), the three test
apps at their app.json versions, each read back by version and sha256 (`republish-bc3-restore.log`).
`itest:hang` was re-proven first, and the rest followed only after it passed. No bc3 result differed
from bc1's or bc2's, so nothing there is a Continia-stack difference.

Earlier proofs not in the table: `itest:verify-scale` also passed on `bc2` under master's code before
R-583 merged, and `itest:bcdev` passed on all three servers in R589, before the runtime-17
fixtures. bc3's earlier `itest:hang` proof (R-389, `/coord/handoff/R-389/bc-live/hang-bc3.log`) is
replaced by R-604's, made after the republish.

Superseded by the table, and kept as history, because they ran under the older control build,
1.0.0.22 (measured 2026-10-21): R-583 phase 2's proofs on bc1 (bcdev, bcdev-wrapped, bcdev-names,
tables, verify-scale, stale-publish, testapp, lease) and on bc2 (chunked, hang, harden, agreement),
in `/coord/handoff/R-583/gates/p2-<gate>-<server>.log`; R-595's bc1 `itest:verify`
(`/coord/handoff/R-595/itest-verify-bc1-e2e-PASS.log`, control not recorded); and R-604's first
bc2 round (bcdev, bcdev-wrapped, bcdev-names, tables, verify, verify-scale, stale-publish,
testapp, lease), in `/coord/handoff/R-604/bc2-<gate>.log`. Every one of them passed. For bc2
`itest:agreement`, R-583's earlier run of master's code was NOT REPRODUCED (an ordering deviation,
`p2-master-agreement-bc2.log`), and the orchestrator accepted the R-583-code PASS in its place
(`/coord/handoff/R-583/gates.md`).

## bc4: BC 29

`bc4` is BC 29 W1, build 29.0.54011.57673, on the same host as bc1-bc3 (OData 7448, dev 7449, API 7452, company
`CRONUS International Ltd.`), allocated to lethal (R-826b, R833, GitHub #49 and #47). bc1-bc3 stay BC 28.4 and
nothing about them changes.

- **Known to** `scripts/bc-linux-setup.ts` and `scripts/bc-republish.ts` (`--server bc4`), the out-of-use marker
  check (dev port 7449) and `scripts/r658-hang-gate.sh bc4` (a stop-capable server like bc2 and bc3; #49 needs a
  hang there). `--server all` does NOT include it. `--with-continia` and `--accept-build` are bc3's: bc4 refuses
  them by name.
- **Its symbols are its own.** The shared symbol cache is `/coord/cache/bc-symbols/bc4/<build>-<hash8>/`, per
  server and per build, so a bc4 fill never replaces a 28.4 dir. A fixture's `.alpackages` is per worktree, not per
  server: `bc-republish.ts alpackages --server bc4` overwrites that worktree's 28.4 symbols, so use a worktree of
  its own for bc4 and do not run a 28.4 gate or compile there.
- **The proof rule applies in full.** A gate runs on bc4 only after its frozen figures reproduce per mutant ON bc4,
  under the current fixtures. BC 29 is a new platform, so a difference may be BC moving rather than a LethAL bug; it
  is still a BLOCK. Do not re-record: whether bc4 gets its own baselines is the owner's call. A gate with no row in
  the table below is not proven on bc4: use bc4 only for read-only predicts and the work R833 names.
- **The 408 form is not measured on bc4.** Every hang on bc4 answered the 400 (GitHub #49). `itest:hang` accepts
  the 400 form on bc4 and the 408 form on bc1-bc3 (`stopFormFor`, which also checks the config's port).
- **bc4's SQL Server has Full-Text Search, and bc4 carries the Continia 30 stack** (coord PR-67, 2026-11-17).
  - **The first attempt:** Continia Customer Onboarding 30.0.0.0 was refused with HTTP 422 ("Text optimized index ... the SQL
    Server Full-Text Search component is not installed").
  - **The owner's fix** (q-20261117T183405-4c6fee36): bc4-sql-1 was recreated on `bclan/mssql-fts:16.0.4305.5`
    (`FULLTEXTSERVICEPROPERTY('IsFullTextInstalled')=1`), and bc4-bc-1 restarted, giving a fresh CRONUS.
  - **The database is in memory:** a host restart loses it, and so do the apps. bc1 and bc2 are unchanged and have no Full-Text
    Search. bc3 has it since 2026-12-15 (see [The servers](#the-servers)).
  - **A BC-only restart is never safe on the bclan servers** (owner, q-20261117T220300-9c964f63, 2026-11-17):
    - the bc-runner entrypoint deletes the test framework apps from SQL on every start, then republishes them;
    - with SQL kept, that republish is blocked, because AI Test Toolkit still depends on Test Runner;
    - so Test Runner stays uninstalled, and every BC API call fails with HTTP 400 ("metadata object Table 130450 was not found").

    Kraken now always restarts SQL, then BC. That wipes the in-memory database, so after ANY restart, re-run
    `bc-linux-setup.ts --server <bcN>` and republish every app the server carried. On 2026-11-17 bc4 was recreated twice; the
    second time, setup, Continia 30 ×7, DO and DO Test were republished under one held lane-code lease (PR-67).
  - **Then, under the lane-code lease (attempt 045, released):**
    - `bun scripts/bc-linux-setup.ts --server bc4` published the LethAL Control build that `extensions/lethal-control/app.json` names and every fixture app (doctor ok for all
      four fixtures);
    - PR-67's `scripts/bc-continia-publish.ts` published all the Continia 30 apps (System Application, Core, Connector App,
      Customer Onboarding, Delivery Network, Delivery Network - Onboarding, Core Internal Activation App 30.0.0.35781). Each was
      read back: equal sha256, installed, one row.

    Evidence: `/coord/handoff/PR-67/bc4/setup.log`, `publish2.log`.
  - **Re-proved on the fresh database with the Continia apps** (2026-11-18, the table below).
  - **A user's dependency that needs Full-Text Search** is now a doctor check: R1110, coord PR-128.

### bc4 proof table (2026-11-22, LethAL Control 1.0.0.29; the earlier proofs are kept below it)

**Since PR-738 (R1386, 2026-12-10)** setup publishes the current control (1.0.0.36 since PR-789) to `bc4` and `bc5` unless
a run names `--control-pin pr309`. This proof is under 1.0.0.29; a gate run on `bc4` under the current control needs a new
proof first.

**Under 1.0.0.29 (coord PR-309):**
- **The build:** branch lethal/pr309 at 49a635ec, in its own worktree (bc4's BC 29 symbols must not overwrite a 28.4
  worktree's).
- **Setup:** the same build was published to bc4 earlier that day by PR-309's mechanism check (`bc-linux-setup.ts
  --held-lease`, upgraded from 1.0.0.28, read back by sha256 545efbea… = local). The proof's setup found it already pinned.
- **The gates:** the 13 gates and `itest:hang` (400 form) under one coord lease (`/coord/handoff/PR-309/prove.sh bc4`). Each
  log's `[itest target]` line names `bc4`. Then `doctor` was ok, and the lease was released healthy.

| server | gate | LethAL Control | proof (log) |
|---|---|---|---|
| `bc4` | setup; the 13 gates and `itest:hang` (400 form) | 1.0.0.29 | `/coord/handoff/PR-309/prove/bc4/<gate>.log`, `run.log`, `setup.log` beside them |

**Under 1.0.0.28 (coord PR-198):**
- **The build:** master c73eb7ac, in its own worktree (bc4's BC 29 symbols must not overwrite a 28.4 worktree's), after
  `bc-linux-setup.ts --held-lease` upgraded bc4 from 1.0.0.27 (read back by sha256).
- **The gates:** the 13 gates and `itest:hang` (400 form) under one coord lease (`/coord/handoff/PR-198/prove.sh bc4`). Each
  log's `[itest target]` line names `bc4`. Then `doctor` was ok, and the lease was released healthy.

| server | gate | LethAL Control | proof (log) |
|---|---|---|---|
| `bc4` | setup; the 13 gates and `itest:hang` (400 form) | 1.0.0.28 | `/coord/handoff/PR-198/bc4/<gate>.log`, `run.log`, `setup.log` beside them |

**Under 1.0.0.27 (coord PR-180):**
- **The build:** branch lethal/pr-180 at 8e62c9d6, after `bc-linux-setup.ts` upgraded bc4 from 1.0.0.26 (read back by sha256).
- **The 13 non-hang gates:** run under one held coord lease by lethal-code (`/coord/handoff/PR-180/gates/run.sh`, `run.log`).
  Each log's `[itest target]` line names `bc4`, and each passed its own comparison with its baseline.
- **After the 13:** `doctor` was ok and the lease was released healthy. Then the hang gate ran under its own lease and passed.

| server | gate | LethAL Control | proof (log) |
|---|---|---|---|
| `bc4` | setup; `itest:bcdev`, `bcdev-names`, `bcdev-wrapped`, `tables`, `chunked`, `harden`, `lend`, `lease`, `verify`, `testapp`, `agreement`, `verify-scale`, `stale-publish` | 1.0.0.27 | `/coord/handoff/PR-180/gates/<gate>.log`, `run.log`, `setup.log` beside them |
| `bc4` | `itest:hang` (400 form) | 1.0.0.27 | `/coord/handoff/R-658/hang-bc4-20261118T225101Z-2029916/` (log `/coord/handoff/PR-180/gates/hang.log`) |

**Under 1.0.0.26, the re-proof earlier that day:**
- **The build:** master 2f8e2ee7, on the fresh database with the Continia 30 stack and DO installed.
- **The 13 non-hang gates:** run under one held coord lease by lethal-code (`/coord/handoff/bc4-reproof/run.sh`, `rest.sh`,
  `run.log`). Each log's `[itest target]` line names `bc4`.
- **One driver slip:** `itest:verify-scale` first stopped at once because `LETHAL_VERIFY_SCALE_OUT` was unset. The lease was
  kept, and the gate passed on its rerun.
- **After the 13:** `doctor` was ok and the lease was released healthy. Then the hang gate ran under its own lease
  (`scripts/r658-hang-gate.sh bc4`).

The R-826b proof (2026-11-07, LethAL Control 1.0.0.25, master 86d13b68) predates the fresh database. Its logs stay under
`/coord/handoff/R-826b/final/bc4-13/`.

| server | gate | LethAL Control | proof (log) |
|---|---|---|---|
| `bc4` | `itest:bcdev` | 1.0.0.26 | `/coord/handoff/bc4-reproof/bcdev.log` |
| `bc4` | `itest:bcdev-wrapped` | 1.0.0.26 | `/coord/handoff/bc4-reproof/bcdev-wrapped.log` |
| `bc4` | `itest:bcdev-names` | 1.0.0.26 | `/coord/handoff/bc4-reproof/bcdev-names.log` |
| `bc4` | `itest:tables` | 1.0.0.26 | `/coord/handoff/bc4-reproof/tables.log` |
| `bc4` | `itest:verify` | 1.0.0.26 | `/coord/handoff/bc4-reproof/verify.log` |
| `bc4` | `itest:verify-scale` | 1.0.0.26 | `/coord/handoff/bc4-reproof/verify-scale.log` |
| `bc4` | `itest:stale-publish` | 1.0.0.26 | `/coord/handoff/bc4-reproof/stale-publish.log` |
| `bc4` | `itest:testapp` | 1.0.0.26 | `/coord/handoff/bc4-reproof/testapp.log` |
| `bc4` | `itest:lease` | 1.0.0.26 | `/coord/handoff/bc4-reproof/lease.log` |
| `bc4` | `itest:chunked` | 1.0.0.26 | `/coord/handoff/bc4-reproof/chunked.log` |
| `bc4` | `itest:harden` | 1.0.0.26 | `/coord/handoff/bc4-reproof/harden.log` |
| `bc4` | `itest:agreement` | 1.0.0.26 | `/coord/handoff/bc4-reproof/agreement.log` |
| `bc4` | `itest:lend` | 1.0.0.26 | `/coord/handoff/bc4-reproof/lend.log` |
| `bc4` | `itest:hang` (400 form) | 1.0.0.26 | `/coord/handoff/R-658/hang-bc4-20261118T203110Z-3879484/` (log `/coord/handoff/bc4-reproof/hang.log`) |

## bc-demo: not a gate server (R663)

**docker1 has no bc-demo (R783).** It copies bc1-bc3 only. `bc-demo-setup.ts` takes its host from the same setting
as the gate servers, so since R806 it probes server1's port 7349 again; whether bc-demo still answers there is not
measured. If it answers, the script goes on to set it up, with no lease, so **nobody runs it until the owner rules
on bc-demo.** Moving bc-demo is the owner's to decide. `LETHAL_DEMO_HOST` works only with `--laptop`.

`bc-demo` is a fourth BC on Linux instance on server1 that belongs to the Directions EMEA talk. It
uses the next port block after bc3: OData 7348, dev 7349, API 7352. It is in no lease pool and no
allocation, no gate runs on it, and `bc-linux-setup.ts` refuses `--server bc-demo` (`all` means bc1-bc3
only). `scripts/bc-demo-setup.test.ts` fails if it ever enters `SERVERS`, the lease path or an itest.

`bun scripts/bc-demo-setup.ts [--dry-run]` sets it up, and is also the demo reset after a server1
reboot. It takes no lease. It refuses if `/coord/machine/allocation.json` lists bc-demo, probes the
dev port once without a login, and when nothing answers prints the owner steps (start the instance,
open the ports) and exits 2. Otherwise it reads the login from `/coord/secrets/bc-demo.env` if that
exists, else from `/coord/secrets/bc-linux.env`; fills or reuses the symbol cache
`/coord/cache/bc-symbols/bc-demo/` from bc-demo itself; writes the gitignored
`examples/gift-card/lethal.config.demo.json`; publishes LethAL Control (`CONTROL_APP`), gift-card
and gift-card-tests, decided by content as above; and runs `lethal doctor`. Nothing comes from the
internet, so it works with the network off. Measured on 2026-10-22 it was not up
(`/coord/handoff/R-663/measure.md`).

With `--laptop` (R663b) it runs on server1 itself with no `/coord`: localhost (or
`LETHAL_DEMO_HOST`), the login from `.lethal-demo.env` or the environment, and the cache, control
app and bc-dev-mcp under the checkout's `.lethal-cache/`. See [talk-laptop.md](../talk-laptop.md).

## Other servers

- **Cronus28 is parked** (owner, 2026-10-21). It became unreachable from the kraken container that
  day, at a new address. Its figures from before stay as history.
- **Cronus284 is CentralGauge's, not LethAL's** (owner, 2026-10-21). LethAL used it from
  2026-09-26 to 2026-10-20; those measurements stay as history. Never lease, publish to or clean up
  there. Cronus281, Cronus282 and Cronus283 are CentralGauge's too.
