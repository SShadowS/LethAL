# The gift card demo

A small Business Central extension whose test suite is green, looks thorough, and does not notice
that one line is wrong. It exists to be run with LethAL in front of people.

Point LethAL at it before you point LethAL at your own app: it takes seconds, and it shows what a
survivor, a no-coverage row and a killed mutant each look like on code you can read in one sitting.

## What it does

Store credit. Issue a gift card, redeem against it, keep an entry per movement, and block expired
cards in a nightly job.

| Object | Purpose |
|---|---|
| `table 90100 "Gift Card"` | The card. `OnInsert` stamps the issued date; `Customer No.` refuses a blank on validate. |
| `table 90101 "Gift Card Entry"` | The movements. `Entry No.` is `AutoIncrement`. |
| `enum 90103 "Gift Card Entry Type"` | Issue or Redemption. |
| `codeunit 90102 "Gift Card Mgt"` | `Issue`, `Redeem`, `GetBalance`, `BlockExpiredCards`, and a local `PostEntry`. |
| `codeunit 90150 "Gift Card Tests"` | Eight tests, in `examples/gift-card-tests`. |

The domain is deliberately ordinary. Every BC partner has built one, so nothing has to be explained
before the interesting part, and a wrong balance is money, which is legible as dangerous in a way a
wrong `Calculator` result is not.

## The bug

`GetBalance` (`src/GiftCardMgt.Codeunit.al:53`):

```al
GiftCardEntry.SetRange("Gift Card No.", CardNo);
GiftCardEntry.CalcSums(Amount);
exit(GiftCardEntry.Amount);
```

Delete the `SetRange` and `GetBalance` sums **every entry in the table**: one customer's card
balance becomes the store's entire outstanding liability. Ship that and the first customer with a
second card in the system gets someone else's money.

The suite does not notice, and the reason is the interesting part: **every test creates exactly one
gift card**, and each test method's writes are rolled back at its end (`TransactionModel::AutoRollback`,
the platform default), so one card is all that is ever there. With one card in the table, "all entries" and "this card's entries" are the same set,
so the filter is never load-bearing and every balance assertion passes either way. The test that
looks like it covers this — `RedeemReducesBalance`, which asserts `GetBalance = 60` — is green with
the line deleted.

That is not a coverage gap. A test provably executed the line: the report says
`coverageAttribution: "exact"` and `executionProven: true`, and names the covering test. It ran, and
nothing checked it.

## What else the run finds

All MEASURED on a live container (see The measured result, below), not predicted:

- **`Redeem`'s balance guard** (`:40`), `if GiftCard."Remaining Amount" < Amount`. Flip `<` to `<=`
  and a customer can never spend a card down to exactly zero. No test redeems the exact balance:
  they redeem 40 of 100 and 80 of 50, never 50 of 50. A genuine, shippable bug.
- **`Redeem`'s expiry guard** (`:37`), `if GiftCard."Expiry Date" < WorkDate()`. Flip it and a card
  stops working ON its expiry date rather than after it. Is that a bug? Nobody wrote the rule down.
  This is the honest one: a survivor is a lead, not a verdict, and no tool can read your spec.
- **`BlockExpiredCards`** is called by no test at all, so all twelve of its mutants come back `no-coverage`.
  Expiry *is* tested, at redeem time, which is exactly why a coverage-percentage mindset files
  expiry as handled. The nightly job that runs in production ran zero times in the suite.
- **The customer on an entry** (`:25` and `:46`). Pass a blank customer number to `PostEntry` and every test stays green:
  no test reads `"Customer No."` of an entry.

## The measured mutant inventory

From `lethal run --project examples/gift-card --dry-run`, which executes nothing:

```
dry run: 2 file(s), 76 mutant site(s), 72 deployed mutant(s), 1 batch(es)
  src/GiftCardMgt.Codeunit.al  sites=67  deployed=64
  src/GiftCard.Table.al  sites=9  deployed=8
```

