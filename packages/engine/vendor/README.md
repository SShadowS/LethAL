# Vendored `tree-sitter-al.wasm`

This directory contains a prebuilt tree-sitter parser WebAssembly binary for the
AL language (Microsoft Dynamics 365 Business Central). Since RUST-03 (`9f7cb5f0`)
the `@lethal/engine` package does NOT parse with it: the product parses AL with a
native addon built from the same grammar sources (next section). The WASM is kept
as the reference parser for the equivalence and grammar cross-check scripts,
loaded via `web-tree-sitter` in `src/ast/parser-wasm.ts`, which product code must
not import (`tests/ast/no-wasm-in-product.test.ts`).

## Native parser (RUST-03, 2026-09-29)

The engine's parse entry point (`src/ast/parser.ts`) is `src/ast/native-parser.ts`,
which loads a napi-rs addon, `vendor/native/lethal-parser.<platform>-<arch>.node`.

**The crate and its pins.** `packages/engine/native/` (`lethal-parser`, `src/lib.rs`,
`build.rs`). `Cargo.toml` pins `tree-sitter = "=0.25.10"` and `tree-sitter-al = "=5.4.0"`
exactly; `napi` 3 (feature `napi4`), `napi-derive` 3 and `sha2` 0.10 resolve through the
committed `Cargo.lock`, and every build passes `--locked`. The release profile is
`lto = true`, `codegen-units = 1`; on Windows `.cargo/config.toml` adds `/Brepro` to the
link and to the C flags.

**No binary is committed.** `packages/engine/native/target/`, `vendor/native/*.node` and
`vendor/native/*.provenance.json` are gitignored. Only CI-built addons ship (see
`docs/releasing.md`, "The native parser (RUST-03)"). Building one needs **Rust 1.96**
(release CI pins `dtolnay/rust-toolchain` at 1.96.0) and **LLVM 23.1.2** clang:

```bash
bash scripts/install-llvm.sh <platform-key>   # pinned asset, sha256-checked; prints LLVM_BIN=<dir>
export LLVM_BIN=<dir>                         # locally the script only prints it; set it yourself
bun scripts/build-native-parser.ts            # addon plus provenance for this machine
bun scripts/build-native-parser.ts --test     # the Rust tests, same checked environment
```

**Run the build before `bun test` on a fresh checkout, and again after any change under
`packages/engine/native/`.** The unit tests parse through the addon. In source mode the
loader refuses an addon built from other crate sources (`NativeParserStaleError`, from
`bindingSourceSha256` against the local `Cargo.toml`, `Cargo.lock`, `build.rs` and
`src/lib.rs`), and a missing addon fails with `NativeParserMissingError`, which names this
command. There is no WASM fallback. `CARGO_TARGET_DIR` is honoured, so worktrees can share
one build cache.

**The compiler for each target.** Every addon's C code (the grammar and the tree-sitter
runtime) is compiled by clang from LLVM 23.1.2, macOS included. `build-native-parser.ts`
strips every `CC`/`CFLAGS` override from cargo's environment, sets `CC` to the checked
clang (clang-cl on Windows), and refuses any `--version` line other than
`clang version 23.1.2`; `build.rs` refuses the same way and bakes that line into the addon
(`nativeInfo().cCompiler`).

| platform key | built on (release CI) | Rust target | C compiler | LLVM asset |
| --- | --- | --- | --- | --- |
| win32-x64 | windows-latest | `x86_64-pc-windows-msvc` | clang-cl 23.1.2 | `LLVM-23.1.2-win64.msi` |
| linux-x64 | ubuntu-22.04 | `x86_64-unknown-linux-gnu` | clang 23.1.2 | `LLVM-23.1.2-Linux-X64.tar.xz` |
| linux-arm64 | ubuntu-22.04-arm | `aarch64-unknown-linux-gnu` | clang 23.1.2 | `LLVM-23.1.2-Linux-ARM64.tar.xz` |
| darwin-x64 | macos-15 (arm64), cross-built; checked on macos-15-intel | `x86_64-apple-darwin` | clang 23.1.2 | `LLVM-23.1.2-macOS-ARM64.tar.xz` |
| darwin-arm64 | macos-15 | `aarch64-apple-darwin` | clang 23.1.2 | `LLVM-23.1.2-macOS-ARM64.tar.xz` |

LLVM 23.1.2 ships no macOS x64 build, so darwin-x64 is cross-built on the arm64 runner
(`--target darwin-x64`) and its provenance is written on the Intel runner
(`--provenance`), where it can load. Clang compiles its C; rustc links it through Apple's
`cc`.

**The grammar check.** `scripts/check-native-grammar.ts` reads the `tree-sitter-al` package
cargo resolves, requires version 5.4.0, and requires its `src/parser.c` and `src/scanner.c`
to hash to upstream's `tree-sitter-al.wasm.inputs.sha256` at tag v5.4.0, the inputs the
vendored WASM was built from. The build runs it first and passes the result to `build.rs`,
which embeds it. At init the loader checks the addon's `nativeInfo()` against `GRAMMAR_PIN`
in `native-parser.ts` (grammar version, tree-sitter version, language ABI 15, kind-table
sha256, grammar inputs) and its `target` against the running platform
(`NativeParserPinError`).

**The provenance record.** Beside each addon the build writes
`lethal-parser.<key>.provenance.json`: file name, sha256, size, the addon's own
`nativeInfo()` (including the C compiler line and the Rust target), the `Cargo.lock`
sha256 and the git commit. Release CI attaches all five to every release.

**The notice inventory.** `scripts/native-notices.ts` lists every crate cargo resolves,
checks each crate's full SPDX expression against an allowlist, and writes
`packages/engine/native/THIRD-PARTY-NOTICES.md` with each crate's license and copyright
text. Crates whose package carries no license file take a committed copy under
`packages/engine/native/licenses/`, keyed by `name@version`, so a version bump fails until
the text is copied again. `--check` exits 1 when the committed file differs; CI runs it, and
the file is attached to every release.

