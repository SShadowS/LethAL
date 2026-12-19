namespace R703.PartB;

using System.Integration;

/// <summary>A copy of the control app's per-session suite counter. SingleInstance is per SESSION, so whether every web-service
/// call sees a fresh instance (and so always "LC1") is exactly what SuiteNameNow reports.</summary>
codeunit 91503 "R703 Probe State"
{
    SingleInstance = true;

    var
        SuiteCounter: Integer;

    /// <summary>Copy of extensions/lethal-control/src/ControlState.Codeunit.al NextSuiteName (:59-64), unchanged.</summary>
    procedure NextSuiteName(): Code[10]
    begin
        SuiteCounter += 1;
        if SuiteCounter > 999999 then
            SuiteCounter := 1;
        exit(CopyStr('LC' + Format(SuiteCounter), 1, 10));
    end;

    procedure Counter(): Integer
    begin
        exit(SuiteCounter);
    end;
}

/// <summary>Registers "R703Probe" as a web service (the control app's Install.Codeunit.al shape, .claude/skills/al-probe).</summary>
codeunit 91504 "R703 Probe Install"
{
    Subtype = Install;

    trigger OnInstallAppPerCompany()
    var
        Tws: Record "Tenant Web Service";
    begin
        if Tws.Get(Tws."Object Type"::Codeunit, 'R703Probe') then
            exit;
        Tws.Init();
        Tws."Object Type" := Tws."Object Type"::Codeunit;
        Tws."Object ID" := Codeunit::"R703 Probe API";
        Tws."Service Name" := 'R703Probe';
        Tws.Published := true;
        Tws.Insert(true);
    end;
}
