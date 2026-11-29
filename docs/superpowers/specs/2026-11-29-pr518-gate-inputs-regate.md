# PR-518 (R1258): re-gate `current` when the gate's own inputs moved since `.gated`

Pre-commitment, 2026-11-29, lane preproc. Design principles used (`/coord/owner/design-mantra.md`): 3 (fix the root cause),
5 (unknown is not no), 13 and 14 (right-sized, reuse the existing path), 9 (commit to the result first).

## The cause
`scripts/al-runner-v3-update.ts` judges a candidate at `.gated`'s `lethalCommit`. Its stale check, `missingLegsOf`,
sends the script into the existing re-gate path (`gatedWithAllLegs`, R777) only when that commit lacks a gate leg or
the pin-from support, or when ONE file moved since it: the pins file. A change to the gate's other rule files (the keep
list, the keep rule, leg C's keep apps and probe, the itest) moves nothing, so the gate judges on the old rule
(R1258's two cases: PR-516's keep apps, PR-515's keep rule).

## The change (option (a) of the task: re-gate automatically; (b) stays as the fallback it already is)
1. **The gate-input files, one named list** (`V3_GATE_INPUT_FILES`):
   - `packages/runner/src/al-runner-v3-pins.ts` (today's only file);
   - `packages/runner/src/al-runner-v3-contract.ts` (`V3_SERVE_SAFE_REFUSALS`, the contract);
   - `packages/runner/src/al-runner-server.ts` (the serve keep rule; PR-515's change);
   - `packages/runner/itest/al-runner-v3.itest.ts` (the legs and their tables);
   - `scripts/pr363-legc-keep-apps.ts` (leg C's keep apps; PR-516's change);
   - `scripts/refusal-family.ts` (the refusal families leg C reads).
   - A shortcut with a known limit: a gate input added in a NEW file is not seen until it joins the list. A unit test pins
     the list to existing files, and the list's comment says to add a file there when the gate starts reading it.
2. **`pinsMovedSince(commit): boolean` becomes `gateInputsMovedSince(commit): string[]`**, the listed files that differ
   between `commit` and the script's HEAD (`git diff --name-only`). It **throws** when git fails (an unknown commit, a
   missing checkout); today's `diff --quiet` reads any error as "moved". Principle 5.
3. **`missingLegsOf` adds every moved file**, so every path that already calls it is covered: the alpha, `--main`,
   edge and edge-rejudge paths re-gate `current` at the script's commit first (`gatedWithAllLegs`), and the private gate
   judges at the script's commit. Nothing else changes:
   - a re-gate is the same binary's ordinary gate at the new commit, judged against that build's own pin, so a reading
     that moves fails it, and the candidate is then judged at the new commit while `current` stays (as today);
   - when the script's commit cannot serve (not on origin/master, older than `.gated`'s, lacking the legs), the run is
     not gated and the log names why and the `--regate <master commit>` command (as today).
4. **The log line names the cause:** `stale-gated: .gated's lethalCommit X predates <items>`, where `<items>` names
   missing legs as today and moved files as `changed since: <file>, ...`. Never a candidate gate-fail on the old rule
   without that line.

## Expected results
- Unit (fake deps): a moved gate-input file makes the alpha path re-gate at the script's commit and judge the candidate
  there; no moved file leaves `.gated`'s commit as the judge; the private gate judges at the script's commit with the
  file named; a git failure throws by name. Red-checked both ways.
- Unit (real git, a scratch clone): a commit that changes `scripts/pr363-legc-keep-apps.ts` after `lethalCommit` is
  reported moved by name; a commit that changes an unlisted file is not.
- VERIFY, CI, the v3 gate (its figures unchanged: no gate code changes). One live run of the alpha path on a scratch
  root whose `.gated` predates a listed file's change: the log shows the re-gate at the script's commit.

## Amendment 1 (2026-11-29, the Opus review; overrides the text above where it differs)
1. **The list was incomplete (BLOCKING, taken).** The gate also takes its rules from `al-runner-rows.ts` (what counts
   as a refusal), `itest/gate-expected.ts` (`GATE_WARNINGS`, `DBM_FIGURES`), `itest/gate-warnings.ts`,
   `itest/alrunner-v3-legs.ts`, the judge `itest/al-runner-v3-gate.ts`, `itest/al-runner-v3-tables-known.ts`, every
   committed `itest/al-runner-v3.*.baseline.json`, `al-runner-v3-backend.ts` (the keep carry rules) and
   `al-runner-v3-pin.ts`. Every `itest/al-runner-v3*` file is one git pathspec; the rest are named. A real-git test shows
   the glob names a baseline change.
2. **The log wording:** moved files read `a change to the gate's own input(s) <file>, ...` (beside today's `leg(s) X of
   V3_GATE_LEGS`), not `changed since: <file>`. The tests pin this wording.
3. **The live leg, before merge:** the re-gate half needs the script's commit on origin/master, so before merge a live
   run can only reach the named refusal. Measured on a scratch shared root whose `.gated` names dd228a11c: the real git
   history names `packages/runner/src/al-runner-server.ts` (PR-515's change) alone, and the private gate refuses by name
   with no gate run (`/coord/handoff/PR-518/live.md`). The re-gate half is unit-tested and runs for real at the first
   update after a listed file changes on master. Today nothing listed moved since `current`'s gated commit 91df383a5, so
   the merge itself starts no re-gate.
