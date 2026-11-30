// R1273 probe (invented). One test codeunit per carrier: `A_Write` leaves the carrier behind and PASSES; `B_Read`
// PASSES unless the carrier reached it, and then fails with `CARRIED Ck ...`. Run alone (the baseline's single-method
// calls) and batched (a mutant of Tk runs A_Write then B_Read in one RunMutantMany op), the two outcomes tell the
// carriers apart. Every test calls the same target procedures as its pair, so both cover the same members.

codeunit 91790 "R1273 Sub Manual"
{
    EventSubscriberInstance = Manual;

    [EventSubscriber(ObjectType::Codeunit, Codeunit::"R1273 Events", 'OnProbe', '', false, false)]
    local procedure Rewrite(var Value: Integer)
    begin
        Value := 11;
    end;
}

codeunit 91791 "R1273 Sub Held"
{
    EventSubscriberInstance = Manual;

    [EventSubscriber(ObjectType::Codeunit, Codeunit::"R1273 Events", 'OnProbe', '', false, false)]
    local procedure Rewrite(var Value: Integer)
    begin
        Value := 22;
    end;
}

codeunit 91792 "R1273 Holder"
{
    // C2: the bound subscriber instance lives in a SingleInstance codeunit, so it outlives the test codeunit.
    SingleInstance = true;

    var
        Sub: Codeunit "R1273 Sub Held";

    procedure BindIt()
    begin
        if BindSubscription(Sub) then;
    end;
}

codeunit 91793 "R1273 C1 LocalBind"
{
    // C1: a manual binding through a LOCAL subscriber variable, never unbound.
    Subtype = Test;

    [Test]
    procedure A_Write()
    var
        Touch: Codeunit "R1273 Touch";
        Events: Codeunit "R1273 Events";
        Sub: Codeunit "R1273 Sub Manual";
    begin
        if Touch.T1() = 0 then;
        BindSubscription(Sub);
        if Events.Fire() <> 11 then
            Error('PROBE C1 the bound subscriber did not fire in the writer');
    end;

    [Test]
    procedure B_Read()
    var
        Touch: Codeunit "R1273 Touch";
        Events: Codeunit "R1273 Events";
        V: Integer;
    begin
        if Touch.T1() = 0 then;
        V := Events.Fire();
        if V <> 0 then
            Error('CARRIED C1 a subscriber bound in an earlier test fired: %1', V);
    end;
}

codeunit 91794 "R1273 C2 HeldBind"
{
    // C2: a manual binding held by a SingleInstance codeunit, never unbound.
    Subtype = Test;

    [Test]
    procedure A_Write()
    var
        Touch: Codeunit "R1273 Touch";
        Events: Codeunit "R1273 Events";
        Holder: Codeunit "R1273 Holder";
    begin
        if Touch.T2() = 0 then;
        Holder.BindIt();
        if Events.Fire() <> 22 then
            Error('PROBE C2 the held subscriber did not fire in the writer');
    end;

    [Test]
    procedure B_Read()
    var
        Touch: Codeunit "R1273 Touch";
        Events: Codeunit "R1273 Events";
        V: Integer;
    begin
        if Touch.T2() = 0 then;
        V := Events.Fire();
        if V <> 0 then
            Error('CARRIED C2 a subscriber bound in an earlier test fired: %1', V);
    end;
}

codeunit 91795 "R1273 C3 Commit"
{
    // C3: the code under test commits a row. Run 1 (restrictive test permissions) refused the writer's insert, so the
    // codeunit runs with test permissions off.
    Subtype = Test;
    TestPermissions = Disabled;

    [Test]
    procedure A_Write()
    var
        Touch: Codeunit "R1273 Touch";
        C: Codeunit "R1273 Commit";
    begin
        if Touch.T3() = 0 then;
        if not C.Marker(true) then
            Error('PROBE C3 the committed row is missing in the writer');
    end;

    [Test]
    procedure B_Read()
    var
        Touch: Codeunit "R1273 Touch";
        C: Codeunit "R1273 Commit";
    begin
        if Touch.T3() = 0 then;
        if C.Marker(false) then
            Error('CARRIED C3 a row committed by an earlier test exists');
    end;
}

codeunit 91796 "R1273 C4 SingleInstance"
{
    // C4: a SingleInstance codeunit's global in the code under test.
    Subtype = Test;

    [Test]
    procedure A_Write()
    var
        Touch: Codeunit "R1273 Touch";
        S: Codeunit "R1273 State";
    begin
        if Touch.T4() = 0 then;
        if S.Value(4, true) <> 4 then
            Error('PROBE C4 the value did not hold in the writer');
    end;

    [Test]
    procedure B_Read()
    var
        Touch: Codeunit "R1273 Touch";
        S: Codeunit "R1273 State";
        V: Integer;
    begin
        if Touch.T4() = 0 then;
        V := S.Value(0, false);
        if V <> 0 then
            Error('CARRIED C4 a SingleInstance value set by an earlier test: %1', V);
    end;
}

codeunit 91797 "R1273 C5 Language"
{
    // C5: a session setting, GlobalLanguage.
    Subtype = Test;

    [Test]
    procedure A_Write()
    var
        Touch: Codeunit "R1273 Touch";
    begin
        if Touch.T5() = 0 then;
        GlobalLanguage(1030);
        if GlobalLanguage() <> 1030 then
            Error('PROBE C5 the language did not change in the writer');
    end;

    [Test]
    procedure B_Read()
    var
        Touch: Codeunit "R1273 Touch";
    begin
        if Touch.T5() = 0 then;
        if GlobalLanguage() = 1030 then
            Error('CARRIED C5 GlobalLanguage set by an earlier test: %1', GlobalLanguage());
    end;
}

codeunit 91798 "R1273 C6 WorkDate"
{
    // C6: a session setting, WorkDate.
    Subtype = Test;

    [Test]
    procedure A_Write()
    var
        Touch: Codeunit "R1273 Touch";
    begin
        if Touch.T6() = 0 then;
        WorkDate(DMY2Date(3, 3, 2003));
        if WorkDate() <> DMY2Date(3, 3, 2003) then
            Error('PROBE C6 the work date did not change in the writer');
    end;

    [Test]
    procedure B_Read()
    var
        Touch: Codeunit "R1273 Touch";
    begin
        if Touch.T6() = 0 then;
        if WorkDate() = DMY2Date(3, 3, 2003) then
            Error('CARRIED C6 WorkDate set by an earlier test: %1', WorkDate());
    end;
}

codeunit 91799 "R1273 C7 NumberSequence"
{
    // C7: a number sequence (not transactional). The reader removes it, so the probe can run again.
    Subtype = Test;

    [Test]
    procedure A_Write()
    var
        Touch: Codeunit "R1273 Touch";
    begin
        if Touch.T7() = 0 then;
        if NumberSequence.Exists('R1273Probe') then
            NumberSequence.Delete('R1273Probe');
        NumberSequence.Insert('R1273Probe', 0, 1);
        if NumberSequence.Next('R1273Probe') <> 0 then;
    end;

    [Test]
    procedure B_Read()
    var
        Touch: Codeunit "R1273 Touch";
        Found: Boolean;
    begin
        if Touch.T7() = 0 then;
        Found := NumberSequence.Exists('R1273Probe');
        if Found then
            NumberSequence.Delete('R1273Probe');
        if Found then
            Error('CARRIED C7 a number sequence inserted by an earlier test exists');
    end;
}
