table 96330 "PZI Line"
{
    fields
    {
        field(1; "No."; Code[20]) { }
        field(2; Id; Integer) { }
    }
    keys { key(PK; "No.", Id) { Clustered = true; } }
}

table 96331 "PZI Header"
{
    fields
    {
        field(1; "Entry No"; Integer) { }
    }
    keys { key(PK; "Entry No") { Clustered = true; } }
}

codeunit 96332 "PZI Probe Tests"
{
    Subtype = Test;

    local procedure Rows()
    var
        L: Record "PZI Line";
    begin
        L.DeleteAll();
        Add('1', 1);
        Add('1', 2);
        Add('10', 3);
        Add('01', 4);
        Add('A1', 5);
    end;

    local procedure Add(No: Code[20]; Id: Integer)
    var
        L: Record "PZI Line";
    begin
        L."No." := No;
        L.Id := Id;
        L.Insert();
    end;

    [Test]
    procedure SetRangeCodeFromFieldRefIntegerValue()
    var
        L: Record "PZI Line";
        H: Record "PZI Header";
        RR: RecordRef;
    begin
        Rows();
        H.DeleteAll();
        H."Entry No" := 1;
        H.Insert();
        RR.GetTable(H);
        L.SetRange("No.", RR.Field(H.FieldNo("Entry No")).Value);
        Error('MEASURED count=%1 filter=[%2]', L.Count(), L.GetFilter("No."));
    end;

    [Test]
    procedure SetRangeCodeFromVariantInteger()
    var
        L: Record "PZI Line";
        V: Variant;
        I: Integer;
    begin
        Rows();
        I := 10;
        V := I;
        L.SetRange("No.", V);
        Error('MEASURED count=%1 filter=[%2]', L.Count(), L.GetFilter("No."));
    end;

    [Test]
    procedure SetFilterCodeFromVariantInteger()
    var
        L: Record "PZI Line";
        V: Variant;
        I: Integer;
    begin
        Rows();
        I := 1;
        V := I;
        L.SetFilter("No.", '%1', V);
        Error('MEASURED count=%1 filter=[%2]', L.Count(), L.GetFilter("No."));
    end;
}
