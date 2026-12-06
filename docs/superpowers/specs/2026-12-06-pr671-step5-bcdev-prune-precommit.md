# PR-671 step 5: `itest:bcdev-prune`, the hand-derived pre-commitment (spec r10 section 6)

Status: HAND TABLE, committed before any run of any leg and before the al-runner-v3 cross-check (orchestrator's rule,
2026-12-06: v3 runs after this commit, and every disagreement is listed separately with its reasoning; this table is
never edited toward v3 without saying why). It goes to an Opus review before any bc1 lease. Author: lethal-preproc.

**The fixture:** `fixtures/sandbox-prune` and `fixtures/sandbox-prune-tests` at `lethal/pr-671` 6200cc370 (built by
hand, alc 18.1.43.24897, no warnings; in no symbol tar until R1364's trigger).

## 1. How the table was derived

- **Mutants:** the planner's own output (`instrumentOneFile` over the target's four files, after dedup), 115 sites in
  ONE batch, ids M0001-M0115 in file order (Carry, Logic, Stamp, State), then start offset, then operator name. The
  site key is `file|startLine|operator|startIndex|endIndex`, as `orchestrator.ts` builds `pruneSiteKey`.
- **Reach:** each mutant's reach statement and BC reach statement from the same planner run (`reachLine`,
  `bcReachLine`). Every one is decided except M0043 and M0055 (`case` branch blocks, grain `enclosing`, no reach
  line): **ineligible** (`ineligibleBecause`: `not-statement-grain`; amendment 1), so never decided and never pruned,
  and left out of the qualification's eligible rows. Which tests run that statement unmutated is read from the AL by
  hand.
- **Covering sets S:** procedure grain, from which target procedures each test calls (by hand). **Order**
  (`orderCoveringTests`): kills in the mutant's procedure (most first), then fewest members covered, then the name.
  Every P test covers 2 members (`Stamp` and one `Carry` procedure); T05 covers 2 and T06, T07 cover 3.
- **The kill ledger matters once:** M0099's kill by P2Read moves P2 first for every later `Stamp` mutant
  (M0100-M0110), which is why the later SC mutants survive in every leg (P2 reads before P1 stamps).
- **Layout** (planCalls, P = 30 s, 30 ms per method): every Logic and State S is one call; `Read` is [P2,P3],[P4];
  `Stamp` is [P1,P2,P3],[P4], then [P2,P1,P3],[P4] after M0099.
- **Verdicts and killers:** by evaluating each mutated procedure against its tests by hand. A kill is `killed` only
  after R577's unmutated confirmation passes and the reproduction under the mutant (alone, or its call's prefix at
  k > 1) fails again; for every kill below, both hold by the same evaluation.
