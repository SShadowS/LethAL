// Invented repro (lethal-bugs, 2026-12-29). A page sets a variable in OnAfterGetRecord, and an action has Enabled = <that variable>.
// A handler goes to a row with GoToKey, invokes the action, and goes on to the next row. On BC the action is enabled on the new
// row and runs. A stale Enabled makes Invoke do nothing, without an error; with a filtered page the next GoToKey then answers No.
// Every test ends with Error('MEASURED ...').
table 91560 "EG Row"
{
    fields
    {
        field(1; Grp; Integer) { }
        field(2; No; Integer) { }
        field(3; Target; Integer) { }
    }
    keys
    {
        key(PK; Grp, No) { }
    }
}

page 91561 "EG Rows"
{
    PageType = NavigatePage;
    SourceTable = "EG Row";
    InsertAllowed = false;
    ModifyAllowed = false;
    DeleteAllowed = false;

    layout
    {
        area(Content)
        {
            repeater(Lines)
            {
                field(Grp; Rec.Grp) { ApplicationArea = All; }
                field(No; Rec.No) { ApplicationArea = All; }
                field(Tgt; HopTo) { ApplicationArea = All; }
            }
        }
    }
    actions
    {
        area(Processing)
        {
            action(NextHop)
            {
                ApplicationArea = All;
                InFooterBar = true;
                Enabled = HopEnabled;

                trigger OnAction()
                begin
                    Rec.SetRange(Grp, HopTo);
                    if Rec.FindFirst() then;
                    CurrPage.Update(false);
                end;
            }
        }
    }

    trigger OnAfterGetRecord()
    begin
        HopTo := Rec.Target;
        HopEnabled := HopTo > 0;
    end;

    var
        HopEnabled: Boolean;
        HopTo: Integer;
}

codeunit 91562 "EG Tests"
{
    Subtype = Test;
    TestPermissions = Disabled;

    [Test]
    [TransactionModel(TransactionModel::AutoRollback)]
    [HandlerFunctions('Walk')]
    procedure NoView_Small()
    var
        P: Page "EG Rows";
    begin
        Fill();
        P.RunModal();
        Error('MEASURED %1', Seen);
    end;

    [Test]
    [TransactionModel(TransactionModel::AutoRollback)]
    [HandlerFunctions('Walk')]
    procedure View_Small()
    var
        R: Record "EG Row";
        P: Page "EG Rows";
    begin
        Fill();
        R.SetRange(Grp, 1);
        P.SetTableView(R);
        P.RunModal();
        Error('MEASURED %1', Seen);
    end;

    // The same without reading Enabled first, so the reading is not what makes it stale.
    [Test]
    [TransactionModel(TransactionModel::AutoRollback)]
    [HandlerFunctions('Blind')]
    procedure Blind_View_Small()
    var
        R: Record "EG Row";
        P: Page "EG Rows";
    begin
        Fill();
        R.SetRange(Grp, 1);
        P.SetTableView(R);
        P.RunModal();
        Error('MEASURED %1', Seen);
    end;

    [ModalPageHandler]
    procedure Walk(var P: TestPage "EG Rows")
    begin
        Seen := '';
        Note(P, 'open');
        Seen += StrSubstNo('goto(1,2)=%1 ', P.GoToKey(1, 2));
        Note(P, 'row 1,2');
        if P.NextHop.Enabled() then P.NextHop.Invoke();
        Note(P, 'after hop 1');
        Seen += StrSubstNo('goto(2,3)=%1 ', P.GoToKey(2, 3));
        Note(P, 'row 2,3');
        if P.NextHop.Enabled() then P.NextHop.Invoke();
        Note(P, 'after hop 2');
        Seen += StrSubstNo('goto(3,2)=%1 ', P.GoToKey(3, 2));
        Note(P, 'end');
    end;

    [ModalPageHandler]
    procedure Blind(var P: TestPage "EG Rows")
    begin
        Seen := StrSubstNo('goto(1,2)=%1 ', P.GoToKey(1, 2));
        P.NextHop.Invoke();
        Seen += StrSubstNo('goto(2,3)=%1 ', P.GoToKey(2, 3));
        P.NextHop.Invoke();
        Seen += StrSubstNo('goto(3,2)=%1 ', P.GoToKey(3, 2));
        Note(P, 'end');
    end;

    local procedure Note(var P: TestPage "EG Rows"; At: Text)
    begin
        Seen += StrSubstNo('[%1: %2/%3 target %4 enabled %5] ', At, P.Grp.Value(), P.No.Value(), P.Tgt.Value(), Format(P.NextHop.Enabled(), 0, 9));
    end;

    local procedure Fill()
    var
        I: Integer;
    begin
        for I := 1 to 3 do Add(1, I, 0);
        for I := 1 to 10 do Add(2, I, 0);
        for I := 1 to 5 do Add(3, I, 0);
        SetTarget(1, 2, 2);
        SetTarget(2, 3, 3);
    end;

    local procedure Add(G: Integer; N: Integer; T: Integer)
    var
        R: Record "EG Row";
    begin
        R.Grp := G;
        R.No := N;
        R.Target := T;
        R.Insert();
    end;

    local procedure SetTarget(G: Integer; N: Integer; T: Integer)
    var
        R: Record "EG Row";
    begin
        R.Get(G, N);
        R.Target := T;
        R.Modify();
    end;

    var
        Seen: Text;
}
