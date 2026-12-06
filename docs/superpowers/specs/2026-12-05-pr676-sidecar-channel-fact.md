# PR-676 (R1327 step 1): the sidecar-channel fact

lethal-code, 2026-12-05. This spec replaces the plan in `/coord/handoff/R1327/step1-plan.md`. Step 2 (dropping the echo
entries) is not in scope.

## The question
Can state held by .NET code, which al-runner runs in its .NET sidecar process, cross the ENTRIES of one serve request?
Or can it cross two requests on one daemon?

- PR-442's 14 entry facts (`V3_ENTRY_FACTS`) measured the AL-side channels. Leg C runs with no sidecar (R1017), so no
  .NET channel was ever measured.
- Step 2 may drop the echo entries only if no channel carries.
- The fact reads `matches`: step 2 may start. Anything else (`diverged`, `unmeasurable`, or no reading): stop at the
  owner (orchestrator ruling, 2026-12-03).

## What the policy allows (the channel inventory)
The source is al-runner's policy file, `crates/al-vm/src/dotnet/policy.txt`, at `current` (edge-2dc353892). Its git
blob sha is `21bf09015b108bbdcf6dba89b1a365a56ad7b32d`.

The policy is a DENYLIST. Every .NET type not denied may be called. So the inventory is sorted by WHERE state can live,
not by type. For a test to use a channel, two things must hold:
- one entry can write the channel;
- a later entry can read it as a value.

**The lifetimes that bound everything.** These come from al-runner's ADRs at 2dc353892.
- ADR-014 section 6: one sidecar process per VM Session. A Session is one test codeunit's run, started lazily.
- ADR-014 section 5: a DotNet object dies at Session end.
- ADR-056 section 2: the in-memory file store is one per Session.

If those hold, no channel can carry at all. **The probe measures them rather than trusting them.** It takes one channel
for each place state can live, so a lifetime that differs from the ADRs shows up.

