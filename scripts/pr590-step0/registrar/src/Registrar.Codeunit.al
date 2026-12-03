// PR-590 step 0. The control app runs a test only for a target with a registered artifact (TryBeginRun refuses
// 'artifact-mismatch' otherwise). This registers an invented artifact id for the R1290 probe app (its app id), so the
// driver can call RunMutantMany / RunMutantManyWithCoverage / RunMutantWithCoverage with mutantId "" against the
// plain probe build. Copied in shape from R658's probe.
codeunit 93910 "PR590 Step0 Register"
{
    Subtype = Install;

    trigger OnInstallAppPerCompany()
    var
        State: Codeunit "LC Control State";
    begin
        State.RegisterArtifact('3f2a9c61-7b1e-4d0a-9c55-12a8e0b4d290', '590c0de0590c0de0590c0de0590c0de0');
    end;
}

// The long call (spec revision 4): three methods of 135 s each on BC's own clock (bounded: each Sleep ends by itself),
// so one RunMany call at a 450 s ceiling lasts about 405 s, under BC's 480 s OData operation limit (R1296). 1.0.0.0 slept
// 240 s each and was cut at 480 s by BC. Nothing reads or writes a table.
codeunit 93911 "PR590 Step0 Long Tests"
{
    Subtype = Test;
    TestPermissions = Disabled;

    [Test]
    procedure Long1()
    begin
        Sleep(135000);
    end;

    [Test]
    procedure Long2()
    begin
        Sleep(135000);
    end;

    [Test]
    procedure Long3()
    begin
        Sleep(135000);
    end;
}
