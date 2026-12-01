codeunit 91550 "R1290 Probe Tests"
{
    Subtype = Test;

    var
        K: Codeunit "R1290 Probe Kinds";

    local procedure Expect(Got: Integer; Want: Integer; What: Text)
    begin
        if Got <> Want then
            Error('%1: got %2, want %3', What, Got, Want);
    end;

    [Test]
    procedure Repeat3()
    begin
        Expect(K.RepeatLoop(3), 3, 'RepeatLoop(3)');
    end;

    [Test]
    procedure Repeat0()
    begin
        Expect(K.RepeatLoop(0), 1, 'RepeatLoop(0)');
    end;

    [Test]
    procedure RepeatBlock3()
    begin
        Expect(K.RepeatBlock(3), 6, 'RepeatBlock(3)');
    end;

    [Test]
    procedure While3()
    begin
        Expect(K.WhileLoop(3), 3, 'WhileLoop(3)');
    end;

    [Test]
    procedure While0()
    begin
        Expect(K.WhileLoop(0), 0, 'WhileLoop(0)');
    end;

    [Test]
    procedure WhileBlock3()
    begin
        Expect(K.WhileBlock(3), 6, 'WhileBlock(3)');
    end;

    [Test]
    procedure WhileBlock0()
    begin
        Expect(K.WhileBlock(0), 0, 'WhileBlock(0)');
    end;

    [Test]
    procedure For3()
    begin
        Expect(K.ForLoop(3), 6, 'ForLoop(3)');
    end;

    [Test]
    procedure For0()
    begin
        Expect(K.ForLoop(0), 0, 'ForLoop(0)');
    end;

    [Test]
    procedure ForBlock3()
    begin
        Expect(K.ForBlock(3), 9, 'ForBlock(3)');
    end;

    [Test]
    procedure ForBlock0()
    begin
        Expect(K.ForBlock(0), 0, 'ForBlock(0)');
    end;

    [Test]
    procedure Foreach3()
    begin
        Expect(K.ForeachLoop(3), 6, 'ForeachLoop(3)');
    end;

    [Test]
    procedure Foreach0()
    begin
        Expect(K.ForeachLoop(0), 0, 'ForeachLoop(0)');
    end;

    [Test]
    procedure IfThenTaken()
    begin
        Expect(K.IfThen(5), 1, 'IfThen(5)');
    end;

    [Test]
    procedure IfThenNotTaken()
    begin
        Expect(K.IfThen(0), 0, 'IfThen(0)');
    end;

    [Test]
    procedure IfElseThen()
    begin
        Expect(K.IfElse(5), 1, 'IfElse(5)');
    end;

    [Test]
    procedure IfElseElse()
    begin
        Expect(K.IfElse(0), 2, 'IfElse(0)');
    end;

    [Test]
    procedure IfBlockTaken()
    begin
        Expect(K.IfBlock(5), 6, 'IfBlock(5)');
    end;

    [Test]
    procedure IfBlockNotTaken()
    begin
        Expect(K.IfBlock(0), 0, 'IfBlock(0)');
    end;

    [Test]
    procedure Case1()
    begin
        Expect(K.CaseOf(1), 10, 'CaseOf(1)');
    end;

    [Test]
    procedure Case2()
    begin
        Expect(K.CaseOf(2), 20, 'CaseOf(2)');
    end;

    [Test]
    procedure CaseElse()
    begin
        Expect(K.CaseOf(7), 0, 'CaseOf(7)');
    end;

    [Test]
    procedure MultiLine()
    begin
        Expect(K.MultiLineAssign(4), 5, 'MultiLineAssign(4)');
    end;

    [Test]
    procedure Call()
    begin
        Expect(K.CallStatement(5), 2, 'CallStatement(5)');
    end;
}