- **Audit picks:** `pruneAuditPicked(siteKey, N)`, computed offline over the table's pruned survivors.
- **Not knowable offline, so not pre-committed as figures:** times (each leg's run time, `skippedMs`) and which
  reuse-evidence keys the PR-653 audit picks (they hash the server's lineage). The fixture is sized so neither can
  change a decision: see section 3.

## 2. Assumptions the review should check (each one, if wrong, moves named rows)

- A1. The planner's ids and site keys equal the live run's (same code path; the file key is `src/<file>.al`).
- A2. Members per test count only target procedures; the test codeunit's local `Fill` is not a member.
- A3. Any covered run of the batch makes the attestation ledger clean (`feedAttestation`); M0001's first covered
  run is one, so no E0 mutant of an acting file is `e0-unattested` (the first acting mutant is M0005).
- A4. A walk-audited (hash-picked) pruned survivor runs its full S and is not "stopped"; its decision still counts.
- A5. Batch-end candidates are SUFFIX-C survivors first, then E0 ones, in run order (`batchEndAuditCandidates`), and
  only for a file with no conclusive walk audit in the batch.
- A6. SingleInstance state is carried to the next test of the same call and is gone in the next call (spec section
  6's step 0, measured on bc1).

## 3. Per-leg figures

Common to every leg: 115 rows; **63 killed, 52 survived, 0 error, 0 no-coverage**; killer and kill position as in the
table; **batch `od` empty** (every test passes alone and in any order). Criterion 1 (ON = REF on verdict,
`killingTest`, cause and `killPosition`) is checked on all 115 rows in each `on` leg.

- **REF (`plan`):** the table's verdicts; no replay, no decision.
- **SEED (`shadow`, double replay, scratch store):** the same verdicts (a shadow walk is unpruned). Qualification rows
  written: Logic 87 eligible (amendment 1: M0043 and M0055 are ineligible), 25 E0, 0 SUFFIX-C; Stamp 17, 2, 8; Carry 4, 0, 0; State 5, 0, 0.
- **Qualification in every `on` leg:** Logic and Stamp act; Carry and State are **never acted on** (rule 2: 0 rows
  with E0 or SUFFIX-C; criterion 6's population, two files). Why Logic's and Stamp's nets are positive whatever the
  reuse audit picks: Logic skips 25 E0 rows of about 1 s each (T01-T03 sleep 1 s), times (1 - 1/N), at least 20 s at
  N = 5; its worst charge is ceil(h/4) audited keys of one replay each (h is about 10 hits: at most 3 keys of about
  1-2 s). Stamp skips 2 E0 rows of about 32 s and 8 SUFFIX-C rows of about 16 s, about 190 s, against at most 2 keys of
  about 32 s.
- **ON (N = 10):** decisions E0 27, SUFFIX-C 8. Walk audits (hash picks): **M0020, M0039, M0056** (Logic), each a full
  run of its one test, match. No Stamp survivor is picked, so **one batch-end audit, Stamp's M0098** (its full S,
  mutated: P1 to P4 all pass), match. Stopped pruned survivors: Logic 22, Stamp 9 (M0098, M0100-M0105, M0109, M0110):
  **31**. 0 mismatch, 0 `prune-unchecked`, 0 disqualified file.
- **ON-AUDIT (N = 5):** walk audits **M0020, M0039, M0056, M0104, M0105** (K = 5, both acting files), all match; no
  batch-end audit (both files audited conclusively). Stopped: Logic 22, Stamp 7: **29**.
- **ON-MIN (N = 100):** no pick. **Two batch-end audits, one per acting file: Logic's M0015 (its first E0 survivor, no
  SUFFIX-C one exists) and Stamp's M0098**, both match, and neither writes a `mutants` or `test_results` row or a
  kill-ledger entry. Stopped: Logic 25, Stamp 9: **34**.

**The populations (mantra 9; each above 0):**
- criterion 2, REF kills whose ON decision is SUFFIX-C with a dropped tail: **1, M0099**, killed in ON by P2Read at
  position 2 of call 1, the same-call reader, with P4 dropped; 0 dropped kills.
- criterion 3: E0 27, SUFFIX-C 8, stopped as above per leg.
- criterion 4: 5 walk audits in ON-AUDIT.
- criterion 5: 1 batch-end audit per acting file in ON-MIN.
- criterion 6: 2 never-acted files.

**Cost** (estimate): REF about 10 min (14 Stamp survivors walk about 32 s each), SEED about 13 min, each `on` leg
about 5 to 6 min, plus baselines: about 40 min on bc1.

## 4. Condition 1 (the tests app) and condition 4 (the server proof)

- The gate pins the hand build: it refuses by name unless the run's `testAppHash` equals the identity recorded on its
  gate page (with the alc version and both apps' sha256). Red checks: a tests app with a changed body is refused; the
  recorded build is admitted. The first live step, before any figure counts, publishes the build and records its
  identity.
- The first proof is on `bc1`. The figures count only after they are recorded (R332) and reproduced per mutant on bc1;
  the landing adds `itest:bcdev-prune` to bc1's row of docs/gates/servers.md with its log.

## 5. The per-mutant table

Columns: site key; mutation; S in order, and its planned calls; which tests reach the mutant's statement unmutated;
the decision; REF's verdict and killer (position in S); and what each `on` leg does with the mutant ("plan walk": its
file does not act; "full": the decision prunes nothing; "stopped": a pruned survivor).

| id | site key | mutation | S (order) and calls | reach | decision | REF verdict | killer (pos) | ON (N=10) | ON-AUDIT (N=5) | ON-MIN (N=100) |
|---|---|---|---|---|---|---|---|---|---|---|
| M0001 | `src/PruneCarry.al\|11\|lethal.empty-block\|319\|352` | begin Value := V; end => begin end | P1; [P1] | all | none | survived | - | plan walk | plan walk | plan walk |
| M0002 | `src/PruneCarry.al\|12\|lethal.remove-assignment\|333\|343` | Value := V => (del) | P1; [P1] | all | none | survived | - | plan walk | plan walk | plan walk |
| M0003 | `src/PruneCarry.al\|16\|lethal.empty-block\|389\|423` | begin exit(Value); end => begin end | P2,P3,P4; [P2,P3],[P4] | all | none | survived | - | plan walk | plan walk | plan walk |
| M0004 | `src/PruneCarry.al\|17\|lethal.return-value\|403\|414` | exit(Value) => exit(0) | P2,P3,P4; [P2,P3],[P4] | all | none | survived | - | plan walk | plan walk | plan walk |
| M0005 | `src/PruneLogic.al\|9\|lethal.empty-block\|363\|691` | begin if Mode = 1 then begin R => begin end | T01; [T01] | all | none | killed | T01ScoreMode1 (1) | full | full | full |
| M0006 | `src/PruneLogic.al\|10\|lethal.negate-conditional\|380\|388` | Mode = 1 => Mode <> 1 | T01; [T01] | all | none | killed | T01ScoreMode1 (1) | full | full | full |
| M0007 | `src/PruneLogic.al\|10\|lethal.shift-integer\|387\|388` | 1 => 2 | T01; [T01] | all | none | killed | T01ScoreMode1 (1) | full | full | full |
| M0008 | `src/PruneLogic.al\|10\|lethal.empty-block\|394\|569` | begin Result := Result + 3; if => begin end | T01; [T01] | all | none | killed | T01ScoreMode1 (1) | full | full | full |
| M0009 | `src/PruneLogic.al\|11\|lethal.remove-assignment\|412\|432` | Result := Result + 3 => (del) | T01; [T01] | all | none | killed | T01ScoreMode1 (1) | full | full | full |
| M0010 | `src/PruneLogic.al\|11\|lethal.delete-additive-right\|422\|432` | Result + 3 => Result | T01; [T01] | all | none | killed | T01ScoreMode1 (1) | full | full | full |
| M0011 | `src/PruneLogic.al\|11\|lethal.swap-additive\|422\|432` | Result + 3 => Result - 3 | T01; [T01] | all | none | killed | T01ScoreMode1 (1) | full | full | full |
| M0012 | `src/PruneLogic.al\|12\|lethal.condition-true\|449\|457` | Mode = 2 => true | T01; [T01] | all | none | killed | T01ScoreMode1 (1) | full | full | full |
| M0013 | `src/PruneLogic.al\|12\|lethal.negate-conditional\|449\|457` | Mode = 2 => Mode <> 2 | T01; [T01] | all | none | killed | T01ScoreMode1 (1) | full | full | full |
| M0014 | `src/PruneLogic.al\|12\|lethal.shift-integer\|456\|457` | 2 => 3 | T01; [T01] | all | none | survived | - | full | full | full |
| M0015 | `src/PruneLogic.al\|12\|lethal.empty-block\|463\|522` | begin Result := Result + 5; en => begin end | T01; [T01] | none | E0 | survived | - | stopped | stopped | stopped; batch-end audit |
| M0016 | `src/PruneLogic.al\|13\|lethal.remove-assignment\|485\|505` | Result := Result + 5 => (del) | T01; [T01] | none | E0 | survived | - | stopped | stopped | stopped |
| M0017 | `src/PruneLogic.al\|13\|lethal.delete-additive-right\|495\|505` | Result + 5 => Result | T01; [T01] | none | E0 | survived | - | stopped | stopped | stopped |
| M0018 | `src/PruneLogic.al\|13\|lethal.swap-additive\|495\|505` | Result + 5 => Result - 5 | T01; [T01] | none | E0 | survived | - | stopped | stopped | stopped |
| M0019 | `src/PruneLogic.al\|15\|lethal.remove-assignment\|536\|556` | Result := Result * X => (del) | T01; [T01] | all | none | killed | T01ScoreMode1 (1) | full | full | full |
| M0020 | `src/PruneLogic.al\|16\|lethal.empty-block\|575\|660` | begin Result := Result - 4; Re => begin end | T01; [T01] | none | E0 | survived | - | audited (walk), full | audited (walk), full | stopped |
| M0021 | `src/PruneLogic.al\|17\|lethal.remove-assignment\|593\|613` | Result := Result - 4 => (del) | T01; [T01] | none | E0 | survived | - | stopped | stopped | stopped |
| M0022 | `src/PruneLogic.al\|17\|lethal.delete-additive-right\|603\|613` | Result - 4 => Result | T01; [T01] | none | E0 | survived | - | stopped | stopped | stopped |
| M0023 | `src/PruneLogic.al\|17\|lethal.swap-additive\|603\|613` | Result - 4 => Result + 4 | T01; [T01] | none | E0 | survived | - | stopped | stopped | stopped |
| M0024 | `src/PruneLogic.al\|18\|lethal.remove-assignment\|627\|647` | Result := Result * 2 => (del) | T01; [T01] | none | E0 | survived | - | stopped | stopped | stopped |
| M0025 | `src/PruneLogic.al\|20\|lethal.return-value\|670\|682` | exit(Result) => exit(0) | T01; [T01] | all | none | killed | T01ScoreMode1 (1) | full | full | full |
| M0026 | `src/PruneLogic.al\|26\|lethal.empty-block\|784\|1027` | begin if Mode = 1 then begin I => begin end | T02; [T02] | all | none | killed | T02BigMode1 (1) | full | full | full |
| M0027 | `src/PruneLogic.al\|27\|lethal.negate-conditional\|801\|809` | Mode = 1 => Mode <> 1 | T02; [T02] | all | none | killed | T02BigMode1 (1) | full | full | full |
| M0028 | `src/PruneLogic.al\|27\|lethal.shift-integer\|808\|809` | 1 => 2 | T02; [T02] | all | none | killed | T02BigMode1 (1) | full | full | full |
| M0029 | `src/PruneLogic.al\|27\|lethal.empty-block\|815\|946` | begin IsBig := X > 10; if Mode => begin end | T02; [T02] | all | none | killed | T02BigMode1 (1) | full | full | full |
| M0030 | `src/PruneLogic.al\|28\|lethal.remove-assignment\|833\|848` | IsBig := X > 10 => (del) | T02; [T02] | all | none | killed | T02BigMode1 (1) | full | full | full |
| M0031 | `src/PruneLogic.al\|28\|lethal.conditional-boundary\|842\|848` | X > 10 => X >= 10 | T02; [T02] | all | none | killed | T02BigMode1 (1) | full | full | full |
| M0032 | `src/PruneLogic.al\|29\|lethal.condition-true\|865\|873` | Mode = 3 => true | T02; [T02] | all | none | killed | T02BigMode1 (1) | full | full | full |
| M0033 | `src/PruneLogic.al\|29\|lethal.negate-conditional\|865\|873` | Mode = 3 => Mode <> 3 | T02; [T02] | all | none | killed | T02BigMode1 (1) | full | full | full |
| M0034 | `src/PruneLogic.al\|29\|lethal.shift-integer\|872\|873` | 3 => 4 | T02; [T02] | all | none | survived | - | full | full | full |
| M0035 | `src/PruneLogic.al\|29\|lethal.empty-block\|879\|933` | begin IsBig := X > 20; end => begin end | T02; [T02] | none | E0 | survived | - | stopped | stopped | stopped |
| M0036 | `src/PruneLogic.al\|30\|lethal.remove-assignment\|901\|916` | IsBig := X > 20 => (del) | T02; [T02] | none | E0 | survived | - | stopped | stopped | stopped |
| M0037 | `src/PruneLogic.al\|30\|lethal.conditional-boundary\|910\|916` | X > 20 => X >= 20 | T02; [T02] | none | E0 | survived | - | stopped | stopped | stopped |
| M0038 | `src/PruneLogic.al\|32\|lethal.empty-block\|952\|997` | begin IsBig := X < 0; end => begin end | T02; [T02] | none | E0 | survived | - | stopped | stopped | stopped |
| M0039 | `src/PruneLogic.al\|33\|lethal.remove-assignment\|970\|984` | IsBig := X < 0 => (del) | T02; [T02] | none | E0 | survived | - | audited (walk), full | audited (walk), full | stopped |
| M0040 | `src/PruneLogic.al\|33\|lethal.conditional-boundary\|979\|984` | X < 0 => X <= 0 | T02; [T02] | none | E0 | survived | - | stopped | stopped | stopped |
| M0041 | `src/PruneLogic.al\|35\|lethal.return-value\|1007\|1018` | exit(IsBig) => exit(not (IsBig)) | T02; [T02] | all | none | killed | T02BigMode1 (1) | full | full | full |
| M0042 | `src/PruneLogic.al\|41\|lethal.empty-block\|1122\|1578` | begin case Kind of 1: begin To => begin end | T03; [T03] | all | none | killed | T03TallyKind1 (1) | full | full | full |
| M0043 | `src/PruneLogic.al\|44\|lethal.empty-block\|1180\|1395` | begin Total := Total + N; if N => begin end | T03; [T03] | enclosing grain | ineligible | killed | T03TallyKind1 (1) | full | full | full |
| M0044 | `src/PruneLogic.al\|45\|lethal.remove-assignment\|1206\|1224` | Total := Total + N => (del) | T03; [T03] | all | none | killed | T03TallyKind1 (1) | full | full | full |
| M0045 | `src/PruneLogic.al\|45\|lethal.delete-additive-left\|1215\|1224` | Total + N => N | T03; [T03] | all | none | survived | - | full | full | full |
| M0046 | `src/PruneLogic.al\|45\|lethal.delete-additive-right\|1215\|1224` | Total + N => Total | T03; [T03] | all | none | killed | T03TallyKind1 (1) | full | full | full |
| M0047 | `src/PruneLogic.al\|45\|lethal.swap-additive\|1215\|1224` | Total + N => Total - N | T03; [T03] | all | none | killed | T03TallyKind1 (1) | full | full | full |
| M0048 | `src/PruneLogic.al\|46\|lethal.condition-true\|1249\|1254` | N < 0 => true | T03; [T03] | all | none | killed | T03TallyKind1 (1) | full | full | full |
| M0049 | `src/PruneLogic.al\|46\|lethal.conditional-boundary\|1249\|1254` | N < 0 => N <= 0 | T03; [T03] | all | none | survived | - | full | full | full |
| M0050 | `src/PruneLogic.al\|46\|lethal.empty-block\|1260\|1334` | begin Total := Total - 50; end => begin end | T03; [T03] | none | E0 | survived | - | stopped | stopped | stopped |
| M0051 | `src/PruneLogic.al\|47\|lethal.remove-assignment\|1290\|1309` | Total := Total - 50 => (del) | T03; [T03] | none | E0 | survived | - | stopped | stopped | stopped |
| M0052 | `src/PruneLogic.al\|47\|lethal.delete-additive-right\|1299\|1309` | Total - 50 => Total | T03; [T03] | none | E0 | survived | - | stopped | stopped | stopped |
| M0053 | `src/PruneLogic.al\|47\|lethal.swap-additive\|1299\|1309` | Total - 50 => Total + 50 | T03; [T03] | none | E0 | survived | - | stopped | stopped | stopped |
| M0054 | `src/PruneLogic.al\|49\|lethal.remove-assignment\|1356\|1374` | Total := Total * 3 => (del) | T03; [T03] | all | none | killed | T03TallyKind1 (1) | full | full | full |
| M0055 | `src/PruneLogic.al\|52\|lethal.empty-block\|1428\|1535` | begin Total := Total - N; Tota => begin end | T03; [T03] | enclosing grain | ineligible | survived | - | full | full | full |
| M0056 | `src/PruneLogic.al\|53\|lethal.remove-assignment\|1454\|1472` | Total := Total - N => (del) | T03; [T03] | none | E0 | survived | - | audited (walk), full | audited (walk), full | stopped |
| M0057 | `src/PruneLogic.al\|53\|lethal.delete-additive-right\|1463\|1472` | Total - N => Total | T03; [T03] | none | E0 | survived | - | stopped | stopped | stopped |
| M0058 | `src/PruneLogic.al\|53\|lethal.swap-additive\|1463\|1472` | Total - N => Total + N | T03; [T03] | none | E0 | survived | - | stopped | stopped | stopped |
| M0059 | `src/PruneLogic.al\|54\|lethal.remove-assignment\|1494\|1514` | Total := Total + 100 => (del) | T03; [T03] | none | E0 | survived | - | stopped | stopped | stopped |
| M0060 | `src/PruneLogic.al\|54\|lethal.delete-additive-right\|1503\|1514` | Total + 100 => Total | T03; [T03] | none | E0 | survived | - | stopped | stopped | stopped |
| M0061 | `src/PruneLogic.al\|54\|lethal.swap-additive\|1503\|1514` | Total + 100 => Total - 100 | T03; [T03] | none | E0 | survived | - | stopped | stopped | stopped |
| M0062 | `src/PruneLogic.al\|57\|lethal.return-value\|1558\|1569` | exit(Total) => exit(0) | T03; [T03] | all | none | killed | T03TallyKind1 (1) | full | full | full |
| M0063 | `src/PruneLogic.al\|63\|lethal.empty-block\|1659\|1828` | begin if X > 0 then begin Resu => begin end | T04; [T04] | all | none | killed | T04ClampPositive (1) | full | full | full |
| M0064 | `src/PruneLogic.al\|64\|lethal.condition-true\|1676\|1681` | X > 0 => true | T04; [T04] | all | none | survived | - | full | full | full |
| M0065 | `src/PruneLogic.al\|64\|lethal.conditional-boundary\|1676\|1681` | X > 0 => X >= 0 | T04; [T04] | all | none | survived | - | full | full | full |
| M0066 | `src/PruneLogic.al\|64\|lethal.empty-block\|1687\|1797` | begin Result := X; Result := R => begin end | T04; [T04] | all | none | killed | T04ClampPositive (1) | full | full | full |
| M0067 | `src/PruneLogic.al\|65\|lethal.remove-assignment\|1705\|1716` | Result := X => (del) | T04; [T04] | all | none | killed | T04ClampPositive (1) | full | full | full |
| M0068 | `src/PruneLogic.al\|66\|lethal.remove-assignment\|1730\|1750` | Result := Result + 1 => (del) | T04; [T04] | all | none | killed | T04ClampPositive (1) | full | full | full |
| M0069 | `src/PruneLogic.al\|66\|lethal.delete-additive-right\|1740\|1750` | Result + 1 => Result | T04; [T04] | all | none | killed | T04ClampPositive (1) | full | full | full |
| M0070 | `src/PruneLogic.al\|66\|lethal.swap-additive\|1740\|1750` | Result + 1 => Result - 1 | T04; [T04] | all | none | killed | T04ClampPositive (1) | full | full | full |
| M0071 | `src/PruneLogic.al\|67\|lethal.remove-assignment\|1764\|1784` | Result := Result * 2 => (del) | T04; [T04] | all | none | killed | T04ClampPositive (1) | full | full | full |
| M0072 | `src/PruneLogic.al\|69\|lethal.return-value\|1807\|1819` | exit(Result) => exit(0) | T04; [T04] | all | none | killed | T04ClampPositive (1) | full | full | full |
| M0073 | `src/PruneLogic.al\|76\|lethal.empty-block\|1947\|2097` | begin if State.IsArmed() then  => begin end | T06; [T06] | all | none | killed | T06LateArmed (1) | full | full | full |
| M0074 | `src/PruneLogic.al\|77\|lethal.condition-true\|1964\|1979` | State.IsArmed() => true | T06; [T06] | all | none | survived | - | full | full | full |
| M0075 | `src/PruneLogic.al\|77\|lethal.negate-guard\|1964\|1979` | State.IsArmed() => not (State.IsArmed()) | T06; [T06] | all | none | killed | T06LateArmed (1) | full | full | full |
| M0076 | `src/PruneLogic.al\|77\|lethal.empty-block\|1985\|2066` | begin Result := N + 10; Result => begin end | T06; [T06] | all | none | killed | T06LateArmed (1) | full | full | full |
| M0077 | `src/PruneLogic.al\|78\|lethal.remove-assignment\|2003\|2019` | Result := N + 10 => (del) | T06; [T06] | all | none | killed | T06LateArmed (1) | full | full | full |
| M0078 | `src/PruneLogic.al\|78\|lethal.delete-additive-right\|2013\|2019` | N + 10 => N | T06; [T06] | all | none | killed | T06LateArmed (1) | full | full | full |
| M0079 | `src/PruneLogic.al\|78\|lethal.swap-additive\|2013\|2019` | N + 10 => N - 10 | T06; [T06] | all | none | killed | T06LateArmed (1) | full | full | full |
| M0080 | `src/PruneLogic.al\|79\|lethal.remove-assignment\|2033\|2053` | Result := Result * 2 => (del) | T06; [T06] | all | none | killed | T06LateArmed (1) | full | full | full |
| M0081 | `src/PruneLogic.al\|81\|lethal.return-value\|2076\|2088` | exit(Result) => exit(0) | T06; [T06] | all | none | killed | T06LateArmed (1) | full | full | full |
| M0082 | `src/PruneLogic.al\|88\|lethal.empty-block\|2219\|2368` | begin if State.IsArmed() then  => begin end | T07; [T07] | all | none | killed | T07LateMixArmed (1) | full | full | full |
| M0083 | `src/PruneLogic.al\|89\|lethal.condition-true\|2236\|2251` | State.IsArmed() => true | T07; [T07] | all | none | survived | - | full | full | full |
| M0084 | `src/PruneLogic.al\|89\|lethal.negate-guard\|2236\|2251` | State.IsArmed() => not (State.IsArmed()) | T07; [T07] | all | none | killed | T07LateMixArmed (1) | full | full | full |
| M0085 | `src/PruneLogic.al\|89\|lethal.empty-block\|2257\|2337` | begin Result := N - 2; Result  => begin end | T07; [T07] | all | none | killed | T07LateMixArmed (1) | full | full | full |
| M0086 | `src/PruneLogic.al\|90\|lethal.remove-assignment\|2275\|2290` | Result := N - 2 => (del) | T07; [T07] | all | none | killed | T07LateMixArmed (1) | full | full | full |
| M0087 | `src/PruneLogic.al\|90\|lethal.delete-additive-right\|2285\|2290` | N - 2 => N | T07; [T07] | all | none | killed | T07LateMixArmed (1) | full | full | full |
| M0088 | `src/PruneLogic.al\|90\|lethal.swap-additive\|2285\|2290` | N - 2 => N + 2 | T07; [T07] | all | none | killed | T07LateMixArmed (1) | full | full | full |
| M0089 | `src/PruneLogic.al\|91\|lethal.remove-assignment\|2304\|2324` | Result := Result + N => (del) | T07; [T07] | all | none | killed | T07LateMixArmed (1) | full | full | full |
| M0090 | `src/PruneLogic.al\|91\|lethal.delete-additive-left\|2314\|2324` | Result + N => N | T07; [T07] | all | none | killed | T07LateMixArmed (1) | full | full | full |
| M0091 | `src/PruneLogic.al\|91\|lethal.delete-additive-right\|2314\|2324` | Result + N => Result | T07; [T07] | all | none | killed | T07LateMixArmed (1) | full | full | full |
| M0092 | `src/PruneLogic.al\|91\|lethal.swap-additive\|2314\|2324` | Result + N => Result - N | T07; [T07] | all | none | killed | T07LateMixArmed (1) | full | full | full |
| M0093 | `src/PruneLogic.al\|93\|lethal.return-value\|2347\|2359` | exit(Result) => exit(0) | T07; [T07] | all | none | killed | T07LateMixArmed (1) | full | full | full |
| M0094 | `src/PruneStamp.al\|11\|lethal.empty-block\|414\|611` | begin if Mode = 1 then begin V => begin end | P1,P2,P3,P4; [P1,P2,P3],[P4] | all | none | survived | - | full | full | full |
| M0095 | `src/PruneStamp.al\|12\|lethal.condition-true\|431\|439` | Mode = 1 => true | P1,P2,P3,P4; [P1,P2,P3],[P4] | all | none | survived | - | full | full | full |
| M0096 | `src/PruneStamp.al\|12\|lethal.negate-conditional\|431\|439` | Mode = 1 => Mode <> 1 | P1,P2,P3,P4; [P1,P2,P3],[P4] | all | none | survived | - | full | full | full |
| M0097 | `src/PruneStamp.al\|12\|lethal.shift-integer\|438\|439` | 1 => 2 | P1,P2,P3,P4; [P1,P2,P3],[P4] | all | none | survived | - | full | full | full |
| M0098 | `src/PruneStamp.al\|12\|lethal.empty-block\|445\|532` | begin V := 7; V := V + 1; Carr => begin end | P1,P2,P3,P4; [P1,P2,P3],[P4] | P1 | SUFFIX-C (drop [P4]) | survived | - | stopped; batch-end audit | stopped | stopped; batch-end audit |
| M0099 | `src/PruneStamp.al\|13\|lethal.remove-assignment\|463\|469` | V := 7 => (del) | P1,P2,P3,P4; [P1,P2,P3],[P4] | P1 | SUFFIX-C (drop [P4]) | killed | P2Read (2) | killed in c(r) | killed in c(r) | killed in c(r) |
| M0100 | `src/PruneStamp.al\|13\|lethal.shift-integer\|468\|469` | 7 => 8 | P2,P1,P3,P4; [P2,P1,P3],[P4] | P1 | SUFFIX-C (drop [P4]) | survived | - | stopped | stopped | stopped |
| M0101 | `src/PruneStamp.al\|14\|lethal.remove-assignment\|483\|493` | V := V + 1 => (del) | P2,P1,P3,P4; [P2,P1,P3],[P4] | P1 | SUFFIX-C (drop [P4]) | survived | - | stopped | stopped | stopped |
| M0102 | `src/PruneStamp.al\|14\|lethal.delete-additive-right\|488\|493` | V + 1 => V | P2,P1,P3,P4; [P2,P1,P3],[P4] | P1 | SUFFIX-C (drop [P4]) | survived | - | stopped | stopped | stopped |
| M0103 | `src/PruneStamp.al\|14\|lethal.swap-additive\|488\|493` | V + 1 => V - 1 | P2,P1,P3,P4; [P2,P1,P3],[P4] | P1 | SUFFIX-C (drop [P4]) | survived | - | stopped | stopped | stopped |
| M0104 | `src/PruneStamp.al\|15\|lethal.void-method-call\|507\|519` | Carry.Put(V) => (del) | P2,P1,P3,P4; [P2,P1,P3],[P4] | P1 | SUFFIX-C (drop [P4]) | survived | - | stopped | audited (walk), full | stopped |
| M0105 | `src/PruneStamp.al\|15\|lethal.blank-argument\|517\|518` | V => 0 | P2,P1,P3,P4; [P2,P1,P3],[P4] | P1 | SUFFIX-C (drop [P4]) | survived | - | stopped | audited (walk), full | stopped |
| M0106 | `src/PruneStamp.al\|17\|lethal.condition-true\|545\|553` | Mode = 2 => true | P2,P1,P3,P4; [P2,P1,P3],[P4] | all | none | killed | P2Read (1) | full | full | full |
| M0107 | `src/PruneStamp.al\|17\|lethal.negate-conditional\|545\|553` | Mode = 2 => Mode <> 2 | P2,P1,P3,P4; [P2,P1,P3],[P4] | all | none | killed | P2Read (1) | full | full | full |
| M0108 | `src/PruneStamp.al\|17\|lethal.shift-integer\|552\|553` | 2 => 3 | P2,P1,P3,P4; [P2,P1,P3],[P4] | all | none | survived | - | full | full | full |
| M0109 | `src/PruneStamp.al\|17\|lethal.empty-block\|559\|602` | begin Carry.Put(5); end => begin end | P2,P1,P3,P4; [P2,P1,P3],[P4] | none | E0 | survived | - | stopped | stopped | stopped |
| M0110 | `src/PruneStamp.al\|18\|lethal.void-method-call\|577\|589` | Carry.Put(5) => (del) | P2,P1,P3,P4; [P2,P1,P3],[P4] | none | E0 | survived | - | stopped | stopped | stopped |
| M0111 | `src/PruneState.al\|9\|lethal.empty-block\|116\|152` | begin Armed := true; end => begin end | T05,T06,T07; [T05,T06,T07] | all | none | killed | T05ArmState (1) | plan walk | plan walk | plan walk |
| M0112 | `src/PruneState.al\|10\|lethal.remove-assignment\|130\|143` | Armed := true => (del) | T05,T06,T07; [T05,T06,T07] | all | none | killed | T05ArmState (1) | plan walk | plan walk | plan walk |
| M0113 | `src/PruneState.al\|10\|lethal.flip-boolean-literal\|139\|143` | true => false | T05,T06,T07; [T05,T06,T07] | all | none | killed | T05ArmState (1) | plan walk | plan walk | plan walk |
| M0114 | `src/PruneState.al\|14\|lethal.empty-block\|192\|226` | begin exit(Armed); end => begin end | T05,T06,T07; [T05,T06,T07] | all | none | killed | T05ArmState (1) | plan walk | plan walk | plan walk |
| M0115 | `src/PruneState.al\|15\|lethal.return-value\|206\|217` | exit(Armed) => exit(not (Armed)) | T05,T06,T07; [T05,T06,T07] | all | none | killed | T05ArmState (1) | plan walk | plan walk | plan walk |

Totals: 63 killed, 52 survived; decisions E0 27, SUFFIX-C 8, none 78, ineligible 2 (amendment 1).

## 6. Amendments after the Opus review (before any run; the hand table's verdicts, killers and positions unchanged)

The table was committed as aa1bcd0a3, then cross-checked with al-runner-v3 (`/coord/handoff/PR-671/5-v3-crosscheck.md`:
4 verdict and 1 position disagreement, all from v3's execution model; the table kept them) and reviewed by Opus
(read-only). No run of any leg has happened.

1. **(review MAJOR 1) M0043 and M0055 are `ineligible`, not undecided.** Their grain is `enclosing`, so the planner
   gives them no reach line, and `ineligibleBecause` (bc-reach-prune.ts) returns `not-statement-grain`; the
   qualification (`bc-prune-qualification.ts`) counts eligible rows only. Moves: their decision `none` to
   `ineligible`; SEED's Logic row 89 to 87 eligible; the totals' `none` 80 to 78 plus 2 ineligible. No verdict moves.
2. **(review MINOR 2) Which field each check reads.** Criterion 2's population is read from the ON row's SUFFIX-C
   decision and its dropped tail (`decisionC`, `droppedC`), never from `prunedTests`: M0099's walk ends at its kill
   in call 1 before any stop, so its `prunedTests` is empty, and a population built from it would be 0 (an
   empty-vs-empty pass). "0 dropped kills" is shown by M0099 killed by P2Read at position 2 in ON as in REF.
3. **(review MINOR 3) The gate's setup.** It passes `--selector-id 75149 --control-id 75148 --table-id 75147` (the
   default 79199 is outside the target's id range, AL0297). As built (amendment 6), it passes them to the session
   itself and reads `sandbox-app`'s connection, as `itest:bcdev-names` does (the target has no dependency), so the
   setup script is unchanged. It prints each pruned survivor's site key, and asserts every mutant's key and code
   against the table, so A1 is checked live.
4. **(review MINOR 4) Cost.** The Stamp sequence [P2,P1,P3,P4] exists only after M0099's kill, so batch start never
   lists it and it is a reuse miss in every `on` leg: M0100 pays one live replay (about 32 s), and the qualification
   charges it. Stamp's net stays positive (about 176 s x 0.8 - 64 s at N = 5). About 30 s more per `on` leg.
5. **(gate build, before any run) What the gate also asserts, pre-committed here.** Each leg's warning codes are
   exactly `stop-hung-sessions-off` (the legs build their backend without the stop, as `itest:bcdev-names` does;
   nothing else warns: no audit minimum missed, no mismatch). Every leg writes one prune row per mutant (115), and
   each `on` leg's `e0UnattestedByBatch` is empty (A3) and its `rewalked` 0. Each `on` leg starts from its own copy
   of SEED's evidence store. Each leg's proven test-app identity is the hand build's,
   `package:c2:23954e953b4f71276504fc29f09e3c7986be44ad4deea0424eaee3378a2a90cc` (condition 1; alc 18.1.43.24897;
   recorded on docs/gates/bcdev-prune.md with both apps' sha256).
6. **(gate code review, a7fe800bd; before any run) Fixes and what they add.** The review found the gate would fail a
   correct REF: it spelled test keys `75150::X`, but every prune row uses `pruneTestKey` (`75150.X`), and it counted the
   run's `(run)` and `(reuse-audit)` marker rows as mutants. Both fixed, with the criterion 5 leak check that the same
   spelling made pass on nothing; each fix red-checked. Added, pre-committed here: the two batch-end audits' own
   records ran their full S, every test passing (M0015: T01ScoreMode1; M0098: P1Stamp to P4Fill); the never-acted
   files are off for rule 2's reason exactly ("no E0 or SUFFIX-C row: never acted on"); criterion 2's (pruned walk,
   REF killer) pairs are printed, and are 0 by design (every stopped mutant is a REF survivor; the population is
   M0099's). The kill-ledger half of criterion 5 is covered by criterion 1: both batch-end audits match, so neither
   can record a kill, and a ledger entry would move later Stamp mutants' order and positions against REF.
   **The first live step** (condition 1): publish the hand build, then read the served tests package back once under
   the lease and compare its identity with the pin before the five legs run; the pin was computed from the local
   `.app`, never measured on a server.
7. **(bc1's first two record attempts, 2026-12-06; both stopped after REF, no baseline written) Two rulings.**
   - Condition 1 compares the PACKAGE identity: the run records it as `<pin>|closed-world:<tag>`
     (`guardedTestAppHash`, a fact about the app's dependents). A confirmed tag (`public`, `public+internal`) is
     admitted; a pending or revoked tag, or any other package, is refused (87f47cffe). The served tests app read
     back after publishing was byte-identical to the hand build (sha256 `aa991829…2f4b14`).
   - R577: all five legs are held to 2 killer rows per kill, R582's figure (the kill and its single reproduction;
     SEED's double replay runs unmutated). In an `on` leg a pruned-test leak would add a row, so the figure catches
     one too (c025ee3b6).
