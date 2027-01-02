# LethAL

Mutation testing for Microsoft Dynamics 365 Business Central AL code. It tells you which of your AL tests actually catch bugs.

[![Release](https://img.shields.io/badge/release-0.1.0--alpha.4-orange)](CHANGELOG.md)
[![TypeScript](https://img.shields.io/badge/typescript-7.0-blue)](https://typescriptlang.org)
[![Bun](https://img.shields.io/badge/runtime-bun-black)](https://bun.sh)
[![AL](https://img.shields.io/badge/target-Business%20Central-orange)](https://learn.microsoft.com/dynamics365/business-central/dev-itpro/developer/devenv-dev-overview)

> **Alpha.** The tool is honest about its limits rather than complete. See [Limits](#limits) before
> quoting a score. Read [`CHANGELOG.md`](CHANGELOG.md) for what shipped and what did not.

## What it does

LethAL makes small, deliberate breakages in your AL code (flips a `<` to `<=`, empties a block, drops a `TestField`, changes a return value), then runs your tests against each one. A test suite that stays green while the code is broken is not protecting you.

The technique is called **mutation testing**, and it is long established outside the BC world; what
is new here is the AL implementation, not the idea. It answers a question a coverage report cannot:
coverage tells you a line **ran**, mutation tells you a line is **checked**. If the line's behaviour
can change and every test still passes, running it proved less than the coverage number suggested.

LethAL calls each deliberate change a **mutant**. A mutant is **killed** when one of your tests
fails. Your suite caught it, which is the good outcome. It **survives** when every test still
passes, which means nothing you have written notices that behaviour. It is **no-coverage** when no
test runs that code at all. The share your tests killed is the **mutation score**.

**Your AL is never modified.** LethAL copies your project into a scratch directory under
the OS temp dir, changes the copy there, compiles that, and publishes it. There is nothing to
revert. In your app's folder `lethal run` writes its database, `lethal.sqlite` (`--db` puts it elsewhere). A clean run removes the scratch directory at the end; a run that fails or is quarantined keeps it
and prints its path, since a compile error names files in it. What *does* persist is on the server: the modified build stays published until you
republish your own app (see [Restoring your app after a run](#restoring-your-app-after-a-run)),
which is why LethAL is for a **sandbox or dev container, never a production tenant**. `lethal run` never modifies or publishes your test project. `lethal verify` compiles and publishes it once per call that runs a survivor, and leaves it installed; to put your own test app back, republish it the way you normally do (for the target app, see [Restoring your app after a run](#restoring-your-app-after-a-run)).

## Prerequisites

The `lethal` binary itself needs **no Bun, Node or npm** to run. (The sample `mcpCommand` below,
`["bun", "x", "bc-dev-mcp"]`, does start Bun when the `bcdev` backend runs, so Bun must be on your
PATH for that one. A different `mcpCommand` removes the need.) For the `bcdev` backend you need:

- A Business Central container, dev server, or hosted sandbox, which must be **single-tenant** (see [Limits](#limits))
- The AL Language VS Code extension, which supplies `alc` and `altool` (LethAL picks the `bin/`
  build matching your host: Windows, Linux or macOS)
  - or `bcdev.alcPath` / `bcdev.altoolPath` in your config pointing at any `alc` / `altool`, if
    your server needs specific tool builds. The two are independent: they may name different
    builds, and together they replace the extension install entirely
- For the `bcdev` backend: `bc-dev-mcp`. You do not host or start anything. LethAL runs it for you.
  You name the command in your config (`bcdev.mcpCommand`, e.g. `["bun", "x", "bc-dev-mcp"]`) and
  each run spawns its own
- The `LethAL Control` extension published on your server. It is a small AL app that lives in this
  repo; step 2 of [Quick start](#quick-start) builds and publishes it

The offline `al-runner-v3` backend needs no BC server at all; see
[Running without a BC server](#running-without-a-bc-server-the-al-runner-v3-backend).

Building from source needs:

- [Bun](https://bun.sh) 1.x
- Rust 1.96 or newer (install it with [rustup](https://rustup.rs)), and a C linker (`cc`; on Debian
  and Ubuntu, `apt install build-essential`)
- clang/LLVM 23.1.2. If you do not have it, `bash scripts/install-llvm.sh <platform-key>` installs it
  (for example `linux-x64`) under `${TMPDIR:-/tmp}/llvm-23.1.2`, which some reboots clear (set `TMPDIR`
  to a folder you keep first). Its last line is the `export LLVM_BIN=...` to run next

## Installation

The [releases page](https://github.com/SShadowS/LethAL/releases) has a ready `lethal` for each platform, and the control app that belongs
to it as a zip. Take both from the same release.

To get a newer state than the last release, build it yourself. This produces a standalone `lethal`
executable in `build/` that needs no Bun, Node or npm to run. The parser LethAL uses is a native
add-on that you build first; `bun run build:binary` refuses to run without it:

```bash
git clone https://github.com/SShadowS/LethAL
cd LethAL
bun install
bash scripts/install-llvm.sh linux-x64          # skip if clang/LLVM 23.1.2 is installed
export LLVM_BIN=<the folder the script printed>   # skip with the line above
bun scripts/build-native-parser.ts
bun run build:binary
```

Check what you built. `--version` reports the commit it came from and the mutation operators it
can actually apply, so a stale binary cannot pass for a current one. The file name ends in your
platform (`windows-x64.exe`, `linux-x64`, `linux-arm64`, `darwin-x64` or `darwin-arm64`):

```bash
ls build/
./build/lethal-0.1.0-alpha.4-linux-x64 --version     # on Windows: build\lethal-0.1.0-alpha.4-windows-x64.exe
```

Everywhere below, `lethal` means that executable. From a source checkout you can skip the build and
run `bun packages/runner/src/cli.ts` instead. See [`docs/releasing.md`](docs/releasing.md) for how a
release is cut.

## Running without a BC server: the `al-runner-v3` backend

The `al-runner-v3` backend runs your tests offline with the Rust al-runner. It needs no BC server,
no container and no `bcdev` section. It is **Linux x64 only** and **not authoritative** (see
[Limits](#limits)). It needs four things.

**1. A gated al-runner.** LethAL runs only a build it has measured. Install the newest release LethAL
lists. The installer needs `curl`, `tar` and `xz` (the `xz-utils` package on Debian and Ubuntu), and
writes `~/.local/bin/al-runner`:

```bash
curl -fsSL https://github.com/aldevtools/BusinessCentral.AL.Runner/releases/download/edge/install.sh | sh -s -- <tag>
```

`<tag>` is the release tag LethAL lists. When `lethal doctor` finds no usable al-runner, its
`al-runner-v3` line prints the exact command with the current tag.

This is a **sibling build** of what LethAL itself tracks. LethAL's own tooling follows al-runner's
`edge`, whose files are replaced in place, so an old edge build cannot be fetched. You run a numbered
release instead: its own binary, with its own gate run, usually at a different commit.

**2. Microsoft's symbol files for one BC version.** These are the System Application, Base Application
and so on, as `.app` files. Download them from Microsoft's public package feed (no login):

```bash
bun scripts/fetch-ms-symbols.ts 28 ./symbols
```

`28` is the BC major version. The script takes the newest build of that major and prints the exact
`bcVersion` line for your config. Use that value as printed: it must be the System Application's
four-number version. The script refuses a major the feed does not carry.

**3. `alc`, the AL compiler.** LethAL compiles every batch with `alc` before al-runner runs it. With
the AL Language VS Code extension installed, LethAL finds `alc` there and you can skip this step.
With no VS Code, Microsoft offers no Linux `alc` download, only the extension's universal package,
which holds `alc.dll`, a .NET program. So you need the **.NET runtime** with `dotnet` on PATH. The
script reads which major version alc needs (from `alc.runtimeconfig.json`) and tells you if `dotnet`
is missing. Without root, Microsoft's installer puts it under your home folder (use the major the
script names; 10 at the time of writing):

```bash
curl -fsSL -o dotnet-install.sh https://dot.net/v1/dotnet-install.sh    # read it, then:
bash dotnet-install.sh --channel 10.0 --runtime dotnet --install-dir "$HOME/.dotnet"
export PATH="$HOME/.dotnet:$PATH"
bun scripts/fetch-alc.ts ./alc
```

It pins AL Language 18.1.2842859 (a stable build, not the marketplace's pre-release), unpacks the
compiler into `./alc/bin/`, writes a small `./alc/alc` wrapper script that calls the `dotnet` it found
by its full path and sets `DOTNET_ROOT`, and prints the `"alcPath"` line for your config.

**4. A config with only an `alRunnerV3` section.** Nothing else is needed: no `bcdev`, no server, no
credentials.

```json
{
  "alRunnerV3": {
    "packagesDir": "/home/you/symbols",
    "bcVersion": "28.5.54151.54365",
    "alcPath": "/home/you/alc/alc",
    "environment": "onprem"
  },
  "selectorIds": { "selectorId": 90199, "controlId": 90198, "tableId": 90197 }
}
```

- `environment` is required: `"onprem"` or `"saas"`, the server your code runs on. Tests that call
  `SetTestabilitySoftwareAsAService(false)` and code that checks `IsSaaS` behave differently in each. If you
  leave it out, LethAL reads `environmentType` from the target's `.vscode/launch.json` (`OnPrem` is
  `onprem`; `Sandbox` and `Production` are `saas`). If neither names one, the run is refused before it
  compiles anything (R938).

- `bcVersion` is four numbers (`28.5.54151.54365`, not `28.5`). It must equal the System Application
  in `packagesDir`.
- `path` is optional. With none set, LethAL looks for the binary at `~/.local/bin/al-runner` (your home
  folder; the full path), where the installer puts it. If you do set `path`, write the full path:
  a `~` in the value is not expanded.
- `alcPath` is optional when the AL Language extension is installed.
- `selectorIds` are three object ids from your own app's id range; `lethal init` picks them, and skips
  ids that your own code or a dependency's codeunits already use. The values above fit the gift card demo.

Check it, then run. `lethal doctor --config <file>` on a config like this prints the line
`al-runner-v3` (the al-runner version, whether it is a gated build, and that `bcVersion` matches the
symbols, and, when you set `alcPath`, that it is an executable file) and the line `al-runner-v3-environment`. A run prints one line,
`[lethal] al-runner: <path> (<version>)`, naming the al-runner it used. A full walk-through on the gift
card demo is in [examples/gift-card/README.md](examples/gift-card/README.md#run-it-with-no-bc-server-the-al-runner-v3-backend).

**How tests run on this backend:**
- **Tests after a refused test run alone** (`alRunnerV3.refusedCutTail`, on by default).
  - When al-runner refuses a test at baseline, LethAL stops that test codeunit's run before it. The later tests (the "tail") run
    alone, each from a fresh state, and only those that pass alone at baseline are used.
  - A survivor that only such tests cover can be wrong, and is marked (see [Reading the report](#reading-the-report)).
  - **A kill found this way can be wrong too:** al-runner can answer differently for a test that runs alone. One such kill was found in an
    earlier check against BC. Its cause was a fault in al-runner that has since been fixed (R1406, al-runner issue 8721). Each such kill
    has a `[refused-cut tail ...]` note in its `killingTestFailure`.
  - **To check such a kill on BC,** run its line there: `lethal run --backend bcdev ... --lines <file>:<line>`. `--confirm-from` does not do it: it
    takes survivors and `no-coverage` rows, never kills.
  - **To turn it off,** set `"refusedCutTail": false`. A `--resume` across that change is refused: start a fresh run.
- **al-runner's login replay is off by default.** LethAL sets `ALRUNNER_LOGIN_REPLAY=0` for every al-runner it starts, and ignores any
  `ALRUNNER_LOGIN_REPLAY*` variable in your own environment.
- **`"isolation"` in the `alRunnerV3` section says what the tests of one codeunit share.** Under `test`, they run together
  and keep the codeunit's global variables from test to test. Under `method`, each test runs alone. The default, `auto`,
  chooses per test codeunit: it stays on `test` unless `method` passes strictly more tests at baseline (R1269).

**Settings for long runs** (al-runner v3, set as environment variables before `lethal run`):
- **The last window's order, on by default** (R1447, R1468). With several lanes, a long run can end with most lanes idle
  while one large block of mutants finishes. LethAL now hands out the blocks of each batch's last window costliest first.
  It moves whole blocks only, never the tests inside a mutant's run, so it is designed not to change a verdict. A
  mutant that hung in your previous run counts at its stored time, so its block goes early too ("known hangs"). Those
  are read from the run's own results store (`--db`, by default `lethal.sqlite` in the project); with no earlier
  finished run there, one line says so and the run goes on. At the end of each mutant phase a line gives the idle lane
  seconds, so you can see whether the order helps on your project.
  - To turn it off: `LETHAL_V3_UNIT_ORDER=manifest`. To read no hangs: `LETHAL_V3_KNOWN_HANGS=off`. To read another
    store's hangs: `LETHAL_V3_KNOWN_HANGS=<path to its lethal.sqlite>`; a store that does not fit is refused by name.
  - **Start the largest blocks even earlier, off by default:** `LETHAL_V3_EARLY_LAST_BLOCKS=1`. A block that costs more
    than one lane's share of the last window then goes out one window earlier. It needs the order above and a batch of
    three windows or more; a line says how many blocks moved, or why none could. A block's results are stored later than
    it finishes, so a run that ends with an error or a crash can lose more finished work. A run stopped with Ctrl+C keeps it.
  - **New hangs, off by default** (R1620): a mutant that hangs for the first time looks cheap, so its block can still come last. With
    `LETHAL_V3_HANG_NEIGHBOURS_FIRST=1`, once a mutant hangs in a test, the blocks of the same file in the last window that the same
    test covers go next. The price: several lanes can then be in hanging blocks at once, so LethAL's stop for an al-runner process that
    closes again and again can come earlier. The run then ends early and says so, and `--resume` goes on with it. It is new, and
    not measured on a full run yet.
- **Two steps, off by default** (R1453). A mutant's first two covering test codeunits go first, and the rest only if
  those two did not kill it. That saves the test runs that come after a kill.
  - **To turn it on:** `LETHAL_V3_PREFETCH_STEPS=2`. It needs packed requests (`LETHAL_V3_PACK_ENTRIES=256`, and
    `--workers 2` or more), and `"isolation": "test"` in the `alRunnerV3` section. Without packing it says so in one line
    and sends everything in one step. Under the default isolation `auto`, it splits nothing: a test codeunit that `auto`
    runs one test at a time is not split.
  - **Finer steps:** `LETHAL_V3_PREFETCH_STEPS=doubling` sends 1, 1, 2, 4, 8 ... codeunits a step, by the same rules. It
    also splits a mutant with only two or three covering codeunits. It is new, and not measured on a full run yet.
  - **What it gave:** on one large project, a full run with two steps and the last window's order was clearly shorter,
    with every verdict and every killing test unchanged. On a Microsoft app, two steps changed no verdict either.
  - **Why it is off by default** (the owner's ruling, 2026-12-17): under the default isolation `auto` it would change no
    run, so a default would only hide a setting that matters under `test`. Turn it on for a long run that uses isolation
    `test`, and compare one run with it and one without, mutant by mutant, before you rely on it.
- **A shorter check of each kill, off by default** (R1453). LethAL repeats every kill before it counts it. Normally it
  repeats the killing test together with the tests before it in its codeunit. With `LETHAL_V3_KILL_CHECK_ALONE=1` it first
  runs the killing test alone. If that does not confirm the kill, the normal check follows, and it must succeed twice when the
  test had passed alone. It does nothing for a test codeunit whose tests run one at a time, such as one that isolation
  `auto` moved to `method`. It is new, and not measured on a full run yet. A run with it cannot resume one without it.
- **A shorter check of the baseline, off by default** (R1606). When one al-runner process runs the whole baseline, LethAL runs a few
  test codeunits again, each in a process of its own, and compares. Each of those processes normally compiles your app again. With
  `LETHAL_V3_FRESH_SERVE_SAMPLES=1` only one of them always does; the others may read a stored compile. If any comparison differs,
  LethAL runs the whole baseline again in separate processes, and all of those few compile again. The report's `baselineCrossChecks`
  names the one that was compiled again, and those that had a second run only. The price: an answer that al-runner gives only in the
  mode that stays running between requests (`serve`) is seen in that one codeunit, not in the others. The saving is not measured
  yet. A run with it cannot resume one without it.
- **The file check beside the request, off by default** (R1619). Before each request to al-runner, LethAL reads your instrumented app and
  the tests again, to be sure that they are still what the compiler checked. With `LETHAL_V3_CHECK_BESIDE_REQUEST=1` that check runs while
  al-runner works on the request. No answer is used before its check has passed. If the check fails, the answer is thrown away and the run
  stops, as it does without the setting. The price: a file that is edited and changed back while the run goes on is missed more easily. It is
  new, and not measured on a full run yet. A run with it cannot resume one without it.

## Quick start

Four steps from a checkout to a first result. Do them against a **sandbox or dev container**, never
a production tenant, for the reason in step 3. A slower walk through the gift card example, written
for a person: [Your first week with LethAL](docs/first-week.md).

**1. Write `lethal.config.json` next to your AL app.** `lethal init --project path/to/your-al-app`
writes one for you, including the three injected object ids picked from your own app.json id ranges
(the one field nobody can guess, and the one whose absence fails at publish time). Fill in the
server it leaves as a placeholder. For the login, prefer `--credentials-env <USER_VAR>,<PASS_VAR>`, so the
file names two environment variables and holds no secret (see "Keep the login out of the file" below);
otherwise fill in the placeholders. `lethal init --project ... --backend al-runner-v3`
writes the offline `alRunnerV3` section instead (its `bcVersion` is a placeholder you must replace).

To write it by hand instead, every field below is required; LethAL refuses to start and names any
that are missing. The user and password are placeholders, so put your own in:

```json
{
  "bcdev": {
    "mcpCommand": ["bun", "x", "bc-dev-mcp"],
    "server": "http://YourContainer",
    "serverInstance": "BC",
    "company": "CRONUS",
    "username": "admin",
    "password": "pw",
    "packageCachePath": "C:/path/to/your-al-app/.alpackages",
    "controlSymbolPath": "C:/path/to/LethAL/extensions/lethal-control/lethal-control.app",
    "env": {
      "BC_DEV_USER": "admin",
      "BC_DEV_PASSWORD": "pw"
    }
  }
}
```

`env` is not optional in practice: `bc-dev-mcp` reads credentials from `BC_DEV_USER` /
`BC_DEV_PASSWORD` rather than from parameters, and the process LethAL spawns inherits only a fixed
allowlist of variables from your shell, so without this block it fails with *"Missing connection
settings: username"*. `tenant` defaults to `default`.

**Keep the login out of the file.** If you have a secrets file or a CI secret store, name the
environment variables that hold the login instead of typing it. `lethal init --project ...
--credentials-env BC_USER,BC_PASSWORD` writes this for you:

```json
"credentialsEnv": { "username": "BC_USER", "password": "BC_PASSWORD" }
```

Use it in place of `username`, `password` and the `env` block. LethAL reads the two variables when
it loads the config and fills in all four itself. It refuses, by name, a config that has
`credentialsEnv` and also `username`, `password`, `env.BC_DEV_USER` or `env.BC_DEV_PASSWORD`, a
variable that is not set or is empty, and a config that also has an `envTool` section (the tool
supplies the login there). `lethal doctor` shows the variable names and whether each is set. The
values are never printed, reported or stored.

`"stopHungSessions": true` in the `bcdev` section records the server owner's yes for
`--stop-hung-sessions` (below): every `lethal run --backend bcdev` and `lethal verify` with this
config then ends a hung mutant's session as if the flag were given. Leave it out (or `false`) and
only the flag turns the stop on. A config with an `envTool` section ignores it. Set it only for a
server whose owner agreed, such as your own sandbox.

**2. Build and publish `LethAL Control`.** This is the one thing you install on the server. It owns
the state a republish of your own app cannot reset, which is how LethAL knows which change is
currently switched on:

```bash
# from the LethAL checkout. alc comes with the AL Language VS Code extension
alc "/project:./extensions/lethal-control" \
    "/packagecachepath:./extensions/lethal-control/.alpackages" \
    "/out:./extensions/lethal-control/lethal-control.app"
```

Publish the resulting `lethal-control.app` to your server the way you publish any other app:
`Publish-BcContainerApp -containerName <name> -appFile <path> -skipVerification -sync -upgrade`
for a container, or the VS Code publish command. Point `controlSymbolPath` at that same file.

**3. Check the setup before spending any time on a run:**

```bash
lethal doctor --config lethal.config.json
```

This changes nothing. It reports the server, the control-app version, `alc`/`altool`, and whether
anything still holds the server from an earlier run, all at once, rather than letting a real run
discover them one at a time.

**4. See how big the job is, then run a slice of it:**

```bash
lethal run --project path/to/your-al-app --dry-run

lethal run --project path/to/your-al-app \
           --tests   path/to/your-test-app \
           --backend bcdev \
           --config  lethal.config.json \
           --only       "src/Posting/**" \
           --tests-only "src/Posting/**" \
           --out        report.json

lethal explain report.json
```

Start scoped. A run above 1,000 mutation sites is refused by default: it costs days and usually
cannot even publish. The limit counts sites, not scope, so one large file can exceed it even with
`--only` (see [Limits](#limits)). On bcdev, a method holding more than 4,800 guards is refused too,
whatever `--allow-large-run` says (measured on BC 28.4; R826).

**Not ready to point it at your own app?** There are two complete BC extensions to run it against,
both of which have a green test suite that misses something real. Each runs in seconds and shows
what a survivor, a `no-coverage` row and a killed mutant look like on code you can read in one
sitting.

- [`examples/gift-card`](examples/gift-card/README.md): one planted bug in a balance calculation,
  and the shortest path to seeing the point. 72 mutants, 43 killed, 17 survived, 12 no-coverage:
  a score of 71.7%.
- [`examples/credit-limit`](examples/credit-limit/README.md): three gaps rather than one, and the
  only demo that can show `remove-calcfields`: it reads a FlowField through `CalcFields`, which the
  gift-card app deliberately does not. 55 mutants, 32 killed, 9 survived, 14 no-coverage: a
  score of 78.0%.

Both are frozen per mutant, so you can check a re-run against the committed baseline rather than
against a total:

```bash
lethal campaign compare --manifest examples/credit-limit/campaign.json \
                        --stage demo --report your-rerun.json
```

## A worked example

**1. Your app code** (`--project`). The only thing LethAL ever mutates. One procedure, one comparison:

```al
codeunit 50100 "Pricing"
{
    procedure IsOverBudget(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit(Amount > Budget);
    end;
}
```

**2. Your test code** (`--tests`). LethAL discovers the tests inside it and asks the server to run
them; publishing the test app stays your own workflow (see "Publishing your test app" below).

```al
codeunit 50101 "Pricing Tests"
{
    Subtype = Test;

    var
        Pricing: Codeunit "Pricing";

    [Test]
    procedure TestOverBudget()
    begin
        if not Pricing.IsOverBudget(101, 100) then
            Error('101 vs 100 must be over budget');
        if Pricing.IsOverBudget(99, 100) then
            Error('99 vs 100 must not be over budget');
    end;
}
```

**3. Three operators claim a site in the app code.** The test app contributes none. That is the whole
mutant set for this procedure:

| Mutant | Operator | Change |
|--------|----------|--------|
| `M0001` | `lethal.empty-block` | the procedure body becomes `begin end` |
| `M0002` | `lethal.return-value` | `exit(Amount > Budget)` becomes `exit(not (Amount > Budget))` |
| `M0003` | `lethal.conditional-boundary` | `Amount > Budget` becomes `Amount >= Budget` |

**4. All three ship in ONE published app**, each behind a runtime guard, not three
compile-and-publish cycles. This is what LethAL emits (reformatted here for reading; the emitter
does not indent, and nothing human ever has to):

```al
codeunit 50100 "Pricing"
{
  var
    MutationSelector: Codeunit "Mutation Selector";

  procedure IsOverBudget(Amount: Decimal; Budget: Decimal): Boolean
    begin
      if MutationSelector.Active('M0001') then begin
        begin end;
      end else if MutationSelector.Active('M0002') then begin
        begin
            exit(not (Amount > Budget));
        end;
      end else if MutationSelector.Active('M0003') then begin
        begin
            exit(Amount >= Budget);
        end;
      end else begin
        begin
            exit(Amount > Budget);
        end;
      end;
    end;
}
```

**You never see this code.** It is a throwaway build, a petri dish. See
[What it does](#what-it-does) for what is and is not touched.

The final `else` is your original code, so with no change switched on that published app behaves
exactly as yours does. Switching to the next change is a table write, not another publish, which is
why one build can carry them all.

**5. LethAL activates one mutant at a time** and runs the tests coverage says reach it:

```
mutant   file:line                          operator                     verdict          killing test
M0001    src/Pricing.Codeunit.al:5          lethal.empty-block           killed           Pricing Tests.TestOverBudget
M0002    src/Pricing.Codeunit.al:5          lethal.return-value          killed           Pricing Tests.TestOverBudget
M0003    src/Pricing.Codeunit.al:5          lethal.conditional-boundary  survived
score: 66.7%  (killed 2, survived 1, no-coverage 0, ...)
SURVIVORS BY PROCEDURE (1 with survivors):
  1 reached: tests ran it and still passed, so check its result. See each: lethal explain <report.json> --suggest
    1 survived  Pricing.IsOverBudget  (2 killed, 0 no-coverage)
```

A survivor whose changed code no test ran is counted as `never reached`: it needs a new test case, not a better check.
`unknown` means LethAL could not tell. A run that did not measure this prints neither.

`M0003` is the finding, and you can read it straight off the test in step 2. That test pins the answer
at 101 vs 100 and at 99 vs 100, but never at 100 vs 100, and `>` differs from `>=` only when the two
are equal. So no assertion it makes can tell the mutant from your code. The other two mutants both
change the answer at 101 vs 100, where the first `Error` catches them. The report carries enough to act
on that without re-deriving anything:

```json
{
  "mutantCode": "M0003",
  "operatorName": "lethal.conditional-boundary",
  "verdict": "survived",
  "file": "src/Pricing.Codeunit.al",
  "line": 5,
  "procedureName": "IsOverBudget",
  "originalText": "Amount > Budget",
  "mutatedText": "Amount >= Budget",
  "coveringTests": ["Pricing Tests.TestOverBudget"],
  "coverageAttribution": "exact",
  "guardObserved": true
}
```

`coverageAttribution: "exact"` means that test genuinely executed *this* procedure, not merely
something in the same object; `guardObserved: true` means an instrumented guard fired while it ran.
Together they separate "your test reaches this code and does not check it" from "nothing ran it at
all", which is the distinction the [Limits](#limits) section is about.

**6. `lethal explain report.json` states that reading rather than leaving you to derive it.** It
reads the report file and nothing else (no server, no database, no config), and for each survivor
says whether a test provably ran that procedure or only something in the same object, with a
pointer to the evidence for each claim.

What it will **not** tell you is which test to write. That is deliberate: a surviving change may be
a missing assertion, a change no test can or should catch, or behaviour nobody ever specified, and
only the first is a test problem. It states what is proven and what is not, and leaves the
judgement where the domain knowledge is.

Here the first reading is right, so the fix is one more assertion in the test that already covers the
procedure:

```al
        if Pricing.IsOverBudget(100, 100) then
            Error('equal amounts must not be over budget');
```

*(The AL above is real and compiles; the step 5 verdicts are worked through from the step 2 test
rather than recorded from a run. The frozen figures under [Development](#development) are measured.)*

## Reading the report

Beyond killed, survived and no-coverage, three verdicts show up on longer runs:

| Verdict | Meaning |
|---------|---------|
| **timeout-killed** | The change ran past its time budget and BC confirmed it stopped the session. A kill resting on a stopped session rather than a failing assertion, and the weakest evidence there is |
| **known-survivor** | Only in a report made by an older LethAL: a survivor taken from an earlier run and not measured again. **After any edit of the app it can be wrong** (R1565) |
| **error** | No verdict could be obtained. Never counted as a kill or a survivor |

**A survivor is not automatically a finding**, and this is the single most useful thing to
understand about the output. LethAL records *how* it decided which tests cover a change, in a field
called `coverageAttribution` (`attribution` in `lethal explain`), and the answer changes what
"survived" is worth:

- `"exact"`: a test provably executed **that procedure**. "These tests ran this code and did not
  notice the change" is a real gap in your tests.
- `"object"`: the tests executed *something in that object*; whether they ever reached the changed
  line is **unknown**. Treating these as weak tests sends you rewriting tests that may never have
  run it.
- `"line"`: a trigger on `al-runner-v3`, where the tests executed **the changed statement's own line**. Read it as `exact`.
- `"all-green"`: coverage could not place the change, so every test that passed was run. It says the least.

On a real 148-mutant run this was **19 exact against 88 object**. Reading all 107 as findings would
have meant roughly 87 pointless tests. `lethal explain` exists to make that distinction impossible
to miss.

**When a test judged nothing, the score line says so, and each survivor says what that means for it (R1583).** A test that was
refused, that timed out, that LethAL stopped or that did not pass at baseline (the first run, without a mutant) cannot kill
anything. So a mutant that only it would kill reads `survived`. When a run has such tests and has survivors, a line beside the
score counts the survivors. For example:

```text
Of 12 survivors: 4 reached by a test that judged nothing, 3 near such a test, 5 not known, because 3 tests were not run and 1 test did not pass at this run's baseline. Such a test kills nothing, so a survivor that only such a test would kill is not a real gap in your tests. Get those tests to run and pass, or run this app on BC
```

The survivor's row says the same in its field `unjudged`, with the tests' names:
- `reached`: such a test ran code of the mutant's procedure or trigger. Look at that test before you write a new one.
- `nearby`: such a test is in the codeunit of a test that covers the mutant.
- `not-known`: the run had such a test, and nothing ties it to this mutant.

A row without the field has no such doubt. But in a report of an older LethAL, which has no `failedAtBaseline`, `survived` without
the field means "not known". The console lists the first two kinds. The report names the tests in `notRunAtBaseline` (for example a
TestPage or a permission refusal on `bcdev`) and `failedAtBaseline`, and adds the caveat
`survivors-beside-unrun-tests`. No verdict or score changes. To settle those survivors, get the tests to run and pass, or run
them where the tests can run (see the next section). Measured on one customer project: 9 of 47 such survivors
were killed on BC by a test v3 had refused (PR-381, PR-387). On al-runner-v3, `notRunCauses` groups
those tests by cause: often one earlier test of their codeunit changed a number sequence, and all the
later tests were refused for it. The banner names that earlier test (R1461).

**Survivors marked as possibly false (al-runner-v3, R1530).** Some survivors carry a mark, for one or both of two reasons:
- **A refused test reaches the code** (`[v3-refused-test-reached]`): a test that al-runner refused had run code of the
  mutant's procedure or trigger before its refusal, or runs the mutant's statement when it runs alone. On BC that test runs to
  its end and may kill the mutant. LethAL runs a test alone, once and without a mutant, when it was refused only because of an
  earlier test of its codeunit (with coverage on and the serve transport; the console says for which tests that gave nothing).
- **Only tests that ran alone cover it** (`[v3-only-alone-tests]`): after a refusal, the later tests of that codeunit run alone. On BC
  they run after the refused test.

The report says how many tests were refused and how many survivors are marked, and prints what the score
would be if every marked survivor were a kill. The marked ones are in the lists above. The score itself does not change, and `--fail-on-survivors` counts the marked
survivors. An unmarked survivor can be false too, because a refused test may reach code only after the point of its refusal, or
only through its codeunit's `OnRun` or the login, and a test run alone lacks what the earlier tests left behind. And the marks
see only tests that al-runner refused or stopped, not a test that ran and gave a wrong result. Check
the marked ones on BC (next section) before you write a test for them.

The same tests can hide coverage: a mutant that only they would reach reads `no-coverage`. So another line beside the score says
it too, also when nothing survived:

```text
The 40 no-coverage mutant(s) can include code that only the 3 test(s) without a verdict at baseline reach (5 of them name one in their failureNote). Before you write a test, look whether one of those tests (notRunAtBaseline in the run report) already covers that code.
```

LethAL does not say which of the other mutants are affected, because it cannot know what a test that stopped early would have
reached. Two ways to name the test were measured on one customer project, and neither was good enough (R1451).

Two more fields worth knowing. `operatorName` names the rule that produced a change. For example,
`lethal.conditional-boundary` turns `>` into `>=`. `basis` values like `R29` point at a numbered
entry under [`docs/roadmap/`](docs/roadmap/) holding the evidence for a claim, so nothing in the
output asserts something you cannot go and check.

### When an `al-runner-v3` survivor is a good lead

The `al-runner-v3` backend is not authoritative (see [Limits](#limits)), but most of its survivors
are still worth acting on. A mark in the survivor's `failureNote` tells you which ones to check first.

**The four marks.** Each is followed by test names, and each means that a kill BC would make may be **not measured**:
- `[v3-refused-test-nearby]`: al-runner refused one or more tests at baseline in the same test codeunit as a test that
  covers the mutant. Those tests never ran under the mutant.
- `[v3-refused-test-reached]` and `[v3-only-alone-tests]`: see "Survivors marked as possibly false" above.
- `[v3-refused-reader-before-covering]`: a covering test passed under the mutant after an earlier test, green at baseline, did not
  pass there.

For example:

```text
[v3-refused-test-nearby] Invoice Send Tests.Post_WhenRenderedAsPdf_SendsOnce: refused by v3 at
baseline in a covering test's codeunit, so a kill it might make on BC is not measured here
```

**What to do with a survivor:**

| v3 survivor | Read it as | Do this |
|---|---|---|
| with none of the four marks | survived | act on it: add or strengthen a test |
| with any of them | not measured | confirm it on BC (`--backend bcdev`) before acting |

**How the first mark was measured** (`[v3-refused-test-nearby]`, "the note" below; 2026-11-18): three scopes of one private customer project,
1,494 mutants, each run on al-runner v3 and on BC (`bcdev`), compared mutant by mutant.
- **Without the note:** 947 survivors. BC agreed on 945 (99.8%). The other 2 are one mutant counted
  in two runs, and its cause is an al-runner wrong answer: `Evaluate` of an empty text into an
  Option field whose `OptionCaption` has empty entries returns true on al-runner and false on BC.
- **With the note:** 78 survivors. BC killed 10 of them with a real failure (12.8%). Each of those
  10 killing tests was one al-runner had refused at baseline.

**Limits of that measurement:**
- It is one project. Another project's code may reach al-runner differences this one did not.
- The note marks the test **codeunit**, not the test. A noted survivor whose real killer is in
  another, unrefused codeunit is still measured. You cannot tell which from the note alone.
- The BC side ran on BC on Linux. There, a test that renders an RDLC report fails with "RDLC report
  rendering is not implemented on Linux BC", so a mutant that sends a test into a report render is
  scored killed by the server, not by your test ([R1121](docs/roadmap/R1121.md)). 11 more of the 78
  noted survivors were killed that way, and they are not counted as real kills above. When you
  confirm on BC, read the killing failure before crediting the kill.

**A table no test reached** (`[v3-no-test-in-table]`, [R1427](docs/roadmap/R1427.md)). On v3, a mutant in a table trigger does not run
when no baseline test has a line in that table. It reads `no-coverage`, and its note says how many tests did not pass: what such a test would
have run after it stopped is not known. Read it as "no passing test came near this table", so the finding is a missing test, not a weak one.
Code that runs at install is not measured. When one test has no coverage answer (it was stopped at the time limit, for example), or a
refused test did reach the table, these mutants run every passing test as before and can read `survived`.

**Confirm only the noted survivors on BC** (`--confirm-from`, `lethal confirm-merge`). You do not
have to run the whole project on BC. Run v3 first, then ask BC about the mutants the note marks:

```text
lethal run --backend al-runner-v3 ... --out v3.json
lethal run --backend bcdev ... --confirm-from v3.json [--confirm-sample 30] [--confirm-seed <text>] --out bc.json
lethal confirm-merge v3.json bc.json --out confirmed.json
```

The BC run deploys only: the noted survivors, the `no-coverage` rows whose note says v3 refused the
covering tests, one `no-coverage` mutant per table that no test reached on v3 (`[v3-no-test-in-table]`, above; at most 12 tables),
and a seeded sample (default 30) of unnoted survivors. The sample re-measures, for
your project, how often an unnoted survivor is wrong. `--confirm-sample 0` turns the sample off, not the others.

**A table no test reached, on BC.** The two runs agree only when BC's own coverage places no test in the table either: BC then runs every
passing test against the mutant, and none kills it. When a test kills it on BC, or BC's coverage puts one in the table, the merge says so in its
first line, unless the v3 report says that this test did not pass there: al-runner's coverage missed that table, so do not trust its other
`no-coverage` mutants. Without a kill the mutant stays `no-coverage` either way. `--confirm-noted only-alone` sends none of them.

On a large project the noted survivors can be thousands. `--confirm-noted only-alone` sends only those marked
`[v3-only-alone-tests]`, and no `no-coverage` row; the sample stays the same and can then cost more than the marked rows (`--confirm-sample 0` leaves it out). It is a cheaper first look, not a proof
about the rest: the merge gives the left-out rows the group `noted-left-out` and says how many there are. The mark rests
on one codeunit (R1406). The run is refused when no `survived` row holds the mark.

Every `survived` mutant marked `[v3-only-alone-tests]` (only tests that ran alone cover it, R1406) is a noted
survivor, wherever the mark stands in its note. The merge
writes a separate `lethal-confirmation` file ([schema](schemas/confirmation-v2.schema.json)), not a
report. Each mutant is marked with who measured it: BC, or v3. A BC `error` is not a measurement, so
that mutant keeps v3's verdict. A kill on the Linux RDLC stub stays a kill but is counted apart. The
merge prints "N survivors, M of them measured on BC" beside every score, and refuses by name when the
two runs do not belong together (different source, flags, suite, identity scheme or LethAL build). "Source" is, for the
app and for the test project: the `.al` files, `app.json` without its `version` (so a version bump alone is not a
difference), and the other files that may be built in, such as layouts, translations and resources. A report, a log or
a note beside them does not count. After any edit of these, make the al-runner report again: the merge keeps
its kills, and a kill made before the edit may not hold after it (R1567). A report from a LethAL before R1567 does not
record these files, so it is refused. Files checked out with other line ends count as different.
The two runs often read different dependency symbols (v3 and BC are different builds). That is not a
refusal: the file records both hashes, sets the flag `dependency-symbols-differ`, and the merge
prints one line about it. It also names each package that the app or its tests need and that differs between the
two runs (`dependencyPackages`, R1584), and refuses nothing for it. Microsoft's packages are compared by version
only. For the others the AL source is compared too, when both packages hold it; a change in a layout, a permission file
or the manifest alone is not seen.

**What BC did not settle.** A noted mutant can come back from BC without an answer, so the merge counts those and
gives each a `notSettled` reason in its row. A BC `survived` settles a noted survivor only when every refused test
its note names passed at BC's baseline, and every test that covered it on v3 ran on it on BC (a test that v3 only added
for code that ran before the codeunit's first test, `coveredByStart`, is left out). The reasons: `bc-error`,
`bc-no-coverage`, `bc-walk-pruned` (BC stopped before it ran every covering test), `refused-test-failed-on-bc`, `refused-test-not-run-on-bc`, `covering-test-not-run-on-bc`,
`no-v3-covering-test`, and `not-recorded` (a report does not hold what the check needs). No verdict and no score
changes: read those survivors as not measured. On one customer pair, BC settled 15 of 35 noted survivors (counted
from that run's event log, because its report is older than the lists the merge reads). When v3 ran with coverage
off, nearly every noted survivor reads `covering-test-not-run-on-bc`, because v3 then lists every green test.

**Limits:**
- **"Settled" is only as good as BC's coverage.** A refused test that BC's coverage does not place on the mutant is
  taken as not reaching it. Coverage may miss a test that does ([R1328](docs/roadmap/R1328.md), not decided).
- **A mutant v3 killed is never re-checked.** A false v3 kill stays in the final score.
- **A refused test can hide a survivor from the note.** A refused test in a codeunit that has no
  passing covering test of the mutant leaves that mutant unnoted, unless it had run code of the mutant's procedure
  before its refusal, or runs the mutant's statement when alone (R1530). Only the sample can catch the rest.
- **The note marks a codeunit, not a test,** so some noted mutants cost BC time and change nothing.
- **Unnoted survivors outside the sample keep v3's verdict.** The sample bounds that error; it does
  not remove it. When fewer survivors were drawn than there are unnoted survivors, the merge prints
  a one-sided 95% upper bound on the unnoted kill rate (3 divided by the number BC scored `killed`
  or `survived`, printed beside it, when BC killed none). When every unnoted survivor was drawn, it
  says "all unnoted survivors measured" instead. The BC run must be `--backend bcdev`, and the merge
  recomputes the selection from the v3 report and refuses if the BC report recorded another. If BC kills any sampled survivor, the merge
  prints `unnoted-disagreement`: run the whole scope on BC.
- **Same source, same build.** Run both from one commit, with the same LethAL. The two runs must agree on the
  source (above), `--only`, `--exclude`, `--operator`, `--lines`, preprocessor symbols, `--tests-only` and
  `--exclude-test`. Another build of LethAL is refused, and so is a report that does not say which one
  made it (from before R1574): a kill that a newer LethAL would no longer count would stay in the merged
  score. If you updated LethAL in between, use the old one for the BC run, or repeat the al-runner run.
  A build for another operating system from the same commit is the same LethAL.
- **Not allowed with `--confirm-from`:** `--resume`, `--resume-run`, `--dry-run`.

## Commands

Each command in one line, then the detail. [Quick start](#quick-start) has the first-run sequence. Not in the table: `lethal hybrid-merge`,
which is experimental (see `lethal --help`).

| Command | What it does | Why you'd reach for it |
|---------|--------------|------------------------|
| `lethal init` | Writes a `lethal.config.json` for your app, with three free object ids from its own ranges | To start without guessing the ids |
| `lethal run` | Changes a temporary copy of your app, publishes it, and runs your tests against each change | To find the places a real bug would slip past your tests |
| `lethal run --dry-run` | Lists every change a run would try, touching no server | To see how big the job is before spending container time |
| `lethal explain <report>` | For each change your tests missed, says whether a test actually ran that code or only came near it | So you fix real gaps instead of strengthening a test that never ran the line |
| `lethal verify` | Publishes your test app and runs new and covering tests against the survivors you name, on the build the run left installed (`bcdev` only) | To prove that a test you wrote kills a survivor, without a new run |
| `lethal confirm-merge <v3.json> <bc.json>` | Joins an `al-runner-v3` report with the BC run that checked it (`--confirm-from`) | To say for each mutant whether BC or v3 measured it |
| `lethal export <report>` | Writes the report as Stryker JSON or as one HTML page | To show it in a CI system or a browser |
| `lethal doctor` | Checks the config, the tools and the server in one read-only pass | `run` finds these problems one at a time; `doctor` lists them first |
| `lethal clear-quarantine` | Removes LethAL's local "do not trust this server" record | It refuses to reuse that server until you say it is safe |
| `lethal clear-ceiling` | Forgets a recorded "this file is too big to publish" limit | A publish that failed once for a passing reason would otherwise block files that size forever |
| `lethal force-reset-lease` | Frees the lock a crashed run left on the server | When the next run says the server is held but you know nothing is running |
| `lethal campaign` | Freezes a baseline, checks a run against expectations committed beforehand, diffs later runs | Repeat measurement of one codebase. Not a first-afternoon feature |

If a run aborts partway, continue it instead of starting over:

```bash
lethal run ... --resume
```

**After an edit of the app, `--resume` refuses** and names the files that changed (R1565): an old verdict is about the old
app. Undo the edit to keep the verdicts, or start without `--resume`. An edit is any change to what the app is built
from: its AL, its `app.json` (not its version), the source of a report in a dependency, or another file in it, such as a
report layout or a translation. A log or a report that you write into the app folder is no edit.

**Resume with the LethAL that started the run.** Another version, or one with any file of its own changed, refuses: a
change in LethAL can change a verdict. That includes every run made before R1523. Another AL compiler does not stop
the run: it goes on from scratch and says so at the start.

`lethal run` discovers a stopped environment, a stale control app, a quarantined server, or a
missing `alc`/`altool` one at a time, each only after whatever ran before it. Check all of them at
once, read-only, before spending time on a real run:

```bash
lethal doctor --config lethal.config.json
```

A finished report states what happened; `lethal explain` states what it MEANS. It reads the JSON
file and nothing else (no server, no database, no config):

```bash
lethal explain report.json
```

The output states its own contract, in a `contract` block at the top. Read that rather than this
paragraph, which is deliberately not a second copy of it. In outline: **structure** is versioned
(`explainSchemaVersion`, plus the `derivedFromReportSchemaVersion` it came from) and **prose is
not**, because every machine-usable value is already its own field beside the sentence explaining
it. A report from another schema version, or carrying a value this build cannot interpret, is
**refused** rather than explained with the unrecognised value quietly dropped.

Measuring a real codebase is a campaign, not a run: you state what you expect in a file, **commit
it**, and only then run. `lethal campaign` is what enforces that. Each verb reads a campaign
manifest (`{"recordsDir": ..., "campaignId": ...}`), resolves the records directory it names, and
**refuses unless that stage's committed records are clean in git** before it reads a report:

```bash
lethal campaign freeze  --manifest docs/campaign/2026-08-03-do/campaign.json \
                        --stage rung1 --report report.json --expect-mutants 148
lethal campaign anchors --manifest docs/campaign/2026-08-03-do/campaign.json \
                        --stage rung1 --report report.json
lethal campaign compare --manifest docs/campaign/2026-08-03-do/campaign.json \
                        --stage rung1 --report report.json
```

| Verb | What it does | Exit |
|------|--------------|------|
| `freeze` | Archives the report and freezes its per-mutant verdicts, and the coverage mode they were measured under, under `<recordsDir>/<stage>.*`. A report with no `coverageMode` is refused. Cardinality is asserted **before** anything is written, because the baseline guard *records* a baseline when none exists; a truncated report freezing itself would then agree with itself forever | `0`, or throws |
| `anchors` | Runs the stage's pre-committed anchor gate over the report. **The exit code is the gate**, not the printed text | `0` all passed, `1` a failure |
| `compare` | Diffs a report against the stage's committed per-mutant baseline, **writing nothing**. A missing baseline is refused rather than recorded, which is the whole difference from `freeze`. Refused when the stage and the report were measured under different coverage modes; a stage frozen before R355 records no mode, so its match is reported as "coverage mode UNVERIFIED", never a bare "identical". `--json` prints the result as JSON | `0` identical, `1` differs |

`--stage <name>` names the committed files (`<stage>.precommit.md`, `<stage>.anchors.json`,
`<stage>.baseline.json`); you pick the name. A pre-commitment that is untracked, ignored,
uncommitted, modified or simply missing is refused. The whole point is that you cannot write down
what you expected after seeing the answer.

Recovery, when a session died mid-run and left the container held. A quarantined run prints these
steps with its own server, instance and config. If its message says the lease must not be trusted
until an NST restart (R658: a test hung and BC never confirmed LethAL's stop), restart the BC
service tier first; the commands below assume it answers again.

```bash
# clears the SERVER-side lease and operation marker
lethal force-reset-lease --server http://YourContainer --instance BC --config lethal.config.json

# clears the LOCAL durable quarantine record
lethal clear-quarantine --server http://YourContainer --instance BC
# or take the server and instance from the config, as clear-ceiling does
lethal clear-quarantine --config lethal.config.json
```

**If the message says "timed out after headers" (or "aborted at the hard cap ... after headers") and then "the answer stopped
after N body byte(s) ...: response truncated",** BC began to answer, but the rest did not arrive. The likely cause is a port forward or
a proxy between LethAL and BC that stalls long answers. On a large project a coverage answer can be longer than 100 KB (estimated from its rows, R1246).
Connect LethAL to BC directly, by an address that does not go through the forward or proxy, then use the two commands above and run again.

If a publish failed once for a reason that had nothing to do with size (a container restarting,
say), LethAL will keep refusing files that size. `lethal clear-ceiling` forgets that measurement:

```bash
lethal clear-ceiling --project path/to/your-al-app \
                     --server http://YourContainer --instance BC [--file Big.Codeunit.al]
```

It clears the whole server unless `--file` narrows it, prints every record it removed, and **exits
non-zero when it removed nothing**. You ran it because a file was refused, so "cleared nothing"
is a failure, not a success. The refusal message itself pre-fills this command for you.

From a source checkout, replace `lethal` with `bun packages/runner/src/cli.ts`.

## Driving it from an agent, a script or CI

LethAL is built to be called by a program: one binary, flags rather than prompts, distinct
[exit codes](docs/using-lethal-from-an-agent.md#exit-codes-checked) (two to treat as "no result": `3`, the run does not vouch for
its verdicts, and `4`, it measured nothing), a read-only pre-flight in `lethal doctor --json`, a versioned JSON report, an NDJSON event stream
flushed per event, and `lethal explain`, whose whole purpose is telling a consumer what the data
means rather than making it guess. `lethal verify` then measures whether a test you wrote kills a
named survivor on the build the run left installed; the reference's
[hardening loop](docs/using-lethal-from-an-agent.md#the-hardening-loop-guidance) walks the steps and
its own exit codes.

`lethal verify` sends a new or edited test only to the survivors its own coverage reaches. On apps that
use background sessions, the job queue or SingleInstance state (most real apps), prefer
`--no-reach-filter` when a missed kill would matter (R426); the reference says what the filter cannot see.

Two documents collect that contract so nobody has to derive it from the source:

- [`docs/using-lethal-from-an-agent.md`](docs/using-lethal-from-an-agent.md), the reference: argv,
  exit codes, which output surface answers which question, and the six rules that stop a caller
  reaching a confident wrong conclusion.
- [`skills/lethal-mutation-testing/SKILL.md`](skills/lethal-mutation-testing/SKILL.md), the same
  contract as an agent skill, in the safe order: doctor, dry run, scoped run, read, restore, with
  what to do when a step fails.

Both are checked against the code by `packages/runner/tests/agent-contract.test.ts`: a flag either
document names must exist, and the exit codes and schema versions they promise must be the ones
this build returns. `packages/runner/tests/r869-skill-install.test.ts` also parses every command
the skill shows with LethAL's own argument parser, so a renamed subcommand or flag fails a test here
rather than in your agent.

### Installing the skill

The skill is one file. LethAL is a command-line tool, not an MCP server, so the skill is how an
agent learns to call it. Install it either way:

- **One file.** Put `SKILL.md` in a folder named `lethal-mutation-testing` in your agent's skills
  directory. For Claude Code, for every project:

  ```bash
  mkdir -p ~/.claude/skills/lethal-mutation-testing
  curl -fsSL -o ~/.claude/skills/lethal-mutation-testing/SKILL.md \
    https://raw.githubusercontent.com/SShadowS/LethAL/master/skills/lethal-mutation-testing/SKILL.md
  ```

  Use `.claude/skills/` in a project instead to give it to that project only.
- **As a Claude Code plugin**, which also updates: in Claude Code, run
  `/plugin marketplace add SShadowS/LethAL`, then `/plugin install lethal@lethal`. This copies the
  whole LethAL repository for one skill (81 MB in the plugin cache, measured from a local copy);
  the file route above does not. Only the skill loads: no hooks, agents or MCP servers. Install
  from GitHub as shown: a marketplace added from a local working copy copies its untracked files
  too, so a local `.mcp.json` there would load with the plugin.

The skill is user-invoked (`disable-model-invocation: true`): ask for it, for example "run LethAL
on this project", or type `/lethal-mutation-testing`. It runs the `lethal` binary, which you install
as described above, and it publishes to a BC server, so use a sandbox.

## Configuration

`lethal --help` is the authoritative list. The flags that change what a run **measures**:

| Flag | Default | Description |
|------|---------|-------------|
| `--project` | *(required)* | AL project directory to mutate |
| `--tests` | *(required)* | Test project directory (optional with `--dry-run`) |
| `--backend` | *(required)* | `bcdev` or `al-runner-v3`; optional with `--dry-run` (`al-runner`, the retired .NET al-runner, is refused by name: `al-runner-v2-retired`, R654) |
| `--only <glob>` | *(all files)* | Only these files contribute mutants. Repeatable. Cannot change a verdict, because every file is still parsed, compiled and published |
| `--changed-since <ref>` | *(all lines)* | Only mutants on the lines that differ between `git merge-base <ref> HEAD` and your working tree, plus every line of untracked `.al` files that git does not ignore. `--changed-since HEAD` takes only uncommitted edits. It joins with `--lines`. A **deleted** line adds no mutant: give the whole procedure with `--lines` for that. **Changed tests are not measured**, and survivors on other lines are not looked for; the summary says so and counts the changed test files, or says "not checked" (R1525). No mutant on the changed lines: exit `8`. Flagged `line-narrowed`. On one large project, with the whole test suite as baseline, such a run took 2 to 4 minutes on a quiet machine with 2 lanes |
| `--changed-tests` | off | For changed **tests** (al-runner-v3 only). It compares today's tests with those of the latest full run in `--db` and measures only what the changed ones decide: the mutants a changed or removed test had killed, with every covering test; and the others the changed tests reach, with those tests alone, except those an unchanged test had killed. A helper a test calls counts as part of it, and in doubt a test counts as changed. When there is anything to measure, the whole suite runs once without mutants. **No score**: the answers stand in the report's `changedTests`, and "not killed by the changed tests" is no survivor. It accounts for every kill of the older run: lost, still killed, held by an unchanged test that still passes, or not known and why. After an edit of the **app** none is held: a kill that was not measured now is not known (R1565). The older run must be a full one with the same settings, `"isolation": "test"` included (the default `auto` is refused). Refused beside `--resume` and every flag that narrows a run. It cannot be resumed. No changed test, or none that decides anything: exit `8`. Flagged `narrowed` |
| `--max-changed-tests <n>` | `100` | With `--changed-tests`: refuse when more tests than this changed. A full run is the better answer then |
| `--lines <file>:<a>-<b>` | *(all lines)* | Only mutants that touch these lines. Repeatable, `<file>:<n>` for one line, paths relative to the project. Flagged `line-narrowed` |
| `--tests-only <glob>` | *(whole suite)* | Only these test files run at baseline. Repeatable. **Can change a verdict**: excluding a killing test manufactures a survivor. Flagged `tests-narrowed` in the report |
| `--exclude-test <Codeunit.Method>` | *(none)* | Leave one test method out of the run (bcdev only; al-runner-v3 runs whole codeunits and refuses). Repeatable. A name that matches no test is refused. **Can change a verdict**: a mutant only that test kills reads survived or no-coverage. Flagged `tests-narrowed`; the report lists it in `excludedTests` |
| `--keep-company-tests` | off | A bcdev or envtool run LEAVES OUT every test method that writes the Company table (`Insert`, `Delete` or `Rename` on a `Record Company`, in the method or in one test-app procedure it calls; a write two calls away is not seen), by name, reason `company-write` in `excludedTests`, flagged `tests-narrowed` (R1113: on BC 29 such a test broke the server's tier). A no-coverage mutant in an object those methods name reads `error` / `left-out-test-reach` (not measured), never survived. This flag runs them: use it on a server you can restart. `--dry-run` reads it. al-runner-v3 leaves nothing out |
| `"ciSessionKind"` (config) / `--ci-session-kind` | *(none; required when needed)* | `client` or `headless`: the session kind your CI runs tests in. The flag overrides the config (flag, then config, then unset), for a config you cannot edit. A run with a session-kind-sensitive test (`HandlerFunctions`; on al-runner-v3 also TestPage) refuses without it. The report lists such tests and flags `session-kind-mismatch` when the backend's kind differs (bcdev is headless, v3 client unless `noClient`). See R1168 |
| `--dry-run` | `false` | Plan mutants without executing them |

Cost and recovery:

| Flag | Default | Description |
|------|---------|-------------|
| `--max-guards-per-batch <n>` | *(unbounded)* | Guards per published build. Publish cost scales with guard count, since BC recompiles server-side |
| `--mutant-timeout-ms <n>` | `180000` | Floor for a mutant's time budget. On `al-runner-v3` the default is instead `max(60000, 20 × the largest green baseline test + 5000)` ms (R954). Applied as `max(2 × that test's baseline, floor)`. An explicit value **replaces** the floor rather than stacking with it. On a BC server the most is 420000 ms: a larger value is refused, and a larger budget that LethAL works out is cut to it, with a warning (R1296). The default is deliberately generous: too low leaves the server stuck and blocks every mutant behind it, while too high only makes a genuine hang take longer to score `timeout-killed` |
| `--baseline-timeout-ms <n>` | `120000` | How long one baseline test may run before LethAL stops it. Raise it for a test that is slow rather than hung. On a BC server the most is 420000 (R1296). On `al-runner-v3` with its default transport, a test that reaches the limit is then left out: the other tests of its codeunit run once more without it, and the run goes on (warning `baseline-timeout-left-out`). A test that runs alone is not left out: no other test waits for it. Past the request ceiling minus 30 s, a run warns (`baseline-timeout-over-ceiling`): a hosting gateway can then cut a hung test's call before LethAL can stop it, and the run quarantines |
| `--resume` / `--resume-run <id>` | *(none)* | Continue an aborted run, reusing verdicts it already measured. With `--progress-out`, give each segment a new path: a resume refuses a file that already holds events rather than truncate it (R1253). On `al-runner-v3`, a resume that ends before its run was recorded removes that file again, or empties it if it was there before (R1435) |
| `--retry-stranded` | `false` | On resume, retry mutants that left the server stuck. Skipped by default: a mutant that never terminates blocks every mutant behind it |
| `--kill-ledger` | off | bcdev only. Try a procedure's earlier killers first, not the default fixed order (narrowest test first, then name). It can report a killable mutant as `survived`: it can move a test ahead of another test of its codeunit whose leftover state it needs to fail (R1412). `killingTest` and cost also move. A resume must use the same setting. `--no-kill-ledger` is the default, and still accepted |
| `--accept-baseline-drift` | `false` | On resume, go on although a baseline test that was green in an earlier run is red now and verdicts depend on it. Refused by default, because the report would mix two baselines. With it, the report lists the mutants it can name. It does not cover a batch with no green test (R1298) |
| `--allow-large-run` | `false` | Run more than 1,000 mutation sites |
| `--workers <n>` | `1` | `al-runner-v3` only: 2 to 8 lanes, with the `serve-entries` transport. Above 1 is refused on `bcdev` |
| `--isolate-tests` | `false` | `al-runner-v3` only: run every test alone. Needs `"isolation": "test"` in the `alRunnerV3` section: the default `auto` is refused. Also refused on `bcdev` and where serve-entries is not available. Slower, and a run with it shares nothing with a run without it. See [Limits](#limits) |

Environment and output:

| Flag | Default | Description |
|------|---------|-------------|
| `--config <path>` | `<project>/lethal.config.json` | Server, company, credentials, optional `envTool` section |
| `--db <path>` | `<project>/lethal.sqlite` | Results database |
| `--out <path>` | *(none)* | Write the JSON report here. An al-runner-v3 run with rechecks to do writes it once before them, marked `recheckUnfinished`, and replaces it at the end (R1587) |
| `--progress-out <path>` | *(none)* | Stream events to this file as NDJSON, one object per line, flushed as each arrives: a crash diagnostic and a structured feed for agents/CI. Verdict lines are provisional until `session-finished`: a later `batch-invalidated` event can supersede one already written. One file holds one segment: a fresh run overwrites it, and a `--resume` refuses a file that already holds events (R1253) |
| `--selector-id` / `--control-id` / `--table-id` | `79197` to `79199` | Override the injected object ids, e.g. when your `idRanges` exclude the defaults. `--dry-run` reads them too and checks them against your `idRanges` |
| `--keep-env` / `--allow-expiring-env` | `false` | Env-tool session controls. If `createEnv` is stopped or fails before it answers, LethAL knows no id and can delete nothing: check your provider's own list of environments, since one may exist and be billing |

**.NET assemblies (`assemblyProbingPaths`).** A project that uses `DotNet` types needs alc to find
their assemblies, or every compile fails with AL0451 ("an assembly named X could not be found in the
assembly probing paths") and AL0185. LethAL gives alc the folders to search (`/assemblyprobingpaths:`)
from the first of these that is present:

1. the config's top-level `"assemblyProbingPaths": ["./.netpackages", "/srv/bc/Service"]`;
2. the project's `.vscode/settings.json` `"al.assemblyProbingPaths"`, the AL extension's own setting
   (comments allowed; your user settings and `.code-workspace` files are not read);
3. `./.netpackages`, only when that folder exists;
4. none: alc gets no probing paths, as before.

Relative paths are relative to the project folder. A listed folder that does not exist is refused by
name before anything compiles, and so is a path containing `,` or `;` (alc splits the list on both).
`lethal doctor --project <dir>` shows the list and where it came from (`assembly-probing-paths`). The
list is part of the resume fingerprint when it is not empty. With `--backend al-runner-v3` the same
folders also reach al-runner's .NET sidecar, as one `--dotnet-assembly-dir` per folder (R941/R943), so a
test that loads one of those assemblies at run time finds it there too.

Point it at a Windows BC service folder's assemblies, even when alc runs on Linux. With the service
folder copied from a BC 28.4 server on Linux (the one measured), alc failed DotNet generic conversions
(AL0133, AL0122) in Microsoft's System Application modules that build cleanly with the Windows BC 28.4
service folder, on Windows alc as well as Linux alc.

Base Application needs one more folder: it uses `Microsoft.AspNetCore.StaticFiles`, which is part of
the ASP.NET Core shared framework, and a BC service folder does not carry it. List the framework's
folder AFTER the service folder, for example
`["/srv/bc/Service", "/usr/share/dotnet/shared/Microsoft.AspNetCore.App/10.0.14"]`
(`dotnet --list-runtimes` shows where yours is; 10.0.14 built BC 28's Base Application). LethAL does
not add it for you, because the order of the folders matters; when an ASP.NET Core assembly is
missing, the AL0451 error says which folder to add (R951). Measured with alc only: with
`--backend al-runner-v3` the folder also reaches al-runner's .NET sidecar, which has not been
measured with it.

Exit codes: `0` ok, `1` error, `3` quarantined, meaning the run refused to vouch for its own verdicts,
`4` nothing scored, meaning every mutant errored and the run measured nothing, `7` time budget reached (or a signal), meaning
the report is partial and `--resume` continues it, `8` no mutable line, or no changed test that decides anything, `9` survivors on the changed lines (only
with `--fail-on-survivors`), `10` prune audit mismatch. Every case:
[the full table](docs/using-lethal-from-an-agent.md#exit-codes-checked). For CI, see [`docs/ci/`](docs/ci/README.md).

## How it works, in short

**Measuring**

- Every change ships in **one published build**, switched on one at a time, not one compile and
  publish per change, which is what makes a run on a real project finish at all.
- Changes are made on a real AL parse tree, never by editing text, and run headlessly inside
  Business Central over OData.
- It tells "no test caught it" apart from "no test runs it at all", and records which of the two it
  decided and why.
- Runs can be narrowed (`--only`, `--tests-only`), bounded (`--max-guards-per-batch`), and continued
  after an abort (`--resume`) without discarding what was already measured.

**Why a verdict is worth believing**

- It refuses to record a result unless it can prove the build under test is the one it compiled.
- Two runs cannot share one server and corrupt each other's results.
- When it cannot get a trustworthy answer it reports an error rather than guessing, including when
  BC refuses a test outright, which is reported with BC's own words rather than as an unexplained
  failure.

**Reading and recovering**

- Every survivor carries its original and changed text, the procedure, and the tests that covered
  it, enough to act on without going back to the code.
- `lethal explain` says what a finished report *means*; `lethal doctor` checks your setup before a
  run rather than during one.
- A file too large for your server to publish is refused *before* compiling, against a limit that
  server actually demonstrated, never a hardcoded number.
- `lethal force-reset-lease` and `lethal clear-quarantine` recover a server left stuck by a dead
  run.

Design detail for all of the above lives in [`design.md`](design.md).

## The changes it makes

<!-- operators: summary -->32 operators, in two tiers, plus 1 opt-in (run only when --operator names it)<!-- /operators: summary -->. **Tier 1** is the conservative set the mutation-testing literature
has evidence for; **Tier 2** exploits AL and Business Central semantics to plant bugs a generic tool
cannot express. Where both claim the same site, Tier 2 wins.

Scope a run to a subset with `--operator <name>`, or leave some out with `--exclude-operator <name>`
(both repeatable; the `lethal.` prefix is optional; not together). That selects which mutants run
and cannot change a verdict.

### Tier 1, generic

<!-- operators: tier1 -->
| Operator | Version | Example | What weak test it catches |
|---|---|---|---|
| `lethal.conditional-boundary` | 1.0.0 | `A > 0` → `A >= 0` | an off-by-one at a boundary no test pins |
| `lethal.flip-boolean-literal` | 1.1.0 | `true` → `false` | a flag nobody checks the other setting of |
| `lethal.negate-conditional` | 1.0.0 | `Cust.Next() = 0` → `Cust.Next() <> 0` | a branch that is taken but never checked |
| `lethal.negate-guard` | 1.0.0 | `Cust.Get('X')` → `not (Cust.Get('X'))` | a plain `if Rec.Get(...) then` guard nobody tests the other side of |
| `lethal.toggle-blank-string` | 1.1.1 | `'FOO'` → `''` | a blank check nobody drives with a blank value |
| `lethal.toggle-blank-temporal` | 2.0.0 | `0D` → `17540102D` | a date-is-set check nobody drives with the other setting |
| `lethal.void-method-call` | 1.1.0 | `DoThing()` → _(deleted)_ | a call whose effect nothing observes |
| `lethal.return-value` | 1.0.0 | `exit(42)` → `exit(0)` | a return value the caller never asserts |
| `lethal.empty-block` | 1.0.0 | `begin DoThing(); end` → `begin end` | a whole body nothing depends on |
| `lethal.swap-call-arguments` | 1.1.0 | `Foo(A, B)` → `Foo(B, A)` | two same-typed arguments passed in the wrong order |
| `lethal.remove-assignment` | 1.0.0 | `Total := 5` → _(deleted)_ | a value written that nothing downstream depends on |
| `lethal.remove-not` | 1.0.0 | `not Cust.IsEmpty()` → `Cust.IsEmpty()` | a negated guard whose two branches nobody tells apart |
| `lethal.swap-additive` | 1.0.0 | `A + B` → `A - B` | a sum or difference whose value no test checks |
| `lethal.shift-integer` | 1.0.0 | `5` → `6` | an off-by-one nothing notices, at a constant the test never varies |
| `lethal.loop-truncate` | 1.0.0 | `Cust.Next() = 0` → `true` | a loop no test drives over more than one row |
| `lethal.loop-skip` | 1.0.0 | `N < Limit` → `false` | a loop body nothing depends on, asked in a way that cannot hang |
| `lethal.delete-logical-right` | 1.0.0 | `A or B` → `A` | a clause of a condition no test needs |
| `lethal.delete-logical-left` | 1.0.0 | `A or B` → `B` | a clause of a condition no test needs |
| `lethal.delete-additive-right` | 1.0.0 | `A + B` → `A` | a term of a sum no test checks |
| `lethal.delete-additive-left` | 1.0.0 | `A + B` → `B` | a term of a sum no test checks |
| `lethal.condition-true` | 1.0.0 | `A` → `true` | a guard no test drives to false. A survivor means the then-arm is never skipped in a test, or nothing checks that it ran when it should not. A default operator since PR-209; `--profile slim` leaves it out |
| `lethal.blank-argument` | 1.0.0 | `T` → `''` | a value passed to a procedure that no test checks arrived. A default operator since PR-209 (`--profile slim` leaves it out); the callee must be a project procedure that takes the argument by value |
<!-- /operators: tier1 -->

### Tier 2, AL-specific

<!-- operators: tier2 -->
| Operator | Version | Example | What weak test it catches |
|---|---|---|---|
| `lethal.remove-testfield` | 1.1.0 | `Rec.TestField("No.")` → _(deleted)_ | validation tests with weak assertions |
| `lethal.remove-setrange` | 1.1.0 | `Cust.SetRange("No.", 'A')` → _(deleted)_ | tests that never verify the filter |
| `lethal.remove-calcfields` | 1.1.0 | `Rec.CalcFields("No.")` → _(deleted)_ | no assertion on a computed FlowField |
| `lethal.swap-modify-flag` | 1.2.0 | `Cust.Modify(true)` → `Cust.Modify(false)` | trigger execution that no test checks |
| `lethal.remove-commit` | 1.1.0 | `Commit()` → _(deleted)_ | reliance on an implicit commit |
| `lethal.swap-rec-xrec` | 1.0.0 | `xRec.Amount` → `Rec.Amount` | before-value gaps in `OnValidate` and `OnRename` |
| `lethal.swap-find-direction` | 1.0.0 | `Cust.FindFirst()` → `Cust.FindLast()` | a suite whose fixture only ever holds one row |
| `lethal.validate-to-assign` | 1.2.0 | `Rec.Validate(Name, NewName)` → `Rec.Name := NewName` | the field value asserted, the `OnValidate` side effect not |
| `lethal.flip-filter-literal` | 1.0.0 | `Cust.SetFilter("No.", '<>%1', No)` → `Cust.SetFilter("No.", '=%1', No)` | a filter string BC re-parses at run time, never asserted |
| `lethal.swap-enum-member` | 1.0.0 | `"S"::Open` → `"S"::Released` | a state machine whose resulting state nothing asserts |
| `lethal.swap-workdate-today` (opt-in) | 1.0.0 | `WorkDate()` → `Today()` | a test that never sets its own work date. A survivor means no test depends on which date is read; name it only on a project whose tests set `WorkDate(D)` |
<!-- /operators: tier2 -->

The tables are generated from the operator registry, and every example is taken from the operator's
own conformance suite, which runs at registration. The one to understand is `validate-to-assign`:
the assignment leaves the field's **value correct** and deletes only the `OnValidate` trigger chain,
so a test that checks the field still passes and a test that checks the side effect does not. It is
the only operator that separates those two.

## Publishing your test app

LethAL publishes the changed build of your app itself, but never your test app: it must already be
installed on the server when a run starts. `lethal doctor --config <path> --project <app> --tests <test app>`
says so by name (`test-app-present`) when it is missing.

1. **Put your app on the server first.** The test app depends on it, so BC refuses the test app while
   your app is missing. Publish your own build of the app (any way you normally do). After a run, LethAL's
   changed build is on the server at a higher version, and it also satisfies the test app's dependency.
2. **Compile the test app against your app's symbols.** Its `.alpackages` needs your app's `.app` (or
   its symbols), as well as the packages your app's `.alpackages` holds (the platform, the base app, test
   libraries such as Library Assert, and any third-party dependencies). Keep this cache separate from your
   app's own `packageCachePath`: your app's cache must not contain your app.
3. **Publish it** the way you publish any app to that server:
   - from VS Code, with the test project open (its `launch.json` names the server);
   - with `altool publishapp <test-app.app> --project <test project folder>`, which reads the connection
     from that project's `launch.json`;
   - on a BcContainerHelper container, with `Publish-BcContainerApp`.
4. **Check it** with `lethal doctor ... --tests <test app>`. `test-app-present` passes, and
   `server-dependencies` lists each direct dependency of your app and the test app with its installed version.
   If a dependency's tables use a text-optimized index, `text-search-dependencies` says the server's SQL
   Server needs Full-Text Search before you publish it.

Whenever you change your app's AL, rebuild the test app against the new symbols and publish it again.
LethAL refuses a run against a test app built for older symbols (`StaleTestAppError`).

## Restoring your app after a run

LethAL publishes the changed build under a version ABOVE your `app.json` version, of the form
`<major>.<minor>.<days>.<halfSeconds>` (for example `30.0.20721.13876` for a `30.0.0.0` app). BC
then refuses to install your own build at `30.0.0.0`:

```
Cannot install the extension <app> 30.0.0.0 because a newer version 30.0.20721.13876 was already installed.
```

Unpublishing the changed build first does not help. BC keeps the data version, so the lower
version is still refused, and your app is then missing from the environment, along with anything
that depends on it.

What works:

1. Read the version LethAL printed at the end of the run (`[lethal] the instrumented build is
   still published as version ...`). It prints this even when the run failed after publishing.
2. Set your `app.json` version to anything above it (the line names the smallest one), build, and
   publish.
3. Republish your test app, since it depends on the app you just replaced.

## Limits

The short version, before the evidence:

- **Sandbox or dev container only.** The changed build stays published until you republish your own
  app. Never point this at a production tenant.
- **Tests run without a GUI**, so code behind a `Confirm` or a dialog may be unmeasurable.
- **On BC, a test that has a reachable call that may open a `TestPage` is refused before it is sent**,
  reported as not run; a page LethAL cannot detect can still stall a whole run.
- **Big apps must be run in slices** (`--only`). A run above 1,000 mutation sites is refused by
  default: the limit counts sites, so one large file can exceed it even with `--only`.
- **One tenant per server.** LethAL cannot fence a second tenant publishing to the same instance.
- **The `al-runner-v3` backend is not authoritative**. Use `bcdev` for any number you intend to quote.

The rest of this section is the evidence for each, with the measurements behind it.

Stated plainly, because a mutation-testing tool that overstates its guarantees is worse than none.

Several entries below cite measurements taken against one real commercial extension, **a large partner
app** (most of its `.al` files carry mutation sites), because that is where these failure modes were
actually observed rather than reasoned about. "The partner app" below always means that app; it is not
a LethAL feature or a mode.

- **Coverage and verdicts come from one runner** (the fenced `RunMutant` session, since the R58
  rollout made `coverageMode: "fenced"` the default). The older failure this replaces is worth
  remembering because it is what the legacy `coverageMode: "procedure"` still does if selected:
  the baseline ran on a different session type than the mutants, some of the partner app's tests
  failed on that runner and took their coverage out of the green set (mutants misreported
  `no-coverage`), and a coverage-attribution defect (R63) credited tests with procedures they
  could not execute, so mutants scored `survived` against tests that never ran the mutated
  code. Under the default, `no-coverage` means exactly "no green test executed this on the
  runner that produces verdicts".
- **On BC (bcdev), every verdict describes your app's NON-GUI branch** (R60). LethAL executes every mutant in a
  `GuiAllowed=No`, `ClientType=ODataV4` session, while a developer running the same suite from VS
  Code runs GUI-allowed. A handler-less `Confirm` returns its default silently instead of raising
  `Unhandled UI`, and code guarded by `GuiAllowed` or branching on `Confirm`/`Message`/
  `Page.RunModal` takes the non-interactive path, so a mutant inside a GUI-only branch can never be
  killed here, and reads as `survived` or `no-coverage` when the truth is that LethAL never ran it.
  Measured on the partner app: several statement-generation procedures are executed by NO test on
  either runner, because the tests flip the customer to Manual at an earlier guard. That is a
  test-suite finding, not a tool finding, but the tool cannot tell the two apart for you yet.
  **On the al-runner v3 backend the opposite holds by default** (R895, measured): a test there answers
  `GuiAllowed()` Yes and a `Confirm` is raised to its handler, the branch VS Code runs. So a mutant behind
  `GuiAllowed` or a confirm wrapper can reach a different verdict on v3 than on BC; a v3 report says so in
  a `GUI EXECUTION (al-runner v3)` line. Set `"alRunnerV3": { "noClient": true }` to run v3 without a
  client, as BC's path does (R895, R-907): the report then says `NON-GUI EXECUTION` and
  `executionContexts[].noClient: true`. It is not the default because al-runner refuses calls it has not
  measured for a session without a client (CurrentClientType, `Page.Run` with a record, a request page with
  a handler), so fewer tests run: on two Microsoft apps, 5 green tests became 1, and 27 became 18.
  **It can refuse every test.** On the partner app (al-runner edge-c45721d7d, 2026-12-14) its first test
  codeunits were refused whole ("the login: which login events BC raises in a session without a client"
  is not pinned, upstream #10683, open), and LethAL stops there with
  `al-runner-v3-baseline-uniformly-refused`. Take `noClient` out to run; the GUI branches then differ from bcdev.

  **How much AL this affects, measured** (`scripts/measure-gui-guarded.ts`, 2026-07-31, the whole partner
  app): **well under 1% of its mutation sites sit lexically inside a `GuiAllowed`- or `Confirm`-guarded
  branch.** That is a lower bound (it does not follow calls into procedures invoked only from a
  guarded branch), but it is not hiding a large category: the `if not GuiAllowed then exit;` shape,
  which guards a whole procedure without any site being lexically inside the `if`, is rare
  there. The same script reports a much larger upper bound, but that figure counts every site
  in any procedure merely *mentioning* an interactive construct, and it is dominated by `Message`,
  which is a no-op under `GuiAllowed=No` and causes no unreachability at all.

  The three constructs are not interchangeable, and the difference decides what you should worry
  about: `Message` is a no-op; `Confirm` does not skip its branch but **forces the default answer**,
  so it is the non-default arm that becomes unreachable; `Page.RunModal` **errors**, which can fail
  a test for a reason unrelated to the mutant (common in the partner app). Every report states the
  execution context in `validity.executionContext` and on the console, on every run.
- **A survivor is a lead, not a proven test-suite gap.** What *has* been established, on a real
  commercial product: coverage selection does not hide kills. Two runs of one codeunit of the
  partner app, identical except for coverage mode, compared per-mutant across all its mutants:
  **no mutant reported `survived` or `no-coverage` under selection was killable by the full suite.**
  That is the failure mode that once made 10 of 20 fixture survivors false, and it is empty here.
  What is still **not** established is that any individual survivor is non-equivalent: some
  survivors are unkillable by any test. Read `validity` before quoting `mutationScore`.
- **Unscoped runs on a real project are refused by default.** A large app's tens of thousands of
  mutation sites are days of execution, and the build carrying every guard is typically rejected by a hosting proxy before
  it publishes. Use `--only`; `--allow-large-run` overrides.
- **Single-tenant servers only.** App publication is service-instance-wide, so a second tenant
  publishing to the same instance is outside the lease entirely. Documented, **not enforced**, since
  AL cannot enumerate tenants from an extension. Verify out of band with `Get-BcContainerTenants`.
- **The .NET al-runner backend is retired (R654).** `--backend al-runner` is refused with
  `al-runner-v2-retired`, a stored run of it lends nothing to any later session, and `explain` and
  `campaign` refuse a report of it. Its gate (`itest:alrunner`) is gone; its frozen figures are kept
  on [docs/gates/alrunner.md](docs/gates/alrunner.md).
- **LethAL is built and tested for apps with `runtime` 17.0 or newer (BC 28) in `app.json`** ([R584](docs/roadmap/R584.md)). An
  older app runs at your own risk: the run says so when it starts, and the report carries the caveat `runtime-untested`. One case
  cannot work and is refused by name: `runtime` below 14.0 on `al-runner-v3` with the `serve-entries` transport (the default
  where it is proven), because the code LethAL adds there does not compile below 14.0.
- **`al-runner-v3` (the Rust al-runner, R586) is not authoritative.** A gated build only (R586c, R814), and
  configured in an `alRunnerV3` section (`packagesDir` and the four-number `bcVersion` required, and `environment` (`"onprem"` or `"saas"`) unless the target's `.vscode/launch.json` names one, R938;
  `coverage`, `path`, `alcPath`, `cacheDir`, `downloadDemoData` optional (R885: al-runner downloads the CRONUS demo data of `bcVersion` into `cacheDir` unless `downloadDemoData` is `false`; with it on, the feed's copy replaces an older Microsoft app in `.alpackages`), `dotnetSidecar` optional (R886: a path to al-runner's .NET helper, passed as `--dotnet-sidecar`; absent: the pinned build's own, when the update script built one; `false`: none is passed, and al-runner picks its own for a .NET call), `license` optional (R956: a path to a `.bclicense` file, passed as al-runner's license switch on every al-runner call that runs tests, one-shot and serve; refused by name when the file is missing; its path and sha256 (never its contents) are in the report's `executionContexts[]` and its hash is in the run fingerprint, so a run under another license is not resumed; a test al-runner refuses with "no license file loaded" is reported with a pointer to this setting), `memoryHeadroomGb` optional (R948: default 4, `0` = off; no new test call starts while the container's memory, read from its cgroup, is over `memory.max` less this many GiB; if it stays over for five minutes the run stops by name and the report says `timeBudget.stoppedByMemory`), `recheckWithheldKills` optional (PR-144: ON by default since PR-182; `false` opts out and saves about 10% of a run with many withheld rows, nothing when a run has none. Evidence (PR-170): of 58 sampled recovered kills, BC confirmed 42 and found 0 false; 16 could not be measured (9 TestPage-only killers, 7 killers red at BC's baseline). A row the recheck does not recover stays `error`, unmeasured, never a kill. The recheck re-runs the "withheld kill" `error` rows (a covering test failed, but v3 did not trust the failure after an earlier test of its codeunit was refused) alone, one test per session, after the main pass, as its own step with its own `recheckBudgetSeconds` (default 3600). Serve transport only, and not with `"isolation": "method"`. A row becomes `killed` only when the kill reproduced, the killing test passed alone at the recheck baseline, the same al-runner binary and source ran, and every test of the killing test's codeunit that passed in the main baseline still passes alone in the recheck (the recheck runs them all; one that fails, is refused or has no result keeps `error`). That rule cannot judge tests v3 refused at baseline, so it does not answer whether a refused test's state mattered; only a BC comparison does. Every other outcome keeps `error`. Warning: kills recovered this way are not measured against BC; they may be false where an earlier test that al-runner refused would have set state on BC. The recheck is exercised live by the al-runner-v3 gate's leg RC (PR-162) on a fixture built to withhold a kill, and measured against BC on a sample of a partner app (PR-170: every recovered kill BC could measure was confirmed, none false). The report names them in the caveat `isolated-recheck-kills` and each row's `isolatedRecheck`; `--resume` does not carry them), `recheckBudgetSeconds` optional (PR-144: whole seconds, default 3600; PR-621 (R1299): the withheld-kill recheck scales it with its own baseline time B, as min(2 × C, max(C, 2 × B + 2.5 s × targets)), so a loaded host gets a longer recheck, never more than twice the configured C; the `recheck` phase's detail prints the budget and its inputs, and a budget that still runs out is named per row and warned as `recheck-budget-exhausted`. PR-622 (R1313): the shaped-survivor recheck scales it the same way, its `shaped-recheck` phase detail prints the budget, and a budget that runs out gives the same warning, naming each survivor it never reached (they stay `survived`)), `refusedCutTail` optional (PR-347: ON unless `false`; a stable test after a baseline-refusal cut runs alone under a mutant, see [Running without a BC server](#running-without-a-bc-server-the-al-runner-v3-backend)). The recheck shows as its own `recheck` phase in progress output and in the TIMING line (PR-370). A serve-entries session also records ` baseline-daemon` in its lending build (its baseline comes from one serve daemon), so runs stored before R948 are not lent to or resumed by a new serve-entries session, nor the other way round: start a fresh run; the section alone is a complete config, see
  [Running without a BC server](#running-without-a-bc-server-the-al-runner-v3-backend)). Measured on alpha.2 and re-read on alpha.5 and its edge build (the same readings), it
  differs from BC in ways that change
  verdicts:
  - It runs code that does not compile (#5602; alpha.5 refuses it). LethAL compiles every batch and
    the test app with alc first, and refuses to run bytes alc did not see.
  - State can carry over between tests (R857). v3 runs every test of a test codeunit together, unless
    isolation `auto` or `method` runs that codeunit's tests alone; `bcdev` runs one at a time. So on v3, a test that changes the work date, the language, a codeunit
    variable, a SingleInstance codeunit or a bound subscriber can change what later tests in that
    codeunit see, and a verdict can differ from BC. A common case is an `IsInitialized` flag: the second
    test skips its setup, whose rows were rolled back, and fails. Confirm anything you act on with `bcdev`.
  - A statement-form duplicate-key `Insert` (#5603, #5788). From edge 8078bcf49 on it fails with
    BC's text. On alpha.2 it does not raise, and kills through that error read `survived` (7 on the
    tables fixture). On alpha.5 and the edge builds before 8078bcf49 v3 refuses it, so those 7 of 406
    mutants read `error` / `runner-refused` where BC kills them.
  - `Sleep` returns at once and moves v3's virtual AL clock forward by the requested time (#5605):
    a test that reads the clock after a Sleep behaves as on BC, but a wait costs no time and is
    never stopped. On the pinned builds the clock also counts toward the time limit (#5793), so a stop
    can come early: with a mutant active, a timeout row that returns before its stop reads `error` /
    `runner-refused`, never scored. Only where that is not proven (an unpinned build, or a session
    whose own probe does not read it) a covering pass that reaches a `Sleep` in the project reads
    `error`; one in a dependency is not caught.
  - A `TestPage` finds a control that BC hides at the company's experience level, for example a Premium-only control in an
    Essential company (#8333, [R1126](docs/roadmap/R1126.md)). A test that fails on BC then passes on v3, and its `killed` can be wrong. How to check one:
    [What LethAL cannot measure](docs/using-lethal-from-an-agent.md#what-lethal-cannot-measure-guidance).
  - `serve-entries` is the default transport where it is proven (R761). With no `"transport"` key in the config, a test codeunit with a test name of a shape not yet proven under serve runs one-shot, and the others stay on serve (R937). The whole run falls back to one-shot for a build with no serve path, and for such a name under isolation `method`. Both give the warning `al-runner-v3-serve-default-fallback`. A `--resume` keeps serve and runs the baseline again (R1008). Multi-object and `#if`-wrapped files take serve since R918 (gate legs MOE and WRE). An explicit `"transport"` is always honoured, except that an explicit `serve-entries` with a dotted test method name is refused before any test runs (#5798, R722).

  `--isolate-tests` (R857, off by default; it needs `"isolation": "test"`) runs every test alone, so a work date, a language, a
  codeunit variable, a SingleInstance codeunit or a bound subscriber an earlier test left behind
  does not reach it. Use it when a survivor or a kill may depend on test order. It fixes the
  common `IsInitialized` setup: a whole-codeunit run on v3 skips `Initialize` in the second test
  and rolls the first test's rows back, so that test fails on v3 and passes on BC. It is slower: the
  baseline sends one request per test to one al-runner process (up to one for each of the `--workers`), and runs a few tests again, each in
  a process of its own, to compare (R948). A resume runs the baseline again. If that comparison fails, the baseline runs one process
  per test: one at a time in that batch, and in later batches up to four at a time, or `--workers <n>`. Four of them took about 6.4 GB on a project the size of the partner app
  above, and a larger one needs more. It does not
  make v3 equal to BC: LethAL's grouped calls on BC
  keep the language and SingleInstance state between tests, where the mode starts each test fresh.

  Selecting one test runs its whole codeunit (#5611), so without that flag LethAL makes one call per test codeunit
  (one per test where isolation `auto` or `method` runs the tests alone) and notes a kill made after another covering test of that codeunit. Tests v3 does not run
  (`notRun`, for example `Commit()` under per-test isolation, #5607) are never killed and never
  survived. Coverage is on for a project holding a multi-object file or a single-wrapper `#if` object
  file (R602, measured); it is turned off, with a warning naming the file, only for a wrapper shape
  the index has no rule for (two-arm `#if/#else`, `#elif`, nested, or a multi-object file holding a
  wrapper). Windows, `serverMode`, `selectorMode` and `campaign freeze` are refused by name, and so is
  `--workers` above 1 without the serve-entries transport.
- **On `bcdev` without `--stop-hung-sessions`, a mutant that never terminates is not scored.** AL cannot preempt a running loop,
  so LethAL sees only its own abort and cannot tell it from "the server is still working". Such a
  mutant is recorded as an unmeasured error; `--resume` skips it so the run completes rather than
  dying on it forever.
- **Loops in installed dependent apps are not analysed.** LethAL refuses a mutant that a loop in your
  project could make never-ending. A loop in ANOTHER installed app that depends on yours, and calls into it,
  is not seen. Measured on three ISV corpora (R-634): adding each dependent's source to the analysis
  refused 0 more mutants on all 25 pairs.
- **Some loops can still hang, and on `bcdev` a hang stops the run unless you give `--stop-hung-sessions`.** LethAL refuses a mutant it can tell would stop a loop ending, by
  reading names and shapes, not by proving it. Known cases that stay in the run: a change inside a helper that the loop calls for its
  progress; emptying an `if` or `case` arm that holds the loop's only step, or flipping that arm's condition; a loop that moves only
  through an event subscriber or another object's state; a loop that ends only by a `TestField` error; and `negate-conditional` or
  `swap-additive` on a condition, selector or bound that a loop's step depends on. They are rare: most such sites still end, and the
  shapes a reading can confirm are a handful in 2.3 million on the BaseApp history. What you see when a mutant hangs:
  - **On `bcdev`, by default:** the run is quarantined (exit `3`), and the mutants after it are not measured. Restart the server,
    run `lethal clear-quarantine`, and then run again with `--resume`, which skips the hung one (unless you give `--retry-stranded`).
  - **On `bcdev` with `--stop-hung-sessions`:** LethAL ends the session, the mutant usually reads `timeout-killed`, and the run goes on. A stop
    that BC does not confirm still quarantines the run.
  - **On `al-runner-v3`:** al-runner stops the test at the time limit. The mutant usually reads `timeout-killed`, and the run goes on. A test that hangs without a mutant is left out
    after the baseline, and the run goes on too (R1591). With `"transport": "one-shot"` nothing is left out.

  The other direction also exists: LethAL refuses some calls that could
  not hang, because a missed hang costs far more than a lost mutant.
- **The advanced operator set is not built.** <!-- operators: limits -->32 operators today, in two groups: 22 generic ones (Tier 1) and 10 AL-specific ones (Tier 2), plus 1 opt-in (run only when --operator names it)<!-- /operators: limits -->.
  Tier 1 covers comparisons, return values and empty blocks, among others; Tier 2 covers
  `TestField`, `SetRange`, `CalcFields`, `Commit` and friends. A third, more aggressive group is
  designed only.
  (Tier-2 operators *do* now claim sites inside `tableextension` and `pageextension` bodies; that
  limit was closed. A `pageextension`'s implicit `Rec` is still refused deliberately: it resolves to
  the extended page's `SourceTable`, which the project usually cannot see, and guessing would claim
  sites wrongly. Measured on a real extension: zero sites would have been gained by guessing.)
- **On BC (bcdev), a test that has a reachable call that may open a `TestPage` is refused before it is sent.**
  LethAL reads the test app's source before the run and never sends such a test, whether the call
  is in the test itself or in a helper codeunit in the test app. The report lists each one as
  "TestPage refused, not run", naming the call path it was refused for. The policy is static and
  safety-first: conditions are not read, so a call behind `if GuiAllowed then`, which would never
  run here anyway, is refused too. If a reachable part of the test app has a parse error, the run
  stops before anything is sent, with the file that failed to parse named.

  **Not detected, and sent as before:** a page opened by the code under test and handled through a
  handler function, a helper outside the test app or in a non-codeunit object, a call through
  `Codeunit.Run`, an event subscriber or interface dispatch, and a bare zero-argument call written
  without parentheses in expression position (for example `B := Helper;`). For those, LethAL still
  runs tests in a locked-down session with no GUI and a web-service client (`GuiAllowed=No`, `ClientType=ODataV4`),
  and that session cannot create the test service a `TestPage` needs. What can happen to a
  TestPage test LethAL cannot see:

  | Page | Fenced (default) | Hub (`coverageMode: "procedure"`) |
  |------|------------------|-----------------------------------|
  | Trivial, no logic | refused in ~87 ms; run completes | opens fine |
  | Real (triggers, FlowFields, a `pageextension` writing on open) | **hangs; the session quarantines and the ENTIRE run scores nothing** | opens and passes in ~451 ms; run completes |

  Both rows are measured, repeatedly, on real containers. The hang is the severe case: one such test
  at baseline takes every other test and every mutant down with it, not just its own. Since R658,
  LethAL stops a baseline test that runs past `--baseline-timeout-ms`, with or without
  `--stop-hung-sessions` (that flag governs mutants only). When BC confirms the stop with its 408,
  the test is reported as a stopped `timeout` (`baselineStopped`), it covers no mutant, and the run
  goes on. A stop BC does not confirm still quarantines the run. The stop on a hung TestPage is not
  yet measured live.

  **What is still not recovered:** a mutant reached only by a refused test is reported
  `no-coverage`, with the refused tests named in the report. See ROADMAP R69/R74/R75.
- **Coverage is per procedure** on the `bcdev` backend, also in table, page and report extensions. BC's symbols do not name
  triggers, so a mutant in a trigger can be placed only by its object: see `coverageAttribution` under
  [Reading the report](#reading-the-report).
- **A red baseline bounds what any run can measure.** Tests that fail before mutation are named in
  the report, and their mutants are reported unscoreable rather than silently counted.
- **AL has no unit-test harness here.** Changes to the control extension are verified by an offline
  `alc` compile plus the live gates.

---

**Author**: Torben Leth (sshadows@sshadows.dk)
**License**: MIT. See [`LICENSE`](LICENSE).

## Architecture

```
    AL source
      |
      v  tree-sitter-al
    engine ............... AST, MutationSpec, semantic layer
      |
      +-- builtin-tier1 .. conditional-boundary, negate-conditional, empty-block,
      |                    return-value, void-method-call, swap-call-arguments
      +-- builtin-tier2 .. remove-testfield, remove-setrange, remove-calcfields,
      |                    remove-commit, swap-modify-flag, swap-rec-xrec
      |                    (AL-specific; reach table triggers)
      v
    schemata ............. ONE instrumented build, all mutants behind guards
      |
      v
    runner ............... orchestrator + backends + results store
      |
      v
    Business Central
      \__ LethAL Control extension (owns which change is switched on, and the lock a run holds)
```

The `LethAL Control` AL extension owns the state a republish of your app cannot reset: the active-mutant row, the artifact registry, and the lease.

## Development

### Key files

| File | Purpose |
|------|---------|
| `design.md` | Authoritative architecture |
| `docs/roadmap/` | The record of findings and rulings, one file per item: measured risks, known product gaps, limits |
| `ROADMAP.md` | Generated index of the above (`bun scripts/roadmap-index.ts`) |
| `CHANGELOG.md` | What shipped in each release |
| `packages/engine` | AL AST, `MutationSpec`, semantic analysis |
| `packages/builtin-tier1` / `-tier2` | The mutation operators |
| `packages/schemata` | Instrumentation and compilation into one build |
| `packages/runner/src/orchestrator.ts` | Session lifecycle, lease, verdict recording |
| `packages/runner/src/lease.ts` | `LeaseClient`: acquire / renew / release / fence ops |
| `packages/runner/src/resume.ts` | Which prior verdicts a `--resume` may reuse, and why |
| `extensions/lethal-control` | The BC extension: lease table, two-phase fence, headless runner |
| `docs/do-trial-runbook.md` | Reproducing the run against a real commercial product |
| `docs/measurements/` | Probes behind claims about BC behaviour, so they can be re-checked |
| `fixtures/README.md` | Live container setup and the recovery procedure |

### Testing

```bash
bun scripts/verify.ts      # typecheck, removes old build output, then the unit suite; never a bare `bun test`
```

Integration suites are env-gated, take minutes, and run against a live server. Each has a **frozen
per-mutant baseline**, where a differing verdict is a regression, never "close enough". The figures of each are on its page
under [`docs/gates/`](docs/gates/README.md):

| Command | Proves |
|---------|--------|
| `LETHAL_ITEST_BCDEV=1 bun run itest:bcdev` | End-to-end verdicts against real BC |
| `LETHAL_ITEST_TABLES=1 bun run itest:tables` | Tier-2 operators, table-trigger and extension-object mutation |
| `LETHAL_ITEST_ENVTOOL=1 bun run itest:envtool` | An externally-owned environment, reached through config |
| `LETHAL_ITEST_ALRUNNER_V3=1 bun run itest:alrunner-v3` | The al-runner-v3 backend (R586): contract probe, sandbox-app, sandbox-names, the compile proof and its binding, the Sleep rule live; opt-in the R546 partner slice (`LETHAL_ITEST_V3_CDO`) and the tables fixture (`LETHAL_ITEST_V3_TABLES=1`, the update gate's leg T) |
| `LETHAL_ITEST_BCDEV=1 bun run itest:lease` | Lease lifecycle, contention, recovery |
| `LETHAL_ITEST_BCDEV=1 bun run itest:stale-publish` | Publish serialization and staleness |
