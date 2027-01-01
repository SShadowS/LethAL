# Directions EMEA 2026 — stage runbook

Everything needed to run the LethAL demo live, in the order you need it. The plan for what remains
before the conference is `docs/superpowers/plans/2026-08-16-directions-emea-2026-readiness.md`; this
file is what you hold on the day.

**The demo is `examples/gift-card`.** 72 mutants, and the last measured run took **33.4 seconds**.
These figures were measured on bc2 on 2027-01-01, and not on bc-demo: run `campaign compare` on bc-demo (section 1) before a
talk. server1 is shared, so the time includes other projects' load: do not quote it as the run's speed. The last run on bc-demo
took 43.4 s (2026-11-07, 61 mutants); on a quiet machine the 60-mutant run took 20.6 to 22.7 s.
Its expected verdicts are frozen at `docs/campaign/2026-08-16-gift-card/`.

---

## 1. The morning of

Run these in order. All are local except the last, none takes more than a minute.

```bash
bun run typecheck && rm -rf packages/*/dist && bun test   # the tool itself is sane
bun run compile:fixtures                                  # the demo app still compiles
bun scripts/demo-reset.ts                                 # known state + doctor green
```

**On `bc-demo` (server1, R663)**, run `bun scripts/bc-demo-setup.ts` first. It republishes LethAL
Control and the gift-card pair (the database is in memory, so a server1 reboot empties it), writes
`examples/gift-card/lethal.config.demo.json` and runs `doctor`. It needs no internet. If bc-demo does
not answer, it prints what only the owner can do on server1 and exits 2. Then pass
`--config examples/gift-card/lethal.config.demo.json` to `demo-reset.ts` and to `run` below.
**On the talk laptop itself** (server1, network off, a plain clone), add `--laptop` to this script
and to `gift-card-refreeze.ts`: [talk-laptop.md](talk-laptop.md) has every command (R663b).

Then confirm the frozen numbers still hold, which is the one check that would catch a change nobody
expected:

```bash
bun packages/runner/src/cli.ts run --project examples/gift-card \
    --tests examples/gift-card-tests --backend bcdev \
    --config examples/gift-card/lethal.config.local.json --out /tmp/rehearsal.json
bun packages/runner/src/cli.ts campaign compare \
    --manifest docs/campaign/2026-08-16-gift-card/campaign.json \
    --stage rehearsal --report /tmp/rehearsal.json
```

`compare` writes nothing and exits non-zero on any per-mutant difference. A difference on the morning
of is a finding, not a number to update.

**Re-freezing the stage (R664), once, on the picked commit.** `bun scripts/gift-card-refreeze.ts`
runs the demo three times on bc-demo, refuses unless the three agree mutant for mutant at the current
identity scheme, re-freezes `docs/campaign/2026-08-16-gift-card/rehearsal.*` in place and prints this
file's figures as ready-to-paste phrases. Only after it succeeds, replace the matching phrases here
(the intro line and §4), review `git diff docs/campaign/2026-08-16-gift-card/`, then commit both.
The planted-bug rank is the one figure it does not compute: read it off the `explain` command it
prints. If it fails after deleting the old baseline, it prints the `git checkout` that restores it.
Until then, every figure in this file is the currently committed report's.

**Ten minutes before you walk on**, run `bun scripts/demo-reset.ts` once more. Its last line is
either `ready. doctor is green.` or a named failing check.

---

## 2. Assume the network is hostile

Conference wifi fails, and the demo must not care.

- The BC container runs **on the presenter laptop**. Nothing in the demo path crosses the room's
  network.
- `bc-dev-mcp` is spawned locally by LethAL per run. No hosted service is involved.
- **Verify by disabling the network adapter and running the full demo.** That is the only test that
  counts; reading the config is not it.
- The one thing that does reach out is `al-runner`'s platform-app provisioning — and the demo does
  not use the al-runner backend. Use `--backend bcdev`, which is also the only authoritative one.

**Docker Desktop is the single point of failure and it has already failed once here.** On 2026-08-17
the Windows engine started returning `500 Internal Server Error` on every API call while the Linux
engine stayed healthy; the container was unreachable for about an hour. Symptom to recognise:

```
Test-NetConnection Cronus281 -Port 7049   →  False
docker ps  →  request returned 500 Internal Server Error ... dockerDesktopWindowsEngine
```

If that happens on the day, go to the recording (§5). Restarting Docker Desktop mid-session is not a
thing to attempt on stage.

---

## 3. The failure paths, rehearsed

Rehearse each of these once, so the shape is familiar. For each, the point is not to avoid it — it is
to narrate it. A narrated failure reads as an honest tool. An unrehearsed one reads as a broken one.

