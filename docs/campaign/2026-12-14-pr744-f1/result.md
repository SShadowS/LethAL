# PR-744 step 2, f1 only: result

Run 2026-12-14, 03:02:04Z to 03:33:29Z. Pre-commitment: [precommit.md](precommit.md). Roadmap item: R1282. Evidence:
`/coord/handoff/PR-744/` (`f1/report.json`, `f1/expect.out`, `f1/trace.out`, `l1888-prediction.md`). PRIVATE DO data: counts and names
only here.

**Answer: on f1, al-runner's verdicts can be trusted under R1282's rule.** This says something about f1 (`CDOEMailTemplateManagement`,
1,703 mutants) and that rule. It says nothing about the rest of Document Output.

The run: LethAL c20411011, al-runner edge-c45721d7d, demo data on. It was complete, with no stop and no resume. Each of the 1,703 site
keys appears once, and all are joined with BC. No suspend, no heat stop (100 C at most).

## Against the pre-commitment

| | before | expected | now | |
|---|---|---|---|---|
| trusted verdicts | 520 | 1,050 to 1,150 | 1,090 | met |
| missed kills among the trusted | 0 | 0 | 0 | met |
| extra kills among the trusted | 0 | 0 | 0 | met |
| same verdict as BC, of 1,703 | 1,507 | 1,640 to 1,660 | 1,645 (96.6%) | met |
| of the 147 number-sequence kills, back | | at least 140 | **135** | **not met** |

**A verdict is trusted** unless al-runner says `error`, or a test that covers the mutant on BC's baseline is red at al-runner's baseline.

## The 12 of the 147 that did not come back
- All 12 are `error`: al-runner refused a test under that mutant, so nothing was scored. None is a wrong verdict.
- **7 of the 12 were `error` before this run too. That is a forecasting error of mine:** at most 140 could come back, so the bar asked
  for every one of them. The bar is not moved.
- The other 5 were scored before, without the kill, and are `error` now.

| refused under the mutant | mutants | upstream |
|---|---|---|
| a .NET error from ZipArchive | 3 | #10601, open |
| a RecordRef that is not open | 2 | #10647, open |
| an event subscriber bound by the id 2000000005 | 2 | #8470, open |
| a number sequence that an earlier test changed | 2 | #10628, open |
| an OutStream that was never created | 1 | #7760, open |
| an error inside `Report.SaveAs` | 1 | #8486, open |
| an HTTP request that no handler answers | 1 | a design choice (ADR-027) |

Over all 155 kills that were missed before, 136 are back and 19 are still missed. The 19 are the 12 above, 1 more `error` (line 1622,
#7760) and 6 survivors whose BC killer is still refused. No kill that al-runner had before was lost. One mutant that both sides called
survived (line 1621) is now `error`, for a number sequence.

## The 3 extra kills (al-runner killed, BC says survived): none is trusted, none is a fault
- **Lines 296 and 311:** BC did not run the killing test at its baseline, so it could not have seen the kill.
- **Line 1888, `negate-conditional`:** by the letter of the pre-commitment a false kill and a BLOCK, because the killing test is green on
  BC and covers the mutant. The cause is the session kind, which the pre-commitment should have named (R1239 had explained this mutant).
  It stayed a BLOCK until both halves were shown:
  - **Measured on al-runner, 2026-12-14:** the path reads the session kind once, as `GuiAllowed`. In a copy of the app only that word was
    made `false`. The mutant then survives. The killing test is still green at baseline and still covers it, the other three mutants in
    that run keep their verdicts, and the tests not run at baseline are the same 47.
  - **Measured on BC, earlier (R895):** LethAL's bcdev session is a web service, where `GuiAllowed` is false.
  - The direct check, `alRunnerV3.noClient`, could not be run: al-runner refuses these tests without a client (R1411).
  - **Ruled by the orchestrator, 2026-12-14:** the known session-kind class (R895), not a false kill.

## Time
31 minutes, against an estimate of 1.8 h: 1.4 s per covered mutant, where the old run took 4.6 s. The old run was on another build, with
more cores and other load, so this is not a measured speed-up.

## Next
The other scopes wait for #10628. Most of what is still refused there sits behind `NumberSequence.Range` (R1282, step 1).
