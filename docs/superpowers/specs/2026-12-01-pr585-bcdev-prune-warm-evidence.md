# PR-585: warm evidence for the bcdev reach prune (amendment 1 to PR-577's spec, revision 2)

Status: spec only. This amends `2026-12-01-pr577-bcdev-reach-prune.md` (revision 2). Everything not named here stands.
Roadmap: [[R1289]] (the prune), [[R1290]] (the evidence line). Related: [[R198]], [[R206]], [[R197]], PR-552 (warm
replay cache), PR-578 (step 1 and P1), PR-586 (`bcReachLine`, lethal-code), PR-427 (the DO runs).
Evidence: `/coord/handoff/PR-578/` (`p1-result.md`, `probe/probe-result.md`, `warm-cost.out`) and
`/coord/handoff/PR-585/` (`sequences.out`, `planner*.out`, the scripts, `review-r1.md`). Counts and names only; no DO
source.

**Revision 2** answers the spec-adversary review of revision 1 (`review-r1.md`): S1 to S7 and the MINOR items, each
marked where it lands. It found no false-kill door. Every finding was a lost kill, a vacuous check or an unsupported
claim. S1 needed a design decision, made and priced in §3.1.

**Revision 3** answers the delta review of revision 2 (`review-r2.md`):
- N1 (SERIOUS): the lease runway at 900 s calls;
- M1 to M7.
Both reviews found no false-kill door.

**Revision 4** (PR-590 step 0 on `bc2`, 2026-12-02; orchestrator ruling (b) the same day) replaces the 900 s ceiling.
- A 720 s call cannot work on a BC with default settings. BC cuts any OData call at 480 s: HTTP 408 "took longer to
  generate rows than the specified threshold (00:08:00)", which is `ODataServicesOperationTimeout`'s default.
- The cut killed the session mid-method and stranded the tier (R1296), as did Bun's hidden ~360 s fetch cut before it
  (R1295, fixed in `bcFetch`). Evidence: `/coord/handoff/PR-590/step0/`.
- The prune must work on any customer BC with default settings, so:
  - the ceiling is at most 420 s (revision 4a), and P is re-priced (§3.1);
  - the prune refuses a `--request-ceiling-ms` plus grace above the server's operation limit, by name;
  - `MaxRunBoundMs` stays 960000.
- **Revision 4a** (the same day): the ceiling is 420 s, not 450 s. R1296's shared helper (PR-593, lethal-code,
  `bc-operation-limit.ts`) keeps a 30 s margin under BC's 480 s: a request may stay open at most 450 s, ceiling plus grace
  (`BC_CALL_WAIT_MAX_MS`). BC's 408 came at 480 s exactly, and its clock and the client's differ. P is re-priced at
  420 s: P = 30 s.
- Step 0's other checks passed on `bc2` under control 1.0.0.34:
  - per-method lines equal single-call lines (94 of 94);
  - the sentinel read exactly 2 hits per method;
  - coverage overhead was about 30 ms per method on the probe.

## 1. Why the evidence must be warm

PR-578's pre-committed P1 compared the cold baseline's lines with PR-427's warm `reachedBy`, and it failed: 194 of
17,417 pairs were warm-reached but not cold. The orchestrator ruled that the criterion stays. There are two causes:
- **BC does not record a `repeat` statement's own line** (R1290). This is fixed by `bcReachLine` (§4).
- **Real warm-only reach.** 4 mutants (edocs-a M0070–M0073, 26 pairs) are reached by tests of
  a partner XML-session test codeunit only in a warm session.
  - The cause is inferred to be SingleInstance mock state, not measured (MINOR). Time-dependence is not ruled out,
    and P1-warm's double replay (§6) checks it.

So a mutant's reach evidence must come from a WARM, UNMUTATED run of the same tests, in the same order, with the same
session boundaries as the mutant's own run.

**What warm evidence does NOT solve (MINOR).** A replay matches the mutant's run only up to the mutant's FIRST
reaching test. After that, the mutated state can change paths. SUFFIX's dropped tests after the last reaching test
therefore still carry residual risk A, and the audit (r2 §5) still only SAMPLES it. That risk now includes "reach
caused by mutated state".

## 2. Facts measured for this amendment