| # | Where the state lives | Family (policy rule) | Probed? | Channel key, or the reason it cannot carry |
|---|---|---|---|---|
| 1 | sidecar, CoreLib static | `System.AppContext` SetData/GetData (allowed) | **probed** | `appcontext` |
| 2 | sidecar, CoreLib static, process-wide | `CultureInfo.DefaultThreadCurrentCulture` (allowed) | **probed** | `culture`. The writers set fr-FR, de-DE or it-IT. Any other culture reads NONE, because no writer wrote it: `current`'s sidecar starts at en-US, which is not null (measured in the smoke run, 2026-12-05). If the sidecar cannot build cultures, every read is refused, and the channel is recorded as unable to carry. |
| 3 | sidecar, CoreLib, per thread | `Thread` named data slots, GetNamedDataSlot/SetData/GetData (allowed) | **probed** | `threadslot`. It carries only if the sidecar reuses a thread across entries. |
| 4 | sidecar, a static in a non-CoreLib assembly | `Regex.CacheSize` (allowed; `System.Text.RegularExpressions`) | **probed** | `regexcache`. A second assembly covers a sidecar that unloads per-Session load contexts. |
| 5 | al-runner's own process, served before the policy | `System.IO.File` and `Directory` static members (`deny-type`, but ADR-056 serves its table from the Session's in-memory store) | **probed** | `file`, through `Directory.CreateDirectory/Exists`. `File.WriteAllText` is not served (measured: "a member the in-memory file system does not serve (ADR-056)"). |
| 6 | sidecar, any loaded static | reflection, `FieldInfo.SetValue` on a static field (allowed) | no | It writes a static of an assembly already loaded (`Assembly.Load*` is denied). That has the lifetime of row 1 (CoreLib) or row 4 (other assemblies), and both are probed. |
| 7 | sidecar, CoreLib statics | `Encoding.RegisterProvider`, `ThreadPool.SetMinThreads`, `GC` settings (allowed) | no | Process-wide CoreLib statics with row 1's lifetime. Their reads are also not values a test can compare (`GetMinThreads` has out parameters). |
| 8 | sidecar, CoreLib static | `Random.Shared` (allowed; `new Random()` with no seed is denied) | no | It is seeded from the OS, so its next value is unpredictable within one entry too. A test cannot tell a carried state from a fresh one. |
| 9 | the real disk, from the sidecar | `System.IO.IsolatedStorage` (allowed) | **probed** | `isostore`: the writer creates `LETHAL-PSC/<value>` in the user store for the assembly, and the reader checks the three names. The disk outlives the entry, the request AND the run. So the CLI deletes every `LETHAL-PSC` folder under `$HOME/.local/share/IsolatedStorage` before the probe and again in a `finally` (every exit path). A carry here is also an upstream finding: ADR-056 means file I/O to stay in memory. |
| 9b | the real disk, from the sidecar | other allowed families that write a path: `ZipFile.Open/CreateFromDirectory/ExtractToDirectory`, `TextWriterTraceListener(path)`, `ResourceWriter(path)`, relative paths resolved against the sidecar's working folder (ADR-014 section 8 item 6: a call that opens a file internally cannot be refused) | no | The same medium as row 9, with the same lifetime (the disk). Row 9 measures whether the sidecar's disk writes survive between entries. |
| 9c | the real disk, refused or served | `FileStream`, `FileInfo`, `DirectoryInfo` (`deny-type`); `Path.GetTempPath/GetTempFileName/GetRandomFileName/GetFullPath` (`deny-member`); path constructors of `StreamReader/StreamWriter/XmlTextWriter`, `XDocument.Save` (refused by ADR-056 section 4); `XmlDocument.Save(path)` and `WorkbookWriter.Create(path)` (served in memory, so row 5) | no | Refused, or served from the in-memory store (row 5). |
| 9d | the sidecar, cross-process kernel objects | a named `Mutex` or `Semaphore`, `MemoryMappedFile`, named pipes (allowed) | no | The kernel object lives while some process holds a handle. A handle lives on a DotNet instance, which dies with the Session (ADR-014 section 5), or with the process. That is row 13's lifetime, or row 1's. |
| 10 | the process environment | `System.Environment` (`deny-type`); `GetEnvironmentVariable` is answered by al-runner as "not set" for every variable | no | It cannot be written. Its read is a constant. |
| 11 | the process and AppDomain | `System.AppDomain`, `System.Diagnostics.Process`, `System.Runtime.InteropServices.*`, `Microsoft.Win32.*` (`deny-type`) | no | Denied. Measured: `AppDomain.CurrentDomain` is refused by policy ("reads the process"). |
| 12 | the network and other services | `System.Net.*` (`deny-type`); the `deny-assembly` SDKs (Graph, Identity, Azure, Smtp, ...) | no | Denied. The two `allow-type` exceptions, `MailAddress` (parses text) and `CredentialCache` (in-memory instances), hold state only on an instance (row 13). |
| 13 | a DotNet instance | every instance-only type: `MailAddress`, `CredentialCache`, `System.IO.Compression` (`ZipArchive`), `XmlDocument`, `StringBuilder`, the `pure` server classes (`OpenXml.Spreadsheet.*`, `QRCodeProvider`, `Base64UrlHelper`) | no | The object dies at Session end (ADR-014 section 5). To reach a later entry, its handle must cross through AL state: a global, a single-instance codeunit, or a static of rows 1-8. PR-442 measures the AL channels; the rest are this table. |
| 14 | al-runner's own process | the registry's runtime-provided classes (`registry.rs`: key vault, `SystemEnvironment`, the last error, tenant settings, ...) | no | Each is served per call or per instance on the VM Session. The key vault "cache" is the AL codeunit's own state (`key_vault.rs`), which PR-442 covers. |
| 15 | — | the clock: `DateTime.Now/UtcNow/Today`, `DateTimeOffset.Now/UtcNow`, `Stopwatch`, `Guid.NewGuid`, `Thread.Sleep`, `TimeZoneInfo.Local` | no | Denied, or served from the host clock, which cannot be written. |

**Completeness rule for the review:** a family not in rows 1-15 (with 9b-9d) must fit one of the lifetimes above. If it does not, it
needs a row. A policy change re-opens the fact (below), so a newly allowed type is caught at the next gate.

## The probe
**One fact:** `entry-no-cross-sidecar-static`. It has its own key and is not in `V3_ENTRY_FACTS`.

**The shape.** It reuses PR-442's probe, extracted as `runEntryProbe`, with its own apps.
- Target app `50800-50804`, OnPrem, runtime 17.0. Its codeunit `PSC Store` writes every channel and reports every
  channel.
- Tests app `50805-50809`, with codeunit `PSC Entry Tests`:
  - `A_Reader1` and `C_Reader2` report;
  - `B_Writer` writes the text of the resource its entry was sent (`MUT-Z`, `MUT-A` or `MUT-B`);
  - a reader reports `MEASURED appcontext=<v> culture=<v> ...` through `Error()`.
- Each channel's write and read is a `[TryFunction]`. A .NET call that throws makes the read report `REFUSED` by name,
  instead of erroring the row.
- Values map back to their entry:
  - `regexcache` writes 71, 72 or 73;
  - `culture` and `file` encode the value as a name.
- Six runs: login replay off and on, times T-flag, T-plain and C-method. Two daemons (replay off, replay on) each serve
  the three modes' requests in turn. So a request's first reader also checks what an EARLIER request on the same daemon
  left.

**The verdict (`judgeSidecarFact`).**
- `diverged` (a carry): on any channel that is not refused, e2's reader, or the first reader of a request, reads
  something other than `NONE`.