**Reproducibility.** Measured on Windows only (`docs/releasing.md`, "Reproducibility"): two
builds into two fresh, empty target directories gave the same `.node` sha256
(`196686bb...d3259`), so the build is byte-reproducible on one machine. Across machines and
platforms it was not measured; there the claim is "reproducible in behaviour, not bytes".

**What RUST-03 measured.** The switch gates and the memory ceilings are in the OUTCOME of
`docs/superpowers/specs/2026-09-28-rust-03-precommitment.md`. The W8 wall-time win (the
spec-level identity capture, 1,573 s to 186 s median after S4.2a, AMENDMENT 5) is recorded,
not gating: speed is the owner's third priority, after no crash and lower RAM.

### Bumping the grammar in the native parser

The WASM bump steps below still apply, and the WASM must be bumped to the same tag FIRST, before
step 5: `probe-parser-equivalence.ts` compares the native parser's `GRAMMAR_PIN.kindTableSha256`
against the vendored WASM's own kind table (`wasmKindTableSha256(wasmLanguage())`), so running it
against the old WASM would report differences that are not a native-parser regression.

1. Bump the crate pin (`tree-sitter-al = "=<new>"` in `packages/engine/native/Cargo.toml`)
   and update `Cargo.lock`.
2. Set `EXPECTED_VERSION` and the two `EXPECTED` hashes in
   `scripts/check-native-grammar.ts` from the new tag's `tree-sitter-al.wasm.inputs.sha256`,
   and run `bun scripts/check-native-grammar.ts`. A difference is a stop.
3. Rebuild (`bun scripts/build-native-parser.ts`, then `--test`), and re-copy any license
   text `bun scripts/native-notices.ts` asks for; commit the regenerated notices.
4. Update `GRAMMAR_PIN` in `packages/engine/src/ast/native-parser.ts` from the new addon's
   `nativeInfo()`.
5. Run `bun scripts/probe-parser-equivalence.ts <dir>` on every fixture and every corpus
   (the fixtures, the grammar probe, do, dc, sentinel, bcf, sysapp and the whole BaseApp):
   0 differing nodes and equal kind tables on each.
6. Then the census method of the 4.3.0 -> 4.4.1 bump below (TSAL-441): the per-file tree
   diff on the fixtures, `census-operator-sites.ts` before and after on every corpus
   (the whole BaseApp now runs in one pass, R292), the identity listings, and the live gates.
7. Re-check the node counts `release.yml` checks, which a grammar bump can move: the parse line in
   `scripts/native-parse-expect.txt` and the smoke dry-run count lines in
   `scripts/release-dry-run-expect.txt` (both checked on every CI push by
   `scripts/native-parse-smoke.test.ts`, R662), and the literals still inline in `release.yml`:
   `native_nodes: 56` on all five `smoke` matrix rows plus `native-darwin-x64`'s own `nodes 56` grep.

**WASM is the reference only.** It stays until one grammar bump has been done natively
(standing ruling). After that, removing `web-tree-sitter`, `src/ast/parser-wasm.ts` and the
vendored `.wasm` is the owner's decision.

## Upstream grammar

- Repository: <https://github.com/SShadowS/tree-sitter-al>
- License: MIT
- Version: `5.4.0` (R14)
- Commit: `88bb6871b`, tag `v5.4.0`
- Provenance: the `tree-sitter-al.wasm` asset of the v5.4.0 release. The tag's
  `tree-sitter-al.wasm.inputs.sha256` (parser.c `5a2a2a9b...bf6e`, scanner.c `eb97dcf3...95d9`)
  equals the crate's, so native and WASM share one set of grammar sources.
- Artifact: 16,313,760 bytes,
  `sha256:644426540911ef46dab06ff7c3d7927b1544e0a2f18b5b2b47c9d7d86f669171`

Previously `4.6.0` at commit `56949ce` (29,295,592 bytes,
`sha256:770c6152f28952354d42195ec7d0ef4a91240619d7a0d6b254547ac3eddf5abc`), the released
asset of v4.6.0.

Previously `4.5.0` at commit `91a5db6` (27,287,512 bytes,
`sha256:9884c21617c7d47299dff1c783b4633179f1fd6964d5d23b8028a4442fcbd509`), the released
asset of v4.5.0.

Previously `4.4.1` at commit `7819df5` (11,496,302 bytes,
`sha256:cd6e347e8bf4171c4bd4302543bdb543451be307a34fd0c7f95ca56a085ed099`), the released
asset of v4.4.1.

Previously `4.3.0` at commit `f7af22a` (10,428,350 bytes,
`sha256:c6e7fedb0002f0ca902bd0fc36a10ef492f543aa4bdd2e4f465b1e258bf9f4d4`), built
locally at the tag. What that entry recorded, kept because a bump's evidence is
only readable against what it replaced:

- **Provenance was built locally from source at that tag**, NOT downloaded from
  a release. `tree-sitter build --wasm`, tree-sitter CLI 0.27.0, from a detached
  worktree at the tag so the grammar checkout's own state could not leak in.
- **The build is byte-reproducible under this toolchain.** tree-sitter 0.27.0
  does not use Emscripten: it compiles `parser.c` + `scanner.c` with a bundled
  wasi-sdk clang and then `binaryen`'s `wasm-opt`. THREE independent local
  builds and the artifact upstream checked in at the tag all produced ONE hash,
  the one above. So under this toolchain, matching upstream's committed wasm is
  EVIDENCE of a correct build rather than a sign of having copied it, which is
  the opposite of what the caveat below said under Emscripten, and the caveat
  is kept because it is still true of every build recorded before this one.