- **bcdev's baseline is cold by design.** It makes one call per test and requires a fresh session; `runMany` refuses
  a baseline; and `RunMany` collects no coverage.
  - P1's baseline (attempt 2) ran 1,112 test rows with line evidence in fresh sessions (`p1-result.md`).
  - `ciSessionKind: client` sets the session kind only. DO runs the headless `bcdev` backend.
- **Sequences are few.** 3,270 eligible codeunit mutants have 132 distinct covering sets (`warm-cost.out`).
  - PR-427's survivors show 1.0–1.9 times as many ORDERED sequences as sets, because of the kill ledger
    (`sequences.out`).
- **Today's session boundaries are not deterministic.** One ordered sequence appears in many split layouts: f4-a has
  8 sequences in 101 layouts.
  - The cause is RunMany's time-based cap. With the partner project's defaults (ceiling 300 s, budget floor 180 s, grace 30 s), a call
    caps once about 90 s have passed.

## 3. The warm replay

**What it is.** For a mutant about to run, after R197 orders S, LethAL looks up the replay for S's KEY (below). If
there is none, LethAL runs it:
- S sent through RunMany UNMUTATED (`activate(null)`), in the planned calls of §3.1;
- per-method line coverage collected (§5);
- every method run (no stop at the first failure);
- the hung-session stop always on (R658).

The replay's per-test lines, read at each mutant's `bcReachLine` (§4), are the warm evidence for every mutant whose S
has the same key.
- **It is not PR-552's warm confirmation (MINOR).** It never records into or serves from `WarmReplayCache`, and never
  the reverse.

**The key (S3).** The key is all of:
- the ordered test refs;
- the planned call boundaries;
- the instrumented build (the deployed artifact's hash);
- the control app version;
- the server.

Line numbers are only valid in their own build's instrumented frame, so a batch, a chunked group or a redeploy never
shares a replay. On resume, a cached replay is used only if its build hash, control version and server all match.

**Lifetime and stability (S7).**
- A cached replay lives for its batch's deployed build.
- A replay whose answer was retried (a lost ack) gives no evidence.
- P1-warm (§6) runs every key's replay TWICE and counts the keys whose two replays disagree on any test's hit at any
  `bcReachLine`.
  - If any key disagrees, the build adopts PR-552's rule: evidence only when two replays agree, and the key is off when
    they disagree. This must be pre-committed with P1-warm's result.

**Which replays count.** A replay gives NO evidence for its key, so every mutant with that key runs unpruned, when:
- any of its tests did not pass (an order-dependent sequence). This also means PR-577's 16 predicted moves no longer
  happen: those sequences are not pruned;
- it was stopped, hung, refused or retried, or its sessions deviate from the plan (§3.1);
- any method's coverage block is missing or malformed, or fails its sentinel (§5, S5).

**Cold evidence stays in, as a union (S5).** A test counts as REACHING if EITHER the replay's lines OR its cold
baseline lines (PR-578) hit the mutant's `bcReachLine`. The cold check is no longer cost-only: a silent hole in the
per-method coverage can then only make LethAL keep a test, never drop one. On P1's data the union keeps 197 more pairs,
a small cost.

### 3.1 Deterministic boundaries: the planner and the ceiling (S1)

The decision has two parts.
1. **A prunable mutant, and its replay, are sent in PLANNED calls.**
   - A method joins a call while the call's planned elapsed time, INCLUDING that method, stays at or below P.
   - Planned durations come from the batch's FROZEN baseline durations, scaled by the coverage overhead that step 0
     measures, and fixed for the whole batch, so keys do not churn (delta M4).
   - Methods that `coveringRuns` cannot fit go alone, as today.
2. **Revision 4a: the prune requires `--request-ceiling-ms` 420000** (the cap edge for a method with budget b is
   420 − b − 30 s, so 210 s at the 180 s budget floor), with **P = 30 s**.
   - The ceiling plus grace (450 s) stays 30 s under BC's default 480 s OData operation limit. A call that passes the
     limit is cut by BC and strands the tier (R1296).
   - **The server's limit is checked before any call.** The prune calls R1296's shared refusal
     (`assertUnderBcOperationLimit`, PR-593, by name `lethal-bc-operation-limit`) for its own ceiling plus grace,
     before any call.
   - P = 30 s is priced at the 420 s ceiling in the table below (`/coord/handoff/PR-590/price/planner-c420-p*.out`).
   - The gap between P and the cap edge (about 180 s at the budget floor) absorbs differences between planned and real
     durations. With a budget above the floor, the edge shrinks, and the deviation check (below) catches any cap.
   - Revision 3's 900 s ceiling with P = 400 s is withdrawn. Its row stays in the table as history, as do
     revision 4's 450 s rows.

Priced on PR-427's survivors (`planner*.out`; median plan against each survivor's ACTUAL durations, through RunMany's
cap rule). Rows at 420 s (revision 4a) and 450 s (revision 4), all eight areas, 2,289 survivors; sessions today 2,982:

