namespace R1479.Probe;

codeunit 91584 "R1479 Util"
{
    /// <summary>Reads flag "op" and the method's spin flag once, spins on the CPU that long (wall clock, ceiling 120 s), then
    /// raises the MARK error that the runner stores on the line.</summary>
    procedure SpinThenMark(MethodTag: Text; SpinFlag: Text; DefaultMs: Integer)
    var
        OpTag: BigInteger;
        Ms: BigInteger;
        ReadAt: DateTime;
    begin
        OpTag := FlagValue('op', 0);
        Ms := FlagValue(SpinFlag, DefaultMs);
        ReadAt := CurrentDateTime;
        if Ms > 120000 then
            Ms := 120000;
        CpuSpin(Ms);
        Error('MARK op=%1 sid=%2 m=%3 ms=%4 t=%5', OpTag, SessionId(), MethodTag, Ms, Format(ReadAt, 0, 9));
    end;

    procedure FlagValue(FlagName: Text; DefaultValue: BigInteger): BigInteger
    var
        Flag: Record "R1479 Flag";
    begin
        Flag.ReadIsolation := IsolationLevel::ReadCommitted;
        if Flag.Get(CopyStr(FlagName, 1, 30)) then
            exit(Flag."Value");
        exit(DefaultValue);
    end;

    /// <summary>Pure CPU, no database and no Sleep; the clock is read every 20 000 iterations.</summary>
    procedure CpuSpin(Ms: BigInteger)
    var
        T0: DateTime;
        N: BigInteger;
        Sink: BigInteger;
    begin
        if Ms <= 0 then
            exit;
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
