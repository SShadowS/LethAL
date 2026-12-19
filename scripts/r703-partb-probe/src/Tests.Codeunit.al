namespace R703.PartB;

/// <summary>The methods the arms run. Each waits or spins on what the driver sets in "R703 Flag", and every loop is bounded
/// (Util.WaitForFlag at 60 s, Hang and CpuHang at 90 s). Nothing here asserts anything: a method's Result in
/// "Test Method Line" is the thing under measurement.</summary>
codeunit 91500 "R703 Probe Tests"
{
    Subtype = Test;

    /// <summary>Two instant passes: the earlier methods of a k = 3 grouped call (their lines persist inside the call).</summary>
    [Test]
    procedure QuickPass1()
    begin
    end;

    [Test]
    procedure QuickPass2()
    begin
    end;

    /// <summary>Polls flag "go" (a database read each round, up to 60 s), then passes. Arms A, A-lock.</summary>
    [Test]
    procedure SlowPass()
    var
        Util: Codeunit "R703 Util";
    begin
        Util.WaitForFlag('go', 60000);
    end;

    /// <summary>As SlowPass, then fails. Arm D.</summary>
    [Test]
    procedure FailAfterFlag()
    var
        Util: Codeunit "R703 Util";
    begin
        Util.WaitForFlag('go', 60000);
        Error('R703 expected failure');
    end;

    /// <summary>Touches the database every iteration for up to "hangms" ms (default and ceiling 90 000). After the loop it
    /// fails when "hangfail" = 1, else passes. A short "hangms" lets SeedStale record a real Success or Failure on this very
    /// method (S1, S2). Arm B, S1, S2.</summary>
    [Test]
    procedure Hang()
    var
        Util: Codeunit "R703 Util";
        T0: DateTime;
        LimitMs: BigInteger;
    begin
        LimitMs := Util.FlagValue('hangms', 90000);
        if LimitMs > 90000 then
            LimitMs := 90000;
        T0 := CurrentDateTime;
        repeat
            Util.FlagValue('go', 0);
        until CurrentDateTime - T0 >= LimitMs;
        if Util.FlagValue('hangfail', 0) = 1 then
            Error('R703 expected failure after hang');
    end;

    /// <summary>Pure CPU, no database, for 90 s. LATENCY arm.</summary>
    [Test]
    procedure CpuHang()
    var
        Util: Codeunit "R703 Util";
    begin
        Util.CpuSpin(90000);
    end;

    /// <summary>Sleep(20000), then passes. Arm C.</summary>
    [Test]
    procedure Sleep20()
    begin
        Sleep(20000);
    end;

    /// <summary>Pure CPU for "cpums" ms (read once at the start; default 4000, ceiling 90 000), then passes. S3: op N runs it
    /// short, then the flag is raised to 90 000 before op N+1 starts the same method.</summary>
    [Test]
    procedure CpuThenPass()
    var
        Util: Codeunit "R703 Util";
        Ms: BigInteger;
    begin
        Ms := Util.FlagValue('cpums', 4000);
        if Ms > 90000 then
            Ms := 90000;
        Util.CpuSpin(Ms);
    end;

    /// <summary>Fixed database work: "fixedn" (default 3000) read-and-modify rounds on a scratch flag row, rolled back with
    /// the test. SPREAD arm; the driver scales "fixedn" so one run takes about 1.5 s.</summary>
    [Test]
    procedure SlowFixed()
    var
        Scratch: Record "R703 Flag";
        Util: Codeunit "R703 Util";
        N: BigInteger;
        I: BigInteger;
    begin
        N := Util.FlagValue('fixedn', 3000);
        if N > 200000 then
            N := 200000;
        Scratch.Name := 'scratch';
        if not Scratch.Insert() then
            Scratch.Modify();
        for I := 1 to N do begin
            Scratch.Get('scratch');
            Scratch."Value" := I;
            Scratch.Modify();
        end;
    end;
}