Previously `4.0.1` at commit `58c236f` (10,323,560 bytes,
`sha256:d2584663e92a84197530f4627dc5444830c588499f1bd3d93d7b9c2b37075af6`), built
with tree-sitter CLI 0.26.12 under the Emscripten path. What that entry recorded,
kept because a bump's evidence is only readable against what it replaced:

- 4.0.1 is the tagged form of what was vendored hours earlier from untagged
  `05e6288` (artifact `sha256:4dcd0fda87f1...`): `914e779` fixes an object-level
  variable named after a section keyword (`var Filter: Codeunit …`, also `keys`,
  `fields`, `layout` + 11 more) parsing as ERROR — reported by a downstream
  consumer verifying 4.0.0, present since 2.5.1 — and `3bac021` fixes MSVC
  scanner builds. Between `05e6288` and the tag: version stamp and upstream
  docs only (`parser.c` diff is one line). Proven against the 4.0.0-tag build
  on the same corpus snapshot: per-site Tier-1 census BYTE-IDENTICAL (30,751
  sites), both fixtures' per-spec identity hashes BYTE-IDENTICAL (16 + 141
  rows — every committed itest baseline stays valid), unit suite 2,172 pass /
  0 fail, `itest:bcdev` 3/10/3 PASS per-mutant; and the v4.0.1 build re-proved
  census + fixture hashes BYTE-IDENTICAL to the `05e6288` build. What it adds
  over 4.0.0: `probe-kw-vars2.ts` (session scratch) showed the 4.0.0-tag build
  ERRORs on `var Filter: Codeunit "Some Thing";` at object level and this build
  parses it clean — real BC code uses such names, our corpus just does not.

Previously `3.2.1` at commit `335d1ff` (7,457,411 bytes, `sha256:33b861ddd6...`),
kept here because a bump's evidence is only readable against what it replaced.

A commit alone does not determine the binary — `tree-sitter build --wasm` uses
local Emscripten when present and falls back to a Docker image otherwise, and the
two toolchains do not produce byte-identical output. Record the artifact hash on
every bump so the vendored file can be *verified*, not merely re-approximated.
The build is not even reproducible on ONE machine: two consecutive
`tree-sitter build --wasm` runs at the 4.0.0 tag with the same CLI differed in
848 bytes (and 7 bytes of length) — emscripten-class path/metadata noise — so
the recorded hash identifies the SHIPPED artifact, never the (commit, toolchain)
pair. The wasm checked into the grammar repo's root at the tag is close but not
this artifact either (10,129,974 bytes, `sha256:c1232fd290...`); build from
source rather than copying it.

> The `tree-sitter-al.wasm` checked into the grammar repo's own root is NOT the
> same artifact — it is dated before the commit above and is 8,941,485 bytes.
> Build from source rather than copying that file.

The grammar's root node type is `source_file` and exposes a `procedure` named
node, both of which the `@lethal/engine` parser tests assert against.

## What changed in v3 (and what it cost)

v3 renames nothing. It **inserts container nodes**: `statement_block` between a
`code_block` and its statements, `var_body` inside a `var_section`, and
`declaration_body` inside an object declaration. Code that walked straight from
a parent to its statements or declarations must now skip the container — see
`blockStatements`, `varDeclarations`, `declarationMembers` and
`isStatementPosition` in `src/ast/tree-walks.ts`.

This is worth stating plainly because the upgrade's failure mode was silent.
Measured against 2,876 real Business Central test-app files (114 MB), v3 parses
**100% clean** where v2.5.0 parsed 99.9% — a strictly better parser — while
statement-position call sites went from 703,239 to **zero**, because
`void-method-call` keyed on `code_block` as a statement's parent. Nothing threw.
Every parse looked perfect. The tool would simply have reported that there was
little to mutate.

After the upgrade the same corpus yields 710,950 statement calls (the three
files v2.5.0 could not parse cleanly now parse), with `blocks`,
`triggerBlocks`, `procedures` and `exits` byte-identical to the old counts.

## How to reproduce / update

### Download the released asset (current practice, from v4.4.1 on)

```bash
gh release download v4.4.1 -R SShadowS/tree-sitter-al -p tree-sitter-al.wasm -D /tmp/tsal-release
# verify sha256 against the value recorded in this README, then:
cp /tmp/tsal-release/tree-sitter-al.wasm /path/to/LethAL/packages/engine/vendor/tree-sitter-al.wasm
```

The vendored file is the RELEASED asset (SHA-256 verified), not a local build
(orchestrator ruling 2026-09-27). A local build is made only as a comparison,
never as the source of the vendored file: under tree-sitter 0.27.0 the two have
been byte-identical every time this was checked, and the release is the artifact
upstream itself verified.

### Build locally from source (historical: 4.3.0 and earlier practice)

```bash
cd /path/to/tree-sitter-al
git log -1 --format="%h %ad %s" --date=short   # record this in the README
tree-sitter build --wasm -o /tmp/tree-sitter-al.wasm
cp /tmp/tree-sitter-al.wasm /path/to/LethAL/packages/engine/vendor/tree-sitter-al.wasm
```

`tree-sitter build --wasm` falls back to a Docker image when Emscripten is not
installed locally. This is how every version through 4.3.0 was vendored, back
when a release artifact could lag the grammar's HEAD, and the repo's checked-in
root wasm demonstrably did. From v4.4.1 on, use the download method above
instead; keep this method only for building a local comparison copy.

## The 3.0.1 -> 3.2.1 bump (2026-08-08), and what it cost: nothing

Recorded because the v2 -> v3 bump's damage was silent and the next reader
deserves to know what a CLEAN bump looks like too.

