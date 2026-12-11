# R1354: a measured route for `lethal run` on an ungated al-runner build (spec, draft 2)

**Status: LANDED as 32f73ea51 (PR-739, R1354 done). APPROVED by the owner, 2026-12-10** (q-20261210T094603-96f3e76f): "build it as specified ... a measure-only
route. It is never authoritative, it carries the caveat, no gate, baseline or freeze accepts it, and current is
untouched." The orchestrator's rulings on §7 are recorded there.

**Built as (PR-739), where it differs in form from the text below:** leg K keeps its existing `candidate` seam
unchanged (the internal `gate` value of §3.5 is that seam, so leg K's path is untouched); the CLI refuses `gate` by
name. The own-pin notice (§3.3, m3) is a warning, `al-runner-v3-measure-own-pin-ignored`, not a report field. The
report field is `alRunnerMeasure` (the facts value as text), from the backend's capabilities, like `coverageOffFiles`.

Lane code, coord PR-739, 2026-12-10. Source references are origin/master 20dea415b.
- Draft 1 was reviewed by a spec-adversary: 2 blockers, 5 majors and 6 minors, all taken in below. Each change is
  tagged with its finding (B1, B2, M1-M5, m1-m6).
- Principles used (design mantra): 1 (correct first), 5 (refuse rather than guess a default), 6 (label, never hide),
  13 (right-sized), 14 (reuse the existing path), 16 (one path, not a toggle beside a seam), 25 (the route only
  measures; it grants no new trust).

## 1. The problem
- `lethal run` refuses any al-runner build that has no `.gated` record and is not in the gate manifest
  (`al-runner-v3-ungated-build`, `checkGated`, al-runner-v3-pin.ts:343-401). That is right for a normal run.
- Some questions are ABOUT an ungated build:
  - What does an upstream draft fix free on a real project? (PR-691, R1354's origin.)
  - Does a build that failed the update gate still hit a known stop? Today's case (R1387): lethal-bugs compared three
    builds on one partner codeunit, two gated and one from `/work/tools/al-runner-v3/failed/`. It needed a hand-written
    probe that copies LethAL's warm-up request shape and env, because `lethal run` refuses the failed build. A copied
    request shape drifts from LethAL's the day LethAL changes.
- The update gate already runs a candidate, through a test-only seam (`alRunnerCandidate`, cli.ts:4346-4387), set only
  by `al-runner-v3.itest.ts` (leg K) from `LETHAL_ALRUNNER_V3_CANDIDATE=1`. No user route reaches it.

## 2. What candidate mode changes today (read from the source; corrected per the review)
`checkGated(..., {candidate: true})` skips the `.gated` file and the manifest and returns a bare record
`{version, binarySha256, lethalCommit: ""}` (pin.ts:360-363). Its effects:

| fact | normal (gated) session | candidate session today | verdict-relevant? |
|---|---|---|---|
| `unlike-bc` contract result | refuses the session | warns, runs (contract.ts:4365) | YES |
| hand pin / manifest pin (`findV3Pin`, pins.ts:1202-1210) | used | **STILL used if the binary has one** (B1); else only an adopted pin | YES |
| §6 Sleep rule, `serveRowFields` | from the pin | from the pin, if any (above) | YES (transport, refusals) |
| record facts: `batchFacts` (batching, stop-groups, login-replay), echo drop | from the record | absent: off | path change |
| entry-no-cross, stop-groups facts | measured by the gate, read from the record | not run in a session; consumers read the bare record, so OFF (fail safe) (B2) | no |
| `serve-keep-reasons` | from `gatedWarnFacts` | `unmeasurable`, a warning only (B2) | no |
| `timeout-is-cpu` | trusted from the gate's leg C | **reported `matches` on trust** (contract.ts:3798-3808) | YES (M1, below) |
| sidecar passing | pinned path and assembly dirs | none passed; al-runner still loads one beside its binary (m5) | layout-dependent |
| probe cache | used | always fresh | speed only |
| `LETHAL_V3_PIN_FROM` env | ignored | adopted (pin.ts:361) | YES (M5) |

- `authoritative` is already `false` for every v3 session. Nothing in the report, events or store says "candidate".
- Resume, lending, the kill ledger, the R1306 re-walk and baseline-snapshot reuse all key on one string,
  `runner_build` (`lendingRunnerBuild`, orchestrator.ts:19886-19894). Hybrid trusts a configuration by
  `[binarySha256, v3Settings, deps, bcBuild]` (hybrid-gate.ts:34-40). Neither knows about candidate mode.

## 3. The design
**3.1 One flag, threaded through `parsed` (m2):** `lethal run --al-runner-measure <facts>`, v3 backend only. It runs
whatever binary `alRunnerV3.path` names, gated or not, in measure mode. `<facts>` is required and has no default
(principle 5). Values:
- `none`: no pin and no record facts for ANY binary, its own included (B1). The session runs on its own probe only.
- `pin:<hand-pin id>`: adopt a hand pin (`V3_BUILD_PINS`) by id, the same object `LETHAL_V3_PIN_FROM` takes today
  (m4). No local file is read, so no forged `.gated` can feed it (M3). A frozen pin is refused by name
  (`adoptV3Pin` throws for one today; it becomes a typed refusal) (m4).
- `gate`: internal only, never accepted on the command line (m6: a test pins the refusal). Section 3.5.
The mode travels in the parsed run options, so the R786 fallback rebuild keeps it (m2).

**3.2 What measure mode does, per fact** (B1, B2, M1, M2):
- **Pin:** `findV3Pin` answers ONLY through the facts value: none under `none`; the named hand pin under `pin:`. A
  binary's own hand pin or manifest row is ignored, and the report says so when the binary has one (m3).
- **Record facts:** never adopted from anywhere. Batching, the carry walk and the Sleep rule are on only where THIS
  session's own probe reads them (`baselineBatchingOffReason`, `carryWalkOffReason`, the Sleep rule's probe check,
  pins.ts:1218-1276). Echo drop, stop-groups, login-replay and the entry-no-cross facts stay off; a config that sets
  `stopGroups` or `loginReplay` is refused in measure mode (M2).
- **`timeout-is-cpu`:** never trusted. Measure mode never takes `cpuStopSkip` (orchestrator.ts:18588-18600): every
  timed-out kill is reproduced (M1). One condition.
- **The Assert half of `message-has-no-type-prefix`:** today's session reading (the plain half only), labelled
  "not measured" in the report (B2).
- **`unlike-bc`:** warns, as a candidate does today, named in the caveat (open question 3).
- **`LETHAL_V3_PIN_FROM`:** refused if set in the environment in measure mode; the backend passes `pinFrom`
  explicitly from the facts value (M5).
With these, `none` runs: no gate-only fact is required to read `matches` (B2).

**3.3 Marked everywhere** (the `SessionReport` ripple in CLAUDE.md applies):
- a report field `alRunnerMeasure: { facts: "none" | {pin: id}, binary: {version, sha256}, ownPinIgnored?: id }`
  beside `runnerBuild`, and the same in the `run-configured` event;
- a new `Caveat` `al-runner-measure-mode` with its interpretation, listing what was not measured (timeout-is-cpu
  not trusted, the Assert half, `unlike-bc` if it warned, an ignored own pin);
- the console banner names the mode and the facts value.

**3.4 Never reused, never lent, never trusted elsewhere** (M4, m1):
- the `runner_build` string gets a tag carrying the full facts value (` measure-none`, ` measure-pin-<id>`), so
  resume, lending, the kill ledger, the re-walk and baseline-snapshot reuse cannot cross modes or facts values, in
  either direction;
- the facts value goes into `v3Settings` and the resume fingerprint, so hybrid's proven-configuration list never
  matches a measure-mode report, even under an older LethAL;
- `campaign` refuses the flag (`DANGEROUS_RUN_FLAGS`); `campaign compare` and the report diff scripts refuse a
  measure-mode report against a normal one.

**3.5 The update gate.** Leg K maps `LETHAL_ALRUNNER_V3_CANDIDATE=1` to the internal `gate` value: exactly today's
candidate behaviour (bare record, the adopted `LETHAL_V3_PIN_FROM` pin, trust in "this update gate's own leg C").
The main legs build `AlRunnerV3Backend` directly and are not touched (m6). K's figures must not move.
- K-seam-2's premise ("no user route reaches candidate") stops being true; it is reworded, and a new test pins that
  the CLI refuses `gate` (m6). The S3 tripwire's count is updated deliberately, not left to pass by accident.

**3.6 Small fix regardless of the ruling:** the al-runner-v3-pin.ts header says any session can use
`LETHAL_ALRUNNER_V3_CANDIDATE`; `checkGated` never reads it. Correct the header.

## 4. How a build comparison must be run (B1's control)
The route gives a like-for-like path; the comparison protocol makes the answer mean something:
1. **Control first:** the reference (gated) build under the chosen facts value must reproduce the outcome it shows in
   a normal run (e.g. for R1387: the warm-up stop on the codeunit). If it does not, the facts value changed the path,
   and the comparison does not answer the question; say so and stop.
2. **Read the outcome per codeunit from the events,** never from the exit status: serve or one-shot, warm-up judged or
   not, and the verdict. A candidate that "passes" because a codeunit went one-shot did not pass the check.
3. Both arms: the same facts value, the same LethAL commit, the same config apart from `alRunnerV3.path`.
For R1387 this likely means `pin:<the pin current uses>`, so the reference keeps `serveRowFields` and the candidate
gets the same; `none` would send dotted-name codeunits one-shot in both arms.

## 5. Alternatives
- **(b) Leave it to direct `al-runner test` runs** (R1354's other option). Rejected as the default: R1387's probe
  re-implements LethAL's request shape and env by hand, and measures a path LethAL may not take.
- **Adopt record facts from a gated build dir** (draft 1's `from:`). Rejected (M2, M3): the facts were measured on
  another binary, and a local `.gated` can be forged.
- **An env var instead of a flag:** invisible in the command line, and the `LETHAL_V3_PIN_FROM` precedent shows how an
  env var silently changes a run (M5).

## 6. Tests the build will need (each red-checked)
1. Without the flag, an ungated build is refused exactly as today (text unchanged).
2. The flag with no value, `gate`, an unknown value, an unknown pin id or a frozen pin is refused by name.
3. Under `none`, `findV3Pin` returns nothing for a binary that has a hand pin AND for one with a manifest row; under
   `pin:`, it returns the named pin; the report names an ignored own pin.
4. Measure mode never takes `cpuStopSkip`: a timed-out kill with a cpu row and a fast confirm is reproduced.
5. `LETHAL_V3_PIN_FROM` set + measure mode: refused. `stopGroups`/`loginReplay` in config + measure mode: refused.
6. The report field, event field, caveat and banner are present in measure mode and absent otherwise.
7. The `runner_build` tag differs per facts value; resume, lending, the kill ledger and baseline-snapshot reuse
   refuse to cross, both directions, on a shared store. Hybrid does not accept a measure-mode report.
8. `campaign` refuses the flag; `campaign compare` refuses a measure-mode report against a normal one.
9. The R786 fallback rebuild keeps the mode.
10. Leg K through the internal `gate` value produces the same figures (the v3 gate, once).

## 7. Rulings (orchestrator, 2026-12-10)
1. **This route,** not direct `al-runner test` runs: R1387 showed that the direct route cannot answer questions
   about LethAL's own path.
2. **`pin:` is in scope now,** with `none`.
3. **`unlike-bc` warns** in measure mode, and the caveat names it: this is a measurement.
4. **The owner rules:** it is a new capability, and R1354 names it the owner's call (q-20261210T094603-96f3e76f).
   On a yes, it is built test-first, with red checks and an Opus review.

**Amendment 1 (orchestrator, 2026-12-10):** `--confirm-from` and `confirm-merge` refuse a measure-mode report by name
(`confirm-input-measure-mode`): a confirmation would carry its verdicts without the mark (the owner's "never
authoritative"). Found by the same readers sweep: `--hybrid-from` and `hybrid-merge` refuse one too
(`hybrid-input-measure-mode`), rather than leaning only on the `v3Settings` key never matching a proven one.
