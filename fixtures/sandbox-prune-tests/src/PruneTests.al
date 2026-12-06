codeunit 75150 "Prune Tests"
{
    Subtype = Test;
    TestPermissions = Disabled;

    // Every test passes alone and in any order (spec section 6: an empty od in every leg). T06 and T07 arm the flag
    // themselves, unlike sandbox-reach's.
    // SC: each P test covers Stamp and one Carry procedure, so the covering order ties on members and falls to the
    // name: P1..P5. P3-P5 sleep 20 s each, so the planned calls are [P1, P2, P3], [P4], [P5] (P = 30 s): a mutant
    // only P1 reaches keeps call 1 and drops calls 2 and 3 (SUFFIX-C), and P2Read, in call 1, reads what P1 left.

    [Test]
    procedure T01ScoreMode1()
    var
        Logic: Codeunit "Prune Logic";
    begin
        if Logic.Score(1, 5) <> 15 then
            Error('Score(1,5) = %1, expected 15', Logic.Score(1, 5));
    end;

    [Test]
    procedure T02BigMode1()
    var
        Logic: Codeunit "Prune Logic";
    begin
        if not Logic.Big(1, 11) then
            Error('Big(1,11) expected true');
        if Logic.Big(1, 10) then
            Error('Big(1,10) expected false');
    end;

    [Test]
    procedure T03TallyKind1()
    var
        Logic: Codeunit "Prune Logic";
    begin
        if Logic.Tally(1, 4) <> 12 then
            Error('Tally(1,4) = %1, expected 12', Logic.Tally(1, 4));
    end;

    [Test]
    procedure T04ClampPositive()
    var
        Logic: Codeunit "Prune Logic";
    begin
        if Logic.Clamp(5) <> 12 then
            Error('Clamp(5) = %1, expected 12', Logic.Clamp(5));
    end;

    [Test]
    procedure T05ArmState()
    var
        State: Codeunit "Prune State";
    begin
        State.Arm();
        if not State.IsArmed() then
            Error('state not armed');
    end;

    [Test]
    procedure T06LateArmed()
    var
        State: Codeunit "Prune State";
        Logic: Codeunit "Prune Logic";
    begin
        State.Arm();
        if Logic.Late(3) <> 26 then
            Error('Late(3) = %1, expected 26', Logic.Late(3));
    end;

    [Test]
    procedure T07LateMixArmed()
    var
        State: Codeunit "Prune State";
        Logic: Codeunit "Prune Logic";
    begin
        State.Arm();
        if Logic.LateMix(4) <> 6 then
            Error('LateMix(4) = %1, expected 6', Logic.LateMix(4));
    end;

    [Test]
    procedure P1Stamp()
    var
        Stamp: Codeunit "Prune Stamp";
    begin
        // Reaches SC's line and asserts nothing about the value it leaves.
        Stamp.Stamp(1);
    end;

    [Test]
    procedure P2Read()
    var
        Stamp: Codeunit "Prune Stamp";
        Carry: Codeunit "Prune Carry";
    begin
        // Never reaches SC's line. Unmutated it reads 0 (alone) or 7 (after P1); 8 only under SC's 7 -> 8 mutant.
        Stamp.Stamp(0);
        if Carry.Read() = 8 then
            Error('Carry = 8 after Stamp');
    end;

    [Test]
    procedure P3Fill()
    begin
        Fill();
    end;

    [Test]
    procedure P4Fill()
    begin
        Fill();
    end;

    [Test]
    procedure P5Fill()
    begin
        Fill();
    end;

    local procedure Fill()
    var
        Stamp: Codeunit "Prune Stamp";
        Carry: Codeunit "Prune Carry";
    begin
        Stamp.Stamp(0);
        if Carry.Read() = -1 then
            Error('unreachable');
        Sleep(20000);
    end;
}