Upstream moved three tags past what was vendored. The vendored binary was built
at `f150581`, which is already past the `v3.0.1` tag, so the substantive changes
taken on were two, both parse-correctness FIXES rather than shape changes:

- **v3.1.0** (`307dc39`) — `TableData` as a first option member; whitespace-
  tolerant `# pragma` / `# region`.
- **v3.2.0** (`14bd55c`) — whitespace-tolerant `# if` / `# elif`, depth-correct.

Plus a parser regeneration on the same tree-sitter CLI (0.26.11) and packaging
changes. Nothing renamed, nothing re-parented — which is what made the outcome
predictable, and is exactly the reading the v2 -> v3 bump also had before it
turned out to insert container nodes. So it was measured anyway.

**Measured on 659 real AL files (6.0 MB): a partner project's app (554) plus
its test app (105).**

| | vendored 3.0.1 build | 3.2.1 |
| --- | --- | --- |
| files parsed / clean | 659 / 659 (100%) | 659 / 659 (100%) |
| ERROR nodes | 0 | 0 |
| `statementCalls` | 18,150 | 18,150 |
| `blocks` | 8,458 | 8,458 |
| `triggerBlocks` | 2,146 | 2,146 |
| `procedures` | 4,484 | 4,484 |
| `exits` | 2,536 | 2,536 |

And the PER-SITE half this document demands and had no instrument for until now:
**Renamed from `census-tier1-sites.ts` 2026-08-20, and widened to EVERY registered operator.** It
ran Tier 1 alone while this section named it as the per-site proof, so a bump could move which sites
the ten Tier-2 operators claim and this procedure would not have seen it. Tier 2 is where the
sensitivity is worst: its receiver and shadowing predicates read node kinds and field names directly,
and R120 records that `ALNodeKind` is a curated subset which `ALSyntaxNode.kind` CASTS into, so a
renamed or re-parented node changes what a comparison matches with no type error anywhere. Site
counts from before that date therefore cover Tier 1 only and are not comparable with later ones.

`scripts/census-operator-sites.ts` emits one row per (operator, file, line, column,
before, after) for every Tier-1 operator over the whole corpus. **31,110 sites,
and the two JSON files are BYTE-IDENTICAL** — 0 sites only in the old, 0 only in
the new, per operator:

```
lethal.conditional-boundary        493
lethal.empty-block                7976
lethal.negate-conditional         2804
lethal.return-value                981
lethal.swap-call-arguments         706
lethal.void-method-call          18150
```

Then `bun test` (2,069 pass / 1 skip / 0 fail) and the live tables gate
(109 killed / 17 survived / 10 no-coverage, `untargetedTriggers=0`, PASS,
per-mutant against the committed baseline).

**What the bump does NOT prove.** The two fixes are for `#if` / `#pragma` /
`#region` with whitespace and for `TableData` as a first option member; this
corpus contains none of those shapes, which is precisely why every number is
identical. So this measures that the bump costs nothing, not that it gains
anything. The gain is on code the old grammar misread, and no corpus here
carries it.

## The 3.2.1 -> 4.0.0 bump (2026-08-12): trees move, and the identity hashes move with them

Upstream 4.0.0 is a deliberately breaking release (its changelog enumerates every
tree-moving change by node-instance set difference over 15,358 BC.History files).
Three releases came in one bump: 3.3.0 (additive `#define`/`#undef`), 3.3.1
(scanner fixes, tree-neutral) and 4.0.0. What it cost HERE, measured:

**Grammar-caused code changes needed: one.** `emitDispatch` (`packages/schemata/src/dispatch.ts`)
appended `;` unconditionally after a guard chain's final `end`. Under 3.x every
statement span consumed its own terminator so that was correct; 4.0.0 moves the
`;` OUT of every statement/block node, the source's own `;` now survives outside
the replaced span, and the unconditional append emitted `end;;`. The fix applies
the same consumed-terminator rule the other two splice sites already used: emit
`;` if and only if the replaced text ended with one. Two test updates rode along
(`empty-block`'s conformance `beforeText` lost its trailing `;`; a compile.test
expectation likewise).

**Aggregate census** — same corpus as the 3.2.1 bump (Continia Document Output
Cloud + Test), re-snapshotted 2026-08-12 at 658 files, so numbers are not
directly comparable to the 659-file column above; the A/B below is same-day,
same-snapshot:

| | 3.2.1 | 4.0.0 |
| --- | --- | --- |
| files parsed / clean | 658 / 658 | 658 / 658 |
| ERROR nodes | 0 | 0 |
| `statementCalls` | 17,910 | 17,929 |
| `blocks` | 8,416 | 8,416 |
| `triggerBlocks` | 2,146 | 2,146 |
| `procedures` | 4,443 | 4,443 |
| `exits` | 2,533 | 2,533 |

**Per-site census** (`census-operator-sites.ts`, position-keyed): 30,823 -> 30,751
sites. Every moved site maps to a named upstream change:

- **94 removed**, all `lethal.negate-conditional`, every one a single-entry
  `DataItemLink`/`RunPageLink`/`SubPageLink` property (`"No." = field("No.")`)
  that 3.x misparsed as a `comparison_expression` and 4.0.0 parses as
  `link_value`. These were never live mutants — the orchestrator's
  `isMutableSite` guard already dropped declarative sites — so the census shrank
  and no run changes.
- **19 added** `lethal.void-method-call`: statement calls in bare `case … else`
  bodies. 4.0.0 wraps those bodies in a `statement_block`, which is exactly what
  `isStatementPosition` keys on — a genuine coverage GAIN (`else Error('');` was
  unclaimable under 3.x).
