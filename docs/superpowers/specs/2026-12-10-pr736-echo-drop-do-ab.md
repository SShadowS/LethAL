# PR-736 pre-commitment: R1327 step 3, the echo drop proved on DO (scoped A/B, echoes kept vs dropped)

Lane preproc, 2026-12-10. Written and committed BEFORE any arm runs. Coord PR-736; step 1 (read only) was sent to the
orchestrator before this.

## The question
On `current` (edge-0419267d4), whose `.gated` reads `matches` for `echo-drop-leg`, `echo-drop:sidecar` and
`echo-drop:sidecar+stop`, does a DO session that drops its group echoes:
- keep every mutant's verdict and killing test (the safety claim R1327 rests on), and
- send fewer entries (the saving), priced by entries and by the run's `instructions:u`, not by wall time?

## Step 1 (read only, 2026-12-10, master 668f662a3): the drop is live for DO's shape
- `echoDropOffReason` on current's `.gated` (computed by the code's own function): none, so the session may drop.
- DO's configs set no `alRunnerV3.dotnetSidecar`, so `status()` passes the pinned build's own
  `dotnet-sidecar/AlDotNetSidecar.dll` (sha256 257b3324..., equal to `.gated`'s `echoDropSidecarSha`) with
  `--dotnet-sidecar`: the measured "sidecar" set, not the embedded helper (R1351).
- DO passes `assemblyProbingPaths: ["/coord/cache/bc28-service-windows"]`, the record's list in the same order; its
  `assemblyFingerprint` hash (fede5167...) equals the record's.
- DO sets no stop groups, so only `echo-drop:sidecar` is needed. The record's depth cap is 600 requests per daemon;
  PR-717's full DO runs averaged about 45 requests per daemon.
- **Measured, not only read (the orchestrator's check):** `/coord/handoff/hunt-2026-12-08/m13065-v3` ran DO on the
  same pinned build folder with the same config shape (`dotnetSidecar` unset, the same `assemblyProbingPaths`,
  `ciSessionKind: "client"`). Its end notice reads "echo drop on for sidecar, sidecar+stop, for the first 600 requests
  of a daemon", with every one of its 65 live requests dropped under the sidecar set (`sidecar 65`) and 0 group echoes
  sent. Its scope was other DO files (Email templates, Queue); the sidecar set is decided per session by the config,
  not by the files. The MergeFields scope sends mutant requests: PR-644's arm T5 sent 64 prefetch and 906 live.

## What the build adds (PR-736, no behaviour change)
- Counters `groupsSent` and `groupRequests`, counted where `echoesSent` is (every request but the warm-up), so groups per
  request is reported on both arms (PR-679 S4: a no-echo request is still sized as if it carried its echoes).
- The serve-entries end notice prints them and `echoKeptDepth` (counted before, never printed).

## The arms
- **E** (echoes kept): `alRunnerV3.echoDrop: "off"`. **D** (echoes dropped): `alRunnerV3.echoDrop: "auto"` (the
  default, written explicitly).
- Order: **E1, D1, E2, D2**, one at a time, each through `scripts/heavy-slot.sh --wait` (the heat wait applies).
- The SAME everything else:
  - LethAL: PR-736's head, in one detached worktree, clean.
  - al-runner: the build FOLDER, pinned by path, not `current` (the daily update can move `current` between arms):
    `/work/tools/al-runner-v3/edge-0419267d4-0419267d4/al-runner`, sha256
    `1cce39e519733565233c4f223b2eaee1e09c1c534429c3aecf8c58134f254025`, version line
    `al-runner 3.0.0-alpha.17+edge.20261209 (0419267d4)`, checked before and after each arm.
  - Config: PR-717's DO arm shape (`assemblyProbingPaths` as above, `ciSessionKind: "client"`, no `dotnetSidecar`),
    with only `alRunnerV3.path` (the pinned folder), `alRunnerV3.cacheDir` (per arm, fresh) and `alRunnerV3.echoDrop`
    set. The two arms' configs differ in `echoDrop` and `cacheDir` only (checked by `jq` diff before each arm).
  - Scope: PR-644's scoped A/B on a partner project, the same three files (826 mutants there, about 30 min of mutants phase per arm):
    `--only src/Features/MergeFields/CDOMergeTableField.Table.al`,
    `--only src/Features/MergeFields/CDOMergeTableTopBottom.Table.al`,
    `--only src/Features/MergeFields/CDOTableFieldArrayMgt.Codeunit.al`.
    Why not PR-715's: its A/B stops at `baseline-batch-finished`, which sends no mutant request, so it never drops.
  - Run flags: PR-644's (`--ci-session-kind client --allow-large-run --workers 4 --profile slim`, fresh `--db`,
    `--out`, `--progress-out`), and the triage step before it, as PR-644's arm ran it.
  - Environment: every `LETHAL_*` variable unset except `LETHAL_ALC_DIR` and `LETHAL_COORD_ROOT`.
- **instructions:u.** The run command (not the triage) is wrapped whole in
  `perf stat -e instructions:u -x, -o <arm>/perf.csv --`, which follows every child (the daemons, alc). This CPU
  reports two counters (`cpu_atom/instructions/u`, `cpu_core/instructions/u`); the arm's figure is their sum.
  **One perf at a time:** an arm starts only when no other `perf` process runs (`pgrep -x perf` empty); the arms
  themselves never overlap.

## PASS (all of these, per pair and over both pairs)
1. **Per-mutant equality, D vs E, on the full site key** (file, line, operator, startIndex, endIndex, astHash; PR-644's
   `ab-equal.sh` method, from each arm's report and store): the same mutant set, and equal `verdict` and
   `killing_test` for every mutant. **Any difference is a BLOCK**, by mutant name, investigated before anything else; a
   re-run never replaces a differing arm. `covering_tests` differences are reported (they are not the drop's claim).
2. **The drop happened, and only on D.**
   - D: `echoDropsSidecar` > 0, and `echoKeptSidecar` = 0 (the passed-sidecar premise of step 1 holds on DO).
   - E: `echoDropsSidecar` = 0, and its status line names `"alRunnerV3.echoDrop" is "off"`.
   - Either failing: the arm is VOID (the premise or the knob did not hold), not scored, and reported.
3. **Fewer entries on D**, in each pair: `entriesSent(D) < entriesSent(E)`.
   - Prediction: the drop removes one echo entry per group, so
     `entriesSent(E) - entriesSent(D) ≈ echoesSent(E) - echoesSent(D)`, less the entries of the no-echo answers
     re-sent with their echoes (`echoFallbacks*`). Reported with the difference from the prediction.

## Reported (not PASS criteria)
- **The saving, primary:** `(entriesSent(E) - entriesSent(D)) / entriesSent(E)` per pair, and the same per mutant
  request, from each arm's end notice. **Prior:** 4-12%, R1327's estimate of the echoes' share of DO's mutants phase
  (PR-640). Judged against it: inside is as expected; below 4% or above 12% is reported with its cause (for example a
  scope whose groups carry more or fewer codeunit entries than DO's average), not scored as a failure.
- **instructions:u:** `D / E` per pair (both counters summed). Expected below 1. Reported with the arms' mutant-phase
  request counts, since the baseline (equal work on both arms) is inside each figure.
- **Groups per request** (`groupsSent / groupRequests`) on both arms (PR-679 S4). Expected about equal (sizing is
  unchanged); a lower D figure would be the S4 cost showing.
- `echoKeptDepth`, `echoKeptKeptRefusal`, `echoFallbacksCut/Batch/Kept`, `resourcesHashMismatches`,
  `hashlessNotRun` on D; daemons and requests on both arms.
- Wall time of each arm's mutants phase, for the record only: no quiet window was asked for, and nothing is scored on
  it.

## VOID (not scored; re-run that arm after fixing the cause)
- A suspend in `/coord/host/sleep.jsonl` overlapping an arm.
- A wrong version line or binary sha (before or after), a config diff beyond `echoDrop` and `cacheDir`, a `LETHAL_*`
  variable set, a dirty worktree.
- The run exits other than normally, or the arm's mutant count differs from its pair's.
- Rule 2 above failing.
- **A warmup-disagrees stop** (amendment 1, 2026-12-10, before any arm): the session stops with
  `al-runner-v3-entries-warmup-disagrees`. Measured by lethal-bugs on this build (0419267d4) for DO runs that reach
  codeunit 68874 (a `TableSeq5065` number sequence); a71594324 does not stop. The build stays 0419267d4, the only one
  whose record carries the echo-drop keys. The MergeFields scope DOES reach 68874: in PR-644's arm T5, 125 of its
  mutants-phase requests carried codeunit 68874 entries (`serve-request-sized` events after the mutants
  `phase-entered`), and the 2026-12-08 run on this build stopped there. So before the arms run, the scope is replaced by
  one that reaches no 68874 entry in its mutants phase (named in amendment 2, with its evidence), or the A/B waits for a
  build that does not stop.

## Amendment 2 (2026-12-10, before any arm): the scope, replacing MergeFields
Today's daily update left `current` at 0419267d4 (edge 529ff818c failed leg C), so the build stays and the scope moves.
- **The scope** (replaces the three `--only` lines under "The arms"; every other flag is unchanged, `--profile slim`
  included):
  `--only src/Features/MergeFields/CDOTableFieldArrayMgt.Codeunit.al`,
  `--only src/Features/HandledState/CDOHandledFieldsManagement.Codeunit.al`,
  `--only src/Foundation/CDOStringFunctions.Codeunit.al`.
  In PR-717's full partner-project run T1: 329 + 245 + 143 = 717 mutants, 223 + 170 + 107 = 500 killed.
- **How it was chosen:** per-mutant `coveringTests` in T1's report. A run pulls a test codeunit into its baseline
  through its files' covering tests. None of these three files' mutants is covered by a test of
  `CDO Aut Stat Bal Check Tests` (codeunit 68874). Cross-check: the 2026-12-08 run that stopped on this build had four
  files; three had 0 such mutants and `CDODocumentTemplateLine.Table.al` had 104. Among DO files with 0, these three
  have the most kills, and together they are close to MergeFields' size.
- **Coverage is a prediction; the proof is a run.** Before the arms get a go: smoke E on this FULL three-file scope
  (`--profile slim`, no triage) completes with no stop, and smoke D on the same scope completes with
  `echoDropsSidecar` > 0 in its end notice. Either failing: report, no arms.
- **The prior is loose here.** The 4-12% came from DO's whole mutants phase, not from these files, so the measured saving
  is judged against it loosely: a figure outside it is reported with its cause and is not a finding on its own.
- The per-pair mutant count is this scope's, not PR-644's 826; "the arm's mutant count differs from its pair's" (VOID)
  is unchanged.

## After
- PASS: result.md with the per-pair table, and the scaled full-DO run filed as the next roadmap item.
- BLOCK: stop, report the differing mutants by name, keep every artefact.
