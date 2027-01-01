# Reach selection on al-runner v3: run only the tests that get to the mutated statement (design)

Status: **PRICED AND NOT BUILT** (2027-01-01, the orchestrator's ruling; [[R1605]]). Lane lethal-preproc, coord PR-1055. Second draft; an
adversarial review of the first found three ways to a wrong answer, and section 11 says what changed.

**The outcome.** Step 0 (section 9) priced the design on a stored full run of a partner project, before any product code:
- **With its safety rules it gains no more than leaving out whole test codeunits,** judged by the tests up to the last covering one. That is
  [[R1520]]'s rule in a slightly wider form than today's switch, which asks every test of the codeunit. Many
  tests run code in a single-instance codeunit, so rule 4 sends nearly all of their entries whole. What is left saves about as much as the
  extra baseline pass, the sample and the killed mutants' extra entries cost.
- **Without the safety rules it gains more, and it loses kills** that the run really had. [[R1148]] found the same.
- So the work goes on in R1520. The model is one run of one project; its limits are in R1605.

**One correction, from the pricing.** Rule 9 below is too strict. When every test of the whole entry is green with known lines and none
of them reaches the mutant, the mutated statement never runs: the entry is the baseline's own run again. Carried state cannot matter
then, so rules 4 to 6 are not needed for leaving a whole codeunit out.

**One idea worth keeping: the entry for the drift guard** (section 4, gap 1). When a marked daemon's next request has nothing to compare,
one short codeunit run without a mutant gives the guard its rows, at a small part of the cost of repeating a large request.

The rest is the design as it was written before the pricing.

It starts from a trial patch made outside this repository. The patch's own figures are private and are not quoted here.
Related: [[R1148]], [[R1520]] (the same idea, by whole codeunits), [[R1431]], [[R1269]], [[R1289]], [[R1429]], [[R1173]].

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
**The main rule: a chosen entry can only say "nothing failed here".** Anything else it gives (a failure, a timeout, a refusal, a
missing row) is a hint, never an answer. The codeunit then goes again as a whole entry, and from there LethAL does exactly what it
does today: the same walk, the same kill check, the same second run.

So **every kill, every timeout and every error rests on today's evidence, and only a survivor rests on the selection.** The price:
a killed mutant costs more than today, by its chosen entry. Step 0 (section 9) counts whether the survivors' saving is worth it.

For one mutant and one test codeunit:
1. **No selection without facts.** The codeunit goes whole when the mutant has no statement line, its covering tests are "all
   green tests" for want of better, or the backend cannot send chosen tests for it (a per-test codeunit, the one-shot
   transport, a cut that is already there).
2. **Chosen** are the covering tests that reach the mutant in the codeunit's baseline run OR when they run alone in a second
   baseline pass. The second look is needed because al-runner files the lines of login code under a codeunit's first test only
   (R1431). Unknown lines count as reaching.
3. **Every test of the whole entry must be order free**, chosen or not, up to the last COVERING test. Order free means: it has a
   row of its own from the run alone, that row is green, and its lines there are the lines it had in order.
   **No row means not order free.** One test that is not: the codeunit goes whole.
   - **The login's lines are set aside, and they are MEASURED:** the lines of a test that does nothing (the echo test LethAL already
     has), run alone with coverage. The trial patch takes "the lines that every test hits alone". That hides a test library that
     sets itself up once: every test hits its lines alone, only the first one in order, and that difference is the very sign of
     carried state.
4. **No left-out test may touch a single-instance codeunit of the app.** Its baseline lines show it: a test can read or write the
   memory of such a codeunit only by running code in it. One left-out test with a line in one: whole, for every mutant.
   - If LethAL's line map leaves out any object of the app (a file it cannot read, an undecided `#if`, two objects with one id),
     a single-instance codeunit could be in it, and its lines are dropped without a word. Then the whole run has no selection,
     and says so by name.
   - Objects are matched by name and id, not by line keys, because an entry without a line gives no key.
5. **The test codeunit itself may not carry state.** Any variable of the codeunit itself that is not a label or a codeunit: whole.
   So is a codeunit whose source is not there or does not parse. `isolation-shape.ts` (R1269) asks a finer question, which
   global is written in one procedure and read in another, and misses some writes (a record given to another codeunit, `Get`,
   a helper that does both). The coarser question misses none and needs no analysis. Step 0 counts what it costs.
