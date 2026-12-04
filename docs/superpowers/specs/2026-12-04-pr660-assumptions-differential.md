# PR-660: al-runner's unmeasured assumptions (#9625) and #10062's Dependencies shapes as a generated BC differential, pre-commitment r1

lethal-bugs, 2026-12-04. Written before any run. It uses the same method as PR-652, PR-654 and PR-655:
- invented AL, prefix `AS`;
- one test codeunit per cell;
- each cell answers through `Error('V:[...]')`;
- an Opus review before any run.

## Why
Upstream issue #9625 lists 18 al-runner assumptions that wait for a corpus probe nobody has written. al-runner
answers them unmeasured. Each BC reading below turns one into a fact. Upstream #10062 asks for four Dependencies
shapes to be probed.

## Which assumptions, ordered by DO's reach
Counted on DO (`do-cloud`) by a grep for the feature each one rests on:

| assumption | DO reach | here |
|---|---|---|
| `xliff-unit-state` | 25 `.xlf` files; about 26,000 targets in a state other than `translated` | group Xl |
| `xliff-exact-culture-over-sibling` | the same files, with sibling cultures (de-DE, de-AT, de-CH; six en-*) | group Xl |
| `tablefilter-quoted-blank-kept`, `-decimal-at-least-kept`, `-quoted-comma-text-kept`, `-caption-class-declared` | 3 files with a TableFilter field | group Tf |
| `pageext-anchor-on-separator` | 25 files use `addafter`/`addbefore`; whether any names a separator is not known | group Px |
| `control-expr-member-enum-in-extension` | not counted | group Px |
| `extension-event-subscriber-active` | 10 files declare an IntegrationEvent | group Ev |
| `startsession-record-handed-over`, `startsession-timeout-not-reached` | none | group Ss (the owner's yes, below) |

**Left out, with the reason:**
- `type-helper-new-line-crlf`: it asks for the Windows value; bc1-bc3 run BC on Linux.
- `dotnet-text-argument-as-guid`, `with-events-no-trigger-azure-ml-shape`, `instream-dotnet-seek-back`: DotNet on an
  OnPrem target, or Excel Buffer; DO reaches none of them.
- `login-own-registration-reads-alone`: about the login before the first test, which a test cell cannot set up.
- `held-page-part-after-testpage-close`: a long TestPage sequence; DO reaches none of it.
- `provider-tables-in-install-unmeasured`: install code; it has no entry file yet.

## The family `assumptions-9625` (BC-check number 56)
The app declares System Application 28.0.0.0 as its one dependency (for CaptionClass resolution). It ships four
translation files: nl-NL, nl-BE, de-DE and de-AT. Their trans-unit ids are alc's own, read from the generated
`.g.xlf`.

| group | cells | what | judged |
|---|---|---|---|
| Xl | ~15 | a label read under GlobalLanguage: a unit in both nl-BE and nl-NL, read under 2067 and 1043; a unit only in de-AT, read under 1031 and 3079; a unit only in de-DE, read under 2055 (de-CH, no file); under 1043, one unit per target state (`translated`, `needs-translation`, `needs-review-translation`, `final`, `signed-off`, `new`, `needs-adaptation`, no state), each target different from its source, and one `needs-translation` unit with an empty target; English (1033) as the control | compared; marked **Linux BC** (below) |
| Tf | ~18 | Evaluate into a TableFilter field, then the return and `Format`: `''` on an Enum with a blank member, on one without, on an Option, on Code and on Text; `<>''` on Code; Decimal `>=40`, `>=40.5`, `40..50`, `<>0`, `'40'`; Text `"A,B"` and `"A"`; a CaptionClass field (`'3,Displayed Price'`, Caption `Nominal Price`) named by its field name, its Caption and its resolved caption; a non-numeric CaptionClass area; the Field table's `Field Caption` for it | compared |
| Px | ~6 | a pageextension's action added `addafter` and `addbefore` a separator of the base page (in an area, in a group): compiles, is a TestPage member, runs on Invoke; a pageextension control whose Visible, Editable and Enabled compare an Enum field of its global record with `Mode::Beta`, read after open | route B only (pages) |
| Ev | 1-2 | the Event Subscription row (Active, Error Information) of a subscriber to a pageextension's own IntegrationEvent, base page a List of the same app, both Skip flags false | compared |
| Ss | 3-4 | StartSession with a temporary record (rows and current row handed over), with filters, with MarkedOnly, and the Timeout overload ending before its Timeout | route A only, **runner-dependent**. The owner said yes (q-20261204T103922-d3b8fb7b): on the leased bc2 only, rows in the test app's own table only, a wait of at most 30 s, the rows deleted afterwards, the app uninstalled with deleteData, no company created or deleted, no other table |

**Every cell is built so al-runner's build and the BC check app answer alike.** They differ in app id and name only;
no cell answers either.

**The two pre-committed lists**, exported and pinned by a test like PR-655's:
- `AS_RUNNER_DEPENDENT`: the Ss cells.
- `AS_ROUTE_B_ONLY`: the Px cells.

## The Dependencies apps (#10062), outside the family
Four small apps, one test each, answering `Count` and every dependency's name in order:
1. an `application` floor, no declared dependency;
2. an `application` floor and System Application declared;
3. an `application` floor and Base Application declared only (a partial list);
4. a `platform` floor only, no dependency.
PR-655 already measured a `platform` floor with one declared dependency (al-runner 3, BC 1).

## Runs
1. **al-runner `current`** (edge-c15a53a36 at the time of writing).
2. **BC 28.4 on one leased gate server,** two ways:
   - **A:** LethAL's own route (`lethal run --backend bcdev`, one method per `Codeunit.Run`);
   - **B:** `bcdev_test_run`.
   The Dependencies apps run by route B; route A too if its setup costs little.

A cell is compared with al-runner only where route A equals route B. Where they differ, it becomes runner-dependent
and is recorded (PR-655's rule). Px cells are compared by route B; Ss cells are recorded by route A.

## Culture: Xl answers are Linux BC answers
bc1-bc3 run BC on Linux, whose culture data is ICU, not Windows' NLS. The choice of a translation file goes from a
language id to a culture name. So every Xl reading is stated as "BC 28.4 on Linux". A draft for upstream says so,
and the owner decides whether it goes up (the rule from #8861/#8862/#8871).

## What goes upstream
- **No count is predicted.**
- **Readings for #9625 and #10062:** drafted as comments for the orchestrator, who asks the owner. One comment per
  issue, listing each assumption's BC answer and whether al-runner agrees.
- **A new distinct bug** (al-runner answers differently from BC on a shape no open issue covers): filed under the
  standing yes. One shape, an invented repro, a duplicate search first, kraken told.
- **Never filed:** error text in the server's language (its wording only; whether an error is raised counts), a pair
  of refusals, and runner-dependent cells.
- A new roadmap item holds the tally.

## Revision 2 (after the Opus review, before any BC run)
The review found 2 BLOCKs and 9 NOTEs. The family is now 49 cells: Xl 18, Tf 20, Px 10, Ev 1.

- **BLOCK 1: group Ss is dropped.** Route A runs each method under the stock runner 130450, whose TestIsolation is
  Codeunit. `bcdev_test_run` (route B) cannot name a runner either. Both assumptions are stated "under Disabled test
  isolation", so on BC every Ss cell would raise "Sessions can only be started in tests that are run by a TestRunner
  that has TestIsolation set to Disabled", the same text al-runner gave. A pair of refusals is never filed.
  - Measuring StartSession needs a session outside a test runner (a web-service call, as the al-probe skill does). DO
    reaches none of it, so it is left for a separate probe.
  - The owner's yes for the Ss commits (q-20261204T103922-d3b8fb7b) is unused. No row is committed by this family.
- **BLOCK 2** (the in-test cleanup rolled back) falls away with group Ss.
- **NOTE 1, Px:**
  - The page opens with `OpenEdit`, because in view mode `Editable()` is false whatever the expression says.
  - New cells:
    - `ExtFieldNotBetaVisible`, a control expression with `<>`, should read true at open;
    - `ExtFieldEditableAfterSet` and `ExtActionEnabledAfterSet`, read after the action that sets the enum;
    - `DisabledActionInvoke`, an Invoke of a disabled action. In r1, al-runner ran nothing and raised nothing.
  - `ExtField` sits in a repeater. If BC answers false for `Visible` after the set, that is read as a repeater
    question (whether Visible is evaluated only at open), not as an enum-in-extension finding.
- **NOTE 2:** al-runner ran again on the r2 build; the r1 output is not used.
- **NOTE 3:** GlobalLanguage is session state, and route A runs every cell in one session. So every non-Xl cell sets
  `GlobalLanguage(1033)` first. A test pins it.
- **NOTE 4, Xl:**
  - A unit with an empty target and state `translated` is added. Read with the empty `needs-translation` unit, it
    separates "empty" from "needs-translation".
  - The trans-unit ids hash the object's and the label's names, not the app's, so both builds share them. A comment
    says a rename needs the `.g.xlf` read again.
  - `DeOnlyUnderDeCH` is refused by al-runner ("translations are not supported"), so it is a BC reading only.
- **NOTE 5, Tf:**
  - A CaptionClass area is resolved by subscribers on the server, and BC has Base Application installed whatever the
    app declares, while al-runner loads only the declared System Application. So `CaptionClassFieldCaptions` reads
    `FieldCaption` of the three fields; a Tf difference is traced to how each side resolves the area before anything is
    filed.
  - The probe also asks for an unresolved numeric area: `CaptionClassNumericUnresolved` (`'99,Shown'`).
- **NOTE 6:** the count of 18 is #9625's (17 rows plus the one in its comment). The extraction file left out
  `tablefilter-quoted-blank-kept` only because it had been read on its own; the Tf cells cover it.
- **NOTE 7:** Ev builds only one of the assumption's two cells: a List page of the subscriber's own app, both Skip
  flags false. The ListPart of another app with both flags true is not covered.
- **NOTE 8, the Dependencies apps:** BC's answer comes from the manifest alc 18.1 wrote plus BC 28.4's resolution;
  al-runner reads `app.json`. A difference is still a fair finding, and an upstream text says where BC's answer comes
  from. "Base Application only" also shows whether a dependency's own dependencies are listed.
- **NOTE 9:** the route rule holds as written. Px is judged by route B only; Xl, Tf and Ev by both routes.