### Exit code 3 — quarantined

**What it looks like:** the run stops, the report says `quarantined`, and the console names the
reason. Verdicts already produced are not reported as findings.

**What to say:** "It has stopped and refused to give me numbers. That is the tool saying it cannot
prove the server was in a state where its answers mean anything — so it does not offer any. That is
the behaviour I want from something measuring my tests."

**Recovery:** `bun scripts/demo-reset.ts`, then `--resume` if you want the run continued.

### A red baseline

**What it looks like:** the report names the failing tests, marks the run `baseline-red`, and the
mutants covered only by those tests read `no-coverage` rather than `survived` (R55).

**What to say:** "Some of my tests were already failing, so the tool refuses to score the mutants
only those tests covered. A tool that scored them anyway would hand me a number built on a suite
that was already broken."

**Most likely cause on the day:** the test app on the container is stale relative to the source. See
§6.

### The container is unreachable

**What it looks like:** `doctor` red on `environment`, `control-version` and `lease`; a run refuses
before publishing anything.

**What to say:** nothing — switch to the recording. Do not debug Docker in front of a room.

### The agent does something unexpected (if you run §4 live)

**What to say:** "That is a live agent, so it is allowed to surprise me." Then switch to the branch
you prepared. Never present a prepared result as live.

---

## 4. The beat-by-beat

Target: five minutes. Times are from the measured 33.4 s run, so the narration has to carry the
middle, not the tool.

| Time | What you do | What you say |
|---|---|---|
| 0:00 | One slide: three objects, eight tests, all green. **Start the run immediately.** | "You have all written this app. Eight tests, all passing. Would you ship it?" |
| 0:20 | The run streams verdicts while you walk the test list | Name the tests: error paths, a trigger assertion, an audit-trail check. Let them believe the suite. |
| 0:40 | Run finishes. Read the summary. | "43 killed, 17 survived, 12 no-coverage. Coverage on `GetBalance` was 100% the whole time." |
| 1:00 | `lethal explain report.json --top 15` | **Use `--top 15`, not `--top 10`**: two new survivors rank above the planted bug, so on bcdev it is now twelfth of seventeen (measured 2027-01-01 on two servers), and `--top 10` no longer shows it. |
| 1:20 | The planted survivor: the deleted `SetRange` | "One line gone, every test green. This function now returns the whole store's outstanding balance instead of this card's. `reach: reached-unnoticed`: `RedeemReducesBalance` provably ran this exact statement, and still passed." (bcdev only: see the note.) |
| 2:10 | The `no-coverage` cluster: `BlockExpiredCards` | "12 mutants, no test executed any of them. That is the nightly job. Expiry *is* tested — at redeem time, which is different code." |
| 2:40 | The honest beat: the expiry boundary survivor | "Is a card valid ON its expiry date? Nobody wrote that down, so the tool will not tell you it is a bug. A survivor is a lead, not a verdict." |
| 3:10 | The agent loop (§ below), or its recording | "The output was built for this: an agent reads the report, writes the test, re-runs." |
| 4:40 | Close | "Green suite, shippable bug, one loop to close it. It runs on your app this afternoon." |

**Note, 2026-09-26 (GH-24b).** Two claims in this table were measured on the frozen
`rehearsal.report.json`, which was written before GH-24 gave each survivor its own reach: that the
planted bug ranks sixth of nine, and the old 1:20 line, which said `executionProven` means a test ran
this line. Explain now ranks a survivor by its own reach first, so on a report from a current build
the rank can move. Re-read both on a new report before you quote them (R257). `executionProven` is
procedure-level: it says a covering test entered the mutated PROCEDURE, not that the mutated line
ran. On a current report, `reach` and `reachedBy` answer the line question where they are decided.
Re-read 2026-10-22 (R664) with the current build's `explain --top 10` on the same committed report:
the planted bug then ranked **tenth of fifteen** survivors. On the report of 2027-01-01 it is **twelfth of seventeen**, which is
what the 1:00 row says. A re-freeze writes a new report; read the rank again on it.