- **3 added** `lethal.empty-block`: the dangling-`else` repair. In
  `X: if C then begin … end else begin … end;` inside a case branch, 3.x bound
  the `else` to the CASE (block parent `case_else_branch`, unclaimed); 4.0.0
  binds it to the inner `if` (parent `if_statement`, claimed). Upstream calls
  this its only change to what a program MEANS; here it surfaces as three new
  blocks.
- **0 other text or position drift**: 22,945 surviving positions byte-identical,
  7,669 differ only by the trailing `;` leaving the span, 0 anything else.
  Position-key collisions (115, nested same-operator sites) proven identical as
  semicolon-normalized multisets on both sides.

**Identity hashes move — `assignment_operator` is why.** 4.0.0 makes the
assignment operator a named node (upstream: +243,044 instances; the bytes were
previously in NO node). `astSubtreeHash` serializes named children, so every
`empty-block` mutant whose block contains a `:=`/`+=` gained a child and a new
hash: 2 of sandbox-app's 16 mutants, 30 of sandbox-data's 141. Both fixtures
proven per-site BEFORE any baseline was touched: spec planning replicated
(targets -> generate -> validateSpec -> isMutableSite -> dedup) under both wasms,
joined 1:1 on (operator, file, line, col) — no site appeared or disappeared, no
text changed beyond the trailing `;`, and the hash mapping is functional (no
old hash maps to two new ones). Every moved hash belongs to `empty-block`; every
other operator's hashes are byte-stable.

**Baselines re-recorded the sanctioned way** (delete, gate records, gate re-run
self-compares — never hand-edited), with the offline proof that
`old-baseline re-keyed through the mapping == recorded baseline` as EXACT JSON
multisets (verdicts, killingTests and all) for each of the four:

| gate | frozen figures | re-keyed | self-compare |
| --- | --- | --- | --- |
| `itest:bcdev` | 3 / 10 / 3, baselineGreen=true | 2 hashes | PASS |
| `itest:alrunner` (v2.1.1.0, BC 28.1) | 3 / 13 / 0 | 2 hashes | PASS |
| `itest:tables` | 113 / 18 / 10, untargetedTriggers=0, screen `vacuous`, the one named TestPage refusal | 30 hashes | PASS |
| `itest:envtool` | 3 / 10 / 3 | 2 hashes | PASS |

`itest:lease` (P1-P10, P9B) and `itest:stale-publish` (Probes A+B): PASS,
unchanged — they pin no per-mutant baseline.

The envtool gate's environment had been deleted, and recreating one exposed two
latent runner gaps — neither grammar-caused, both fixed alongside this bump: the
envtool ITEST never spread `afterLeaseAcquiredFor` into `runSession`, so a
config's `publishApps` was silently never published (the R31/R56 staleness class
cli.ts warns about — invisible until a FRESH environment made "no test app"
observable as every baseline test failing with "RunMutant returned 0 test
lines"); and `EnvToolPublisher.publishFile` died republishing identical bytes
because BC rejects a duplicate packageId — now treated as already-published,
`publishFile` only, since compiled mutant artifacts carry fresh versions and a
duplicate THERE stays loud. The gate now runs against environment
`1a15baa8-914a-4806-ad7b-354dfeefc593` (DK 28.1, expires 2026-08-26; the
gitignored config names it). That environment DID expire and was deleted on that
date; the gate was restored 2026-08-28 against a new DK 28.0 one. See
[[R177]] — this paragraph is left as the record of what the 4.0.0 bump ran
against, not as a pointer to a live environment.

Also verified: all 41 curated `ALNodeKind` values still exist in 4.0.0's
`node-types.json` (nothing renamed or removed that LethAL names), so no kind
regeneration was needed; the new named types (`assignment_operator`, the
`where()` marker keywords, `preproc_define`/`preproc_undef`,
`begin_keyword`/`end_keyword` inside `#if`) are simply not yet in the curated
set. Unit suite after the one dispatch fix: 2,169 pass / 1 skip / 0 fail.

**What this bump does NOT prove**, same caveat as last time: the corpus here
contains none of the shapes the 4.0.0 semantic fixes repair at scale (the
fixture dangling-else sites are the exception that DID move). The gain is on
code the old grammar misread — `#if`-split blocks, mixed-case keywords, spaced
`exit (…)` — and only the three dangling-else/case-else clusters above witness
it in this corpus.

## The 4.0.1 -> 4.3.0 bump (2026-09-09): three upstream fixes, 137 dead sites drop, one real site is gained

Three releases in one bump, and every one of them is a fix this repository
reported from the issue #6 compiler cross-check
(`scripts/probe-grammar-crosscheck.ts`), which diffs the grammar against
`Microsoft.Dynamics.Nav.CodeAnalysis` node by node:

- **v4.1.0**, upstream #20: a single-entry `Implementation` /
  `DefaultImplementation` inside an enum value parsed as `comparison_expression`.
- **v4.2.0**, upstream #21 (`CalcFormula` methods and `SourceTableView = order(...)`
  parsed as `call_expression`) and #22 (`continue_statement` matched the
  IDENTIFIER `Continue`, silently mis-parsing a call to any procedure of that
  name, with ZERO error nodes).
- **v4.3.0**, upstream #23: a negative literal in a declarative property
  (`MinValue = -1500;`, `OptionOrdinalValues = -1, 1, 2;`) parsed as
  `unary_expression`. The AL compiler models it as one signed literal there and
  uses a unary node only in executable code.

**Grammar-caused code changes needed: none.**

### Per-site census, `census-operator-sites.ts`, four corpora (~10,900 files)

| corpus | files | removed | added |
| --- | ---: | --- | --- |
| BaseApp | 8,020 | 94 `negate-conditional` | **1 `void-method-call`** |
| System Application | 1,718 | 33 `negate-conditional` | 0 |
| a partner project | 554 | 5 `negate-conditional` | 0 |
| the same project, another copy | 572 | 5 `negate-conditional` | 0 |