A **site** is every change an operator proposes; a **deployed mutant** is one that a run really tries, so the results below
count 72. Four sites are not deployed: a Tier-2 operator claimed the site and displaced the Tier-1
`void-method-call` that would otherwise sit there (the `TestField` at `:22`, the two `SetRange`s at
`:53` and `:62`, and the `TestField` in the table's `OnInsert`). The dry run prints each one and
says so, which is worth showing: the difference between "sites" and "deployed" is a thing people ask
about.

Nineteen operators appear. `remove-calcfields` does not, because the app sums with
`CalcSums` rather than reading a FlowField, and `swap-find-direction` does not, because entries are
numbered by `AutoIncrement` rather than by `FindLast` + 1. That last choice is deliberate: a
`FindLast` to `FindFirst` swap here would collide on the primary key, which scores as killed while
asserting nothing — a platform artifact rather than a test doing its job.

## Running it

The test suite raises through `Error()` and `asserterror` only, and contains no `TestPage` test
(LethAL cannot score one, and one kind can hang a whole run).

**Publish both apps to the DEV scope.** This is the one step that will waste an afternoon otherwise.
`Publish-BcContainerApp` defaults to global (AppSource) scope, and the dev endpoint then refuses to
let LethAL replace the target: *"tries to replace the existing AppSource app 'Gift Card Demo' ...
which is a dependency to the following AppSource apps: 'Gift Card Demo Tests by LethAL'"*. The error
names a dependency, so it reads like an app-design problem when it is a publishing one.

```powershell
docker context use desktop-windows
$cred = Get-Credential
Publish-BcContainerApp -containerName <container> -appFile GiftCardDemo.app `
    -skipVerification -sync -install -useDevEndpoint -credential $cred
Publish-BcContainerApp -containerName <container> -appFile GiftCardDemoTests.app `
    -skipVerification -sync -install -useDevEndpoint -credential $cred
```

LethAL republishes the target itself on every run; publishing the TEST app stays your own workflow,
which is why it is here and the target is only here to satisfy the dependency the first time.

Note also that the test codeunit declares **`TestPermissions = Disabled`**. Without it, AL's
Restrictive default strips a test body of write permission on its own app's tables and every test
that inserts a card fails at the platform. Measured here on 2026-08-16: omitting it failed 5 of the
8 tests. LethAL names the condition, names the fix and lists the tests, and records their mutants as
score-excluded rather than as a silent `no-coverage`.

**Use the `bcdev` backend.** It is the only authoritative one, and the committed report is a bcdev
run. When this demo was written, several kills depended on `asserterror`, which the early .NET
al-runner could not fail, so those mutants came back survived. That backend has since been retired
(R654). The Rust al-runner (`al-runner-v3`) is not authoritative either: its known differences from
BC are listed in the main README.

```bash
lethal doctor --config examples/gift-card/lethal.config.local.json
lethal run --project examples/gift-card --dry-run
lethal run --project examples/gift-card \
           --tests   examples/gift-card-tests \
           --backend bcdev \
           --config  examples/gift-card/lethal.config.local.json \
           --out     report.json
lethal explain report.json --top 15
```

Copy `lethal.config.example.json` to `lethal.config.local.json` and fill in your own server. That
filename is the one `.gitignore` covers, and it holds credentials: a config named anything else is
one `git add` away from being published, in a repository that is public.

**Note the `selectorIds` block in it.** LethAL injects three objects into the copy of your app it
builds, and their ids must fall inside an id range your app declares. Without that you get a compile
failure at publish time that has nothing to do with your code.

**You do not have to choose them yourself.** `lethal init` reads your `app.json` and picks: the
highest range you declare, counting DOWN from its top. The reasoning is that the injected objects are
LethAL's rather than yours, and an app grows upward from the bottom of its range, so the top is where
you are least likely to collide with your own future objects. `lethal run` refuses an id that falls
outside every declared range, that duplicates another of the three, or that an object in your project
already uses — before it compiles or publishes anything. It also refuses an id that a codeunit in one
of your dependencies uses (alc would say AL0264), naming that app, and `lethal init` skips such ids.
This check reads the dependencies' `.app` files in your package folder; if one is missing there, LethAL
prints a warning naming it and carries on, and alc stays the final check.

This app declares a dedicated `90197..90199` range so the rule lands there; every fixture under
`fixtures/` follows the same rule against its own ranges. Two apps must not share the three ids: they
publish fine separately and collide the moment both are installed on one service instance, which is
what happened to two of these fixtures (ROADMAP R169).

## Run it with no BC server: the al-runner-v3 backend

Linux x64 only. The result is indicative, not authoritative: the planted bug and the survivors
above are measured on `bcdev`. This path shows the mechanics on a clean machine. It needs no server,
no container and no credentials. You need `git`, `curl`, `tar`, `xz`, Bun, Rust 1.96 or newer
([rustup](https://rustup.rs)) with a C linker (`cc`), clang/LLVM 23.1.2, and, if you have no AL Language
VS Code extension, the .NET runtime (`dotnet` on PATH) for `alc`, the AL compiler (step 3).

```bash
# 1. build LethAL (once)
git clone https://github.com/SShadowS/LethAL && cd LethAL
bun install
bash scripts/install-llvm.sh linux-x64        # skip if clang/LLVM 23.1.2 is installed
export LLVM_BIN=<the folder the script printed>   # its last line; skip with the line above
bun scripts/build-native-parser.ts
bun run build:binary

# 2. install the gated al-runner. Not sure of <tag>? Do steps 3 and 4 first and run the
#    step 5 `doctor`: with no al-runner it prints this command with the right tag.
curl -fsSL https://github.com/aldevtools/BusinessCentral.AL.Runner/releases/download/edge/install.sh | sh -s -- <tag>

# 3. download Microsoft's symbols for BC 28; note the bcVersion it prints
bun scripts/fetch-ms-symbols.ts 28 ./symbols
# alc needs .NET (no root: bash dotnet-install.sh --channel 10.0 --runtime dotnet --install-dir "$HOME/.dotnet",
# from https://dot.net/v1/dotnet-install.sh; then export PATH="$HOME/.dotnet:$PATH". See the main README.)
bun scripts/fetch-alc.ts ./alc                 # skip with the AL Language VS Code extension

# 4. write the config: copy the example, then set packagesDir and bcVersion as step 3 printed them
#    and, if you ran fetch-alc, add the "alcPath" line it printed to the alRunnerV3 section.
#    "environment" ("onprem" or "saas") must match the server your target runs on (R938)
cp examples/gift-card/lethal.config.v3.example.json examples/gift-card/lethal.config.local.json

# 5. check, then run
./build/lethal-0.1.0-alpha.4-linux-x64 doctor --config examples/gift-card/lethal.config.local.json
./build/lethal-0.1.0-alpha.4-linux-x64 run --project examples/gift-card \
    --tests examples/gift-card-tests --backend al-runner-v3 \
    --config examples/gift-card/lethal.config.local.json --out report.json
./build/lethal-0.1.0-alpha.4-linux-x64 explain report.json --top 15
```

The `<tag>` in step 2 is the release tag LethAL lists. If the al-runner is missing or is not a gated
build, step 5's `doctor` prints the install command with the right tag on its `al-runner-v3` line.
When all is well it prints `ok: every check passed`.

## The measured result

Run against a BC 28.4 server on 2027-01-01. A second run on another server gave the same result for every mutant:

```
score: 71.7%  (killed 43, survived 17, no-coverage 12, error 0)
baseline batch 0: 8/8 passed
TIMING: total 33.4s = generate 0.1s + deploy 2.5s + baseline 1.2s + mutants 5.6s + overhead 24.0s
```

**About half a minute** for 72 mutants, on a server that other projects share. The score covers the 60 that are
scorable; the twelve `no-coverage` rows are excluded from it and reported separately.

The first rehearsal, on 2026-08-16, was 36 mutants at 69.0% in 13.8s. All 36 verdicts were
PRE-COMMITTED in
[`docs/superpowers/specs/2026-08-16-gift-card-demo-precommitment.md`](../../docs/superpowers/specs/2026-08-16-gift-card-demo-precommitment.md)
before that run, and **all 36 matched**, including the two rows that file flagged as its least
confident. The mutants added since come from operators that landed later, and each batch was
pre-committed before its own run in the same way. The stage record
[`docs/campaign/2026-08-16-gift-card/rehearsal.precommit.md`](../../docs/campaign/2026-08-16-gift-card/rehearsal.precommit.md)
is AMENDED rather than edited, so what was predicted when is still readable, and it records that
**the three rows that carry the demo never moved**.

The planted bug came back `survived` with `coverageAttribution: "exact"` and `guardObserved: true`,
covered by `Gift Card Tests.RedeemReducesBalance`. That is the whole demo in one row: a test
provably executed the line and did not notice.

**Use `--top 15`, not `--top 10`.** `explain` ranks survivors by how much evidence each carries, ties
broken by file and line, and the planted bug lands **twelfth of seventeen** in the frozen report. It was sixth of nine
at first: new operators add survivors above it. `--top 10` cuts the headline off the list.

That run is FROZEN under [`docs/campaign/2026-08-16-gift-card/`](../../docs/campaign/2026-08-16-gift-card/):
the report, the per-mutant baseline, and the pre-commitment it was checked against. Before
presenting, re-run and `lethal campaign compare` against that baseline, so drift between the
rehearsal and the stage is a diff rather than a surprise.

The archived report is also the sample the docs point at: `lethal explain
docs/campaign/2026-08-16-gift-card/rehearsal.report.json --top 15` works with no server. It keeps its
source text, unlike every other committed report, because this app is ours -- see
`scripts/redact-first-party-reports.json`.

Both projects are compiled offline by `bun run compile:fixtures`, which covers `examples/` as well
as `fixtures/`. A demo app that has stopped compiling is not something to discover in front of a
room.