6. **The same for single-instance codeunits of the test project.** They have no lines in the coverage. R1289 found state carried
   through real ones. A test codeunit that names one, directly or through other objects of the test project, goes whole.
7. The chosen tests of a codeunit go in ONE entry, in the codeunit's order.
8. Whole when the chosen tests are not cheaper than the whole beginning.
9. No test of a codeunit reaches the mutant, and rules 1 and 3 to 6 hold: the codeunit is left out. If that leaves nothing to
   run, see section 6.

**Which list each part reads** (as in the spec of today's prune):
- **The full covering list:** the plan that cuts an entry after its last covering test (`coveringOf`), the walk, the kill pairs, every
  live call, the carry walk, the report.
- **The chosen list:** the chosen entry, and nothing else. It is part of that entry. No other send looks it up by mutant.

The second point matters. Today what an entry leaves out is looked up by the mutant's id. If the selection sat there, a pair that
loses its cut on a re-send, or a live call, would quietly run the chosen tests and call them whole. A test asserts that no
request but a chosen entry ever names a chosen list.

**What al-runner must do:** run exactly the named tests, with gaps. LethAL asks for that only from a build whose gate record
shows it; on another build the switch is refused by name. Today one entry with a gap switches off "run only the selected tests"
for its whole request, and the left-out tests can then run unseen. So chosen entries go in requests of their own, apart from
whole ones. If such a request still cannot carry the flag, its codeunits go whole.

## 4. The three known gaps
### Gap 1, drift: real, and its rule is PR-1058's
After a row with a refusal that LethAL accepts, the daemon stays, and the NEXT request is compared with the baseline to see
whether the refusal spoiled it. Only some rows can be compared: a row without a mutant, or one before the first test that covers
the mutant. A chosen entry has neither. In the trial patch the answers in between are accepted, and drift found later does not
take them back.

Coord PR-1058 closes the same gap for the requests of today: an answer that compared no row is thrown away, the daemon is closed, and
the request goes once more on a fresh one. **Requests of chosen tests follow that rule, without an exception.** It counts from the
answer, so it also covers a row that looked comparable and came back as a timeout.

**What it costs here.** A request of chosen tests never has a comparable row. So each one that comes after an accepted refusal
would run twice and restart a daemon. In PR-1058 the thrown-away requests are mostly small; here they are the large ones.

| Form | Cost per marked request | What it proves |
|---|---|---|
| Throw away and repeat (PR-1058 alone) | the whole request again, and a daemon's start and warm-up | a fresh daemon: everything |
| One comparable entry on purpose | one cheap codeunit, run whole without a mutant | as much as the guard asks for today: its rows equal the baseline's |

**I recommend the second form, with PR-1058's rule behind it.** LethAL adds the entry only when the daemon is marked. It is the
codeunit with the shortest baseline time of those the guard can compare: all its tests green, none refused or stopped. If there is
none, or its rows could not be compared after all, PR-1058's rule applies. The entry also goes into R1429's second send, which
runs on a daemon that was just marked.

Not closed by either, and as today: an answer cut at a timeout is not compared, yet its entries before the cut stand. For chosen
tests such an answer is not used: its codeunits go again. Also as today: in a request with echoes, the entries behind a kept
refusal stand on their echo or their hash, without a comparison inside that request.

### Gap 2, missing proof counted as proof: real, both halves
- The patch's order check walks over the tests that HAVE a row alone. One without (red or refused at baseline, or its request
  failed) is never in the "not order free" set and is left out as harmless.
- The check stops at the last CHOSEN test. A covering test after it that is known to depend on order is dropped as well. That is
  exactly case (A).

**Closed by rule 3:** the check asks each test of the whole entry for its proof, and a missing one is a no.

### Gap 3, state under the mutant only: real, and it cannot be closed completely
Rule 3 compares runs without a mutant, so it cannot see state that matters under the mutant only. Rules 4 to 6 close the largest
ways state is carried, and the main rule takes away every false kill. The patch checks a kill with the same chosen tests, and that
cannot see a kill that exists only because a test was left out: the test is missing on both sides. Section 5 names what is left.
For that there is an alarm:

**The sample.** One in N of the survivors for which a test was left out runs again with every covering codeunit whole, also those
that rule 9 left out. N is 50 by default. `LETHAL_V3_REACH_SELECT_AUDIT=<n>` sets it, 1 to 100, and 1 means all (the form of
`LETHAL_BC_REACH_PRUNE_AUDIT`). Which ones is decided by a hash of the run's id and the mutant's place, so the choice can be made again.
- **Checked** means: every covering test gave a row, and the answer is a survivor or a confirmed kill. A re-run that was refused, stopped
  or cut short counts as "not checked", under its own number.
