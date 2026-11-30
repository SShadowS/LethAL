// R1273 probe (invented): the ONLY mutation sites (`--only src/Touch.Codeunit.al`). Each procedure is inert: its
// return value is never asserted, so every mutant leaves its carrier pair passing alone. Carrier k's two tests call
// Tk, so a mutant of Tk is covered by exactly that pair and runs it as one batched op, writer first.
codeunit 91773 "R1273 Touch"
{
    procedure T1(): Integer
    begin
        exit(7);
    end;

    procedure T2(): Integer
    begin
        exit(7);
    end;

    procedure T3(): Integer
    begin
        exit(7);
    end;

    procedure T4(): Integer
    begin
        exit(7);
    end;

    procedure T5(): Integer
    begin
        exit(7);
    end;

    procedure T6(): Integer
    begin
        exit(7);
    end;

    procedure T7(): Integer
    begin
        exit(7);
    end;
}
