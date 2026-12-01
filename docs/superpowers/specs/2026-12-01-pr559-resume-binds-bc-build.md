# PR-559 (R1280): a bcdev --resume binds the BC build and the control app version — pre-commitment

lethal-code, 2026-12-01, before any code. Coord task PR-559, from the orchestrator. Related: [[R1280]], [[R680]],
[[R969]], [[R1229]] (PR-456 restart mode), [[R1279]] (the hybrid run).

## The gap (R1280)
- A resume is bound by the session fingerprint (scope and settings), the server generation (R680), the database id
  (R969) and the test app (R495). It is not bound by the BC PLATFORM BUILD or by the LethAL Control version.
- So after a server upgrade (a new BC build, or a republished control app) a `--resume` carries survivors measured on
  the old build into a run on the new one, and reports them as this run's.
- R1229's restart mode (PR-456) re-baselines each batch and carries a survivor only when the fresh baseline equals
  the prior one. That checks the unmutated baseline only, not the build.
- In a hybrid run, the merge labels the carried rows with the new segment's proven configuration (its BC build),
  although they were measured on the old one.
- Live trigger: DOTests' E-Docs half B resumes on bc5.

## The change
1. **Record.** A bcdev or bcdev-client session WITH A LEASE records on its run row, before anything is deployed:
   - `bc_build`: the installed Base Application version, read by app id (`installedVersions(BASE_APPLICATION_ID)`,
     never a full list, R433). Exactly one version, or NULL.
   - `control_version`: the LethAL Control version the backend reports (`microsoftMode().controlVersion()`), or NULL.
   - Sessions without a lease and local runners record NULL for both (they have no server).
2. **Refuse.** A resume (`--resume` or `--resume-run`) of a session with a lease compares both with the prior run's,
   right after the server-generation check (R680), in every mode, restart mode (PR-456) included:
   - equal: go on;
   - different: refuse by name (`ResumeBcBuildChangedError`), naming both values and the fix ("drop the resume flag
     to run fresh");
   - unknown on either side (NULL recorded, or not readable now): refuse by name too. Unknown is not equal
     (principle 5). Like R680's "a run that recorded none refuses too: no back-compat before the release", a run
     recorded before PR-559 cannot be resumed by a PR-559 session.
3. **Label.**
   - The report records the session's own `bcBuild` and `controlVersion`.
   - `resumedFrom` records the prior run's. They are equal by construction after (2), but recorded, so a reader and
     the merge never infer them.
   - The hybrid merge refuses a BC report whose `bcBuild` is not the proven configuration's `bcPlatformBuild`, and one
     whose `resumedFrom` build differs from it (`hybrid-merge-build-mismatch`).

## Predictions
- **Unit tests, red both ways:**
  - the same build and control version resume;
  - a different build refuses;
  - a different control version refuses;
  - a prior that recorded NULL refuses;
  - a session that cannot read its build now refuses;
  - a session without a lease checks nothing (as R680);
  - the merge refuses each mismatch and accepts the matching pair.
- **Gates: no frozen figure moves.**
  - The bcdev, lend and hybrid fixture legs pass unchanged; a lend uses resume-like reuse, so it is in scope.
  - The report gains two fields, so the report-equality snapshot and the characterization snapshots move by those
    fields only.
- **Hybrid leg:** E2b (the stop, then `--resume` on bc1) resumes, because the build did not change, and merges with 0
  differences as in PR-558.
- **For DOTests:** a run started before PR-559 cannot be resumed by a PR-559 build. Finish it on the old pin, or start
  fresh. Said in the result and the warning text.
