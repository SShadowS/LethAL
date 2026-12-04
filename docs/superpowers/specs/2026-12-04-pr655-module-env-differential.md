# PR-655: the census's chained returns, then NavApp module info, permissions and the session as a generated BC differential, pre-commitment r1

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

**Effect on DO (c8):** the calls keyed `(chain).X` drop from 39 to 21. The 21 that remain are fields of tables the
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
