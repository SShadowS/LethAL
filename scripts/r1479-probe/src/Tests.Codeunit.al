namespace R1479.Probe;

/// <summary>Suite A. Every method ends in a MARK error, so the line's stored message names who wrote the result:
/// MARK op=(flag "op" read at start) sid=(SessionId) m=(method) ms=(spin read) t=(when the flags were read).
/// Q1 spins flag "q1ms" (default 0), Q2 is instant, Work spins flag "ms" (default 4000). Flags are read ONCE at the
/// start, so a later raise by the driver cannot change what a running method does.</summary>
codeunit 91582 "R1479 Tests A"
{
    Subtype = Test;

    [Test]
    procedure Q1()
    var
        Util: Codeunit "R1479 Util";
    begin
        Util.SpinThenMark('A.Q1', 'q1ms', 0);
    end;

    [Test]
    procedure Q2()
    var
        Util: Codeunit "R1479 Util";
    begin
        Util.SpinThenMark('A.Q2', 'q2ms', 0);
    end;

    [Test]
    procedure Work()
    var
        Util: Codeunit "R1479 Util";
    begin
        Util.SpinThenMark('A.Work', 'ms', 4000);
    end;
}

/// <summary>Suite B: the same shape with other method names, so B.Other sits on the line A.Work has in suite A (arm P2:
/// does a late result cross to another method on the same line number?).</summary>
codeunit 91583 "R1479 Tests B"
{
    Subtype = Test;

    [Test]
    procedure R1()
    var
        Util: Codeunit "R1479 Util";
    begin
        Util.SpinThenMark('B.R1', 'q1ms', 0);
    end;

    [Test]
    procedure R2()
    var
        Util: Codeunit "R1479 Util";
    begin
        Util.SpinThenMark('B.R2', 'q2ms', 0);
    end;

    [Test]
    procedure Other()
    var
        Util: Codeunit "R1479 Util";
    begin
        Util.SpinThenMark('B.Other', 'ms', 4000);
    end;
}
