# PR-652: notifications, ErrorInfo actions and IsInWriteTransaction as a generated BC differential, pre-commitment r1

_2026-12-22: partner names reworded in this file; names and object ids only, no figure or rule changed._

lethal-bugs, 2026-12-04. Written before any run of the family. Method: PR-610's and PR-637's
(`scripts/refusal-family.ts`): invented AL (prefix `NW`), one test codeunit per cell, each answering through
`Error('V:[...]')`. An Opus review comes before the BC run.

## Why this group
`census-builtin-use.ts` ranks the AL built-ins DO calls that no family calls, weighted by the c8 tests that reach each
call. Branch `lethal/pr-652` first fixes how it keys a call: by the receiver's resolved TYPE, not its spelling.
- A field of a project table takes the field's type. A call's result takes its return type from the catalog. A type
  name used statically types its chain.
- Unqualified static Database and Text calls (`Commit()`, `CopyStr(...)`) now key like their qualified form. Before
  the fix they were not counted at all.
- On a partner project, 10,218 keyed calls became 11,200.
- Blob field streams, which the old keying ranked first, are already covered by io-streams.

The top group that does not depend on the server (union of c8 tests that reach a call):
- `Database.IsInWriteTransaction`: 38 tests. It was hidden before the fix.
- Notification `AddAction`, `SetData`, `Scope`, `Recall`, with ErrorInfo `AddAction` and `Callstack`: 35 tests.
- Together: 59.

Left out because the answer depends on the server or on the runner: `Today`, `TaskScheduler.CanCreateTask`,
`Read/WritePermission`, `CurrentClientType`, `NavApp` module info, `UserId`, `Http*`.

## Family `notices-write-tx`: 60 cells (BC-check number 53)
| group | cells | what |
|---|---|---|
| Ntf | 15 | a Notification with no Send: Id (default, set), SetData/GetData/HasData (missing, overwrite, name case, empty name, a 3000-character value), copy semantics, Clear, the Message default, Scope (default, Local, Global) |
| Act | 5 | `Notification.AddAction`: valid, with a tooltip, an unknown method, codeunit 0, an empty caption. The answer is whether it raised. |
| Send | 10 | Recall (unsent, unsent with an Id, after Send, after two Sends); what a SendNotificationHandler sees (data, scope, the Id); whether Send assigns an Id; GlobalScope; whether a handler's SetData flows back; Send with an action |
| Err | 5 | `ErrorInfo.AddAction`, then `Error(EI)` under asserterror: the last error text, with a valid action, an unknown method, codeunit 0, two actions, and an action on a copy |
| Stack | 4 | `ErrorInfo.Callstack`: fresh, after Create, and on a collected error. The two collected cells answer only "empty or not", whether it names the procedure, and the count and message of the collected errors. They never answer the stack text, which is runner rendering. |
| Wtx | 21 | `IsInWriteTransaction` after: an Insert (unqualified and `Database.`), a read, a Get that misses, a temporary Insert, LockTable with and without a read, an UpdLock read, a Commit alone, Insert then Commit, Insert, Commit, Insert, a rollback, a rollback then an Insert, DeleteAll and ModifyAll on an empty fresh-key filter, a RecordRef Insert (real and temporary), Insert then SelectLatestVersion; inside a TryFunction that inserts; inside a failing Codeunit.Run target that inserts; and at the start of the test (`Wtx.AtStart`) |

- **Every Wtx cell except AtStart puts in place the state it asks about.** AtStart reads the state the runner leaves,
  so it is runner-dependent by design.
- **No cell deletes in order to clean up**, because a delete is a write. Every real row is keyed by a fresh Guid; a test
  pins this.
- **AddAction's target** is a support codeunit, `NW Actions`, with `OnNote(Notification)` and `OnErr(ErrorInfo)`.
- `alc` compiles the app with 0 errors. It gives the expected warnings on the unknown-method, codeunit-0 and GlobalScope
  cells (AL0821, AL0820, AL0667).

## Runs, and which runner (the orchestrator's condition)
The partner project's test codeunits set `TestPermissions = Disabled`, which forces codeunit isolation. None of them sets
`RequiredTestIsolation`. LethAL runs each DO test method as its own `Codeunit.Run` under the stock runner
(`LC Run Many`). The family uses the same `TestPermissions = Disabled`.

