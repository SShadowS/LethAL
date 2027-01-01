# Reach selection on al-runner v3: run only the tests that get to the mutated statement (design)

Status: DESIGN, 2027-01-01, lane lethal-preproc (coord PR-1055). By reading only: nothing was built or run for it. No
product code before the orchestrator has read it. The switch is off by default, whatever comes out.

It starts from a trial patch made outside this repository. The patch's own figures are private and are not quoted here.
Related: [[R1148]], [[R1520]] (the same idea, by whole codeunits), [[R1431]], [[R1269]], [[R1429]], [[R1173]].

## 1. Words
- **Entry:** one run of one test codeunit under one mutant. Each entry starts fresh. Inside it, the tests run in a fixed
  order, and what one test leaves in memory is there for the next.
- **Whole entry:** what LethAL sends today: every test of the codeunit from the first to the last one that covers the mutant.
- **Chosen entry:** the same codeunit, but only some of those tests.
- **A test reaches the mutant** when its baseline run hit the mutated statement's line.
- **Carried state:** what an earlier test of the entry leaves behind and a later one can read.

## 2. What can go wrong
A chosen entry gives the same answer as the whole one if two things hold for every test that is left out:
- **(A) It would not have failed.** It does not reach the mutant itself. But an earlier test that does can leave other state
  behind under the mutant, and the left-out test would have noticed. Leaving it out loses a kill. R1148 counted real ones.
- **(B) Nobody needed it.** Its own state can decide a chosen test, and sometimes only under the mutant: it fills a cache, the
  mutant no longer empties the cache, the chosen test reads the old value. Leaving it out loses a kill, or makes a false one.

Both need carried state. So R1148's ruling stands: reach alone is not a safe reason to leave a single test out. The rule below
leaves a test out only where LethAL has looked for carried state and found none.

## 3. The rule
For one mutant and one test codeunit:
1. **No selection without facts.** The codeunit goes whole when the mutant has no statement line, its covering tests are "all
   green tests" for want of better, or the backend cannot send chosen tests for it (a per-test codeunit, the one-shot
   transport, a cut that is already there).
2. **Chosen** are the covering tests that reach the mutant in the codeunit's baseline run OR when they run alone in a second
   baseline pass. The second look is needed because al-runner files the lines of login code under a codeunit's first test only
   (R1431). Unknown lines count as reaching.
3. **Every test of the whole entry must be order free**, chosen or not, up to the last COVERING test. Order free means: it has a
   row of its own from the run alone, that row is green, and its lines there are the lines it had in order (login lines aside).
   **No row means not order free.** One test that is not: the codeunit goes whole.
4. **No left-out test may touch a single-instance codeunit.** Its baseline lines show it: a test can read or write the memory of
   such a codeunit only by running code in it. One left-out test with a line in one: the codeunit goes whole, for every mutant.
5. **The test codeunit itself may not carry state.** `isolation-shape.ts` (R1269) already finds the two usual forms: an
   `IsInitialized` guard, and a global that one procedure writes and another reads. A codeunit of either form, or one whose
   source is not there or does not parse: whole.
6. The chosen tests of a codeunit go in ONE entry, in the codeunit's order.
7. **A refused, missing or stopped row in a chosen entry decides nothing.** The codeunit goes again, whole.
8. **Every kill is checked as today: with the whole beginning up to the killer, without the mutant and with it.** If that check
   does not confirm it, the codeunit is judged whole.
9. Whole when the chosen tests are not cheaper than the whole beginning.
10. No test of a codeunit reaches the mutant, and rules 1 and 3 to 5 hold: the codeunit is left out. If that leaves nothing to
    run, see section 6.

**Rule 8 is the largest difference from the trial patch,** which checks a kill with the same chosen tests. That check cannot see
a kill that exists only because a test was left out: the test is missing on both sides. With rule 8 a kill rests on the same
evidence as today, so **selection can make no false kill that today's check would refuse.** What is left is one kind of error:
a false survivor. The price is that a kill saves nothing in its check; step 0 (section 9) counts it.

**Rule 4 replaces the patch's reading of names.** The patch looks at whether the mutated procedure NAMES a single-instance
codeunit, and misses one behind another procedure, a table trigger or an event. Lines miss none of these. An open point: in the
codeunit's run the first test also carries the login's lines. If login code runs a single-instance codeunit, the first test looks
as if it touched it, and then the codeunit goes whole. That is safe, and step 0 counts how often it happens.

