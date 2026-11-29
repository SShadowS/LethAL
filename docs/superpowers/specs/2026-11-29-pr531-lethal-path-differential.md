# PR-531: the generated families on LethAL's own BC path, pre-commitment r1

lethal-preproc, 2026-11-29. Written before code.

## Why
PR-530 showed that BC's dev-endpoint test runner (bcdev's test run) and LethAL's own BC path disagree on cells that
decide a verdict:
- an unhandled Message, Confirm or StrMenu passes silently on the dev endpoint and fails on LethAL's path (R1039);
- a failing OnRun shows up as a row on one runner and as no rows on the other (#5859).

Every family since PR-17 took its BC answers from the dev endpoint. For a LethAL verdict, the authority is LethAL's own
path: the control app over OData, which runs one method per `Codeunit.Run` under Microsoft's Test Runner (130454).

## How LethAL's path is measured
As R1039 (PR-17's `ws-run`):
- a stub target (one codeunit, ids 91590-91599, no test covers it);
- the cell app published by me as the test app;
- `lethal run --backend bcdev --project <stub> --tests <cell app>` with the server's gate config, passed by path;
- the baseline runs every cell through the control app. Each test's outcome and failure text come from the run's
  `baseline-batch-finished` events (`--progress-out`).

Then the stub and the cell app are uninstalled with data and unpublished, and read back empty. One lease on a gate
server (bc1-bc3) covers it all, with doctor before and after; I release it healthy.

## The generator changes
- `--events-tsv <events.ndjson> <out.tsv> --family X`: converts the baseline verdicts to the BC tsv that `--join`
  reads. Rows are keyed by each cell's codeunit name and method.
  - An outcome other than pass or fail (a test LethAL refused or did not send) becomes a "not run" row with its
    reason. It is never dropped.
  - A test name that is no cell of the family, or appears twice, throws.
- `pathCells(f)`: the cells whose answer can depend on the path. A cell qualifies by any of:
  - its shape: a two-test cell, bound handlers, an OnRun, or test attributes;
  - its text: a session or client call (GuiAllowed, client type, GetUrl, user/session/company ids), a UI call (Message,
    Confirm, StrMenu, Hyperlink, Notification, Page.Run/RunModal, Report.Run, RunRequestPage, TestPage), or a Commit
    or SelectLatestVersion.
  - `--emit-bc-check <dir> --path-cells` emits only those cells, each under its own id, and `--join --path-cells`
    joins only those.
- al-runner's family run takes `--no-client`. LethAL's backend can run al-runner either way, so both modes are
  measured.
- `UI.TwoMsgHandlers`' two handlers add 1 and 10, so the answer names the handler BC binds.

## What runs
1. **test-framework, all 100 cells**, on LethAL's path. Compared per cell with:
   - the dev-endpoint answers (PR-530);
   - al-runner `current` and the private main build (6416cead5), each with and without `--no-client`.

   This includes the unhandled Confirm and StrMenu cells (`UI.ConfNoHandler`, `UI.MenuNoHandler` and their
   asserterror twins), and the two-handlers cell, re-run on the dev endpoint too.
2. **The earlier families with path cells** (by `pathCells`). Their path cells run on LethAL's path and are compared
   with al-runner as above, and with the family's earlier dev-endpoint answers where those are on file. The families
   and their path-cell counts:

   | family | path cells |
   |---|---|
   | get-url | 99 |
   | dates-formulas | 40 |
   | report-items | 32 |
   | transactions | 28 |
   | no-client | 26 |
   | record-filters | 18 |
   | t10-refusals | 5 |
   | errors-temp | 5 |
   | errors-temp-2 | 4 |
   | y2-xml | 3 |
   | t9-refusals | 2 |
   | format-evaluate | 1 |
   | x2-refusals | 1 |
   | x3-refusals | 1 |

   The exact counts are whatever `pathCells` gives. no-client was measured on this path by R1039 (bc2, PR-17's
   `ws-run`) against an older al-runner, so it is run again.
3. Families with no path cell are not re-run. Their cells call no session, UI or commit feature, and none spans two
   tests.

## What is filed
- **On LethAL's path, every cell where LethAL's path and al-runner differ** is a possible verdict difference:
  - it is filed upstream (standing yes: bug issues only, one shape, an invented repro, a duplicate search first; kraken
    told), if it differs on al-runner main and no open issue covers it;
  - it gets a roadmap item instead, when the fix is LethAL's (for example, which `--no-client` mode LethAL should
    pass);
  - a shape a closed issue's open item covers goes to that thread as data, through kraken.
- **Per difference:** whether it flips pass and fail, changes a value, or changes only text; and whether it is
  current-only or still on main.
- **A difference only between the dev endpoint and LethAL's path** is recorded as a runner fact, and is not filed.
- **Not filed:** Linux-BC culture answers, server-language text, runner rendering.
- **The roadmap:** one new R item with the tally. If an earlier family's tally changes on LethAL's path, its R item
  gets a note.

## Proof
- **Tests for each generator change**, red-checked:
  - the events converter: a name that is no cell, a duplicate, a not-run outcome, a reader cell;
  - `pathCells`: one cell per rule, and a cell no rule takes;
  - path-cell emission keeps ids;
  - `--no-client` reaches al-runner's arguments.
- The pinned app hashes of every family are unchanged, except test-framework (`UI.TwoMsgHandlers`).
- alc reports 0 errors on each emitted app.
- An Opus review of the code before BC; VERIFY; CI.
