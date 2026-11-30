// R1273 probe (invented): the code under test each carrier uses. Writer and reader call the SAME procedure, so both
// tests cover the same members and R197's order (fewest members, then name) runs the writer `A_` first.
table 91772 "R1273 Marker"
{
    DataClassification = SystemMetadata;

    fields
    {
        field(1; "Key"; Integer) { }
        field(2; Val; Text[30]) { }
    }
    keys { key(PK; "Key") { Clustered = true; } }
}

codeunit 91774 "R1273 Commit"
{
    // C3: a Commit in the code under test. Write: replace the marker row and COMMIT. Returns whether it exists.
    procedure Marker(Write: Boolean): Boolean
    var
        M: Record "R1273 Marker";
    begin
        if Write then begin
            if M.Get(1273) then
                M.Delete();
            M.Init();
            M."Key" := 1273;
            M.Val := 'committed';
            M.Insert();
            Commit();
        end;
        exit(M.Get(1273));
    end;
}

codeunit 91775 "R1273 Events"
{
    // C1, C2: an event a manually bound subscriber (in the test app) rewrites. 0 when no subscriber is bound.
    procedure Fire(): Integer
    var
        V: Integer;
    begin
        V := 0;
        OnProbe(V);
        exit(V);
    end;

    [IntegrationEvent(false, false)]
    local procedure OnProbe(var Value: Integer)
    begin
    end;
}

codeunit 91776 "R1273 State"
{
    // C4: session-lived state in a SingleInstance codeunit of the code under test.
    SingleInstance = true;

    var
        Held: Integer;

    procedure Value(NewValue: Integer; SetIt: Boolean): Integer
    begin
        if SetIt then
            Held := NewValue;
        exit(Held);
    end;
}
