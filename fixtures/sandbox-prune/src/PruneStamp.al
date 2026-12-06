codeunit 75103 "Prune Stamp"
{
    // SC, the session carry (spec section 6): only P1Stamp reaches the Mode = 1 body; P2Read, which never reaches it,
    // reads the value it left in the same call. The Mode = 2 body is reached by no test (U).

    procedure Stamp(Mode: Integer)
    var
        Carry: Codeunit "Prune Carry";
    begin
        if Mode = 1 then begin
            Carry.Put(7);
        end;
        if Mode = 2 then begin
            Carry.Put(5);
        end;
    end;
}
