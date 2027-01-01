---
name: al-probe
description: Scaffold, publish and run a throwaway AL probe app against a LethAL BC container to MEASURE real Business Central behaviour instead of reasoning about it. Use when a claim about what BC actually does is load-bearing — before writing it into a spec, a comment, a roadmap row or a verdict rule. Knows this repo's id ranges, the schema-ghost publish order, and why StartSession is unavailable.
---

# Measure BC, don't reason about it

LethAL's AL has **no unit-test harness**. `alc` proves it compiles; nothing proves what BC *does*.
When a behavioural claim is about to become load-bearing — a verdict rule, a spec section, a
roadmap row — measure it.

Write down the expected result of every step before the first server call, and give each question a control
(a case whose answer you know). Three landmines have cost real time here.

## The three landmines, and how to avoid them

### 1. Id range 91000–91099 is TAKEN

`LethAL Control` owns it. A probe scaffolded from the generic template (91000–91010) fails at
publish, not at compile:

```
The application object of type 'Table' with the ID '91000' is defined in multiple apps.
The apps are: <probe>; LethAL Control by LethAL 1.0.0.x
```

**Use 91500-91599, the range reserved for scratch work.** Set it in `app.json` `idRanges` *and* on every object.

**A scratch object in a COPY of a fixture app must be checked free first** (it has to sit in that app's own id range, so 915xx does
not fit). A fixture target and its tests app can share a range: `sandbox-app`'s holds `Sandbox Tests`' codeunit 79100. A clash on a
target upgrade does not just fail: BC leaves the target uninstalled and removes its dependents (R709), and on bc1-bc3 only an owner
restart recovers that (R841). List every fixture's object ids and pick one that is not there, by hand, before any publish:

```bash
for d in fixtures/*/; do grep -rhoE '^[[:space:]]*[a-z]+ [0-9]+' "$d" --include=*.al; done | sort -k2 -n | uniq
```

### 2. What BC remembers after an unpublish, and how to clear it

**On `bc1`-`bc3` (BC 28.4 on Linux, over the dev endpoint), measured 2026-12-15 on bc2 (R1382).** Uninstall WITH the data, then
unpublish: `bcdev_app_uninstall` with `deleteData: true`, then `bcdev_app_unpublish`, both by app id. After it, a lower version with
fewer tables was accepted without force.

**`deleteData` removes the app's data for good.** Use it only for our own probe and fixture apps, never for an app of a project or a
vendor.

- **With a dependent** (measured with two empty scratch apps, R1448): the uninstall takes every app that depends on it along. Unpublish
  the dependent first, then the target; publish the target first, then the dependent. Not tried on the Sandbox Prune pair on `bc1`,
  so there `bc-republish.ts --mint` stays the way (`docs/gates/servers.md`).
- **On an app that is published but NOT installed, `deleteData` deletes nothing** (`alreadyUninstalled`). A refused upgrade leaves the
  target like that. Unpublish that row, publish a version above every one that BC has seen, then uninstall that one with `deleteData`.
  For a gate server's fixture apps, follow "Recovering from a refused upgrade" in `docs/gates/servers.md`.

Without it:

- **A lower version is refused** ("Cannot install the extension ... because a newer version ... was already installed"), also after an
  uninstall that kept the data plus an unpublish, and also with `forcesync`.