- **A difference** is any ending but `survived`. The whole entries' verdict is the one recorded. A warning names the mutant, the
  test and the codeunit.
- **After a difference the run's other selected survivors are not trusted:** the report carries a caveat, and the store keeps the
  fact, so a `--resume` does not carry them over. Without that, the resumed run would show a clean sample of its own.
- **Nothing checked is said as such**, never as "0 differences".

**What the sample is worth.** With k wrong survivors, a sample of 1 in 50 misses all of them with a chance of 0.98^k: about half the time for
k = 35, one time in 20 for k = 150. And n checked survivors without a difference say only "most likely under 3/n of them are
wrong". The report prints n and that bound. It is an alarm, never a proof.

No sample of kills: none rests on chosen tests.

## 5. What stays unproven
A false survivor is still possible through state that rules 3 to 6 do not see:
- **a codeunit variable of the test codeunit** (a library codeunit that remembers something). Rule 5 leaves these out, because
  nearly every test codeunit has one;
- **a single-instance codeunit of a dependency**, and one of the test project that is reached only through an event;
- **a single-instance property inside `#if`**, which LethAL does not read today;
- **session settings**: language, work date;
- **a test that depends on the date, on random numbers or on time**. It may take another path in a second run. Rule 3 sees it only
  when its lines happened to differ;
- **a line that both the login and a test run:** setting the login's lines aside also hides that test's use of them.

Committed rows, isolated storage and number sequences did not carry from one test to the next when R1520 measured it, on one
al-runner build and one lane. So the gate must hold that fact (section 8), or a new build could change it unseen.

## 6. What the report says
- **`coveringTests` stays the full list,** as with today's prune: it says which tests cover the mutant.
- **A survivor judged on chosen tests carries a note:** how many of its covering tests ran, and that the others do not reach it.
  It may not look like a survivor that faced every test.
- **The run carries a caveat** with the switch's name; the sample's size, its checked and unchecked numbers and its result; and the
  number of codeunits that went whole, by reason. Each codeunit counts under EVERY reason that holds for it, not only the first.
  A run in which nothing was chosen says so.
- **A mutant with nothing left to run.** R1520's ruling gives it a verdict of its own; that is not built, and R1520 is parked.
  Until then: `survived` with the note of today's prune. R1520 also found that the carry walk (R1173) is skipped for such a
  mutant. Here it must run, with the full list of covering tests.

## 7. Resume, lending, and the other switches
- **Fingerprint:** the value holds the rule's version (`v3ReachSelect: "1"`), and is there only when the switch is on, so no other
  fingerprint moves. A resume across a change of the switch or of the version is refused by name. The sample's N is not in it.
- **Lending:** `LETHAL_V3_REACH_SELECT` joins `V3_SWITCHES` with a tag, so a run with it lends to and borrows from runs with it
  only. This tag does the whole work. `facedEveryCoveringTest` reads the covering tests, which name all of them, and the prune's
  note only keeps a row out of one query.
- **The report's settings** record the switch, and `hybrid-merge` refuses such a run in a line of its own, as it does for the prune.
- **A change of the rule must change the version.** A test pins both together.
- **Refused by name:** any value but `on`; another backend; together with `LETHAL_V3_REACH_PRUNE`, `stopGroups` (a row skipped on
  purpose looks like a missing one) or a batched baseline.
- **Never in** the nested session of a recheck, nor in `lethal verify`: they ask whether an answer holds as it was. The recheck has such
  an opt-out for the prune; the review found none for `verify`, so the build checks that path first.
- **Not taken from the patch:** the mode `unreached-out`, the probes, the hook for a narrower choice, its kill check, and the
  second part of the extra baseline pass (each codeunit without its first test). That part only foresees refusals, and the main
  rule handles them anyway. The count of entries sent twice says whether it is worth its time.

## 8. What the checks must show
**Unit tests, each red when its rule is taken out:**
- rules 1 to 9 one by one; for rule 3 each half of gap 2, and the library that sets itself up once;
- the main rule: a failure, a timeout (also one al-runner stopped itself), a refusal and a missing row each lead to a whole entry,
  and no kill is recorded without one;