| ceiling | P | deviated sequences | survivor seconds in deviation-free sequences | sessions planned, all areas |
|---|---|---|---|---|
| **420 s** | **30 s** | **0** | **100.0%** | **4,278** |
| 420 s | 45 s | 10 (0.4%) | 96.9% | 3,522 |
| 420 s | 60 s | 34 (1.5%) | 87.6% | 3,075 |
| 450 s | 15 s | 0 | 100.0% | 6,652 |
| 450 s | 30 s | 0 | 100.0% | 4,278 |
| 450 s | 45 s | 4 (0.2%) | 99.0% | 3,522 |
| 450 s | 60 s | 15 (0.7%) | 94.8% | 3,075 |
| 450 s | 90 s | 67 (2.9%) | 76.8% | 2,758 |

- At 420 s, P = 30 s against 45 s: about 750 more sessions, at about a second each, against about 3% more of the saving
  pool (about 1,100 s a partner-project run), and no planned sequence deviates. Below 30 s, the extra sessions buy nothing.
- Like revision 3's figures, these use no inter-method time and only the probe's coverage overhead (about 30 ms per
  method). They are re-stated from A's shadow run before they are quoted as a result.

Revision 3's table, kept for history:

| ceiling | P | survivors whose planned call would cap | survivor seconds in deviation-free sequences | sessions, f4-a (today 466) |
|---|---|---|---|---|
| 300 s (default) | 60 s | 9.4% | 51.2% | 522 |
| 300 s | 15 s | 0.3% | 98.2% | 1,505 |
| 600 s | 240 s | 1.7% | 84.2% | 183 |
| **900 s** | **480 s** (priced; revision 3 sets P = 400 s, which does not bind on this data either) | **0.0%** | **100.0%** | **183** |

- (Revision 3, history.) At 900 s every survivor sequence fits its plan without a cap, on PR-427's data, with no
  inter-method time and no coverage overhead.
  - The delta review re-checked this with each test's real budget (`max(2 × baseline, 180 s)`): still 0 caps.
  - But the margin is thin. f4-a's longest survivor sequence is 674 s of method time, against an edge of 690 s.
  - So P = 400 s splits such sequences on purpose, and the table must be re-priced with step 0's overhead before it is
    quoted as a result.
- **The lease runway (delta N1, SERIOUS).**
  - Today a call's lease claim runs out at about 620 s. `ExtendRunClaim` clamps the bound to `MaxRunBoundMs`
    = 600000, and `TryRenew`'s unlocked fast path stops answering about 605 s into a call.
  - After that point, heartbeats take the locked renew while the run is going. That is R1138's measured trigger
    ("database command was cancelled", then HTTP 400, a 401 storm, quarantine, a restart) that 1.0.0.29 removed.
  - So control N raises `MaxRunBoundMs` to cover ceiling + grace: 960000, which fits an Integer.
  - The cost, accepted: a client that dies mid-call leaves the lease held for up to about 16 minutes, instead of
    about 10.
  - Revision 4: at the 420 s ceiling the old 600 s runway would suffice, but `MaxRunBoundMs` stays 960000 (orchestrator
    ruling), built and gated in control 1.0.0.34.
