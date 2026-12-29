// Invented repro (lethal-bugs, 2026-11-22): a record variable copied from another row of the same table (`Copy := Src`), moved
// to the key of a row that already exists, then Modify(true) without a Find. Each test seeds two rows, does one shape, and ends
// with Error('MEASURED ok'); an error on the way is the test's message instead. One codeunit per cell, so nothing cascades.
//   cell 1: Insert(true) fails (the key exists), then TransferFields + Modify(true), NO Find
//   cell 2: the same WITH Find before TransferFields (the control)
//   cell 3: no Insert attempt: move the key, TransferFields + Modify(true), NO Find
//   cell 4: Copy := Src, Modify(true) on Src's own key, no Find (the copied version, same row)
table 91750 "MAF Row"
{
    fields
    {
        field(1; "Code"; Code[20]) { }
        field(2; "Name"; Text[50]) { }
    }
    keys
    {
        key(PK; "Code") { Clustered = true; }
    }
}

codeunit 91751 "MAF Seed"
{
    procedure Seed(var Src: Record "MAF Row")
    var
        Other: Record "MAF Row";
    begin
        Other.DeleteAll();
        Other.Code := 'TARGET';
        Other.Name := 'old';
        Other.Insert();
        Src.Code := 'SOURCE';
        Src.Name := 'new';
        Src.Insert();
        Src.Get('SOURCE');
    end;
}

codeunit 91756 "MAF Copier"
{
    // The shape run twice: copy Src to ToCode; if the row exists, TransferFields + Modify(true) without a Find.
    procedure CopyTo(var Src: Record "MAF Row"; ToCode: Code[20])
    var
        Copy: Record "MAF Row";
    begin
        Copy := Src;
        Copy.Code := ToCode;
        if not Copy.Insert(true) then begin
            Copy.TransferFields(Src, false);
            Copy.Modify(true);
        end;
    end;

    procedure Touch(RowCode: Code[20])
    var
        Other: Record "MAF Row";
    begin
        Other.Get(RowCode);
        Other.Name := CopyStr(Other.Name + '+', 1, MaxStrLen(Other.Name));
        Other.Modify(true);
    end;
}

codeunit 91757 "MAF Cell5 Test"
{
    Subtype = Test;

    [Test]
    procedure RunTwiceNoWriteBetween()
    var
        C: Codeunit "MAF Copier";
        Src: Record "MAF Row";
    begin
        Src.DeleteAll();
        Src.Code := 'SOURCE';
        Src.Name := 'new';
        Src.Insert();
        Src.Get('SOURCE');
        C.CopyTo(Src, 'TARGET');
        C.CopyTo(Src, 'TARGET');
        Error('MEASURED cell5 ok');
    end;
}

codeunit 91758 "MAF Cell6 Test"
{
    Subtype = Test;

    [Test]
    procedure RunTwiceTargetWrittenBetween()
    var
        C: Codeunit "MAF Copier";
        Src: Record "MAF Row";
    begin
        Src.DeleteAll();
        Src.Code := 'SOURCE';
        Src.Name := 'new';
        Src.Insert();
        Src.Get('SOURCE');
        C.CopyTo(Src, 'TARGET');
        C.Touch('TARGET');
        C.CopyTo(Src, 'TARGET');
        Error('MEASURED cell6 ok');
    end;
}

codeunit 91759 "MAF Cell7 Test"
{
    Subtype = Test;

    [Test]
    procedure RunTwiceSourceWrittenBetween()
    var
        C: Codeunit "MAF Copier";
        Src: Record "MAF Row";
    begin
        Src.DeleteAll();
        Src.Code := 'SOURCE';
        Src.Name := 'new';
        Src.Insert();
        Src.Get('SOURCE');
        C.CopyTo(Src, 'TARGET');
        C.Touch('SOURCE');
        C.CopyTo(Src, 'TARGET');
        Error('MEASURED cell7 ok');
    end;
}

codeunit 91752 "MAF Cell1 Test"
{
    Subtype = Test;

    [Test]
    procedure FailedInsertThenModifyNoFind()
    var
        S: Codeunit "MAF Seed";
        Src: Record "MAF Row";
        Copy: Record "MAF Row";
    begin
        S.Seed(Src);
        Copy := Src;
        Copy.Code := 'TARGET';
        if not Copy.Insert(true) then begin
            Copy.TransferFields(Src, false);
            Copy.Modify(true);
        end;
        Error('MEASURED cell1 ok');
    end;
}

codeunit 91753 "MAF Cell2 Test"
{
    Subtype = Test;

    [Test]
    procedure FailedInsertThenFindThenModify()
    var
        S: Codeunit "MAF Seed";
        Src: Record "MAF Row";
        Copy: Record "MAF Row";
    begin
        S.Seed(Src);
        Copy := Src;
        Copy.Code := 'TARGET';
        if not Copy.Insert(true) then begin
            Copy.Find();
            Copy.TransferFields(Src, false);
            Copy.Modify(true);
        end;
        Error('MEASURED cell2 ok');
    end;
}

codeunit 91754 "MAF Cell3 Test"
{
    Subtype = Test;

    [Test]
    procedure MovedKeyModifyNoInsertNoFind()
    var
        S: Codeunit "MAF Seed";
        Src: Record "MAF Row";
        Copy: Record "MAF Row";
    begin
        S.Seed(Src);
        Copy := Src;
        Copy.Code := 'TARGET';
        Copy.TransferFields(Src, false);
        Copy.Modify(true);
        Error('MEASURED cell3 ok');
    end;
}

codeunit 91755 "MAF Cell4 Test"
{
    Subtype = Test;

    [Test]
    procedure CopiedRowSameKeyModifyNoFind()
    var
        S: Codeunit "MAF Seed";
        Src: Record "MAF Row";
        Copy: Record "MAF Row";
    begin
        S.Seed(Src);
        Copy := Src;
        Copy.Name := 'newer';
        Copy.Modify(true);
        Error('MEASURED cell4 ok');
    end;
}