1. **al-runner `current`** (main-10dd50ecb): `refusal-family.ts --family notices-write-tx`.
2. **BC 28.4 on one leased gate server**, run two ways:
   - **A, LethAL's own route**: the family app as the tests app of a `lethal run --backend bcdev` against a stub
     target (PR-649's route). That is the stock runner, one method per `Codeunit.Run`, as DO's tests run. A's answers
     are the BC answers that count.
   - **B, `bcdev_test_run`**: the dev endpoint's test run, as every earlier family was measured.

   A cell whose A and B answers differ is **runner-dependent**. It goes into its own bucket. It is never filed and
   never counted as a difference. Cells that PR-531's `pathCells` lists (39 here: every Notification cell, Commit and
   SelectLatestVersion, a used Codeunit.Run result, and the Err cells) are where to look first.

## Expected results, and what is filed
- **No count is predicted.**
- **Filed upstream**, under the standing yes (bug issues only, one shape, an invented repro, a duplicate search first,
  kraken told): one issue per class where al-runner differs from BC route A in a way an AL test can observe, and no
  open issue covers it.
- **Not filed:**
  - runner-dependent cells;
  - Linux-BC culture answers (R1210);
  - error text in the server's language;
  - Callstack rendering;
  - a pair of refusals.
- A new roadmap item holds the tally.

## Proof
- Family tests:
  - its place and BC-check id;
  - 60 distinct cells, counted by group;
  - every Wtx cell sets its state up first, except AtStart;
  - a fresh Guid key, no Delete, and DeleteAll or ModifyAll only under a fresh-key filter.
- The `pathCells` pin.
- Red checks on each new test.
- The census tests, with a red check on each keying step.
- `alc`: 0 errors.
- The Opus review before BC, then VERIFY, then CI.

## Amendment 1 (2026-12-04, after the Opus review; before any BC run): 67 cells
The review found two BLOCKs. Both are fixed on branch `lethal/pr-652` (e2618f442).

1. **Recall is UI on BC.** BC's test framework treats Recall like Send, so an unhandled Recall measures the handler
   rule, not Recall's value.
   - `Send.RecallUnsent`, `Send.RecallUnsentId` and `Send.SendThenRecall` stay unhandled, as controls of that rule.
   - Each has a twin that binds a `RecallNotificationHandler`: `RecallUnsentHandled`, `RecallUnsentIdHandled`,
     `SendThenRecallHandled`. `TwiceRecall` now binds one too.
   - Each handler marks G. It returns the value Recall would not otherwise be expected to give: true when unsent,
     false after a Send. That way the answer shows whose value Recall returned.
   - A test pins that only the three controls go without a handler.
2. **The runner-dependent bucket is pre-committed by name.** It no longer rests only on routes A and B differing,
   because route B's runner and isolation are not known in advance.
   - The nine cells: `Wtx.AtStart`, `AfterCommitOnly`, `AfterInsertCommit`, `AfterCommitInsert`, `AfterRollback`,
     `AfterRollbackInsert`, `AfterInsertSelectLatest`, `InCodeunitRun`, `InCodeunitRunOk`.
   - They are listed in `NW_RUNNER_DEPENDENT`, and a test pins the list.
   - These nine are never filed, whatever BC's two routes answer.
   - A cell outside the list whose route A and route B answers differ joins the bucket too.
   - The result records route B's runner, if `bcdev_test_run` reports one. An isolation-disabled leg (runner 130451)
     is not run: `bcdev_test_run` does not let the caller choose the runner.

**SHOULDs taken:**
- `Wtx.InCodeunitRunOk`: a target that succeeds, with the return value used.
- `Wtx.AfterRead`, `AfterLockTableRead` and `AfterUpdLockRead` now answer whether `FindFirst` found a row.
- The collected stack is checked for a unique procedure name (`NwCollProc`).
- Handlers leave a mark in G.
- `Send.HandlerSeesScope` answers the ordinal, not the caption.
- The BC-check app was re-emitted and re-compiled: `alc` gives 0 errors, with the same six expected warnings.

**Cheap cells added:**
- `Send.SendReturnTrue` and `Send.SendReturnFalse`: `Ok := N.Send()` under a handler that returns true or false.
- `Err.NavigationAction`: `ErrorInfo.AddNavigationAction`.

**Pre-committed outcomes:**
- `Wtx.InTryFunction`: BC's answer is decided by the server's `DisableWriteInsideTryFunctions` setting. A refusal on
  both sides is a refusal pair and is not filed.
- `Send.GlobalScope` may be refused by BC at run time (alc's AL0667 says GlobalScope is not supported). If it is, a
  V-versus-error answer there is a real difference.

**Counts:**
- Groups: Ntf 15, Act 5, Send 15, Err 6, Stack 4, Wtx 22.
- The `pathCells` pin is now 45 cells (`0db2c574c3a8`).
- al-runner `current` (main-10dd50ecb) answered all 67, with no refusal:
  `/coord/handoff/PR-652/v3.out.txt`.
