codeunit 91500 "R1290 Probe Kinds"
{
    // One procedure per statement kind. Each statement sits on its own lines, so a recorded line names one kind.

    procedure RepeatLoop(N: Integer): Integer
    var
        I: Integer;
    begin
        I := 0;
        repeat
            I += 1;
        until I >= N;
        exit(I);
    end;

    procedure RepeatBlock(N: Integer): Integer
    var
        I: Integer;
        S: Integer;
    begin
        I := 0;
        repeat
            I += 1;
            S += I;
        until I >= N;
        exit(S);
    end;

    procedure WhileLoop(N: Integer): Integer
    var
        I: Integer;
    begin
        I := 0;
        while I < N do
            I += 1;
        exit(I);
    end;

    procedure WhileBlock(N: Integer): Integer
    var
        I: Integer;
        S: Integer;
    begin
        I := 0;
        while I < N do begin
            I += 1;
            S += I;
        end;
        exit(S);
    end;

    procedure ForLoop(N: Integer): Integer
    var
        I: Integer;
        S: Integer;
    begin
        S := 0;
        for I := 1 to N do
            S += I;
        exit(S);
    end;

    procedure ForBlock(N: Integer): Integer
    var
        I: Integer;
        S: Integer;
    begin
        S := 0;
        for I := 1 to N do begin
            S += I;
            S += 1;
        end;
        exit(S);
    end;

    procedure ForeachLoop(N: Integer): Integer
    var
        L: List of [Integer];
        X: Integer;
        I: Integer;
        S: Integer;
    begin
        for I := 1 to N do
            L.Add(I);
        S := 0;
        foreach X in L do
            S += X;
        exit(S);
    end;

    procedure IfThen(A: Integer): Integer
    var
        S: Integer;
    begin
        S := 0;
        if A > 0 then
            S := 1;
        exit(S);
    end;

    procedure IfElse(A: Integer): Integer
    var
        S: Integer;
    begin
        if A > 0 then
            S := 1
        else
            S := 2;
        exit(S);
    end;

    procedure IfBlock(A: Integer): Integer
    var
        S: Integer;
    begin
        S := 0;
        if A > 0 then begin
            S := 1;
            S += A;
        end;
        exit(S);
    end;

    procedure CaseOf(A: Integer): Integer
    var
        S: Integer;
    begin
        case A of
            1:
                S := 10;
            2:
                S := 20;
            else
                S := 0;
        end;
        exit(S);
    end;

    procedure MultiLineAssign(A: Integer): Integer
    var
        S: Integer;
    begin
        S :=
            A +
            1;
        exit(S);
    end;

    procedure CallStatement(A: Integer): Integer
    begin
        exit(IfThen(A) + 1);
    end;
}
