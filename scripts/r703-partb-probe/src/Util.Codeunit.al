namespace R703.PartB;

/// <summary>Bounded waits and spins. Every loop has a hard ceiling so a negative result cannot wedge the server.</summary>
codeunit 91501 "R703 Util"
{
    /// <summary>The flag's value, or Default when the row is absent. A fresh committed read each call.</summary>
    procedure FlagValue(FlagName: Code[30]; Default: BigInteger): BigInteger
    var
        Flag: Record "R703 Flag";
    begin
        SelectLatestVersion();
        Flag.ReadIsolation := IsolationLevel::ReadCommitted;
        if Flag.Get(FlagName) then
            exit(Flag."Value");
        exit(Default);
    end;

    /// <summary>Polls the flag table (a database read each round) until the flag is 1 or MaxMs passed.
    /// Returns true when the flag was seen. MaxMs is clamped to 60 000.</summary>
    procedure WaitForFlag(FlagName: Code[30]; MaxMs: Integer): Boolean
    var
        T0: DateTime;
    begin
        if MaxMs > 60000 then
            MaxMs := 60000;
        T0 := CurrentDateTime;
        repeat
            if FlagValue(FlagName, 0) = 1 then
                exit(true);
            Sleep(100);
        until CurrentDateTime - T0 >= MaxMs;
        exit(false);
    end;

    /// <summary>Pure CPU, no database and no Sleep, for Ms milliseconds (clamped to 90 000). The clock is read
    /// every 20 000 iterations so the loop is CPU-bound.</summary>
    procedure CpuSpin(Ms: Integer)
    var
        T0: DateTime;
        N: BigInteger;
        Sink: BigInteger;
    begin
        if Ms > 90000 then
            Ms := 90000;
        T0 := CurrentDateTime;
        repeat
            N += 1;
            Sink := (Sink + N * 7) mod 1000003;
            if N mod 20000 = 0 then
                if CurrentDateTime - T0 >= Ms then
                    exit;
        until false;
    end;
}