**Measured 2026-10-25 (R257), master 8c6a9fe8.** Evidence: `/coord/handoff/R-257/`.
- **bcdev on bc-demo (the demo's backend).** A fresh run took 27.2 s, and `campaign compare` matched all 60
  mutants against the frozen stage.
  - Under `explain --top 10` the planted survivor M0039 (`GetBalance`, `lethal.remove-setrange`, line 53) ranks
    **tenth of fifteen**.
  - Its `reach` is `reached-unnoticed` at statement grain, and `reachedBy` is `Gift Card Tests.RedeemReducesBalance`
    alone. That is the 1:20 line: a test ran the deleted `SetRange` statement itself and passed.
  - The frozen `rehearsal.report.json` gives the same rank and reach, so the §5 backup tells the same story.
  - "The top survivor" is M0006 (`lethal.remove-testfield` in table `Gift Card`, line 57), not the planted bug.
    So the agent prompt must keep naming its lead.
- **al-runner-v3 (not the demo's backend).** One gift-card run gave verdicts identical to bcdev's on all 60
  mutants (`report-diff`). But every survivor's `reach` is `not-decided`, so the ranking differs: the planted bug
  is **ninth of fifteen**, and the top survivor is M0009 (`Issue`, `lethal.conditional-boundary`). If you show a v3
  report, do not use the 1:20 `reach` line. Say `executionProven: true` (a test entered `GetBalance`) instead.
- **The talk's timing figures (QUOTED; owner-authorised re-measure, 2026-10-26).** On al-runner-v3, best of 5:
  - **Gift card: 1.5 s** (median 1.6 s).
  - **D1: 17.2 s** (median 17.2 s).
  - Measured 2026-10-26 22:12-22:15Z on the **v3.0.0-alpha.7 release**: `al-runner 3.0.0-alpha.7 (2c63a382e)`, current
    since 22:08Z through the normal release path, with LethAL master 10f9f63a. Owner: "adopt if identical"; its gate
    readings equal alpha.6's (R804 addendum 3).
  - Machine: `scripts/v3-timing.ts --repeat 5 --subjects gc,d1`, quiet (load 1.8-2.5, 0 other heavy jobs, other lanes
    holding). Evidence: `/coord/handoff/lethal-spare-edge/a7run/timing/timing.md`.
  - **Every verdict and killing test is identical to the earlier quoted run** (6aa7700c), in all 5 runs of each subject
    (60 and 63 mutants).
  - D1's cached runs: deploy 7.1-7.5 s, alc 5.7-6.2 s, baseline 2.1-2.2 s, mutant loop 3.6-3.7 s, warm-up 1.7-1.8 s,
    live 1.0-1.1 s. The four cached runs are within 0.2 s of each other.
  - Say "about 17 seconds" for D1 if it runs live.
  - The 27.2 s above is one bcdev run, not a talk figure.
- **Previously quoted (dated):**
  - 2026-10-26 11:54Z, the v3.0.0-alpha.6 release (`al-runner 3.0.0-alpha.6 (db0296678)`), master 68568a19: gift card
    1.6 s and D1 17.1 s best (medians 1.6 and 18.3 s), from `/coord/handoff/lethal-spare-edge/a6/timing/timing.md`.
  - 2026-10-25, 6aa7700c on edge-dcdf9e821: gift card 1.7 s and D1 20.8 s best (medians 1.8 and 21.5 s), from
    `/coord/handoff/final-timing/6aa7700c`.
  - Measured since, not quoted: edge-a157b2d34 D1 22.0 s best (R-802, 03:08Z); edge-8078bcf49 D1 19.9 s best (R804,
    08:49Z).

### The agent loop (D5)

Prompt the agent with the shipped skill and one instruction:

> Read `report.json`. Take the survivor in `GetBalance`: the deleted `SetRange`. Write the test that
> kills it, publish the test app, and re-run LethAL narrowed to that file to show the verdict flip.

You pick the lead on stage, so the prompt names it: the planted bug ranks twelfth of seventeen
survivors, so "the top survivor" would send the agent to a different one than the talk shows (R664).
Re-measured 2026-10-25 (R257): "the top survivor" is M0006, the removed `TestField` in table `Gift Card`, on bcdev,
and M0009 in `Issue` on v3. In the report of 2027-01-01 the same `TestField` row is M0007.

The kill it should write is a **second gift card**: issue two, redeem against one, assert each
balance separately. That makes the missing `SetRange` load-bearing for the first time.

Re-run narrowed with `--only "src/GiftCardMgt.Codeunit.al"`. Narrowing selects which mutants run and
**cannot change a verdict**, so the flip is honest.

**Decide by the end of September whether this is live or recorded, and build the recording either
way.** If it is live, kick it off before you talk through the JSON fields, so the compile and publish
happen while you have something to say.

---

## 5. Backups, on the laptop, not in the cloud

1. **A recording of the full run**, made during a rehearsal. Not yet recorded — do it during the
   first clean rehearsal.
2. **The frozen report**, already committed at
   `docs/campaign/2026-08-16-gift-card/rehearsal.report.json`. `lethal explain` on it works with no
   server at all, so the entire "read the result" half of the talk survives a dead container.
3. **The source overlay**, generated ahead of time:
   ```bash
   bun scripts/render-overlay.ts docs/campaign/2026-08-16-gift-card/rehearsal.report.json \
       examples/gift-card --out overlay.html --first-party
   ```
   One self-contained HTML file, no network, opens in any browser.

---

## 6. Legibility, and the one thing that bites

Test on the actual projector if you can, at 1080p from the back of the room otherwise.

- Terminal font 16pt or larger. The console renderer is dense.
- The `explain` output is JSON: consider piping the survivor block through a larger-font viewer, or
  show the overlay (§5) instead, which was built to be read at distance.
- Dark or light both work for the overlay; it follows the viewer's theme.

**The bite:** if you edit the demo's AL and forget to republish the TEST app, the tool reports a
stale test app or a red baseline, and the cause is not on screen. `bun run compile:fixtures` catches
a broken app; only a republish fixes a stale one:

```powershell
Publish-BcContainerApp -containerName Cronus281 -appFile GiftCardDemoTests.app `
    -skipVerification -sync -install -useDevEndpoint -credential $cred
```

Both apps must be published to the **DEV scope**. At global scope the dev endpoint refuses to let
LethAL replace the target, and the error names a dependency rather than the scope.

---

## 7. Answers for the floor, with the numbers

Do not improvise these. Each is measured and each has a file behind it.

**"Can I run this on my 500-file app?"**
Not unscoped. A real commercial extension measured **19,850 mutation sites**; an unscoped run is
refused by default above 1,000 because it costs days and usually cannot publish at all. Scope with
`--only` and `--tests-only`. A narrowed slice of 102 mutants took **231 seconds**; the same slice
unnarrowed took 954 to 1,065 s, and **baseline execution dominates** — 864 s of that 1,065 s was the
baseline test run.

**"What about code behind a `Confirm` or a page?"**
Every verdict describes the non-interactive branch: `GuiAllowed=No`, `ClientType=ODataV4`. Measured
whole-app: **62 of 19,850 sites — 0.3% — sit lexically inside a `GuiAllowed`- or `Confirm`-guarded
branch.** The three constructs differ: `Message` is a no-op, `Confirm` forces its DEFAULT answer so
the non-default arm is the unreachable one, and `Page.RunModal` errors.

**"Does it work with TestPage tests?"**
No, and it says so. A test that has a reachable call that may open a `TestPage` is refused before
it is sent, in every coverage mode, and the report names it as not run. A page LethAL's static scan
cannot see, such as one opened only through a handler function or a helper outside the test app, is
still sent as before, and on the default fenced path one can hang and quarantine the whole run.
Mutant verdicts always execute on the fenced path, so a mutant covered only by a refused test
receives no verdict and is reported `no-coverage` rather than guessed at. Recovery was measured at
**2.30% of a real app's mutants** and the routed path was deleted rather than kept as a half-answer.

**"Is a survivor a bug?"**
No. It is a lead. What HAS been established on a real product: coverage selection does not hide
kills — two runs of one codeunit, identical except coverage mode, compared per-mutant across all 138
mutants, and no mutant reported `survived` or `no-coverage` under selection was killable by the full
suite. What is NOT established is that any individual survivor is non-equivalent. Read `validity`
before quoting `mutationScore`.

**"How do I know the number is real?"**
The report carries its own caveats: `reliability`, `scoreDescribes`, and a caveat list. A narrowed
run says it is narrowed. A red baseline says so and withholds the affected mutants. And the demo's
own 36 verdicts were **pre-committed before the run and all 36 matched** — the file is in the repo,
dated before the run.

**"Which backend should I use?"**
`bcdev`. `al-runner` is offline and NOT authoritative: its coverage is CONDITIONAL. LethAL reads
al-runner's own `--coverage` (R220), but one file declaring more than one object, or holding a
`#if`-wrapped object (R298, pending R300), disables it for the whole run, and then an unreached
mutant comes back survived rather than no-coverage. (The multi-object reason is no longer upstream
#3713, which is fixed: on v2.12.0-main.c39ad5de al-runner reports later objects' lines in the wrong
frame, R383.) That is one measured route to a false survivor; no measurement has shown a false kill from this backend, but none rules one out (a pinned platform-app directory holding a mismatched build is untested, R235). A startup canary measures the actual binary each session. (The older claim
that its `asserterror` never fails a test was fixed upstream in v2; the canary confirms it.)

**"You planted that bug."**
Yes. The app is a plant; the mechanism is not. It is released, so point it at your own code — and
the demo app ships with it, so you can reproduce this exact run before you trust it with anything
real.