## 4. The three known gaps
### Gap 1, drift: real
After a row with a refusal that LethAL accepts, the daemon stays, and the NEXT request is compared with the baseline to see
whether the refusal spoiled it. Only some rows can be compared: a row without a mutant, or one before the first test that covers
the mutant. A chosen entry has neither. In the trial patch the mark then stays until a request can be compared, but the answers
in between are already accepted; drift found later does not take them back. With R1429's form it is met more often, because the
rest of an answer goes again on the very daemon that was just marked.

**It is not only a gap of selection.** Read from the code on master, not reproduced: when in every mutant entry the first covering
test is the codeunit's first test, today's comparison has no row either. `keptRefusalDrift` then answers "no drift", and the mark
is replaced. The specs of the guard do not name this case.

**Closed by:** before a request goes to a marked daemon, LethAL asks the same function that compares whether at least one row of
it can be compared. If not, it closes the daemon first and sends the request to a fresh one. The second send of R1429 is under
the same rule. This is right with the switch off too, so it is a step of its own, first, with a count of how often it closes one.
If that proves dear, one cheap whole entry without a mutant at the front of the request gives the guard its rows. Not built now.

### Gap 2, missing proof counted as proof: real, both halves
- The patch's order check walks over the tests that HAVE a row alone. One without (red or refused at baseline, or its request
  failed) is never in the "not order free" set and is left out as harmless.
- The check stops at the last CHOSEN test. A covering test after it that is known to depend on order is dropped as well. That is
  exactly case (A).

**Closed by rule 3:** the check asks each test of the whole entry for its proof, and a missing one is a no.

### Gap 3, state under the mutant only: real, and it cannot be closed completely
Rule 3 compares runs without a mutant, so it cannot see state that matters under the mutant only. Rules 4 and 5 close the two
largest ways state is carried, and rule 8 takes away the false kills. Section 5 names what is left. For that there is an alarm:

**The sample.** One in N of the survivors for which a test was left out runs again with every covering codeunit whole, also those
that rule 10 left out. N is 50 by
default. `LETHAL_V3_REACH_SELECT_AUDIT=<n>` sets it, 1 to 100, and 1 means all (the form of `LETHAL_BC_REACH_PRUNE_AUDIT`). Which
ones is decided by a hash of the run's id and the mutant's place, so the choice can be made again. An answer that differs:
- is checked as any kill, and the whole entry's verdict is the one recorded;
- gives a warning that names the mutant, the test and the codeunit;
- gives the report a caveat: other survivors of this run that were judged on chosen tests may be wrong too, so run again
  without the switch.

**What the sample is worth.** With k wrong survivors, a sample of 1 in 50 misses all of them with a chance of 0.98^k: about half the time for
k = 35, one time in 20 for k = 150. And n sampled survivors without a difference say only "most likely under 3/n of them are
wrong". The report prints n and that bound. It is an alarm, never a proof.

No sample of kills: rule 8 checks each of them whole.

## 5. What stays unproven
A false survivor is still possible through state that rules 3 to 5 do not see:
- **a codeunit variable of the test codeunit** (a library codeunit that remembers something). The shape check leaves such
  variables out, because nearly every test codeunit has one;
- **a single-instance codeunit outside the app under test** (a test library, a dependency): its lines are not in the coverage
  that LethAL reads, as far as I know; the build checks this first;
- **a single-instance property inside `#if`**, which LethAL does not read today;
- **session settings**: language, work date;
- **a test that depends on the date, on random numbers or on time**. It may take another path in a second run. Rule 3 sees it only
  when its lines happened to differ.

Committed rows, isolated storage and number sequences did not carry from one test to the next when R1520 measured it, on one
al-runner build and one lane. So the gate must hold that fact (section 8), or a new build could change it unseen.

## 6. What the report says
- **`coveringTests` stays the full list,** as with today's prune: it says which tests cover the mutant.
- **A survivor judged on chosen tests carries a note:** how many of its covering tests ran, and that the others do not reach it.
  It may not look like a survivor that faced every test.
- **The run carries a caveat** with the switch's name, the sample's size and result, and the number of codeunits that went whole,
  by reason. A run in which nothing was chosen says so.
- **A mutant with nothing left to run.** R1520's ruling gives it a verdict of its own; that is not built, and R1520 is parked.
  Until then: `survived` with the note of today's prune, which history never lends. R1520 also found that the carry walk (R1173)
  is skipped for such a mutant. Here it must run, with the full list of covering tests.