**All 137 removed rows are the #20 shape**, checked mechanically rather than
sampled: every one matches `<ident-or-quoted> = <ident-or-quoted>` and sits in a
`.Enum.al` or `.EnumExt.al` declaration. They are declarative sites that
`isMutableSite` already dropped (see R215), so they were never live mutants:
the census shrinks and no run changes. Same pattern as 4.0.0's 94 `link_value`
removals.

**The single addition is a real coverage GAIN**, and it is #22:

```text
lethal.void-method-call  System\Workflow\WorkflowWebhookManagement.Codeunit.al:187
  before: "Continue(WorkflowWebhookEntry)"   after: ""
```

Under 4.0.1 `isStatementSlot` found 79 statement-position calls in that file
against the compiler's 80; under 4.3.0 it finds 80 of 80.

**#21 and #23 move ZERO census rows, which is the expected result rather than a
null one.** No operator claims those nodes: `negate-conditional` gates on an
allow-list, and `remove-not` only matches a `unary_expression` whose operator is
`not`. Verified by running the real operator set over the affected spans, and there are zero
claims. The fixes make the TREE right; they were never costing mutants.

### Identity hashes: BYTE-IDENTICAL, both fixtures

`sandbox-app` 19 deployed and `sandbox-data` 377 deployed, unchanged, and the
per-spec `astSubtreeHash` listings are byte-identical under both wasms
(`scripts/probe-fixture-hashes.ts`, derived from `census-fixture-mutants.ts` so
the two pipelines cannot drift). **No committed per-mutant baseline is
invalidated**, unlike 4.0.0, where a newly-named `assignment_operator` moved 32
hashes and all four gates had to be re-recorded.

`bun test`: 2,853 pass / 1 skip / 0 fail, identical to the 4.0.1 run.

### Live gates: every one that can run, PASS, per-mutant

| gate | frozen figures | result |
| --- | --- | --- |
| `itest:bcdev` | 3 / 12 / 4 over 19, `baselineGreen=true` | PASS |
| `itest:tables` | 299 / 63 / 15 over 377 | PASS |
| `itest:alrunner` | 3 / 16 / 0 | PASS |
| `itest:chunked` | both legs 17 / 7 / 2; control `warmKills` 9 / `groupedCalls` 33, chunked 5 / 57 | PASS |
| `itest:hang` | the stop path, and the quarantine verdict | PASS |
| `itest:lease` | P1-P10, P9B | PASS |
| `itest:stale-publish` | Probe A + Probe B | PASS |
| `itest:growth` | LINEAR-ish, 4.12x source growth | PASS |

`itest:envtool` was NOT run: its environment was deleted 2026-09-01 and
provisioning a replacement needs BC 27+ with DK localization plus a hand
bootstrap, which is its own piece of work. Its last recorded figures are
identical to `itest:bcdev`'s on the same day, and `itest:bcdev` passes here, but
that is an argument rather than a measurement and this bump does not claim it.

Two incidental results worth recording, neither caused by the grammar:

- `itest:alrunner` passed against **al-runner v2.11.0**, a build this gate had
  never seen (the last recorded measurement is 2.10.0.0). All 19 per-mutant
  verdicts unchanged, and R147's platform-app pin still engaged.
- The identity hashes being byte-identical is what made this a re-run rather
  than a re-recording. No baseline was deleted, regenerated or hand-edited
  anywhere in this bump.

### What this bump also found, and it was in our own instrument

The first A/B reported 27 `swap-enum-member` rows removed and 27 added at
identical positions. That was NOT the grammar: `census-operator-sites.ts` did not
sort its `readdir` result, and file order reaches `enumValuesOf`, so a
multi-extension enum merged its members in visit order and a wrapping swap chose
a different sibling per run. Two runs under the SAME grammar differed on 19 rows.
Fixed and red-checked in R218; the pipeline was never affected, since
`orchestrator.ts` sorts before parsing. **Read R218 before trusting any earlier
"BYTE-IDENTICAL" census claim in this document.** Those bumps predate
`swap-enum-member` or used corpora without the shape, so they stand, but they
were not guaranteed to.

## The 4.3.0 -> 4.4.1 bump (2026-09-27): three named fixes, 34 phantom sites drop, 8 real ones land

Twelve upstream commits, of which three steps change parse trees:

| step | range | commits | issues | effect |
| --- | --- | --- | --- | --- |
| A | 4.3.0 -> v4.4.0 (`70f4239`) | `0791253`, `bc72141`, `028cbdd`, `e0ab7a4` | #24, #25 | directive code only: an operator dangling before `#if`, a `begin`/`end` (or a `case`, or a report's braces) split across a `#if` branch boundary, and a binary operator opening a `#if` continuation. Six new `preproc_*` named kinds. Upstream's own measurement: BC.History's 15,358 trees byte-identical after each commit; BC 28.1 Base Application (8,073 files) goes 5 files with an ERROR node to 0. |
| B | v4.4.0 -> `209d038` | `42d0848`, `0c4b5c4` (perf, tree-neutral), `209d038` | #26, #28 | `asserterror`'s body node changes shape: an assignment under `asserterror` is now `assignment_statement` (was `assignment_expression`); `if`/`exit`/`case`/`repeat` attach as the body instead of as a sibling; a call on an indexed array element is one call node (was a stray identifier plus a `list_literal`-receiver call). Upstream: BC.History 44 files, 87 assignment bodies plus 36 indexed receivers, 0 errors. |
| C | `209d038` -> v4.4.1 (`7819df5`) | `551829e` | #27 | six value-start heads stop offering `keyword_as_identifier`, so a contextual keyword at the start of a property value now lexes as a name: a bare value (`ApplicationArea = All;`, `Image = Filter;`) moves from `table_relation_value` to `identifier`, and a comparison like `Visible = Type = Type::Alpha;` parses as `comparison_expression` instead of erroring. Upstream: BC.History 185 files, one class, 812 bare values. |

