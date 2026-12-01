codeunit 91551 "R1290 Probe Tests 2"
{
    Subtype = Test;

    var
        K: Codeunit "R1290 Probe Kinds 2";

    local procedure Expect(Got: Integer; Want: Integer; What: Text)
    begin
        if Got <> Want then
            Error('%1: got %2, want %3', What, Got, Want);
    end;

    [Test]
    procedure CallStmt()
    begin
        Expect(K.CallStatement(4), 4, 'CallStatement(4)');
    end;

    [Test]
    procedure MethodCallStmt()
    begin
        Expect(K.MethodCallStatement(4), 2, 'MethodCallStatement(4)');
    end;

    [Test]
    procedure CallFirstTaken()
    begin
        Expect(K.CallFirstInBlock(4), 5, 'CallFirstInBlock(4)');
    end;

    [Test]
    procedure CallFirstNotTaken()
    begin
        Expect(K.CallFirstInBlock(0), 0, 'CallFirstInBlock(0)');
    end;

    [Test]
    procedure ForeachFirst3()
    begin
        Expect(K.ForeachFirstInBlock(3), 106, 'ForeachFirstInBlock(3)');
    end;

    [Test]
    procedure ForeachFirst0()
    begin
        Expect(K.ForeachFirstInBlock(0), 100, 'ForeachFirstInBlock(0)');
    end;

    [Test]
    procedure ForeachBlock3()
    begin
        Expect(K.ForeachBlockBody(3), 9, 'ForeachBlockBody(3)');
    end;

    [Test]
    procedure ForeachBlock0()
    begin
        Expect(K.ForeachBlockBody(0), 0, 'ForeachBlockBody(0)');
    end;

    [Test]
    procedure ExitTaken()
    begin
        Expect(K.ExitPlain(4), 5, 'ExitPlain(4)');
    end;

    [Test]
    procedure ExitFallThrough()
    begin
        Expect(K.ExitPlain(0), 0, 'ExitPlain(0)');
    end;

    [Test]
    procedure ExitLoop3()
    begin
        Expect(K.ExitInLoop(3), 3, 'ExitInLoop(3)');
    end;

    [Test]
    procedure ExitLoopNever()
    begin
        Expect(K.ExitInLoop(99), -1, 'ExitInLoop(99)');
    end;

    [Test]
    procedure ElseIf1()
    begin
        Expect(K.ElseIfChain(1), 10, 'ElseIfChain(1)');
    end;

    [Test]
    procedure ElseIf2()
    begin
        Expect(K.ElseIfChain(2), 20, 'ElseIfChain(2)');
    end;

    [Test]
    procedure ElseIf3()
    begin
        Expect(K.ElseIfChain(3), 30, 'ElseIfChain(3)');
    end;

    [Test]
    procedure ElseIfBlock1()
    begin
        Expect(K.ElseIfBlockChain(1), 10, 'ElseIfBlockChain(1)');
    end;

    [Test]
    procedure ElseIfBlock2()
    begin
        Expect(K.ElseIfBlockChain(2), 20, 'ElseIfBlockChain(2)');
    end;

    [Test]
    procedure ElseIfBlock3()
    begin
        Expect(K.ElseIfBlockChain(3), 30, 'ElseIfBlockChain(3)');
    end;

    [Test]
    procedure ForeachSurvivor3()
    begin
        Expect(K.ForeachSurvivor(3), 3, 'ForeachSurvivor(3)');
    end;

    [Test]
    procedure ForeachSurvivor0()
    begin
        Expect(K.ForeachSurvivor(0), 0, 'ForeachSurvivor(0)');
    end;

    [Test]
    procedure MultiCondBoth()
    begin
        Expect(K.MultiLineCondition(1, 1), 1, 'MultiLineCondition(1,1)');
    end;

    [Test]
    procedure MultiCondFirstFalse()
    begin
        Expect(K.MultiLineCondition(0, 1), 0, 'MultiLineCondition(0,1)');
    end;

    [Test]
    procedure MultiCondSecondFalse()
    begin
        Expect(K.MultiLineCondition(1, 0), 0, 'MultiLineCondition(1,0)');
    end;
}
