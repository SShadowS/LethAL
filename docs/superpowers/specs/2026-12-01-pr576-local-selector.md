# PR-576 (R1255): the mutation selector as a LOCAL of each guarded routine, not an object global — design and pre-commitment

_2026-12-22: partner names reworded in this file; names and object ids only, no figure or rule changed._

lethal-code, 2026-12-01. Coord task PR-576, from the orchestrator. Related: [[R1255]], [[R246]] (reach latches as
locals), [[R470]] (the reportextension selector name), [[R303]], [[R316]] (#if-split var sections), upstream #9657.
r2 after the spec-adversary review (Opus, 2026-12-01): two BLOCKs and three SHOULDs, all taken (see "Review r1" at the
end); no false-kill path found.

## The problem (R1255), re-measured on `current`
- Every instrumented object carries a global `MutationSelector: Codeunit "Mutation Selector"`, and `Mutation Selector`
  is `SingleInstance` (`packages/schemata/src/selector.ts`). al-runner refuses `ClearAll` on an owner whose global
  codeunit store is shared with another holder when the store holds a global kind the corpus has not pinned, and a
  SingleInstance codeunit is one (upstream #9657, open). An instrumented store always holds one: our selector. So tests
  that pass uninstrumented are refused under LethAL. A partner project (c7, PR-546): 6 tests refused at baseline, 3 kills became errors.
- **Re-measured on edge-a71594324 (`current`, gated 2026-12-01)** with PR-508's invented probe
  (`/coord/handoff/PR-576/probe/result-edge-a71594324.txt`):
  - the store holding a SingleInstance codeunit GLOBAL: all 3 tests refused ("ClearAll of a global codeunit variable
    whose instance another variable shares, in a shape the corpus does not pin"), as on main-652f16918;
  - the same probe with the store reaching the SingleInstance codeunit through a LOCAL in each procedure
    (`probe/probe-local/`): no refusal; ClearAll resets the shared store in place (both holders read 0, a later write
    through one is seen by the other) and the SingleInstance counter keeps its value (1). That is what BC 28.4 did on
    bc1 for the global shape (PR-508's BC probe). So the local shape removes the refusal and matches BC.

## The design
1. **No object global, and no line moves.** `injectSelectorVarIntoObject` keeps its splice point and the exact number
   of newlines it inserts today (1 after an existing object var section, 3 before a codeunit's first member, 3
   trailing), but inserts no declaration text on those lines (review BLOCK 2). So every line of the instrumented output
   stays where it is today, the routine-level insertions (item 2) add no newline, and no line pin moves: not the
   layout witnesses, not `reachLine` (object-relative), not the wrapped legs' spans.
   - **Exception (review BLOCK 1): an object with a guarded routine whose latch placement is refused** (the four
     `reachLatchRefusedOwner` shapes: R313 unparsed var section, R316 preamble with no arm ends, R303 split var with no
     anchor, R877 `preproc_split_trigger_preamble`) keeps today's object-level global, declared exactly as today, and
     every routine of THAT object calls it (no locals there). Those members stay instrumented and scored as today; only
     that object keeps al-runner's ClearAll refusal. Measured population: 0 on a partner project (c7: no `reach-latch-refused`
     warning) and 0 on every gate fixture (every leg pins its warning set and none holds the code).
2. **One local per guarded routine.** Every procedure or trigger that holds a guard (an `Active(...)` call) or a reach
   marker (`Reached(...)`) declares `<name>: Codeunit "Mutation Selector"` as a LOCAL, once. The placement is R246's
   reach-latch placement, generalised from statement-grain members to every guarded routine (`injectReachLatches`):
   - appended to an existing `var` section (after its last declaration, R303's anchor rule);
   - or a new ` var ...;` right before `begin` (after any comment);
   - R303's `#if`-split var section: one unconditional `var` on the header line, every arm's `var` keyword blanked;
   - R316's split-header preamble: once per arm, after each arm's header end.
   When a routine needs both a latch and the selector, both go in the one insertion. **No newline is inserted**, so no
   LINE of the instrumented output moves (offsets and columns do), exactly as for the latches today.
   **Every selector insertion is planned with the latch entries, ahead of the closers and chains** (review SHOULD 1):
   a declaration directly before `begin` is a zero-width insertion at `begin.startIndex`, where a chain rooted at the
   body block also starts, and the printer resolves ties by map order. Planned after the chains (where the object-level
   call sits today), it would print after the chain opener and not compile.
3. **The name.** Like `latchNameFor`: `MutationSelector`, suffixed `2`, `3`, ... until it is none of the identifiers the
   routine can see (every identifier of the enclosing object except other routines' locals, compared
   case-insensitively and without quotes). In a reportextension the base report's globals are not in the file, so the
   reportextension keeps R470's per-object base, `MutationSelector<object id>`, then the same suffix rule, so a local can
   never coincide with a global of the base report or a sibling extension that an earlier LethAL build declared.
4. **The guards and markers** call the routine's own name: the dispatch emitter's `selector` argument is per routine
   (it is per object today).
5. **Refusals by name:** a guard or marker with no enclosing procedure or trigger body is a `FileRefusedError` with its
   own `site`, never a compile error (PR-520's parse: no such guarded line on sandbox-app, sandbox-data or the partner project). The
   latch-refused shapes are NOT refused: item 1's exception keeps them on the global. The owner walk recognises
   `preproc_split_trigger_preamble` before it can walk past it to the object.
6. **Unchanged:** `selector.ts`'s emitters keep the identical procedure set: `emitResourceSelector` (al-runner's,
   `SingleInstance`, holding `Loaded` and `ActiveId`), `emitMutationSelector` (BC's, NOT SingleInstance, stateless) and
   `emitStaticSelector` (review SHOULD 2). On al-runner every local reaches the one SingleInstance instance, so the one
   read per instance lifetime is unchanged (the probe read a counter through a different local than the one that
   bumped it). On BC a local means a new stateless selector instance per routine call instead of one per object
   instance: same answers. `CARRIER_KINDS` and `canCarryMutationSelectorVar` keep deciding which objects are
   instrumented at all (not widened); their docs change from "carries the global" to "carries guarded routines".
   `wrap.ts`, `lift.ts` and `duplicate.ts` (no caller in `compile.ts`) are left alone.

## Cost
- **Declarations** (PR-520's sizing, `/coord/handoff/PR-520/r1255-sizing/counts.md`): sandbox-app 2 globals -> 5 locals;
  sandbox-data 30 -> 103; a partner project 469 -> 5,355 (11.4x).
- **Per call:** a local `Codeunit` variable of a SingleInstance codeunit binds to the one instance on first use in the
  call. To be measured in the build, not assumed: the v3 gate's per-leg timings against the early run, and one
  instruction count of a guarded routine on al-runner (`perf stat -e instructions:u` of the daemon, mantra "price by
  instructions"). BC: one bind per routine call; the BC gates' timings show any gross change.

## What moves (pre-committed)
- **Emitted text, every golden:** the schemata compile snapshot and the compile, project, preproc-instrumentation,
  dispatch and latch tests that pin the declaration or its position; the instrumented-output golden; the r383 real-frame
  fixture; `probe-fixture-hashes`; `census-fixture-mutants`. Each moved golden is re-recorded deliberately
  (`bun test --update-snapshots <file>`), its diff reviewed: only the selector declaration moves from object level to
  routine level, and the guards' selector name where a suffix applies.
- **Lines: none move** (item 1 keeps the object-level newlines). So `layout-fixture.test.ts`'s witnesses, the
  `reachLine` pins (`fixture-emission.test.ts`, the resume snapshot), the v3 layout leg, `itest:bcdev-wrapped`
  (`LayoutBeta`, `Twice`) and fenced coverage's line mapping are predicted unchanged. A moved line in any of them is a
  BLOCK.
- **Also moves (review SHOULD 3):** `al-runner-v3-testapp-cache.ts`'s `withoutSelectorGlobals` stays (item 1's exception
  objects still hold a global) but its input text changes, so its cache key changes: one cache miss per session after
  the change, safe. The doc comments in `report.ts`, `orchestrator.ts`, `census-fixture-mutants.ts` and
  `probe-fixture-hashes.ts` that describe "the injected var" are updated.
- **Gate figures: none move.** No verdict, killing test, note set or warning set changes on any leg of `itest:bcdev`,
  `itest:tables`, `itest:hang` or the full v3 gate. `compile:fixtures` compiles clean. Any move is a BLOCK, never a
  re-record.
- **The partner project, after the build** (pinned current, PR-546's scope for the affected Rest Client tests): the 6 baseline refusals
  pass and the 3 kills are kills again. Not a gate; recorded in R1255.

## Tests (red each way)
- a guarded procedure with no var section gets ` var <sel>: Codeunit "Mutation Selector";` before `begin`, on the same
  line; one with a var section gets it appended; no object-level declaration remains;
- a routine needing a latch and the selector gets both in one insertion; two guards in one routine declare it once;
- the name skips an identifier already visible (a global, a parameter, a local, a field), and a reportextension uses
  `MutationSelector<id>`;
- `#if`-split var sections and split-header preambles get the R303/R316 placement;
- an object with a latch-refused routine (each of the four shapes, R877 included) keeps the object global and declares
  no local; its members stay instrumented;
- a routine with no latch whose body block roots a chain: the declaration prints before the chain opener (SHOULD 1);
- **no line moves:** on every fixture, the new instrumented output has the same number of lines as today's, and line by
  line differs only on lines that held today's object-level declaration (now blank) or a guarded routine's header, var
  or `begin` line (review BLOCK 2's replacement for the line-count test, which cannot pass where chains add lines);
- the emitted AL compiles (`compile:fixtures`) and the three selector emitters still expose the identical procedure set.

## Review r1 (spec-adversary, Opus, 2026-12-01) — what changed
- BLOCK 1 (latch-refused members would be refused or not compile): item 1's exception; population measured 0.
- BLOCK 2 (removing the global moves later lines by 1 or 3): item 1 keeps the newlines; the line test replaced.
- SHOULD 1 (insertion order): item 2's last paragraph. SHOULD 2 (which selector is SingleInstance): item 6.
  SHOULD 3 (forgotten moves): "Also moves".
- NITs: `wrap.ts`/`lift.ts`/`duplicate.ts` left alone; the cost measurement stays as planned; R470's reportextension
  name kept for continuity.
