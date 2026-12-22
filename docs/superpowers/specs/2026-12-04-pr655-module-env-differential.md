# PR-655: the census's chained returns, then NavApp module info, permissions and the session as a generated BC differential, pre-commitment r1

_2026-12-22: partner names reworded in this file; names and object ids only, no figure or rule changed._

lethal-bugs, 2026-12-04. Written before any run of the family. It uses the same method as PR-652 and PR-654:
- invented AL, prefix `ME`;
- one test codeunit per cell;
- each cell answers through `Error('V:[...]')`;
- an Opus review before any run.

## 1. The census fix (done before the ranking below)
Since PR-652, `scripts/census-builtin-use.ts` keys a call by its receiver's resolved type. PR-655 adds two ways to
resolve that type:
- **A method that AL lets a call name without parentheses** (`Resp.Content`, `EI.CustomDimensions`). Its return type
  from the catalog now types the chain, as `X.M()` already did.
- **A global function's return** (`LowerCase(T).EndsWith(...)`). It now types the chain too. The unqualified lookup
  that keys such a call and the one that types it are now one function.

**Effect on a partner project (c8):** the calls keyed `(chain).X` drop from 39 to 21. The 21 that remain are fields of tables the
project does not declare, which correctly stay unestablished. EndsWith, ContainsKey and Add are now keyed by type and
are covered. The top of the ranking does not move.

**Proof:** a test with one of each shape. Each fix, when reverted, turns it red; both red checks are done.

## 2. Family `module-env`: 26 cells (BC-check number 55)
**Why these groups.** They are the census's next uncovered groups, counted in c8 tests:
- `TaskScheduler.CanCreateTask`: 110;
- `Record.ReadPermission` and `Record.WritePermission`: 109;
- `Session.CurrentClientType`: 109;
- `NavApp.GetModuleInfo`: 75;
- `ModuleInfo.Name` and `ModuleInfo.AppVersion`: 5.

`System.Today` (112 tests) is left out, because its answer is the date.

**The app** declares one dependency, Microsoft's System Application 28.0.0.0.

**Every answer is the same for both builds.** al-runner's build and the BC check app differ in app id and name
(`Refusal Family module-env` with id `…051000`, against `LethAL BC Check module-env` with id `…051055`). So no cell
answers the app's own Name or Id outright, and a test pins this. The publisher (`LethAL Repro`), the version
(`1.0.0.0`) and the dependency are the same in both.

| group | cells | what | compared |
|---|---|---|---|
| Mod | 12 | own module: the Name ends with the family name; Publisher; AppVersion, its four parts, and a comparison; Id is not null; GetModuleInfo by its own Id (returns true, with the same Name and Id); Dependencies (count, and the first one's Name and Publisher); GetModuleInfo of an unknown id (the return, the info afterwards, as a statement); GetModuleInfo of a null Guid | yes |
| Rec | 2 | `DataVersion`; whether `PackageId` is null | **recorded only** (`ME_RECORDED`) |
| Dep | 2 | GetModuleInfo of System Application (the return, Name, Publisher; the major version) | **runner-dependent** |
| Perm | 7 | Read/WritePermission on the app's own table (with and without parentheses), on a temporary record, through a RecordRef, on `User` and on `Company`, with `TestPermissions = Disabled` | **runner-dependent** |
| Env | 3 | `TaskScheduler.CanCreateTask()`; `CurrentClientType()`; `CurrentClientType in [...]` (DO's shapes) | **runner-dependent** |

**The two pre-committed lists.** Both are exported from `scripts/refusal-family.ts`, and a test pins that each names
exactly its groups' cells:
- `ME_RUNNER_DEPENDENT`: the 12 Dep, Perm and Env cells.
- `ME_RECORDED`: the 2 Rec cells.

**Path cells:** `Env.ClientType` and `Env.ClientTypeIn`, as `pathCells` classifies them.

**Compile:** `alc` gives 0 errors and 0 warnings.

## Runs
The same as PR-654:
1. **al-runner `current`.**
2. **BC 28.4 on one leased gate server,** two ways:
   - **A:** LethAL's own route (`lethal run --backend bcdev` against PR-531's stub, the stock runner, one method per
     `Codeunit.Run`).
   - **B:** `bcdev_test_run`.

A Mod cell counts by route A. If route A refuses a cell with one and the same refusal for the whole group, route B
counts for it, as in PR-654.

## What is filed
- **No count is predicted.**
- **Mod cells:** a difference that an AL test can observe, where no open issue covers it, is filed under the standing
  yes. That means bug issues only, one shape, an invented repro, a duplicate search first, and kraken told.
- **Runner-dependent cells:** their values on both routes are recorded with the setting they follow. One is filed only
  if its answer holds without that setting, or if the repro can name the setting (the orchestrator's rule from
  PR-654).
- **Recorded-only cells are never compared.**
- **Never filed:** Linux-BC culture answers, error text in the server's language, a pair of refusals.
- A new roadmap item holds the tally.

## Revision 2 (after the Opus review, before any run)
The review found 1 BLOCK and 8 NOTEs. The changes, all made before any run:

- **BLOCK 1: a Mod cell where the two BC routes disagree.** Both routes run the same app on the same server, so such a
  difference comes from the route, not from the runtime.
  - A Mod cell is compared with al-runner only where route A equals route B, or by route B under the fallback above.
  - A Mod cell whose A and B answers differ moves to the runner-dependent bucket. It is recorded and not filed.
- **NOTE 2: the Perm cells have no control for a false answer.** The tally says what they show: the answer for this
  server's user with `TestPermissions = Disabled`. It never says "covered".
  - `TestPermissions` is set for the whole family, so a contrast cell under `Restrictive` would need a second family.
    It is not added.
- **NOTE 3: `Mod.CurDependencies`.** The cell now calls `Get` only when the count is above 0, so a runtime that reports
  no dependencies still answers its count.
- **NOTE 4: `Mod.UnknownIdStatement` and `Mod.NullGuid`.** If BC raises an error where al-runner answers, or the other
  way round, that difference can be filed. The rule that error text in the server's language is never filed applies
  only to the wording, never to whether an error was raised.
- **NOTE 5: `Env.ClientType`.** It formats an option value with format 9. A difference there is recorded together with
  `Env.ClientTypeIn`, which does not use Format. The client type is read from `ClientTypeIn`.
- **NOTE 6: the test for the app's own Name and Id.** It now looks anywhere in the answer, except where the module is
  compared with itself (`= MI.Name`, `GetModuleInfo(MI.Id, …)`, `IsNullGuid(MI.Id)`, `MI.Name.EndsWith(`).
- **NOTE 7 (census): kept as a known limit.** A query column or test page control named like one of its type's methods
  is typed as that method. Skipping TestPage receivers would instead lose every real `TP.Filter.SetFilter(...)`, which
  is common. The limit is marked in the code.
- **NOTE 8 (census): filed as R1337.** These two gaps existed before PR-655:
  - the Record fallback in an unqualified lookup is not limited to tables and pages;
  - in an extension object, a procedure of the base object is not resolved.
- **NOTE 9 (census): `X.M` without parentheses is not itself keyed.** In `Resp.Content.ReadAs(T)`, `Content` is not
  counted, which is the safe direction. Noted.
- **The app's hash** is re-pinned for NOTE 3. The cells are unchanged: 26.