- **`killingTest`** comes from the whole check of rule 8.

## 7. Resume, lending, and the other switches
- **Fingerprint:** the value holds the rule's version (`v3ReachSelect: "1"`), and is there only when the switch is on, so no other
  fingerprint moves. A resume across a change of the switch or of the version is refused by name. The sample's N is not in it.
- **Lending:** `LETHAL_V3_REACH_SELECT` joins `V3_SWITCHES` with a tag, so a run with it lends to and borrows from runs with it
  only. `facedEveryCoveringTest` reads the covering tests, which name all of them, so without the tag it would be wrong.
- **A change of the rule must change the version.** A test pins both together.
- **Refused by name:** any value but `on`; another backend; together with `LETHAL_V3_REACH_PRUNE`, `stopGroups` (a row skipped on
  purpose looks like a missing one) or a batched baseline; the report in `hybrid-merge`, as with the prune.
- **Never in** `lethal verify` or the nested session of a recheck: they ask whether an answer holds as it was.
- **Not taken from the patch:** the mode `unreached-out`, the probes, the hook for a narrower choice, and the second part of
  the extra baseline pass (each codeunit without its first test). That part only foresees refusals; rule 7 handles them anyway.
  The count of entries sent twice says whether it is worth its time.

## 8. What the checks must show
**Unit tests, each red when its rule is taken out:** rules 1 to 10 one by one, and for rule 3 each half of gap 2 (no row; a
dependent covering test after the last chosen one). Gap 1: a request without a comparable row closes the marked daemon, one with
such a row does not, and the second send of R1429 follows the same rule.

**A v3 gate leg of its own, `RS`,** on invented code, three sessions: switch off, on, and on with N = 1. The expected table is
written before the first run. Its cases:

| Case | Off | On |
|---|---|---|
| only the third test reaches; one mutant it kills, one it does not | killed, survived | the same, with fewer tests run |
| a left-out test fills a cache in a single-instance codeunit, through a helper procedure | killed | killed, whole by rule 4 |
| a reaching test leaves state in such a codeunit, a later covering test that does not reach notices | killed | killed, whole by rule 4 |
| an `IsInitialized` guard | killed | killed, whole by rule 5 |
| a red test before the chosen one | as it is | the same, whole by rule 3 |
| a chosen test is refused | as it is | the same, sent again whole |
| a chosen test fails only because an earlier one was left out | survived | survived: rule 8 refuses the kill |
| no test reaches | survived | survived, with the note |
| **planted:** state in a codeunit variable of the test codeunit | killed | **a false `survived`**; with N = 1 the sample finds it and the verdict is killed |
| a committed row, isolated storage, a number sequence | nothing carries | nothing carries |

The planted case pins the known limit, so nobody can later believe it is closed. The leg reads `held`, not pass, when no codeunit
was chosen or the sample ran nothing.

**BC.** The same fixture through `itest:bcdev`'s backend on one leased server, the table written first. On BC each test runs alone
and is rolled back, but single-instance codeunits carry over (R1289), so a case that rests on a global of the test codeunit may
read `survived` there; the table says which. What BC must show: no mutant that v3 calls `survived` with the switch on is killed
there, except the planted one and those the table names.

**A full run of a partner project** before anyone trusts the switch: one run with N = 1. It gives both answers for every survivor
in one run, so no second run is needed for the verdicts. The bar: 0 differences. One difference is a BLOCK, and its cause is
found before the next step. The time is read from a second pair of runs, with and without the switch, close together in time.

## 9. Order of work
0. **Price it first, from stored runs, no code:** how many codeunits rules 3 to 5 leave to choose from, what rule 8 costs,
   and what the run alone costs. The stored runs lack the lines of tests run alone, so that part needs an assumption, named as such.
   If less than the bar of R1520 is left (a forecast of at least 25 minutes on a full run), stop here and record it.
1. Gap 1 alone, as its own change: it is right without the switch.
2. The rule, the sample, the report and the keys together. The switch never exists without its sample.
3. The gate leg, then BC, then the full run with N = 1.

A default is not part of this design. It would need a second project too.

## 10. For the orchestrator to decide
1. Rule 8 (every kill checked whole) against the patch's cheaper check. I recommend rule 8: it takes one of the two kinds of wrong
   answer away for good.
2. Gap 1 on master, with the switch off: an R file and a small change of its own, before the rest. I recommend yes.
3. A mutant with nothing left to run: `survived` with the prune's note until R1520's verdict is built. I recommend yes.