- **Measurements before the build** (§8 step 0, through LethAL's own transport from the container):
  - ~~a RunMany call of at least 700 s completes~~ REFUSED by BC's 480 s operation limit (revision 4). In its place, a
    call near the new limit: DONE on `bc2` (PR-590, 2026-12-02). A 405 s call (3 × 135 s, at a 450 s ceiling) completed,
    answered and unstopped. A 140 s budget was used; a 150 s budget capped cleanly at 270.1 + 150 + 30 = 450.1 s;
  - during it, EVERY heartbeat renew takes the unlocked path (0 locked renews): DONE, 78 renews, one `expiresAt`;
  - the coverage overhead per method, measured, which scales the plan (done: about 30 ms on the probe).
- **A ceiling or P that the measurements refuse** sends the spec back here. It never quietly falls back to a lower
  ceiling.
- **Hosted environments (delta M5):** a proxy ceiling of about 362 s was measured there (R44, R53). The prune is
  REFUSED by name on an envtool or SaaS target (`bc-reach-prune-hosted`), before any call.

**Deviation detection (S2).** A deviation is defined by observation, not by a list of events:
- the per-method `sessionId` partition of the mutant's run (RunMany returns it per method) differs from the plan;
- OR any method of the plan was not sent in its planned call (a `cap`, R577's continuation, R688's one-at-a-time
  rerun, a found-0 skip, `abortSession`, a hung-session stop, a retry);
- OR, after the pruned run's last kept call, RunMany's own cap rule would have stopped before the first DROPPED
  method d1 (delta M2):
  - the rule: `elapsedMs + budget(d1) + grace > ceiling`, with a 10% margin on `elapsedMs`;
  - `elapsedMs` comes from control N's answer (`CurrentDateTime − T0`, a new field), not from a sum of `durationMs`,
    which misses the time between methods;
  - when the rule fires, the unpruned run would have capped before the dropped part;
  - the same rule applies to E0, for the first planned method.

On a deviation the dropped suffix is sent at once (E0: the whole S, in planned calls). The mutant is then scored from
that run, with the note `[bc-reach-prune: layout-deviated]`, and the report counts these mutants.

### 3.2 What changes from revision 2 of PR-577's spec

- **Evidence:** the union of §3. Decisions use `bcReachLine` (§4).
- **The A/B (§6):** both arms run at the same ceiling and planner. A third leg compares today's settings.
- **The hybrid gate (MINOR, carried over from r2):** `hybrid-gate.ts` refuses a v3-pruned run; it must also refuse
  `LETHAL_BC_REACH_PRUNE=on`.
- **Unchanged:** E0, SUFFIX, the eligibility, the audit and the rest of composition.

## 4. The evidence line: `bcReachLine` (S4, built by lethal-code in PR-586)

Every statement-grain mutant with a `reachLine` gets `bcReachLine: number | null`. null, or an absent field (a
manifest from before the field), means UNDECIDED, so that mutant's tests are kept.
- **A reach statement of a kind on the MEASURED allowlist:** bcReachLine = reachLine. The allowlist, as pinned in
  code (PR-588 at f3e98b3d4, `packages/schemata/src/dispatch-plan.ts` `BC_RECORDED_STATEMENT_KINDS`, tree-sitter
  rawKinds), has 8 kinds: `assignment_statement` (multi-line too), `if_statement`, `case_statement`,
  `while_statement`, `for_statement`, `call_expression`, `foreach_statement` and `exit_statement`.
  - Only kinds a probe mutant actually had as its REACH statement count, with every warm-reaching test hitting the
    reach line cold. The evidence is PR-578's probe and PR-587's extension (`/coord/handoff/PR-587/run-bc2*/`).
    - `for` (M0040) and `case` (M0071) once each; `if`, `while` and assignment many times.
    - Statement calls (M0096, M0097, M0110–M0112) and method calls (M0099–M0101).
    - `foreach` (M0122, and the survivor M0178, which includes the EMPTY list).
    - `exit` in several shapes (M0092, M0098, M0104, M0115, M0138, M0145, M0146).
  - The `if` shapes the first probe lacked are now measured too: `else if` chains (M0152, M0165) and a condition
    spanning lines (M0177–M0182).
  - **Still null (not probed):** `with`, `asserterror`, and anything else not on the list. A call that is a loop body
    without `begin..end` is enclosing grain, so it is never decided.
- **A `repeat_statement`:** `bcEvidenceNodeOf` takes `firstStatementOf(body)` and applies the same rule to it. That
  goes through `begin ... end`, skips comments and lone `;`, and recurses into a nested repeat. It gives null for an
  empty body, a directive (`#if`) first, or a first statement of an unmeasured kind.
  - The line is taken in the same object frame and by the same ORIGINAL-copy mapping as `reachLine`
    (`ReachSite.bcStmt` → `bcReachLinesOf` in `reach-line.ts`).
  - A mutant INSIDE a mutated repeat shares the repeat's chain component, so its reach statement is the repeat, and it
    gets the body-first line too. That is consistent: the body runs whenever the repeat does.
- **Every other kind** (`with`, `asserterror`, `exit`, anything not probed): null.
- PR-586's tests (`pr586-bc-reach-line.test.ts`) pin each case.
- `reachLine` and al-runner are unchanged. PR-586 has no reader. The bcdev prune is the only reader.
- **The R1290 probe gains** the nested cases and the unmeasured kinds. It is also re-run through RunMany's per-method
  coverage (§5).

## 5. The control-app change, and DO's servers until DOTests ends

- **Per-method coverage in RunMany, by a NEW action or a field inside the `TestMethods` JSON (MINOR).**
  `RunMutantMany`'s OData signature stays exactly as it is, because BC validates the request shape (R25, R58), and
  1.0.0.29 servers and newer ones will coexist.
  - Around each method's `RunTests`, it starts and stops Code Coverage, filtered to the artifact's id ranges.
  - It returns that method's hit rows, plus a SENTINEL: a line that the CONTROL APP itself executes inside each
    method's coverage window, in an object inside the filter (S5).
    - It cannot be the instrumented selector's: that is `SingleInstance` and loads once per session, so methods 2 and
      later of a warm call would miss it (delta M3).
    - Step 0 shows the sentinel hit per method in a 3-method call.
  - The answer also carries `elapsedMs` (§3.1).
  - `MaxRunBoundMs` is raised to 960000 (§3.1, delta N1).
  - A requested coverage block that is absent or lacks its sentinel is refused loudly, by name, and that replay gives
    no evidence.
- **Before the runner is built (S5):** the R1290 probe is re-run through RunMany per-method coverage, and its lines are
  compared per test with the single-call fenced coverage. Any difference blocks the build until it is explained.
- **The version.** It is bumped to the next free version, N. `MIN_CONTROL_VERSION` stays 1.0.0.29. Control edits are
  verified by an offline compile and the hang gate.
- **The prune requires control ≥ N (MINOR).** After the version handshake, and before any mutant call, `on` and
  `shadow` are REFUSED by name on an older control app (`bc-reach-prune-control-too-old`), naming the server's
  version and N. There is never a silent fallback.
- **DO's servers (bc4, bc5) keep Control 1.0.0.29 while DOTests runs.** Until DOTests ends:
  - the prune is not used on DO servers;
  - DOTests' runs leave the flag off;
  - step 4 of §8 needs a DO-capable server with control ≥ N: bc4 or bc5 after DOTests, or another one by the owner's
    and lethal-bugs' decision;
  - bc1–bc3 take N as usual, which is enough for every fixture gate and for the shadow smoke test on fixtures.

## 6. P1-warm and the A/B

**`LETHAL_BC_REACH_PRUNE=shadow`:**
- replays run, decisions are computed and recorded per mutant, and NOTHING is dropped;
- each mutant runs in its planned calls at the prune's ceiling;
- its own warm `reachedBy` is recorded.

**`LETHAL_BC_REACH_PRUNE=plan`** (addendum, PR-606, orchestrator ruling 2026-12-02): the planner alone. Each mutant
runs in its planned calls at the prune's ceiling and P, with the same refusals as `shadow`, but no replay and no
decision. It is leg A1's knob, so A1 differs from A only in the replays. `on` is refused by name until the acting
half (drops, audit, attestation) is built.

**The legs.** All run on one DO-capable server with control ≥ N, the same LethAL commit, the same baseline, and PR-577
r2 §8's slice:
- **A:** `shadow`, at ceiling 420 s and P = 30 s (revision 4a);
- **B:** `on`, at the same ceiling and P, with the audit share 10;
- **A1:** `plan`, at the same ceiling and P (planned calls, no replays);
- **A0:** off, at today's defaults.

What each comparison shows (delta M7):
- **A0 against A1** shows what the new LAYOUT alone moves.
- **A1 against A** shows what the REPLAYS alone move: their extra unmutated calls, and state that is not rolled back.
- **A against B** shows the prune alone.

Layout and replay moves are reported per key and need the orchestrator's ruling before the settings can be a
default. They are never counted as prune differences.
- **Determinism:** A runs twice on Subscribers and E-Documents (A′), as r2 §8 requires, and so does A1.
- **Replay rows** are never fed to the tier-slowdown monitor (PR-466). Their coverage overhead must not trip
  `--tier-slowdown-stop` (delta M6).

**P1-warm, read from A (S6):**
- **The denominator** is ALL warm pairs of ALL eligible codeunit mutants in the slice. A pair counts against the 80%
  floor when it is undecided: no replay, a non-pass replay, a deviated layout, a key with disagreeing replays, or a
  null `bcReachLine`.
- **Pass:**
  1. 0 pairs where the mutant's warm run reached and the union of §3 says "not reached";
  2. at least 80% of the denominator decided;
  3. 0 shadow KILLS whose killer is in the set the rules would have dropped (S6);
  4. the replay double-run of §3 reported, with its rule pre-committed before B.

**B against A:** PR-577 r2 §8's criteria, unchanged. The predicted-move list is regenerated from A's shadow decisions,
and it is expected to be empty: order-dependent sequences give no evidence.

## 7. Cost and saving: an UPPER bound, re-stated from the shadow run (MINOR)

- **Replays:** about 7,100 s of test time for one replay per covering set (`warm-cost.out`, eligible mutants).
  - Ordered sequences add up to 1.9 times that (`sequences.out`).
  - It must be scaled up for coverage overhead, which §8 step 0 measures.
  - So, about 9,300–13,500 s.
- **Saving:** SUFFIX on codeunits drops about 35,100 s (PR-577 r2 §9), less the union's kept pairs and the keys with
  no evidence. Under revision 4a's 420 s / 30 s plan, no survivor sequence's plan would cap on PR-427's data (§3.1).
- **Sessions:** revision 4a's plan sends about 4,300 calls for those survivors, against about 3,000 today (§3.1). That is
  about 1,300 more calls, at about a second each, a small added cost against the saving.
- **So the net is at most about 22,000–26,000 s per partner-project run of these areas,** before the audit's tenth.
  - Calls, `foreach` and `exit` joined the allowlist after PR-587's probe (PR-588), so that project's common kinds are decided.
  - The real figure is re-stated from A's shadow decisions, per kind.
  - B's wall time against A's and A0's is reported per area.

## 8. Build order (each with red tests, review, gates)

0. **Measure (BC, bc1–bc3, invented AL; after step 1's control N is on that server):**
   - ~~a RunMany call lasting at least 700 s completes at `--request-ceiling-ms` 900000~~ REFUSED by BC's 480 s
     operation limit (PR-590, `bc2`, revision 4). In its place: DONE on `bc2`, a 405 s call at
     `--request-ceiling-ms` 450000 completed, answered and unstopped, with 0 locked renews (78 renews). 405 s is also
     inside revision 4a's open-request limit of 450 s (ceiling 420 s plus grace);
   - DONE on `bc2` under control 1.0.0.34 (PR-590): the sentinel (exactly 2 hits per method), the overhead (about 30 ms
     per method) and the line match (94 of 94);
   - the sentinel is hit per method in a 3-method call;
   - the coverage overhead per method, from the R1290 probe through RunMany coverage;
   - the probe's per-method lines match its single-call lines.
   - **DONE (PR-587, 2026-12-01; PR-588 added the kinds).** The probe is extended first (cold, single-call coverage is
     enough, so this can run before control N). It adds
     a statement call `Helper(A);`, a method call `R.Init();`, a `foreach` as a statement AND as a body's first
     statement, `exit` in several shapes, `end else if` chains, and a multi-line `if` condition. A kind goes on the
     allowlist only when a probe mutant has it as its reach statement and the cold line is hit.
1. **The control app:**
   - RunMany per-method coverage by a new action or a JSON field, plus the control-driven sentinel and `elapsedMs`;
   - `MaxRunBoundMs` 960000;
   - the version bump, the offline compile, the hang gate, and publishing to bc1–bc3 by the setup pins. DO servers are
     untouched.
2. **`bcReachLine`:** PR-586, lethal-code, in progress.
3. **The runner:**
   - the replay, with its key and cache table;
   - the planner and its ceiling rule;
   - deviation detection by `sessionId` and the cap edge;
   - the union evidence;
   - `shadow`;
   - the control-version refusal;
   - the hybrid gate's refusal;
   - the report fields.
   - Then the fixture gates and a shadow smoke run on a fixture.
4. **P1-warm (leg A, plus A′), and legs A1 (plus its twin) and A0,** on a DO-capable server with control ≥ N. Stop if
   P1-warm fails.
5. **Leg B,** then the verdict. The default stays off, and the orchestrator decides.