**Grammar-caused code changes needed: none.**

**Fixture results, five targets (sandbox-app, sandbox-data, sandbox-hang, sandbox-harden,
sandbox-coverage-probe).** A per-file positioned-node tree diff (with ancestry) found 0 changed
nodes anywhere across all 40 fixture files under both grammars, and parse health (ERROR nodes,
MISSING nodes) is 0/0 in every fixture file under both grammars. The diff instrument was proven
live first, on a hand-written probe file outside the fixtures: it reported 22 changed nodes inside
a property and 8 outside, so a real difference does move it. `census-operator-sites.ts` moved 0
rows on all five targets, and both the `astSubtreeHash` listing and the full identity-key listing
are byte-identical on every target under both grammars. `sandbox-data`: 407 raw specs, 387
deployed, unchanged.

**Per-corpus census, end to end (do, dc, sentinel, bcf, sysapp, BaseApp, plus an exploratory BC
28.1 copy).** `do`, `sentinel`, `bcf` and `sysapp` moved 0 rows. `dc` gained 7
`lethal.negate-conditional` rows, all step C (#27): a value-start comparison
(`Type = Type::<member>`) inside a page control's `Visible` or `Enabled` property, across three
files (one of them under `.dependencies/`, which the earlier prediction's file list had missed).
All 7 are declarative and dropped by `isMutableSite`: copying just the affected pages into an
isolated directory and re-running the mutant census under both grammars gives a byte-identical
deployed-mutant listing, so no run changes. BaseApp/Test lost 34 `lethal.void-method-call` rows
(step B, #26): every one of them was a phantom fragment from the old array-index misparse (its
before-text began with a stray `[`), not a real mutant, so this is 34 dead sites leaving the
census, not a coverage loss. BaseApp/Test also gained 8 `lethal.toggle-blank-string` rows (step B,
#28), across four files, at an `asserterror` body that assigns a string literal to a page field's
`Value` (now an `assignment_statement`, which it was not before): these ARE real new mutants a run
would plant. No intermediate grammar was built for any of this: no moved row anywhere sits in
directive code, and each cluster's construct settles which single issue it belongs to on its own.

**bc281 (exploratory, build `28.1.49838.50244`, not upstream's own `28.1.49838.50268` snapshot):**
0 files with an ERROR or MISSING node under either grammar, including the five files upstream
names as fixed by step A, which are already present and clean under g430 on this build; the 5 -> 0
result does not reproduce here. 0 census rows moved. First measurement only; it gates nothing.

**`bun test`: 3,775 pass / 7 skip / 0 fail, identical under g430 and g441.**

**Census-stability deviation, filed as R292.** The single-pass census over BaseApp's 9,620 files
cannot run: it aborts under g430 after about 20 seconds with a wasm heap exhaustion
(`RuntimeError: Aborted()` inside web-tree-sitter) and writes nothing, because the census keeps
every parsed tree alive for its one semantic context. Measured instead as two halves,
BaseApp/Source (8,020 files) and BaseApp/Test (1,600 files), each run twice under g430: both
stable at 0 only-in-A / 0 only-in-B both times. The blind spot this leaves: a Tier-2 operator's
claim in a Test file that resolves a symbol declared in Source is judged without Source's
declarations in scope. Every moved row found end to end in this bump comes from a Tier-1 operator,
so this run does not exercise that blind spot, but the split instrument cannot rule it out either.

The released v4.4.1 asset equals the tag's checked-in wasm, and a local build (tree-sitter CLI
0.27.0, detached worktree at the tag) is byte-identical to both, so no artifact discrepancy needed
chasing.

**What this bump does NOT prove.** None of the fixtures, and none of the `do` corpus, hold any of
the #24, #25, #26 or #28 shapes: only `dc`, `BaseApp/Test` and `sysapp` do (`dc` for #27,
`BaseApp/Test` for #26 and #28, and `sysapp` for #28 on its own: 8 generic `asserterror` assignment
bodies, the TSAL-441 spec's P4 and run 003's cluster C4 sysapp count). Unlike BaseApp/Test's 8,
none of sysapp's assign a string literal to a page field's `Value`, so no operator claims them and
the census there stays at 0 rows moved. Only the exploratory `bc281` copy speaks to #24/#25's
directive fixes at all, and it already parsed those five files clean under the OLD grammar, so it
adds no local confirmation of upstream's own 5 -> 0 measurement. The directive gain (step A) is
proven only by upstream's BC.History and BC 28.1 figures; this repository has no corpus that
witnesses it happening here.

### Landing gates

| gate | frozen figures | result |
| --- | --- | --- |
| `itest:bcdev` | killed 3 / survived 12 / no-coverage 4, `baselineGreen=true`, protocol-invariant probes PASS | PASS |
| `itest:chunked` | both legs 17 / 7 / 2, errors 0; control `warmKills` 9 / `groupedCalls` 33, chunked leg `warmKills` 5 / `groupedCalls` 57 | PASS |
| `itest:alrunner` | 3 / 12 / 4 on all four legs, `--server` and resource-selector legs identical to one-shot; build `al-runner v2.11.0` | PASS |

Measured by the controller on the merged tree `b995f89` (includes master `bc62877`; Cronus28,
lease attempt 053, released). `lethal doctor` all ok; control app 1.0.0.20 (>=
`MIN_CONTROL_VERSION` 1.0.0.20); alc 18.0.41.45789. Unit suite on the merged tree: typecheck clean,
`bun test` 0 fail / 7 skip over 3851 tests. No baseline was deleted, regenerated or edited.

`itest:tables`, `itest:lease` and `itest:stale-publish` were NOT run for this bump, by ruling
(only `itest:bcdev`, `itest:chunked` and `itest:alrunner` are the landing set). `itest:tables` is
owed by the combined check after the GH-24 re-record and R-236c, which must show 0
grammar-attributable differences (P3 predicts `sandbox-data` unchanged: 407 raw / 387 deployed,
identity keys byte-identical). `itest:lease` and `itest:stale-publish` pin no per-mutant baseline,
so this bump does not owe them a re-run.

## The 4.6.0 -> 5.4.0 bump (2026-12-14, R14): a `case`'s `else` moves, and the scheme goes to 49

Pre-commitment and outcome: `docs/superpowers/specs/2026-12-14-r14-tree-sitter-al-5.4.0-precommit.md`.

- **The one change that reaches real code:** `case_else_branch` is now the last child of `case_body`
  (5.0.0); it was a child of `case_statement`. A mutant whose node contains one gets a new `astHash`.
- **Old against new, same LethAL code:** keys moved: fixtures 1, partner projects 74, 80 and 413, all
  `empty-block` and all on the list made with the old parser. 0 sites gained or lost, 0 ordinals
  moved, and the replacement text of all 382,680 specs is the same. Parse errors: 0 before, 0 after.
- **Why the scheme goes up:** a lone CR now ends a `//` comment, as in alc. A statement 4.6.0 hid in
  the comment can take an older twin's ordinal, so an old key would name another mutant, in a file
  with no parse error under either version (`r14-parser-keys.test.ts`).
- **`#if` shapes are now on an allowed list** (`PROVEN_SHAPES` and `PROVEN_STATEMENT_SHAPES` in
  `src/ast/preproc-arms.ts`); a file with any other `preproc_` node is refused by name
  (`unhandled-directive-shape`). Lists of forbidden shapes were tried first, and two reviews each
  found a shape they missed. For a call whose `)` is in each arm, `alc` refused what we emitted
  (AL0111, AL0620), and hang refusals were lost.
- **What proven means:** `alc` accepts the default run's emission and that of each operator alone, with
  the symbol off and on, and the file gets no mutant that the same code without the `#if` lacks. The
  second check ran over all 1,293 files with a directive in the fixtures, the partner projects and BC.History.
- **The price:** 1 file of those 1,293 (BC.History, an `#if` directly under an `if`) is refused and was
  mutated before. Six of R402's 54 invented samples are refused too, though `alc` accepted their emission (R1421).
- **One exception:** tails and prefixes of an expression are admitted by R841's ruling, though `alc`
  refuses the emission of some.
- **At the next bump:** a new kind is refused without any work. A new CHILD of a listed kind is not, so
  read upstream's changelog and compile a sample of each `#if` fix in it.

## Bumping the vendored WASM

The unit suite alone CANNOT tell you a bump was safe. A grammar that parses
better while yielding fewer mutation sites passes every test in this repo. Run
all of this:

1. Build or download the new wasm, replacing the file in this directory.
2. Update the **version**, **commit** and **provenance** fields above.
3. `bun run typecheck`, then `rm -rf packages/*/dist`, then `bun test`. Any new
   failure is a shape change — map the clusters before fixing anything.
4. **Run BOTH censuses — aggregate and per-site. The aggregate one alone is
   not the proof this document asks for.**

   ```bash
   bun run scripts/probe-grammar-corpus.ts <flat-corpus-dir> --json /tmp/after.json
   bun scripts/census-operator-sites.ts <corpus-dir> /tmp/sites-after.json
   ```

   A drop in `statementCalls`, `blocks`, `triggerBlocks`, `procedures` or
   `exits` is a silent capability loss even when the parse is 100% clean. But
   counts cannot see a bump that keeps every total while moving WHICH sites are
   claimed, and R120 established that is reachable at runtime with no type error:
   `ALNodeKind` is a CURATED subset and `ALSyntaxNode.kind` CASTS the raw
   tree-sitter type into it. `census-operator-sites.ts` emits the site LIST for
   every Tier-1 operator, so the two runs diff directly.

   Note `probe-grammar-corpus.ts` reads a FLAT directory (no recursion) while
   `census-operator-sites.ts` recurses. Stage a flat copy for the first.
5. Run the live gate (`itest:bcdev`, `itest:alrunner-v3`, `itest:lease`,
   `itest:stale-publish`; `itest:alrunner`, named in the history above, was retired by R654).
   Expect the per-mutant baselines to flag a difference
   if any operator's target subtree changed shape: `empty-block`'s identity hash
   moved in the v3 bump because its `before` node IS the `code_block`, and
   `astSubtreeHash` serializes named children recursively.

   **Before re-recording a baseline, prove per-site — not per-signature.**
   Comparing the `(object, operator, verdict, killingTest)` signature as a
   multiset is NOT sufficient: it cannot see a swap between two same-operator
   sites in the same object. The sandbox fixture has five `empty-block` sites in
   one codeunit with verdicts {killed ×1, survived ×4}, so a shift in *which*
   block is the killed one leaves that signature byte-identical.

   The decisive check takes about a minute and needs no server. The old parser is
   always one command away:

   ```bash
   git show <base-commit>:packages/engine/vendor/tree-sitter-al.wasm > /tmp/old.wasm
   ```

   Load both wasms through `web-tree-sitter`, replicate the affected operator's
   `targets()` and `astSubtreeHash` over the fixture files, and build an
   old-key → **source line** → new-key map. Diff by line. Every site must appear
   on both sides with its verdict unchanged; a site that appears or disappears is
   a coverage change and a BLOCK. Never re-record simply to make the gate pass.
6. If node-type names shifted, regenerate `ALNodeKind` from the new
   `src/node-types.json` and update every consumer.
