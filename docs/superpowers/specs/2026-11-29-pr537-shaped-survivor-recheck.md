# PR-537 pre-commitment (R1269 (b)): a shaped-survivor recheck under isolation `method` for al-runner-v3 `auto`

Coord PR-537 (lethal-code, 2026-11-29). The shape is the orchestrator's ruling of 2026-11-29 on lethal-preproc's PR-534
interim (`/coord/handoff/PR-534/`). Written before any code.

## The defect (R1269, measured by PR-534)
- v3 `auto` (R896) chooses `method` only for a codeunit with a RED baseline row that `method` passes strictly more of. A
  codeunit whose baseline passes under both modes stays on `test`: one codeunit run per call, globals kept.
- In a codeunit with once-per-codeunit setup, the setup runs only in the first test. A later test that would kill a
  mutant in the setup never re-runs it under the mutant, so the mutant SURVIVES on v3.
- BC's path (each method alone, everything rolled back) re-runs the setup per test and KILLS it.
- **Measured** on the invented Initialize pair (`/coord/handoff/PR-534/pair/`, 4 mutants):
  - v3 `test`: 4 survived. v3 `auto`: 4 survived.
  - v3 `method`: 4 killed. BC: 4 killed.
- **Exposure** (PR-534's census by parse): Microsoft 1,371 of 1,955 test codeunits; DO 24 of 122; DC 53 of 120.

## The change
1. **Shape, at generate time.** Parse the test app and mark each test codeunit of the R1269 shape. The rules are
   PR-534's `census.ts`, ported unchanged into a runner module, with its self-check cases as unit tests:
   - **Class A (an Initialize guard):** a Boolean global G, with one procedure holding both a guard test (`if G then
     exit`, directly or first in a `begin..end`; or `if not G`) and `G := true`.
   - **Class B:** a global that is neither a Label nor a Codeunit, written in one procedure and read in another.
     Triggers count as procedures. A procedure whose parameters or locals shadow the name is skipped for it. A write is
     an assignment, a receiver of a write method, an argument to `Clear` or `Evaluate`, or a `var` argument to a
     same-codeunit procedure.
   - **Shaped = A or B.** A file that does not parse cleanly is not shaped (it is listed in the report by name, never
     guessed).
2. **The recheck's own baseline, under `method`.** After the main pass, the targets' shaped codeunits run under
   `method`, every test of each (not only the covering ones: under `method` a later test that covered nothing under
   `test` can cover the setup). That baseline's per-test coverage is the recheck's covering map.
   - This reuses PR-144's nested-session runner (`RecheckRunner`: a nested session on a `method`-isolation backend,
     fresh daemons, the pinned config, its own baseline and mutant phase), with its own budget.
3. **Survivor-only recheck.**
   - **Targets:** every `survived` row whose main-pass covering tests include a test of a shaped codeunit.
   - Each is re-run in the nested session against that coverage.
   - A nested `killed` replaces `survived`, marked as from this recheck. Any other nested outcome leaves `survived`
     unchanged: a pass, an error or a refusal never makes a kill, and never turns a survivor into an error.
   - **The "either mode" case:** a survivor covered by a shaped codeunit only under `method`, not under `test`, cannot
     occur. The first test under `test` runs the setup, so the codeunit covers it. This is stated, not built for.
   - **Marked:** a new optional `SessionReport` field, following CLAUDE.md's ripple list. Per rechecked mutant: the
     verdict before and after, the killer. Per run: shaped codeunits, targets, kills, the nested baseline tests and
     the wall time. The banner names the kills.
   - Like PR-144, the recovered row is a report row, never a stored verdict, so `--resume` re-derives it.
4. **When it runs.**
   - **On by default for v3 `auto`:** a false survivor is a wrong result.
   - An explicit `"isolation": "test"` or `"method"` in the config skips it, and the report says so. `method` has no
     such gap.
   - Never on bcdev: its path is per-method already.
   - Never on a quarantined or stopped session, as PR-144.

## Predictions (each pre-committed)
- **The Initialize pair** (`/coord/handoff/PR-534/pair/`, v3 `auto`): the main pass gives 4 survived. The recheck targets
  the 4, and all 4 become killed, marked. The 4 killers equal the `method` run's.
- **DO file 5** (`CDOMailManagement`, 135 mutants; PR-534's `f5-test` against `f5-method`, sized by `size.ts`):
  - 0 survivors with a shaped covering codeunit, so 0 targets and 0 change.
  - The recheck does not start (no nested session), so it adds no time.
- **DO file 1** (`CDOEMailTemplateManagement`, 1,703 mutants): the predicted kill count follows from PR-534's final
  figures by amendment, before any DO run of this build.
- **Cost per run:**
  - the nested session's start (generate, deploy) once, only when there are targets;
  - plus the shaped codeunits' tests under `method` (DO: about 1.77 s per test, from file 5's `method` baseline of
    1,180.9 s for 667 tests);
  - plus about 3 s per target (PR-534's estimate).
  - Measured and reported per run, never pre-claimed as a total.
- **Gates:**
  - **itest:alrunner-v3:** 0 verdict moves. The repo's fixtures hold 2 shaped test codeunits (both class B: `Recheck B
    Tests` in sandbox-recheck-tests, `Tailcut Tests` in sandbox-tailcut-tests, by PR-534's rules;
    `/coord/handoff/PR-537/census/`). Their legs, RC and TC, set `"isolation": "test"` explicitly, so the recheck is
    skipped and reported as skipped. Every other leg's fixtures hold none, so the recheck has no targets.
  - **No BC gate moves:** the change is v3-only, and bcdev already runs each method alone. A BC gate that could move is
    named here if the build finds one: none is expected.

## Red tests (one per direction)
- A shaped survivor that the nested `method` run kills becomes `killed`, marked.
- An unshaped survivor is never a target.
- A nested pass (or error, or refusal) leaves `survived`.
- An explicit `test` or `method` skips the recheck and says so.
- Each of the parser's self-check cases (A, A via `if not`, B only, neither, the OnRun case, a var-argument write with a
  shadowing local).

## Checks
VERIFY, the v3 gate (itest:alrunner-v3), CI on the final head. selectLegs names any others.
