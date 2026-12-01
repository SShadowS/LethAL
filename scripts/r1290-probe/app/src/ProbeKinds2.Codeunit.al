codeunit 91501 "R1290 Probe Kinds 2"
{
    // PR-587: kinds the first probe never had as a REACH statement. A call or foreach is measured as the FIRST statement
    // of a mutated begin..end block (R976: empty-block reaches through its first statement) or as a call statement that
    // void-method-call removes; exit through return-value; else-if and a multi-line condition through the operators on
    // their conditions. One statement per line, so a recorded line names one kind.

    var
        Total: Integer;

    procedure Helper(A: Integer)
    begin
        Total += A;
    end;

    procedure GetTotal(): Integer
    begin
        exit(Total);
    end;

    procedure CallStatement(A: Integer): Integer
    begin
        Total := 0;
        Helper(A);
        exit(GetTotal());
    end;

    procedure MethodCallStatement(A: Integer): Integer
    var
        L: List of [Integer];
    begin
        L.Add(A);
        L.Add(A + 1);
        exit(L.Count());
    end;

    procedure CallFirstInBlock(A: Integer): Integer
    begin
        Total := 0;
        if A > 0 then begin
            Helper(A);
            Total += 1;
        end;
        exit(Total);
    end;

    procedure ForeachFirstInBlock(N: Integer): Integer
    var
        L: List of [Integer];
        X: Integer;
        I: Integer;
        S: Integer;
    begin
        for I := 1 to N do
            L.Add(I);
        S := 0;
        if N >= 0 then begin
            foreach X in L do
                S += X;
            S += 100;
        end;
        exit(S);
    end;

    procedure ForeachBlockBody(N: Integer): Integer
    var
        L: List of [Integer];
        X: Integer;
        I: Integer;
        S: Integer;
    begin
        for I := 1 to N do
            L.Add(I);
        S := 0;
        foreach X in L do begin
            S += X;
            S += 1;
        end;
        exit(S);
    end;

    procedure ExitPlain(A: Integer): Integer
    begin
        if A > 0 then
            exit(A + 1);
        exit(0);
    end;

    procedure ExitInLoop(N: Integer): Integer
    var
        I: Integer;
    begin
        for I := 1 to 10 do begin
            if I >= N then
                exit(I);
        end;
        exit(-1);
    end;

    procedure ElseIfChain(A: Integer): Integer
    var
        S: Integer;
    begin
        if A = 1 then
            S := 10
        else if A = 2 then
            S := 20
        else
            S := 30;
        exit(S);
    end;

    procedure ElseIfBlockChain(A: Integer): Integer
    var
        S: Integer;
    begin
        if A = 1 then begin
            S := 10;
        end else if A = 2 then begin
            S := 20;
        end else begin
            S := 30;
        end;
        exit(S);
    end;

    // A foreach as a block's FIRST statement whose effects no test asserts, so the block's empty-block mutant SURVIVES and
    // every test runs, the empty list (0 iterations) included: is the foreach line recorded when the body never runs?
    procedure ForeachSurvivor(N: Integer): Integer
    var
        L: List of [Integer];
        X: Integer;
        I: Integer;
    begin
        for I := 1 to N do
            L.Add(I);
        if N >= 0 then begin
            foreach X in L do
                Total += X;
            Total += 1;
        end;
        exit(N);
    end;

    procedure MultiLineCondition(A: Integer; B: Integer): Integer
    var
        S: Integer;
    begin
        S := 0;
        if (A > 0) and
           (B > 0)
        then
            S := 1;
        exit(S);
    end;
}