- the full list in a pair that lost its cut, in a re-send after drift, and in a live call;
- the entry for the guard: there only on a marked daemon, and PR-1058's rule when it compared nothing;
- the sample: nothing checked, a refused re-run, a difference followed by a resume.

**A v3 gate leg of its own, `RS`,** on invented code, three sessions: switch off, on, and on with N = 1. The expected table is
written before the first run. Every case pins the verdict, **the reasons its codeunit went whole, and the tests sent**. Without the
last two a case can pass while another rule caught it. Its cases:

| Case | Off | On |
|---|---|---|
| only the third test reaches; one mutant it kills, one it does not | killed, survived | the same; the survivor with fewer tests run |
| a left-out test fills a cache in a single-instance codeunit through a helper procedure; same lines alone and in order | killed | killed, whole by rule 4 alone |
| a reaching test leaves state in such a codeunit; a later covering test that does not reach notices | killed | killed, whole by rule 4 alone |
| the same through a single-instance codeunit of the test project | killed | killed, whole by rule 6 alone |
| a global of the test codeunit that matters under the mutant only | killed | killed, whole by rule 5 alone |
| a red test before the chosen one | as it is | the same, whole by rule 3 |
| a test refused only because of the gap (a number sequence) | as it is | the same, sent again whole |
| green alone, fails under the mutant only when an earlier test is left out | survived | survived: the whole entry decides |
| the same, but it loops instead of failing | survived | survived: the whole entry decides |
| no test reaches | survived | survived, with the note |
| **planted:** state in a codeunit variable of the test codeunit | killed | **a false `survived`**; with N = 1 the sample finds it and the verdict is killed |
| a committed row, isolated storage | nothing carries | nothing carries |

The planted case pins the known limit, so nobody can later believe it is closed. The leg reads `held`, not pass, when a case
lost its subject: no chosen entry where the table names one, or a sample that checked nothing.

**BC.** The same fixture through the bcdev backend on one leased server, the table written first. On BC each test runs alone
and is rolled back, but single-instance codeunits carry over (R1289), so a case that rests on a global of the test codeunit may
read `survived` there; the table says which. What BC must show: no mutant that v3 calls `survived` with the switch on is killed
there, except the planted one and those the table names.

**A full run of a partner project** before anyone trusts the switch: one run with N = 1. It gives both answers for every survivor
in one run, so no second run is needed for the verdicts. The bar: 0 differences, and every unchecked survivor explained. One
difference is a BLOCK, and its cause is found before the next step. The time is read from a second pair of runs, with and without
the switch, close together in time.

## 9. Order of work
0. **Price it first, from stored runs, no code:** how many codeunits rules 3 to 6 leave to choose from, each rule alone and
   together; what the extra chosen entry costs on killed mutants; what the run alone costs; how many requests follow an accepted
   refusal. The stored runs lack the lines of tests run alone, so that part needs an assumption, named as such. If less than the
   bar of R1520 is left (a forecast of at least 25 minutes on a full run), stop here and record it.
1. PR-1058 lands (lane code).
2. The rule, the sample, the report and the keys together. The switch never exists without its sample.
3. The gate leg, then BC, then the full run with N = 1.

A default is not part of this design. It would need a second project too.

## 10. For the orchestrator to decide
1. **The main rule:** kills go the whole way as today, and selection saves on survivors only. It gives up a part of the patch's gain and
   makes a false kill by selection impossible. I recommend it.
2. **Gap 1:** one comparable entry on a marked daemon, with PR-1058's rule behind it, against PR-1058's rule alone. I recommend the entry.
3. **A mutant with nothing left to run:** `survived` with the prune's note until R1520's verdict is built. I recommend yes.
4. **Step 0 before anything else.** The rules are now much stricter than the patch's, so its gain no longer tells us ours.

## 11. What the review changed
The first draft let a chosen entry's kill stand after a whole check. The review read that path in the code and found:
- a test that al-runner stops for its time skips the second run, so a false `timeout-killed` was possible;
- the "whole" check could quietly run the chosen tests again after a re-send. Both are gone with the main rule and the two lists;
- "login lines", taken from what all tests share, hid real dependence on order (now measured);
- a single-instance codeunit in an object that LethAL does not index, or in the test project, was invisible (rules 4 and 6);
- the shape check misses some writes (rule 5 now asks the coarser question);
- a sample that checked nothing, or a resume after a difference, could look clean;
- several gate cases passed with their rule taken out (they now pin the reason and the tests sent).