- **A higher version without one of the tables is refused** under `synchronize` ("Removing tables is not allowed"). That refusal
  leaves the old version gone and the new one published but NOT installed, so a retry with `forcesync` fails too ("A duplicate package
  ID is detected"). Unpublish the leftover, then publish with `forcesync`.
- Adding a table is accepted, at the same version too. The refusal below was not seen there; taking a table away at the same version
  was not tried.

**On a Windows container,** adding or removing a probe TABLE between publishes gives:

```
Cannot synchronize the extension ... it is already synchronized. Furthermore, the provided
extension has a different set of tables and table extensions than the synchronized extension.
```

Unpublishing does **not** clear it — the tenant keeps the schema in `Synced` / `IsInstalled False`
and the next publish compares against that ghost. The cure is `Sync-NAVApp -Mode Clean`, and the
**order matters**: it must run while the app is UNPUBLISHED. Cleaning first, then publishing (which
unpublishes and republishes) leaves the ghost intact.

```powershell
$env:DOCKER_CONTEXT='desktop-windows'
# unpublish first (or let deploy-probe.ps1's unpublish step fail once), THEN:
Invoke-ScriptInBcContainer -containerName <name> -scriptblock {
  Sync-NAVApp -ServerInstance BC -Name "<probe name>" -Mode Clean -Force
}
# now publish
```

### 3. `StartSession` is unavailable, and it is the wrong tool anyway

A `[Test]` method calling `StartSession` fails:

```
Sessions can only be started in tests that are run by a TestRunner that has TestIsolation
set to Disabled.
```

The platform runner does not give you that. **But it would also measure the wrong thing**: LethAL's
sessions are OData **web-service** sessions, so if the question involves session behaviour, the
probe must reproduce that topology — register the probe codeunit as a web service and drive it over
`/ODataV4/<Service>_<Procedure>` from PowerShell, exactly as the runner does.

Register it the way the control app does (`extensions/lethal-control/src/Install.Codeunit.al`):

```al
codeunit 91504 "<Probe> Install"
{
    Subtype = Install;
    trigger OnInstallAppPerCompany()
    var Tws: Record "Tenant Web Service";
    begin
        if Tws.Get(Tws."Object Type"::Codeunit, '<ServiceName>') then exit;
        Tws.Init();
        Tws."Object Type" := Tws."Object Type"::Codeunit;
        Tws."Object ID" := Codeunit::"<Probe> API";
        Tws."Service Name" := '<ServiceName>';
        Tws.Published := true;
        Tws.Insert(true);
    end;
}
```

Then drive it with Basic auth against `http://<container>:7048/BC/ODataV4/<ServiceName>_<Proc>?company=...&tenant=default`.
Credentials are in the gitignored `fixtures/*/lethal.config.local.json` (`bcdev.env`).

## Which test runner you get (BC 28.4)

`bcdev_test_run` uses the developer endpoint's own test run, not Microsoft's runner 130450. It ignores `TestPermissions` and does not
start `Permissions Mock`: call `Start()` yourself, and prove in the cell that the permission is gone. After `Start()` a denied table
read did take effect there (2026-12-14, R1242), but a denied execute permission on a codeunit did not (2027-01-01). Under 130450 it did
(2027-01-01). The cause is not known.

For 130450, run the cells as the baseline of a `lethal run`. Publish the tests app first: `lethal run` does not. That run is a web-service
session, where BC opens no page, so a cell with a page or a TestPage needs `bcdev_test_run` (R1600).

## Working example

`scripts/r53-probe/` is a complete, re-runnable one: probe app + `drive.ps1` + a README recording
what was measured. It answered whether a second session can end one hung in an AL loop. Copy its
shape.

## Three rules that are not optional

**Release a server only after it is proven healthy.** A script's end is not proof. After a publish, run a health check (`itest:bcdev`
or setup's doctor) under the same lease, and keep the lease on any failure, so a damaged server never reads free (R841).

**Bound every loop.** A probe that hangs forever wedges a container that other gates need. R53's
probe bounded its hang at 90 s precisely so a NEGATIVE result could not take the container down.

**Carry results out through `Error()`** — a passing test reports nothing useful:

```al
Error('MEASURED a=%1 b=%2 c=%3', A, B, C);
```

The test shows as `failed`. That is expected and is how the data travels; say so when reporting, so
a red test is not mistaken for a broken experiment.

**Never list all extensions; read by id.** BC's list of installed apps, asked for every row (or
filtered by publisher), hung BC 28.4 for about 166 s and the service tier stopped answering until a
host restart (R433). Read one app at a time with `HarnessVerifier.fetchExtensionInstalled(<app id>)`
or `fetchInstalledVersions(<app id>)`; never build that API URL yourself (a source guard refuses it).

**Culture data from Linux BC is not Windows BC's (R1210).** `bc1`-`bc4` run BC on Linux, which formats from ICU culture
data. Windows BC uses NLS, and the two can differ. #8861, #8862 and #8871 (FormatRegion da-DK, fr-FR, sv-SE) were Linux ICU
data: Windows BC matched al-runner, so they were not al-runner bugs. So for any answer that depends on culture data (Format,
FormatRegion, a report language, dates and times, decimals, digit grouping, month or day names, sort order and collation):
- record it as **"measured on Linux BC <build>"** (server, build, the session's language and region);
- never file it upstream as an al-runner bug unless Windows BC gives the same answer;
- treat a Linux-only reading as data for alrunner, not as evidence of a bug.

Answers that do not depend on culture are unaffected: refusals, whether an error is raised, conversions, row counts.
`scripts/refusal-family.ts` records each family's server (`bcMeasured`) and names its Linux culture cells on `--join`.

## Verifying names before you compile

Virtual tables are easy to get wrong and the compiler error is unhelpful (`AL0118: The name
'"Session ID"' does not exist`). `Session` (2000000009) is the legacy table with no session id; the
one you want is **`Active Session`** (2000000110). Read the real shape out of the symbols rather
than guessing:

```bash
python - <<'PY'
import zipfile, io, json
p = "fixtures/sandbox-tests/.alpackages/Microsoft_System_28.0.47067.0.app"  # any fixture's .alpackages System app; match the file name to what is there
data = open(p, "rb").read()
z = zipfile.ZipFile(io.BytesIO(data[data.find(b"PK\x03\x04"):]))
sym = json.loads(z.read("SymbolReference.json").decode("utf-8-sig"))
def walk(ns):
    for t in ns.get("Tables") or []: yield t
    for c in ns.get("Namespaces") or []: yield from walk(c)
for t in walk(sym):
    if "session" in (t.get("Name") or "").lower():
        print(t["Name"], t.get("Id"), [f.get("Name") for f in t.get("Fields", [])])
PY
```

(`.app` files carry a header before the zip payload — hence the `PK\x03\x04` seek.)

## Finish the job

**Unpublish the probe** when done — a stray test extension on a shared container is someone else's
confusing afternoon. **Keep the source** in `scripts/<name>-probe/` with a README stating what was
measured, on which container and BC version. A measurement nobody can re-run is barely better than
a guess, and the next question in the same area reuses the scaffold.