- `unmeasurable` in any of these cases:
  - a run is missing;
  - a run's rows are not the expected ones (the first errored row's message is quoted);
  - a reader does not report a channel;
  - a control does not read its own entry's write;
  - **any read of any channel is `REFUSED`**;
  - the policy sha could not be read.
- Otherwise `matches`.
- **Why a refused channel never counts as "cannot carry"** (the Opus review's blocker):
  - A sidecar that never starts refuses the four sidecar channels.
  - `file` is answered by al-runner itself, so it still reads clean.
  - Under the earlier rule, "refused on every read = cannot carry", that build read `matches` with no .NET state
    measured.

**The policy pin.** `measured` ends with `policy.txt blob <sha> at al-runner <commit>`. The script reads it with
`gh api repos/aldevtools/BusinessCentral.AL.Runner/contents/crates/al-vm/src/dotnet/policy.txt?ref=<commit>`, taking
the commit from the binary's `--version` line, with a 60 s limit.
- The sha is also RECORDED: `sidecarPolicySha` in `.gated` and the ledger row (40 hex; the strict parser checks it).
- Each gate's run re-measures, so a build with a changed policy gets a fresh reading under its new sha.
- Step 2 trusts a `matches` only when the record's `sidecarPolicySha` is that build's own policy sha.

It also reports `resourcesHash on N of M entry summaries` (the R1327 premise). This is reported, never a verdict.

## Where it runs: leg SC in the update gate
- **Only on a pass**, after the outcome checks, and never on a refresh or a private gate (both return before it).
- **It runs after the sidecar step,** on `dest/al-runner` with the sidecar this pass records beside it:
  - on a candidate, the kept staged sidecar (R1016);
  - on a re-gate, `current`'s own sidecar, or the one just built for it. Before this fix, leg SC ran first and read "no
    sidecar" even when the re-gate then built one.
- **The gate legs stay sidecar-free** (R1017).
- **With no sidecar recorded,** it does not run and records `unmeasurable` with a log line.
- **A run that throws, or answers no verdict,** records `unmeasurable` (`LEG SC FAILED`).
- **It never changes the gate's outcome.**
- **Where the reading goes:** `sidecarFacts` and `sidecarPolicySha`, in `.gated` and in the ledger row. The strict
  manifest parser knows both keys. A reading is never inherited: a refresh strips the old one, and a re-gate replaces
  it.
- **A re-gate writes `.gated` only,** as for `batchFacts`: the ledger row is written by a candidate's pass.
  - So after a re-gate, `current/.gated` can hold a newer reading than the committed row.
  - **Step 2 reads the build's record as LethAL resolves it** (`checkGated`): `.gated` when present, else the
    manifest row.
- **The real dependency** runs `timeout 1800 bun <gate worktree>/scripts/al-runner-v3-sidecar-fact.ts --bin <binary>`
  in the gate worktree, at the commit just gated (for a candidate, `current`'s gated LethAL commit). It takes the
  Microsoft packages from that worktree's filled `fixtures/sandbox-tests/.alpackages`.
  - Until `current` is gated at a commit that has the script, a candidate's leg SC fails ("module not found") and
    records `unmeasurable`. That is the safe direction.

## Pre-committed for the live re-gate of `current`
- The gate's own outcome, legs, frozen figures, warning sets and receipt fields are unchanged. Leg SC writes only
  `sidecarFacts` and its own log lines.
- The expected reading on `current` (from the smoke runs, 2026-12-05, policy blob `21bf0901...`):
  - `entry-no-cross-sidecar-static: matches`;
  - all six channels (`appcontext`, `culture`, `threadslot`, `regexcache`, `file`, `isostore`) read
    `first=NONE e2=NONE`, and the control reads its own entry's write in all six runs (smoke run 11, 2026-12-05 15:01Z:
    no channel refused);
  - after that run, no `IsolatedStorage` or `LETHAL-PSC` folder exists under `$HOME` or `/tmp`. The sidecar's isolated
    store is evidently in a location that al-runner does not keep. That agrees with the isostore reading, but it means
    the CLI's cleanup found nothing to delete. The cleanup stays as the guard for a build whose store IS in the user's
    data home;
  - `resourcesHash on 14 of 14`.

  Any other reading is reported to the orchestrator as it is, never re-run until it matches.

## Checks
- **Unit tests:**
  - the judge (`packages/runner/tests/pr676-sidecar-fact.test.ts`);
  - the gate wiring (`scripts/al-runner-v3-update.test.ts`, the "PR-676" tests): it runs on the staged copy, no sidecar
    means unmeasurable with no run, a throw or a non-verdict means unmeasurable while the pass stands, a failed gate
    runs no SC, a refresh strips, a re-gate never inherits.
- **Red checks** in each direction, one per guard.
- Then VERIFY, an Opus review, the live re-gate in a slot the orchestrator gives, and CI.
