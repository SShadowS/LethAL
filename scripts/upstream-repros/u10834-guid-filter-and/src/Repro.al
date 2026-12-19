table 108340 "PZG Row"
{
    fields
    {
        field(1; Id; Integer) { }
        field(3; Ref; Guid) { }
    }
    keys { key(PK; Id) { Clustered = true; } }
}

codeunit 108341 "PZG Guid Filter Tests"
{
    Subtype = Test;

    local procedure Rows()
    var
        R: Record "PZG Row";
    begin
        R.DeleteAll();
        Add(1, '70912191-3c4c-49fc-a1de-bc6ea1ac9da6');
        Add(2, '{F4D9555A-A512-45DE-A6D6-27A8B6077139}');
        Add(3, 'a0b1c2d3-e4f5-4a6b-8c7d-0e1f2a3b4c5d');
    end;

    local procedure Add(Id: Integer; G: Text)
    var
        R: Record "PZG Row";
    begin
        R.Id := Id;
        Evaluate(R.Ref, G);
        R.Insert();
    end;

    [Test]
    procedure SetFilterGuidNotEqualTwoTextLiterals()
    var
        R: Record "PZG Row";
    begin
        Rows();
        R.SetFilter(Ref, '<>%1&<>%2', '70912191-3c4c-49fc-a1de-bc6ea1ac9da6', 'f4d9555a-a512-45de-a6d6-27a8b6077139');
        R.FindFirst();
        Error('MEASURED count=%1 id=%2', R.Count(), R.Id);
    end;
}
