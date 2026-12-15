# Second check of PR-748 step 1, by lethal-code (2026-12-14)

> Kept as written, beside the spec `2026-12-14-pr748-skip-unreached-mutants.md`. **The idea was not built** (the decision is on top of the spec). "The page" below is
> `/coord/handoff/PR-748/recommendation.md` in its first version, which was corrected afterwards. "This folder" is `/coord/handoff/PR-748/code-check/`.

**Verdict: the safety claim holds, on more data than the page uses. Two figures must change: E-Documents skips 17 mutants, not 8, and its
saving is several times what the page says. "Two of the three areas gain little" does not hold.**

My count was written and run before I read preproc's scripts. I had read the page. Offline, stores opened read-only. Scripts and outputs are in this folder.

## Safety: confirmed
- **312 distinct mutants would be skipped; every one has a measured `survived`, none a kill.** Nor did any run with a reach record reach one.
  0 of 312 gives an upper limit of about 1% (95%), if the sites were independent. They are not: they sit in 4 files.
- **A stricter test: did each kill's own killing test hit the line in the baseline?** Yes for every eligible kill, about 900 distinct ones.
- **PR-427's f4-b and edocs-b can be used.** PR-578's store holds the instrumented AL, so I corrected `repeat` lines from the text. That rule
  equals the stored `bcReachLine` on all 1,011 mutants of the three runs that have it. f4-b: 45 skipped, 0 killed (251 kills). edocs-b3: 109 skipped, 0 killed (262 kills).
- **My script can fail:** on the uncorrected line it loses 4 kills in f4-b, 1 in f4-a and 2 in edocs-a, the 7 of R1290.
- **Limits:** one app, 4 files. For 107 of edocs-b3's 109 and 26 of f4-a's 73 the verdict was carried by a resume, with no reach record. The small
  fixture apps (invented AL) also have no missed kill, but nothing is skipped there, so they say little.

## What differs
1. **E-Documents: 17, not 8.** `cold-e0.ts` takes the pair states from the replay. 9 more mutants have a covering test the replay marked
   "order-dependent", so it calls them undecided. A first run has no replay and cannot know that. The rule as the page words it skips 17. All 17
   survived, and their runs reached none. Row 4's 158 already counts them (68 + 17 + 73; 8 of the 17 are `error` there).
2. **E-Documents' saving: about 13-17% of the mutants' test time, not 2-3%** (8-10% if kills cost 4.46 times more).
3. **E-Mail's 40-47% is one part of the file (f4-a's mutants).** Priced at baseline speed: f4-a 41%, f4-b 10%, both together about 27%. The wider
   dispatcher part (edocs-b3): 21%, or 14% with kills at 4.46. These are estimates from baseline times, not real walks (`price-wide.ts`).

## The points you asked me to attack
- **Pair format:** read correctly now. My count does not use it, and E-Mail (71) and Subscribers (68) agree.
- **PR-427 join:** sound. File, operator, start, end, source line and AST hash all match for every site counted.
- **Reached in the replay but not at baseline:** confirmed. 5 mutants (3 killed), 7 tests, 33 pairs in the run's own records (35 in the replay). Not near a
  wrong skip there: 53 other tests hit the line. But 8-23 kills per area are held by exactly ONE hitting test, so the general margin is thin.
- **`--no-kill-ledger`:** the method is sound, the Subscribers low end is too low. It borrows 4.46 from E-Documents, while R1403's replay
  puts Subscribers' whole test time at 1.03-1.13. That gives about 12-17%. Two things are missing from the column: kill reproductions and
  earlier walks, which are outside "final walks" (with all test rows Subscribers is 10-14%), and the audit's own cost.

## My own question: can a line be reached although the baseline never ran it?
- **Yes, through the session, and the baseline can never show it.** Every baseline test starts in a fresh session; a mutant's tests share one.
  That is the only way seen: all 33 pairs are E-Documents tests.
- **Another day, hour or test set: no change seen.** Six pairs of baselines from different days share mutants: not one hit differs
  (4,391 to 10,376 hits in both, per pair). The work date was 2026-11-01 in all, so a test that follows the work date is NOT tested.
- **The mutant itself cannot cause it:** it changes nothing before its line is reached.
- **Retry:** no data. A skipped mutant has none.

## What I would ask of the spec
1. The audit stays, and it must run the skipped mutant's tests in the planned shared sessions. Alone, each would repeat the baseline and prove nothing.
2. A covering test with no baseline row keeps the mutant (never happened here, so it needs a test).
3. No skip at a null `bcReachLine`.
4. Measure the saving on a whole area, not a part.
